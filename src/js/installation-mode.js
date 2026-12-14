// Installation mode resolved from app_settings.
//
// The Main Office installation keeps the legacy business rules that predate
// branch synchronization: remittance ids 1-10 are the initial registration
// import batch, and batch deductions cover every active member on the
// consolidated database. A branch installation owns a fresh, local number
// series and only its own members.
//
// A database without a complete sync profile behaves exactly like the Main
// Office installation, so legacy databases and half-configured profiles never
// change their numbering, renewal, or batch behavior.

const MO_BRANCH_CODE = 'MO';
const BRANCH_CODE_PATTERN = /^[A-Z0-9]{1,10}$/;

function normalizeBranchCode(value) {
  return String(value == null ? '' : value).trim().toUpperCase();
}

function isMainOfficeBranchCode(value) {
  return normalizeBranchCode(value) === MO_BRANCH_CODE;
}

async function loadInstallationMode(executor) {
  if (!executor || typeof executor.execute !== 'function') {
    throw new Error('executor is required.');
  }
  const [rows] = await executor.execute(
    `SELECT "SettingKey","SettingValue" FROM app_settings
      WHERE "SettingKey" IN ('sync.schema.enabled',
                             'sync.installation.branch_id',
                             'sync.installation.branch_code')`
  );
  const settings = {};
  for (const row of rows) settings[row.SettingKey] = row.SettingValue;

  const syncEnabled = String(settings['sync.schema.enabled'] || '').toLowerCase() === 'true';
  const branchId = Number(settings['sync.installation.branch_id']);
  const branchCode = normalizeBranchCode(settings['sync.installation.branch_code']);
  const completeProfile = syncEnabled
    && Number.isInteger(branchId) && branchId >= 1
    && BRANCH_CODE_PATTERN.test(branchCode);

  return {
    syncEnabled,
    branchId: Number.isInteger(branchId) && branchId >= 1 ? branchId : null,
    branchCode: branchCode || null,
    completeProfile,
    isMainOffice: !completeProfile || branchCode === MO_BRANCH_CODE,
  };
}

module.exports = {
  MO_BRANCH_CODE,
  normalizeBranchCode,
  isMainOfficeBranchCode,
  loadInstallationMode,
};
