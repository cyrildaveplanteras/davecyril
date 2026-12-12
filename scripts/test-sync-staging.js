// Tests for inbound package staging.
//
//   node scripts/test-sync-staging.js          # static checks only
//   node scripts/test-sync-staging.js --db     # run against a disposable DB
//
// The --db mode uses goldenhope_sync_staging_test by default and refuses the
// normal goldenhope_db name unless --force is supplied. Staging only writes
// bookkeeping tables; the test explicitly verifies that business tables are
// untouched.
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

const staging = require('../src/js/sync-staging');

console.log('\n[static checks]');
check('staging does not require Electron', !read('src/js/sync-staging.js').includes("require('electron')"));
check('staging does not modify business tables',
  !/INSERT INTO (members|remittances|remittance_details|member_renewals|commission_transactions|damayan_deductions|hda_deductions|death_cases|sales_coordinators|barangay_coordinators|personnel|branches)\b/i
    .test(read('src/js/sync-staging.js')));
check('staging is not wired into main.js', !read('main.js').includes('sync-staging'));

if (!process.argv.includes('--db')) {
  console.log('\n(database checks skipped; pass --db to run them)');
  console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAILURE(S) ===`);
  process.exit(failures === 0 ? 0 : 1);
}

const configuredName = process.env.DB_NAME || 'goldenhope_db';
const testName = process.env.SYNC_STAGING_TEST_DB_NAME || 'goldenhope_sync_staging_test';
if (testName === 'goldenhope_db' && !process.argv.includes('--force')) {
  console.error('\nRefusing to run against "goldenhope_db". Set SYNC_STAGING_TEST_DB_NAME to a disposable name, or pass --force.');
  process.exit(1);
}
process.env.DB_NAME = testName;

const db = require('../src/js/database');
const { applySchema } = require('../src/js/pg-schema');
const { applySyncSchema } = require('../src/js/pg-sync-schema');

const NOW = '2026-12-11T13:00:00.000Z';
const OWNER_INSTALLATION = '406bdfc9-dbaa-4c97-a396-12cbd4eb3381';
const BRANCH_INSTALLATION = crypto.randomUUID();

function makeEvent(overrides = {}) {
  return {
    eventId: crypto.randomUUID(),
    entityType: 'member',
    entityId: crypto.randomUUID(),
    entityLegacyId: 42,
    operation: 'INSERT',
    sourceBranchId: 2,
    sourceDeviceId: 'BRANCH-KAT-01',
    baseVersion: null,
    occurredAtUtc: NOW,
    schemaVersion: '1.0.0',
    dependencies: [],
    payload: { af_no: 'GH-KAT-00042', full_name: 'Staging Test Member' },
    ...overrides,
  };
}

function makeManifest(events, overrides = {}) {
  return {
    packageId: crypto.randomUUID(),
    packageType: 'BRANCH_TO_OWNER',
    sourceBranchId: 2,
    sourceDeviceId: 'BRANCH-KAT-01',
    sourceInstallationId: BRANCH_INSTALLATION,
    intendedRecipient: { branchId: 1, installationId: OWNER_INSTALLATION },
    createdAtUtc: NOW,
    schemaVersion: '1.0.0',
    minimumReaderVersion: '1.0.0',
    eventCount: events.length,
    payloadDigest: 'a'.repeat(64),
    keyId: 'ed25519-00000000000000000000000000000000',
    signature: { algorithm: 'ed25519', keyId: 'ed25519-00000000000000000000000000000000', value: 'AAAA' },
    originalPackageId: null,
    ...overrides,
  };
}

function makePlan(manifest, events, overrides = {}) {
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
    ...overrides,
  };
}

(async () => {
  console.log(`\n[database: ${testName}]`);
  check('test database differs from the configured database', testName !== configuredName, { configuredName, testName });
  await db.ensureDatabase();
  const pool = db.getPool();
  const packageIds = [];
  try {
    await applySchema(pool);
    await applySyncSchema(pool);

    const [membersBefore] = await pool.execute('SELECT COUNT(*) AS cnt FROM members');

    const eventA = makeEvent({ entityType: 'member' });
    const eventB = makeEvent({
      entityType: 'branch',
      entityId: crypto.randomUUID(),
      sourceBranchId: 2,
      payload: { Code: 'KAT', Name: 'Katipunan Branch' },
    });
    const manifest = makeManifest([eventA, eventB]);
    const plan = makePlan(manifest, [eventA, eventB]);
    packageIds.push(manifest.packageId);

    console.log('\n[first stage]');
    const first = await staging.stageInboundPackage(pool, {
      manifest,
      plan,
      receiver: { installationId: OWNER_INSTALLATION, branchId: 1 },
      file: { fileName: 'branch-20261211.ghsync', fileSha256: 'a'.repeat(64), signature: 'AAAA' },
      now: NOW,
    });
    check('the package is staged', first.ok === true && first.duplicatePackage === false, first);
    check('both events are received', first.received === 2 && first.duplicates === 0, first);
    check('staging returns the event ids', first.eventIds.length === 2);

    const [packages] = await pool.execute(
      'SELECT * FROM sync_packages WHERE package_id = ?',
      [manifest.packageId]
    );
    check('one package row exists', packages.length === 1);
    check('the package is inbound and received',
      packages[0].direction === 'INBOUND' && packages[0].status === 'RECEIVED');
    check('the package records the sender',
      String(packages[0].from_installation_id).toLowerCase() === BRANCH_INSTALLATION &&
      Number(packages[0].from_branch_id) === 2);
    check('the package records the receiver',
      String(packages[0].to_installation_id).toLowerCase() === OWNER_INSTALLATION &&
      Number(packages[0].to_branch_id) === 1);
    check('the package records the digest and file name',
      packages[0].file_sha256 === 'a'.repeat(64) && packages[0].file_name === 'branch-20261211.ghsync');
    check('the package records the event count', Number(packages[0].record_count) === 2);

    const [inbox] = await pool.execute(
      'SELECT * FROM sync_inbox WHERE package_id = ? ORDER BY id',
      [manifest.packageId]
    );
    check('both events are in the inbox', inbox.length === 2);
    check('the inbox preserves event order', inbox[0].event_id === eventA.eventId && inbox[1].event_id === eventB.eventId);
    check('the inbox stores JSON payloads', inbox[0].payload.af_no === 'GH-KAT-00042');
    check('the inbox records the origin',
      Number(inbox[0].origin_branch_id) === 2 &&
      String(inbox[0].origin_installation_id).toLowerCase() === BRANCH_INSTALLATION);
    check('the inbox starts as RECEIVED', inbox.every((row) => row.status === 'RECEIVED'));

    console.log('\n[re-staging and duplicates]');
    const second = await staging.stageInboundPackage(pool, {
      manifest,
      plan,
      receiver: { installationId: OWNER_INSTALLATION, branchId: 1 },
      file: { fileName: 'branch-20261211.ghsync', fileSha256: 'a'.repeat(64), signature: 'AAAA' },
    });
    check('re-staging the same package is idempotent',
      second.duplicatePackage === true && second.received === 0 && second.duplicates === 2, second);
    const [inboxAfter] = await pool.execute(
      'SELECT COUNT(*) AS cnt FROM sync_inbox WHERE package_id = ?',
      [manifest.packageId]
    );
    check('re-staging adds no inbox rows', Number(inboxAfter[0].cnt) === 2);

    await rejects('the same package id with a different digest is rejected', () => staging.stageInboundPackage(pool, {
      manifest,
      plan,
      file: { fileSha256: 'b'.repeat(64) },
    }));
    const otherManifest = makeManifest([eventA, eventB], {
      packageId: manifest.packageId,
      sourceInstallationId: crypto.randomUUID(),
    });
    const otherPlan = makePlan(otherManifest, [eventA, eventB]);
    await rejects('the same package id from another sender is rejected', () => staging.stageInboundPackage(pool, {
      manifest: otherManifest,
      plan: otherPlan,
    }));

    const eventC = makeEvent();
    const mixedManifest = makeManifest([eventA, eventC]);
    const mixedPlan = makePlan(mixedManifest, [eventA, eventC]);
    packageIds.push(mixedManifest.packageId);
    const mixed = await staging.stageInboundPackage(pool, { manifest: mixedManifest, plan: mixedPlan });
    check('a new package stages only genuinely new events',
      mixed.duplicatePackage === false && mixed.received === 1 && mixed.duplicates === 1, mixed);

    console.log('\n[validation]');
    await rejects('a failed plan is rejected', () => staging.stageInboundPackage(pool, {
      manifest: makeManifest([eventA]),
      plan: { ...makePlan(makeManifest([eventA]), [eventA]), ok: false },
    }));
    const countMismatchManifest = makeManifest([eventA, eventB], { eventCount: 3 });
    await rejects('a plan with the wrong event count is rejected', () => staging.stageInboundPackage(pool, {
      manifest: countMismatchManifest,
      plan: makePlan(countMismatchManifest, [eventA, eventB]),
    }));
    const sourceMismatchManifest = makeManifest([eventA, eventB]);
    const sourceMismatchPlan = makePlan(sourceMismatchManifest, [
      eventA,
      { ...eventB, sourceDeviceId: 'OTHER-DEVICE' },
    ]);
    await rejects('an event from another device is rejected', () => staging.stageInboundPackage(pool, {
      manifest: sourceMismatchManifest,
      plan: sourceMismatchPlan,
    }));
    const unknownEntityManifest = makeManifest([{ ...eventA, entityType: 'user' }]);
    await rejects('an unsupported entity type is rejected', () => staging.stageInboundPackage(pool, {
      manifest: unknownEntityManifest,
      plan: makePlan(unknownEntityManifest, [{ ...eventA, entityType: 'user' }]),
    }));
    const duplicateManifest = makeManifest([eventA, eventA]);
    await rejects('duplicate event ids in a plan are rejected', () => staging.stageInboundPackage(pool, {
      manifest: duplicateManifest,
      plan: makePlan(duplicateManifest, [eventA, eventA]),
    }));
    await rejects('an unknown option is rejected', () => staging.stageInboundPackage(pool, {
      manifest: makeManifest([eventA]),
      plan: makePlan(makeManifest([eventA]), [eventA]),
      extra: true,
    }));

    console.log('\n[status helpers]');
    const updated = await staging.updatePackageStatus(pool, {
      packageId: manifest.packageId,
      status: 'IMPORTED',
    });
    check('the package status can be advanced', updated.updated === true && updated.status === 'IMPORTED');
    await rejects('an invalid package status is rejected',
      () => staging.updatePackageStatus(pool, { packageId: manifest.packageId, status: 'DONE' }));
    const received = await staging.loadInbox(pool, { packageId: mixedManifest.packageId, status: 'RECEIVED' });
    check('the inbox can be filtered by package and status', received.length === 1);
    const limited = await staging.loadInbox(pool, { packageId: mixedManifest.packageId, limit: 1 });
    check('the inbox limit is applied', limited.length === 1);
    check('loaded inbox rows keep their payloads',
      typeof limited[0].payload === 'object' && limited[0].payload !== null);
    await rejects('an invalid inbox status is rejected',
      () => staging.loadInbox(pool, { status: 'DONE' }));
    await rejects('an invalid inbox limit is rejected',
      () => staging.loadInbox(pool, { limit: 0 }));

    console.log('\n[business tables untouched]');
    const [membersAfter] = await pool.execute('SELECT COUNT(*) AS cnt FROM members');
    check('staging never inserted a member',
      Number(membersAfter[0].cnt) === Number(membersBefore[0].cnt),
      { before: membersBefore[0].cnt, after: membersAfter[0].cnt });

    await pool.execute(
      'DELETE FROM sync_inbox WHERE package_id = ? OR package_id = ?',
      packageIds
    );
    await pool.execute(
      'DELETE FROM sync_packages WHERE package_id = ? OR package_id = ?',
      packageIds
    );
  } finally {
    await pool.end();
  }

  console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAILURE(S) ===`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((error) => {
  console.error('\nTest failed:', error && error.stack ? error.stack : error);
  process.exit(1);
});
