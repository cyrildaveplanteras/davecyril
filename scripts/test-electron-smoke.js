// Automated Electron smoke test for the Admin/Encoder write paths.
//
//   npm run test:electron-smoke
//
// Runs the real main-process handlers against a disposable database with a
// complete KAT branch profile: Admin and Encoder logins, deduction preview, HDA
// deduction, bulk and individual deductions, death-case processing, and a
// two-payment renewal save. It verifies branch scoping, Encoder restrictions,
// and the outbox order without opening the production database or a visible
// window.
//
// The database defaults to goldenhope_electron_smoke_test and must differ from
// the configured database; --force overrides that guard for a disposable copy.
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const bcrypt = require('bcryptjs');

const ROOT = path.join(__dirname, '..');
let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    failures++;
    console.log(`  FAIL  ${name}${detail !== undefined ? '  -> ' + JSON.stringify(detail) : ''}`);
  }
}

const configuredName = process.env.DB_NAME || 'goldenhope_db';
const testName = process.env.ELECTRON_SMOKE_TEST_DB_NAME || 'goldenhope_electron_smoke_test';
if ((testName === 'goldenhope_db' || testName === configuredName) && !process.argv.includes('--force')) {
  console.error(`\nRefusing to wipe "${testName}" because it is the configured database. Set ELECTRON_SMOKE_TEST_DB_NAME or pass --force.`);
  process.exit(1);
}
process.env.DB_NAME = testName;

// Keep Electron's user data and the app's config/log folder inside a disposable
// directory so a smoke run never touches the real installation.
const tempRoot = path.join(os.tmpdir(), `goldenhope-electron-smoke-${process.pid}`);
process.env.LOCALAPPDATA = path.join(tempRoot, 'localappdata');
fs.mkdirSync(process.env.LOCALAPPDATA, { recursive: true });

const { app, BrowserWindow } = require('electron');
app.disableHardwareAcceleration();
app.setPath('userData', path.join(tempRoot, 'userdata'));
fs.mkdirSync(path.join(tempRoot, 'userdata'), { recursive: true });

const db = require('../src/js/database');
const { applySchema } = require('../src/js/pg-schema');
const { applySyncSchema } = require('../src/js/pg-sync-schema');
const InstallationMode = require('../src/js/installation-mode');

let pool = null;
let win = null;

async function resetData() {
  const tables = [
    'sync_conflicts',
    'sync_acknowledgments',
    'sync_inbox',
    'sync_outbox',
    'sync_packages',
    'sync_counters',
    'sync_id_crosswalk',
    'sync_key_events',
    'sync_key_registry',
    'notifications',
    'membership_audit_log',
    'hda_deductions',
    'damayan_deductions',
    'death_cases',
    'member_renewals',
    'commission_transactions',
    'pending_remittances',
    'remittance_details',
    'remittances',
    'members',
    'users',
    'branches',
    'app_settings',
    'audit_logs',
    'activitylogs',
    'data_change_log',
  ];
  for (const table of tables) {
    try { await pool.execute(`DELETE FROM ${table}`); } catch (_) { /* table optional */ }
  }
}

async function insert(sql, params) {
  const [result] = await pool.execute(sql, params);
  return Number(result.insertId);
}

async function all(sql, params = []) {
  const [rows] = await pool.execute(sql, params);
  return rows;
}

async function scalar(sql, params = []) {
  const rows = await all(sql, params);
  const row = rows[0];
  return row ? Object.values(row)[0] : null;
}

async function setSetting(key, value) {
  await pool.execute(
    `INSERT INTO app_settings ("SettingKey","SettingValue") VALUES (?,?)
     ON CONFLICT ("SettingKey") DO UPDATE SET "SettingValue" = EXCLUDED."SettingValue"`,
    [key, value]
  );
}

async function api(method, ...args) {
  const expression = `window.api[${JSON.stringify(method)}](${args.map((arg) => JSON.stringify(arg)).join(',')})`;
  return win.webContents.executeJavaScript(expression, true);
}

async function syncApi(method, ...args) {
  const expression = `window.api.syncTransport[${JSON.stringify(method)}](${args.map((arg) => JSON.stringify(arg)).join(',')})`;
  return win.webContents.executeJavaScript(expression, true);
}

(async () => {
  console.log(`\n[database: ${testName}]`);
  check('test database differs from the configured database', testName !== configuredName, { configuredName, testName });

  await db.ensureDatabase();
  pool = db.getPool();
  await applySchema(pool);
  await applySyncSchema(pool);
  await resetData();

  await insert(
    'INSERT INTO branches ("Code","Name","Address","Status") VALUES (?,?,?,?)',
    ['MO', 'Main Office', 'Poblacion', 'Active']
  );
  const katBranch = await insert(
    'INSERT INTO branches ("Code","Name","Address","Status") VALUES (?,?,?,?)',
    ['KAT', 'Katipunan', 'Katipunan', 'Active']
  );
  const manBranch = await insert(
    'INSERT INTO branches ("Code","Name","Address","Status") VALUES (?,?,?,?)',
    ['MAN', 'Manukan', 'Manukan', 'Active']
  );

  // Registration must sit inside the 90-day initial-fee grace window, and the
  // month preview has to match, so both dates derive from today. Fixed calendar
  // dates would silently stop testing the first-payment exclusion over time.
  const today = new Date();
  const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const registration = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 30);
  const registrationDate = ymd(registration);
  const registrationMonth = registrationDate.slice(0, 7);
  const depositDate = ymd(today);
  const priorDepositDate = ymd(new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1));

  const afA = 'GH-KAT-SMOKE-01';
  const afC = 'GH-KAT-SMOKE-02';
  const afD = 'GH-MAN-SMOKE-01';
  const nameA = 'Smoke Member A';
  const nameC = 'Smoke Member C';
  const nameD = 'Smoke Member D';
  const memberA = await insert(
    `INSERT INTO members (af_no, registration_date, full_name, branch_id, member_status, membership_status, sync_uuid, "CreatedAt")
     VALUES (?,?,?,?,?,?,?,?)`,
    [afA, registrationDate, nameA, katBranch, 'Active', 'Regular', crypto.randomUUID(), `${registrationDate} 08:00:00`]
  );
  const memberC = await insert(
    `INSERT INTO members (af_no, registration_date, full_name, branch_id, member_status, membership_status, sync_uuid, "CreatedAt")
     VALUES (?,?,?,?,?,?,?,?)`,
    [afC, registrationDate, nameC, katBranch, 'Active', 'Regular', crypto.randomUUID(), `${registrationDate} 08:00:00`]
  );
  const memberD = await insert(
    `INSERT INTO members (af_no, registration_date, full_name, branch_id, member_status, membership_status, sync_uuid, "CreatedAt")
     VALUES (?,?,?,?,?,?,?,?)`,
    [afD, registrationDate, nameD, manBranch, 'Active', 'Regular', crypto.randomUUID(), `${registrationDate} 08:00:00`]
  );

  await insert(
    `INSERT INTO users ("Username","PasswordHash","FullName","Role","IsActive","IsLocked","MustChangePassword")
     VALUES (?,?,?,?,?,?,?)`,
    ['smokeadmin', bcrypt.hashSync('SmokePass123', 10), 'Smoke Admin', 'Admin', 1, 0, 0]
  );
  await insert(
    `INSERT INTO users ("Username","PasswordHash","FullName","Role","IsActive","IsLocked","MustChangePassword")
     VALUES (?,?,?,?,?,?,?)`,
    ['smokeencoder', bcrypt.hashSync('EncoderPass123', 10), 'Smoke Encoder', 'Encoder', 1, 0, 0]
  );

  await setSetting('sync.enabled', 'false');
  await setSetting('sync.schema.enabled', 'true');
  await setSetting('sync.schema_version', '1');
  await setSetting('installation.id', crypto.randomUUID());
  await setSetting('sync.installation.branch_id', String(katBranch));
  await setSetting('sync.installation.branch_code', 'KAT');
  await setSetting('sync.installation.device_id', 'BRANCH-KAT-01');
  await setSetting('sync.installation.role', 'BRANCH');

  const mode = await InstallationMode.loadInstallationMode(pool);
  check('the smoke database is a complete KAT branch profile',
    mode.completeProfile === true && mode.isMainOffice === false &&
    mode.branchId === katBranch && mode.branchCode === 'KAT', mode);

  // Register the real handlers but keep the normal startup path (migrations,
  // updater, window creation) out of the test. The script prepares the database
  // and creates one hidden window itself.
  const realWhenReady = app.whenReady.bind(app);
  app.whenReady = () => new Promise(() => {});
  require('../main.js');
  await realWhenReady();

  win = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: path.join(ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  await win.loadFile(path.join(ROOT, 'src', 'pages', 'login.html'));

  console.log('\n[auth and branch preview]');
  const login = await api('login', 'smokeadmin', 'SmokePass123');
  check('an Admin can log in', login && login.success === true, login);
  if (!login || login.success !== true) throw new Error('Login failed; later handler checks would only report auth errors.');
  const adminId = login.user.id;

  console.log('\n[transport IPC]');
  const transportStatus = await syncApi('status');
  check('an Admin can read the transport status',
    transportStatus && transportStatus.success === true
    && transportStatus.data.state === 'DISABLED', transportStatus);
  const transportConfig = await syncApi('getConfig');
  check('an Admin can read the transport configuration',
    transportConfig && transportConfig.success === true
    && transportConfig.data.enabled === false, transportConfig);
  const transportEnableDenied = await syncApi('setEnabled', true, '');
  check('enabling requires the typed confirmation',
    transportEnableDenied && transportEnableDenied.success === false
    && /ENABLE/.test(transportEnableDenied.error), transportEnableDenied);
  check('a refused enable leaves sync disabled',
    (await scalar("SELECT \"SettingValue\" FROM app_settings WHERE \"SettingKey\" = 'sync.enabled'")) === 'false');
  const transportRun = await syncApi('runExport');
  check('a manual export is refused while the service is disabled',
    transportRun && transportRun.success === true
    && transportRun.data.ok === false && transportRun.data.reason === 'NOT_RUNNING', transportRun);

  const previewAll = await api('deductionPreview', null);
  check('the deduction preview counts only KAT active members',
    previewAll.success === true && Number(previewAll.count) === 2, previewAll);
  const previewMonth = await api('deductionPreview', registrationMonth);
  check('the month preview counts only KAT members registered that month',
    previewMonth.success === true && Number(previewMonth.count) === 2, previewMonth);

  console.log('\n[HDA deduction]');
  const hdaSave = await api('saveRemittance', {
    DateDeposit: depositDate,
    BranchId: katBranch,
    Status: 'Completed',
    PreparedBy: 'Smoke Test',
  }, [{
    AFNo: afA,
    MemberName: nameA,
    SalesCoordinator: '',
    MF: 0,
    MSC: 0,
    HDA: 100,
    Savings: 0,
    paymentPurpose: 'hda',
  }]);
  check('a completed HDA remittance saves', hdaSave.success === true, hdaSave);
  const hdaDetail = await all(
    'SELECT "MF","HDA","Total" FROM remittance_details WHERE "RemittanceId" = ?',
    [hdaSave.id]
  );
  check('the HDA detail stores the payment without MF',
    hdaDetail.length === 1 && Number(hdaDetail[0].MF) === 0 &&
    Number(hdaDetail[0].HDA) === 100 && Number(hdaDetail[0].Total) === 100, hdaDetail);

  const hda = await api('processHDADeduction', {
    memberIds: [memberA, memberD],
    amount: 25,
    reason: 'Smoke HDA',
    processedBy: adminId,
  });
  check('the HDA run processes only the KAT member',
    hda.success === true && Number(hda.processed) === 1 && Number(hda.skipped) === 1, hda);
  const hdaRows = await all('SELECT "MemberId","Amount" FROM hda_deductions ORDER BY "Id"');
  check('the HDA deduction is recorded for the KAT member only',
    hdaRows.length === 1 && Number(hdaRows[0].MemberId) === memberA &&
    Number(hdaRows[0].Amount) === 25, hdaRows);

  console.log('\n[death cases and deductions]');
  const bulk = await api('processBulkDeduction', {
    quantity: 1,
    reason: 'Smoke bulk',
    month: null,
    processedBy: adminId,
  });
  check('the bulk deduction covers the KAT branch only',
    bulk.success === true && Number(bulk.membersAffected) === 2 &&
    Number(bulk.totalDeduction) === 10, bulk);
  const bulkCase = (await all(
    "SELECT \"Id\",\"TotalMembersAffected\",\"TotalDeduction\" FROM death_cases WHERE \"CauseOfDeath\" = 'Bulk Deduction' ORDER BY \"Id\" DESC LIMIT 1"
  ))[0];
  check('the bulk death case records two affected members',
    bulkCase && Number(bulkCase.TotalMembersAffected) === 2 &&
    Number(bulkCase.TotalDeduction) === 10, bulkCase);
  const bulkChildren = await all(
    'SELECT "MemberId" FROM damayan_deductions WHERE "DeathCaseId" = ? ORDER BY "MemberId"',
    [bulkCase.Id]
  );
  check('the bulk case deducts only KAT members',
    bulkChildren.length === 2 &&
    bulkChildren.map((row) => Number(row.MemberId)).sort((a, b) => a - b).join(',') ===
    [memberA, memberC].sort((a, b) => a - b).join(','), bulkChildren);

  const foreignIndividual = await api('processIndividualDeduction', {
    memberId: memberD,
    amount: 5,
    reason: 'Smoke foreign',
    processedBy: adminId,
  });
  check('an individual deduction rejects a foreign member',
    foreignIndividual.success === false && /another branch/.test(foreignIndividual.error),
    foreignIndividual);

  const individual = await api('processIndividualDeduction', {
    memberId: memberA,
    amount: 5,
    reason: 'Smoke individual',
    processedBy: adminId,
  });
  check('an individual deduction saves for the owning branch',
    individual.success === true, individual);

  const foreignDeath = await api('processDeathCase', {
    memberId: memberD,
    deceasedName: nameD,
    dateOfDeath: depositDate,
    causeOfDeath: 'Smoke foreign',
    beneficiary: '',
    processedBy: adminId,
  });
  check('a death case rejects a foreign member',
    foreignDeath.success === false && /another branch/.test(foreignDeath.error),
    foreignDeath);
  check('the rejected death case created no row',
    Number(await scalar(
      'SELECT COUNT(*) FROM death_cases WHERE "MemberId" = ? AND "CauseOfDeath" = ?',
      [memberD, 'Smoke foreign']
    )) === 0);

  const death = await api('processDeathCase', {
    memberId: memberA,
    deceasedName: nameA,
    dateOfDeath: depositDate,
    causeOfDeath: 'Smoke death',
    beneficiary: 'Smoke Beneficiary',
    processedBy: adminId,
  });
  check('a death case saves for the owning branch',
    death.success === true && Number(death.membersAffected) === 2, death);
  const deathCase = (await all(
    "SELECT \"Id\" FROM death_cases WHERE \"MemberId\" = ? AND \"CauseOfDeath\" = 'Smoke death' ORDER BY \"Id\" DESC LIMIT 1",
    [memberA]
  ))[0];
  const deathChildren = await all(
    'SELECT "MemberId" FROM damayan_deductions WHERE "DeathCaseId" = ? ORDER BY "MemberId"',
    [deathCase.Id]
  );
  check('the death case deducts the KAT active members',
    deathChildren.length === 2 &&
    deathChildren.map((row) => Number(row.MemberId)).sort((a, b) => a - b).join(',') ===
    [memberA, memberC].sort((a, b) => a - b).join(','), deathChildren);

  console.log('\n[renewal save]');
  const outboxBeforeFirstMf = Number(await scalar('SELECT COALESCE(MAX(id), 0) FROM sync_outbox'));
  const firstMf = await api('saveRemittance', {
    DateDeposit: priorDepositDate,
    BranchId: katBranch,
    Status: 'Completed',
    PreparedBy: 'Smoke Test',
  }, [{
    AFNo: afA,
    MemberName: nameA,
    SalesCoordinator: '',
    MF: 250,
    MSC: 0,
    HDA: 0,
    Savings: 0,
    paymentPurpose: 'mf',
  }]);
  check('the first MF payment saves', firstMf.success === true, firstMf);
  check('the first MF payment writes no renewal ledger row',
    Number(await scalar('SELECT COUNT(*) FROM member_renewals WHERE member_id = ?', [memberA])) === 0);
  const firstMfEvents = await all(
    'SELECT entity_type, operation FROM sync_outbox WHERE id > ? ORDER BY id',
    [outboxBeforeFirstMf]
  );
  check('the initial fee emits only the remittance aggregate',
    firstMfEvents.length === 1 &&
    firstMfEvents[0].entity_type === 'remittance' &&
    firstMfEvents[0].operation === 'INSERT', firstMfEvents);

  const outboxBefore = Number(await scalar('SELECT COALESCE(MAX(id), 0) FROM sync_outbox'));
  const secondMf = await api('saveRemittance', {
    DateDeposit: depositDate,
    BranchId: katBranch,
    Status: 'Completed',
    PreparedBy: 'Smoke Test',
  }, [{
    AFNo: afA,
    MemberName: nameA,
    SalesCoordinator: '',
    MF: 250,
    MSC: 0,
    HDA: 0,
    Savings: 0,
    paymentPurpose: 'mf',
  }]);
  check('the second MF payment saves', secondMf.success === true, secondMf);

  const renewals = await all(
    'SELECT remittance_id, mf FROM member_renewals WHERE member_id = ?',
    [memberA]
  );
  check('the second payment records one renewal for the local remittance',
    renewals.length === 1 && Number(renewals[0].mf) === 250 &&
    Number(renewals[0].remittance_id) === secondMf.id, renewals);
  const member = (await all(
    'SELECT mf_locked, mf_locked_amount, renewal_date, last_renewed_date FROM members WHERE "Id" = ?',
    [memberA]
  ))[0];
  check('the first genuine renewal locks MF at 250',
    member.mf_locked === true && Number(member.mf_locked_amount) === 250, member);
  check('the renewal dates are populated',
    member.renewal_date != null && member.last_renewed_date != null, member);

  const events = await all(
    'SELECT entity_type, operation, status FROM sync_outbox WHERE id > ? ORDER BY id',
    [outboxBefore]
  );
  check('the renewal save emits remittance, ledger, and member in order',
    events.map((row) => row.entity_type).join(',') === 'remittance,member_renewal,member' &&
    events.map((row) => row.operation).join(',') === 'INSERT,INSERT,UPDATE', events);
  check('the emitted events stay PENDING', events.every((row) => row.status === 'PENDING'), events);

  console.log('\n[encoder permissions]');
  const deathCasesBeforeEncoder = Number(await scalar('SELECT COUNT(*) FROM death_cases'));
  await api('logout');
  const encoderLogin = await api('login', 'smokeencoder', 'EncoderPass123');
  check('an Encoder can log in', encoderLogin && encoderLogin.success === true, encoderLogin);
  if (!encoderLogin || encoderLogin.success !== true) throw new Error('Encoder login failed.');

  const encoderPreview = await api('deductionPreview', null);
  check('an Encoder can read the deduction preview', encoderPreview.success === true, encoderPreview);

  const encoderTransport = await syncApi('status');
  check('an Encoder cannot read the transport status',
    encoderTransport && encoderTransport.success === false
    && /permission/i.test(encoderTransport.error), encoderTransport);

  const encoderSave = await api('saveRemittance', {
    DateDeposit: depositDate,
    BranchId: katBranch,
    Status: 'Completed',
    PreparedBy: 'Smoke Encoder',
  }, [{
    AFNo: afC,
    MemberName: nameC,
    SalesCoordinator: '',
    MF: 0,
    MSC: 0,
    HDA: 10,
    Savings: 0,
    paymentPurpose: 'hda',
  }]);
  check('an Encoder can save a completed remittance', encoderSave.success === true, encoderSave);

  const encoderDeath = await api('processDeathCase', {
    memberId: memberC,
    deceasedName: nameC,
    dateOfDeath: depositDate,
    causeOfDeath: 'Encoder denied',
    beneficiary: '',
    processedBy: adminId,
  });
  check('an Encoder cannot process a death case',
    encoderDeath.success === false && /permission/i.test(encoderDeath.error), encoderDeath);

  const encoderBulk = await api('processBulkDeduction', {
    quantity: 1,
    reason: 'Encoder denied',
    month: null,
    processedBy: adminId,
  });
  check('an Encoder cannot run a bulk deduction',
    encoderBulk.success === false && /permission/i.test(encoderBulk.error), encoderBulk);
  check('the denied Encoder actions created no death cases',
    Number(await scalar('SELECT COUNT(*) FROM death_cases')) === deathCasesBeforeEncoder);

  console.log('\n[numbering and safety]');
  const remittanceNumbers = await all('SELECT "RemittanceNo" FROM remittances ORDER BY "Id"');
  check('every smoke remittance uses the KAT number series',
    remittanceNumbers.length >= 3 &&
    remittanceNumbers.every((row) => /^REM-KAT-\d{6}-\d{4}$/.test(row.RemittanceNo)),
    remittanceNumbers.map((row) => row.RemittanceNo));
  check('no sync conflict was recorded',
    Number(await scalar('SELECT COUNT(*) FROM sync_conflicts')) === 0);
  check('sync.enabled remains false',
    (await scalar("SELECT \"SettingValue\" FROM app_settings WHERE \"SettingKey\" = 'sync.enabled'")) === 'false');

  console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAILURE(S) ===`);
})()
  .catch((error) => {
    failures++;
    console.error('\nSmoke test crashed:', error && error.stack ? error.stack : error);
  })
  .finally(() => {
    try { if (win && !win.isDestroyed()) win.destroy(); } catch (_) { /* ignore */ }
    try { db.resetPool(); } catch (_) { /* ignore */ }
    setTimeout(() => app.exit(failures === 0 ? 0 : 1), 200);
  });
