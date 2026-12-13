// Outbox-aware deletion gate for synchronized business rows.
//
// A local hard delete is allowed only while every outbox event for the rows
// being removed is still PENDING. Pending events are cancelled in the same
// transaction as the business delete. Once an event has been packaged or sent,
// the delete is refused: the peer already has the row, and v1 has no reversal
// or tombstone path.
//
// Aggregate payloads are immutable snapshots. A UUID listed as `protected`
// represents a surviving aggregate (for example a remittance whose detail rows
// are being removed with a member). If any outbox row exists for a protected
// UUID, the delete is refused even when that row is still PENDING, because
// cancelling the whole aggregate would discard unrelated rows.
//
// The caller must already be inside the transaction that performs the business
// delete. This module never enables sync and never touches business tables.

const { readInstallationContext } = require('./sync-write');
const { isUuid } = require('./sync-events');

const CANCELLABLE = 'cancellable';
const PROTECTED = 'protected';
const CHUNK_SIZE = 400;

class SyncDeleteBlockedError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'SyncDeleteBlockedError';
    this.code = details.code || 'SYNC_DELETE_BLOCKED';
    this.details = details;
  }
}

function normalizeUuids(values, label) {
  const seen = new Set();
  for (const value of values || []) {
    if (value == null || value === '') continue;
    const text = String(value).trim().toLowerCase();
    if (!isUuid(text)) {
      throw new Error(`${label} contains a value that is not a UUID.`);
    }
    seen.add(text);
  }
  return [...seen];
}

async function lockOutboxRows(conn, uuids) {
  const rows = [];
  // One stable order keeps concurrent deletes from taking outbox locks in
  // different sequences. Chunked to stay well below PostgreSQL's parameter cap.
  const ordered = [...uuids].sort();
  for (let index = 0; index < ordered.length; index += CHUNK_SIZE) {
    const chunk = ordered.slice(index, index + CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(',');
    const [found] = await conn.execute(
      `SELECT id, event_id, entity_type, entity_sync_uuid, status, package_id
         FROM sync_outbox
        WHERE entity_sync_uuid IN (${placeholders})
        ORDER BY entity_sync_uuid, id
        FOR UPDATE`,
      chunk
    );
    rows.push(...found);
  }
  return rows;
}

function blockedError(rows, reason) {
  const row = rows[0];
  const status = String(row.status || '').toUpperCase();
  let message;
  if (reason === 'AGGREGATE_HAS_EVENTS') {
    message =
      'This record is referenced by a synchronized remittance or death case that still has pending or exported events. ' +
      'Delete or correct that aggregate first, then retry.';
  } else {
    message =
      `This record has already been exported (event status ${status || 'UNKNOWN'}) and cannot be deleted. ` +
      'Retire it with a status change, or use the future reversal process.';
  }
  return new SyncDeleteBlockedError(message, {
    code: reason === 'AGGREGATE_HAS_EVENTS'
      ? 'SYNC_DELETE_BLOCKED_AGGREGATE'
      : 'SYNC_DELETE_BLOCKED_EXPORTED',
    reason,
    eventId: row.event_id,
    entityType: row.entity_type,
    entitySyncUuid: row.entity_sync_uuid,
    status: status || null,
    packageId: row.package_id || null,
  });
}

async function deleteOutboxRows(conn, ids) {
  for (let index = 0; index < ids.length; index += CHUNK_SIZE) {
    const chunk = ids.slice(index, index + CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(',');
    await conn.execute(
      `DELETE FROM sync_outbox WHERE id IN (${placeholders})`,
      chunk
    );
  }
}

// Lets a delete handler decide whether sync columns and outbox rows exist
// before it queries them. Databases without the additive sync schema keep
// their original delete path.
async function getDeletionContext(conn) {
  const context = await readInstallationContext(conn);
  return {
    schemaEnabled: context.schemaEnabled,
    profileComplete: context.installationId != null && context.branchId != null,
  };
}

// Collects the entity UUIDs touched by a member hard delete. The caller runs
// the existing cascade after this; the gate only decides whether the cascade is
// still wholly local. Remittance headers and surviving death cases are
// protected because their aggregate snapshots would otherwise silently lose a
// child or a recomputed total.
async function collectMemberDeletionUuids(conn, options = {}) {
  if (conn == null || typeof conn.execute !== 'function') {
    throw new Error('collectMemberDeletionUuids requires an open database connection.');
  }
  const memberId = Number(options.memberId);
  if (!Number.isInteger(memberId) || memberId <= 0) {
    throw new Error('collectMemberDeletionUuids requires a positive member id.');
  }
  const afNo = options.afNo == null ? '' : String(options.afNo);

  const syncUuids = async (sql, params) => {
    const [rows] = await conn.execute(sql, params);
    return rows.map((row) => row.sync_uuid).filter(Boolean);
  };

  const cancellable = [];
  cancellable.push(...await syncUuids(
    'SELECT sync_uuid FROM members WHERE "Id" = ?', [memberId]
  ));
  cancellable.push(...await syncUuids(
    'SELECT sync_uuid FROM hda_deductions WHERE "MemberId" = ?', [memberId]
  ));
  cancellable.push(...await syncUuids(
    'SELECT sync_uuid FROM member_renewals WHERE member_id = ?', [memberId]
  ));

  const [ownedDeathCases] = await conn.execute(
    'SELECT "Id" AS id, sync_uuid FROM death_cases WHERE "MemberId" = ?', [memberId]
  );
  for (const row of ownedDeathCases) {
    if (row.sync_uuid) cancellable.push(row.sync_uuid);
  }
  cancellable.push(...await syncUuids(
    'SELECT sync_uuid FROM damayan_deductions WHERE "MemberId" = ?', [memberId]
  ));
  if (ownedDeathCases.length > 0) {
    const ids = ownedDeathCases.map((row) => row.id);
    const placeholders = ids.map(() => '?').join(',');
    cancellable.push(...await syncUuids(
      `SELECT sync_uuid FROM damayan_deductions WHERE "DeathCaseId" IN (${placeholders})`,
      ids
    ));
  }

  const protectedUuids = [];
  const [affectedAggregates] = await conn.execute(
    `SELECT DISTINCT "RemittanceId" AS remittance_id FROM remittance_details
      WHERE "MemberId" = ? OR ("MemberId" IS NULL AND "AFNo" = ?)
     UNION
     SELECT DISTINCT "RemittanceId" AS remittance_id FROM commission_transactions
      WHERE "MemberId" = ?
     UNION
     SELECT DISTINCT remittance_id FROM member_renewals
      WHERE member_id = ?`,
    [memberId, afNo, memberId, memberId]
  );
  if (affectedAggregates.length > 0) {
    const ids = affectedAggregates.map((row) => row.remittance_id);
    const placeholders = ids.map(() => '?').join(',');
    protectedUuids.push(...await syncUuids(
      `SELECT sync_uuid FROM remittances WHERE "Id" IN (${placeholders})`,
      ids
    ));
  }

  const [survivingDeathCases] = await conn.execute(
    `SELECT DISTINCT dd."DeathCaseId" AS death_case_id
       FROM damayan_deductions dd
       JOIN death_cases dc ON dc."Id" = dd."DeathCaseId"
      WHERE dd."MemberId" = ? AND (dc."MemberId" IS NULL OR dc."MemberId" <> ?)`,
    [memberId, memberId]
  );
  if (survivingDeathCases.length > 0) {
    const ids = survivingDeathCases.map((row) => row.death_case_id);
    const placeholders = ids.map(() => '?').join(',');
    protectedUuids.push(...await syncUuids(
      `SELECT sync_uuid FROM death_cases WHERE "Id" IN (${placeholders})`,
      ids
    ));
  }

  return { cancellable, protected: protectedUuids };
}

// options.cancellable: UUIDs of rows the delete removes entirely.
// options.protected:   UUIDs of aggregates that survive but lose a member row.
async function prepareDeletion(conn, options = {}) {
  if (conn == null || typeof conn.execute !== 'function') {
    throw new Error('prepareDeletion requires an open database connection.');
  }
  const cancellable = normalizeUuids(options.cancellable, 'cancellable');
  const protectedUuids = normalizeUuids(options.protected, 'protected');
  if (cancellable.length === 0 && protectedUuids.length === 0) {
    return { skipped: true, reason: 'NO_SYNC_ENTITIES', cancelled: 0, eventIds: [] };
  }

  const context = await readInstallationContext(conn);
  if (!context.schemaEnabled || context.installationId == null || context.branchId == null) {
    return {
      skipped: true,
      reason: context.schemaEnabled ? 'INSTALLATION_PROFILE_INCOMPLETE' : 'SYNC_SCHEMA_DISABLED',
      cancelled: 0,
      eventIds: [],
    };
  }

  const protectedSet = new Set(protectedUuids);
  const rows = await lockOutboxRows(conn, [...new Set([...cancellable, ...protectedUuids])]);

  const protectedRows = rows.filter((row) => protectedSet.has(String(row.entity_sync_uuid).toLowerCase()));
  if (protectedRows.length > 0) {
    throw blockedError(protectedRows, 'AGGREGATE_HAS_EVENTS');
  }

  const cancellableSet = new Set(cancellable);
  const cancellableRows = rows.filter((row) => cancellableSet.has(String(row.entity_sync_uuid).toLowerCase()));
  const exported = cancellableRows.filter((row) => String(row.status || '').toUpperCase() !== 'PENDING');
  if (exported.length > 0) {
    throw blockedError(exported, 'EXPORTED');
  }

  if (cancellableRows.length > 0) {
    await deleteOutboxRows(conn, cancellableRows.map((row) => Number(row.id)));
  }

  return {
    skipped: false,
    cancelled: cancellableRows.length,
    eventIds: cancellableRows.map((row) => row.event_id),
  };
}

module.exports = {
  SyncDeleteBlockedError,
  collectMemberDeletionUuids,
  getDeletionContext,
  prepareDeletion,
};
