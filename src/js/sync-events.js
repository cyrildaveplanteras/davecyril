// Outbox event primitives for the GoldenHope sync migration.
//
// The running application does not call these yet. They define the event shape
// that the Phase 3 write path will append inside the same transaction as the
// business row, so a crash can never commit a row without its outbox event.
//
// appendOutboxEvent() is idempotent on event_id. Retrying the same event is a
// no-op; a different event_id for the same entity is a separate event.

const crypto = require('crypto');
const { SYNC_ENTITY_DEFS } = require('./sync-uuid');

const ENTITY_TYPES = new Set(SYNC_ENTITY_DEFS.map((def) => def.entityType));
const OPERATIONS = new Set(['INSERT', 'UPDATE', 'DELETE', 'UPSERT']);
const OUTBOX_STATUSES = new Set(['PENDING', 'PACKAGED', 'SENT', 'ACKED', 'FAILED']);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value) {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

function optionalUuid(value, name) {
  if (value == null || value === '') return null;
  const text = String(value).trim();
  if (!isUuid(text)) throw new Error(`${name} must be a UUID.`);
  return text;
}

function optionalInteger(value, name, minimum) {
  if (value == null || value === '') return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number < minimum) {
    throw new Error(`${name} must be an integer >= ${minimum}.`);
  }
  return number;
}

function normalizePayload(payload) {
  if (payload == null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('payload must be a JSON object.');
  }
  const prototype = Object.getPrototypeOf(payload);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error('payload must be a plain JSON object.');
  }
  try {
    const text = JSON.stringify(payload);
    if (!text) throw new Error('payload is empty.');
    return { value: payload, text };
  } catch (error) {
    throw new Error(`payload is not JSON-serializable: ${error.message}`);
  }
}

function buildOutboxEvent(options = {}) {
  const entityType = String(options.entityType == null ? '' : options.entityType).trim();
  if (!ENTITY_TYPES.has(entityType)) {
    throw new Error(`Unknown entity type: ${JSON.stringify(options.entityType)}.`);
  }

  const operation = String(options.operation == null ? '' : options.operation).trim().toUpperCase();
  if (!OPERATIONS.has(operation)) {
    throw new Error(`Unknown operation: ${JSON.stringify(options.operation)}.`);
  }

  const entitySyncUuid = optionalUuid(options.entitySyncUuid, 'entitySyncUuid');
  if (!entitySyncUuid) throw new Error('entitySyncUuid is required.');

  const eventId = options.eventId == null || options.eventId === ''
    ? crypto.randomUUID()
    : optionalUuid(options.eventId, 'eventId');
  if (!eventId) throw new Error('eventId is required.');

  const payload = normalizePayload(options.payload);
  const baseVersion = optionalInteger(options.baseVersion, 'baseVersion', 0);
  const entityLegacyId = optionalInteger(options.entityLegacyId, 'entityLegacyId', 0);
  const originBranchId = optionalInteger(options.originBranchId, 'originBranchId', 0);
  const actorUserId = optionalInteger(options.actorUserId, 'actorUserId', 0);
  const originInstallationId = optionalUuid(options.originInstallationId, 'originInstallationId');

  return {
    eventId,
    entityType,
    entitySyncUuid,
    entityLegacyId,
    operation,
    baseVersion,
    payload: payload.value,
    payloadJson: payload.text,
    originBranchId,
    originInstallationId,
    actorUserId,
  };
}

// Caller must already be in a transaction that also writes the business row.
// Duplicate event_id values are ignored, which makes retries safe.
async function appendOutboxEvent(conn, options) {
  const event = buildOutboxEvent(options);
  const [result] = await conn.execute(
    `INSERT INTO sync_outbox
       (event_id, entity_type, entity_sync_uuid, entity_legacy_id, operation,
        base_version, payload, origin_branch_id, origin_installation_id, actor_user_id)
     VALUES (?,?,?,?,?,?,?::jsonb,?,?,?)
     ON CONFLICT (event_id) DO NOTHING`,
    [
      event.eventId,
      event.entityType,
      event.entitySyncUuid,
      event.entityLegacyId,
      event.operation,
      event.baseVersion,
      event.payloadJson,
      event.originBranchId,
      event.originInstallationId,
      event.actorUserId,
    ]
  );
  return {
    inserted: Number(result.affectedRows) === 1,
    eventId: event.eventId,
    event,
  };
}

async function getPendingOutbox(conn, limit = 100) {
  const value = optionalInteger(limit, 'limit', 1);
  if (value == null) throw new Error('limit is required.');
  const [rows] = await conn.execute(
    `SELECT id, event_id, entity_type, entity_sync_uuid, entity_legacy_id, operation,
            base_version, payload, origin_branch_id, origin_installation_id, actor_user_id,
            occurred_at, status, package_id, attempts, last_error, created_at
     FROM sync_outbox
     WHERE status = 'PENDING'
     ORDER BY id
     LIMIT ?`,
    [value]
  );
  return rows;
}

module.exports = {
  ENTITY_TYPES,
  OPERATIONS,
  OUTBOX_STATUSES,
  isUuid,
  buildOutboxEvent,
  appendOutboxEvent,
  getPendingOutbox,
};
