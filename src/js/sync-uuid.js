// UUID backfill and validation for the GoldenHope sync schema.
//
// Existing rows keep their integer primary keys. This module adds a stable
// sync_uuid to each synchronized row and records the legacy ID -> UUID mapping
// in sync_id_crosswalk. Both operations are idempotent: rerunning fills only
// what is missing and repairs a crosswalk that drifted from its row.
//
// Nothing here is called by the running application yet. The Phase 3 write path
// will generate UUIDs for new records; this module covers pre-existing data.

const crypto = require('crypto');
const { getSyncSchemaStatus } = require('./pg-sync-schema');

// branchExpr is evaluated with the target table aliased as "t". A null value
// means the entity is global and has no branch ownership column.
const SYNC_ENTITY_DEFS = [
  { entityType: 'member', table: 'members', pk: 'Id', branchExpr: 't.branch_id' },
  { entityType: 'remittance', table: 'remittances', pk: 'Id', branchExpr: 't."BranchId"' },
  {
    entityType: 'remittance_detail',
    table: 'remittance_details',
    pk: 'Id',
    branchExpr: '(SELECT r."BranchId" FROM remittances r WHERE r."Id" = t."RemittanceId")',
  },
  {
    entityType: 'member_renewal',
    table: 'member_renewals',
    pk: 'id',
    branchExpr: '(SELECT m.branch_id FROM members m WHERE m."Id" = t.member_id)',
  },
  {
    entityType: 'commission_transaction',
    table: 'commission_transactions',
    pk: 'Id',
    branchExpr: '(SELECT r."BranchId" FROM remittances r WHERE r."Id" = t."RemittanceId")',
  },
  {
    entityType: 'damayan_deduction',
    table: 'damayan_deductions',
    pk: 'Id',
    branchExpr: '(SELECT m.branch_id FROM members m WHERE m."Id" = t."MemberId")',
  },
  {
    entityType: 'hda_deduction',
    table: 'hda_deductions',
    pk: 'Id',
    branchExpr: '(SELECT m.branch_id FROM members m WHERE m."Id" = t."MemberId")',
  },
  {
    entityType: 'death_case',
    table: 'death_cases',
    pk: 'Id',
    branchExpr: '(SELECT m.branch_id FROM members m WHERE m."Id" = t."MemberId")',
  },
  { entityType: 'sales_coordinator', table: 'sales_coordinators', pk: 'Id', branchExpr: null },
  { entityType: 'barangay_coordinator', table: 'barangay_coordinators', pk: 'Id', branchExpr: null },
  { entityType: 'personnel', table: 'personnel', pk: 'Id', branchExpr: 't."BranchId"' },
  { entityType: 'branch', table: 'branches', pk: 'Id', branchExpr: 't."Id"' },
];

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function tableRef(def) {
  return quoteIdent(def.table);
}

function pkRef(def) {
  return `t.${quoteIdent(def.pk)}`;
}

function asNumber(value) {
  return Number(value || 0);
}

async function getInstallationId(pool) {
  const [rows] = await pool.execute(
    'SELECT "SettingValue" FROM app_settings WHERE "SettingKey" = ?',
    ['installation.id']
  );
  const id = rows.length > 0 ? rows[0].SettingValue : null;
  if (!id) {
    throw new Error('installation.id is missing. Run "node scripts/sync-migrate.js --apply" first.');
  }
  return id;
}

async function supportsGenRandomUuid(pool) {
  const [rows] = await pool.execute(
    "SELECT COUNT(*) AS cnt FROM pg_proc WHERE proname = 'gen_random_uuid'"
  );
  return asNumber(rows[0].cnt) > 0;
}

async function countOne(pool, sql, params) {
  const [rows] = await pool.execute(sql, params);
  return asNumber(rows[0] && rows[0].cnt);
}

// Read-only per-entity snapshot. Used by the dry-run, the validator, and tests.
async function inspectEntity(pool, def, sourceKey = 'LEGACY') {
  const [base] = await pool.execute(
    `SELECT COUNT(*) AS total,
            COUNT(*) FILTER (WHERE sync_uuid IS NULL) AS missing_uuid,
            COUNT(*) FILTER (WHERE sync_uuid IS NOT NULL) AS filled
     FROM ${tableRef(def)}`
  );

  const crosswalkCount = await countOne(
    pool,
    'SELECT COUNT(*) AS cnt FROM sync_id_crosswalk WHERE entity_type = ? AND source_key = ?',
    [def.entityType, sourceKey]
  );
  const missingCrosswalk = await countOne(
    pool,
    `SELECT COUNT(*) AS cnt FROM ${tableRef(def)} t
     WHERE t.sync_uuid IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM sync_id_crosswalk c
         WHERE c.entity_type = ? AND c.source_key = ? AND c.legacy_id = ${pkRef(def)}
       )`,
    [def.entityType, sourceKey]
  );
  const mismatchedCrosswalk = await countOne(
    pool,
    `SELECT COUNT(*) AS cnt FROM ${tableRef(def)} t
     JOIN sync_id_crosswalk c
       ON c.entity_type = ? AND c.source_key = ? AND c.legacy_id = ${pkRef(def)}
     WHERE t.sync_uuid IS DISTINCT FROM c.sync_uuid`,
    [def.entityType, sourceKey]
  );
  const orphanCrosswalk = await countOne(
    pool,
    `SELECT COUNT(*) AS cnt FROM sync_id_crosswalk c
     WHERE c.entity_type = ? AND c.source_key = ?
       AND NOT EXISTS (SELECT 1 FROM ${tableRef(def)} t WHERE ${pkRef(def)} = c.legacy_id)`,
    [def.entityType, sourceKey]
  );
  const crosswalkUuidMissing = await countOne(
    pool,
    `SELECT COUNT(*) AS cnt FROM sync_id_crosswalk c
     WHERE c.entity_type = ? AND c.source_key = ?
       AND NOT EXISTS (SELECT 1 FROM ${tableRef(def)} t WHERE t.sync_uuid = c.sync_uuid)`,
    [def.entityType, sourceKey]
  );
  const duplicateUuids = await countOne(
    pool,
    `SELECT COUNT(*) AS cnt FROM (
       SELECT sync_uuid FROM ${tableRef(def)}
       WHERE sync_uuid IS NOT NULL
       GROUP BY sync_uuid HAVING COUNT(*) > 1
     ) d`
  );
  const invalidVersion = await countOne(
    pool,
    `SELECT COUNT(*) AS cnt FROM ${tableRef(def)} WHERE record_version IS NULL OR record_version < 1`
  );
  const missingInstallation = await countOne(
    pool,
    `SELECT COUNT(*) AS cnt FROM ${tableRef(def)} WHERE origin_installation_id IS NULL`
  );

  return {
    entityType: def.entityType,
    table: def.table,
    total: asNumber(base[0].total),
    filled: asNumber(base[0].filled),
    missingUuid: asNumber(base[0].missing_uuid),
    crosswalkCount,
    missingCrosswalk,
    mismatchedCrosswalk,
    orphanCrosswalk,
    crosswalkUuidMissing,
    duplicateUuids,
    invalidVersion,
    missingInstallation,
  };
}

async function assignWithNode(pool, def, batchSize = 500) {
  let updated = 0;
  for (;;) {
    const [rows] = await pool.execute(
      `SELECT ${pkRef(def)} AS legacy_id
       FROM ${tableRef(def)} t
       WHERE t.sync_uuid IS NULL
       ORDER BY ${pkRef(def)}
       LIMIT ?`,
      [batchSize]
    );
    if (rows.length === 0) break;
    for (const row of rows) {
      const [result] = await pool.execute(
        `UPDATE ${tableRef(def)}
         SET sync_uuid = ?
         WHERE ${quoteIdent(def.pk)} = ? AND sync_uuid IS NULL`,
        [crypto.randomUUID(), row.legacy_id]
      );
      updated += asNumber(result.affectedRows);
    }
    if (rows.length < batchSize) break;
  }
  return updated;
}

// Fill UUIDs, installation/version metadata, branch ownership, and the legacy
// crosswalk for one entity. Safe to call repeatedly.
async function backfillEntity(pool, def, options = {}) {
  const sourceKey = options.sourceKey || 'LEGACY';
  const installationId = options.installationId || (await getInstallationId(pool));
  const hasGenRandomUuid = options.hasGenRandomUuid !== false;

  let uuidUpdated = 0;
  if (hasGenRandomUuid) {
    const [result] = await pool.execute(
      `UPDATE ${tableRef(def)} SET sync_uuid = gen_random_uuid() WHERE sync_uuid IS NULL`
    );
    uuidUpdated = asNumber(result.affectedRows);
  } else {
    uuidUpdated = await assignWithNode(pool, def, options.batchSize || 500);
  }

  const [versionResult] = await pool.execute(
    `UPDATE ${tableRef(def)}
     SET record_version = 1
     WHERE record_version IS NULL OR record_version < 1`
  );

  const [installationResult] = await pool.execute(
    `UPDATE ${tableRef(def)}
     SET origin_installation_id = ?
     WHERE origin_installation_id IS NULL`,
    [installationId]
  );

  let branchUpdated = 0;
  if (def.branchExpr) {
    const [branchResult] = await pool.execute(
      `UPDATE ${tableRef(def)} t
       SET origin_branch_id = COALESCE(t.origin_branch_id, ${def.branchExpr})
       WHERE t.origin_branch_id IS NULL`
    );
    branchUpdated = asNumber(branchResult.affectedRows);
  }

  const [crosswalkResult] = await pool.execute(
    `INSERT INTO sync_id_crosswalk (entity_type, legacy_id, source_key, sync_uuid)
     SELECT ?::text, ${pkRef(def)}, ?::text, t.sync_uuid
     FROM ${tableRef(def)} t
     WHERE t.sync_uuid IS NOT NULL
     ON CONFLICT (entity_type, legacy_id, source_key)
     DO UPDATE SET sync_uuid = EXCLUDED.sync_uuid
     WHERE sync_id_crosswalk.sync_uuid IS DISTINCT FROM EXCLUDED.sync_uuid`,
    [def.entityType, sourceKey]
  );

  return {
    entityType: def.entityType,
    table: def.table,
    uuidUpdated,
    versionUpdated: asNumber(versionResult.affectedRows),
    installationUpdated: asNumber(installationResult.affectedRows),
    branchUpdated,
    crosswalkUpserted: asNumber(crosswalkResult.affectedRows),
  };
}

function selectDefs(options = {}) {
  if (!options.entityTypes || options.entityTypes.length === 0) return SYNC_ENTITY_DEFS;
  const wanted = new Set(options.entityTypes);
  return SYNC_ENTITY_DEFS.filter((def) => wanted.has(def.entityType));
}

async function requireSchema(pool) {
  const status = await getSyncSchemaStatus(pool);
  if (!status.ok) {
    const missing = [
      ...status.missingTables,
      ...status.missingColumns,
      ...status.missingIndexes,
    ];
    throw new Error(
      `Sync schema is incomplete. Run "node scripts/sync-migrate.js --apply" first. Missing: ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? '…' : ''}`
    );
  }
  return status;
}

async function backfillAll(pool, options = {}) {
  const schema = await requireSchema(pool);
  const sourceKey = options.sourceKey || 'LEGACY';
  const installationId = await getInstallationId(pool);
  const hasGenRandomUuid = await supportsGenRandomUuid(pool);
  const results = [];
  for (const def of selectDefs(options)) {
    results.push(
      await backfillEntity(pool, def, {
        sourceKey,
        installationId,
        hasGenRandomUuid,
        batchSize: options.batchSize,
      })
    );
  }
  return { ok: true, schema, sourceKey, installationId, results };
}

async function validateEntity(pool, def, sourceKey = 'LEGACY') {
  const counts = await inspectEntity(pool, def, sourceKey);
  const ok =
    counts.missingUuid === 0 &&
    counts.duplicateUuids === 0 &&
    counts.invalidVersion === 0 &&
    counts.missingInstallation === 0 &&
    counts.missingCrosswalk === 0 &&
    counts.mismatchedCrosswalk === 0 &&
    counts.orphanCrosswalk === 0 &&
    counts.crosswalkUuidMissing === 0;
  return { ...counts, ok };
}

async function validateAll(pool, options = {}) {
  const schema = await getSyncSchemaStatus(pool);
  if (!schema.ok) {
    return {
      ok: false,
      schemaOk: false,
      sourceKey: options.sourceKey || 'LEGACY',
      error: 'Sync schema is incomplete.',
      missingTables: schema.missingTables,
      missingColumns: schema.missingColumns,
      missingIndexes: schema.missingIndexes,
      entities: [],
    };
  }

  const sourceKey = options.sourceKey || 'LEGACY';
  let installationId = null;
  try {
    installationId = await getInstallationId(pool);
  } catch (_) {
    installationId = null;
  }
  const entities = [];
  for (const def of selectDefs(options)) {
    entities.push(await validateEntity(pool, def, sourceKey));
  }
  return {
    ok: entities.length > 0 && entities.every((entity) => entity.ok),
    schemaOk: true,
    sourceKey,
    installationId,
    entities,
  };
}

module.exports = {
  SYNC_ENTITY_DEFS,
  getInstallationId,
  supportsGenRandomUuid,
  inspectEntity,
  backfillEntity,
  backfillAll,
  validateEntity,
  validateAll,
};
