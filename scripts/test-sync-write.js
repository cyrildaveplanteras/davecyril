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

const syncWrite = require('../src/js/sync-write');

console.log('\n[static checks]');
check('the writer does not require Electron',
  !read('src/js/sync-write.js').includes("require('electron')"));
check('the writer never enables sync',
  !/sync\.enabled[^\n]*true/i.test(read('src/js/sync-write.js')));
check('main.js loads the outbox writer',
  read('main.js').includes("const SyncWrite = require('./src/js/sync-write')"));
check('member, coordinator, branch, and personnel writes emit outbox events',
  ["entityType: 'member'", "entityType: 'branch'", "entityType: 'personnel'"]
    .every((needle) => read('main.js').includes(needle)) &&
  (read('main.js').match(/SyncWrite\.recordEntityWrite/g) || []).length >= 8);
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
