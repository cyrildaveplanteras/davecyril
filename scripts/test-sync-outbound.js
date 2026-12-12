// Tests for outbound package assembly.
//
//   node scripts/test-sync-outbound.js          # static checks only
//   node scripts/test-sync-outbound.js --db     # run the two-installation rehearsal
//
// The --db mode builds a KAT branch package in one disposable database and
// imports it into a separate OWNER database, exercising the full manual
// exchange path: outbox -> signed/encrypted package -> unwrap -> plan -> stage
// -> apply -> acknowledgment. It refuses goldenhope_db unless --force is given.

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const crypto = require('crypto');
const fs = require('fs');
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
  let threw = false;
  try { await fn(); } catch (_) { threw = true; }
  check(name, threw);
}
function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

const outbound = require('../src/js/sync-outbound');
const installation = require('../src/js/sync-installation');
const envelope = require('../src/js/sync-envelope');

console.log('\n[static checks]');
check('the outbound module does not require Electron',
  !read('src/js/sync-outbound.js').includes("require('electron')"));
check('the outbound module never enables sync',
  !/sync\.enabled[^\n]*true/i.test(read('src/js/sync-outbound.js')));
check('the outbound module is not wired into main.js',
  !read('main.js').includes('sync-outbound'));
check('the acknowledgment importer does not require Electron',
  !read('src/js/sync-ack-import.js').includes("require('electron')"));
check('the acknowledgment importer is not wired into main.js',
  !read('main.js').includes('sync-ack-import'));
check('the exchange CLI is not wired into main.js',
  !read('main.js').includes('sync-exchange'));
check('Philippine wall time converts to UTC',
  outbound.philippineWallTimeToIsoUtc('2026-12-11 21:00:00') === '2026-12-11T13:00:00.000Z');
check('an ISO timestamp is preserved', (() => {
  try {
    return outbound.philippineWallTimeToIsoUtc('2026-12-11T13:00:00.000Z')
      === '2026-12-11T13:00:00.000Z';
  } catch (_) { return false; }
})());
const mapped = outbound.outboxRowToPackageEvent({
  event_id: crypto.randomUUID(),
  entity_type: 'member',
  entity_sync_uuid: crypto.randomUUID(),
  entity_legacy_id: 42,
  operation: 'INSERT',
  base_version: null,
  payload: { af_no: 'GH-KAT-00001' },
  origin_branch_id: 2,
  origin_installation_id: crypto.randomUUID(),
  occurred_at: '2026-12-11 21:00:00',
}, { deviceId: 'BRANCH-KAT-01' });
check('the event uses the entity UUID, not the local id', /^[0-9a-f-]{36}$/i.test(mapped.entityId));
check('the event carries the sending device', mapped.sourceDeviceId === 'BRANCH-KAT-01');
check('the event carries UTC occurrence time', mapped.occurredAtUtc === '2026-12-11T13:00:00.000Z');
check('the event carries no dependencies by default', Array.isArray(mapped.dependencies) && mapped.dependencies.length === 0);
check('the event keeps the business payload', mapped.payload.af_no === 'GH-KAT-00001');
check('the key registry exposes JWK conversion',
  typeof require('../src/js/sync-key-registry').jwkFromStoredKey === 'function');

if (!process.argv.includes('--db')) {
  console.log('\n(database checks skipped; pass --db to run them)');
  console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAILURE(S) ===`);
  process.exit(failures === 0 ? 0 : 1);
}

const configuredName = process.env.DB_NAME || 'goldenhope_db';
const testA = process.env.SYNC_OUTBOUND_TEST_DB_A || 'goldenhope_sync_outbound_a_test';
const testB = process.env.SYNC_OUTBOUND_TEST_DB_B || 'goldenhope_sync_outbound_b_test';
for (const name of [testA, testB]) {
  if (name === 'goldenhope_db' && !process.argv.includes('--force')) {
    console.error(`\nRefusing to run against "${name}". Set SYNC_OUTBOUND_TEST_DB_A/B to disposable names, or pass --force.`);
    process.exit(1);
  }
}
check('both test databases differ from the configured database',
  testA !== configuredName && testB !== configuredName && testA !== testB);

const db = require('../src/js/database');
const { applySchema } = require('../src/js/pg-schema');
const { applySyncSchema } = require('../src/js/pg-sync-schema');
const syncWrite = require('../src/js/sync-write');
const dbRegistry = require('../src/js/sync-key-registry-db');
const { planImport } = require('../src/js/sync-import');
const staging = require('../src/js/sync-staging');
const { applyPackage } = require('../src/js/sync-applier');
const acknowledgment = require('../src/js/sync-acknowledgment');
const ackImport = require('../src/js/sync-ack-import');

const MO_UUID = crypto.randomUUID();
const KAT_UUID = crypto.randomUUID();
const BRANCHES = [
  { id: 1, code: 'MO', name: 'Main Office', uuid: MO_UUID },
  { id: 2, code: 'KAT', name: 'Katipunan Branch', uuid: KAT_UUID },
];

const DELETE_ORDER = [
  'sync_conflicts',
  'sync_inbox',
  'sync_packages',
  'sync_outbox',
  'sync_acknowledgments',
  'sync_id_crosswalk',
  'sync_counters',
  'sync_key_registry',
  'commission_transactions',
  'member_renewals',
  'damayan_deductions',
  'hda_deductions',
  'remittance_details',
  'death_cases',
  'remittances',
  'members',
  'personnel',
  'sales_coordinators',
  'barangay_coordinators',
  'branches',
];

async function resetDisposableData(pool) {
  for (const table of DELETE_ORDER) await pool.execute(`DELETE FROM ${table}`);
}

async function setSetting(pool, key, value) {
  await pool.execute(
    `INSERT INTO app_settings ("SettingKey","SettingValue") VALUES (?,?)
     ON CONFLICT ("SettingKey") DO UPDATE SET "SettingValue" = EXCLUDED."SettingValue"`,
    [key, value]
  );
}

async function openDatabase(name) {
  process.env.DB_NAME = name;
  db.resetPool();
  await db.ensureDatabase();
  const pool = db.getPool();
  await applySchema(pool);
  await pool.execute("ALTER TABLE members ADD COLUMN IF NOT EXISTS house_no VARCHAR(50) DEFAULT ''");
  await applySyncSchema(pool);
  return pool;
}

async function prepareDatabase(name, installationId, branchId) {
  const pool = await openDatabase(name);
  await resetDisposableData(pool);

  const originInstallation = crypto.randomUUID();
  for (const branch of BRANCHES) {
    await pool.execute(
      `INSERT INTO branches
         ("Id","Code","Name","Address","Status", sync_uuid, record_version,
          origin_branch_id, origin_installation_id, "CreatedAt","UpdatedAt")
       VALUES (?,?,?,'Test Address','Active',?,1,?,?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
      [branch.id, branch.code, branch.name, branch.uuid, branch.id, originInstallation]
    );
  }
  await setSetting(pool, 'installation.id', installationId);
  await setSetting(pool, 'sync.enabled', 'false');
  await setSetting(pool, 'sync.schema.enabled', 'true');
  await setSetting(pool, 'sync.schema_version', '1');
  await setSetting(pool, 'sync.installation.branch_id', String(branchId));
  return pool;
}

(async () => {
  console.log(`\n[databases: ${testA} -> ${testB}]`);

  const identityA = installation.createInstallationIdentity({
    role: 'BRANCH',
    branchId: 2,
    branchCode: 'KAT',
    deviceId: 'BRANCH-KAT-01',
  });
  const identityB = installation.createInstallationIdentity({
    role: 'OWNER',
    branchId: 1,
    branchCode: 'MO',
    deviceId: 'OWNER-MO-01',
  });

  let poolA = null;
  let poolB = null;
  try {
    poolA = await prepareDatabase(testA, identityA.installationId, 2);
    await setSetting(poolA, 'sync.installation.role', 'BRANCH');
    await setSetting(poolA, 'sync.installation.branch_code', 'KAT');
    await setSetting(poolA, 'sync.installation.device_id', identityA.deviceId);

    console.log('\n[branch outbox]');
    const afNo = 'GH-KAT-00001';
    let memberUuid;
    const conn = await poolA.getConnection();
    try {
      await conn.beginTransaction();
      const [result] = await conn.execute(
        `INSERT INTO members (af_no, registration_date, full_name, branch_id, member_status)
         VALUES (?, '2026-12-01', 'Katipunan Rehearsal Member', 2, 'Active')`,
        [afNo]
      );
      const recorded = await syncWrite.recordEntityWrite(conn, {
        entityType: 'member',
        localId: Number(result.insertId),
        operation: 'INSERT',
        actorUserId: 1,
      });
      memberUuid = recorded.syncUuid;
      await conn.commit();
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
    check('the branch member gets a sync UUID', /^[0-9a-f-]{36}$/i.test(memberUuid));
    const [outboxBefore] = await poolA.execute(
      'SELECT status FROM sync_outbox WHERE entity_sync_uuid = ?',
      [memberUuid]
    );
    check('the branch outbox row starts PENDING', outboxBefore[0].status === 'PENDING');

    console.log('\n[package creation]');
    await rejects('unknown outbound options are rejected', () => outbound.createOutboundPackage(poolA, {
      identity: identityA,
      recipient: {},
      extra: true,
    }));
    const recipient = outbound.recipientFromPublicIdentity(
      installation.exportPublicIdentity(identityB)
    );
    let failedWriteAttempts = 0;
    await rejects('a failed envelope write leaves the outbox pending',
      () => outbound.createOutboundPackage(poolA, {
        identity: identityA,
        recipient,
        limit: 10,
        writeEnvelope: () => {
          failedWriteAttempts++;
          throw new Error('simulated disk failure');
        },
      }));
    check('the failed write was attempted once', failedWriteAttempts === 1);
    const [afterFailedWrite] = await poolA.execute(
      'SELECT status FROM sync_outbox WHERE entity_sync_uuid = ?',
      [memberUuid]
    );
    check('the outbox row stays PENDING after a failed write',
      afterFailedWrite[0].status === 'PENDING');
    const [packagesAfterFailure] = await poolA.execute(
      'SELECT COUNT(*) AS cnt FROM sync_packages'
    );
    check('no package row remains after a failed write',
      Number(packagesAfterFailure[0].cnt) === 0);

    let writtenEnvelope = null;
    const built = await outbound.createOutboundPackage(poolA, {
      identity: identityA,
      recipient,
      limit: 10,
      now: '2026-12-12T01:00:00.000Z',
      writeEnvelope: ({ envelope }) => {
        writtenEnvelope = Buffer.from(envelope);
      },
    });
    check('the envelope is written inside the transaction',
      writtenEnvelope != null && writtenEnvelope.equals(built.envelope));
    check('a package is created', built.ok === true && /^[0-9a-f-]{36}$/i.test(built.packageId));
    check('the package carries the single pending event', built.eventCount === 1);
    check('the envelope is a ghsync container',
      Buffer.isBuffer(built.envelope) && built.envelope.subarray(0, 6).toString('utf8') === 'GHSYNC');
    check('the manifest targets the owner installation',
      built.manifest.intendedRecipient.installationId === identityB.installationId &&
      built.manifest.intendedRecipient.branchId === 1);
    check('the manifest names the branch sender',
      built.manifest.sourceBranchId === 2 &&
      built.manifest.sourceDeviceId === 'BRANCH-KAT-01');
    check('the manifest is signed by the branch signing key',
      built.manifest.keyId === identityA.keys.signing.keyId);
    check('the package digest is returned',
      /^[0-9a-f]{64}$/.test(built.fileSha256));
    const [outboxPacked] = await poolA.execute(
      'SELECT status, package_id, attempts FROM sync_outbox WHERE entity_sync_uuid = ?',
      [memberUuid]
    );
    check('the outbox row is marked PACKAGED and linked',
      outboxPacked[0].status === 'PACKAGED' &&
      outboxPacked[0].package_id === built.packageId &&
      Number(outboxPacked[0].attempts) === 1);
    const [packageRow] = await poolA.execute(
      'SELECT direction, status, from_installation_id, to_installation_id, record_count FROM sync_packages WHERE package_id = ?',
      [built.packageId]
    );
    check('the outbound package row is CREATED',
      packageRow[0].direction === 'OUTBOUND' && packageRow[0].status === 'CREATED');
    check('the outbound package records sender and recipient',
      String(packageRow[0].from_installation_id).toLowerCase() === identityA.installationId &&
      String(packageRow[0].to_installation_id).toLowerCase() === identityB.installationId &&
      Number(packageRow[0].record_count) === 1);

    const empty = await outbound.createOutboundPackage(poolA, {
      identity: identityA,
      recipient,
    });
    check('a second export finds no pending events',
      empty.ok === false && empty.reason === 'NO_PENDING_EVENTS');

    console.log('\n[package sent]');
    const sent = await outbound.markPackageSent(poolA, {
      packageId: built.packageId,
      fileName: 'kat-20261212-0001.ghsync',
      envelope: built.envelope,
      now: '2026-12-12T01:05:00.000Z',
    });
    check('the package is marked SENT', sent.status === 'SENT' && sent.packageId === built.packageId);
    const [outboxSent] = await poolA.execute(
      'SELECT status FROM sync_outbox WHERE entity_sync_uuid = ?',
      [memberUuid]
    );
    check('the outbox row follows the package to SENT', outboxSent[0].status === 'SENT');
    await rejects('a different file cannot reuse the package id', () => outbound.markPackageSent(poolA, {
      packageId: built.packageId,
      envelope: Buffer.from('different envelope'),
    }));

    const envelopeCopy = Buffer.from(built.envelope);
    const publicIdentityA = installation.exportPublicIdentity(identityA);
    const packageId = built.packageId;
    const packageSha = built.fileSha256;

    console.log('\n[owner import]');
    db.resetPool();
    poolA = null;
    poolB = await prepareDatabase(testB, identityB.installationId, 1);
    await setSetting(poolB, 'sync.installation.role', 'OWNER');
    await setSetting(poolB, 'sync.installation.branch_code', 'MO');
    await setSetting(poolB, 'sync.installation.device_id', identityB.deviceId);

    const registration = await dbRegistry.registerPublicKeys(poolB, {
      entries: installation.publicRegistryEntries(identityA),
    });
    check('the owner registers the branch public keys',
      registration.inserted.length === 2);
    const registry = await dbRegistry.loadRegistry(poolB, { status: 'ACTIVE' });

    const unwrapped = envelope.unwrapInnerPackage(envelopeCopy, {
      recipientPrivateKey: identityB.keys.encryption.privateKey,
    });
    check('the owner can unwrap its package',
      unwrapped.manifest.packageId === packageId);
    check('the envelope sender matches the manifest key id',
      unwrapped.header.sender.keyId === publicIdentityA.keys.find((key) => key.purpose === 'SIGNING').keyId);
    check('the unwrapped package carries one event', unwrapped.events.length === 1);
    await rejects('another installation cannot unwrap the package', () => envelope.unwrapInnerPackage(envelopeCopy, {
      recipientPrivateKey: identityA.keys.encryption.privateKey,
    }));

    const plan = planImport({
      header: unwrapped.header,
      manifest: unwrapped.manifest,
      events: unwrapped.events,
      registry,
      receiver: {
        role: 'OWNER',
        installationId: identityB.installationId,
        branchId: 1,
      },
    });
    check('the import planner accepts the package', plan.ok === true, plan);
    check('the planner resolves the trusted branch sender',
      plan.sender.installationId === identityA.installationId &&
      plan.sender.branchId === 2 &&
      plan.sender.deviceId === 'BRANCH-KAT-01');

    const staged = await staging.stageInboundPackage(poolB, {
      manifest: unwrapped.manifest,
      plan,
      receiver: { installationId: identityB.installationId, branchId: 1 },
      file: { fileName: 'kat-20261212-0001.ghsync', fileSha256: packageSha },
      now: '2026-12-12T01:11:00.000Z',
    });
    check('the package is staged for review', staged.ok === true && staged.received === 1);

    const applied = await applyPackage(poolB, {
      packageId,
      ownerBranchId: 1,
      now: '2026-12-12 09:12:00',
    });
    check('the package applies exactly one event',
      applied.packageStatus === 'IMPORTED' && applied.applied === 1, applied);
    const [importedMember] = await poolB.execute(
      'SELECT af_no, full_name, branch_id, member_status, origin_installation_id FROM members WHERE sync_uuid = ?',
      [memberUuid]
    );
    check('the member is recreated on the owner', importedMember.length === 1);
    check('the member keeps its AF number and branch',
      importedMember[0].af_no === afNo && Number(importedMember[0].branch_id) === 2);
    check('the member attributes its origin to the branch installation',
      String(importedMember[0].origin_installation_id).toLowerCase() === identityA.installationId);
    check('the owner applier writes no outbox row',
      (await poolB.execute('SELECT COUNT(*) AS cnt FROM sync_outbox'))[0][0].cnt === 0);

    const ack = await acknowledgment.acknowledgePackage(poolB, {
      packageId,
      receivingInstallationId: identityB.installationId,
      receivingBranchId: 1,
    });
    check('the owner acknowledges the package', ack.ok === true && ack.status === 'APPLIED');
    check('the acknowledgment names the imported event',
      ack.acknowledgment.originalPackageId === packageId &&
      ack.acknowledgment.results.length === 1 &&
      ack.acknowledgment.results[0].status === 'IMPORTED');
    const [ackedPackage] = await poolB.execute(
      'SELECT status, ack_event_id FROM sync_packages WHERE package_id = ?',
      [packageId]
    );
    check('the inbound package becomes ACKED',
      ackedPackage[0].status === 'ACKED' &&
      ackedPackage[0].ack_event_id === ack.acknowledgment.acknowledgmentId);

    console.log('\n[acknowledgment return]');
    const ackRecipient = outbound.recipientFromPublicIdentity(
      installation.exportPublicIdentity(identityA)
    );
    let writtenAckEnvelope = null;
    const ackBuilt = await outbound.createAcknowledgmentPackage(poolB, {
      identity: identityB,
      recipient: ackRecipient,
      acknowledgment: ack.acknowledgment,
      writeEnvelope: ({ envelope }) => {
        writtenAckEnvelope = Buffer.from(envelope);
      },
    });
    check('the acknowledgment envelope is written before commit',
      writtenAckEnvelope != null && writtenAckEnvelope.equals(ackBuilt.envelope));
    check('the acknowledgment is packaged for return',
      ackBuilt.packageType === 'ACKNOWLEDGMENT' && /^[0-9a-f-]{36}$/i.test(ackBuilt.packageId));
    check('the acknowledgment envelope is a ghsync container',
      ackBuilt.envelope.subarray(0, 6).toString('utf8') === 'GHSYNC');
    check('the return package targets the branch installation',
      ackBuilt.manifest.intendedRecipient.installationId === identityA.installationId &&
      ackBuilt.manifest.intendedRecipient.branchId === 2);
    check('the return manifest names the original package',
      ackBuilt.manifest.originalPackageId === packageId &&
      ackBuilt.manifest.acknowledgment.acknowledgmentId === ack.acknowledgment.acknowledgmentId);
    const [ackPackageRow] = await poolB.execute(
      `SELECT direction, status, record_count, ack_event_id, to_installation_id, to_branch_id
         FROM sync_packages WHERE package_id = ?`,
      [ackBuilt.packageId]
    );
    check('the return package is recorded as an outbound acknowledgment',
      ackPackageRow[0].direction === 'OUTBOUND' &&
      ackPackageRow[0].status === 'CREATED' &&
      Number(ackPackageRow[0].record_count) === 0 &&
      ackPackageRow[0].ack_event_id === ack.acknowledgment.acknowledgmentId &&
      String(ackPackageRow[0].to_installation_id).toLowerCase() === identityA.installationId &&
      Number(ackPackageRow[0].to_branch_id) === 2);
    await rejects('the same acknowledgment cannot be packaged twice',
      () => outbound.createAcknowledgmentPackage(poolB, {
        identity: identityB,
        recipient: ackRecipient,
        acknowledgment: ack.acknowledgment,
      }));
    const ackSent = await outbound.markPackageSent(poolB, {
      packageId: ackBuilt.packageId,
      fileName: 'owner-ack-20261212-0001.ghsync',
      envelope: ackBuilt.envelope,
    });
    check('the acknowledgment package is marked SENT',
      ackSent.status === 'SENT' && ackSent.packageId === ackBuilt.packageId);

    const ackEnvelope = Buffer.from(ackBuilt.envelope);
    const ackPackageId = ackBuilt.packageId;
    const acknowledgmentId = ack.acknowledgment.acknowledgmentId;

    console.log('\n[branch acknowledgment import]');
    db.resetPool();
    poolB = null;
    poolA = await openDatabase(testA);
    const ownerRegistration = await dbRegistry.registerPublicKeys(poolA, {
      entries: installation.publicRegistryEntries(identityB),
    });
    check('the branch registers the owner public keys',
      ownerRegistration.inserted.length === 2);
    const ownerRegistry = await dbRegistry.loadRegistry(poolA, { status: 'ACTIVE' });

    const ackUnwrapped = envelope.unwrapInnerPackage(ackEnvelope, {
      recipientPrivateKey: identityA.keys.encryption.privateKey,
    });
    check('the branch can unwrap the acknowledgment',
      ackUnwrapped.manifest.packageType === 'ACKNOWLEDGMENT' &&
      ackUnwrapped.acknowledgment.acknowledgmentId === acknowledgmentId);
    check('the acknowledgment package carries no business events',
      ackUnwrapped.events.length === 0);
    await rejects('the owner key cannot unwrap its own return package',
      () => envelope.unwrapInnerPackage(ackEnvelope, {
        recipientPrivateKey: identityB.keys.encryption.privateKey,
      }));

    const ackPlan = planImport({
      header: ackUnwrapped.header,
      manifest: ackUnwrapped.manifest,
      events: ackUnwrapped.events,
      registry: ownerRegistry,
      receiver: {
        role: 'BRANCH',
        installationId: identityA.installationId,
        branchId: 2,
      },
    });
    check('the import planner accepts the acknowledgment', ackPlan.ok === true, ackPlan);
    check('the planner resolves the trusted owner sender',
      ackPlan.sender.installationId === identityB.installationId &&
      ackPlan.sender.branchId === 1 &&
      ackPlan.sender.deviceId === 'OWNER-MO-01');

    const ackStaged = await staging.stageInboundPackage(poolA, {
      manifest: ackUnwrapped.manifest,
      plan: ackPlan,
      receiver: { installationId: identityA.installationId, branchId: 2 },
      file: {
        fileName: 'owner-ack-20261212-0001.ghsync',
        fileSha256: ackBuilt.fileSha256,
      },
    });
    check('the acknowledgment package is staged',
      ackStaged.ok === true && ackStaged.received === 0);

    const importedAck = await ackImport.importAcknowledgment(poolA, {
      manifest: ackUnwrapped.manifest,
      acknowledgment: ackUnwrapped.acknowledgment,
      receiver: { installationId: identityA.installationId, branchId: 2 },
    });
    check('the acknowledgment closes the original package',
      importedAck.ok === true &&
      importedAck.packageId === packageId &&
      importedAck.alreadyImported === false &&
      importedAck.status === 'APPLIED' &&
      importedAck.counts.applied === 1, importedAck);
    const [originalRow] = await poolA.execute(
      'SELECT status, ack_event_id FROM sync_packages WHERE package_id = ?',
      [packageId]
    );
    check('the branch outbound package becomes ACKED',
      originalRow[0].status === 'ACKED' &&
      originalRow[0].ack_event_id === acknowledgmentId);
    const [outboxAcked] = await poolA.execute(
      'SELECT status FROM sync_outbox WHERE entity_sync_uuid = ?',
      [memberUuid]
    );
    check('the branch outbox row becomes ACKED', outboxAcked[0].status === 'ACKED');
    const [ackSummary] = await poolA.execute(
      `SELECT package_id, installation_id, status, applied_count
         FROM sync_acknowledgments WHERE ack_id = ?`,
      [acknowledgmentId]
    );
    check('the branch stores the acknowledgment summary',
      ackSummary.length === 1 &&
      String(ackSummary[0].package_id).toLowerCase() === packageId &&
      String(ackSummary[0].installation_id).toLowerCase() === identityB.installationId &&
      ackSummary[0].status === 'APPLIED' &&
      Number(ackSummary[0].applied_count) === 1);
    const [ackInboundRow] = await poolA.execute(
      'SELECT status FROM sync_packages WHERE package_id = ?',
      [ackPackageId]
    );
    check('the inbound acknowledgment package becomes IMPORTED',
      ackInboundRow[0].status === 'IMPORTED');

    const repeatedAck = await ackImport.importAcknowledgment(poolA, {
      manifest: ackUnwrapped.manifest,
      acknowledgment: ackUnwrapped.acknowledgment,
      receiver: { installationId: identityA.installationId, branchId: 2 },
    });
    check('re-importing the same acknowledgment is idempotent',
      repeatedAck.alreadyImported === true && repeatedAck.acknowledgmentId === acknowledgmentId);
    await rejects('a swapped acknowledgment document is rejected',
      () => ackImport.importAcknowledgment(poolA, {
        manifest: ackUnwrapped.manifest,
        acknowledgment: {
          ...ackUnwrapped.acknowledgment,
          acknowledgmentId: crypto.randomUUID(),
        },
        receiver: { installationId: identityA.installationId, branchId: 2 },
      }));
    await rejects('an acknowledgment addressed to another branch is rejected',
      () => ackImport.importAcknowledgment(poolA, {
        manifest: ackUnwrapped.manifest,
        acknowledgment: ackUnwrapped.acknowledgment,
        receiver: { installationId: identityA.installationId, branchId: 1 },
      }));
  } finally {
    try {
      if (poolA) await resetDisposableData(poolA);
      if (poolB) await resetDisposableData(poolB);
    } catch (_) { /* best effort */ }
    try { db.resetPool(); } catch (_) { /* ignore */ }
  }

  console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAILURE(S) ===`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((error) => {
  console.error('\nTest crashed:', error);
  process.exit(1);
});
