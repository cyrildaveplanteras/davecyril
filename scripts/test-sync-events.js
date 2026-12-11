// Tests for outbox event primitives.
//
//   node scripts/test-sync-events.js          # static checks only
//   node scripts/test-sync-events.js --db     # run against a disposable DB
//
// The --db mode uses goldenhope_sync_events_test by default and refuses the
// normal goldenhope_db name unless --force is supplied.
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    failures++;
    console.log(`  FAIL  ${name}${detail !== undefined ? '  -> ' + JSON.stringify(detail) : ''}`);
  }
}
function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

const events = require('../src/js/sync-events');
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

console.log('\n[event shape]');
const base = {
  entityType: 'member',
  entitySyncUuid: crypto.randomUUID(),
  entityLegacyId: 1,
  operation: 'insert',
  baseVersion: 0,
  payload: { af_no: 'GH-TEST-00001', full_name: 'Test Member' },
  originBranchId: 1,
  originInstallationId: crypto.randomUUID(),
  actorUserId: 1,
};
const built = events.buildOutboxEvent(base);
check('12 synchronized entity types', events.ENTITY_TYPES.size === 12, events.ENTITY_TYPES.size);
check('four outbox operations', events.OPERATIONS.size === 4);
check('generated event id is a UUID', uuidPattern.test(built.eventId), built.eventId);
check('operation is normalized', built.operation === 'INSERT', built.operation);
check('payload is preserved', built.payload.af_no === 'GH-TEST-00001');
check('payload JSON is available', JSON.parse(built.payloadJson).full_name === 'Test Member');
check('base version is preserved', built.baseVersion === 0);
check('optional fields default to null', events.buildOutboxEvent({
  entityType: 'member',
  entitySyncUuid: crypto.randomUUID(),
  operation: 'UPDATE',
  payload: {},
}).baseVersion === null);

console.log('\n[validation]');
function rejects(name, fn) {
  let threw = false;
  try { fn(); } catch (_) { threw = true; }
  check(name, threw);
}
rejects('unknown entity type is rejected', () => events.buildOutboxEvent({ ...base, entityType: 'invoice' }));
rejects('unknown operation is rejected', () => events.buildOutboxEvent({ ...base, operation: 'PATCH' }));
rejects('invalid entity UUID is rejected', () => events.buildOutboxEvent({ ...base, entitySyncUuid: 'not-a-uuid' }));
rejects('invalid event id is rejected', () => events.buildOutboxEvent({ ...base, eventId: 'not-a-uuid' }));
rejects('array payload is rejected', () => events.buildOutboxEvent({ ...base, payload: [] }));
rejects('Date payload is rejected', () => events.buildOutboxEvent({ ...base, payload: new Date() }));
rejects('negative base version is rejected', () => events.buildOutboxEvent({ ...base, baseVersion: -1 }));
rejects('invalid installation UUID is rejected', () => events.buildOutboxEvent({ ...base, originInstallationId: 'nope' }));

console.log('\n[unwired safety]');
check('main.js does not require events yet', !read('main.js').includes('sync-events'));
check('events use the sync_outbox table', read('src/js/sync-events.js').includes('sync_outbox'));

const dbMode = process.argv.includes('--db');
if (!dbMode) {
  console.log('\nDatabase checks skipped (pass --db to run against a disposable database).');
  console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAILURE(S) ===`);
  process.exit(failures === 0 ? 0 : 1);
}

const configuredName = process.env.DB_NAME || 'goldenhope_db';
const testName = process.env.SYNC_EVENTS_TEST_DB_NAME || 'goldenhope_sync_events_test';
if (testName === 'goldenhope_db' && !process.argv.includes('--force')) {
  console.error('\nRefusing to run --db against "goldenhope_db". Set SYNC_EVENTS_TEST_DB_NAME or pass --force.');
  process.exit(1);
}
process.env.DB_NAME = testName;

const db = require('../src/js/database');
const { applySchema } = require('../src/js/pg-schema');
const { applySyncSchema } = require('../src/js/pg-sync-schema');

async function withTx(conn, fn) {
  await conn.beginTransaction();
  try {
    const result = await fn();
    await conn.commit();
    return result;
  } catch (error) {
    await conn.rollback();
    throw error;
  }
}

(async () => {
  console.log(`\n[database: ${testName}]`);
  check('test database differs from the configured database', testName !== configuredName, { configuredName, testName });

  await db.ensureDatabase();
  const pool = db.getPool();
  const conn = await pool.getConnection();
  try {
    await applySchema(pool);
    await applySyncSchema(pool);

    const entitySyncUuid = crypto.randomUUID();
    const installationId = crypto.randomUUID();
    const options = {
      ...base,
      entitySyncUuid,
      originInstallationId: installationId,
      payload: { af_no: 'GH-TEST-00001', full_name: 'Test Member' },
    };

    const first = await withTx(conn, () => events.appendOutboxEvent(conn, options));
    check('first append inserts the event', first.inserted === true, first);
    check('append returns the generated event id', uuidPattern.test(first.eventId), first.eventId);

    const duplicate = await withTx(conn, () => events.appendOutboxEvent(conn, {
      ...options,
      eventId: first.eventId,
    }));
    check('duplicate append is a no-op', duplicate.inserted === false, duplicate);
    check('duplicate append returns the same event id', duplicate.eventId === first.eventId);

    const conflicting = await withTx(conn, () => events.appendOutboxEvent(conn, {
      ...options,
      eventId: first.eventId,
      payload: { af_no: 'GH-TEST-DIFFERENT' },
    }));
    check('duplicate event id with a different payload is ignored', conflicting.inserted === false);

    let rows;
    [rows] = await conn.execute(
      'SELECT event_id, entity_type, entity_sync_uuid, entity_legacy_id, operation, base_version, payload, origin_branch_id, origin_installation_id, actor_user_id, status, attempts FROM sync_outbox WHERE event_id = ?',
      [first.eventId]
    );
    check('exactly one outbox row exists', rows.length === 1, rows.length);
    const row = rows[0];
    check('entity type persisted', row.entity_type === 'member', row.entity_type);
    check('entity UUID persisted', row.entity_sync_uuid === entitySyncUuid);
    check('operation persisted', row.operation === 'INSERT');
    check('payload persisted as JSONB', row.payload.af_no === 'GH-TEST-00001', row.payload);
    check('duplicate payload did not overwrite the original', row.payload.af_no !== 'GH-TEST-DIFFERENT');
    check('origin installation persisted', row.origin_installation_id === installationId);
    check('status defaults to PENDING', row.status === 'PENDING', row.status);
    check('attempts defaults to 0', Number(row.attempts) === 0, row.attempts);

    const second = await withTx(conn, () => events.appendOutboxEvent(conn, {
      ...options,
      eventId: undefined,
      operation: 'update',
      baseVersion: 1,
      payload: { full_name: 'Updated Member' },
    }));
    check('a new event id inserts a second event', second.inserted === true);

    const pending = await events.getPendingOutbox(conn, 10000);
    const mine = pending.filter((event) => event.entity_sync_uuid === entitySyncUuid);
    check('pending outbox returns both events', mine.length === 2, mine.length);
    check('pending outbox is ordered by id', Number(mine[0].id) < Number(mine[1].id));
  } finally {
    conn.release();
    await pool.end();
  }

  console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAILURE(S) ===`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((error) => {
  console.error('\nDatabase test failed:', error.message);
  process.exit(1);
});
