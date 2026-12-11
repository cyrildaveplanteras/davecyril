// Configure the approved Phase 0 branch list.
//
//   node scripts/sync-configure-branches.js                 # dry run (read-only)
//   node scripts/sync-configure-branches.js --apply         # insert missing branches
//
// This script is intentionally narrow:
//   - it only inserts the approved branch codes when they are missing;
//   - it never changes an existing branch code or name;
//   - it never deletes anything;
//   - it is safe to run more than once.
//
// Branch codes are business identifiers used in new AF and remittance numbers.
// They are uppercase because every generated number is uppercase.
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const { getPool } = require('../src/js/database');

const APPROVED_BRANCHES = [
  { code: 'MO', name: 'Main Office' },
  { code: 'KAT', name: 'Katipunan Branch' },
  { code: 'MAN', name: 'Manukan Branch' },
  { code: 'SIN', name: 'Sindangan Branch' },
];

async function main() {
  const apply = process.argv.includes('--apply');
  const dbName = process.env.DB_NAME || 'goldenhope_db';
  const pool = getPool();

  console.log(`=== GoldenHope Phase 0 branches (${apply ? 'apply' : 'dry run'}) ===`);
  console.log(`Database: ${dbName}`);

  try {
    const [existing] = await pool.execute('SELECT "Id", "Code", "Name", "Status" FROM branches ORDER BY "Id"');
    const byCode = new Map(existing.map((row) => [String(row.Code).toUpperCase(), row]));
    const missing = [];
    const conflicts = [];

    for (const branch of APPROVED_BRANCHES) {
      const row = byCode.get(branch.code);
      if (!row) {
        missing.push(branch);
      } else if (String(row.Name) !== branch.name) {
        conflicts.push({ code: branch.code, expected: branch.name, actual: row.Name, id: row.Id });
      }
    }

    console.log('\nApproved branches:');
    for (const branch of APPROVED_BRANCHES) {
      const row = byCode.get(branch.code);
      console.log(
        `  ${branch.code.padEnd(4)} ${branch.name.padEnd(20)} ${row ? `Id=${row.Id} (${row.Status || 'no status'})` : 'MISSING'}`
      );
    }

    if (conflicts.length > 0) {
      console.error('\nExisting branch codes have different names; refusing to change them:');
      for (const conflict of conflicts) {
        console.error(`  ${conflict.code}: expected "${conflict.expected}", found "${conflict.actual}" (Id=${conflict.id})`);
      }
      process.exitCode = 1;
      return;
    }

    if (missing.length === 0) {
      console.log('\nAll approved branches already exist. Nothing to insert.');
      return;
    }

    if (!apply) {
      console.log(`\nWould insert ${missing.length} missing branch(es): ${missing.map((b) => b.code).join(', ')}.`);
      console.log('Re-run with --apply to insert them.');
      return;
    }

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      for (const branch of missing) {
        await conn.execute(
          'INSERT INTO branches ("Code", "Name", "Address", "ContactNo", "Status") VALUES (?, ?, ?, ?, ?)',
          [branch.code, branch.name, '', '', 'Active']
        );
      }
      await conn.commit();
    } catch (error) {
      try { await conn.rollback(); } catch (_) { /* ignore */ }
      throw error;
    } finally {
      conn.release();
    }

    const [after] = await pool.execute('SELECT "Id", "Code", "Name" FROM branches ORDER BY "Id"');
    console.log('\nInserted branches:');
    for (const branch of missing) {
      const row = after.find((item) => item.Code === branch.code);
      console.log(`  ${branch.code}  Id=${row.Id}  ${row.Name}`);
    }
    console.log('\nBranch configuration complete.');
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error('Branch configuration failed:', error.message);
  process.exit(1);
});
