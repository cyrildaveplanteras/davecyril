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
const installationMode = require('../src/js/installation-mode');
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
check('the exchange CLI offers the public-identity fingerprint command',
  read('scripts/sync-exchange.js').includes("'fingerprint'")
  && read('scripts/sync-exchange.js').includes('commandFingerprint')
  && read('scripts/sync-exchange.js').includes('fingerprintPublicIdentity'));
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
check('the outbound module routes branch packages by affected member',
  read('src/js/sync-outbound.js').includes('resolveEventRoute'));
check('renewal rules use the installation mode',
  read('main.js').includes('InstallationMode.loadInstallationMode') &&
  read('main.js').includes('BusinessRules.renewalCutoffId'));
check('batch deduction handlers scope to the installation branch',
  read('main.js').includes('mode.completeProfile ? mode.branchId : null'));
check('only the MO branch code selects Main Office legacy rules',
  installationMode.isMainOfficeBranchCode('MO') &&
  !installationMode.isMainOfficeBranchCode('KAT') &&
  !installationMode.isMainOfficeBranchCode(''));
check('branch codes normalize before comparison',
  installationMode.isMainOfficeBranchCode(' mo ') &&
  installationMode.normalizeBranchCode('kat') === 'KAT');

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

async function withTransaction(pool, fn) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
  }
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
    createdAtUtc: '2026-01-01T00:00:00.000Z',
  });
  const identityB = installation.createInstallationIdentity({
    role: 'OWNER',
    branchId: 1,
    branchCode: 'MO',
    deviceId: 'OWNER-MO-01',
    createdAtUtc: '2026-01-01T00:00:00.000Z',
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
    let memberId;
    let memberEventId;
    const conn = await poolA.getConnection();
    try {
      await conn.beginTransaction();
      const [result] = await conn.execute(
        `INSERT INTO members (af_no, registration_date, renewal_date, full_name, branch_id, member_status)
         VALUES (?, '2026-01-05', '2026-12-05', 'Katipunan Rehearsal Member', 2, 'Active')`,
        [afNo]
      );
      memberId = Number(result.insertId);
      const recorded = await syncWrite.recordEntityWrite(conn, {
        entityType: 'member',
        localId: memberId,
        operation: 'INSERT',
        actorUserId: 1,
      });
      memberUuid = recorded.syncUuid;
      memberEventId = recorded.eventId;
      await conn.commit();
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
    check('the branch member gets a sync UUID', /^[0-9a-f-]{36}$/i.test(memberUuid));
    const [outboxBefore] = await poolA.execute(
      'SELECT status FROM sync_outbox WHERE entity_sync_uuid = ? ORDER BY id',
      [memberUuid]
    );
    check('the branch outbox row starts PENDING',
      outboxBefore.length === 1 && outboxBefore[0].status === 'PENDING');

    console.log('\n[branch pilot data: completed remittance, renewal, HDA, death case]');
    const pilot = await withTransaction(poolA, async (tx) => {
      const [remittance] = await tx.execute(
        `INSERT INTO remittances
           ("RemittanceNo","DateDeposit","TotalDeposit","BranchId","PreparedBy","Status")
         VALUES (?,?,?,?,?,?)`,
        ['REM-KAT-202612-0001', '2026-12-10', 450, 2, 'KAT Pilot Encoder', 'Completed']
      );
      const remittanceId = Number(remittance.insertId);
      const [detail] = await tx.execute(
        `INSERT INTO remittance_details
           ("RemittanceId","MemberId","AFNo","MemberName","SalesCoordinator",
            "MF","MSC","HDA","Savings","Total","COM","NetDeposit")
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        [remittanceId, memberId, afNo, 'Katipunan Rehearsal Member', '', 250, 100, 100, 0, 450, 0, 450]
      );
      const detailId = Number(detail.insertId);
      await tx.execute(
        `INSERT INTO commission_transactions
           ("SalesCoordinatorId","MemberId","RemittanceId","RemittanceDetailId","MSCAmount",
            "CommissionRate","CommissionAmount","NetMSCAmount","TransactionDate","Status","MSCDepositCount")
         VALUES (NULL,?,?,?,?,5.00,?,?,?,?,?)`,
        [memberId, remittanceId, detailId, 100, 5, 95, '2026-12-10', 'Completed', 1]
      );
      const [renewal] = await tx.execute(
        `INSERT INTO member_renewals (member_id, remittance_id, remittance_detail_id, mf, renewed_at)
         VALUES (?,?,?,?,?)`,
        [memberId, remittanceId, detailId, 250, '2026-12-10']
      );
      await tx.execute(
        `UPDATE members
            SET renewal_date = '2027-12-10', last_renewed_date = '2026-12-10',
                membership_fee = 250, mf_locked = TRUE, mf_locked_amount = 250,
                mf_locked_at = '2026-12-10', honorary_years_completed = 1
          WHERE "Id" = ?`,
        [memberId]
      );
      const [hda] = await tx.execute(
        'INSERT INTO hda_deductions ("MemberId","Amount","Reason") VALUES (?,?,?)',
        [memberId, 25, 'KAT pilot HDA deduction']
      );
      const [death] = await tx.execute(
        `INSERT INTO death_cases
           ("MemberId","DeceasedName","DateOfDeath","CauseOfDeath","TotalMembersAffected","TotalDeduction")
         VALUES (?,?,?,?,?,?)`,
        [memberId, 'KAT Pilot Death Case', '2026-12-10', 'Individual Deduction', 1, 5]
      );
      const deathCaseId = Number(death.insertId);
      await tx.execute(
        'INSERT INTO damayan_deductions ("DeathCaseId","MemberId","Amount") VALUES (?,?,?)',
        [deathCaseId, memberId, 5]
      );

      // Mirror the desktop save order: the remittance aggregate first, then the
      // renewal ledger row, then the member snapshot that carries the final
      // renewal state. HDA and the death-case aggregate follow in the same save.
      const remittanceEvent = await syncWrite.recordRemittanceWrite(tx, {
        localId: remittanceId,
        operation: 'INSERT',
        actorUserId: 1,
      });
      const renewalEvent = await syncWrite.recordEntityWrite(tx, {
        entityType: 'member_renewal',
        localId: Number(renewal.insertId),
        operation: 'INSERT',
        actorUserId: 1,
      });
      const memberUpdateEvent = await syncWrite.recordEntityWrite(tx, {
        entityType: 'member',
        localId: memberId,
        operation: 'UPDATE',
        actorUserId: 1,
      });
      const hdaEvent = await syncWrite.recordEntityWrite(tx, {
        entityType: 'hda_deduction',
        localId: Number(hda.insertId),
        operation: 'INSERT',
        actorUserId: 1,
      });
      const deathEvent = await syncWrite.recordEntityWrite(tx, {
        entityType: 'death_case',
        localId: deathCaseId,
        operation: 'INSERT',
        actorUserId: 1,
      });

      return {
        remittanceId,
        remittanceUuid: remittanceEvent.syncUuid,
        renewalUuid: renewalEvent.syncUuid,
        hdaUuid: hdaEvent.syncUuid,
        deathUuid: deathEvent.syncUuid,
        eventIds: [
          memberEventId,
          remittanceEvent.eventId,
          renewalEvent.eventId,
          memberUpdateEvent.eventId,
          hdaEvent.eventId,
          deathEvent.eventId,
        ],
      };
    });
    check('the pilot save records six outbox events', pilot.eventIds.length === 6);
    const [pendingRows] = await poolA.execute(
      "SELECT entity_type, status FROM sync_outbox WHERE status = 'PENDING' ORDER BY id"
    );
    check('the package will carry every pilot entity in save order',
      pendingRows.map((row) => row.entity_type).join(',') ===
      ['member', 'remittance', 'member_renewal', 'member', 'hda_deduction', 'death_case'].join(','));
    const [renewalRow] = await poolA.execute(
      "SELECT payload FROM sync_outbox WHERE entity_type = 'member_renewal' ORDER BY id DESC LIMIT 1"
    );
    check('the renewal ledger has no unstamped aggregate-child reference',
      renewalRow[0].payload.remittance_detail_uuid == null &&
      renewalRow[0].payload.remittance_uuid === pilot.remittanceUuid);

    console.log('\n[recipient registration]');
    const ownerRegistration = await dbRegistry.registerPublicKeys(poolA, {
      entries: installation.publicRegistryEntries(identityB),
    });
    check('the branch registers the owner public keys before export',
      ownerRegistration.inserted.length === 2);
    const unregisteredIdentity = installation.createInstallationIdentity({
      role: 'OWNER',
      branchId: 1,
      branchCode: 'MO',
      deviceId: 'UNREGISTERED-MO-01',
    });
    const unregisteredRecipient = outbound.recipientFromPublicIdentity(
      installation.exportPublicIdentity(unregisteredIdentity)
    );
    await rejects('an unregistered recipient bundle is refused',
      () => outbound.createOutboundPackage(poolA, {
        identity: identityA,
        recipient: unregisteredRecipient,
      }));
    const [afterRefusal] = await poolA.execute(
      "SELECT status FROM sync_outbox WHERE status = 'PENDING'"
    );
    check('the refused package leaves every outbox row PENDING', afterRefusal.length === 6);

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
      "SELECT status FROM sync_outbox WHERE status = 'PENDING'"
    );
    check('every outbox row stays PENDING after a failed write',
      afterFailedWrite.length === 6);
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
    check('the package carries every pending pilot event', built.eventCount === 6);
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
      "SELECT status, package_id, attempts FROM sync_outbox WHERE status = 'PACKAGED'"
    );
    check('every outbox row is marked PACKAGED and linked',
      outboxPacked.length === 6 &&
      outboxPacked.every((row) => row.package_id === built.packageId && Number(row.attempts) === 1));
    const [packageRow] = await poolA.execute(
      'SELECT direction, status, from_installation_id, to_installation_id, record_count FROM sync_packages WHERE package_id = ?',
      [built.packageId]
    );
    check('the outbound package row is CREATED',
      packageRow[0].direction === 'OUTBOUND' && packageRow[0].status === 'CREATED');
    check('the outbound package records sender and recipient',
      String(packageRow[0].from_installation_id).toLowerCase() === identityA.installationId &&
      String(packageRow[0].to_installation_id).toLowerCase() === identityB.installationId &&
      Number(packageRow[0].record_count) === 6);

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
      "SELECT status FROM sync_outbox WHERE status = 'SENT'"
    );
    check('every outbox row follows the package to SENT', outboxSent.length === 6);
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
    check('the unwrapped package carries every pilot event', unwrapped.events.length === 6);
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
    check('the package is staged for review',
      staged.ok === true && staged.received === 6);

    const applied = await applyPackage(poolB, {
      packageId,
      ownerBranchId: 1,
      now: '2026-12-12 09:12:00',
    });
    check('the package applies every pilot event',
      applied.packageStatus === 'IMPORTED' &&
      applied.applied === 6 &&
      applied.conflicts === 0 &&
      applied.rejected === 0, applied);
    check('every applied event reports APPLIED',
      applied.events.length === 6 && applied.events.every((event) => event.status === 'APPLIED'));
    const [importedMember] = await poolB.execute(
      'SELECT "Id", af_no, full_name, branch_id, member_status, origin_installation_id FROM members WHERE sync_uuid = ?',
      [memberUuid]
    );
    check('the member is recreated on the owner', importedMember.length === 1);
    check('the member keeps its AF number and branch',
      importedMember[0].af_no === afNo && Number(importedMember[0].branch_id) === 2);
    check('the member attributes its origin to the branch installation',
      String(importedMember[0].origin_installation_id).toLowerCase() === identityA.installationId);

    const [importedRemittance] = await poolB.execute(
      'SELECT "Id", "RemittanceNo", "Status", "BranchId" FROM remittances WHERE sync_uuid = ?',
      [pilot.remittanceUuid]
    );
    check('the completed remittance aggregate is recreated on the owner',
      importedRemittance.length === 1 &&
      importedRemittance[0].RemittanceNo === 'REM-KAT-202612-0001' &&
      importedRemittance[0].Status === 'Completed' &&
      Number(importedRemittance[0].BranchId) === 2);
    const [importedDetails] = await poolB.execute(
      'SELECT * FROM remittance_details WHERE "RemittanceId" = ?',
      [importedRemittance[0].Id]
    );
    check('the aggregate detail resolves the branch member',
      importedDetails.length === 1 &&
      Number(importedDetails[0].MemberId) === Number(importedMember[0].Id) &&
      Number(importedDetails[0].MF) === 250 &&
      Number(importedDetails[0].HDA) === 100);
    const [importedCommissions] = await poolB.execute(
      'SELECT * FROM commission_transactions WHERE "RemittanceId" = ?',
      [importedRemittance[0].Id]
    );
    check('the nested commission is recreated and points at the local detail',
      importedCommissions.length === 1 &&
      Number(importedCommissions[0].RemittanceDetailId) === Number(importedDetails[0].Id) &&
      Number(importedCommissions[0].CommissionAmount) === 5);
    const [importedRenewal] = await poolB.execute(
      'SELECT * FROM member_renewals WHERE sync_uuid = ?',
      [pilot.renewalUuid]
    );
    check('the renewal ledger resolves the local member and remittance',
      importedRenewal.length === 1 &&
      Number(importedRenewal[0].member_id) === Number(importedMember[0].Id) &&
      Number(importedRenewal[0].remittance_id) === Number(importedRemittance[0].Id) &&
      Number(importedRenewal[0].mf) === 250 &&
      importedRenewal[0].remittance_detail_id == null);
    const [updatedMember] = await poolB.execute(
      `SELECT renewal_date, mf_locked, mf_locked_amount, honorary_years_completed
         FROM members WHERE sync_uuid = ?`,
      [memberUuid]
    );
    check('the member snapshot carries the renewal lock and honorary year',
      updatedMember.length === 1 &&
      updatedMember[0].renewal_date != null &&
      updatedMember[0].mf_locked === true &&
      Number(updatedMember[0].mf_locked_amount) === 250 &&
      Number(updatedMember[0].honorary_years_completed) === 1);
    const [importedHda] = await poolB.execute(
      'SELECT * FROM hda_deductions WHERE sync_uuid = ?',
      [pilot.hdaUuid]
    );
    check('the HDA deduction resolves the branch member',
      importedHda.length === 1 &&
      Number(importedHda[0].MemberId) === Number(importedMember[0].Id) &&
      Number(importedHda[0].Amount) === 25);
    const [importedDeath] = await poolB.execute(
      'SELECT * FROM death_cases WHERE sync_uuid = ?',
      [pilot.deathUuid]
    );
    check('the death-case aggregate is recreated',
      importedDeath.length === 1 &&
      Number(importedDeath[0].MemberId) === Number(importedMember[0].Id));
    const [importedDamayan] = await poolB.execute(
      'SELECT * FROM damayan_deductions WHERE "DeathCaseId" = ?',
      [importedDeath[0].Id]
    );
    check('the death-case child resolves the member and gets a fresh UUID',
      importedDamayan.length === 1 &&
      Number(importedDamayan[0].MemberId) === Number(importedMember[0].Id) &&
      importedDamayan[0].sync_uuid != null &&
      String(importedDamayan[0].sync_uuid).toLowerCase() !== pilot.deathUuid);
    check('the owner applier writes no outbox row',
      (await poolB.execute('SELECT COUNT(*) AS cnt FROM sync_outbox'))[0][0].cnt === 0);

    const ack = await acknowledgment.acknowledgePackage(poolB, {
      packageId,
      receivingInstallationId: identityB.installationId,
      receivingBranchId: 1,
    });
    check('the owner acknowledges the package', ack.ok === true && ack.status === 'APPLIED');
    check('the acknowledgment names every imported event',
      ack.acknowledgment.originalPackageId === packageId &&
      ack.acknowledgment.results.length === 6 &&
      ack.acknowledgment.results.every((result) => result.status === 'IMPORTED'));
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
    const ownerRegistry = await dbRegistry.loadRegistry(poolA, { status: 'ACTIVE' });
    check('the branch registry persists the owner public keys', ownerRegistry.length === 2);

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

    const unknownAckEventId = crypto.randomUUID();
    await rejects('an acknowledgment with an unknown event id is rejected',
      () => ackImport.importAcknowledgment(poolA, {
        manifest: ackUnwrapped.manifest,
        acknowledgment: {
          ...ackUnwrapped.acknowledgment,
          results: [
            { ...ackUnwrapped.acknowledgment.results[0], eventId: unknownAckEventId },
            ...ackUnwrapped.acknowledgment.results.slice(1),
          ],
        },
        receiver: { installationId: identityA.installationId, branchId: 2 },
      }));
    const [stillSentRow] = await poolA.execute(
      'SELECT status, ack_event_id FROM sync_packages WHERE package_id = ?',
      [packageId]
    );
    check('a rejected acknowledgment leaves the original package unacknowledged',
      stillSentRow[0].status === 'SENT' && stillSentRow[0].ack_event_id == null);
    const [noAckSummary] = await poolA.execute(
      'SELECT COUNT(*) AS cnt FROM sync_acknowledgments WHERE ack_id = ?',
      [acknowledgmentId]
    );
    check('a rejected acknowledgment stores no summary row',
      Number(noAckSummary[0].cnt) === 0);
    const [ackStillReceived] = await poolA.execute(
      'SELECT status FROM sync_packages WHERE package_id = ?',
      [ackPackageId]
    );
    check('a rejected acknowledgment leaves the inbound acknowledgment package staged',
      ackStillReceived[0].status === 'RECEIVED');
    await rejects('an acknowledgment that omits a packaged event id is rejected',
      () => ackImport.importAcknowledgment(poolA, {
        manifest: ackUnwrapped.manifest,
        acknowledgment: {
          ...ackUnwrapped.acknowledgment,
          results: ackUnwrapped.acknowledgment.results.slice(0, -1),
        },
        receiver: { installationId: identityA.installationId, branchId: 2 },
      }));
    const [stillSentAfterOmission] = await poolA.execute(
      'SELECT status, ack_event_id FROM sync_packages WHERE package_id = ?',
      [packageId]
    );
    check('a rejected incomplete acknowledgment leaves the package unacknowledged',
      stillSentAfterOmission[0].status === 'SENT'
      && stillSentAfterOmission[0].ack_event_id == null);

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
      importedAck.counts.applied === 6, importedAck);
    const [originalRow] = await poolA.execute(
      'SELECT status, ack_event_id FROM sync_packages WHERE package_id = ?',
      [packageId]
    );
    check('the branch outbound package becomes ACKED',
      originalRow[0].status === 'ACKED' &&
      originalRow[0].ack_event_id === acknowledgmentId);
    const [outboxAcked] = await poolA.execute(
      "SELECT status FROM sync_outbox WHERE status = 'ACKED'"
    );
    check('every branch outbox row becomes ACKED', outboxAcked.length === 6);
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
      Number(ackSummary[0].applied_count) === 6);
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
    await rejects('re-importing an acknowledgment with an unknown event id is rejected',
      () => ackImport.importAcknowledgment(poolA, {
        manifest: ackUnwrapped.manifest,
        acknowledgment: {
          ...ackUnwrapped.acknowledgment,
          results: [
            { ...ackUnwrapped.acknowledgment.results[0], eventId: crypto.randomUUID() },
            ...ackUnwrapped.acknowledgment.results.slice(1),
          ],
        },
        receiver: { installationId: identityA.installationId, branchId: 2 },
      }));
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

    console.log('\n[owner -> branch routing]');
    // The owner pool was closed after the inbound import; reopen it. The branch
    // pool still holds the imported member and stays the receiver.
    db.resetPool();
    poolB = await openDatabase(testB);

    const ownerMode = await installationMode.loadInstallationMode(poolB);
    check('the owner profile keeps Main Office legacy rules',
      ownerMode.completeProfile && ownerMode.isMainOffice && ownerMode.branchCode === 'MO');

    const routing = await withTransaction(poolB, async (tx) => {
      // Event that belongs to the owner's own branch: it must not travel.
      const [moMember] = await tx.execute(
        `INSERT INTO members (af_no, registration_date, full_name, branch_id, member_status)
         VALUES ('GH-MO-ROUTE-01', '2026-01-02', 'Owner Only Routing Member', 1, 'Active')`
      );
      const moEvent = await syncWrite.recordEntityWrite(tx, {
        entityType: 'member',
        localId: Number(moMember.insertId),
        operation: 'INSERT',
        actorUserId: 1,
      });

      // Event that belongs to the branch, created by the owner.
      await tx.execute(
        "UPDATE members SET full_name = 'Katipunan Rehearsal Member (routed)' WHERE sync_uuid = ?",
        [memberUuid]
      );
      const katUpdate = await syncWrite.recordEntityWrite(tx, {
        entityType: 'member',
        localId: Number(importedMember[0].Id),
        operation: 'UPDATE',
        actorUserId: 1,
      });

      // Owner-branch remittance header carrying a KAT member. The aggregate is
      // still routable to the branch because its affected member is KAT's.
      const [ownerRemittance] = await tx.execute(
        `INSERT INTO remittances
           ("RemittanceNo","DateDeposit","TotalDeposit","BranchId","PreparedBy","Status")
         VALUES (?,?,?,?,?,?)`,
        ['REM-MO-ROUTE-01', '2026-12-11', 250, 1, 'Owner Routing', 'Completed']
      );
      const [ownerDetail] = await tx.execute(
        `INSERT INTO remittance_details
           ("RemittanceId","MemberId","AFNo","MemberName","SalesCoordinator",
            "MF","MSC","HDA","Savings","Total","COM","NetDeposit")
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        [ownerRemittance.insertId, importedMember[0].Id, afNo,
          'Katipunan Rehearsal Member', '', 250, 0, 0, 0, 250, 0, 250]
      );
      const [ownerRenewal] = await tx.execute(
        `INSERT INTO member_renewals (member_id, remittance_id, remittance_detail_id, mf, renewed_at)
         VALUES (?,?,?,?,?)`,
        [importedMember[0].Id, ownerRemittance.insertId, ownerDetail.insertId, 250, '2026-12-11']
      );
      const ownerRemittanceEvent = await syncWrite.recordRemittanceWrite(tx, {
        localId: Number(ownerRemittance.insertId),
        operation: 'INSERT',
        actorUserId: 1,
      });
      const ownerRenewalEvent = await syncWrite.recordEntityWrite(tx, {
        entityType: 'member_renewal',
        localId: Number(ownerRenewal.insertId),
        operation: 'INSERT',
        actorUserId: 1,
      });

      return {
        moEventId: moEvent.eventId,
        katUpdateId: katUpdate.eventId,
        remittanceEventId: ownerRemittanceEvent.eventId,
        renewalEventId: ownerRenewalEvent.eventId,
      };
    });

    const ownerRecipient = outbound.recipientFromPublicIdentity(
      installation.exportPublicIdentity(identityA)
    );
    let ownerEnvelope = null;
    const ownerBuilt = await outbound.createOutboundPackage(poolB, {
      identity: identityB,
      recipient: ownerRecipient,
      limit: 10,
      now: '2026-12-13T03:00:00.000Z',
      writeEnvelope: ({ envelope: bytes }) => { ownerEnvelope = Buffer.from(bytes); },
    });
    check('the owner packages only events owned by the branch',
      ownerBuilt.ok === true && ownerBuilt.eventCount === 3, ownerBuilt);
    check('the owner reports the skipped own-branch event',
      ownerBuilt.skippedCount === 1);

    const [moPending] = await poolB.execute(
      'SELECT status FROM sync_outbox WHERE event_id = ?',
      [routing.moEventId]
    );
    check('the own-branch event stays PENDING for the owner', moPending[0].status === 'PENDING');
    const [branchRows] = await poolB.execute(
      `SELECT entity_type, status FROM sync_outbox WHERE event_id IN (?,?,?) ORDER BY id`,
      [routing.katUpdateId, routing.remittanceEventId, routing.renewalEventId]
    );
    check('the branch events are packaged in save order',
      branchRows.map((row) => row.entity_type).join(',') ===
      'member,remittance,member_renewal' &&
      branchRows.every((row) => row.status === 'PACKAGED'));

    const ownerInner = envelope.unwrapInnerPackage(ownerEnvelope, {
      recipientPrivateKey: identityA.keys.encryption.privateKey,
    });
    check('the owner package excludes the foreign member event',
      ownerInner.events.length === 3 &&
      !ownerInner.events.some((event) => event.eventId === routing.moEventId));

    // Close the owner pool before reopening the branch (one shared global pool).
    db.resetPool();
    poolB = null;
    poolA = await openDatabase(testA);

    const branchMode = await installationMode.loadInstallationMode(poolA);
    check('the branch profile drops the Main Office cutoff',
      branchMode.completeProfile && !branchMode.isMainOffice && branchMode.branchCode === 'KAT');

    const branchRegistry = await dbRegistry.loadRegistry(poolA, { status: 'ACTIVE' });
    const ownerPlan = planImport({
      header: ownerInner.header,
      manifest: ownerInner.manifest,
      events: ownerInner.events,
      registry: branchRegistry,
      receiver: { role: 'BRANCH', installationId: identityA.installationId, branchId: 2 },
    });
    check('the branch plans the owner package', ownerPlan.ok === true, ownerPlan);

    const ownerSha = crypto.createHash('sha256').update(ownerEnvelope).digest('hex');
    const ownerStaged = await staging.stageInboundPackage(poolA, {
      manifest: ownerInner.manifest,
      plan: ownerPlan,
      receiver: { installationId: identityA.installationId, branchId: 2 },
      file: { fileName: 'mo-20261213-0001.ghsync', fileSha256: ownerSha },
      now: '2026-12-13T03:05:00.000Z',
    });
    check('the branch stages the owner package',
      ownerStaged.ok === true && ownerStaged.received === 3);

    const ownerApplied = await applyPackage(poolA, {
      packageId: ownerInner.manifest.packageId,
      ownerBranchId: 1,
      now: '2026-12-13 11:06:00',
    });
    check('the branch applies the owner package without conflicts',
      ownerApplied.packageStatus === 'IMPORTED' &&
      ownerApplied.applied === 3 &&
      ownerApplied.conflicts === 0 &&
      ownerApplied.rejected === 0, ownerApplied);

    const [ownerRemittanceOnBranch] = await poolA.execute(
      'SELECT "Id", "RemittanceNo", "BranchId" FROM remittances WHERE "RemittanceNo" = ?',
      ['REM-MO-ROUTE-01']
    );
    check('the owner-recorded remittance reaches the branch',
      ownerRemittanceOnBranch.length === 1 &&
      Number(ownerRemittanceOnBranch[0].BranchId) === 1);
    const [ownerRenewalOnBranch] = await poolA.execute(
      `SELECT mr.mf
         FROM member_renewals mr
         JOIN members m ON m."Id" = mr.member_id
         JOIN remittances r ON r."Id" = mr.remittance_id
        WHERE m.sync_uuid = ? AND r."RemittanceNo" = ?`,
      [memberUuid, 'REM-MO-ROUTE-01']
    );
    check('the owner renewal reaches the branch and resolves the local member',
      ownerRenewalOnBranch.length === 1 && Number(ownerRenewalOnBranch[0].mf) === 250);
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
