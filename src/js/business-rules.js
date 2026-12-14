/* =====================================================================
 * CENTRAL BUSINESS RULES — single source of truth
 *
 * This module is the ONLY place payment amounts, thresholds, commission
 * values and renewal rules live. Both the main process (Node) and the
 * renderer (browser <script>) load this same file, so a rule can never
 * drift between server and client again.
 *
 *   - Node (main.js):  const RULES = require('./src/js/business-rules');
 *   - Browser (renderer):  loaded via <script src="../js/business-rules.js">
 *                          exposes window.BusinessRules
 *
 * Approved business rules (GoldenHope Damayan):
 *   - Membership Fee (MF): ₱250 default, ₱350 optional tier
 *   - MSC minimum deposit: ₱300
 *   - HDA amount: ₱200
 *   - Required MSC for "ready for renewal": ₱100
 *   - Overall payment minimum for Regular members: ₱650
 *   - Sales Coordinator commission: ₱120 for MF = 350, ₱100 for MF = 250,
 *     including the remittance made upon member registration
 *   - MSC coordinator commission: 5% from the 2nd MSC deposit onward (0 on 1st)
 *   - Honorary member: converts to Regular after 10 annual MF payments
 *   - Initial MF within 90 days of registration does NOT extend the term
 * ===================================================================== */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else if (typeof window !== 'undefined') {
    window.BusinessRules = factory();
  } else {
    root.BusinessRules = factory();
  }
})(this, function () {
  'use strict';

  var RULES = {
    // Payment amounts (₱)
    MF_DEFAULT: 250,
    MF_ALT: 350,
    MF_OPTIONS: [250, 350],
    MSC_MINIMUM: 300,
    HDA_AMOUNT: 200,
    REQUIRED_MSC: 100,
    OVERALL_PAYMENT_MIN: 650,

    // Commission (₱) — two-tier, centrally locked:
    //   MF = 350 → ₱120 (SALES_COORDINATOR_COMMISSION / COMAmount)
    //   MF = 250 → ₱100 (SALES_COORDINATOR_COMMISSION_ALT / COMAmountAlt)
    SALES_COORDINATOR_COMMISSION: 120,
    SALES_COORDINATOR_COMMISSION_ALT: 100,
    MF_THRESHOLD: 350,      // "full" threshold (MF = 350 earns ₱120)
    ALT_THRESHOLD: 250,     // alternate threshold (MF = 250 earns ₱100)
    MSC_COMMISSION_RATE: 0.05,
    MSC_COMMISSION_START_DEPOSIT: 2, // 2nd deposit onward

    // Membership lifecycle
    HONORARY_TO_REGULAR_YEARS: 10,
    INITIAL_MF_GRACE_DAYS: 90,
    MF_LOCK_RENEWAL: 1, // MF becomes permanently locked after the 1st genuine renewal
    OVERDUE_REMITTANCE_DAYS: 15,
    MO_INITIAL_BATCH_MAX_ID: 10, // Main Office import batch: remittances 1-10

    // Payment milestones (₱)
    PAYMENT_MILESTONES: [10000, 20000, 50000, 100000],

    // Death benefit
    DEATH_BENEFIT_HIGH_THRESHOLD: 50000,
    DEATH_BENEFIT_LOW_AMOUNT: 20000,
    DEATH_BENEFIT_HIGH_AMOUNT: 50000,

    // Sync polling interval (ms) for cross-device change detection
    SYNC_POLL_INTERVAL_MS: 5000
  };

  // Normalized commission config with defaults — mirrors the DB commission_config row.
  function normalizeConfig(cfg) {
    var c = cfg || {};
    return {
      MFThreshold: parseFloat(c.MFThreshold) || RULES.MF_THRESHOLD,
      COMAmount: parseFloat(c.COMAmount) || RULES.SALES_COORDINATOR_COMMISSION,
      COMAmountAlt: parseFloat(c.COMAmountAlt) || RULES.SALES_COORDINATOR_COMMISSION_ALT,
      AltThreshold: parseFloat(c.AltThreshold) || RULES.ALT_THRESHOLD
    };
  }

  // THE commission calculation. Single function used by both server and client.
  //   mf, msc: numeric amounts
  //   paymentPurpose: 'mf' | 'msc' | 'both' | 'hda' | undefined
  //   cfg: optional {MFThreshold, COMAmount, COMAmountAlt, AltThreshold}
  // Returns ₱ commission for the detail row.
  //
  // Amount-based and authoritative, two tiers:
  //   MF >= MFThreshold (350) → COMAmount (₱120)
  //   AltThreshold (250) <= MF < MFThreshold → COMAmountAlt (₱100)
  //   any lower MF (or MF = 0, pure MSC-only) → 0
  // The purpose label is ignored for the amount, so a deposit carrying a
  // qualifying MF can never be mislabeled to suppress commission.
  function calcCommission(mf, msc, paymentPurpose, cfg) {
    var c = normalizeConfig(cfg);
    var mfNum = parseFloat(mf) || 0;
    if (mfNum >= c.MFThreshold) return c.COMAmount;
    if (mfNum >= c.AltThreshold) return c.COMAmountAlt;
    return 0;
  }

  // MSC coordinator commission (5% from 2nd deposit onward; 0 on 1st).
  function calcMscCommission(msc, priorDepositCount) {
    var mscNum = parseFloat(msc) || 0;
    var prior = parseInt(priorDepositCount, 10) || 0;
    if (prior < (RULES.MSC_COMMISSION_START_DEPOSIT - 1)) return 0;
    return Math.round(mscNum * RULES.MSC_COMMISSION_RATE * 100) / 100;
  }

  // True when a completed MF payment qualifies for renewal (MF 250 or 350).
  function isQualifyingMF(mf) {
    var mfNum = parseFloat(mf) || 0;
    return RULES.MF_OPTIONS.indexOf(mfNum) !== -1;
  }

  // First remittance id that can produce a renewal ledger row. Only the Main
  // Office has the legacy initial-registration import batch (ids 1-10); a branch
  // starts a fresh local number series, so its first genuine payment must still
  // count. The 90-day initial-fee guard in classifyRenewalPayments and the live
  // handler stays in force for every installation.
  function renewalCutoffId(isMainOffice) {
    return isMainOffice ? RULES.MO_INITIAL_BATCH_MAX_ID + 1 : 0;
  }

  // MF lock decision for a genuine renewal.
  //   renewalCount: number of completed genuine renewals INCLUDING the current one
  //   mf: MF selected on the current renewal
  //   state: { locked, amount } from the member record
  // Returns the new { locked, amount }. Once locked, state is never changed.
  // The lock is applied on the 1st genuine renewal, so the 2nd renewal is
  // already locked and must reuse the 1st renewal's MF.
  function mfLockDecision(renewalCount, mf, state) {
    var current = state || { locked: false, amount: null };
    if (current.locked) return { locked: true, amount: current.amount };
    var count = parseInt(renewalCount, 10) || 0;
    if (count >= RULES.MF_LOCK_RENEWAL && isQualifyingMF(mf)) {
      return { locked: true, amount: parseFloat(mf) };
    }
    return { locked: !!current.locked, amount: current.amount || null };
  }

  // Reconstruct genuine renewals from qualifying MF payments.
  // Deduplicates multiple detail rows belonging to the same remittance, ignores
  // non-qualifying MF amounts, and excludes the initial registration fee (the
  // first payment within INITIAL_MF_GRACE_DAYS of registration).
  function classifyRenewalPayments(payments, registrationDate) {
    function dateOf(value) {
      if (!value) return null;
      var d = new Date(String(value).slice(0, 10) + 'T00:00:00');
      return isNaN(d.getTime()) ? null : d;
    }
    var seen = {};
    var unique = [];
    var list = payments || [];
    for (var i = 0; i < list.length; i++) {
      var p = list[i];
      if (!p || !isQualifyingMF(p.mf) || !dateOf(p.date)) continue;
      var key = p.remittanceId == null ? 'row_' + i : String(p.remittanceId);
      if (seen[key]) continue;
      seen[key] = true;
      unique.push(p);
    }
    unique.sort(function (a, b) {
      var diff = dateOf(a.date).getTime() - dateOf(b.date).getTime();
      if (diff) return diff;
      return Number(a.remittanceId || 0) - Number(b.remittanceId || 0);
    });
    if (unique.length === 0) return unique;
    var reg = dateOf(registrationDate);
    if (reg && dateOf(unique[0].date).getTime() <= reg.getTime() + RULES.INITIAL_MF_GRACE_DAYS * 86400000) {
      return unique.slice(1);
    }
    return unique;
  }

  // Eligible for death benefit label given total paid.
  function deathBenefitLabel(totalPaid) {
    var total = parseFloat(totalPaid) || 0;
    if (total >= RULES.DEATH_BENEFIT_HIGH_THRESHOLD) return RULES.DEATH_BENEFIT_HIGH_AMOUNT;
    return RULES.DEATH_BENEFIT_LOW_AMOUNT;
  }

  return {
    RULES: RULES,
    normalizeConfig: normalizeConfig,
    calcCommission: calcCommission,
    calcMscCommission: calcMscCommission,
    isQualifyingMF: isQualifyingMF,
    renewalCutoffId: renewalCutoffId,
    mfLockDecision: mfLockDecision,
    classifyRenewalPayments: classifyRenewalPayments,
    deathBenefitLabel: deathBenefitLabel
  };
});