// Database access for the owner-maintained sync key registry.
//
// The pure policy lives in sync-key-registry.js; this module is the only place
// that reads or writes sync_key_registry. Registration is idempotent and
// conservative:
//
//   - a key id is bound to its public key, branch, device, and purpose forever;
//   - re-registering the same public key never changes its status;
//   - a revoked key is never silently reactivated;
//   - no row is ever deleted.
//
// sync_key_registry is the current-state projection. Every new registration
// and every revocation appends a row to the append-only sync_key_events audit
// log with the actor, timestamp, reason, and old/new values. Idempotent
// re-registration or repeated revocation does not append a duplicate event.
//
// Revocation is an owner-only action. Callers must enforce the existing Admin
// guard before invoking revokeKey(); this module does not know about users.
//
// Not wired into main.js yet.

const { normalizeRegistryEntry, KEY_STATUSES } = require('./sync-key-registry');

const KEY_ID_PATTERN = /^[A-Za-z0-9._:-]{1,100}$/;
const REGISTRY_COLUMNS = `
  key_id, installation_id, branch_id, device_id, purpose, algorithm,
  public_key, status, valid_from, valid_until, revoked_at, revoked_reason,
  registered_by, created_at, updated_at
`;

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

function assertKeyId(value) {
  if (typeof value !== 'string' || !KEY_ID_PATTERN.test(value)) {
    throw new Error('keyId is invalid.');
  }
  return value;
}

function assertOptions(value, allowed, name) {
  assertPlainObject(value, name);
  assertAllowedKeys(value, allowed, name);
}

function toIso(value, name) {
  if (value == null || value === '') return null;
  let date;
  if (value instanceof Date) {
    date = value;
  } else {
    const text = String(value);
    const normalized = text.includes('T') ? text : text.replace(' ', 'T');
    const withZone = /(?:Z|[+-]\d{2}:\d{2})$/.test(normalized) ? normalized : `${normalized}Z`;
    date = new Date(withZone);
  }
  if (Number.isNaN(date.getTime())) throw new Error(`${name} is not a valid timestamp.`);
  return date.toISOString();
}

function timestampParam(value) {
  return value.toISOString().replace('T', ' ').replace('Z', '');
}

function rowToEntry(row) {
  return {
    keyId: row.key_id,
    installationId: String(row.installation_id).toLowerCase(),
    branchId: Number(row.branch_id),
    deviceId: row.device_id,
    purpose: row.purpose,
    algorithm: row.algorithm,
    publicKey: row.public_key,
    status: row.status,
    validFrom: toIso(row.valid_from, 'valid_from'),
    validUntil: toIso(row.valid_until, 'valid_until'),
    revokedAt: toIso(row.revoked_at, 'revoked_at'),
    revokedReason: row.revoked_reason,
  };
}

function isoOrNull(value, name) {
  if (value == null || value === '') return null;
  return value instanceof Date ? value.toISOString() : toIso(value, name);
}

function auditSnapshot(entry) {
  return {
    keyId: entry.keyId,
    installationId: entry.installationId,
    branchId: entry.branchId,
    deviceId: entry.deviceId,
    purpose: entry.purpose,
    algorithm: entry.algorithm,
    publicKey: entry.publicKey,
    status: entry.status,
    validFrom: isoOrNull(entry.validFrom, 'validFrom'),
    validUntil: isoOrNull(entry.validUntil, 'validUntil'),
    revokedAt: isoOrNull(entry.revokedAt, 'revokedAt'),
    revokedReason: entry.revokedReason == null ? null : entry.revokedReason,
  };
}

function parseJsonField(value, name) {
  if (value == null) return null;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch (_) {
    throw new Error(`Stored ${name} is not valid JSON.`);
  }
}

async function recordKeyEvent(conn, event) {
  await conn.execute(
    `INSERT INTO sync_key_events
       (key_id, event_type, actor_user_id, occurred_at, reason, old_values, new_values)
     VALUES (?,?,?,?,?,?::jsonb,?::jsonb)`,
    [
      event.keyId,
      event.eventType,
      event.actorUserId,
      timestampParam(new Date(event.occurredAt)),
      event.reason == null ? null : event.reason,
      event.oldValues == null ? null : JSON.stringify(event.oldValues),
      event.newValues == null ? null : JSON.stringify(event.newValues),
    ]
  );
}

function assertSameRegisteredKey(stored, expected) {
  const mismatches = [];
  if (stored.installationId !== expected.installationId) mismatches.push('installation_id');
  if (stored.branchId !== expected.branchId) mismatches.push('branch_id');
  if (stored.deviceId !== expected.deviceId) mismatches.push('device_id');
  if (stored.purpose !== expected.purpose) mismatches.push('purpose');
  if (stored.algorithm !== expected.algorithm) mismatches.push('algorithm');
  if (stored.publicKey !== expected.publicKey) mismatches.push('public_key');
  if (mismatches.length > 0) {
    throw new Error(
      `Key id ${expected.keyId} is already registered with different ${mismatches.join(', ')}. `
      + 'Refusing to overwrite an existing key identity.'
    );
  }
}

function normalizeRegistrationEntries(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('entries must be a non-empty array.');
  }
  const seen = new Set();
  return entries.map((entry) => {
    const normalized = normalizeRegistryEntry(entry);
    if (seen.has(normalized.keyId)) {
      throw new Error(`Duplicate key id in registration: ${normalized.keyId}.`);
    }
    seen.add(normalized.keyId);
    return normalized;
  });
}

async function registerPublicKeys(pool, options = {}) {
  assertOptions(options, ['entries', 'registeredBy'], 'options');
  const entries = normalizeRegistrationEntries(options.entries);
  let registeredBy = null;
  if (options.registeredBy != null) {
    registeredBy = Number(options.registeredBy);
    if (!Number.isInteger(registeredBy) || registeredBy < 1) {
      throw new Error('options.registeredBy must be an integer >= 1.');
    }
  }

  const conn = await pool.getConnection();
  const inserted = [];
  const existing = [];
  try {
    await conn.beginTransaction();
    for (const entry of entries) {
      const [result] = await conn.execute(
        `INSERT INTO sync_key_registry (
           key_id, installation_id, branch_id, device_id, purpose, algorithm,
           public_key, status, valid_from, valid_until, revoked_at, revoked_reason, registered_by
         ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT (key_id) DO NOTHING`,
        [
          entry.keyId,
          entry.installationId,
          entry.branchId,
          entry.deviceId,
          entry.purpose,
          entry.algorithm,
          entry.publicKey,
          entry.status,
          entry.validFrom ? timestampParam(entry.validFrom) : null,
          entry.validUntil ? timestampParam(entry.validUntil) : null,
          entry.revokedAt ? timestampParam(entry.revokedAt) : null,
          entry.revokedReason || null,
          registeredBy,
        ]
      );
      const [rows] = await conn.execute(
        `SELECT ${REGISTRY_COLUMNS} FROM sync_key_registry WHERE key_id = ?`,
        [entry.keyId]
      );
      if (rows.length === 0) {
        throw new Error(`Key ${entry.keyId} was not found after registration.`);
      }
      const stored = rowToEntry(rows[0]);
      assertSameRegisteredKey(stored, entry);
      if (result.affectedRows > 0) {
        inserted.push(entry.keyId);
        await recordKeyEvent(conn, {
          keyId: entry.keyId,
          eventType: 'REGISTERED',
          actorUserId: registeredBy,
          occurredAt: new Date().toISOString(),
          reason: null,
          oldValues: null,
          newValues: auditSnapshot(stored),
        });
      } else {
        existing.push(entry.keyId);
      }
    }
    await conn.commit();
  } catch (error) {
    try { await conn.rollback(); } catch (_) { /* ignore */ }
    throw error;
  } finally {
    conn.release();
  }

  return {
    inserted,
    existing,
    entries: entries.map((entry) => ({
      keyId: entry.keyId,
      installationId: entry.installationId,
      branchId: entry.branchId,
      deviceId: entry.deviceId,
      purpose: entry.purpose,
      algorithm: entry.algorithm,
      publicKey: entry.publicKey,
      status: entry.status,
      validFrom: entry.validFrom ? entry.validFrom.toISOString() : null,
      validUntil: entry.validUntil ? entry.validUntil.toISOString() : null,
      revokedAt: entry.revokedAt ? entry.revokedAt.toISOString() : null,
      revokedReason: entry.revokedReason,
    })),
  };
}

async function loadRegistry(pool, options = {}) {
  assertOptions(options, ['status', 'installationId', 'branchId'], 'options');
  const where = [];
  const params = [];
  if (options.status != null) {
    const status = String(options.status).trim().toUpperCase();
    if (!KEY_STATUSES.includes(status)) {
      throw new Error(`options.status must be one of ${KEY_STATUSES.join(', ')}.`);
    }
    where.push('status = ?');
    params.push(status);
  }
  if (options.installationId != null) {
    const installationId = String(options.installationId).toLowerCase();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(installationId)) {
      throw new Error('options.installationId must be a UUID.');
    }
    where.push('installation_id = ?');
    params.push(installationId);
  }
  if (options.branchId != null) {
    const branchId = Number(options.branchId);
    if (!Number.isInteger(branchId) || branchId < 1) {
      throw new Error('options.branchId must be an integer >= 1.');
    }
    where.push('branch_id = ?');
    params.push(branchId);
  }

  const [rows] = await pool.execute(
    `SELECT ${REGISTRY_COLUMNS} FROM sync_key_registry
     ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY key_id ASC`,
    params
  );
  return rows.map((row) => normalizeRegistryEntry(rowToEntry(row)));
}

async function getRegistryKey(pool, keyId) {
  assertKeyId(keyId);
  const [rows] = await pool.execute(
    `SELECT ${REGISTRY_COLUMNS} FROM sync_key_registry WHERE key_id = ?`,
    [keyId]
  );
  if (rows.length === 0) return null;
  return normalizeRegistryEntry(rowToEntry(rows[0]));
}

async function revokeKey(pool, options = {}) {
  assertOptions(options, ['keyId', 'reason', 'now', 'revokedBy'], 'options');
  const keyId = assertKeyId(options.keyId);
  if (typeof options.reason !== 'string' || options.reason.length < 1 || options.reason.length > 500) {
    throw new Error('options.reason must be 1-500 characters.');
  }
  let revokedBy = null;
  if (options.revokedBy != null) {
    revokedBy = Number(options.revokedBy);
    if (!Number.isInteger(revokedBy) || revokedBy < 1) {
      throw new Error('options.revokedBy must be an integer >= 1.');
    }
  }
  const revokedAt = options.now == null
    ? new Date()
    : new Date(toIso(options.now, 'options.now'));
  const now = timestampParam(revokedAt);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.execute(
      `SELECT ${REGISTRY_COLUMNS} FROM sync_key_registry WHERE key_id = ? FOR UPDATE`,
      [keyId]
    );
    if (rows.length === 0) throw new Error(`Key ${keyId} was not found.`);
    const current = rowToEntry(rows[0]);
    if (current.status === 'REVOKED') {
      await conn.commit();
      return { revoked: false, alreadyRevoked: true, entry: normalizeRegistryEntry(current) };
    }
    const oldValues = auditSnapshot(current);

    await conn.execute(
      `UPDATE sync_key_registry
       SET status = 'REVOKED',
           revoked_at = ?::timestamp,
           revoked_reason = ?,
           updated_at = ?::timestamp
       WHERE key_id = ?`,
      [now, options.reason, now, keyId]
    );
    const [after] = await conn.execute(
      `SELECT ${REGISTRY_COLUMNS} FROM sync_key_registry WHERE key_id = ?`,
      [keyId]
    );
    const afterEntry = rowToEntry(after[0]);
    await recordKeyEvent(conn, {
      keyId,
      eventType: 'REVOKED',
      actorUserId: revokedBy,
      occurredAt: revokedAt.toISOString(),
      reason: options.reason,
      oldValues,
      newValues: auditSnapshot(afterEntry),
    });
    await conn.commit();
    return { revoked: true, alreadyRevoked: false, entry: normalizeRegistryEntry(afterEntry) };
  } catch (error) {
    try { await conn.rollback(); } catch (_) { /* ignore */ }
    throw error;
  } finally {
    conn.release();
  }
}

async function loadKeyEvents(pool, options = {}) {
  assertOptions(options, ['keyId'], 'options');
  const params = [];
  const where = [];
  if (options.keyId != null) {
    where.push('key_id = ?');
    params.push(assertKeyId(options.keyId));
  }
  const [rows] = await pool.execute(
    `SELECT id, key_id, event_type, actor_user_id, occurred_at, reason,
            old_values, new_values, created_at
       FROM sync_key_events
       ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY id ASC`,
    params
  );
  return rows.map((row) => ({
    id: Number(row.id),
    keyId: row.key_id,
    eventType: row.event_type,
    actorUserId: row.actor_user_id == null ? null : Number(row.actor_user_id),
    occurredAt: toIso(row.occurred_at, 'occurred_at'),
    reason: row.reason == null ? null : row.reason,
    oldValues: parseJsonField(row.old_values, 'old_values'),
    newValues: parseJsonField(row.new_values, 'new_values'),
    createdAt: toIso(row.created_at, 'created_at'),
  }));
}

module.exports = {
  toIso,
  rowToEntry,
  registerPublicKeys,
  loadRegistry,
  getRegistryKey,
  revokeKey,
  loadKeyEvents,
};
