// Tests for the outbox-aware deletion gate.
//
//   node scripts/test-sync-delete.js          # static checks only
//   node scripts/test-sync-delete.js --db     # run against a disposable DB
//
// The --db mode uses goldenhope_sync_delete_test by default and refuses the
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
async function rejects(name, fn, expectedName) {
  let error = null;
  try { await fn(); } catch (caught) { error = caught; }
  check(name, error != null && (!expectedName || error.name === expectedName), error && error.message);
}
async function caught(fn) {
  try { await fn(); return null; } catch (error) { return error; }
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

console.log('\n[static checks]');
const mainSource = read('main.js');
const gateSource = read('src/js/sync-delete.js');
const applierSource = read('src/js/sync-applier.js');
const rules = read('docs/sync/CORRECTION_AND_DELETION_RULES.md');
check('the gate does not require Electron', !gateSource.includes("require('electron')"));
check('the gate never enables sync', !/sync\.enabled[^\n]*true/i.test(gateSource));
check('the gate only cancels PENDING events', gateSource.includes("!== 'PENDING'"));
check('the gate refuses protected aggregates', gateSource.includes('AGGREGATE_HAS_EVENTS'));
check('the gate reports a stable refusal code for each reason',
  gateSource.includes('SYNC_DELETE_BLOCKED_EXPORTED') &&
  gateSource.includes('SYNC_DELETE_BLOCKED_AGGREGATE'));
check('main.js requires the delete gate',
  mainSource.includes("require('./src/js/sync-delete')"));
check('members:delete is gated',
  handlerBody(mainSource, 'members:delete').includes('SyncDelete.prepareDeletion'));
check('members:delete collects the whole cascade through the gate module',
  handlerBody(mainSource, 'members:delete').includes('collectMemberDeletionUuids'));
check('remittances:delete is gated',
  handlerBody(mainSource, 'remittances:delete').includes('SyncDelete.prepareDeletion'));
check('coordinators:delete is gated',
  handlerBody(mainSource, 'coordinators:delete').includes('SyncDelete.prepareDeletion'));
check('branches:delete is gated',
  handlerBody(mainSource, 'branches:delete').includes('SyncDelete.prepareDeletion'));
check('personnel:delete is gated',
  handlerBody(mainSource, 'personnel:delete').includes('SyncDelete.prepareDeletion'));
check('every delete handler checks the schema before touching sync columns',
  (mainSource.match(/SyncDelete\.getDeletionContext/g) || []).length >= 5);
check('the applier refuses every DELETE event in v1',
  applierSource.includes('const ALLOW_DELETES = false') &&
  applierSource.includes('DELETE events are not supported in sync v1'));
check('the correction rules are approved for implementation',
  rules.includes('Approved for implementation (v1 deletion gate)'));

if (!process.argv.includes('--db')) {
  console.log('\n(database checks skipped; pass --db to run them)');
  console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAILURE(S) ===`);
  process.exit(failures === 0 ? 0 : 1);
}

const configuredName = process.env.DB_NAME || 'goldenhope_db';
const testName = process.env.SYNC_DELETE_TEST_DB_NAME || 'goldenhope_sync_delete_test';
if (testName === 'goldenhope_db' && !process.argv.includes('--force')) {
  console.error('\nRefusing to run against "goldenhope_db". Set SYNC_DELETE_TEST_DB_NAME to a disposable name, or pass --force.');
  process.exit(1);
}
process.env.DB_NAME = testName;

const db = require('../src/js/database');
const { applySchema } = require('../src/js/pg-schema');
const { applySyncSchema } = require('../src/js/pg-sync-schema');
const syncWrite = require('../src/js/sync-write');
const SyncDelete = require('../src/js/sync-delete');

const INSTALLATION = crypto.randomUUID();
const SUFFIX = `${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`;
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
  await pool.execute('DELETE FROM app_settings WHERE "SettingKey" = ?', [key]);
  await pool.execute(
    'INSERT INTO app_settings ("SettingKey","SettingValue","UpdatedAt") VALUES (?,?,NOW())',
    [key, value]
  );
}

async function seedBranch(pool, code, name) {
  const [result] = await pool.execute(
    'INSERT INTO branches ("Code","Name","Address","Status") VALUES (?,?,?,?)',
    [code, name, 'Test Address', 'Active']
  );
  return Number(result.insertId);
}

async function insertMember(pool, branchId, label) {
  const [result] = await pool.execute(
    `INSERT INTO members
       (af_no, registration_date, renewal_date, district, membership_status,
        membership_fee, msc, overall_payment, full_name, branch_id, member_status,
        contact_no)
     VALUES (?, '2026-12-01', '2027-12-01', 'Test District', 'Regular',
             350, 300, 650, ?, ?, 'Active', '09000000000')`,
    [`DEL-${SUFFIX}-${label}`, `Delete Test ${label}`, branchId]
  );
  return Number(result.insertId);
}

async function recordEntity(pool, entityType, localId) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await syncWrite.recordEntityWrite(conn, {
      entityType,
      localId,
      operation: 'INSERT',
      actorUserId: 1,
    });
    await conn.commit();
    return result;
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
  }
}

async function recordMemberInsert(pool, localId) {
  return recordEntity(pool, 'member', localId);
}

async function insertRemittanceWithDetail(pool, branchId, memberId, label) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [header] = await conn.execute(
      `INSERT INTO remittances
         ("RemittanceNo","DateDeposit","TotalDeposit","PreparedBy","BranchId","Status")
       VALUES (?, '2026-12-10', 500, 'Test Encoder', ?, 'Draft')`,
      [`DEL-REM-${SUFFIX}-${label}`, branchId]
    );
    const remittanceId = Number(header.insertId);
    await conn.execute(
      `INSERT INTO remittance_details
         ("RemittanceId","MemberId","AFNo","MemberName","SalesCoordinator",
          "MF","MSC","HDA","Savings","Total","COM","NetDeposit")
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [remittanceId, memberId, `DEL-${SUFFIX}-${label}`, `Delete Test ${label}`, '',
        0, 500, 0, 0, 500, 25, 475]
    );
    const recorded = await syncWrite.recordRemittanceWrite(conn, {
      localId: remittanceId,
      operation: 'INSERT',
      actorUserId: 1,
    });
    await conn.commit();
    return { remittanceId, ...recorded };
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
  }
}

async function outboxCount(pool, uuid) {
  const [rows] = await pool.execute(
    'SELECT COUNT(*) AS cnt FROM sync_outbox WHERE entity_sync_uuid = ?',
    [uuid]
  );
  return Number(rows[0].cnt);
}

async function setOutboxStatus(pool, eventId, status) {
  await pool.execute('UPDATE sync_outbox SET status = ? WHERE event_id = ?', [status, eventId]);
}

(async () => {
  console.log(`\n[database: ${testName}]`);
  check('test database differs from the configured database', testName !== configuredName, { configuredName, testName });
  await db.ensureDatabase();
  const pool = db.getPool();
  try {
    await applySchema(pool);
    await applySyncSchema(pool);
    await resetDisposableData(pool);
    await setSetting(pool, 'installation.id', INSTALLATION);
    await setSetting(pool, 'sync.schema.enabled', 'true');

    const moId = await seedBranch(pool, 'MO', 'Main Office Test');
    const katId = await seedBranch(pool, 'KAT', 'Katipunan Test');
    await setSetting(pool, 'sync.installation.branch_id', String(katId));

    console.log('\n[context and skip paths]');
    let context = await SyncDelete.getDeletionContext(pool);
    check('the context reports the sync schema', context.schemaEnabled === true && context.profileComplete === true);

    const empty = await SyncDelete.prepareDeletion(pool, {});
    check('no entities is a skip', empty.skipped === true && empty.reason === 'NO_SYNC_ENTITIES');

    await setSetting(pool, 'sync.schema.enabled', 'false');
    context = await SyncDelete.getDeletionContext(pool);
    check('the context follows the schema setting', context.schemaEnabled === false);
    const schemaOff = await SyncDelete.prepareDeletion(pool, { cancellable: [crypto.randomUUID()] });
    check('the gate skips without the sync schema',
      schemaOff.skipped === true && schemaOff.reason === 'SYNC_SCHEMA_DISABLED');
    await setSetting(pool, 'sync.schema.enabled', 'true');

    await setSetting(pool, 'sync.installation.branch_id', '');
    const noProfile = await SyncDelete.prepareDeletion(pool, { cancellable: [crypto.randomUUID()] });
    check('the gate skips without a complete profile',
      noProfile.skipped === true && noProfile.reason === 'INSTALLATION_PROFILE_INCOMPLETE');
    await setSetting(pool, 'sync.installation.branch_id', String(katId));

    console.log('\n[pending cancellation]');
    const memberId = await insertMember(pool, katId, 'PENDING');
    const memberEvent = await recordMemberInsert(pool, memberId);
    check('the member event is pending', await outboxCount(pool, memberEvent.syncUuid) === 1);
    const cancelConn = await pool.getConnection();
    let cancelResult;
    try {
      await cancelConn.beginTransaction();
      cancelResult = await SyncDelete.prepareDeletion(cancelConn, {
        cancellable: [memberEvent.syncUuid],
      });
      await cancelConn.commit();
    } catch (error) {
      await cancelConn.rollback();
      throw error;
    } finally {
      cancelConn.release();
    }
    check('the pending event is cancelled',
      cancelResult.skipped === false && cancelResult.cancelled === 1);
    check('no outbox row remains for the member',
      await outboxCount(pool, memberEvent.syncUuid) === 0);
    const [memberStillThere] = await pool.execute('SELECT COUNT(*) AS cnt FROM members WHERE "Id" = ?', [memberId]);
    check('cancelling an event does not delete the business row',
      Number(memberStillThere[0].cnt) === 1);

    console.log('\n[exported event blocks]');
    const exportedMemberId = await insertMember(pool, katId, 'EXPORTED');
    const exportedEvent = await recordMemberInsert(pool, exportedMemberId);
    await setOutboxStatus(pool, exportedEvent.eventId, 'PACKAGED');
    const exportedConn = await pool.getConnection();
    try {
      await exportedConn.beginTransaction();
      await rejects('a packaged event blocks the delete',
        () => SyncDelete.prepareDeletion(exportedConn, { cancellable: [exportedEvent.syncUuid] }),
        'SyncDeleteBlockedError');
      await exportedConn.rollback();
    } finally {
      exportedConn.release();
    }
    check('the blocked event survives', await outboxCount(pool, exportedEvent.syncUuid) === 1);
    const [exportedMember] = await pool.execute('SELECT COUNT(*) AS cnt FROM members WHERE "Id" = ?', [exportedMemberId]);
    check('the blocked business row survives', Number(exportedMember[0].cnt) === 1);

    console.log('\n[protected aggregate blocks even while pending]');
    const protectedMemberId = await insertMember(pool, katId, 'PROTECTED');
    const protectedMemberEvent = await recordMemberInsert(pool, protectedMemberId);
    const remittance = await insertRemittanceWithDetail(pool, katId, protectedMemberId, 'PROTECTED');
    const protectConn = await pool.getConnection();
    try {
      await protectConn.beginTransaction();
      await rejects('a pending aggregate with a surviving header is protected',
        () => SyncDelete.prepareDeletion(protectConn, {
          cancellable: [protectedMemberEvent.syncUuid],
          protected: [remittance.syncUuid],
        }),
        'SyncDeleteBlockedError');
      await protectConn.rollback();
    } finally {
      protectConn.release();
    }
    check('the protected aggregate event survives',
      await outboxCount(pool, remittance.syncUuid) === 1);
    check('the member event survives the protected refusal',
      await outboxCount(pool, protectedMemberEvent.syncUuid) === 1);

    console.log('\n[member cascade collection]');
    const cascadeMemberId = await insertMember(pool, katId, 'CASCADE');
    const cascadeMemberEvent = await recordMemberInsert(pool, cascadeMemberId);
    const [cascadeMemberRow] = await pool.execute(
      'SELECT af_no FROM members WHERE "Id" = ?', [cascadeMemberId]
    );
    const cascadeAfNo = cascadeMemberRow[0].af_no;

    const [hda] = await pool.execute(
      'INSERT INTO hda_deductions ("MemberId","Amount","Reason","ProcessedBy") VALUES (?,?,?,?)',
      [cascadeMemberId, 10, 'Cascade test', 1]
    );
    const hdaEvent = await recordEntity(pool, 'hda_deduction', Number(hda.insertId));

    const cascadeRemit = await insertRemittanceWithDetail(pool, katId, cascadeMemberId, 'CASCADE');
    await pool.execute(
      `INSERT INTO remittance_details
         ("RemittanceId","MemberId","AFNo","MemberName","SalesCoordinator",
          "MF","MSC","HDA","Savings","Total","COM","NetDeposit")
       VALUES (?,NULL,?,?,?,?,?,?,?,?,?,?)`,
      [cascadeRemit.remittanceId, cascadeAfNo, 'Orphan Detail', '', 0, 100, 0, 0, 100, 5, 95]
    );

    const [renewal] = await pool.execute(
      'INSERT INTO member_renewals (member_id, remittance_id, remittance_detail_id, mf, renewed_at) VALUES (?,?,?,?,?)',
      [cascadeMemberId, cascadeRemit.remittanceId, null, 250, '2026-12-01']
    );
    const renewalEvent = await recordEntity(pool, 'member_renewal', Number(renewal.insertId));

    const [ownedDc] = await pool.execute(
      'INSERT INTO death_cases ("MemberId","DeceasedName","TotalMembersAffected","TotalDeduction") VALUES (?,?,?,?)',
      [cascadeMemberId, 'Cascade Deceased', 1, 5]
    );
    const ownedDcEvent = await recordEntity(pool, 'death_case', Number(ownedDc.insertId));
    const [ownedDamayan] = await pool.execute(
      'INSERT INTO damayan_deductions ("DeathCaseId","MemberId","Amount") VALUES (?,?,?)',
      [Number(ownedDc.insertId), cascadeMemberId, 5]
    );
    const ownedDamayanEvent = await recordEntity(
      pool, 'damayan_deduction', Number(ownedDamayan.insertId)
    );

    const survivorMemberId = await insertMember(pool, katId, 'SURVIVOR');
    await recordMemberInsert(pool, survivorMemberId);
    const [survivorDc] = await pool.execute(
      'INSERT INTO death_cases ("MemberId","DeceasedName","TotalMembersAffected","TotalDeduction") VALUES (?,?,?,?)',
      [survivorMemberId, 'Survivor Deceased', 1, 5]
    );
    const survivorDcEvent = await recordEntity(pool, 'death_case', Number(survivorDc.insertId));
    const [survivorDamayan] = await pool.execute(
      'INSERT INTO damayan_deductions ("DeathCaseId","MemberId","Amount") VALUES (?,?,?)',
      [Number(survivorDc.insertId), cascadeMemberId, 5]
    );
    const survivorDamayanEvent = await recordEntity(
      pool, 'damayan_deduction', Number(survivorDamayan.insertId)
    );

    const cascade = await SyncDelete.collectMemberDeletionUuids(pool, {
      memberId: cascadeMemberId,
      afNo: cascadeAfNo,
    });
    const inList = (list, uuid) =>
      list.some((value) => String(value).toLowerCase() === String(uuid).toLowerCase());
    check('the cascade includes the member and its HDA deduction',
      inList(cascade.cancellable, cascadeMemberEvent.syncUuid) &&
      inList(cascade.cancellable, hdaEvent.syncUuid));
    check('the cascade includes renewals and owned death cases',
      inList(cascade.cancellable, renewalEvent.syncUuid) &&
      inList(cascade.cancellable, ownedDcEvent.syncUuid) &&
      inList(cascade.cancellable, ownedDamayanEvent.syncUuid));
    check('the cascade includes deductions under a surviving death case',
      inList(cascade.cancellable, survivorDamayanEvent.syncUuid));
    check('the affected remittance header is protected',
      inList(cascade.protected, cascadeRemit.syncUuid));
    check('the surviving death case is protected',
      inList(cascade.protected, survivorDcEvent.syncUuid));
    check('the member and its own children are not protected',
      !inList(cascade.protected, cascadeMemberEvent.syncUuid) &&
      !inList(cascade.protected, hdaEvent.syncUuid) &&
      !inList(cascade.protected, renewalEvent.syncUuid) &&
      !inList(cascade.protected, ownedDcEvent.syncUuid));

    const cascadeError = await caught(() => SyncDelete.prepareDeletion(pool, cascade));
    check('the cascade is blocked while an aggregate event is pending',
      cascadeError != null &&
      cascadeError.code === 'SYNC_DELETE_BLOCKED_AGGREGATE' &&
      cascadeError.details.reason === 'AGGREGATE_HAS_EVENTS');
    check('the blocked cascade leaves every event in place',
      await outboxCount(pool, cascadeRemit.syncUuid) === 1 &&
      await outboxCount(pool, survivorDcEvent.syncUuid) === 1 &&
      await outboxCount(pool, cascadeMemberEvent.syncUuid) === 1);

    console.log('\n[a whole aggregate may be cancelled]');
    const cancelAggregateConn = await pool.getConnection();
    let aggregateCancel;
    try {
      await cancelAggregateConn.beginTransaction();
      aggregateCancel = await SyncDelete.prepareDeletion(cancelAggregateConn, {
        cancellable: [remittance.syncUuid],
      });
      await cancelAggregateConn.commit();
    } catch (error) {
      await cancelAggregateConn.rollback();
      throw error;
    } finally {
      cancelAggregateConn.release();
    }
    check('the whole pending aggregate is cancellable',
      aggregateCancel.cancelled === 1 && await outboxCount(pool, remittance.syncUuid) === 0);

    console.log('\n[rollback returns cancelled events]');
    const rollbackMemberId = await insertMember(pool, katId, 'ROLLBACK');
    const rollbackEvent = await recordMemberInsert(pool, rollbackMemberId);
    const rollbackConn = await pool.getConnection();
    try {
      await rollbackConn.beginTransaction();
      const result = await SyncDelete.prepareDeletion(rollbackConn, {
        cancellable: [rollbackEvent.syncUuid],
      });
      check('the event is cancelled inside the transaction', result.cancelled === 1);
      await rollbackConn.rollback();
    } finally {
      rollbackConn.release();
    }
    check('a rollback restores the pending event',
      await outboxCount(pool, rollbackEvent.syncUuid) === 1);

    console.log('\n[duplicate and protected precedence]');
    const duplicateConn = await pool.getConnection();
    try {
      await duplicateConn.beginTransaction();
      await rejects('protection wins when a UUID appears in both lists',
        () => SyncDelete.prepareDeletion(duplicateConn, {
          cancellable: [rollbackEvent.syncUuid],
          protected: [rollbackEvent.syncUuid],
        }),
        'SyncDeleteBlockedError');
      await duplicateConn.rollback();
    } finally {
      duplicateConn.release();
    }
    check('the duplicate event survives', await outboxCount(pool, rollbackEvent.syncUuid) === 1);

    await setSetting(pool, 'sync.schema.enabled', 'false');
    check('test cleanup resets the schema setting', true);
  } finally {
    await pool.end();
  }
  console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAILURE(S) ===`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((error) => {
  console.error('\nFATAL:', error && error.stack ? error.stack : error);
  process.exit(1);
});
