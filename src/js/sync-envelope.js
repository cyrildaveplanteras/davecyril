// Encrypted .ghsync container for GoldenHope synchronization packages.
//
// Layout:
//   "GHSYNC" (6 bytes) | container version (1 byte) | flags (1 byte)
//   header length (uint32 BE) | header JSON (stable UTF-8)
//   ciphertext (AES-256-GCM, tag appended)
//
// The inner payload (see sync-package.js) is compressed, encrypted with a
// fresh random 256-bit data-encryption key, and the DEK is wrapped for the
// intended recipient with X25519 ECDH + HKDF-SHA256 + AES-256-GCM. The sender
// signs the canonical header (which includes the ciphertext digest) with an
// Ed25519 private key.
//
// This module is deliberately NOT wired into main.js. It performs no file or
// UI I/O. Verification proves that the holder of the signing key produced the
// envelope; deciding whether that key is trusted is the caller's job through
// the owner-approved key registry (`expectedSenderKeyId` is the hook).
//
// Private keys are returned/exported as JWK objects so a later step can store
// the exported bundle with Electron safeStorage. Never log or email them.

const crypto = require('crypto');
const zlib = require('zlib');
const {
  stableStringify,
  sha256Hex,
  parsePackage,
  assertPackageSize,
  HARD_PACKAGE_BYTES,
} = require('./sync-package');

const CONTAINER_VERSION = 1;
const MAGIC_PREFIX = Buffer.from('GHSYNC', 'latin1');
const MAGIC = Buffer.concat([MAGIC_PREFIX, Buffer.from([CONTAINER_VERSION, 0])]);
const MAX_HEADER_BYTES = 64 * 1024;
const MAX_ENVELOPE_BYTES = HARD_PACKAGE_BYTES + 1024 * 1024;

const CIPHER = 'AES-256-GCM';
const KEY_WRAP = 'X25519-HKDF-SHA256-AES-256-GCM';
const COMPRESSION_METHODS = new Set(['gzip', 'none']);
const AES_KEY_BYTES = 32;
const GCM_NONCE_BYTES = 12;
const GCM_TAG_BYTES = 16;
const WRAPPED_KEY_BYTES = AES_KEY_BYTES + GCM_TAG_BYTES;
const ED25519_PUBLIC_BYTES = 32;
const ED25519_SIGNATURE_BYTES = 64;
const X25519_PUBLIC_BYTES = 32;
// Curve25519 low-order points (order dividing 8). Agreement with any of these
// yields an all-zero shared secret for every private key. RFC 7748 masks bit
// 255 on input, so the high-bit-set encodings of these points are covered by
// masking the candidate key before comparison.
const X25519_LOW_ORDER_HEX = [
  '0000000000000000000000000000000000000000000000000000000000000000',
  '0100000000000000000000000000000000000000000000000000000000000000',
  'e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800',
  '5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157',
  'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  'edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  'eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
];
const X25519_LOW_ORDER_POINTS = X25519_LOW_ORDER_HEX.map((hex) => Buffer.from(hex, 'hex'));
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const KEY_ID_PATTERN = /^[A-Za-z0-9._:-]{1,100}$/;

const HEADER_KEYS = [
  'container',
  'containerVersion',
  'packageId',
  'createdAtUtc',
  'compression',
  'cipher',
  'keyWrap',
  'sender',
  'recipient',
  'ephemeralPublicKey',
  'wrapNonce',
  'wrappedKey',
  'payloadNonce',
  'ciphertextSha256',
  'signature',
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
  if (typeof value !== 'string' || !ISO_UTC_PATTERN.test(value) || Number.isNaN(Date.parse(value))) {
    throw new Error(`${name} must be an ISO-8601 UTC timestamp ending in Z.`);
  }
}

function assertKeyId(value, name) {
  if (typeof value !== 'string' || !KEY_ID_PATTERN.test(value)) {
    throw new Error(`${name} is not a valid key id.`);
  }
}

function assertBase64Field(value, name, expectedBytes) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length % 4 !== 0 ||
    !BASE64_PATTERN.test(value)
  ) {
    throw new Error(`${name} must be canonical base64.`);
  }
  const raw = Buffer.from(value, 'base64');
  if (raw.length !== expectedBytes) {
    throw new Error(`${name} must decode to ${expectedBytes} bytes.`);
  }
  return raw;
}

function rawBase64Url(value, name) {
  if (typeof value !== 'string' || !BASE64URL_PATTERN.test(value)) {
    throw new Error(`${name} must be base64url.`);
  }
  const raw = Buffer.from(value, 'base64url');
  if (raw.length !== 32) throw new Error(`${name} must decode to 32 bytes.`);
  return raw;
}

function toBuffer(value, name = 'envelope') {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new Error(`${name} must be a Buffer or Uint8Array.`);
}

function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function isLowOrderX25519PublicKey(raw) {
  const bytes = Buffer.from(raw);
  if (bytes.length !== X25519_PUBLIC_BYTES) return false;
  const masked = Buffer.from(bytes);
  masked[bytes.length - 1] &= 0x7f;
  return X25519_LOW_ORDER_POINTS.some((point) => point.equals(masked));
}

function assertNotLowOrderX25519(raw, name) {
  if (isLowOrderX25519PublicKey(raw)) {
    throw new Error(`${name} is a low-order X25519 public key.`);
  }
}

function assertNonZeroSharedSecret(sharedSecret, context = 'X25519 key agreement') {
  if (!Buffer.isBuffer(sharedSecret) || sharedSecret.length !== X25519_PUBLIC_BYTES) {
    throw new Error(`${context}: the X25519 shared secret must be a 32-byte Buffer.`);
  }
  let nonzero = false;
  for (const byte of sharedSecret) {
    if (byte !== 0) {
      nonzero = true;
      break;
    }
  }
  if (!nonzero) {
    throw new Error(`${context}: X25519 produced an all-zero shared secret.`);
  }
  return sharedSecret;
}

function assertEnvelopeSize(buffer) {
  const size = Buffer.isBuffer(buffer) ? buffer.length : Buffer.byteLength(String(buffer), 'utf8');
  if (size > MAX_ENVELOPE_BYTES) {
    throw new Error(`Envelope is ${size} bytes; the hard limit is ${MAX_ENVELOPE_BYTES}.`);
  }
  return size;
}

function jwkToKeyObject(jwk, crv, isPrivate) {
  const normalized = isPrivate
    ? {
        kty: 'OKP',
        crv,
        x: rawBase64Url(jwk.x, `${crv} public key`).toString('base64url'),
        d: rawBase64Url(jwk.d, `${crv} private key`).toString('base64url'),
      }
    : {
        kty: 'OKP',
        crv,
        x: rawBase64Url(jwk.x, `${crv} public key`).toString('base64url'),
      };
  return isPrivate
    ? crypto.createPrivateKey({ key: normalized, format: 'jwk' })
    : crypto.createPublicKey({ key: normalized, format: 'jwk' });
}

function jwkFromKey(value, expectedCrv, name) {
  let jwk;
  if (value instanceof crypto.KeyObject) {
    jwk = value.export({ format: 'jwk' });
  } else if (isPlainObject(value)) {
    jwk = value;
  } else {
    throw new Error(`${name} must be a JWK object or a KeyObject.`);
  }
  if (jwk.kty !== 'OKP' || jwk.crv !== expectedCrv) {
    throw new Error(`${name} must be an ${expectedCrv} key.`);
  }
  return jwk;
}

function publicJwk(value, expectedCrv, name = `${expectedCrv} public key`) {
  const jwk = jwkFromKey(value, expectedCrv, name);
  const raw = rawBase64Url(jwk.x, name);
  if (expectedCrv === 'X25519') assertNotLowOrderX25519(raw, name);
  return { kty: 'OKP', crv: expectedCrv, x: raw.toString('base64url') };
}

function privateJwk(value, expectedCrv, name = `${expectedCrv} private key`) {
  const jwk = jwkFromKey(value, expectedCrv, name);
  const x = rawBase64Url(jwk.x, `${name} public part`).toString('base64url');
  const d = rawBase64Url(jwk.d, name).toString('base64url');
  return { kty: 'OKP', crv: expectedCrv, x, d };
}

function keyIdFromJwk(jwk) {
  const prefix = jwk.crv === 'Ed25519' ? 'ed25519' : jwk.crv === 'X25519' ? 'x25519' : null;
  if (!prefix) throw new Error(`Unsupported key curve: ${jwk.crv}.`);
  const raw = Buffer.from(jwk.x, 'base64url');
  return `${prefix}-${crypto.createHash('sha256').update(raw).digest('hex').slice(0, 32)}`;
}

function keyIdFromPublicKey(value) {
  const jwk = value instanceof crypto.KeyObject
    ? value.export({ format: 'jwk' })
    : value;
  if (!isPlainObject(jwk) || jwk.kty !== 'OKP') {
    throw new Error('publicKey must be an OKP JWK object or a KeyObject.');
  }
  return keyIdFromJwk(publicJwk(jwk, jwk.crv, 'publicKey'));
}

function publicKeyFromRawBase64(value, crv, name) {
  const raw = assertBase64Field(value, name, 32);
  if (crv === 'X25519') assertNotLowOrderX25519(raw, name);
  return { kty: 'OKP', crv, x: raw.toString('base64url') };
}

function generateKeyPair(crv) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync(
    crv === 'Ed25519' ? 'ed25519' : 'x25519'
  );
  const pub = publicJwk(publicKey, crv);
  return {
    keyId: keyIdFromJwk(pub),
    publicKey: pub,
    privateKey: privateJwk(privateKey, crv),
  };
}

function generateInstallationKeys() {
  const signing = generateKeyPair('Ed25519');
  const encryption = generateKeyPair('X25519');
  return { signing, encryption };
}

function normalizeKeyPair(pair, crv, name) {
  assertPlainObject(pair, name);
  assertAllowedKeys(pair, ['keyId', 'publicKey', 'privateKey'], name);
  if (!pair.publicKey) throw new Error(`${name}.publicKey is required.`);
  if (!pair.privateKey) throw new Error(`${name}.privateKey is required.`);
  const publicKey = publicJwk(pair.publicKey, crv, `${name}.publicKey`);
  const privateKey = privateJwk(pair.privateKey, crv, `${name}.privateKey`);
  if (publicKey.x !== privateKey.x) {
    throw new Error(`${name} public and private keys do not match.`);
  }
  const keyId = keyIdFromJwk(publicKey);
  if (pair.keyId != null && pair.keyId !== keyId) {
    throw new Error(`${name}.keyId does not match its public key.`);
  }
  return { keyId, publicKey, privateKey };
}

function exportKeyBundle(bundle) {
  assertPlainObject(bundle, 'key bundle');
  assertAllowedKeys(bundle, ['signing', 'encryption'], 'key bundle');
  return JSON.stringify({
    version: 1,
    signing: normalizeKeyPair(bundle.signing, 'Ed25519', 'key bundle.signing'),
    encryption: normalizeKeyPair(bundle.encryption, 'X25519', 'key bundle.encryption'),
  });
}

function importKeyBundle(input) {
  let parsed = input;
  if (typeof input === 'string') {
    try {
      parsed = JSON.parse(input);
    } catch (error) {
      throw new Error(`Key bundle is not valid JSON: ${error.message}`);
    }
  }
  assertPlainObject(parsed, 'key bundle');
  assertAllowedKeys(parsed, ['version', 'signing', 'encryption'], 'key bundle');
  if (parsed.version !== 1) throw new Error(`Unsupported key bundle version: ${parsed.version}.`);
  return {
    signing: normalizeKeyPair(parsed.signing, 'Ed25519', 'key bundle.signing'),
    encryption: normalizeKeyPair(parsed.encryption, 'X25519', 'key bundle.encryption'),
  };
}

function normalizeSender(sender) {
  assertPlainObject(sender, 'sender');
  assertAllowedKeys(sender, ['keyId', 'publicKey', 'privateKey'], 'sender');
  if (!sender.privateKey) throw new Error('sender.privateKey is required.');
  const privateKey = privateJwk(sender.privateKey, 'Ed25519', 'sender.privateKey');
  const publicKey = { kty: 'OKP', crv: 'Ed25519', x: privateKey.x };
  const keyId = keyIdFromJwk(publicKey);
  if (sender.keyId != null && sender.keyId !== keyId) {
    throw new Error('sender.keyId does not match its private key.');
  }
  if (sender.publicKey != null) {
    const supplied = publicJwk(sender.publicKey, 'Ed25519', 'sender.publicKey');
    if (supplied.x !== publicKey.x) throw new Error('sender.publicKey does not match sender.privateKey.');
  }
  return { privateKey, publicKey, keyId };
}

function normalizeRecipient(recipient) {
  assertPlainObject(recipient, 'recipient');
  assertAllowedKeys(recipient, ['keyId', 'publicKey', 'privateKey'], 'recipient');
  if (!recipient.publicKey) throw new Error('recipient.publicKey is required.');
  const publicKey = publicJwk(recipient.publicKey, 'X25519', 'recipient.publicKey');
  if (recipient.privateKey != null) {
    const privateKey = privateJwk(recipient.privateKey, 'X25519', 'recipient.privateKey');
    if (privateKey.x !== publicKey.x) {
      throw new Error('recipient.publicKey does not match recipient.privateKey.');
    }
  }
  const keyId = keyIdFromJwk(publicKey);
  if (recipient.keyId != null && recipient.keyId !== keyId) {
    throw new Error('recipient.keyId does not match its public key.');
  }
  return { publicKey, keyId };
}

function gcmEncrypt(key, nonce, plaintext, aad) {
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce, { authTagLength: GCM_TAG_BYTES });
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([ciphertext, cipher.getAuthTag()]);
}

function gcmDecrypt(key, nonce, sealed, aad) {
  if (sealed.length < GCM_TAG_BYTES) throw new Error('Sealed value is too short.');
  const ciphertext = sealed.subarray(0, sealed.length - GCM_TAG_BYTES);
  const tag = sealed.subarray(sealed.length - GCM_TAG_BYTES);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce, {
    authTagLength: GCM_TAG_BYTES,
  });
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function deriveKek(sharedSecret, wrapNonce, packageId, recipientKeyId) {
  assertNonZeroSharedSecret(sharedSecret, 'Package key derivation');
  const info = Buffer.from(
    `GoldenHope package DEK wrap v1|${packageId}|${recipientKeyId}`,
    'utf8'
  );
  return Buffer.from(crypto.hkdfSync('sha256', sharedSecret, wrapNonce, info, AES_KEY_BYTES));
}

function wrapAad(packageId, recipientKeyId, ephemeralPublicKey) {
  return Buffer.from(
    `GHSYNC1|${packageId}|${recipientKeyId}|${ephemeralPublicKey}`,
    'utf8'
  );
}

function payloadAad(packageId, recipientKeyId) {
  return Buffer.from(`GHSYNC1|${packageId}|${recipientKeyId}`, 'utf8');
}

function validateHeader(header) {
  assertPlainObject(header, 'envelope header');
  assertAllowedKeys(header, HEADER_KEYS, 'envelope header');

  if (header.container !== 'ghsync') {
    throw new Error('Envelope header is not a GoldenHope container.');
  }
  if (header.containerVersion !== CONTAINER_VERSION) {
    throw new Error(`Unsupported container version: ${header.containerVersion}.`);
  }
  assertUuid(header.packageId, 'envelope header.packageId');
  assertIsoUtc(header.createdAtUtc, 'envelope header.createdAtUtc');
  if (!COMPRESSION_METHODS.has(header.compression)) {
    throw new Error(`Unsupported compression: ${JSON.stringify(header.compression)}.`);
  }
  if (header.cipher !== CIPHER) throw new Error(`Unsupported cipher: ${JSON.stringify(header.cipher)}.`);
  if (header.keyWrap !== KEY_WRAP) {
    throw new Error(`Unsupported key wrap: ${JSON.stringify(header.keyWrap)}.`);
  }

  assertPlainObject(header.sender, 'envelope header.sender');
  assertAllowedKeys(header.sender, ['keyId', 'publicKey'], 'envelope header.sender');
  assertKeyId(header.sender.keyId, 'envelope header.sender.keyId');
  const senderPublicKey = publicKeyFromRawBase64(
    header.sender.publicKey,
    'Ed25519',
    'envelope header.sender.publicKey'
  );
  if (header.sender.keyId !== keyIdFromJwk(senderPublicKey)) {
    throw new Error('envelope header.sender.keyId does not match its public key.');
  }

  assertPlainObject(header.recipient, 'envelope header.recipient');
  assertAllowedKeys(header.recipient, ['keyId'], 'envelope header.recipient');
  assertKeyId(header.recipient.keyId, 'envelope header.recipient.keyId');

  publicKeyFromRawBase64(header.ephemeralPublicKey, 'X25519', 'envelope header.ephemeralPublicKey');
  assertBase64Field(header.wrapNonce, 'envelope header.wrapNonce', GCM_NONCE_BYTES);
  assertBase64Field(header.wrappedKey, 'envelope header.wrappedKey', WRAPPED_KEY_BYTES);
  assertBase64Field(header.payloadNonce, 'envelope header.payloadNonce', GCM_NONCE_BYTES);
  if (typeof header.ciphertextSha256 !== 'string' || !SHA256_PATTERN.test(header.ciphertextSha256)) {
    throw new Error('envelope header.ciphertextSha256 must be 64 lowercase hex characters.');
  }
  assertBase64Field(header.signature, 'envelope header.signature', ED25519_SIGNATURE_BYTES);
  return header;
}

function unsignedHeader(header) {
  const { signature, ...unsigned } = header;
  return unsigned;
}

function verifyHeaderSignature(header, publicKeyBase64 = header.sender.publicKey) {
  const signedBytes = Buffer.from(stableStringify(unsignedHeader(header)), 'utf8');
  const publicKey = crypto.createPublicKey({
    key: publicKeyFromRawBase64(publicKeyBase64, 'Ed25519', 'sender public key'),
    format: 'jwk',
  });
  return crypto.verify(
    null,
    signedBytes,
    publicKey,
    Buffer.from(header.signature, 'base64')
  );
}

function parseEnvelope(envelope) {
  const buffer = toBuffer(envelope);
  assertEnvelopeSize(buffer);

  if (buffer.length < MAGIC.length + 4) throw new Error('Envelope is truncated.');
  if (!buffer.subarray(0, MAGIC_PREFIX.length).equals(MAGIC_PREFIX)) {
    throw new Error('Not a GoldenHope .ghsync container.');
  }
  if (buffer[MAGIC_PREFIX.length] !== CONTAINER_VERSION) {
    throw new Error(`Unsupported container version byte: ${buffer[MAGIC_PREFIX.length]}.`);
  }
  if (buffer[MAGIC_PREFIX.length + 1] !== 0) {
    throw new Error('Unsupported container flags.');
  }

  const headerLength = buffer.readUInt32BE(MAGIC.length);
  if (headerLength < 2 || headerLength > MAX_HEADER_BYTES) {
    throw new Error(`Invalid envelope header length: ${headerLength}.`);
  }
  const headerStart = MAGIC.length + 4;
  const headerEnd = headerStart + headerLength;
  if (headerEnd > buffer.length) throw new Error('Envelope header is truncated.');

  const headerBytes = buffer.subarray(headerStart, headerEnd);
  let header;
  try {
    header = JSON.parse(headerBytes.toString('utf8'));
  } catch (error) {
    throw new Error(`Envelope header is not valid JSON: ${error.message}`);
  }
  validateHeader(header);

  const ciphertext = buffer.subarray(headerEnd);
  if (ciphertext.length <= GCM_TAG_BYTES) throw new Error('Envelope payload is truncated.');
  const digest = sha256Buffer(ciphertext);
  if (digest !== header.ciphertextSha256) {
    throw new Error('Envelope payload digest does not match the header.');
  }
  if (!verifyHeaderSignature(header)) {
    throw new Error('Envelope signature is invalid.');
  }

  return { header, headerBytes, ciphertext, buffer };
}

function inspectEnvelope(envelope) {
  const parsed = parseEnvelope(envelope);
  return {
    header: parsed.header,
    packageId: parsed.header.packageId,
    senderKeyId: parsed.header.sender.keyId,
    recipientKeyId: parsed.header.recipient.keyId,
    createdAtUtc: parsed.header.createdAtUtc,
    compression: parsed.header.compression,
    signatureValid: true,
    headerBytes: parsed.headerBytes.length,
    ciphertextBytes: parsed.ciphertext.length,
    envelopeBytes: parsed.buffer.length,
  };
}

function wrapPackage(options = {}) {
  assertPlainObject(options, 'options');
  if (options.innerPayload == null) throw new Error('innerPayload is required.');
  const innerPayload = toBuffer(options.innerPayload, 'innerPayload');
  assertPackageSize(innerPayload);

  const packageId = options.packageId || crypto.randomUUID();
  assertUuid(packageId, 'packageId');
  const createdAtUtc = options.createdAtUtc || new Date().toISOString();
  assertIsoUtc(createdAtUtc, 'createdAtUtc');
  const compression = options.compression || 'gzip';
  if (!COMPRESSION_METHODS.has(compression)) {
    throw new Error(`Unsupported compression: ${JSON.stringify(compression)}.`);
  }

  const sender = normalizeSender(options.sender);
  const recipient = normalizeRecipient(options.recipient);

  const plaintext = compression === 'gzip' ? zlib.gzipSync(innerPayload) : innerPayload;
  const dek = crypto.randomBytes(AES_KEY_BYTES);
  const payloadNonce = crypto.randomBytes(GCM_NONCE_BYTES);
  const ciphertext = gcmEncrypt(
    dek,
    payloadNonce,
    plaintext,
    payloadAad(packageId, recipient.keyId)
  );
  const ciphertextSha256 = sha256Buffer(ciphertext);

  const ephemeral = crypto.generateKeyPairSync('x25519');
  const ephemeralPublic = publicJwk(ephemeral.publicKey, 'X25519');
  const ephemeralPublicKey = Buffer.from(ephemeralPublic.x, 'base64url').toString('base64');

  const wrapNonce = crypto.randomBytes(GCM_NONCE_BYTES);
  const sharedSecret = crypto.diffieHellman({
    privateKey: ephemeral.privateKey,
    publicKey: jwkToKeyObject(recipient.publicKey, 'X25519', false),
  });
  const kek = deriveKek(sharedSecret, wrapNonce, packageId, recipient.keyId);
  const wrappedKey = gcmEncrypt(
    kek,
    wrapNonce,
    dek,
    wrapAad(packageId, recipient.keyId, ephemeralPublicKey)
  );

  const header = {
    container: 'ghsync',
    containerVersion: CONTAINER_VERSION,
    packageId,
    createdAtUtc,
    compression,
    cipher: CIPHER,
    keyWrap: KEY_WRAP,
    sender: {
      keyId: sender.keyId,
      publicKey: Buffer.from(sender.publicKey.x, 'base64url').toString('base64'),
    },
    recipient: { keyId: recipient.keyId },
    ephemeralPublicKey,
    wrapNonce: wrapNonce.toString('base64'),
    wrappedKey: wrappedKey.toString('base64'),
    payloadNonce: payloadNonce.toString('base64'),
    ciphertextSha256,
  };
  const signature = crypto.sign(
    null,
    Buffer.from(stableStringify(header), 'utf8'),
    jwkToKeyObject(sender.privateKey, 'Ed25519', true)
  );
  header.signature = signature.toString('base64');
  validateHeader(header);

  const headerJson = Buffer.from(stableStringify(header), 'utf8');
  if (headerJson.length > MAX_HEADER_BYTES) {
    throw new Error(`Envelope header is ${headerJson.length} bytes; the limit is ${MAX_HEADER_BYTES}.`);
  }
  const headerLength = Buffer.alloc(4);
  headerLength.writeUInt32BE(headerJson.length, 0);
  const envelope = Buffer.concat([MAGIC, headerLength, headerJson, ciphertext]);
  assertEnvelopeSize(envelope);

  return {
    envelope,
    header,
    packageId,
    ciphertextSha256,
    senderKeyId: sender.keyId,
    recipientKeyId: recipient.keyId,
  };
}

function unwrapPackage(envelope, options = {}) {
  assertPlainObject(options, 'options');
  const parsed = parseEnvelope(envelope);
  const header = parsed.header;

  if (options.expectedPackageId != null && options.expectedPackageId !== header.packageId) {
    throw new Error('Envelope package id does not match the expected package id.');
  }
  if (options.expectedSenderKeyId != null && options.expectedSenderKeyId !== header.sender.keyId) {
    throw new Error('Envelope sender is not the expected trusted key.');
  }
  if (!options.recipientPrivateKey) throw new Error('recipientPrivateKey is required.');

  const recipientPrivate = privateJwk(options.recipientPrivateKey, 'X25519', 'recipientPrivateKey');
  const recipientPublic = { kty: 'OKP', crv: 'X25519', x: recipientPrivate.x };
  const recipientKeyId = keyIdFromJwk(recipientPublic);
  if (recipientKeyId !== header.recipient.keyId) {
    throw new Error('This envelope is encrypted for a different recipient key.');
  }

  const wrapNonce = Buffer.from(header.wrapNonce, 'base64');
  const wrappedKey = Buffer.from(header.wrappedKey, 'base64');
  const ephemeralPublic = publicKeyFromRawBase64(
    header.ephemeralPublicKey,
    'X25519',
    'ephemeral public key'
  );
  const sharedSecret = crypto.diffieHellman({
    privateKey: jwkToKeyObject(recipientPrivate, 'X25519', true),
    publicKey: jwkToKeyObject(ephemeralPublic, 'X25519', false),
  });
  const kek = deriveKek(sharedSecret, wrapNonce, header.packageId, header.recipient.keyId);

  let dek;
  try {
    dek = gcmDecrypt(
      kek,
      wrapNonce,
      wrappedKey,
      wrapAad(header.packageId, header.recipient.keyId, header.ephemeralPublicKey)
    );
  } catch (_) {
    throw new Error('Unable to unwrap the package key (wrong recipient key or corrupted envelope).');
  }

  let plaintext;
  try {
    plaintext = gcmDecrypt(
      dek,
      Buffer.from(header.payloadNonce, 'base64'),
      parsed.ciphertext,
      payloadAad(header.packageId, header.recipient.keyId)
    );
  } catch (_) {
    throw new Error('Package payload failed authentication.');
  }

  let innerPayload;
  if (header.compression === 'gzip') {
    try {
      innerPayload = zlib.gunzipSync(plaintext, { maxOutputLength: HARD_PACKAGE_BYTES + 1 });
    } catch (error) {
      throw new Error(`Unable to decompress the package payload: ${error.message}`);
    }
  } else {
    innerPayload = plaintext;
  }
  assertPackageSize(innerPayload);

  return {
    innerPayload,
    header,
    packageId: header.packageId,
    senderKeyId: header.sender.keyId,
    senderPublicKey: header.sender.publicKey,
    createdAtUtc: header.createdAtUtc,
  };
}

function unwrapInnerPackage(envelope, options = {}) {
  const result = unwrapPackage(envelope, options);
  const inner = parsePackage(result.innerPayload, { readerVersion: options.readerVersion });
  if (inner.manifest.packageId !== result.header.packageId) {
    throw new Error('Envelope package id does not match the inner manifest.');
  }
  if (
    inner.manifest.keyId != null &&
    inner.manifest.keyId !== result.header.sender.keyId
  ) {
    throw new Error('Inner manifest key id does not match the envelope sender.');
  }
  return { ...inner, header: result.header };
}

module.exports = {
  CONTAINER_VERSION,
  MAGIC,
  MAGIC_PREFIX,
  MAX_HEADER_BYTES,
  MAX_ENVELOPE_BYTES,
  CIPHER,
  KEY_WRAP,
  COMPRESSION_METHODS,
  AES_KEY_BYTES,
  GCM_NONCE_BYTES,
  GCM_TAG_BYTES,
  WRAPPED_KEY_BYTES,
  ED25519_PUBLIC_BYTES,
  ED25519_SIGNATURE_BYTES,
  X25519_PUBLIC_BYTES,
  X25519_LOW_ORDER_POINTS,
  isLowOrderX25519PublicKey,
  assertNonZeroSharedSecret,
  keyIdFromPublicKey,
  generateInstallationKeys,
  exportKeyBundle,
  importKeyBundle,
  assertEnvelopeSize,
  validateHeader,
  inspectEnvelope,
  wrapPackage,
  unwrapPackage,
  unwrapInnerPackage,
};
