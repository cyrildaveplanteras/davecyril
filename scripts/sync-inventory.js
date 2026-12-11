// Read-only inventory for the GoldenHope sync migration.
//
//   node scripts/sync-inventory.js
//   node scripts/sync-inventory.js --json reports/sync-inventory.json
//   node scripts/sync-inventory.js --strict
//
// This script only runs SELECT statements. It never creates, alters, updates, or
// deletes anything. Use it before and after a migration to compare row counts,
// branch ownership, referential integrity, and sync UUID coverage.
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const fs = require('fs');
const path = require('path');
const { getPool } = require('../src/js/database');
const { getSyncSchemaStatus, SYNC_TABLES } = require('../src/js/pg-sync-schema');

async function safe(pool, sql, params) {
  try {
    const [rows] = await pool.execute(sql, params);
    return { rows, error: null };
  } catch (error) {
    return { rows: [], error: error.message };
  }
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

async function main() {
  const jsonIndex = process.argv.indexOf('--json');
  const jsonPath = jsonIndex >= 0 ? process.argv[jsonIndex + 1] : null;
  const strict = process.argv.includes('--strict');
  const full = process.argv.includes('--full');

  const pool = getPool();
  const report = {
    generatedAt: new Date().toISOString(),
    database: {},
    tableCounts: {},
    sync: {},
    branches: {},
    users: {},
    integrity: {},
    changeLog: {},
    errors: [],
  };

  try {
    const dbInfo = await safe(
      pool,
      'SELECT current_database() AS name, version() AS version, pg_size_pretty(pg_database_size(current_database())) AS size'
    );
    report.database = dbInfo.rows[0] || { error: dbInfo.error };
    if (dbInfo.error) report.errors.push({ section: 'database', error: dbInfo.error });

    const tables = await safe(
      pool,
      "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY table_name"
    );
    for (const row of tables.rows) {
      const count = await safe(pool, `SELECT COUNT(*) AS cnt FROM ${quoteIdent(row.table_name)}`);
      report.tableCounts[row.table_name] = count.error ? { error: count.error } : Number(count.rows[0].cnt);
      if (count.error) report.errors.push({ section: `table:${row.table_name}`, error: count.error });
    }
    if (tables.error) report.errors.push({ section: 'table-list', error: tables.error });

    try {
      report.sync.status = await getSyncSchemaStatus(pool);
    } catch (error) {
      report.sync.status = { ok: false, error: error.message };
      report.errors.push({ section: 'sync-status', error: error.message });
    }

    const genUuid = await safe(pool, "SELECT COUNT(*) AS cnt FROM pg_proc WHERE proname = 'gen_random_uuid'");
    report.sync.genRandomUuid = Number((genUuid.rows[0] || {}).cnt || 0) > 0;

    report.sync.coverage = {};
    for (const table of SYNC_TABLES) {
      const missing = (report.sync.status.columns && report.sync.status.columns[table]) || [];
      if (missing.includes('sync_uuid')) continue;
      const coverage = await safe(
        pool,
        `SELECT COUNT(*) AS total, COUNT(sync_uuid) AS filled FROM ${quoteIdent(table)}`
      );
      const duplicates = await safe(
        pool,
        `SELECT COUNT(*) AS cnt FROM (SELECT sync_uuid FROM ${quoteIdent(table)} WHERE sync_uuid IS NOT NULL GROUP BY sync_uuid HAVING COUNT(*) > 1) d`
      );
      if (coverage.error) {
        report.errors.push({ section: `coverage:${table}`, error: coverage.error });
        continue;
      }
      report.sync.coverage[table] = {
        total: Number(coverage.rows[0].total),
        filled: Number(coverage.rows[0].filled),
        duplicateUuids: duplicates.error ? null : Number(duplicates.rows[0].cnt),
      };
    }

    const branchCount = await safe(pool, 'SELECT COUNT(*) AS cnt FROM branches');
    const branchRows = await safe(
      pool,
      `SELECT b."Id", b."Code", b."Name", b."Status", COUNT(m."Id") AS members
       FROM branches b
       LEFT JOIN members m ON m.branch_id = b."Id"
       GROUP BY b."Id", b."Code", b."Name", b."Status"
       ORDER BY b."Code"`
    );
    const membersNoBranch = await safe(pool, 'SELECT COUNT(*) AS cnt FROM members WHERE branch_id IS NULL');
    report.branches = {
      count: Number((branchCount.rows[0] || {}).cnt || 0),
      distribution: branchRows.rows,
      membersWithoutBranch: Number((membersNoBranch.rows[0] || {}).cnt || 0),
    };
    if (branchCount.error || branchRows.error || membersNoBranch.error) {
      report.errors.push({ section: 'branches', error: branchCount.error || branchRows.error || membersNoBranch.error });
    }

    const users = await safe(
      pool,
      `SELECT "Role", COALESCE(NULLIF("Branch", ''), '(none)') AS branch, COUNT(*) AS cnt
       FROM users
       GROUP BY "Role", COALESCE(NULLIF("Branch", ''), '(none)')
       ORDER BY "Role", branch`
    );
    const userTotals = await safe(
      pool,
      `SELECT COUNT(*) AS total,
              COUNT(*) FILTER (WHERE "IsActive" = 1) AS active,
              COUNT(*) FILTER (WHERE "IsLocked" = 1) AS locked
       FROM users`
    );
    report.users = {
      totals: userTotals.rows[0] || {},
      byRoleAndBranch: users.rows,
    };
    if (users.error || userTotals.error) {
      report.errors.push({ section: 'users', error: users.error || userTotals.error });
    }

    const duplicateAf = await safe(
      pool,
      'SELECT af_no, COUNT(*) AS cnt FROM members GROUP BY af_no HAVING COUNT(*) > 1 ORDER BY cnt DESC LIMIT 20'
    );
    const duplicateRemittance = await safe(
      pool,
      'SELECT "RemittanceNo", COUNT(*) AS cnt FROM remittances GROUP BY "RemittanceNo" HAVING COUNT(*) > 1 ORDER BY cnt DESC LIMIT 20'
    );

    const checks = [
      ['membersWithMissingBranch', 'SELECT COUNT(*) AS cnt FROM members m LEFT JOIN branches b ON m.branch_id = b."Id" WHERE m.branch_id IS NOT NULL AND b."Id" IS NULL'],
      ['remittancesWithMissingBranch', 'SELECT COUNT(*) AS cnt FROM remittances r LEFT JOIN branches b ON r."BranchId" = b."Id" WHERE r."BranchId" IS NOT NULL AND b."Id" IS NULL'],
      ['personnelWithMissingBranch', 'SELECT COUNT(*) AS cnt FROM personnel p LEFT JOIN branches b ON p."BranchId" = b."Id" WHERE b."Id" IS NULL'],
      ['membersWithInvalidAddress', `SELECT COUNT(*) AS cnt FROM members m
        LEFT JOIN ref_provinces p ON m.province_id = p.id
        LEFT JOIN ref_municipalities mu ON m.municipality_id = mu.id
        LEFT JOIN ref_barangays b ON m.barangay_id = b.id
        WHERE (m.province_id IS NOT NULL AND p.id IS NULL)
           OR (m.municipality_id IS NOT NULL AND mu.id IS NULL)
           OR (m.barangay_id IS NOT NULL AND b.id IS NULL)`],
      ['remittanceDetailsWithMissingRemittance', 'SELECT COUNT(*) AS cnt FROM remittance_details rd LEFT JOIN remittances r ON rd."RemittanceId" = r."Id" WHERE r."Id" IS NULL'],
      ['remittanceDetailsWithMissingMember', 'SELECT COUNT(*) AS cnt FROM remittance_details rd LEFT JOIN members m ON rd."MemberId" = m."Id" WHERE rd."MemberId" IS NOT NULL AND m."Id" IS NULL'],
      ['commissionsWithMissingRemittance', 'SELECT COUNT(*) AS cnt FROM commission_transactions ct LEFT JOIN remittances r ON ct."RemittanceId" = r."Id" WHERE r."Id" IS NULL'],
      ['commissionsWithMissingMember', 'SELECT COUNT(*) AS cnt FROM commission_transactions ct LEFT JOIN members m ON ct."MemberId" = m."Id" WHERE ct."MemberId" IS NOT NULL AND m."Id" IS NULL'],
      ['commissionsWithMissingCoordinator', 'SELECT COUNT(*) AS cnt FROM commission_transactions ct LEFT JOIN sales_coordinators sc ON ct."SalesCoordinatorId" = sc."Id" WHERE ct."SalesCoordinatorId" IS NOT NULL AND sc."Id" IS NULL'],
      ['renewalsWithMissingMember', 'SELECT COUNT(*) AS cnt FROM member_renewals mr LEFT JOIN members m ON mr.member_id = m."Id" WHERE m."Id" IS NULL'],
      ['renewalsWithMissingRemittance', 'SELECT COUNT(*) AS cnt FROM member_renewals mr LEFT JOIN remittances r ON mr.remittance_id = r."Id" WHERE r."Id" IS NULL'],
      ['damayanWithMissingDeathCase', 'SELECT COUNT(*) AS cnt FROM damayan_deductions d LEFT JOIN death_cases dc ON d."DeathCaseId" = dc."Id" WHERE dc."Id" IS NULL'],
      ['damayanWithMissingMember', 'SELECT COUNT(*) AS cnt FROM damayan_deductions d LEFT JOIN members m ON d."MemberId" = m."Id" WHERE m."Id" IS NULL'],
      ['hdaWithMissingMember', 'SELECT COUNT(*) AS cnt FROM hda_deductions d LEFT JOIN members m ON d."MemberId" = m."Id" WHERE m."Id" IS NULL'],
      ['deathCasesWithMissingMember', 'SELECT COUNT(*) AS cnt FROM death_cases dc LEFT JOIN members m ON dc."MemberId" = m."Id" WHERE dc."MemberId" IS NOT NULL AND m."Id" IS NULL'],
    ];

    for (const [name, sql] of checks) {
      const result = await safe(pool, sql);
      report.integrity[name] = result.error ? { error: result.error } : Number(result.rows[0].cnt);
      if (result.error) report.errors.push({ section: `integrity:${name}`, error: result.error });
    }
    report.integrity.duplicateAfNo = duplicateAf.error ? { error: duplicateAf.error } : duplicateAf.rows;
    report.integrity.duplicateRemittanceNo = duplicateRemittance.error ? { error: duplicateRemittance.error } : duplicateRemittance.rows;

    const changeLog = await safe(
      pool,
      'SELECT COUNT(*) AS cnt, COALESCE(MAX("Id"), 0) AS max_id FROM data_change_log'
    );
    report.changeLog = changeLog.error
      ? { error: changeLog.error }
      : { rows: Number(changeLog.rows[0].cnt), maxId: Number(changeLog.rows[0].max_id) };
    if (changeLog.error) report.errors.push({ section: 'change-log', error: changeLog.error });

    const settings = await safe(
      pool,
      `SELECT "SettingKey", "SettingValue" FROM app_settings
       WHERE "SettingKey" LIKE 'sync.%' OR "SettingKey" = 'installation.id'
       ORDER BY "SettingKey"`
    );
    report.settings = settings.error ? { error: settings.error } : settings.rows;
    if (settings.error) report.errors.push({ section: 'settings', error: settings.error });

    printSummary(report);

    if (jsonPath) {
      const target = path.resolve(jsonPath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, JSON.stringify(report, null, 2));
      console.log(`\nJSON report written to ${target}`);
    }
    if (full) console.log('\n' + JSON.stringify(report, null, 2));

    if (strict && hasAnomalies(report)) {
      console.error('\nStrict mode: anomalies were found.');
      process.exitCode = 1;
    }
  } finally {
    await pool.end();
  }
}

function hasAnomalies(report) {
  if (report.errors.length > 0) return true;
  if (report.branches.membersWithoutBranch > 0) return true;
  for (const value of Object.values(report.integrity)) {
    if (Array.isArray(value) && value.length > 0) return true;
    if (typeof value === 'number' && value > 0) return true;
  }
  for (const coverage of Object.values(report.sync.coverage || {})) {
    if (coverage.total !== coverage.filled || coverage.duplicateUuids > 0) return true;
  }
  return false;
}

function printSummary(report) {
  console.log('=== GoldenHope Sync Inventory ===');
  console.log(`Generated: ${report.generatedAt}`);
  if (report.database.name) {
    console.log(`Database: ${report.database.name} (${report.database.size})`);
    console.log(`Server: ${String(report.database.version).split(',')[0]}`);
  }

  console.log('\n[table counts]');
  for (const [table, count] of Object.entries(report.tableCounts)) {
    console.log(`  ${table}: ${typeof count === 'object' ? 'ERROR ' + count.error : count}`);
  }

  console.log('\n[branches]');
  console.log(`  branches: ${report.branches.count}`);
  console.log(`  members without branch: ${report.branches.membersWithoutBranch}`);
  for (const row of report.branches.distribution || []) {
    console.log(`  ${row.Code} ${row.Name}: ${row.members} member(s) [${row.Status}]`);
  }

  console.log('\n[users]');
  console.log(`  totals: ${JSON.stringify(report.users.totals)}`);
  for (const row of report.users.byRoleAndBranch || []) {
    console.log(`  ${row.Role} / ${row.branch}: ${row.cnt}`);
  }

  console.log('\n[integrity anomalies]');
  const anomalies = [];
  for (const [name, value] of Object.entries(report.integrity)) {
    if (Array.isArray(value)) {
      if (value.length > 0) anomalies.push(`${name}: ${value.length} row group(s)`);
    } else if (typeof value === 'number' && value > 0) {
      anomalies.push(`${name}: ${value}`);
    } else if (value && value.error) {
      anomalies.push(`${name}: ERROR ${value.error}`);
    }
  }
  console.log(anomalies.length ? '  ' + anomalies.join('\n  ') : '  none');

  console.log('\n[sync schema]');
  const status = report.sync.status || {};
  console.log(`  applied: ${status.ok ? 'yes' : 'no'}`);
  console.log(`  gen_random_uuid available: ${report.sync.genRandomUuid ? 'yes' : 'no'}`);
  for (const [table, coverage] of Object.entries(report.sync.coverage || {})) {
    console.log(`  ${table}: ${coverage.filled}/${coverage.total} UUIDs, ${coverage.duplicateUuids} duplicate(s)`);
  }
  if (status.missingTables && status.missingTables.length) {
    console.log(`  missing tables: ${status.missingTables.join(', ')}`);
  }
  if (status.missingColumns && status.missingColumns.length) {
    console.log(`  missing columns: ${status.missingColumns.join(', ')}`);
  }

  console.log('\n[change log]');
  console.log(`  rows: ${report.changeLog.rows}, max id: ${report.changeLog.maxId}`);

  if (report.errors.length) {
    console.log('\n[errors]');
    for (const error of report.errors) console.log(`  ${error.section}: ${error.error}`);
  }
}

main().catch((error) => {
  console.error('Inventory failed:', error.message);
  process.exit(1);
});
