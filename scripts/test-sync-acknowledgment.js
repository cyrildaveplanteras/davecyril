// Tests for package acknowledgments.
//
//   node scripts/test-sync-acknowledgment.js          # static/unit checks only
//   node scripts/test-sync-acknowledgment.js --db     # run against a disposable DB
//
// The --db mode uses goldenhope_sync_ack_test by default and refuses the normal
// goldenhope_db name unless --force is supplied.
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

const acknowledgments = require('../src/js/sync-acknowledgment');

console.log('\n[static checks]');
check('the acknowledgment module does not require Electron',
  !read('src/js/sync-acknowledgment.js').includes("require('electron')"));
check('the acknowledgment module is not wired into main.js',
  !read('main.js').includes('sync-acknowledgment'));
check('applied events map to IMPORTED/OK',
  JSON.stringify(acknowledgments.mapInboxResult({
    event_id: '11111111-1111-4111-8111-111111111111',
    status: 'APPLIED',
    error: null,
  })) === JSON.stringify({
    eventId: '11111111-1111-4111-8111-111111111111',
    status: 'IMPORTED',
    reasonCode: 'OK',
    message: null,
  }));
check('conflicts map to PENDING_REVIEW/CONFLICT',
  acknowledgments.mapInboxResult({
    event_id: '22222222-2222-4222-8222-222222222222',
    status: 'CONFLICT',
    error: 'The record changed locally.',
  }).status === 'PENDING_REVIEW');
check('missing dependencies map to DEPENDENCY_MISSING',
  acknowledgments.reasonCodeForRejection('The entity was not found locally.') === 'DEPENDENCY_MISSING');
check('business rules map to BUSINESS_RULE_VIOLATION',
  acknowledgments.reasonCodeForRejection('Posted financial records are append-only.') === 'BUSINESS_RULE_VIOLATION');
check('summary counts a mixed result as PARTIAL',
  acknowledgments.summarize([
    { status: 'IMPORTED' },
    { status: 'PENDING_REVIEW' },
  ]).status === 'PARTIAL');

if (!process.argv.includes('--db')) {
  console.log('\n(database checks skipped; pass --db to run them)');
  console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAILURE(S) ===`);
  process.exit(failures === 0 ? 0 : 1);
}

const configuredName = process.env.DB_NAME || 'goldenhope_db';
const testName = process.env.SYNC_ACK_TEST_DB_NAME || 'goldenhope_sync_ack_test';
if (testName === 'goldenhope_db' && !process.argv.includes('--force')) {
  console.error('\nRefusing to run against "goldenhope_db". Set SYNC_ACK_TEST_DB_NAME to a disposable name, or pass --force.');
  process.exit(1);
}
process.env.DB_NAME = testName;

const db = require('../src/js/database');
const { applySchema } = require('../src/js/pg-schema');
const { applySyncSchema } = require('../src/js/pg-sync-schema');
const staging = require('../src/js/sync-staging');
const applier = require('../src/js/sync-applier');
const ackImport = require('../src/js/sync-ack-import');

const NOW = '2026-12-11 21:00:00';
const NOW_UTC = '2026-12-11T13:00:00.000Z';
const OWNER_INSTALLATION = '406bdfc9-dbaa-4c97-a396-12cbd4eb3381';
const KAT_INSTALLATION = crypto.randomUUID();
const SUFFIX = `${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`;

const OWNER = { branchId: null, installationId: OWNER_INSTALLATION, deviceId: 'OWNER-ACK-TEST' };
const KAT = { branchId: null, installationId: KAT_INSTALLATION, deviceId: 'BRANCH-KAT-ACK-TEST' };

function makeEvent(actor, entityType, operation, entityId, payload, baseVersion = null) {
  return {
    eventId: crypto.randomUUID(),
    entityType,
    entityId,
    entityLegacyId: 1,
    operation,
    sourceBranchId: actor.branchId,
    sourceDeviceId: actor.deviceId,
    baseVersion,
    occurredAtUtc: NOW_UTC,
    schemaVersion: '1.0.0',
    dependencies: [],
    payload,
  };
}

function makeManifest(events, actor) {
  return {
    packageId: crypto.randomUUID(),
    packageType: 'BRANCH_TO_OWNER',
    sourceBranchId: actor.branchId,
    sourceDeviceId: actor.deviceId,
    sourceInstallationId: actor.installationId,
    intendedRecipient: { branchId: OWNER.branchId, installationId: OWNER_INSTALLATION },
    createdAtUtc: NOW_UTC,
    schemaVersion: '1.0.0',
    minimumReaderVersion: '1.0.0',
    eventCount: events.length,
    payloadDigest: 'b'.repeat(64),
    keyId: `ed25519-${'0'.repeat(32)}`,
    signature: { algorithm: 'ed25519', keyId: `ed25519-${'0'.repeat(32)}`, value: 'AAAA' },
    originalPackageId: null,
  };
}

function makePlan(manifest, events) {
  return {
    ok: true,
    reason: 'OK',
    packageId: manifest.packageId,
    sender: {
      keyId: manifest.keyId,
      branchId: manifest.sourceBranchId,
      installationId: manifest.sourceInstallationId,
      deviceId: manifest.sourceDeviceId,
    },
    orderedEvents: events,
    externalDependencies: [],
  };
}

const DELETE_ORDER = [
  'sync_conflicts',
  'sync_inbox',
  'sync_packages',
  'sync_outbox',
  'sync_acknowledgments',
  'sync_id_crosswalk',
  'sync_counters',
  'sync_key_events',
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

async function seedBranch(pool, code, name, actor) {
  const syncUuid = crypto.randomUUID();
  const [result] = await pool.execute(
    `INSERT INTO branches
       ("Code","Name","Address","Status", sync_uuid, record_version,
        origin_branch_id, origin_installation_id, "CreatedAt","UpdatedAt")
     VALUES (?,?,'Test Address','Active',?,1,?,?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
    [code, name, syncUuid, null, actor.installationId]
  );
  let id = Number(result.insertId);
  if (!id) {
    const [rows] = await pool.execute('SELECT "Id" FROM branches WHERE sync_uuid = ?', [syncUuid]);
    id = Number(rows[0].Id);
  }
  await pool.execute('UPDATE branches SET origin_branch_id = ? WHERE "Id" = ?', [id, id]);
  return { branchId: id, installationId: actor.installationId, deviceId: actor.deviceId };
}

async function stage(pool, events, actor) {
  const manifest = makeManifest(events, actor);
  const plan = makePlan(manifest, events);
  await staging.stageInboundPackage(pool, {
    manifest,
    plan,
    receiver: { installationId: OWNER_INSTALLATION, branchId: OWNER.branchId },
    file: {
      fileName: `${manifest.packageId}.ghsync`,
      fileSha256: crypto.createHash('sha256').update(manifest.packageId).digest('hex'),
    },
  });
  return { manifest, plan };
}

(async () => {
  console.log(`\n[database: ${testName}]`);
  check('test database differs from the configured database', testName !== configuredName, { configuredName, testName });
  await db.ensureDatabase();
  const pool = db.getPool();
  try {
    await applySchema(pool);
    await pool.execute("ALTER TABLE members ADD COLUMN IF NOT EXISTS house_no VARCHAR(50) DEFAULT ''");
    await applySyncSchema(pool);
    await resetDisposableData(pool);

    OWNER.branchId = (await seedBranch(pool, 'MO', 'Main Office Test', OWNER)).branchId;
    KAT.branchId = (await seedBranch(pool, 'KAT', 'Katipunan Test', KAT)).branchId;

    console.log('\n[acknowledgment is refused before application]');
    const memberId = crypto.randomUUID();
    const validInsert = makeEvent(KAT, 'member', 'INSERT', memberId, {
      af_no: `ACK-${SUFFIX}-001`,
      registration_date: '2026-12-01',
      full_name: 'Acknowledgment Test Member',
      branch_id: KAT.branchId,
      createdAt: '2026-12-01 08:30:00',
    });
    const missingUpdate = makeEvent(KAT, 'member', 'UPDATE', crypto.randomUUID(), {
      full_name: 'Missing Member',
    }, 1);
    const mixed = await stage(pool, [validInsert, missingUpdate], KAT);
    await rejects('an unapplied package cannot be acknowledged', () => acknowledgments.acknowledgePackage(pool, {
      packageId: mixed.manifest.packageId,
      receivingInstallationId: OWNER_INSTALLATION,
      receivingBranchId: OWNER.branchId,
    }));
    const [stillReceived] = await pool.execute(
      "SELECT COUNT(*) AS cnt FROM sync_inbox WHERE package_id = ? AND status = 'RECEIVED'",
      [mixed.manifest.packageId]
    );
    check('the refusal leaves every event RECEIVED', Number(stillReceived[0].cnt) === 2);

    const applied = await applier.applyPackage(pool, {
      packageId: mixed.manifest.packageId,
      ownerBranchId: OWNER.branchId,
      now: NOW,
    });
    check('the mixed package applies one event and rejects the other',
      applied.applied === 1 && applied.rejected === 1, applied);

    console.log('\n[mixed acknowledgment]');
    await rejects('a mismatched receiving installation is refused',
      () => acknowledgments.acknowledgePackage(pool, {
        packageId: mixed.manifest.packageId,
        receivingInstallationId: crypto.randomUUID(),
        receivingBranchId: OWNER.branchId,
      }));
    const ack = await acknowledgments.acknowledgePackage(pool, {
      packageId: mixed.manifest.packageId,
      receivingInstallationId: OWNER_INSTALLATION,
      receivingBranchId: OWNER.branchId,
    });
    check('the acknowledgment is PARTIAL', ack.status === 'PARTIAL', ack.counts);
    check('the applied event is IMPORTED/OK',
      ack.acknowledgment.results.some((result) =>
        result.eventId === validInsert.eventId &&
        result.status === 'IMPORTED' &&
        result.reasonCode === 'OK'));
    check('the missing entity is REJECTED/DEPENDENCY_MISSING',
      ack.acknowledgment.results.some((result) =>
        result.eventId === missingUpdate.eventId &&
        result.status === 'REJECTED' &&
        result.reasonCode === 'DEPENDENCY_MISSING'));
    check('counts are recorded', ack.counts.applied === 1 && ack.counts.rejected === 1);

    const [ackRows] = await pool.execute(
      'SELECT * FROM sync_acknowledgments WHERE ack_id = ?',
      [ack.acknowledgment.acknowledgmentId]
    );
    check('one acknowledgment row is stored', ackRows.length === 1);
    check('the stored summary matches the result',
      ackRows[0].status === 'PARTIAL' &&
      Number(ackRows[0].received_count) === 2 &&
      Number(ackRows[0].applied_count) === 1 &&
      Number(ackRows[0].rejected_count) === 1);
    const [ackedPackage] = await pool.execute(
      'SELECT status, ack_event_id FROM sync_packages WHERE package_id = ?',
      [mixed.manifest.packageId]
    );
    check('the package becomes ACKED with the acknowledgment id',
      ackedPackage[0].status === 'ACKED' &&
      String(ackedPackage[0].ack_event_id) === ack.acknowledgment.acknowledgmentId);

    console.log('\n[acknowledgment idempotency]');
    const again = await acknowledgments.acknowledgePackage(pool, {
      packageId: mixed.manifest.packageId,
      receivingInstallationId: OWNER_INSTALLATION,
      receivingBranchId: OWNER.branchId,
    });
    check('re-acknowledging returns the same acknowledgment id',
      again.acknowledgment.acknowledgmentId === ack.acknowledgment.acknowledgmentId);
    check('re-acknowledging returns the same receivedAtUtc',
      again.acknowledgment.receivedAtUtc === ack.acknowledgment.receivedAtUtc);
    check('re-acknowledging returns the same results',
      JSON.stringify(again.acknowledgment.results) === JSON.stringify(ack.acknowledgment.results));
    const [ackCount] = await pool.execute(
      'SELECT COUNT(*) AS cnt FROM sync_acknowledgments WHERE package_id = ?',
      [mixed.manifest.packageId]
    );
    check('re-acknowledging never adds a second row', Number(ackCount[0].cnt) === 1);

    console.log('\n[applied and rejected packages]');
    const cleanInsert = makeEvent(KAT, 'member', 'INSERT', crypto.randomUUID(), {
      af_no: `ACK-${SUFFIX}-002`,
      registration_date: '2026-12-02',
      full_name: 'Clean Acknowledgment Member',
      branch_id: KAT.branchId,
    });
    const clean = await stage(pool, [cleanInsert], KAT);
    await applier.applyPackage(pool, {
      packageId: clean.manifest.packageId,
      ownerBranchId: OWNER.branchId,
      now: NOW,
    });
    const cleanAck = await acknowledgments.acknowledgePackage(pool, {
      packageId: clean.manifest.packageId,
      receivingInstallationId: OWNER_INSTALLATION,
      receivingBranchId: OWNER.branchId,
    });
    check('a fully applied package is acknowledged APPLIED',
      cleanAck.status === 'APPLIED' && cleanAck.counts.applied === 1, cleanAck.counts);
    check('a fully applied package has no conflict or rejection counts',
      cleanAck.counts.conflicts === 0 && cleanAck.counts.rejected === 0);

    const badOnly = await stage(pool, [makeEvent(KAT, 'member', 'UPDATE', crypto.randomUUID(), {
      full_name: 'Still Missing',
    }, 1)], KAT);
    const badApplied = await applier.applyPackage(pool, {
      packageId: badOnly.manifest.packageId,
      ownerBranchId: OWNER.branchId,
      now: NOW,
    });
    check('a fully rejected package is REJECTED by the applier',
      badApplied.packageStatus === 'REJECTED' && badApplied.rejected === 1, badApplied);
    const badAck = await acknowledgments.acknowledgePackage(pool, {
      packageId: badOnly.manifest.packageId,
      receivingInstallationId: OWNER_INSTALLATION,
      receivingBranchId: OWNER.branchId,
    });
    check('a fully rejected package is acknowledged REJECTED',
      badAck.status === 'REJECTED' && badAck.counts.rejected === 1, badAck.counts);

    console.log('\n[nonexistent package]');
    await rejects('an unknown package is refused', () => acknowledgments.acknowledgePackage(pool, {
      packageId: crypto.randomUUID(),
      receivingInstallationId: OWNER_INSTALLATION,
      receivingBranchId: OWNER.branchId,
    }));

    console.log('\n[acknowledgment import event cross-check]');
    const outboundPackageId = crypto.randomUUID();
    const acknowledgmentPackageId = crypto.randomUUID();
    const originalEventId = crypto.randomUUID();
    const foreignEventId = crypto.randomUUID();
    const outboundEntityUuid = crypto.randomUUID();
    const foreignEntityUuid = crypto.randomUUID();
    const ackId = crypto.randomUUID();
    await pool.execute(
      `INSERT INTO sync_packages
         (package_id, direction, from_installation_id, from_branch_id,
          to_installation_id, to_branch_id, record_count, status)
       VALUES (?, 'OUTBOUND', ?, ?, ?, ?, 1, 'SENT')`,
      [outboundPackageId, OWNER_INSTALLATION, OWNER.branchId, KAT_INSTALLATION, KAT.branchId]
    );
    await pool.execute(
      `INSERT INTO sync_packages
         (package_id, direction, from_installation_id, from_branch_id,
          to_installation_id, to_branch_id, record_count, status)
       VALUES (?, 'INBOUND', ?, ?, ?, ?, 0, 'RECEIVED')`,
      [acknowledgmentPackageId, KAT_INSTALLATION, KAT.branchId, OWNER_INSTALLATION, OWNER.branchId]
    );
    await pool.execute(
      `INSERT INTO sync_outbox
         (event_id, entity_type, entity_sync_uuid, operation, payload, status, package_id)
       VALUES (?, 'member', ?, 'INSERT', '{}'::jsonb, 'SENT', ?)`,
      [originalEventId, outboundEntityUuid, outboundPackageId]
    );
    await pool.execute(
      `INSERT INTO sync_outbox
         (event_id, entity_type, entity_sync_uuid, operation, payload, status)
       VALUES (?, 'member', ?, 'INSERT', '{}'::jsonb, 'PENDING')`,
      [foreignEventId, foreignEntityUuid]
    );
    const ackManifest = {
      packageId: acknowledgmentPackageId,
      packageType: 'ACKNOWLEDGMENT',
      sourceBranchId: KAT.branchId,
      sourceInstallationId: KAT_INSTALLATION,
      intendedRecipient: { installationId: OWNER_INSTALLATION, branchId: OWNER.branchId },
      eventCount: 0,
      originalPackageId: outboundPackageId,
    };
    const ackDocument = {
      acknowledgmentId: ackId,
      originalPackageId: outboundPackageId,
      receivingBranchId: KAT.branchId,
      receivingInstallationId: KAT_INSTALLATION,
      receivedAtUtc: NOW_UTC,
      schemaVersion: '1.0.0',
      results: [{ eventId: originalEventId, status: 'IMPORTED', reasonCode: 'OK', message: null }],
    };
    const importOptions = (results) => ({
      manifest: ackManifest,
      acknowledgment: { ...ackDocument, results },
      receiver: { installationId: OWNER_INSTALLATION, branchId: OWNER.branchId },
    });
    await rejects('an acknowledgment with an unknown event id is rejected', () => ackImport.importAcknowledgment(
      pool,
      importOptions([{ ...ackDocument.results[0], eventId: crypto.randomUUID() }])
    ));
    await rejects('an acknowledgment with an event id from another package is rejected',
      () => ackImport.importAcknowledgment(
        pool,
        importOptions([{ ...ackDocument.results[0], eventId: foreignEventId }])
      ));
    await rejects('an acknowledgment omitting the packaged event id is rejected',
      () => ackImport.importAcknowledgment(pool, importOptions([])));
    const [stillSent] = await pool.execute(
      'SELECT status, ack_event_id FROM sync_packages WHERE package_id = ?',
      [outboundPackageId]
    );
    check('rejected acknowledgments leave the original package SENT and unacknowledged',
      stillSent[0].status === 'SENT' && stillSent[0].ack_event_id == null);
    const imported = await ackImport.importAcknowledgment(pool, importOptions(ackDocument.results));
    check('a matching acknowledgment is imported and closes the package',
      imported.ok === true && imported.status === 'APPLIED'
      && imported.counts.applied === 1 && imported.alreadyImported === false);
    const [closedPackage] = await pool.execute(
      'SELECT status, ack_event_id FROM sync_packages WHERE package_id = ?',
      [outboundPackageId]
    );
    check('the original outbound package becomes ACKED',
      closedPackage[0].status === 'ACKED'
      && String(closedPackage[0].ack_event_id).toLowerCase() === ackId);
    const [ackedOutbox] = await pool.execute(
      'SELECT status FROM sync_outbox WHERE package_id = ?',
      [outboundPackageId]
    );
    check('the acknowledged outbound event becomes ACKED', ackedOutbox[0].status === 'ACKED');
  } finally {
    try { await resetDisposableData(pool); } catch (_) { /* best effort */ }
    await pool.end();
  }

  console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAILURE(S) ===`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((error) => {
  console.error('\nTest failed:', error && error.stack ? error.stack : error);
  process.exit(1);
});
