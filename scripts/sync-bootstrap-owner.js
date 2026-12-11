// Provision the owner installation's sync identity.
//
//   npm run sync:bootstrap-owner
//
// This is a one-time, owner-machine command. It:
//   1. loads or creates the per-installation Ed25519/X25519 identity;
//   2. protects the private keys with Electron safeStorage (passphrase fallback);
//   3. writes an owner public-identity bundle that can be given to branches;
//   4. registers the owner public keys in sync_key_registry;
//   5. verifies that the owner signing key is trusted.
//
// It never prints or exports private keys. The public bundle is safe to share.
// The database schema must already be applied (npm run sync:migrate -- --apply)
// and sync.enabled must remain false.
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const { app, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');

// Match the packaged application's userData directory even when this script is
// launched directly with Electron.
app.setName('goldenhope-app');
app.setPath('userData', path.join(app.getPath('appData'), 'goldenhope-app'));

const { getPool } = require('../src/js/database');
const { getSyncSchemaStatus } = require('../src/js/pg-sync-schema');
const installation = require('../src/js/sync-installation');
const dbRegistry = require('../src/js/sync-key-registry-db');
const { evaluateSenderTrust } = require('../src/js/sync-key-registry');

const OWNER = {
  role: 'OWNER',
  branchId: 1,
  branchCode: 'MO',
  deviceId: 'OWNER-MO-01',
};

async function main() {
  const dbName = process.env.DB_NAME || 'goldenhope_db';
  const pool = getPool();
  try {
    console.log(`=== GoldenHope owner sync bootstrap (${dbName}) ===`);
    const status = await getSyncSchemaStatus(pool);
    if (!status.ok) {
      throw new Error('Sync schema is incomplete. Run "npm run sync:migrate -- --apply" first.');
    }
    const installationId = status.settings['installation.id'];
    if (!installationId) {
      throw new Error('app_settings["installation.id"] is missing.');
    }

    const [branches] = await pool.execute(
      'SELECT "Id", "Code", "Name" FROM branches WHERE "Id" = ?',
      [OWNER.branchId]
    );
    if (branches.length === 0 || branches[0].Code !== OWNER.branchCode) {
      throw new Error(
        `Owner branch ${OWNER.branchCode} (Id=${OWNER.branchId}) is missing. Run "npm run sync:branches -- --apply" first.`
      );
    }

    const [admins] = await pool.execute(
      'SELECT "Id", "Username" FROM users WHERE "Role" = ? AND "IsActive" = ? ORDER BY "Id" ASC LIMIT 1',
      ['Admin', 1]
    );
    if (admins.length === 0) {
      throw new Error('No active Admin user was found to record key registration.');
    }
    const adminId = admins[0].Id;

    const identityFile = installation.identityPath(app.getPath('userData'));
    const passphrase = process.env.GOLDENHOPE_SYNC_PASSPHRASE || undefined;
    const existed = fs.existsSync(identityFile);

    let identity;
    let protection;
    if (existed) {
      const loaded = installation.loadInstallationIdentity(identityFile, {
        safeStorage,
        passphrase,
      });
      identity = loaded.identity;
      protection = loaded.protection;
      const mismatches = [];
      if (identity.role !== OWNER.role) mismatches.push('role');
      if (identity.branchId !== OWNER.branchId) mismatches.push('branchId');
      if (identity.branchCode !== OWNER.branchCode) mismatches.push('branchCode');
      if (identity.deviceId !== OWNER.deviceId) mismatches.push('deviceId');
      if (mismatches.length > 0) {
        throw new Error(
          `Existing installation identity does not match the owner profile (${mismatches.join(', ')}). `
          + 'Refusing to overwrite it.'
        );
      }
    } else {
      const created = installation.ensureInstallationIdentity(identityFile, {
        safeStorage,
        passphrase,
        installationId,
        ...OWNER,
      });
      identity = created.identity;
      protection = created.protection;
    }

    if (identity.installationId !== installationId) {
      throw new Error(
        'Installation identity id does not match app_settings["installation.id"]. '
        + 'This usually means the identity file belongs to a different database.'
      );
    }

    const publicBundle = installation.exportPublicIdentity(identity);
    const publicDir = path.join(app.getPath('documents'), 'GoldenHopeSync');
    fs.mkdirSync(publicDir, { recursive: true });
    const publicPath = path.join(publicDir, 'owner-public-identity.json');
    fs.writeFileSync(publicPath, `${JSON.stringify(publicBundle, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });

    const registration = await dbRegistry.registerPublicKeys(pool, {
      entries: installation.publicRegistryEntries(identity),
      registeredBy: adminId,
    });

    const active = await dbRegistry.loadRegistry(pool, {
      installationId,
      status: 'ACTIVE',
    });
    const trust = evaluateSenderTrust(
      {
        sender: {
          keyId: identity.keys.signing.keyId,
          publicKey: identity.keys.signing.publicKey,
        },
      },
      active,
      { now: new Date() }
    );
    if (!trust.trusted) {
      throw new Error(`Registered owner signing key is not trusted: ${trust.reason}.`);
    }

    console.log('');
    console.log(`identity file:       ${identityFile}${existed ? ' (existing)' : ' (created)'}`);
    console.log(`protection:          ${protection}`);
    console.log(`installation id:     ${identity.installationId}`);
    console.log(`role / branch:       ${identity.role} / ${identity.branchCode} (Id=${identity.branchId})`);
    console.log(`device id:           ${identity.deviceId}`);
    console.log(`signing key id:      ${identity.keys.signing.keyId}`);
    console.log(`encryption key id:   ${identity.keys.encryption.keyId}`);
    console.log(`registry inserted:   ${registration.inserted.length}`);
    console.log(`registry existing:   ${registration.existing.length}`);
    console.log(`owner key trusted:   ${trust.trusted}`);
    console.log(`public identity:     ${publicPath}`);
    console.log('');
    console.log('Private keys remain only in the identity file. Share only the public identity bundle.');
    if (protection !== 'safeStorage') {
      console.log('WARNING: the OS credential store was unavailable; the passphrase fallback was used.');
    }
  } finally {
    await pool.end();
  }
}

app.whenReady().then(() => {
  main()
    .then(() => app.exit(0))
    .catch((error) => {
      console.error('Owner bootstrap failed:', error.message);
      app.exit(1);
    });
});
