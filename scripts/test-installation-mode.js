// Tests for installation mode, branch-scoped batch selection, and the
// Main Office-only renewal cutoff.
//
//   node scripts/test-installation-mode.js          # static checks only
//   node scripts/test-installation-mode.js --db     # run against a disposable DB
//
// The --db mode uses goldenhope_installation_mode_test by default and refuses
// the normal goldenhope_db name unless --force is supplied.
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
function handlerBody(source, name) {
  const start = source.indexOf(`ipcMain.handle('${name}'`);
  if (start === -1) return '';
  const next = source.indexOf('ipcMain.handle(', start + 10);
  return source.slice(start, next === -1 ? source.length : next);
}

const installationMode = require('../src/js/installation-mode');
const BusinessRules = require('../src/js/business-rules');

console.log('\n[static checks]');
const mainSource = read('main.js');
const migrationsSource = read('src/js/pg-migrations.js');

check('the MO initial batch constant is 10',
  BusinessRules.RULES.MO_INITIAL_BATCH_MAX_ID === 10);
check('the Main Office renewal cutoff starts at id 11',
  BusinessRules.renewalCutoffId(true) === 11);
check('the branch renewal cutoff starts at id 0',
  BusinessRules.renewalCutoffId(false) === 0);

check('the paid-through fallback accepts the installation mode',
  /getMemberPaidThroughDate\(memberId, pool, today, options = \{\}\)/.test(mainSource) &&
  /options\.isMainOffice !== false/.test(mainSource));
check('the paid-through fallback passes the installation mode',
  /getMemberPaidThroughDate\(member\.Id, pool, today, \{[\s\S]{0,40}isMainOffice: mode\.isMainOffice/.test(mainSource));
check('the renewal ledger uses the shared cutoff',
  mainSource.includes('const cutoffId = BusinessRules.renewalCutoffId(isMainOffice)'));
check('the remittance save passes the installation mode to renewals',
  mainSource.includes('{ isMainOffice: saveMode.isMainOffice }'));
check('the renewal backfill uses the shared cutoff',
  migrationsSource.includes('BusinessRules.renewalCutoffId(mode.isMainOffice)'));

const deathBody = handlerBody(mainSource, 'deathcases:process');
check('death-case processing scopes the active member count',
  deathBody.includes('scopeBranchId') &&
  deathBody.includes("WHERE member_status='Active'") &&
  deathBody.includes('scopeSql'));
check('death-case processing rejects a member from another branch',
  deathBody.includes('Record the death case in the branch that owns the member'));
check('bulk deductions scope the member query',
  handlerBody(mainSource, 'deduction:bulk').includes("where += ' AND branch_id = ?'"));
check('deduction preview mirrors the bulk scope',
  handlerBody(mainSource, 'deduction:preview').includes("mode.completeProfile ? ' AND branch_id = ?' : ''"));
check('individual deductions reject a foreign member',
  handlerBody(mainSource, 'deduction:individual').includes('Record the deduction in the branch that owns the member'));
const hdaBody = handlerBody(mainSource, 'hdaDeduction:bulk');
check('HDA fallback selects only the branch members',
  hdaBody.includes("member_status = ? AND branch_id = ?"));
check('HDA explicit ids from another branch are skipped',
  hdaBody.includes("Owned by another branch"));

check('only the MO branch code selects Main Office legacy rules',
  installationMode.isMainOfficeBranchCode('MO') &&
  !installationMode.isMainOfficeBranchCode('KAT'));
check('branch codes normalize before comparison',
  installationMode.isMainOfficeBranchCode(' mo ') &&
  installationMode.normalizeBranchCode('kat') === 'KAT');

if (!process.argv.includes('--db')) {
  console.log('\n(database checks skipped; pass --db to run them)');
  console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAILURE(S) ===`);
  process.exit(failures === 0 ? 0 : 1);
}

const configuredName = process.env.DB_NAME || 'goldenhope_db';
const testName = process.env.INSTALLATION_MODE_TEST_DB_NAME || 'goldenhope_installation_mode_test';
if (testName === 'goldenhope_db' && !process.argv.includes('--force')) {
  console.error('\nRefusing to run --db against "goldenhope_db". Set INSTALLATION_MODE_TEST_DB_NAME or pass --force.');
  process.exit(1);
}
process.env.DB_NAME = testName;

const db = require('../src/js/database');
const { applySchema } = require('../src/js/pg-schema');
const { backfillMemberRenewals } = require('../src/js/pg-migrations');

async function setSetting(pool, key, value) {
  await pool.execute(
    `INSERT INTO app_settings ("SettingKey","SettingValue") VALUES (?,?)
     ON CONFLICT ("SettingKey") DO UPDATE SET "SettingValue" = EXCLUDED."SettingValue"`,
    [key, value]
  );
}

async function insert(pool, sql, params) {
  const [result] = await pool.execute(sql, params);
  return Number(result.insertId);
}

async function resetData(pool) {
  const tables = [
    'notifications',
    'hda_deductions',
    'damayan_deductions',
    'death_cases',
    'member_renewals',
    'remittance_details',
    'remittances',
    'members',
    'branches',
    'app_settings',
  ];
  for (const table of tables) {
    try { await pool.execute(`DELETE FROM ${table}`); } catch (_) { /* table optional */ }
  }
}

(async () => {
  console.log(`\n[database: ${testName}]`);
  check('test database differs from the configured database', testName !== configuredName, { configuredName, testName });

  await db.ensureDatabase();
  const pool = db.getPool();
  try {
    await applySchema(pool);
    await resetData(pool);

    const moBranch = await insert(pool,
      'INSERT INTO branches ("Code","Name","Address","Status") VALUES (?,?,?,?)',
      ['MO', 'Main Office', 'Poblacion', 'Active']);
    const katBranch = await insert(pool,
      'INSERT INTO branches ("Code","Name","Address","Status") VALUES (?,?,?,?)',
      ['KAT', 'Katipunan', 'Katipunan', 'Active']);
    const manBranch = await insert(pool,
      'INSERT INTO branches ("Code","Name","Address","Status") VALUES (?,?,?,?)',
      ['MAN', 'Manukan', 'Manukan', 'Active']);

    console.log('\n[installation mode]');
    let mode = await installationMode.loadInstallationMode(pool);
    check('a fresh database defaults to Main Office legacy behavior',
      mode.completeProfile === false && mode.isMainOffice === true && mode.branchId == null);

    await setSetting(pool, 'sync.schema.enabled', 'true');
    mode = await installationMode.loadInstallationMode(pool);
    check('enabling sync without a branch profile stays Main Office',
      mode.completeProfile === false && mode.isMainOffice === true);

    await setSetting(pool, 'sync.installation.branch_id', String(katBranch));
    await setSetting(pool, 'sync.installation.branch_code', 'KAT');
    mode = await installationMode.loadInstallationMode(pool);
    check('a complete branch profile leaves Main Office mode',
      mode.completeProfile === true && mode.isMainOffice === false &&
      mode.branchId === katBranch && mode.branchCode === 'KAT');

    await setSetting(pool, 'sync.installation.branch_code', 'MO');
    mode = await installationMode.loadInstallationMode(pool);
    check('the MO branch code keeps Main Office legacy behavior',
      mode.completeProfile === true && mode.isMainOffice === true);

    await setSetting(pool, 'sync.installation.branch_code', 'KAT');
    await setSetting(pool, 'sync.installation.branch_id', 'not-a-number');
    mode = await installationMode.loadInstallationMode(pool);
    check('an invalid branch id falls back to Main Office legacy behavior',
      mode.completeProfile === false && mode.isMainOffice === true);

    console.log('\n[branch-scoped batch selection]');
    const katMemberA = await insert(pool,
      `INSERT INTO members (af_no, registration_date, full_name, branch_id, member_status)
       VALUES (?,?,?,?,?)`,
      ['GH-KAT-SCOPE-01', '2026-03-05', 'Katipunan Scope A', katBranch, 'Active']);
    const katMemberB = await insert(pool,
      `INSERT INTO members (af_no, registration_date, full_name, branch_id, member_status)
       VALUES (?,?,?,?,?)`,
      ['GH-KAT-SCOPE-02', '2026-03-18', 'Katipunan Scope B', katBranch, 'Active']);
    const manMember = await insert(pool,
      `INSERT INTO members (af_no, registration_date, full_name, branch_id, member_status)
       VALUES (?,?,?,?,?)`,
      ['GH-MAN-SCOPE-01', '2026-04-10', 'Manukan Scope A', manBranch, 'Active']);
    await insert(pool,
      `INSERT INTO members (af_no, registration_date, full_name, branch_id, member_status)
       VALUES (?,?,?,?,?)`,
      ['GH-KAT-SCOPE-03', '2026-03-30', 'Katipunan Inactive', katBranch, 'Inactive']);

    // The handler fragment: scope only when the installation profile is complete.
    const katScope = { sql: ' AND branch_id = ?', params: [katBranch] };

    const [activeCount] = await pool.execute(
      "SELECT COUNT(*) as cnt FROM members WHERE member_status='Active'" + katScope.sql,
      katScope.params
    );
    check('the scoped death-case count covers only the branch',
      Number(activeCount[0].cnt) === 2, activeCount[0]);

    const [monthCount] = await pool.execute(
      "SELECT COUNT(*) as cnt FROM members WHERE member_status='Active' AND TO_CHAR(registration_date, 'YYYY-MM') = ?" + katScope.sql,
      ['2026-03', ...katScope.params]
    );
    check('the scoped month preview covers only the branch',
      Number(monthCount[0].cnt) === 2, monthCount[0]);

    const [deathCase] = await pool.execute(
      `INSERT INTO death_cases (MemberId,DeceasedName,DateOfDeath,CauseOfDeath,Beneficiary,TotalMembersAffected,TotalDeduction,ProcessedBy)
       VALUES (?,?,?,?,?,?,?,?)`,
      [katMemberA, 'Katipunan Scope A', '2026-05-01', 'Bulk Deduction', '', 2, 10, null]
    );
    await pool.execute(
      "INSERT INTO damayan_deductions (DeathCaseId,MemberId,Amount) SELECT ?, Id, ? FROM members WHERE member_status = ?" + katScope.sql,
      [deathCase.insertId, 5, 'Active', ...katScope.params]
    );
    const [damayanRows] = await pool.execute(
      'SELECT "MemberId" FROM damayan_deductions WHERE "DeathCaseId" = ? ORDER BY "MemberId"',
      [deathCase.insertId]
    );
    check('death-case damayan rows are created for branch members only',
      damayanRows.length === 2 &&
      damayanRows.map((row) => Number(row.MemberId)).sort((a, b) => a - b).join(',') ===
      [katMemberA, katMemberB].sort((a, b) => a - b).join(','), damayanRows);

    const [hdaFallback] = await pool.execute(
      'SELECT Id FROM members WHERE member_status = ? AND branch_id = ?',
      ['Active', katBranch]
    );
    check('the HDA fallback selects only branch members',
      hdaFallback.length === 2 &&
      hdaFallback.every((row) => [katMemberA, katMemberB].includes(Number(row.Id))));

    const [foreignHda] = await pool.execute(
      'SELECT full_name, af_no, branch_id FROM members WHERE Id = ?',
      [manMember]
    );
    check('an explicit foreign HDA id would be skipped',
      foreignHda.length === 1 && Number(foreignHda[0].branch_id) !== katBranch);

    const [foreignDeath] = await pool.execute(
      'SELECT branch_id FROM members WHERE Id = ?',
      [manMember]
    );
    check('a death case for a foreign member would be rejected',
      foreignDeath.length === 1 && Number(foreignDeath[0].branch_id) !== katBranch);

    console.log('\n[renewal cutoff by installation mode]');
    const branchRenewalMember = await insert(pool,
      `INSERT INTO members (af_no, registration_date, full_name, branch_id, member_status, "CreatedAt")
       VALUES (?,?,?,?,?,?)`,
      ['GH-KAT-REN-01', '2026-01-05', 'Katipunan Renewal', katBranch, 'Active', '2026-01-05 08:00:00']);
    const bothModeMember = await insert(pool,
      `INSERT INTO members (af_no, registration_date, full_name, branch_id, member_status, "CreatedAt")
       VALUES (?,?,?,?,?,?)`,
      ['GH-KAT-REN-02', '2026-02-10', 'Katipunan Renewal B', katBranch, 'Active', '2026-02-10 08:00:00']);

    // Branch-local number series: ids 1 and 2. The first payment is the
    // registration fee, the second is the first genuine renewal.
    await pool.execute(
      `INSERT INTO remittances ("Id","RemittanceNo","DateDeposit","TotalDeposit","BranchId","Status")
       VALUES (?,?,?,?,?,?)`,
      [1, 'REM-KAT-202601-0001', '2026-01-10', 250, katBranch, 'Completed']);
    await pool.execute(
      `INSERT INTO remittances ("Id","RemittanceNo","DateDeposit","TotalDeposit","BranchId","Status")
       VALUES (?,?,?,?,?,?)`,
      [2, 'REM-KAT-202701-0001', '2027-01-10', 250, katBranch, 'Completed']);
    // Main Office series: ids 11 and 12 are genuine renewals there too.
    await pool.execute(
      `INSERT INTO remittances ("Id","RemittanceNo","DateDeposit","TotalDeposit","BranchId","Status")
       VALUES (?,?,?,?,?,?)`,
      [11, 'REM-MO-202602-0011', '2026-02-15', 350, moBranch, 'Completed']);
    await pool.execute(
      `INSERT INTO remittances ("Id","RemittanceNo","DateDeposit","TotalDeposit","BranchId","Status")
       VALUES (?,?,?,?,?,?)`,
      [12, 'REM-MO-202702-0012', '2027-02-15', 350, moBranch, 'Completed']);

    const detailRows = [
      [1, branchRenewalMember, 250],
      [2, branchRenewalMember, 250],
      [11, bothModeMember, 350],
      [12, bothModeMember, 350],
    ];
    for (const [remittanceId, memberId, mf] of detailRows) {
      await pool.execute(
        `INSERT INTO remittance_details ("RemittanceId","MemberId","MF","Total")
         VALUES (?,?,?,?)`,
        [remittanceId, memberId, mf, mf]
      );
    }

    // Branch installation: every id counts, the 90-day grace guard still
    // excludes the registration fee.
    await setSetting(pool, 'sync.installation.branch_id', String(katBranch));
    await setSetting(pool, 'sync.installation.branch_code', 'KAT');
    await backfillMemberRenewals(pool);

    const renewalsFor = async (memberId) => {
      const [rows] = await pool.execute(
        'SELECT remittance_id FROM member_renewals WHERE member_id = ? ORDER BY remittance_id',
        [memberId]
      );
      return rows.map((row) => Number(row.remittance_id));
    };
    check('the branch records the first genuine renewal from local id 2',
      (await renewalsFor(branchRenewalMember)).join(',') === '2',
      await renewalsFor(branchRenewalMember));
    check('the branch records the id 12 renewal',
      (await renewalsFor(bothModeMember)).join(',') === '12',
      await renewalsFor(bothModeMember));

    const [branchLocks] = await pool.execute(
      'SELECT "Id", mf_locked, mf_locked_amount FROM members WHERE "Id" IN (?,?) ORDER BY "Id"',
      [branchRenewalMember, bothModeMember]
    );
    check('the branch locks both first-renewal amounts',
      branchLocks.every((row) => row.mf_locked === true) &&
      Number(branchLocks[0].mf_locked_amount) === 250 &&
      Number(branchLocks[1].mf_locked_amount) === 350, branchLocks);

    // Main Office: ids 1-10 are the import batch, so the branch member must
    // lose the id 2 renewal; the id 12 member keeps its renewal.
    await setSetting(pool, 'sync.installation.branch_code', 'MO');
    await setSetting(pool, 'sync.installation.branch_id', String(moBranch));
    await pool.execute('DELETE FROM member_renewals WHERE member_id IN (?,?)',
      [branchRenewalMember, bothModeMember]);
    await pool.execute(
      'UPDATE members SET mf_locked = FALSE, mf_locked_amount = NULL, mf_locked_at = NULL WHERE "Id" IN (?,?)',
      [branchRenewalMember, bothModeMember]);
    await pool.execute('DELETE FROM app_settings WHERE "SettingKey" = ?', ['mf_lock_backfill_v3']);
    await backfillMemberRenewals(pool);

    check('the Main Office ignores the legacy id 2 renewal',
      (await renewalsFor(branchRenewalMember)).length === 0,
      await renewalsFor(branchRenewalMember));
    check('the Main Office still records the id 12 renewal',
      (await renewalsFor(bothModeMember)).join(',') === '12',
      await renewalsFor(bothModeMember));
    const [moLocks] = await pool.execute(
      'SELECT mf_locked FROM members WHERE "Id" = ?',
      [branchRenewalMember]
    );
    check('the Main Office leaves the legacy-only member unlocked',
      moLocks[0].mf_locked === false || moLocks[0].mf_locked === null, moLocks[0]);

    // The paid-through fallback uses the same cutoff. Mirror its query and
    // assert the branch sees the local payment while the Main Office does not.
    const paidThroughSql =
      `SELECT r.Id FROM remittance_details rd JOIN remittances r ON rd."RemittanceId" = r."Id"
        WHERE rd."MemberId" = ? AND rd."MF" IN (?, ?) AND r."Status" = 'Completed' AND r."Id" >= ?
        ORDER BY r."DateDeposit" DESC LIMIT 1`;
    const [branchPaid] = await pool.execute(paidThroughSql,
      [branchRenewalMember, 250, 350, BusinessRules.renewalCutoffId(false)]);
    const [moPaid] = await pool.execute(paidThroughSql,
      [branchRenewalMember, 250, 350, BusinessRules.renewalCutoffId(true)]);
    check('the branch paid-through fallback sees the local payment',
      branchPaid.length === 1 && Number(branchPaid[0].Id) === 2, branchPaid);
    check('the Main Office paid-through fallback ignores ids 1-10',
      moPaid.length === 0, moPaid);
  } finally {
    await pool.end();
  }

  console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAILURE(S) ===`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((error) => {
  console.error('\nDatabase test failed:', error.message);
  process.exit(1);
});
