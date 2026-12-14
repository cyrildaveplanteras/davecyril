// PostgreSQL boot migrations for GoldenHope.
// Applies the definitive schema (src/js/pg-schema.js) then runs idempotent
// data migrations in PostgreSQL dialect. Replaces the old MySQL bootstrap block.
const { applySchema } = require('./pg-schema');
const { applySyncSchema } = require('./pg-sync-schema');
const BusinessRules = require('./business-rules');
const InstallationMode = require('./installation-mode');

async function seedUsers(pool) {
  const [existing] = await pool.execute('SELECT COUNT(*) as cnt FROM "users"');
  if (existing[0].cnt === 0) {
    const bcrypt = require('bcryptjs');
    const salt = bcrypt.genSaltSync(10);
    const adminHash = bcrypt.hashSync('admin', salt);
    const encoderHash = bcrypt.hashSync('admin', salt);
    await pool.execute(
      'INSERT INTO "users" ("Username", "PasswordHash", "FullName", "Role", "IsActive", "MustChangePassword") VALUES (?,?,?,?,1,0)',
      ['admin', adminHash, 'System Administrator', 'Admin']
    );
    await pool.execute(
      'INSERT INTO "users" ("Username", "PasswordHash", "FullName", "Role", "IsActive", "MustChangePassword") VALUES (?,?,?,?,1,0)',
      ['encoder', encoderHash, 'Data Encoder', 'Encoder']
    );
    console.log('Default users seeded: admin (Admin) and encoder (Encoder). Passwords set; no forced change on login.');
  }
}

async function backfillRenewalDates(pool) {
  await pool.execute(
    "UPDATE members SET renewal_date = registration_date + INTERVAL '1 year' WHERE renewal_date IS NULL AND registration_date IS NOT NULL"
  );
}

async function cleanupDraftRemittances(pool) {
  await pool.execute(
    "DELETE FROM remittances WHERE \"Status\" = 'Draft' AND \"PreparedBy\" = '' AND \"VerifiedBy\" = '' AND \"TotalDeposit\" = 0"
  );
  console.log('Cleaned up old Draft placeholder remittances');
}

async function fixCommissionValues(pool) {
  // Two-tier Sales Coordinator commission (amount-based, authoritative):
  //   MF = 350 → COM 120 ; MF = 250 → COM 100 ; no other MF earns commission.
  // Normalize any stored value that drifted from the rule (legacy flat-120 on
  // MF=250 rows, legacy ₱100/₱140 on MF=350 rows, and bypassed COM=0 rows).
  const [preRemits] = await pool.execute(
    `SELECT DISTINCT "RemittanceId" FROM remittance_details
     WHERE ("MF" >= 350 AND ("COM" IS NULL OR "COM" <> 120.00))
        OR ("MF" >= 250 AND "MF" < 350 AND ("COM" IS NULL OR "COM" <> 100.00))`
  );
  const [fixFull] = await pool.execute(
    'UPDATE remittance_details SET "COM" = 120.00, "NetDeposit" = "Total" - 120.00 WHERE "MF" >= 350 AND ("COM" IS NULL OR "COM" <> 120.00)'
  );
  const [fixAlt] = await pool.execute(
    'UPDATE remittance_details SET "COM" = 100.00, "NetDeposit" = "Total" - 100.00 WHERE "MF" >= 250 AND "MF" < 350 AND ("COM" IS NULL OR "COM" <> 100.00)'
  );
  const totalFixed = (fixFull.affectedRows || 0) + (fixAlt.affectedRows || 0);
  const recomputed = [];
  for (const r of preRemits) {
    await pool.execute(
      'UPDATE remittances SET "TotalDeposit" = (SELECT COALESCE(SUM(rd."NetDeposit"), 0) FROM remittance_details rd WHERE rd."RemittanceId" = ?) WHERE "Id" = ?',
      [r.RemittanceId, r.RemittanceId]
    );
    recomputed.push(r.RemittanceId);
  }
  if (totalFixed > 0 || recomputed.length > 0) {
    console.log(`Migration: Corrected ${totalFixed} commission record(s) to the two-tier rule (₱120 for MF=350, ₱100 for MF=250); recomputed TotalDeposit for ${recomputed.length} remittance(s)`);
    try {
      await pool.execute(
        "INSERT INTO audit_logs (\"AdminUserId\", \"Action\", \"Description\", \"CreatedAt\") VALUES (NULL, 'Commission Correction', ?, now())",
        [`Historical Sales Coordinator commission normalized to two-tier rule (₱120 for MF=350, ₱100 for MF=250) on ${totalFixed} remittance detail(s); TotalDeposit recomputed for ${recomputed.length} remittance(s).`]
      );
    } catch (_) {}
  }
}

async function fixOrphanCommissions(pool) {
  const [fixResult] = await pool.execute(
    `UPDATE commission_transactions ct
     SET "SalesCoordinatorId" = m.sales_coordinator_id
     FROM members m
     WHERE ct."MemberId" = m."Id"
       AND ct."SalesCoordinatorId" IS NULL
       AND m.sales_coordinator_id IS NOT NULL`
  );
  if (fixResult.affectedRows > 0) {
    console.log(`Fixed ${fixResult.affectedRows} orphaned commission_transactions records`);
  }
}

async function ensurePsgc(pool) {
  const [cnt] = await pool.execute('SELECT COUNT(*) as cnt FROM ref_provinces');
  if (cnt[0].cnt === 0) {
    console.log('PSGC tables empty. Starting import...');
    try {
      const { importPsgcOnly } = require('./psgc-importer');
      const result = await importPsgcOnly();
      if (result && result.success) {
        console.log(`PSGC import complete: ${result.provinces} provinces, ${result.municipalities} municipalities, ${result.barangays} barangays`);
      } else {
        console.error('PSGC import failed:', result && result.error);
      }
    } catch (e) {
      console.error('PSGC import failed:', e.message);
    }
  } else {
    console.log(`PSGC data already loaded (${cnt[0].cnt} provinces)`);
  }
}

async function setZdnProvince(pool) {
  const [zdnProv] = await pool.execute(
    "SELECT id FROM ref_provinces WHERE psgc_code = '097200000' OR name LIKE '%Zamboanga del Norte%' LIMIT 1"
  );
  if (zdnProv.length > 0) {
    const zdnId = zdnProv[0].id;
    await pool.execute('UPDATE members SET province_id = ? WHERE province_id IS NULL OR province_id = 0 OR province_id = 1', [zdnId]);
    await pool.execute('UPDATE members SET province_id = ? WHERE province_id = 1', [zdnId]);
  }
}

async function seedBranch(pool) {
  const [existing] = await pool.execute('SELECT COUNT(*) as cnt FROM branches');
  if (existing[0].cnt === 0) {
    await pool.execute(
      "INSERT INTO branches (\"Code\", \"Name\", \"Address\", \"ContactNo\", \"Status\") VALUES (?, ?, ?, ?, 'Active')",
      ['MO', 'Main Office', 'Boulevard Commercial Building - 2nd Floor, Poblacion, Manukan, Zamboanga del Norte', '']
    );
    console.log('Seeded default Main Office branch');
  }
  const [mainOffice] = await pool.execute("SELECT \"Id\" FROM branches WHERE \"Code\" = 'MO' LIMIT 1");
  if (mainOffice.length > 0) {
    const defaultBranchId = mainOffice[0].Id;
    await pool.execute('UPDATE members SET branch_id = ? WHERE branch_id IS NULL', [defaultBranchId]);
  }
}

async function refreshLockStatuses(pool) {
  await pool.execute(
    "UPDATE lock_logs SET \"Status\" = 'Active' WHERE \"Status\" = 'Scheduled' AND \"LockStart\" <= now() AND \"LockEnd\" > now()"
  );
  await pool.execute(
    "UPDATE lock_logs SET \"Status\" = 'Expired' WHERE \"Status\" = 'Scheduled' AND \"LockEnd\" <= now()"
  );
}

// Reconcile member PSGC references if ref IDs changed (re-import scenario).
// Only touches members whose municipality/barangay no longer resolve.
async function reconcileMemberAddresses(pool) {
  const [bad] = await pool.execute(
    `SELECT m."Id" FROM members m
     LEFT JOIN ref_municipalities mu ON m.municipality_id = mu.id
     WHERE m.municipality_id IS NOT NULL AND mu.id IS NULL`
  );
  if (bad.length > 0) {
    await pool.execute('UPDATE members SET municipality_id = NULL WHERE municipality_id IS NOT NULL AND municipality_id NOT IN (SELECT id FROM ref_municipalities)');
    await pool.execute('UPDATE members SET barangay_id = NULL WHERE barangay_id IS NOT NULL AND barangay_id NOT IN (SELECT id FROM ref_barangays)');
    console.log(`Address reconciliation: cleared ${bad.length} dangling municipality reference(s)`);
  }
}

// Section 19: the Activity Log records ONLY login lifecycle events (Login,
// Logout, Login Failed). All financial/operational actions belong in the
// dedicated audit_logs table. This migration backfills existing non-login
// entries into audit_logs and removes them from activitylogs.
async function migrateActivityLogsToAuditLogs(pool) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.execute(
      `INSERT INTO audit_logs ("AdminUserId", "Action", "Description", "IpAddress", "UserAgent", "Status", "CreatedAt")
       SELECT "AdminUserId", "Action", "Description", "IpAddress", "UserAgent", "Status", "CreatedAt"
       FROM activitylogs
       WHERE "Action" NOT IN ('Login','Logout','Login Failed')`
    );
    const [del] = await conn.execute(
      `DELETE FROM activitylogs WHERE "Action" NOT IN ('Login','Logout','Login Failed')`
    );
    await conn.commit();
    if (del.affectedRows > 0) {
      console.log(`Moved ${del.affectedRows} non-login activity log record(s) to audit_logs`);
    }
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}

// Ensure the members table exposes every column the registration save query
// references. applySchema uses CREATE TABLE IF NOT EXISTS, so a members table
// that already exists from an older schema revision will NOT gain newly added
// columns — causing registration INSERTs to fail with "column does not exist"
// (which the old error handler masked as a vague "unexpected error"). This
// idempotently backfills any missing columns. Each ALTER is isolated so one
// failure never blocks the rest.
async function ensureMembersColumns(pool) {
  const columns = [
    ['last_renewed_date', 'DATE'],
    ['district', 'VARCHAR(100) DEFAULT \'\''],
    ['membership_status', 'VARCHAR(50) DEFAULT \'Regular\''],
    ['honorary_years_completed', 'INTEGER DEFAULT 0'],
    ['honorary_start_date', 'DATE'],
    ['membership_fee', 'NUMERIC(10,2) DEFAULT 0.00'],
    ['msc', 'NUMERIC(10,2) DEFAULT 0.00'],
    ['hda_balance', 'NUMERIC(10,2) DEFAULT 0.00'],
    ['overall_payment', 'NUMERIC(10,2) DEFAULT 0.00'],
    ['"Savings"', 'NUMERIC(10,2) DEFAULT 0.00'],
    ['birth_date', 'DATE'],
    ['age', 'INTEGER DEFAULT 0'],
    ['gender', 'VARCHAR(20) DEFAULT \'\''],
    ['occupation', 'VARCHAR(200) DEFAULT \'\''],
    ['religion', 'VARCHAR(200) DEFAULT \'\''],
    ['province_id', 'INTEGER DEFAULT 1'],
    ['municipality_id', 'INTEGER'],
    ['barangay_id', 'INTEGER'],
    ['sitio', 'VARCHAR(50) DEFAULT \'\''],
    ['house_no', 'VARCHAR(50) DEFAULT \'\''],
    ['street', 'TEXT'],
    ['complete_address', 'TEXT'],
    ['address', 'TEXT'],
    ['civil_status', 'VARCHAR(50) DEFAULT \'\''],
    ['contact_no', 'VARCHAR(50) DEFAULT \'\''],
    ['family_rep_name', 'VARCHAR(200) DEFAULT \'\''],
    ['family_rep_birthdate', 'DATE'],
    ['family_rep_age', 'INTEGER DEFAULT 0'],
    ['family_rep_gender', 'VARCHAR(20) DEFAULT \'\''],
    ['family_rep_contact', 'VARCHAR(50) DEFAULT \'\''],
    ['barangay_coordinator_id', 'INTEGER'],
    ['sales_coordinator_id', 'INTEGER'],
    ['branch_id', 'INTEGER'],
    ['member_status', 'VARCHAR(50) DEFAULT \'Active\''],
    ['mf_locked', 'BOOLEAN DEFAULT FALSE'],
    ['mf_locked_amount', 'NUMERIC(10,2)'],
    ['mf_locked_at', 'DATE'],
    ['"Notes"', 'TEXT'],
  ];
  let added = 0;
  for (const [col, def] of columns) {
    try {
      await pool.execute(`ALTER TABLE members ADD COLUMN IF NOT EXISTS ${col} ${def}`);
      added++;
    } catch (e) {
      console.error(`ensureMembersColumns: failed to add ${col}:`, e.message);
    }
  }
  if (added > 0) console.log(`ensureMembersColumns: verified ${columns.length} member columns`);
}

// Format a DATE value as YYYY-MM-DD using local calendar parts. DATE columns
// are returned as strings by the pg type parser, but tolerate Date objects too.
function toYmd(value) {
  if (!value) return null;
  if (value instanceof Date) {
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, '0');
    const d = String(value.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return String(value).slice(0, 10);
}

function laterDate(a, b) {
  const da = toYmd(a);
  const db = toYmd(b);
  if (!da) return db;
  if (!db) return da;
  return da >= db ? da : db;
}

// One-time backfill of the membership-fee lock for existing members.
// Reconstructs genuine renewals from completed qualifying-MF remittances using
// the same rules as the live renewal handler (initial registration fee within
// INITIAL_MF_GRACE_DAYS is excluded), then locks the MF at the 1st renewal.
// The 2nd renewal is therefore already locked and must reuse that amount.
// The app_settings marker is only written after a successful commit, so an
// interrupted run is retried on the next launch.
//
// v2: remittances 1-10 are the initial registration batch. When a member has a
// pre-batch payment, that batch already accounts for the registration fee, so
// the 90-day grace must NOT be applied again to their first post-batch payment
// (doing so skipped a genuine renewal and left members with two real renewals
// unlocked). Members with no pre-batch payment still get the normal grace.
//
// v3: lock after the 1st genuine renewal (not the 2nd). Existing locks created
// by the earlier rule are re-derived from the first ledger row so the stored
// amount/date match the new rule. Members with no ledger row keep any lock they
// already have, preserving permanence after a remittance deletion.
async function backfillMemberRenewals(pool) {
  const markerKey = 'mf_lock_backfill_v3';
  const [marker] = await pool.execute(
    'SELECT "SettingValue" FROM app_settings WHERE "SettingKey" = ?',
    [markerKey]
  );
  if (marker.length > 0 && marker[0].SettingValue === 'done') return;

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    // Main Office ids 1-10 are the legacy registration import and never count as
    // renewals. A branch database starts at id 1, so its cutoff is 0 and every
    // qualifying payment is classified (the grace window still excludes the
    // initial fee).
    const mode = await InstallationMode.loadInstallationMode(conn);
    const cutoffId = BusinessRules.renewalCutoffId(mode.isMainOffice);
    const [payments] = await conn.execute(
      `SELECT m."Id" AS member_id, m.registration_date, m."CreatedAt" AS created_at,
              rd."Id" AS detail_id, rd."RemittanceId" AS remittance_id, rd."MF" AS mf,
              r."DateDeposit" AS deposit_date
       FROM members m
       JOIN remittance_details rd ON rd."MemberId" = m."Id"
       JOIN remittances r ON r."Id" = rd."RemittanceId"
       WHERE r."Status" = 'Completed' AND rd."MF" IN (?, ?)
       ORDER BY m."Id", r."DateDeposit", r."Id", rd."Id"`,
      [BusinessRules.RULES.MF_DEFAULT, BusinessRules.RULES.MF_ALT]
    );

    const byMember = new Map();
    for (const p of payments) {
      if (p.member_id == null) continue;
      if (!byMember.has(p.member_id)) {
        byMember.set(p.member_id, {
          registration: p.registration_date,
          created: p.created_at,
          payments: []
        });
      }
      byMember.get(p.member_id).payments.push({
        remittanceId: Number(p.remittance_id),
        detailId: p.detail_id,
        mf: Number(p.mf),
        date: toYmd(p.deposit_date)
      });
    }

    let inserted = 0;
    for (const [memberId, info] of byMember) {
      // Remittances 1-10 are the initial registration batch. If the member was
      // part of that batch, the registration fee is already excluded from the
      // renewal candidates; applying the grace window again would drop their
      // first genuine renewal. Otherwise anchor on the later of registration
      // and record creation (backdated/imported records).
      const initialBatch = info.payments.some(p => p.remittanceId < cutoffId);
      const candidates = info.payments.filter(p => p.remittanceId >= cutoffId);
      const anchor = initialBatch ? null : laterDate(info.registration, info.created);
      const renewals = BusinessRules.classifyRenewalPayments(candidates, anchor);
      for (const rn of renewals) {
        const [ins] = await conn.execute(
          `INSERT INTO member_renewals (member_id, remittance_id, remittance_detail_id, mf, renewed_at)
           VALUES (?,?,?,?,?) ON CONFLICT (member_id, remittance_id) DO NOTHING`,
          [memberId, rn.remittanceId, rn.detailId, rn.mf, toYmd(rn.date)]
        );
        inserted += ins.affectedRows || 0;
      }
    }

    // One bulk pass locks (or re-derives) every member from their first genuine
    // renewal. Members with no ledger row are untouched, so a lock survives
    // deletion of the original remittance.
    const [lockResult] = await conn.execute(
      `UPDATE members m
       SET membership_fee = first.mf,
           mf_locked = TRUE,
           mf_locked_amount = first.mf,
           mf_locked_at = first.renewed_at
       FROM (
         SELECT DISTINCT ON (member_id) member_id, mf, renewed_at
         FROM member_renewals
         ORDER BY member_id, renewed_at ASC, id ASC
       ) first
       WHERE m."Id" = first.member_id
         AND (
           m.mf_locked IS NULL OR m.mf_locked = FALSE
           OR m.mf_locked_amount IS DISTINCT FROM first.mf
           OR m.mf_locked_at IS DISTINCT FROM first.renewed_at
         )`
    );
    const locked = lockResult.affectedRows || 0;

    await conn.execute(
      'INSERT INTO app_settings ("SettingKey", "SettingValue") VALUES (?,?) ON CONFLICT ("SettingKey") DO UPDATE SET "SettingValue" = EXCLUDED."SettingValue"',
      [markerKey, 'done']
    );
    await conn.commit();
    if (inserted > 0 || locked > 0) {
      console.log(`MF lock backfill: recorded ${inserted} renewal(s), locked ${locked} member(s)`);
    }
  } catch (e) {
    await conn.rollback();
    // Startup must not fail because of the backfill; retry on the next launch.
    console.error('MF lock backfill failed:', e.message);
  } finally {
    conn.release();
  }
}

// Additive sync schema. Disabled by default so existing installations keep
// running on the current schema until the owner explicitly opts in. Enable with
// GOLDENHOPE_SYNC_MIGRATIONS=1 on first launch (or by setting
// app_settings["sync.schema.enabled"]="true" manually). Once applied, the marker
// is written and later launches re-run the idempotent DDL automatically.
async function runSyncMigrations(pool, options = {}) {
  const force = options.force === true || process.env.GOLDENHOPE_SYNC_MIGRATIONS === '1';
  let enabled = force;
  if (!enabled) {
    try {
      const [rows] = await pool.execute(
        'SELECT "SettingValue" FROM app_settings WHERE "SettingKey" = ?',
        ['sync.schema.enabled']
      );
      enabled = rows.length > 0 && String(rows[0].SettingValue) === 'true';
    } catch (_) {
      enabled = false;
    }
  }
  if (!enabled) {
    console.log('Sync schema: not enabled; skipped (set GOLDENHOPE_SYNC_MIGRATIONS=1 to apply)');
    return { applied: false };
  }
  const result = await applySyncSchema(pool);
  console.log(
    `Sync schema: applied/verified ${result.columns} column definition(s), ${result.tables} table(s), ${result.indexes} index(es)`
  );
  return { applied: true, ...result };
}

async function runMigrations(pool) {
  await applySchema(pool);
  await ensureMembersColumns(pool);
  await backfillMemberRenewals(pool);
  await seedUsers(pool);
  await backfillRenewalDates(pool);
  await cleanupDraftRemittances(pool);
  await fixCommissionValues(pool);
  await fixOrphanCommissions(pool);
  await migrateActivityLogsToAuditLogs(pool);
  await ensurePsgc(pool);
  await setZdnProvince(pool);
  await seedBranch(pool);
  await refreshLockStatuses(pool);
  await reconcileMemberAddresses(pool);
  await runSyncMigrations(pool);
}

module.exports = { runMigrations, runSyncMigrations, backfillMemberRenewals };