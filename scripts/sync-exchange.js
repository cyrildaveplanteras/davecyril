// Manual synchronization exchange for the GoldenHope pilot.
//
//   npm run sync:exchange -- status
//   npm run sync:exchange -- export --recipient <public-identity.json> --out <dir>
//   npm run sync:exchange -- ack --package-id <uuid> --recipient <public-identity.json> --out <dir>
//   npm run sync:exchange -- import <file.ghsync> [--apply]
//   npm run sync:exchange -- fingerprint [--identity <public-identity.json>]
//
// This is the operator tool for the manual file-exchange rehearsal. It runs
// under Electron so the installation identity can be read from safeStorage (or
// from GOLDENHOPE_SYNC_PASSPHRASE when the passphrase fallback was used).
//
// Safety rules:
//   - sync.enabled must still be false; this tool is for the gated pilot;
//   - import only plans by default; database writes require --apply;
//   - a business package is applied but never acknowledged automatically;
//   - private keys are never printed or written outside the identity file;
//   - returned envelope files are written with owner-only permissions.
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const { app, safeStorage } = require('electron');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

app.setName('goldenhope-app');
app.setPath('userData', path.join(app.getPath('appData'), 'goldenhope-app'));

const { getPool } = require('../src/js/database');
const { getSyncSchemaStatus } = require('../src/js/pg-sync-schema');
const installation = require('../src/js/sync-installation');
const dbRegistry = require('../src/js/sync-key-registry-db');
const envelope = require('../src/js/sync-envelope');
const outbound = require('../src/js/sync-outbound');
const { planImport } = require('../src/js/sync-import');
const staging = require('../src/js/sync-staging');
const { applyPackage } = require('../src/js/sync-applier');
const acknowledgment = require('../src/js/sync-acknowledgment');
const ackImport = require('../src/js/sync-ack-import');

function usage() {
  console.log(`GoldenHope manual sync exchange

  status
      Show schema state, outbox counts, and recent packages.

  export --recipient <file> [--out <dir>] [--limit <n>]
      Package PENDING outbox rows for the recipient public identity.
      The recipient encryption key must already be registered locally.
      Writes one .ghsync file and marks the package SENT.

  ack --package-id <uuid> --recipient <file> [--out <dir>]
      Build and write the return acknowledgment package for an inbound
      package that has already been applied and acknowledged. The recipient
      encryption key must already be registered locally.

  identity [--out <dir>]
      Write this installation's public identity bundle (public keys only).
      Share it out of band so the other installation can trust this one.

  fingerprint [--identity <file>]
      Print a short human-checkable fingerprint plus the installation,
      branch, device, both key ids, and both public keys. Without --identity
      it fingerprints this installation's local identity; with --identity it
      fingerprints the supplied public identity bundle. Compare the
      fingerprint and key ids over a second channel and record them in the
      pilot log before running "register".

  register --identity <file>
      Trust the public keys in another installation's public identity
      bundle. Safe to run more than once; conflicting keys are rejected.

  import <file.ghsync> [--apply]
      Unwrap and plan an inbound package. Without --apply nothing is
      written. With --apply the package is staged and then applied
      (business package) or imported (acknowledgment package).

The recipient file is the public identity JSON shared by the other
installation. It contains public keys only.`);
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = { positional: [] };
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    if (!arg.startsWith('--')) {
      options.positional.push(arg);
      continue;
    }
    const key = arg.slice(2);
    if (['apply', 'help'].includes(key)) {
      options[key] = true;
      continue;
    }
    const value = rest[index + 1];
    if (value == null || value.startsWith('--')) {
      throw new Error(`--${key} requires a value.`);
    }
    options[key] = value;
    index++;
  }
  return { command, options };
}

function requireOption(options, name) {
  const value = options[name];
  if (value == null || String(value).trim() === '') {
    throw new Error(`--${name} is required.`);
  }
  return String(value);
}

function loadIdentity() {
  const identityFile = installation.identityPath(app.getPath('userData'));
  if (!fs.existsSync(identityFile)) {
    throw new Error(
      'No installation identity was found. Provision it before exchanging packages.'
    );
  }
  return installation.loadInstallationIdentity(identityFile, {
    safeStorage,
    passphrase: process.env.GOLDENHOPE_SYNC_PASSPHRASE || undefined,
  }).identity;
}

function timestampSlug(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    '-',
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds()),
  ].join('');
}

function resolveDirectory(value) {
  const directory = value == null
    ? path.join(app.getPath('documents'), 'GoldenHopeSync', 'outbound')
    : path.resolve(value);
  fs.mkdirSync(directory, { recursive: true });
  return directory;
}

function writeEnvelope(directory, fileName, buffer) {
  const filePath = path.join(directory, fileName);
  fs.writeFileSync(filePath, buffer, { mode: 0o600 });
  return filePath;
}

async function readSettings(pool) {
  const [rows] = await pool.execute(
    `SELECT "SettingKey", "SettingValue" FROM app_settings
      WHERE "SettingKey" LIKE 'sync.%' OR "SettingKey" = 'installation.id'
      ORDER BY "SettingKey"`
  );
  return Object.fromEntries(rows.map((row) => [row.SettingKey, row.SettingValue]));
}

function assertManualMode(settings) {
  if (String(settings['sync.enabled']).toLowerCase() === 'true') {
    throw new Error(
      'sync.enabled is true. This manual exchange tool only runs while business sync is disabled.'
    );
  }
}

async function loadInputs(pool) {
  const settings = await readSettings(pool);
  assertManualMode(settings);
  const status = await getSyncSchemaStatus(pool);
  if (!status.ok) {
    throw new Error('The sync schema is incomplete. Run "npm run sync:migrate -- --apply" first.');
  }
  const identity = loadIdentity();
  if (String(identity.installationId).toLowerCase() !== String(status.settings['installation.id']).toLowerCase()) {
    throw new Error(
      'The installation identity does not belong to this database (installation.id mismatch).'
    );
  }
  return { settings, status, identity, description: installation.describeInstallation(identity) };
}

async function commandStatus(pool) {
  const { settings, identity, description } = await loadInputs(pool);
  const [outbox] = await pool.execute(
    'SELECT status, COUNT(*) AS cnt FROM sync_outbox GROUP BY status ORDER BY status'
  );
  const [packages] = await pool.execute(
    'SELECT status, COUNT(*) AS cnt FROM sync_packages GROUP BY status ORDER BY status'
  );
  const [recent] = await pool.execute(
    `SELECT package_id, direction, status, record_count, created_at
       FROM sync_packages ORDER BY created_at DESC, package_id LIMIT 10`
  );
  console.log(JSON.stringify({
    database: process.env.DB_NAME || 'goldenhope_db',
    installation: description,
    identityFile: installation.identityPath(app.getPath('userData')),
    syncEnabled: settings['sync.enabled'] === 'true',
    schemaEnabled: settings['sync.schema.enabled'] === 'true',
    schemaVersion: settings['sync.schema_version'],
    outbox: Object.fromEntries(outbox.map((row) => [row.status, Number(row.cnt)])),
    packages: Object.fromEntries(packages.map((row) => [row.status, Number(row.cnt)])),
    recentPackages: recent,
  }, null, 2));
}

async function commandExport(pool, options) {
  const recipientPath = path.resolve(requireOption(options, 'recipient'));
  const recipientInput = JSON.parse(fs.readFileSync(recipientPath, 'utf8'));
  const { identity, description } = await loadInputs(pool);
  const recipient = outbound.recipientFromPublicIdentity(recipientInput);
  const limit = options.limit == null ? undefined : Number(options.limit);
  if (limit != null && (!Number.isInteger(limit) || limit < 1)) {
    throw new Error('--limit must be a positive integer.');
  }

  const directory = resolveDirectory(options.out);
  let fileName = null;
  let filePath = null;
  const built = await outbound.createOutboundPackage(pool, {
    identity,
    recipient,
    limit,
    writeEnvelope: async ({ packageId, envelope }) => {
      fileName = `${description.branchCode}-${timestampSlug()}-${packageId.slice(0, 8)}.ghsync`;
      filePath = writeEnvelope(directory, fileName, envelope);
    },
  });
  if (!built.ok) {
    console.log(JSON.stringify(built, null, 2));
    return;
  }

  const sent = await outbound.markPackageSent(pool, {
    packageId: built.packageId,
    fileName,
    envelope: built.envelope,
  });
  console.log(JSON.stringify({
    packageId: built.packageId,
    packageType: built.packageType,
    eventCount: built.eventCount,
    recipient: {
      installationId: recipient.installationId,
      branchId: recipient.branchId,
      deviceId: recipient.deviceId,
    },
    file: filePath,
    fileSha256: sent.fileSha256,
    status: sent.status,
  }, null, 2));
}

async function commandAck(pool, options) {
  const packageId = requireOption(options, 'package-id');
  const recipientPath = path.resolve(requireOption(options, 'recipient'));
  const recipientInput = JSON.parse(fs.readFileSync(recipientPath, 'utf8'));
  const { identity, description } = await loadInputs(pool);

  const ack = await acknowledgment.acknowledgePackage(pool, {
    packageId,
    receivingInstallationId: identity.installationId,
    receivingBranchId: identity.branchId,
  });
  const directory = resolveDirectory(options.out);
  let fileName = null;
  let filePath = null;
  const built = await outbound.createAcknowledgmentPackage(pool, {
    identity,
    recipient: outbound.recipientFromPublicIdentity(recipientInput),
    acknowledgment: ack.acknowledgment,
    writeEnvelope: async ({ packageId: acknowledgmentPackageId, envelope }) => {
      fileName = `${description.branchCode}-ack-${timestampSlug()}-${acknowledgmentPackageId.slice(0, 8)}.ghsync`;
      filePath = writeEnvelope(directory, fileName, envelope);
    },
  });
  const sent = await outbound.markPackageSent(pool, {
    packageId: built.packageId,
    fileName,
    envelope: built.envelope,
  });
  console.log(JSON.stringify({
    acknowledgmentPackageId: built.packageId,
    originalPackageId: ack.packageId,
    acknowledgmentId: ack.acknowledgment.acknowledgmentId,
    resultStatus: ack.status,
    counts: ack.counts,
    file: filePath,
    fileSha256: sent.fileSha256,
    status: sent.status,
  }, null, 2));
}

async function commandIdentity(pool, options) {
  const { identity, description } = await loadInputs(pool);
  const bundle = installation.exportPublicIdentity(identity);
  const directory = options.out == null
    ? path.join(app.getPath('documents'), 'GoldenHopeSync')
    : path.resolve(options.out);
  fs.mkdirSync(directory, { recursive: true });
  const fileName = `${description.branchCode}-public-identity.json`;
  const filePath = path.join(directory, fileName);
  fs.writeFileSync(filePath, `${JSON.stringify(bundle, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  console.log(JSON.stringify({
    installation: description,
    file: filePath,
    keys: bundle.keys.map((key) => ({
      keyId: key.keyId,
      purpose: key.purpose,
      algorithm: key.algorithm,
    })),
  }, null, 2));
}

async function commandFingerprint(options) {
  let bundle;
  let source;
  if (options.identity != null) {
    const resolved = path.resolve(requireOption(options, 'identity'));
    const raw = fs.readFileSync(resolved, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(`Public identity file is not valid JSON: ${error.message}`);
    }
    bundle = parsed;
    source = resolved;
  } else {
    const identity = loadIdentity();
    bundle = installation.exportPublicIdentity(identity);
    source = installation.identityPath(app.getPath('userData'));
  }
  const fingerprint = installation.fingerprintPublicIdentity(bundle);
  console.log(JSON.stringify({
    source,
    installationId: fingerprint.installation.installationId,
    role: fingerprint.installation.role,
    branchId: fingerprint.installation.branchId,
    branchCode: fingerprint.installation.branchCode,
    deviceId: fingerprint.installation.deviceId,
    createdAtUtc: fingerprint.installation.createdAtUtc,
    keys: fingerprint.keys,
    fingerprint: {
      algorithm: fingerprint.algorithm,
      scope: fingerprint.scope,
      display: fingerprint.display,
      digest: fingerprint.digest,
    },
  }, null, 2));
}

async function commandRegister(pool, options) {
  const identityPath = path.resolve(requireOption(options, 'identity'));
  const input = JSON.parse(fs.readFileSync(identityPath, 'utf8'));
  const { identity, description } = await loadInputs(pool);
  const imported = installation.importPublicIdentity(input);
  if (imported.installation.installationId === description.installationId) {
    const supplied = imported.entries.map((entry) => entry.keyId).sort().join(',');
    const local = [identity.keys.signing.keyId, identity.keys.encryption.keyId].sort().join(',');
    if (supplied !== local) {
      throw new Error(
        'The bundle uses this installation id but contains different keys. Refusing to register it.'
      );
    }
  }

  const [admins] = await pool.execute(
    'SELECT "Id" FROM users WHERE "Role" = ? AND "IsActive" = ? ORDER BY "Id" ASC LIMIT 1',
    ['Admin', 1]
  );
  const result = await dbRegistry.registerPublicKeys(pool, {
    entries: imported.entries,
    registeredBy: admins.length > 0 ? Number(admins[0].Id) : undefined,
  });
  console.log(JSON.stringify({
    peer: imported.installation,
    ownInstallationId: description.installationId,
    inserted: result.inserted,
    existing: result.existing,
  }, null, 2));
}

async function commandImport(pool, options) {  const filePath = options.positional[0];
  if (!filePath) throw new Error('An envelope file path is required.');
  const resolved = path.resolve(filePath);
  const buffer = fs.readFileSync(resolved);
  const { identity, description } = await loadInputs(pool);

  const unwrapped = envelope.unwrapInnerPackage(buffer, {
    recipientPrivateKey: identity.keys.encryption.privateKey,
  });
  const registry = await dbRegistry.loadRegistry(pool, { status: 'ACTIVE' });
  const receiver = {
    role: description.role,
    installationId: description.installationId,
    branchId: description.branchId,
  };
  const plan = planImport({
    header: unwrapped.header,
    manifest: unwrapped.manifest,
    events: unwrapped.events,
    registry,
    receiver,
  });
  if (!plan.ok) {
    console.log(JSON.stringify({ applied: false, plan }, null, 2));
    throw new Error(`Import plan rejected the package: ${plan.reason}`);
  }

  const summary = {
    file: resolved,
    fileSha256: crypto.createHash('sha256').update(buffer).digest('hex'),
    packageId: unwrapped.manifest.packageId,
    packageType: unwrapped.manifest.packageType,
    eventCount: unwrapped.events.length,
    sourceBranchId: plan.sender.branchId,
    sourceInstallationId: plan.sender.installationId,
    applied: false,
  };
  if (!options.apply) {
    console.log(JSON.stringify({ ...summary, dryRun: true, orderedEventIds: plan.orderedEvents.map((event) => event.eventId) }, null, 2));
    return;
  }

  const staged = await staging.stageInboundPackage(pool, {
    manifest: unwrapped.manifest,
    plan,
    receiver: {
      installationId: description.installationId,
      branchId: description.branchId,
    },
    file: { fileName: path.basename(resolved), fileSha256: summary.fileSha256 },
  });

  let result;
  if (unwrapped.manifest.packageType === 'ACKNOWLEDGMENT') {
    result = await ackImport.importAcknowledgment(pool, {
      manifest: unwrapped.manifest,
      acknowledgment: unwrapped.acknowledgment,
      receiver: {
        installationId: description.installationId,
        branchId: description.branchId,
      },
    });
    console.log(JSON.stringify({
      ...summary,
      applied: true,
      staged,
      acknowledgment: result,
    }, null, 2));
    return;
  }

  const [ownerRows] = await pool.execute(
    'SELECT "Id" FROM branches WHERE "Code" = ? ORDER BY "Id" ASC LIMIT 1',
    ['MO']
  );
  if (ownerRows.length === 0) throw new Error('The Main Office branch (MO) was not found.');
  const applied = await applyPackage(pool, {
    packageId: unwrapped.manifest.packageId,
    ownerBranchId: Number(ownerRows[0].Id),
  });
  console.log(JSON.stringify({
    ...summary,
    applied: true,
    staged,
    result: applied,
  }, null, 2));
}

async function main() {
  const { command, options } = parseArgs(process.argv.slice(2));
  if (!command || command === 'help' || options.help) {
    usage();
    return;
  }
  if (!['status', 'export', 'ack', 'identity', 'fingerprint', 'register', 'import'].includes(command)) {
    usage();
    throw new Error(`Unknown command: ${command}`);
  }
  if (command === 'fingerprint') return await commandFingerprint(options);
  const pool = getPool();
  try {
    if (command === 'status') return await commandStatus(pool);
    if (command === 'export') return await commandExport(pool, options);
    if (command === 'ack') return await commandAck(pool, options);
    if (command === 'identity') return await commandIdentity(pool, options);
    if (command === 'register') return await commandRegister(pool, options);
    return await commandImport(pool, options);
  } finally {
    try { await pool.end(); } catch (_) { /* ignore */ }
  }
}

app.whenReady().then(async () => {
  let code = 0;
  try {
    await main();
  } catch (error) {
    code = 1;
    console.error(`ERROR: ${error.message}`);
    if (process.env.GOLDENHOPE_SYNC_DEBUG === 'true' && error.stack) {
      console.error(error.stack);
    }
  } finally {
    app.exit(code);
  }
}).catch((error) => {
  console.error(`ERROR: ${error.message}`);
  app.exit(1);
});
