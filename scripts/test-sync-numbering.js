// Tests for branch-aware AF and remittance numbering.
//
//   node scripts/test-sync-numbering.js          # static checks only
//   node scripts/test-sync-numbering.js --db     # run against a disposable DB
//
// The --db mode uses goldenhope_sync_numbering_test by default and refuses the
// normal goldenhope_db name unless --force is supplied.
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

const numbering = require('../src/js/sync-numbering');

console.log('\n[number formats]');
check('AF format', numbering.formatAfNo('MO', 1) === 'GH-MO-00001');
check('AF format pads to five digits', numbering.formatAfNo('CEB', 42) === 'GH-CEB-00042');
check('AF format normalizes the branch code', numbering.formatAfNo(' mo ', 7) === 'GH-MO-00007');
check('remittance format', numbering.formatRemittanceNo('MO', '2026-12-11', 1) === 'REM-MO-202612-0001');
check('remittance format pads to four digits', numbering.formatRemittanceNo('CEB', '2026-07-15', 42) === 'REM-CEB-202607-0042');
check('period accepts YYYY-MM', numbering.periodFromDate('2026-07') === '202607');
check('period accepts YYYYMM', numbering.periodFromDate('202612') === '202612');
check('period accepts a Date', numbering.periodFromDate(new Date(2026, 11, 11)) === '202612');

console.log('\n[validation]');
let threw = false;
try { numbering.formatAfNo('', 1); } catch (_) { threw = true; }
check('empty branch code is rejected', threw);
threw = false;
try { numbering.formatAfNo('M-O', 1); } catch (_) { threw = true; }
check('branch code with punctuation is rejected', threw);
threw = false;
try { numbering.formatAfNo('MO', 0); } catch (_) { threw = true; }
check('zero sequence is rejected', threw);
threw = false;
try { numbering.formatAfNo('MO', numbering.MAX_AF_SEQUENCE + 1); } catch (_) { threw = true; }
check('AF overflow is rejected', threw);
threw = false;
try { numbering.formatRemittanceNo('MO', '2026-13-01', 1); } catch (_) { threw = true; }
check('invalid month is rejected', threw);

console.log('\n[parsing legacy and new numbers]');
check('legacy numeric AF', JSON.stringify(numbering.parseAfNo('0538')) === JSON.stringify({ format: 'legacy', sequence: 538, raw: '0538' }));
check('legacy GH AF', numbering.parseAfNo('GH-00042')?.format === 'legacy-global');
check('new AF round-trip', JSON.stringify(numbering.parseAfNo('GH-MO-00001')) === JSON.stringify({ format: 'branch', branchCode: 'MO', sequence: 1, raw: 'GH-MO-00001' }));
check('legacy monthly remittance', numbering.parseRemittanceNo('REM-202607-0001')?.format === 'legacy-monthly');
check('new remittance round-trip', JSON.stringify(numbering.parseRemittanceNo('REM-MO-202612-0001')) === JSON.stringify({ format: 'branch', branchCode: 'MO', period: '202612', sequence: 1, raw: 'REM-MO-202612-0001' }));
check('unknown AF is rejected', numbering.parseAfNo('NOT-AN-AF') === null);
check('unknown remittance is rejected', numbering.parseRemittanceNo('NOT-A-REMITTANCE') === null);

console.log('\n[unwired safety]');
check('main.js does not require numbering yet', !read('main.js').includes('sync-numbering'));
check('numbering uses the sync_counters table', read('src/js/sync-numbering.js').includes('sync_counters'));

const dbMode = process.argv.includes('--db');
if (!dbMode) {
  console.log('\nDatabase checks skipped (pass --db to run against a disposable database).');
  console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAILURE(S) ===`);
  process.exit(failures === 0 ? 0 : 1);
}

const configuredName = process.env.DB_NAME || 'goldenhope_db';
const testName = process.env.SYNC_NUMBERING_TEST_DB_NAME || 'goldenhope_sync_numbering_test';
if (testName === 'goldenhope_db' && !process.argv.includes('--force')) {
  console.error('\nRefusing to run --db against "goldenhope_db". Set SYNC_NUMBERING_TEST_DB_NAME or pass --force.');
  process.exit(1);
}
process.env.DB_NAME = testName;

const db = require('../src/js/database');
const { applySchema } = require('../src/js/pg-schema');
const { applySyncSchema } = require('../src/js/pg-sync-schema');

async function insert(conn, sql, params) {
  const [result] = await conn.execute(sql, params);
  if (!result.insertId) throw new Error(`insertId missing for: ${sql.slice(0, 60)}`);
  return result.insertId;
}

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

function randomSuffix() {
  return `${Date.now().toString(36)}${Math.floor(Math.random() * 46656).toString(36)}`
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

(async () => {
  console.log(`\n[database: ${testName}]`);
  check('test database differs from the configured database', testName !== configuredName, { configuredName, testName });

  await db.ensureDatabase();
  const pool = db.getPool();
  const conn = await pool.getConnection();
  let c1 = null;
  let c2 = null;
  try {
    await applySchema(pool);
    await applySyncSchema(pool);

    const suffix = randomSuffix();
    const branchCode = `T${suffix.slice(-6)}`;
    const otherBranchCode = `U${suffix.slice(-6)}`;
    const branchId = await insert(
      conn,
      'INSERT INTO branches ("Code","Name","Address","Status") VALUES (?,?,?,?)',
      [branchCode, `Test Branch ${suffix}`, 'Test Address', 'Active']
    );
    const otherBranchId = await insert(
      conn,
      'INSERT INTO branches ("Code","Name","Address","Status") VALUES (?,?,?,?)',
      [otherBranchCode, `Other Branch ${suffix}`, 'Other Address', 'Active']
    );

    const legacyAf = `${Date.now()}${String(Math.floor(Math.random() * 10000)).padStart(4, '0')}`;
    const legacyAfId = await insert(
      conn,
      'INSERT INTO members (af_no, registration_date, full_name, branch_id) VALUES (?, CURRENT_DATE, ?, ?)',
      [legacyAf, `Legacy Member ${suffix}`, branchId]
    );
    const existingNewAf = `GH-${branchCode}-00007`;
    await insert(
      conn,
      'INSERT INTO members (af_no, registration_date, full_name, branch_id) VALUES (?, CURRENT_DATE, ?, ?)',
      [existingNewAf, `Existing New Member ${suffix}`, branchId]
    );
    const legacyRemittanceNo = `REM-202607-${String(Date.now()).slice(-6)}${String(Math.floor(Math.random() * 100)).padStart(2, '0')}`;
    const legacyRemittanceId = await insert(
      conn,
      'INSERT INTO remittances ("RemittanceNo","DateDeposit","TotalDeposit","BranchId","Status") VALUES (?, CURRENT_DATE, ?, ?, ?)',
      [legacyRemittanceNo, 0, branchId, 'Completed']
    );

    const firstAf = await withTx(conn, () => numbering.nextAfNo(conn, branchId));
    check('first AF continues after the highest existing branch number', firstAf === `GH-${branchCode}-00008`, firstAf);
    const secondAf = await withTx(conn, () => numbering.nextAfNo(conn, branchId));
    check('second AF increments the counter', secondAf === `GH-${branchCode}-00009`, secondAf);

    const [legacyAfRow] = await conn.execute('SELECT af_no FROM members WHERE "Id" = ?', [legacyAfId]);
    check('legacy AF number is untouched', legacyAfRow[0].af_no === legacyAf, legacyAfRow[0]);

    const firstRem = await withTx(conn, () => numbering.nextRemittanceNo(conn, branchId, '2026-07-15'));
    check('first remittance starts at 1 for the branch/month', firstRem === `REM-${branchCode}-202607-0001`, firstRem);
    const secondRem = await withTx(conn, () => numbering.nextRemittanceNo(conn, branchId, '2026-07-20'));
    check('second remittance increments the branch/month counter', secondRem === `REM-${branchCode}-202607-0002`, secondRem);
    const otherMonthRem = await withTx(conn, () => numbering.nextRemittanceNo(conn, branchId, '2026-08-01'));
    check('a new month starts at 1', otherMonthRem === `REM-${branchCode}-202608-0001`, otherMonthRem);
    const otherBranchRem = await withTx(conn, () => numbering.nextRemittanceNo(conn, otherBranchId, '2026-07-15'));
    check('a different branch has its own counter', otherBranchRem === `REM-${otherBranchCode}-202607-0001`, otherBranchRem);
    const [legacyRemRow] = await conn.execute('SELECT "RemittanceNo" FROM remittances WHERE "Id" = ?', [legacyRemittanceId]);
    check('legacy remittance number is untouched', legacyRemRow[0].RemittanceNo === legacyRemittanceNo, legacyRemRow[0]);

    // Concurrent transactions must never receive the same number. The counter
    // row is locked by the first transaction and the second waits for it.
    c1 = await pool.getConnection();
    c2 = await pool.getConnection();
    async function allocateTen(c) {
      return withTx(c, async () => {
        const values = [];
        for (let i = 0; i < 10; i++) values.push(await numbering.nextAfNo(c, branchId));
        return values;
      });
    }
    const concurrent = (await Promise.all([allocateTen(c1), allocateTen(c2)])).flat();
    const sequences = concurrent.map((value) => numbering.parseAfNo(value).sequence).sort((a, b) => a - b);
    const unique = new Set(sequences);
    check('concurrent allocation returns 20 unique numbers', unique.size === 20, sequences);
    check('concurrent allocation is contiguous', sequences[sequences.length - 1] - sequences[0] === 19, sequences);

    // A rolled-back allocation must be reusable; the counter update rolls back
    // with the business row.
    await conn.beginTransaction();
    const rolledBack = await numbering.nextAfNo(conn, branchId);
    await conn.rollback();
    const reused = await withTx(conn, () => numbering.nextAfNo(conn, branchId));
    check('rolled-back allocation is reused', rolledBack === reused, { rolledBack, reused });
  } finally {
    if (c1) c1.release();
    if (c2) c2.release();
    conn.release();
    await pool.end();
  }

  console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAILURE(S) ===`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((error) => {
  console.error('\nDatabase test failed:', error.message);
  process.exit(1);
});
