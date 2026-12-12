// Conflict detection and review records for GoldenHope synchronization.
//
// The importer never resolves a conflict silently. detectFieldConflicts() is a
// pure comparison of an incoming event against the current local row; the
// caller passes only the fields the event actually carries. When the incoming
// base version is older than the local record version, every differing field is
// recorded for owner review.
//
// recordConflicts() is idempotent on (entity, uuid, field, incoming event).
// resolveConflict() records the reviewer's decision; it deliberately does not
// rewrite business data. KEEP_LOCAL needs no further action. ACCEPT_INCOMING and
// MANUAL still require a later corrective event, so the decision alone can
// never change a financial row.
//
// This module is not wired into main.js. sync.enabled stays false.

const { SYNC_ENTITY_DEFS } = require('./sync-uuid');

const ENTITY_TYPES = new Set(SYNC_ENTITY_DEFS.map((def) => def.entityType));
const RESOLUTIONS = ['PENDING', 'KEEP_LOCAL', 'ACCEPT_INCOMING', 'MANUAL'];
const DECISIONS = ['KEEP_LOCAL', 'ACCEPT_INCOMING', 'MANUAL'];
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FIELD_PATTERN = /^(\*|[A-Za-z_][A-Za-z0-9_]{0,99})$/;

const CONFLICT_KEYS = [
  'entityType',
  'entitySyncUuid',
  'fieldName',
  'localValue',
  'incomingValue',
  'localVersion',
  'incomingVersion',
  'incomingEventId',
];
const OPTION_KEYS = ['id', 'resolution', 'resolvedBy', 'now'];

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

function assertEntityType(value) {
  if (typeof value !== 'string' || !ENTITY_TYPES.has(value)) {
    throw new Error(`Unknown synchronized entity type: ${JSON.stringify(value)}.`);
  }
  return value;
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

// Values in sync_conflicts are TEXT. Dates are normalised to ISO UTC, objects
// to JSON, and everything else to its string form. null is preserved.
function valueToText(value) {
  if (value == null) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return String(value);
    return value.toISOString();
  }
  if (Buffer.isBuffer(value)) return value.toString('base64');
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch (_) {
      return String(value);
    }
  }
  return String(value);
}

function comparable(value) {
  if (value == null) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === 'number') return String(value);
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Buffer.isBuffer(value)) return value.toString('base64');
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch (_) {
      return String(value);
    }
  }
  return String(value);
}

function sameValue(local, incoming) {
  const a = comparable(local);
  const b = comparable(incoming);
  if (a === b) return true;
  // PostgreSQL numerics arrive as strings; treat "5.00" and "5" as equal.
  if (a != null && b != null) {
    const na = Number(a);
    const nb = Number(b);
    if (!Number.isNaN(na) && !Number.isNaN(nb) && a.trim() !== '' && b.trim() !== '') {
      return na === nb;
    }
  }
  return false;
}

function normalizeConflict(value, index) {
  const name = `conflicts[${index}]`;
  assertPlainObject(value, name);
  assertAllowedKeys(value, CONFLICT_KEYS, name);
  const entityType = assertEntityType(value.entityType);
  const entitySyncUuid = assertUuid(value.entitySyncUuid, `${name}.entitySyncUuid`);
  const fieldName = String(value.fieldName == null ? '' : value.fieldName);
  if (!FIELD_PATTERN.test(fieldName)) {
    throw new Error(`${name}.fieldName is invalid.`);
  }
  const incomingEventId = assertUuid(value.incomingEventId, `${name}.incomingEventId`);
  const localVersion = value.localVersion == null
    ? null
    : assertInteger(Number(value.localVersion), `${name}.localVersion`, 0);
  const incomingVersion = value.incomingVersion == null
    ? null
    : assertInteger(Number(value.incomingVersion), `${name}.incomingVersion`, 0);
  return {
    entityType,
    entitySyncUuid,
    fieldName,
    localValue: valueToText(value.localValue),
    incomingValue: valueToText(value.incomingValue),
    localVersion,
    incomingVersion,
    incomingEventId,
  };
}

// Compare only the fields the incoming event carries. Returns an empty array
// when the incoming base version is current enough, or when every field is
// already equal. The caller decides whether to quarantine the event.
function detectFieldConflicts(options = {}) {
  assertPlainObject(options, 'options');
  assertAllowedKeys(
    options,
    [
      'entityType',
      'entitySyncUuid',
      'localRow',
      'incomingFields',
      'localVersion',
      'incomingBaseVersion',
      'incomingEventId',
    ],
    'options'
  );
  const entityType = assertEntityType(options.entityType);
  const entitySyncUuid = assertUuid(options.entitySyncUuid, 'options.entitySyncUuid');
  const incomingEventId = assertUuid(options.incomingEventId, 'options.incomingEventId');
  assertPlainObject(options.localRow, 'options.localRow');
  assertPlainObject(options.incomingFields, 'options.incomingFields');
  const localVersion = assertInteger(Number(options.localVersion), 'options.localVersion', 0);
  if (options.incomingBaseVersion == null) {
    throw new Error('options.incomingBaseVersion is required for conflict detection.');
  }
  const incomingBaseVersion = assertInteger(
    Number(options.incomingBaseVersion),
    'options.incomingBaseVersion',
    0
  );

  if (incomingBaseVersion >= localVersion) return [];

  const conflicts = [];
  for (const [fieldName, incomingValue] of Object.entries(options.incomingFields)) {
    if (!FIELD_PATTERN.test(fieldName) || fieldName === '*') {
      throw new Error(`Incoming field name is invalid: ${fieldName}.`);
    }
    const localValue = options.localRow[fieldName];
    if (sameValue(localValue, incomingValue)) continue;
    conflicts.push({
      entityType,
      entitySyncUuid,
      fieldName,
      localValue: valueToText(localValue),
      incomingValue: valueToText(incomingValue),
      localVersion,
      incomingVersion: incomingBaseVersion,
      incomingEventId,
    });
  }
  return conflicts;
}

async function recordConflicts(conn, conflicts) {
  if (!Array.isArray(conflicts)) throw new Error('conflicts must be an array.');
  let inserted = 0;
  for (let index = 0; index < conflicts.length; index++) {
    const conflict = normalizeConflict(conflicts[index], index);
    const [result] = await conn.execute(
      `INSERT INTO sync_conflicts
         (entity_type, entity_sync_uuid, field_name, local_value, incoming_value,
          local_version, incoming_version, incoming_event_id)
       VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT (entity_type, entity_sync_uuid, field_name, incoming_event_id) DO NOTHING`,
      [
        conflict.entityType,
        conflict.entitySyncUuid,
        conflict.fieldName,
        conflict.localValue,
        conflict.incomingValue,
        conflict.localVersion,
        conflict.incomingVersion,
        conflict.incomingEventId,
      ]
    );
    inserted += Number(result.affectedRows) === 1 ? 1 : 0;
  }
  return { inserted, received: conflicts.length };
}

function timestampToIso(value) {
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

function rowToConflict(row) {
  return {
    id: Number(row.id),
    entityType: row.entity_type,
    entitySyncUuid: String(row.entity_sync_uuid).toLowerCase(),
    fieldName: row.field_name,
    localValue: row.local_value,
    incomingValue: row.incoming_value,
    localVersion: row.local_version == null ? null : Number(row.local_version),
    incomingVersion: row.incoming_version == null ? null : Number(row.incoming_version),
    incomingEventId: row.incoming_event_id,
    resolution: row.resolution,
    resolvedBy: row.resolved_by == null ? null : Number(row.resolved_by),
    resolvedAt: timestampToIso(row.resolved_at),
    createdAt: timestampToIso(row.created_at),
  };
}

async function loadConflicts(pool, options = {}) {
  assertPlainObject(options, 'options');
  assertAllowedKeys(options, ['resolution', 'entityType', 'entitySyncUuid', 'limit'], 'options');
  const where = [];
  const params = [];
  if (options.resolution != null) {
    const resolution = String(options.resolution).toUpperCase();
    if (!RESOLUTIONS.includes(resolution)) {
      throw new Error(`options.resolution must be one of ${RESOLUTIONS.join(', ')}.`);
    }
    where.push('resolution = ?');
    params.push(resolution);
  }
  if (options.entityType != null) {
    where.push('entity_type = ?');
    params.push(assertEntityType(options.entityType));
  }
  if (options.entitySyncUuid != null) {
    where.push('entity_sync_uuid = ?');
    params.push(assertUuid(options.entitySyncUuid, 'options.entitySyncUuid'));
  }
  let limit = 1000;
  if (options.limit != null) {
    limit = Number(options.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 10000) {
      throw new Error('options.limit must be 1-10000.');
    }
  }
  const [rows] = await pool.execute(
    `SELECT id, entity_type, entity_sync_uuid, field_name, local_value, incoming_value,
            local_version, incoming_version, incoming_event_id, resolution,
            resolved_by, resolved_at, created_at
       FROM sync_conflicts
       ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY id ASC
      LIMIT ${limit}`,
    params
  );
  return rows.map(rowToConflict);
}

async function resolveConflict(pool, options = {}) {
  assertPlainObject(options, 'options');
  assertAllowedKeys(options, OPTION_KEYS, 'options');
  const id = Number(options.id);
  if (!Number.isInteger(id) || id < 1) throw new Error('options.id must be a positive integer.');
  const resolution = String(options.resolution == null ? '' : options.resolution).toUpperCase();
  if (!DECISIONS.includes(resolution)) {
    throw new Error(`options.resolution must be one of ${DECISIONS.join(', ')}.`);
  }
  const resolvedBy = assertInteger(Number(options.resolvedBy), 'options.resolvedBy', 1);
  let resolvedAt = null;
  if (options.now != null) {
    const date = options.now instanceof Date ? options.now : new Date(options.now);
    if (Number.isNaN(date.getTime())) throw new Error('options.now is not a valid timestamp.');
    resolvedAt = date.toISOString().replace('T', ' ').replace('Z', '');
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.execute(
      `SELECT id, entity_type, entity_sync_uuid, field_name, local_value, incoming_value,
              local_version, incoming_version, incoming_event_id, resolution,
              resolved_by, resolved_at, created_at
         FROM sync_conflicts WHERE id = ? FOR UPDATE`,
      [id]
    );
    if (rows.length === 0) throw new Error(`Conflict ${id} was not found.`);
    const current = rowToConflict(rows[0]);
    if (current.resolution !== 'PENDING') {
      await conn.commit();
      return { resolved: false, alreadyResolved: true, conflict: current };
    }
    await conn.execute(
      `UPDATE sync_conflicts
          SET resolution = ?,
              resolved_by = ?,
              resolved_at = COALESCE(?::timestamp, CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
        WHERE id = ?`,
      [resolution, resolvedBy, resolvedAt, id]
    );
    const [after] = await conn.execute(
      `SELECT id, entity_type, entity_sync_uuid, field_name, local_value, incoming_value,
              local_version, incoming_version, incoming_event_id, resolution,
              resolved_by, resolved_at, created_at
         FROM sync_conflicts WHERE id = ?`,
      [id]
    );
    await conn.commit();
    return { resolved: true, alreadyResolved: false, conflict: rowToConflict(after[0]) };
  } catch (error) {
    try { await conn.rollback(); } catch (_) { /* ignore */ }
    throw error;
  } finally {
    conn.release();
  }
}

async function countPendingConflicts(pool) {
  const [rows] = await pool.execute(
    "SELECT COUNT(*) AS cnt FROM sync_conflicts WHERE resolution = 'PENDING'"
  );
  return Number(rows[0] && rows[0].cnt);
}

module.exports = {
  RESOLUTIONS,
  DECISIONS,
  valueToText,
  sameValue,
  detectFieldConflicts,
  recordConflicts,
  loadConflicts,
  resolveConflict,
  countPendingConflicts,
};
