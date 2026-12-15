// Pure key-registry policy for GoldenHope synchronization.
//
// The encrypted envelope (sync-envelope.js) proves that a package was sealed
// and signed by the holder of a particular key. It cannot decide whether that
// key belongs to an authorized branch or device; the owner-maintained registry
// does. This module validates registry entries and answers two questions:
//
//   evaluateSenderTrust(header, registry, context)
//     May this signed package be accepted as coming from a trusted sender?
//
//   selectRecipientKey(registry, context)
//     Which active encryption key should be used to address a package?
//
// Nothing here touches the database, Electron, or the filesystem. The
// sync_key_registry table is read/written by later, review-gated phases.

const {
  keyIdFromPublicKey,
  isLowOrderX25519PublicKey,
} = require('./sync-envelope');

const KEY_PURPOSES = ['SIGNING', 'ENCRYPTION'];
const KEY_STATUSES = ['PENDING', 'ACTIVE', 'EXPIRED', 'REVOKED'];
const KEY_ALGORITHMS = ['Ed25519', 'X25519'];

const TRUST_REASONS = [
  'OK',
  'UNKNOWN_KEY',
  'KEY_MISMATCH',
  'WRONG_KEY_PURPOSE',
  'KEY_NOT_ACTIVE',
  'KEY_REVOKED',
  'KEY_EXPIRED',
  'KEY_NOT_YET_VALID',
  'BRANCH_MISMATCH',
  'INSTALLATION_MISMATCH',
];

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_ID_PATTERN = /^[A-Za-z0-9._:-]{1,100}$/;
const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

const ENTRY_KEYS = [
  'keyId',
  'installationId',
  'branchId',
  'deviceId',
  'purpose',
  'algorithm',
  'publicKey',
  'status',
  'validFrom',
  'validUntil',
  'revokedAt',
  'revokedReason',
];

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
}

function assertInteger(value, name, minimum) {
  if (!Number.isInteger(value) || value < minimum) {
    throw new Error(`${name} must be an integer >= ${minimum}.`);
  }
}

function assertString(value, name, minimum, maximum) {
  if (typeof value !== 'string' || value.length < minimum || value.length > maximum) {
    throw new Error(`${name} must be ${minimum}-${maximum} characters.`);
  }
}

function normalizePurpose(value) {
  const text = String(value == null ? '' : value).trim().toUpperCase();
  if (!KEY_PURPOSES.includes(text)) {
    throw new Error(`registry entry.purpose must be one of ${KEY_PURPOSES.join(', ')}.`);
  }
  return text;
}

function normalizeStatus(value) {
  const text = String(value == null ? '' : value).trim().toUpperCase();
  if (!KEY_STATUSES.includes(text)) {
    throw new Error(`registry entry.status must be one of ${KEY_STATUSES.join(', ')}.`);
  }
  return text;
}

function normalizeAlgorithm(value) {
  const text = String(value == null ? '' : value).trim();
  if (text.toUpperCase() === 'ED25519') return 'Ed25519';
  if (text.toUpperCase() === 'X25519') return 'X25519';
  throw new Error(`registry entry.algorithm must be one of ${KEY_ALGORITHMS.join(', ')}.`);
}

function parseTime(value, name) {
  if (value == null || value === '') return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new Error(`${name} must be a valid date.`);
    return new Date(value.getTime());
  }
  if (typeof value !== 'string' || !TIMESTAMP_PATTERN.test(value)) {
    throw new Error(`${name} must be an ISO-8601 timestamp.`);
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`${name} must be a valid date.`);
  return date;
}

function parseNow(value) {
  if (value == null) return new Date();
  return parseTime(value, 'now');
}

function normalizePublicKey(value, algorithm, name) {
  let raw;
  if (typeof value === 'string') {
    if (value.length === 0 || value.length % 4 !== 0 || !BASE64_PATTERN.test(value)) {
      throw new Error(`${name} must be canonical base64.`);
    }
    raw = Buffer.from(value, 'base64');
    if (raw.length !== 32) throw new Error(`${name} must decode to 32 bytes.`);
  } else if (isPlainObject(value)) {
    if (value.kty !== 'OKP' || value.crv !== algorithm) {
      throw new Error(`${name} must be an ${algorithm} JWK.`);
    }
    if (typeof value.x !== 'string' || !BASE64URL_PATTERN.test(value.x)) {
      throw new Error(`${name}.x must be base64url.`);
    }
    raw = Buffer.from(value.x, 'base64url');
    if (raw.length !== 32) throw new Error(`${name} must decode to 32 bytes.`);
  } else {
    throw new Error(`${name} must be base64 text or an OKP JWK.`);
  }
  if (algorithm === 'X25519' && isLowOrderX25519PublicKey(raw)) {
    throw new Error(`${name} is a low-order X25519 public key.`);
  }
  return raw.toString('base64');
}

function jwkFromStoredKey(publicKeyBase64, algorithm) {
  return {
    kty: 'OKP',
    crv: algorithm,
    x: Buffer.from(publicKeyBase64, 'base64').toString('base64url'),
  };
}

function normalizeRegistryEntry(entry) {
  assertPlainObject(entry, 'registry entry');
  assertAllowedKeys(entry, ENTRY_KEYS, 'registry entry');

  if (typeof entry.keyId !== 'string' || !KEY_ID_PATTERN.test(entry.keyId)) {
    throw new Error('registry entry.keyId is invalid.');
  }
  const installationId = String(entry.installationId == null ? '' : entry.installationId).toLowerCase();
  assertUuid(installationId, 'registry entry.installationId');
  assertInteger(Number(entry.branchId), 'registry entry.branchId', 1);
  assertString(entry.deviceId, 'registry entry.deviceId', 1, 100);

  const purpose = normalizePurpose(entry.purpose);
  const algorithm = normalizeAlgorithm(entry.algorithm);
  if (purpose === 'SIGNING' && algorithm !== 'Ed25519') {
    throw new Error('A signing key must use Ed25519.');
  }
  if (purpose === 'ENCRYPTION' && algorithm !== 'X25519') {
    throw new Error('An encryption key must use X25519.');
  }

  const publicKey = normalizePublicKey(entry.publicKey, algorithm, 'registry entry.publicKey');
  const derivedKeyId = keyIdFromPublicKey(jwkFromStoredKey(publicKey, algorithm));
  if (derivedKeyId !== entry.keyId) {
    throw new Error('registry entry.keyId does not match its public key.');
  }

  const status = normalizeStatus(entry.status);
  const validFrom = parseTime(entry.validFrom, 'registry entry.validFrom');
  const validUntil = parseTime(entry.validUntil, 'registry entry.validUntil');
  const revokedAt = parseTime(entry.revokedAt, 'registry entry.revokedAt');
  let revokedReason = null;
  if (entry.revokedReason != null) {
    assertString(entry.revokedReason, 'registry entry.revokedReason', 1, 500);
    revokedReason = entry.revokedReason;
  }

  if (validFrom && validUntil && validUntil <= validFrom) {
    throw new Error('registry entry.validUntil must be after validFrom.');
  }
  if (status === 'REVOKED' && !revokedAt) {
    throw new Error('A revoked key requires revokedAt.');
  }
  if (status !== 'REVOKED' && revokedAt) {
    throw new Error('revokedAt is only valid for a revoked key.');
  }
  if (status !== 'REVOKED' && revokedReason) {
    throw new Error('revokedReason is only valid for a revoked key.');
  }

  return {
    keyId: entry.keyId,
    installationId,
    branchId: Number(entry.branchId),
    deviceId: entry.deviceId,
    purpose,
    algorithm,
    publicKey,
    status,
    validFrom,
    validUntil,
    revokedAt,
    revokedReason,
  };
}

function normalizeRegistry(entries) {
  if (!Array.isArray(entries)) throw new Error('registry must be an array.');
  const seen = new Set();
  const normalized = entries.map((entry) => {
    const value = normalizeRegistryEntry(entry);
    if (seen.has(value.keyId)) {
      throw new Error(`Duplicate key id in registry: ${value.keyId}.`);
    }
    seen.add(value.keyId);
    return value;
  });
  return normalized;
}

function assertSenderHeader(header) {
  assertPlainObject(header, 'header');
  assertPlainObject(header.sender, 'header.sender');
  const { keyId, publicKey } = header.sender;
  if (typeof keyId !== 'string' || !KEY_ID_PATTERN.test(keyId)) {
    throw new Error('header.sender.keyId is invalid.');
  }
  const stored = normalizePublicKey(publicKey, 'Ed25519', 'header.sender.publicKey');
  const derived = keyIdFromPublicKey(jwkFromStoredKey(stored, 'Ed25519'));
  if (derived !== keyId) throw new Error('header.sender.keyId does not match its public key.');
  return { keyId, publicKey: stored };
}

function assertContext(options, extraAllowed = []) {
  assertPlainObject(options, 'options');
  assertAllowedKeys(options, ['now', 'branchId', 'installationId', ...extraAllowed], 'options');
  const now = parseNow(options.now);
  let branchId = null;
  if (options.branchId != null) {
    branchId = Number(options.branchId);
    assertInteger(branchId, 'options.branchId', 1);
  }
  let installationId = null;
  if (options.installationId != null) {
    installationId = String(options.installationId).toLowerCase();
    assertUuid(installationId, 'options.installationId');
  }
  return { now, branchId, installationId };
}

function evaluateSenderTrust(header, registry, options = {}) {
  const sender = assertSenderHeader(header);
  const entries = normalizeRegistry(registry);
  const context = assertContext(options);
  const entry = entries.find((item) => item.keyId === sender.keyId);

  if (!entry) return { trusted: false, reason: 'UNKNOWN_KEY', entry: null };
  if (entry.publicKey !== sender.publicKey) {
    return { trusted: false, reason: 'KEY_MISMATCH', entry };
  }
  if (entry.purpose !== 'SIGNING') {
    return { trusted: false, reason: 'WRONG_KEY_PURPOSE', entry };
  }
  if (entry.status === 'REVOKED') return { trusted: false, reason: 'KEY_REVOKED', entry };
  if (entry.status === 'PENDING') return { trusted: false, reason: 'KEY_NOT_ACTIVE', entry };
  if (entry.status === 'EXPIRED') return { trusted: false, reason: 'KEY_EXPIRED', entry };
  if (entry.validFrom && context.now < entry.validFrom) {
    return { trusted: false, reason: 'KEY_NOT_YET_VALID', entry };
  }
  if (entry.validUntil && context.now > entry.validUntil) {
    return { trusted: false, reason: 'KEY_EXPIRED', entry };
  }
  if (context.branchId != null && entry.branchId !== context.branchId) {
    return { trusted: false, reason: 'BRANCH_MISMATCH', entry };
  }
  if (context.installationId != null && entry.installationId !== context.installationId) {
    return { trusted: false, reason: 'INSTALLATION_MISMATCH', entry };
  }
  return { trusted: true, reason: 'OK', entry };
}

function findActiveKeys(registry, options = {}) {
  assertPlainObject(options, 'options');
  assertAllowedKeys(options, ['now', 'branchId', 'installationId', 'purpose', 'algorithm'], 'options');
  const context = assertContext(options, ['purpose', 'algorithm']);
  const purpose = options.purpose == null ? null : normalizePurpose(options.purpose);
  const algorithm = options.algorithm == null ? null : normalizeAlgorithm(options.algorithm);
  if (purpose && algorithm) {
    if (purpose === 'SIGNING' && algorithm !== 'Ed25519') throw new Error('A signing key must use Ed25519.');
    if (purpose === 'ENCRYPTION' && algorithm !== 'X25519') throw new Error('An encryption key must use X25519.');
  }

  return normalizeRegistry(registry).filter((entry) => {
    if (entry.status !== 'ACTIVE') return false;
    if (entry.validFrom && context.now < entry.validFrom) return false;
    if (entry.validUntil && context.now > entry.validUntil) return false;
    if (context.branchId != null && entry.branchId !== context.branchId) return false;
    if (context.installationId != null && entry.installationId !== context.installationId) return false;
    if (purpose && entry.purpose !== purpose) return false;
    if (algorithm && entry.algorithm !== algorithm) return false;
    return true;
  });
}

function selectRecipientKey(registry, options = {}) {
  if (!options || (options.branchId == null && options.installationId == null)) {
    throw new Error('selectRecipientKey requires a branchId or installationId.');
  }
  const keys = findActiveKeys(registry, {
    ...options,
    purpose: 'ENCRYPTION',
    algorithm: 'X25519',
  });
  if (keys.length === 0) return null;
  if (keys.length > 1) {
    throw new Error(
      `Multiple active encryption keys match; specify installationId or key id: ${keys
        .map((entry) => entry.keyId)
        .join(', ')}.`
    );
  }
  return keys[0];
}

// Verify that a recipient descriptor points at an active encryption key that is
// already trusted in the local registry. A syntactically valid public identity
// bundle is not enough on its own: the operator must register the peer first.
function evaluateRecipientRegistration(registry, recipient, options = {}) {
  assertPlainObject(recipient, 'recipient');
  assertAllowedKeys(recipient, [
    'installationId',
    'branchId',
    'deviceId',
    'encryptionKeyId',
    'publicKey',
    'role',
  ], 'recipient');
  const installationId = String(recipient.installationId == null ? '' : recipient.installationId)
    .toLowerCase();
  assertUuid(installationId, 'recipient.installationId');
  const branchId = Number(recipient.branchId);
  assertInteger(branchId, 'recipient.branchId', 1);
  assertString(recipient.deviceId, 'recipient.deviceId', 1, 100);
  if (typeof recipient.encryptionKeyId !== 'string'
      || !KEY_ID_PATTERN.test(recipient.encryptionKeyId)) {
    throw new Error('recipient.encryptionKeyId is invalid.');
  }
  assertPlainObject(recipient.publicKey, 'recipient.publicKey');
  if (recipient.publicKey.kty !== 'OKP' || recipient.publicKey.crv !== 'X25519') {
    throw new Error('recipient.publicKey must be an X25519 JWK.');
  }
  if (typeof recipient.publicKey.x !== 'string'
      || !BASE64URL_PATTERN.test(recipient.publicKey.x)) {
    throw new Error('recipient.publicKey.x must be base64url.');
  }
  const rawPublicKey = Buffer.from(recipient.publicKey.x, 'base64url');
  if (rawPublicKey.length !== 32 || rawPublicKey.toString('base64url') !== recipient.publicKey.x) {
    throw new Error('recipient.publicKey.x must decode to 32 bytes of canonical base64url.');
  }
  if (isLowOrderX25519PublicKey(rawPublicKey)) {
    throw new Error('recipient.publicKey.x is a low-order X25519 public key.');
  }
  if (keyIdFromPublicKey(recipient.publicKey) !== recipient.encryptionKeyId) {
    throw new Error('recipient.encryptionKeyId does not match its public key.');
  }

  assertPlainObject(options, 'options');
  assertAllowedKeys(options, ['now'], 'options');
  const now = parseNow(options.now);
  const entries = normalizeRegistry(registry);
  const entry = entries.find((item) => item.keyId === recipient.encryptionKeyId);

  if (!entry) return { trusted: false, reason: 'UNKNOWN_RECIPIENT_KEY', entry: null };
  if (entry.purpose !== 'ENCRYPTION' || entry.algorithm !== 'X25519') {
    return { trusted: false, reason: 'WRONG_RECIPIENT_KEY_PURPOSE', entry };
  }
  if (entry.status === 'REVOKED') return { trusted: false, reason: 'RECIPIENT_KEY_REVOKED', entry };
  if (entry.status === 'PENDING') return { trusted: false, reason: 'RECIPIENT_KEY_PENDING', entry };
  if (entry.status === 'EXPIRED') return { trusted: false, reason: 'RECIPIENT_KEY_EXPIRED', entry };
  if (entry.status !== 'ACTIVE') {
    return { trusted: false, reason: 'RECIPIENT_KEY_NOT_ACTIVE', entry };
  }
  if (entry.validFrom && now < entry.validFrom) {
    return { trusted: false, reason: 'RECIPIENT_KEY_NOT_YET_VALID', entry };
  }
  if (entry.validUntil && now > entry.validUntil) {
    return { trusted: false, reason: 'RECIPIENT_KEY_EXPIRED', entry };
  }
  if (entry.installationId !== installationId) {
    return { trusted: false, reason: 'RECIPIENT_INSTALLATION_MISMATCH', entry };
  }
  if (entry.branchId !== branchId) {
    return { trusted: false, reason: 'RECIPIENT_BRANCH_MISMATCH', entry };
  }
  if (entry.deviceId !== recipient.deviceId) {
    return { trusted: false, reason: 'RECIPIENT_DEVICE_MISMATCH', entry };
  }
  if (entry.publicKey !== rawPublicKey.toString('base64')) {
    return { trusted: false, reason: 'RECIPIENT_KEY_MISMATCH', entry };
  }
  return { trusted: true, reason: 'OK', entry };
}

module.exports = {
  KEY_PURPOSES,
  KEY_STATUSES,
  KEY_ALGORITHMS,
  TRUST_REASONS,
  normalizeRegistryEntry,
  normalizeRegistry,
  jwkFromStoredKey,
  evaluateSenderTrust,
  evaluateRecipientRegistration,
  findActiveKeys,
  selectRecipientKey,
};
