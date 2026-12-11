// Backfill stable sync UUIDs for existing GoldenHope rows.
//
//   node scripts/sync-backfill-uuids.js                 # dry run (read-only)
//   node scripts/sync-backfill-uuids.js --apply         # write UUIDs/crosswalk
//   node scripts/sync-backfill-uuids.js --apply --json report.json
//
// The sync schema must already exist (run scripts/sync-migrate.js --apply on a
// disposable database first). Without --apply this script only runs SELECTs.
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const fs = require('fs');
const path = require('path');
const { getPool } = require('../src/js/database');
const { getSyncSchemaStatus } = require('../src/js/pg-sync-schema');
const {
  SYNC_ENTITY_DEFS,
  inspectEntity,
  backfillAll,
  validateAll,
} = require('../src/js/sync-uuid');

function argValue(name, fallback) {
  const eq = process.argv.find((arg) => arg.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const index = process.argv.indexOf(name);
  if (index >= 0 && process.argv[index + 1] && !process.argv[index + 1].startsWith('--')) {
    return process.argv[index + 1];
  }
  return fallback;
}

function selectedDefs() {
  const raw = argValue('--tables', '');
  if (!raw) return SYNC_ENTITY_DEFS;
  const wanted = new Set(raw.split(',').map((value) => value.trim()).filter(Boolean));
  const unknown = [...wanted].filter(
    (type) => !SYNC_ENTITY_DEFS.some((def) => def.entityType === type)
  );
  if (unknown.length > 0) {
    throw new Error(`Unknown entity type(s): ${unknown.join(', ')}`);
  }
  return SYNC_ENTITY_DEFS.filter((def) => wanted.has(def.entityType));
}

function printInspection(rows) {
  console.log('entity                     table                    total   filled  missing  cw-missing  cw-mismatch');
  for (const row of rows) {
    console.log(
      `${row.entityType.padEnd(26)} ${row.table.padEnd(24)} ${String(row.total).padStart(6)}  ${String(row.filled).padStart(6)}  ${String(row.missingUuid).padStart(7)}  ${String(row.missingCrosswalk).padStart(10)}  ${String(row.mismatchedCrosswalk).padStart(11)}`
    );
  }
}

function printBackfill(results) {
  console.log('entity                     table                    uuid+  version+  install+  branch+  crosswalk+');
  for (const row of results) {
    console.log(
      `${row.entityType.padEnd(26)} ${row.table.padEnd(24)} ${String(row.uuidUpdated).padStart(5)}  ${String(row.versionUpdated).padStart(8)}  ${String(row.installationUpdated).padStart(8)}  ${String(row.branchUpdated).padStart(7)}  ${String(row.crosswalkUpserted).padStart(10)}`
    );
  }
}

function printValidation(validation) {
  for (const entity of validation.entities) {
    const label = entity.ok ? 'PASS' : 'FAIL';
    const detail = `${entity.filled}/${entity.total} UUIDs, crosswalk ${entity.crosswalkCount}`;
    const issues = [];
    if (entity.missingUuid) issues.push(`missing=${entity.missingUuid}`);
    if (entity.duplicateUuids) issues.push(`duplicates=${entity.duplicateUuids}`);
    if (entity.invalidVersion) issues.push(`bad-version=${entity.invalidVersion}`);
    if (entity.missingInstallation) issues.push(`missing-installation=${entity.missingInstallation}`);
    if (entity.missingCrosswalk) issues.push(`missing-crosswalk=${entity.missingCrosswalk}`);
    if (entity.mismatchedCrosswalk) issues.push(`mismatched-crosswalk=${entity.mismatchedCrosswalk}`);
    if (entity.orphanCrosswalk) issues.push(`orphan-crosswalk=${entity.orphanCrosswalk}`);
    if (entity.crosswalkUuidMissing) issues.push(`crosswalk-uuid-missing=${entity.crosswalkUuidMissing}`);
    console.log(`  ${label}  ${entity.entityType}: ${detail}${issues.length ? '  -> ' + issues.join(', ') : ''}`);
  }
}

async function main() {
  const apply = process.argv.includes('--apply');
  const sourceKey = argValue('--source', 'LEGACY');
  const jsonPath = argValue('--json', null);
  const batchSize = parseInt(argValue('--batch-size', '500'), 10) || 500;
  const defs = selectedDefs();

  const pool = getPool();
  const report = {
    generatedAt: new Date().toISOString(),
    mode: apply ? 'apply' : 'dry-run',
    sourceKey,
    entities: defs.map((def) => def.entityType),
  };

  try {
    const schema = await getSyncSchemaStatus(pool);
    report.schemaOk = schema.ok;
    if (!schema.ok) {
      console.error('Sync schema is incomplete. Run "node scripts/sync-migrate.js --apply" first.');
      console.error(`Missing tables: ${schema.missingTables.join(', ') || '(none)'}`);
      console.error(`Missing columns: ${schema.missingColumns.slice(0, 10).join(', ')}${schema.missingColumns.length > 10 ? '…' : ''}`);
      process.exitCode = 1;
      return;
    }

    if (!apply) {
      console.log(`=== Sync UUID backfill dry run (source: ${sourceKey}) ===`);
      const rows = [];
      for (const def of defs) rows.push(await inspectEntity(pool, def, sourceKey));
      report.inspection = rows;
      printInspection(rows);
      console.log('\nNo changes written. Re-run with --apply to backfill.');
    } else {
      console.log(`=== Sync UUID backfill (source: ${sourceKey}) ===`);
      const result = await backfillAll(pool, {
        sourceKey,
        entityTypes: defs.map((def) => def.entityType),
        batchSize,
      });
      report.backfill = result.results;
      printBackfill(result.results);

      const validation = await validateAll(pool, { sourceKey });
      report.validation = validation;
      console.log('\n[validation]');
      printValidation(validation);
      console.log(validation.ok ? '\n=== ALL PASS ===' : '\n=== VALIDATION FAILED ===');
      if (!validation.ok) process.exitCode = 1;
    }

    if (jsonPath) {
      const target = path.resolve(jsonPath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, JSON.stringify(report, null, 2));
      console.log(`\nJSON report written to ${target}`);
    }
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error('Backfill failed:', error.message);
  process.exit(1);
});
