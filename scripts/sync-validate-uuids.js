// Read-only validation of sync UUID coverage and the legacy crosswalk.
//
//   node scripts/sync-validate-uuids.js
//   node scripts/sync-validate-uuids.js --source LEGACY --json report.json
//
// Exit code is 1 when any entity has missing/duplicate UUIDs, an incomplete
// crosswalk, or rows missing installation metadata. This script never writes to
// the database.
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const fs = require('fs');
const path = require('path');
const { getPool } = require('../src/js/database');
const { validateAll } = require('../src/js/sync-uuid');

function argValue(name, fallback) {
  const eq = process.argv.find((arg) => arg.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const index = process.argv.indexOf(name);
  if (index >= 0 && process.argv[index + 1] && !process.argv[index + 1].startsWith('--')) {
    return process.argv[index + 1];
  }
  return fallback;
}

function printEntity(entity) {
  const label = entity.ok ? 'PASS' : 'FAIL';
  const issues = [];
  if (entity.missingUuid) issues.push(`missing=${entity.missingUuid}`);
  if (entity.duplicateUuids) issues.push(`duplicates=${entity.duplicateUuids}`);
  if (entity.invalidVersion) issues.push(`bad-version=${entity.invalidVersion}`);
  if (entity.missingInstallation) issues.push(`missing-installation=${entity.missingInstallation}`);
  if (entity.missingCrosswalk) issues.push(`missing-crosswalk=${entity.missingCrosswalk}`);
  if (entity.mismatchedCrosswalk) issues.push(`mismatched-crosswalk=${entity.mismatchedCrosswalk}`);
  if (entity.orphanCrosswalk) issues.push(`orphan-crosswalk=${entity.orphanCrosswalk}`);
  if (entity.crosswalkUuidMissing) issues.push(`crosswalk-uuid-missing=${entity.crosswalkUuidMissing}`);
  console.log(
    `  ${label}  ${entity.entityType.padEnd(24)} ${String(entity.filled).padStart(7)}/${String(entity.total).padEnd(7)} UUIDs, crosswalk ${String(entity.crosswalkCount).padStart(7)}${issues.length ? '  -> ' + issues.join(', ') : ''}`
  );
}

async function main() {
  const sourceKey = argValue('--source', 'LEGACY');
  const jsonPath = argValue('--json', null);
  const pool = getPool();

  try {
    const validation = await validateAll(pool, { sourceKey });
    console.log(`=== Sync UUID validation (source: ${sourceKey}) ===`);
    if (!validation.schemaOk) {
      console.error('Sync schema is incomplete:', validation.error);
      console.error(`Missing tables: ${(validation.missingTables || []).join(', ') || '(none)'}`);
      process.exitCode = 1;
      return;
    }

    for (const entity of validation.entities) printEntity(entity);
    console.log(validation.ok ? '\n=== ALL PASS ===' : '\n=== VALIDATION FAILED ===');
    if (!validation.ok) process.exitCode = 1;

    if (jsonPath) {
      const target = path.resolve(jsonPath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, JSON.stringify({ generatedAt: new Date().toISOString(), ...validation }, null, 2));
      console.log(`\nJSON report written to ${target}`);
    }
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error('Validation failed:', error.message);
  process.exit(1);
});
