// Tests for the transactional sync outbox writer.
//
//   node scripts/test-sync-write.js          # static checks only
//   node scripts/test-sync-write.js --db     # run against a disposable DB
//
// The --db mode uses goldenhope_sync_write_test by default and refuses the
// normal goldenhope_db name unless --force is supplied.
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
function handlerBody(source, name) {
  const start = source.indexOf(`ipcMain.handle('${name}'`);
  if (start === -1) return '';
  const next = source.indexOf('ipcMain.handle(', start + 1);
  return source.slice(start, next === -1 ? source.length : next);
}

const syncWrite = require('../src/js/sync-write');
const { CONTRACTS } = require('../src/js/sync-entity-contract');

console.log('\n[static checks]');
check('the writer does not require Electron',
  !read('src/js/sync-write.js').includes("require('electron')"));
check('the writer never enables sync',
  !/sync\.enabled[^\n]*true/i.test(read('src/js/sync-write.js')));
check('main.js loads the outbox writer',
  read('main.js').includes("const SyncWrite = require('./src/js/sync-write')"));
check('main.js records the remittance aggregate',
  read('main.js').includes('SyncWrite.recordRemittanceWrite'));
check('the remittance contract travels as one aggregate',
  CONTRACTS.remittance.aggregate != null &&
  CONTRACTS.remittance.aggregate.details.entityType === 'remittance_detail' &&
  CONTRACTS.remittance.aggregate.details.children.commissions.entityType === 'commission_transaction');
check('draft remittances are mutable and posted ones are append-only',
  CONTRACTS.remittance.appendOnly === true &&
  CONTRACTS.remittance.mutableWhen.column === 'Status' &&
  CONTRACTS.remittance.mutableWhen.values.length === 1 &&
  CONTRACTS.remittance.mutableWhen.values[0] === 'Draft');
check('the applier applies aggregate children inside the event',
  read('src/js/sync-applier.js').includes('applyAggregateChildren'));
check('member, coordinator, branch, and personnel writes emit outbox events',
  ["entityType: 'member'", "entityType: 'branch'", "entityType: 'personnel'"]
    .every((needle) => read('main.js').includes(needle)) &&
  (read('main.js').match(/SyncWrite\.recordEntityWrite/g) || []).length >= 8);
check('the HDA deduction handler records one event per deduction',
  handlerBody(read('main.js'), 'hdaDeduction:bulk').includes("entityType: 'hda_deduction'"));
check('every death-case path records the death-case aggregate',
  ['deathcases:process', 'deduction:bulk', 'deduction:individual']
    .every((name) => handlerBody(read('main.js'), name).includes("entityType: 'death_case'")));
check('damayan children travel only with their death case',
  !read('main.js').includes("entityType: 'damayan_deduction'") &&
  CONTRACTS.death_case.aggregate != null &&
  CONTRACTS.death_case.aggregate.deductions.entityType === 'damayan_deduction' &&
  CONTRACTS.death_case.aggregate.deductions.foreignKey === 'DeathCaseId');
check('death-case handlers stamp the session actor, not the renderer user id',
  ['deathcases:process', 'deduction:bulk', 'deduction:individual']
    .every((name) => handlerBody(read('main.js'), name).includes('actorUserId: g.session.userId')));
check('renewals emit a ledger event and a member snapshot after the remittance',
  read('main.js').includes('return { memberId, renewalId };') &&
  read('main.js').includes("entityType: 'member_renewal'") &&
  read('main.js').indexOf('SyncWrite.recordRemittanceWrite(conn, {') <
  read('main.js').indexOf("entityType: 'member_renewal'"));
check('main.js never enables sync',
  !/sync\.enabled[^\n]*['\"]true['\"]/i.test(read('main.js')));
check('payload timestamps use Philippine wall time',
  syncWrite.formatTimestamp(new Date('2026-12-11T13:00:00.000Z')) === '2026-12-11 21:00:00');
check('date values are normalized to YYYY-MM-DD',
  syncWrite.formatDate(new Date(2026, 11, 1)) === '2026-12-01');
check('numeric values become JSON-safe strings',
  syncWrite.formatValue('numeric', 250.5) === '250.5');
check('booleans stay booleans',
  syncWrite.formatValue('boolean', 1) === true);

if (!process.argv.includes('--db')) {
  console.log('\n(database checks skipped; pass --db to run them)');
  console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAILURE(S) ===`);
  process.exit(failures === 0 ? 0 : 1);
}

const configuredName = process.env.DB_NAME || 'goldenhope_db';
const testName = process.env.SYNC_WRITE_TEST_DB_NAME || 'goldenhope_sync_write_test';
if (testName === 'goldenhope_db' && !process.argv.includes('--force')) {
  console.error('\nRefusing to run against "goldenhope_db". Set SYNC_WRITE_TEST_DB_NAME to a disposable name, or pass --force.');
  process.exit(1);
}
process.env.DB_NAME = testName;

const db = require('../src/js/database');
const { applySchema } = require('../src/js/pg-schema');
const { applySyncSchema } = require('../src/js/pg-sync-schema');
const { applyInboxEvent } = require('../src/js/sync-applier');

const NOW = '2026-12-11 21:00:00';
const INSTALLATION = crypto.randomUUID();
const SUFFIX = `${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`;
const MEMBER_UUID = crypto.randomUUID();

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

async function seedBranch(pool, code, name) {
  const syncUuid = crypto.randomUUID();
  const [result] = await pool.execute(
    `INSERT INTO branches
       ("Code","Name","Address","Status", sync_uuid, record_version,
        origin_branch_id, origin_installation_id, "CreatedAt","UpdatedAt")
     VALUES (?,?,'Test Address','Active',?,1,?,?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
    [code, name, syncUuid, null, INSTALLATION]
  );
  let id = Number(result.insertId);
  if (!id) {
    const [rows] = await pool.execute('SELECT "Id" FROM branches WHERE sync_uuid = ?', [syncUuid]);
    id = Number(rows[0].Id);
  }
  await pool.execute('UPDATE branches SET origin_branch_id = ? WHERE "Id" = ?', [id, id]);
  return id;
}

async function setSetting(pool, key, value) {
  await pool.execute(
    `INSERT INTO app_settings ("SettingKey","SettingValue") VALUES (?,?)
     ON CONFLICT ("SettingKey") DO UPDATE SET "SettingValue" = EXCLUDED."SettingValue"`,
    [key, value]
  );
}

async function loadOutbox(pool, eventId) {
  const [rows] = await pool.execute('SELECT * FROM sync_outbox WHERE event_id = ?', [eventId]);
  return rows[0];
}

function eventFromOutbox(row) {
  return {
    eventId: row.event_id,
    entityType: row.entity_type,
    entitySyncUuid: row.entity_sync_uuid,
    entityLegacyId: row.entity_legacy_id,
    operation: row.operation,
    baseVersion: row.base_version == null ? null : Number(row.base_version),
    payload: row.payload,
    originBranchId: row.origin_branch_id == null ? null : Number(row.origin_branch_id),
    originInstallationId: String(row.origin_installation_id),
  };
}

// The single-DB test harness plays both installations. To apply a source
// UPDATE event to the simulated remote row, point the event at the remote row's
// UUID and business number. Real packages never need this rewrite; the source
// and remote rows already share one UUID.
function rebindAggregateEvent(row, targetUuid, remittanceNo) {
  const payload = JSON.parse(JSON.stringify(row.payload));
  payload.RemittanceNo = remittanceNo;
  for (const detail of payload.details || []) {
    detail.remittance_uuid = targetUuid;
    for (const commission of detail.commissions || []) {
      commission.remittance_uuid = targetUuid;
    }
  }
  return {
    ...eventFromOutbox(row),
    entitySyncUuid: targetUuid,
    payload,
  };
}

async function applyEvent(pool, event, ownerBranchId) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const outcome = await applyInboxEvent(conn, { event, ownerBranchId, now: NOW });
    await conn.commit();
    return outcome;
  } catch (error) {
    await conn.rollback();
    if (error && error.name === 'EventConflict') {
      return { status: 'CONFLICT', reason: error.message };
    }
    throw error;
  } finally {
    conn.release();
  }
}

async function insertMemberWithOutbox(pool, { afNo, fullName, branchId }) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [result] = await conn.execute(
      `INSERT INTO members (af_no, registration_date, full_name, branch_id, member_status)
       VALUES (?, '2026-12-01', ?, ?, 'Active')`,
      [afNo, fullName, branchId]
    );
    const localId = Number(result.insertId);
    const recorded = await syncWrite.recordEntityWrite(conn, {
      entityType: 'member',
      localId,
      operation: 'INSERT',
      actorUserId: 1,
    });
    await conn.commit();
    return { localId, syncUuid: recorded.syncUuid };
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
  }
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
    await setSetting(pool, 'installation.id', INSTALLATION);

    const moId = await seedBranch(pool, 'MO', 'Main Office Test');
    const katId = await seedBranch(pool, 'KAT', 'Katipunan Test');
    await setSetting(pool, 'sync.installation.branch_id', String(katId));

    console.log('\n[insert event]');
    const conn = await pool.getConnection();
    let insertResult;
    try {
      await conn.beginTransaction();
      const [result] = await conn.execute(
        `INSERT INTO members
           (af_no, registration_date, renewal_date, district, membership_status,
            membership_fee, msc, overall_payment, full_name, branch_id, member_status,
            contact_no)
         VALUES (?, '2026-12-01', '2027-12-01', 'Test District', 'Regular',
                 350, 300, 650, 'Outbox Test Member', ?, 'Active', '09000000000')`,
        [`WRT-${SUFFIX}-001`, katId]
      );
      insertResult = await syncWrite.recordEntityWrite(conn, {
        entityType: 'member',
        localId: Number(result.insertId),
        operation: 'INSERT',
        actorUserId: 1,
      });
      await conn.commit();
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }

    const memberId = insertResult.localId;
    const [memberRows] = await pool.execute('SELECT * FROM members WHERE "Id" = ?', [memberId]);
    check('the row receives a sync UUID', String(memberRows[0].sync_uuid).toLowerCase() === insertResult.syncUuid);
    check('the row records its origin installation',
      String(memberRows[0].origin_installation_id).toLowerCase() === INSTALLATION);
    check('the row records the installation branch as origin',
      Number(memberRows[0].origin_branch_id) === katId);
    check('the row keeps record version 1', Number(memberRows[0].record_version) === 1);
    check('the event id is returned', /^[0-9a-f-]{36}$/i.test(insertResult.eventId));

    const insertEvent = await loadOutbox(pool, insertResult.eventId);
    check('exactly one outbox row is written', insertEvent != null);
    check('the outbox operation is INSERT', insertEvent.operation === 'INSERT');
    check('the outbox stores the entity UUID',
      String(insertEvent.entity_sync_uuid).toLowerCase() === insertResult.syncUuid);
    check('the outbox stores the local legacy id', Number(insertEvent.entity_legacy_id) === memberId);
    check('the payload carries business columns',
      insertEvent.payload.af_no === `WRT-${SUFFIX}-001` &&
      insertEvent.payload.full_name === 'Outbox Test Member' &&
      Number(insertEvent.payload.branch_id) === katId);
    check('the payload never carries local user columns',
      !('CreatedBy' in insertEvent.payload) && !('updated_by' in insertEvent.payload));
    check('the payload never carries the local integer primary key',
      !('Id' in insertEvent.payload));
    check('the payload carries the creation timestamp', typeof insertEvent.payload.createdAt === 'string');
    check('the outbox records the origin branch and installation',
      Number(insertEvent.origin_branch_id) === katId &&
      String(insertEvent.origin_installation_id).toLowerCase() === INSTALLATION);

    console.log('\n[round-trip through the applier]');
    await pool.execute('DELETE FROM members WHERE "Id" = ?', [memberId]);
    const applyConn = await pool.getConnection();
    let applied;
    try {
      await applyConn.beginTransaction();
      applied = await applyInboxEvent(applyConn, {
        event: eventFromOutbox(insertEvent),
        ownerBranchId: moId,
        now: NOW,
      });
      await applyConn.commit();
    } catch (error) {
      await applyConn.rollback();
      throw error;
    } finally {
      applyConn.release();
    }
    check('the outbox event applies cleanly', applied.status === 'APPLIED', applied);
    const [roundTrip] = await pool.execute('SELECT * FROM members WHERE sync_uuid = ?', [insertResult.syncUuid]);
    check('the round-trip recreates one row', roundTrip.length === 1);
    check('the round-trip preserves business values', roundTrip[0].full_name === 'Outbox Test Member');
    check('the round-trip preserves the AF number', roundTrip[0].af_no === `WRT-${SUFFIX}-001`);
    const roundTripId = Number(roundTrip[0].Id);

    console.log('\n[update event]');
    let updateResult;
    const updateConn = await pool.getConnection();
    try {
      await updateConn.beginTransaction();
      await updateConn.execute(
        'UPDATE members SET full_name = ?, msc = ? WHERE "Id" = ?',
        ['Outbox Updated Member', 350, roundTripId]
      );
      updateResult = await syncWrite.recordEntityWrite(updateConn, {
        entityType: 'member',
        localId: roundTripId,
        operation: 'UPDATE',
        actorUserId: 1,
      });
      await updateConn.commit();
    } catch (error) {
      await updateConn.rollback();
      throw error;
    } finally {
      updateConn.release();
    }
    check('the update reuses the same sync UUID', updateResult.syncUuid === insertResult.syncUuid);
    check('the local record version advances', updateResult.recordVersion === 2);
    check('the update event carries the previous version as its base',
      updateResult.baseVersion === 1);
    const [updatedRow] = await pool.execute('SELECT * FROM members WHERE "Id" = ?', [roundTripId]);
    check('the database row version advances', Number(updatedRow[0].record_version) === 2);
    const updateEvent = await loadOutbox(pool, updateResult.eventId);
    check('the update payload carries the new values',
      updateEvent.payload.full_name === 'Outbox Updated Member' &&
      Number(updateEvent.payload.msc) === 350);
    check('the update payload is a full row snapshot',
      updateEvent.payload.af_no === `WRT-${SUFFIX}-001` &&
      updateEvent.payload.registration_date === '2026-12-01');

    console.log('\n[delete event]');
    let deleteResult;
    const deleteConn = await pool.getConnection();
    try {
      await deleteConn.beginTransaction();
      deleteResult = await syncWrite.recordEntityWrite(deleteConn, {
        entityType: 'member',
        localId: roundTripId,
        operation: 'DELETE',
        actorUserId: 1,
      });
      await deleteConn.execute('DELETE FROM members WHERE "Id" = ?', [roundTripId]);
      await deleteConn.commit();
    } catch (error) {
      await deleteConn.rollback();
      throw error;
    } finally {
      deleteConn.release();
    }
    check('the delete reuses the same sync UUID', deleteResult.syncUuid === insertResult.syncUuid);
    const deleteEvent = await loadOutbox(pool, deleteResult.eventId);
    check('the delete payload is empty', Object.keys(deleteEvent.payload).length === 0);
    const [deletedCount] = await pool.execute('SELECT COUNT(*) AS cnt FROM members WHERE "Id" = ?', [roundTripId]);
    check('the caller-controlled delete is preserved', Number(deletedCount[0].cnt) === 0);

    console.log('\n[remittance aggregate insert]');
    const aggMember = await insertMemberWithOutbox(pool, {
      afNo: `WRT-${SUFFIX}-AGG`,
      fullName: 'Aggregate Member',
      branchId: katId,
    });
    const remitNo = `WRT-REM-${SUFFIX}-0001`;
    let remitId;
    let remitInsert;
    const remitConn = await pool.getConnection();
    try {
      await remitConn.beginTransaction();
      const [header] = await remitConn.execute(
        `INSERT INTO remittances
           ("RemittanceNo","DateDeposit","TotalDeposit","PreparedBy","BranchId","Status")
         VALUES (?, '2026-12-10', 600, 'Test Encoder', ?, 'Draft')`,
        [remitNo, katId]
      );
      remitId = Number(header.insertId);
      await remitConn.execute(
        `INSERT INTO remittance_details
           ("RemittanceId","MemberId","AFNo","MemberName","SalesCoordinator",
            "MF","MSC","HDA","Savings","Total","COM","NetDeposit")
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        [remitId, aggMember.localId, `WRT-${SUFFIX}-AGG`, 'Aggregate Member', '',
          0, 500, 0, 0, 500, 25, 475]
      );
      await remitConn.execute(
        `INSERT INTO remittance_details
           ("RemittanceId","MemberId","AFNo","MemberName","SalesCoordinator",
            "MF","MSC","HDA","Savings","Total","COM","NetDeposit")
         VALUES (?,NULL,?,?,?,?,?,?,?,?,?,?)`,
        [remitId, `WRT-${SUFFIX}-WALKIN`, 'Walk-in Member', '',
          0, 100, 50, 0, 150, 5, 145]
      );
      remitInsert = await syncWrite.recordRemittanceWrite(remitConn, {
        localId: remitId,
        operation: 'INSERT',
        actorUserId: 1,
      });
      await remitConn.commit();
    } catch (error) {
      await remitConn.rollback();
      throw error;
    } finally {
      remitConn.release();
    }
    check('the remittance insert assigns a sync UUID', /^[0-9a-f-]{36}$/i.test(remitInsert.syncUuid));
    const remitInsertRow = await loadOutbox(pool, remitInsert.eventId);
    const insertDetails = remitInsertRow.payload.details || [];
    check('one remittance event carries every detail row', insertDetails.length === 2, insertDetails.length);
    check('the remittance payload never carries local user ids',
      !('PreparedById' in remitInsertRow.payload) &&
      !('VerifiedById' in remitInsertRow.payload) &&
      !('CreatedBy' in remitInsertRow.payload));
    check('the remittance payload never carries the local integer key',
      !('Id' in remitInsertRow.payload) && !('RemittanceId' in remitInsertRow.payload));
    check('each detail points at the parent UUID',
      insertDetails.every((detail) => detail.remittance_uuid === remitInsert.syncUuid));
    check('the linked detail carries the member UUID',
      insertDetails[0].member_uuid === aggMember.syncUuid);
    check('an unlinked detail keeps a null member reference',
      insertDetails[1].member_uuid == null);
    check('a draft insert carries no commissions',
      insertDetails.every((detail) => (detail.commissions || []).length === 0));
    check('detail timestamps are carried as wall time',
      insertDetails.every((detail) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(detail.createdAt)));

    await pool.execute('DELETE FROM remittance_details WHERE "RemittanceId" = ?', [remitId]);
    await pool.execute('DELETE FROM remittances WHERE "Id" = ?', [remitId]);
    const insertOutcome = await applyEvent(pool, eventFromOutbox(remitInsertRow), moId);
    check('the remittance aggregate applies as one event', insertOutcome.status === 'APPLIED', insertOutcome);
    const [remoteHeader] = await pool.execute(
      'SELECT * FROM remittances WHERE sync_uuid = ?',
      [remitInsert.syncUuid]
    );
    check('the remote header is recreated', remoteHeader.length === 1);
    check('the remote retains the business number and draft status',
      remoteHeader[0].RemittanceNo === remitNo && remoteHeader[0].Status === 'Draft');
    check('the remote total is the aggregate total', Number(remoteHeader[0].TotalDeposit) === 600);
    const [remoteDetails] = await pool.execute(
      'SELECT * FROM remittance_details WHERE "RemittanceId" = ? ORDER BY "Id"',
      [remoteHeader[0].Id]
    );
    check('both detail rows are recreated', remoteDetails.length === 2);
    check('the linked detail resolves the member locally',
      Number(remoteDetails[0].MemberId) === aggMember.localId);
    check('the unlinked detail keeps a null member', remoteDetails[1].MemberId == null);

    console.log('\n[remittance aggregate draft update]');
    const sourceNo = `WRT-REM-${SUFFIX}-0002`;
    let sourceId;
    let sourceInsert;
    let sourceUpdate;
    const sourceConn = await pool.getConnection();
    try {
      await sourceConn.beginTransaction();
      const [sourceHeader] = await sourceConn.execute(
        `INSERT INTO remittances
           ("RemittanceNo","DateDeposit","TotalDeposit","PreparedBy","BranchId","Status")
         VALUES (?, '2026-12-10', 300, 'Draft Encoder', ?, 'Draft')`,
        [sourceNo, katId]
      );
      sourceId = Number(sourceHeader.insertId);
      await sourceConn.execute(
        `INSERT INTO remittance_details
           ("RemittanceId","MemberId","AFNo","MemberName","MF","MSC","HDA","Savings","Total","COM","NetDeposit")
         VALUES (?,?,?,'Aggregate Member',0,300,0,0,300,15,285)`,
        [sourceId, aggMember.localId, `WRT-${SUFFIX}-AGG`]
      );
      sourceInsert = await syncWrite.recordRemittanceWrite(sourceConn, {
        localId: sourceId,
        operation: 'INSERT',
        actorUserId: 1,
      });
      await sourceConn.execute(
        'UPDATE remittances SET "TotalDeposit" = 350, "PreparedBy" = ? WHERE "Id" = ?',
        ['Updated Encoder', sourceId]
      );
      await sourceConn.execute('DELETE FROM remittance_details WHERE "RemittanceId" = ?', [sourceId]);
      await sourceConn.execute(
        `INSERT INTO remittance_details
           ("RemittanceId","MemberId","AFNo","MemberName","MF","MSC","HDA","Savings","Total","COM","NetDeposit")
         VALUES (?,?,?,'Aggregate Member',0,350,0,0,350,17.5,332.5)`,
        [sourceId, aggMember.localId, `WRT-${SUFFIX}-AGG2`]
      );
      sourceUpdate = await syncWrite.recordRemittanceWrite(sourceConn, {
        localId: sourceId,
        operation: 'UPDATE',
        actorUserId: 1,
      });
      await sourceConn.commit();
    } catch (error) {
      await sourceConn.rollback();
      throw error;
    } finally {
      sourceConn.release();
    }
    check('the draft update starts from version 1', sourceUpdate.baseVersion === 1);
    check('the draft update reuses the source remittance UUID', sourceUpdate.syncUuid === sourceInsert.syncUuid);
    const sourceUpdateRow = await loadOutbox(pool, sourceUpdate.eventId);
    check('the update carries the replacement detail set',
      (sourceUpdateRow.payload.details || []).length === 1 &&
      sourceUpdateRow.payload.details[0].AFNo === `WRT-${SUFFIX}-AGG2`);
    check('the draft update is still marked Draft', sourceUpdateRow.payload.Status === 'Draft');
    const reboundUpdate = rebindAggregateEvent(sourceUpdateRow, remitInsert.syncUuid, remitNo);
    const draftOutcome = await applyEvent(pool, reboundUpdate, moId);
    check('a draft remittance update is applied', draftOutcome.status === 'APPLIED', draftOutcome);
    const [draftHeader] = await pool.execute(
      'SELECT * FROM remittances WHERE sync_uuid = ?',
      [remitInsert.syncUuid]
    );
    check('the draft update advances the remote version', Number(draftHeader[0].record_version) === 2);
    check('the draft update replaces the remote total', Number(draftHeader[0].TotalDeposit) === 350);
    const [draftDetails] = await pool.execute(
      'SELECT * FROM remittance_details WHERE "RemittanceId" = ?',
      [draftHeader[0].Id]
    );
    check('the draft update replaces the remote detail set',
      draftDetails.length === 1 && draftDetails[0].AFNo === `WRT-${SUFFIX}-AGG2`);

    console.log('\n[remittance completion and append-only]');
    let sourceComplete;
    const completeConn = await pool.getConnection();
    try {
      await completeConn.beginTransaction();
      await completeConn.execute(
        'UPDATE remittances SET "TotalDeposit" = 500, "Status" = \'Completed\', "PreparedBy" = ? WHERE "Id" = ?',
        ['Final Encoder', sourceId]
      );
      await completeConn.execute('DELETE FROM remittance_details WHERE "RemittanceId" = ?', [sourceId]);
      const [detail] = await completeConn.execute(
        `INSERT INTO remittance_details
           ("RemittanceId","MemberId","AFNo","MemberName","MF","MSC","HDA","Savings","Total","COM","NetDeposit")
         VALUES (?,?,?,'Aggregate Member',0,500,0,0,500,25,475)`,
        [sourceId, aggMember.localId, `WRT-${SUFFIX}-FINAL`]
      );
      await completeConn.execute(
        `INSERT INTO commission_transactions
           ("SalesCoordinatorId","MemberId","RemittanceId","RemittanceDetailId","MSCAmount",
            "CommissionRate","CommissionAmount","NetMSCAmount","TransactionDate","Status","MSCDepositCount")
         VALUES (NULL,?,?,?,?,5.00,?,?, '2026-12-10','Completed',1)`,
        [aggMember.localId, sourceId, detail.insertId, 500, 25, 475]
      );
      sourceComplete = await syncWrite.recordRemittanceWrite(completeConn, {
        localId: sourceId,
        operation: 'UPDATE',
        actorUserId: 1,
      });
      await completeConn.commit();
    } catch (error) {
      await completeConn.rollback();
      throw error;
    } finally {
      completeConn.release();
    }
    check('the completion update starts from version 2', sourceComplete.baseVersion === 2);
    const sourceCompleteRow = await loadOutbox(pool, sourceComplete.eventId);
    const completedDetails = sourceCompleteRow.payload.details || [];
    check('the completion carries the posted status', sourceCompleteRow.payload.Status === 'Completed');
    check('the completion carries the commission row',
      completedDetails.length === 1 && (completedDetails[0].commissions || []).length === 1);
    const reboundComplete = rebindAggregateEvent(sourceCompleteRow, remitInsert.syncUuid, remitNo);
    const completeOutcome = await applyEvent(pool, reboundComplete, moId);
    check('a draft-to-completed update is applied', completeOutcome.status === 'APPLIED', completeOutcome);
    const [completedHeader] = await pool.execute(
      'SELECT * FROM remittances WHERE sync_uuid = ?',
      [remitInsert.syncUuid]
    );
    check('the remote is now posted', completedHeader[0].Status === 'Completed');
    check('the completion advances the remote version', Number(completedHeader[0].record_version) === 3);
    const [completedDetailsRemote] = await pool.execute(
      'SELECT * FROM remittance_details WHERE "RemittanceId" = ?',
      [completedHeader[0].Id]
    );
    const [remoteCommissions] = await pool.execute(
      'SELECT * FROM commission_transactions WHERE "RemittanceId" = ?',
      [completedHeader[0].Id]
    );
    check('the posted detail is present once', completedDetailsRemote.length === 1);
    check('the commission row is recreated', remoteCommissions.length === 1);
    check('the commission values are preserved',
      Number(remoteCommissions[0].CommissionAmount) === 25 &&
      Number(remoteCommissions[0].NetMSCAmount) === 475 &&
      Number(remoteCommissions[0].MSCDepositCount) === 1);
    check('the commission points at the local detail row',
      Number(remoteCommissions[0].RemittanceDetailId) === Number(completedDetailsRemote[0].Id));
    check('local user columns stay null on the remote commission',
      remoteCommissions[0].EncoderId == null);

    let resave;
    const resaveConn = await pool.getConnection();
    try {
      await resaveConn.beginTransaction();
      await resaveConn.execute(
        'UPDATE remittances SET "TotalDeposit" = 999 WHERE "Id" = ?',
        [sourceId]
      );
      resave = await syncWrite.recordRemittanceWrite(resaveConn, {
        localId: sourceId,
        operation: 'UPDATE',
        actorUserId: 1,
      });
      await resaveConn.commit();
    } catch (error) {
      await resaveConn.rollback();
      throw error;
    } finally {
      resaveConn.release();
    }
    const resaveRow = await loadOutbox(pool, resave.eventId);
    check('re-saving a posted remittance still records the attempt', resave.baseVersion === 3);
    const reboundResave = rebindAggregateEvent(resaveRow, remitInsert.syncUuid, remitNo);
    const resaveOutcome = await applyEvent(pool, reboundResave, moId);
    check('a posted remittance update becomes a conflict',
      resaveOutcome.status === 'CONFLICT', resaveOutcome);
    const [postedAfterResave] = await pool.execute(
      'SELECT * FROM remittances WHERE sync_uuid = ?',
      [remitInsert.syncUuid]
    );
    check('the posted remittance is never overwritten',
      Number(postedAfterResave[0].TotalDeposit) === 500 &&
      Number(postedAfterResave[0].record_version) === 3);

    console.log('\n[HDA deduction event]');
    const deathMember = await insertMemberWithOutbox(pool, {
      afNo: `WRT-${SUFFIX}-DEATH`,
      fullName: 'Death Aggregate Member',
      branchId: katId,
    });
    let hdaRecord;
    const hdaConn = await pool.getConnection();
    try {
      await hdaConn.beginTransaction();
      const [hdaResult] = await hdaConn.execute(
        'INSERT INTO hda_deductions ("MemberId","Amount","Reason") VALUES (?,?,?)',
        [aggMember.localId, 10, 'WRT HDA deduction']
      );
      hdaRecord = await syncWrite.recordEntityWrite(hdaConn, {
        entityType: 'hda_deduction',
        localId: Number(hdaResult.insertId),
        operation: 'INSERT',
        actorUserId: 1,
      });
      await hdaConn.commit();
    } catch (error) {
      await hdaConn.rollback();
      throw error;
    } finally {
      hdaConn.release();
    }
    const hdaRow = await loadOutbox(pool, hdaRecord.eventId);
    check('an HDA deduction emits its own event', hdaRow.entity_type === 'hda_deduction');
    check('the HDA payload carries the member UUID and amount',
      hdaRow.payload.member_uuid === aggMember.syncUuid &&
      Number(hdaRow.payload.Amount) === 10 &&
      hdaRow.payload.Reason === 'WRT HDA deduction');
    const hdaOutcome = await applyEvent(pool, eventFromOutbox(hdaRow), moId);
    check('the HDA event applies', hdaOutcome.status === 'APPLIED', hdaOutcome);
    const [remoteHda] = await pool.execute(
      'SELECT * FROM hda_deductions WHERE sync_uuid = ?', [hdaRecord.syncUuid]
    );
    check('the HDA row resolves the member locally',
      remoteHda.length === 1 && Number(remoteHda[0].MemberId) === aggMember.localId);

    console.log('\n[death case aggregate]');
    let deathRecord;
    let deathCaseId;
    let deathCaseSyncUuid;
    const deathConn = await pool.getConnection();
    try {
      await deathConn.beginTransaction();
      const [dcResult] = await deathConn.execute(
        `INSERT INTO death_cases
           ("MemberId","DeceasedName","DateOfDeath","TotalMembersAffected","TotalDeduction")
         VALUES (NULL,?,?,?,?)`,
        ['WRT Aggregate Death', '2026-12-01', 2, 10]
      );
      deathCaseId = Number(dcResult.insertId);
      await deathConn.execute(
        `INSERT INTO damayan_deductions ("DeathCaseId","MemberId","Amount")
         VALUES (?,?,?),(?,?,?)`,
        [deathCaseId, aggMember.localId, 5, deathCaseId, deathMember.localId, 5]
      );
      deathRecord = await syncWrite.recordEntityWrite(deathConn, {
        entityType: 'death_case',
        localId: deathCaseId,
        operation: 'INSERT',
        actorUserId: 1,
      });
      deathCaseSyncUuid = deathRecord.syncUuid;
      await deathConn.commit();
    } catch (error) {
      await deathConn.rollback();
      throw error;
    } finally {
      deathConn.release();
    }
    const deathRow = await loadOutbox(pool, deathRecord.eventId);
    const deathChildren = deathRow.payload.deductions || [];
    check('one death-case event carries every deduction', deathChildren.length === 2);
    check('each deduction points at the death-case UUID',
      deathChildren.every((child) => child.death_case_uuid === deathCaseSyncUuid));
    check('the deduction set is explicit',
      deathChildren.map((child) => child.member_uuid).sort().join(',') ===
      [aggMember.syncUuid, deathMember.syncUuid].sort().join(','));
    const [damayanOutbox] = await pool.execute(
      "SELECT COUNT(*) AS cnt FROM sync_outbox WHERE entity_type = 'damayan_deduction'"
    );
    check('children never get their own outbox events', Number(damayanOutbox[0].cnt) === 0);
    const [sourceChildren] = await pool.execute(
      'SELECT sync_uuid FROM damayan_deductions WHERE "DeathCaseId" = ?', [deathCaseId]
    );
    check('local children keep their aggregate-owned UUIDs unstamped',
      sourceChildren.length === 2 && sourceChildren.every((row) => row.sync_uuid == null));
    await pool.execute('DELETE FROM damayan_deductions WHERE "DeathCaseId" = ?', [deathCaseId]);
    await pool.execute('DELETE FROM death_cases WHERE "Id" = ?', [deathCaseId]);
    const deathOutcome = await applyEvent(pool, eventFromOutbox(deathRow), moId);
    check('the death-case aggregate applies as one event', deathOutcome.status === 'APPLIED', deathOutcome);
    const [remoteDeath] = await pool.execute(
      'SELECT * FROM death_cases WHERE sync_uuid = ?', [deathCaseSyncUuid]
    );
    check('the remote death case exists', remoteDeath.length === 1);
    const [remoteDeductions] = await pool.execute(
      'SELECT * FROM damayan_deductions WHERE "DeathCaseId" = ? ORDER BY "Id"', [remoteDeath[0].Id]
    );
    check('both deductions are recreated', remoteDeductions.length === 2);
    check('the recreated deductions resolve local members',
      remoteDeductions.some((row) => Number(row.MemberId) === aggMember.localId) &&
      remoteDeductions.some((row) => Number(row.MemberId) === deathMember.localId));
    check('the recreated deductions receive fresh local UUIDs',
      remoteDeductions.every((row) => row.sync_uuid != null && row.sync_uuid !== deathCaseSyncUuid));

    console.log('\n[member renewal event]');
    let renewalRecord;
    let renewalId;
    let renewalDetailId;
    const renewalConn = await pool.getConnection();
    try {
      await renewalConn.beginTransaction();
      const [renewalDetailResult] = await renewalConn.execute(
        `INSERT INTO remittance_details ("RemittanceId","AFNo","MemberName","MF")
         VALUES (?,?,?,?)`,
        [sourceId, `WRT-${SUFFIX}-REN`, 'Renewal Member', 250]
      );
      renewalDetailId = Number(renewalDetailResult.insertId);
      const [renewalResult] = await renewalConn.execute(
        'INSERT INTO member_renewals (member_id, remittance_id, remittance_detail_id, mf, renewed_at) VALUES (?,?,?,?,?)',
        [deathMember.localId, sourceId, renewalDetailId, 250, '2026-12-01']
      );
      renewalId = Number(renewalResult.insertId);
      renewalRecord = await syncWrite.recordEntityWrite(renewalConn, {
        entityType: 'member_renewal',
        localId: renewalId,
        operation: 'INSERT',
        actorUserId: 1,
      });
      await renewalConn.commit();
    } catch (error) {
      await renewalConn.rollback();
      throw error;
    } finally {
      renewalConn.release();
    }
    const renewalRow = await loadOutbox(pool, renewalRecord.eventId);
    check('the renewal payload carries member and remittance UUIDs',
      renewalRow.payload.member_uuid === deathMember.syncUuid &&
      renewalRow.payload.remittance_uuid === sourceInsert.syncUuid);
    check('an optional unstamped aggregate-child reference travels as null',
      Object.prototype.hasOwnProperty.call(renewalRow.payload, 'remittance_detail_uuid') &&
      renewalRow.payload.remittance_detail_uuid == null);
    check('the renewal payload carries the ledger values',
      Number(renewalRow.payload.mf) === 250 &&
      renewalRow.payload.renewed_at === '2026-12-01');
    await pool.execute('DELETE FROM member_renewals WHERE id = ?', [renewalId]);
    const renewalOutcome = await applyEvent(pool, eventFromOutbox(renewalRow), moId);
    check('the renewal event applies', renewalOutcome.status === 'APPLIED', renewalOutcome);
    const [remoteRenewal] = await pool.execute(
      'SELECT * FROM member_renewals WHERE sync_uuid = ?', [renewalRecord.syncUuid]
    );
    check('the renewal resolves local member and remittance ids',
      remoteRenewal.length === 1 &&
      Number(remoteRenewal[0].member_id) === deathMember.localId &&
      Number(remoteRenewal[0].remittance_id) === sourceId);
    check('the remote renewal has no local detail id',
      remoteRenewal[0].remittance_detail_id == null);
    await pool.execute('DELETE FROM remittance_details WHERE "Id" = ?', [renewalDetailId]);

    console.log('\n[atomicity]');
    await pool.execute('DROP TRIGGER IF EXISTS goldenhope_test_outbox_fail ON sync_outbox');
    await pool.execute('DROP FUNCTION IF EXISTS goldenhope_test_outbox_fail()');
    await pool.execute(`CREATE OR REPLACE FUNCTION goldenhope_test_outbox_fail() RETURNS trigger AS $body$
      BEGIN
        IF (NEW.entity_type = 'member' AND NEW.payload->>'af_no' LIKE 'ATOMIC-MEMBER-%')
           OR (NEW.entity_type = 'remittance' AND NEW.payload->>'RemittanceNo' LIKE 'ATOMIC-REM-%') THEN
          RAISE EXCEPTION 'forced outbox failure for atomicity test';
        END IF;
        RETURN NEW;
      END;
      $body$ LANGUAGE plpgsql`);
    await pool.execute(
      'CREATE TRIGGER goldenhope_test_outbox_fail BEFORE INSERT ON sync_outbox '
      + 'FOR EACH ROW EXECUTE FUNCTION goldenhope_test_outbox_fail()'
    );
    try {
      const atomicMemberAf = `ATOMIC-MEMBER-${SUFFIX}`;
      const atomicMemberConn = await pool.getConnection();
      let memberFailed = false;
      try {
        await atomicMemberConn.beginTransaction();
        const [memberResult] = await atomicMemberConn.execute(
          `INSERT INTO members (af_no, registration_date, full_name, branch_id, member_status)
           VALUES (?, '2026-12-01', 'Atomicity Member', ?, 'Active')`,
          [atomicMemberAf, katId]
        );
        await syncWrite.recordEntityWrite(atomicMemberConn, {
          entityType: 'member',
          localId: Number(memberResult.insertId),
          operation: 'INSERT',
        });
        await atomicMemberConn.commit();
      } catch (_) {
        memberFailed = true;
        await atomicMemberConn.rollback();
      } finally {
        atomicMemberConn.release();
      }
      check('an outbox failure aborts the member transaction', memberFailed);
      const [atomicMembers] = await pool.execute(
        'SELECT COUNT(*) AS cnt FROM members WHERE af_no = ?',
        [atomicMemberAf]
      );
      check('the member row is rolled back with its event', Number(atomicMembers[0].cnt) === 0);

      const atomicRemitNo = `ATOMIC-REM-${SUFFIX}`;
      const atomicRemitConn = await pool.getConnection();
      let remittanceFailed = false;
      try {
        await atomicRemitConn.beginTransaction();
        const [atomicHeader] = await atomicRemitConn.execute(
          `INSERT INTO remittances
             ("RemittanceNo","DateDeposit","TotalDeposit","BranchId","Status")
           VALUES (?, '2026-12-10', 100, ?, 'Draft')`,
          [atomicRemitNo, katId]
        );
        await atomicRemitConn.execute(
          `INSERT INTO remittance_details
             ("RemittanceId","AFNo","MemberName","MSC","Total","COM","NetDeposit")
           VALUES (?, ?, 'Atomicity Member', 100, 100, 5, 95)`,
          [atomicHeader.insertId, `ATOMIC-${SUFFIX}`]
        );
        await syncWrite.recordRemittanceWrite(atomicRemitConn, {
          localId: Number(atomicHeader.insertId),
          operation: 'INSERT',
        });
        await atomicRemitConn.commit();
      } catch (_) {
        remittanceFailed = true;
        await atomicRemitConn.rollback();
      } finally {
        atomicRemitConn.release();
      }
      check('an outbox failure aborts the remittance transaction', remittanceFailed);
      const [atomicRemits] = await pool.execute(
        'SELECT COUNT(*) AS cnt FROM remittances WHERE "RemittanceNo" = ?',
        [atomicRemitNo]
      );
      const [atomicDetails] = await pool.execute(
        'SELECT COUNT(*) AS cnt FROM remittance_details WHERE "AFNo" = ?',
        [`ATOMIC-${SUFFIX}`]
      );
      check('the remittance and its details are rolled back',
        Number(atomicRemits[0].cnt) === 0 && Number(atomicDetails[0].cnt) === 0);
    } finally {
      await pool.execute('DROP TRIGGER IF EXISTS goldenhope_test_outbox_fail ON sync_outbox');
      await pool.execute('DROP FUNCTION IF EXISTS goldenhope_test_outbox_fail()');
    }

    console.log('\n[schema gate]');
    await setSetting(pool, 'sync.schema.enabled', 'false');
    const gatedConn = await pool.getConnection();
    let gated;
    let gatedId;
    try {
      await gatedConn.beginTransaction();
      const [result] = await gatedConn.execute(
        `INSERT INTO members (af_no, registration_date, full_name, branch_id, member_status)
         VALUES (?, '2026-12-02', 'Gated Member', ?, 'Active')`,
        [`WRT-${SUFFIX}-002`, katId]
      );
      gatedId = Number(result.insertId);
      gated = await syncWrite.recordEntityWrite(gatedConn, {
        entityType: 'member',
        localId: gatedId,
        operation: 'INSERT',
      });
      await gatedConn.commit();
    } catch (error) {
      await gatedConn.rollback();
      throw error;
    } finally {
      gatedConn.release();
    }
    check('a disabled sync schema skips the writer', gated.skipped === true && gated.reason === 'SYNC_SCHEMA_DISABLED');
    const [gatedRow] = await pool.execute('SELECT sync_uuid FROM members WHERE "Id" = ?', [gatedId]);
    check('a skipped write assigns no UUID', gatedRow[0].sync_uuid == null);
    const [gatedOutbox] = await pool.execute(
      'SELECT COUNT(*) AS cnt FROM sync_outbox WHERE entity_legacy_id = ?',
      [gatedId]
    );
    check('a skipped write appends no outbox row', Number(gatedOutbox[0].cnt) === 0);
    await pool.execute('DELETE FROM members WHERE "Id" = ?', [gatedId]);
    await setSetting(pool, 'sync.schema.enabled', 'true');

    console.log('\n[profile gate]');
    await pool.execute('DELETE FROM app_settings WHERE "SettingKey" = ?', ['sync.installation.branch_id']);
    const profileConn = await pool.getConnection();
    let profileResult;
    let profileId;
    try {
      await profileConn.beginTransaction();
      const [result] = await profileConn.execute(
        `INSERT INTO members (af_no, registration_date, full_name, branch_id, member_status)
         VALUES (?, '2026-12-03', 'Profile Gate Member', ?, 'Active')`,
        [`WRT-${SUFFIX}-003`, katId]
      );
      profileId = Number(result.insertId);
      profileResult = await syncWrite.recordEntityWrite(profileConn, {
        entityType: 'member',
        localId: profileId,
        operation: 'INSERT',
      });
      await profileConn.commit();
    } catch (error) {
      await profileConn.rollback();
      throw error;
    } finally {
      profileConn.release();
    }
    check('an incomplete installation profile skips the writer',
      profileResult.skipped === true && profileResult.reason === 'INSTALLATION_PROFILE_INCOMPLETE');
    const [profileRow] = await pool.execute('SELECT sync_uuid FROM members WHERE "Id" = ?', [profileId]);
    check('a profile-skipped write assigns no UUID', profileRow[0].sync_uuid == null);
    const [profileOutbox] = await pool.execute(
      'SELECT COUNT(*) AS cnt FROM sync_outbox WHERE entity_legacy_id = ?',
      [profileId]
    );
    check('a profile-skipped write appends no outbox row', Number(profileOutbox[0].cnt) === 0);
    await pool.execute('DELETE FROM members WHERE "Id" = ?', [profileId]);
    await setSetting(pool, 'sync.installation.branch_id', String(katId));

    console.log('\n[failure handling]');
    await rejects('a missing row cannot be recorded', async () => {
      const failConn = await pool.getConnection();
      try {
        await failConn.beginTransaction();
        await syncWrite.recordEntityWrite(failConn, {
          entityType: 'member',
          localId: 999999999,
          operation: 'UPDATE',
        });
      } finally {
        await failConn.rollback();
        failConn.release();
      }
    });
    const [orphanEvents] = await pool.execute(
      'SELECT COUNT(*) AS cnt FROM sync_outbox WHERE entity_legacy_id = ?',
      [999999999]
    );
    check('a failed write leaves no outbox row', Number(orphanEvents[0].cnt) === 0);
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
