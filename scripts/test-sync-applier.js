// Tests for the transactional sync applier.
//
//   node scripts/test-sync-applier.js          # static/unit checks only
//   node scripts/test-sync-applier.js --db     # run against a disposable DB
//
// The --db mode uses goldenhope_sync_applier_test by default and refuses the
// normal goldenhope_db name unless --force is supplied. The disposable database
// is reset at the start and end of the run.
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

const applier = require('../src/js/sync-applier');
const { CONTRACTS } = require('../src/js/sync-entity-contract');

console.log('\n[static checks]');
check('the applier does not require Electron',
  !read('src/js/sync-applier.js').includes("require('electron')"));
check('the applier is not wired into main.js',
  !read('main.js').includes('sync-applier'));
check('Philippine wall time is used for stored timestamps',
  applier.philippineTimestamp('2026-12-11T13:00:00.000Z') === '2026-12-11 21:00:00');
check('members never carry local user columns',
  !('CreatedBy' in CONTRACTS.member.columns) &&
  !('UpdatedBy' in CONTRACTS.member.columns) &&
  !('updated_by' in CONTRACTS.member.columns));
check('remittances never carry local user ids',
  !('CreatedBy' in CONTRACTS.remittance.columns) &&
  !('PreparedById' in CONTRACTS.remittance.columns) &&
  !('VerifiedById' in CONTRACTS.remittance.columns));
check('posted financial entities are append-only',
  ['remittance', 'remittance_detail', 'member_renewal', 'commission_transaction',
    'damayan_deduction', 'hda_deduction', 'death_case']
    .every((entityType) => CONTRACTS[entityType].appendOnly === true));

if (!process.argv.includes('--db')) {
  console.log('\n(database checks skipped; pass --db to run them)');
  console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAILURE(S) ===`);
  process.exit(failures === 0 ? 0 : 1);
}

const configuredName = process.env.DB_NAME || 'goldenhope_db';
const testName = process.env.SYNC_APPLIER_TEST_DB_NAME || 'goldenhope_sync_applier_test';
if (testName === 'goldenhope_db' && !process.argv.includes('--force')) {
  console.error('\nRefusing to run against "goldenhope_db". Set SYNC_APPLIER_TEST_DB_NAME to a disposable name, or pass --force.');
  process.exit(1);
}
process.env.DB_NAME = testName;

const db = require('../src/js/database');
const { applySchema } = require('../src/js/pg-schema');
const { applySyncSchema } = require('../src/js/pg-sync-schema');
const staging = require('../src/js/sync-staging');
const { loadConflicts } = require('../src/js/sync-conflicts');

const NOW = '2026-12-11 21:00:00';
const NOW_UTC = '2026-12-11T13:00:00.000Z';
const OWNER_INSTALLATION = '406bdfc9-dbaa-4c97-a396-12cbd4eb3381';
const KAT_INSTALLATION = crypto.randomUUID();
const MAN_INSTALLATION = crypto.randomUUID();
const SUFFIX = `${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`;

const OWNER = { branchId: null, installationId: OWNER_INSTALLATION, deviceId: 'OWNER-APPLIER-TEST' };
const KAT = { branchId: null, installationId: KAT_INSTALLATION, deviceId: 'BRANCH-KAT-APPLIER-TEST' };
const MAN = { branchId: null, installationId: MAN_INSTALLATION, deviceId: 'BRANCH-MAN-APPLIER-TEST' };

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
    packageType: actor.branchId === OWNER.branchId ? 'OWNER_TO_BRANCH' : 'BRANCH_TO_OWNER',
    sourceBranchId: actor.branchId,
    sourceDeviceId: actor.deviceId,
    sourceInstallationId: actor.installationId,
    intendedRecipient: { branchId: OWNER.branchId, installationId: OWNER_INSTALLATION },
    createdAtUtc: NOW_UTC,
    schemaVersion: '1.0.0',
    minimumReaderVersion: '1.0.0',
    eventCount: events.length,
    payloadDigest: 'a'.repeat(64),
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

const SYNC_TABLES_IN_DELETE_ORDER = [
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
  for (const table of SYNC_TABLES_IN_DELETE_ORDER) {
    await pool.execute(`DELETE FROM ${table}`);
  }
}

async function loadMember(pool, syncUuid) {
  const [rows] = await pool.execute('SELECT * FROM members WHERE sync_uuid = ?', [syncUuid]);
  return rows[0];
}

async function seedBranch(pool, code, name, actor, originBranchId = null) {  const syncUuid = crypto.randomUUID();
  const [result] = await pool.execute(
    `INSERT INTO branches
       ("Code","Name","Address","Status", sync_uuid, record_version,
        origin_branch_id, origin_installation_id, "CreatedAt","UpdatedAt")
     VALUES (?,?,'Test Address','Active',?,1,?,?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
    [code, name, syncUuid, originBranchId, actor.installationId]
  );
  let id = Number(result.insertId);
  if (!id) {
    const [rows] = await pool.execute('SELECT "Id" FROM branches WHERE sync_uuid = ?', [syncUuid]);
    id = Number(rows[0].Id);
  }
  if (originBranchId == null) {
    await pool.execute('UPDATE branches SET origin_branch_id = ? WHERE "Id" = ?', [id, id]);
  }
  return { branchId: id, installationId: actor.installationId, deviceId: actor.deviceId, uuid: syncUuid };
}

(async () => {
  console.log(`\n[database: ${testName}]`);
  check('test database differs from the configured database', testName !== configuredName, { configuredName, testName });
  await db.ensureDatabase();
  const pool = db.getPool();
  try {
    await applySchema(pool);
    // Production runs pg-migrations.ensureMembersColumns, which adds house_no.
    // applySchema alone creates the base table, so mirror the migrated shape
    // before checking every contract column against the database.
    await pool.execute("ALTER TABLE members ADD COLUMN IF NOT EXISTS house_no VARCHAR(50) DEFAULT ''");
    await applySyncSchema(pool);
    await resetDisposableData(pool);

    OWNER.branchId = (await seedBranch(pool, 'MO', 'Main Office Test', OWNER)).branchId;
    KAT.branchId = (await seedBranch(pool, 'KAT', 'Katipunan Test', KAT)).branchId;
    MAN.branchId = (await seedBranch(pool, 'MAN', 'Manukan Test', MAN)).branchId;

    console.log('\n[contracts match the database]');
    for (const [entityType, contract] of Object.entries(CONTRACTS)) {
      const [columns] = await pool.execute(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = ?`,
        [contract.table]
      );
      const names = new Set(columns.map((column) => column.column_name));
      const expected = [
        ...Object.keys(contract.columns),
        ...Object.values(contract.refs).map((ref) => ref.column),
        contract.createdAtColumn,
        contract.updatedAtColumn,
        'sync_uuid',
        'record_version',
        'origin_branch_id',
        'origin_installation_id',
        'deleted_at',
      ].filter(Boolean);
      const missing = expected.filter((name) => !names.has(name));
      check(`${entityType} contract matches ${contract.table}`, missing.length === 0, missing);
    }

    const runPackage = async (events, actor) => {
      const manifest = makeManifest(events, actor);
      const plan = makePlan(manifest, events);
      const staged = await staging.stageInboundPackage(pool, {
        manifest,
        plan,
        receiver: { installationId: OWNER_INSTALLATION, branchId: OWNER.branchId },
        file: {
          fileName: `${manifest.packageId}.ghsync`,
          fileSha256: crypto.createHash('sha256').update(manifest.packageId).digest('hex'),
        },
      });
      const result = await applier.applyPackage(pool, {
        packageId: manifest.packageId,
        ownerBranchId: OWNER.branchId,
        now: NOW,
      });
      return { manifest, plan, staged, result };
    };

    console.log('\n[branch reference data]');
    const branchEvent = makeEvent(OWNER, 'branch', 'INSERT', crypto.randomUUID(), {
      Code: `B${SUFFIX}`,
      Name: 'Applier Created Branch',
      Address: 'Test Address',
      Status: 'Active',
    });
    const branchRun = await runPackage([branchEvent], OWNER);
    check('the owner may create a branch', branchRun.result.applied === 1, branchRun.result);
    check('the package becomes IMPORTED', branchRun.result.packageStatus === 'IMPORTED');
    const [createdBranches] = await pool.execute(
      'SELECT * FROM branches WHERE sync_uuid = ?',
      [branchEvent.entityId]
    );
    check('the branch row is stored with its sync UUID', createdBranches.length === 1);
    check('the branch records its origin',
      Number(createdBranches[0].origin_branch_id) === OWNER.branchId &&
      String(createdBranches[0].origin_installation_id).toLowerCase() === OWNER_INSTALLATION);

    const illegalBranchEvent = makeEvent(KAT, 'branch', 'INSERT', crypto.randomUUID(), {
      Code: `X${SUFFIX}`,
      Name: 'Illegal Branch',
      Address: 'Test Address',
      Status: 'Active',
    });
    const illegalBranchRun = await runPackage([illegalBranchEvent], KAT);
    check('a branch may not create branch reference data',
      illegalBranchRun.result.conflicts === 1 && illegalBranchRun.result.applied === 0,
      illegalBranchRun.result);
    const [illegalBranches] = await pool.execute(
      'SELECT COUNT(*) AS cnt FROM branches WHERE sync_uuid = ?',
      [illegalBranchEvent.entityId]
    );
    check('the rejected branch was not stored', Number(illegalBranches[0].cnt) === 0);
    const illegalConflicts = await loadConflicts(pool, { entitySyncUuid: illegalBranchEvent.entityId });
    check('the branch policy decision is recorded as a conflict',
      illegalConflicts.length === 1 && illegalConflicts[0].resolution === 'PENDING');

    console.log('\n[member insert and idempotency]');
    const memberId = crypto.randomUUID();
    const afNo = `TST-${SUFFIX}-001`;
    const memberInsert = makeEvent(KAT, 'member', 'INSERT', memberId, {
      af_no: afNo,
      registration_date: '2026-12-01',
      full_name: 'Applier Test Member',
      branch_id: KAT.branchId,
      msc: 250,
      contact_no: '09000000001',
      mf_locked: false,
      createdAt: '2026-12-01 08:30:00',
    });
    const insertRun = await runPackage([memberInsert], KAT);
    check('a branch member is applied', insertRun.result.applied === 1, insertRun.result);
    const [memberRows] = await pool.execute('SELECT * FROM members WHERE sync_uuid = ?', [memberId]);
    check('the member exists exactly once', memberRows.length === 1);
    check('the member keeps its business values',
      memberRows[0].af_no === afNo &&
      memberRows[0].full_name === 'Applier Test Member' &&
      Number(memberRows[0].msc) === 250);
    check('the member records its branch and origin',
      Number(memberRows[0].branch_id) === KAT.branchId &&
      Number(memberRows[0].origin_branch_id) === KAT.branchId &&
      String(memberRows[0].origin_installation_id).toLowerCase() === KAT_INSTALLATION);
    check('the member starts at record version 1', Number(memberRows[0].record_version) === 1);
    check('the supplied creation time is preserved',
      String(memberRows[0].CreatedAt).startsWith('2026-12-01 08:30:00'));

    const replay = await applier.applyPackage(pool, {
      packageId: insertRun.manifest.packageId,
      ownerBranchId: OWNER.branchId,
      now: NOW,
    });
    check('re-applying a completed package is a no-op',
      replay.duplicateImport === true && replay.processed === 0 && replay.applied === 1, replay);
    const [memberCount] = await pool.execute(
      'SELECT COUNT(*) AS cnt FROM members WHERE af_no = ?',
      [afNo]
    );
    check('re-applying does not duplicate the member', Number(memberCount[0].cnt) === 1);

    console.log('\n[updates and stale conflicts]');
    const firstUpdate = makeEvent(KAT, 'member', 'UPDATE', memberId, {
      full_name: 'Applier Updated Member',
      contact_no: '09000000002',
    }, 1);
    const firstUpdateRun = await runPackage([firstUpdate], KAT);
    check('a current-version update is applied', firstUpdateRun.result.applied === 1, firstUpdateRun.result);
    let memberAfterUpdate = await loadMember(pool, memberId);
    check('the update is stored and the version advances',
      memberAfterUpdate.full_name === 'Applier Updated Member' &&
      Number(memberAfterUpdate.record_version) === 2,
      { full_name: memberAfterUpdate.full_name, record_version: memberAfterUpdate.record_version, updated_at: memberAfterUpdate.UpdatedAt });

    const staleUpdate = makeEvent(KAT, 'member', 'UPDATE', memberId, {
      full_name: 'Stale Overwrite Attempt',
    }, 1);
    const staleRun = await runPackage([staleUpdate], KAT);
    check('a stale update becomes a conflict',
      staleRun.result.conflicts === 1 && staleRun.result.applied === 0, staleRun.result);
    memberAfterUpdate = await loadMember(pool, memberId);
    check('a stale update never overwrites the local value',
      memberAfterUpdate.full_name === 'Applier Updated Member' &&
      Number(memberAfterUpdate.record_version) === 2);
    const staleConflicts = await loadConflicts(pool, { entitySyncUuid: memberId });
    check('the stale conflict preserves both values',
      staleConflicts.some((row) =>
        row.fieldName === 'full_name' &&
        row.localValue === 'Applier Updated Member' &&
        row.incomingValue === 'Stale Overwrite Attempt' &&
        row.localVersion === 2 &&
        row.incomingVersion === 1));

    const sameValueUpdate = makeEvent(KAT, 'member', 'UPDATE', memberId, {
      full_name: 'Applier Updated Member',
    }, 1);
    const sameValueRun = await runPackage([sameValueUpdate], KAT);
    check('a stale update with no changed fields is an idempotent no-op',
      sameValueRun.result.applied === 1 && sameValueRun.result.conflicts === 0, sameValueRun.result);
    memberAfterUpdate = await loadMember(pool, memberId);
    check('the idempotent no-op does not advance the version',
      Number(memberAfterUpdate.record_version) === 2);

    const currentUpdate = makeEvent(KAT, 'member', 'UPDATE', memberId, {
      full_name: 'Applier Final Member',
    }, 2);
    const currentUpdateRun = await runPackage([currentUpdate], KAT);
    check('the next current-version update is applied', currentUpdateRun.result.applied === 1);
    memberAfterUpdate = await loadMember(pool, memberId);
    check('the second update advances to version 3',
      memberAfterUpdate.full_name === 'Applier Final Member' &&
      Number(memberAfterUpdate.record_version) === 3);

    console.log('\n[unique keys and missing parents]');
    const duplicateInsert = makeEvent(KAT, 'member', 'INSERT', crypto.randomUUID(), {
      af_no: afNo,
      registration_date: '2026-12-02',
      full_name: 'Duplicate AF Member',
      branch_id: KAT.branchId,
    });
    const duplicateRun = await runPackage([duplicateInsert], KAT);
    check('a duplicate AF number becomes a conflict',
      duplicateRun.result.conflicts === 1 && duplicateRun.result.applied === 0, duplicateRun.result);
    const [duplicateCount] = await pool.execute(
      'SELECT COUNT(*) AS cnt FROM members WHERE sync_uuid = ?',
      [duplicateInsert.entityId]
    );
    check('a duplicate AF number is not inserted', Number(duplicateCount[0].cnt) === 0);
    const duplicateConflicts = await loadConflicts(pool, { entitySyncUuid: duplicateInsert.entityId });
    check('the unique-key conflict names the AF field',
      duplicateConflicts.length === 1 &&
      duplicateConflicts[0].fieldName === 'af_no' &&
      duplicateConflicts[0].localValue === afNo);

    const orphanDetail = makeEvent(KAT, 'remittance_detail', 'INSERT', crypto.randomUUID(), {
      remittance_uuid: crypto.randomUUID(),
      AFNo: afNo,
      MemberName: 'Applier Final Member',
      MF: 0,
      MSC: 250,
      HDA: 0,
      Savings: 0,
      Total: 250,
      COM: 0,
      NetDeposit: 250,
    });
    const orphanRun = await runPackage([orphanDetail], KAT);
    check('a missing parent reference is rejected',
      orphanRun.result.rejected === 1 && orphanRun.result.applied === 0, orphanRun.result);
    const [orphanCount] = await pool.execute(
      'SELECT COUNT(*) AS cnt FROM remittance_details WHERE sync_uuid = ?',
      [orphanDetail.entityId]
    );
    check('the orphan detail is not inserted', Number(orphanCount[0].cnt) === 0);
    const [orphanInbox] = await pool.execute(
      'SELECT status, error FROM sync_inbox WHERE event_id = ?',
      [orphanDetail.eventId]
    );
    check('the rejection stores a diagnostic reason',
      orphanInbox[0].status === 'REJECTED' && /not found locally/i.test(orphanInbox[0].error));

    console.log('\n[financial append-only and branch scope]');
    const remittanceId = crypto.randomUUID();
    const remittanceNo = `TST-REM-${SUFFIX}-0001`;
    const remittanceInsert = makeEvent(KAT, 'remittance', 'INSERT', remittanceId, {
      RemittanceNo: remittanceNo,
      DateDeposit: '2026-12-10',
      TotalDeposit: 250,
      BranchId: KAT.branchId,
      Status: 'Posted',
    });
    const remittanceRun = await runPackage([remittanceInsert], KAT);
    check('a branch remittance is applied', remittanceRun.result.applied === 1, remittanceRun.result);

    const remittanceUpdate = makeEvent(KAT, 'remittance', 'UPDATE', remittanceId, {
      TotalDeposit: 999,
    }, 1);
    const remittanceUpdateRun = await runPackage([remittanceUpdate], KAT);
    check('updating a posted remittance becomes a conflict',
      remittanceUpdateRun.result.conflicts === 1 && remittanceUpdateRun.result.applied === 0);
    const [remittanceRow] = await pool.execute(
      'SELECT * FROM remittances WHERE sync_uuid = ?',
      [remittanceId]
    );
    check('the posted remittance is unchanged',
      Number(remittanceRow[0].TotalDeposit) === 250 &&
      Number(remittanceRow[0].record_version) === 1);

    const remittanceDelete = makeEvent(KAT, 'remittance', 'DELETE', remittanceId, {}, 1);
    const remittanceDeleteRun = await runPackage([remittanceDelete], KAT);
    check('deleting a posted remittance is rejected in v1',
      remittanceDeleteRun.result.rejected === 1 && remittanceDeleteRun.result.applied === 0);
    const [remittanceAfterDelete] = await pool.execute(
      'SELECT * FROM remittances WHERE sync_uuid = ?',
      [remittanceId]
    );
    check('the refused delete leaves the posted remittance in place',
      remittanceAfterDelete.length === 1 && remittanceAfterDelete[0].deleted_at == null);

    const crossBranchUpdate = makeEvent(MAN, 'member', 'UPDATE', memberId, {
      contact_no: '09999999999',
    }, 3);
    const crossBranchRun = await runPackage([crossBranchUpdate], MAN);
    check('a cross-branch update becomes a conflict',
      crossBranchRun.result.conflicts === 1 && crossBranchRun.result.applied === 0);
    memberAfterUpdate = await loadMember(pool, memberId);
    check('the cross-branch update is not applied',
      memberAfterUpdate.contact_no === '09000000002' &&
      Number(memberAfterUpdate.record_version) === 3);

    const ownerUpdate = makeEvent(OWNER, 'member', 'UPDATE', memberId, {
      contact_no: '09111111111',
    }, 3);
    const ownerUpdateRun = await runPackage([ownerUpdate], OWNER);
    check('the owner may correct a branch member', ownerUpdateRun.result.applied === 1, ownerUpdateRun.result);
    memberAfterUpdate = await loadMember(pool, memberId);
    check('the owner correction advances the version',
      memberAfterUpdate.contact_no === '09111111111' &&
      Number(memberAfterUpdate.record_version) === 4);

    const reassignAttempt = makeEvent(KAT, 'member', 'UPDATE', memberId, {
      branch_id: MAN.branchId,
    }, 4);
    const reassignRun = await runPackage([reassignAttempt], KAT);
    check('branch reassignment without the owner becomes a conflict',
      reassignRun.result.conflicts === 1 && reassignRun.result.applied === 0);
    memberAfterUpdate = await loadMember(pool, memberId);
    check('the rejected reassignment leaves the branch unchanged',
      Number(memberAfterUpdate.branch_id) === KAT.branchId &&
      Number(memberAfterUpdate.record_version) === 4);

    const ownerReassign = makeEvent(OWNER, 'member', 'UPDATE', memberId, {
      branch_id: MAN.branchId,
    }, 4);
    const ownerReassignRun = await runPackage([ownerReassign], OWNER);
    check('the owner may reassign a member', ownerReassignRun.result.applied === 1, ownerReassignRun.result);
    memberAfterUpdate = await loadMember(pool, memberId);
    check('the reassignment keeps the historical origin',
      Number(memberAfterUpdate.branch_id) === MAN.branchId &&
      Number(memberAfterUpdate.origin_branch_id) === KAT.branchId &&
      Number(memberAfterUpdate.record_version) === 5);

    const oldBranchEdit = makeEvent(KAT, 'member', 'UPDATE', memberId, {
      contact_no: '09222222222',
    }, 5);
    const oldBranchRun = await runPackage([oldBranchEdit], KAT);
    check('the old branch can no longer edit the reassigned member',
      oldBranchRun.result.conflicts === 1 && oldBranchRun.result.applied === 0);

    console.log('\n[cross-branch references]');
    const ownerMemberId = crypto.randomUUID();
    const ownerMemberInsert = makeEvent(OWNER, 'member', 'INSERT', ownerMemberId, {
      af_no: `TST-${SUFFIX}-MO`,
      registration_date: '2026-12-03',
      full_name: 'Owner Branch Member',
      branch_id: OWNER.branchId,
    });
    const ownerMemberRun = await runPackage([ownerMemberInsert], OWNER);
    check('the owner can create an owner-branch member', ownerMemberRun.result.applied === 1);

    const crossRefDetail = makeEvent(KAT, 'remittance_detail', 'INSERT', crypto.randomUUID(), {
      remittance_uuid: remittanceId,
      member_uuid: ownerMemberId,
      AFNo: `TST-${SUFFIX}-MO`,
      MemberName: 'Owner Branch Member',
      MF: 0,
      MSC: 250,
      HDA: 0,
      Savings: 0,
      Total: 250,
      COM: 0,
      NetDeposit: 250,
    });
    const crossRefRun = await runPackage([crossRefDetail], KAT);
    check('a detail referencing another branch member becomes a conflict',
      crossRefRun.result.conflicts === 1 && crossRefRun.result.applied === 0, crossRefRun.result);
    const [crossRefCount] = await pool.execute(
      'SELECT COUNT(*) AS cnt FROM remittance_details WHERE sync_uuid = ?',
      [crossRefDetail.entityId]
    );
    check('the cross-branch detail is not inserted', Number(crossRefCount[0].cnt) === 0);

    const reassignedRef = makeEvent(KAT, 'remittance_detail', 'INSERT', crypto.randomUUID(), {
      remittance_uuid: remittanceId,
      member_uuid: memberId,
      AFNo: afNo,
      MemberName: 'Applier Final Member',
      MF: 0,
      MSC: 250,
      HDA: 0,
      Savings: 0,
      Total: 250,
      COM: 0,
      NetDeposit: 250,
    });
    const reassignedRefRun = await runPackage([reassignedRef], KAT);
    check('a reference to a reassigned member from the old branch becomes a conflict',
      reassignedRefRun.result.conflicts === 1 && reassignedRefRun.result.applied === 0,
      reassignedRefRun.result);

    const detailMemberId = crypto.randomUUID();
    const detailMemberInsert = makeEvent(KAT, 'member', 'INSERT', detailMemberId, {
      af_no: `TST-${SUFFIX}-DET`,
      registration_date: '2026-12-06',
      full_name: 'Katipunan Detail Member',
      branch_id: KAT.branchId,
    });
    const detailMemberRun = await runPackage([detailMemberInsert], KAT);
    check('a second Katipunan member is created for the valid detail',
      detailMemberRun.result.applied === 1, detailMemberRun.result);
    const detailMemberRow = await loadMember(pool, detailMemberId);

    const validDetailId = crypto.randomUUID();
    const validDetail = makeEvent(KAT, 'remittance_detail', 'INSERT', validDetailId, {
      remittance_uuid: remittanceId,
      member_uuid: detailMemberId,
      AFNo: `TST-${SUFFIX}-DET`,
      MemberName: 'Katipunan Detail Member',
      MF: 0,
      MSC: 250,
      HDA: 0,
      Savings: 0,
      Total: 250,
      COM: 0,
      NetDeposit: 250,
    });
    const validDetailRun = await runPackage([validDetail], KAT);
    check('a same-branch detail reference resolves to the local member',
      validDetailRun.result.applied === 1, validDetailRun.result);
    const [validDetailRow] = await pool.execute(
      'SELECT * FROM remittance_details WHERE sync_uuid = ?',
      [validDetailId]
    );
    check('the resolved foreign keys are local integers',
      Number(validDetailRow[0].RemittanceId) === Number(remittanceRow[0].Id) &&
      Number(validDetailRow[0].MemberId) === Number(detailMemberRow.Id));

    console.log('\n[composite uniqueness]');
    const renewalId = crypto.randomUUID();
    const renewalInsert = makeEvent(KAT, 'member_renewal', 'INSERT', renewalId, {
      member_uuid: detailMemberId,
      remittance_uuid: remittanceId,
      mf: 250,
      renewed_at: '2026-12-09',
    });
    const renewalRun = await runPackage([renewalInsert], KAT);
    check('a member renewal is applied', renewalRun.result.applied === 1, renewalRun.result);
    const duplicateRenewalId = crypto.randomUUID();
    const duplicateRenewal = makeEvent(KAT, 'member_renewal', 'INSERT', duplicateRenewalId, {
      member_uuid: detailMemberId,
      remittance_uuid: remittanceId,
      mf: 250,
      renewed_at: '2026-12-09',
    });
    const duplicateRenewalRun = await runPackage([duplicateRenewal], KAT);
    check('a duplicate member/remittance renewal becomes a conflict',
      duplicateRenewalRun.result.conflicts === 1 && duplicateRenewalRun.result.applied === 0,
      duplicateRenewalRun.result);
    const [renewalCount] = await pool.execute(
      'SELECT COUNT(*) AS cnt FROM member_renewals WHERE sync_uuid = ?',
      [duplicateRenewalId]
    );
    check('the duplicate renewal is not inserted', Number(renewalCount[0].cnt) === 0);
    const renewalConflicts = await loadConflicts(pool, { entitySyncUuid: duplicateRenewalId });
    check('the composite conflict is recorded for review',
      renewalConflicts.length === 1 && renewalConflicts[0].fieldName === '*');

    console.log('\n[deletes are refused in v1]');
    const deleteMember = makeEvent(MAN, 'member', 'DELETE', memberId, {}, 5);
    const deleteRun = await runPackage([deleteMember], MAN);
    check('a DELETE event is rejected instead of tombstoned',
      deleteRun.result.rejected === 1 && deleteRun.result.applied === 0, deleteRun.result);
    memberAfterUpdate = await loadMember(pool, memberId);
    check('the member stays active after a refused delete',
      memberAfterUpdate.deleted_at == null &&
      Number(memberAfterUpdate.record_version) === 5);
    const repeatDelete = makeEvent(MAN, 'member', 'DELETE', memberId, {}, 6);
    const repeatDeleteRun = await runPackage([repeatDelete], MAN);
    check('a repeated DELETE is refused again',
      repeatDeleteRun.result.rejected === 1 && repeatDeleteRun.result.applied === 0);

    console.log('\n[mixed outcomes and concurrency]');
    const mixedMemberId = crypto.randomUUID();
    const mixedValid = makeEvent(OWNER, 'member', 'INSERT', mixedMemberId, {
      af_no: `TST-${SUFFIX}-MIX`,
      registration_date: '2026-12-04',
      full_name: 'Mixed Package Member',
      branch_id: OWNER.branchId,
    });
    const mixedInvalid = makeEvent(OWNER, 'member', 'INSERT', crypto.randomUUID(), {
      af_no: `TST-${SUFFIX}-BAD`,
      registration_date: '2026-12-04',
      full_name: 'Bad Payload Member',
      branch_id: OWNER.branchId,
      EncoderId: 1,
    });
    const mixedRun = await runPackage([mixedValid, mixedInvalid], OWNER);
    check('a mixed package applies the safe event and rejects the bad one',
      mixedRun.result.applied === 1 && mixedRun.result.rejected === 1, mixedRun.result);

    const raceMemberId = crypto.randomUUID();
    const raceEvent = makeEvent(OWNER, 'member', 'INSERT', raceMemberId, {
      af_no: `TST-${SUFFIX}-RACE`,
      registration_date: '2026-12-05',
      full_name: 'Race Member',
      branch_id: OWNER.branchId,
    });
    const raceManifest = makeManifest([raceEvent], OWNER);
    await staging.stageInboundPackage(pool, {
      manifest: raceManifest,
      plan: makePlan(raceManifest, [raceEvent]),
      receiver: { installationId: OWNER_INSTALLATION, branchId: OWNER.branchId },
    });
    const raceOptions = {
      packageId: raceManifest.packageId,
      ownerBranchId: OWNER.branchId,
      now: NOW,
    };
    const [raceA, raceB] = await Promise.all([
      applier.applyPackage(pool, raceOptions),
      applier.applyPackage(pool, raceOptions),
    ]);
    check('two concurrent applies never process the same event twice',
      [raceA.processed, raceB.processed].sort().join(',') === '0,1' &&
      (raceA.duplicateImport || raceB.duplicateImport),
      { raceA, raceB });
    const [raceRows] = await pool.execute(
      'SELECT COUNT(*) AS cnt FROM members WHERE sync_uuid = ?',
      [raceMemberId]
    );
    check('the raced insert exists exactly once', Number(raceRows[0].cnt) === 1);

    console.log('\n[dry-run preview]');
    const previewMemberId = crypto.randomUUID();
    const previewEvent = makeEvent(KAT, 'member', 'INSERT', previewMemberId, {
      af_no: `TST-${SUFFIX}-PREVIEW`,
      registration_date: '2026-12-06',
      full_name: 'Preview Member',
      branch_id: KAT.branchId,
    });
    const previewManifest = makeManifest([previewEvent], KAT);
    await staging.stageInboundPackage(pool, {
      manifest: previewManifest,
      plan: makePlan(previewManifest, [previewEvent]),
      receiver: { installationId: OWNER_INSTALLATION, branchId: OWNER.branchId },
    });
    const preview = await applier.applyPackage(pool, {
      packageId: previewManifest.packageId,
      ownerBranchId: OWNER.branchId,
      now: NOW,
      dryRun: true,
    });
    check('a dry run reports the would-be result',
      preview.dryRun === true && preview.applied === 1 && preview.packageStatus === 'IMPORTED',
      preview);
    const [previewRows] = await pool.execute(
      'SELECT COUNT(*) AS cnt FROM members WHERE sync_uuid = ?',
      [previewMemberId]
    );
    check('a dry run writes no member row', Number(previewRows[0].cnt) === 0);
    const [previewPackage] = await pool.execute(
      'SELECT status FROM sync_packages WHERE package_id = ?',
      [previewManifest.packageId]
    );
    check('a dry run leaves the package RECEIVED', previewPackage[0].status === 'RECEIVED');
    const [previewInbox] = await pool.execute(
      "SELECT COUNT(*) AS cnt FROM sync_inbox WHERE package_id = ? AND status = 'RECEIVED'",
      [previewManifest.packageId]
    );
    check('a dry run leaves every inbox event RECEIVED',
      Number(previewInbox[0].cnt) === 1);
    const previewApply = await applier.applyPackage(pool, {
      packageId: previewManifest.packageId,
      ownerBranchId: OWNER.branchId,
      now: NOW,
    });
    check('the same package applies normally after a preview',
      previewApply.applied === 1 && previewApply.packageStatus === 'IMPORTED',
      previewApply);

    console.log('\n[package status]');
    const [rejectedPackage] = await pool.execute(
      'SELECT status FROM sync_packages WHERE package_id = ?',
      [orphanRun.manifest.packageId]
    );
    check('a package with no applicable events is REJECTED',
      rejectedPackage[0].status === 'REJECTED');
    const [mixedPackage] = await pool.execute(
      'SELECT status FROM sync_packages WHERE package_id = ?',
      [mixedRun.manifest.packageId]
    );
    check('a partially applied package is IMPORTED',
      mixedPackage[0].status === 'IMPORTED');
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
