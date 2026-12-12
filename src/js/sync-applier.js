// Transactional applier for staged synchronization events.
//
// The applier is the only module that writes synchronized business rows from
// an inbound package. It is deliberately conservative:
//
//   - a package is applied inside one database transaction;
//   - every event runs inside its own savepoint, so one bad event is recorded
//     as REJECTED without losing the rest of the package;
//   - processed event ids are never applied twice;
//   - posted financial rows are append-only; an update or delete becomes a
//     CONFLICT for owner review instead of an overwrite;
//   - a stale update is compared field by field and recorded in
//     sync_conflicts instead of being merged with last-write-wins;
//   - foreign keys are resolved from UUIDs to local integer ids;
//   - user account columns are never accepted in a payload.
//
// The module does not decide whether business synchronization is enabled. The
// caller must have already verified the envelope, sender trust, and import plan.
// It is not wired into main.js; sync.enabled stays false.
//
// Pass { dryRun: true } to exercise every event and roll the transaction back.
// A dry run writes nothing: business rows, inbox statuses, conflicts, and the
// package status all return to their previous state.

const { CONTRACTS, getContract } = require('./sync-entity-contract');
const { SYNC_ENTITY_DEFS } = require('./sync-uuid');
const { recordConflicts, sameValue } = require('./sync-conflicts');

const DEF_BY_TYPE = new Map(SYNC_ENTITY_DEFS.map((def) => [def.entityType, def]));
const OPERATIONS = ['INSERT', 'UPDATE', 'DELETE'];
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const WALL_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,6})?$/;
const ZONED_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const NUMERIC_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const INTEGER_PATTERN = /^[+-]?\d+$/;
const OPTION_KEYS = ['packageId', 'ownerBranchId', 'now', 'dryRun'];
const PH_TIME_ZONE = 'Asia/Manila';

const PH_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: PH_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

class EventRejected extends Error {
  constructor(message) {
    super(message);
    this.name = 'EventRejected';
  }
}

class EventConflict extends Error {
  constructor(message) {
    super(message);
    this.name = 'EventConflict';
  }
}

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

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function definitionFor(entityType) {
  const def = DEF_BY_TYPE.get(entityType);
  if (!def) throw new Error(`Unknown synchronized entity type: ${JSON.stringify(entityType)}.`);
  return def;
}

function tableRef(entityType) {
  return quoteIdent(definitionFor(entityType).table);
}

// Convert an instant to the Philippine wall-clock text used by the existing
// TIMESTAMP WITHOUT TIME ZONE columns. Business values that already arrive as
// wall time are preserved exactly.
function philippineTimestamp(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error('Timestamp value is invalid.');
  }
  const parts = {};
  for (const part of PH_FORMATTER.formatToParts(date)) {
    if (part.type !== 'literal') parts[part.type] = part.value;
  }
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

function normalizeDate(value, field) {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) {
    throw new EventRejected(`${field} must be a date in YYYY-MM-DD form.`);
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new EventRejected(`${field} is not a valid calendar date.`);
  }
  return value;
}

function normalizeTimestamp(value, field) {
  if (typeof value !== 'string') {
    throw new EventRejected(`${field} must be a timestamp string.`);
  }
  const text = value.trim();
  if (WALL_TIMESTAMP_PATTERN.test(text)) return text;
  if (ZONED_TIMESTAMP_PATTERN.test(text)) {
    const parsed = new Date(text);
    if (Number.isNaN(parsed.getTime())) {
      throw new EventRejected(`${field} is not a valid timestamp.`);
    }
    return philippineTimestamp(parsed);
  }
  throw new EventRejected(`${field} must be an ISO-8601 or Philippine wall-clock timestamp.`);
}

function normalizeScalar(type, value, field) {
  if (value == null) return null;
  switch (type) {
    case 'string':
    case 'text':
      if (typeof value !== 'string') {
        throw new EventRejected(`${field} must be text.`);
      }
      return value;
    case 'date':
      return normalizeDate(value, field);
    case 'timestamp':
      return normalizeTimestamp(value, field);
    case 'numeric': {
      if (typeof value === 'number') {
        if (!Number.isFinite(value)) throw new EventRejected(`${field} must be a finite number.`);
        return String(value);
      }
      if (typeof value === 'string' && NUMERIC_PATTERN.test(value.trim())) {
        return value.trim();
      }
      throw new EventRejected(`${field} must be numeric.`);
    }
    case 'integer': {
      if (typeof value === 'number') {
        if (!Number.isSafeInteger(value)) throw new EventRejected(`${field} must be an integer.`);
        return value;
      }
      if (typeof value === 'string' && INTEGER_PATTERN.test(value.trim())) {
        const parsed = Number(value.trim());
        if (!Number.isSafeInteger(parsed)) throw new EventRejected(`${field} is out of range.`);
        return parsed;
      }
      throw new EventRejected(`${field} must be an integer.`);
    }
    case 'boolean':
      if (typeof value !== 'boolean') throw new EventRejected(`${field} must be true or false.`);
      return value;
    default:
      throw new Error(`Unknown payload type: ${type}.`);
  }
}

function normalizePayload(contract, payload, operation) {
  assertPlainObject(payload, 'event.payload');
  if (operation === 'DELETE') {
    if (Object.keys(payload).length > 0) {
      throw new EventRejected('DELETE events must not carry a payload.');
    }
    return { fields: {}, createdAt: null };
  }

  const fields = {};
  let createdAt = null;
  for (const [key, value] of Object.entries(payload)) {
    if (key === 'createdAt') {
      if (operation !== 'INSERT') {
        throw new EventRejected('createdAt is only allowed on INSERT events.');
      }
      if (!contract.createdAtColumn) {
        throw new EventRejected(`${contract.table} has no creation timestamp to receive.`);
      }
      createdAt = normalizeTimestamp(value, 'event.payload.createdAt');
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(contract.columns, key)) {
      fields[key] = normalizeScalar(contract.columns[key], value, key);
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(contract.refs, key)) {
      fields[key] = value == null ? null : assertUuid(value, key);
      continue;
    }
    throw new EventRejected(`Unknown payload field for ${contract.table}: ${key}.`);
  }

  if (operation === 'INSERT') {
    for (const key of contract.required) {
      if (!Object.prototype.hasOwnProperty.call(fields, key) || fields[key] == null) {
        throw new EventRejected(`INSERT payload is missing required field ${key}.`);
      }
    }
    for (const [key, ref] of Object.entries(contract.refs)) {
      if (ref.required && (fields[key] == null)) {
        throw new EventRejected(`INSERT payload is missing required reference ${key}.`);
      }
    }
  }

  if (operation === 'UPDATE' && Object.keys(fields).length === 0) {
    throw new EventRejected('UPDATE payload must contain at least one field.');
  }

  return { fields, createdAt };
}

function findDefinition(entityType) {
  return definitionFor(entityType);
}

async function branchExists(conn, branchId) {
  const [rows] = await conn.execute(
    `SELECT "Id" FROM branches WHERE "Id" = ? AND deleted_at IS NULL`,
    [branchId]
  );
  return rows.length > 0;
}

async function resolveOwnerBranch(conn) {
  const [rows] = await conn.execute(
    `SELECT "Id" FROM branches WHERE "Code" = ? AND deleted_at IS NULL ORDER BY "Id" LIMIT 1`,
    ['MO']
  );
  return rows.length > 0 ? Number(rows[0].Id) : null;
}

async function loadLocalRow(conn, contract, entitySyncUuid) {
  const [rows] = await conn.execute(
    `SELECT t.* FROM ${quoteIdent(contract.table)} t WHERE t.sync_uuid = ? FOR UPDATE`,
    [entitySyncUuid]
  );
  return rows.length > 0 ? rows[0] : null;
}

async function loadReference(conn, entityType, entitySyncUuid) {
  const def = findDefinition(entityType);
  const [rows] = await conn.execute(
    `SELECT t.*, t.${quoteIdent(def.pk)} AS local_id
       FROM ${quoteIdent(def.table)} t
      WHERE t.sync_uuid = ?`,
    [entitySyncUuid]
  );
  return rows.length > 0 ? rows[0] : null;
}

// Effective branch ownership. A reassigned row keeps its historical origin but
// is governed by its current ownership column.
function effectiveBranch(contract, row) {
  if (contract.ownershipColumn) {
    const value = row[contract.ownershipColumn];
    if (value != null) return Number(value);
  }
  return row.origin_branch_id == null ? null : Number(row.origin_branch_id);
}

function assertBranchScope(contract, row, event, ownerBranchId) {
  if (event.sourceBranchId === ownerBranchId) return;
  const branch = effectiveBranch(contract, row);
  if (branch != null && branch !== event.sourceBranchId) {
    throw new EventConflict(
      `${contract.table} row belongs to branch ${branch}, not the sending branch ${event.sourceBranchId}.`
    );
  }
}

function assertOriginScope(contract, row, event, ownerBranchId) {
  if (event.sourceBranchId === ownerBranchId) return;
  const originInstallation = row.origin_installation_id
    ? String(row.origin_installation_id).toLowerCase()
    : null;
  const originBranch = row.origin_branch_id == null ? null : Number(row.origin_branch_id);
  if (originInstallation !== event.sourceInstallationId && originBranch !== event.sourceBranchId) {
    throw new EventConflict(
      `${contract.table} row was not originated by installation ${event.sourceInstallationId}.`
    );
  }
}

async function applyOwnership(conn, contract, fields, operation, row, event, ownerBranchId) {
  if (!contract.ownershipColumn) return {};
  const column = contract.ownershipColumn;
  const value = fields[column];
  const isOwner = event.sourceBranchId === ownerBranchId;

  if (operation === 'INSERT') {
    if (value == null) {
      fields[column] = event.sourceBranchId;
    } else if (Number(value) !== event.sourceBranchId && !isOwner) {
      throw new EventConflict(
        `${contract.table} may only be created by its own branch.`
      );
    }
    if (!(await branchExists(conn, Number(fields[column])))) {
      throw new EventRejected(`Branch ${fields[column]} does not exist locally.`);
    }
    return {};
  }

  if (!Object.prototype.hasOwnProperty.call(fields, column)) return {};
  if (value == null) {
    throw new EventRejected(`${column} cannot be cleared.`);
  }
  const current = row[column] == null ? null : Number(row[column]);
  if (Number(value) !== current) {
    if (!isOwner) {
      throw new EventConflict(
        `${contract.table} reassignment requires owner approval.`
      );
    }
    if (!(await branchExists(conn, Number(value)))) {
      throw new EventRejected(`Branch ${value} does not exist locally.`);
    }
  }
  return {};
}

async function resolveReferences(conn, contract, fields, event, ownerBranchId) {
  const resolved = {};
  for (const [key, ref] of Object.entries(contract.refs)) {
    if (!Object.prototype.hasOwnProperty.call(fields, key)) {
      if (event.operation === 'INSERT' && ref.required) {
        throw new EventRejected(`INSERT payload is missing required reference ${key}.`);
      }
      continue;
    }
    const referenceUuid = fields[key];
    if (referenceUuid == null) {
      resolved[ref.column] = null;
      continue;
    }
    const row = await loadReference(conn, ref.entityType, referenceUuid);
    if (!row || row.deleted_at != null) {
      throw new EventRejected(`Referenced ${ref.entityType} ${referenceUuid} was not found locally.`);
    }
    const targetContract = getContract(ref.entityType);
    if (event.sourceBranchId !== ownerBranchId && targetContract.scope !== 'global') {
      const branch = effectiveBranch(targetContract, row);
      if (branch != null && branch !== event.sourceBranchId) {
        throw new EventConflict(
          `Referenced ${ref.entityType} belongs to branch ${branch}, not ${event.sourceBranchId}.`
        );
      }
    }
    resolved[ref.column] = Number(row.local_id);
  }
  return resolved;
}

async function localReferenceUuid(conn, entityType, localId) {
  if (localId == null) return null;
  const def = findDefinition(entityType);
  const [rows] = await conn.execute(
    `SELECT t.sync_uuid FROM ${quoteIdent(def.table)} t WHERE t.${quoteIdent(def.pk)} = ?`,
    [localId]
  );
  return rows.length > 0 && rows[0].sync_uuid
    ? String(rows[0].sync_uuid).toLowerCase()
    : null;
}

// Build comparable local/incoming values for the fields the event carries.
// References are compared as UUIDs, not as installation-local integer ids.
async function comparisonFields(conn, contract, localRow, payloadFields) {
  const local = {};
  const incoming = {};
  for (const [key, value] of Object.entries(payloadFields)) {
    if (Object.prototype.hasOwnProperty.call(contract.columns, key)) {
      local[key] = localRow[key];
      incoming[key] = value;
      continue;
    }
    const ref = contract.refs[key];
    if (!ref) continue;
    local[key] = await localReferenceUuid(conn, ref.entityType, localRow[ref.column]);
    incoming[key] = value;
  }
  return { local, incoming };
}

function compareFields(options) {
  const conflicts = [];
  for (const [fieldName, incomingValue] of Object.entries(options.incomingFields)) {
    const localValue = options.localFields[fieldName];
    if (sameValue(localValue, incomingValue)) continue;
    conflicts.push({
      entityType: options.entityType,
      entitySyncUuid: options.entitySyncUuid,
      fieldName,
      localValue,
      incomingValue,
      localVersion: options.localVersion,
      incomingVersion: options.incomingVersion,
      incomingEventId: options.eventId,
    });
  }
  return conflicts;
}

function singleConflict(options) {
  return {
    entityType: options.entityType,
    entitySyncUuid: options.entitySyncUuid,
    fieldName: options.fieldName || '*',
    localValue: options.localValue,
    incomingValue: options.incomingValue,
    localVersion: options.localVersion,
    incomingVersion: options.incomingVersion,
    incomingEventId: options.eventId,
  };
}

async function uniqueCollisions(conn, contract, entityType, entitySyncUuid, merged, event, incomingVersion) {
  const conflicts = [];
  for (const spec of contract.unique) {
    const values = spec.fields.map((field) => merged[field]);
    if (values.some((value) => value == null)) continue;
    const where = spec.fields.map((field) => `${quoteIdent(field)} = ?`).join(' AND ');
    const [rows] = await conn.execute(
      `SELECT t.* FROM ${quoteIdent(contract.table)} t
        WHERE ${where}
          AND t.sync_uuid IS DISTINCT FROM ?
          AND t.deleted_at IS NULL
        LIMIT 1`,
      [...values, entitySyncUuid]
    );
    if (rows.length === 0) continue;
    const existing = rows[0];
    const localVersion = Number(existing.record_version) || 1;
    if (spec.fields.length === 1) {
      const field = spec.fields[0];
      conflicts.push(singleConflict({
        entityType,
        entitySyncUuid,
        fieldName: field,
        localValue: existing[field],
        incomingValue: merged[field],
        localVersion,
        incomingVersion,
        eventId: event.eventId,
      }));
    } else {
      const localValues = {};
      const incomingValues = {};
      for (const field of spec.fields) {
        localValues[field] = existing[field];
        incomingValues[field] = merged[field];
      }
      conflicts.push(singleConflict({
        entityType,
        entitySyncUuid,
        fieldName: '*',
        localValue: localValues,
        incomingValue: incomingValues,
        localVersion,
        incomingVersion,
        eventId: event.eventId,
      }));
    }
  }
  return conflicts;
}

function normalizeEvent(event) {
  assertPlainObject(event, 'event');
  const eventId = assertUuid(event.eventId, 'event.eventId');
  const entityType = String(event.entityType || '');
  if (!CONTRACTS[entityType]) {
    throw new EventRejected(`Unsupported synchronized entity type: ${entityType}.`);
  }
  const entitySyncUuid = assertUuid(event.entitySyncUuid, 'event.entitySyncUuid');
  const operation = String(event.operation || '').toUpperCase();
  if (!OPERATIONS.includes(operation)) {
    throw new EventRejected(`Unsupported operation: ${operation}.`);
  }
  const baseVersion = event.baseVersion == null
    ? null
    : assertInteger(Number(event.baseVersion), 'event.baseVersion', 0);
  const originBranchId = assertInteger(Number(event.originBranchId), 'event.originBranchId', 0);
  const originInstallationId = assertUuid(event.originInstallationId, 'event.originInstallationId');
  return {
    eventId,
    entityType,
    entitySyncUuid,
    operation,
    baseVersion,
    payload: event.payload,
    sourceBranchId: originBranchId,
    sourceInstallationId: originInstallationId,
  };
}

async function applyInsert(conn, options) {
  const { contract, fields, createdAt, event, ownerBranchId, now } = options;
  if (contract.ownerOnly && event.sourceBranchId !== ownerBranchId) {
    throw new EventConflict(`${contract.table} may only be created by the owner installation.`);
  }
  const existing = await loadLocalRow(conn, contract, event.entitySyncUuid);
  if (existing) {
    if (existing.deleted_at != null) {
      throw new EventConflict('The entity UUID already exists locally as a deleted record.');
    }
    if (contract.scope === 'global') {
      assertOriginScope(contract, existing, event, ownerBranchId);
    } else if (contract.scope !== 'owner') {
      assertBranchScope(contract, existing, event, ownerBranchId);
    }
    const compare = await comparisonFields(conn, contract, existing, fields);
    const conflicts = compareFields({
      entityType: event.entityType,
      entitySyncUuid: event.entitySyncUuid,
      eventId: event.eventId,
      localFields: compare.local,
      incomingFields: compare.incoming,
      localVersion: Number(existing.record_version) || 1,
      incomingVersion: 1,
    });
    if (conflicts.length === 0) {
      return {
        status: 'APPLIED',
        alreadyApplied: true,
        localId: Number(existing[findDefinition(event.entityType).pk]),
        recordVersion: Number(existing.record_version) || 1,
      };
    }
    const recorded = await recordConflicts(conn, conflicts);
    return { status: 'CONFLICT', reason: 'Entity UUID already exists with different values.', conflicts: recorded.inserted };
  }

  await applyOwnership(conn, contract, fields, 'INSERT', null, event, ownerBranchId);
  const references = await resolveReferences(conn, contract, fields, event, ownerBranchId);

  const merged = { ...fields, ...references };
  const collisions = await uniqueCollisions(
    conn,
    contract,
    event.entityType,
    event.entitySyncUuid,
    merged,
    event,
    1
  );
  if (collisions.length > 0) {
    const recorded = await recordConflicts(conn, collisions);
    return { status: 'CONFLICT', reason: 'A unique business reference already exists locally.', conflicts: recorded.inserted };
  }

  const columns = ['sync_uuid', 'record_version', 'origin_branch_id', 'origin_installation_id'];
  const values = [event.entitySyncUuid, 1, event.sourceBranchId, event.sourceInstallationId];
  const createdValue = createdAt || now;
  for (const [key, value] of Object.entries(fields)) {
    if (Object.prototype.hasOwnProperty.call(contract.refs, key)) continue;
    columns.push(key);
    values.push(value);
  }
  for (const [column, value] of Object.entries(references)) {
    columns.push(column);
    values.push(value);
  }
  if (contract.createdAtColumn) {
    columns.push(contract.createdAtColumn);
    values.push(createdValue);
  }
  if (contract.updatedAtColumn) {
    columns.push(contract.updatedAtColumn);
    values.push(createdValue);
  }

  const sql = `INSERT INTO ${quoteIdent(contract.table)}
    (${columns.map(quoteIdent).join(', ')})
    VALUES (${columns.map(() => '?').join(', ')})`;
  const [result] = await conn.execute(sql, values);
  let localId = Number(result.insertId) || 0;
  if (!localId) {
    const stored = await loadLocalRow(conn, contract, event.entitySyncUuid);
    localId = stored ? Number(stored[findDefinition(event.entityType).pk]) : 0;
  }
  return { status: 'APPLIED', localId, recordVersion: 1 };
}

async function applyUpdate(conn, options) {
  const { contract, fields, event, ownerBranchId, now } = options;
  if (contract.appendOnly) {
    throw new EventConflict('Posted financial records are append-only; a reversal or adjustment event is required.');
  }
  if (contract.ownerOnly && event.sourceBranchId !== ownerBranchId) {
    throw new EventConflict(`${contract.table} may only be changed by the owner installation.`);
  }

  const row = await loadLocalRow(conn, contract, event.entitySyncUuid);
  if (!row) {
    throw new EventRejected('The entity was not found locally. Import its parent package first.');
  }
  if (row.deleted_at != null) {
    throw new EventRejected('The entity is deleted locally.');
  }
  if (contract.scope === 'global') {
    assertOriginScope(contract, row, event, ownerBranchId);
  } else {
    assertBranchScope(contract, row, event, ownerBranchId);
  }
  if (event.baseVersion == null) {
    throw new EventRejected('UPDATE events must carry a base version.');
  }
  if (event.baseVersion > (Number(row.record_version) || 1)) {
    throw new EventRejected('The base version is ahead of the local record; package ordering is invalid.');
  }

  await applyOwnership(conn, contract, fields, 'UPDATE', row, event, ownerBranchId);
  const references = await resolveReferences(conn, contract, fields, event, ownerBranchId);
  const localVersion = Number(row.record_version) || 1;

  if (event.baseVersion < localVersion) {
    const compare = await comparisonFields(conn, contract, row, fields);
    const conflicts = compareFields({
      entityType: event.entityType,
      entitySyncUuid: event.entitySyncUuid,
      eventId: event.eventId,
      localFields: compare.local,
      incomingFields: compare.incoming,
      localVersion,
      incomingVersion: event.baseVersion,
    });
    if (conflicts.length === 0) {
      return {
        status: 'APPLIED',
        alreadyApplied: true,
        localId: Number(row[findDefinition(event.entityType).pk]),
        recordVersion: localVersion,
      };
    }
    const recorded = await recordConflicts(conn, conflicts);
    return {
      status: 'CONFLICT',
      reason: 'The record changed locally after the event base version.',
      conflicts: recorded.inserted,
    };
  }

  const merged = {};
  for (const column of Object.keys(contract.columns)) {
    merged[column] = Object.prototype.hasOwnProperty.call(fields, column) ? fields[column] : row[column];
  }
  for (const [column, value] of Object.entries(references)) {
    merged[column] = value;
  }
  for (const ref of Object.values(contract.refs)) {
    if (!Object.prototype.hasOwnProperty.call(merged, ref.column)) {
      merged[ref.column] = row[ref.column];
    }
  }
  const collisions = await uniqueCollisions(
    conn,
    contract,
    event.entityType,
    event.entitySyncUuid,
    merged,
    event,
    localVersion + 1
  );
  if (collisions.length > 0) {
    const recorded = await recordConflicts(conn, collisions);
    return { status: 'CONFLICT', reason: 'A unique business reference already exists locally.', conflicts: recorded.inserted };
  }

  const assignments = [];
  const values = [];
  for (const [key, value] of Object.entries(fields)) {
    if (Object.prototype.hasOwnProperty.call(contract.refs, key)) continue;
    assignments.push(`${quoteIdent(key)} = ?`);
    values.push(value);
  }
  for (const [column, value] of Object.entries(references)) {
    assignments.push(`${quoteIdent(column)} = ?`);
    values.push(value);
  }
  assignments.push('record_version = ?');
  values.push(localVersion + 1);
  if (contract.updatedAtColumn) {
    assignments.push(`${quoteIdent(contract.updatedAtColumn)} = ?`);
    values.push(now);
  }
  values.push(event.entitySyncUuid);

  await conn.execute(
    `UPDATE ${quoteIdent(contract.table)}
        SET ${assignments.join(', ')}
      WHERE sync_uuid = ?`,
    values
  );
  return {
    status: 'APPLIED',
    localId: Number(row[findDefinition(event.entityType).pk]),
    recordVersion: localVersion + 1,
  };
}

async function applyDelete(conn, options) {
  const { contract, event, ownerBranchId, now } = options;
  if (contract.appendOnly) {
    throw new EventConflict('Posted financial records are append-only; a delete must be represented by a reversal event.');
  }
  if (contract.ownerOnly && event.sourceBranchId !== ownerBranchId) {
    throw new EventConflict(`${contract.table} may only be changed by the owner installation.`);
  }

  const row = await loadLocalRow(conn, contract, event.entitySyncUuid);
  if (!row) {
    throw new EventRejected('The entity was not found locally.');
  }
  if (contract.scope === 'global') {
    assertOriginScope(contract, row, event, ownerBranchId);
  } else {
    assertBranchScope(contract, row, event, ownerBranchId);
  }
  const localVersion = Number(row.record_version) || 1;

  if (row.deleted_at != null) {
    return {
      status: 'APPLIED',
      alreadyApplied: true,
      localId: Number(row[findDefinition(event.entityType).pk]),
      recordVersion: localVersion,
    };
  }
  if (event.baseVersion == null) {
    throw new EventRejected('DELETE events must carry a base version.');
  }
  if (event.baseVersion > localVersion) {
    throw new EventRejected('The base version is ahead of the local record; package ordering is invalid.');
  }
  if (event.baseVersion < localVersion) {
    const recorded = await recordConflicts(conn, [singleConflict({
      entityType: event.entityType,
      entitySyncUuid: event.entitySyncUuid,
      fieldName: '*',
      localValue: 'active',
      incomingValue: 'deleted',
      localVersion,
      incomingVersion: event.baseVersion,
      eventId: event.eventId,
    })]);
    return {
      status: 'CONFLICT',
      reason: 'The record changed locally after the delete base version.',
      conflicts: recorded.inserted,
    };
  }

  const assignments = ['deleted_at = ?', 'record_version = ?'];
  const values = [now, localVersion + 1];
  if (contract.updatedAtColumn) {
    assignments.push(`${quoteIdent(contract.updatedAtColumn)} = ?`);
    values.push(now);
  }
  values.push(event.entitySyncUuid);
  await conn.execute(
    `UPDATE ${quoteIdent(contract.table)} SET ${assignments.join(', ')} WHERE sync_uuid = ?`,
    values
  );
  return {
    status: 'APPLIED',
    localId: Number(row[findDefinition(event.entityType).pk]),
    recordVersion: localVersion + 1,
  };
}

// Apply one inbox event inside the caller's transaction. Returns APPLIED or
// CONFLICT. Throws EventRejected for invalid or unfulfillable events; the
// caller rolls back the event savepoint and records the rejection.
async function applyInboxEvent(conn, options) {
  assertPlainObject(options, 'options');
  const { event, ownerBranchId, now } = options;
  const normalized = normalizeEvent(event);
  const contract = getContract(normalized.entityType);
  const { fields, createdAt } = normalizePayload(contract, normalized.payload, normalized.operation);

  const context = {
    contract,
    fields,
    createdAt,
    event: normalized,
    ownerBranchId: ownerBranchId == null ? null : Number(ownerBranchId),
    now: now == null ? philippineTimestamp(new Date()) : normalizeTimestamp(now, 'now'),
  };

  let outcome;
  if (normalized.operation === 'INSERT') outcome = await applyInsert(conn, context);
  else if (normalized.operation === 'UPDATE') outcome = await applyUpdate(conn, context);
  else outcome = await applyDelete(conn, context);

  return {
    eventId: normalized.eventId,
    entityType: normalized.entityType,
    entitySyncUuid: normalized.entitySyncUuid,
    ...outcome,
  };
}

function rowToEvent(row) {
  return {
    eventId: row.event_id,
    entityType: row.entity_type,
    entitySyncUuid: row.entity_sync_uuid,
    operation: row.operation,
    baseVersion: row.base_version == null ? null : Number(row.base_version),
    payload: row.payload,
    originBranchId: row.origin_branch_id == null ? null : Number(row.origin_branch_id),
    originInstallationId: row.origin_installation_id
      ? String(row.origin_installation_id).toLowerCase()
      : null,
  };
}

function sanitizeError(error) {
  const text = error && error.message ? String(error.message) : 'Unknown event failure.';
  return text.length > 1000 ? `${text.slice(0, 1000)}…` : text;
}

async function packageStatusCounts(conn, packageId) {
  const [rows] = await conn.execute(
    `SELECT status, COUNT(*) AS cnt
       FROM sync_inbox
      WHERE package_id = ?
      GROUP BY status`,
    [packageId]
  );
  const counts = { APPLIED: 0, RECEIVED: 0, CONFLICT: 0, REJECTED: 0 };
  for (const row of rows) counts[row.status] = Number(row.cnt);
  return counts;
}

// Apply every still-RECEIVED event of an inbound package. Safe to call again:
// completed events are skipped and the package report is returned unchanged.
async function applyPackage(pool, options = {}) {
  assertPlainObject(options, 'options');
  assertAllowedKeys(options, OPTION_KEYS, 'options');
  if (options.dryRun != null && typeof options.dryRun !== 'boolean') {
    throw new Error('options.dryRun must be a boolean.');
  }
  const packageId = assertUuid(options.packageId, 'options.packageId');
  let ownerBranchId = null;
  if (options.ownerBranchId != null) {
    ownerBranchId = assertInteger(Number(options.ownerBranchId), 'options.ownerBranchId', 1);
  }
  const applyNow = options.now == null
    ? philippineTimestamp(new Date())
    : normalizeTimestamp(options.now, 'options.now');
  const dryRun = options.dryRun === true;

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [packageRows] = await conn.execute(
      `SELECT package_id, direction, status
         FROM sync_packages
        WHERE package_id = ?
        FOR UPDATE`,
      [packageId]
    );
    if (packageRows.length === 0) {
      throw new Error(`Package ${packageId} was not found.`);
    }
    const packageRow = packageRows[0];
    if (packageRow.direction !== 'INBOUND') {
      throw new Error(`Package ${packageId} is not an inbound package.`);
    }
    if (!['RECEIVED', 'IMPORTED', 'ACKED'].includes(packageRow.status)) {
      throw new Error(`Package ${packageId} has status ${packageRow.status} and cannot be applied.`);
    }

    const [inboxRows] = await conn.execute(
      `SELECT id, event_id, entity_type, entity_sync_uuid, operation,
              base_version, payload, origin_branch_id, origin_installation_id,
              status
         FROM sync_inbox
        WHERE package_id = ?
        ORDER BY id
        FOR UPDATE`,
      [packageId]
    );
    if (inboxRows.length === 0) {
      throw new Error(`Package ${packageId} has no staged events.`);
    }

    if (ownerBranchId == null) {
      ownerBranchId = await resolveOwnerBranch(conn);
    }

    const events = [];
    let processed = 0;
    for (const row of inboxRows) {
      if (row.status !== 'RECEIVED') continue;
      processed++;
      const event = rowToEvent(row);
      await conn.execute('SAVEPOINT sync_event_sp');
      try {
        const outcome = await applyInboxEvent(conn, { event, ownerBranchId, now: applyNow });
        if (outcome.status === 'APPLIED') {
          await conn.execute(
            `UPDATE sync_inbox
                SET status = 'APPLIED', error = NULL, applied_at = ?
              WHERE id = ?`,
            [applyNow, row.id]
          );
        } else {
          await conn.execute(
            `UPDATE sync_inbox
                SET status = 'CONFLICT', error = ?, applied_at = NULL
              WHERE id = ?`,
            [outcome.reason || 'Conflict requires review.', row.id]
          );
        }
        await conn.execute('RELEASE SAVEPOINT sync_event_sp');
        events.push(outcome);
      } catch (error) {
        await conn.execute('ROLLBACK TO SAVEPOINT sync_event_sp');
        const status = error instanceof EventConflict ? 'CONFLICT' : 'REJECTED';
        const reason = sanitizeError(error);
        let conflicts = 0;
        if (status === 'CONFLICT') {
          const recorded = await recordConflicts(conn, [{
            entityType: event.entityType,
            entitySyncUuid: event.entitySyncUuid,
            fieldName: '*',
            localValue: null,
            incomingValue: reason,
            localVersion: null,
            incomingVersion: event.baseVersion == null ? null : Number(event.baseVersion),
            incomingEventId: event.eventId,
          }]);
          conflicts = recorded.inserted;
        }
        await conn.execute(
          `UPDATE sync_inbox
              SET status = ?, error = ?, applied_at = NULL
            WHERE id = ?`,
          [status, reason, row.id]
        );
        await conn.execute('RELEASE SAVEPOINT sync_event_sp');
        events.push({
          eventId: event.eventId,
          entityType: event.entityType,
          entitySyncUuid: event.entitySyncUuid,
          status,
          reason,
          conflicts,
        });
      }
    }

    const counts = await packageStatusCounts(conn, packageId);
    const imported = counts.APPLIED + counts.CONFLICT > 0;
    const nextStatus = counts.RECEIVED > 0
      ? packageRow.status
      : imported
        ? (packageRow.status === 'ACKED' ? 'ACKED' : 'IMPORTED')
        : 'REJECTED';
    if (nextStatus !== packageRow.status) {
      await conn.execute(
        `UPDATE sync_packages
            SET status = ?, updated_at = CURRENT_TIMESTAMP
          WHERE package_id = ?`,
        [nextStatus, packageId]
      );
    }

    if (dryRun) {
      await conn.rollback();
    } else {
      await conn.commit();
    }
    return {
      ok: true,
      packageId,
      ownerBranchId,
      dryRun,
      duplicateImport: !dryRun && processed === 0,
      processed,
      applied: counts.APPLIED,
      conflicts: counts.CONFLICT,
      rejected: counts.REJECTED,
      remaining: counts.RECEIVED,
      packageStatus: nextStatus,
      events,
    };
  } catch (error) {
    try { await conn.rollback(); } catch (_) { /* ignore */ }
    throw error;
  } finally {
    conn.release();
  }
}

module.exports = {
  PH_TIME_ZONE,
  EventRejected,
  EventConflict,
  philippineTimestamp,
  applyInboxEvent,
  applyPackage,
};
