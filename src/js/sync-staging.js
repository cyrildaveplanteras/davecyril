// Inbound package staging for GoldenHope synchronization.
//
// Staging is the first write after a package has been fully validated:
//
//   parsePackage()  -> signature/trust/planImport() -> stageInboundPackage()
//
// stageInboundPackage() only writes bookkeeping rows. It never touches a
// business table. Each event is copied into sync_inbox with a unique event_id,
// and the package is recorded once in sync_packages. Re-staging the same
// package is therefore a safe no-op.
//
// A package id that is already recorded with different provenance (sender,
// direction, or file digest) is rejected instead of overwritten. The applier
// is a separate step and depends on the statuses written here.
//
// This module is not wired into main.js. sync.enabled stays false.

const { PACKAGE_TYPES } = require('./sync-import');
const { SYNC_ENTITY_DEFS } = require('./sync-uuid');

const ENTITY_TYPES = new Set(SYNC_ENTITY_DEFS.map((def) => def.entityType));
const INBOX_OPERATIONS = ['INSERT', 'UPDATE', 'DELETE', 'UPSERT'];
const INBOX_STATUSES = ['RECEIVED', 'APPLIED', 'CONFLICT', 'REJECTED'];
const PACKAGE_STATUSES = ['CREATED', 'SENT', 'RECEIVED', 'IMPORTED', 'ACKED', 'REJECTED'];
const OPTION_KEYS = ['manifest', 'plan', 'receiver', 'file', 'now'];
const FILE_KEYS = ['fileName', 'fileSha256', 'signature'];
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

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

function assertIsoUtc(value, name) {
  if (typeof value !== 'string' || !ISO_UTC_PATTERN.test(value) || Number.isNaN(Date.parse(value))) {
    throw new Error(`${name} must be an ISO-8601 UTC timestamp ending in Z.`);
  }
  return value;
}

function optionalTimestamp(value, name) {
  if (value == null) return null;
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw new Error(`${name} must be a timestamp.`);
  }
  return value;
}

function normalizeReceiver(value) {
  if (value == null) return { installationId: null, branchId: null };
  assertPlainObject(value, 'receiver');
  assertAllowedKeys(value, ['installationId', 'branchId'], 'receiver');
  const installationId = value.installationId == null
    ? null
    : assertUuid(value.installationId, 'receiver.installationId');
  const branchId = value.branchId == null
    ? null
    : assertInteger(Number(value.branchId), 'receiver.branchId', 1);
  if (installationId == null && branchId == null) {
    throw new Error('receiver must identify an installation or a branch.');
  }
  return { installationId, branchId };
}

function normalizeFile(value) {
  if (value == null) return { fileName: null, fileSha256: null, signature: null };
  assertPlainObject(value, 'file');
  assertAllowedKeys(value, FILE_KEYS, 'file');
  const fileName = value.fileName == null ? null : String(value.fileName);
  if (fileName != null && (fileName.length === 0 || fileName.length > 260)) {
    throw new Error('file.fileName must be 1-260 characters.');
  }
  const fileSha256 = value.fileSha256 == null ? null : String(value.fileSha256).toLowerCase();
  if (fileSha256 != null && !SHA256_PATTERN.test(fileSha256)) {
    throw new Error('file.fileSha256 must be 64 lowercase hex characters.');
  }
  const signature = value.signature == null ? null : String(value.signature);
  if (signature != null && (signature.length === 0 || signature.length > 20000)) {
    throw new Error('file.signature must be 1-20000 characters.');
  }
  return { fileName, fileSha256, signature };
}

function validatePlan(manifest, plan) {
  assertPlainObject(manifest, 'manifest');
  assertPlainObject(plan, 'plan');
  if (plan.ok !== true) throw new Error('plan must be a successful import plan.');
  const packageId = assertUuid(manifest.packageId, 'manifest.packageId');
  if (packageId !== assertUuid(plan.packageId, 'plan.packageId')) {
    throw new Error('plan.packageId does not match manifest.packageId.');
  }
  if (!PACKAGE_TYPES.includes(manifest.packageType)) {
    throw new Error('manifest.packageType is not supported.');
  }
  if (!Array.isArray(plan.orderedEvents)) throw new Error('plan.orderedEvents must be an array.');
  if (plan.orderedEvents.length !== manifest.eventCount) {
    throw new Error('plan.orderedEvents does not match manifest.eventCount.');
  }
  assertPlainObject(plan.sender, 'plan.sender');
  assertUuid(plan.sender.installationId, 'plan.sender.installationId');
  const sourceInstallationId = assertUuid(
    manifest.sourceInstallationId,
    'manifest.sourceInstallationId'
  );
  if (plan.sender.installationId.toLowerCase() !== sourceInstallationId) {
    throw new Error('plan.sender.installationId does not match the manifest source.');
  }
  if (Number(plan.sender.branchId) !== Number(manifest.sourceBranchId)) {
    throw new Error('plan.sender.branchId does not match the manifest source.');
  }
  assertPlainObject(manifest.intendedRecipient, 'manifest.intendedRecipient');

  const seen = new Set();
  const events = plan.orderedEvents.map((event, index) => {
    assertPlainObject(event, `plan.orderedEvents[${index}]`);
    const eventId = assertUuid(event.eventId, `plan.orderedEvents[${index}].eventId`);
    if (seen.has(eventId)) throw new Error(`Duplicate event id in plan: ${eventId}.`);
    seen.add(eventId);
    assertUuid(event.entityId, `plan.orderedEvents[${index}].entityId`);
    if (!isPlainObject(event.payload)) {
      throw new Error(`plan.orderedEvents[${index}].payload must be an object.`);
    }
    if (!ENTITY_TYPES.has(event.entityType)) {
      throw new Error(`plan.orderedEvents[${index}].entityType is not synchronized.`);
    }
    if (event.baseVersion != null && (!Number.isInteger(event.baseVersion) || event.baseVersion < 0)) {
      throw new Error(`plan.orderedEvents[${index}].baseVersion must be an integer >= 0.`);
    }
    if (!Array.isArray(event.dependencies)) {
      throw new Error(`plan.orderedEvents[${index}].dependencies must be an array.`);
    }
    assertIsoUtc(event.occurredAtUtc, `plan.orderedEvents[${index}].occurredAtUtc`);
    if (!INBOX_OPERATIONS.includes(event.operation)) {
      throw new Error(`plan.orderedEvents[${index}].operation is not supported.`);
    }
    if (Number(event.sourceBranchId) !== Number(manifest.sourceBranchId)) {
      throw new Error(`plan.orderedEvents[${index}] source branch does not match the manifest.`);
    }
    if (event.sourceDeviceId !== manifest.sourceDeviceId) {
      throw new Error(`plan.orderedEvents[${index}] source device does not match the manifest.`);
    }
    return { ...event, eventId };
  });

  return {
    packageId,
    packageType: manifest.packageType,
    sourceInstallationId,
    sourceBranchId: assertInteger(Number(manifest.sourceBranchId), 'manifest.sourceBranchId'),
    sourceDeviceId: manifest.sourceDeviceId,
    intendedRecipient: {
      installationId: manifest.intendedRecipient.installationId == null
        ? null
        : assertUuid(manifest.intendedRecipient.installationId, 'manifest.intendedRecipient.installationId'),
      branchId: manifest.intendedRecipient.branchId == null
        ? null
        : assertInteger(Number(manifest.intendedRecipient.branchId), 'manifest.intendedRecipient.branchId'),
    },
    events,
  };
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

function rowToPackage(row) {
  return {
    packageId: row.package_id,
    direction: row.direction,
    status: row.status,
    fromInstallationId: row.from_installation_id ? String(row.from_installation_id).toLowerCase() : null,
    fromBranchId: row.from_branch_id == null ? null : Number(row.from_branch_id),
    fileSha256: row.file_sha256 || null,
  };
}

async function findPackage(conn, packageId) {
  const [rows] = await conn.execute(
    `SELECT package_id, direction, status, from_installation_id, from_branch_id, file_sha256
       FROM sync_packages WHERE package_id = ?`,
    [packageId]
  );
  return rows.length > 0 ? rowToPackage(rows[0]) : null;
}

function assertSamePackage(existing, validated, fileSha256) {
  if (existing.direction !== 'INBOUND') {
    throw new Error(`Package ${validated.packageId} is already recorded with direction ${existing.direction}.`);
  }
  if (existing.fromInstallationId !== validated.sourceInstallationId) {
    throw new Error(`Package ${validated.packageId} is already recorded from a different installation.`);
  }
  if (existing.fromBranchId !== validated.sourceBranchId) {
    throw new Error(`Package ${validated.packageId} is already recorded from a different branch.`);
  }
  if (existing.fileSha256 && fileSha256 && existing.fileSha256 !== fileSha256) {
    throw new Error(`Package ${validated.packageId} is already recorded with a different file digest.`);
  }
}

// Stage a validated package. The caller must already have verified the envelope
// signature and run planImport(). Returns counts only; no private data.
async function stageInboundPackage(pool, options = {}) {
  assertPlainObject(options, 'options');
  assertAllowedKeys(options, OPTION_KEYS, 'options');
  const { manifest, plan } = options;
  const validated = validatePlan(manifest, plan);
  const receiver = normalizeReceiver(options.receiver);
  const file = normalizeFile(options.file);
  const now = options.now == null ? new Date().toISOString() : assertIsoUtc(options.now, 'options.now');

  // Prefer the receiver's own identity when supplied; otherwise fall back to
  // the manifest's intended recipient, which the planner already matched.
  const toInstallationId = receiver.installationId || validated.intendedRecipient.installationId;
  const toBranchId = receiver.branchId || validated.intendedRecipient.branchId;

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const existing = await findPackage(conn, validated.packageId);
    if (existing) {
      assertSamePackage(existing, validated, file.fileSha256);
      await conn.commit();
      return {
        ok: true,
        duplicatePackage: true,
        packageId: validated.packageId,
        packageStatus: existing.status,
        received: 0,
        duplicates: validated.events.length,
        eventIds: [],
      };
    }

    const firstEventAt = validated.events.reduce(
      (min, event) => (min == null || event.occurredAtUtc < min ? event.occurredAtUtc : min),
      null
    );
    const lastEventAt = validated.events.reduce(
      (max, event) => (max == null || event.occurredAtUtc > max ? event.occurredAtUtc : max),
      null
    );

    const [packageResult] = await conn.execute(
      `INSERT INTO sync_packages
         (package_id, direction, from_installation_id, from_branch_id,
          to_installation_id, to_branch_id, file_name, file_sha256, signature,
          record_count, first_event_at, last_event_at, status)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT (package_id) DO NOTHING`,
      [
        validated.packageId,
        'INBOUND',
        validated.sourceInstallationId,
        validated.sourceBranchId,
        toInstallationId,
        toBranchId,
        file.fileName,
        file.fileSha256,
        file.signature,
        validated.events.length,
        optionalTimestamp(firstEventAt, 'firstEventAt'),
        optionalTimestamp(lastEventAt, 'lastEventAt'),
        'RECEIVED',
      ]
    );

    if (Number(packageResult.affectedRows) === 0) {
      const raced = await findPackage(conn, validated.packageId);
      if (!raced) throw new Error('Package row disappeared after a conflicting insert.');
      assertSamePackage(raced, validated, file.fileSha256);
      await conn.commit();
      return {
        ok: true,
        duplicatePackage: true,
        packageId: validated.packageId,
        packageStatus: raced.status,
        received: 0,
        duplicates: validated.events.length,
        eventIds: [],
      };
    }

    const insertedEventIds = [];
    for (const event of validated.events) {
      const payloadJson = JSON.stringify(event.payload);
      const [result] = await conn.execute(
        `INSERT INTO sync_inbox
           (event_id, package_id, entity_type, entity_sync_uuid, operation,
            base_version, payload, origin_branch_id, origin_installation_id, status)
         VALUES (?,?,?,?,?,?,?::jsonb,?,?,?)
         ON CONFLICT (event_id) DO NOTHING`,
        [
          event.eventId,
          validated.packageId,
          event.entityType,
          event.entityId,
          event.operation,
          event.baseVersion == null ? null : Number(event.baseVersion),
          payloadJson,
          validated.sourceBranchId,
          validated.sourceInstallationId,
          'RECEIVED',
        ]
      );
      if (Number(result.affectedRows) === 1) insertedEventIds.push(event.eventId);
    }

    await conn.commit();
    return {
      ok: true,
      duplicatePackage: false,
      packageId: validated.packageId,
      packageStatus: 'RECEIVED',
      received: insertedEventIds.length,
      duplicates: validated.events.length - insertedEventIds.length,
      eventIds: insertedEventIds,
      stagedAt: now,
    };
  } catch (error) {
    try { await conn.rollback(); } catch (_) { /* ignore */ }
    throw error;
  } finally {
    conn.release();
  }
}

async function updatePackageStatus(pool, options = {}) {
  assertPlainObject(options, 'options');
  assertAllowedKeys(options, ['packageId', 'status'], 'options');
  const packageId = assertUuid(options.packageId, 'options.packageId');
  const status = String(options.status == null ? '' : options.status).toUpperCase();
  if (!PACKAGE_STATUSES.includes(status)) {
    throw new Error(`options.status must be one of ${PACKAGE_STATUSES.join(', ')}.`);
  }
  const [result] = await pool.execute(
    `UPDATE sync_packages
        SET status = ?, updated_at = CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
      WHERE package_id = ?`,
    [status, packageId]
  );
  return { updated: Number(result.affectedRows) === 1, packageId, status };
}

async function loadInbox(pool, options = {}) {
  assertPlainObject(options, 'options');
  assertAllowedKeys(options, ['packageId', 'status', 'limit'], 'options');
  const where = [];
  const params = [];
  if (options.packageId != null) {
    where.push('package_id = ?');
    params.push(assertUuid(options.packageId, 'options.packageId'));
  }
  if (options.status != null) {
    const status = String(options.status).toUpperCase();
    if (!INBOX_STATUSES.includes(status)) {
      throw new Error(`options.status must be one of ${INBOX_STATUSES.join(', ')}.`);
    }
    where.push('status = ?');
    params.push(status);
  }
  let limit = 1000;
  if (options.limit != null) {
    limit = Number(options.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 10000) {
      throw new Error('options.limit must be 1-10000.');
    }
  }
  const [rows] = await pool.execute(
    `SELECT id, event_id, package_id, entity_type, entity_sync_uuid, operation,
            base_version, payload, origin_branch_id, origin_installation_id,
            status, error, received_at, applied_at
       FROM sync_inbox
       ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY id ASC
      LIMIT ${limit}`,
    params
  );
  return rows.map((row) => ({
    id: Number(row.id),
    eventId: row.event_id,
    packageId: row.package_id,
    entityType: row.entity_type,
    entitySyncUuid: row.entity_sync_uuid,
    operation: row.operation,
    baseVersion: row.base_version == null ? null : Number(row.base_version),
    payload: row.payload,
    originBranchId: row.origin_branch_id == null ? null : Number(row.origin_branch_id),
    originInstallationId: row.origin_installation_id ? String(row.origin_installation_id).toLowerCase() : null,
    status: row.status,
    error: row.error,
    receivedAt: timestampToIso(row.received_at),
    appliedAt: timestampToIso(row.applied_at),
  }));
}

module.exports = {
  INBOX_STATUSES,
  PACKAGE_STATUSES,
  stageInboundPackage,
  updatePackageStatus,
  loadInbox,
};
