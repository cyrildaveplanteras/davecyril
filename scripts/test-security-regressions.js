// Pure Node regression tests for the renderer-side security fixes. No
// database, no browser: utils.js and settings.js are evaluated in a VM with
// minimal stubs, and the rest are static assertions on the source.
//
// Run: node scripts/test-security-regressions.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`  PASS  ${name}`);
  else { failures++; console.log(`  FAIL  ${name}${detail !== undefined ? '  -> ' + JSON.stringify(detail) : ''}`); }
}
function read(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }

// ---------------------------------------------------------------------------
// 1. utils.js: escapeHtml + csvCell
// ---------------------------------------------------------------------------
const utilsSrc = read('src/js/utils.js');
const sandbox = {
  window: {},
  document: { getElementById: () => null, addEventListener() {}, createElement: () => ({ style: {}, classList: { add() {} } }) },
  sessionStorage: { getItem: () => null, setItem() {} }
};
vm.createContext(sandbox);
vm.runInContext(utilsSrc, sandbox);
const { escapeHtml, csvCell, fmtLocalDate } = sandbox;

console.log('\n[escapeHtml]');
check('escapes script tags', escapeHtml('<img src=x onerror=alert(1)>') === '&lt;img src=x onerror=alert(1)&gt;');
check('escapes quotes (attribute breakout)', escapeHtml('a" onmouseover="x') === 'a&quot; onmouseover=&quot;x');
check('escapes ampersand', escapeHtml('a&b') === 'a&amp;b');
check('keeps plain text', escapeHtml('Juan Dela Cruz') === 'Juan Dela Cruz');

console.log('\n[csvCell]');
check('neutralizes leading =', csvCell('=cmd|calc') === "'=cmd|calc");
check('neutralizes leading +', csvCell('+1234') === "'+1234");
check('neutralizes leading @', csvCell('@SUM(A1)') === "'@SUM(A1)");
check('neutralizes leading tab', csvCell('\tx') === "'\tx");
check('keeps negative numbers numeric', csvCell('-100.00') === '-100.00');
check('still neutralizes -formula', csvCell('-2+3') === "'-2+3");
check('quotes commas (RFC 4180)', csvCell('Dela Cruz, Juan') === '"Dela Cruz, Juan"');
check('doubles embedded quotes', csvCell('say "hi", ok') === '"say ""hi"", ok"');
check('null -> empty', csvCell(null) === '');
check('number passthrough', csvCell(350) === '350');

console.log('\n[local dates]');
check('local midnight stays on the same calendar day',
  fmtLocalDate(new Date(2026, 0, 15, 0, 30)) === '2026-01-15',
  fmtLocalDate(new Date(2026, 0, 15, 0, 30)));
check('local timestamp string keeps its date part',
  fmtLocalDate('2026-01-15T00:30:00') === '2026-01-15',
  fmtLocalDate('2026-01-15T00:30:00'));

// ---------------------------------------------------------------------------
// 2. HTML sinks escape database values
// ---------------------------------------------------------------------------
console.log('\n[HTML sink fixes]');
function has(rel, needle, name) { check(name, read(rel).includes(needle)); }
function missing(rel, needle, name) { check(name, !read(rel).includes(needle)); }

has('src/js/members.js', "escapeHtml(member.municipality_name || '')", 'members: municipality_name escaped');
has('src/js/members.js', "escapeHtml(member.barangay_name || '')", 'members: barangay_name escaped');
has('src/js/members.js', 'escapeHtml(member.complete_address', 'members: complete_address escaped');
missing('src/js/member-list.js', "onchange=\"updateDeathBenefitDisplay('${m.registration_date", 'member-list: interpolated inline handler removed');
has('src/js/member-list.js', "addEventListener('change'", 'member-list: dcDate listener wired in JS');
has('src/js/coordinators.js', 'escapeHtml((c.Status', 'coordinators: list status class escaped');
has('src/js/coordinators.js', 'escapeHtml((coord.Status', 'coordinators: detail status class escaped');
has('src/js/coordinators.js', 'escapeHtml((t.Status', 'coordinators: transactions status class escaped');
has('src/js/reports.js', 'escapeHtml(data.logoDataUrl)', 'reports: logoDataUrl escaped');
missing('src/js/reports.js', '? `<img src="${data.logoDataUrl}"', 'reports: raw logo sink gone');
has('main.js', 'function withPdfCsp', 'main: PDF CSP helper present');
has('main.js', 'withPdfCsp(html)', 'main: PDF loader applies CSP');

// ---------------------------------------------------------------------------
// 3. CSV exports use the shared helper
// ---------------------------------------------------------------------------
console.log('\n[CSV fixes]');
has('src/js/utils.js', 'function csvCell', 'utils: shared csvCell exists');
has('src/js/member-list.js', '.map(csvCell).join', 'member-list: member export uses csvCell');
const reportsCsvUses = (read('src/js/reports.js').match(/\.map\(csvCell\)/g) || []).length;
check('reports: raw CSV sites map(csvCell)', reportsCsvUses >= 3, `found ${reportsCsvUses}`);

// ---------------------------------------------------------------------------
// 4. Single canonical SEC registration number
// ---------------------------------------------------------------------------
console.log('\n[organization identity]');
const CANON = '2025110227750-03';
const jsDir = path.join(ROOT, 'src/js');
const jsFiles = fs.readdirSync(jsDir).filter(f => f.endsWith('.js'));
check('utils.js defines ORG_SEC_REG_NO', new RegExp(`const ORG_SEC_REG_NO = '${CANON}'`).test(utilsSrc));
let divergent = [];
for (const f of jsFiles) {
  if (f === 'utils.js') continue;
  const bad = read(`src/js/${f}`).match(/2025\d{6,}(-03)?/g) || [];
  if (bad.length) divergent.push(`${f}: ${bad.join(', ')}`);
}
check('no divergent SEC literals', divergent.length === 0, divergent.join('; '));
let secLabels = 0;
for (const f of jsFiles) {
  read(`src/js/${f}`).split('\n').forEach(line => {
    if (/SEC (REG|Registration)/i.test(line) && /<div|<span/.test(line)) {
      secLabels++;
      check(`${f}: SEC label uses constant`, line.includes('${ORG_SEC_REG_NO}'), line.trim());
    }
  });
}
check('found the expected SEC label sites', secLabels >= 7, `found ${secLabels}`);

// ---------------------------------------------------------------------------
// 5. Every renderer api.X() call is actually exposed by preload.js
// ---------------------------------------------------------------------------
console.log('\n[preload API surface]');
function walk(dir, exts, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, exts, out);
    else if (exts.some(x => p.endsWith(x))) out.push(p);
  }
  return out;
}
const preloadSrc = read('preload.js');
const apiMethods = new Set();
let am;
const apiDeclRe = /^\s{2}([A-Za-z_$][\w$]*)\s*:/gm;
while ((am = apiDeclRe.exec(preloadSrc)) !== null) apiMethods.add(am[1]);
const rendererText = walk(path.join(ROOT, 'src'), ['.js', '.html'])
  .map(f => fs.readFileSync(f, 'utf8')).join('\n');
const called = new Set();
let cm;
const apiCallRe = /\.api\.([A-Za-z_$][\w$]*)\s*\(/g;
while ((cm = apiCallRe.exec(rendererText)) !== null) called.add(cm[1]);
const missingMethods = [...called].filter(name => !apiMethods.has(name));
check('every api.X() call exists in preload.js', missingMethods.length === 0, missingMethods.join(', '));
check('renderer error logging is wired', apiMethods.has('logRendererError') && called.has('logRendererError'));
const appSrc = read('src/js/app.js');
check('boot re-validates the session', /window\.api\.me\s*\(/.test(appSrc) && /!me\.success/.test(appSrc), 'app.js must call api.me() on boot and redirect when it fails');
const loginSrc = read('src/pages/login.html');
const dupSuccess = /logActivity\([^)]*'Login'[^)]*'Success'/.test(loginSrc);
check('successful login is not audit-logged twice', !dupSuccess, 'login.html must not log successful logins (auth:login does)');
const mainSrc = read('main.js');
const gated = ['coordinators:list', 'coordinators:save', 'coordinators:delete']
  .every(ch => new RegExp(ch + "[\\s\\S]{0,160}authGuard\\(event, \\['Admin', 'Branch Manager'\\]\\)").test(mainSrc));
check('coordinators list/save/delete are role-gated', gated, 'these handlers must require Admin or Branch Manager');
const activeOpen = /coordinators:active[\s\S]{0,160}authGuard\(event\);/.test(mainSrc);
check('coordinators active list stays session-only', activeOpen, 'members/remittance/reports need it for all roles');
check('org settings writes are Admin-only', /ADMIN_ONLY_SETTING_KEYS[\s\S]{0,220}g\.session\.role !== 'Admin'/.test(mainSrc), 'settings:set must gate org_* keys to Admin');
const settingsPageSrc = read('src/js/settings.js');
check('org settings read-only for non-Admins', /const orgReadonly = isSuperAdmin \? '' : 'disabled'/.test(settingsPageSrc), 'non-Admins must not edit org settings');
check('backup tab hidden from non-Admins', /isSuperAdmin \? `<div class="tab-content" id="tab-backup">/.test(settingsPageSrc), 'Backup tab must be Admin-only');
check('backup file picker is Admin-only', /dialog:openFile[\s\S]{0,120}authGuard\(event, \['Admin'\]\)/.test(mainSrc), 'dialog:openFile must require Admin');

// ---------------------------------------------------------------------------
// 6. Account recovery, restore safety, and local dates
// ---------------------------------------------------------------------------
console.log('\n[account recovery and restore safety]');
check('password reset forces a password change',
  /settings:resetPassword[\s\S]{0,1500}MustChangePassword = 1/.test(mainSrc),
  'resetPassword must set MustChangePassword = 1');
check('login page reads the nested mustChangePassword flag',
  /result\.user\s*&&\s*result\.user\.mustChangePassword/.test(loginSrc),
  'auth:login returns user.mustChangePassword');
check('only Admin can change another user password',
  /settings:changePassword[\s\S]{0,500}g\.session\.role !== 'Admin' && String\(g\.session\.userId\) !== String\(userId\)/.test(mainSrc),
  'Branch Managers must not change other accounts');
check('last-admin delete check ignores inactive admins',
  /Role IN \('Admin','Branch Manager'\) AND IsActive = 1 AND IsLocked = 0 AND Id != \?/.test(mainSrc),
  'deleteUser must count only active, unlocked admins');
check('deleteUser blocks self-delete',
  /settings:deleteUser[\s\S]{0,400}Number\(id\) === Number\(g\.session\.userId\)/.test(mainSrc),
  'self-delete must be rejected');
check('restore takes a pre-restore safety dump',
  mainSrc.includes('pre-restore_') && /pgDumpPath[\s\S]{0,600}-Fc/.test(mainSrc),
  'restore must dump before dropping the schema');
check('restore cannot run twice at once',
  /restoreInProgress/.test(mainSrc) && /claimedRestoreSlot/.test(mainSrc),
  'a second restore must be rejected while the first is running');
check('plain SQL restore stops on first error',
  mainSrc.includes("'ON_ERROR_STOP=1'"),
  'psql must abort on SQL errors');
check('SOA dates use local calendar parts',
  !read('src/js/soa.js').includes("toISOString().split('T')[0]"),
  'DeductedAt must not use UTC toISOString');
check('dashboard CSV filename uses local date',
  read('src/js/dashboard.js').includes('member-records-${fmtLocalDate()}'),
  'avoid UTC date shift in filename');
check('non-Admins cannot see user action buttons',
  !settingsPageSrc.includes('const blockedByRole'),
  'user actions must be Admin-only in the UI');
check('sessions carry the pending password-change flag',
  /sessions\.set\(event\.sender\.id, \{[\s\S]{0,200}mustChangePassword/.test(mainSrc),
  'auth:login must persist mustChangePassword in the session');
check('main process blocks IPC until the password is changed',
  /s\.mustChangePassword === true[\s\S]{0,160}allowMustChangePassword/.test(mainSrc),
  'authGuard must gate handlers while a password change is pending');
check('main page redirects a pending password change',
  /if \(user\.mustChangePassword\)[\s\S]{0,120}login\.html/.test(read('src/js/app.js')),
  'main.html must not render for a pending password change');
check('admin cannot reset their own password from the user list',
  /settings:resetPassword[\s\S]{0,700}Use Change Password to update your own password/.test(mainSrc),
  'self reset must point at the Change Password form');

// ---------------------------------------------------------------------------
// 7. MSC columns use the live balance, not the static registration value
// ---------------------------------------------------------------------------
console.log('\n[MSC reporting]');
const reportsSrc = read('src/js/reports.js');
const dashboardSrc = read('src/js/dashboard.js');
check('member-list reports show the live MSC balance',
  /key:\s*'computed_balance',\s*label:\s*'MSC'/.test(reportsSrc) && !/key:\s*'msc',\s*label:\s*'MSC'/.test(reportsSrc),
  'the MSC column must read computed_balance');
check('dashboard member records show the live MSC balance',
  /member\.computed_balance/.test(dashboardSrc) && !/member\.msc/.test(dashboardSrc),
  'the dashboard MSC column and CSV must read computed_balance');
check('filtered member list returns computed_balance',
  /members:filtered-list[\s\S]{0,2500}computed_balance/.test(mainSrc),
  'members:filtered-list must return the balance');
const statusReportSql = ['Active', 'Inactive', 'Deceased'].every(s =>
  mainSrc.includes(`SELECT m.*, \${MEMBER_MSC_AGGREGATE_BALANCE_SQL} as computed_balance FROM members m \${MEMBER_MSC_AGGREGATE_JOINS_SQL} WHERE m.member_status='${s}'`));
check('active/inactive/deceased reports return computed_balance', statusReportSql,
  'status member reports must return the balance');
check('status reports pre-aggregate MSC balances instead of per-row subqueries',
  /MEMBER_MSC_AGGREGATE_JOINS_SQL[\s\S]{0,900}GROUP BY rd\.MemberId[\s\S]{0,900}GROUP BY dd\.MemberId/.test(mainSrc),
  'the full member reports must join grouped deposits/deductions for speed');

// ---------------------------------------------------------------------------
// 8. settings.js avatar state machine (cancel must not drop the saved photo)
// ---------------------------------------------------------------------------
console.log('\n[avatar state machine]');
function makeEl(init) {
  return Object.assign({
    src: '', value: '', textContent: '', disabled: false,
    style: { display: '', setProperty() {} },
    classList: { add() {}, remove() {} },
    querySelector() { return null; }, appendChild() {}, click() {}
  }, init || {});
}
const elements = {};
const settingsSrc = read('src/js/settings.js')
  + '\nglobalThis.__peek = () => ({ photo: userDrawerPhotoBase64, saved: userDrawerSavedPhoto });'
  + '\nglobalThis.__set = (p, s) => { userDrawerPhotoBase64 = p; userDrawerSavedPhoto = s; };';
const sbox = {
  console,
  document: { getElementById: (id) => (elements[id] || (elements[id] = makeEl())), addEventListener() {}, createElement: () => makeEl(), querySelector: () => null },
  window: {}, sessionStorage: { getItem: () => null, setItem() {} },
  showToast() {}, escapeHtml: (s) => String(s == null ? '' : s), setTimeout: (f) => f && f(), clearTimeout() {},
  getCurrentUser: () => ({ role: 'Admin', id: 1 })
};
vm.createContext(sbox);
vm.runInContext(settingsSrc, sbox);

const OLD = 'data:image/png;base64,OLD';
const NEW = 'data:image/png;base64,NEW';
sbox.__set(NEW, OLD);
sbox.cancelAvatarEdit();
check('cancel keeps the existing (committed) photo', sbox.__peek().photo === OLD, sbox.__peek());
sbox.__set(NEW, OLD);
sbox.document.getElementById('userAvatarEditorImg').src = NEW;
sbox.applyAvatarEdit();
check('apply promotes the pending photo', sbox.__peek().saved === NEW, sbox.__peek());
sbox.__set(OLD, OLD);
sbox.removeUserPhoto();
check('remove clears the photo', sbox.__peek().photo === null && sbox.__peek().saved === null, sbox.__peek());

console.log(`\n${failures === 0 ? '=== ALL PASS ===' : '=== ' + failures + ' FAILURE(S) ==='}`);
process.exit(failures ? 1 : 0);
