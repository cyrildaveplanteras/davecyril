// Tests for per-installation identity, protected key storage, and public registry
// projection.
//
//   node scripts/test-sync-installation.js
//
// No database and no Electron process. A fake safeStorage adapter exercises the
// Electron path; the passphrase path uses real scrypt + AES-256-GCM.
const fs = require('fs');
const os = require('os');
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

const installation = require('../src/js/sync-installation');
const envelope = require('../src/js/sync-envelope');
const registry = require('../src/js/sync-key-registry');

const PASSPHRASE = 'correct horse battery staple';
const WRONG_PASSPHRASE = 'wrong horse battery staple';
const NOW = '2026-12-11T13:00:00.000Z';
const INSTALLATION_ID = '406bdfc9-dbaa-4c97-a396-12cbd4eb3381';

function fakeSafeStorage({ available = true, backend = 'dpapi' } = {}) {
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => backend,
    encryptString: (text) => Buffer.from(`FAKE:${Buffer.from(text, 'utf8').toString('base64')}`, 'utf8'),
    decryptString: (buffer) => {
      const raw = buffer.toString('utf8');
      if (!raw.startsWith('FAKE:')) throw new Error('bad ciphertext');
      return Buffer.from(raw.slice(5), 'base64').toString('utf8');
    },
  };
}

const identity = installation.createInstallationIdentity({
  installationId: INSTALLATION_ID,
  role: 'OWNER',
  branchId: 1,
  branchCode: 'mo',
  deviceId: 'OWNER-MO-01',
  createdAtUtc: NOW,
});

console.log('\n[identity creation]');
check('version is 1', identity.version === 1);
check('installation id is preserved', identity.installationId === INSTALLATION_ID);
check('role is normalized', identity.role === 'OWNER');
check('branch code is normalized', identity.branchCode === 'MO');
check('branch id is numeric', identity.branchId === 1);
check('device id is preserved', identity.deviceId === 'OWNER-MO-01');
check('signing key is Ed25519', identity.keys.signing.publicKey.crv === 'Ed25519');
check('encryption key is X25519', identity.keys.encryption.publicKey.crv === 'X25519');
check('signing key id matches its public key',
  identity.keys.signing.keyId === envelope.keyIdFromPublicKey(identity.keys.signing.publicKey));
check('encryption key id matches its public key',
  identity.keys.encryption.keyId === envelope.keyIdFromPublicKey(identity.keys.encryption.publicKey));
const summary = installation.describeInstallation(identity);
check('summary exposes both key ids',
  summary.signingKeyId === identity.keys.signing.keyId &&
  summary.encryptionKeyId === identity.keys.encryption.keyId);
check('summary does not contain private keys', !JSON.stringify(summary).includes('"d"'));

const generated = installation.createInstallationIdentity({
  role: 'BRANCH',
  branchId: 2,
  branchCode: 'KAT',
  deviceId: 'BRANCH-KAT-01',
});
check('a generated installation id is a UUID',
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(generated.installationId));
check('generated identities differ', generated.installationId !== installation.createInstallationIdentity({
  role: 'BRANCH', branchId: 2, branchCode: 'KAT', deviceId: 'BRANCH-KAT-02',
}).installationId);

console.log('\n[identity validation]');
rejects('an unknown identity field is rejected', () => installation.normalizeIdentity({ ...identity, extra: true }));
rejects('an unsupported identity version is rejected', () => installation.normalizeIdentity({ ...identity, version: 2 }));
rejects('an invalid role is rejected', () => installation.createInstallationIdentity({
  role: 'SUPERUSER', branchId: 1, branchCode: 'MO', deviceId: 'OWNER-MO-02',
}));
rejects('a zero branch id is rejected', () => installation.createInstallationIdentity({
  role: 'OWNER', branchId: 0, branchCode: 'MO', deviceId: 'OWNER-MO-02',
}));
rejects('an invalid branch code is rejected', () => installation.createInstallationIdentity({
  role: 'OWNER', branchId: 1, branchCode: 'MO-1', deviceId: 'OWNER-MO-02',
}));
rejects('an empty device id is rejected', () => installation.createInstallationIdentity({
  role: 'OWNER', branchId: 1, branchCode: 'MO', deviceId: '',
}));
rejects('a device id with spaces is rejected', () => installation.createInstallationIdentity({
  role: 'OWNER', branchId: 1, branchCode: 'MO', deviceId: 'OWNER MO',
}));
rejects('a malformed installation id is rejected', () => installation.createInstallationIdentity({
  installationId: 'not-a-uuid', role: 'OWNER', branchId: 1, branchCode: 'MO', deviceId: 'OWNER-MO-02',
}));
rejects('a non-UTC creation timestamp is rejected', () => installation.createInstallationIdentity({
  role: 'OWNER', branchId: 1, branchCode: 'MO', deviceId: 'OWNER-MO-02', createdAtUtc: '2026-12-11T13:00:00+08:00',
}));
const mismatchedKeys = {
  ...identity.keys,
  signing: {
    ...identity.keys.signing,
    privateKey: generated.keys.signing.privateKey,
  },
};
rejects('a private key that does not match its public key is rejected', () => installation.normalizeIdentity({
  ...identity,
  keys: mismatchedKeys,
}));

console.log('\n[public registry projection]');
const entries = installation.publicRegistryEntries(identity);
check('two registry entries are produced', entries.length === 2);
check('one signing entry is produced', entries.some((entry) => entry.purpose === 'SIGNING' && entry.algorithm === 'Ed25519'));
check('one encryption entry is produced', entries.some((entry) => entry.purpose === 'ENCRYPTION' && entry.algorithm === 'X25519'));
check('registry entries carry the installation identity',
  entries.every((entry) => entry.installationId === INSTALLATION_ID && entry.branchId === 1 && entry.deviceId === 'OWNER-MO-01'));
check('registry entries are active from creation',
  entries.every((entry) => entry.status === 'ACTIVE' && entry.validFrom === NOW));
check('registry entries expose canonical base64 public keys',
  entries.every((entry) => Buffer.from(entry.publicKey, 'base64').length === 32 && entry.publicKey.endsWith('=')));
check('registry entries pass the registry normalizer',
  entries.every((entry) => {
    const normalized = registry.normalizeRegistryEntry(entry);
    return normalized.keyId === entry.keyId;
  }));
check('public keys match the identity keys',
  entries.find((entry) => entry.purpose === 'SIGNING').keyId === identity.keys.signing.keyId &&
  entries.find((entry) => entry.purpose === 'ENCRYPTION').keyId === identity.keys.encryption.keyId);

console.log('\n[public identity export/import]');
const publicBundle = installation.exportPublicIdentity(identity);
check('public identity uses its own format', publicBundle.format === 'goldenhope-public-identity');
check('public identity has no private key JSON', !JSON.stringify(publicBundle).includes('"privateKey"'));
check('public identity has no private key material',
  !JSON.stringify(publicBundle).includes(identity.keys.signing.privateKey.d) &&
  !JSON.stringify(publicBundle).includes(identity.keys.encryption.privateKey.d));
check('public identity carries two key entries', publicBundle.keys.length === 2);
check('public identity carries the installation summary',
  publicBundle.installationId === INSTALLATION_ID && publicBundle.branchCode === 'MO' && publicBundle.deviceId === 'OWNER-MO-01');
const importedPublic = installation.importPublicIdentity(publicBundle);
check('importing a public identity returns both registry entries', importedPublic.entries.length === 2);
check('imported entries pass the registry normalizer',
  importedPublic.entries.every((entry) => registry.normalizeRegistryEntry(entry).keyId === entry.keyId));
check('imported entries carry the installation identity',
  importedPublic.entries.every((entry) => entry.installationId === INSTALLATION_ID && entry.branchId === 1));
check('a public identity JSON string is accepted',
  installation.importPublicIdentity(JSON.stringify(publicBundle)).entries.length === 2);
rejects('a public identity with an unknown field is rejected',
  () => installation.importPublicIdentity({ ...publicBundle, extra: true }));
rejects('a public identity with the wrong format is rejected',
  () => installation.importPublicIdentity({ ...publicBundle, format: 'something-else' }));
rejects('a public identity with an unsupported version is rejected',
  () => installation.importPublicIdentity({ ...publicBundle, version: 2 }));
rejects('a public identity with one key is rejected',
  () => installation.importPublicIdentity({ ...publicBundle, keys: [publicBundle.keys[0]] }));
rejects('a public identity with two signing keys is rejected', () => installation.importPublicIdentity({
  ...publicBundle,
  keys: [publicBundle.keys.find((key) => key.purpose === 'SIGNING'), publicBundle.keys.find((key) => key.purpose === 'SIGNING')],
}));
rejects('a public identity with a mismatched key id is rejected', () => installation.importPublicIdentity({
  ...publicBundle,
  keys: publicBundle.keys.map((key, index) => index === 0 ? { ...key, keyId: publicBundle.keys[1].keyId } : key),
}));
rejects('a public identity with an inactive key is rejected', () => installation.importPublicIdentity({
  ...publicBundle,
  keys: publicBundle.keys.map((key, index) => index === 0 ? { ...key, status: 'REVOKED' } : key),
}));
rejects('a public identity with an extra key field is rejected', () => installation.importPublicIdentity({
  ...publicBundle,
  keys: publicBundle.keys.map((key, index) => index === 0 ? { ...key, privateKey: 'oops' } : key),
}));
rejects('a public identity with a malformed installation id is rejected', () => installation.importPublicIdentity({
  ...publicBundle,
  installationId: 'not-a-uuid',
}));

console.log('\n[public identity fingerprint]');
const fingerprint = installation.fingerprintPublicIdentity(publicBundle);
check('fingerprint digest is SHA-256 hex', /^[0-9a-f]{64}$/.test(fingerprint.digest), fingerprint.digest);
check('fingerprint display is grouped, human-checkable hex',
  /^[0-9A-F]{4}(?:-[0-9A-F]{4}){7}$/.test(fingerprint.display), fingerprint.display);
check('fingerprint is identical for a bundle object and JSON text',
  installation.fingerprintPublicIdentity(JSON.stringify(publicBundle)).digest === fingerprint.digest);
check('fingerprint exposes both key ids and full public keys',
  fingerprint.keys.length === 2 &&
  fingerprint.keys.every((key) => typeof key.keyId === 'string'
    && Buffer.from(key.publicKey, 'base64').length === 32));
check('fingerprint contains no private key material',
  !JSON.stringify(fingerprint).includes(identity.keys.signing.privateKey.d) &&
  !JSON.stringify(fingerprint).includes(identity.keys.encryption.privateKey.d));
check('fingerprint is independent of key order',
  installation.fingerprintPublicIdentity({
    ...publicBundle,
    keys: [...publicBundle.keys].reverse(),
  }).digest === fingerprint.digest);
check('a different identity produces a different fingerprint',
  installation.fingerprintPublicIdentity(
    installation.exportPublicIdentity(generated)
  ).digest !== fingerprint.digest);
check('a changed profile field changes the fingerprint',
  installation.fingerprintPublicIdentity({
    ...publicBundle,
    deviceId: 'OWNER-MO-02',
  }).digest !== fingerprint.digest);
rejects('a fingerprint cannot be computed from an invalid bundle',
  () => installation.fingerprintPublicIdentity({ ...publicBundle, extra: true }));

console.log('\n[safeStorage protection]');
check('the centralized safeStorage policy accepts a healthy adapter',
  installation.safeStorageAvailable(fakeSafeStorage()) === true);
check('the centralized safeStorage policy rejects an unavailable adapter',
  installation.safeStorageAvailable(fakeSafeStorage({ available: false })) === false);
check('the centralized safeStorage policy rejects the Linux basic_text backend',
  installation.safeStorageAvailable(fakeSafeStorage({ backend: 'basic_text' })) === false);
check('the centralized safeStorage policy accepts a keyring backend',
  installation.safeStorageAvailable(fakeSafeStorage({ backend: 'gnome_libsecret' })) === true);
check('the centralized safeStorage policy accepts an adapter without a backend query', (() => {
  const withoutBackend = fakeSafeStorage();
  delete withoutBackend.getSelectedStorageBackend;
  return installation.safeStorageAvailable(withoutBackend) === true;
})());
check('the centralized safeStorage policy rejects missing or throwing adapters',
  installation.safeStorageAvailable(null) === false &&
  installation.safeStorageAvailable({}) === false &&
  installation.safeStorageAvailable({
    isEncryptionAvailable: () => { throw new Error('unavailable'); },
    encryptString: () => Buffer.from('x'),
    decryptString: () => '',
  }) === false);
check('the basic_text backend falls back to passphrase protection', (() => {
  const protectedValue = installation.protectInstallationIdentity(identity, {
    safeStorage: fakeSafeStorage({ backend: 'basic_text' }),
    passphrase: PASSPHRASE,
  });
  return protectedValue.protection === 'passphrase';
})());
rejects('protection refuses the basic_text backend without a passphrase',
  () => installation.protectInstallationIdentity(identity, {
    safeStorage: fakeSafeStorage({ backend: 'basic_text' }),
  }));

const safe = fakeSafeStorage();
const safeEnvelope = installation.protectInstallationIdentity(identity, { safeStorage: safe });
check('safeStorage protection mode is recorded', safeEnvelope.protection === 'safeStorage');
check('safeStorage envelopes omit passphrase fields',
  safeEnvelope.iv === undefined && safeEnvelope.tag === undefined && safeEnvelope.kdf === undefined);
check('safeStorage envelope contains no private key JSON',
  !JSON.stringify(safeEnvelope).includes('"privateKey"') &&
  !JSON.stringify(safeEnvelope).includes(identity.keys.signing.privateKey.d));
check('safeStorage roundtrip preserves the identity',
  installation.unprotectInstallationIdentity(safeEnvelope, { safeStorage: safe }).installationId === INSTALLATION_ID);
rejects('safeStorage decryption without an adapter is rejected',
  () => installation.unprotectInstallationIdentity(safeEnvelope, {}));
rejects('safeStorage decryption with an unavailable adapter is rejected',
  () => installation.unprotectInstallationIdentity(safeEnvelope, { safeStorage: fakeSafeStorage({ available: false }) }));
rejects('safeStorage decryption refuses the Linux basic_text backend',
  () => installation.unprotectInstallationIdentity(safeEnvelope, {
    safeStorage: fakeSafeStorage({ backend: 'basic_text' }),
  }));
rejects('a safeStorage envelope with passphrase fields is rejected',
  () => installation.unprotectInstallationIdentity({ ...safeEnvelope, iv: 'AAAA' }, { safeStorage: safe }));
rejects('a tampered safeStorage payload is rejected', () => {
  const bytes = Buffer.from(safeEnvelope.payload, 'base64');
  bytes[0] ^= 0xff;
  installation.unprotectInstallationIdentity({ ...safeEnvelope, payload: bytes.toString('base64') }, { safeStorage: safe });
});
rejects('a safeStorage adapter returning a string is rejected', () => {
  const bad = { ...safe, encryptString: () => 'not-a-buffer' };
  installation.protectInstallationIdentity(identity, { safeStorage: bad });
});

console.log('\n[passphrase protection]');
const passphraseOptions = { forcePassphrase: true, passphrase: PASSPHRASE };
const passEnvelope = installation.protectInstallationIdentity(identity, passphraseOptions);
check('passphrase protection mode is recorded', passEnvelope.protection === 'passphrase');
check('passphrase envelopes use scrypt', passEnvelope.kdf.name === 'scrypt' && passEnvelope.kdf.N === 32768);
check('passphrase envelope contains no private key JSON', !JSON.stringify(passEnvelope).includes('"privateKey"'));
check('passphrase envelope contains no private key material',
  !JSON.stringify(passEnvelope).includes(identity.keys.signing.privateKey.d) &&
  !JSON.stringify(passEnvelope).includes(identity.keys.encryption.privateKey.d));
check('passphrase roundtrip preserves the identity',
  installation.unprotectInstallationIdentity(passEnvelope, { passphrase: PASSPHRASE }).installationId === INSTALLATION_ID);
rejects('a wrong passphrase is rejected',
  () => installation.unprotectInstallationIdentity(passEnvelope, { passphrase: WRONG_PASSPHRASE }));
rejects('a short passphrase is rejected',
  () => installation.protectInstallationIdentity(identity, { forcePassphrase: true, passphrase: 'short' }));
rejects('a passphrase envelope without a passphrase is rejected',
  () => installation.unprotectInstallationIdentity(passEnvelope, {}));
rejects('a tampered passphrase payload is rejected', () => {
  const bytes = Buffer.from(passEnvelope.payload, 'base64');
  bytes[0] ^= 0xff;
  installation.unprotectInstallationIdentity({ ...passEnvelope, payload: bytes.toString('base64') }, { passphrase: PASSPHRASE });
});
rejects('a tampered salt is rejected',
  () => installation.unprotectInstallationIdentity({
    ...passEnvelope,
    kdf: { ...passEnvelope.kdf, salt: crypto.randomBytes(16).toString('base64') },
  }, { passphrase: PASSPHRASE }));
rejects('a tampered authentication tag is rejected', () => {
  const tag = Buffer.from(passEnvelope.tag, 'base64');
  tag[0] ^= 0xff;
  installation.unprotectInstallationIdentity({ ...passEnvelope, tag: tag.toString('base64') }, { passphrase: PASSPHRASE });
});
rejects('weakened scrypt parameters are rejected',
  () => installation.unprotectInstallationIdentity({
    ...passEnvelope,
    kdf: { ...passEnvelope.kdf, N: 16384 },
  }, { passphrase: PASSPHRASE }));
rejects('an unknown envelope field is rejected',
  () => installation.unprotectInstallationIdentity({ ...passEnvelope, extra: true }, { passphrase: PASSPHRASE }));
rejects('an unsupported envelope version is rejected',
  () => installation.unprotectInstallationIdentity({ ...passEnvelope, version: 2 }, { passphrase: PASSPHRASE }));
rejects('a malformed base64 payload is rejected',
  () => installation.unprotectInstallationIdentity({ ...passEnvelope, payload: ' not base64 ' }, { passphrase: PASSPHRASE }));
check('passphrase fallback is used when safeStorage is unavailable', (() => {
  const fallback = installation.protectInstallationIdentity(identity, {
    safeStorage: fakeSafeStorage({ available: false }),
    passphrase: PASSPHRASE,
  });
  return fallback.protection === 'passphrase';
})());
rejects('protection without safeStorage or passphrase is rejected',
  () => installation.protectInstallationIdentity(identity, { safeStorage: fakeSafeStorage({ available: false }) }));

console.log('\n[file storage]');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-installation-'));
const safePath = path.join(tempDir, 'sync', 'installation.identity');
try {
  check('identityPath appends the sync file', installation.identityPath(tempDir) === safePath);
  const saved = installation.saveInstallationIdentity(safePath, identity, { safeStorage: safe });
  check('saving reports the protection mode', saved.protection === 'safeStorage');
  check('saving creates the file', fs.existsSync(safePath));
  check('saving does not return private keys', !JSON.stringify(saved).includes('"d"'));
  check('the file does not contain plaintext private keys',
    !fs.readFileSync(safePath, 'utf8').includes(identity.keys.signing.privateKey.d));
  const loaded = installation.loadInstallationIdentity(safePath, { safeStorage: safe });
  check('loading preserves the installation id', loaded.identity.installationId === INSTALLATION_ID);
  check('loading reports the protection mode', loaded.protection === 'safeStorage');
  rejects('saving refuses to overwrite an existing identity',
    () => installation.saveInstallationIdentity(safePath, identity, { safeStorage: safe }));
  rejects('loading a safeStorage identity without an adapter is rejected',
    () => installation.loadInstallationIdentity(safePath, {}));

  const ensured = installation.ensureInstallationIdentity(safePath, {
    safeStorage: safe,
    role: 'OWNER',
    branchId: 1,
    branchCode: 'MO',
    deviceId: 'OWNER-MO-99',
  });
  check('ensure loads an existing identity without creating a new one', ensured.created === false);
  check('ensure preserves the existing installation id', ensured.identity.installationId === INSTALLATION_ID);
  check('ensure does not overwrite the device id', ensured.identity.deviceId === 'OWNER-MO-01');

  const freshDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-installation-fresh-'));
  const freshPath = path.join(freshDir, 'sync', 'installation.identity');
  const created = installation.ensureInstallationIdentity(freshPath, {
    safeStorage: safe,
    installationId: crypto.randomUUID(),
    role: 'BRANCH',
    branchId: 2,
    branchCode: 'KAT',
    deviceId: 'BRANCH-KAT-01',
  });
  check('ensure creates a missing identity', created.created === true && fs.existsSync(freshPath));
  check('ensure returns the created identity', created.identity.branchCode === 'KAT');
  const reloaded = installation.loadInstallationIdentity(freshPath, { safeStorage: safe });
  check('a created identity reloads', reloaded.identity.installationId === created.identity.installationId);
  fs.rmSync(freshDir, { recursive: true, force: true });

  const passPath = path.join(tempDir, 'pass', 'installation.identity');
  installation.saveInstallationIdentity(passPath, identity, passphraseOptions);
  check('a passphrase-protected file reloads',
    installation.loadInstallationIdentity(passPath, { passphrase: PASSPHRASE }).identity.installationId === INSTALLATION_ID);
  rejects('a passphrase-protected file rejects a wrong passphrase',
    () => installation.loadInstallationIdentity(passPath, { passphrase: WRONG_PASSPHRASE }));
  const ensuredPass = installation.ensureInstallationIdentity(passPath, {
    passphrase: PASSPHRASE,
    role: 'OWNER', branchId: 1, branchCode: 'MO', deviceId: 'IGNORED',
  });
  check('ensure loads a passphrase-protected identity', ensuredPass.created === false);

  const invalidPath = path.join(tempDir, 'invalid.identity');
  fs.writeFileSync(invalidPath, 'not json', 'utf8');
  rejects('invalid JSON is rejected', () => installation.readIdentityFile(invalidPath));
  const hugePath = path.join(tempDir, 'huge.identity');
  fs.writeFileSync(hugePath, 'x'.repeat(installation.MAX_FILE_BYTES + 1), 'utf8');
  rejects('an oversized identity file is rejected', () => installation.readIdentityFile(hugePath));
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}

console.log('\n[module boundaries]');
check('main.js does not require the identity module directly',
  !read('main.js').includes("require('./src/js/sync-installation')"));
check('main.js wires the startup bootstrap module',
  read('main.js').includes("require('./src/js/sync-installation-bootstrap')"));
check('preload.js exposes no identity or bootstrap API',
  !read('preload.js').includes('sync-installation') &&
  !read('preload.js').includes('syncBootstrap') &&
  !read('preload.js').includes('installation.identity'));
check('the installation module has no database dependency', !read('src/js/sync-installation.js').includes("require('./database')"));
check('the installation module has no Electron dependency', !read('src/js/sync-installation.js').includes("require('electron')"));

console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAILURE(S) ===`);
process.exit(failures === 0 ? 0 : 1);
