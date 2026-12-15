// Tests for the startup installation-identity bootstrap.
//
//   node scripts/test-sync-installation-bootstrap.js
//
// No database and no Electron process. A fake pool implements only the three
// statements the bootstrap issues; a fake safeStorage adapter exercises the
// Electron path. The critical properties are:
//
//   - no identity is minted without the explicit provision flag;
//   - an existing identity file is never replaced;
//   - database/identity mismatches are reported, not repaired.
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
async function rejects(name, fn) {
  let threw = false;
  try { await fn(); } catch (_) { threw = true; }
  check(name, threw);
}
function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

const bootstrap = require('../src/js/sync-installation-bootstrap');
const installation = require('../src/js/sync-installation');

const PASSPHRASE = 'correct horse battery staple';
const INSTALLATION_ID = '406bdfc9-dbaa-4c97-a396-12cbd4eb3381';
const OTHER_ID = '11111111-2222-4333-8444-555555555555';

function fakeSafeStorage({ available = true, backend } = {}) {
  const adapter = {
    isEncryptionAvailable: () => available,
    encryptString: (text) => Buffer.from(`FAKE:${Buffer.from(text, 'utf8').toString('base64')}`, 'utf8'),
    decryptString: (buffer) => {
      const raw = buffer.toString('utf8');
      if (!raw.startsWith('FAKE:')) throw new Error('bad ciphertext');
      return Buffer.from(raw.slice(5), 'base64').toString('utf8');
    },
  };
  if (backend != null) adapter.getSelectedStorageBackend = () => backend;
  return adapter;
}

function makePool(state) {
  return {
    async execute(sql, params = []) {
      const text = String(sql);
      if (text.includes('FROM app_settings WHERE "SettingKey" IN')) {
        return [params
          .filter((key) => state.settings[key] !== undefined)
          .map((key) => ({ SettingKey: key, SettingValue: state.settings[key] }))];
      }
      if (text.startsWith('INSERT INTO app_settings')) {
        state.settings[params[0]] = params[1];
        return [{ affectedRows: 1 }];
      }
      if (text.includes('FROM branches WHERE "Id" =')) {
        const id = Number(params[0]);
        const branch = state.branches.find((entry) => entry.Id === id);
        return [branch ? [{ ...branch }] : []];
      }
      throw new Error('unexpected SQL in fake pool: ' + text);
    },
  };
}

function baseSettings(overrides = {}) {
  return {
    'installation.id': INSTALLATION_ID,
    'sync.enabled': 'false',
    ...overrides,
  };
}

function profileSettings(overrides = {}) {
  return baseSettings({
    'sync.installation.role': 'BRANCH',
    'sync.installation.branch_id': '2',
    'sync.installation.branch_code': 'KAT',
    'sync.installation.device_id': 'BRANCH-KAT-01',
    'sync.installation.provision': 'true',
    ...overrides,
  });
}

const BRANCHES = [
  { Id: 1, Code: 'MO', Name: 'Main Office' },
  { Id: 2, Code: 'KAT', Name: 'Katipunan Branch' },
];

function fresh(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-sync-boot-'));
  const state = {
    settings: options.settings || baseSettings(),
    branches: options.branches || BRANCHES,
  };
  return {
    root,
    state,
    pool: options.pool || makePool(state),
    safeStorage: options.safeStorage || fakeSafeStorage(),
    filePath: installation.identityPath(root),
  };
}

function cleanup(ctx) {
  fs.rmSync(ctx.root, { recursive: true, force: true });
}

(async () => {
  console.log('\n[bootstrap safety]');
  await rejects('options must be an object', () => bootstrap.bootstrapSyncInstallation(null));
  await rejects('an unknown option is rejected', () => bootstrap.bootstrapSyncInstallation({ extra: true }));
  await rejects('a missing pool is rejected', () => bootstrap.bootstrapSyncInstallation({ userDataPath: 'x' }));
  await rejects('a missing userData path is rejected', () => bootstrap.bootstrapSyncInstallation({ pool: makePool({ settings: {}, branches: [] }) }));
  await rejects('a non-string passphrase is rejected',
    () => bootstrap.bootstrapSyncInstallation({ pool: makePool({ settings: {}, branches: [] }), userDataPath: 'x', passphrase: 5 }));

  {
    const ctx = fresh();
    try {
      const result = await bootstrap.bootstrapSyncInstallation({
        pool: { execute: async () => { throw new Error('settings table missing'); } },
        userDataPath: ctx.root,
        safeStorage: ctx.safeStorage,
      });
      check('unreadable settings are reported, not thrown', result.status === 'settings-unavailable' && result.ok === false);
      check('settings failure creates no identity file', !fs.existsSync(ctx.filePath));
    } finally { cleanup(ctx); }
  }

  {
    const ctx = fresh({ settings: { 'sync.enabled': 'false' } });
    try {
      const result = await bootstrap.bootstrapSyncInstallation({
        pool: ctx.pool, userDataPath: ctx.root, safeStorage: ctx.safeStorage,
      });
      check('a missing installation id is reported', result.status === 'installation-id-missing');
      check('a missing installation id creates no file', !fs.existsSync(ctx.filePath));
    } finally { cleanup(ctx); }
  }

  console.log('\n[explicit provisioning gate]');
  {
    const ctx = fresh();
    try {
      const result = await bootstrap.bootstrapSyncInstallation({
        pool: ctx.pool, userDataPath: ctx.root, safeStorage: ctx.safeStorage,
      });
      check('a missing profile is reported', result.status === 'profile-missing');
      check('a missing profile does not mint keys', !fs.existsSync(ctx.filePath));
    } finally { cleanup(ctx); }
  }

  {
    const ctx = fresh({ settings: profileSettings({ 'sync.installation.provision': 'false' }) });
    try {
      const result = await bootstrap.bootstrapSyncInstallation({
        pool: ctx.pool, userDataPath: ctx.root, safeStorage: ctx.safeStorage,
      });
      check('a complete profile without the provision flag is not enough', result.status === 'not-provisioned');
      check('the provision gate creates no file', !fs.existsSync(ctx.filePath));
    } finally { cleanup(ctx); }
  }

  {
    const ctx = fresh({ settings: profileSettings({ 'sync.installation.role': 'SUPERUSER' }) });
    try {
      const result = await bootstrap.bootstrapSyncInstallation({
        pool: ctx.pool, userDataPath: ctx.root, safeStorage: ctx.safeStorage,
      });
      check('an invalid role is reported as a profile error', result.status === 'profile-invalid');
      check('an invalid profile creates no file', !fs.existsSync(ctx.filePath));
    } finally { cleanup(ctx); }
  }

  {
    const ctx = fresh({ settings: profileSettings({ 'sync.installation.branch_id': '99' }) });
    try {
      const result = await bootstrap.bootstrapSyncInstallation({
        pool: ctx.pool, userDataPath: ctx.root, safeStorage: ctx.safeStorage,
      });
      check('an unknown branch is reported', result.status === 'branch-not-found');
      check('an unknown branch creates no file', !fs.existsSync(ctx.filePath));
    } finally { cleanup(ctx); }
  }

  {
    const ctx = fresh({ settings: profileSettings({ 'sync.installation.branch_code': 'MO' }) });
    try {
      const result = await bootstrap.bootstrapSyncInstallation({
        pool: ctx.pool, userDataPath: ctx.root, safeStorage: ctx.safeStorage,
      });
      check('a branch id/code mismatch is reported', result.status === 'branch-not-found');
      check('a branch mismatch creates no file', !fs.existsSync(ctx.filePath));
    } finally { cleanup(ctx); }
  }

  console.log('\n[creation and reload]');
  {
    const ctx = fresh({ settings: profileSettings() });
    try {
      const created = await bootstrap.bootstrapSyncInstallation({
        pool: ctx.pool, userDataPath: ctx.root, safeStorage: ctx.safeStorage,
      });
      check('a fully configured provisioned installation is created', created.ok === true && created.status === 'created', created);
      check('creation reports the safeStorage protection', created.protection === 'safeStorage');
      check('creation uses the database installation id', created.identity.installationId === INSTALLATION_ID);
      check('creation uses the configured branch', created.identity.branchId === 2 && created.identity.branchCode === 'KAT');
      check('creation uses the configured device id', created.identity.deviceId === 'BRANCH-KAT-01');
      check('creation returns no private keys', !JSON.stringify(created).includes('"privateKey"'));
      check('the identity file exists', fs.existsSync(ctx.filePath));
      check('the identity file is safeStorage-protected',
        JSON.parse(fs.readFileSync(ctx.filePath, 'utf8')).protection === 'safeStorage');
      check('the identity file contains no plaintext private keys',
        !fs.readFileSync(ctx.filePath, 'utf8').includes('"privateKey"'));
      check('the provision flag is cleared after creation',
        ctx.state.settings['sync.installation.provision'] === 'false');
      check('business sync remains disabled', created.businessSyncEnabled === false);

      const firstId = created.identity.signingKeyId;
      const reloaded = await bootstrap.bootstrapSyncInstallation({
        pool: ctx.pool, userDataPath: ctx.root, safeStorage: ctx.safeStorage,
      });
      check('the second startup loads the created identity', reloaded.ok === true && reloaded.status === 'loaded');
      check('the second startup does not report creation', reloaded.created === false);
      check('the second startup preserves the key ids', reloaded.identity.signingKeyId === firstId);

      delete ctx.state.settings['sync.installation.branch_id'];
      const restoredProfile = await bootstrap.bootstrapSyncInstallation({
        pool: ctx.pool, userDataPath: ctx.root, safeStorage: ctx.safeStorage,
      });
      check('a missing profile row is restored from the identity',
        restoredProfile.ok === true && ctx.state.settings['sync.installation.branch_id'] === '2');

      fs.unlinkSync(ctx.filePath);
      const afterDelete = await bootstrap.bootstrapSyncInstallation({
        pool: ctx.pool, userDataPath: ctx.root, safeStorage: ctx.safeStorage,
      });
      check('deleting the identity does not silently mint new keys', afterDelete.status === 'not-provisioned');
      check('no replacement identity file is created', !fs.existsSync(ctx.filePath));
    } finally { cleanup(ctx); }
  }

  console.log('\n[mismatch detection]');
  {
    const ctx = fresh({ settings: profileSettings() });
    try {
      const created = await bootstrap.bootstrapSyncInstallation({
        pool: ctx.pool, userDataPath: ctx.root, safeStorage: ctx.safeStorage,
      });
      const before = fs.readFileSync(ctx.filePath, 'utf8');

      ctx.state.settings['installation.id'] = OTHER_ID;
      const mismatched = await bootstrap.bootstrapSyncInstallation({
        pool: ctx.pool, userDataPath: ctx.root, safeStorage: ctx.safeStorage,
      });
      check('an identity from another database is reported', mismatched.status === 'installation-mismatch');
      check('the mismatched identity is not replaced', fs.readFileSync(ctx.filePath, 'utf8') === before);
      check('the mismatch reports both ids without key material',
        mismatched.expectedInstallationId === OTHER_ID &&
        mismatched.actualInstallationId === INSTALLATION_ID &&
        !JSON.stringify(mismatched).includes('"privateKey"'));

      ctx.state.settings['installation.id'] = INSTALLATION_ID;
      ctx.state.settings['sync.installation.device_id'] = 'BRANCH-KAT-99';
      const profileMismatch = await bootstrap.bootstrapSyncInstallation({
        pool: ctx.pool, userDataPath: ctx.root, safeStorage: ctx.safeStorage,
      });
      check('a profile mismatch is reported', profileMismatch.status === 'profile-mismatch');
      check('the profile mismatch names the field',
        Array.isArray(profileMismatch.mismatches) && profileMismatch.mismatches.includes('device_id'));
      check('the profile mismatch does not replace the identity',
        fs.readFileSync(ctx.filePath, 'utf8') === before);
      check('the created identity is unchanged', created.identity.deviceId === 'BRANCH-KAT-01');
    } finally { cleanup(ctx); }
  }

  console.log('\n[passphrase fallback]');
  {
    const ctx = fresh({
      settings: profileSettings(),
      safeStorage: fakeSafeStorage({ available: false }),
    });
    try {
      const noPassphrase = await bootstrap.bootstrapSyncInstallation({
        pool: ctx.pool, userDataPath: ctx.root, safeStorage: ctx.safeStorage,
      });
      check('creation without safeStorage or passphrase fails safely',
        noPassphrase.ok === false && noPassphrase.status === 'identity-write-failed');
      check('the failed creation leaves no file', !fs.existsSync(ctx.filePath));

      const created = await bootstrap.bootstrapSyncInstallation({
        pool: ctx.pool, userDataPath: ctx.root, safeStorage: ctx.safeStorage, passphrase: PASSPHRASE,
      });
      check('the passphrase fallback creates the identity', created.ok === true && created.status === 'created');
      check('the fallback is recorded as passphrase protection', created.protection === 'passphrase');
      check('the fallback file contains no plaintext private keys',
        !fs.readFileSync(ctx.filePath, 'utf8').includes('"privateKey"'));

      const missing = await bootstrap.bootstrapSyncInstallation({
        pool: ctx.pool, userDataPath: ctx.root, safeStorage: fakeSafeStorage(),
      });
      check('a passphrase-protected identity is reported as locked', missing.status === 'passphrase-required');

      const wrong = await bootstrap.bootstrapSyncInstallation({
        pool: ctx.pool, userDataPath: ctx.root, safeStorage: fakeSafeStorage(), passphrase: 'wrong horse battery staple',
      });
      check('a wrong passphrase is reported as unreadable', wrong.status === 'unreadable');
      check('a wrong passphrase does not replace the file', fs.existsSync(ctx.filePath));

      const loaded = await bootstrap.bootstrapSyncInstallation({
        pool: ctx.pool, userDataPath: ctx.root, safeStorage: fakeSafeStorage(), passphrase: PASSPHRASE,
      });
      check('the correct passphrase reloads the identity', loaded.ok === true && loaded.status === 'loaded');
    } finally { cleanup(ctx); }
  }

  console.log('\n[safeStorage availability]');
  {
    const ctx = fresh({ settings: profileSettings() });
    try {
      await bootstrap.bootstrapSyncInstallation({
        pool: ctx.pool, userDataPath: ctx.root, safeStorage: ctx.safeStorage,
      });
      const unavailable = await bootstrap.bootstrapSyncInstallation({
        pool: ctx.pool, userDataPath: ctx.root, safeStorage: fakeSafeStorage({ available: false }),
      });
      check('a safeStorage identity without the OS store is reported',
        unavailable.ok === false && unavailable.status === 'safe-storage-unavailable');
      const basic = await bootstrap.bootstrapSyncInstallation({
        pool: ctx.pool,
        userDataPath: ctx.root,
        safeStorage: {
          isEncryptionAvailable: () => true,
          getSelectedStorageBackend: () => 'basic_text',
          encryptString: () => Buffer.from('x'),
          decryptString: () => '',
        },
      });
      check('the insecure Linux basic_text backend is treated as unavailable',
        basic.status === 'safe-storage-unavailable');
    } finally { cleanup(ctx); }
  }

  {
    const ctx = fresh({
      settings: profileSettings(),
      safeStorage: fakeSafeStorage({ backend: 'basic_text' }),
    });
    try {
      const created = await bootstrap.bootstrapSyncInstallation({
        pool: ctx.pool,
        userDataPath: ctx.root,
        safeStorage: ctx.safeStorage,
        passphrase: PASSPHRASE,
      });
      check('the insecure Linux basic_text backend falls back to passphrase protection',
        created.ok === true && created.status === 'created' && created.protection === 'passphrase',
        created);
      check('the fallback file is passphrase-protected',
        JSON.parse(fs.readFileSync(ctx.filePath, 'utf8')).protection === 'passphrase');
    } finally { cleanup(ctx); }
  }

  console.log('\n[corrupt files]');
  {
    const ctx = fresh({ settings: profileSettings() });
    try {
      fs.mkdirSync(path.dirname(ctx.filePath), { recursive: true });
      fs.writeFileSync(ctx.filePath, 'not json', 'utf8');
      const result = await bootstrap.bootstrapSyncInstallation({
        pool: ctx.pool, userDataPath: ctx.root, safeStorage: ctx.safeStorage,
      });
      check('a corrupt identity file is reported', result.ok === false && result.status === 'unreadable');
      check('a corrupt identity file is never replaced', fs.readFileSync(ctx.filePath, 'utf8') === 'not json');
    } finally { cleanup(ctx); }
  }

  console.log('\n[profile parsing]');
  const parsed = bootstrap.readProfile({
    'sync.installation.role': ' branch ',
    'sync.installation.branch_id': ' 2 ',
    'sync.installation.branch_code': ' kat ',
    'sync.installation.device_id': ' BRANCH-KAT-01 ',
    'sync.installation.provision': ' TRUE ',
  });
  check('profile values are trimmed and normalized',
    parsed.role === 'BRANCH' && parsed.branchId === '2' && parsed.branchCode === 'KAT' &&
    parsed.deviceId === 'BRANCH-KAT-01' && parsed.provision === true, parsed);

  console.log('\n[module isolation]');
  check('the bootstrap module has no Electron dependency',
    !read('src/js/sync-installation-bootstrap.js').includes("require('electron')"));
  check('the bootstrap module has no direct database dependency',
    !read('src/js/sync-installation-bootstrap.js').includes("require('./database')"));
  check('the bootstrap module does not import the renderer',
    !read('src/js/sync-installation-bootstrap.js').includes('preload'));

  console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAILURE(S) ===`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((error) => {
  console.error('\nTest failed:', error && error.stack ? error.stack : error);
  process.exit(1);
});
