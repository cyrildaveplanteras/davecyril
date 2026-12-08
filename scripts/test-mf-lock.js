const assert = require('assert');
const BusinessRules = require('../src/js/business-rules');

let passed = 0, failed = 0;
function t(name, fn) {
  try { fn(); passed++; console.log('  PASS  ' + name); }
  catch (e) { failed++; console.log('  FAIL  ' + name + '  →  ' + e.message); }
}

console.log('=== membership-fee lock unit tests ===');

t('1st qualifying renewal at 250 locks MF at 250', () => {
  assert.deepStrictEqual(BusinessRules.mfLockDecision(1, 250, { locked: false, amount: null }), { locked: true, amount: 250 });
});

t('1st qualifying renewal at 350 locks MF at 350', () => {
  assert.deepStrictEqual(BusinessRules.mfLockDecision(1, 350, { locked: false, amount: null }), { locked: true, amount: 350 });
});

t('registration-only member (0 renewals) does not lock MF', () => {
  assert.deepStrictEqual(BusinessRules.mfLockDecision(0, 250, { locked: false, amount: null }), { locked: false, amount: null });
});

t('non-qualifying MF on 1st renewal does not lock', () => {
  assert.deepStrictEqual(BusinessRules.mfLockDecision(1, 300, { locked: false, amount: null }), { locked: false, amount: null });
});

t('2nd renewal cannot change an existing lock', () => {
  assert.deepStrictEqual(BusinessRules.mfLockDecision(2, 350, { locked: true, amount: 250 }), { locked: true, amount: 250 });
});

t('lock is permanent even if a later renewal reports a different MF', () => {
  assert.deepStrictEqual(BusinessRules.mfLockDecision(4, 250, { locked: true, amount: 350 }), { locked: true, amount: 350 });
});

t('MF lock renewal threshold is centralized', () => {
  assert.strictEqual(BusinessRules.RULES.MF_LOCK_RENEWAL, 1);
});

t('backfill excludes initial registration fee within 90 days', () => {
  const payments = [
    { remittanceId: 11, mf: 250, date: '2026-01-05' },
    { remittanceId: 12, mf: 250, date: '2027-01-05' },
    { remittanceId: 13, mf: 350, date: '2028-01-05' }
  ];
  assert.deepStrictEqual(BusinessRules.classifyRenewalPayments(payments, '2026-01-01').map(p => p.remittanceId), [12, 13]);
});

t('backfill treats a first payment on the 90-day boundary as initial', () => {
  const payments = [
    { remittanceId: 11, mf: 250, date: '2026-04-01' },
    { remittanceId: 12, mf: 350, date: '2027-04-01' }
  ];
  assert.deepStrictEqual(BusinessRules.classifyRenewalPayments(payments, '2026-01-01').map(p => p.remittanceId), [12]);
});

t('backfill counts a first payment one day past the grace window as a renewal', () => {
  const payments = [
    { remittanceId: 11, mf: 250, date: '2026-04-02' },
    { remittanceId: 12, mf: 350, date: '2027-04-02' }
  ];
  assert.deepStrictEqual(BusinessRules.classifyRenewalPayments(payments, '2026-01-01').map(p => p.remittanceId), [11, 12]);
});

t('backfill counts a first payment outside the grace window as a renewal', () => {
  const payments = [
    { remittanceId: 20, mf: 250, date: '2026-06-01' },
    { remittanceId: 21, mf: 350, date: '2027-06-01' }
  ];
  assert.deepStrictEqual(BusinessRules.classifyRenewalPayments(payments, '2026-01-01').map(p => p.remittanceId), [20, 21]);
});

t('duplicate details in one remittance count as one renewal', () => {
  const payments = [
    { remittanceId: 11, mf: 250, date: '2026-01-05' },
    { remittanceId: 30, mf: 250, date: '2027-01-05' },
    { remittanceId: 30, mf: 350, date: '2027-01-05' }
  ];
  assert.deepStrictEqual(BusinessRules.classifyRenewalPayments(payments, '2026-01-01').map(p => p.remittanceId), [30]);
});

t('second payment inside the 90-day window still counts as a renewal', () => {
  const payments = [
    { remittanceId: 11, mf: 250, date: '2026-01-05' },
    { remittanceId: 12, mf: 350, date: '2026-02-20' }
  ];
  assert.deepStrictEqual(BusinessRules.classifyRenewalPayments(payments, '2026-01-01').map(p => p.remittanceId), [12]);
});

t('non-qualifying MF amounts never become renewals', () => {
  const payments = [
    { remittanceId: 40, mf: 100, date: '2027-01-05' },
    { remittanceId: 41, mf: 250, date: '2028-01-05' }
  ];
  assert.deepStrictEqual(BusinessRules.classifyRenewalPayments(payments, '2026-01-01').map(p => p.remittanceId), [41]);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
