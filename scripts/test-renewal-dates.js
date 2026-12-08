/*
 * Assert-based checks for the first-term renewal rule.
 * Run: node scripts/test-renewal-dates.js
 */
const assert = require('assert');
const { anniversaryDate, firstRenewalDate, parseYmd } = require('./fix-2026-renewal-dates');

function ymd(date) {
  return date ? date.toISOString().slice(0, 10) : null;
}

const firstRenewalCases = [
  ['2026-01-15', '2027-01-15'],
  ['2026-02-10', '2027-02-10'],
  ['2026-03-20', '2027-03-20'],
  ['2026-06-05', '2027-06-05'],
  ['2026-12-12', '2027-12-12'],
  ['2026-12-31', '2027-12-31'],
  ['2025-12-31', '2026-12-31'],
  ['2024-02-29', '2025-02-28']
];

let passed = 0;

for (const [input, expected] of firstRenewalCases) {
  assert.strictEqual(ymd(firstRenewalDate(input)), expected, `${input} should renew on ${expected}`);
  passed++;
}

const anniversaryCases = [
  ['2024-02-29', 2025, '2025-02-28'],
  ['2024-02-29', 2028, '2028-02-29'],
  ['2026-01-15', 2027, '2027-01-15'],
  ['2026-08-31', 2027, '2027-08-31']
];

for (const [input, year, expected] of anniversaryCases) {
  assert.strictEqual(ymd(anniversaryDate(input, year)), expected, `${input} in ${year} should be ${expected}`);
  passed++;
}

const invalidCases = [null, '', 'not-a-date', '2026-02-29', '2026-13-01', '2026-00-10', '2026-04-31'];
for (const input of invalidCases) {
  assert.strictEqual(firstRenewalDate(input), null, `${JSON.stringify(input)} should be invalid`);
  assert.strictEqual(parseYmd(input), null, `${JSON.stringify(input)} should not parse`);
  passed++;
}

const monthPreservation = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
for (const month of monthPreservation) {
  const mm = String(month).padStart(2, '0');
  const input = `2026-${mm}-15`;
  const expected = `2027-${mm}-15`;
  assert.strictEqual(ymd(firstRenewalDate(input)), expected, `${input} should preserve month/day`);
  passed++;
}

console.log(`PASS: ${passed} renewal-date assertions`);
