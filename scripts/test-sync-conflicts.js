// Tests for conflict detection and review records.
//
//   node scripts/test-sync-conflicts.js          # static/unit checks only
//   node scripts/test-sync-conflicts.js --db     # add disposable-DB checks
//
// The --db mode uses goldenhope_sync_conflicts_test by default and refuses the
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
function rejectsSync(name, fn) {
  let threw = false;
  try { fn(); } catch (_) { threw = true; }
  check(name, threw);
}
function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

const conflicts = require('../src/js/sync-conflicts');

const NOW = '2026-12-11T13:00:00.000Z';
const ENTITY_ID = crypto.randomUUID();
const EVENT_ID = crypto.randomUUID();

console.log('\n[value normalization]');
check('a Date becomes ISO UTC',
  conflicts.valueToText(new Date(NOW)) === NOW);
check('an object becomes JSON',
  conflicts.valueToText({ a: 1 }) === '{"a":1}');
check('null stays null', conflicts.valueToText(null) === null);
check('numeric strings and numbers compare equal', conflicts.sameValue('5.00', 5) === true);
check('different numbers do not compare equal', conflicts.sameValue(5, 6) === false);
check('text compares exactly', conflicts.sameValue('Alpha', 'alpha') === false);
check('null and empty string differ', conflicts.sameValue(null, '') === false);

console.log('\n[detection]');
const base = {
  entityType: 'member',
  entitySyncUuid: ENTITY_ID,
  localRow: { full_name: 'Local Name', contact_no: '111', msc: '250.00' },
  incomingFields: { full_name: 'Incoming Name', contact_no: '111', msc: 250 },
  localVersion: 4,
  incomingBaseVersion: 3,
  incomingEventId: EVENT_ID,
};
const detected = conflicts.detectFieldConflicts(base);
check('only the changed field is reported', detected.length === 1, detected);
check('the conflict names the field', detected[0].fieldName === 'full_name');
check('the conflict records both values',
  detected[0].localValue === 'Local Name' && detected[0].incomingValue === 'Incoming Name');
check('the conflict records both versions',
  detected[0].localVersion === 4 && detected[0].incomingVersion === 3);
check('the conflict records the incoming event', detected[0].incomingEventId === EVENT_ID);

check('a current base version produces no conflict',
  conflicts.detectFieldConflicts({ ...base, incomingBaseVersion: 4 }).length === 0);
check('a newer base version produces no conflict',
  conflicts.detectFieldConflicts({ ...base, incomingBaseVersion: 5 }).length === 0);
check('identical fields at an old base version produce no conflict',
  conflicts.detectFieldConflicts({
    ...base,
    incomingFields: { full_name: 'Local Name', contact_no: '111', msc: 250 },
  }).length === 0);

rejectsSync('a missing base version is rejected',
  () => conflicts.detectFieldConflicts({ ...base, incomingBaseVersion: null }));
rejectsSync('an unknown entity type is rejected',
  () => conflicts.detectFieldConflicts({ ...base, entityType: 'user' }));
rejectsSync('a malformed entity UUID is rejected',
  () => conflicts.detectFieldConflicts({ ...base, entitySyncUuid: 'nope' }));
rejectsSync('a malformed event UUID is rejected',
  () => conflicts.detectFieldConflicts({ ...base, incomingEventId: 'nope' }));
rejectsSync('an unsafe incoming field name is rejected',
  () => conflicts.detectFieldConflicts({
    ...base,
    incomingFields: { 'full_name" = 1 --': 'x' },
  }));

console.log('\n[module boundaries]');
check('conflicts does not require Electron',
  !read('src/js/sync-conflicts.js').includes("require('electron')"));
check('conflicts does not modify business tables',
  !/UPDATE\s+(members|remittances|remittance_details|member_renewals|commission_transactions|damayan_deductions|hda_deductions|death_cases|sales_coordinators|barangay_coordinators|personnel|branches)\b/i
    .test(read('src/js/sync-conflicts.js')));
check('conflicts is not wired into main.js', !read('main.js').includes('sync-conflicts'));

if (!process.argv.includes('--db')) {
  console.log('\n(database checks skipped; pass --db to run them)');
  console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAILURE(S) ===`);
  process.exit(failures === 0 ? 0 : 1);
}

const configuredName = process.env.DB_NAME || 'goldenhope_db';
const testName = process.env.SYNC_CONFLICTS_TEST_DB_NAME || 'goldenhope_sync_conflicts_test';
if (testName === 'goldenhope_db' && !process.argv.includes('--force')) {
  console.error('\nRefusing to run against "goldenhope_db". Set SYNC_CONFLICTS_TEST_DB_NAME to a disposable name, or pass --force.');
  process.exit(1);
}
process.env.DB_NAME = testName;

const db = require('../src/js/database');
const { applySchema } = require('../src/js/pg-schema');
const { applySyncSchema } = require('../src/js/pg-sync-schema');

(async () => {
  console.log(`\n[database: ${testName}]`);
  check('test database differs from the configured database', testName !== configuredName, { configuredName, testName });
  await db.ensureDatabase();
  const pool = db.getPool();
  try {
    await applySchema(pool);
    await applySyncSchema(pool);
    await pool.execute('DELETE FROM sync_conflicts WHERE incoming_event_id = ?', [EVENT_ID]);

    const rows = conflicts.detectFieldConflicts(base);
    console.log('\n[recording]');
    const first = await conflicts.recordConflicts(pool, rows);
    check('the conflict is inserted', first.inserted === 1 && first.received === 1, first);
    const second = await conflicts.recordConflicts(pool, rows);
    check('recording the same event twice is idempotent', second.inserted === 0 && second.received === 1, second);

    const loaded = await conflicts.loadConflicts(pool, { entitySyncUuid: ENTITY_ID });
    check('the conflict can be loaded by entity', loaded.length === 1);
    check('a loaded conflict starts PENDING',
      loaded[0].resolution === 'PENDING' && loaded[0].resolvedBy === null && loaded[0].resolvedAt === null);
    check('loaded conflicts preserve both values',
      loaded[0].localValue === 'Local Name' && loaded[0].incomingValue === 'Incoming Name');
    check('pending count includes the conflict',
      (await conflicts.countPendingConflicts(pool)) >= 1);

    console.log('\n[resolution]');
    const resolved = await conflicts.resolveConflict(pool, {
      id: loaded[0].id,
      resolution: 'KEEP_LOCAL',
      resolvedBy: 1,
      now: NOW,
    });
    check('the decision is recorded', resolved.resolved === true && resolved.alreadyResolved === false);
    check('the decision stores the reviewer and time',
      resolved.conflict.resolution === 'KEEP_LOCAL' &&
      resolved.conflict.resolvedBy === 1 &&
      new Date(resolved.conflict.resolvedAt).toISOString() === NOW, resolved.conflict);
    const again = await conflicts.resolveConflict(pool, {
      id: loaded[0].id,
      resolution: 'ACCEPT_INCOMING',
      resolvedBy: 2,
    });
    check('a resolved conflict cannot be silently re-decided',
      again.resolved === false && again.alreadyResolved === true);
    check('the first decision is preserved', again.conflict.resolution === 'KEEP_LOCAL');
    await rejects('an invalid decision is rejected',
      () => conflicts.resolveConflict(pool, { id: loaded[0].id, resolution: 'PENDING', resolvedBy: 1 }));
    await rejects('a missing reviewer is rejected',
      () => conflicts.resolveConflict(pool, { id: loaded[0].id, resolution: 'MANUAL', resolvedBy: 0 }));
    await rejects('an unknown conflict id is rejected',
      () => conflicts.resolveConflict(pool, { id: 999999999, resolution: 'MANUAL', resolvedBy: 1 }));
    await rejects('an invalid conflict filter is rejected',
      () => conflicts.loadConflicts(pool, { resolution: 'LATER' }));

    console.log('\n[storage safety]');
    const [stored] = await pool.execute(
      'SELECT local_value, incoming_value FROM sync_conflicts WHERE id = ?',
      [loaded[0].id]
    );
    check('conflict storage is plain text and keeps both values',
      stored[0].local_value === 'Local Name' && stored[0].incoming_value === 'Incoming Name');

    await pool.execute('DELETE FROM sync_conflicts WHERE incoming_event_id = ?', [EVENT_ID]);
  } finally {
    await pool.end();
  }

  console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAILURE(S) ===`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((error) => {
  console.error('\nTest failed:', error && error.stack ? error.stack : error);
  process.exit(1);
});
