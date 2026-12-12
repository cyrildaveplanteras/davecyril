// Provision a branch installation's sync profile.
//
//   node scripts/sync-provision-branch.js \
//     --branch KAT \
//     --device BRANCH-KAT-01 \
//     --owner-identity C:\path\to\owner-public-identity.json
//
//   node scripts/sync-provision-branch.js ... --apply
//
// This writes only the non-secret profile rows in app_settings:
//
//   sync.installation.role        BRANCH
//   sync.installation.branch_id   branches."Id" for the given code
//   sync.installation.branch_code the given uppercase code
//   sync.installation.device_id   the given device id
//   sync.installation.provision   "true" when the profile was previously empty
//
// The identity itself is created by the application at the next startup, using
// safeStorage (or GOLDENHOPE_SYNC_PASSPHRASE when safeStorage is unavailable).
//
// Safety rules:
//   - dry run unless --apply is supplied;
//   - refuses to run when sync.enabled is already true;
//   - refuses when the local installation id equals the owner installation id;
//   - requires the sync schema, the approved branch row, and the owner bundle;
//   - never overwrites a different existing profile; conflicting settings stop
//     the command instead of being replaced;
//   - never writes key material, business data, or numbers.
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const fs = require('fs');
const path = require('path');
const { getPool } = require('../src/js/database');
const { getSyncSchemaStatus } = require('../src/js/pg-sync-schema');
const installation = require('../src/js/sync-installation');

const SETTING_KEYS = {
  role: 'sync.installation.role',
  branchId: 'sync.installation.branch_id',
  branchCode: 'sync.installation.branch_code',
  deviceId: 'sync.installation.device_id',
  provision: 'sync.installation.provision',
  installationId: 'installation.id',
  syncEnabled: 'sync.enabled',
};

const BRANCH_CODE_PATTERN = /^[A-Z0-9]{1,10}$/;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

function usage() {
  console.log(`GoldenHope branch provisioning

  --branch <CODE>            Branch code, for example KAT.
  --device <ID>              Device id, for example BRANCH-KAT-01.
  --owner-identity <file>    The owner public identity bundle. It proves the
                             local installation is not the owner installation.
  --apply                    Write the profile. Without it this is a dry run.

The application must be started once after --apply so it can create and protect
the installation identity. Business sync stays disabled.
`);
}

function parseArgs(argv) {
  const options = { positional: [] };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (!arg.startsWith('--')) {
      options.positional.push(arg);
      continue;
    }
    const key = arg.slice(2);
    if (key === 'apply' || key === 'help') {
      options[key] = true;
      continue;
    }
    const value = argv[index + 1];
    if (value == null || value.startsWith('--')) {
      throw new Error(`--${key} requires a value.`);
    }
    options[key] = value;
    index++;
  }
  return options;
}

function requireOption(options, name) {
  const value = options[name];
  if (value == null || String(value).trim() === '') {
    throw new Error(`--${name} is required.`);
  }
  return String(value).trim();
}

async function provisionBranch(pool, options = {}) {
  const apply = options.apply === true;

  const branchCode = String(options.branchCode ?? '').trim().toUpperCase();
  if (!BRANCH_CODE_PATTERN.test(branchCode)) {
    throw new Error('--branch must be 1-10 uppercase letters or digits.');
  }
  const deviceId = String(options.deviceId ?? '').trim();
  if (!DEVICE_ID_PATTERN.test(deviceId)) {
    throw new Error('--device must start with a letter or digit and contain only letters, digits, ".", "_", ":", or "-".');
  }
  if (typeof options.ownerIdentity !== 'string' || options.ownerIdentity.trim() === '') {
    throw new Error('--owner-identity is required.');
  }

  const ownerPath = path.resolve(options.ownerIdentity);
  if (!fs.existsSync(ownerPath)) {
    throw new Error(`Owner identity bundle not found: ${ownerPath}`);
  }
  let ownerInput;
  try {
    ownerInput = JSON.parse(fs.readFileSync(ownerPath, 'utf8'));
  } catch (error) {
    throw new Error(`Owner identity bundle is not valid JSON: ${error.message}`);
  }
  const owner = installation.importPublicIdentity(ownerInput);
  if (owner.installation.role !== 'OWNER') {
    throw new Error('The supplied owner identity bundle is not an OWNER installation.');
  }

  const status = await getSyncSchemaStatus(pool);
  if (!status.ok) {
    throw new Error(
      'The sync schema is incomplete. Run "npm run sync:migrate -- --apply" first.'
    );
  }
  const settings = status.settings;
  const installationId = String(settings[SETTING_KEYS.installationId] ?? '').trim().toLowerCase();
  if (!installationId) {
    throw new Error('app_settings["installation.id"] is missing.');
  }
  if (installationId === owner.installation.installationId.toLowerCase()) {
    throw new Error(
      'This database is the owner installation. Branch provisioning must run on the branch machine.'
    );
  }
  if (String(settings[SETTING_KEYS.syncEnabled] ?? 'false').toLowerCase() === 'true') {
    throw new Error('sync.enabled is true. Branch provisioning only runs while business sync is disabled.');
  }

  const [branches] = await pool.execute(
    'SELECT "Id","Code","Name","Status" FROM branches WHERE UPPER("Code") = ?',
    [branchCode]
  );
  if (branches.length === 0) {
    throw new Error(
      `Branch ${branchCode} does not exist. Run "npm run sync:branches -- --apply" first.`
    );
  }
  if (branches.length > 1) {
    throw new Error(`More than one branch uses the code ${branchCode}. Resolve this before provisioning.`);
  }
  const branch = branches[0];

  const desired = {
    [SETTING_KEYS.role]: 'BRANCH',
    [SETTING_KEYS.branchId]: String(branch.Id),
    [SETTING_KEYS.branchCode]: branchCode,
    [SETTING_KEYS.deviceId]: deviceId,
  };

  const existing = Object.fromEntries(
    Object.entries(desired).map(([key]) => [key, settings[key] == null ? null : String(settings[key])])
  );
  const mismatches = Object.entries(desired)
    .filter(([key, value]) => existing[key] != null && existing[key] !== value)
    .map(([key, value]) => ({ key, expected: value, actual: existing[key] }));
  if (mismatches.length > 0) {
    const lines = mismatches.map((item) => `  ${item.key}: expected "${item.expected}", found "${item.actual}"`);
    throw new Error(
      `The database already has a different sync profile. Refusing to overwrite it:\n${lines.join('\n')}`
    );
  }

  const anyProfileSet = Object.values(existing).some((value) => value != null);
  const missingKeys = Object.entries(desired)
    .filter(([key]) => existing[key] == null)
    .map(([key]) => key);
  if (anyProfileSet && missingKeys.length > 0) {
    throw new Error(
      `The sync profile is incomplete (${missingKeys.join(', ')}). Refusing to repair a partial profile automatically; investigate first.`
    );
  }

  const plan = {
    database: process.env.DB_NAME || 'goldenhope_db',
    installationId,
    ownerInstallationId: owner.installation.installationId,
    branch: { id: Number(branch.Id), code: branch.Code, name: branch.Name, status: branch.Status },
    deviceId,
    writes: {
      ...desired,
      ...(anyProfileSet ? {} : { [SETTING_KEYS.provision]: 'true' }),
    },
    alreadyProvisioned: anyProfileSet,
  };
  if (!apply) {
    return { ...plan, applied: false };
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    for (const [key, value] of Object.entries(plan.writes)) {
      await conn.execute(
        `INSERT INTO app_settings ("SettingKey","SettingValue") VALUES (?,?)
         ON CONFLICT ("SettingKey") DO UPDATE SET "SettingValue" = EXCLUDED."SettingValue"`,
        [key, value]
      );
    }
    await conn.commit();
  } catch (error) {
    try { await conn.rollback(); } catch (_) { /* ignore */ }
    throw error;
  } finally {
    conn.release();
  }

  const [rows] = await pool.execute(
    `SELECT "SettingKey","SettingValue" FROM app_settings
      WHERE "SettingKey" IN (?,?,?,?,?,?)
      ORDER BY "SettingKey"`,
    [
      SETTING_KEYS.role,
      SETTING_KEYS.branchId,
      SETTING_KEYS.branchCode,
      SETTING_KEYS.deviceId,
      SETTING_KEYS.provision,
      SETTING_KEYS.syncEnabled,
    ]
  );
  return {
    ...plan,
    applied: true,
    settings: Object.fromEntries(rows.map((row) => [row.SettingKey, row.SettingValue])),
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    usage();
    return;
  }
  if (options.positional.length > 0) {
    usage();
    throw new Error(`Unexpected argument: ${options.positional[0]}`);
  }

  const pool = getPool();
  try {
    const result = await provisionBranch(pool, {
      branchCode: requireOption(options, 'branch'),
      deviceId: requireOption(options, 'device'),
      ownerIdentity: requireOption(options, 'owner-identity'),
      apply: options.apply === true,
    });
    console.log(JSON.stringify(result, null, 2));
    if (!result.applied) {
      console.log('\nDry run. Re-run with --apply to write the profile.');
      return;
    }
    console.log('\nProfile written. Start GoldenHope once to create and protect the installation identity, then run:');
    console.log('  npm run sync:exchange -- status');
  } finally {
    await pool.end();
  }
}

module.exports = { provisionBranch };

if (require.main === module) {
  main().catch((error) => {
    console.error('Branch provisioning failed:', error.message);
    process.exit(1);
  });
}
