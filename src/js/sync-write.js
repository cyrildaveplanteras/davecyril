// Transactional outbox writer for synchronized business rows.
//
// Every write helper here must be called inside the same database transaction
// as the business INSERT/UPDATE/DELETE it describes. A crash can then never
// commit a member (or other synchronized row) without its outbox event, and a
// rolled-back business write also removes its event.
//
// The writer:
//   - assigns a stable sync_uuid when a row does not have one yet;
//   - keeps origin_branch_id / origin_installation_id immutable after the first
//     assignment;
//   - increments record_version for updates;
//   - projects the row through sync-entity-contract so local integer keys and
//     user-account ids never enter a payload;
//   - resolves foreign keys to the referenced row's sync_uuid;
//   - appends exactly one sync_outbox row.
//
// This module does not enable synchronization and does not build packages. It
// is the Phase 3 producer that fills the outbox while sync.enabled stays false.

const crypto = require('crypto');
const { getContract } = require('./sync-entity-contract');
const { appendOutboxEvent, isUuid } = require('./sync-events');
const { SYNC_ENTITY_DEFS } = require('./sync-uuid');

const OPERATIONS = new Set(['INSERT', 'UPDATE', 'DELETE']);
const OPTION_KEYS = [
  'entityType',
  'localId',
  'operation',
  'actorUserId',
  'eventId',
];
const DEF_BY_TYPE = new Map(SYNC_ENTITY_DEFS.map((def) => [def.entityType, def]));
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PH_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Manila',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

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

function assertInteger(value, name, minimum = 0) {
  if (!Number.isInteger(value) || value < minimum) {
    throw new Error(`${name} must be an integer >= ${minimum}.`);
  }
  return value;
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function definitionFor(entityType) {
  const def = DEF_BY_TYPE.get(entityType);
  if (!def) throw new Error(`Unknown synchronized entity type: ${JSON.stringify(entityType)}.`);
  return def;
}

function formatDate(value) {
  if (value == null) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new Error('A date column contains an invalid value.');
    return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
  }
  const text = String(value);
  return text.slice(0, 10);
}

function formatTimestamp(value) {
  if (value == null) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new Error('A timestamp column contains an invalid value.');
    const parts = {};
    for (const part of PH_FORMATTER.formatToParts(value)) {
      if (part.type !== 'literal') parts[part.type] = part.value;
    }
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
  }
  return String(value);
}

function formatValue(type, value) {
  if (value == null) return null;
  switch (type) {
    case 'string':
    case 'text':
      return String(value);
    case 'date':
      return formatDate(value);
    case 'timestamp':
      return formatTimestamp(value);
    case 'numeric':
      return String(value);
    case 'integer':
      return Number(value);
    case 'boolean':
      return Boolean(value);
    default:
      throw new Error(`Unknown payload type: ${type}.`);
  }
}

async function readInstallationContext(conn) {
  const [rows] = await conn.execute(
    `SELECT "SettingKey", "SettingValue"
       FROM app_settings
      WHERE "SettingKey" IN ('installation.id', 'sync.installation.branch_id', 'sync.schema.enabled')`
  );
  const settings = {};
  for (const row of rows) settings[row.SettingKey] = row.SettingValue;

  const schemaEnabled = String(settings['sync.schema.enabled'] || '') === 'true';
  const installationId = settings['installation.id'];
  if (installationId != null && !UUID_PATTERN.test(String(installationId))) {
    throw new Error('installation.id is not a UUID.');
  }
  const branchValue = settings['sync.installation.branch_id'];
  let branchId = null;
  if (branchValue != null && String(branchValue).trim() !== '') {
    branchId = Number(branchValue);
    if (!Number.isInteger(branchId) || branchId < 1) {
      throw new Error('sync.installation.branch_id is not a valid branch id.');
    }
  }
  return {
    schemaEnabled,
    installationId: installationId == null ? null : String(installationId).toLowerCase(),
    branchId,
  };
}

async function loadRow(conn, contract, localId) {
  const [rows] = await conn.execute(
    `SELECT t.* FROM ${quoteIdent(contract.table)} t
      WHERE t.${quoteIdent(contract.pk)} = ?
      FOR UPDATE`,
    [localId]
  );
  return rows.length > 0 ? rows[0] : null;
}

async function assignIdentity(conn, contract, row, localId, context, actorUserId) {
  if (row.sync_uuid != null) return { syncUuid: String(row.sync_uuid).toLowerCase(), assigned: false };
  if (context.installationId == null) {
    throw new Error('installation.id is missing; cannot assign a sync UUID.');
  }
  const syncUuid = crypto.randomUUID();
  await conn.execute(
    `UPDATE ${quoteIdent(contract.table)}
        SET sync_uuid = ?,
            origin_branch_id = COALESCE(origin_branch_id, ?),
            origin_installation_id = COALESCE(origin_installation_id, ?),
            record_version = COALESCE(record_version, 1),
            updated_by = ?
      WHERE ${quoteIdent(contract.pk)} = ?`,
    [syncUuid, context.branchId, context.installationId, actorUserId, localId]
  );
  row.sync_uuid = syncUuid;
  if (row.origin_branch_id == null) row.origin_branch_id = context.branchId;
  if (row.origin_installation_id == null) row.origin_installation_id = context.installationId;
  if (row.record_version == null) row.record_version = 1;
  return { syncUuid, assigned: true };
}

async function referenceUuid(conn, ref, localId, cache) {
  if (localId == null) return null;
  const key = `${ref.entityType}:${localId}`;
  if (cache && cache.has(key)) return cache.get(key);
  const refContract = getContract(ref.entityType);
  const refDef = definitionFor(ref.entityType);
  const [rows] = await conn.execute(
    `SELECT t.sync_uuid
       FROM ${quoteIdent(refContract.table)} t
      WHERE t.${quoteIdent(refDef.pk)} = ?`,
    [localId]
  );
  if (rows.length === 0) return null;
  const uuid = rows[0].sync_uuid == null ? null : String(rows[0].sync_uuid).toLowerCase();
  if (uuid == null) {
    // Aggregate children (remittance details, commissions, damayan rows) are
    // recreated from their parent event and intentionally carry no local UUID.
    // An optional reference to such a row travels as null rather than blocking
    // the business save; a required reference is still a hard error.
    if (ref.required === false) return null;
    throw new Error(
      `${refContract.table} row ${localId} has no sync_uuid; write it through the sync outbox first.`
    );
  }
  if (!isUuid(uuid)) throw new Error(`${refContract.table} row ${localId} has an invalid sync_uuid.`);
  if (cache) cache.set(key, uuid);
  return uuid;
}

async function loadChildRows(conn, entityType, foreignKey, localId) {
  const childContract = getContract(entityType);
  const [rows] = await conn.execute(
    `SELECT t.* FROM ${quoteIdent(childContract.table)} t
      WHERE t.${quoteIdent(foreignKey)} = ?
      ORDER BY t.${quoteIdent(childContract.pk)}`,
    [localId]
  );
  return rows;
}

// Aggregate children often reference the same member or coordinator table once
// per row. Load those UUIDs in one query per reference instead of one query per
// child; on a death case with thousands of deductions this keeps the save fast.
async function seedReferenceCache(conn, spec, rows, rootSyncUuid, cache) {
  const childContract = getContract(spec.entityType);
  const omitRefs = spec.omitRefs || [];
  for (const [key, ref] of Object.entries(childContract.refs)) {
    if (omitRefs.includes(key)) continue;
    if (ref.column === spec.foreignKey && rootSyncUuid) continue;
    const missing = [...new Set(
      rows.map((row) => row[ref.column]).filter((id) => id != null)
    )].filter((id) => !cache.has(`${ref.entityType}:${id}`));
    if (missing.length === 0) continue;
    const refContract = getContract(ref.entityType);
    const refDef = definitionFor(ref.entityType);
    const placeholders = missing.map(() => '?').join(',');
    const [refRows] = await conn.execute(
      `SELECT t.${quoteIdent(refDef.pk)} AS local_id, t.sync_uuid
         FROM ${quoteIdent(refContract.table)} t
        WHERE t.${quoteIdent(refDef.pk)} IN (${placeholders})`,
      missing
    );
    for (const refRow of refRows) {
      const uuid = refRow.sync_uuid == null ? null : String(refRow.sync_uuid).toLowerCase();
      if (uuid != null && !isUuid(uuid)) continue;
      if (uuid == null && ref.required !== false) continue;
      cache.set(`${ref.entityType}:${refRow.local_id}`, uuid);
    }
  }
}

async function buildChildPayload(conn, spec, row, rootSyncUuid, cache) {
  const childContract = getContract(spec.entityType);
  const payload = {};
  for (const [key, type] of Object.entries(childContract.columns)) {
    payload[key] = formatValue(type, row[key]);
  }
  const omitRefs = spec.omitRefs || [];
  for (const [key, ref] of Object.entries(childContract.refs)) {
    if (omitRefs.includes(key)) continue;
    if (ref.column === spec.foreignKey && rootSyncUuid) {
      payload[key] = rootSyncUuid;
      continue;
    }
    payload[key] = await referenceUuid(conn, ref, row[ref.column], cache);
  }
  if (childContract.createdAtColumn) {
    const createdAt = row[childContract.createdAtColumn];
    if (createdAt != null) payload.createdAt = formatTimestamp(createdAt);
  }
  for (const [key, nestedSpec] of Object.entries(spec.children || {})) {
    const nestedForeignKey = nestedSpec.parentForeignKey || nestedSpec.foreignKey;
    const rows = await loadChildRows(
      conn,
      nestedSpec.entityType,
      nestedForeignKey,
      row[childContract.pk]
    );
    await seedReferenceCache(conn, nestedSpec, rows, rootSyncUuid, cache);
    // Build nested rows one at a time: they share the transaction's single
    // connection, and pg does not support overlapping queries on it.
    payload[key] = [];
    for (const nestedRow of rows) {
      payload[key].push(await buildChildPayload(conn, nestedSpec, nestedRow, rootSyncUuid, cache));
    }
  }
  return payload;
}

async function buildAggregatePayload(conn, contract, row, cache) {
  const payload = {};
  for (const [key, spec] of Object.entries(contract.aggregate || {})) {
    const rows = await loadChildRows(conn, spec.entityType, spec.foreignKey, row[contract.pk]);
    await seedReferenceCache(conn, spec, rows, row.sync_uuid, cache);
    payload[key] = [];
    for (const childRow of rows) {
      payload[key].push(await buildChildPayload(conn, spec, childRow, row.sync_uuid, cache));
    }
  }
  return payload;
}

async function buildPayload(conn, contract, row, operation) {
  if (operation === 'DELETE') return {};
  const payload = {};
  const cache = new Map();
  for (const [key, type] of Object.entries(contract.columns)) {
    payload[key] = formatValue(type, row[key]);
  }
  for (const [key, ref] of Object.entries(contract.refs)) {
    payload[key] = await referenceUuid(conn, ref, row[ref.column], cache);
  }
  if (operation === 'INSERT' && contract.createdAtColumn) {
    const createdAt = row[contract.createdAtColumn];
    if (createdAt != null) payload.createdAt = formatTimestamp(createdAt);
  }
  Object.assign(payload, await buildAggregatePayload(conn, contract, row, cache));
  return payload;
}

// Record one synchronized row change. The caller must already be inside the
// transaction that wrote the row. DELETE is recorded before the caller removes
// the row, because the row is needed to read its current version and UUID.
async function recordEntityWrite(conn, options = {}) {
  assertPlainObject(options, 'options');
  assertAllowedKeys(options, OPTION_KEYS, 'options');
  const entityType = String(options.entityType == null ? '' : options.entityType).trim();
  const contract = getContract(entityType);
  definitionFor(entityType);
  const localId = assertInteger(Number(options.localId), 'options.localId', 1);
  const operation = String(options.operation == null ? '' : options.operation).trim().toUpperCase();
  if (!OPERATIONS.has(operation)) {
    throw new Error(`options.operation must be one of ${[...OPERATIONS].join(', ')}.`);
  }
  const actorUserId = options.actorUserId == null
    ? null
    : assertInteger(Number(options.actorUserId), 'options.actorUserId', 1);
  const eventId = options.eventId == null || options.eventId === ''
    ? undefined
    : String(options.eventId).toLowerCase();
  if (eventId != null && !isUuid(eventId)) throw new Error('options.eventId must be a UUID.');

  const context = await readInstallationContext(conn);
  if (!context.schemaEnabled) {
    return {
      entityType,
      localId,
      operation,
      skipped: true,
      reason: 'SYNC_SCHEMA_DISABLED',
    };
  }
  if (context.installationId == null || context.branchId == null) {
    return {
      entityType,
      localId,
      operation,
      skipped: true,
      reason: 'INSTALLATION_PROFILE_INCOMPLETE',
    };
  }
  const row = await loadRow(conn, contract, localId);
  if (!row) throw new Error(`${contract.table} row ${localId} was not found.`);

  const identity = await assignIdentity(conn, contract, row, localId, context, actorUserId);
  // Keep the in-memory snapshot in step with the row we just stamped so
  // aggregate children can reference the header UUID without extra lookups.
  if (row.sync_uuid == null) row.sync_uuid = identity.syncUuid;
  const previousVersion = Number(row.record_version || 1);

  if (operation === 'UPDATE') {
    await conn.execute(
      `UPDATE ${quoteIdent(contract.table)}
          SET record_version = record_version + 1,
              updated_by = ?
        WHERE ${quoteIdent(contract.pk)} = ?`,
      [actorUserId, localId]
    );
  }

  const payload = await buildPayload(conn, contract, row, operation);
  const baseVersion = operation === 'UPDATE' ? previousVersion : null;
  const outbox = await appendOutboxEvent(conn, {
    eventId,
    entityType,
    entitySyncUuid: identity.syncUuid,
    entityLegacyId: localId,
    operation,
    baseVersion,
    payload,
    originBranchId: context.branchId,
    originInstallationId: context.installationId,
    actorUserId,
  });

  return {
    entityType,
    localId,
    operation,
    syncUuid: identity.syncUuid,
    uuidAssigned: identity.assigned,
    eventId: outbox.eventId,
    inserted: outbox.inserted,
    baseVersion,
    recordVersion: operation === 'UPDATE' ? previousVersion + 1 : previousVersion,
    branchId: context.branchId,
    installationId: context.installationId,
    payload,
  };
}

// Convenience wrapper for the remittance aggregate. The contract carries the
// detail and commission rows with the header, so one call records the entire
// save even though the desktop save path deletes and reinserts child rows.
async function recordRemittanceWrite(conn, options = {}) {
  assertPlainObject(options, 'options');
  assertAllowedKeys(options, ['localId', 'operation', 'actorUserId', 'eventId'], 'options');
  return recordEntityWrite(conn, { ...options, entityType: 'remittance' });
}

module.exports = {
  formatDate,
  formatTimestamp,
  formatValue,
  readInstallationContext,
  buildPayload,
  recordEntityWrite,
  recordRemittanceWrite,
};
