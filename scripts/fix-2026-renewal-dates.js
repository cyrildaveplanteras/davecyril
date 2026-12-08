/*
 * Correct renewal_date for members registered in 2026 whose first term was
 * wrongly extended past the first registration anniversary.
 *
 * Business rule: a member registered in 2026 has a renewal year of 2027 (the
 * first registration anniversary), not 2028. The extra year was produced by
 * handleMemberRenewal treating a backdated member's registration MF payment as
 * a renewal (registration_date was already >90 days old at payment time).
 *
 * Only members with at most one qualifying renewal signal are auto-fixed:
 *   - renewal_success notification count, or
 *   - qualifying MF payment count (MF 250/350 in a completed slip, Id >= 11).
 * Members with two or more signals (genuine multiple renewals) are reported
 * for review and left untouched.
 *
 * The new renewal_date is the registration anniversary in registration_year + 1,
 * preserving the registered month/day (Feb 29 clamps to the last day of the
 * target month).
 *
 * Before touching members, the current values are copied to
 * members_renewal_backup with a batch id.
 *
 * Usage:
 *   node scripts/fix-2026-renewal-dates.js            # dry run (default)
 *   node scripts/fix-2026-renewal-dates.js --apply    # backup + apply in a transaction
 */
const db = require('../src/js/database');

const REGISTRATION_START = '2026-01-01';
const REGISTRATION_END = '2027-01-01';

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

function anniversaryDate(regDateStr, targetYear) {
  const parsed = parseYmd(regDateStr);
  if (!parsed) return null;
  const day = Math.min(parsed.day, daysInMonth(targetYear, parsed.month));
  return new Date(Date.UTC(targetYear, parsed.month - 1, day));
}

function firstRenewalDate(regDateStr) {
  const parsed = parseYmd(regDateStr);
  if (!parsed) return null;
  return anniversaryDate(regDateStr, parsed.year + 1);
}

function toYmd(date) {
  return date.toISOString().slice(0, 10);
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
  const apply = process.argv.includes('--apply');

  const [members] = await pool.execute(
    `SELECT m."Id", m.af_no, m.full_name, m.registration_date, m.renewal_date,
            (SELECT COUNT(*) FROM notifications n
              WHERE n.member_id = m."Id" AND n.type = 'renewal_success') AS renewal_notifications,
            (SELECT COUNT(*) FROM remittance_details rd
              JOIN remittances r ON r."Id" = rd."RemittanceId"
              WHERE rd."MemberId" = m."Id"
                AND rd."MF" IN (250, 350)
                AND r."Status" = 'Completed'
                AND r."Id" >= 11) AS qualifying_mf_payments
       FROM members m
      WHERE m.registration_date >= ? AND m.registration_date < ?
        AND m.renewal_date IS NOT NULL
        AND EXTRACT(YEAR FROM m.renewal_date) > EXTRACT(YEAR FROM m.registration_date) + 1
      ORDER BY m."Id"`,
    [REGISTRATION_START, REGISTRATION_END]
  );

  const fixes = [];
  const review = [];
  const anomalies = [];

  for (const m of members) {
    const target = firstRenewalDate(m.registration_date);
    if (!target) {
      anomalies.push(`#${m.Id} ${m.af_no}: invalid registration_date ${m.registration_date}`);
      continue;
    }
    const events = Math.max(
      Number(m.renewal_notifications) || 0,
      Number(m.qualifying_mf_payments) || 0
    );
    const row = {
      id: m.Id,
      af_no: m.af_no,
      full_name: m.full_name,
      reg: String(m.registration_date).slice(0, 10),
      old: String(m.renewal_date).slice(0, 10),
      new: toYmd(target),
      events
    };
    if (events <= 1) {
      if (row.old !== row.new) fixes.push(row);
    } else {
      review.push(row);
    }
  }

  console.log(`2026 registrants with renewal beyond registration + 1 year: ${members.length}`);
  console.log(`Auto-fix candidates (0-1 renewal signals): ${fixes.length}`);
  console.log(`Review only (2+ renewal signals): ${review.length}`);
  console.log(`Invalid registration dates: ${anomalies.length}`);

  if (fixes.length) {
    console.log('\n===== PROPOSED FIXES =====');
    fixes.forEach((t) =>
      console.log(`#${t.id} ${t.af_no} ${t.full_name} | reg ${t.reg} | ${t.old} -> ${t.new}`)
    );
  }

  if (review.length) {
    console.log('\n===== REVIEW ONLY (not modified) =====');
    review.forEach((t) =>
      console.log(`#${t.id} ${t.af_no} ${t.full_name} | reg ${t.reg} | ${t.old} | signals ${t.events}`)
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

  if (fixes.length === 0) {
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
    const ids = fixes.map((t) => t.id);
    await conn.execute(
      `INSERT INTO members_renewal_backup
         (batch_id, member_id, af_no, full_name, registration_date, renewal_date, last_renewed_date)
       SELECT ?, "Id", af_no, full_name, registration_date, renewal_date, last_renewed_date
         FROM members WHERE "Id" = ANY(?)`,
      [batch, ids]
    );
    console.log(`Backed up ${fixes.length} rows with batch ${batch}.`);

    let updated = 0;
    for (const t of fixes) {
      const [result] = await conn.execute(
        'UPDATE members SET renewal_date = ? WHERE "Id" = ? AND renewal_date = ?',
        [t.new, t.id, t.old]
      );
      if (result.affectedRows !== 1) {
        throw new Error(`#${t.id} was changed since the dry run (expected ${t.old}); aborting.`);
      }
      updated++;
    }
    await conn.commit();
    console.log(`Committed ${updated} updates.`);
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }

  await pool.end();
  process.exit(0);
}

if (require.main === module) {
  main().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
}

module.exports = {
  daysInMonth,
  parseYmd,
  anniversaryDate,
  firstRenewalDate
};
