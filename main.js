require('dotenv').config();

// Load the database configuration chain before requiring ./src/js/database and
// ./src/js/auto-postgres, since auto-postgres reads DB_PORT/PG_BIN_DIR/PG_DATA_DIR
// at module load time. See src/js/db-config.js for the precedence rules.
const { loadDbConfig, hasUsableDbConfig, saveDbConfig, deleteUserConfig } = require('./src/js/db-config');
loadDbConfig(__dirname);

const { app, BrowserWindow, ipcMain, safeStorage, shell, dialog } = require('electron');
const path = require('path');
const db = require('./src/js/database');
const bcrypt = require('bcryptjs');
const { autoUpdater } = require('electron-updater');
const { ensurePostgresRunning, cleanupPostgres } = require('./src/js/auto-postgres');
const BusinessRules = require('./src/js/business-rules');
const { runMigrations } = require('./src/js/pg-migrations');
const { bootstrapSyncInstallation } = require('./src/js/sync-installation-bootstrap');
const { createSyncTransportService } = require('./src/js/sync-service');
const SyncWrite = require('./src/js/sync-write');
const SyncDelete = require('./src/js/sync-delete');
const syncNumbering = require('./src/js/sync-numbering');
const InstallationMode = require('./src/js/installation-mode');

let syncTransportService = null;

// Earliest possible breadcrumb: proves which build actually started (and that
// Electron reached our code at all). Written before app.whenReady(), so even a
// process that never becomes ready leaves a trace. Uses a best-effort direct
// write because the mainLog() helper is defined further below.
try {
  const fs0 = require('fs');
  const p0 = require('path');
  let u0 = null;
  try { u0 = app.getPath('userData'); } catch (_) {}
  const line0 = `[${new Date().toISOString()}] [BOOT] process start version=${app.getVersion()} packaged=${app.isPackaged} argv=${JSON.stringify(process.argv.slice(1))}\n`;
  if (u0) { try { fs0.appendFileSync(p0.join(u0, 'main-startup.log'), line0); } catch (_) {} }
  try {
    const d0 = p0.join(process.env.LOCALAPPDATA || '', 'GoldenHope');
    try { fs0.mkdirSync(d0, { recursive: true }); } catch (_) {}
    if (process.env.LOCALAPPDATA) { try { fs0.appendFileSync(p0.join(d0, 'main-startup.log'), line0); } catch (_) {} }
  } catch (_) {}
} catch (_) {}

// Local-date formatting helpers (timezone-safe). Using toISOString() converts
// to UTC; in the Philippine timezone (+08:00) local midnight becomes the
// *previous* day in UTC so dates silently drift between midnight and 08:00 PHT.
// These use local calendar components to avoid that bug.
function fmtLocal(d) {
  if (!d) d = new Date();
  if (typeof d === 'string') d = new Date(d);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function fmtLocalMonth(d) {
  if (!d) d = new Date();
  if (typeof d === 'string') d = new Date(d);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}

// Branch-aware numbering is available once the sync schema is installed and a
// complete branch profile exists. Returning null keeps the legacy numbering
// path for databases without sync.
async function getSyncNumberingProfile(conn) {
  const [rows] = await conn.execute(
    `SELECT "SettingKey","SettingValue" FROM app_settings
      WHERE "SettingKey" IN ('sync.schema.enabled',
                             'sync.installation.branch_id',
                             'sync.installation.branch_code')`
  );
  const settings = {};
  for (const row of rows) settings[row.SettingKey] = row.SettingValue;
  if (String(settings['sync.schema.enabled'] || '').toLowerCase() !== 'true') return null;
  const branchId = Number(settings['sync.installation.branch_id']);
  const branchCode = String(settings['sync.installation.branch_code'] || '').trim().toUpperCase();
  if (!Number.isInteger(branchId) || branchId < 1) return null;
  if (!/^[A-Z0-9]{1,10}$/.test(branchCode)) return null;
  return { branchId, branchCode };
}

// ===== MAIN-PROCESS FILE LOG =====
// Renderer errors already go to renderer-errors.log via IPC, but main-process
// console output is invisible in packaged builds. Every startup milestone and
// every window/navigation/renderer failure below is mirrored to
// %APPDATA%\goldenhope-app\main-startup.log (userData dir derived from the
// package.json app name) so a windowless/white-screen failure
// on another machine is diagnosable from the log alone.
function mainLog(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  try { console.error(line); } catch (_) {}
  try {
    const fs = require('fs');
    const p = path.join(app.getPath('userData'), 'main-startup.log');
    fs.appendFileSync(p, line + '\n');
  } catch (_) { /* userData unavailable (not ready) or unwritable; console only */ }
  // Mirror to the config folder users already know (%LOCALAPPDATA%\GoldenHope),
  // so support never has to explain the Roaming userData path.
  try {
    const fs = require('fs');
    const dir = path.join(process.env.LOCALAPPDATA || '', 'GoldenHope');
    if (dir) {
      try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
      fs.appendFileSync(path.join(dir, 'main-startup.log'), line + '\n');
    }
  } catch (_) {}
}

function mainLogErrorForDialog(msg) {
  mainLog(msg);
  try {
    const { dialog } = require('electron');
    const wins = (typeof BrowserWindow !== 'undefined') ? BrowserWindow.getAllWindows() : [];
    const visible = wins.find(w => { try { return w.isVisible(); } catch (_) { return false; } });
    if (visible) {
      dialog.showMessageBox(visible, {
        type: 'error',
        title: 'GoldenHope startup problem',
        message: 'GoldenHope hit a problem during startup.',
        detail: msg + '\n\nDetails were saved to main-startup.log in %APPDATA%\\goldenhope-app.'
      }).catch(() => {});
    }
  } catch (_) {}
}

autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = true;
autoUpdater.allowPrerelease = false;
// Only log updater internals during development.
if (!app.isPackaged) autoUpdater.logger = console;

// How often to re-check for updates (ms). First check happens shortly after the
// window loads (see did-finish-load below).
const UPDATER_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000; // every 4 hours

// Single-instance lock: prevent multiple app instances from running at once
// (they could otherwise contend over the same schema migrations and IPC).
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  // Never fail silently: tell the user another GoldenHope window exists instead
  // of just quitting with a blank/double launch.
  try {
    const fs0b = require('fs');
    const line0b = `[${new Date().toISOString()}] [second-instance] GoldenHope is already running; the new instance was closed. The existing window has been focused.\n`;
    try { fs0b.appendFileSync(path.join(app.getPath('userData'), 'renderer-errors.log'), line0b); } catch (_) {}
    try {
      const d0b = path.join(process.env.LOCALAPPDATA || '', 'GoldenHope');
      try { fs0b.mkdirSync(d0b, { recursive: true }); } catch (_) {}
      if (process.env.LOCALAPPDATA) { try { fs0b.appendFileSync(path.join(d0b, 'renderer-errors.log'), line0b); } catch (_) {} }
    } catch (_) {}
  } catch (_) {}
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
  app.whenReady().then(() => {
    const { dialog } = require('electron');
    let ver0b = '';
    try { ver0b = app.getVersion(); } catch (_) {}
    dialog.showMessageBox({
      type: 'info',
      title: 'GoldenHope already running',
      message: 'GoldenHope is already open.',
      detail: 'Use the window that is already open. If it does not appear, close it from the taskbar and relaunch.' + (ver0b ? ' (This launcher is v' + ver0b + '.)' : '')
    }).then(() => app.quit()).catch(() => app.quit());
  });
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

// Tracks the updater lifecycle so the renderer can render the correct banner/
// status even if it subscribed after an event fired (e.g. page navigation).
let updaterState = {
  status: 'idle',
  appVersion: app.getVersion(),
  availableVersion: null,
  percent: 0,
  error: null
};

// Returns the configured update feed, or null when publishing is not actually
// configured. The GitHub owner/repo in package.json is a placeholder until the
// real repository is wired up; the app must never phone home to a fake host,
// so any placeholder-looking owner/repo disables the updater entirely.
function getUpdateFeedConfig() {
  try {
    const pkg = require('./package.json');
    const pub = (pkg.build && pkg.build.publish) || null;
    if (!pub) return null;
    if (pub.provider === 'github') {
      const owner = (pub.owner || '').trim();
      const repo = (pub.repo || '').trim();
      if (!owner || !repo) return null;
      if (/(YOUR|CHANGE|REPLACE|TODO|PLACEHOLDER)/i.test(owner + ' ' + repo)) return null;
      return { provider: 'github', owner, repo };
    }
    if (pub.provider === 'generic') {
      const url = (pub.url || '').trim();
      if (!url || url.includes('your-update-server.com')) return null;
      return { provider: 'generic', url };
    }
    return null;
  } catch (e) {
    return null;
  }
}

function isUpdateServerConfigured() {
  return getUpdateFeedConfig() !== null;
}

// Push the current updater state to the renderer. Safe to call anytime; no-ops
// when the window is gone.
function broadcastUpdateStatus() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('update:status', updaterState);
  }
}

function safeCheckForUpdates() {
  // Never check for updates from an unpackaged dev build.
  if (!app.isPackaged) return;
  if (!isUpdateServerConfigured()) return;
  autoUpdater.checkForUpdates().catch((err) => {
    // Silent fail: log but don't update UI state for network errors
    const msg = err && err.message ? err.message : String(err);
    if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EAI_AGAIN|socket hang up|network|timeout|unreachable/i.test(msg)) {
      console.log('[UPDATE] Check skipped (offline or network error):', msg);
      return;
    }
    // Non-network errors: surface to UI
    updaterState = {
      ...updaterState,
      status: 'error',
      error: msg
    };
    broadcastUpdateStatus();
    console.error('[UPDATE] check failed:', msg);
  });
}

// Turn a raw pg_dump/pg_restore/psql stderr into a user-actionable message when
// the client major version does not match the server major version.
function friendlyPgVersionError(detail) {
  const d = detail || '';
  if (/server version/i.test(d) && /(not supported|mismatch|newer than|older than|incompatible)/i.test(d)) {
    return 'Database operation failed: the installed PostgreSQL client tools (pg_dump/pg_restore/psql) are a different major version than the server. ' +
      'Install the matching client tools (same major version as the server) and set PG_BIN_DIR to their bin folder, or remove PG_BIN_DIR to let the app auto-detect the correct version.';
  }
  return d;
}

function findPgBinary(name) {
  const fs = require('fs');
  const { execFileSync } = require('child_process');
  // Candidate directories in priority order. We intentionally do NOT short-circuit
  // on PG_BIN_DIR: that pin can point at an older major version than the running
  // server (e.g. pg_dump 16 vs PostgreSQL 17), which fails with a version mismatch.
  // Instead we collect every candidate and pick the NEWEST client major version
  // available (see below).
  const candidateDirs = [];
  if (process.env.PG_BIN_DIR) candidateDirs.push(process.env.PG_BIN_DIR);
  candidateDirs.push(
    'C:\\gh-postgres\\pgsql\\bin',
    'C:\\Program Files\\PostgreSQL\\17\\bin',
    'C:\\Program Files\\PostgreSQL\\16\\bin',
    'C:\\Program Files\\PostgreSQL\\15\\bin',
    'C:\\Program Files (x86)\\PostgreSQL\\17\\bin',
    'C:\\Program Files (x86)\\PostgreSQL\\16\\bin',
    'C:\\Program Files (x86)\\PostgreSQL\\15\\bin',
    'C:\\PostgreSQL\\17\\bin',
    'C:\\PostgreSQL\\16\\bin',
    'C:\\PostgreSQL\\15\\bin'
  );
  // Enumerate any PostgreSQL version installed under the default Program Files
  // locations so pg_dump/pg_restore/psql are found regardless of major version.
  for (const base of ['C:\\Program Files\\PostgreSQL', 'C:\\Program Files (x86)\\PostgreSQL', 'C:\\PostgreSQL']) {
    try {
      if (fs.existsSync(base)) {
        for (const sub of fs.readdirSync(base)) {
          const bin = path.join(base, sub, 'bin');
          if (fs.existsSync(path.join(bin, `${name}.exe`))) candidateDirs.push(bin);
        }
      }
    } catch (_) { /* ignore unreadable dirs */ }
  }
  // Deduplicate and collect the binaries that actually exist, capturing each
  // one's major version from `<name> --version`.
  const seen = new Set();
  const candidates = [];
  for (const dir of candidateDirs) {
    if (!dir) continue;
    const full = path.join(dir, `${name}.exe`);
    if (seen.has(full)) continue;
    try { if (!fs.existsSync(full)) continue; } catch (_) { continue; }
    seen.add(full);
    let major = null;
    try {
      const out = execFileSync(full, ['--version'], { timeout: 10000, windowsHide: true }).toString();
      const m = out.match(/(\d+)\.(\d+)/);
      if (m) major = parseInt(m[1], 10);
    } catch (_) { /* binary present but --version failed; rank it last */ }
    candidates.push({ full, major });
  }
  if (candidates.length === 0) return null;
  // Prefer the newest PostgreSQL client major version. A newer pg_dump/pg_restore
  // can target an older server, but an older client CANNOT target a newer server
  // (the reported "server version mismatch"), so choosing the highest available
  // major is the safe universal rule and fixes the 16-client vs 17-server case.
  candidates.sort((a, b) => (b.major == null ? -1 : a.major == null ? 1 : b.major - a.major));
  const best = candidates[0];
  if (best.major != null) {
    console.log(`[PG] using ${name} v${best.major} at ${best.full}`);
  }
  return best.full;
}

// The sync delete gate returns an operator-facing refusal, not a SQL failure.
function syncDeleteFailure(error) {
  if (!error || error.name !== 'SyncDeleteBlockedError') return null;
  return {
    success: false,
    error: error.message,
    code: error.code,
    details: error.details || null,
  };
}

function maskSqlError(error) {
  if (!error) return 'An unexpected error occurred';
  // Under PostgreSQL, database.js maps PG error codes to MySQL-style codes on
  // `error.code` and copies the real message into `error.sqlMessage`. The
  // classifier below must inspect BOTH so real failures are not silently
  // reported as a vague "unexpected error".
  const code = error.code || '';
  const msg = error.sqlMessage || error.message || '';
  const sqlPatterns = [
    'ER_PARSE_ERROR', 'ER_DUP_ENTRY', 'ER_NO_REFERENCED_ROW_2', 'ER_NO_SUCH_TABLE',
    'ER_BAD_FIELD_ERROR', 'ER_ACCESS_DENIED_ERROR', 'ER_LOCK_DEADLOCK',
    'ER_ROW_IS_REFERENCED_2', 'ER_ROW_IS_REFERENCED_',
    'ER_TRUNCATED_WRONG_VALUE', 'ER_DATA_TOO_LONG', 'ER_UNKNOWN_COLUMN',
    'ER_CANT_OPEN_FILE', 'ER_TABLE_EXISTS_ERROR',
  ];
  const haystack = `${code} ${msg}`;
  for (const pat of sqlPatterns) {
    if (haystack.includes(pat)) return 'A database error occurred. Please try again or contact support.';
  }
  // Unrecognized error: log the real cause and surface it so it can be diagnosed.
  console.error('[SQL ERROR]', code, msg);
  return msg ? `Save failed: ${msg}` : 'An unexpected error occurred. Please try again or contact support.';
}

let mainWindow;

// Startup splash: shown immediately while PostgreSQL auto-start and migrations
// run, so the app never sits windowless wondering whether it launched.
let splashWindow = null;
function showSplash() {
  try {
    if (splashWindow && !splashWindow.isDestroyed()) return;
    splashWindow = new BrowserWindow({
      width: 380,
      height: 170,
      resizable: false,
      minimizable: false,
      maximizable: false,
      frame: true,
      center: true,
      backgroundColor: '#0F172A',
      title: 'GoldenHope',
      icon: path.join(__dirname, 'assets', 'logo.png'),
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
    });
    splashWindow.setMenu(null);
    let ver = '';
    try { ver = app.getVersion(); } catch (_) {}
    splashWindow.loadURL('data:text/html,<html><body style="margin:0;background:%230F172A;color:%23fff;font-family:Segoe UI,sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh"><div style="font-size:20px;font-weight:800;letter-spacing:2px">GOLDENHOPE' + (ver ? ' v' + ver : '') + '</div><div style="margin-top:10px;font-size:13px;color:%2394A3B8">Starting, please wait&hellip;</div></body></html>');
    splashWindow.on('closed', () => { splashWindow = null; });
  } catch (e) {
    mainLog('[SPLASH] show failed: ' + (e && e.message ? e.message : String(e)));
  }
}
function closeSplash() {
  try {
    if (splashWindow && !splashWindow.isDestroyed()) splashWindow.close();
  } catch (_) {}
  splashWindow = null;
}

autoUpdater.on('checking-for-update', () => {
  updaterState = { ...updaterState, status: 'checking', error: null };
  mainWindow?.webContents.send('update:checking');
  broadcastUpdateStatus();
});
autoUpdater.on('update-available', (info) => {
  updaterState = { ...updaterState, status: 'available', availableVersion: info && info.version, error: null, percent: 0 };
  mainWindow?.webContents.send('update:available', info);
  broadcastUpdateStatus();
});
autoUpdater.on('update-not-available', (info) => {
  updaterState = { ...updaterState, status: 'not-available', availableVersion: info && info.version, error: null, percent: 0 };
  mainWindow?.webContents.send('update:not-available', info);
  broadcastUpdateStatus();
});
autoUpdater.on('download-progress', (progress) => {
  const pct = progress && progress.percent != null ? Math.round(progress.percent) : 0;
  updaterState = { ...updaterState, status: 'downloading', percent: pct, error: null };
  mainWindow?.webContents.send('update:downloading', progress);
  broadcastUpdateStatus();
});
autoUpdater.on('update-downloaded', (info) => {
  updaterState = { ...updaterState, status: 'downloaded', availableVersion: info && info.version, percent: 100, error: null };
  mainWindow?.webContents.send('update:downloaded', info);
  broadcastUpdateStatus();
});
autoUpdater.on('error', (err) => {
  const msg = err && err.message ? err.message : String(err);
  // Ignore network/connectivity errors - these are expected offline
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EAI_AGAIN|socket hang up|network|timeout|unreachable/i.test(msg)) {
    console.log('[UPDATE] Network error (offline):', msg);
    return;
  }
  // Real errors (corrupt download, etc.) still surface
  updaterState = {
    ...updaterState,
    status: 'error',
    error: msg
  };
  mainWindow?.webContents.send('update:error', updaterState.error);
  broadcastUpdateStatus();
});

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1200,
    minHeight: 700,
    backgroundColor: '#0F172A',
    title: 'GoldenHope Member Management System',
    icon: path.join(__dirname, 'assets', 'logo.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Content Security Policy - restrictive but allows app functionality
      // script-src: allow 'self' (local files) and 'unsafe-inline' for inline event handlers
      // style-src: allow 'self' and 'unsafe-inline' for dynamic styles
      // img-src: allow data: for base64 images, blob: for generated images
      // font-src: allow data: for base64 fonts
      // connect-src: allow 'self' for IPC (though IPC doesn't use network)
      csp: "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'src', 'pages', 'login.html')).catch(err => {
    mainLog('[NAV] Failed to load login page: ' + (err && err.message ? err.message : String(err)));
  });

  mainWindow.webContents.on('will-navigate', (e, url) => {
    // Allow navigation between the app's own pages (login <-> main), block everything else
    const allowed = url.startsWith('file://') &&
      (url.includes('/src/pages/login.html') || url.includes('/src/pages/main.html'));
    mainLog('[NAV] will-navigate url=' + url + ' allowed=' + allowed);
    if (!allowed) e.preventDefault();
  });
  // TEMP-DIAG (remove before final release): log every committed navigation so a
  // white screen can be attributed to "never navigated" vs "navigated but blank".
  mainWindow.webContents.on('did-navigate', (e, url) => {
    mainLog('[NAV] did-navigate url=' + url);
  });
  mainWindow.webContents.on('did-fail-load', (e, code, desc, url, isMainFrame) => {
    mainLog('[NAV] did-fail-load code=' + code + ' desc=' + desc + ' url=' + url + ' mainFrame=' + isMainFrame);
    if (isMainFrame) {
      mainLogErrorForDialog('A page failed to load (' + desc + '). URL: ' + url);
    }
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    // Allow the app's own blank print/preview windows (window.open('', '_blank')),
    // keep them isolated, and deny everything else (external URLs, remote content).
    if (url === 'about:blank' || url === '') {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            javascript: true,
            webSecurity: true
          }
        }
      };
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.once('did-finish-load', () => {
    closeSplash();
    setTimeout(safeCheckForUpdates, 5000);
    setInterval(safeCheckForUpdates, UPDATER_CHECK_INTERVAL_MS);
  });

  mainWindow.webContents.on('render-process-gone', (event, details) => {
    mainLog('[DIAG] render-process-gone reason=' + details.reason + ' exitCode=' + details.exitCode);
    mainLogErrorForDialog('The app window stopped unexpectedly (reason: ' + details.reason + ').');
  });
  mainWindow.webContents.on('unresponsive', () => {
    mainLog('[DIAG] renderer unresponsive');
  });
  // TEMP-DIAG (remove before final release): Ctrl+Shift+I opens DevTools in the
  // packaged app so a white screen can be inspected on the affected machine.
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.control && input.shift && (input.key || '').toLowerCase() === 'i') {
      try { mainWindow.webContents.openDevTools({ mode: 'detach' }); } catch (_) {}
    }
  });
  const mainWinId = mainWindow.webContents.id;
  mainWindow.on('closed', () => {
    sessions.delete(mainWinId);
    console.error('[DIAG] mainWindow closed');
  });
}

// Everything after the database configuration is resolved. Split out of
// app.whenReady() so the first-run setup dialog and the normal boot path run
// byte-identical startup logic.
//
// Single-shot: this registers IPC handlers, and ipcMain.handle() throws if a
// channel is registered twice. The setup page can invoke dbsetup:continue more
// than once, so without this guard a second call would crash startup.
let startupRan = false;
async function continueStartup() {
  if (startupRan) return;
  startupRan = true;

  // Ensure the database exists before creating pool
  try {
    await db.ensureDatabase();
    mainLog('[BOOT] ensureDatabase done');
  } catch (dbErr) {
    mainLog('[BOOT] ensureDatabase failed: ' + (dbErr && dbErr.message ? dbErr.message : String(dbErr)));
    console.error('Failed to ensure database exists:', dbErr.message);
  }

  // Acquire migration lock to prevent race conditions on multi-instance
  const migrationLockName = 'goldenhope_migration_lock';
  let lockReleased = false;
  try {
    const pool = db.getPool();
    const [lockResult] = await pool.execute("SELECT pg_try_advisory_lock(hashtext('goldenhope_migration_lock')) AS acquired");
    if (lockResult[0].acquired !== true) {
      console.warn('Could not acquire migration lock, proceeding anyway...');
    }
  } catch (lockErr) {
    console.warn('Migration lock acquisition failed:', lockErr.message);
  }

  const releaseLock = async () => {
    if (lockReleased) return;
    lockReleased = true;
    try {
      const pool = db.getPool();
      await pool.execute("SELECT pg_advisory_unlock(hashtext('goldenhope_migration_lock'))");
    } catch (_) { /* ignore */ }
  };

  // Register address/PSGC IPC handlers (must happen before window creation)
  registerAddressIPCHandlers();
  registerPsgcIPCHandlers();
  // Login-screen recovery: lets Diagnose reset a wrong stored password back
  // to the first-run setup. Safe post-login too: the handler itself refuses
  // while any session is authenticated.
  registerDbResetHandler();

  try {
    const pool = db.getPool();
    await runMigrations(pool);
    mainLog('[BOOT] migrations done; creating window');
    console.log('PostgreSQL schema and migrations applied.');
  } catch (migrationErr) {
    mainLog('[BOOT] migrations failed: ' + (migrationErr && migrationErr.message ? migrationErr.message : String(migrationErr)) + '; creating window anyway');
    console.error('Migration block failed:', migrationErr.message);
    await releaseLock();
    createWindow();
    return;
  }

  await releaseLock();

  // Sync installation identity. This only loads an existing protected identity,
  // or creates one when the profile was explicitly provisioned; it never
  // enables business sync and never blocks startup.
  try {
    const syncBootstrap = await bootstrapSyncInstallation({
      pool: db.getPool(),
      userDataPath: app.getPath('userData'),
      safeStorage,
      passphrase: process.env.GOLDENHOPE_SYNC_PASSPHRASE || undefined,
    });
    if (syncBootstrap.ok) {
      const identity = syncBootstrap.identity;
      mainLog(
        `[BOOT] sync installation ${syncBootstrap.status} (${identity.role}/${identity.branchCode}/${identity.deviceId}); `
        + `business sync ${syncBootstrap.businessSyncEnabled ? 'enabled' : 'disabled'}`
      );
    } else {
      mainLog(`[BOOT] sync installation inactive (${syncBootstrap.status}): ${syncBootstrap.reason}`);
    }
  } catch (syncBootstrapErr) {
    mainLog('[BOOT] sync installation bootstrap failed: '
      + (syncBootstrapErr && syncBootstrapErr.message ? syncBootstrapErr.message : String(syncBootstrapErr)));
  }

  // Automatic folder transport. This only starts when sync.enabled is true; the
  // service itself reads the stored flag and stays DISABLED otherwise. Creation
  // is attempted again on demand from the Admin IPC handlers so a transient
  // startup failure does not leave the settings tab permanently unavailable.
  const transportService = createSyncTransport();
  if (transportService) {
    transportService.start().catch((error) => {
      mainLog(`[SYNC-TRANSPORT] start failed: ${error.message}`);
    });
  }

  mainLog('[BOOT] creating window');
  createWindow();

  // Cross-device sync poller
  startSyncPolling();

  // Auto-run checks on startup
  setTimeout(checkMemberRenewals, 3000);
  setTimeout(checkBirthdays, 5000);
  setTimeout(checkBenefitEligibility, 7000);
  setTimeout(checkPaymentMilestones, 9000);
  setTimeout(checkOverdueRemittances, 11000);

  // Periodic checks every 6 hours
  setInterval(checkMemberRenewals, 6 * 60 * 60 * 1000);
  setInterval(checkBirthdays, 6 * 60 * 60 * 1000);
  setInterval(checkBenefitEligibility, 6 * 60 * 60 * 1000);
  setInterval(checkPaymentMilestones, 6 * 60 * 60 * 1000);
  setInterval(checkOverdueRemittances, 6 * 60 * 60 * 1000);
}

app.whenReady().then(async () => {
  if (!gotTheLock) return;
  mainLog('[BOOT] single-instance lock acquired; app ready, showing splash');
  showSplash();

  // Auto-start PostgreSQL if not already running. This only needs the port and
  // the PostgreSQL directories, never the password, so it runs before the
  // first-run configuration gate below.
  try {
    await ensurePostgresRunning();
    mainLog('[BOOT] postgres check done');
  } catch (pgErr) {
    mainLog('[BOOT] postgres check failed: ' + (pgErr && pgErr.message ? pgErr.message : String(pgErr)));
    console.error('Failed to auto-start PostgreSQL:', pgErr.message);
  }

  // First-run gate: the database password is never shipped in the installer, so
  // a machine that has not been configured yet is sent to the setup dialog
  // before anything touches the database. Existing installations already have
  // a password in %LOCALAPPDATA%\GoldenHope\db-config.json and never see it.
  if (!hasUsableDbConfig()) {
    mainLog('[BOOT] no usable db config; opening first-run setup');
    console.log('[SETUP] No usable database configuration found; starting first-run setup.');
    registerDbSetupIPCHandlers();
    createDbSetupWindow();
    return;
  }

  mainLog('[BOOT] db config ok; continuing startup');
  await continueStartup();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length !== 0) return;
  // If first-run setup was dismissed without saving, reopen setup rather than
  // dropping the user on a login screen that cannot reach the database.
  if (!hasUsableDbConfig()) {
    registerDbSetupIPCHandlers();
    createDbSetupWindow();
    return;
  }
  createWindow();
});

app.on('before-quit', () => {
  console.error('[DIAG] before-quit fired');
  try {
    if (syncTransportService) {
      syncTransportService.stop().catch(() => { /* shutdown is best effort */ });
    }
  } catch (_) { /* never block quit on transport */ }
  cleanupPostgres();
});

process.on('exit', (code) => {
  console.error('[DIAG] process exit code=' + code);
});
process.on('uncaughtException', (err) => {
  const msg = 'uncaughtException: ' + (err && err.stack ? err.stack : err);
  try { mainLog('[DIAG] ' + msg); } catch (_) {}
  console.error('[DIAG] ' + msg);
  try {
    const { dialog } = require('electron');
    dialog.showMessageBoxSync({
      type: 'error',
      title: 'GoldenHope startup problem',
      message: 'GoldenHope encountered an unexpected error and has to close.',
      detail: String((err && err.message) || err) + '\n\nDetails were saved to main-startup.log in %APPDATA%\\goldenhope-app.'
    });
  } catch (_) {}
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  const msg = 'unhandledRejection: ' + (reason && reason.stack ? reason.stack : reason);
  try { mainLog('[DIAG] ' + msg); } catch (_) {}
  console.error('[DIAG] ' + msg);
});

// ===== FIRST-RUN DATABASE SETUP =====
// The database password is deliberately NOT shipped in the installer. On a
// machine that has never been configured, startup stops here and asks for the
// connection details instead of falling back to a built-in credential.
//
// Security properties:
//  - Runs only while no usable configuration exists (main.js whenReady gate).
//  - A one-way latch (dbSetupLatch) disables every handler once a config has
//    been saved, so a compromised renderer can never repoint an already
//    configured install at a server it controls.
//  - "Test connection" opens a throwaway pool that is always closed, and never
//    creates or modifies anything.
//  - The saved file lives in %LOCALAPPDATA%, readable only by that Windows user.
let dbSetupLatch = false;
let dbSetupWindow = null;
let dbSetupHandlersRegistered = false;

function dbSetupDefaults() {
  return {
    host: process.env.DB_HOST || '127.0.0.1',
    port: process.env.DB_PORT || '5433',
    database: process.env.DB_NAME || 'goldenhope_db',
    user: process.env.DB_USER || 'goldenhope',
    pgBinDir: process.env.PG_BIN_DIR || 'C:\\Program Files\\PostgreSQL\\17\\bin',
    pgDataDir: process.env.PG_DATA_DIR || 'C:\\Program Files\\PostgreSQL\\17\\data'
  };
}

// Normalises and bounds-checks what the setup page sent. Anything unexpected
// becomes an error rather than being passed to the driver.
function validateDbSetupInput(raw) {
  const cfg = raw || {};
  const str = (v) => (v === undefined || v === null ? '' : String(v).trim());
  const out = {};

  out.host = str(cfg.host) || '127.0.0.1';
  if (out.host.length > 255) return { error: 'Host name is too long.' };

  out.port = parseInt(cfg.port, 10);
  if (!Number.isInteger(out.port) || out.port < 1 || out.port > 65535) {
    return { error: 'Port must be a number between 1 and 65535.' };
  }

  out.database = str(cfg.database);
  if (!out.database) return { error: 'Database name is required.' };
  if (out.database.length > 63) return { error: 'Database name is too long.' };
  // Identifiers are used as-is in quoted CREATE DATABASE statements.
  if (!/^[A-Za-z_][A-Za-z0-9_$-]*$/.test(out.database)) {
    return { error: 'Database name may only contain letters, digits, underscores and dashes.' };
  }

  out.user = str(cfg.user);
  if (!out.user) return { error: 'Database username is required.' };
  if (out.user.length > 63) return { error: 'Database username is too long.' };

  out.password = cfg.password === undefined || cfg.password === null ? '' : String(cfg.password);
  if (!out.password) return { error: 'Database password is required.' };
  // Bound the value so it cannot be used to bloat process.env or the saved file.
  if (out.password.length > 512) return { error: 'Database password is too long.' };

  return { value: out };
}

// Opens a read-only connection with the candidate settings: proves the server
// is reachable with these credentials and reports whether the target database
// already exists. Never creates the database and never runs DDL.
async function probeDbConnection(cfg) {
  const { Pool } = require('pg');
  const adminPool = new Pool({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    database: 'postgres',
    max: 1,
    connectionTimeoutMillis: 10000
  });
  let databaseExists = false;
  try {
    const res = await adminPool.query(
      'SELECT 1 FROM pg_database WHERE datname = $1',
      [cfg.database]
    );
    databaseExists = res.rowCount > 0;
  } finally {
    try { await adminPool.end(); } catch (_) { /* never let cleanup mask the real error */ }
  }
  return { databaseExists };
}

// classifyLoginError() is tuned for the login screen and hardcodes port 5433 in
// its "database not ready" message, which would be actively misleading on the
// setup screen where the port is whatever the user just typed. This produces
// messages that reflect the candidate settings.
function classifySetupError(error, cfg) {
  const code = (error && (error.code || error.sqlState)) || '';
  const msg = (error && (error.sqlMessage || error.message)) || '';
  const haystack = `${code} ${msg}`;

  if (/ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ENETUNREACH|EAI_AGAIN|socket hang up|connection refused/i.test(haystack)) {
    return `Cannot reach a PostgreSQL server at ${cfg.host}:${cfg.port}. `
      + 'Check that PostgreSQL is running and that the host and port are correct.';
  }
  if (/ENOTFOUND|getaddrinfo|no such host/i.test(haystack)) {
    return `The host name "${cfg.host}" could not be resolved.`;
  }
  if (/28P01|password authentication failed/i.test(haystack)) {
    return `PostgreSQL rejected the password for user "${cfg.user}".`;
  }
  if (/3D000|database .* does not exist/i.test(haystack)) {
    // Reachable and authenticated, but this database is absent. That is the
    // normal state on a brand new machine, not a failure.
    return `PostgreSQL is reachable, but the maintenance database "postgres" could not be opened. `
      + 'That database must exist for GoldenHope to create its own database.';
  }
  if (/role .* does not exist|28000/i.test(haystack)) {
    return `PostgreSQL rejected the username "${cfg.user}". Create the role first, or use an existing one.`;
  }
  if (/SSL not enabled|ssl/i.test(haystack) && /server does not support/i.test(haystack)) {
    return 'The PostgreSQL server rejected the SSL negotiation. Try a different host or port.';
  }
  // Anything unrecognised is still shown, just masked of SQL details.
  return maskSqlError(error);
}

let dbResetHandlerRegistered = false;
function registerDbResetHandler() {
  // Recovery entry point for the login screen's Diagnose panel: deletes the
  // per-machine config so the next launch falls through to the first-run
  // setup dialog (which re-verifies any new password with a live test
  // connection before saving).
  //
  // Deliberately narrow, unlike the removed `db:resetDefaultLogin` handler:
  // it touches NO credentials and grants NOTHING by itself. It refuses while
  // anyone is authenticated (sessions map non-empty), so it is only usable
  // pre-login, and the setup it leads to cannot save without a working
  // database password.
  if (dbResetHandlerRegistered) return;
  dbResetHandlerRegistered = true;

  ipcMain.handle('dbsetup:reset', async (event) => {
    try {
      if (sessions && sessions.size > 0) {
        return { success: false, error: 'Someone is currently signed in. Sign out on all windows first, then reset.' };
      }
    } catch (_) {}
    const removed = deleteUserConfig();
    if (!removed.success) return removed;
    try { db.resetPool(); } catch (_) { /* pool was never created */ }
    mainLog('[SETUP] database configuration reset from login screen; relaunching into first-run setup');
    try {
      app.relaunch();
      app.quit();
    } catch (e) {
      return { success: false, error: 'Configuration cleared but the app could not restart automatically. Please close and reopen GoldenHope.' };
    }
    return { success: true };
  });
}

function registerDbSetupIPCHandlers() {
  // ipcMain.handle() throws if a channel is registered twice, and this function
  // is reachable from both the startup gate and the macOS activate handler.
  if (dbSetupHandlersRegistered) return;
  dbSetupHandlersRegistered = true;

  registerDbResetHandler();

  ipcMain.handle('dbsetup:defaults', () => ({ success: true, defaults: dbSetupDefaults() }));

  ipcMain.handle('dbsetup:test', async (_event, raw) => {
    if (dbSetupLatch) return { success: false, error: 'This machine is already configured.' };
    const checked = validateDbSetupInput(raw);
    if (checked.error) return { success: false, error: checked.error };
    try {
      const info = await probeDbConnection(checked.value);
      return {
        success: true,
        databaseExists: info.databaseExists,
        message: info.databaseExists
          ? 'Connected. The database "' + checked.value.database + '" already exists.'
          : 'Connected. The database "' + checked.value.database + '" does not exist yet and will be created on first launch.'
      };
    } catch (error) {
      return { success: false, error: classifySetupError(error, checked.value) };
    }
  });

  ipcMain.handle('dbsetup:save', async (_event, raw) => {
    if (dbSetupLatch) return { success: false, error: 'This machine is already configured.' };
    const checked = validateDbSetupInput(raw);
    if (checked.error) return { success: false, error: checked.error };
    // Never trust a previous "Test connection" click: re-verify before saving.
    try {
      await probeDbConnection(checked.value);
    } catch (error) {
      return { success: false, error: 'Could not connect with those settings: ' + classifySetupError(error, checked.value) };
    }
    const saved = saveDbConfig(__dirname, {
      database: {
        host: checked.value.host,
        port: checked.value.port,
        user: checked.value.user,
        password: checked.value.password,
        name: checked.value.database
      }
    });
    if (!saved.success) return { success: false, error: saved.error };

    // Latch before anything else can race in, then discard the cached pool so
    // the next getPool() builds one from the freshly saved configuration.
    dbSetupLatch = true;
    try { db.resetPool(); } catch (_) { /* pool was never created */ }
    return { success: true };
  });

  // Fired by the setup page after a successful save so the main process can
  // tear the window down and continue booting.
  ipcMain.handle('dbsetup:continue', async () => {
    if (!dbSetupLatch) return { success: false, error: 'Save the configuration first.' };
    if (dbSetupWindow && !dbSetupWindow.isDestroyed()) dbSetupWindow.close();
    dbSetupWindow = null;
    // ensurePostgresRunning() already ran at startup against the pre-setup port.
    // Setup may have changed it, so re-check: this is a no-op when the port is
    // already open and only starts a cluster when the new port is not served.
    try {
      await ensurePostgresRunning();
    } catch (pgErr) {
      console.error('Failed to auto-start PostgreSQL after setup:', pgErr.message);
    }
    await continueStartup();
    return { success: true };
  });
}

function createDbSetupWindow() {
  dbSetupWindow = new BrowserWindow({
    width: 520,
    height: 640,
    resizable: false,
    minimizable: false,
    maximizable: false,
    backgroundColor: '#0F172A',
    title: 'GoldenHope - Database Setup',
    icon: path.join(__dirname, 'assets', 'logo.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload-dbsetup.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      csp: "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'"
    }
  });

  dbSetupWindow.webContents.on('will-navigate', (e, url) => {
    // Same allowlist approach as the main window: this page may only ever be
    // itself. Anything else (remote origin, another local page) is refused.
    const allowed = url.startsWith('file://') && url.includes('/src/pages/db-setup.html');
    mainLog('[NAV] setup will-navigate url=' + url + ' allowed=' + allowed);
    if (!allowed) e.preventDefault();
  });
  dbSetupWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  dbSetupWindow.webContents.once('did-finish-load', () => { closeSplash(); });
  dbSetupWindow.webContents.on('did-fail-load', (e, code, desc, url, isMainFrame) => {
    mainLog('[NAV] setup did-fail-load code=' + code + ' desc=' + desc + ' url=' + url + ' mainFrame=' + isMainFrame);
    if (isMainFrame) {
      mainLogErrorForDialog('The database setup page failed to load (' + desc + '). URL: ' + url);
    }
  });
  dbSetupWindow.webContents.on('render-process-gone', (event, details) => {
    mainLog('[DIAG] setup render-process-gone reason=' + details.reason + ' exitCode=' + details.exitCode);
    mainLogErrorForDialog('The setup window stopped unexpectedly (reason: ' + details.reason + ').');
  });
  dbSetupWindow.loadFile(path.join(__dirname, 'src', 'pages', 'db-setup.html')).catch((err) => {
    mainLog('[NAV] Failed to load the database setup page: ' + (err && err.message ? err.message : String(err)));
  });
  dbSetupWindow.on('closed', () => { dbSetupWindow = null; });
}

// ===== AUTH IPC HANDLERS =====

// ===== CROSS-DEVICE SYNC =====
// Every data mutation writes a row into data_change_log (in-transaction).
// Each app instance polls for rows newer than its last-seen id and re-broadcasts
// to its renderer(s) via 'sync:data-changed', so any device connected to the same
// central MySQL DB reflects other devices' changes within the poll interval.

let syncLastSeenId = 0;
let syncPollTimer = null;

async function logDataChange(conn, entityType, entityId, action, userId) {
  try {
    await conn.execute(
      'INSERT INTO data_change_log (EntityType, EntityId, Action, UserId) VALUES (?,?,?,?)',
      [entityType, entityId == null ? null : entityId, action, userId || null]
    );
  } catch (e) {
    console.error('logDataChange error:', e.message);
  }
}

// Section 19: financial/operational audit entries go to audit_logs, keeping the
// Activity Log (activitylogs) strictly limited to login lifecycle events.
async function logAudit(conn, userId, action, description, ipAddress = '', userAgent = '', status = 'Success') {
  try {
    await conn.execute(
      'INSERT INTO audit_logs (AdminUserId, Action, Description, IpAddress, UserAgent, Status) VALUES (?,?,?,?,?,?)',
      [userId || null, action, description, ipAddress || '', userAgent || '', status || 'Success']
    );
  } catch (e) {
    console.error('logAudit error:', e.message);
  }
}

// Broadcasts to every open BrowserWindow (replaces the old single-mainWindow send).
function broadcastDataChanged() {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      try { win.webContents.send('members:data-changed'); } catch (_) { /* ignore */ }
    }
  }
}

async function startSyncPolling() {
  try {
    const pool = db.getPool();
    const [rows] = await pool.execute('SELECT COALESCE(MAX(Id), 0) as maxId FROM data_change_log');
    syncLastSeenId = rows[0]?.maxId || 0;
  } catch (_) { /* ignore */ }
  if (syncPollTimer) clearInterval(syncPollTimer);
  syncPollTimer = setInterval(async () => {
    try {
      const pool = db.getPool();
      const [rows] = await pool.execute(
        'SELECT Id, EntityType, EntityId, Action, UserId FROM data_change_log WHERE Id > ? ORDER BY Id ASC',
        [syncLastSeenId]
      );
      if (rows.length === 0) return;
      syncLastSeenId = rows[rows.length - 1].Id;
      for (const win of BrowserWindow.getAllWindows()) {
        if (win.isDestroyed()) continue;
        try { win.webContents.send('sync:data-changed', rows); } catch (_) { /* ignore */ }
      }
    } catch (e) {
      console.error('sync poll error:', e.message);
    }
  }, BusinessRules.RULES.SYNC_POLL_INTERVAL_MS);
}

// ===== LOGIN BRUTE-FORCE THROTTLE (persistent, database-backed) =====
const MAX_LOGIN_ATTEMPTS = 5;
const LOCKOUT_MS = 5 * 60 * 1000;
const WINDOW_MS = 10 * 60 * 1000;

// Minimum monthly savings contribution (MSC) required for a Regular membership.
const REQUIRED_MSC = BusinessRules.RULES.REQUIRED_MSC;

// Canonical per-member MSC balance used by the Member List, SOA, Member Master
// List, Due for MSC, Reports, and Dashboard. members.msc only stores the MSC
// paid at registration (300 for every member in the current database); it is
// not a live balance. Keep the formula in one place so every member-level MSC
// column shows the same figure.
const MEMBER_MSC_BALANCE_SQL = `(COALESCE((SELECT SUM(rd.MSC + COALESCE(rd.HDA,0))
  FROM remittance_details rd JOIN remittances r ON rd.RemittanceId = r.Id
  WHERE r.Status = 'Completed' AND (rd.MemberId = m.Id OR (rd.MemberId IS NULL AND rd.AFNo = m.af_no))),0)
  - COALESCE((SELECT SUM(dd.Amount) FROM damayan_deductions dd WHERE dd.MemberId = m.Id),0)
  - COALESCE((SELECT SUM(hd.Amount) FROM hda_deductions hd WHERE hd.MemberId = m.Id),0))`;

// Aggregate form of MEMBER_MSC_BALANCE_SQL for reports that return every
// member at once. The correlated form is exact but slow on the full Active
// list because damayan_deductions has no MemberId index, so group once and
// join. Both forms must always produce the same balance.
const MEMBER_MSC_AGGREGATE_JOINS_SQL = `
  LEFT JOIN (
    SELECT rd.MemberId, SUM(rd.MSC + COALESCE(rd.HDA,0)) as total_msc
    FROM remittance_details rd
    JOIN remittances r ON rd.RemittanceId = r.Id
    WHERE r.Status = 'Completed' AND rd.MemberId IS NOT NULL
    GROUP BY rd.MemberId
  ) msc_deposits ON msc_deposits.MemberId = m.Id
  LEFT JOIN (
    SELECT rd.AFNo, SUM(rd.MSC + COALESCE(rd.HDA,0)) as total_msc
    FROM remittance_details rd
    JOIN remittances r ON rd.RemittanceId = r.Id
    WHERE r.Status = 'Completed' AND rd.MemberId IS NULL
    GROUP BY rd.AFNo
  ) msc_deposits_legacy ON msc_deposits_legacy.AFNo = m.af_no
  LEFT JOIN (
    SELECT dd.MemberId, SUM(dd.Amount) as total_ded
    FROM damayan_deductions dd
    GROUP BY dd.MemberId
  ) damayan_ded ON damayan_ded.MemberId = m.Id
  LEFT JOIN (
    SELECT hd.MemberId, SUM(hd.Amount) as total_ded
    FROM hda_deductions hd
    GROUP BY hd.MemberId
  ) hda_ded ON hda_ded.MemberId = m.Id`;
const MEMBER_MSC_AGGREGATE_BALANCE_SQL = `(COALESCE(msc_deposits.total_msc,0) + COALESCE(msc_deposits_legacy.total_msc,0)
  - COALESCE(damayan_ded.total_ded,0) - COALESCE(hda_ded.total_ded,0))`;

// Central Sales Coordinator commission deducted from every qualifying remittance.
// Approved business rule (two-tier): exactly ₱120 for MF = 350 and ₱100 for MF = 250.
// Do not change.
const SALES_COORDINATOR_COMMISSION = BusinessRules.RULES.SALES_COORDINATOR_COMMISSION;
const SALES_COORDINATOR_COMMISSION_ALT = BusinessRules.RULES.SALES_COORDINATOR_COMMISSION_ALT;

function getLoginKey(username) {
  return String(username || '').toLowerCase().trim();
}

async function isLoginLocked(key) {
  try {
    const pool = db.getPool();
    const [rows] = await pool.execute(
      'SELECT locked_until FROM login_attempts WHERE username = ? AND locked_until > NOW()',
      [key]
    );
    return rows.length > 0;
  } catch (e) {
    console.error('isLoginLocked error:', e.message);
    return false; // Fail open for availability
  }
}

async function recordLoginFailure(key) {
  try {
    const pool = db.getPool();
    const now = new Date();
    const windowStart = new Date(now.getTime() - WINDOW_MS);
    
    // First, clean up old expired records
    await pool.execute('DELETE FROM login_attempts WHERE locked_until IS NOT NULL AND locked_until < NOW()');
    
    // Upsert the attempt record. window_start stores the time of this failure
    // (not now - WINDOW_MS); we only use now - WINDOW_MS as the expiry boundary
    // so a failure older than the window resets the count instead of stacking.
    await pool.execute(`
      INSERT INTO login_attempts (username, attempt_count, window_start, last_attempt)
      VALUES (?, 1, ?, ?)
      ON CONFLICT (username) DO UPDATE SET
        attempt_count = CASE WHEN login_attempts.window_start < $4 THEN 1 ELSE login_attempts.attempt_count + 1 END,
        window_start = CASE WHEN login_attempts.window_start < $4 THEN $5 ELSE login_attempts.window_start END,
        last_attempt = $6,
        locked_until = CASE WHEN (login_attempts.attempt_count + 1) >= $7::int THEN now() + ($8::int * INTERVAL '1 second') ELSE login_attempts.locked_until END
    `, [key, now, now, windowStart, now, now, MAX_LOGIN_ATTEMPTS, Math.round(LOCKOUT_MS / 1000)]);
  } catch (e) {
    console.error('recordLoginFailure error:', e.message);
  }
}

async function clearLoginFailures(key) {
  try {
    const pool = db.getPool();
    await pool.execute('DELETE FROM login_attempts WHERE username = ?', [key]);
  } catch (e) {
    console.error('clearLoginFailures error:', e.message);
  }
}

// ===== IPC RATE LIMITER =====
// Simple in-memory rate limiter for IPC handlers (per renderer session)
const ipcRateLimits = new Map(); // key: `${senderId}:${handlerName}` -> { count, windowStart, blockedUntil }

function checkIpcRateLimit(event, handlerName, maxRequests = 60, windowMs = 60000, blockMs = 300000) {
  const senderId = event?.sender?.id || 'unknown';
  const key = `${senderId}:${handlerName}`;
  const now = Date.now();
  const record = ipcRateLimits.get(key);
  
  if (!record) {
    ipcRateLimits.set(key, { count: 1, windowStart: now, blockedUntil: 0 });
    return { allowed: true, remaining: maxRequests - 1 };
  }
  
  if (record.blockedUntil && now < record.blockedUntil) {
    return { allowed: false, remaining: 0, retryAfter: Math.ceil((record.blockedUntil - now) / 1000) };
  }
  
  if (now - record.windowStart > windowMs) {
    record.count = 1;
    record.windowStart = now;
    record.blockedUntil = 0;
    ipcRateLimits.set(key, record);
    return { allowed: true, remaining: maxRequests - 1 };
  }
  
  record.count++;
  if (record.count > maxRequests) {
    record.blockedUntil = now + blockMs;
    ipcRateLimits.set(key, record);
    return { allowed: false, remaining: 0, retryAfter: Math.ceil(blockMs / 1000) };
  }
  
  ipcRateLimits.set(key, record);
  return { allowed: true, remaining: maxRequests - record.count };
}

// Clear the rate-limit record for a successful call (e.g. a successful login
// must not consume the same IPC quota as failed attempts).
function resetIpcRateLimit(event, handlerName) {
  const key = `${event?.sender?.id || 'unknown'}:${handlerName}`;
  ipcRateLimits.delete(key);
}

// ===== AUTH SESSION STORE =====
// Authenticated sessions live in the main process, keyed by webContents id, so a
// renderer cannot forge its own identity. User id/role are derived from here.
const sessions = new Map();

// Guard against a second settings:restore IPC call while the schema is being
// dropped/replayed. Two concurrent restores would fight over the same database
// and could overwrite each other's pre-restore snapshot.
let restoreInProgress = false;

function getSession(event) {
  if (!event || !event.sender) return null;
  return sessions.get(event.sender.id) || null;
}

// Returns { ok:true, session } when the caller has an active session (and role, if
// given). Otherwise { ok:false, error }.
function authGuard(event, roles, options) {
  const s = getSession(event);
  if (!s) return { ok: false, error: 'Not authenticated. Please log in again.' };
  if (s.mustChangePassword === true && !(options && options.allowMustChangePassword)) {
    return { ok: false, error: 'You must change your password before using the application.' };
  }
  if (roles && roles.length > 0 && !roles.includes(s.role)) {
    return { ok: false, error: 'You do not have permission to perform this action.' };
  }
  return { ok: true, session: s };
}

// Returns null when the password satisfies the policy, otherwise an error message.
function validatePassword(pw) {
  if (typeof pw !== 'string') return 'Password must be a string.';
  if (pw.length < 8) return 'Password must be at least 8 characters long.';
  if (pw.length > 128) return 'Password must not exceed 128 characters.';
  if (!/[A-Z]/.test(pw)) return 'Password must contain at least one uppercase letter.';
  if (!/[a-z]/.test(pw)) return 'Password must contain at least one lowercase letter.';
  if (!/[0-9]/.test(pw)) return 'Password must contain at least one number.';
  return null;
}

ipcMain.handle('auth:login', async (event, { username, password }) => {
  // IPC rate limiting (10 requests/minute per session for login)
  const rateLimit = checkIpcRateLimit(event, 'auth:login', 10, 60000);
  if (!rateLimit.allowed) {
    return { success: false, error: `Too many login attempts. Try again in ${rateLimit.retryAfter} seconds.`, rateLimited: true };
  }

  try {
    const pool = db.getPool();
    const key = getLoginKey(username);
    if (await isLoginLocked(key)) {
      return { success: false, error: 'Too many failed attempts. Please try again in a few minutes.', accountLocked: true };
    }
    const [users] = await pool.execute('SELECT * FROM users WHERE Username = ? AND IsActive = 1 AND IsLocked = 0', [username]);
    if (users.length === 0) {
      await recordLoginFailure(key);
      try {
        await pool.execute(
          "INSERT INTO ActivityLogs (AdminUserId, Action, Description, Status) VALUES (NULL, 'Login Failed', ?, 'Failed')",
          [`Login attempt for user '${username}' failed: account not found or inactive.`]
        );
      } catch (_) {}
      return { success: false, error: 'Invalid username or password.' };
    }
    const user = users[0];
    let valid = false;
    try {
      valid = bcrypt.compareSync(password, user.PasswordHash);
    } catch {}
    if (!valid) {
      await recordLoginFailure(key);
      try {
        await pool.execute(
          "INSERT INTO ActivityLogs (AdminUserId, Action, Description, Status) VALUES (NULL, 'Login Failed', ?, 'Failed')",
          [`Login attempt for user '${username}' failed: invalid password.`]
        );
      } catch (_) {}
      return { success: false, error: 'Invalid username or password.' };
    }
    await clearLoginFailures(key);
    resetIpcRateLimit(event, 'auth:login');
    await pool.execute('UPDATE users SET LastLogin = NOW() WHERE Id = ?', [user.Id]);

    // Audit login (server-side, identity derived from DB row, not renderer payload)
    try {
      await pool.execute(
        "INSERT INTO ActivityLogs (AdminUserId, Action, Description, Status) VALUES (?, 'Login', ?, 'Success')",
        [user.Id, `User ${user.Username} logged in successfully.`]
      );
    } catch (_) {}

    // Establish a server-side session keyed by this window's webContents
    sessions.set(event.sender.id, {
      userId: user.Id,
      username: user.Username,
      role: user.Role,
      mustChangePassword: user.MustChangePassword === 1 || user.MustChangePassword === true
    });

    return {
      success: true,
      user: {
        id: user.Id,
        username: user.Username,
        fullName: user.FullName,
        role: user.Role,
        profilePicture: user.ProfilePicture,
        mustChangePassword: user.MustChangePassword === 1 || user.MustChangePassword === true
      }
    };
  } catch (error) {
    return classifyLoginError(error);
  }
});

// Convert a login-time exception into a user-actionable message so the UI never
// has to guess between "wrong password", "database down", and "account locked".
function classifyLoginError(error) {
  const code = (error && (error.code || error.sqlState)) || '';
  const msg = (error && (error.sqlMessage || error.message)) || '';
  const haystack = `${code} ${msg}`;
  // PostgreSQL server / TCP not reachable (service down, wrong port, wrong paths)
  if (/ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ENETUNREACH|EAI_AGAIN|P1001|CONNECTION_TIMED_OUT|socket hang up|connection refused|connect econnrefused/i.test(haystack)) {
    return {
      success: false,
      dbNotReady: true,
      error: 'Cannot connect to the database. PostgreSQL is not reachable on port 5433. Start the PostgreSQL 17 service, then try again.'
    };
  }
  // Access denied / database missing -> credentials or provisioning wrong
  if (code === 'ER_ACCESS_DENIED_ERROR' || code === 'ER_BAD_DB_ERROR' || /28P01|3D000|password authentication failed|role .* does not exist|database .* does not exist/i.test(haystack)) {
    return {
      success: false,
      dbMisconfigured: true,
      error: 'Database connection rejected. Check the database password in %LOCALAPPDATA%\\GoldenHope\\db-config.json matches your PostgreSQL install.'
    };
  }
  // Migration / schema problems surface as a real message so they can be diagnosed
  return { success: false, error: maskSqlError(error) };
}

ipcMain.handle('auth:logout', (event) => {
  if (event && event.sender) sessions.delete(event.sender.id);
  return { success: true };
});

ipcMain.handle('auth:me', (event) => {
  const s = getSession(event);
  if (!s) return { success: false, error: 'Not authenticated' };
  return { success: true, user: { id: s.userId, username: s.username, role: s.role } };
});

// ===== MEMBER IPC HANDLERS =====

// ===== ADDRESS IPC HANDLERS =====
// PSGC reference data (regions/provinces/municipalities/barangays). Not
// sensitive on its own, but these handlers were reachable before login, which
// let anyone who could load the login window enumerate the reference tables and
// use them as a probe for whether the database was up. No role restriction:
// every role needs them to fill in an address.
function registerAddressIPCHandlers() {
  ipcMain.handle('address:getRegions', async (event) => {
    try {
      const g = authGuard(event);
      if (!g.ok) return { success: false, error: g.error };
      const [rows] = await db.getPool().execute('SELECT id, psgc_code, name FROM ref_regions ORDER BY name');
      return { success: true, data: rows };
    } catch (error) {
      return { success: false, error: maskSqlError(error) };
    }
  });

  ipcMain.handle('address:getProvinces', async (event, { regionId } = {}) => {
    try {
      const g = authGuard(event);
      if (!g.ok) return { success: false, error: g.error };
      let query = 'SELECT id, psgc_code, name, region_id FROM ref_provinces';
      const params = [];
      if (regionId) {
        query += ' WHERE region_id = ?';
        params.push(regionId);
      }
      query += ' ORDER BY name';
      const [rows] = await db.getPool().execute(query, params);
      return { success: true, data: rows };
    } catch (error) {
      return { success: false, error: maskSqlError(error) };
    }
  });

  ipcMain.handle('address:getMunicipalities', async (event, { provinceId } = {}) => {
    try {
      const g = authGuard(event);
      if (!g.ok) return { success: false, error: g.error };
      let query = 'SELECT id, province_id, psgc_code, name, municipality_type FROM ref_municipalities';
      const params = [];
      if (provinceId) {
        query += ' WHERE province_id = ?';
        params.push(provinceId);
      }
      query += ' ORDER BY name';
      const [rows] = await db.getPool().execute(query, params);
      return { success: true, data: rows };
    } catch (error) {
      return { success: false, error: maskSqlError(error) };
    }
  });

  ipcMain.handle('address:getBarangays', async (event, { municipalityId } = {}) => {
    try {
      const g = authGuard(event);
      if (!g.ok) return { success: false, error: g.error };
      if (!municipalityId) return { success: true, data: [] };
      const [rows] = await db.getPool().execute(
        'SELECT id, municipality_id, psgc_code, name FROM ref_barangays WHERE municipality_id = ? ORDER BY name',
        [municipalityId]
      );
      return { success: true, data: rows };
    } catch (error) {
      return { success: false, error: maskSqlError(error) };
    }
  });

  ipcMain.handle('address:getAllBarangays', async (event) => {
    try {
      const g = authGuard(event);
      if (!g.ok) return { success: false, error: g.error };
      const [rows] = await db.getPool().execute(
        `SELECT b.id, b.name, b.psgc_code, b.municipality_id, m.name as municipality_name, p.name as province_name
         FROM ref_barangays b
         JOIN ref_municipalities m ON b.municipality_id = m.id
         JOIN ref_provinces p ON m.province_id = p.id
         ORDER BY m.name, b.name`
      );
      return { success: true, data: rows };
    } catch (error) {
      return { success: false, error: maskSqlError(error) };
    }
  });
}

function registerPsgcIPCHandlers() {
  ipcMain.handle('psgc:import', async (event) => {
    try {
      const g = authGuard(event, ['Admin']);
      if (!g.ok) return { success: false, error: g.error };
      const { importPsgc } = require('./scripts/psgc-importer');
      const result = await importPsgc(g.session.userId || null);
      return result;
    } catch (error) {
      return { success: false, error: maskSqlError(error) };
    }
  });

  // The psgc:* readers below expose import/migration history, duplicate records
  // and an audit trail of who changed what. That is administrative data, and it
  // named staff accounts, so it requires the same role as psgc:import.
  ipcMain.handle('psgc:getImportLogs', async (event) => {
    try {
      const g = authGuard(event, ['Admin']);
      if (!g.ok) return { success: false, error: g.error };
      const [rows] = await db.getPool().execute(
        'SELECT * FROM psgc_import_logs ORDER BY import_date DESC LIMIT 100'
      );
      return { success: true, data: rows };
    } catch (error) {
      return { success: false, error: maskSqlError(error) };
    }
  });

  ipcMain.handle('psgc:getMigrationLogs', async (event) => {
    try {
      const g = authGuard(event, ['Admin']);
      if (!g.ok) return { success: false, error: g.error };
      const [rows] = await db.getPool().execute(
        'SELECT * FROM psgc_migration_logs ORDER BY migrated_at DESC LIMIT 500'
      );
      return { success: true, data: rows };
    } catch (error) {
      return { success: false, error: maskSqlError(error) };
    }
  });

  ipcMain.handle('psgc:getDuplicateRecords', async (event) => {
    try {
      const g = authGuard(event, ['Admin']);
      if (!g.ok) return { success: false, error: g.error };
      const pool = db.getPool();
      const [munDups] = await pool.execute(
        'SELECT name, COUNT(*) as cnt FROM ref_municipalities GROUP BY name HAVING COUNT(*) > 1'
      );
      const [brgyDups] = await pool.execute(
        'SELECT b.name, m.name as municipality, COUNT(*) as cnt FROM ref_barangays b JOIN ref_municipalities m ON b.municipality_id = m.id GROUP BY b.municipality_id, b.name HAVING COUNT(*) > 1'
      );
      return { success: true, data: { municipalityDuplicates: munDups, barangayDuplicates: brgyDups } };
    } catch (error) {
      return { success: false, error: maskSqlError(error) };
    }
  });

  ipcMain.handle('psgc:refreshBrgyLists', async () => {
    return { success: true };
  });

  ipcMain.handle('psgc:auditLog', async (event, { action, description, affectedRecords } = {}) => {
    try {
      const g = authGuard(event);
      if (!g.ok) return { success: false, error: g.error };
      await db.getPool().execute(
        'INSERT INTO psgc_audit_log (user_id, username, action, description, affected_records) VALUES (?, ?, ?, ?, ?)',
        [g.session.userId || null, g.session.username || '', action || '', description || '', affectedRecords || 0]
      );
      return { success: true };
    } catch (error) {
      return { success: false, error: maskSqlError(error) };
    }
  });

  ipcMain.handle('psgc:getAuditLogs', async (event) => {
    try {
      const g = authGuard(event, ['Admin']);
      if (!g.ok) return { success: false, error: g.error };
      const [rows] = await db.getPool().execute(
        'SELECT * FROM psgc_audit_log ORDER BY created_at DESC LIMIT 200'
      );
      return { success: true, data: rows };
    } catch (error) {
      return { success: false, error: maskSqlError(error) };
    }
  });
}

ipcMain.handle('members:list', async (event, { page = 1, pageSize = 25, search, status, municipality_id, barangay_id, registration_month, exportAll } = {}) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  try {
    const pool = db.getPool();
    pageSize = Math.min(Math.max(1, pageSize || 25), exportAll ? 100000 : 200);
    const offset = Math.max(0, (page - 1)) * pageSize;
    let where = 'WHERE 1=1';
    const params = [];
    if (search) {
      const trimmed = search.trim();
      if (trimmed.length > 200) {
        return { success: false, error: 'Search query too long (max 200 characters)' };
      }
      const words = trimmed.split(/\s+/).filter(w => w.length > 0);
      // Case-insensitive (ILIKE cross-column OR) with explicit ESCAPE so literal
      // % and _ inside search terms (and inside stored values) are honored.
      // Multi-word search uses AND per word so name order is irrelevant
      // (e.g. "Dela Cruz Juan" matches "Juan Dela Cruz"), while each word may
      // match any searched column (af_no, full_name, locations, coordinators...).
      for (const word of words) {
        const escaped = word.replace(/[%_]/g, '\\$&');
        const like = `%${escaped}%`;
        where += ` AND (m.af_no ILIKE ? ESCAPE '\\' OR m.full_name ILIKE ? ESCAPE '\\' OR m.contact_no ILIKE ? ESCAPE '\\'
          OR m.address ILIKE ? ESCAPE '\\' OR m.complete_address ILIKE ? ESCAPE '\\' OR m.house_no ILIKE ? ESCAPE '\\' OR m.street ILIKE ? ESCAPE '\\'
          OR m.district ILIKE ? ESCAPE '\\' OR m.membership_status ILIKE ? ESCAPE '\\'
          OR m.civil_status ILIKE ? ESCAPE '\\' OR m.gender ILIKE ? ESCAPE '\\' OR m.religion ILIKE ? ESCAPE '\\'
          OR m.occupation ILIKE ? ESCAPE '\\' OR TO_CHAR(m.registration_date, 'YYYY FMMM FMDD FMMonth MM/DD/YYYY') ILIKE ? ESCAPE '\\'
          OR bc.FullName ILIKE ? ESCAPE '\\' OR sc.FullName ILIKE ? ESCAPE '\\'
          OR prov.name ILIKE ? ESCAPE '\\' OR mun.name ILIKE ? ESCAPE '\\' OR brgy.name ILIKE ? ESCAPE '\\')`;
        params.push(like, like, like, like, like, like, like, like, like, like, like, like, like, like, like, like, like, like, like);
      }
    }
    if (status && status !== 'All') {
      where += ' AND m.member_status = ?';
      params.push(status);
    }
    if (municipality_id) {
      where += ' AND m.municipality_id = ?';
      params.push(municipality_id);
    }
    if (barangay_id) {
      where += ' AND m.barangay_id = ?';
      params.push(barangay_id);
    }
    if (registration_month && /^\d{4}-\d{2}$/.test(String(registration_month))) {
      where += " AND TO_CHAR(m.registration_date, 'YYYY-MM') = ?";
      params.push(String(registration_month));
    }
    const [countRows] = await pool.execute(
      `SELECT COUNT(*) as total FROM members m
       LEFT JOIN barangay_coordinators bc ON m.barangay_coordinator_id = bc.Id
       LEFT JOIN sales_coordinators sc ON m.sales_coordinator_id = sc.Id
       LEFT JOIN ref_provinces prov ON m.province_id = prov.id
       LEFT JOIN ref_municipalities mun ON m.municipality_id = mun.id
       LEFT JOIN ref_barangays brgy ON m.barangay_id = brgy.id
       ${where}`,
      params
    );
    const total = countRows[0].total;
    const [rows] = await pool.execute(
      `SELECT m.*, bc.FullName as BarangayCoordinator, sc.FullName as SalesCoordinator, b.Name as BranchName, b.Address as BranchAddress,
               prov.name as province_name, prov.psgc_code as province_psgc,
               prov.region_id as region_id, r.name as region_name,
               mun.name as municipality_name, mun.psgc_code as municipality_psgc,
               brgy.name as barangay_name, brgy.psgc_code as barangay_psgc,
                (COALESCE((SELECT SUM(rd.MSC + COALESCE(rd.HDA,0)) FROM remittance_details rd JOIN remittances r ON rd.RemittanceId = r.Id WHERE r.Status = 'Completed' AND (rd.MemberId = m.Id OR (rd.MemberId IS NULL AND rd.AFNo = m.af_no))),0) - COALESCE((SELECT SUM(dd.Amount) FROM damayan_deductions dd WHERE dd.MemberId = m.Id),0) - COALESCE((SELECT SUM(hd.Amount) FROM hda_deductions hd WHERE hd.MemberId = m.Id),0)) as computed_balance
         FROM members m
         LEFT JOIN barangay_coordinators bc ON m.barangay_coordinator_id = bc.Id
         LEFT JOIN sales_coordinators sc ON m.sales_coordinator_id = sc.Id
         LEFT JOIN branches b ON m.branch_id = b.Id
         LEFT JOIN ref_provinces prov ON m.province_id = prov.id
         LEFT JOIN ref_regions r ON prov.region_id = r.id
         LEFT JOIN ref_municipalities mun ON m.municipality_id = mun.id
         LEFT JOIN ref_barangays brgy ON m.barangay_id = brgy.id
         ${where} ORDER BY m.Id DESC LIMIT ? OFFSET ?`,
      [...params, pageSize, offset]
    );
    const [aggRows] = await pool.execute(
      `SELECT
         COALESCE(SUM(m.membership_fee),0) as total_membership_fee,
         COALESCE(SUM(deposits.total_msc),0) - COALESCE(SUM(deductions.total_ded),0) - COALESCE(SUM(hda_ded.total_ded),0) as total_msc
       FROM members m
       LEFT JOIN barangay_coordinators bc ON m.barangay_coordinator_id = bc.Id
       LEFT JOIN sales_coordinators sc ON m.sales_coordinator_id = sc.Id
       LEFT JOIN ref_provinces prov ON m.province_id = prov.id
       LEFT JOIN ref_municipalities mun ON m.municipality_id = mun.id
       LEFT JOIN ref_barangays brgy ON m.barangay_id = brgy.id
        LEFT JOIN (SELECT COALESCE(rd.MemberId, 0) as mkey, rd.AFNo, SUM(MSC + COALESCE(HDA,0)) as total_msc FROM remittance_details rd JOIN remittances r ON rd.RemittanceId = r.Id WHERE r.Status = 'Completed' GROUP BY mkey, rd.AFNo) deposits ON (deposits.mkey = m.Id OR (deposits.mkey = 0 AND deposits.AFNo = m.af_no))
       LEFT JOIN (SELECT MemberId, SUM(Amount) as total_ded FROM damayan_deductions GROUP BY MemberId) deductions ON m.Id = deductions.MemberId
       LEFT JOIN (SELECT MemberId, SUM(Amount) as total_ded FROM hda_deductions GROUP BY MemberId) hda_ded ON m.Id = hda_ded.MemberId
       ${where}`,
      params
    );
    return { success: true, data: rows, total, page, pageSize, totalPages: Math.ceil(total / pageSize), totals: aggRows[0] };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('members:options', async (event, { status } = {}) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  try {
    const pool = db.getPool();
    const params = [];
    let where = '';
    if (status) {
      where = 'WHERE m.member_status = ?';
      params.push(status);
    }
    const [rows] = await pool.execute(
      `SELECT m.Id, m.af_no, m.full_name, m.member_status, m.membership_status,
              m.honorary_years_completed, m.membership_fee, m.mf_locked, m.mf_locked_amount,
              sc.FullName as SalesCoordinator
       FROM members m
       LEFT JOIN sales_coordinators sc ON m.sales_coordinator_id = sc.Id
       ${where} ORDER BY m.af_no`,
      params
    );
    return { success: true, data: rows };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('members:get', async (event, { id }) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  try {
    const [rows] = await db.getPool().execute(
      `SELECT m.*, bc.FullName as BarangayCoordinator, sc.FullName as SalesCoordinator, b.Name as BranchName, b.Address as BranchAddress,
               prov.name as province_name, prov.psgc_code as province_psgc,
               prov.region_id as region_id, r.name as region_name,
               mun.name as municipality_name, mun.psgc_code as municipality_psgc,
               brgy.name as barangay_name, brgy.psgc_code as barangay_psgc,
                (COALESCE((SELECT SUM(rd.MSC + COALESCE(rd.HDA,0)) FROM remittance_details rd JOIN remittances r ON rd.RemittanceId = r.Id WHERE r.Status = 'Completed' AND (rd.MemberId = m.Id OR (rd.MemberId IS NULL AND rd.AFNo = m.af_no))),0) - COALESCE((SELECT SUM(dd.Amount) FROM damayan_deductions dd WHERE dd.MemberId = m.Id),0) - COALESCE((SELECT SUM(hd.Amount) FROM hda_deductions hd WHERE hd.MemberId = m.Id),0)) as computed_balance
        FROM members m
        LEFT JOIN barangay_coordinators bc ON m.barangay_coordinator_id = bc.Id
        LEFT JOIN sales_coordinators sc ON m.sales_coordinator_id = sc.Id
        LEFT JOIN branches b ON m.branch_id = b.Id
        LEFT JOIN ref_provinces prov ON m.province_id = prov.id
        LEFT JOIN ref_regions r ON prov.region_id = r.id
        LEFT JOIN ref_municipalities mun ON m.municipality_id = mun.id
        LEFT JOIN ref_barangays brgy ON m.barangay_id = brgy.id
        WHERE m.Id = ?`, [id]);
    return { success: true, data: rows[0] || null };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

let _zdnProvinceId = null;
async function getZdnProvinceId(pool) {
  if (_zdnProvinceId) return _zdnProvinceId;
  const [rows] = await pool.execute("SELECT id FROM ref_provinces WHERE psgc_code = '097200000' OR name LIKE '%Zamboanga del Norte%' LIMIT 1");
  _zdnProvinceId = rows.length > 0 ? rows[0].id : 1;
  return _zdnProvinceId;
}

ipcMain.handle('members:save', async (event, { member }) => {
  try {
    const g = authGuard(event);
    if (!g.ok) return { success: false, error: g.error };
    // Encoders may register new members (existing role capability) but may not modify existing records.
    if (member && member.Id && !['Admin', 'Branch Manager'].includes(g.session.role)) {
      return { success: false, error: 'You do not have permission to edit member records.' };
    }
    const pool = db.getPool();
    const locked = await rejectIfLocked(pool);
    if (locked) return locked;
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const zdnId = await getZdnProvinceId(conn);
      let afNo = String(member.AFNo || '').trim();
      if (!member.Id) {
        // New members receive the next branch number inside this transaction.
        // A manually entered legacy number is preserved; anything already in
        // the new branch format is treated as a preview and re-allocated.
        const numberingProfile = await getSyncNumberingProfile(conn);
        if (numberingProfile) {
          afNo = await syncNumbering.allocateNewMemberAfNo(
            conn,
            numberingProfile.branchId,
            afNo
          );
        }
      }
      if (afNo) {
        const [dupRows] = await conn.execute(
          member.Id
            ? 'SELECT Id FROM members WHERE af_no = ? AND Id <> ? LIMIT 1'
            : 'SELECT Id FROM members WHERE af_no = ? LIMIT 1',
          member.Id ? [afNo, member.Id] : [afNo]
        );
        if (dupRows.length > 0) {
          await conn.rollback();
          return { success: false, error: 'AF No. is already in use by another member.' };
        }
      }
      if (member.Id) {
        // Check if membership_status changed to Honorary
        const [existing] = await conn.execute(
          'SELECT af_no, registration_date, renewal_date, membership_status, honorary_start_date, honorary_years_completed, sales_coordinator_id, membership_fee, mf_locked, mf_locked_amount FROM members WHERE Id = ?',
          [member.Id]
        );
        const oldAfNo = existing.length > 0 ? existing[0].af_no : null;
        const wasHonorary = existing.length > 0 && existing[0].membership_status === 'Honorary';
        let extraUpdate = '';
        let extraParams = [];
        if (existing.length > 0 && member.MembershipStatus === 'Honorary' && !wasHonorary && (!existing[0].honorary_start_date)) {
          extraUpdate = ',honorary_start_date=CURDATE(),honorary_years_completed=0';
        }
        if (wasHonorary && member.MembershipStatus !== 'Honorary') {
          extraUpdate = ',honorary_years_completed=0,honorary_start_date=NULL';
          // Log conversion away from Honorary
          await conn.execute(
            'INSERT INTO membership_audit_log (member_id, old_status, new_status, reason) VALUES (?,?,?,?)',
            [member.Id, 'Honorary', member.MembershipStatus, 'Manual status change via edit']
          );
        }

        const regDate = member.RegistrationDate || member.registration_date || null;
        let renewalDate = null;
        if (existing.length > 0) {
          const oldRegDate = existing[0].registration_date;
          const oldRenewalDate = existing[0].renewal_date;
          const regDateStr = regDate ? String(regDate).slice(0, 10) : null;
          const oldRegDateStr = oldRegDate ? String(oldRegDate).slice(0, 10) : null;
          if (regDateStr && regDateStr !== oldRegDateStr) {
            const d = new Date(regDateStr);
            d.setFullYear(d.getFullYear() + 1);
            renewalDate = fmtLocal(d);
          } else {
            renewalDate = oldRenewalDate;
          }
        }
        // Once the MF is locked after the 1st renewal, edits cannot change it.
        const membershipFee = existing.length > 0 && existing[0].mf_locked
          ? (Number(existing[0].mf_locked_amount) || 0)
          : (member.MembershipFee || 0);
        await conn.execute(`UPDATE members SET af_no=?,registration_date=?,renewal_date=?,district=?,membership_status=?,membership_fee=?,msc=?,overall_payment=?,
          full_name=?,birth_date=?,age=?,gender=?,occupation=?,religion=?,address=?,civil_status=?,contact_no=?,
          family_rep_name=?,family_rep_birthdate=?,family_rep_age=?,family_rep_gender=?,family_rep_contact=?,
          barangay_coordinator_id=?,sales_coordinator_id=?,branch_id=?,Notes=?,
          province_id=?,municipality_id=?,barangay_id=?,house_no=?,street=?,complete_address=?,
          UpdatedAt=NOW()${extraUpdate}
          WHERE Id=?`, [
          member.AFNo, regDate, renewalDate, member.District || '', member.MembershipStatus || 'Regular', membershipFee, member.Msc || 0, member.OverallPayment || 0,
          member.FullName || '', member.BirthDate || null, member.Age || 0, member.Gender || '', member.Occupation || '', member.Religion || '', member.Address || '', member.CivilStatus || '', member.ContactNo || '',
          member.FamilyRepName || '', member.FamilyRepBirthDate || null, member.FamilyRepAge || 0, member.FamilyRepGender || '', member.FamilyRepContact || '',
          member.BarangayCoordinatorId || null, member.SalesCoordinatorId || null, member.BranchId || null, member.Notes || '',
          member.ProvinceId || zdnId, member.MunicipalityId || null, member.BarangayId || null, member.HouseNo || '', member.Street || '', member.CompleteAddress || '',
          member.Id
        ]);
        // Sync commission_transactions if sales_coordinator_id changed
        const oldSalesCoordId = existing[0]?.sales_coordinator_id ?? null;
        const newSalesCoordId = member.SalesCoordinatorId != null && String(member.SalesCoordinatorId).trim() !== '' ? member.SalesCoordinatorId : null;
        if (String(oldSalesCoordId ?? '') !== String(newSalesCoordId ?? '')) {
          await conn.execute(
            `UPDATE commission_transactions SET SalesCoordinatorId = ? WHERE MemberId = ? AND Status = 'Completed'`,
            [newSalesCoordId, member.Id]
          );
        }
        // Sync remittance history when the member's AF No changes so all af_no
        // joins (balances, lookups) stay consistent
        if (oldAfNo && afNo && oldAfNo !== afNo) {
          await conn.execute('UPDATE remittance_details SET AFNo = ? WHERE MemberId = ?', [afNo, member.Id]);
          await conn.execute('UPDATE remittance_details SET AFNo = ? WHERE AFNo = ? AND MemberId IS NULL', [afNo, oldAfNo]);
        }
        await SyncWrite.recordEntityWrite(conn, {
          entityType: 'member',
          localId: member.Id,
          operation: 'UPDATE',
          actorUserId: g.session.userId || null,
        });
        await conn.commit();
        await logDataChange(conn, 'member', member.Id, 'update', g.session.userId || null);
        broadcastDataChanged();
        return { success: true, id: member.Id };
      } else {
        const regDate = member.RegistrationDate || fmtLocal();

        // Compute renewal date in JS (registration + 1 year) and pass it as a
        // plain value. Using `? + INTERVAL '1 year'` with a *parameter* makes
        // PostgreSQL coerce the unknown parameter to INTERVAL, producing
        // "column renewal_date is of type date but expression is of type interval".
        const regDt = new Date(String(regDate).slice(0, 10) + 'T00:00:00');
        regDt.setFullYear(regDt.getFullYear() + 1);
        const renewalDate = `${regDt.getFullYear()}-${String(regDt.getMonth() + 1).padStart(2, '0')}-${String(regDt.getDate()).padStart(2, '0')}`;

        const isHonorary = member.MembershipStatus === 'Honorary';

        // Enforce minimums: MSC ?300, Overall ?650 (MF?350 + MSC?300) — only for Regular members
        const msc = isHonorary ? (member.Msc || 0) : Math.max(300, member.Msc || 0);
        const overallPayment = isHonorary ? (member.OverallPayment || 0) : Math.max(650, member.OverallPayment || 0);
        const membershipFee = member.MembershipFee || 0;

        const [result] = await conn.execute(`INSERT INTO members (af_no,registration_date,renewal_date,district,membership_status,honorary_years_completed,honorary_start_date,membership_fee,msc,overall_payment,
          full_name,birth_date,age,gender,occupation,religion,address,civil_status,contact_no,
          family_rep_name,family_rep_birthdate,family_rep_age,family_rep_gender,family_rep_contact,
          barangay_coordinator_id,sales_coordinator_id,branch_id,member_status,Notes,
          province_id,municipality_id,barangay_id,house_no,street,complete_address)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,
          ?,?,?,?,?,?)`, [
          afNo, regDate, renewalDate, member.District || '', member.MembershipStatus || 'Regular',
          0, isHonorary ? regDate : null,
          membershipFee, msc, overallPayment,
          member.FullName || '', member.BirthDate || null, member.Age || 0, member.Gender || '', member.Occupation || '', member.Religion || '', member.Address || '', member.CivilStatus || '', member.ContactNo || '',
          member.FamilyRepName || '', member.FamilyRepBirthDate || null, member.FamilyRepAge || 0, member.FamilyRepGender || '', member.FamilyRepContact || '',
          member.BarangayCoordinatorId || null, member.SalesCoordinatorId || null, member.BranchId || null, 'Active', member.Notes || '',
          member.ProvinceId || zdnId, member.MunicipalityId || null, member.BarangayId || null, member.HouseNo || '', member.Street || '', member.CompleteAddress || ''
        ]);
        const newMemberId = result.insertId;
        await SyncWrite.recordEntityWrite(conn, {
          entityType: 'member',
          localId: newMemberId,
          operation: 'INSERT',
          actorUserId: g.session.userId || null,
        });

        if (isHonorary) {
          await conn.execute(
            'INSERT INTO membership_audit_log (member_id, old_status, new_status, reason) VALUES (?,?,?,?)',
            [newMemberId, 'N/A', 'Honorary', 'New honorary member registration']
          );
        }

        // Notify: new member registered
        try {
          await conn.execute(
            "INSERT INTO notifications (member_id, type, title, message, priority) VALUES (?, 'member_registered', 'New Member Registered', ?, 'info')",
            [newMemberId, `${member.FullName} (AF No: ${afNo}) has been registered as a new member. District: ${member.District || 'N/A'}.`]
          );
        } catch (_) { /* ignore */ }

        await conn.commit();
        await logDataChange(conn, 'member', newMemberId, 'create', g.session.userId || null);
        broadcastDataChanged();
        return { success: true, id: newMemberId, afNo };
      }
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  } catch (error) {
    console.error('[members:save] failed:', error && error.code, error && error.message);
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('members:delete', async (event, { id }) => {
  try {
    const g = authGuard(event, ['Admin', 'Branch Manager']);
    if (!g.ok) return { success: false, error: g.error };
    const pool = db.getPool();
    const locked = await rejectIfLocked(pool);
    if (locked) return locked;
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const syncContext = await SyncDelete.getDeletionContext(conn);
      const [mRows] = await conn.execute('SELECT af_no FROM members WHERE "Id" = ?', [id]);
      const afNo = mRows.length > 0 ? mRows[0].af_no : null;
      // Collect affected remittances BEFORE deleting details so totals can be recomputed
      const [affectedRemits] = await conn.execute(
        'SELECT DISTINCT "RemittanceId" AS remittance_id FROM remittance_details WHERE "MemberId" = ? OR ("MemberId" IS NULL AND "AFNo" = ?)',
        [id, afNo || '']
      );
      if (syncContext.schemaEnabled) {
        // Sync gate: allow the cascade only while every event it removes or
        // invalidates is still pending. Exported history is retired by status.
        const deletion = await SyncDelete.collectMemberDeletionUuids(conn, { memberId: id, afNo });
        await SyncDelete.prepareDeletion(conn, deletion);
      }
      await conn.execute('DELETE FROM notifications WHERE member_id = ?', [id]);
      await conn.execute('DELETE FROM pending_remittances WHERE member_id = ?', [id]);
      await conn.execute('DELETE FROM membership_audit_log WHERE member_id = ?', [id]);
      await conn.execute('DELETE FROM hda_deductions WHERE MemberId = ?', [id]);
      await conn.execute('DELETE FROM commission_transactions WHERE MemberId = ?', [id]);
      // death_cases cascades to damayan_deductions via FK
      await conn.execute('DELETE FROM death_cases WHERE MemberId = ?', [id]);
      await conn.execute('DELETE FROM damayan_deductions WHERE MemberId = ?', [id]);
      await conn.execute('DELETE FROM remittance_details WHERE MemberId = ?', [id]);
      // Clean up orphaned detail rows matched only by AF No
      if (afNo) {
        await conn.execute('DELETE FROM remittance_details WHERE MemberId IS NULL AND AFNo = ?', [afNo]);
      }
      await conn.execute('DELETE FROM members WHERE Id = ?', [id]);
      // Recompute TotalDeposit for every remittance that had details for this member
      for (const remit of affectedRemits) {
        await conn.execute(
          'UPDATE remittances SET TotalDeposit = (SELECT COALESCE(SUM(NetDeposit), 0) FROM remittance_details WHERE RemittanceId = ?) WHERE Id = ?',
          [remit.remittance_id, remit.remittance_id]
        );
      }
      await conn.commit();
      await logDataChange(conn, 'member', id, 'delete', g.session.userId || null);
      broadcastDataChanged();
      return { success: true };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  } catch (error) {
    const blocked = syncDeleteFailure(error);
    if (blocked) return blocked;
    return { success: false, error: 'Failed to delete member. Ensure no active references exist.' };
  }
});

ipcMain.handle('members:toggleStatus', async (event, { id, status }) => {
  try {
    const g = authGuard(event, ['Admin', 'Branch Manager']);
    if (!g.ok) return { success: false, error: g.error };
    const pool = db.getPool();
    const locked = await rejectIfLocked(pool);
    if (locked) return locked;
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [m] = await conn.execute('SELECT full_name, af_no, member_status FROM members WHERE Id = ?', [id]);
      await conn.execute('UPDATE members SET member_status = ? WHERE Id = ?', [status, id]);
      await SyncWrite.recordEntityWrite(conn, {
        entityType: 'member',
        localId: id,
        operation: 'UPDATE',
        actorUserId: g.session.userId || null,
      });
      if (m.length > 0 && m[0].member_status !== status) {
        await conn.execute(
          "INSERT INTO notifications (member_id, type, title, message, priority) VALUES (?, 'member_status_changed', 'Member Status Changed', ?, 'warning')",
          [id, `${m[0].full_name}'s status changed from ${m[0].member_status} to ${status}.`]
        );
      }
      await logDataChange(conn, 'member', id, 'status', g.session.userId || null);
      await conn.commit();
      broadcastDataChanged();
      return { success: true };
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('members:getHonoraryProgress', async (event, { id } = {}) => {
  try {
    const g = authGuard(event);
    if (!g.ok) return { success: false, error: g.error };
    const [rows] = await db.getPool().execute(
      'SELECT membership_status, honorary_years_completed, honorary_start_date FROM members WHERE Id = ?',
      [id]
    );
    if (rows.length === 0) return { success: false, error: 'Member not found' };
    const m = rows[0];
    let yearsCompleted = Number(m.honorary_years_completed);
    if (!Number.isFinite(yearsCompleted)) yearsCompleted = 0;
    // Validate against actual renewal transaction history (genuine renewals only).
    try {
      const [rcRows] = await db.getPool().execute('SELECT COUNT(*) AS cnt FROM member_renewals WHERE member_id = ?', [id]);
      const renewalCount = Number(rcRows?.[0]?.cnt) || 0;
      if (yearsCompleted < renewalCount) yearsCompleted = renewalCount;
    } catch (_) { /* keep stored value if history lookup fails */ }
    // Minimum valid progress is 1/10 for a registered Honorary record; never show 0/10.
    if (m.membership_status === 'Honorary' && yearsCompleted < 1) yearsCompleted = 1;
    yearsCompleted = Math.min(10, Math.max(0, Math.trunc(yearsCompleted)));
    return {
      success: true,
      data: {
        membershipStatus: m.membership_status,
        yearsCompleted,
        yearsRequired: 10,
        startDate: m.honorary_start_date,
        remainingYears: Math.max(0, 10 - yearsCompleted),
        isConverted: m.membership_status === 'Regular' && yearsCompleted >= 10
      }
    };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('members:nextAfNo', async (event) => {
  try {
    const g = authGuard(event);
    if (!g.ok) return { success: false, error: g.error };
    const pool = db.getPool();
    const conn = await pool.getConnection();
    try {
      const profile = await getSyncNumberingProfile(conn);
      if (profile) {
        // Preview only. The real number is allocated inside members:save so
        // two encoders cannot receive the same value.
        const afNo = await syncNumbering.peekAfNo(conn, profile.branchId);
        return { success: true, afNo, format: 'branch' };
      }
      const [rows] = await conn.execute(
        `SELECT COALESCE(MAX(CAST(af_no AS INTEGER)), 0) + 1 as next_num
           FROM members WHERE af_no ~ '^[0-9]+$'`
      );
      return { success: true, afNo: String(rows[0].next_num).padStart(5, '0'), format: 'legacy' };
    } finally {
      conn.release();
    }
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('members:generateQR', async (event, { data }) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  try {
    const QRCode = require('qrcode');
    const dataUrl = await QRCode.toDataURL(data, { width: 200, margin: 1, color: { dark: '#000000', light: '#FFFFFF' } });
    return { success: true, dataUrl };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('members:dashboard', async (event) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  try {
    const pool = db.getPool();
    const [totalRows] = await pool.execute('SELECT COUNT(*) as val FROM members');
    const [activeRows] = await pool.execute("SELECT COUNT(*) as val FROM members WHERE member_status='Active'");
    const [inactiveRows] = await pool.execute("SELECT COUNT(*) as val FROM members WHERE member_status='Inactive'");
    // MSC Total Fund - net MSC deposits plus HDA deposits minus deductions
    const [mscTotalRows] = await pool.execute(`
      SELECT
        COALESCE(SUM(COALESCE(ct.NetMSCAmount, rd.MSC)), 0) + COALESCE(SUM(rd.HDA), 0)
        - COALESCE((SELECT SUM(Amount) FROM damayan_deductions), 0)
        - COALESCE((SELECT SUM(Amount) FROM hda_deductions), 0) as val
      FROM remittance_details rd
      JOIN remittances r ON rd.RemittanceId = r.Id AND r.Status = 'Completed'
      LEFT JOIN commission_transactions ct ON rd.Id = ct.RemittanceDetailId AND ct.Status = 'Completed'
    `);
    // Company Fund (MF - COM) - company earnings after commission deduction
    const [mfTotalRows] = await pool.execute(`
      SELECT COALESCE(SUM(rd.MF - rd.COM), 0) as val 
      FROM remittance_details rd
      JOIN remittances r ON rd.RemittanceId = r.Id
      JOIN members m ON rd.AFNo = m.af_no
      WHERE r.Status = 'Completed'
    `);
    const [fundRows] = await pool.execute("SELECT COALESCE(SUM(TotalDeposit),0) as val FROM remittances WHERE Status = 'Completed'");
    const [monthlyCol] = await pool.execute(`SELECT TO_CHAR(registration_date,'Mon') as month, COUNT(*) as count
      FROM members WHERE registration_date >= CURRENT_DATE - INTERVAL '12 months' GROUP BY TO_CHAR(registration_date,'Mon') ORDER BY MIN(registration_date)`);
    const [recentAct] = await pool.execute(`SELECT a.Action, a.Description, a.CreatedAt, u.FullName FROM ActivityLogs a
      LEFT JOIN users u ON a.AdminUserId = u.Id WHERE a.Action IN ('Login','Logout') ORDER BY a.CreatedAt DESC LIMIT 10`);
    const [growthData] = await pool.execute(`SELECT TO_CHAR(registration_date,'YYYY-MM') as date, COUNT(*) as count
      FROM members WHERE registration_date >= CURRENT_DATE - INTERVAL '12 months' GROUP BY TO_CHAR(registration_date,'YYYY-MM') ORDER BY date`);

    // Pending remittances
    const [pendingRemit] = await pool.execute(
      `SELECT p.*, m.af_no, m.full_name
       FROM pending_remittances p
       JOIN members m ON p.member_id = m.Id
       ORDER BY p.created_at ASC`
    );

    // Upcoming renewals - active members with renewal_date in the future or within grace period,
    // plus active members who have never paid their MF (flagged for renewal regardless of date)
    const [upcomingRenewals] = await pool.execute(
      `SELECT m.Id, m.af_no, m.full_name, m.renewal_date, m.member_status,
              (SELECT COUNT(*) FROM remittance_details rd2 JOIN remittances r2 ON r2.Id = rd2.RemittanceId
               WHERE rd2.MemberId = m.Id AND rd2.MF IN (250, 350) AND r2.Status = 'Completed') as mf_payment_count
       FROM members m
       WHERE m.member_status = 'Active'
         AND m.renewal_date IS NOT NULL
         AND (m.renewal_date <= CURRENT_DATE + INTERVAL '30 days'
              OR NOT EXISTS (SELECT 1 FROM remittance_details rd3 JOIN remittances r3 ON r3.Id = rd3.RemittanceId
                             WHERE rd3.MemberId = m.Id AND rd3.MF IN (250, 350) AND r3.Status = 'Completed'))
       ORDER BY m.renewal_date ASC
       LIMIT 10`
    );

    // Total members last month (for trend)
    const [prevMonthTotal] = await pool.execute(
      `SELECT COUNT(*) as val FROM members
       WHERE registration_date < date_trunc('month', CURRENT_DATE)`
    );
    const [prevMonthActive] = await pool.execute(
      `SELECT COUNT(*) as val FROM members
       WHERE member_status='Active'
         AND registration_date < date_trunc('month', CURRENT_DATE)`
    );
    // Approximate: count members that were registered before this month minus those that were never active
    const prevTotal = prevMonthTotal[0].val;
    const prevActive = prevMonthActive[0].val;

    // Pending renewals count
    const [pendingRenewalsCount] = await pool.execute(
      `SELECT COUNT(*) as cnt FROM members
       WHERE member_status = 'Active'
         AND renewal_date IS NOT NULL
         AND renewal_date <= CURRENT_DATE + INTERVAL '30 days'`
    );

    // --- Membership status distribution ---
    const [memberDist] = await pool.execute(`
      SELECT
        SUM(CASE WHEN membership_status = 'Regular' AND member_status = 'Active' THEN 1 ELSE 0 END) as regular_members,
        SUM(CASE WHEN membership_status = 'Honorary' AND member_status = 'Active' THEN 1 ELSE 0 END) as honorary_members,
        SUM(CASE WHEN member_status = 'Inactive' THEN 1 ELSE 0 END) as inactive_members,
        SUM(CASE WHEN member_status = 'Active' AND renewal_date IS NOT NULL AND renewal_date BETWEEN CURRENT_DATE AND CURRENT_DATE + INTERVAL '30 days' THEN 1 ELSE 0 END) as pending_renewal,
        SUM(CASE WHEN member_status = 'Deceased' THEN 1 ELSE 0 END) as deceased_members,
        COUNT(*) as total_members
      FROM members
    `);
    const dist = memberDist[0];
    const draftCount = 0;

    // --- Honorary progress ---
    const [honoraryRows] = await pool.execute(`
      SELECT
        COUNT(*) as honorary_count,
        COALESCE(AVG(honorary_years_completed), 0) as avg_years_completed,
        SUM(CASE WHEN honorary_years_completed >= 10 THEN 1 ELSE 0 END) as eligible_for_promotion,
        SUM(CASE WHEN honorary_years_completed >= 9 AND honorary_years_completed < 10 THEN 1 ELSE 0 END) as completing_this_year
      FROM members
      WHERE membership_status = 'Honorary' AND member_status = 'Active'
    `);
    const honorary = honoraryRows[0];

    // --- Quick insights ---
    const [insightRows] = await pool.execute(`
      SELECT
        (SELECT COUNT(*) FROM members WHERE membership_status = 'Honorary' AND member_status = 'Active' AND honorary_years_completed >= 9 AND honorary_years_completed < 10) as becoming_regular,
        (SELECT COUNT(*) FROM members WHERE member_status = 'Active' AND renewal_date IS NOT NULL AND renewal_date BETWEEN CURRENT_DATE AND CURRENT_DATE + INTERVAL '30 days') as renewals_in_30,
        (SELECT COUNT(*) FROM members WHERE registration_date >= CURRENT_DATE - INTERVAL '1 year') as members_last_year,
        (SELECT COUNT(*) FROM members) as current_total
    `);
    const insights = insightRows[0];
    const activeCount = Number(dist.regular_members) + Number(dist.honorary_members);
    const totalCount = Number(dist.total_members);
    const activePct = totalCount > 0 ? Math.round((activeCount / totalCount) * 100) : 0;

    // Pending remittances count
    const [pendingRemittancesCount] = await pool.execute(
      'SELECT COUNT(*) as cnt FROM pending_remittances'
    );

    // Notifications count
    const [notifUnread] = await pool.execute(
      "SELECT COUNT(*) as cnt FROM notifications WHERE status = 'unread'"
    );
    const [notifications] = await pool.execute(
      `SELECT n.*, m.full_name as member_name
       FROM notifications n
       LEFT JOIN members m ON n.member_id = m.Id
       WHERE n.status != 'resolved'
       ORDER BY n.created_at DESC
       LIMIT 5`
    );

    return { success: true, data: {
      totalMembers: totalRows[0].val,
      activeMembers: activeRows[0].val,
      inactiveMembers: inactiveRows[0].val,
      mscTotalFund: mscTotalRows[0].val,
      companyFund: mfTotalRows[0].val,
      totalFunds: fundRows[0].val,
      monthlyRegistrations: monthlyCol,
      recentActivities: recentAct,
      growthData,
      pendingRemittances: pendingRemit,
      upcomingRenewals,
      totalMembersPrev: prevTotal,
      activeMembersPrev: prevActive,
      notificationCount: notifUnread[0].cnt,
      notifications,
      pendingRenewalsCount: pendingRenewalsCount[0].cnt,
      pendingRemittancesCount: pendingRemittancesCount[0].cnt,
      // Membership widget data
      membershipDist: {
        regular: dist.regular_members,
        honorary: dist.honorary_members,
        inactive: dist.inactive_members,
        pendingRenewal: dist.pending_renewal,
        deceased: dist.deceased_members,
        draft: draftCount,
        total: totalCount
      },
      honoraryProgress: {
        honoraryCount: honorary.honorary_count,
        avgYearsCompleted: parseFloat(honorary.avg_years_completed).toFixed(1),
        eligibleForPromotion: honorary.eligible_for_promotion,
        completingThisYear: honorary.completing_this_year
      },
      quickInsights: {
        becomingRegular: insights.becoming_regular,
        renewalsIn30Days: insights.renewals_in_30,
        membersLastYear: insights.members_last_year,
        currentTotal: insights.current_total,
        activePct: activePct
      }
    }};
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

// ===== MEMBER LOCATION FILTER IPC HANDLERS =====

ipcMain.handle('members:region-list', async (event) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  try {
    const pool = db.getPool();
    const [rows] = await pool.execute(
      `SELECT r.id, r.name, COUNT(DISTINCT m.Id)::int AS cnt
       FROM members m
       JOIN ref_provinces p ON m.province_id = p.id
       JOIN ref_regions r ON p.region_id = r.id
       JOIN ref_municipalities mu ON m.municipality_id = mu.id
       JOIN ref_barangays b ON m.barangay_id = b.id
       GROUP BY r.id, r.name
       ORDER BY cnt DESC, r.name ASC`
    );
    return { success: true, data: rows };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('members:municipality-list', async (event, { regionId } = {}) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  try {
    if (!regionId) return { success: true, data: [] };
    const pool = db.getPool();
    const [rows] = await pool.execute(
      `SELECT mu.id, mu.name, COUNT(DISTINCT m.Id)::int AS cnt
       FROM members m
       JOIN ref_provinces p ON m.province_id = p.id
       JOIN ref_regions r ON p.region_id = r.id
       JOIN ref_municipalities mu ON m.municipality_id = mu.id
       JOIN ref_barangays b ON m.barangay_id = b.id
       WHERE p.region_id = ?
       GROUP BY mu.id, mu.name
       ORDER BY cnt DESC, mu.name ASC`,
      [regionId]
    );
    return { success: true, data: rows };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('members:barangay-list', async (event, { municipalityId } = {}) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  try {
    if (!municipalityId) return { success: true, data: [] };
    const pool = db.getPool();
    const [rows] = await pool.execute(
      `SELECT b.id, b.name, COUNT(DISTINCT m.Id)::int AS cnt
       FROM members m
       JOIN ref_provinces p ON m.province_id = p.id
       JOIN ref_regions r ON p.region_id = r.id
       JOIN ref_municipalities mu ON m.municipality_id = mu.id
       JOIN ref_barangays b ON m.barangay_id = b.id
       WHERE b.municipality_id = ?
       GROUP BY b.id, b.name
       ORDER BY cnt DESC, b.name ASC`,
      [municipalityId]
    );
    return { success: true, data: rows };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('members:filtered-list', async (event, { regionId, municipalityId, barangayId, page = 1, pageSize = 50 } = {}) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  try {
    const pool = db.getPool();
    const safePage = Math.max(1, parseInt(page, 10) || 1);
    const safePageSize = Math.min(Math.max(1, parseInt(pageSize, 10) || 50), 500);
    const offset = (safePage - 1) * safePageSize;
    let where = 'WHERE 1=1';
    const params = [];
    if (regionId) {
      where += ' AND p.region_id = ?';
      params.push(regionId);
    }
    if (municipalityId) {
      where += ' AND m.municipality_id = ?';
      params.push(municipalityId);
    }
    if (barangayId) {
      where += ' AND m.barangay_id = ?';
      params.push(barangayId);
    }
    const [countRows] = await pool.execute(
      `SELECT COUNT(*) as total FROM members m JOIN ref_provinces p ON m.province_id=p.id JOIN ref_regions r ON p.region_id=r.id JOIN ref_municipalities mu ON m.municipality_id=mu.id JOIN ref_barangays b ON m.barangay_id=b.id ${where}`,
      params
    );
    const total = parseInt(countRows[0].total, 10) || 0;
    const [rows] = await pool.execute(
      `SELECT m.Id, m.af_no, m.full_name, m.contact_no,
        ${MEMBER_MSC_BALANCE_SQL} as computed_balance,
        m.member_status, m.membership_status,
        m.honorary_years_completed,
        r.name as region_name,
        p.name as province_name,
        mu.name as municipality_name,
        b.name as barangay_name
       FROM members m
       JOIN ref_provinces p ON m.province_id=p.id
       JOIN ref_regions r ON p.region_id=r.id
       JOIN ref_municipalities mu ON m.municipality_id=mu.id
       JOIN ref_barangays b ON m.barangay_id=b.id
       ${where} ORDER BY m.full_name LIMIT ? OFFSET ?`,
      [...params, safePageSize, offset]
    );
    return { success: true, data: rows, total, page: safePage, pageSize: safePageSize };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('members:filtered-count', async (event, { regionId, municipalityId, barangayId } = {}) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  try {
    const pool = db.getPool();
    let where = 'WHERE 1=1';
    const params = [];
    if (regionId) {
      where += ' AND p.region_id = ?';
      params.push(regionId);
    }
    if (municipalityId) {
      where += ' AND m.municipality_id = ?';
      params.push(municipalityId);
    }
    if (barangayId) {
      where += ' AND m.barangay_id = ?';
      params.push(barangayId);
    }
    const [rows] = await pool.execute(
      `SELECT COUNT(*) as total FROM members m JOIN ref_provinces p ON m.province_id=p.id JOIN ref_regions r ON p.region_id=r.id JOIN ref_municipalities mu ON m.municipality_id=mu.id JOIN ref_barangays b ON m.barangay_id=b.id ${where}`,
      params
    );
    return { success: true, data: { total: parseInt(rows[0].total, 10) || 0 } };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

// ===== REMITTANCE IPC HANDLERS =====

ipcMain.handle('remittances:getCurrentDraft', async (event) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  try {
    const pool = db.getPool();
    const [rows] = await pool.execute(
      "SELECT * FROM remittances WHERE Status = 'Draft' AND TO_CHAR(DateDeposit, 'YYYY-MM') = TO_CHAR(CURRENT_DATE, 'YYYY-MM') ORDER BY Id DESC LIMIT 1"
    );
    if (rows.length === 0) return { success: true, data: null };
    const [details] = await pool.execute('SELECT * FROM remittance_details WHERE RemittanceId = ?', [rows[0].Id]);
    return { success: true, data: { ...rows[0], details } };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('remittances:list', async (event, { page = 1, pageSize = 25, search, status } = {}) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  try {
    const pool = db.getPool();
    pageSize = Math.min(Math.max(1, pageSize || 25), 200);
    const offset = Math.max(0, (page - 1)) * pageSize;
    let where = 'WHERE 1=1';
    const params = [];
    if (search) {
      where += ' AND (r.RemittanceNo LIKE ? OR r.PreparedBy LIKE ?)';
      const s = `%${search}%`;
      params.push(s, s);
    }
    if (status) {
      where += ' AND r.Status = ?';
      params.push(status);
    }
    const [countRows] = await pool.execute(`SELECT COUNT(*) as total FROM remittances r ${where}`, params);
    const total = countRows[0].total;
    const [rows] = await pool.execute(
      `SELECT r.*, b.Name as BranchName, b.Address as BranchAddress,
        pp.FullName as PreparedByName, pv.FullName as VerifiedByName,
        (SELECT COUNT(*) FROM remittance_details rd WHERE rd.RemittanceId = r.Id) as ItemCount
       FROM remittances r
       LEFT JOIN branches b ON r.BranchId = b.Id
       LEFT JOIN personnel pp ON r.PreparedById = pp.Id
       LEFT JOIN personnel pv ON r.VerifiedById = pv.Id
       ${where} ORDER BY r.DateDeposit DESC, r.Id DESC LIMIT ? OFFSET ?`,
      [...params, pageSize, offset]
    );
    return { success: true, data: rows, total, page, pageSize, totalPages: Math.ceil(total / pageSize) };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('remittances:get', async (event, { id }) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  try {
    const pool = db.getPool();
    const [remittances] = await pool.execute(
      `SELECT r.*, b.Name as BranchName, b.Address as BranchAddress,
        pp.FullName as PreparedByName, pv.FullName as VerifiedByName
       FROM remittances r
       LEFT JOIN branches b ON r.BranchId = b.Id
       LEFT JOIN personnel pp ON r.PreparedById = pp.Id
       LEFT JOIN personnel pv ON r.VerifiedById = pv.Id
       WHERE r.Id = ?`, [id]
    );
    if (remittances.length === 0) return { success: false, error: 'Remittance not found' };
    const [details] = await pool.execute('SELECT * FROM remittance_details WHERE RemittanceId = ?', [id]);
    return { success: true, data: { ...remittances[0], details } };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('remittances:getMonthlySlip', async (event, { month, remittanceNo } = {}) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  try {
    const pool = db.getPool();
    let where = "r.Status = 'Completed'";
    const params = [];
    if (remittanceNo) {
      where += ' AND r.RemittanceNo = ?';
      params.push(remittanceNo);
    } else if (month) {
      where += ' AND TO_CHAR(r.DateDeposit,\'YYYY-MM\') = ?';
      params.push(month);
    } else {
      return { success: false, error: 'Month or RemittanceNo required' };
    }
    const [remitRows] = await pool.execute(
      `SELECT r.*, b.Name as BranchName, b.Address as BranchAddress,
              pp.FullName as PreparedByName, pv.FullName as VerifiedByName
       FROM remittances r
       LEFT JOIN branches b ON r.BranchId = b.Id
       LEFT JOIN personnel pp ON r.PreparedById = pp.Id
       LEFT JOIN personnel pv ON r.VerifiedById = pv.Id
       WHERE ${where} ORDER BY r.DateDeposit DESC LIMIT 1`,
      params
    );
    if (remitRows.length === 0) return { success: false, error: 'No completed remittance found' };
    const remit = remitRows[0];
    const [details] = await pool.execute(
      `SELECT rd.*, m.full_name
       FROM remittance_details rd
       LEFT JOIN members m ON rd.MemberId = m.Id
       WHERE rd.RemittanceId = ?
       ORDER BY
         CASE
           WHEN m.full_name LIKE '%,%' THEN TRIM(split_part(m.full_name, ',', 1))
           ELSE COALESCE(substring(trim(m.full_name) from '\\S+$'), '')
         END ASC,
         m.full_name ASC`,
      [remit.Id]
    );
    return { success: true, data: { ...remit, details } };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

async function getCommissionConfigSql(conn) {
  try {
    const [rows] = await conn.execute('SELECT MFThreshold, COMAmount, COMAmountAlt, AltThreshold FROM commission_config LIMIT 1');
    if (rows.length > 0) {
      return BusinessRules.normalizeConfig(rows[0]);
    }
  } catch (_) { /* ignore */ }
  return BusinessRules.normalizeConfig(null);
}

// Server-side mirror of the renderer's calcCOM, so stored totals cannot be forged.
// Commission rule (two-tier, amount-based): MF = 350 → ₱120, MF = 250 → ₱100.
// Delegates to the shared business-rules module so server and client can never diverge.
function calcComServer(mf, msc, paymentPurpose, cfg) {
  return BusinessRules.calcCommission(mf, msc, paymentPurpose, cfg);
}

ipcMain.handle('remittances:save', async (event, { remittance, details }) => {
  try {
    const g = authGuard(event);
    if (!g.ok) return { success: false, error: g.error };
    const userId = g.session.userId || null;
    if (!remittance || typeof remittance !== 'object') return { success: false, error: 'Invalid remittance data' };
    if (!Array.isArray(details)) return { success: false, error: 'Invalid remittance details' };
    const pool = db.getPool();
    const locked = await rejectIfLocked(pool);
    if (locked) return locked;
    const conn = await pool.getConnection();
    const isNewRemittance = !remittance.Id;
    try {
      await conn.beginTransaction();
      const status = remittance.Status || 'Draft';
      const statusCompleted = status === 'Completed';
      // One installation-mode read per save: branch renewals use a 0 ledger
      // cutoff, while the Main Office keeps the legacy ids 1-10 exclusion.
      const saveMode = await InstallationMode.loadInstallationMode(conn);
      // Members that already had renewal/commission applied in a prior save of this remittance.
      // Only preload when the stored remittance was already Completed — a re-saved Draft (or
      // Draft->Completed) must not skip renewal, since no renewal was applied while it was a Draft.
      const alreadyProcessedMembers = new Set();
if (remittance.Id) {
        const [storedRemit] = await conn.execute('SELECT Status FROM remittances WHERE Id = ?', [remittance.Id]);
        const storedCompleted = storedRemit.length > 0 && storedRemit[0].Status === 'Completed';
        const [existingDetails] = await conn.execute('SELECT DISTINCT MemberId FROM remittance_details WHERE RemittanceId = ?', [remittance.Id]);
        for (const ed of existingDetails) {
          if (ed.MemberId != null && storedCompleted) alreadyProcessedMembers.add(ed.MemberId);
        }
        await conn.execute(`UPDATE remittances SET DateDeposit=?,TotalDeposit=?,BranchId=?,PreparedBy=?,PreparedById=?,VerifiedBy=?,VerifiedById=?,Status=?,UpdatedAt=NOW() WHERE Id=?`,
          [remittance.DateDeposit || null, remittance.TotalDeposit || null, remittance.BranchId || null, remittance.PreparedBy || '', remittance.PreparedById || null, remittance.VerifiedBy || '', remittance.VerifiedById || null, status, remittance.Id]);
        await conn.execute('DELETE FROM remittance_details WHERE RemittanceId = ?', [remittance.Id]);
        await conn.execute('DELETE FROM commission_transactions WHERE RemittanceId = ?', [remittance.Id]);
      } else {
        const numberingProfile = await getSyncNumberingProfile(conn);
        let remittanceNo;
        if (numberingProfile) {
          remittanceNo = await syncNumbering.nextRemittanceNo(
            conn,
            numberingProfile.branchId,
            new Date()
          );
        } else {
          const [rows] = await conn.execute("SELECT CONCAT('REM-',TO_CHAR(CURRENT_DATE,'YYYYMM'),'-',LPAD((COALESCE(MAX(CAST(RIGHT(\"RemittanceNo\",4) AS INTEGER)),0)+1)::text,4,'0')) as \"newNo\" FROM remittances WHERE \"RemittanceNo\" LIKE CONCAT('REM-',TO_CHAR(CURRENT_DATE,'YYYYMM'),'-%')");
          remittanceNo = rows[0].newNo;
        }
        remittance.RemittanceNo = remittanceNo;
        const [result] = await conn.execute(`INSERT INTO remittances (RemittanceNo,DateDeposit,TotalDeposit,BranchId,PreparedBy,PreparedById,VerifiedBy,VerifiedById,CreatedBy,Status) VALUES (?,?,?,?,?,?,?,?,?,?)`,
          [remittanceNo, remittance.DateDeposit || null, remittance.TotalDeposit || null, remittance.BranchId || null, remittance.PreparedBy || '', remittance.PreparedById || null, remittance.VerifiedBy || '', remittance.VerifiedById || null, userId, status]);
        remittance.Id = result.insertId;
      }
      const renewedMembers = new Set();
      const renewalResults = [];
      const cfg = await getCommissionConfigSql(conn);
      let netTotal = 0;
      for (const d of details) {
        let mf = parseFloat(d.MF) || 0;
        const msc = parseFloat(d.MSC) || 0;
        const hda = parseFloat(d.HDA) || 0;
        const savings = parseFloat(d.Savings) || 0;
        // Defense-in-depth: MF must be 0 for MSC-only or HDA-only remittances
        if (d.paymentPurpose === 'msc' || d.paymentPurpose === 'hda') mf = 0;
        const [matchingMembers] = await conn.execute(
          'SELECT Id, full_name, sales_coordinator_id, mf_locked, mf_locked_amount FROM members WHERE af_no = ?',
          [d.AFNo]
        );
        const memberId = matchingMembers.length > 0 ? matchingMembers[0].Id : null;
        const salesCoordinatorId = matchingMembers.length > 0 ? matchingMembers[0].sales_coordinator_id : null;
        // Server-side MF lock: once a member's fee is locked after the 1st
        // renewal, normal remittance entry can neither change nor omit it.
        if (memberId && matchingMembers[0].mf_locked) {
          const lockedMf = Number(matchingMembers[0].mf_locked_amount) || 0;
          if (lockedMf > 0) {
            if (mf > 0 && Math.abs(mf - lockedMf) > 0.01) {
              throw new Error(`Membership fee for ${d.MemberName || d.AFNo || 'this member'} is locked at ₱${lockedMf.toFixed(2)} and cannot be changed.`);
            }
            if (d.paymentPurpose === 'mf' || d.paymentPurpose === 'both') mf = lockedMf;
          }
        }
        const total = Math.round((mf + msc + hda) * 100) / 100;
        const com = calcComServer(mf, msc, d.paymentPurpose, cfg);
        const netDeposit = Math.round((total - com) * 100) / 100;
        netTotal = Math.round((netTotal + netDeposit) * 100) / 100;
        const [detailResult] = await conn.execute(`INSERT INTO remittance_details (RemittanceId,MemberId,AFNo,MemberName,SalesCoordinator,MF,MSC,HDA,Savings,Total,COM,NetDeposit) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          [remittance.Id, memberId, d.AFNo || '', d.MemberName || '', d.SalesCoordinator || '', mf, msc, hda, savings, total, com, netDeposit]);
        const detailId = detailResult.insertId;
        // Audit log for HDA payment
        if (hda > 0 && memberId) {
          try {
            await logAudit(conn, userId || null, 'HDA Payment', `HDA payment of ₱${hda.toFixed(2)} for ${d.MemberName || 'Unknown'} (${d.AFNo || ''}).`);
          } catch (_) { /* ignore */ }
        }
        // Generate commission for MSC deposits (only for completed remittances)
        if (statusCompleted && msc > 0 && memberId) {
          const [existingCount] = await conn.execute(
            "SELECT COUNT(*) as cnt FROM commission_transactions WHERE MemberId = ? AND Status = 'Completed' AND RemittanceId != ?",
            [memberId, remittance.Id]
          );
          const priorDeposits = existingCount[0].cnt;
          const commissionAmount = BusinessRules.calcMscCommission(msc, priorDeposits);
          const netMsc = msc - commissionAmount;
          await conn.execute(
            `INSERT INTO commission_transactions (SalesCoordinatorId,MemberId,RemittanceId,RemittanceDetailId,MSCAmount,CommissionRate,CommissionAmount,NetMSCAmount,TransactionDate,EncoderId,Status,MSCDepositCount)
             VALUES (?,?,?,?,?,5.00,?,?,?,?,?,?)`,
            [salesCoordinatorId, memberId, remittance.Id, detailId, msc, commissionAmount, netMsc, remittance.DateDeposit || new Date(), remittance.CreatedBy || userId, 'Completed', priorDeposits + 1]
          );
        }
        // Check for qualifying renewal (MF = 250 or 350) — only once per member per completed save
        if (statusCompleted && memberId && BusinessRules.isQualifyingMF(mf)) {
          if (!alreadyProcessedMembers.has(memberId) && !renewedMembers.has(memberId)) {
            renewedMembers.add(memberId);
            const renewalResult = await handleMemberRenewal(memberId, conn, {
              remittanceId: remittance.Id,
              remittanceDetailId: detailId,
              mf,
              dateDeposit: remittance.DateDeposit || fmtLocal()
            }, { isMainOffice: saveMode.isMainOffice });
            if (renewalResult) renewalResults.push(renewalResult);
          }
        }
      }
      // Clear pending remittances for all members in this remittance
      for (const d of details) {
        if (d.AFNo) {
          const [m] = await conn.execute('SELECT Id FROM members WHERE af_no = ?', [d.AFNo]);
          if (m.length > 0) {
            await conn.execute('DELETE FROM pending_remittances WHERE member_id = ?', [m[0].Id]);
          }
        }
      }
      // Store the server-computed net deposit total (never trust the renderer)
      await conn.execute('UPDATE remittances SET TotalDeposit = ? WHERE Id = ?', [netTotal, remittance.Id]);
      await SyncWrite.recordRemittanceWrite(conn, {
        localId: remittance.Id,
        operation: isNewRemittance ? 'INSERT' : 'UPDATE',
        actorUserId: userId,
      });
      // Renewal events follow the remittance aggregate so the ledger row can
      // resolve its remittance UUID on the receiving installation. The member
      // snapshot follows the ledger row and carries the final renewal dates,
      // MF lock, and honorary-year state from this save.
      for (const renewal of renewalResults) {
        if (renewal.renewalId) {
          await SyncWrite.recordEntityWrite(conn, {
            entityType: 'member_renewal',
            localId: renewal.renewalId,
            operation: 'INSERT',
            actorUserId: userId,
          });
        }
        await SyncWrite.recordEntityWrite(conn, {
          entityType: 'member',
          localId: renewal.memberId,
          operation: 'UPDATE',
          actorUserId: userId,
        });
      }
      // Notify: remittance submitted
      try {
        const remittanceNo = remittance.RemittanceNo || (remittance.Id ? `REM-${remittance.Id}` : 'New');
        await conn.execute(
          "INSERT INTO notifications (member_id, type, title, message, priority, entity_type, entity_id) VALUES (NULL, 'remittance_submitted', 'Remittance Submitted', ?, 'info', 'remittance', ?)",
          [`Remittance ${remittanceNo} submitted. Total: ₱${netTotal.toFixed(2)}.`, remittance.Id]
        );
      } catch (_) { /* ignore */ }
      // Audit log: commission generated
      try {
        const [comms] = await conn.execute(
          "SELECT COUNT(*) as cnt, COALESCE(SUM(CommissionAmount),0) as total FROM commission_transactions WHERE RemittanceId = ? AND Status = 'Completed' AND CommissionAmount > 0",
          [remittance.Id]
        );
        if (comms.length > 0 && comms[0].cnt > 0) {
          await logAudit(conn, userId || null, 'Commission Generated', `${comms[0].cnt} commission(s) generated for Remittance #${remittance.RemittanceNo || remittance.Id}, total: ₱${parseFloat(comms[0].total).toFixed(2)}`);
        }
      } catch (_) { /* ignore */ }

      await conn.commit();
      await logDataChange(conn, 'remittance', remittance.Id, isNewRemittance ? 'create' : 'update', userId || null);
      broadcastDataChanged();
      return { success: true, id: remittance.Id };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('remittances:delete', async (event, { id }) => {
  try {
    const g = authGuard(event, ['Admin', 'Branch Manager']);
    if (!g.ok) return { success: false, error: g.error };
    const pool = db.getPool();
    const locked = await rejectIfLocked(pool);
    if (locked) return locked;
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const syncContext = await SyncDelete.getDeletionContext(conn);
      if (syncContext.schemaEnabled) {
        const [headerRows] = await conn.execute(
          'SELECT sync_uuid FROM remittances WHERE "Id" = ?', [id]
        );
        const [detailRows] = await conn.execute(
          'SELECT sync_uuid FROM remittance_details WHERE "RemittanceId" = ?', [id]
        );
        const cancellable = [
          ...headerRows.map((row) => row.sync_uuid),
          ...detailRows.map((row) => row.sync_uuid),
        ].filter(Boolean);
        await SyncDelete.prepareDeletion(conn, { cancellable });
      }
      // Reverse commissions: mark as Reversed and log
      const [commissions] = await conn.execute(
        "SELECT ct.*, COALESCE(u.FullName, 'System') as EncoderName FROM commission_transactions ct LEFT JOIN users u ON ct.EncoderId = u.Id WHERE ct.RemittanceId = ? AND ct.Status = 'Completed'",
        [id]
      );
      if (commissions.length > 0) {
        await conn.execute(
          "UPDATE commission_transactions SET Status = 'Reversed', UpdatedAt = NOW() WHERE RemittanceId = ? AND Status = 'Completed'",
          [id]
        );
        // Log audit for commission reversals
        try {
          for (const c of commissions) {
            await logAudit(conn, null, 'Commission Reversed', `Commission reversed: ₱${parseFloat(c.CommissionAmount).toFixed(2)} for Remittance #${id}, Member #${c.MemberId}. Reversed by system on remittance deletion.`);
          }
        } catch (_) {}
      }
      // Reverse member renewal attribution if this completed remittance triggered it
      const [remitRows] = await conn.execute('SELECT DateDeposit, Status FROM remittances WHERE Id = ?', [id]);
      const remitStatus = remitRows.length > 0 ? remitRows[0].Status : null;
      if (remitStatus === 'Completed') {
        const [detailRows] = await conn.execute('SELECT DISTINCT MemberId FROM remittance_details WHERE RemittanceId = ? AND MemberId IS NOT NULL', [id]);
        for (const d of detailRows) {
          const [m] = await conn.execute('SELECT renewal_date, last_renewed_date FROM members WHERE Id = ?', [d.MemberId]);
          if (m.length === 0 || !m[0].renewal_date) continue;
          // Only reverse if no other completed remittance for this member happened on/after the renewal
          const [later] = await conn.execute(
            "SELECT COUNT(*) as cnt FROM remittance_details rd2 JOIN remittances r2 ON rd2.RemittanceId = r2.Id WHERE rd2.MemberId = ? AND r2.Id != ? AND r2.Status = 'Completed' AND r2.DateDeposit >= ?",
            [d.MemberId, id, m[0].last_renewed_date || m[0].renewal_date]
          );
          if (later[0].cnt > 0) continue;
          await conn.execute(
            "UPDATE members SET renewal_date = renewal_date - INTERVAL '1 year', last_renewed_date = NULL WHERE Id = ?",
            [d.MemberId]
          );
        }
      }
      await conn.execute('DELETE FROM remittance_details WHERE RemittanceId = ?', [id]);
      await conn.execute('DELETE FROM remittances WHERE Id = ?', [id]);
      await conn.commit();
      await logDataChange(conn, 'remittance', id, 'delete', g.session.userId || null);
      broadcastDataChanged();
      return { success: true };
    } catch (txErr) {
      await conn.rollback();
      throw txErr;
    } finally {
      conn.release();
    }
  } catch (error) {
    const blocked = syncDeleteFailure(error);
    if (blocked) return blocked;
    return { success: false, error: maskSqlError(error) };
  }
});

// ===== PENDING REMITTANCE IPC HANDLERS =====

ipcMain.handle('remittances:getPending', async (event) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  try {
    const pool = db.getPool();
    const [rows] = await pool.execute(
      `SELECT p.*, m.af_no, m.full_name, m.registration_date, m.membership_status
       FROM pending_remittances p
       JOIN members m ON p.member_id = m.Id
       ORDER BY p.created_at ASC`
    );
    return { success: true, data: rows };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('remittances:addPending', async (event, { memberId }) => {
  try {
    const g = authGuard(event);
    if (!g.ok) return { success: false, error: g.error };
    const pool = db.getPool();
    const locked = await rejectIfLocked(pool);
    if (locked) return locked;
    const [existing] = await pool.execute('SELECT Id FROM pending_remittances WHERE member_id = ?', [memberId]);
    if (existing.length > 0) return { success: true };
    await pool.execute('INSERT INTO pending_remittances (member_id) VALUES (?)', [memberId]);
    const [m] = await pool.execute('SELECT full_name FROM members WHERE Id = ?', [memberId]);
    if (m.length > 0) {
      await pool.execute(
        "INSERT INTO notifications (member_id, type, title, message, priority) VALUES (?, 'member_pending_remittance', 'Pending Remittance', ?, 'reminder')",
        [memberId, `${m[0].full_name} has been added to the pending remittance list.`]
      );
    }
    return { success: true };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('remittances:removePending', async (event, { id }) => {
  try {
    const g = authGuard(event);
    if (!g.ok) return { success: false, error: g.error };
    const pool = db.getPool();
    const locked = await rejectIfLocked(pool);
    if (locked) return locked;
    await pool.execute('DELETE FROM pending_remittances WHERE Id = ?', [id]);
    return { success: true };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('remittances:removePendingByMemberId', async (event, { memberId }) => {
  try {
    const g = authGuard(event);
    if (!g.ok) return { success: false, error: g.error };
    const pool = db.getPool();
    const locked = await rejectIfLocked(pool);
    if (locked) return locked;
    await pool.execute('DELETE FROM pending_remittances WHERE member_id = ?', [memberId]);
    return { success: true };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('remittances:isPending', async (event, { memberId } = {}) => {
  try {
    const g = authGuard(event);
    if (!g.ok) return { success: false, error: g.error };
    const [rows] = await db.getPool().execute('SELECT Id FROM pending_remittances WHERE member_id = ?', [memberId]);
    return { success: true, data: rows[0] || null };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

// ===== REMITTANCE DASHBOARD SUMMARY =====

ipcMain.handle('remittances:dashboard-summary', async (event, { period, startDate, endDate }) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  try {
    const pool = db.getPool();
    const now = new Date();
    let start, end, prevStart, prevEnd;

    switch (period) {
      case 'today':
        start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        end = new Date(start);
        end.setDate(end.getDate() + 1);
        break;
      case 'week':
        start = new Date(now);
        start.setDate(start.getDate() - start.getDay() + (start.getDay() === 0 ? -6 : 1));
        start.setHours(0, 0, 0, 0);
        end = new Date(start);
        end.setDate(end.getDate() + 7);
        break;
      case 'month':
        start = new Date(now.getFullYear(), now.getMonth(), 1);
        end = new Date(now.getFullYear(), now.getMonth() + 1, 1);
        break;
      case 'quarter':
        const q = Math.floor(now.getMonth() / 3);
        start = new Date(now.getFullYear(), q * 3, 1);
        end = new Date(now.getFullYear(), (q + 1) * 3, 1);
        break;
      case 'year':
        start = new Date(now.getFullYear(), 0, 1);
        end = new Date(now.getFullYear() + 1, 0, 1);
        break;
      case 'custom':
        start = new Date(startDate);
        end = new Date(endDate);
        end.setDate(end.getDate() + 1);
        break;
    }

    const periodMs = end - start;
    prevStart = new Date(start.getTime() - periodMs);
    prevEnd = new Date(start);

    // Format dates using LOCAL calendar components. Using toISOString() here is a
    // timezone bug: for the Philippine (+08:00) timezone a local midnight becomes the
    // previous day in UTC, so "today" ranges silently drifted to yesterday.
    const fmtLocal = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const fmtStart = fmtLocal(start);
    const fmtEnd = fmtLocal(end);
    const fmtPrevStart = fmtLocal(prevStart);
    const fmtPrevEnd = fmtLocal(prevEnd);

    const [aggRows] = await pool.execute(`
      SELECT
        COUNT(*) as transactionCount,
        COALESCE(SUM(TotalDeposit), 0) as totalCollection,
        CASE WHEN COUNT(*) > 0 THEN SUM(TotalDeposit) / COUNT(*) ELSE 0 END as avgTransaction
      FROM remittances
      WHERE Status = 'Completed' AND DateDeposit >= ? AND DateDeposit < ?
    `, [fmtStart, fmtEnd]);

    const [trendRows] = await pool.execute(`
      SELECT DateDeposit as date, COUNT(*) as transactions, SUM(TotalDeposit) as amount
      FROM remittances
      WHERE Status = 'Completed' AND DateDeposit >= ? AND DateDeposit < ?
      GROUP BY DateDeposit ORDER BY DateDeposit ASC
    `, [fmtStart, fmtEnd]);

    const [bdRows] = await pool.execute(`
      SELECT
        CASE
          WHEN rd.MF > 0 AND rd.MSC > 0 THEN 'New Registration'
          WHEN rd.MF > 0 AND (rd.MSC IS NULL OR rd.MSC = 0) THEN 'Renewal'
          WHEN (rd.MF IS NULL OR rd.MF = 0) AND rd.MSC > 0 THEN 'MSC Deposit'
          ELSE 'Other Collections'
        END as type,
        COUNT(*) as count,
        COALESCE(SUM(rd.Total), 0) as amount
      FROM remittance_details rd
      JOIN remittances r ON rd.RemittanceId = r.Id
      WHERE r.Status = 'Completed' AND r.DateDeposit >= ? AND r.DateDeposit < ?
      GROUP BY type
    `, [fmtStart, fmtEnd]);

    const [prevRows] = await pool.execute(`
      SELECT COALESCE(SUM(TotalDeposit), 0) as total
      FROM remittances
      WHERE Status = 'Completed' AND DateDeposit >= ? AND DateDeposit < ?
    `, [fmtPrevStart, fmtPrevEnd]);

    let targetAmount = 500000;
    try {
      const [settingRows] = await pool.execute(
        'SELECT SettingValue FROM app_settings WHERE SettingKey = ?',
        ['monthly_collection_target']
      );
      if (settingRows.length > 0 && settingRows[0].SettingValue) {
        const parsed = parseFloat(settingRows[0].SettingValue);
        if (!isNaN(parsed)) targetAmount = parsed;
      }
    } catch (e) {}

    if (period !== 'month') {
      targetAmount = prevRows[0].total * 1.1 || targetAmount;
    }

    return {
      success: true,
      data: {
        totalCollection: parseFloat(aggRows[0].totalCollection) || 0,
        transactionCount: parseInt(aggRows[0].transactionCount) || 0,
        avgTransaction: parseFloat(aggRows[0].avgTransaction) || 0,
        dailyTrend: trendRows.map(r => ({
          date: r.date instanceof Date ? fmtLocal(r.date) : String(r.date).slice(0, 10),
          transactions: parseInt(r.transactions) || 0,
          amount: parseFloat(r.amount) || 0
        })),
        breakdown: bdRows.map(r => ({
          type: r.type,
          count: parseInt(r.count) || 0,
          amount: parseFloat(r.amount) || 0
        })),
        previousTotal: parseFloat(prevRows[0].total) || 0,
        targetAmount: targetAmount,
        updatedAt: new Date().toISOString()
      }
    };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

// ===== COORDINATORS IPC HANDLERS =====

ipcMain.handle('coordinators:list', async (event, { type, page = 1, pageSize = 50, search } = {}) => {
  const g = authGuard(event, ['Admin', 'Branch Manager']);
  if (!g.ok) return { success: false, error: g.error };
  try {
    const pool = db.getPool();
    const coordType = type === 'barangay' || type === 'sales' ? type : 'barangay';
    const table = coordType === 'barangay' ? 'barangay_coordinators' : 'sales_coordinators';
    const nameField = coordType === 'barangay' ? 'BarangayAssigned' : 'AssignedArea';
    pageSize = Math.min(Math.max(1, pageSize || 50), 100000);
    const offset = Math.max(0, (page - 1)) * pageSize;
    let where = 'WHERE 1=1';
    const params = [];
    if (search) {
      where += ' AND (FullName LIKE ? OR ' + nameField + ' LIKE ? OR Email LIKE ?)';
      const s = `%${search}%`;
      params.push(s, s, s);
    }
    const [countRows] = await pool.execute(`SELECT COUNT(*) as total FROM ${table} ${where}`, params);
    const total = countRows[0].total;
    const [rows] = await pool.execute(`SELECT * FROM ${table} ${where} ORDER BY Id DESC LIMIT ? OFFSET ?`, [...params, pageSize, offset]);
    return { success: true, data: rows, total, page, pageSize, totalPages: Math.ceil(total / pageSize) };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('coordinators:save', async (event, { type, coordinator }) => {
  try {
    const g = authGuard(event, ['Admin', 'Branch Manager']);
    if (!g.ok) return { success: false, error: g.error };
    const pool = db.getPool();
    const locked = await rejectIfLocked(pool);
    if (locked) return locked;
    const coordType = type === 'barangay' || type === 'sales' ? type : 'barangay';
    const table = coordType === 'barangay' ? 'barangay_coordinators' : 'sales_coordinators';
    const areaField = coordType === 'barangay' ? 'BarangayAssigned' : 'AssignedArea';
    const entityType = coordType === 'barangay' ? 'barangay_coordinator' : 'sales_coordinator';
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      if (coordinator.Id) {
        const [old] = await conn.execute(`SELECT Status FROM ${table} WHERE Id = ?`, [coordinator.Id]);
        const areaValue = coordinator[areaField] != null ? coordinator[areaField] : (coordinator.AssignedArea || '');
        await conn.execute(`UPDATE ${table} SET FullName=?,${areaField}=?,ContactNumber=?,Email=?,ProfilePicture=?,Status=?,UpdatedAt=NOW() WHERE Id=?`,
          [coordinator.FullName, areaValue, coordinator.ContactNumber, coordinator.Email || '', coordinator.ProfilePicture || null, coordinator.Status || 'Active', coordinator.Id]);
        // Notify: coordinator status changed
        if (old.length > 0 && old[0].Status !== coordinator.Status) {
          const label = coordType === 'barangay' ? 'Barangay Coordinator' : 'Sales Coordinator';
          try {
            await conn.execute(
              "INSERT INTO notifications (member_id, type, title, message, priority, entity_type, entity_id) VALUES (NULL, 'coordinator_status_changed', 'Coordinator Status Changed', ?, 'info', 'coordinator', ?)",
              [`${label} ${coordinator.FullName} status changed from ${old[0].Status} to ${coordinator.Status}.`, coordinator.Id]
            );
          } catch (_) { /* ignore */ }
        }
        await SyncWrite.recordEntityWrite(conn, {
          entityType,
          localId: coordinator.Id,
          operation: 'UPDATE',
          actorUserId: g.session.userId || null,
        });
        await logDataChange(conn, entityType, coordinator.Id, 'update', g.session.userId || null);
        await conn.commit();
        broadcastDataChanged();
        return { success: true, id: coordinator.Id };
      } else {
        const areaValue = coordinator[areaField] != null ? coordinator[areaField] : (coordinator.AssignedArea || '');
        const [result] = await conn.execute(`INSERT INTO ${table} (FullName,${areaField},ContactNumber,Email,ProfilePicture,Status) VALUES (?,?,?,?,?,?)`,
          [coordinator.FullName, areaValue, coordinator.ContactNumber, coordinator.Email || '', coordinator.ProfilePicture || null, coordinator.Status || 'Active']);
        await SyncWrite.recordEntityWrite(conn, {
          entityType,
          localId: result.insertId,
          operation: 'INSERT',
          actorUserId: g.session.userId || null,
        });
        await logDataChange(conn, entityType, result.insertId, 'create', g.session.userId || null);
        await conn.commit();
        broadcastDataChanged();
        return { success: true, id: result.insertId };
      }
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('coordinators:delete', async (event, { type, id }) => {
  try {
    const g = authGuard(event, ['Admin', 'Branch Manager']);
    if (!g.ok) return { success: false, error: g.error };
    if (type !== 'barangay' && type !== 'sales') return { success: false, error: 'Invalid coordinator type' };
    const pool = db.getPool();
    const rejected = await rejectIfLocked(pool);
    if (rejected) return rejected;
    const table = type === 'barangay' ? 'barangay_coordinators' : 'sales_coordinators';
    const entityType = type === 'barangay' ? 'barangay_coordinator' : 'sales_coordinator';
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const syncContext = await SyncDelete.getDeletionContext(conn);
      if (syncContext.schemaEnabled) {
        const [rows] = await conn.execute(`SELECT sync_uuid FROM ${table} WHERE "Id" = ?`, [id]);
        const cancellable = rows.map((row) => row.sync_uuid).filter(Boolean);
        await SyncDelete.prepareDeletion(conn, { cancellable });
      }
      await conn.execute(`DELETE FROM ${table} WHERE "Id" = ?`, [id]);
      await conn.commit();
      await logDataChange(conn, entityType, id, 'delete', g.session.userId || null);
      broadcastDataChanged();
      return { success: true };
    } catch (txErr) {
      await conn.rollback();
      throw txErr;
    } finally {
      conn.release();
    }
  } catch (error) {
    const blocked = syncDeleteFailure(error);
    if (blocked) return blocked;
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('coordinators:active', async (event, { type } = {}) => {
  try {
    const g = authGuard(event);
    if (!g.ok) return { success: false, error: g.error };
    if (type !== 'barangay' && type !== 'sales') return { success: false, error: 'Invalid coordinator type' };
    const table = type === 'barangay' ? 'barangay_coordinators' : 'sales_coordinators';
    const [rows] = await db.getPool().execute(`SELECT * FROM ${table} WHERE Status = 'Active'`);
    return { success: true, data: rows };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

// ===== COMMISSION TRANSACTION IPC HANDLERS =====

ipcMain.handle('commissions:getByCoordinator', async (event, { coordinatorId, page = 1, pageSize = 25, search, month, year, dateFrom, dateTo, barangay, municipality }) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  try {
    const pool = db.getPool();
    pageSize = Math.min(Math.max(1, pageSize || 25), 200);
    const offset = Math.max(0, (page - 1)) * pageSize;
    let where = 'WHERE ct.SalesCoordinatorId = ? AND ct.Status = \'Completed\'';
    const params = [coordinatorId];
    if (search) {
      where += ' AND (m.full_name LIKE ? OR m.af_no LIKE ? OR r.RemittanceNo LIKE ?)';
      const s = `%${search}%`;
      params.push(s, s, s);
    }
    if (month) { where += ' AND EXTRACT(MONTH FROM ct.TransactionDate)::int = ?'; params.push(parseInt(month)); }
    if (year) { where += ' AND EXTRACT(YEAR FROM ct.TransactionDate)::int = ?'; params.push(parseInt(year)); }
    if (dateFrom) { where += ' AND ct.TransactionDate >= ?'; params.push(dateFrom); }
    if (dateTo) { where += ' AND ct.TransactionDate <= ?'; params.push(dateTo); }
    if (barangay) { where += ' AND m.barangay_id = ?'; params.push(parseInt(barangay)); }
    if (municipality) { where += ' AND m.municipality_id = ?'; params.push(parseInt(municipality)); }
    const [countRows] = await pool.execute(
      `SELECT COUNT(*) as total FROM commission_transactions ct
       LEFT JOIN members m ON ct.MemberId = m.Id
       LEFT JOIN remittances r ON ct.RemittanceId = r.Id
       ${where}`, params);
    const total = countRows[0].total;
    const [rows] = await pool.execute(
      `SELECT ct.*, m.full_name as MemberName, m.af_no, r.RemittanceNo,
              COALESCE(u.FullName, 'System') as EncoderName
       FROM commission_transactions ct
       LEFT JOIN members m ON ct.MemberId = m.Id
       LEFT JOIN remittances r ON ct.RemittanceId = r.Id
       LEFT JOIN users u ON ct.EncoderId = u.Id
       ${where}
       ORDER BY ct.TransactionDate DESC, ct.Id DESC
       LIMIT ? OFFSET ?`, [...params, pageSize, offset]);
    return { success: true, data: rows, total, page, pageSize, totalPages: Math.ceil(total / pageSize) };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('commissions:getCoordinatorSummary', async (event, { coordinatorId }) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  try {
    const pool = db.getPool();
    const [totals] = await pool.execute(
      `SELECT
         COUNT(DISTINCT ct.MemberId) as totalMembersManaged,
         COUNT(DISTINCT ct.RemittanceId) as totalRemittancesProcessed,
         COALESCE(SUM(ct.MSCAmount), 0) as totalMSCCollected,
         COALESCE(SUM(ct.CommissionAmount), 0) as totalCommissionEarned,
         COALESCE(SUM(CASE WHEN TO_CHAR(ct.TransactionDate, 'YYYY-MM') = TO_CHAR(CURRENT_DATE, 'YYYY-MM') THEN ct.CommissionAmount ELSE 0 END), 0) as currentMonthCommission,
         COALESCE(SUM(CASE WHEN EXTRACT(YEAR FROM ct.TransactionDate)::int = EXTRACT(YEAR FROM CURRENT_DATE)::int THEN ct.CommissionAmount ELSE 0 END), 0) as yearToDateCommission,
         COALESCE(SUM(ct.CommissionAmount), 0) as lifetimeCommission,
         COALESCE(SUM(ct.MSCAmount), 0) as lifetimeMSC
       FROM commission_transactions ct
       WHERE ct.SalesCoordinatorId = ? AND ct.Status = 'Completed'`,
      [coordinatorId]
    );
    return { success: true, data: totals[0] };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('commissions:getCoordinatorTotals', async (event, { coordinatorId, search, month, year, dateFrom, dateTo, barangay, municipality }) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  try {
    const pool = db.getPool();
    let where = 'WHERE ct.SalesCoordinatorId = ? AND ct.Status = \'Completed\'';
    const params = [coordinatorId];
    if (search) {
      where += ' AND (m.full_name LIKE ? OR m.af_no LIKE ? OR r.RemittanceNo LIKE ?)';
      const s = `%${search}%`;
      params.push(s, s, s);
    }
    if (month) { where += ' AND EXTRACT(MONTH FROM ct.TransactionDate)::int = ?'; params.push(parseInt(month)); }
    if (year) { where += ' AND EXTRACT(YEAR FROM ct.TransactionDate)::int = ?'; params.push(parseInt(year)); }
    if (dateFrom) { where += ' AND ct.TransactionDate >= ?'; params.push(dateFrom); }
    if (dateTo) { where += ' AND ct.TransactionDate <= ?'; params.push(dateTo); }
    if (barangay) { where += ' AND m.barangay_id = ?'; params.push(parseInt(barangay)); }
    if (municipality) { where += ' AND m.municipality_id = ?'; params.push(parseInt(municipality)); }
    const [totals] = await pool.execute(
      `SELECT
         COALESCE(SUM(ct.MSCAmount), 0) as totalMSCProcessed,
         COALESCE(SUM(ct.CommissionAmount), 0) as totalCommissionEarned,
         CASE WHEN COUNT(*) > 0 THEN COALESCE(SUM(ct.CommissionAmount), 0) / COUNT(*) ELSE 0 END as avgCommissionPerRemittance,
         COUNT(*) as totalTransactions
       FROM commission_transactions ct
       LEFT JOIN members m ON ct.MemberId = m.Id
       LEFT JOIN remittances r ON ct.RemittanceId = r.Id
       ${where}`, params);
    return { success: true, data: totals[0] };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

// ===== DEATH CASE IPC HANDLERS =====

ipcMain.handle('deathcases:list', async (event) => {
  try {
    const g = authGuard(event);
    if (!g.ok) return { success: false, error: g.error };
    const [rows] = await db.getPool().execute(
      `SELECT dc.*, m.full_name as MemberName FROM death_cases dc
       LEFT JOIN members m ON dc.MemberId = m.Id ORDER BY dc.Id DESC`);
    return { success: true, data: rows };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('deathcases:process', async (event, { memberId, deceasedName, dateOfDeath, causeOfDeath, beneficiary, processedBy }) => {
  try {
    const g = authGuard(event, ['Admin', 'Branch Manager']);
    if (!g.ok) return { success: false, error: g.error };
    const pool = db.getPool();
    const locked = await rejectIfLocked(pool);
    if (locked) return locked;
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      // Batch deductions belong to the installation's own branch. A legacy or
      // unconfigured database has no complete profile and keeps the original
      // all-active behavior.
      const mode = await InstallationMode.loadInstallationMode(conn);
      const scopeBranchId = mode.completeProfile ? mode.branchId : null;
      const scopeSql = scopeBranchId == null ? '' : ' AND branch_id = ?';
      const scopeParams = scopeBranchId == null ? [] : [scopeBranchId];
      const [activeRows] = await conn.execute(
        "SELECT COUNT(*) as cnt FROM members WHERE member_status='Active'" + scopeSql,
        scopeParams
      );
      const totalMembers = activeRows[0].cnt;
      const amountPerMember = 5;
      const totalDeduction = totalMembers * amountPerMember;
      // Calculate death benefit based on registration date
      const [memberRow] = await conn.execute(
        'SELECT registration_date, membership_status, branch_id FROM members WHERE Id = ?',
        [memberId]
      );
      if (scopeBranchId != null &&
          (memberRow.length === 0 || Number(memberRow[0].branch_id) !== scopeBranchId)) {
        await conn.rollback();
        return {
          success: false,
          error: 'This member belongs to another branch. Record the death case in the branch that owns the member.',
        };
      }
      const benefitAmount = memberRow.length > 0
        ? calculateDeathBenefit(memberRow[0].registration_date, dateOfDeath, memberRow[0].membership_status)
        : 0;
      const [dcResult] = await conn.execute(`INSERT INTO death_cases (MemberId,DeceasedName,DateOfDeath,CauseOfDeath,Beneficiary,TotalMembersAffected,TotalDeduction,BenefitAmount,ProcessedBy)
        VALUES (?,?,?,?,?,?,?,?,?)`, [memberId, deceasedName || '', dateOfDeath || null, causeOfDeath || null, beneficiary || '', totalMembers, totalDeduction, benefitAmount, processedBy]);
      await conn.execute(
        'INSERT INTO damayan_deductions (DeathCaseId,MemberId,Amount) SELECT ?, Id, ? FROM members WHERE member_status = ?' + scopeSql,
        [dcResult.insertId, amountPerMember, 'Active', ...scopeParams]
      );
      await SyncWrite.recordEntityWrite(conn, {
        entityType: 'death_case',
        localId: Number(dcResult.insertId),
        operation: 'INSERT',
        actorUserId: g.session.userId || null,
      });

      // Notify: death case filed & benefit processed
      try {
        await conn.execute(
          "INSERT INTO notifications (member_id, type, title, message, priority) VALUES (?, 'death_case_filed', 'Death Case Filed', ?, 'critical')",
          [memberId, `A death case has been filed for ${deceasedName}. Benefit: ₱${benefitAmount.toFixed(2)}. Cause: ${causeOfDeath || 'N/A'}.`]
        );
        await conn.execute(
          "INSERT INTO notifications (member_id, type, title, message, priority) VALUES (?, 'benefit_processed', 'Death Benefit Processed', ?, 'info')",
          [memberId, `Death benefit of ₱${benefitAmount.toFixed(2)} has been processed for ${deceasedName}. Deduction of ₱${totalDeduction.toFixed(2)} applied to ${totalMembers} active members.`]
        );
      } catch (_) { /* ignore */ }

      await conn.commit();
      await logDataChange(conn, 'death_case', dcResult.insertId, 'create', g.session.userId || null);
      broadcastDataChanged();
      return { success: true, id: dcResult.insertId, totalDeduction, benefitAmount, membersAffected: totalMembers };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('deduction:bulk', async (event, { quantity, reason, month, processedBy }) => {
  try {
    const g = authGuard(event, ['Admin', 'Branch Manager']);
    if (!g.ok) return { success: false, error: g.error };
    const pool = db.getPool();
    const locked = await rejectIfLocked(pool);
    if (locked) return locked;
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const qty = parseInt(quantity, 10);
      if (!Number.isFinite(qty) || qty < 1) {
        await conn.rollback();
        return { success: false, error: 'Quantity must be a whole number of at least 1.' };
      }
      const amountPerMember = qty * 5;
      const monthStr = /^\d{4}-\d{2}$/.test(String(month || '')) ? String(month) : '';
      const mode = await InstallationMode.loadInstallationMode(conn);
      const scopeBranchId = mode.completeProfile ? mode.branchId : null;
      let where = monthStr
        ? "WHERE member_status='Active' AND TO_CHAR(registration_date, 'YYYY-MM') = ?"
        : "WHERE member_status='Active'";
      const whereParams = monthStr ? [monthStr] : [];
      if (scopeBranchId != null) {
        where += ' AND branch_id = ?';
        whereParams.push(scopeBranchId);
      }
      const [activeRows] = await conn.execute(`SELECT COUNT(*) as cnt FROM members ${where}`, whereParams);
      const totalMembers = activeRows[0].cnt;
      const totalDeduction = totalMembers * amountPerMember;
      const periodLabel = monthStr ? ` (${monthStr})` : '';
      const [dcResult] = await conn.execute(`INSERT INTO death_cases (MemberId,DeceasedName,DateOfDeath,CauseOfDeath,Beneficiary,TotalMembersAffected,TotalDeduction,ProcessedBy)
        VALUES (NULL,?,NULL,'Bulk Deduction','',?,?,?)`, [reason || `Bulk (${qty} \u00d7 \u20B15)${periodLabel}`, totalMembers, totalDeduction, processedBy]);
      await conn.execute(`INSERT INTO damayan_deductions (DeathCaseId,MemberId,Amount) SELECT ?, Id, ? FROM members ${where}`, [dcResult.insertId, amountPerMember, ...whereParams]);
      await SyncWrite.recordEntityWrite(conn, {
        entityType: 'death_case',
        localId: Number(dcResult.insertId),
        operation: 'INSERT',
        actorUserId: g.session.userId || null,
      });

      // Notify: bulk deduction processed
      try {
        await conn.execute(
          "INSERT INTO notifications (member_id, type, title, message, priority, entity_type, entity_id) VALUES (NULL, 'death_deduction_processed', 'Bulk Deduction Processed', ?, 'info', 'death_case', ?)",
          [`Bulk deduction (${qty} × ₱5.00 = ₱${amountPerMember.toFixed(2)} per member) processed${periodLabel}. Total: ₱${totalDeduction.toFixed(2)} applied to ${totalMembers} active member(s). Reason: ${reason || 'N/A'}.`, dcResult.insertId]
        );
      } catch (_) { /* ignore */ }

      await conn.commit();
      await logDataChange(conn, 'death_case', dcResult.insertId, 'create', g.session.userId || null);
      broadcastDataChanged();
      return { success: true, id: dcResult.insertId, totalDeduction, membersAffected: totalMembers };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

// ===== INDIVIDUAL DEDUCTION IPC HANDLER =====
ipcMain.handle('deduction:individual', async (event, { memberId, amount, reason, processedBy }) => {
  try {
    const g = authGuard(event, ['Admin', 'Branch Manager']);
    if (!g.ok) return { success: false, error: g.error };
    const pool = db.getPool();
    const locked = await rejectIfLocked(pool);
    if (locked) return locked;

    // Validate member exists and is active
    const [member] = await pool.execute('SELECT Id, full_name, af_no, branch_id FROM members WHERE Id = ? AND member_status = \'Active\'', [memberId]);
    if (!member.length) return { success: false, error: 'Member not found or not active' };
    // Individual deductions follow the same branch rule as the bulk runs: the
    // owning branch records the deduction.
    const mode = await InstallationMode.loadInstallationMode(pool);
    if (mode.completeProfile && Number(member[0].branch_id) !== mode.branchId) {
      return {
        success: false,
        error: 'This member belongs to another branch. Record the deduction in the branch that owns the member.',
      };
    }
    if (!amount || amount <= 0) return { success: false, error: 'Amount must be greater than 0' };

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      // Create death_cases record (type: Individual Deduction)
      const [dcResult] = await conn.execute(
        `INSERT INTO death_cases (MemberId, DeceasedName, DateOfDeath, CauseOfDeath, Beneficiary, TotalMembersAffected, TotalDeduction, ProcessedBy)
         VALUES (?, ?, NOW(), 'Individual Deduction', '', 1, ?, ?)`,
        [memberId, member[0].full_name, amount, processedBy]
      );
      // Insert deduction for this member only
      await conn.execute(
        'INSERT INTO damayan_deductions (DeathCaseId, MemberId, Amount) VALUES (?, ?, ?)',
        [dcResult.insertId, memberId, amount]
      );
      await SyncWrite.recordEntityWrite(conn, {
        entityType: 'death_case',
        localId: Number(dcResult.insertId),
        operation: 'INSERT',
        actorUserId: g.session.userId || null,
      });
      // Notify
      await conn.execute(
        `INSERT INTO notifications (member_id, type, title, message, priority, entity_type, entity_id)
         VALUES (?, 'death_deduction_processed', 'Individual Deduction Processed', ?, 'info', 'death_case', ?)`,
        [memberId, `Individual deduction of ₱${amount.toFixed(2)} applied. Reason: ${reason || 'N/A'}.`, dcResult.insertId]
      );
      await conn.commit();
      await logDataChange(conn, 'death_case', dcResult.insertId, 'create', g.session.userId || null);
      broadcastDataChanged();
      return { success: true, id: dcResult.insertId, memberId, amount, memberName: member[0].full_name };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('deduction:preview', async (event, { month } = {}) => {
  try {
    const g = authGuard(event);
    if (!g.ok) return { success: false, error: g.error };
    const pool = db.getPool();
    const monthStr = /^\d{4}-\d{2}$/.test(String(month || '')) ? String(month) : '';
    // Preview the same member set the bulk handler will deduct from.
    const mode = await InstallationMode.loadInstallationMode(pool);
    const scopeSql = mode.completeProfile ? ' AND branch_id = ?' : '';
    const scopeParams = mode.completeProfile ? [mode.branchId] : [];
    if (!monthStr) {
      const [rows] = await pool.execute(
        "SELECT COUNT(*) as cnt FROM members WHERE member_status='Active'" + scopeSql,
        scopeParams
      );
      return { success: true, count: rows[0].cnt, month: null };
    }
    const [rows] = await pool.execute(
      "SELECT COUNT(*) as cnt FROM members WHERE member_status='Active' AND TO_CHAR(registration_date, 'YYYY-MM') = ?" + scopeSql,
      [monthStr, ...scopeParams]
    );
    return { success: true, count: rows[0].cnt, month: monthStr };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

// ===== HDA DEDUCTION IPC HANDLER =====

ipcMain.handle('hdaDeduction:bulk', async (event, { memberIds, amount, reason, processedBy }) => {
  try {
    const g = authGuard(event, ['Admin', 'Branch Manager']);
    if (!g.ok) return { success: false, error: g.error };
    const pool = db.getPool();
    const locked = await rejectIfLocked(pool);
    if (locked) return locked;
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      // HDA deductions are batch operations: they cover only the installation's
      // own members. Explicit ids from another branch are skipped, not applied.
      const mode = await InstallationMode.loadInstallationMode(conn);
      const scopeBranchId = mode.completeProfile ? mode.branchId : null;
      const decAmount = parseFloat(amount) || 0;
      if (decAmount <= 0) {
        await conn.rollback();
        return { success: false, error: 'Invalid deduction amount' };
      }

      // If no memberIds provided, deduct from all active members of this branch
      if (!memberIds || memberIds.length === 0) {
        const [allActive] = scopeBranchId == null
          ? await conn.execute('SELECT Id FROM members WHERE member_status = ?', ['Active'])
          : await conn.execute('SELECT Id FROM members WHERE member_status = ? AND branch_id = ?', ['Active', scopeBranchId]);
        memberIds = allActive.map(r => r.Id);
      }
      if (memberIds.length === 0) {
        await conn.rollback();
        return { success: false, error: 'No active members to deduct from' };
      }

      const processed = [];
      const skipped = [];
      for (const memberId of memberIds) {
        const [member] = await conn.execute('SELECT full_name, af_no, branch_id FROM members WHERE Id = ?', [memberId]);
        if (member.length === 0) { skipped.push({ id: memberId, reason: 'Member not found' }); continue; }
        if (scopeBranchId != null && Number(member[0].branch_id) !== scopeBranchId) {
          skipped.push({ id: memberId, reason: 'Owned by another branch', name: member[0].full_name });
          continue;
        }
        // Check HDA balance: total HDA deposits (completed remittances) minus prior HDA deductions
        const [balRows] = await conn.execute(
          `SELECT COALESCE(SUM(rd.HDA), 0) - COALESCE((SELECT SUM(Amount) FROM hda_deductions WHERE MemberId = ?), 0) as hda_balance
           FROM remittance_details rd
           JOIN remittances r ON rd.RemittanceId = r.Id AND r.Status = 'Completed'
           WHERE rd.MemberId = ?`,
          [memberId, memberId]
        );
        const hdaBalance = parseFloat(balRows[0]?.hda_balance || 0);
        if (hdaBalance < decAmount) {
          skipped.push({ id: memberId, reason: 'Insufficient HDA balance', name: member[0].full_name });
          continue;
        }
        const [hdaResult] = await conn.execute(
          'INSERT INTO hda_deductions (MemberId, Amount, Reason, ProcessedBy) VALUES (?, ?, ?, ?)',
          [memberId, decAmount, reason || 'HDA Deduction', processedBy]
        );
        await SyncWrite.recordEntityWrite(conn, {
          entityType: 'hda_deduction',
          localId: Number(hdaResult.insertId),
          operation: 'INSERT',
          actorUserId: g.session.userId || null,
        });
        // Audit log
        try {
          await logAudit(conn, processedBy, 'HDA Deduction', `HDA deduction of ₱${decAmount.toFixed(2)} for ${member[0].full_name} (${member[0].af_no || ''}). Reason: ${reason || 'N/A'}.`);
        } catch (_) { /* ignore */ }
        processed.push({ id: memberId, name: member[0].full_name });
      }

      // Notify
      try {
        await conn.execute(
          "INSERT INTO notifications (member_id, type, title, message, priority) VALUES (NULL, 'hda_deduction_processed', 'HDA Deduction Processed', ?, 'info')",
          [`HDA deduction processed for ${processed.length} member(s). Amount: ₱${decAmount.toFixed(2)} each. ${skipped.length > 0 ? `${skipped.length} member(s) skipped (insufficient balance or not found).` : ''}`]
        );
      } catch (_) { /* ignore */ }

      await conn.commit();
      await logDataChange(conn, 'hda_deduction', null, 'create', g.session.userId || null);
      broadcastDataChanged();
      return { success: true, processed: processed.length, skipped: skipped.length, totalDeduction: decAmount * processed.length };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

// ===== DEATH BENEFIT ELIGIBILITY =====

function calculateDeathBenefit(regDateStr, asOfDateStr, memberStatus) {
  if (memberStatus && memberStatus !== 'Regular') return 0;
  const reg = new Date(regDateStr);
  const asOf = new Date(asOfDateStr);
  const addMonthsClamped = (d, m) => {
    const r = new Date(d.getFullYear(), d.getMonth() + m, 1);
    const lastDay = new Date(r.getFullYear(), r.getMonth() + 1, 0).getDate();
    r.setDate(Math.min(d.getDate(), lastDay));
    return r;
  };
  const add = (d, m, dy) => { const r = addMonthsClamped(d, m); r.setDate(r.getDate() + dy); return r; };
  const beforeCutoff = (reg.getMonth() + 1 < 6) || (reg.getMonth() + 1 === 6 && reg.getDate() <= 15);
  if (beforeCutoff) {
    if (add(reg, 7, 1) <= asOf) return 50000;
    if (add(reg, 5, 1) <= asOf) return 20000;
  } else {
    if (add(reg, 9, 1) <= asOf) return 50000;
    if (add(reg, 7, 1) <= asOf) return 20000;
  }
  return 0;
}

// ===== STATEMENT OF ACCOUNT IPC =====

ipcMain.handle('soa:get', async (event, { memberId }) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  try {
    if (memberId == null || memberId === undefined) {
      return { success: false, error: 'Invalid member ID' };
    }
    const pool = db.getPool();
    const [member] = await pool.execute('SELECT m.*, (COALESCE((SELECT SUM(rd.MSC + COALESCE(rd.HDA,0)) FROM remittance_details rd JOIN remittances r ON rd.RemittanceId = r.Id WHERE r.Status = \'Completed\' AND (rd.MemberId = m.Id OR (rd.MemberId IS NULL AND rd.AFNo = m.af_no))),0) - COALESCE((SELECT SUM(dd.Amount) FROM damayan_deductions dd WHERE dd.MemberId = m.Id),0) - COALESCE((SELECT SUM(hd.Amount) FROM hda_deductions hd WHERE hd.MemberId = m.Id),0)) as computed_balance FROM members m WHERE m.Id = ?', [memberId]);
    if (member.length === 0) return { success: false, error: 'Member not found' };
    const [deathStats] = await pool.execute(`
      SELECT (SELECT COUNT(*) FROM death_cases) as Total,
             (SELECT COUNT(*) FROM death_cases WHERE EXTRACT(YEAR FROM ProcessedAt)::int = EXTRACT(YEAR FROM CURRENT_DATE)::int) as CurrentYear,
             (SELECT COUNT(*) FROM death_cases WHERE EXTRACT(YEAR FROM ProcessedAt)::int = EXTRACT(YEAR FROM CURRENT_DATE)::int - 1) as PreviousYear
    `);
    const nowLocal = new Date();
    const today = `${nowLocal.getFullYear()}-${String(nowLocal.getMonth() + 1).padStart(2, '0')}-${String(nowLocal.getDate()).padStart(2, '0')}`;
    const benefitAmount = calculateDeathBenefit(member[0].registration_date, today, member[0].membership_status);
    return { success: true, member: member[0], deathStats: deathStats[0], membershipStatus: member[0].membership_status, deathBenefit: benefitAmount };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('soa:transactions', async (event, { memberId, page = 1, pageSize = 25, search } = {}) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  try {
    if (memberId == null || memberId === undefined) {
      return { success: false, error: 'Invalid member ID' };
    }
    const pool = db.getPool();
    const [member] = await pool.execute('SELECT af_no FROM members WHERE Id = ?', [memberId]);
    if (member.length === 0) return { success: false, error: 'Member not found' };
    const afNo = member[0].af_no;
    const offset = Math.max(0, (page - 1)) * pageSize;

    let where = 'WHERE (rd.`MemberId` = ? OR (rd.`MemberId` IS NULL AND rd.`AFNo` = ?)) AND r.Status = ?';
    const params = [memberId, afNo, 'Completed'];
    if (search) {
      where += ' AND (rd.`AFNo` LIKE ? OR r.DateDeposit LIKE ? OR rd.MemberName LIKE ?)';
      const s = `%${search}%`;
      params.push(s, s, s);
    }

    const [countRows] = await pool.execute(
      'SELECT COUNT(*) as total FROM remittance_details rd\n' +
      'JOIN remittances r ON rd.RemittanceId = r.Id ' + where,
      params
    );
    const total = countRows[0].total;

    const [rows] = await pool.execute(
      'SELECT rd.`AFNo` as xf_no, r.`DateDeposit` as effective_date, rd.`MF` as mf_mk, rd.`MSC` as msc_savings, rd.`HDA` as hda_amount,\n' +
      'rd.`Total` as total, rd.`COM` as com, rd.`NetDeposit` as net_deposit, r.`RemittanceNo`,\n' +
      'rd.`MemberName`, rd.`SalesCoordinator`, m.member_status as status\n' +
      'FROM remittance_details rd\n' +
      'JOIN remittances r ON rd.RemittanceId = r.Id\n' +
      'JOIN members m ON (m.Id = rd.`MemberId` OR (rd.`MemberId` IS NULL AND rd.`AFNo` = m.`af_no`))\n' +
      where + '\n' +
      'ORDER BY r.`DateDeposit` DESC\n' +
      'LIMIT ? OFFSET ?',
      [...params, parseInt(pageSize), parseInt(offset)]
    );

    return {
      success: true,
      data: rows,
      total,
      page: parseInt(page),
      totalPages: Math.ceil(total / pageSize)
    };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('soa:death-deductions', async (event, { memberId }) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  try {
    if (memberId == null || memberId === undefined) {
      return { success: false, error: 'Invalid member ID' };
    }
    const pool = db.getPool();
    const [rows] = await pool.execute(
      'SELECT dd.Id, dd.Amount, dd.DeductedAt, dc.DeceasedName, dc.CauseOfDeath, dc.Beneficiary, dc.DateOfDeath\n' +
      'FROM damayan_deductions dd\n' +
      'JOIN death_cases dc ON dd.DeathCaseId = dc.Id\n' +
      'WHERE dd.MemberId = ?\n' +
      'ORDER BY dd.DeductedAt DESC',
      [memberId]
    );
    return { success: true, data: rows };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('soa:death-deduction-monthly', async (event, { memberId, year } = {}) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  try {
    if (memberId == null || memberId === undefined) {
      return { success: false, error: 'Invalid member ID' };
    }
    const pool = db.getPool();
    const currentYear = new Date().getFullYear();
    const parsedYear = parseInt(year, 10);
    const selectedYear = Number.isInteger(parsedYear) && parsedYear > 0 ? parsedYear : currentYear;
    const [rows] = await pool.execute(
      'SELECT EXTRACT(MONTH FROM dd.DeductedAt)::int AS month, COUNT(*) AS deaths, COALESCE(SUM(dd.Amount),0) AS amount\n' +
      'FROM damayan_deductions dd\n' +
      'WHERE dd.MemberId = ? AND EXTRACT(YEAR FROM dd.DeductedAt)::int = ?\n' +
      'GROUP BY EXTRACT(MONTH FROM dd.DeductedAt)::int\n' +
      'ORDER BY month',
      [memberId, selectedYear]
    );
    const [yearRows] = await pool.execute(
      'SELECT DISTINCT EXTRACT(YEAR FROM dd.DeductedAt)::int AS year\n' +
      'FROM damayan_deductions dd\n' +
      'WHERE dd.MemberId = ?\n' +
      'ORDER BY year DESC',
      [memberId]
    );
    const [memberRows] = await pool.execute(
      'SELECT registration_date FROM members WHERE Id = ?',
      [memberId]
    );
    const regValue = memberRows.length > 0 ? memberRows[0].registration_date : null;
    const regYear = regValue
      ? (regValue instanceof Date ? regValue.getFullYear() : parseInt(String(regValue).slice(0, 4), 10))
      : null;
    const recordYears = yearRows
      .map(r => parseInt(r.year, 10))
      .filter(y => Number.isInteger(y) && y > 0);
    let maxYear = currentYear;
    recordYears.forEach(y => { if (y > maxYear) maxYear = y; });
    let minYear = currentYear - 1;
    if (Number.isInteger(regYear) && regYear > 0 && regYear < minYear) minYear = regYear;
    recordYears.forEach(y => { if (y < minYear) minYear = y; });
    minYear = Math.max(minYear, maxYear - 10);
    const years = [];
    for (let y = maxYear; y >= minYear; y--) years.push(y);
    if (!years.includes(selectedYear)) {
      years.push(selectedYear);
      years.sort((a, b) => b - a);
    }
    return { success: true, year: selectedYear, months: rows, years };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

// ===== REPORTS IPC =====

ipcMain.handle('reports:get', async (event, { type, params }) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  try {
    const pool = db.getPool();
    let sql = '';
    let queryParams = [];
    switch (type) {
      case 'member-master-list':
        let mmlWhere = 'WHERE 1=1';
        const mmlParams = [];
        if (params?.district) {
          mmlWhere += ' AND m.district = ?';
          mmlParams.push(params.district);
        }
        if (params?.barangay) {
          const b = String(params.barangay).trim();
          if (/^\d+$/.test(b)) { mmlWhere += ' AND m.barangay_id = ?'; mmlParams.push(parseInt(b, 10)); }
          else if (b) { mmlWhere += ' AND brgy.name = ?'; mmlParams.push(b); }
        }
        if (params?.province) {
          mmlWhere += ' AND m.province_id = ?';
          mmlParams.push(params.province);
        }
        if (params?.municipality) {
          mmlWhere += ' AND m.municipality_id = ?';
          mmlParams.push(params.municipality);
        }
        if (params?.coordinator_id) {
          mmlWhere += ' AND m.sales_coordinator_id = ?';
          mmlParams.push(params.coordinator_id);
        }
        if (params?.membership_status) {
          mmlWhere += ' AND m.membership_status = ?';
          mmlParams.push(params.membership_status);
        }
        // "ALL" (All Members) means no month/year filter. Guard against the
        // literal 'ALL'/'' reaching parseInt (NaN) and against NaN params.
        const mmlUseMonth = params?.month !== null && params?.month !== undefined
          && String(params.month).trim() !== '' && String(params.month).trim().toUpperCase() !== 'ALL';
        const mmlUseYear = params?.year !== null && params?.year !== undefined
          && String(params.year).trim() !== '' && String(params.year).trim().toUpperCase() !== 'ALL';
        if (mmlUseMonth) {
          const mm = parseInt(params.month, 10);
          if (Number.isInteger(mm) && mm >= 1 && mm <= 12) {
            mmlWhere += ' AND EXTRACT(MONTH FROM m.registration_date)::int = ?';
            mmlParams.push(mm);
          }
        }
        if (mmlUseYear) {
          const yy = parseInt(params.year, 10);
          if (Number.isInteger(yy)) {
            mmlWhere += ' AND EXTRACT(YEAR FROM m.registration_date)::int = ?';
            mmlParams.push(yy);
          }
        }
        sql = `
          SELECT m.Id, m.af_no, m.full_name, m.contact_no, m.complete_address as address, m.district, m.membership_status,
                 m.honorary_years_completed,
                 m.renewal_date, m.membership_fee,
                 m.msc, m.member_status,
                 bc.FullName as BarangayCoordinator,
                 sc.FullName as SalesCoordinator,
                 prov.name as province_name,
                 mun.name as municipality_name,
                 brgy.name as barangay_name,
          COALESCE(deposits.total_msc, 0) as total_deposits,
                  COALESCE(deductions.total_ded, 0) as total_deductions,
                  COALESCE(hda_ded.total_ded, 0) as total_hda_deductions,
                  (COALESCE(deposits.total_msc, 0) - COALESCE(deductions.total_ded, 0) - COALESCE(hda_ded.total_ded, 0)) as computed_balance,
                  (SELECT COUNT(*) FROM remittance_details rd2 JOIN remittances r2 ON r2.Id = rd2.RemittanceId
                   WHERE rd2.MemberId = m.Id AND rd2.MF IN (250, 350) AND r2.Status = 'Completed') as mf_payment_count
           FROM members m
           LEFT JOIN ref_provinces prov ON m.province_id = prov.id
           LEFT JOIN ref_municipalities mun ON m.municipality_id = mun.id
           LEFT JOIN ref_barangays brgy ON m.barangay_id = brgy.id
           LEFT JOIN barangay_coordinators bc ON m.barangay_coordinator_id = bc.Id
           LEFT JOIN sales_coordinators sc ON m.sales_coordinator_id = sc.Id
           LEFT JOIN (
             SELECT COALESCE(rd.MemberId, 0) as mkey, rd.AFNo, SUM(rd.MSC + COALESCE(rd.HDA,0)) as total_msc
             FROM remittance_details rd
             JOIN remittances r ON rd.RemittanceId = r.Id
             WHERE r.Status = 'Completed'
             GROUP BY mkey, rd.AFNo
           ) deposits ON (deposits.mkey = m.Id OR (deposits.mkey = 0 AND deposits.AFNo = m.af_no))
           LEFT JOIN (
             SELECT MemberId, SUM(Amount) as total_ded
             FROM damayan_deductions
             GROUP BY MemberId
           ) deductions ON m.Id = deductions.MemberId
           LEFT JOIN (
             SELECT MemberId, SUM(Amount) as total_ded
             FROM hda_deductions
             GROUP BY MemberId
           ) hda_ded ON m.Id = hda_ded.MemberId
          ${mmlWhere}
          ORDER BY m.full_name ASC`;
        queryParams = mmlParams;
        break;
      case 'active-members':
        sql = `SELECT m.*, ${MEMBER_MSC_AGGREGATE_BALANCE_SQL} as computed_balance FROM members m ${MEMBER_MSC_AGGREGATE_JOINS_SQL} WHERE m.member_status='Active' ORDER BY m.full_name`;
        break;
      case 'inactive-members':
        sql = `SELECT m.*, ${MEMBER_MSC_AGGREGATE_BALANCE_SQL} as computed_balance FROM members m ${MEMBER_MSC_AGGREGATE_JOINS_SQL} WHERE m.member_status='Inactive' ORDER BY m.full_name`;
        break;
      case 'deceased-members':
        sql = `SELECT m.*, ${MEMBER_MSC_AGGREGATE_BALANCE_SQL} as computed_balance FROM members m ${MEMBER_MSC_AGGREGATE_JOINS_SQL} WHERE m.member_status='Deceased' ORDER BY m.full_name`;
        break;
      case 'monthly-remittance':
        sql = `SELECT r.RemittanceNo as RemittanceNo, r.DateDeposit as Date,
                      rd.MemberName as Member, rd.\`AFNo\` as AF,
                      rd.MF as MF, rd.MSC as MSC, rd.HDA as HDA, rd.Total as Total, rd.COM as COM, rd.NetDeposit as Net,
                      CASE WHEN rd.HDA > 0 THEN 'HDA'
                           WHEN rd.MF > 0 AND (rd.MSC IS NULL OR rd.MSC = 0) THEN 'Renewal'
                           WHEN (rd.MF IS NULL OR rd.MF = 0) AND rd.MSC > 0 THEN 'MSC Deposit'
                           ELSE 'Other' END as Type,
                      r.PreparedBy as Encoder, r.Status as Status
               FROM remittance_details rd
               JOIN remittances r ON rd.RemittanceId = r.Id
               WHERE r.Status = 'Completed' AND TO_CHAR(r.DateDeposit,'YYYY-MM') = ?
               ORDER BY r.DateDeposit DESC, rd.MemberName`;
        queryParams = [params?.month || (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; })()];
        break;
      case 'damayan-deductions':
        sql = `SELECT dc.*, m.full_name as MemberName FROM death_cases dc
               LEFT JOIN members m ON dc.MemberId = m.Id ORDER BY dc.ProcessedAt DESC`;
        break;
      case 'barangay-coordinators':
        sql = 'SELECT * FROM barangay_coordinators ORDER BY FullName';
        break;
      case 'sales-coordinators':
        sql = 'SELECT * FROM sales_coordinators ORDER BY FullName';
        break;
      case 'collection-summary':
        sql = `SELECT TO_CHAR(DateDeposit,'YYYY-MM') as Period, COUNT(*) as Transactions, SUM(TotalDeposit) as Total
               FROM remittances WHERE Status = 'Completed' GROUP BY TO_CHAR(DateDeposit,'YYYY-MM') ORDER BY Period DESC`;
        break;
      case 'financial-summary':
        sql = `SELECT 'Total Membership Fees (Initial)' as Item, COALESCE(SUM(m.membership_fee),0) as Amount FROM members m
               UNION ALL SELECT 'MSC Total Fund', COALESCE(SUM(COALESCE(ct.NetMSCAmount, rd.MSC)),0) + COALESCE(SUM(rd.HDA),0) - COALESCE((SELECT SUM(Amount) FROM damayan_deductions),0) - COALESCE((SELECT SUM(Amount) FROM hda_deductions),0)
               FROM remittance_details rd
               JOIN remittances r ON rd.RemittanceId = r.Id AND r.Status = 'Completed'
               LEFT JOIN commission_transactions ct ON rd.Id = ct.RemittanceDetailId AND ct.Status = 'Completed'
               UNION ALL SELECT 'Remittance MF Collected', COALESCE(SUM(rd.MF),0) FROM remittance_details rd
               JOIN remittances r ON rd.RemittanceId = r.Id
               JOIN members m ON rd.AFNo = m.af_no
               WHERE r.Status = 'Completed'
               UNION ALL SELECT 'Remittance MSC Deposited', COALESCE(SUM(rd.MSC + COALESCE(rd.HDA,0)),0) FROM remittance_details rd
               JOIN remittances r ON rd.RemittanceId = r.Id
               JOIN members m ON rd.AFNo = m.af_no
               WHERE r.Status = 'Completed'
               UNION ALL SELECT 'Remittance HDA Deposited', COALESCE(SUM(rd.HDA),0) FROM remittance_details rd
               JOIN remittances r ON rd.RemittanceId = r.Id
               JOIN members m ON rd.AFNo = m.af_no
               WHERE r.Status = 'Completed' AND rd.HDA > 0
               UNION ALL SELECT 'Commission Expense', COALESCE(SUM(rd.COM),0) FROM remittance_details rd
               JOIN remittances r ON rd.RemittanceId = r.Id
               JOIN members m ON rd.AFNo = m.af_no
               WHERE r.Status = 'Completed'
               UNION ALL SELECT '5% Sales Coordinator Commission', COALESCE(SUM(ct.CommissionAmount),0)
               FROM commission_transactions ct
               WHERE ct.Status = 'Completed'
               UNION ALL SELECT 'Net Deposit', COALESCE(SUM(rd.NetDeposit),0) FROM remittance_details rd
               JOIN remittances r ON rd.RemittanceId = r.Id
               JOIN members m ON rd.AFNo = m.af_no
               WHERE r.Status = 'Completed'`;
        break;
      case 'ready-for-renewal':
        let rfrWhere = 'WHERE m.member_status = ? AND m.renewal_date IS NOT NULL AND m.membership_status != ?';
        const rfrParams = ['Active', 'Regular'];
        if (params?.district) {
          rfrWhere += ' AND m.district = ?';
          rfrParams.push(params.district);
        }
        if (params?.province) {
          rfrWhere += ' AND m.province_id = ?';
          rfrParams.push(params.province);
        }
        if (params?.municipality) {
          rfrWhere += ' AND m.municipality_id = ?';
          rfrParams.push(params.municipality);
        }
        if (params?.barangay) {
          const b = String(params.barangay).trim();
          if (/^\d+$/.test(b)) { rfrWhere += ' AND m.barangay_id = ?'; rfrParams.push(parseInt(b, 10)); }
          else if (b) { rfrWhere += ' AND brgy.name = ?'; rfrParams.push(b); }
        }
        if (params?.coordinator_id) {
          rfrWhere += ' AND m.sales_coordinator_id = ?';
          rfrParams.push(params.coordinator_id);
        }
        if (params?.membership_status) {
          rfrWhere += ' AND m.membership_status = ?';
          rfrParams.push(params.membership_status);
        }
        if (params?.search) {
          rfrWhere += ' AND (m.af_no LIKE ? OR m.full_name LIKE ? OR m.contact_no LIKE ?)';
          const s = `%${params.search}%`;
          rfrParams.push(s, s, s);
        }
        sql = `
          SELECT m.Id, m.af_no, m.full_name, m.district,
                 bc.BarangayAssigned as Barangay,
                 sc.FullName as SalesCoordinator,
                 prov.name as province_name, mun.name as municipality_name, brgy.name as barangay_name,
                 m.membership_status,
                 m.honorary_years_completed,
                 m.registration_date,
                 m.renewal_date,
                 (m.renewal_date - CURRENT_DATE) as days_remaining,
                  (COALESCE(deposits.total_msc, 0) - COALESCE(deductions.total_ded, 0) - COALESCE(hda_ded.total_ded, 0)) as computed_balance,
                  ${REQUIRED_MSC} as required_msc,
                  (${REQUIRED_MSC} - (COALESCE(deposits.total_msc, 0) - COALESCE(deductions.total_ded, 0) - COALESCE(hda_ded.total_ded, 0))) as balance_shortage,
                  (SELECT MAX(r.DateDeposit)
                   FROM remittance_details rd
                   JOIN remittances r ON rd.RemittanceId = r.Id
                   WHERE r.Status = 'Completed' AND (rd.MemberId = m.Id OR (rd.MemberId IS NULL AND rd.AFNo = m.af_no))
                     AND rd.MSC > 0) as last_deposit_date,
                  m.contact_no,
                  'Ready for Renewal' as remarks
           FROM members m
           LEFT JOIN ref_provinces prov ON m.province_id = prov.id
           LEFT JOIN ref_municipalities mun ON m.municipality_id = mun.id
           LEFT JOIN ref_barangays brgy ON m.barangay_id = brgy.id
           LEFT JOIN barangay_coordinators bc ON m.barangay_coordinator_id = bc.Id
           LEFT JOIN sales_coordinators sc ON m.sales_coordinator_id = sc.Id
           LEFT JOIN (
             SELECT COALESCE(rd.MemberId, 0) as mkey, rd.AFNo, SUM(rd.MSC + COALESCE(rd.HDA,0)) as total_msc
             FROM remittance_details rd
             JOIN remittances r ON rd.RemittanceId = r.Id
             WHERE r.Status = 'Completed'
             GROUP BY mkey, rd.AFNo
           ) deposits ON (deposits.mkey = m.Id OR (deposits.mkey = 0 AND deposits.AFNo = m.af_no))
           LEFT JOIN (
             SELECT MemberId, SUM(Amount) as total_ded
             FROM damayan_deductions
             GROUP BY MemberId
           ) deductions ON m.Id = deductions.MemberId
           LEFT JOIN (
             SELECT MemberId, SUM(Amount) as total_ded
             FROM hda_deductions
             GROUP BY MemberId
           ) hda_ded ON m.Id = hda_ded.MemberId
          ${rfrWhere}
          AND (m.renewal_date <= CURRENT_DATE + INTERVAL '2 months'
               OR NOT EXISTS (SELECT 1 FROM remittance_details rd4 JOIN remittances r4 ON r4.Id = rd4.RemittanceId
                              WHERE rd4.MemberId = m.Id AND rd4.MF IN (250, 350) AND r4.Status = 'Completed'))
          ORDER BY m.renewal_date ASC`;
        queryParams = rfrParams;
        break;
      case 'due-for-msc':
        let dfmWhere = 'WHERE m.member_status = ?';
        const dfmParams = ['Active'];
        if (params?.district) {
          dfmWhere += ' AND m.district = ?';
          dfmParams.push(params.district);
        }
        if (params?.province) {
          dfmWhere += ' AND m.province_id = ?';
          dfmParams.push(params.province);
        }
        if (params?.municipality) {
          dfmWhere += ' AND m.municipality_id = ?';
          dfmParams.push(params.municipality);
        }
        if (params?.barangay) {
          const b = String(params.barangay).trim();
          if (/^\d+$/.test(b)) { dfmWhere += ' AND m.barangay_id = ?'; dfmParams.push(parseInt(b, 10)); }
          else if (b) { dfmWhere += ' AND brgy.name = ?'; dfmParams.push(b); }
        }
        if (params?.coordinator_id) {
          dfmWhere += ' AND m.sales_coordinator_id = ?';
          dfmParams.push(params.coordinator_id);
        }
        if (params?.membership_status) {
          dfmWhere += ' AND m.membership_status = ?';
          dfmParams.push(params.membership_status);
        }
        if (params?.search) {
          dfmWhere += ' AND (m.af_no LIKE ? OR m.full_name LIKE ? OR m.contact_no LIKE ?)';
          const s = `%${params.search}%`;
          dfmParams.push(s, s, s);
        }
        // Note: computed_balance is a SELECT alias, not a real column. Filter it
        // in an outer WHERE (subquery) — HAVING without GROUP BY makes
        // PostgreSQL throw: column "computed_balance" does not exist.
        sql = `
          SELECT * FROM (
          SELECT m.Id, m.af_no, m.full_name, m.district,
                 bc.BarangayAssigned as Barangay,
                 sc.FullName as SalesCoordinator,
                 prov.name as province_name, mun.name as municipality_name, brgy.name as barangay_name,
                 m.membership_status,
                 m.honorary_years_completed,
                 (COALESCE(deposits.total_msc, 0) - COALESCE(deductions.total_ded, 0) - COALESCE(hda_ded.total_ded, 0)) as computed_balance,
                 ${REQUIRED_MSC} as required_msc,
                 (${REQUIRED_MSC} - (COALESCE(deposits.total_msc, 0) - COALESCE(deductions.total_ded, 0) - COALESCE(hda_ded.total_ded, 0))) as balance_shortage,
                  (SELECT MAX(r.DateDeposit)
                   FROM remittance_details rd
                   JOIN remittances r ON rd.RemittanceId = r.Id
                   WHERE r.Status = 'Completed' AND (rd.MemberId = m.Id OR (rd.MemberId IS NULL AND rd.AFNo = m.af_no))
                     AND rd.MSC > 0) as last_deposit_date,
                 m.contact_no,
                 'Subscription' as remarks
          FROM members m
          LEFT JOIN ref_provinces prov ON m.province_id = prov.id
          LEFT JOIN ref_municipalities mun ON m.municipality_id = mun.id
          LEFT JOIN ref_barangays brgy ON m.barangay_id = brgy.id
          LEFT JOIN barangay_coordinators bc ON m.barangay_coordinator_id = bc.Id
          LEFT JOIN sales_coordinators sc ON m.sales_coordinator_id = sc.Id
          LEFT JOIN (
            SELECT COALESCE(rd.MemberId, 0) as mkey, rd.AFNo, SUM(rd.MSC + COALESCE(rd.HDA,0)) as total_msc
            FROM remittance_details rd
            JOIN remittances r ON rd.RemittanceId = r.Id
            WHERE r.Status = 'Completed'
            GROUP BY mkey, rd.AFNo
          ) deposits ON (deposits.mkey = m.Id OR (deposits.mkey = 0 AND deposits.AFNo = m.af_no))
          LEFT JOIN (
            SELECT MemberId, SUM(Amount) as total_ded
            FROM damayan_deductions
            GROUP BY MemberId
          ) deductions ON m.Id = deductions.MemberId
          LEFT JOIN (
            SELECT MemberId, SUM(Amount) as total_ded
            FROM hda_deductions
            GROUP BY MemberId
          ) hda_ded ON m.Id = hda_ded.MemberId
          ${dfmWhere}
          ) sub
          WHERE computed_balance < ${REQUIRED_MSC}
             ${params?.balance_min != null && params?.balance_min !== '' ? ' AND computed_balance >= ?' : ''}
             ${params?.balance_max != null && params?.balance_max !== '' ? ' AND computed_balance <= ?' : ''}
          ORDER BY computed_balance ASC`;
        if (params?.balance_min != null && params?.balance_min !== '') dfmParams.push(parseFloat(params.balance_min) || 0);
        if (params?.balance_max != null && params?.balance_max !== '') dfmParams.push(parseFloat(params.balance_max) || 0);
        queryParams = dfmParams;
        break;
      default:
        return { success: false, error: 'Unknown report type: ' + type };
    }
    if (!sql) return { success: false, error: 'No SQL defined for report type: ' + type };
    const [rows] = await pool.execute(sql, queryParams);
    let diedMonthly = {};
    if (type === 'member-master-list') {
      try {
        const rawY = params?.year;
        const useY = rawY !== null && rawY !== undefined
          && String(rawY).trim() !== '' && String(rawY).trim().toUpperCase() !== 'ALL'
          && Number.isInteger(parseInt(rawY, 10));
        if (useY) {
          const [deathRows] = await pool.execute('SELECT EXTRACT(MONTH FROM DateOfDeath)::int as m, COUNT(*) as cnt FROM death_cases WHERE EXTRACT(YEAR FROM DateOfDeath)::int = ? GROUP BY EXTRACT(MONTH FROM DateOfDeath)::int', [parseInt(rawY, 10)]);
          deathRows.forEach(r => { diedMonthly[r.m] = r.cnt; });
        } else {
          // All Members mode: all-time died reference per month.
          const [deathRows] = await pool.execute('SELECT EXTRACT(MONTH FROM DateOfDeath)::int as m, COUNT(*) as cnt FROM death_cases GROUP BY EXTRACT(MONTH FROM DateOfDeath)::int');
          deathRows.forEach(r => { diedMonthly[r.m] = r.cnt; });
        }
      } catch (_) {}
    }
    return { success: true, data: rows, type, diedMonthly };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

// ===== SETTINGS IPC =====

ipcMain.handle('settings:get', async (event, { key }) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  try {
    const [rows] = await db.getPool().execute('SELECT SettingValue FROM app_settings WHERE SettingKey = ?', [key]);
    return { success: true, data: rows[0]?.SettingValue || null };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

// The only setting keys the application ever reads. settings:set accepts an
// arbitrary key from the renderer, which previously meant any authenticated user
// could insert or overwrite rows the app never reads - pointless here and a way
// to plant misleading values. Keep this list in sync with the `keys` array in
// src/js/settings.js and the getSetting() call in src/js/app.js.
const ALLOWED_SETTING_KEYS = ['org_name', 'org_address', 'org_contact', 'org_email', 'auto_download_updates'];
// Organization identity is printed on official reports, so writing it is an
// administrative action. auto_download_updates is a per-machine preference and
// stays writable by any authenticated user.
const ADMIN_ONLY_SETTING_KEYS = ['org_name', 'org_address', 'org_contact', 'org_email'];
const MAX_SETTING_VALUE_LENGTH = 4000;

ipcMain.handle('settings:set', async (event, { key, value } = {}) => {
  try {
    const g = authGuard(event);
    if (!g.ok) return { success: false, error: g.error };
    if (!ALLOWED_SETTING_KEYS.includes(key)) {
      return { success: false, error: 'Unknown setting key.' };
    }
    if (ADMIN_ONLY_SETTING_KEYS.includes(key) && g.session.role !== 'Admin') {
      return { success: false, error: 'You do not have permission to change organization settings.' };
    }
    const pool = db.getPool();
    const locked = await rejectIfLocked(pool);
    if (locked) return locked;
    const clipped = String(value === undefined || value === null ? '' : value)
      .slice(0, MAX_SETTING_VALUE_LENGTH);
    await pool.execute('INSERT INTO app_settings (SettingKey, SettingValue) VALUES (?,?) ON CONFLICT (SettingKey) DO UPDATE SET SettingValue = EXCLUDED.SettingValue', [key, clipped]);
    return { success: true };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

// ===== AUTOMATIC TRANSPORT IPC =====
// Transport settings and the master flag are deliberately NOT part of the
// settings:set allowlist above. Only an Admin can change them, and only through
// these dedicated handlers, so a generic renderer call can never enable sync.

function createSyncTransport() {
  if (syncTransportService) return syncTransportService;
  // A restore ends the live pool and builds a replacement. Do not let a status
  // poll or an Admin click recreate the service against the pool that is being
  // torn down; the restore handler restarts it once the new pool is in place.
  if (restoreInProgress) return null;
  try {
    syncTransportService = createSyncTransportService({
      pool: db.getPool(),
      userDataPath: app.getPath('userData'),
      documentsPath: app.getPath('documents'),
      safeStorage,
      passphrase: process.env.GOLDENHOPE_SYNC_PASSPHRASE || undefined,
      logger: (level, message) => mainLog(`[SYNC-TRANSPORT] ${level} ${message}`),
      onStatus: broadcastSyncTransportStatus,
    });
  } catch (error) {
    mainLog(`[SYNC-TRANSPORT] creation failed: ${error.message}`);
  }
  return syncTransportService;
}

// A database restore ends the live pg pool and replaces the global one. The
// service keeps the pool wrapper it was created with, so it must be discarded
// and rebuilt against the restored database instead of reusing ended clients.
async function stopSyncTransportService() {
  const service = syncTransportService;
  syncTransportService = null;
  if (!service) return;
  try {
    await service.stop();
  } catch (error) {
    mainLog(`[SYNC-TRANSPORT] stop during database reset failed: ${error.message}`);
  }
}

function startSyncTransportService() {
  const service = createSyncTransport();
  if (!service) return null;
  service.start().catch((error) => {
    mainLog(`[SYNC-TRANSPORT] start failed: ${error.message}`);
  });
  return service;
}

function broadcastSyncTransportStatus(status) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try { win.webContents.send('sync:transport:status-changed', status); } catch (_) { /* ignore */ }
  }
}

function syncTransportUnavailable() {
  return { success: false, error: 'The synchronization service is not ready.' };
}

// Every transport channel is Admin-only. The service is created lazily so a
// startup failure (for example a migration problem) cannot crash the app, and
// so the smoke harness can exercise the real handlers without booting a window.
function syncTransportAccess(event) {
  const g = authGuard(event, ['Admin']);
  if (!g.ok) return { ok: false, response: { success: false, error: g.error } };
  if (!syncTransportService) createSyncTransport();
  if (!syncTransportService) return { ok: false, response: syncTransportUnavailable() };
  return { ok: true, session: g.session };
}

ipcMain.handle('sync:transport:status', async (event) => {
  const access = syncTransportAccess(event);
  if (!access.ok) return access.response;
  try {
    return { success: true, data: await syncTransportService.getStatus() };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('sync:transport:getConfig', async (event) => {
  const access = syncTransportAccess(event);
  if (!access.ok) return access.response;
  try {
    return { success: true, data: await syncTransportService.getConfig() };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('sync:transport:saveConfig', async (event, { config } = {}) => {
  const access = syncTransportAccess(event);
  if (!access.ok) return access.response;
  try {
    if (config === null || typeof config !== 'object' || Array.isArray(config)) {
      return { success: false, error: 'A configuration object is required.' };
    }
    const locked = await rejectIfLocked(db.getPool());
    if (locked) return locked;
    return { success: true, data: await syncTransportService.saveConfig(config) };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('sync:transport:setEnabled', async (event, { enabled, confirmation } = {}) => {
  const access = syncTransportAccess(event);
  if (!access.ok) return access.response;
  try {
    if (typeof enabled !== 'boolean') {
      return { success: false, error: 'enabled must be true or false.' };
    }
    if (enabled && confirmation !== 'ENABLE') {
      return { success: false, error: 'Type ENABLE to confirm automatic synchronization.' };
    }
    const pool = db.getPool();
    const locked = await rejectIfLocked(pool);
    if (locked) return locked;
    const status = await syncTransportService.setEnabled(enabled);
    await logAudit(
      pool,
      access.session.userId || null,
      enabled ? 'Sync Transport Enabled' : 'Sync Transport Disabled',
      enabled
        ? 'Automatic folder transport enabled by Admin.'
        : 'Automatic folder transport disabled by Admin.'
    );
    return { success: true, data: status };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('sync:transport:runExport', async (event) => {
  const access = syncTransportAccess(event);
  if (!access.ok) return access.response;
  try {
    return { success: true, data: await syncTransportService.runExportNow() };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('sync:transport:scanInbox', async (event) => {
  const access = syncTransportAccess(event);
  if (!access.ok) return access.response;
  try {
    return { success: true, data: await syncTransportService.scanInboxNow() };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('sync:transport:listPeers', async (event) => {
  const access = syncTransportAccess(event);
  if (!access.ok) return access.response;
  try {
    return { success: true, data: syncTransportService.listPeers() };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('sync:transport:listRecent', async (event, { limit } = {}) => {
  const access = syncTransportAccess(event);
  if (!access.ok) return access.response;
  try {
    const parsed = Number(limit);
    const safeLimit = Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, 500) : 50;
    return { success: true, data: await syncTransportService.listRecent(safeLimit) };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('sync:transport:openFolder', async (event, { folder } = {}) => {
  const access = syncTransportAccess(event);
  if (!access.ok) return access.response;
  try {
    const allowed = ['root', 'inbox', 'outbox', 'processed', 'error'];
    if (!allowed.includes(folder)) {
      return { success: false, error: 'Unknown synchronization folder.' };
    }
    const status = await syncTransportService.getStatus();
    const folderPath = status && status.folders ? status.folders[folder] : null;
    if (!folderPath) {
      return { success: false, error: 'That synchronization folder is not available yet.' };
    }
    const openError = await shell.openPath(folderPath);
    if (openError) return { success: false, error: openError };
    return { success: true };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('sync:transport:pickFolder', async (event) => {
  const access = syncTransportAccess(event);
  if (!access.ok) return access.response;
  try {
    const win = BrowserWindow.fromWebContents(event.sender);
    const result = await dialog.showOpenDialog(win, {
      title: 'Choose the GoldenHope synchronization folder',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { success: true, data: null };
    }
    return { success: true, data: path.resolve(result.filePaths[0]) };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('settings:users', async (event) => {
  const g = authGuard(event, ['Admin', 'Branch Manager']);
  if (!g.ok) return { success: false, error: g.error };
  try {
    const [rows] = await db.getPool().execute('SELECT Id, Username, FullName, Email, Mobile, Role, Branch, IsActive, IsLocked, LastLogin, CreatedAt, ProfilePicture FROM users ORDER BY Id');
    return { success: true, data: rows };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('settings:saveUser', async (event, { user }) => {
  try {
    const g = authGuard(event, ['Admin']);
    if (!g.ok) return { success: false, error: g.error };
    const pool = db.getPool();
    const locked = await rejectIfLocked(pool);
    if (locked) return locked;

    // Server-side input validation
    if (!user.FullName || !String(user.FullName).trim()) {
      return { success: false, error: 'Full name is required' };
    }
    if (String(user.FullName).trim().length > 200) {
      return { success: false, error: 'Full name too long (max 200 characters)' };
    }
    
    if (user.Username !== undefined) {
      const username = String(user.Username).trim();
      if (!username) return { success: false, error: 'Username is required' };
      if (username.length < 3 || username.length > 50) {
        return { success: false, error: 'Username must be 3-50 characters' };
      }
      if (!/^[a-zA-Z0-9._-]+$/.test(username)) {
        return { success: false, error: 'Username can only contain letters, numbers, dots, underscores, and hyphens' };
      }
    }
    
    if (user.Email) {
      const email = String(user.Email).trim();
      if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
        return { success: false, error: 'Invalid email format' };
      }
      if (email.length > 255) {
        return { success: false, error: 'Email too long (max 255 characters)' };
      }
    }
    
    if (user.Role) {
      const validRoles = ['Admin', 'Encoder', 'Branch Manager', 'Branch Staff'];
      if (!validRoles.includes(user.Role)) {
        return { success: false, error: 'Invalid role' };
      }
    }
    
    if (user.Mobile) {
      const mobile = String(user.Mobile).trim();
      if (mobile.length > 50) {
        return { success: false, error: 'Mobile number too long (max 50 characters)' };
      }
    }
    
    if (user.Branch) {
      const branch = String(user.Branch).trim();
      if (branch.length > 100) {
        return { success: false, error: 'Branch name too long (max 100 characters)' };
      }
    }

    if (user.Password) {
      const policyError = validatePassword(user.Password);
      if (policyError) return { success: false, error: policyError };
    }
    
    // ... rest of handler
    if (user.Id) {
      const fields = 'FullName=?,Email=?,Mobile=?,Role=?,Branch=?,IsActive=?,IsLocked=?,ProfilePicture=?';
      const params = [user.FullName, user.Email || null, user.Mobile || null, user.Role, user.Branch || null, user.IsActive ? 1 : 0, user.IsLocked ? 1 : 0, user.ProfilePicture || null];
      // Check duplicate username (exclude current user)
      if (user.Username) {
        const [userNameCheck] = await pool.execute('SELECT Id FROM users WHERE Username = ? AND Id != ?', [user.Username, user.Id]);
        if (userNameCheck.length > 0) return { success: false, error: 'Username already exists' };
      }
      // Check duplicate email (exclude current user)
      if (user.Email) {
        const [emailCheck] = await pool.execute('SELECT Id FROM users WHERE Email = ? AND Id != ?', [user.Email, user.Id]);
        if (emailCheck.length > 0) return { success: false, error: 'Email address already in use' };
      }
      // Prevent demoting/deactivating the last active administrator
      const [cur] = await pool.execute('SELECT Role, IsActive, IsLocked FROM users WHERE Id = ?', [user.Id]);
      if (cur.length > 0) {
        // The main-process session caches the role from login. Do not let an
        // administrator deactivate, lock, or demote their own account, because
        // that would leave this window holding privileges the database no
        // longer grants until the next logout.
        if (Number(user.Id) === Number(g.session.userId)) {
          if (!user.IsActive) return { success: false, error: 'You cannot deactivate your own account.' };
          if (user.IsLocked) return { success: false, error: 'You cannot lock your own account.' };
          if (user.Role !== cur[0].Role) return { success: false, error: 'You cannot change your own role.' };
        }
        const curIsAdmin = cur[0].Role === 'Admin' || cur[0].Role === 'Branch Manager';
        const newIsAdmin = user.Role === 'Admin' || user.Role === 'Branch Manager';
        const newActive = user.IsActive ? 1 : 0;
        const newLocked = user.IsLocked ? 1 : 0;
        if (curIsAdmin && (!newIsAdmin || !newActive || newLocked)) {
          const [cntRows] = await pool.execute(
            "SELECT COUNT(*) as cnt FROM users WHERE IsActive = 1 AND IsLocked = 0 AND Id != ? AND Role IN ('Admin','Branch Manager')",
            [user.Id]
          );
          if (cntRows[0].cnt === 0) return { success: false, error: 'Cannot demote or deactivate the last active administrator.' };
        }
      }
      if (user.Password) {
        const salt = bcrypt.genSaltSync(10);
        const hash = bcrypt.hashSync(user.Password, salt);
        await pool.execute(`UPDATE users SET ${fields},PasswordHash=?,MustChangePassword=0 WHERE Id=?`, [...params, hash, user.Id]);
      } else {
        await pool.execute(`UPDATE users SET ${fields} WHERE Id=?`, [...params, user.Id]);
      }
      await logDataChange(pool, 'user', user.Id, 'update', g.session.userId || null);
      broadcastDataChanged();
      return { success: true, id: user.Id };
    } else {
      if (!user.Username || !String(user.Username).trim()) return { success: false, error: 'Username is required' };
      if (!user.Password) return { success: false, error: 'Password is required' };
      const [existing] = await pool.execute('SELECT Id FROM users WHERE Username = ?', [user.Username]);
      if (existing.length > 0) return { success: false, error: 'Username already exists' };
      if (user.Email) {
        const [emailCheck] = await pool.execute('SELECT Id FROM users WHERE Email = ?', [user.Email]);
        if (emailCheck.length > 0) return { success: false, error: 'Email address already in use' };
      }
      const salt = bcrypt.genSaltSync(10);
      const hash = bcrypt.hashSync(user.Password, salt);
      const [result] = await pool.execute(
        'INSERT INTO users (Username,PasswordHash,FullName,Email,Mobile,Role,Branch,IsActive,IsLocked,ProfilePicture,MustChangePassword) VALUES (?,?,?,?,?,?,?,?,?,?,0)',
        [user.Username, hash, user.FullName, user.Email || null, user.Mobile || null, user.Role, user.Branch || null, user.IsActive ? 1 : 0, user.IsLocked ? 1 : 0, user.ProfilePicture || null]);
      // Notify: user account created
      try {
        await pool.execute(
          "INSERT INTO notifications (member_id, type, title, message, priority, entity_type, entity_id) VALUES (NULL, 'user_account_created', 'User Account Created', ?, 'info', 'user', ?)",
          [`New user account created: ${user.Username} (${user.Role}). Name: ${user.FullName || 'N/A'}.`, result.insertId]
        );
      } catch (_) { /* ignore */ }
      await logDataChange(pool, 'user', result.insertId, 'create', g.session.userId || null);
      broadcastDataChanged();
      return { success: true, id: result.insertId };
    }
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('settings:toggleUser', async (event, { id, isActive, isLocked }) => {
  try {
    const g = authGuard(event, ['Admin']);
    if (!g.ok) return { success: false, error: g.error };
    const pool = db.getPool();
    const locked = await rejectIfLocked(pool);
    if (locked) return locked;
    const [u] = await pool.execute('SELECT Username, Role, IsLocked FROM users WHERE Id = ?', [id]);
    if (u.length === 0) return { success: false, error: 'User not found' };
    if (Number(id) === Number(g.session.userId) && (!isActive || isLocked)) {
      return { success: false, error: 'You cannot deactivate or lock your own account.' };
    }
    const isAdmin = u[0].Role === 'Admin' || u[0].Role === 'Branch Manager';
    if (isAdmin && (!isActive || isLocked)) {
      const [cntRows] = await pool.execute(
        "SELECT COUNT(*) as cnt FROM users WHERE IsActive = 1 AND IsLocked = 0 AND Id != ? AND Role IN ('Admin','Branch Manager')",
        [id]
      );
      if (cntRows[0].cnt === 0) return { success: false, error: 'Cannot deactivate or lock the last active administrator.' };
    }
    let sql = 'UPDATE users SET IsActive = ?';
    const params = [isActive ? 1 : 0];
    if (isLocked !== undefined) {
      sql += ', IsLocked = ?';
      params.push(isLocked ? 1 : 0);
    }
    sql += ' WHERE Id = ?';
    params.push(id);
    await pool.execute(sql, params);
    // Notify: user locked/unlocked
    if (isLocked !== undefined && u.length > 0 && u[0].IsLocked !== (isLocked ? 1 : 0)) {
      try {
        if (isLocked) {
          await pool.execute(
            "INSERT INTO notifications (member_id, type, title, message, priority, entity_type, entity_id) VALUES (NULL, 'user_account_locked', 'User Account Locked', ?, 'warning', 'user', ?)",
            [`User account "${u[0].Username}" has been locked. They can no longer log in.`, id]
          );
        } else {
          await pool.execute(
            "INSERT INTO notifications (member_id, type, title, message, priority, entity_type, entity_id) VALUES (NULL, 'user_account_locked', 'User Account Unlocked', ?, 'info', 'user', ?)",
            [`User account "${u[0].Username}" has been unlocked. They can now log in again.`, id]
          );
        }
      } catch (_) { /* ignore */ }
    }
    await logDataChange(pool, 'user', id, 'update', g.session.userId || null);
    broadcastDataChanged();
    return { success: true };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('settings:changePassword', async (event, { userId, currentPassword, newPassword }) => {
  try {
    const g = authGuard(event, null, { allowMustChangePassword: true });
    if (!g.ok) return { success: false, error: g.error };
    if (g.session.role !== 'Admin' && String(g.session.userId) !== String(userId)) {
      return { success: false, error: 'You can only change your own password.' };
    }
    const policyError = validatePassword(newPassword);
    if (policyError) return { success: false, error: policyError };
    const pool = db.getPool();
    // Account maintenance is not monthly data entry. If a month lock is active
    // while a user still has a temporary password, blocking this call would
    // strand them outside the application until the lock ends.
    const [users] = await pool.execute('SELECT * FROM users WHERE Id = ?', [userId]);
    if (users.length === 0) return { success: false, error: 'User not found' };
    const user = users[0];
    const mustChange = user.MustChangePassword === 1 || user.MustChangePassword === true;
    let valid = false;
    try {
      valid = bcrypt.compareSync(currentPassword, user.PasswordHash);
    } catch {}
    if (!mustChange && !valid) return { success: false, error: 'Current password is incorrect' };
    const salt = bcrypt.genSaltSync(10);
    const hash = bcrypt.hashSync(newPassword, salt);
    await pool.execute('UPDATE users SET PasswordHash = ?, MustChangePassword = 0 WHERE Id = ?', [hash, userId]);
    // The session is the authority for the rest of this window; clear the
    // pending-change gate once the password has actually been replaced.
    if (String(g.session.userId) === String(userId)) {
      g.session.mustChangePassword = false;
    }
    return { success: true };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('settings:deleteUser', async (event, { id }) => {
  try {
    const g = authGuard(event, ['Admin']);
    if (!g.ok) return { success: false, error: g.error };
    if (Number(id) === Number(g.session.userId)) {
      return { success: false, error: 'You cannot delete your own account.' };
    }
    const pool = db.getPool();
    const locked = await rejectIfLocked(pool);
    if (locked) return locked;
    const [existing] = await pool.execute('SELECT Role FROM users WHERE Id = ?', [id]);
    if (existing.length === 0) return { success: false, error: 'User not found' };
    if (existing[0].Role === 'Admin' || existing[0].Role === 'Branch Manager') {
      const [cntRows] = await pool.execute(
        "SELECT COUNT(*) as cnt FROM users WHERE Role IN ('Admin','Branch Manager') AND IsActive = 1 AND IsLocked = 0 AND Id != ?",
        [id]
      );
      if (cntRows[0].cnt === 0) return { success: false, error: 'Cannot delete the last active administrator account.' };
    }
    await pool.execute('DELETE FROM users WHERE Id = ?', [id]);
    await logDataChange(pool, 'user', id, 'delete', g.session.userId || null);
    broadcastDataChanged();
    return { success: true };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('settings:resetPassword', async (event, { id }) => {
  try {
    const g = authGuard(event, ['Admin']);
    if (!g.ok) return { success: false, error: g.error };
    const pool = db.getPool();
    const locked = await rejectIfLocked(pool);
    if (locked) return locked;
    const [existing] = await pool.execute('SELECT Id FROM users WHERE Id = ?', [id]);
    if (existing.length === 0) return { success: false, error: 'User not found' };
    if (Number(id) === Number(g.session.userId)) {
      return { success: false, error: 'Use Change Password to update your own password.' };
    }
    const crypto = require('crypto');
    // 48 bits of entropy; the temporary password is displayed to the admin and
    // must be replaced by the user on next login.
    const tempPassword = crypto.randomBytes(6).toString('hex');
    const salt = bcrypt.genSaltSync(10);
    const hash = bcrypt.hashSync(tempPassword, salt);
    await pool.execute('UPDATE users SET PasswordHash = ?, MustChangePassword = 1 WHERE Id = ?', [hash, id]);
    // Force every window currently logged in as this user to re-authenticate
    // with the temporary password and complete the password change.
    for (const [senderId, s] of sessions) {
      if (Number(s.userId) === Number(id)) sessions.delete(senderId);
    }
    return { success: true, tempPassword };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('settings:activityLogs', async (event, { search, action, dateFrom, dateTo, page = 1, pageSize = 20 } = {}) => {
  const g = authGuard(event, ['Admin']);
  if (!g.ok) return { success: false, error: g.error };
  try {
    const pool = db.getPool();
    const conditions = ['a.Action IN (?, ?, ?)'];
    const params = ['Login', 'Logout', 'Login Failed'];

    page = Math.max(1, parseInt(page, 10) || 1);
    pageSize = Math.min(Math.max(1, parseInt(pageSize, 10) || 20), 200);

    if (search) {
      conditions.push('u.FullName LIKE ?');
      params.push(`%${search}%`);
    }
    if (action) {
      conditions.push('a.Action = ?');
      params.push(action);
    }
    if (dateFrom) {
      conditions.push('a.CreatedAt >= ?');
      params.push(dateFrom);
    }
    if (dateTo) {
      conditions.push('a.CreatedAt <= ?');
      params.push(dateTo + ' 23:59:59');
    }

    const where = 'WHERE ' + conditions.join(' AND ');
    const offset = Math.max(0, (page - 1)) * pageSize;

    const [countRows] = await pool.execute(
      `SELECT COUNT(*) as total FROM ActivityLogs a LEFT JOIN users u ON a.AdminUserId = u.Id ${where}`,
      params);
    const total = countRows[0].total;

    const [rows] = await pool.execute(
      `SELECT a.*, u.FullName, u.Role FROM ActivityLogs a LEFT JOIN users u ON a.AdminUserId = u.Id ${where} ORDER BY a.CreatedAt DESC LIMIT ? OFFSET ?`,
      [...params, pageSize, offset]);

    return { success: true, data: rows, total };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

// Section 19: financial/operational audit trail (Admin-only). Distinct from the
// Activity Log, which records only login lifecycle events.
ipcMain.handle('settings:auditLogs', async (event, { search, action, dateFrom, dateTo, page = 1, pageSize = 20 } = {}) => {
  const g = authGuard(event, ['Admin']);
  if (!g.ok) return { success: false, error: g.error };
  try {
    const pool = db.getPool();
    const conditions = [];
    const params = [];

    page = Math.max(1, parseInt(page, 10) || 1);
    pageSize = Math.min(Math.max(1, parseInt(pageSize, 10) || 20), 200);

    if (search) {
      conditions.push('u.FullName LIKE ?');
      params.push(`%${search}%`);
    }
    if (action) {
      conditions.push('a.Action = ?');
      params.push(action);
    }
    if (dateFrom) {
      conditions.push('a.CreatedAt >= ?');
      params.push(dateFrom);
    }
    if (dateTo) {
      conditions.push('a.CreatedAt <= ?');
      params.push(dateTo + ' 23:59:59');
    }

    const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
    const offset = Math.max(0, (page - 1)) * pageSize;

    const [countRows] = await pool.execute(
      `SELECT COUNT(*) as total FROM audit_logs a LEFT JOIN users u ON a.AdminUserId = u.Id ${where}`,
      params);
    const total = countRows[0].total;

    const [rows] = await pool.execute(
      `SELECT a.*, u.FullName, u.Role FROM audit_logs a LEFT JOIN users u ON a.AdminUserId = u.Id ${where} ORDER BY a.CreatedAt DESC LIMIT ? OFFSET ?`,
      [...params, pageSize, offset]);

    return { success: true, data: rows, total };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('settings:backup', async (event) => {
  try {
    const g = authGuard(event, ['Admin']);
    if (!g.ok) return { success: false, error: g.error };
    const { execFile } = require('child_process');
    const fs = require('fs');
    const backupDir = path.join(app.getPath('documents'), 'GoldenHopeBackups');
    if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const dateStr = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
    const timeStr = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const filename = `goldenhope_backup_${dateStr}_${timeStr}.dump`;
    const filepath = path.join(backupDir, filename);
    const pgDumpPath = findPgBinary('pg_dump');
    if (!pgDumpPath) {
      return { success: false, error: 'pg_dump not found. Ensure PostgreSQL is installed (standalone or portable).' };
    }
    return new Promise((resolve) => {
      let resolved = false;
      let errMsg = '';
      let outMsg = '';
      const safeResolve = (val) => { if (!resolved) { resolved = true; resolve(val); } };
      const dbUser = process.env.DB_USER || 'postgres';
      const dbPass = process.env.DB_PASSWORD || '';
      const dbHost = process.env.DB_HOST || 'localhost';
      const dbPort = process.env.DB_PORT || '5433';
      const dbName = process.env.DB_NAME || 'goldenhope_db';
      const pgArgs = ['-U', dbUser, '-h', dbHost, '-p', dbPort, '-Fc', '--no-owner', '--no-privileges', '-d', dbName, '-f', filepath];
      const env = { ...process.env };
      if (dbPass) env.PGPASSWORD = dbPass;
      const dump = execFile(pgDumpPath, pgArgs, { timeout: 120000, env });
      dump.stderr.on('data', (d) => { errMsg += d.toString(); });
      dump.stdout.on('data', (d) => { outMsg += d.toString(); });
      dump.on('exit', (code) => {
        if (code === 0) {
          // Sanity check: -Fc must produce a custom-format file beginning with
          // "PGDMP". If pg_dump emitted plain SQL (wrong binary/version), reject
          // it so the user isn't left with a non-restorable backup.
          let ok = true;
          try {
            const fd = fs.openSync(filepath, 'r');
            const head = Buffer.alloc(5);
            fs.readSync(fd, head, 0, 5, 0);
            fs.closeSync(fd);
            ok = head.toString('latin1', 0, 5) === 'PGDMP';
          } catch (_) { ok = false; }
          if (!ok) {
            try { fs.unlinkSync(filepath); } catch (_) {}
            db.getPool().execute(
              "INSERT INTO notifications (member_id, type, title, message, priority) VALUES (NULL, 'db_backup_failed', 'Database Backup Failed', ?, 'critical')",
              ['Database backup failed. pg_dump produced an invalid (non-PostgreSQL) file. Ensure the correct PostgreSQL version is installed.']
            ).catch(() => {});
            safeResolve({ success: false, error: 'Backup failed: pg_dump produced an invalid (non-PostgreSQL) file. Ensure the correct PostgreSQL version is installed.' });
            return;
          }
          db.getPool().execute(
            "INSERT INTO notifications (member_id, type, title, message, priority) VALUES (NULL, 'db_backup_completed', 'Database Backup Completed', ?, 'info')",
            [`Database backup completed successfully. File: ${filename}. Path: ${backupDir}.`]
          ).catch(() => {});
          safeResolve({ success: true, path: filepath });
        } else {
          // A failed dump can leave a truncated .dump file behind. Remove it so
          // the user never mistakes it for a usable backup.
          try { fs.unlinkSync(filepath); } catch (_) {}
          const detail = (errMsg || outMsg || 'pg_dump exited with an error (no details captured)').trim();
          db.getPool().execute(
            "INSERT INTO notifications (member_id, type, title, message, priority) VALUES (NULL, 'db_backup_failed', 'Database Backup Failed', ?, 'critical')",
            [`Database backup failed: ${detail}`]
          ).catch(() => {});
          safeResolve({ success: false, error: 'Database backup failed: ' + friendlyPgVersionError(detail) });
        }
      });
      dump.on('error', (err) => {
        try { fs.unlinkSync(filepath); } catch (_) {}
        safeResolve({ success: false, error: err.message });
      });
    });
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('settings:restore', async (event, { filepath }) => {
  let claimedRestoreSlot = false;
  try {
    const g = authGuard(event, ['Admin']);
    if (!g.ok) return { success: false, error: g.error };
    if (restoreInProgress) {
      return { success: false, error: 'A database restore is already in progress.' };
    }
    restoreInProgress = true;
    claimedRestoreSlot = true;
    const { execFile } = require('child_process');
    const fs = require('fs');
    if (typeof filepath !== 'string' || !/\.(dump|sql)$/i.test(filepath)) {
      return { success: false, error: 'Invalid backup file. Only .dump (PostgreSQL custom) or .sql (plain SQL) backup files are supported.' };
    }
    if (!fs.existsSync(filepath)) return { success: false, error: 'File not found' };

    const dbUser = process.env.DB_USER || 'postgres';
    const dbPass = process.env.DB_PASSWORD || '';
    const dbHost = process.env.DB_HOST || 'localhost';
    const dbPort = process.env.DB_PORT || '5433';
    const dbName = process.env.DB_NAME || 'goldenhope_db';
    const env = { ...process.env };
    if (dbPass) env.PGPASSWORD = dbPass;
    // Bulk-restore tuning: skip WAL fsync per commit (huge speedup) and give
    // index/constraint builds more memory. Data is rebuilt from the dump, so
    // losing the last WAL on crash mid-restore is irrelevant.
    env.PGOPTIONS = '-c synchronous_commit=off -c maintenance_work_mem=1GB -c work_mem=128MB';

    // Detect format by magic bytes. Custom-format dumps begin with "PGDMP";
    // anything else is treated as a plain-text SQL dump.
    let isCustom = false;
    try {
      const fd = fs.openSync(filepath, 'r');
      const head = Buffer.alloc(5);
      fs.readSync(fd, head, 0, 5, 0);
      fs.closeSync(fd);
      isCustom = head.toString('latin1', 0, 5) === 'PGDMP';
    } catch (_) { /* fall back to pg_restore and let it report the real error */ }

    const runProc = (bin, args) => new Promise((resolve) => {
      let errMsg = '';
      const proc = execFile(bin, args, { timeout: 600000, env });
      proc.stderr.on('data', (d) => { errMsg += d.toString(); });
      proc.on('exit', (code) => resolve({ code: code === null ? -1 : code, errMsg }));
      proc.on('error', (err) => resolve({ code: -1, errMsg: err.message }));
    });

    // Safety net: snapshot the live database BEFORE anything is dropped. If the
    // selected file is corrupt, truncated, or the wrong format, this dump is the
    // only way back. A failed safety dump aborts the restore with the live
    // database completely untouched.
    const pad2 = (n) => String(n).padStart(2, '0');
    const now = new Date();
    const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}_${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
    const safetyDir = path.join(app.getPath('documents'), 'GoldenHopeBackups');
    if (!fs.existsSync(safetyDir)) fs.mkdirSync(safetyDir, { recursive: true });
    const safetyPath = path.join(safetyDir, `pre-restore_${stamp}.dump`);
    const pgDumpPath = findPgBinary('pg_dump');
    if (!pgDumpPath) {
      return { success: false, error: 'pg_dump not found. A pre-restore safety backup is required, so the restore was aborted.' };
    }
    const safety = await runProc(pgDumpPath, ['-U', dbUser, '-h', dbHost, '-p', dbPort, '-Fc', '--no-owner', '--no-privileges', '-d', dbName, '-f', safetyPath]);
    const isPgDump = (p) => {
      try {
        const fd = fs.openSync(p, 'r');
        const head = Buffer.alloc(5);
        fs.readSync(fd, head, 0, 5, 0);
        fs.closeSync(fd);
        return head.toString('latin1', 0, 5) === 'PGDMP';
      } catch (_) { return false; }
    };
    if (safety.code !== 0 || !isPgDump(safetyPath)) {
      try { fs.unlinkSync(safetyPath); } catch (_) {}
      return {
        success: false,
        error: 'Pre-restore safety backup failed, so the database was left untouched. ' +
          friendlyPgVersionError(safety.errMsg || 'pg_dump did not produce a valid backup.')
      };
    }

    // Stop background DB activity (sync poll) and tear down the live pool only
    // AFTER the safety dump exists. pg_restore --clean / DROP SCHEMA take ACCESS
    // EXCLUSIVE locks; an open pool lets the sync poll (every 5s) reconnect and
    // queue against those locks, which makes the restore hang ("keeps loading").
    if (syncPollTimer) { try { clearInterval(syncPollTimer); } catch (_) {} syncPollTimer = null; }
    try { await stopSyncTransportService(); } catch (_) { /* transport already stopped */ }
    try {
      const livePool = db.getPool();
      if (livePool && typeof livePool.end === 'function') { try { await livePool.end(); } catch (_) {} }
    } catch (_) {}
    try { db.resetPool(); } catch (_) {}

    // Best-effort automatic rollback if the selected dump cannot be restored.
    const restoreFromSafety = async () => {
      const psql = findPgBinary('psql');
      const pgRestore = findPgBinary('pg_restore');
      if (!psql || !pgRestore) {
        return { ok: false, error: 'PostgreSQL client tools are missing; restore the safety backup manually: ' + safetyPath };
      }
      const reset = await runProc(psql, ['-U', dbUser, '-h', dbHost, '-p', dbPort, '-d', dbName, '-c', 'DROP SCHEMA public CASCADE; CREATE SCHEMA public;']);
      if (reset.code !== 0) {
        return { ok: false, error: 'Could not reset the schema before rollback: ' + (reset.errMsg || 'unknown error') + '. Safety backup: ' + safetyPath };
      }
      const restored = await runProc(pgRestore, ['-U', dbUser, '-h', dbHost, '-p', dbPort, '-d', dbName, safetyPath]);
      if (restored.code !== 0) {
        return { ok: false, error: 'Rollback failed: ' + friendlyPgVersionError(restored.errMsg || 'unknown error') + '. Safety backup: ' + safetyPath };
      }
      return { ok: true };
    };

    // A restore that exits 0 but leaves no core tables is still a failed restore.
    const verifyRestore = async () => {
      try {
        const [rows] = await db.getPool().execute(
          "SELECT to_regclass('public.members') IS NOT NULL AS members, to_regclass('public.users') IS NOT NULL AS users, to_regclass('public.remittances') IS NOT NULL AS remittances"
        );
        return !!(rows[0] && rows[0].members && rows[0].users && rows[0].remittances);
      } catch (_) { return false; }
    };

    const finalize = async (result) => {
      // A restore replaces the whole public schema with whatever the backup
      // contains. Backups made by older versions predate newer tables/columns
      // (e.g. member_renewals and the mf_locked_* columns), so re-apply the
      // idempotent schema and migrations immediately. Without this, every save
      // that touches a newer table fails with "relation ... does not exist"
      // until the app is restarted.
      let migrationsError = null;
      try {
        // Throw away any connections opened by the verification step so the
        // migration runner starts against the restored schema, not a half-dead
        // pool from before the restore.
        try { db.resetPool(); } catch (_) {}
        await runMigrations(db.getPool());
      } catch (err) {
        migrationsError = err;
        console.error('Post-restore migrations failed:', err && err.message ? err.message : err);
      }
      try {
        db.getPool().execute(
          "INSERT INTO notifications (member_id, type, title, message, priority) VALUES (NULL, ?, 'Database Restore " + (result.success ? 'Completed' : 'Failed') + "', ?, ?)",
          [
            result.success ? 'db_restore_completed' : 'db_restore_failed',
            result.success ? `Database restored successfully from: ${filepath}.` : `Database restore failed: ${result.error}`,
            result.success ? 'info' : 'critical'
          ]
        ).catch(() => {});
      } catch (_) {}
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents) {
        setTimeout(() => {
          try { db.resetPool(); } catch (_) { /* pool may already be closed */ }
          startSyncTransportService();
          try { startSyncPolling(); } catch (_) { /* restart background polling */ }
          if (result.success) {
            try { mainWindow.webContents.reloadIgnoringCache(); } catch (_) {}
          }
        }, 1200);
      }
      if (migrationsError) {
        const base = result.error ? `${result.error} ` : '';
        return {
          success: false,
          error: `${base}The restore finished but the post-restore schema upgrade failed: ${migrationsError.message}`
        };
      }
      return result;
    };

    if (isCustom) {
      const pgRestorePath = findPgBinary('pg_restore');
      if (!pgRestorePath) return { success: false, error: 'pg_restore not found. Ensure PostgreSQL is installed (standalone or portable).' };
      const psqlPathForCustom = findPgBinary('psql');
      if (!psqlPathForCustom) return { success: false, error: 'psql not found. Ensure PostgreSQL is installed (standalone or portable).' };
      // Circular FKs (personnel <-> branches) make `pg_restore --clean --if-exists`
      // fail: `ALTER TABLE ... DROP CONSTRAINT personnel_pkey` is rejected because
      // FKs in branches still depend on the PK index. The dump's DROP order
      // cannot satisfy a cycle. Wipe the schema with CASCADE first (same as the
      // plain-SQL path), then restore WITHOUT --clean.
      const cleanupCustom = await runProc(psqlPathForCustom, ['-U', dbUser, '-h', dbHost, '-p', dbPort, '-d', dbName, '-c', 'DROP SCHEMA public CASCADE; CREATE SCHEMA public;']);
      if (cleanupCustom.code !== 0) {
        // The schema may already be half-dropped; put the safety dump back.
        const rollback = await restoreFromSafety();
        return finalize({
          success: false,
          error: 'Failed to reset schema before restore: ' + (cleanupCustom.errMsg || 'unknown error') +
            (rollback.ok ? ' The database was automatically restored to its pre-restore state.' : ' ' + rollback.error)
        });
      }
      const r = await runProc(pgRestorePath, ['-U', dbUser, '-h', dbHost, '-p', dbPort, '-d', dbName, filepath]);
      if (r.code !== 0) {
        const rollback = await restoreFromSafety();
        return finalize({
          success: false,
          error: 'Restore failed: ' + friendlyPgVersionError(r.errMsg || 'unknown error') +
            (rollback.ok ? ' The database was automatically restored to its pre-restore state.' : ' ' + rollback.error)
        });
      }
      if (!(await verifyRestore())) {
        const rollback = await restoreFromSafety();
        return finalize({
          success: false,
          error: 'Restore finished but the core tables are missing.' +
            (rollback.ok ? ' The database was automatically restored to its pre-restore state.' : ' ' + rollback.error)
        });
      }
      return finalize({ success: true, safetyBackup: safetyPath });
    }

    // Plain SQL dump: reset the public schema so the dump applies cleanly
    // without "already exists" conflicts, then replay the file with psql.
    const psqlPath = findPgBinary('psql');
    if (!psqlPath) return { success: false, error: 'psql not found. Ensure PostgreSQL is installed (standalone or portable).' };
    const cleanup = await runProc(psqlPath, ['-U', dbUser, '-h', dbHost, '-p', dbPort, '-d', dbName, '-c', 'DROP SCHEMA public CASCADE; CREATE SCHEMA public;']);
    if (cleanup.code !== 0) {
      // The schema may already be half-dropped; put the safety dump back.
      const rollback = await restoreFromSafety();
      return finalize({
        success: false,
        error: 'Failed to reset schema before SQL restore: ' + (cleanup.errMsg || 'unknown error') +
          (rollback.ok ? ' The database was automatically restored to its pre-restore state.' : ' ' + rollback.error)
      });
    }
    const r = await runProc(psqlPath, ['-U', dbUser, '-h', dbHost, '-p', dbPort, '-d', dbName, '-v', 'ON_ERROR_STOP=1', '-f', filepath]);
    if (r.code !== 0) {
      const rollback = await restoreFromSafety();
      return finalize({
        success: false,
        error: 'Restore failed: ' + friendlyPgVersionError(r.errMsg || 'unknown error') +
          (rollback.ok ? ' The database was automatically restored to its pre-restore state.' : ' ' + rollback.error)
      });
    }
    if (!(await verifyRestore())) {
      const rollback = await restoreFromSafety();
      return finalize({
        success: false,
        error: 'Restore finished but the core tables are missing.' +
          (rollback.ok ? ' The database was automatically restored to its pre-restore state.' : ' ' + rollback.error)
      });
    }
    return finalize({ success: true, safetyBackup: safetyPath });
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  } finally {
    if (claimedRestoreSlot) restoreInProgress = false;
  }
});

// ===== DIALOG IPC =====
ipcMain.handle('dialog:openFile', async (event) => {
  const g = authGuard(event, ['Admin']);
  if (!g.ok) return { success: false, error: g.error };
  const { dialog } = require('electron');
  const result = await dialog.showOpenDialog({
    properties: ['openFile'],
    filters: [{ name: 'PostgreSQL Backup Files (.dump, .sql)', extensions: ['dump', 'sql'] }]
  });
  if (result.canceled || result.filePaths.length === 0) return { success: false };
  return { success: true, path: result.filePaths[0] };
});

// ===== SYSTEM-WIDE CONFIGURABLE MONTH LOCK IPC =====

// Core state machine: returns active lock or null; handles Scheduled?Active and Active?Expired transitions
async function checkSystemLock(pool) {
  const [rows] = await pool.execute(
    "SELECT * FROM lock_logs WHERE Status IN ('Scheduled', 'Active') ORDER BY Id DESC LIMIT 1"
  );
  if (rows.length === 0) return null;
  const lock = rows[0];
  const now = new Date();

  if (lock.Status === 'Scheduled') {
    if (now >= new Date(lock.LockStart) && now < new Date(lock.LockEnd)) {
      await pool.execute("UPDATE lock_logs SET Status = 'Active', UpdatedAt = NOW() WHERE Id = ?", [lock.Id]);
      lock.Status = 'Active';
      return lock;
    }
    if (now >= new Date(lock.LockEnd)) {
      await pool.execute("UPDATE lock_logs SET Status = 'Expired', UpdatedAt = NOW() WHERE Id = ?", [lock.Id]);
      return null;
    }
    return null; // Scheduled but not yet active
  }

  if (lock.Status === 'Active') {
    if (now >= new Date(lock.LockEnd)) {
      await pool.execute("UPDATE lock_logs SET Status = 'Expired', UpdatedAt = NOW() WHERE Id = ?", [lock.Id]);
      return null;
    }
    return lock;
  }

  return null;
}

// Returns the current schedule (Scheduled or Active) without triggering transitions
async function getLockSchedule(pool) {
  const [rows] = await pool.execute(
    "SELECT * FROM lock_logs WHERE Status IN ('Scheduled', 'Active') ORDER BY Id DESC LIMIT 1"
  );
  return rows.length > 0 ? rows[0] : null;
}

ipcMain.handle('lock:check', async (event) => {
  try {
    const g = authGuard(event);
    if (!g.ok) return { success: false, error: g.error };
    const pool = db.getPool();
    const activeLock = await checkSystemLock(pool);
    const schedule = await getLockSchedule(pool);
    return { success: true, data: activeLock, locked: !!activeLock, schedule };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('lock:set', async (event, { startDate, startTime, endDate, endTime, reason }) => {
  try {
    const g = authGuard(event, ['Admin']);
    if (!g.ok) return { success: false, error: g.error };
    const pool = db.getPool();

    // Prevent overlapping active/scheduled locks
    const existingSchedule = await getLockSchedule(pool);
    if (existingSchedule) {
      return {
        success: false,
        error: `A System Lock is already scheduled from ${new Date(existingSchedule.LockStart).toLocaleString()} until ${new Date(existingSchedule.LockEnd).toLocaleString()}.`
      };
    }

    const lockStart = new Date(`${startDate}T${startTime}`);
    const lockEnd = new Date(`${endDate}T${endTime}`);

    if (isNaN(lockStart.getTime()) || isNaN(lockEnd.getTime())) {
      return { success: false, error: 'Invalid date or time format.' };
    }
    if (lockEnd <= lockStart) {
      return { success: false, error: 'Unlock date and time must be later than the lock start date and time.' };
    }

    const uid = g.session.userId || null;
    const status = lockStart <= new Date() ? 'Active' : 'Scheduled';
    const [result] = await pool.execute(
      'INSERT INTO lock_logs (Status, LockedBy, LockStart, LockEnd, Reason) VALUES (?, ?, ?, ?, ?)',
      [status, uid, lockStart, lockEnd, reason || null]
    );

    // Audit log
    try {
      const desc = status === 'Active'
        ? `System lock activated. Ends: ${lockEnd.toLocaleString()}`
        : `System lock scheduled from ${lockStart.toLocaleString()} to ${lockEnd.toLocaleString()}`;
      await logAudit(pool, uid, 'Month Locked', desc);
    } catch (_) {}

    // Notify
    try {
      const msg = status === 'Active'
        ? `The system is now locked for reconciliation. Data entry is disabled until ${lockEnd.toLocaleString()}.`
        : `A system lock has been scheduled from ${lockStart.toLocaleString()} to ${lockEnd.toLocaleString()}.`;
      await pool.execute(
        "INSERT INTO notifications (member_id, type, title, message, priority) VALUES (NULL, 'month_locked', 'Month Locked', ?, 'info')",
        [msg]
      );
    } catch (_) {}

    return { success: true, data: { id: result.insertId, status, lockStart: lockStart.toISOString(), lockEnd: lockEnd.toISOString() } };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('lock:cancel', async (event) => {
  try {
    const g = authGuard(event, ['Admin']);
    if (!g.ok) return { success: false, error: g.error };
    const pool = db.getPool();
    const schedule = await getLockSchedule(pool);
    if (!schedule) {
      return { success: false, error: 'No active or scheduled lock found.' };
    }

    await pool.execute(
      "UPDATE lock_logs SET Status = 'Cancelled', UpdatedAt = NOW() WHERE Id = ?",
      [schedule.Id]
    );

    // Audit log
    try {
      await logAudit(pool, g.session.userId || null, 'Month Unlocked', `System lock cancelled by administrator. Was scheduled: ${new Date(schedule.LockStart).toLocaleString()} to ${new Date(schedule.LockEnd).toLocaleString()}`);
    } catch (_) {}

    // Notify
    try {
      await pool.execute(
        "INSERT INTO notifications (member_id, type, title, message, priority) VALUES (NULL, 'month_lock_overridden', 'Lock Overridden', ?, 'warning')",
        ['The system lock has been cancelled. Data entry is now enabled.']
      );
    } catch (_) {}

    return { success: true };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

// ===== LOCK GUARD: all data-modifying handlers call this =====

async function rejectIfLocked(pool) {
  const lock = await checkSystemLock(pool);
  if (lock) {
    const unlockDate = new Date(lock.LockEnd).toLocaleString();
    return { success: false, locked: true, error: `System is locked for monthly reconciliation. Data entry is disabled until ${unlockDate}.` };
  }
  return null;
}

// ===== EXCEL EXPORT IPC =====

ipcMain.handle('export:excel', async (event, { data, filename }) => {
  try {
    const g = authGuard(event);
    if (!g.ok) return { success: false, error: g.error };
    const ExcelJS = require('exceljs');
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Report');
    if (data.length > 0) {
      const cols = Object.keys(data[0]);
      sheet.columns = cols.map(c => ({ header: c, key: c, width: 20 }));
      data.forEach(row => sheet.addRow(row));
      sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
      sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2563EB' } };
    }
    const buffer = await workbook.xlsx.writeBuffer();
    return { success: true, data: [...buffer], filename };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

// ===== PDF EXPORT IPC =====

async function loadPdfHtmlWindow(pdfWindow, html) {
  const fs = require('fs');
  const os = require('os');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-pdf-'));
  const file = path.join(tmpDir, 'report.html');
  fs.writeFileSync(file, withPdfCsp(html), 'utf8');
  pdfWindow.webContents.on('will-navigate', (e, url) => { e.preventDefault(); });
  pdfWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  pdfWindow.on('closed', () => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  });
  await pdfWindow.loadFile(file);
  return tmpDir;
}

// Reports are assembled from database values, so the print document is treated
// as untrusted input: a stored value could still smuggle markup past an
// unescaped sink elsewhere. The PDF renderer only needs inline CSS and data:
// images, so lock the document down to exactly that. This runs before the file
// is written, so no script or external request can execute during rendering.
function withPdfCsp(html) {
  const csp = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'; font-src data:;">';
  const doc = String(html || '');
  if (/<head[^>]*>/i.test(doc)) return doc.replace(/<head[^>]*>/i, (m) => m + csp);
  if (/<html[^>]*>/i.test(doc)) return doc.replace(/<html[^>]*>/i, (m) => m + csp);
  return csp + doc;
}

ipcMain.handle('export:printToPDF', async (event, { html, filename }) => {
  let pdfWindow = null;
  try {
    const g = authGuard(event);
    if (!g.ok) return { success: false, error: g.error };
    const { BrowserWindow } = require('electron');
    pdfWindow = new BrowserWindow({
      show: false,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
    });
    await loadPdfHtmlWindow(pdfWindow, html);
    const pdf = await pdfWindow.webContents.printToPDF({
      printBackground: true,
      pageSize: 'A4',
      landscape: false
    });
    return { success: true, data: [...pdf], filename };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  } finally {
    if (pdfWindow) pdfWindow.close();
  }
});

ipcMain.handle('export:printToPDFLandscape', async (event, { html, filename }) => {
  let pdfWindow = null;
  try {
    const g = authGuard(event);
    if (!g.ok) return { success: false, error: g.error };
    const { BrowserWindow } = require('electron');
    pdfWindow = new BrowserWindow({
      show: false,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
    });
    await loadPdfHtmlWindow(pdfWindow, html);
    const pdf = await pdfWindow.webContents.printToPDF({
      printBackground: true,
      pageSize: 'Legal',
      landscape: true,
      marginsType: 0
    });
    return { success: true, data: [...pdf], filename };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  } finally {
    if (pdfWindow) pdfWindow.close();
  }
});

ipcMain.handle('export:printToPDFPortrait', async (event, { html, filename }) => {
  let pdfWindow = null;
  try {
    const g = authGuard(event);
    if (!g.ok) return { success: false, error: g.error };
    const { BrowserWindow } = require('electron');
    pdfWindow = new BrowserWindow({
      show: false,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
    });
    await loadPdfHtmlWindow(pdfWindow, html);
    const pdf = await pdfWindow.webContents.printToPDF({
      printBackground: true,
      pageSize: 'A4',
      landscape: false,
      marginsType: 0
    });
    return { success: true, data: [...pdf], filename };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  } finally {
    if (pdfWindow) pdfWindow.close();
  }
});

// Exact physical paper size for PDFs (e.g. Long Bond 8.5x13in, which has no
// named Electron pageSize). Verified against Electron 43/Chromium: the
// printToPDF `pageSize: {width,height}` micron object is REJECTED
// ("Printing failed"), and `@page` with an orientation keyword after explicit
// lengths is ignored (falls back to Letter). So the size MUST come from CSS
// as `@page { size: <W>mm <H>mm; }` (pre-swapped, no keyword) with
// preferCSSPageSize — that combination produces byte-exact page sizes.
ipcMain.handle('export:printToPDFCustom', async (event, { html, filename }) => {
  let pdfWindow = null;
  try {
    const g = authGuard(event);
    if (!g.ok) return { success: false, error: g.error };
    const { BrowserWindow } = require('electron');
    pdfWindow = new BrowserWindow({
      show: false,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
    });
    await loadPdfHtmlWindow(pdfWindow, html);
    const pdf = await pdfWindow.webContents.printToPDF({
      printBackground: true,
      preferCSSPageSize: true,
      marginsType: 1
    });
    return { success: true, data: [...pdf], filename };
  } catch (error) {
    console.error('[printToPDFCustom] failed:', error && error.message);
    return { success: false, error: (error && error.message) || 'Print failed' };
  } finally {
    if (pdfWindow) pdfWindow.close();
  }
});

ipcMain.handle('reports:getPrinters', async (event) => {
  try {
    const g = authGuard(event);
    if (!g.ok) return { success: false, error: g.error };
    const printers = await event.sender.getPrintersAsync();
    return {
      success: true,
      printers: (printers || []).map(p => ({ name: p.name, displayName: p.displayName || p.name, isDefault: !!p.isDefault }))
    };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

// Silent (dialog-free) printing to a named printer. Paper-size support stays
// driver-dependent: Electron forwards landscape/deviceName, but the document
// CSS (@page size + margins) is what Chromium honors — printToPDF rejects
// micron pageSize objects, so none are sent here either. The printer
// ultimately decides. Failures return the raw error so the renderer can
// fall back to the dialog flow.
ipcMain.handle('reports:silentPrint', async (event, { html, deviceName, landscape }) => {
  let printWindow = null;
  try {
    const g = authGuard(event);
    if (!g.ok) return { success: false, error: g.error };
    if (!deviceName || !String(deviceName).trim()) return { success: false, error: 'No printer selected.' };
    const { BrowserWindow } = require('electron');
    printWindow = new BrowserWindow({
      show: false,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
    });
    await loadPdfHtmlWindow(printWindow, html);
    await printWindow.webContents.print({
      silent: true,
      printBackground: true,
      deviceName: String(deviceName),
      landscape: landscape === true
    });
    return { success: true };
  } catch (error) {
    console.error('[silentPrint] failed:', error && error.message);
    return { success: false, error: (error && error.message) || 'Print failed' };
  } finally {
    if (printWindow) printWindow.close();
  }
});

ipcMain.handle('export:getLogoBase64', async (event) => {
  try {
    const g = authGuard(event);
    if (!g.ok) return { success: false, error: g.error };
    const fs = require('fs');
    const path = require('path');
    const logoPath = path.join(__dirname, 'assets', 'logo.png');
    if (fs.existsSync(logoPath)) {
      const data = fs.readFileSync(logoPath);
      const base64 = data.toString('base64');
      return { success: true, dataUrl: `data:image/png;base64,${base64}` };
    }
    return { success: true, dataUrl: null };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

// ===== ACTIVITY LOG IPC =====

// Intentionally reachable BEFORE authentication, because the login window logs
// failed attempts here and there is no session to check yet.
//
// SECURITY: the identity is taken from the session store ONLY. This handler used
// to prefer the renderer-supplied `userId` when one was present, which let any
// renderer - including the pre-auth login page - attribute an audit entry to an
// arbitrary user id. The renderer's `userId` argument is now ignored entirely.
// When there is no session (failed login) the entry is recorded with a NULL
// AdminUserId, so it can never be mistaken for a real user.
ipcMain.handle('activity:log', async (event, { userId, action, description, ipAddress, userAgent, status } = {}) => {
  try {
    const g = getSession(event);
    const effectiveUserId = g ? g.userId : null;

    // These strings come from the renderer, so bound them rather than trusting
    // them: an audit row must not be able to grow unbounded or break the log UI.
    const clip = (v, max) => {
      const s = v === undefined || v === null ? '' : String(v);
      return s.length > max ? s.slice(0, max) : s;
    };
    const allowedStatus = ['Success', 'Failed'].includes(status) ? status : 'Success';

    await db.getPool().execute(
      'INSERT INTO ActivityLogs (AdminUserId, Action, Description, IpAddress, UserAgent, Status) VALUES (?,?,?,?,?,?)',
      [
        effectiveUserId,
        clip(action, 100),
        clip(description, 1000),
        clip(ipAddress, 100),
        clip(userAgent, 300),
        allowedStatus
      ]);
    return { success: true };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

// ===== COMMISSION CONFIG IPC =====

ipcMain.handle('commission:getConfig', async (event) => {
  try {
    const g = authGuard(event);
    if (!g.ok) return { success: false, error: g.error };
    const [rows] = await db.getPool().execute('SELECT * FROM commission_config ORDER BY Id DESC LIMIT 1');
    if (rows.length > 0) {
      return { success: true, config: BusinessRules.normalizeConfig(rows[0]) };
    }
    return { success: true, config: BusinessRules.normalizeConfig(null) };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

// ===== BUSINESS RULES IPC =====
// Exposes the single source of truth to the renderer so every screen
// (dashboard, reports, remittance, members, SOA) uses one set of rules.

ipcMain.handle('business:getRules', async (event) => {
  try {
    const g = authGuard(event);
    if (!g.ok) return { success: false, error: g.error };
    const cfg = await getCommissionConfigSql(db.getPool());
    return {
      success: true,
      rules: BusinessRules.RULES,
      commission: cfg
    };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('commission:saveConfig', async (event, config) => {
  try {
    const g = authGuard(event, ['Admin']);
    if (!g.ok) return { success: false, error: g.error };
    const pool = db.getPool();
    const locked = await rejectIfLocked(pool);
    if (locked) return locked;
    const mfAmount = parseFloat(config.MFAmount) || 0;
    const comAmount = parseFloat(config.COMAmount) || 0;
    const comAmountAlt = parseFloat(config.COMAmountAlt) || 0;
    const mfThreshold = parseFloat(config.MFThreshold) || 0;
    const altThreshold = parseFloat(config.AltThreshold) || 0;
    if (mfAmount < 0 || comAmount < 0 || comAmountAlt < 0 || mfThreshold < 0 || altThreshold < 0) {
      return { success: false, error: 'Commission values cannot be negative' };
    }
    // Approved business rule (two-tier): the Sales Coordinator commission is ₱120
    // for MF = 350 and ₱100 for MF = 250. Reject any attempt to save a different
    // commission so the values can never drift from the central constants.
    if (comAmount !== SALES_COORDINATOR_COMMISSION || comAmountAlt !== SALES_COORDINATOR_COMMISSION_ALT) {
      return { success: false, error: `Commission must be ₱${SALES_COORDINATOR_COMMISSION} for MF ${mfThreshold} and ₱${SALES_COORDINATOR_COMMISSION_ALT} for MF ${altThreshold} per approved business rule.` };
    }
    if (comAmount > mfAmount || comAmountAlt > mfAmount) {
      return { success: false, error: 'Commission cannot exceed membership fee amount' };
    }
    if (altThreshold > mfThreshold) {
      return { success: false, error: 'Alternate threshold cannot exceed the main threshold' };
    }
    const [existing] = await pool.execute('SELECT Id FROM commission_config LIMIT 1');
    if (existing.length > 0) {
      await pool.execute(
        'UPDATE commission_config SET MFAmount = ?, COMAmount = ?, COMAmountAlt = ?, MFThreshold = ?, AltThreshold = ? WHERE Id = ?',
        [mfAmount, comAmount, comAmountAlt, mfThreshold, altThreshold, existing[0].Id]
      );
    } else {
      await pool.execute(
        'INSERT INTO commission_config (MFAmount, COMAmount, COMAmountAlt, MFThreshold, AltThreshold) VALUES (?, ?, ?, ?, ?)',
        [mfAmount, comAmount, comAmountAlt, mfThreshold, altThreshold]
      );
    }
    return { success: true };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

// ===== BRANCHES IPC HANDLERS =====

ipcMain.handle('branches:list', async (event, { page = 1, pageSize = 50, search, status } = {}) => {
  try {
    const g = authGuard(event);
    if (!g.ok) return { success: false, error: g.error };
    const pool = db.getPool();
    pageSize = Math.min(Math.max(1, pageSize || 50), 100000);
    const offset = Math.max(0, (page - 1)) * pageSize;
    let where = 'WHERE 1=1';
    const params = [];
    if (search) {
      where += ' AND (Name LIKE ? OR Code LIKE ? OR Address LIKE ?)';
      const s = `%${search}%`;
      params.push(s, s, s);
    }
    if (status && status !== 'All') {
      where += ' AND Status = ?';
      params.push(status);
    }
    const [countRows] = await pool.execute(`SELECT COUNT(*) as total FROM branches ${where}`, params);
    const total = countRows[0].total;
    const [rows] = await pool.execute(
      `SELECT * FROM branches ${where} ORDER BY Id ASC LIMIT ? OFFSET ?`,
      [...params, pageSize, offset]
    );
    return { success: true, data: rows, total, page, pageSize, totalPages: Math.ceil(total / pageSize) };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('branches:save', async (event, { branch }) => {
  try {
    const g = authGuard(event, ['Admin']);
    if (!g.ok) return { success: false, error: g.error };
    const pool = db.getPool();
    const locked = await rejectIfLocked(pool);
    if (locked) return locked;
    const branchId = branch.Id && branch.Id !== 'null' ? branch.Id : null;
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      if (branchId) {
        await conn.execute('UPDATE branches SET Code=?,Name=?,Address=?,ContactNo=?,Status=? WHERE Id=?',
          [branch.Code || '', branch.Name || '', branch.Address || '', branch.ContactNo || '', branch.Status || 'Active', branchId]);
        await SyncWrite.recordEntityWrite(conn, {
          entityType: 'branch',
          localId: branchId,
          operation: 'UPDATE',
          actorUserId: g.session.userId || null,
        });
        await logDataChange(conn, 'branch', branchId, 'update', g.session.userId || null);
        await conn.commit();
        broadcastDataChanged();
        return { success: true, id: branchId };
      } else {
        const [result] = await conn.execute('INSERT INTO branches (Code,Name,Address,ContactNo,Status) VALUES (?,?,?,?,?)',
          [branch.Code || '', branch.Name || '', branch.Address || '', branch.ContactNo || '', branch.Status || 'Active']);
        await SyncWrite.recordEntityWrite(conn, {
          entityType: 'branch',
          localId: result.insertId,
          operation: 'INSERT',
          actorUserId: g.session.userId || null,
        });
        await logDataChange(conn, 'branch', result.insertId, 'create', g.session.userId || null);
        await conn.commit();
        broadcastDataChanged();
        return { success: true, id: result.insertId };
      }
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('branches:delete', async (event, { id }) => {
  try {
    const g = authGuard(event, ['Admin']);
    if (!g.ok) return { success: false, error: g.error };
    const pool = db.getPool();
    const locked = await rejectIfLocked(pool);
    if (locked) return locked;
    // Check if branch has personnel assigned
    const [personnel] = await pool.execute('SELECT COUNT(*) as cnt FROM personnel WHERE BranchId = ?', [id]);
    if (personnel[0].cnt > 0) {
      return { success: false, error: 'Cannot delete branch with active personnel. Remove or reassign personnel first.' };
    }
    // Check if branch has members assigned
    const [members] = await db.getPool().execute('SELECT COUNT(*) as cnt FROM members WHERE branch_id = ?', [id]);
    if (members[0].cnt > 0) {
      return { success: false, error: 'Cannot delete branch with members assigned. Reassign members first.' };
    }
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const syncContext = await SyncDelete.getDeletionContext(conn);
      if (syncContext.schemaEnabled) {
        const [rows] = await conn.execute('SELECT sync_uuid FROM branches WHERE "Id" = ?', [id]);
        const cancellable = rows.map((row) => row.sync_uuid).filter(Boolean);
        await SyncDelete.prepareDeletion(conn, { cancellable });
      }
      await conn.execute('DELETE FROM branches WHERE "Id" = ?', [id]);
      await conn.commit();
      await logDataChange(conn, 'branch', id, 'delete', g.session.userId || null);
      broadcastDataChanged();
      return { success: true };
    } catch (txErr) {
      await conn.rollback();
      throw txErr;
    } finally {
      conn.release();
    }
  } catch (error) {
    const blocked = syncDeleteFailure(error);
    if (blocked) return blocked;
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('branches:active', async (event) => {
  try {
    const g = authGuard(event);
    if (!g.ok) return { success: false, error: g.error };
    const [rows] = await db.getPool().execute("SELECT Id, Code, Name, Address FROM branches WHERE Status = 'Active' ORDER BY Id ASC");
    return { success: true, data: rows };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

// ===== PERSONNEL IPC HANDLERS =====

ipcMain.handle('personnel:list', async (event, { page = 1, pageSize = 50, search, branchId } = {}) => {
  try {
    const g = authGuard(event);
    if (!g.ok) return { success: false, error: g.error };
    const pool = db.getPool();
    pageSize = Math.min(Math.max(1, pageSize || 50), 100000);
    const offset = Math.max(0, (page - 1)) * pageSize;
    let where = 'WHERE 1=1';
    const params = [];
    if (search) {
      where += ' AND (p.FullName LIKE ? OR p.Position LIKE ?)';
      const s = `%${search}%`;
      params.push(s, s);
    }
    if (branchId) {
      where += ' AND p.BranchId = ?';
      params.push(branchId);
    }
    const [countRows] = await pool.execute(`SELECT COUNT(*) as total FROM personnel p ${where}`, params);
    const total = countRows[0].total;
    const [rows] = await pool.execute(
      `SELECT p.*, b.Name as BranchName FROM personnel p LEFT JOIN branches b ON p.BranchId = b.Id ${where} ORDER BY p.FullName ASC LIMIT ? OFFSET ?`,
      [...params, pageSize, offset]
    );
    return { success: true, data: rows, total, page, pageSize, totalPages: Math.ceil(total / pageSize) };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('personnel:listByBranch', async (event, { branchId } = {}) => {
  try {
    const g = authGuard(event);
    if (!g.ok) return { success: false, error: g.error };
    if (!branchId) return { success: true, data: [] };
    const [rows] = await db.getPool().execute(
      "SELECT Id, FullName, Position FROM personnel WHERE BranchId = ? AND Status = 'Active' ORDER BY FullName ASC",
      [branchId]
    );
    return { success: true, data: rows };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('personnel:save', async (event, { personnel }) => {
  try {
    const g = authGuard(event, ['Admin']);
    if (!g.ok) return { success: false, error: g.error };
    const pool = db.getPool();
    const locked = await rejectIfLocked(pool);
    if (locked) return locked;
    const personnelId = personnel.Id && personnel.Id !== 'null' ? personnel.Id : null;
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      if (personnelId) {
        await conn.execute('UPDATE personnel SET FullName=?,Position=?,BranchId=?,ContactNo=?,Email=?,Status=? WHERE Id=?',
          [personnel.FullName, personnel.Position || '', personnel.BranchId || null, personnel.ContactNo || '', personnel.Email || '', personnel.Status || 'Active', personnelId]);
        await SyncWrite.recordEntityWrite(conn, {
          entityType: 'personnel',
          localId: personnelId,
          operation: 'UPDATE',
          actorUserId: g.session.userId || null,
        });
        await logDataChange(conn, 'personnel', personnelId, 'update', g.session.userId || null);
        await conn.commit();
        broadcastDataChanged();
        return { success: true, id: personnelId };
      } else {
        const [result] = await conn.execute('INSERT INTO personnel (FullName,Position,BranchId,ContactNo,Email,Status) VALUES (?,?,?,?,?,?)',
          [personnel.FullName, personnel.Position || '', personnel.BranchId || null, personnel.ContactNo || '', personnel.Email || '', personnel.Status || 'Active']);
        await SyncWrite.recordEntityWrite(conn, {
          entityType: 'personnel',
          localId: result.insertId,
          operation: 'INSERT',
          actorUserId: g.session.userId || null,
        });
        await logDataChange(conn, 'personnel', result.insertId, 'create', g.session.userId || null);
        await conn.commit();
        broadcastDataChanged();
        return { success: true, id: result.insertId };
      }
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('personnel:delete', async (event, { id }) => {
  try {
    const g = authGuard(event, ['Admin']);
    if (!g.ok) return { success: false, error: g.error };
    const pool = db.getPool();
    const locked = await rejectIfLocked(pool);
    if (locked) return locked;
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const syncContext = await SyncDelete.getDeletionContext(conn);
      if (syncContext.schemaEnabled) {
        const [rows] = await conn.execute('SELECT sync_uuid FROM personnel WHERE "Id" = ?', [id]);
        const cancellable = rows.map((row) => row.sync_uuid).filter(Boolean);
        await SyncDelete.prepareDeletion(conn, { cancellable });
      }
      await conn.execute('DELETE FROM personnel WHERE "Id" = ?', [id]);
      await conn.commit();
      await logDataChange(conn, 'personnel', id, 'delete', g.session.userId || null);
      broadcastDataChanged();
      return { success: true };
    } catch (txErr) {
      await conn.rollback();
      throw txErr;
    } finally {
      conn.release();
    }
  } catch (error) {
    const blocked = syncDeleteFailure(error);
    if (blocked) return blocked;
    return { success: false, error: maskSqlError(error) };
  }
});



// ===== NOTIFICATION HELPERS =====

// ===== NOTIFICATION IPC HANDLERS =====

ipcMain.handle('notifications:list', async (event, { filter, status } = {}) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  try {
    const pool = db.getPool();
    let where = 'WHERE n.status != ?';
    const params = ['resolved'];
    if (filter && filter !== 'all') {
      if (filter === 'upcoming') {
        where += " AND n.type IN ('upcoming_30','upcoming_15','upcoming_7')";
      } else if (filter === 'due_today') {
        where += " AND n.type = 'due_today'";
      } else if (filter === 'grace_period') {
        where += " AND n.type = 'grace_period'";
      } else if (filter === 'inactive') {
        where += " AND n.type = 'inactive'";
      } else if (filter === 'renewal_success') {
        where += " AND n.type IN ('renewal_success','membership_upgrade')";
      } else if (filter === 'member_registered') {
        where += " AND n.type = 'member_registered'";
      } else if (filter === 'member_status_changed') {
        where += " AND n.type = 'member_status_changed'";
      } else if (filter === 'benefit_eligible') {
        where += " AND n.type = 'benefit_eligible'";
      } else if (filter === 'death_case') {
        where += " AND n.type IN ('death_case_filed','benefit_processed','death_deduction_processed')";
      } else if (filter === 'remittance') {
        where += " AND n.type IN ('remittance_submitted','member_pending_remittance','remittance_overdue')";
      } else if (filter === 'system') {
        where += " AND n.type IN ('month_locked','month_lock_overridden','user_account_created','user_account_locked','db_backup_completed','db_backup_failed')";
      } else if (filter === 'coordinator') {
        where += " AND n.type = 'coordinator_status_changed'";
      } else if (filter === 'birthday') {
        where += " AND n.type = 'member_birthday'";
      } else if (filter === 'payment_milestone') {
        where += " AND n.type = 'payment_milestone'";
      }
    }
    if (status && status !== 'all') {
      where += ' AND n.status = ?';
      params.push(status);
    }
    const [rows] = await pool.execute(
      `SELECT n.*, m.full_name as member_name, m.af_no, m.renewal_date, m.member_status
       FROM notifications n
       LEFT JOIN members m ON n.member_id = m.Id
       ${where}
       ORDER BY n.created_at DESC
       LIMIT 100`,
      params
    );
    return { success: true, data: rows };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('notifications:unreadCount', async (event) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  try {
    const [rows] = await db.getPool().execute(
      "SELECT COUNT(*) as cnt FROM notifications WHERE status = 'unread'"
    );
    return { success: true, count: rows[0].cnt };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('notifications:markRead', async (event, { id }) => {
  try {
    const g = authGuard(event);
    if (!g.ok) return { success: false, error: g.error };
    await db.getPool().execute('UPDATE notifications SET status = ?, read_at = NOW() WHERE Id = ?', ['read', id]);
    return { success: true };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('notifications:markAllRead', async (event) => {
  try {
    const g = authGuard(event);
    if (!g.ok) return { success: false, error: g.error };
    await db.getPool().execute("UPDATE notifications SET status = 'read', read_at = NOW() WHERE status = 'unread'");
    return { success: true };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});

ipcMain.handle('notifications:checkRenewals', async (event) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  return await checkMemberRenewals();
});

ipcMain.handle('notifications:checkBirthdays', async (event) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  return await checkBirthdays();
});

ipcMain.handle('notifications:checkBenefitEligibility', async (event) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  return await checkBenefitEligibility();
});

ipcMain.handle('notifications:checkPaymentMilestones', async (event) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  return await checkPaymentMilestones();
});

ipcMain.handle('notifications:checkOverdueRemittances', async (event) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  return await checkOverdueRemittances();
});

// ===== RENEWAL-BALANCE HELPERS =====
// Renewal month coincides with the registration month: the healed renewal date is
// the registration month/day anniversary in `year` (clamped for Feb 29).
function anniversaryInYear(regDate, year) {
  const m = regDate.getMonth() + 1;
  const lastDay = new Date(year, m, 0).getDate();
  return new Date(year, m - 1, Math.min(regDate.getDate(), lastDay));
}

// The next renewal date that preserves the member's registered month/day and is
// strictly after `today`. Used when a renewal is overdue or the date is missing so
// the new term stays aligned to the registration anniversary and is never reset to
// the payment date. Anchors on a plausible registration_date, else the existing
// renewal_date, else today (giving today + 1 year as the last-resort fallback).
function nextFutureRenewalAnniversary(member, today) {
  const todayYear = today.getFullYear();
  let anchor = null;
  if (member.registration_date) {
    const reg = new Date(String(member.registration_date).slice(0, 10) + 'T00:00:00');
    const regYear = reg.getFullYear();
    if (!Number.isNaN(reg.getTime()) && regYear >= 2000 && regYear <= todayYear + 1) anchor = reg;
  }
  if (!anchor && member.renewal_date) {
    const ren = new Date(String(member.renewal_date).slice(0, 10) + 'T00:00:00');
    if (!Number.isNaN(ren.getTime())) anchor = ren;
  }
  if (!anchor) anchor = new Date(today);
  let year = todayYear;
  let next = anniversaryInYear(anchor, year);
  while (next <= today) {
    year++;
    next = anniversaryInYear(anchor, year);
  }
  return next;
}

// True when the member has a genuine completed qualifying MF renewal that covers
// the current term — i.e. they renewed even if `renewal_date` is stale. Genuine
// means a deposit in a real remittance slip (on the Main Office, remId >= 11;
// the early July/early-Aug bulk rows are import artifacts, see
// fix-renewal-dates.js) or a renewal_success notification processed by the app —
// and the deposit is not the initial registration fee. Branch installations have
// no legacy import batch, so their cutoff is 0. Returns the healed renewal_date
// (registration anniversary in the year after the last genuine renewal), or null
// when not covered.
async function getMemberPaidThroughDate(memberId, pool, today, options = {}) {
  const isMainOffice = options.isMainOffice !== false;
  const cutoffId = BusinessRules.renewalCutoffId(isMainOffice);
  const [mfRows] = await pool.execute(
    `SELECT r.DateDeposit FROM remittance_details rd JOIN remittances r ON rd.RemittanceId = r.Id
     WHERE rd.MemberId = ? AND rd.MF IN (?, ?) AND r.Status = 'Completed' AND r.Id >= ?
     ORDER BY r.DateDeposit DESC LIMIT 1`,
    [memberId, BusinessRules.RULES.MF_DEFAULT, BusinessRules.RULES.MF_ALT, cutoffId]
  );

  let lastRenewal = null;
  if (mfRows.length > 0) {
    lastRenewal = new Date(String(mfRows[0].DateDeposit).slice(0, 10) + 'T00:00:00');
  } else {
    const [nt] = await pool.execute(
      "SELECT DATE(created_at) AS d FROM notifications WHERE member_id = ? AND type = 'renewal_success' ORDER BY created_at DESC LIMIT 1",
      [memberId]
    );
    if (nt.length > 0 && nt[0].d) lastRenewal = new Date(String(nt[0].d).slice(0, 10) + 'T00:00:00');
    else return null;
  }
  if (!lastRenewal || Number.isNaN(lastRenewal.getTime())) return null;

  const [memberRows] = await pool.execute('SELECT registration_date FROM members WHERE Id = ?', [memberId]);
  if (memberRows.length === 0 || !memberRows[0].registration_date) return null;
  const reg = new Date(String(memberRows[0].registration_date).slice(0, 10) + 'T00:00:00');
  const regFloor = new Date(reg);
  regFloor.setDate(regFloor.getDate() + BusinessRules.RULES.INITIAL_MF_GRACE_DAYS);
  if (lastRenewal < regFloor) return null; // initial registration fee only, not a renewal

  const paidThrough = anniversaryInYear(reg, lastRenewal.getFullYear() + 1);
  const graceFloor = new Date(today);
  graceFloor.setDate(graceFloor.getDate() - BusinessRules.RULES.OVERDUE_REMITTANCE_DAYS);
  if (paidThrough < graceFloor) return null; // last genuine renewal too old to cover today
  return paidThrough;
}

async function checkMemberRenewals() {
  try {
    const pool = db.getPool();
    const results = { created: 0, inactivated: 0, renewed: 0 };
    // Branch installations have no Main Office import batch, so the paid-through
    // fallback must consider their remittance ids 1-10 too.
    const mode = await InstallationMode.loadInstallationMode(pool);

    // Get active members with renewal_date
    const [members] = await pool.execute(
      "SELECT Id, full_name, af_no, renewal_date, member_status FROM members WHERE member_status = 'Active' AND renewal_date IS NOT NULL"
    );

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    for (const member of members) {
      const renewalDate = new Date(member.renewal_date);
      renewalDate.setHours(0, 0, 0, 0);
      const diffTime = renewalDate.getTime() - today.getTime();
      const diffDays = Math.round(diffTime / (1000 * 60 * 60 * 24));

      let type = null;
      let title = '';
      let message = '';
      let priority = 'info';

      if (diffDays <= 30 && diffDays > 15) {
        type = 'upcoming_30';
        title = 'Renewal Reminder';
        message = `${member.full_name}'s membership will expire on ${formatDateStr(member.renewal_date)} (${diffDays} days from now). Please remind the member to renew.`;
        priority = 'info';
      } else if (diffDays <= 15 && diffDays > 7) {
        type = 'upcoming_15';
        title = 'Renewal Reminder';
        message = `${member.full_name} has ${diffDays} days remaining before their membership renewal is due.`;
        priority = 'reminder';
      } else if (diffDays <= 7 && diffDays > 0) {
        type = 'upcoming_7';
        title = 'Renewal Reminder';
        message = `${member.full_name} has ${diffDays} days remaining before the renewal deadline.`;
        priority = 'reminder';
      } else if (diffDays === 0) {
        type = 'due_today';
        title = 'Renewal Due Today';
        message = `${member.full_name}'s membership renewal is due today.`;
        priority = 'warning';
      } else if (diffDays < 0 && diffDays >= -15) {
        type = 'grace_period';
        title = 'Grace Period';
        const graceEnd = new Date(renewalDate);
        graceEnd.setDate(graceEnd.getDate() + 15);
        message = `${member.full_name} is currently within the 15-day grace period. Membership remains Active until ${formatDateStr(fmtLocal(graceEnd))}.`;
        priority = 'warning';
      } else if (diffDays < -15) {
        // Grace period expired. Only truly lapsed members (no genuine qualifying
        // MF renewal covering the current term) are inactivated. A stale
        // renewal_date (e.g. reverted by a data migration) must not inactivate a
        // member who actually renewed — check their payment history first.
        const paidThrough = await getMemberPaidThroughDate(member.Id, pool, today, {
          isMainOffice: mode.isMainOffice,
        });
        if (paidThrough) {
          // Member renewed based on their balance; heal the stale date instead.
          type = null;
          await pool.execute(
            "UPDATE members SET renewal_date = ?, member_status = 'Active' WHERE Id = ?",
            [fmtLocal(paidThrough), member.Id]
          );
          await pool.execute(
            "UPDATE notifications SET status = 'resolved', resolved_at = NOW() WHERE member_id = ? AND type != 'renewal_success'",
            [member.Id]
          );
          await pool.execute(
            "INSERT INTO notifications (member_id, type, title, message, priority) VALUES (?, 'renewal_success', 'Renewal Successful', ?, 'info')",
            [member.Id, `${member.full_name} has successfully renewed their membership. The next renewal date is ${formatDateStr(fmtLocal(paidThrough))}.`]
          );
          broadcastDataChanged();
          results.renewed++;
        } else {
          type = 'inactive';
          title = 'Membership Inactive';
          message = `${member.full_name} did not renew before the grace period expired. Membership status has been changed to Inactive.`;
          priority = 'critical';

          // Update member status to Inactive
          await pool.execute("UPDATE members SET member_status = 'Inactive' WHERE Id = ?", [member.Id]);
          broadcastDataChanged();
          results.inactivated++;
        }
      }

      if (type) {
        // Check if notification already exists for this member+type
        const [existing] = await pool.execute(
          'SELECT Id FROM notifications WHERE member_id = ? AND type = ? AND status != ?',
          [member.Id, type, 'resolved']
        );
        if (existing.length === 0) {
          await pool.execute(
            'INSERT INTO notifications (member_id, type, title, message, priority) VALUES (?, ?, ?, ?, ?)',
            [member.Id, type, title, message, priority]
          );
          results.created++;
        }
      }
    }

    return { success: true, ...results };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
}

function formatDateStr(val) {
  if (!val) return '';
  if (val instanceof Date) return val.toLocaleDateString('en-PH', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'Asia/Manila' });
  const parts = val.split(' ')[0].split('-');
  if (parts.length !== 3) return val;
  const d = new Date(+parts[0], +parts[1] - 1, +parts[2]);
  return d.toLocaleDateString('en-PH', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'Asia/Manila' });
}

// ===== BIRTHDAY CHECKER =====

async function checkBirthdays() {
  try {
    const pool = db.getPool();
    const [members] = await pool.execute(
      "SELECT Id, full_name, af_no, birth_date FROM members WHERE member_status = 'Active' AND birth_date IS NOT NULL"
    );
    const today = new Date();
    const todayMD = `${today.getMonth() + 1}-${today.getDate()}`;
    let created = 0;
    for (const m of members) {
      if (!m.birth_date) continue;
      const bd = new Date(m.birth_date);
      const bdMD = `${bd.getMonth() + 1}-${bd.getDate()}`;
      if (bdMD !== todayMD) continue;
      const [existing] = await pool.execute(
        "SELECT Id FROM notifications WHERE member_id = ? AND type = 'member_birthday' AND DATE(created_at) = CURDATE()",
        [m.Id]
      );
      if (existing.length > 0) continue;
      await pool.execute(
        "INSERT INTO notifications (member_id, type, title, message, priority) VALUES (?, 'member_birthday', 'Member Birthday', ?, 'info')",
        [m.Id, `Today is ${m.full_name}'s birthday! (AF No: ${m.af_no}) Send your greetings!`]
      );
      created++;
    }
    return { success: true, created };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
}

// ===== BENEFIT ELIGIBILITY CHECKER =====

async function checkBenefitEligibility() {
  try {
    const pool = db.getPool();
    const [members] = await pool.execute(
      "SELECT Id, full_name, af_no, registration_date, membership_status FROM members WHERE member_status = 'Active'"
    );
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
    let created = 0;
    for (const m of members) {
      const benefit = calculateDeathBenefit(m.registration_date, today, m.membership_status);
      if (benefit <= 0) continue;
      const [existing] = await pool.execute(
        "SELECT Id FROM notifications WHERE member_id = ? AND type = 'benefit_eligible' AND status != 'resolved'",
        [m.Id]
      );
      if (existing.length > 0) continue;
      const label = `₱${BusinessRules.deathBenefitLabel(benefit).toLocaleString()}`;
      await pool.execute(
        "INSERT INTO notifications (member_id, type, title, message, priority) VALUES (?, 'benefit_eligible', 'Death Benefit Eligible', ?, 'reminder')",
        [m.Id, `${m.full_name} (${m.af_no}) is now eligible for death benefit of ${label}. Registered: ${formatDateStr(m.registration_date)}.`]
      );
      created++;
    }
    return { success: true, created };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
}

// ===== PAYMENT MILESTONE CHECKER =====

async function checkPaymentMilestones() {
  const milestones = [10000, 20000, 50000, 100000];
  try {
    const pool = db.getPool();
    const [members] = await pool.execute(
      "SELECT Id, full_name, af_no, overall_payment FROM members WHERE member_status = 'Active' AND overall_payment > 0"
    );
    let created = 0;
    for (const m of members) {
      const op = parseFloat(m.overall_payment) || 0;
      const reached = milestones.filter(ms => op >= ms);
      for (const ms of reached) {
        const [existing] = await pool.execute(
          "SELECT Id FROM notifications WHERE member_id = ? AND type = 'payment_milestone' AND message LIKE ? AND status != 'resolved'",
          [m.Id, `%₱${ms.toLocaleString()}%`]
        );
        if (existing.length > 0) continue;
        await pool.execute(
          "INSERT INTO notifications (member_id, type, title, message, priority) VALUES (?, 'payment_milestone', 'Payment Milestone Reached', ?, 'info')",
          [m.Id, `${m.full_name} (${m.af_no}) has reached a total payment of ₱${op.toFixed(2)} surpassing the ₱${ms.toLocaleString()} milestone!`]
        );
        created++;
      }
    }
    return { success: true, created };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
}

// ===== OVERDUE REMITTANCE CHECKER =====

async function checkOverdueRemittances() {
  try {
    const pool = db.getPool();
    const [members] = await pool.execute(
      "SELECT Id, full_name, af_no, renewal_date FROM members WHERE member_status = 'Active' AND renewal_date IS NOT NULL"
    );
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    let created = 0;
    for (const m of members) {
      const renewal = new Date(m.renewal_date);
      renewal.setHours(0, 0, 0, 0);
      const diffDays = Math.round((today.getTime() - renewal.getTime()) / (1000 * 60 * 60 * 24));
      // Remittance considered overdue if renewal date has passed by 1+ days but not yet 30 days (handled by grace/inactive)
      if (diffDays >= 1 && diffDays <= 15) {
        const [existing] = await pool.execute(
          "SELECT Id FROM notifications WHERE member_id = ? AND type = 'remittance_overdue' AND status != 'resolved'",
          [m.Id]
        );
        if (existing.length > 0) continue;
        await pool.execute(
          "INSERT INTO notifications (member_id, type, title, message, priority) VALUES (?, 'remittance_overdue', 'Remittance Overdue', ?, 'warning')",
          [m.Id, `${m.full_name} (${m.af_no}) is ${diffDays} day(s) past their renewal date. Please follow up for remittance.`]
        );
        created++;
      }
    }
    return { success: true, created };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
}

// ===== RENEWAL HANDLER =====

async function handleMemberRenewal(memberId, pool, renewal, options = {}) {
  try {
    // Get member with membership info
    const [members] = await pool.execute(
      'SELECT Id, full_name, af_no, registration_date, renewal_date, last_renewed_date, "CreatedAt", membership_status, honorary_years_completed, honorary_start_date, mf_locked, mf_locked_amount FROM members WHERE Id = ?',
      [memberId]
    );
    if (members.length === 0) return;

    const member = members[0];

    // Skip if this is the initial registration MF payment (member has never had a
    // qualifying renewal before). The initial fee must not extend the membership
    // term by an extra year. Two cases count as the initial fee:
    //   1. The member was registered within the last 90 days, or the registration
    //      date is still in the future (a payment cannot renew a term that has
    //      not started yet).
    //   2. The member record itself was created within the last 90 days while the
    //      registration date is backdated beyond that window. Without this,
    //      imported/backdated records have their registration payment mistaken
    //      for a renewal, pushing the term from registration + 1 to registration + 2.
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    // The current payment is already inserted when this handler runs, so a
    // count above one proves the member paid a qualifying MF before. Count
    // EVERY completed qualifying payment, including the initial registration
    // batch (remittance Id < 11): that batch is not a renewal, but it is still
    // the member's first MF payment. Without it, a member registered in the
    // initial batch would have their first genuine renewal mistaken for the
    // registration fee and skipped by the 90-day grace check below.
    const [mfCountRows] = await pool.execute(
      `SELECT COUNT(*) AS cnt FROM remittance_details rd
       JOIN remittances r ON r."Id" = rd."RemittanceId"
       WHERE rd."MemberId" = ? AND rd."MF" IN (?, ?) AND r."Status" = 'Completed'`,
      [memberId, BusinessRules.RULES.MF_DEFAULT, BusinessRules.RULES.MF_ALT]
    );
    const isFirstMfPayment = (Number(mfCountRows[0] && mfCountRows[0].cnt) || 0) <= 1;
    if (isFirstMfPayment && !member.last_renewed_date && member.registration_date) {
      const regDate = new Date(member.registration_date);
      regDate.setHours(0, 0, 0, 0);
      const daysSinceReg = Math.round((today.getTime() - regDate.getTime()) / (1000 * 60 * 60 * 24));
      if (daysSinceReg <= 90) return;
      if (member.CreatedAt) {
        const createdAt = new Date(member.CreatedAt);
        createdAt.setHours(0, 0, 0, 0);
        const daysSinceCreated = Math.round((today.getTime() - createdAt.getTime()) / (1000 * 60 * 60 * 24));
        if (daysSinceCreated >= 0 && daysSinceCreated <= 90) return;
      }
    }

    // ===== MEMBERSHIP FEE LEDGER AND 1ST-RENEWAL LOCK =====
    // Record this genuine renewal exactly once per member/remittance. The ledger
    // is the authoritative renewal history; the unique constraint makes re-saves
    // and duplicate detail rows harmless. Once a member completes their first
    // genuine renewal, the MF selected on that renewal becomes permanent, so the
    // 2nd renewal is already locked and must reuse the same amount.
    // Main Office ids 1-10 are the legacy registration import, never renewals;
    // branches have no such batch, so their cutoff is 0.
    const isMainOffice = options.isMainOffice !== false;
    const cutoffId = BusinessRules.renewalCutoffId(isMainOffice);
    let renewalId = null;
    if (renewal && renewal.remittanceId != null && Number(renewal.remittanceId) >= cutoffId) {
      const renewedAt = renewal.dateDeposit ? fmtLocal(renewal.dateDeposit) : fmtLocal(today);
      const [ledgerResult] = await pool.execute(
        `INSERT INTO member_renewals (member_id, remittance_id, remittance_detail_id, mf, renewed_at)
         VALUES (?,?,?,?,?) ON CONFLICT (member_id, remittance_id) DO NOTHING`,
        [memberId, renewal.remittanceId, renewal.remittanceDetailId || null, renewal.mf, renewedAt]
      );
      renewalId = Number(ledgerResult.insertId) || null;
    }
    const [ledgerCountRows] = await pool.execute(
      'SELECT COUNT(*) AS cnt FROM member_renewals WHERE member_id = ?',
      [memberId]
    );
    const renewalCount = Number(ledgerCountRows[0] && ledgerCountRows[0].cnt) || 0;
    const lockDecision = BusinessRules.mfLockDecision(renewalCount, renewal ? renewal.mf : null, {
      locked: !!member.mf_locked,
      amount: member.mf_locked_amount == null ? null : Number(member.mf_locked_amount)
    });
    if (lockDecision.locked && !member.mf_locked) {
      const [lockRenewal] = await pool.execute(
        'SELECT mf, renewed_at FROM member_renewals WHERE member_id = ? ORDER BY renewed_at ASC, id ASC LIMIT 1',
        [memberId]
      );
      if (lockRenewal.length > 0) {
        const lockedAmount = Number(lockRenewal[0].mf);
        const lockedAt = lockRenewal[0].renewed_at;
        await pool.execute(
          `UPDATE members
           SET membership_fee = ?, mf_locked = TRUE, mf_locked_amount = ?, mf_locked_at = ?
           WHERE Id = ? AND (mf_locked IS NULL OR mf_locked = FALSE)`,
          [lockedAmount, lockedAmount, lockedAt, memberId]
        );
      }
    }

    // ===== HONORARY MEMBER TRACKING (count annual renewals only) =====
    if (member.membership_status === 'Honorary') {
      const currentYears = member.honorary_years_completed || 0;
      // The ledger is authoritative for genuine renewals and excludes the
      // registration fee. Use its count for ledger-eligible payments so a
      // re-saved remittance cannot inflate the badge; keep the legacy
      // increment for payments outside the ledger.
      const ledgerEligible = renewal && renewal.remittanceId != null && Number(renewal.remittanceId) >= cutoffId;
      const newYears = ledgerEligible ? renewalCount : currentYears + 1;

      if (newYears >= 10) {
        await pool.execute(
          "UPDATE members SET membership_status = 'Regular', honorary_years_completed = ? WHERE Id = ?",
          [newYears, memberId]
        );
        await pool.execute(
          'INSERT INTO membership_audit_log (member_id, old_status, new_status, reason) VALUES (?,?,?,?)',
          [memberId, 'Honorary', 'Regular', 'Auto-converted after completing 10 annual payments']
        );
        await pool.execute(
          "INSERT INTO notifications (member_id, type, title, message, priority) VALUES (?, 'membership_upgrade', 'Membership Upgraded', ?, 'info')",
          [memberId, `${member.full_name} has been upgraded from Honorary Member to Regular Member after completing 10 years of annual payments. They are now entitled to full membership benefits.`]
        );
        broadcastDataChanged();
      } else {
        await pool.execute(
          'UPDATE members SET honorary_years_completed = ? WHERE Id = ?',
          [newYears, memberId]
        );
      }
    }

    // ===== RENEWAL DATE EXTENSION =====
    // Compute the next renewal date while preserving the member's registered month:
    // - On-time / early: extend the current renewal date by 1 year (unchanged).
    // - NULL or overdue: never reset to the payment date — anchor on the registered
    //   month/day and advance by whole years to the NEXT future anniversary.
    let nextRenewalDate;
    if (member.renewal_date) {
      const currentRenewal = new Date(member.renewal_date);
      currentRenewal.setHours(0, 0, 0, 0);
      if (currentRenewal > today) {
        // On time or early: preserve the existing anniversary
        nextRenewalDate = new Date(currentRenewal);
        nextRenewalDate.setFullYear(nextRenewalDate.getFullYear() + 1);
      } else {
        // Overdue: keep the registered month, advance to the next future anniversary
        nextRenewalDate = nextFutureRenewalAnniversary(member, today);
      }
    } else {
      // Missing renewal date: anchor to the registration anniversary when known
      nextRenewalDate = nextFutureRenewalAnniversary(member, today);
    }
    const nextRenewalStr = fmtLocal(nextRenewalDate);

    // Update member renewal date and restore to Active
    await pool.execute(
      "UPDATE members SET renewal_date = ?, last_renewed_date = CURDATE(), member_status = 'Active' WHERE Id = ?",
      [nextRenewalStr, memberId]
    );
    broadcastDataChanged();

    // Resolve all unread/read notifications for this member (except renewal_success)
    await pool.execute(
      "UPDATE notifications SET status = 'resolved', resolved_at = NOW() WHERE member_id = ? AND type != 'renewal_success' AND type != 'membership_upgrade'",
      [memberId]
    );

    // Create success notification
    await pool.execute(
      "INSERT INTO notifications (member_id, type, title, message, priority) VALUES (?, 'renewal_success', 'Renewal Successful', ?, 'info')",
      [memberId, `${member.full_name} has successfully renewed their membership. The next renewal date is ${formatDateStr(nextRenewalStr)}.`]
    );

    // The caller records the ledger row and the member snapshot in the outbox
    // after the remittance aggregate, so remote installs can resolve both.
    return { memberId, renewalId };
  } catch (err) {
    console.error('Renewal handler error:', err.message);
    // Rethrow so the caller (remittance save) can roll back the transaction.
    throw err;
  }
}

// Auto-update IPC handlers
ipcMain.handle('update:check', async (event) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  if (!isUpdateServerConfigured()) {
    return { success: false, error: 'Auto-updates are not configured for this build.' };
  }
  try {
    updaterState = { ...updaterState, status: 'checking', error: null };
    broadcastUpdateStatus();
    safeCheckForUpdates();
    return { success: true, data: { ...updaterState } };
  } catch (_) {
    return { success: false, error: 'Failed to check for updates.' };
  }
});

ipcMain.handle('update:startDownload', async (event) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  if (!app.isPackaged || !isUpdateServerConfigured()) {
    return { success: false, error: 'Auto-updates are not available in this build.' };
  }
  try {
    autoUpdater.downloadUpdate();
    return { success: true, data: { ...updaterState } };
  } catch (err) {
    return { success: false, error: err && err.message ? err.message : 'Failed to start the update download.' };
  }
});

ipcMain.handle('update:getStatus', async (event) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  return {
    success: true,
    data: {
      ...updaterState,
      appVersion: app.getVersion(),
      configured: isUpdateServerConfigured(),
      autoDownload: autoUpdater.autoDownload
    }
  };
});

ipcMain.handle('update:setAutoDownload', async (event, { enabled }) => {
  const g = authGuard(event);
  if (!g.ok) return { success: false, error: g.error };
  autoUpdater.autoDownload = !!enabled;
  return { success: true, data: { autoDownload: autoUpdater.autoDownload } };
});

ipcMain.handle('update:install', async (event) => {
  const g = authGuard(event, ['Admin']);
  if (!g.ok) return { success: false, error: g.error };
  setImmediate(() => {
    autoUpdater.quitAndInstall();
  });
  return { success: true };
});

ipcMain.handle('app:getVersion', () => {
  return app.getVersion();
});

// ---- Renderer error capture -------------------------------------------------
// Every uncaught renderer exception (page, script, promise) is appended here so
// a "white screen / won't open" can be diagnosed from one log line instead of
// guessing. Log file: %APPDATA%\goldenhope-app\renderer-errors.log (userData dir)
const rendererLog = (...parts) => {
  try {
    const fs = require('fs');
    const line = `[${new Date().toISOString()}] ${parts.join(' ')}\n`;
    fs.appendFileSync(path.join(app.getPath('userData'), 'renderer-errors.log'), line);
  } catch (_) { /* logging must never crash the app */ }
  // Mirror to the config folder users already know (%LOCALAPPDATA%\GoldenHope).
  try {
    const fs = require('fs');
    const dir = path.join(process.env.LOCALAPPDATA || '', 'GoldenHope');
    if (dir) {
      try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
      const line = `[${new Date().toISOString()}] ${parts.join(' ')}\n`;
      fs.appendFileSync(path.join(dir, 'renderer-errors.log'), line);
    }
  } catch (_) { /* logging must never crash the app */ }
};

ipcMain.handle('app:logRendererError', (_event, err) => {
  rendererLog('[renderer]', String((err && err.message) || err || 'unknown error'));
  return { success: true };
});

// ---- Login/DB diagnostics (read-only) ---------------------------------------
// Produces a copyable report so the exact reason a login fails (DB down, wrong
// host/port, missing config) is visible instead of a generic message. Never
// writes to the database.
//
// SECURITY: this handler is intentionally reachable BEFORE authentication,
// because it exists to help someone who cannot log in. That is exactly why it
// must return nothing an attacker could use. It therefore reports connectivity
// and effective configuration ONLY - never user rows, roles, account states,
// login-attempt usernames, or any part of the database password. Those were
// removed deliberately; do not add them back.
ipcMain.handle('db:diagnose', async () => {
  const out = {
    appVersion: app.getVersion(),
    packaged: app.isPackaged,
    endpoint: {
      host: process.env.DB_HOST || '127.0.0.1',
      port: process.env.DB_PORT || '5432',
      user: process.env.DB_USER || 'goldenhope',
      database: process.env.DB_NAME || 'goldenhope_db'
    },
    pgBinDir: process.env.PG_BIN_DIR || '(default search)',
    pgDataDir: process.env.PG_DATA_DIR || '(default search)',
    configured: !!process.env.DB_PASSWORD,
    reachable: false,
    connectError: null
  };
  if (!out.configured) {
    out.connectError = 'No database password configured. Run the GoldenHope first-run database setup.';
    return out;
  }
  try {
    const pool = db.getPool();
    const [ping] = await pool.execute('SELECT 1 AS ok');
    out.reachable = !!(ping && ping[0] && ping[0].ok === 1);
  } catch (error) {
    out.reachable = false;
    out.connectError = classifyLoginError(error).error || maskSqlError(error);
  }
  return out;
});

// NOTE: the former `db:resetDefaultLogin` emergency-reset handler was removed.
// It required no authentication, so anyone who could reach the login window
// could reset the `admin` account to a known password and clear its lockout.
// Recovery is done directly against PostgreSQL instead (see
// docs/PGADMIN_SETUP.md -> "Forgotten admin password"):
//   ALTER USER goldenhope WITH PASSWORD '<new strong password>';

