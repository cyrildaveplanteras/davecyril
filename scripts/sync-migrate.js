// Apply or inspect the additive GoldenHope synchronization schema.
//
//   node scripts/sync-migrate.js           # read-only status
//   node scripts/sync-migrate.js --apply   # create sync columns/tables/indexes
//
// The app's normal boot path does NOT apply this schema unless
// GOLDENHOPE_SYNC_MIGRATIONS=1 is set (see pg-migrations.js). Use --apply on a
// disposable/test database while Phase 1 is being validated.
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const { ensureDatabase, getPool } = require('../src/js/database');
const { applySchema } = require('../src/js/pg-schema');
const { applySyncSchema, getSyncSchemaStatus } = require('../src/js/pg-sync-schema');

async function main() {
  const apply = process.argv.includes('--apply');
  const dbName = process.env.DB_NAME || 'goldenhope_db';

  console.log(`=== GoldenHope Sync Schema (${apply ? 'apply' : 'status'}) ===`);
  console.log(`Database: ${dbName}`);

  // Only create the database when explicitly applying. Status must stay read-only.
  if (apply) await ensureDatabase();
  const pool = getPool();

  try {
    if (!apply) {
      const status = await getSyncSchemaStatus(pool);
      console.log(JSON.stringify(status, null, 2));
      console.log(status.ok ? '\nSync schema is fully present.' : '\nSync schema is incomplete. Run with --apply.');
      if (!status.ok) process.exitCode = 1;
      return;
    }

    console.log('Applying base schema (idempotent)...');
    await applySchema(pool);
    console.log('Applying additive sync schema...');
    const result = await applySyncSchema(pool);
    console.log(
      `Applied/verified ${result.columns} column definition(s), ${result.tables} table(s), ${result.indexes} index(es).`
    );

    const status = await getSyncSchemaStatus(pool);
    console.log(JSON.stringify(status.settings, null, 2));
    if (!status.ok) {
      console.error('Sync schema verification failed:', JSON.stringify(status, null, 2));
      process.exitCode = 1;
      return;
    }
    console.log('\nSync schema applied and verified. Business sync remains disabled (sync.enabled=false).');
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error('Sync migration failed:', error.message);
  process.exit(1);
});
