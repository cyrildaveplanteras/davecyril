// Outbound package assembly for GoldenHope synchronization.
//
// This module turns PENDING rows from the transactional outbox into one signed
// and encrypted package. It is deliberately not wired into main.js yet; package
// export stays a gated, explicit action until the pilot passes.
//
// Guarantees:
//   - only rows originating from this installation and branch are packaged;
//   - a branch recipient receives only events whose affected members belong to
//     that branch; the owner recipient receives every pending event;
//   - the outbox rows are locked, marked PACKAGED, and linked to a CREATED
//     sync_packages row inside one transaction;
//   - no business row is changed;
//   - the package manifest and the encrypted envelope share one package id;
//   - the envelope is signed by the installation signing key and encrypted for
//     the recipient encryption key selected from its public identity/registry;
//   - the caller receives the envelope buffer but the module never returns or
//     logs private key material;
//   - writing the file and marking the package SENT are separate steps so a
//     failed write cannot lose unsent events.

const crypto = require('crypto');
const { buildPackage, validateAcknowledgment } = require('./sync-package');
const { wrapPackage } = require('./sync-envelope');
const { jwkFromStoredKey, evaluateRecipientRegistration } = require('./sync-key-registry');
const dbRegistry = require('./sync-key-registry-db');
const { PACKAGE_TYPES, BUSINESS_PACKAGE_TYPES } = require('./sync-import');
const installation = require('./sync-installation');

const SCHEMA_VERSION = '1.0.0';
const DEFAULT_EVENT_LIMIT = 100;
const MAX_EVENT_LIMIT = 1000;
const OPTION_KEYS = [
  'identity',
  'recipient',
  'packageType',
  'limit',
  'now',
  'writeEnvelope',
];
const SENT_OPTION_KEYS = ['packageId', 'fileName', 'fileSha256', 'envelope', 'now'];
const ACK_OPTION_KEYS = ['identity', 'recipient', 'acknowledgment', 'now', 'writeEnvelope'];
const RECIPIENT_KEYS = [
  'installationId',
  'branchId',
  'deviceId',
  'role',
  'entries',
  'encryptionKeyId',
  'encryptionPublicKey',
];

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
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

function assertInteger(value, name, minimum) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < minimum) {
    throw new Error(`${name} must be an integer >= ${minimum}.`);
  }
  return number;
}

function normalizeIsoUtc(value, name) {
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) throw new Error(`${name} must be a timestamp.`);
  return date.toISOString();
}

// PostgreSQL returns TIMESTAMP WITHOUT TIME ZONE as Philippine wall time
// because the pool runs with timezone=Asia/Manila. Packages carry ISO UTC.
function philippineWallTimeToIsoUtc(value) {
  if (value == null) throw new Error('occurred_at is missing.');
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new Error('occurred_at is invalid.');
    return value.toISOString();
  }
  const text = String(value).trim();
  if (!text) throw new Error('occurred_at is missing.');
  const normalized = text.replace(' ', 'T');
  const withZone = /(?:Z|[+-]\d{2}:\d{2})$/.test(normalized)
    ? normalized
    : `${normalized}+08:00`;
  const date = new Date(withZone);
  if (Number.isNaN(date.getTime())) throw new Error(`occurred_at is invalid: ${text}.`);
  return date.toISOString();
}

// Map one outbox row to the package event shape accepted by sync-package.
// Entity ids are UUIDs; local integer ids are never used as references.
function outboxRowToPackageEvent(row, options = {}) {
  assertPlainObject(row, 'row');
  assertPlainObject(options, 'options');
  assertAllowedKeys(options, ['deviceId', 'schemaVersion'], 'options');
  const deviceId = String(options.deviceId == null ? '' : options.deviceId).trim();
  if (!deviceId) throw new Error('deviceId is required.');
  const schemaVersion = options.schemaVersion || SCHEMA_VERSION;

  const branchId = assertInteger(row.origin_branch_id, 'row.origin_branch_id', 1);
  return {
    eventId: row.event_id,
    entityType: row.entity_type,
    entityId: row.entity_sync_uuid,
    entityLegacyId: row.entity_legacy_id == null ? null : Number(row.entity_legacy_id),
    operation: row.operation,
    sourceBranchId: branchId,
    sourceDeviceId: deviceId,
    baseVersion: row.base_version == null ? null : Number(row.base_version),
    occurredAtUtc: philippineWallTimeToIsoUtc(row.occurred_at),
    schemaVersion,
    dependencies: [],
    payload: row.payload,
  };
}

function normalizeRecipient(recipient) {
  assertPlainObject(recipient, 'recipient');
  assertAllowedKeys(recipient, RECIPIENT_KEYS, 'recipient');
  const installationId = assertUuid(recipient.installationId, 'recipient.installationId');
  const branchId = assertInteger(recipient.branchId, 'recipient.branchId', 1);
  const deviceId = String(recipient.deviceId == null ? '' : recipient.deviceId).trim();
  if (!deviceId) throw new Error('recipient.deviceId is required.');

  let entry = null;
  if (recipient.entries != null) {
    if (!Array.isArray(recipient.entries)) throw new Error('recipient.entries must be an array.');
    const signing = recipient.entries.filter((item) => item.purpose === 'SIGNING');
    const encryption = recipient.entries.filter((item) => item.purpose === 'ENCRYPTION');
    if (signing.length !== 1 || encryption.length !== 1) {
      throw new Error('recipient.entries must contain one signing and one encryption key.');
    }
    entry = encryption[0];
    if (recipient.encryptionKeyId != null && recipient.encryptionKeyId !== entry.keyId) {
      throw new Error('recipient.encryptionKeyId does not match the public identity.');
    }
    if (recipient.encryptionPublicKey != null
        && recipient.encryptionPublicKey !== entry.publicKey) {
      throw new Error('recipient.encryptionPublicKey does not match the public identity.');
    }
  } else {
    if (recipient.encryptionKeyId == null || recipient.encryptionPublicKey == null) {
      throw new Error('recipient needs entries or an encryption key id/public key pair.');
    }
    entry = {
      keyId: String(recipient.encryptionKeyId),
      purpose: 'ENCRYPTION',
      algorithm: 'X25519',
      publicKey: String(recipient.encryptionPublicKey),
    };
  }
  if (entry.status != null && entry.status !== 'ACTIVE') {
    throw new Error(`recipient encryption key is ${entry.status}, not ACTIVE.`);
  }
  if (entry.purpose !== 'ENCRYPTION' || entry.algorithm !== 'X25519') {
    throw new Error('recipient key must be an active X25519 encryption key.');
  }
  if (typeof entry.publicKey !== 'string' || entry.publicKey.length === 0) {
    throw new Error('recipient encryption public key is missing.');
  }
  const publicKey = jwkFromStoredKey(entry.publicKey, 'X25519');
  const expectedKeyId = crypto.createHash('sha256')
    .update(Buffer.from(publicKey.x, 'base64url'))
    .digest('hex')
    .slice(0, 32);
  if (String(entry.keyId) !== `x25519-${expectedKeyId}`) {
    throw new Error('recipient encryption key id does not match its public key.');
  }

  return {
    installationId,
    branchId,
    deviceId,
    role: recipient.role == null ? null : String(recipient.role).trim().toUpperCase(),
    encryptionKeyId: String(entry.keyId),
    publicKey,
  };
}

// Build a recipient descriptor from the public identity bundle an installation
// shares with its peers. The private half never leaves the source installation.
function recipientFromPublicIdentity(input) {
  const imported = installation.importPublicIdentity(input);
  return {
    installationId: imported.installation.installationId,
    branchId: imported.installation.branchId,
    deviceId: imported.installation.deviceId,
    role: imported.installation.role,
    entries: imported.entries,
  };
}

function packageTypeForRole(role) {
  if (role === 'OWNER') return 'OWNER_TO_BRANCH';
  if (role === 'BRANCH') return 'BRANCH_TO_OWNER';
  throw new Error(`Unsupported sender role: ${JSON.stringify(role)}.`);
}

function assertRouting(packageType, senderRole, recipientRole) {
  if (!PACKAGE_TYPES.includes(packageType)) {
    throw new Error(`Unsupported package type: ${JSON.stringify(packageType)}.`);
  }
  if (!BUSINESS_PACKAGE_TYPES.includes(packageType)) {
    throw new Error('Only business packages can carry outbox events.');
  }
  if (packageType !== packageTypeForRole(senderRole)) {
    throw new Error(`Sender role ${senderRole} must use ${packageTypeForRole(senderRole)}.`);
  }
  if (recipientRole != null) {
    const expectedRecipient = packageType === 'OWNER_TO_BRANCH' ? 'BRANCH' : 'OWNER';
    if (recipientRole !== expectedRecipient) {
      throw new Error(`Package ${packageType} requires a ${expectedRecipient} recipient.`);
    }
  }
}

// A public identity bundle only proves that the file is well-formed. Before a
// package is encrypted to it, the encryption key must be active in the local
// registry, with the same installation, branch, device, and public key. This
// closes the easy operator-error path where a swapped bundle is packaged before
// anyone notices it was never registered.
async function assertRegisteredRecipient(conn, recipient, now) {
  const registry = await dbRegistry.loadRegistry(conn, {
    installationId: recipient.installationId,
  });
  const result = evaluateRecipientRegistration(registry, {
    installationId: recipient.installationId,
    branchId: recipient.branchId,
    deviceId: recipient.deviceId,
    encryptionKeyId: recipient.encryptionKeyId,
    publicKey: recipient.publicKey,
  }, { now });
  if (!result.trusted) {
    throw new Error(
      `Recipient ${recipient.installationId} (${recipient.deviceId}) is not an active `
      + `registered encryption key: ${result.reason}. Register the verified public identity `
      + 'bundle before packaging.'
    );
  }
}

async function loadPendingRows(conn, limit) {
  const [rows] = await conn.execute(
    `SELECT id, event_id, entity_type, entity_sync_uuid, entity_legacy_id, operation,
            base_version, payload, origin_branch_id, origin_installation_id, occurred_at
       FROM sync_outbox
      WHERE status = 'PENDING'
      ORDER BY id
      LIMIT ?
      FOR UPDATE SKIP LOCKED`,
    [limit]
  );
  return rows;
}

// Every UUID that identifies a member affected by an event. Aggregates carry
// their full child set, so routing never has to guess from a header field.
function collectAffectedMemberUuids(entityType, payload) {
  const uuids = new Set();
  const push = (value) => {
    if (typeof value === 'string' && UUID_PATTERN.test(value)) uuids.add(value.toLowerCase());
  };
  if (!payload || typeof payload !== 'object') return [];
  if (entityType === 'remittance') {
    const details = Array.isArray(payload.details) ? payload.details : [];
    for (const detail of details) push(detail && detail.member_uuid);
  } else if (entityType === 'member_renewal' || entityType === 'hda_deduction') {
    push(payload.member_uuid);
  } else if (entityType === 'death_case') {
    push(payload.member_uuid);
    const deductions = Array.isArray(payload.deductions) ? payload.deductions : [];
    for (const deduction of deductions) push(deduction && deduction.member_uuid);
  }
  return Array.from(uuids);
}

async function loadMemberBranchMap(conn, uuids) {
  const map = new Map();
  const chunkSize = 500;
  for (let offset = 0; offset < uuids.length; offset += chunkSize) {
    const chunk = uuids.slice(offset, offset + chunkSize);
    const placeholders = chunk.map(() => '?').join(',');
    const [rows] = await conn.execute(
      `SELECT sync_uuid, branch_id FROM members WHERE sync_uuid IN (${placeholders})`,
      chunk
    );
    for (const row of rows) {
      map.set(String(row.sync_uuid).toLowerCase(), Number(row.branch_id));
    }
  }
  return map;
}

async function lookupMemberBranch(conn, uuid, cache) {
  if (!cache.memberBranches) cache.memberBranches = new Map();
  if (!cache.memberBranches.has(uuid)) {
    const loaded = await loadMemberBranchMap(conn, [uuid]);
    cache.memberBranches.set(uuid, loaded.has(uuid) ? loaded.get(uuid) : null);
  }
  return cache.memberBranches.get(uuid);
}

// Effective branch of an event. A single owning branch is routable to that
// branch; a mixed set, an unresolved member, or an unknown entity type is
// owner-only (complete: false), never guessed.
async function resolveEventRoute(conn, row, cache) {
  const payload = row.payload && typeof row.payload === 'object' ? row.payload : {};

  if (row.entity_type === 'member') {
    const direct = Number(payload.BranchId);
    if (Number.isInteger(direct) && direct >= 1) {
      return { complete: true, branchId: direct };
    }
    const branchId = await lookupMemberBranch(conn, String(row.entity_sync_uuid).toLowerCase(), cache);
    return { complete: branchId != null, branchId };
  }

  if (row.entity_type === 'remittance') {
    const uuids = collectAffectedMemberUuids('remittance', payload);
    if (uuids.length === 0) {
      // Legacy details without a member link: fall back to the header branch.
      const direct = Number(payload.BranchId);
      if (Number.isInteger(direct) && direct >= 1) {
        return { complete: true, branchId: direct };
      }
      return { complete: false, branchId: null };
    }
    return resolveMemberSet(conn, uuids, cache);
  }

  const uuids = collectAffectedMemberUuids(row.entity_type, payload);
  if (uuids.length === 0) return { complete: false, branchId: null };
  return resolveMemberSet(conn, uuids, cache);
}

async function resolveMemberSet(conn, uuids, cache) {
  if (!cache.memberBranches) cache.memberBranches = new Map();
  const missing = uuids.filter((uuid) => !cache.memberBranches.has(uuid));
  if (missing.length > 0) {
    const loaded = await loadMemberBranchMap(conn, missing);
    for (const uuid of missing) {
      cache.memberBranches.set(uuid, loaded.has(uuid) ? loaded.get(uuid) : null);
    }
  }
  const branches = new Set();
  for (const uuid of uuids) {
    const branchId = cache.memberBranches.get(uuid);
    if (branchId == null) return { complete: false, branchId: null };
    branches.add(branchId);
  }
  if (branches.size !== 1) return { complete: false, branchId: null };
  return { complete: true, branchId: Array.from(branches)[0] };
}

// Build one outbound package from PENDING outbox rows. The caller writes the
// returned envelope to disk and then calls markPackageSent(). Supplying
// options.writeEnvelope moves that write inside the transaction, so a failed
// write leaves the outbox rows PENDING instead of losing the envelope.
async function createOutboundPackage(pool, options = {}) {
  assertPlainObject(options, 'options');
  assertAllowedKeys(options, OPTION_KEYS, 'options');
  if (!pool || typeof pool.getConnection !== 'function') {
    throw new Error('pool is required.');
  }
  if (options.identity == null) throw new Error('identity is required.');
  if (options.recipient == null) throw new Error('recipient is required.');
  if (options.writeEnvelope != null && typeof options.writeEnvelope !== 'function') {
    throw new Error('options.writeEnvelope must be a function.');
  }

  const description = installation.describeInstallation(options.identity);
  const recipient = normalizeRecipient(options.recipient);
  const packageType = options.packageType || packageTypeForRole(description.role);
  assertRouting(packageType, description.role, recipient.role);
  const limit = options.limit == null
    ? DEFAULT_EVENT_LIMIT
    : assertInteger(options.limit, 'options.limit', 1);
  if (limit > MAX_EVENT_LIMIT) {
    throw new Error(`options.limit must not exceed ${MAX_EVENT_LIMIT}.`);
  }
  const createdAtUtc = normalizeIsoUtc(
    options.now == null ? new Date() : options.now,
    'options.now'
  );

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await assertRegisteredRecipient(conn, recipient, createdAtUtc);
    // Scan the whole pending window: rows routed to another branch must stay
    // PENDING, not be packed into this recipient's package.
    const pending = await loadPendingRows(conn, MAX_EVENT_LIMIT);
    if (pending.length === 0) {
      await conn.rollback();
      return {
        ok: false,
        reason: 'NO_PENDING_EVENTS',
        packageId: null,
        eventCount: 0,
        eventIds: [],
        skippedCount: 0,
      };
    }

    for (const row of pending) {
      if (String(row.origin_installation_id).toLowerCase() !== description.installationId) {
        throw new Error(
          `Outbox event ${row.event_id} belongs to another installation; refusing to package it.`
        );
      }
      if (Number(row.origin_branch_id) !== description.branchId) {
        throw new Error(
          `Outbox event ${row.event_id} belongs to another branch; refusing to package it.`
        );
      }
    }

    // The recipient's declared role is authoritative when present; otherwise the
    // package type implies it (owner -> branch, branch -> owner).
    const recipientRole = recipient.role
      || (description.role === 'OWNER' ? 'BRANCH' : 'OWNER');
    const routeCache = {};
    const selected = [];
    let skippedCount = 0;
    for (const row of pending) {
      if (recipientRole === 'BRANCH') {
        const route = await resolveEventRoute(conn, row, routeCache);
        if (!route.complete || route.branchId !== recipient.branchId) {
          skippedCount++;
          continue;
        }
      }
      selected.push(row);
      if (selected.length >= limit) break;
    }
    if (selected.length === 0) {
      await conn.rollback();
      return {
        ok: false,
        reason: 'NO_ROUTABLE_EVENTS',
        packageId: null,
        eventCount: 0,
        eventIds: [],
        skippedCount,
      };
    }

    const events = selected.map((row) => outboxRowToPackageEvent(row, {
      deviceId: description.deviceId,
    }));
    const built = buildPackage({
      events,
      packageType,
      sourceBranchId: description.branchId,
      sourceDeviceId: description.deviceId,
      sourceInstallationId: description.installationId,
      intendedRecipient: {
        installationId: recipient.installationId,
        branchId: recipient.branchId,
      },
      createdAtUtc,
      schemaVersion: SCHEMA_VERSION,
      keyId: description.signingKeyId,
    });

    const wrapped = wrapPackage({
      innerPayload: built.payload,
      packageId: built.manifest.packageId,
      createdAtUtc,
      sender: {
        keyId: description.signingKeyId,
        publicKey: options.identity.keys.signing.publicKey,
        privateKey: options.identity.keys.signing.privateKey,
      },
      recipient: {
        keyId: recipient.encryptionKeyId,
        publicKey: recipient.publicKey,
      },
    });

    const fileSha256 = crypto.createHash('sha256').update(wrapped.envelope).digest('hex');
    // Optional file write before the package row is inserted. If the write
    // fails, the transaction rolls back and the outbox rows stay PENDING.
    if (options.writeEnvelope != null) {
      await options.writeEnvelope({
        packageId: built.manifest.packageId,
        packageType,
        envelope: wrapped.envelope,
        manifest: built.manifest,
        fileSha256,
        eventCount: events.length,
      });
    }
    await conn.execute(
      `INSERT INTO sync_packages
         (package_id, direction, from_installation_id, from_branch_id,
          to_installation_id, to_branch_id, file_sha256, signature,
          record_count, first_event_at, last_event_at, status)
       VALUES (?, 'OUTBOUND', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'CREATED')`,
      [
        built.manifest.packageId,
        description.installationId,
        description.branchId,
        recipient.installationId,
        recipient.branchId,
        fileSha256,
        wrapped.header.signature,
        events.length,
        events[0].occurredAtUtc,
        events[events.length - 1].occurredAtUtc,
      ]
    );

    const placeholders = selected.map(() => '?').join(',');
    await conn.execute(
      `UPDATE sync_outbox
          SET status = 'PACKAGED',
              package_id = ?,
              attempts = attempts + 1,
              last_error = NULL
        WHERE id IN (${placeholders})`,
      [built.manifest.packageId, ...selected.map((row) => row.id)]
    );

    await conn.commit();
    return {
      ok: true,
      packageId: built.manifest.packageId,
      packageType,
      envelope: wrapped.envelope,
      manifest: built.manifest,
      eventCount: events.length,
      eventIds: events.map((event) => event.eventId),
      skippedCount,
      fileSha256,
      senderKeyId: wrapped.senderKeyId,
      recipientKeyId: wrapped.recipientKeyId,
      createdAtUtc,
      oversizedForTarget: built.oversizedForTarget,
    };
  } catch (error) {
    try { await conn.rollback(); } catch (_) { /* ignore */ }
    throw error;
  } finally {
    conn.release();
  }
}

// Package a stored acknowledgment for return to the sender of the original
// inbound package. The acknowledgment was produced by acknowledgePackage() and
// is carried inside a signed .ghsync envelope; it carries no business events.
async function createAcknowledgmentPackage(pool, options = {}) {
  assertPlainObject(options, 'options');
  assertAllowedKeys(options, ACK_OPTION_KEYS, 'options');
  if (!pool || typeof pool.getConnection !== 'function') {
    throw new Error('pool is required.');
  }
  if (options.identity == null) throw new Error('identity is required.');
  if (options.recipient == null) throw new Error('recipient is required.');
  if (options.acknowledgment == null) throw new Error('acknowledgment is required.');
  if (options.writeEnvelope != null && typeof options.writeEnvelope !== 'function') {
    throw new Error('options.writeEnvelope must be a function.');
  }

  const description = installation.describeInstallation(options.identity);
  validateAcknowledgment(options.acknowledgment);
  const acknowledgment = JSON.parse(JSON.stringify(options.acknowledgment));
  const acknowledgmentId = assertUuid(
    acknowledgment.acknowledgmentId,
    'acknowledgment.acknowledgmentId'
  );
  const originalPackageId = assertUuid(
    acknowledgment.originalPackageId,
    'acknowledgment.originalPackageId'
  );
  if (
    String(acknowledgment.receivingInstallationId).toLowerCase()
    !== description.installationId
  ) {
    throw new Error('The acknowledgment was not produced by this installation.');
  }
  if (Number(acknowledgment.receivingBranchId) !== description.branchId) {
    throw new Error('The acknowledgment was not produced by this branch.');
  }

  const recipient = normalizeRecipient(options.recipient);
  const expectedRecipientRole = description.role === 'OWNER' ? 'BRANCH' : 'OWNER';
  if (recipient.role != null && recipient.role !== expectedRecipientRole) {
    throw new Error(
      `An acknowledgment from a ${description.role} installation must target a ${expectedRecipientRole} installation.`
    );
  }
  if (recipient.installationId === description.installationId) {
    throw new Error('An installation cannot send an acknowledgment to itself.');
  }
  const createdAtUtc = normalizeIsoUtc(
    options.now == null ? new Date() : options.now,
    'options.now'
  );

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await assertRegisteredRecipient(conn, recipient, createdAtUtc);
    const [originalRows] = await conn.execute(
      `SELECT package_id, direction, from_installation_id, from_branch_id,
              to_installation_id, to_branch_id, status, ack_event_id
         FROM sync_packages
        WHERE package_id = ?
        FOR UPDATE`,
      [originalPackageId]
    );
    if (originalRows.length === 0) {
      throw new Error(`Package ${originalPackageId} is not recorded locally.`);
    }
    const original = originalRows[0];
    if (original.direction !== 'INBOUND') {
      throw new Error(`Package ${originalPackageId} is not an inbound package.`);
    }
    if (
      original.to_installation_id != null
      && String(original.to_installation_id).toLowerCase() !== description.installationId
    ) {
      throw new Error('The original package was addressed to another installation.');
    }
    if (
      original.to_branch_id != null
      && Number(original.to_branch_id) !== description.branchId
    ) {
      throw new Error('The original package was addressed to another branch.');
    }
    const senderInstallationId = original.from_installation_id == null
      ? null
      : String(original.from_installation_id).toLowerCase();
    const senderBranchId = original.from_branch_id == null
      ? null
      : Number(original.from_branch_id);
    if (senderInstallationId == null || senderBranchId == null) {
      throw new Error('The original package does not record its sender.');
    }
    if (
      senderInstallationId !== recipient.installationId
      || senderBranchId !== recipient.branchId
    ) {
      throw new Error('The recipient does not match the sender of the original package.');
    }
    if (original.status !== 'ACKED') {
      throw new Error(
        `The original package has status ${original.status}; acknowledge it before sending the acknowledgment.`
      );
    }
    if (
      original.ack_event_id == null
      || String(original.ack_event_id).toLowerCase() !== acknowledgmentId
    ) {
      throw new Error('The acknowledgment id does not match the stored acknowledgment.');
    }

    const [duplicates] = await conn.execute(
      `SELECT package_id, status
         FROM sync_packages
        WHERE direction = 'OUTBOUND' AND ack_event_id = ?`,
      [acknowledgmentId]
    );
    if (duplicates.length > 0) {
      throw new Error(
        `The acknowledgment was already packaged as ${duplicates[0].package_id} (${duplicates[0].status}).`
      );
    }

    const built = buildPackage({
      events: [],
      packageType: 'ACKNOWLEDGMENT',
      originalPackageId,
      acknowledgment,
      sourceBranchId: description.branchId,
      sourceDeviceId: description.deviceId,
      sourceInstallationId: description.installationId,
      intendedRecipient: {
        installationId: recipient.installationId,
        branchId: recipient.branchId,
      },
      createdAtUtc,
      schemaVersion: SCHEMA_VERSION,
      keyId: description.signingKeyId,
    });

    const wrapped = wrapPackage({
      innerPayload: built.payload,
      packageId: built.manifest.packageId,
      createdAtUtc,
      sender: {
        keyId: description.signingKeyId,
        publicKey: options.identity.keys.signing.publicKey,
        privateKey: options.identity.keys.signing.privateKey,
      },
      recipient: {
        keyId: recipient.encryptionKeyId,
        publicKey: recipient.publicKey,
      },
    });

    const fileSha256 = crypto.createHash('sha256').update(wrapped.envelope).digest('hex');
    if (options.writeEnvelope != null) {
      await options.writeEnvelope({
        packageId: built.manifest.packageId,
        packageType: 'ACKNOWLEDGMENT',
        envelope: wrapped.envelope,
        manifest: built.manifest,
        fileSha256,
        eventCount: 0,
      });
    }
    await conn.execute(
      `INSERT INTO sync_packages
         (package_id, direction, from_installation_id, from_branch_id,
          to_installation_id, to_branch_id, file_sha256, signature,
          record_count, first_event_at, last_event_at, status, ack_event_id)
       VALUES (?, 'OUTBOUND', ?, ?, ?, ?, ?, ?, 0, NULL, NULL, 'CREATED', ?)`,
      [
        built.manifest.packageId,
        description.installationId,
        description.branchId,
        recipient.installationId,
        recipient.branchId,
        fileSha256,
        wrapped.header.signature,
        acknowledgmentId,
      ]
    );

    await conn.commit();
    return {
      ok: true,
      packageId: built.manifest.packageId,
      packageType: 'ACKNOWLEDGMENT',
      envelope: wrapped.envelope,
      manifest: built.manifest,
      acknowledgment,
      acknowledgmentId,
      originalPackageId,
      fileSha256,
      senderKeyId: wrapped.senderKeyId,
      recipientKeyId: wrapped.recipientKeyId,
      createdAtUtc,
    };
  } catch (error) {
    try { await conn.rollback(); } catch (_) { /* ignore */ }
    throw error;
  } finally {
    conn.release();
  }
}

// Mark a CREATED outbound package as SENT after its envelope is safely written.
// When the envelope is supplied, its digest must match the stored one, so a
// different file can never be labelled with an existing package id.
async function markPackageSent(pool, options = {}) {
  assertPlainObject(options, 'options');
  assertAllowedKeys(options, SENT_OPTION_KEYS, 'options');
  if (!pool || typeof pool.getConnection !== 'function') throw new Error('pool is required.');
  const packageId = assertUuid(options.packageId, 'options.packageId');
  let fileName = null;
  if (options.fileName != null) {
    fileName = String(options.fileName);
    if (fileName.length === 0 || fileName.length > 260) {
      throw new Error('options.fileName must be 1-260 characters.');
    }
  }
  let fileSha256 = null;
  if (options.fileSha256 != null) {
    fileSha256 = String(options.fileSha256).toLowerCase();
    if (!SHA256_PATTERN.test(fileSha256)) {
      throw new Error('options.fileSha256 must be 64 lowercase hex characters.');
    }
  }
  if (options.envelope != null) {
    const envelope = Buffer.isBuffer(options.envelope)
      ? options.envelope
      : Buffer.from(String(options.envelope), 'utf8');
    const computed = crypto.createHash('sha256').update(envelope).digest('hex');
    if (fileSha256 != null && fileSha256 !== computed) {
      throw new Error('options.fileSha256 does not match options.envelope.');
    }
    fileSha256 = computed;
  }
  const now = options.now == null ? new Date() : options.now;
  const nowIso = normalizeIsoUtc(now, 'options.now');

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.execute(
      `SELECT package_id, direction, status, file_sha256
         FROM sync_packages WHERE package_id = ? FOR UPDATE`,
      [packageId]
    );
    if (rows.length === 0) throw new Error(`Package ${packageId} was not found.`);
    const row = rows[0];
    if (row.direction !== 'OUTBOUND') throw new Error(`Package ${packageId} is not outbound.`);
    if (!['CREATED', 'SENT'].includes(row.status)) {
      throw new Error(`Package ${packageId} has status ${row.status} and cannot be sent.`);
    }
    if (row.file_sha256 && fileSha256 && row.file_sha256 !== fileSha256) {
      throw new Error('The supplied file digest does not match the recorded package digest.');
    }
    const resolvedSha = fileSha256 || row.file_sha256 || null;
    await conn.execute(
      `UPDATE sync_packages
          SET file_name = COALESCE(?, file_name),
              file_sha256 = COALESCE(?, file_sha256),
              status = 'SENT',
              updated_at = CURRENT_TIMESTAMP
        WHERE package_id = ?`,
      [fileName, resolvedSha, packageId]
    );
    await conn.execute(
      `UPDATE sync_outbox SET status = 'SENT'
        WHERE package_id = ? AND status = 'PACKAGED'`,
      [packageId]
    );
    await conn.commit();
    return {
      ok: true,
      packageId,
      status: 'SENT',
      fileSha256: resolvedSha,
      sentAtUtc: nowIso,
    };
  } catch (error) {
    try { await conn.rollback(); } catch (_) { /* ignore */ }
    throw error;
  } finally {
    conn.release();
  }
}

module.exports = {
  SCHEMA_VERSION,
  DEFAULT_EVENT_LIMIT,
  MAX_EVENT_LIMIT,
  philippineWallTimeToIsoUtc,
  outboxRowToPackageEvent,
  recipientFromPublicIdentity,
  normalizeRecipient,
  resolveEventRoute,
  createOutboundPackage,
  createAcknowledgmentPackage,
  markPackageSent,
};
