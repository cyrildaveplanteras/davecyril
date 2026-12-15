// Per-installation identity and protected key storage for GoldenHope sync.
//
// Each installation owns one Ed25519 signing key and one X25519 encryption key.
// The public halves are registered with the owner; the private halves never
// leave this installation. This module creates, validates, protects, loads, and
// saves that identity. It is intentionally independent of Electron and the
// database:
//
//   - pass { safeStorage } from Electron to protect the file with the OS
//     credential store (DPAPI on Windows, Keychain on macOS, libsecret on Linux);
//   - pass { passphrase } when safeStorage is unavailable or a recovery export
//     is required. The passphrase fallback uses scrypt + AES-256-GCM.
//
// The file contains private keys. Never log it, email it, or commit it. Later
// phases wire this into the main process; sync.enabled stays false for now.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { generateInstallationKeys, importKeyBundle } = require('./sync-envelope');
const { normalizeRegistryEntry } = require('./sync-key-registry');
const { stableStringify } = require('./sync-package');

const IDENTITY_VERSION = 1;
const FILE_FORMAT = 'goldenhope-installation';
const FILE_VERSION = 1;
const PUBLIC_IDENTITY_FORMAT = 'goldenhope-public-identity';
const PUBLIC_IDENTITY_VERSION = 1;
const PROTECTION_MODES = ['safeStorage', 'passphrase'];
const ROLES = ['OWNER', 'BRANCH'];
const MAX_FILE_BYTES = 256 * 1024;
const PASSPHRASE_MIN_LENGTH = 12;
const SCRYPT = { N: 32768, r: 8, p: 1, keyLength: 32, maxmem: 64 * 1024 * 1024 };
const SCRYPT_SALT_BYTES = 16;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const BRANCH_CODE_PATTERN = /^[A-Z0-9]{1,10}$/;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

const IDENTITY_KEYS = [
  'version',
  'installationId',
  'role',
  'branchId',
  'branchCode',
  'deviceId',
  'createdAtUtc',
  'keys',
];
const ENVELOPE_KEYS = ['format', 'version', 'protection', 'payload', 'iv', 'tag', 'kdf'];
const KDF_KEYS = ['name', 'salt', 'N', 'r', 'p', 'keyLength'];
const PUBLIC_IDENTITY_KEYS = [
  'format',
  'version',
  'installationId',
  'role',
  'branchId',
  'branchCode',
  'deviceId',
  'createdAtUtc',
  'keys',
];
const PUBLIC_KEY_KEYS = ['keyId', 'purpose', 'algorithm', 'publicKey', 'status', 'validFrom'];
const PROTECT_OPTION_KEYS = ['safeStorage', 'passphrase', 'forcePassphrase', 'overwrite'];
const ENSURE_OPTION_KEYS = [
  ...PROTECT_OPTION_KEYS,
  'identity',
  'installationId',
  'role',
  'branchId',
  'branchCode',
  'deviceId',
  'createdAtUtc',
  'keys',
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

function assertIsoUtc(value, name) {
  if (typeof value !== 'string' || !ISO_UTC_PATTERN.test(value)) {
    throw new Error(`${name} must be an ISO-8601 UTC timestamp with milliseconds.`);
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString() !== value) {
    throw new Error(`${name} must be a valid UTC timestamp.`);
  }
}

function normalizeRole(value) {
  const role = String(value == null ? '' : value).trim().toUpperCase();
  if (!ROLES.includes(role)) throw new Error(`role must be one of ${ROLES.join(', ')}.`);
  return role;
}

function normalizeBranchCode(value) {
  const code = String(value == null ? '' : value).trim().toUpperCase();
  if (!BRANCH_CODE_PATTERN.test(code)) {
    throw new Error('branchCode must be 1-10 uppercase letters or digits.');
  }
  return code;
}

function normalizeBranchId(value) {
  const branchId = Number(value);
  if (!Number.isInteger(branchId) || branchId < 1) {
    throw new Error('branchId must be an integer >= 1.');
  }
  return branchId;
}

function normalizeDeviceId(value) {
  const deviceId = String(value == null ? '' : value);
  if (!DEVICE_ID_PATTERN.test(deviceId)) {
    throw new Error('deviceId must be 1-100 letters, digits, or . _ : - and start with a letter or digit.');
  }
  return deviceId;
}

function decodeBase64(value, name, expectedBytes) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length % 4 !== 0 ||
    !BASE64_PATTERN.test(value)
  ) {
    throw new Error(`${name} must be canonical base64.`);
  }
  const buffer = Buffer.from(value, 'base64');
  if (buffer.toString('base64') !== value) throw new Error(`${name} must be canonical base64.`);
  if (expectedBytes != null && buffer.length !== expectedBytes) {
    throw new Error(`${name} must decode to ${expectedBytes} bytes.`);
  }
  return buffer;
}

function encodeBase64(buffer) {
  return Buffer.from(buffer).toString('base64');
}

function normalizeIdentityFields(value, name) {
  assertPlainObject(value, name);
  const installationId = String(value.installationId == null ? '' : value.installationId).toLowerCase();
  assertUuid(installationId, `${name}.installationId`);
  const role = normalizeRole(value.role);
  const branchId = normalizeBranchId(value.branchId);
  const branchCode = normalizeBranchCode(value.branchCode);
  const deviceId = normalizeDeviceId(value.deviceId);
  assertIsoUtc(value.createdAtUtc, `${name}.createdAtUtc`);
  return { installationId, role, branchId, branchCode, deviceId, createdAtUtc: value.createdAtUtc };
}

function normalizeIdentity(identity) {
  assertPlainObject(identity, 'identity');
  assertAllowedKeys(identity, IDENTITY_KEYS, 'identity');
  if (identity.version !== IDENTITY_VERSION) {
    throw new Error(`Unsupported installation identity version: ${identity.version}.`);
  }
  const fields = normalizeIdentityFields(identity, 'identity');

  assertPlainObject(identity.keys, 'identity.keys');
  assertAllowedKeys(identity.keys, ['signing', 'encryption'], 'identity.keys');
  const keys = importKeyBundle({
    version: 1,
    signing: identity.keys.signing,
    encryption: identity.keys.encryption,
  });
  return { version: IDENTITY_VERSION, ...fields, keys };
}

function createInstallationIdentity(options = {}) {
  assertPlainObject(options, 'options');
  assertAllowedKeys(
    options,
    ['installationId', 'role', 'branchId', 'branchCode', 'deviceId', 'createdAtUtc', 'keys'],
    'options'
  );

  let installationId = options.installationId;
  if (installationId == null) {
    installationId = crypto.randomUUID();
  } else {
    installationId = String(installationId).toLowerCase();
    assertUuid(installationId, 'options.installationId');
  }

  const createdAtUtc = options.createdAtUtc == null
    ? new Date().toISOString()
    : options.createdAtUtc;
  const identity = {
    version: IDENTITY_VERSION,
    installationId,
    role: options.role,
    branchId: options.branchId,
    branchCode: options.branchCode,
    deviceId: options.deviceId,
    createdAtUtc,
    keys: options.keys == null ? generateInstallationKeys() : options.keys,
  };
  return normalizeIdentity(identity);
}

function publicKeyBase64(jwk) {
  return Buffer.from(jwk.x, 'base64url').toString('base64');
}

function publicRegistryEntries(identity) {
  const value = normalizeIdentity(identity);
  const common = {
    installationId: value.installationId,
    branchId: value.branchId,
    deviceId: value.deviceId,
    status: 'ACTIVE',
    validFrom: value.createdAtUtc,
  };
  return [
    {
      ...common,
      keyId: value.keys.signing.keyId,
      purpose: 'SIGNING',
      algorithm: 'Ed25519',
      publicKey: publicKeyBase64(value.keys.signing.publicKey),
    },
    {
      ...common,
      keyId: value.keys.encryption.keyId,
      purpose: 'ENCRYPTION',
      algorithm: 'X25519',
      publicKey: publicKeyBase64(value.keys.encryption.publicKey),
    },
  ];
}

function describeInstallation(identity) {
  const value = normalizeIdentity(identity);
  return {
    installationId: value.installationId,
    role: value.role,
    branchId: value.branchId,
    branchCode: value.branchCode,
    deviceId: value.deviceId,
    createdAtUtc: value.createdAtUtc,
    signingKeyId: value.keys.signing.keyId,
    encryptionKeyId: value.keys.encryption.keyId,
  };
}

function publicKeyEntry(entry) {
  return {
    keyId: entry.keyId,
    purpose: entry.purpose,
    algorithm: entry.algorithm,
    publicKey: entry.publicKey,
    status: entry.status,
    validFrom: entry.validFrom,
  };
}

function exportPublicIdentity(identity) {
  const value = normalizeIdentity(identity);
  return {
    format: PUBLIC_IDENTITY_FORMAT,
    version: PUBLIC_IDENTITY_VERSION,
    installationId: value.installationId,
    role: value.role,
    branchId: value.branchId,
    branchCode: value.branchCode,
    deviceId: value.deviceId,
    createdAtUtc: value.createdAtUtc,
    keys: publicRegistryEntries(value).map(publicKeyEntry),
  };
}

function serializeRegistryEntry(entry) {
  return {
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
  };
}

function importPublicIdentity(input) {
  let parsed = input;
  if (typeof input === 'string') {
    try {
      parsed = JSON.parse(input);
    } catch (_) {
      throw new Error('Public identity is not valid JSON.');
    }
  }
  assertPlainObject(parsed, 'public identity');
  assertAllowedKeys(parsed, PUBLIC_IDENTITY_KEYS, 'public identity');
  if (parsed.format !== PUBLIC_IDENTITY_FORMAT) {
    throw new Error('public identity has an unknown format.');
  }
  if (parsed.version !== PUBLIC_IDENTITY_VERSION) {
    throw new Error(`Unsupported public identity version: ${parsed.version}.`);
  }

  const installation = normalizeIdentityFields(parsed, 'public identity');
  if (!Array.isArray(parsed.keys) || parsed.keys.length !== 2) {
    throw new Error('public identity must contain exactly two keys.');
  }

  const entries = parsed.keys.map((key, index) => {
    const name = `public identity.keys[${index}]`;
    assertPlainObject(key, name);
    assertAllowedKeys(key, PUBLIC_KEY_KEYS, name);
    const normalized = normalizeRegistryEntry({
      installationId: installation.installationId,
      branchId: installation.branchId,
      deviceId: installation.deviceId,
      ...key,
    });
    if (normalized.status !== 'ACTIVE') {
      throw new Error(`${name} must be an active key.`);
    }
    if (!normalized.validFrom) {
      throw new Error(`${name} must include validFrom.`);
    }
    return serializeRegistryEntry(normalized);
  });

  const signing = entries.filter((entry) => entry.purpose === 'SIGNING');
  const encryption = entries.filter((entry) => entry.purpose === 'ENCRYPTION');
  if (signing.length !== 1 || encryption.length !== 1) {
    throw new Error('public identity must contain one signing key and one encryption key.');
  }
  if (new Set(entries.map((entry) => entry.keyId)).size !== entries.length) {
    throw new Error('public identity contains duplicate key ids.');
  }

  return {
    format: PUBLIC_IDENTITY_FORMAT,
    version: PUBLIC_IDENTITY_VERSION,
    installation,
    entries,
  };
}

// Human-checkable fingerprint of a public identity bundle. The digest covers
// the canonical public identity fields and both public keys only; it never
// includes private material. Running it on the exported bundle of either
// installation produces the same value as running it on the received file.
function fingerprintPublicIdentity(input) {
  const imported = importPublicIdentity(input);
  const keys = imported.entries
    .map((entry) => ({
      keyId: entry.keyId,
      purpose: entry.purpose,
      algorithm: entry.algorithm,
      publicKey: entry.publicKey,
    }))
    .sort((left, right) => (
      left.keyId < right.keyId ? -1 : left.keyId > right.keyId ? 1 : 0
    ));
  const canonical = {
    format: imported.format,
    version: imported.version,
    installationId: imported.installation.installationId,
    role: imported.installation.role,
    branchId: imported.installation.branchId,
    branchCode: imported.installation.branchCode,
    deviceId: imported.installation.deviceId,
    createdAtUtc: imported.installation.createdAtUtc,
    keys,
  };
  const digest = crypto
    .createHash('sha256')
    .update(stableStringify(canonical), 'utf8')
    .digest('hex');
  const display = digest.slice(0, 32).toUpperCase().match(/.{4}/g).join('-');
  return {
    algorithm: 'SHA-256',
    scope: 'goldenhope-public-identity-v1',
    digest,
    display,
    installation: imported.installation,
    keys,
  };
}

// Single backend policy used for both create and load paths, including the
// bootstrap and CLI. On Linux, Electron can fall back to a plaintext-like
// `basic_text` backend; treat it as unavailable so the passphrase path is used.
function safeStorageAvailable(safeStorage) {
  if (!safeStorage || typeof safeStorage !== 'object') return false;
  if (typeof safeStorage.isEncryptionAvailable !== 'function') return false;
  if (typeof safeStorage.encryptString !== 'function') return false;
  if (typeof safeStorage.decryptString !== 'function') return false;
  try {
    if (safeStorage.isEncryptionAvailable() !== true) return false;
  } catch (_) {
    return false;
  }
  if (typeof safeStorage.getSelectedStorageBackend === 'function') {
    try {
      if (safeStorage.getSelectedStorageBackend() === 'basic_text') return false;
    } catch (_) { /* backend not queryable on this platform */ }
  }
  return true;
}

function assertPassphrase(passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length < PASSPHRASE_MIN_LENGTH) {
    throw new Error(`passphrase must be at least ${PASSPHRASE_MIN_LENGTH} characters.`);
  }
}

function kdfAad(kdf) {
  return Buffer.from(JSON.stringify({
    format: FILE_FORMAT,
    version: FILE_VERSION,
    protection: 'passphrase',
    kdf: {
      name: kdf.name,
      salt: kdf.salt,
      N: kdf.N,
      r: kdf.r,
      p: kdf.p,
      keyLength: kdf.keyLength,
    },
  }), 'utf8');
}

function derivePassphraseKey(passphrase, kdf) {
  const salt = decodeBase64(kdf.salt, 'envelope.kdf.salt', SCRYPT_SALT_BYTES);
  return crypto.scryptSync(passphrase, salt, kdf.keyLength, {
    N: kdf.N,
    r: kdf.r,
    p: kdf.p,
    maxmem: SCRYPT.maxmem,
  });
}

function protectWithPassphrase(identity, passphrase) {
  assertPassphrase(passphrase);
  const plaintext = JSON.stringify(normalizeIdentity(identity));
  const salt = crypto.randomBytes(SCRYPT_SALT_BYTES);
  const iv = crypto.randomBytes(GCM_IV_BYTES);
  const kdf = {
    name: 'scrypt',
    salt: encodeBase64(salt),
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    keyLength: SCRYPT.keyLength,
  };
  const key = crypto.scryptSync(passphrase, salt, SCRYPT.keyLength, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: SCRYPT.maxmem,
  });
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(kdfAad(kdf));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    format: FILE_FORMAT,
    version: FILE_VERSION,
    protection: 'passphrase',
    payload: encodeBase64(ciphertext),
    iv: encodeBase64(iv),
    tag: encodeBase64(cipher.getAuthTag()),
    kdf,
  };
}

function protectWithSafeStorage(identity, safeStorage) {
  const plaintext = JSON.stringify(normalizeIdentity(identity));
  const encrypted = safeStorage.encryptString(plaintext);
  if (!Buffer.isBuffer(encrypted) || encrypted.length === 0) {
    throw new Error('safeStorage.encryptString did not return a non-empty Buffer.');
  }
  return {
    format: FILE_FORMAT,
    version: FILE_VERSION,
    protection: 'safeStorage',
    payload: encodeBase64(encrypted),
  };
}

function protectInstallationIdentity(identity, options = {}) {
  assertPlainObject(options, 'options');
  assertAllowedKeys(options, PROTECT_OPTION_KEYS, 'options');
  const value = normalizeIdentity(identity);

  const forcePassphrase = options.forcePassphrase === true;
  if (!forcePassphrase && safeStorageAvailable(options.safeStorage)) {
    return protectWithSafeStorage(value, options.safeStorage);
  }
  if (options.passphrase != null) {
    return protectWithPassphrase(value, options.passphrase);
  }
  throw new Error(
    'No secure storage is available. Provide an Electron safeStorage adapter or a passphrase of at least '
    + `${PASSPHRASE_MIN_LENGTH} characters.`
  );
}

function validateEnvelope(envelope) {
  assertPlainObject(envelope, 'identity file');
  assertAllowedKeys(envelope, ENVELOPE_KEYS, 'identity file');
  if (envelope.format !== FILE_FORMAT) throw new Error('identity file has an unknown format.');
  if (envelope.version !== FILE_VERSION) {
    throw new Error(`Unsupported identity file version: ${envelope.version}.`);
  }
  if (!PROTECTION_MODES.includes(envelope.protection)) {
    throw new Error(`Unsupported identity protection mode: ${envelope.protection}.`);
  }
  const payload = decodeBase64(envelope.payload, 'identity file.payload');
  if (payload.length > MAX_FILE_BYTES) throw new Error('identity file.payload is too large.');

  if (envelope.protection === 'safeStorage') {
    if (envelope.iv != null || envelope.tag != null || envelope.kdf != null) {
      throw new Error('A safeStorage identity file must not contain passphrase fields.');
    }
    return;
  }

  assertPlainObject(envelope.kdf, 'identity file.kdf');
  assertAllowedKeys(envelope.kdf, KDF_KEYS, 'identity file.kdf');
  if (
    envelope.kdf.name !== 'scrypt' ||
    envelope.kdf.N !== SCRYPT.N ||
    envelope.kdf.r !== SCRYPT.r ||
    envelope.kdf.p !== SCRYPT.p ||
    envelope.kdf.keyLength !== SCRYPT.keyLength
  ) {
    throw new Error('identity file.kdf uses unsupported scrypt parameters.');
  }
  decodeBase64(envelope.kdf.salt, 'identity file.kdf.salt', SCRYPT_SALT_BYTES);
  decodeBase64(envelope.iv, 'identity file.iv', GCM_IV_BYTES);
  decodeBase64(envelope.tag, 'identity file.tag', GCM_TAG_BYTES);
}

function unprotectWithPassphrase(envelope, passphrase) {
  assertPassphrase(passphrase);
  const key = derivePassphraseKey(passphrase, envelope.kdf);
  const iv = decodeBase64(envelope.iv, 'identity file.iv', GCM_IV_BYTES);
  const tag = decodeBase64(envelope.tag, 'identity file.tag', GCM_TAG_BYTES);
  const ciphertext = decodeBase64(envelope.payload, 'identity file.payload');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(kdfAad(envelope.kdf));
  decipher.setAuthTag(tag);
  let plaintext;
  try {
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch (_) {
    throw new Error('Invalid passphrase or corrupted installation identity file.');
  }
  let parsed;
  try {
    parsed = JSON.parse(plaintext);
  } catch (_) {
    throw new Error('Decrypted installation identity is not valid JSON.');
  }
  return normalizeIdentity(parsed);
}

function unprotectWithSafeStorage(envelope, safeStorage) {
  if (!safeStorageAvailable(safeStorage)) {
    throw new Error('This installation identity is protected by the OS credential store, which is unavailable.');
  }
  let plaintext;
  try {
    plaintext = safeStorage.decryptString(decodeBase64(envelope.payload, 'identity file.payload'));
  } catch (_) {
    throw new Error('The OS credential store could not decrypt the installation identity.');
  }
  let parsed;
  try {
    parsed = JSON.parse(plaintext);
  } catch (_) {
    throw new Error('Decrypted installation identity is not valid JSON.');
  }
  return normalizeIdentity(parsed);
}

function unprotectInstallationIdentity(envelope, options = {}) {
  validateEnvelope(envelope);
  assertPlainObject(options, 'options');
  assertAllowedKeys(options, ['safeStorage', 'passphrase'], 'options');
  if (envelope.protection === 'safeStorage') {
    return unprotectWithSafeStorage(envelope, options.safeStorage);
  }
  if (options.passphrase == null) {
    throw new Error('This installation identity requires a passphrase.');
  }
  return unprotectWithPassphrase(envelope, options.passphrase);
}

function identityPath(userDataDir) {
  if (typeof userDataDir !== 'string' || userDataDir.length === 0) {
    throw new Error('userDataDir must be a non-empty path.');
  }
  return path.join(userDataDir, 'sync', 'installation.identity');
}

function readIdentityFile(filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw new Error('filePath must be a non-empty path.');
  }
  const stats = fs.statSync(filePath);
  if (!stats.isFile()) throw new Error('installation identity path is not a file.');
  if (stats.size > MAX_FILE_BYTES) throw new Error('installation identity file is too large.');
  const raw = fs.readFileSync(filePath, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (_) {
    throw new Error('installation identity file is not valid JSON.');
  }
  validateEnvelope(parsed);
  return parsed;
}

function loadInstallationIdentity(filePath, options = {}) {
  const envelope = readIdentityFile(filePath);
  return {
    identity: unprotectInstallationIdentity(envelope, options),
    protection: envelope.protection,
  };
}

function writeIdentityFile(filePath, envelope, overwrite) {
  if (!overwrite && fs.existsSync(filePath)) {
    throw new Error('Refusing to overwrite an existing installation identity.');
  }
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const tempPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  );
  const payload = JSON.stringify(envelope);
  const fd = fs.openSync(tempPath, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, payload, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try { fs.unlinkSync(tempPath); } catch (_) { /* ignore */ }
    throw error;
  }
}

function saveInstallationIdentity(filePath, identity, options = {}) {
  assertPlainObject(options, 'options');
  assertAllowedKeys(options, PROTECT_OPTION_KEYS, 'options');
  const value = normalizeIdentity(identity);
  const envelope = protectInstallationIdentity(value, options);
  writeIdentityFile(filePath, envelope, options.overwrite === true);
  return {
    path: filePath,
    protection: envelope.protection,
    summary: describeInstallation(value),
  };
}

function ensureInstallationIdentity(filePath, options = {}) {
  assertPlainObject(options, 'options');
  assertAllowedKeys(options, ENSURE_OPTION_KEYS, 'options');

  if (fs.existsSync(filePath)) {
    const loaded = loadInstallationIdentity(filePath, {
      safeStorage: options.safeStorage,
      passphrase: options.passphrase,
    });
    return {
      path: filePath,
      created: false,
      protection: loaded.protection,
      identity: loaded.identity,
      summary: describeInstallation(loaded.identity),
    };
  }

  const identity = options.identity == null
    ? createInstallationIdentity({
        installationId: options.installationId,
        role: options.role,
        branchId: options.branchId,
        branchCode: options.branchCode,
        deviceId: options.deviceId,
        createdAtUtc: options.createdAtUtc,
        keys: options.keys,
      })
    : normalizeIdentity(options.identity);
  const saved = saveInstallationIdentity(filePath, identity, {
    safeStorage: options.safeStorage,
    passphrase: options.passphrase,
    forcePassphrase: options.forcePassphrase,
    overwrite: false,
  });
  return { ...saved, created: true, identity };
}

module.exports = {
  IDENTITY_VERSION,
  FILE_FORMAT,
  FILE_VERSION,
  PUBLIC_IDENTITY_FORMAT,
  PUBLIC_IDENTITY_VERSION,
  PROTECTION_MODES,
  ROLES,
  MAX_FILE_BYTES,
  PASSPHRASE_MIN_LENGTH,
  SCRYPT,
  createInstallationIdentity,
  normalizeIdentity,
  publicRegistryEntries,
  describeInstallation,
  exportPublicIdentity,
  importPublicIdentity,
  fingerprintPublicIdentity,
  safeStorageAvailable,
  protectInstallationIdentity,
  unprotectInstallationIdentity,
  identityPath,
  readIdentityFile,
  loadInstallationIdentity,
  saveInstallationIdentity,
  ensureInstallationIdentity,
};
