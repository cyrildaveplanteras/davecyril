// Tests for the branch provisioning script.
//
//   node scripts/test-sync-provision-branch.js          # static checks only
//   node scripts/test-sync-provision-branch.js --db     # disposable database
//
// The --db mode uses goldenhope_sync_provision_test (override with
// SYNC_PROVISION_TEST_DB_NAME). It refuses to run against goldenhope_db.
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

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
  try {
    await fn();
    check(name, false, 'resolved unexpectedly');
  } catch (_) {
    check(name, true);
  }
}
function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

const scriptSource = read('scripts/sync-provision-branch.js');
const installation = require('../src/js/sync-installation');

console.log('\n[static checks]');
check('the provisioning script exports provisionBranch',
  scriptSource.includes('module.exports = { provisionBranch }'));
check('the provisioning script requires --apply',
  scriptSource.includes("options.apply === true"));
check('the provisioning script never creates keys',
  !/generateInstallationKeys|createInstallationIdentity|ensureInstallationIdentity/.test(scriptSource));
check('the provisioning script writes only app_settings',
  (scriptSource.match(/INSERT INTO/g) || []).length === 1 &&
  !/INSERT INTO (members|remittances|remittance_details|personnel|users)/i.test(scriptSource));
check('the provisioning script is not wired into main.js',
  !read('main.js').includes('sync-provision-branch'));
check('the provisioning script refuses the owner database',
  scriptSource.includes('This database is the owner installation'));
check('the provisioning script refuses an existing different profile',
  scriptSource.includes('Refusing to overwrite it'));

const dbMode = process.argv.includes('--db');
if (!dbMode) {
  console.log('\nDatabase checks skipped (pass --db to run against a disposable database).');
  console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAILURE(S) ===`);
  process.exit(failures === 0 ? 0 : 1);
}

const configuredName = process.env.DB_NAME || 'goldenhope_db';
const testName = process.env.SYNC_PROVISION_TEST_DB_NAME || 'goldenhope_sync_provision_test';
if (testName === 'goldenhope_db') {
  console.error('\nRefusing to run --db against "goldenhope_db". Set SYNC_PROVISION_TEST_DB_NAME to a disposable name.');
  process.exit(1);
}
process.env.DB_NAME = testName;

const db = require('../src/js/database');
const { applySchema } = require('../src/js/pg-schema');
const { applySyncSchema } = require('../src/js/pg-sync-schema');
const { provisionBranch } = require('./sync-provision-branch');

const OWNER_IDENTITY = installation.createInstallationIdentity({
  role: 'OWNER',
  branchId: 1,
  branchCode: 'MO',
  deviceId: 'OWNER-MO-01',
});
const BRANCH_IDENTITY = installation.createInstallationIdentity({
  role: 'BRANCH',
  branchId: 2,
  branchCode: 'KAT',
  deviceId: 'BRANCH-KAT-01',
});

async function getSettings(pool) {
  const [rows] = await pool.execute(
    `SELECT "SettingKey","SettingValue" FROM app_settings
      WHERE "SettingKey" LIKE 'sync.installation.%' OR "SettingKey" IN ('sync.enabled','installation.id')
      ORDER BY "SettingKey"`
  );
  return Object.fromEntries(rows.map((row) => [row.SettingKey, row.SettingValue]));
}

(async () => {
  console.log(`\n[database: ${testName}]`);
  check('test database differs from the configured database', testName !== configuredName, { configuredName, testName });

  await db.ensureDatabase();
  const pool = db.getPool();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-provision-test-'));
  const ownerPath = path.join(tempDir, 'owner-public-identity.json');
  fs.writeFileSync(
    ownerPath,
    `${JSON.stringify(installation.exportPublicIdentity(OWNER_IDENTITY), null, 2)}\n`,
    'utf8'
  );

  try {
    await applySchema(pool);
    await pool.execute("ALTER TABLE members ADD COLUMN IF NOT EXISTS house_no VARCHAR(50) DEFAULT ''");
    await applySyncSchema(pool);

    await pool.execute('DELETE FROM branches');
    await pool.execute(
      `INSERT INTO branches ("Code","Name","Address","Status") VALUES
         ('MO','Main Office','','Active'),
         ('KAT','Katipunan Branch','','Active')`
    );
    const [katRows] = await pool.execute(
      'SELECT "Id" FROM branches WHERE "Code" = ?',
      ['KAT']
    );
    const branchId = String(katRows[0].Id);
    await pool.execute(
      "DELETE FROM app_settings WHERE \"SettingKey\" LIKE 'sync.installation.%'"
    );
    await pool.execute(
      `INSERT INTO app_settings ("SettingKey","SettingValue") VALUES
         ('installation.id', ?),
         ('sync.enabled', 'false'),
         ('sync.schema.enabled', 'true'),
         ('sync.schema_version', '1')
       ON CONFLICT ("SettingKey") DO UPDATE SET "SettingValue" = EXCLUDED."SettingValue"`,
      [BRANCH_IDENTITY.installationId]
    );

    const base = {
      branchCode: 'KAT',
      deviceId: 'BRANCH-KAT-01',
      ownerIdentity: ownerPath,
    };

    console.log('\n[dry run]');
    const [membersBefore] = await pool.execute('SELECT COUNT(*) AS cnt FROM members');
    const beforeDryRun = await getSettings(pool);
    const dry = await provisionBranch(pool, { ...base, apply: false });
    check('the dry run reports the resolved branch',
      String(dry.branch.id) === branchId && dry.branch.code === 'KAT');
    check('the dry run plans the provision flag',
      dry.writes['sync.installation.provision'] === 'true');
    check('the dry run writes nothing',
      Object.keys(await getSettings(pool)).length === Object.keys(beforeDryRun).length);

    console.log('\n[apply]');
    const applied = await provisionBranch(pool, { ...base, apply: true });
    const afterApply = await getSettings(pool);
    check('the profile is written',
      applied.applied === true &&
      afterApply['sync.installation.role'] === 'BRANCH' &&
      afterApply['sync.installation.branch_id'] === branchId &&
      afterApply['sync.installation.branch_code'] === 'KAT' &&
      afterApply['sync.installation.device_id'] === 'BRANCH-KAT-01');
    check('the provision flag is armed exactly once',
      afterApply['sync.installation.provision'] === 'true');
    check('business sync stays disabled', afterApply['sync.enabled'] === 'false');
    const [membersAfter] = await pool.execute('SELECT COUNT(*) AS cnt FROM members');
    check('business rows are untouched',
      Number(membersBefore[0].cnt) === Number(membersAfter[0].cnt));

    console.log('\n[idempotence and guards]');
    const repeated = await provisionBranch(pool, { ...base, apply: true });
    check('re-provisioning the same profile is idempotent',
      repeated.applied === true &&
      repeated.writes['sync.installation.provision'] === undefined &&
      (await getSettings(pool))['sync.installation.provision'] === 'true');
    await rejects('a different device id is refused',
      () => provisionBranch(pool, { ...base, deviceId: 'OTHER-DEVICE', apply: true }));
    check('the refused device change leaves the profile intact',
      (await getSettings(pool))['sync.installation.device_id'] === 'BRANCH-KAT-01');
    await rejects('an unapproved branch code is refused',
      () => provisionBranch(pool, { ...base, branchCode: 'MAN', apply: true }));
    await rejects('a non-owner bundle is refused',
      () => provisionBranch(pool, {
        ...base,
        ownerIdentity: (() => {
          const file = path.join(tempDir, 'branch-public-identity.json');
          fs.writeFileSync(file, `${JSON.stringify(installation.exportPublicIdentity(BRANCH_IDENTITY))}\n`);
          return file;
        })(),
        apply: true,
      }));

    await pool.execute(
      `INSERT INTO app_settings ("SettingKey","SettingValue") VALUES ('installation.id', ?)
       ON CONFLICT ("SettingKey") DO UPDATE SET "SettingValue" = EXCLUDED."SettingValue"`,
      [OWNER_IDENTITY.installationId]
    );
    await rejects('the owner database is refused',
      () => provisionBranch(pool, { ...base, apply: true }));

    await pool.execute(
      `INSERT INTO app_settings ("SettingKey","SettingValue") VALUES ('installation.id', ?)
       ON CONFLICT ("SettingKey") DO UPDATE SET "SettingValue" = EXCLUDED."SettingValue"`,
      [BRANCH_IDENTITY.installationId]
    );
    await pool.execute(
      `INSERT INTO app_settings ("SettingKey","SettingValue") VALUES ('sync.enabled', 'true')
       ON CONFLICT ("SettingKey") DO UPDATE SET "SettingValue" = EXCLUDED."SettingValue"`
    );
    await rejects('an enabled business sync is refused',
      () => provisionBranch(pool, { ...base, apply: true }));
    await pool.execute(
      `INSERT INTO app_settings ("SettingKey","SettingValue") VALUES ('sync.enabled', 'false')
       ON CONFLICT ("SettingKey") DO UPDATE SET "SettingValue" = EXCLUDED."SettingValue"`
    );
  } finally {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    await pool.end();
  }

  console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAILURE(S) ===`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((error) => {
  console.error('\nDatabase test failed:', error.message);
  process.exit(1);
});
