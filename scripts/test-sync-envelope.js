// Tests for the encrypted .ghsync envelope and installation key bundles.
//
//   node scripts/test-sync-envelope.js
//
// Pure crypto checks: no database, no file I/O, no application wiring.
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    failures++;
    console.log(`  FAIL  ${name}${detail !== undefined ? '  -> ' + JSON.stringify(detail) : ''}`);
  }
}
function rejects(name, fn) {
  let threw = false;
  try { fn(); } catch (_) { threw = true; }
  check(name, threw);
}
function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

const pkg = require('../src/js/sync-package');
const env = require('../src/js/sync-envelope');

const sender = env.generateInstallationKeys();
const recipient = env.generateInstallationKeys();
const other = env.generateInstallationKeys();
const senderInstallationId = crypto.randomUUID();
const recipientInstallationId = crypto.randomUUID();

function makeEvent(overrides = {}) {
  return {
    eventId: crypto.randomUUID(),
    entityType: 'member',
    entityId: crypto.randomUUID(),
    entityLegacyId: 1,
    operation: 'INSERT',
    sourceBranchId: 1,
    sourceDeviceId: 'TEST-DEVICE',
    baseVersion: 0,
    occurredAtUtc: '2026-12-11T00:00:00.000Z',
    schemaVersion: '1.0.0',
    dependencies: [],
    payload: { af_no: 'GH-MO-00001', full_name: 'Envelope Test Member' },
    ...overrides,
  };
}

function makeInner(events, overrides = {}) {
  return pkg.buildPackage({
    packageType: 'BRANCH_TO_OWNER',
    sourceBranchId: 1,
    sourceDeviceId: 'TEST-DEVICE',
    sourceInstallationId: senderInstallationId,
    intendedRecipient: { installationId: recipientInstallationId },
    createdAtUtc: '2026-12-11T00:00:00.000Z',
    keyId: sender.signing.keyId,
    events,
    ...overrides,
  });
}

function wrapInner(inner, overrides = {}) {
  return env.wrapPackage({
    innerPayload: inner.payload,
    packageId: inner.manifest.packageId,
    createdAtUtc: inner.manifest.createdAtUtc,
    sender: sender.signing,
    recipient: recipient.encryption,
    ...overrides,
  });
}

function partsOf(envelopeBuffer) {
  const headerLength = envelopeBuffer.readUInt32BE(env.MAGIC.length);
  const start = env.MAGIC.length + 4;
  const header = JSON.parse(envelopeBuffer.subarray(start, start + headerLength).toString('utf8'));
  const ciphertext = envelopeBuffer.subarray(start + headerLength);
  return { header, ciphertext };
}

function rebuildEnvelope(header, ciphertext) {
  const headerJson = Buffer.from(pkg.stableStringify(header), 'utf8');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(headerJson.length, 0);
  return Buffer.concat([env.MAGIC, length, headerJson, ciphertext]);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

console.log('\n[installation keys]');
check('container version is 1', env.CONTAINER_VERSION === 1);
check('magic is eight bytes and self-identifying', env.MAGIC.length === 8 && env.MAGIC.subarray(0, 6).toString('latin1') === 'GHSYNC');
check('signing key is Ed25519', sender.signing.publicKey.crv === 'Ed25519' && sender.signing.privateKey.crv === 'Ed25519');
check('encryption key is X25519', recipient.encryption.publicKey.crv === 'X25519' && recipient.encryption.privateKey.crv === 'X25519');
check('signing key id has the ed25519 prefix', /^ed25519-[0-9a-f]{32}$/.test(sender.signing.keyId), sender.signing.keyId);
check('encryption key id has the x25519 prefix', /^x25519-[0-9a-f]{32}$/.test(recipient.encryption.keyId), recipient.encryption.keyId);
check('every generated key id is distinct', new Set([
  sender.signing.keyId,
  sender.encryption.keyId,
  recipient.signing.keyId,
  recipient.encryption.keyId,
]).size === 4);
check('key id is derived from the public key', env.keyIdFromPublicKey(sender.signing.publicKey) === sender.signing.keyId);
const signingKeyObject = crypto.createPublicKey({ key: sender.signing.publicKey, format: 'jwk' });
check('key id accepts a KeyObject', env.keyIdFromPublicKey(signingKeyObject) === sender.signing.keyId);

console.log('\n[key bundles]');
const exported = env.exportKeyBundle(recipient);
check('bundle export includes private material for safeStorage', exported.includes('"d"'));
const imported = env.importKeyBundle(exported);
check('bundle round-trips the signing key', imported.signing.keyId === recipient.signing.keyId);
check('bundle round-trips the encryption key', imported.encryption.keyId === recipient.encryption.keyId);
check('imported keys wrap and unwrap', (() => {
  const inner = makeInner([makeEvent()]);
  const wrapped = env.wrapPackage({
    innerPayload: inner.payload,
    sender: sender.signing,
    recipient: imported.encryption,
  });
  const out = env.unwrapPackage(wrapped.envelope, {
    recipientPrivateKey: imported.encryption.privateKey,
  });
  return out.innerPayload.equals(inner.payload);
})());
const badKeyId = clone(JSON.parse(exported));
badKeyId.signing.keyId = other.signing.keyId;
rejects('bundle with a mismatched key id is rejected', () => env.importKeyBundle(badKeyId));
const swappedPublic = clone(JSON.parse(exported));
swappedPublic.signing.publicKey = other.signing.publicKey;
rejects('bundle with a swapped public key is rejected', () => env.importKeyBundle(swappedPublic));
const futureBundle = clone(JSON.parse(exported));
futureBundle.version = 2;
rejects('unsupported key bundle version is rejected', () => env.importKeyBundle(futureBundle));

console.log('\n[envelope round-trip]');
const inner = makeInner([makeEvent()]);
const wrapped = wrapInner(inner);
check('envelope starts with the container magic', wrapped.envelope.subarray(0, 8).equals(env.MAGIC));
check('header records the package id', wrapped.header.packageId === inner.manifest.packageId);
check('header records the sender key id', wrapped.header.sender.keyId === sender.signing.keyId);
check('header records the recipient key id', wrapped.header.recipient.keyId === recipient.encryption.keyId);
check('header requests AES-256-GCM', wrapped.header.cipher === 'AES-256-GCM');
check('header requests X25519 key wrapping', wrapped.header.keyWrap === 'X25519-HKDF-SHA256-AES-256-GCM');
check('header requests gzip compression by default', wrapped.header.compression === 'gzip');
check('header carries only the sender public key', Object.keys(wrapped.header.sender).sort().join(',') === 'keyId,publicKey');
check('header carries no private key material', !JSON.stringify(wrapped.header).includes('privateKey') && !JSON.stringify(wrapped.header).includes('"d":'));
check('sender public key in the header matches the signing key', Buffer.from(wrapped.header.sender.publicKey, 'base64').equals(Buffer.from(sender.signing.publicKey.x, 'base64url')));

const parts = partsOf(wrapped.envelope);
check(
  'ciphertext digest in the header matches the ciphertext',
  parts.header.ciphertextSha256 === crypto.createHash('sha256').update(parts.ciphertext).digest('hex')
);
const inspected = env.inspectEnvelope(wrapped.envelope);
check('inspection verifies the signature without a private key', inspected.signatureValid === true);
check('inspection reports the sender key id', inspected.senderKeyId === sender.signing.keyId);
check('inspection reports the envelope size', inspected.envelopeBytes === wrapped.envelope.length);

const unwrapped = env.unwrapPackage(wrapped.envelope, {
  recipientPrivateKey: recipient.encryption.privateKey,
  expectedPackageId: inner.manifest.packageId,
  expectedSenderKeyId: sender.signing.keyId,
});
check('inner payload round-trips byte for byte', unwrapped.innerPayload.equals(inner.payload));
check('unwrap reports the sender key id', unwrapped.senderKeyId === sender.signing.keyId);

const unwrappedInner = env.unwrapInnerPackage(wrapped.envelope, {
  recipientPrivateKey: recipient.encryption.privateKey,
});
check('inner package parses after unwrapping', unwrappedInner.events.length === 1, unwrappedInner.events.length);
check('inner manifest matches the envelope package id', unwrappedInner.manifest.packageId === wrapped.header.packageId);
check('inner event payload survives encryption', unwrappedInner.events[0].payload.full_name === 'Envelope Test Member');

const stored = wrapInner(inner, { compression: 'none' });
const storedOut = env.unwrapPackage(stored.envelope, {
  recipientPrivateKey: recipient.encryption.privateKey,
});
check('uncompressed envelope records its mode', stored.header.compression === 'none');
check('uncompressed envelope round-trips', storedOut.innerPayload.equals(inner.payload));

console.log('\n[compression]');
const manyEvents = [];
for (let i = 0; i < 200; i++) {
  manyEvents.push(makeEvent({ payload: { index: i, note: 'x'.repeat(500), af_no: `GH-MO-${String(i).padStart(5, '0')}` } }));
}
const largeInner = makeInner(manyEvents);
const largeWrapped = wrapInner(largeInner);
check('a large package benefits from compression', largeWrapped.envelope.length < largeInner.payload.length, {
  envelope: largeWrapped.envelope.length,
  inner: largeInner.payload.length,
});
const largeOut = env.unwrapInnerPackage(largeWrapped.envelope, {
  recipientPrivateKey: recipient.encryption.privateKey,
});
check('a large package round-trips all events', largeOut.events.length === 200, largeOut.events.length);

console.log('\n[recipient and expected-value checks]');
rejects('another installation cannot unwrap the envelope', () => env.unwrapPackage(wrapped.envelope, {
  recipientPrivateKey: other.encryption.privateKey,
}));
rejects('a different expected package id is rejected', () => env.unwrapPackage(wrapped.envelope, {
  recipientPrivateKey: recipient.encryption.privateKey,
  expectedPackageId: crypto.randomUUID(),
}));
rejects('a different expected sender key is rejected', () => env.unwrapPackage(wrapped.envelope, {
  recipientPrivateKey: recipient.encryption.privateKey,
  expectedSenderKeyId: other.signing.keyId,
}));
rejects('a missing recipient private key is rejected', () => env.unwrapPackage(wrapped.envelope, {}));

console.log('\n[X25519 low-order and all-zero checks]');
const lowOrderHex = [
  '0000000000000000000000000000000000000000000000000000000000000000',
  '0100000000000000000000000000000000000000000000000000000000000000',
  'e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800',
  '5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157',
  'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  'edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  'eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
];
check('seven canonical low-order X25519 points are defined',
  env.X25519_LOW_ORDER_POINTS.length === 7);
check('every canonical low-order point is detected',
  lowOrderHex.every((hex) => env.isLowOrderX25519PublicKey(Buffer.from(hex, 'hex'))));
const highBitLowOrder = Buffer.from(lowOrderHex[2], 'hex');
highBitLowOrder[31] |= 0x80;
check('a bit-255-set encoding of a low-order point is detected',
  env.isLowOrderX25519PublicKey(highBitLowOrder));
check('non-low-order near-miss encodings are not flagged', [
  'cdeb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b880',
  '0deb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800',
].every((hex) => !env.isLowOrderX25519PublicKey(Buffer.from(hex, 'hex'))));
check('a normal X25519 public key is not flagged',
  !env.isLowOrderX25519PublicKey(Buffer.from(recipient.encryption.publicKey.x, 'base64url')));
const lowOrderJwk = {
  kty: 'OKP',
  crv: 'X25519',
  x: Buffer.alloc(32, 0).toString('base64url'),
};
rejects('key id derivation rejects a low-order X25519 public key',
  () => env.keyIdFromPublicKey(lowOrderJwk));
rejects('wrapping for a low-order recipient key is rejected', () => env.wrapPackage({
  innerPayload: inner.payload,
  sender: sender.signing,
  recipient: { keyId: recipient.encryption.keyId, publicKey: lowOrderJwk },
}));
const lowOrderHeader = clone(parts.header);
lowOrderHeader.ephemeralPublicKey = Buffer.alloc(32, 0).toString('base64');
rejects('a header with a low-order ephemeral key is rejected',
  () => env.validateHeader(lowOrderHeader));
rejects('an all-zero shared secret is rejected',
  () => env.assertNonZeroSharedSecret(Buffer.alloc(32, 0)));
check('a non-zero shared secret is accepted',
  env.assertNonZeroSharedSecret(Buffer.from([1, ...Buffer.alloc(31, 0)])).length === 32);
rejects('a short shared secret is rejected',
  () => env.assertNonZeroSharedSecret(Buffer.alloc(31, 1)));
const originalDiffieHellman = crypto.diffieHellman;
crypto.diffieHellman = () => Buffer.alloc(32, 0);
try {
  rejects('wrapping fails closed if X25519 yields an all-zero secret', () => env.wrapPackage({
    innerPayload: inner.payload,
    sender: sender.signing,
    recipient: recipient.encryption,
  }));
  rejects('unwrapping fails closed if X25519 yields an all-zero secret', () => env.unwrapPackage(wrapped.envelope, {
    recipientPrivateKey: recipient.encryption.privateKey,
  }));
} finally {
  crypto.diffieHellman = originalDiffieHellman;
}

console.log('\n[container tamper detection]');
const badMagic = Buffer.from(wrapped.envelope);
badMagic[0] = 0x58;
rejects('a bad magic prefix is rejected', () => env.inspectEnvelope(badMagic));

const badVersion = Buffer.from(wrapped.envelope);
badVersion[6] = 2;
rejects('an unsupported container version is rejected', () => env.inspectEnvelope(badVersion));

const badFlags = Buffer.from(wrapped.envelope);
badFlags[7] = 1;
rejects('unsupported container flags are rejected', () => env.inspectEnvelope(badFlags));

const hugeHeader = Buffer.alloc(4);
hugeHeader.writeUInt32BE(env.MAX_HEADER_BYTES + 1, 0);
rejects('an oversized header length is rejected', () => env.inspectEnvelope(Buffer.concat([env.MAGIC, hugeHeader])));

const shortHeader = Buffer.alloc(4);
shortHeader.writeUInt32BE(100, 0);
rejects('a truncated header is rejected', () => env.inspectEnvelope(Buffer.concat([env.MAGIC, shortHeader, Buffer.from('{}')])));

const truncated = wrapped.envelope.subarray(0, wrapped.envelope.length - 10);
rejects('a truncated payload is rejected', () => env.inspectEnvelope(truncated));

const flipped = Buffer.from(wrapped.envelope);
flipped[flipped.length - 1] ^= 0x01;
rejects('a modified ciphertext byte is rejected', () => env.inspectEnvelope(flipped));

const forgedSender = clone(parts.header);
forgedSender.sender.publicKey = Buffer.from(other.signing.publicKey.x, 'base64url').toString('base64');
rejects('a forged sender public key fails signature verification', () => env.inspectEnvelope(rebuildEnvelope(forgedSender, parts.ciphertext)));

rejects('a sender key id that does not match its public key is rejected', () => env.validateHeader({
  ...clone(parts.header),
  sender: {
    keyId: other.signing.keyId,
    publicKey: parts.header.sender.publicKey,
  },
}));

const forgedRecipient = clone(parts.header);
forgedRecipient.recipient.keyId = other.encryption.keyId;
rejects('a forged recipient key id fails signature verification', () => env.inspectEnvelope(rebuildEnvelope(forgedRecipient, parts.ciphertext)));

const forgedSignature = clone(parts.header);
const signatureBytes = Buffer.from(forgedSignature.signature, 'base64');
signatureBytes[0] ^= 0x01;
forgedSignature.signature = signatureBytes.toString('base64');
rejects('a modified signature is rejected', () => env.inspectEnvelope(rebuildEnvelope(forgedSignature, parts.ciphertext)));

rejects('an envelope above the size cap is rejected', () => env.assertEnvelopeSize(Buffer.alloc(env.MAX_ENVELOPE_BYTES + 1)));
check('an envelope exactly at the size cap is accepted', env.assertEnvelopeSize(Buffer.alloc(env.MAX_ENVELOPE_BYTES)) === env.MAX_ENVELOPE_BYTES);

console.log('\n[package binding]');
const wrongEnvelopeId = wrapInner(inner, { packageId: crypto.randomUUID() });
rejects('an envelope/inner package id mismatch is rejected', () => env.unwrapInnerPackage(wrongEnvelopeId.envelope, {
  recipientPrivateKey: recipient.encryption.privateKey,
}));

const wrongKeyInner = makeInner([makeEvent()], { keyId: other.signing.keyId });
const wrongKeyEnvelope = wrapInner(wrongKeyInner);
rejects('an inner manifest sender mismatch is rejected', () => env.unwrapInnerPackage(wrongKeyEnvelope.envelope, {
  recipientPrivateKey: recipient.encryption.privateKey,
}));

console.log('\n[unwired safety]');
check('main.js does not require the envelope yet', !read('main.js').includes('sync-envelope'));
check('the envelope has no database dependency', !read('src/js/sync-envelope.js').includes("require('./database')"));
check('the envelope has no Electron dependency', !read('src/js/sync-envelope.js').includes("require('electron')"));
check('preload.js does not reference the envelope', !read('preload.js').includes('sync-envelope'));

console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAILURE(S) ===`);
process.exit(failures === 0 ? 0 : 1);
