// Package acknowledgments for GoldenHope synchronization.
//
// The applier records the outcome of every inbound event in sync_inbox. This
// module turns those outcomes into the v1 ACKNOWLEDGMENT document defined by
// sync-package.js, stores a summary in sync_acknowledgments, and marks the
// inbound package ACKED. The document itself travels inside a signed .ghsync
// container; this module never signs or encrypts.
//
// Rules:
//   - a package cannot be acknowledged while any event is still RECEIVED;
//   - an applied event becomes IMPORTED/OK;
//   - a conflict becomes PENDING_REVIEW/CONFLICT;
//   - a rejection becomes REJECTED with a stable reason code;
//   - rebuilding the acknowledgment for an already ACKED package returns the
//     same acknowledgment id and the same receivedAtUtc. It never creates a
//     second acknowledgment for the same package.
//
// This module is not wired into main.js. sync.enabled stays false.

const crypto = require('crypto');
const { buildAcknowledgment, SCHEMA_VERSION } = require('./sync-package');

const OPTION_KEYS = [
  'packageId',
  'receivingInstallationId',
  'receivingBranchId',
  'receivedAtUtc',
  'acknowledgmentId',
  'schemaVersion',
  'persist',
];
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?$/;

function isPlainObject(value) {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertPlainObject(value, name) {
  if (!isPlainObject(value)) throw new Error(`${name} must be a plain object.`);
}

function assertAllowedKeys(value, allowed, name) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`${name} has unknown field: ${key}.`);
  }
}

function assertUuid(value, name) {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new Error(`${name} must be a UUID.`);
  }
  return value.toLowerCase();
}

function assertInteger(value, name, minimum = 0) {
  if (!Number.isInteger(value) || value < minimum) {
    throw new Error(`${name} must be an integer >= ${minimum}.`);
  }
  return value;
}

function normalizeIsoUtc(value, name) {
  if (value == null) return null;
  if (typeof value !== 'string') throw new Error(`${name} must be an ISO-8601 UTC string.`);
  const text = value.trim();
  const withZone = /Z$/i.test(text) ? text : `${text}Z`;
  if (!ISO_UTC_PATTERN.test(text.replace(/Z$/i, '')) || Number.isNaN(Date.parse(withZone))) {
    throw new Error(`${name} must be an ISO-8601 UTC timestamp ending in Z.`);
  }
  return new Date(Date.parse(withZone)).toISOString();
}

// TIMESTAMP WITHOUT TIME ZONE values are written as Philippine wall time, so
// read them back through the local components rather than re-interpreting them
// in the machine's time zone.
function timestampToIsoUtc(value) {
  if (value == null) return null;
  if (value instanceof Date) {
    return new Date(Date.UTC(
      value.getFullYear(),
      value.getMonth(),
      value.getDate(),
      value.getHours(),
      value.getMinutes(),
      value.getSeconds(),
      value.getMilliseconds()
    )).toISOString();
  }
  const text = String(value);
  const normalized = text.includes('T') ? text : text.replace(' ', 'T');
  const withZone = /(?:Z|[+-]\d{2}:\d{2})$/.test(normalized) ? normalized : `${normalized}Z`;
  const date = new Date(withZone);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function reasonCodeForRejection(message) {
  const text = String(message == null ? '' : message);
  if (/not found locally|Import its parent package first|base version is ahead|package ordering/i.test(text)) {
    return 'DEPENDENCY_MISSING';
  }
  if (/unique|append-only|belongs to branch|may only|reassignment|immutable/i.test(text)) {
    return 'BUSINESS_RULE_VIOLATION';
  }
  if (/must be|Unknown|invalid|payload|Duplicate/i.test(text)) {
    return 'VALIDATION_FAILED';
  }
  return 'INTERNAL_ERROR';
}

function mapInboxResult(row) {
  const eventId = String(row.event_id).toLowerCase();
  const message = row.error == null ? null : String(row.error).slice(0, 500);
  switch (row.status) {
    case 'APPLIED':
      return { eventId, status: 'IMPORTED', reasonCode: 'OK', message: null };
    case 'CONFLICT':
      return { eventId, status: 'PENDING_REVIEW', reasonCode: 'CONFLICT', message };
    case 'REJECTED':
      return {
        eventId,
        status: 'REJECTED',
        reasonCode: reasonCodeForRejection(message),
        message,
      };
    case 'RECEIVED':
      throw new Error(`Event ${eventId} has not been applied yet; apply the package before acknowledging it.`);
    default:
      throw new Error(`Event ${eventId} has unknown inbox status ${JSON.stringify(row.status)}.`);
  }
}

function summarize(results) {
  const counts = { received: results.length, applied: 0, conflicts: 0, rejected: 0 };
  for (const result of results) {
    if (result.status === 'IMPORTED' || result.status === 'ALREADY_PROCESSED') counts.applied++;
    else if (result.status === 'PENDING_REVIEW') counts.conflicts++;
    else if (result.status === 'REJECTED') counts.rejected++;
  }
  let status = 'PARTIAL';
  if (counts.rejected === results.length) status = 'REJECTED';
  else if (counts.applied + counts.conflicts === 0 && counts.rejected === 0) status = 'RECEIVED';
  else if (counts.conflicts === 0 && counts.rejected === 0) status = 'APPLIED';
  return { status, counts };
}

async function loadInboxResults(conn, packageId) {
  const [rows] = await conn.execute(
    `SELECT event_id, status, error
       FROM sync_inbox
      WHERE package_id = ?
      ORDER BY id`,
    [packageId]
  );
  if (rows.length === 0) throw new Error(`Package ${packageId} has no staged events.`);
  return rows.map(mapInboxResult);
}

// Build, validate, and optionally persist the acknowledgment for one inbound
// package. The package row is locked, so two installations cannot acknowledge
// the same package into two different acknowledgment ids.
async function acknowledgePackage(pool, options = {}) {
  assertPlainObject(options, 'options');
  assertAllowedKeys(options, OPTION_KEYS, 'options');
  const packageId = assertUuid(options.packageId, 'options.packageId');
  const persist = options.persist !== false;
  const acceptedInstallationId = options.receivingInstallationId == null
    ? null
    : assertUuid(options.receivingInstallationId, 'options.receivingInstallationId');
  const acceptedBranchId = options.receivingBranchId == null
    ? null
    : assertInteger(Number(options.receivingBranchId), 'options.receivingBranchId', 0);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [packageRows] = await conn.execute(
      `SELECT package_id, direction, to_installation_id, to_branch_id, status, ack_event_id, created_at
         FROM sync_packages
        WHERE package_id = ?
        FOR UPDATE`,
      [packageId]
    );
    if (packageRows.length === 0) throw new Error(`Package ${packageId} was not found.`);
    const packageRow = packageRows[0];
    if (packageRow.direction !== 'INBOUND') {
      throw new Error(`Package ${packageId} is not an inbound package.`);
    }

    if (
      packageRow.to_installation_id != null
      && acceptedInstallationId != null
      && String(packageRow.to_installation_id).toLowerCase() !== acceptedInstallationId
    ) {
      throw new Error('receivingInstallationId does not match the package recipient.');
    }
    if (
      packageRow.to_branch_id != null
      && acceptedBranchId != null
      && Number(packageRow.to_branch_id) !== acceptedBranchId
    ) {
      throw new Error('receivingBranchId does not match the package recipient.');
    }

    const results = await loadInboxResults(conn, packageId);
    const summary = summarize(results);

    const receivingInstallationId = acceptedInstallationId == null
      ? (packageRow.to_installation_id == null
        ? null
        : String(packageRow.to_installation_id).toLowerCase())
      : acceptedInstallationId;
    if (receivingInstallationId == null) {
      throw new Error('receivingInstallationId is required when the package names no recipient.');
    }
    const receivingBranchId = acceptedBranchId == null
      ? (packageRow.to_branch_id == null ? 0 : Number(packageRow.to_branch_id))
      : acceptedBranchId;

    let ackId = packageRow.ack_event_id == null
      ? null
      : assertUuid(packageRow.ack_event_id, 'package.ack_event_id');
    if (ackId == null) {
      ackId = options.acknowledgmentId == null
        ? crypto.randomUUID()
        : assertUuid(options.acknowledgmentId, 'options.acknowledgmentId');
    } else if (options.acknowledgmentId != null) {
      throw new Error('This package already has an acknowledgment id.');
    }

    let receivedAtUtc = null;
    if (persist) {
      if (packageRow.status === 'ACKED') {
        const [ackRows] = await conn.execute(
          'SELECT created_at FROM sync_acknowledgments WHERE ack_id = ?',
          [ackId]
        );
        receivedAtUtc = ackRows.length > 0 ? timestampToIsoUtc(ackRows[0].created_at) : null;
      }
      await conn.execute(
        `INSERT INTO sync_acknowledgments
           (ack_id, package_id, installation_id, status, received_count,
            applied_count, conflict_count, rejected_count, message)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT (ack_id) DO NOTHING`,
        [
          ackId,
          packageId,
          receivingInstallationId,
          summary.status,
          summary.counts.received,
          summary.counts.applied,
          summary.counts.conflicts,
          summary.counts.rejected,
          summary.counts.conflicts > 0 || summary.counts.rejected > 0
            ? 'Some events need review; see the acknowledgment result list.'
            : null,
        ]
      );
      if (receivedAtUtc == null) {
        const [ackRows] = await conn.execute(
          'SELECT created_at FROM sync_acknowledgments WHERE ack_id = ?',
          [ackId]
        );
        receivedAtUtc = ackRows.length > 0 ? timestampToIsoUtc(ackRows[0].created_at) : null;
      }
      await conn.execute(
        `UPDATE sync_packages
            SET status = 'ACKED', ack_event_id = ?, updated_at = CURRENT_TIMESTAMP
          WHERE package_id = ?`,
        [ackId, packageId]
      );
    } else {
      receivedAtUtc = normalizeIsoUtc(options.receivedAtUtc, 'options.receivedAtUtc');
    }
    if (receivedAtUtc == null) receivedAtUtc = new Date().toISOString();

    const acknowledgment = buildAcknowledgment({
      acknowledgmentId: ackId,
      originalPackageId: packageId,
      receivingBranchId,
      receivingInstallationId,
      receivedAtUtc,
      schemaVersion: options.schemaVersion || SCHEMA_VERSION,
      results,
    });

    await conn.commit();
    return {
      ok: true,
      persisted: persist,
      packageId,
      status: summary.status,
      counts: summary.counts,
      acknowledgment,
    };
  } catch (error) {
    try { await conn.rollback(); } catch (_) { /* ignore */ }
    throw error;
  } finally {
    conn.release();
  }
}

module.exports = {
  reasonCodeForRejection,
  mapInboxResult,
  summarize,
  acknowledgePackage,
};
