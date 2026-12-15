// Tests for the additive sync schema.
//
//   node scripts/test-sync-schema.js          # static checks only (no database)
//   node scripts/test-sync-schema.js --db     # apply twice to a disposable DB
//
// The --db mode refuses to run against the normal "goldenhope_db" name unless
// --force is also supplied. It creates/uses goldenhope_sync_test by default.
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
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
function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

const sync = require('../src/js/pg-sync-schema');
const { runSyncMigrations } = require('../src/js/pg-migrations');

console.log('\n[sync schema constants]');
check('12 synchronized business tables', sync.SYNC_TABLES.length === 12, sync.SYNC_TABLES);
check('6 sync columns', sync.SYNC_COLUMNS.length === 6, sync.SYNC_COLUMNS.map((c) => c[0]));
check('9 sync bookkeeping tables', sync.SYNC_TABLE_STATEMENTS.length === 9);
check('expected sync tables present', [
  'sync_outbox', 'sync_inbox', 'sync_packages', 'sync_acknowledgments',
  'sync_conflicts', 'sync_id_crosswalk', 'sync_counters', 'sync_key_registry',
  'sync_key_events',
].every((table) => sync.SYNC_TABLE_STATEMENTS.some((sql) => sql.includes(`CREATE TABLE IF NOT EXISTS ${table}`))));
check('column statements are additive ALTER TABLE only',
  sync.SYNC_COLUMN_STATEMENTS.filter((sql) => sql.startsWith('ALTER TABLE')).length === sync.SYNC_TABLES.length * sync.SYNC_COLUMNS.length);
check('no DROP or DELETE statements in schema DDL',
  !/\b(DROP\s+(TABLE|COLUMN|INDEX|CONSTRAINT)|DELETE\s+FROM|TRUNCATE\s+TABLE)\b/i.test(sync.SYNC_SCHEMA_STATEMENTS.join('\n')));
check('unique sync_uuid index per business table',
  sync.SYNC_TABLES.every((table) => sync.SYNC_COLUMN_STATEMENTS.some((sql) => sql.includes(`uq_${table}_sync_uuid`))));
check('key registry constrains purpose, algorithm, and status',
  ['ck_sync_key_purpose', 'ck_sync_key_algorithm', 'ck_sync_key_status', 'ck_sync_key_purpose_algorithm', 'ck_sync_key_validity']
    .every((name) => sync.SYNC_TABLE_STATEMENTS.some((sql) => sql.includes(name))));
check('key event log constrains event type and is append-only DDL',
  sync.SYNC_TABLE_STATEMENTS.some((sql) => sql.includes('CREATE TABLE IF NOT EXISTS sync_key_events')
    && sql.includes('ck_sync_key_event_type')
    && sql.includes("event_type IN ('REGISTERED','REVOKED')"))
  && sync.SYNC_TABLE_STATEMENTS.filter((sql) => sql.includes('sync_key_events')).every((sql) => (
    !/\b(UPDATE|DELETE)\b/i.test(sql)
  )));

console.log('\n[migration wiring]');
const migrations = read('src/js/pg-migrations.js');
check('runSyncMigrations is defined', migrations.includes('async function runSyncMigrations('));
check('runSyncMigrations is gated by GOLDENHOPE_SYNC_MIGRATIONS', migrations.includes('GOLDENHOPE_SYNC_MIGRATIONS'));
check('runMigrations calls runSyncMigrations', migrations.includes('await runSyncMigrations(pool)'));
check('runSyncMigrations is exported', migrations.includes('runSyncMigrations'));
check('sync schema module is required', migrations.includes("require('./pg-sync-schema')"));

console.log('\n[script safety]');
const inventory = read('scripts/sync-inventory.js');
const inventoryWithoutComments = inventory
  .replace(/\/\/[^\n]*/g, '')
  .replace(/\/\*[\s\S]*?\*\//g, '');
check('inventory script has no write SQL',
  !/\b(INSERT\s+INTO|UPDATE\s+\w|DELETE\s+FROM|ALTER\s+TABLE|DROP\s+TABLE|TRUNCATE\s+TABLE)\b/.test(inventoryWithoutComments));
check('inventory script calls getSyncSchemaStatus', inventory.includes('getSyncSchemaStatus'));
check('migrate script requires explicit --apply', read('scripts/sync-migrate.js').includes("process.argv.includes('--apply')"));
check('test script refuses goldenhope_db unless forced', read('scripts/test-sync-schema.js').includes('--force'));

const dbMode = process.argv.includes('--db');
if (!dbMode) {
  console.log('\nDatabase checks skipped (pass --db to run against a disposable database).');
  console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAILURE(S) ===`);
  process.exit(failures === 0 ? 0 : 1);
}

// ---------------------------------------------------------------------------
// Optional database checks. The DB name is forced to a disposable value before
// src/js/database is required so the normal application database is never used.
// ---------------------------------------------------------------------------
const configuredName = process.env.DB_NAME || 'goldenhope_db';
const testName = process.env.SYNC_TEST_DB_NAME || 'goldenhope_sync_test';
if (testName === 'goldenhope_db' && !process.argv.includes('--force')) {
  console.error('\nRefusing to run --db against "goldenhope_db". Set SYNC_TEST_DB_NAME to a disposable name, or pass --force.');
  process.exit(1);
}
process.env.DB_NAME = testName;

const db = require('../src/js/database');
const { applySchema } = require('../src/js/pg-schema');

(async () => {
  console.log(`\n[database: ${testName}]`);
  check('test database differs from the configured database', testName !== configuredName, { configuredName, testName });

  await db.ensureDatabase();
  const pool = db.getPool();
  try {
    await applySchema(pool);

    await pool.execute(
      "DELETE FROM app_settings WHERE \"SettingKey\" = 'sync.schema.enabled'"
    );
    const gated = await runSyncMigrations(pool);
    check('sync migrations are skipped without the gate', gated.applied === false, gated);

    await pool.execute(
      "INSERT INTO members (af_no, registration_date, full_name) VALUES ('GH-SYNC-TEST-00001', CURRENT_DATE, 'Sync Schema Test') ON CONFLICT (af_no) DO NOTHING"
    );
    const [beforeRows] = await pool.execute('SELECT COUNT(*) AS cnt FROM members');

    const first = await sync.applySyncSchema(pool);
    const second = await sync.applySyncSchema(pool);
    check('first apply adds columns', first.columns === sync.SYNC_TABLES.length * sync.SYNC_COLUMNS.length, first);
    check('second apply is idempotent', second.columns === first.columns && second.tables === first.tables);

    const [afterRows] = await pool.execute('SELECT COUNT(*) AS cnt FROM members');
    check('existing member rows survive the additive migration',
      Number(beforeRows[0].cnt) === Number(afterRows[0].cnt),
      { before: beforeRows[0].cnt, after: afterRows[0].cnt });

    const status = await sync.getSyncSchemaStatus(pool);
    check('status reports complete schema', status.ok, {
      missingTables: status.missingTables,
      missingColumns: status.missingColumns,
      missingIndexes: status.missingIndexes,
    });
    check('sync.enabled defaults to false', status.settings['sync.enabled'] === 'false', status.settings);
    check('sync.schema.enabled is true after apply', status.settings['sync.schema.enabled'] === 'true', status.settings);
    check('sync.schema_version is 1', status.settings['sync.schema_version'] === '1', status.settings);
    check('installation.id is a UUID',
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(status.settings['installation.id'] || '')),
      status.settings['installation.id']);

    const [outboxConstraint] = await pool.execute(
      "SELECT COUNT(*) AS cnt FROM pg_constraint WHERE conname = 'uq_sync_outbox_event'"
    );
    check('outbox event uniqueness constraint exists', Number(outboxConstraint[0].cnt) === 1);

    const [inboxConstraint] = await pool.execute(
      "SELECT COUNT(*) AS cnt FROM pg_constraint WHERE conname = 'uq_sync_inbox_event'"
    );
    check('inbox event uniqueness constraint exists', Number(inboxConstraint[0].cnt) === 1);

    const [keyConstraints] = await pool.execute(
      "SELECT COUNT(*) AS cnt FROM pg_constraint WHERE conname LIKE 'ck_sync_key_%'"
    );
    check('key registry and event constraints exist', Number(keyConstraints[0].cnt) === 6, keyConstraints[0].cnt);

    const [keyIndex] = await pool.execute(
      "SELECT COUNT(*) AS cnt FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'idx_sync_key_branch'"
    );
    check('key registry branch index exists', Number(keyIndex[0].cnt) === 1);

    const [keyEventIndexes] = await pool.execute(
      `SELECT COUNT(*) AS cnt FROM pg_indexes
        WHERE schemaname = current_schema()
          AND indexname IN ('idx_sync_key_events_key', 'idx_sync_key_events_type')`
    );
    check('key event log indexes exist', Number(keyEventIndexes[0].cnt) === 2);

    const [outboxIndex] = await pool.execute(
      "SELECT COUNT(*) AS cnt FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'idx_sync_outbox_status'"
    );
    check('outbox status index exists', Number(outboxIndex[0].cnt) === 1);

    const [uuidIndex] = await pool.execute(
      "SELECT COUNT(*) AS cnt FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'uq_members_sync_uuid'"
    );
    check('members sync_uuid index exists', Number(uuidIndex[0].cnt) === 1);
  } finally {
    await pool.end();
  }

  console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAILURE(S) ===`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((error) => {
  console.error('\nDatabase test failed:', error.message);
  process.exit(1);
});
