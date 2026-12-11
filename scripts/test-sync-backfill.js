// Tests for the UUID backfill and legacy crosswalk.
//
//   node scripts/test-sync-backfill.js          # static checks only
//   node scripts/test-sync-backfill.js --db     # run against a disposable DB
//
// The --db mode uses goldenhope_sync_backfill_test by default and refuses the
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

const sync = require('../src/js/pg-sync-schema');
const uuid = require('../src/js/sync-uuid');

console.log('\n[entity definitions]');
check('12 synchronized entities', uuid.SYNC_ENTITY_DEFS.length === 12, uuid.SYNC_ENTITY_DEFS.length);
check('entity tables match the schema table list',
  uuid.SYNC_ENTITY_DEFS.map((def) => def.table).sort().join(',') === sync.SYNC_TABLES.slice().sort().join(','),
  uuid.SYNC_ENTITY_DEFS.map((def) => def.table));
check('every entity has a unique type',
  new Set(uuid.SYNC_ENTITY_DEFS.map((def) => def.entityType)).size === 12);
check('backfillAll and validateAll are exported',
  typeof uuid.backfillAll === 'function' && typeof uuid.validateAll === 'function');
check('Node UUID fallback exists', typeof uuid.backfillEntity === 'function' && read('src/js/sync-uuid.js').includes('assignWithNode'));

console.log('\n[script safety]');
const backfill = read('scripts/sync-backfill-uuids.js');
const validate = read('scripts/sync-validate-uuids.js');
const validateWithoutComments = validate.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
check('backfill script requires explicit --apply', backfill.includes("process.argv.includes('--apply')"));
check('backfill dry-run is the default', backfill.includes("mode: apply ? 'apply' : 'dry-run'"));
check('validate script has no SQL writes',
  !/\b(INSERT\s+INTO|UPDATE\s+\w|DELETE\s+FROM|ALTER\s+TABLE|DROP\s+TABLE|TRUNCATE\s+TABLE)\b/.test(validateWithoutComments));
check('validate script calls validateAll', validate.includes('validateAll'));

const dbMode = process.argv.includes('--db');
if (!dbMode) {
  console.log('\nDatabase checks skipped (pass --db to run against a disposable database).');
  console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAILURE(S) ===`);
  process.exit(failures === 0 ? 0 : 1);
}

// ---------------------------------------------------------------------------
// Optional database checks. Force a disposable DB name before requiring the
// database module so the live application database is never touched.
// ---------------------------------------------------------------------------
const configuredName = process.env.DB_NAME || 'goldenhope_db';
const testName = process.env.SYNC_BACKFILL_TEST_DB_NAME || 'goldenhope_sync_backfill_test';
if (testName === 'goldenhope_db' && !process.argv.includes('--force')) {
  console.error('\nRefusing to run --db against "goldenhope_db". Set SYNC_BACKFILL_TEST_DB_NAME or pass --force.');
  process.exit(1);
}
process.env.DB_NAME = testName;

const db = require('../src/js/database');
const { applySchema } = require('../src/js/pg-schema');
const { applySyncSchema } = require('../src/js/pg-sync-schema');

async function insert(pool, sql, params) {
  const [result] = await pool.execute(sql, params);
  if (!result.insertId) throw new Error(`insertId missing for: ${sql.slice(0, 60)}`);
  return result.insertId;
}

async function seed(pool) {
  const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 46656).toString(36)}`.toUpperCase();
  const branchId = await insert(
    pool,
    'INSERT INTO branches ("Code","Name","Address","ContactNo","Status") VALUES (?,?,?,?,?)',
    [`T${suffix}`, `Test Branch ${suffix}`, 'Test Address', '', 'Active']
  );
  const salesCoordinatorId = await insert(
    pool,
    'INSERT INTO sales_coordinators ("FullName","AssignedArea","Status") VALUES (?,?,?)',
    [`Test Coordinator ${suffix}`, 'Test Area', 'Active']
  );
  await insert(
    pool,
    'INSERT INTO barangay_coordinators ("FullName","BarangayAssigned","Status") VALUES (?,?,?)',
    [`Test Barangay Coordinator ${suffix}`, 'Test Barangay', 'Active']
  );
  await insert(
    pool,
    'INSERT INTO personnel ("FullName","Position","BranchId","Status") VALUES (?,?,?,?)',
    [`Test Personnel ${suffix}`, 'Staff', branchId, 'Active']
  );
  const memberId = await insert(
    pool,
    'INSERT INTO members (af_no, registration_date, full_name, branch_id) VALUES (?, CURRENT_DATE, ?, ?)',
    [`GH-T-${suffix}`, `Test Member ${suffix}`, branchId]
  );
  const remittanceId = await insert(
    pool,
    'INSERT INTO remittances ("RemittanceNo","DateDeposit","TotalDeposit","BranchId","Status") VALUES (?, CURRENT_DATE, ?, ?, ?)',
    [`REM-T-${suffix}`, 0, branchId, 'Completed']
  );
  const detailId = await insert(
    pool,
    'INSERT INTO remittance_details ("RemittanceId","MemberId","AFNo","MemberName","MF","MSC","HDA","Savings","Total","COM","NetDeposit") VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    [remittanceId, memberId, `GH-T-${suffix}`, `Test Member ${suffix}`, 0, 300, 0, 0, 300, 0, 300]
  );
  await insert(
    pool,
    'INSERT INTO member_renewals (member_id, remittance_id, remittance_detail_id, mf, renewed_at) VALUES (?,?,?,?, CURRENT_DATE)',
    [memberId, remittanceId, detailId, 350]
  );
  await insert(
    pool,
    'INSERT INTO commission_transactions ("SalesCoordinatorId","MemberId","RemittanceId","RemittanceDetailId","MSCAmount","CommissionAmount","TransactionDate","Status") VALUES (?,?,?,?,?,?, CURRENT_DATE, ?)',
    [salesCoordinatorId, memberId, remittanceId, detailId, 300, 15, 'Completed']
  );
  const deathCaseId = await insert(
    pool,
    'INSERT INTO death_cases ("MemberId","DeceasedName","DateOfDeath") VALUES (?,?, CURRENT_DATE)',
    [memberId, `Test Deceased ${suffix}`]
  );
  await insert(
    pool,
    'INSERT INTO damayan_deductions ("DeathCaseId","MemberId","Amount") VALUES (?,?,?)',
    [deathCaseId, memberId, 5]
  );
  await insert(
    pool,
    'INSERT INTO hda_deductions ("MemberId","Amount","Reason") VALUES (?,?,?)',
    [memberId, 10, 'Test']
  );
  return { memberId, branchId, suffix };
}

(async () => {
  console.log(`\n[database: ${testName}]`);
  check('test database differs from the configured database', testName !== configuredName, { configuredName, testName });

  await db.ensureDatabase();
  const pool = db.getPool();
  try {
    await applySchema(pool);
    await applySyncSchema(pool);
    const seeded = await seed(pool);

    const first = await uuid.backfillAll(pool, { sourceKey: 'TEST' });
    check('backfill covers all 12 entities', first.results.length === 12, first.results.length);

    const validation = await uuid.validateAll(pool, { sourceKey: 'TEST' });
    check('validation passes after backfill', validation.ok, validation.entities.filter((e) => !e.ok));
    for (const entity of validation.entities) {
      check(`${entity.entityType} has complete UUID/crosswalk coverage`,
        entity.missingUuid === 0 &&
        entity.duplicateUuids === 0 &&
        entity.missingCrosswalk === 0 &&
        entity.mismatchedCrosswalk === 0 &&
        entity.orphanCrosswalk === 0 &&
        entity.crosswalkUuidMissing === 0 &&
        entity.invalidVersion === 0 &&
        entity.missingInstallation === 0,
        entity);
    }

    const [before] = await pool.execute('SELECT sync_uuid FROM members WHERE "Id" = ?', [seeded.memberId]);
    const second = await uuid.backfillAll(pool, { sourceKey: 'TEST' });
    const totals = second.results.reduce((sum, row) => ({
      uuid: sum.uuid + row.uuidUpdated,
      version: sum.version + row.versionUpdated,
      installation: sum.installation + row.installationUpdated,
      branch: sum.branch + row.branchUpdated,
      crosswalk: sum.crosswalk + row.crosswalkUpserted,
    }), { uuid: 0, version: 0, installation: 0, branch: 0, crosswalk: 0 });
    check('second backfill makes no changes', Object.values(totals).every((value) => value === 0), totals);
    const [after] = await pool.execute('SELECT sync_uuid FROM members WHERE "Id" = ?', [seeded.memberId]);
    check('existing UUID is stable across reruns', before[0].sync_uuid === after[0].sync_uuid);

    // Missing UUID: validation must detect it, and the next backfill must repair
    // both the row and the crosswalk entry.
    await pool.execute('UPDATE members SET sync_uuid = NULL WHERE "Id" = ?', [seeded.memberId]);
    const memberDef = uuid.SYNC_ENTITY_DEFS.find((def) => def.entityType === 'member');
    const missing = await uuid.validateEntity(pool, memberDef, 'TEST');
    check('validation detects a missing UUID', missing.missingUuid === 1 && !missing.ok, missing);
    await uuid.backfillAll(pool, { sourceKey: 'TEST' });
    const repairedMissing = await uuid.validateEntity(pool, memberDef, 'TEST');
    check('backfill repairs a missing UUID and crosswalk', repairedMissing.ok, repairedMissing);

    // Crosswalk drift: validation must detect it, and the next backfill must
    // restore the crosswalk to the row's authoritative UUID.
    await pool.execute(
      "UPDATE sync_id_crosswalk SET sync_uuid = '00000000-0000-0000-0000-000000000000' WHERE entity_type = 'member' AND legacy_id = ? AND source_key = 'TEST'",
      [seeded.memberId]
    );
    const mismatch = await uuid.validateEntity(pool, memberDef, 'TEST');
    check('validation detects crosswalk drift', mismatch.mismatchedCrosswalk === 1 && !mismatch.ok, mismatch);
    await uuid.backfillAll(pool, { sourceKey: 'TEST' });
    const repairedMismatch = await uuid.validateEntity(pool, memberDef, 'TEST');
    check('backfill repairs crosswalk drift', repairedMismatch.ok, repairedMismatch);

    // Orphan crosswalk row: validation must detect a mapping whose legacy ID no
    // longer exists in the entity table.
    await pool.execute(
      'INSERT INTO sync_id_crosswalk (entity_type, legacy_id, source_key, sync_uuid) VALUES (?,?,?,?)',
      ['member', 999999999, 'TEST', crypto.randomUUID()]
    );
    const orphan = await uuid.validateEntity(pool, memberDef, 'TEST');
    check('validation detects an orphan crosswalk', orphan.orphanCrosswalk === 1 && !orphan.ok, orphan);
    await pool.execute(
      "DELETE FROM sync_id_crosswalk WHERE entity_type = 'member' AND legacy_id = 999999999 AND source_key = 'TEST'"
    );
  } finally {
    await pool.end();
  }

  console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAILURE(S) ===`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((error) => {
  console.error('\nDatabase test failed:', error.message);
  process.exit(1);
});
