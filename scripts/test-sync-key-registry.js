// Tests for key-registry normalization and trust policy.
//
//   node scripts/test-sync-key-registry.js
//
// Pure policy checks: no database, no file I/O, no application wiring.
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

const reg = require('../src/js/sync-key-registry');
const env = require('../src/js/sync-envelope');
const pkg = require('../src/js/sync-package');

const NOW = '2026-06-01T00:00:00.000Z';
const sender = env.generateInstallationKeys();
const recipient = env.generateInstallationKeys();
const other = env.generateInstallationKeys();
const senderInstallationId = crypto.randomUUID();
const recipientInstallationId = crypto.randomUUID();
const otherInstallationId = crypto.randomUUID();

function entryFor(keys, purpose, overrides = {}) {
  const pair = purpose === 'SIGNING' ? keys.signing : keys.encryption;
  return {
    keyId: pair.keyId,
    installationId: purpose === 'SIGNING' ? senderInstallationId : recipientInstallationId,
    branchId: purpose === 'SIGNING' ? 1 : 2,
    deviceId: purpose === 'SIGNING' ? 'SENDER-DEVICE' : 'RECIPIENT-DEVICE',
    purpose,
    algorithm: purpose === 'SIGNING' ? 'Ed25519' : 'X25519',
    publicKey: Buffer.from(pair.publicKey.x, 'base64url').toString('base64'),
    status: 'ACTIVE',
    validFrom: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function jwkFor(entry) {
  return {
    kty: 'OKP',
    crv: entry.algorithm,
    x: Buffer.from(entry.publicKey, 'base64').toString('base64url'),
  };
}

const senderEntry = entryFor(sender, 'SIGNING');
const recipientEntry = entryFor(recipient, 'ENCRYPTION');

console.log('\n[registry normalization]');
const normalized = reg.normalizeRegistryEntry(senderEntry);
check('key id is preserved', normalized.keyId === sender.signing.keyId);
check('purpose is normalized', normalized.purpose === 'SIGNING');
check('algorithm is normalized', normalized.algorithm === 'Ed25519');
check('status is normalized', normalized.status === 'ACTIVE');
check('timestamps become Date objects', normalized.validFrom instanceof Date);
check('optional validity end stays null', normalized.validUntil === null);
check('installation id is lowercased', reg.normalizeRegistryEntry({
  ...senderEntry,
  installationId: senderInstallationId.toUpperCase(),
}).installationId === senderInstallationId);
check('lowercase purpose and status are accepted', (() => {
  const value = reg.normalizeRegistryEntry({
    ...senderEntry,
    purpose: 'signing',
    algorithm: 'ed25519',
    status: 'active',
  });
  return value.purpose === 'SIGNING' && value.algorithm === 'Ed25519' && value.status === 'ACTIVE';
})());
check('a JWK public key is accepted', reg.normalizeRegistryEntry({
  ...senderEntry,
  publicKey: sender.signing.publicKey,
}).publicKey === senderEntry.publicKey);

const lowOrderKeyBase64 = Buffer.alloc(32, 0).toString('base64');
const lowOrderKeyBase64Url = Buffer.alloc(32, 0).toString('base64url');
check('low-order X25519 points are detected',
  env.isLowOrderX25519PublicKey(Buffer.alloc(32, 0))
  && env.isLowOrderX25519PublicKey(Buffer.from('e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800', 'hex'))
  && !env.isLowOrderX25519PublicKey(Buffer.from(recipientEntry.publicKey, 'base64')));
rejects('a low-order X25519 public key is rejected in base64 form', () => reg.normalizeRegistryEntry({
  ...recipientEntry,
  keyId: recipient.encryption.keyId,
  publicKey: lowOrderKeyBase64,
}));
rejects('a low-order X25519 public key is rejected in JWK form', () => reg.normalizeRegistryEntry({
  ...recipientEntry,
  keyId: recipient.encryption.keyId,
  publicKey: { kty: 'OKP', crv: 'X25519', x: lowOrderKeyBase64Url },
}));
rejects('a key id that does not match the public key is rejected', () => reg.normalizeRegistryEntry({
  ...senderEntry,
  keyId: other.signing.keyId,
}));
rejects('a signing key with X25519 is rejected', () => reg.normalizeRegistryEntry({
  ...senderEntry,
  algorithm: 'X25519',
}));
rejects('an encryption key with Ed25519 is rejected', () => reg.normalizeRegistryEntry({
  ...recipientEntry,
  algorithm: 'Ed25519',
}));
rejects('a revoked key without revokedAt is rejected', () => reg.normalizeRegistryEntry({
  ...senderEntry,
  status: 'REVOKED',
}));
rejects('revokedAt without REVOKED status is rejected', () => reg.normalizeRegistryEntry({
  ...senderEntry,
  revokedAt: NOW,
}));
rejects('revokedReason without REVOKED status is rejected', () => reg.normalizeRegistryEntry({
  ...senderEntry,
  revokedReason: 'Not revoked',
}));
rejects('validUntil before validFrom is rejected', () => reg.normalizeRegistryEntry({
  ...senderEntry,
  validUntil: '2025-01-01T00:00:00.000Z',
}));
rejects('an invalid branch id is rejected', () => reg.normalizeRegistryEntry({ ...senderEntry, branchId: 0 }));
rejects('an empty device id is rejected', () => reg.normalizeRegistryEntry({ ...senderEntry, deviceId: '' }));
rejects('a malformed installation id is rejected', () => reg.normalizeRegistryEntry({ ...senderEntry, installationId: 'not-a-uuid' }));
rejects('a malformed timestamp is rejected', () => reg.normalizeRegistryEntry({ ...senderEntry, validFrom: '2026-01-01' }));
rejects('duplicate key ids in one registry are rejected', () => reg.normalizeRegistry([senderEntry, { ...senderEntry }]));

const revokedEntry = reg.normalizeRegistryEntry({
  ...senderEntry,
  status: 'REVOKED',
  revokedAt: '2026-05-01T00:00:00.000Z',
  revokedReason: 'Device lost',
});
check('a properly revoked key normalizes', revokedEntry.status === 'REVOKED' && revokedEntry.revokedAt instanceof Date);

console.log('\n[sender trust]');
function trust(header, entries, options = {}) {
  return reg.evaluateSenderTrust(header, entries, { now: NOW, ...options });
}

const inner = pkg.buildPackage({
  packageType: 'BRANCH_TO_OWNER',
  sourceBranchId: 1,
  sourceDeviceId: 'SENDER-DEVICE',
  sourceInstallationId: senderInstallationId,
  intendedRecipient: { installationId: recipientInstallationId },
  createdAtUtc: NOW,
  keyId: sender.signing.keyId,
  events: [{
    eventId: crypto.randomUUID(),
    entityType: 'member',
    entityId: crypto.randomUUID(),
    operation: 'INSERT',
    sourceBranchId: 1,
    sourceDeviceId: 'SENDER-DEVICE',
    occurredAtUtc: NOW,
    schemaVersion: '1.0.0',
    dependencies: [],
    payload: { af_no: 'GH-MO-00001', full_name: 'Trust Test Member' },
  }],
});
const wrapped = env.wrapPackage({
  innerPayload: inner.payload,
  packageId: inner.manifest.packageId,
  createdAtUtc: NOW,
  sender: sender.signing,
  recipient: recipient.encryption,
});
const header = wrapped.header;

const trusted = trust(header, [senderEntry]);
check('an active signing key is trusted', trusted.trusted === true && trusted.reason === 'OK', trusted);
check('trust returns the registry entry', trusted.entry?.deviceId === 'SENDER-DEVICE');
check('trust accepts matching branch and installation context', trust(header, [senderEntry], {
  branchId: 1,
  installationId: senderInstallationId,
}).trusted === true);
check('an unknown key is not trusted', trust(header, [recipientEntry]).reason === 'UNKNOWN_KEY');
check('a revoked key is not trusted', trust(header, [{
  ...senderEntry,
  status: 'REVOKED',
  revokedAt: '2026-05-01T00:00:00.000Z',
}]).reason === 'KEY_REVOKED');
check('a pending key is not trusted', trust(header, [{ ...senderEntry, status: 'PENDING' }]).reason === 'KEY_NOT_ACTIVE');
check('an expired key is not trusted', trust(header, [{ ...senderEntry, status: 'EXPIRED' }]).reason === 'KEY_EXPIRED');
check('a key that is not yet valid is not trusted', trust(header, [{
  ...senderEntry,
  validFrom: '2026-07-01T00:00:00.000Z',
}]).reason === 'KEY_NOT_YET_VALID');
check('a key past validUntil is not trusted', trust(header, [{
  ...senderEntry,
  validUntil: '2026-05-01T00:00:00.000Z',
}]).reason === 'KEY_EXPIRED');
check('a branch mismatch is not trusted', trust(header, [senderEntry], { branchId: 9 }).reason === 'BRANCH_MISMATCH');
check('an installation mismatch is not trusted', trust(header, [senderEntry], {
  installationId: otherInstallationId,
}).reason === 'INSTALLATION_MISMATCH');

rejects('a header whose key id does not match its public key is rejected', () => trust({
  sender: {
    keyId: other.signing.keyId,
    publicKey: header.sender.publicKey,
  },
}, [senderEntry]));
rejects('an invalid branch context is rejected', () => trust(header, [senderEntry], { branchId: 0 }));
rejects('an invalid timestamp context is rejected', () => trust(header, [senderEntry], { now: 'yesterday' }));
check('the trust reason list covers active and revoked outcomes',
  reg.TRUST_REASONS.includes('OK') && reg.TRUST_REASONS.includes('KEY_REVOKED'));

console.log('\n[recipient key selection]');
const byInstallation = reg.selectRecipientKey([senderEntry, recipientEntry], {
  installationId: recipientInstallationId,
  now: NOW,
});
check('the active encryption key is selected by installation', byInstallation?.keyId === recipient.encryption.keyId);
const byBranch = reg.selectRecipientKey([senderEntry, recipientEntry], { branchId: 2, now: NOW });
check('the active encryption key is selected by branch', byBranch?.keyId === recipient.encryption.keyId);
check('a branch with no encryption key returns null', reg.selectRecipientKey([senderEntry, recipientEntry], {
  branchId: 9,
  now: NOW,
}) === null);
check('an expired encryption key is skipped', reg.selectRecipientKey([senderEntry, {
  ...recipientEntry,
  validUntil: '2026-05-01T00:00:00.000Z',
}], { branchId: 2, now: NOW }) === null);
check('a revoked encryption key is skipped', reg.selectRecipientKey([senderEntry, {
  ...recipientEntry,
  status: 'REVOKED',
  revokedAt: '2026-05-01T00:00:00.000Z',
}], { branchId: 2, now: NOW }) === null);

rejects('selection without a branch or installation is rejected', () => reg.selectRecipientKey([recipientEntry], { now: NOW }));
const secondRecipientEntry = entryFor(other, 'ENCRYPTION', {
  installationId: otherInstallationId,
  branchId: 2,
  deviceId: 'OTHER-DEVICE',
});
rejects('ambiguous branch selection is rejected', () => reg.selectRecipientKey([
  recipientEntry,
  secondRecipientEntry,
], { branchId: 2, now: NOW }));
check('installation selection disambiguates rotation overlap', reg.selectRecipientKey([
  recipientEntry,
  secondRecipientEntry,
], { installationId: otherInstallationId, now: NOW })?.keyId === other.encryption.keyId);
check('purpose filtering finds signing keys', reg.findActiveKeys([senderEntry, recipientEntry], {
  purpose: 'SIGNING',
  now: NOW,
}).length === 1);
check('algorithm filtering finds encryption keys', reg.findActiveKeys([senderEntry, recipientEntry], {
  algorithm: 'X25519',
  now: NOW,
}).length === 1);

console.log('\n[recipient registration]');
function recipientFor(entry) {
  return {
    installationId: entry.installationId,
    branchId: entry.branchId,
    deviceId: entry.deviceId,
    encryptionKeyId: entry.keyId,
    publicKey: jwkFor(entry),
  };
}
const registeredRecipient = reg.evaluateRecipientRegistration(
  [recipientEntry],
  recipientFor(recipientEntry),
  { now: NOW }
);
check('an active registered encryption key is trusted',
  registeredRecipient.trusted === true && registeredRecipient.reason === 'OK',
  registeredRecipient);
check('recipient trust returns the registry entry',
  registeredRecipient.entry?.keyId === recipient.encryption.keyId);
check('an unregistered recipient key is refused',
  reg.evaluateRecipientRegistration(
    [senderEntry],
    recipientFor(recipientEntry),
    { now: NOW }
  ).reason === 'UNKNOWN_RECIPIENT_KEY');
check('a revoked recipient key is refused',
  reg.evaluateRecipientRegistration([{
    ...recipientEntry,
    status: 'REVOKED',
    revokedAt: '2026-05-01T00:00:00.000Z',
  }], recipientFor(recipientEntry), { now: NOW }).reason === 'RECIPIENT_KEY_REVOKED');
check('an expired recipient key is refused',
  reg.evaluateRecipientRegistration(
    [{ ...recipientEntry, status: 'EXPIRED' }],
    recipientFor(recipientEntry),
    { now: NOW }
  ).reason === 'RECIPIENT_KEY_EXPIRED');
check('a recipient key past validUntil is refused',
  reg.evaluateRecipientRegistration([{
    ...recipientEntry,
    validUntil: '2026-05-01T00:00:00.000Z',
  }], recipientFor(recipientEntry), { now: NOW }).reason === 'RECIPIENT_KEY_EXPIRED');
check('a recipient branch mismatch is refused',
  reg.evaluateRecipientRegistration([recipientEntry], {
    ...recipientFor(recipientEntry),
    branchId: 1,
  }, { now: NOW }).reason === 'RECIPIENT_BRANCH_MISMATCH');
check('a recipient device mismatch is refused',
  reg.evaluateRecipientRegistration([recipientEntry], {
    ...recipientFor(recipientEntry),
    deviceId: 'OTHER-DEVICE',
  }, { now: NOW }).reason === 'RECIPIENT_DEVICE_MISMATCH');
rejects('a low-order recipient X25519 public key is rejected',
  () => reg.evaluateRecipientRegistration([recipientEntry], {
    ...recipientFor(recipientEntry),
    publicKey: { kty: 'OKP', crv: 'X25519', x: lowOrderKeyBase64Url },
  }, { now: NOW }));

console.log('\n[envelope integration]');
const selected = reg.selectRecipientKey([recipientEntry], {
  installationId: recipientInstallationId,
  now: NOW,
});
const selectedWrapped = env.wrapPackage({
  innerPayload: inner.payload,
  packageId: inner.manifest.packageId,
  createdAtUtc: NOW,
  sender: sender.signing,
  recipient: { keyId: selected.keyId, publicKey: jwkFor(selected) },
});
check('a key selected from the registry can wrap a package', selectedWrapped.header.recipient.keyId === recipient.encryption.keyId);
check('the trusted sender check passes on a wrapped package', trust(selectedWrapped.header, [senderEntry]).trusted === true);
const unwrapped = env.unwrapInnerPackage(selectedWrapped.envelope, {
  recipientPrivateKey: recipient.encryption.privateKey,
});
check('a package wrapped with a registry key unwraps', unwrapped.events.length === 1);

console.log('\n[unwired safety]');
check('main.js does not require the key registry yet', !read('main.js').includes('sync-key-registry'));
check('the key registry has no database dependency', !read('src/js/sync-key-registry.js').includes("require('./database')"));
check('the key registry has no Electron dependency', !read('src/js/sync-key-registry.js').includes("require('electron')"));
check('preload.js does not reference the key registry', !read('preload.js').includes('sync-key-registry'));

console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAILURE(S) ===`);
process.exit(failures === 0 ? 0 : 1);
