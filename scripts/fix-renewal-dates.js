/*
 * Read-only audit of membership renewal dates.
 *
 * Historical note: this file used to rewrite renewal_date with hardcoded years
 * (2025 registrants -> +2 years, fallback/cap 2027-01-01). Both were removed:
 * they silently truncated members with multiple genuine renewals and produced
 * the wrong first-term date for backdated 2026 registrations.
 *
 * The rule is now derived from the data, not from a hardcoded year:
 *   - first term  = registration anniversary in registration_year + 1
 *   - each extra genuine renewal adds one year
 *
 * Evidence of a genuine renewal is a renewal_success notification or a
 * qualifying MF payment (MF 250/350 in a completed slip, remittance Id >= 11).
 * For 2026 registrations the first signal is the registration fee (backdated
 * records), so it does not extend the term; this matches
 * scripts/fix-2026-renewal-dates.js.
 *
 * This script makes NO changes. Run scripts/fix-2026-renewal-dates.js --apply
 * to repair the verified 2026 first-term rows.
 *
 * Usage:
 *   node scripts/fix-renewal-dates.js
 */
const db = require('../src/js/database');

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

async function main() {
  const pool = db.getPool();

  const [members] = await pool.execute(
    `SELECT m."Id", m.af_no, m.full_name, m.registration_date, m.renewal_date,
            m.last_renewed_date,
            (SELECT COUNT(*) FROM notifications n
              WHERE n.member_id = m."Id" AND n.type = 'renewal_success') AS renewal_notifications,
            (SELECT COUNT(*) FROM remittance_details rd
              JOIN remittances r ON r."Id" = rd."RemittanceId"
              WHERE rd."MemberId" = m."Id"
                AND rd."MF" IN (250, 350)
                AND r."Status" = 'Completed'
                AND r."Id" >= 11) AS qualifying_mf_payments
       FROM members m
      WHERE m.registration_date IS NOT NULL
      ORDER BY m."Id"`
  );

  const distribution = new Map();
  const mismatches = [];
  const underCovered = [];
  const overCovered = [];
  const anomalies = [];

  for (const m of members) {
    const reg = parseYmd(m.registration_date);
    const ren = parseYmd(m.renewal_date);
    if (!reg || !ren) {
      anomalies.push(`#${m.Id} ${m.af_no}: invalid dates reg=${m.registration_date} renewal=${m.renewal_date}`);
      continue;
    }

    const events = Math.max(
      Number(m.renewal_notifications) || 0,
      Number(m.qualifying_mf_payments) || 0
    );
    const key = `${reg.year}->${ren.year} (signals ${events})`;
    distribution.set(key, (distribution.get(key) || 0) + 1);

    if (ren.year < reg.year) {
      anomalies.push(`#${m.Id} ${m.af_no}: renewal ${m.renewal_date} is before registration ${m.registration_date}`);
      continue;
    }

    const baseYear = reg.year + 1;
    const currentYear = ren.year;

    if (reg.year === 2026) {
      const expectedYear = baseYear + Math.max(0, events - 1);
      if (currentYear !== expectedYear) {
        mismatches.push(
          `#${m.Id} ${m.af_no} ${m.full_name} | reg ${str(m.registration_date)} | ` +
          `renewal ${str(m.renewal_date)} | expected ${expectedYear}-MM-DD | signals ${events}`
        );
      }
    } else if (reg.year < 2026) {
      // At most one signal may be the registration fee for these cohorts, so a
      // single signal is either the first term or one renewal. Flag only clear
      // inconsistencies; two signals cannot leave the term at the first year.
      if (events >= 2 && currentYear <= baseYear) {
        underCovered.push(
          `#${m.Id} ${m.af_no} ${m.full_name} | reg ${str(m.registration_date)} | ` +
          `renewal ${str(m.renewal_date)} | signals ${events} | possible old 2027 cap`
        );
      } else if (events <= 1 && currentYear >= baseYear + 2) {
        overCovered.push(
          `#${m.Id} ${m.af_no} ${m.full_name} | reg ${str(m.registration_date)} | ` +
          `renewal ${str(m.renewal_date)} | signals ${events} | coverage exceeds evidence`
        );
      }
    }
  }

  console.log('===== RENEWAL YEAR DISTRIBUTION =====');
  [...distribution.entries()]
    .sort()
    .forEach(([key, count]) => console.log(`${key}: ${count}`));

  console.log(`\nMembers checked: ${members.length}`);
  console.log(`2026 first-term mismatches: ${mismatches.length}`);
  console.log(`Under-covered (pre-2026, possible cap damage): ${underCovered.length}`);
  console.log(`Over-covered (pre-2026, weak payment evidence): ${overCovered.length}`);
  console.log(`Anomalies: ${anomalies.length}`);

  printSection('2026 FIRST-TERM MISMATCHES (fix with fix-2026-renewal-dates.js)', mismatches);
  printSection('UNDER-COVERED - REVIEW ONLY', underCovered);
  printSection('OVER-COVERED - REVIEW ONLY', overCovered);
  printSection('DATA ANOMALIES - REVIEW ONLY', anomalies);

  console.log('\n(Read-only audit - no changes were made.)');
  await pool.end();
  process.exit(0);
}

function str(value) {
  return value ? String(value).slice(0, 10) : 'NULL';
}

function printSection(title, rows) {
  if (!rows.length) return;
  console.log(`\n===== ${title} =====`);
  rows.forEach((row) => console.log(row));
}

main().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
