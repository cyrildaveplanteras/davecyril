/*
 * Correct renewal_date for backdated members whose first membership fee was
 * counted as a renewal.
 *
 * Background: members imported with a backdated registration_date (record
 * created months after the registration date) paid their registration MF long
 * after registration. handleMemberRenewal treated that first fee as a renewal,
 * so the stored renewal year is one (or more) years ahead of the truth.
 *
 * Business rule (user-approved for the December 2025 cohort):
 *   - first term  = registration anniversary in registration_year + 1
 *   - each genuine renewal adds one year
 *   - the registration fee is the first qualifying MF payment when it was
 *     deposited within the initial grace window of the registration date OR of
 *     the member record's CreatedAt (backdated imports); it never extends the
 *     term.
 *
 * Only renewal_date is written. last_renewed_date and member_status are never
 * modified. Rows whose evidence is missing or whose expected year is LATER than
 * the stored year are reported for review, never auto-increased.
 *
 * Before touching members, the current values are copied to
 * members_renewal_backup with a batch id.
 *
 * Usage:
 *   node scripts/fix-backdated-renewal-dates.js            # dry run, Dec 2025
 *   node scripts/fix-backdated-renewal-dates.js --apply    # backup + apply
 *   node scripts/fix-backdated-renewal-dates.js --all      # every pre-2026 cohort
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const db = require('../src/js/database');
const BusinessRules = require('../src/js/business-rules');

const RULES = BusinessRules.RULES;
const QUALIFYING_MF = [RULES.MF_DEFAULT, RULES.MF_ALT];
const GRACE_DAYS = RULES.INITIAL_MF_GRACE_DAYS;
const DAY_MS = 24 * 60 * 60 * 1000;

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function parseYmd(value) {
  if (!value) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value));
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1) return null;
  if (day > daysInMonth(year, month)) return null;
  return { year, month, day };
}

function utcTime(ymd) {
  return Date.UTC(ymd.year, ymd.month - 1, ymd.day);
}

function toYmd(ymd) {
  return `${ymd.year}-${String(ymd.month).padStart(2, '0')}-${String(ymd.day).padStart(2, '0')}`;
}

function anniversaryDate(reg, targetYear) {
  const day = Math.min(reg.day, daysInMonth(targetYear, reg.month));
  return { year: targetYear, month: reg.month, day };
}

function batchId() {
  return new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
}

async function ensureBackupTable(conn) {
  await conn.execute(
    `CREATE TABLE IF NOT EXISTS members_renewal_backup (
       batch_id TEXT NOT NULL,
       member_id INTEGER NOT NULL,
       af_no VARCHAR(100),
       full_name VARCHAR(200),
       registration_date DATE,
       renewal_date DATE,
       last_renewed_date DATE,
       backed_up_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
     )`
  );
}

async function main() {
  const pool = db.getPool();
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const allCohorts = args.includes('--all');
  const cohortArg = (args.find((a) => a.startsWith('--cohort=')) || '').split('=')[1] || '2025-12';
  const cohortMatch = /^(\d{4})-(\d{2})$/.exec(cohortArg);
  if (!cohortMatch) {
    console.error(`Invalid --cohort value "${cohortArg}". Expected YYYY-MM.`);
    process.exit(1);
  }
  const cohort = { year: Number(cohortMatch[1]), month: Number(cohortMatch[2]) };
  const inCohort = (reg) => allCohorts
    || (reg.year === cohort.year && reg.month === cohort.month);

  const [members] = await pool.execute(
    `SELECT m."Id", m.af_no, m.full_name, m.registration_date, m.renewal_date,
            m."CreatedAt"::date AS created_at,
            (SELECT COUNT(*) FROM remittance_details rd
               JOIN remittances r ON r."Id" = rd."RemittanceId"
              WHERE rd."MemberId" = m."Id"
                AND rd."MF" IN (?, ?)
                AND r."Status" = 'Completed'
                AND r."Id" >= 11) AS qualifying_mf_payments,
            (SELECT MIN(r."DateDeposit") FROM remittance_details rd
               JOIN remittances r ON r."Id" = rd."RemittanceId"
              WHERE rd."MemberId" = m."Id"
                AND rd."MF" IN (?, ?)
                AND r."Status" = 'Completed'
                AND r."Id" >= 11) AS first_payment
       FROM members m
      WHERE m.registration_date IS NOT NULL
        AND m.registration_date < '2026-01-01'
        AND m.renewal_date IS NOT NULL
      ORDER BY m."Id"`,
    [QUALIFYING_MF[0], QUALIFYING_MF[1], QUALIFYING_MF[0], QUALIFYING_MF[1]]
  );

  const plan = [];
  const review = [];
  const anomalies = [];

  for (const m of members) {
    const reg = parseYmd(m.registration_date);
    const stored = parseYmd(m.renewal_date);
    if (!reg || !stored) {
      anomalies.push(`#${m.Id} ${m.af_no}: invalid dates reg=${m.registration_date} renewal=${m.renewal_date}`);
      continue;
    }
    if (!inCohort(reg)) continue;

    const qp = Number(m.qualifying_mf_payments) || 0;
    if (qp === 0) {
      review.push({ ...rowBase(m, reg, stored), reason: 'no qualifying MF payment evidence' });
      continue;
    }
    const firstPay = parseYmd(m.first_payment);
    if (!firstPay) {
      review.push({ ...rowBase(m, reg, stored), reason: 'qualifying payment has no deposit date' });
      continue;
    }

    const created = parseYmd(m.created_at);
    const initialByReg = utcTime(firstPay) - utcTime(reg) <= GRACE_DAYS * DAY_MS;
    const initialByCreated = created
      ? utcTime(firstPay) - utcTime(created) <= GRACE_DAYS * DAY_MS
      : false;
    const isInitialFee = initialByReg || initialByCreated;
    const genuineRenewals = Math.max(0, qp - (isInitialFee ? 1 : 0));
    const expected = anniversaryDate(reg, reg.year + 1 + genuineRenewals);
    const expectedStr = toYmd(expected);

    const base = {
      ...rowBase(m, reg, stored),
      expected: expectedStr,
      qp,
      genuineRenewals,
      initialFee: isInitialFee
    };

    if (expectedStr === toYmd(stored)) continue;

    if (expected.year > stored.year) {
      review.push({ ...base, reason: 'expected year is later than stored - not auto-increased' });
    } else {
      plan.push(base);
    }
  }

  const label = allCohorts ? 'all pre-2026 registrations' : `${cohort.year}-${String(cohort.month).padStart(2, '0')}`;
  console.log(`Cohort: ${label}`);
  console.log(`Members checked: ${members.length}`);
  console.log(`To correct (stored year ahead of evidence): ${plan.length}`);
  console.log(`Review only: ${review.length}`);
  console.log(`Invalid dates: ${anomalies.length}`);

  if (plan.length) {
    console.log('\n===== CORRECTIONS =====');
    plan.forEach((p) =>
      console.log(`#${p.id} ${p.af_no} ${p.full_name} | reg ${p.reg} | created ${p.created} | ${p.old} -> ${p.expected} | MF ${p.qp} (initial ${p.initialFee ? 'yes' : 'no'}, renewals ${p.genuineRenewals})`)
    );
  }
  if (review.length) {
    console.log('\n===== REVIEW ONLY (not modified) =====');
    review.forEach((p) =>
      console.log(`#${p.id} ${p.af_no} ${p.full_name} | reg ${p.reg} | ${p.old} | ${p.reason}`)
    );
  }
  if (anomalies.length) {
    console.log('\n===== DATA ANOMALIES (not modified) =====');
    anomalies.forEach((a) => console.log('  ' + a));
  }

  if (!apply) {
    console.log('\n(dry run - no changes made. Re-run with --apply to apply.)');
    await pool.end();
    process.exit(0);
  }

  if (plan.length === 0) {
    console.log('\nNothing to apply.');
    await pool.end();
    process.exit(0);
  }

  console.log('\n===== APPLYING UPDATES =====');
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await ensureBackupTable(conn);
    const batch = batchId();
    await conn.execute(
      `INSERT INTO members_renewal_backup
         (batch_id, member_id, af_no, full_name, registration_date, renewal_date, last_renewed_date)
       SELECT ?, "Id", af_no, full_name, registration_date, renewal_date, last_renewed_date
         FROM members WHERE "Id" = ANY(?)`,
      [batch, plan.map((p) => p.id)]
    );
    console.log(`Backed up ${plan.length} rows with batch ${batch}.`);

    let updated = 0;
    for (const p of plan) {
      const [result] = await conn.execute(
        'UPDATE members SET renewal_date = ? WHERE "Id" = ? AND renewal_date = ?',
        [p.expected, p.id, p.old]
      );
      if (result.affectedRows !== 1) {
        throw new Error(`#${p.id} was changed since the dry run (expected ${p.old}); aborting.`);
      }
      updated++;
    }
    await conn.commit();
    console.log(`Committed ${updated} renewal_date update(s).`);
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }

  await pool.end();
  process.exit(0);
}

function rowBase(m, reg, stored) {
  return {
    id: m.Id,
    af_no: m.af_no,
    full_name: m.full_name,
    reg: toYmd(reg),
    created: m.created_at ? String(m.created_at).slice(0, 10) : 'NULL',
    old: toYmd(stored)
  };
}

main().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
