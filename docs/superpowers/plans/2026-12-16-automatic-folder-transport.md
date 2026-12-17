# Automatic Folder Transport Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an in-app, watched-folder transport that automatically packages eligible outbox events, imports valid `.ghsync` packages, and returns acknowledgments for clean imports, while leaving `sync.enabled = false` in production until every rollout gate passes.

**Status (2026-12-16):** Tasks 1–10 are complete and on `main`. Automatic transport
is delivered disabled; the rollout gates below remain open.

**Architecture:** A database-free pure orchestration layer (`sync-transport.js`, `sync-transport-files.js`, `sync-transport-config.js`) reuses the existing envelope, outbound, import, staging, applier, acknowledgment, key-registry, and installation modules. An Electron-facing service (`sync-service.js`) owns timers, single-flight locks, status, and log rotation. `main.js` exposes Admin-only IPC; a new renderer file adds the Settings > Synchronization tab. The manual CLI and the automatic service share package/import/ack code through `sync-exchange-service.js`.

**Tech Stack:** Electron main process, CommonJS modules, PostgreSQL pool wrapper, existing `scripts/test-*.js` check harness, renderer JavaScript with existing Settings card/tab/button styles.

## Global Constraints

- `sync.enabled` remains `false` in the production database and in every test that is not explicitly exercising enabled behavior.
- No schema changes. No new tables, columns, or indexes. `sync.schema.enabled` stays `true`.
- No email, Gmail, SMTP, IMAP, LAN, VPN, cloud, or direct network transport.
- No automatic key registration, trust-on-first-use, or key exchange.
- No private key export. Identity loading stays in the existing protected identity file.
- No automatic conflict resolution, delete events, corrections, or business-row edits.
- No automatic acknowledgment when an inbound package has any conflict or rejected event.
- No automatic file deletion. Failed files move to `error` with a reason sidecar; successful files move to `processed`.
- No new roles. Synchronization configuration and status are visible to the existing `Admin` role only.
- Existing `settings:get` / `settings:set` allowlists are not widened.
- Existing UI, calculations, Admin/Encoder permissions, data, and legacy AF/Remittance numbers are unchanged outside the new Settings tab.
- The service never turns `sync.enabled` on by itself.
- Core transport modules must not `require('electron')`; Electron handles are injected by `main.js` or used only by the CLI.
- Every task ends with targeted tests, `node --check`, and a conventional commit.

---

## File Map

**New core modules**
- `src/js/sync-transport-config.js` — setting keys, defaults, parsing, validation, folder derivation.
- `src/js/sync-transport-files.js` — folder creation, inbox listing, stability tracking, atomic writes, terminal moves, log tail.
- `src/js/sync-exchange-service.js` — shared export/import/ack/status operations used by the CLI and transport.
- `src/js/sync-transport.js` — peer resolution, inbound processing, export cycles, acknowledgment pass, status counts.
- `src/js/sync-service.js` — timers, lifecycle, single-flight, status, logging.

**New renderer module**
- `src/js/sync-settings.js` — Settings > Synchronization tab behavior.

**Modified**
- `scripts/sync-exchange.js` — thin argument parser and console output over the shared service.
- `main.js` — service creation, Admin-only IPC, folder picker, status broadcast, quit cleanup.
- `preload.js` — `window.api.syncTransport` surface.
- `src/js/settings.js` — Admin-only Synchronization tab entry and render call.
- `src/pages/main.html` — load `sync-settings.js`.
- `package.json` — new test scripts.
- `docs/sync/PILOT_RUNBOOK_KAT.md` — Phase 4 test-data section.

**New tests**
- `scripts/test-sync-transport-config.js`
- `scripts/test-sync-transport-files.js`
- `scripts/test-sync-exchange-service.js`
- `scripts/test-sync-transport.js` (static plus `--db` two-installation integration)
- `scripts/test-sync-service.js`

**New documentation**
- `docs/sync/AUTOMATIC_TRANSPORT_OPERATOR_GUIDE.md`

---

### Task 1: Transport configuration and folder model

**Files:**
- Create: `src/js/sync-transport-config.js`
- Create: `scripts/test-sync-transport-config.js`
- Modify: `package.json`

**Interfaces:**
- Produces: `SETTING_KEYS`, `DEFAULTS`, `LIMITS`, `FOLDER_NAMES`, `AUTO_ACK_VALUES`, `defaultRoot(documentsPath)`, `parseTransportSettings(settings, { documentsPath })`, `validateConfigInput(input, { documentsPath })`, `resolveFolders(root)`, `isPathInside(root, candidate)`, `settingsRowsForConfig(config)`.

- [ ] **Step 1: Write the failing test first**

Create `scripts/test-sync-transport-config.js` with the standard check harness used by the other sync tests:

```js
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const path = require('path');
const config = require('../src/js/sync-transport-config');

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    failures++;
    console.log(`  FAIL  ${name}${detail !== undefined ? '  -> ' + JSON.stringify(detail) : ''}`);
  }
}

console.log('\n[defaults]');
const docs = path.join('C:', 'Users', 'Test', 'Documents');
const defaults = config.parseTransportSettings({}, { documentsPath: docs });
check('business sync defaults off', defaults.enabled === false);
check('root defaults under Documents/GoldenHopeSync',
  defaults.root === path.join(docs, 'GoldenHopeSync'), defaults.root);
check('export interval defaults to 30s', defaults.pollExportMs === 30000);
check('import interval defaults to 10s', defaults.pollImportMs === 10000);
check('auto export defaults on', defaults.autoExport === true);
check('auto import defaults on', defaults.autoImport === true);
check('auto ack defaults to clean imports', defaults.autoAck === 'clean');
check('defaults produce no warnings', defaults.warnings.length === 0, defaults.warnings);

console.log('\n[parsing and clamping]');
const parsed = config.parseTransportSettings({
  'sync.enabled': 'true',
  'sync.transport.root': 'D:\\GoldenHopeSync',
  'sync.transport.poll_export_ms': '1000',
  'sync.transport.poll_import_ms': '999999',
  'sync.transport.auto_export': 'false',
  'sync.transport.auto_import': '0',
  'sync.transport.auto_ack': 'OFF',
}, { documentsPath: docs });
check('enabled is read', parsed.enabled === true);
check('absolute root is preserved', parsed.root === 'D:\\GoldenHopeSync', parsed.root);
check('export interval clamps to minimum', parsed.pollExportMs === 5000);
check('import interval clamps to maximum', parsed.pollImportMs === 300000);
check('auto export false is read', parsed.autoExport === false);
check('auto import false is read', parsed.autoImport === false);
check('auto ack is normalized to lower case', parsed.autoAck === 'off');
check('clamping records warnings', parsed.warnings.length >= 2, parsed.warnings);

const invalid = config.parseTransportSettings({
  'sync.transport.poll_export_ms': 'abc',
  'sync.transport.auto_ack': 'always',
}, { documentsPath: docs });
check('invalid interval falls back to default', invalid.pollExportMs === 30000);
check('invalid auto ack falls back to clean', invalid.autoAck === 'clean');
check('invalid values record warnings', invalid.warnings.length >= 2, invalid.warnings);

console.log('\n[validation]');
const valid = config.validateConfigInput({
  root: 'D:\\GoldenHopeSync',
  pollExportMs: 15000,
  pollImportMs: 5000,
  autoExport: true,
  autoImport: false,
  autoAck: 'clean',
}, { documentsPath: docs });
check('valid input is normalized', valid.pollExportMs === 15000 && valid.autoImport === false);

let threw = false;
try {
  config.validateConfigInput({ root: 'relative\\path', pollExportMs: 15000, pollImportMs: 5000,
    autoExport: true, autoImport: true, autoAck: 'clean' }, { documentsPath: docs });
} catch (_) { threw = true; }
check('relative root is rejected', threw);

threw = false;
try {
  config.validateConfigInput({ root: 'D:\\GoldenHopeSync', pollExportMs: 4999, pollImportMs: 5000,
    autoExport: true, autoImport: true, autoAck: 'clean' }, { documentsPath: docs });
} catch (_) { threw = true; }
check('out-of-range interval is rejected on save', threw);

console.log('\n[folder model]');
const folders = config.resolveFolders('D:\\GoldenHopeSync');
check('inbox folder is derived', folders.inbox === path.join('D:\\GoldenHopeSync', 'inbox'));
check('outbox folder is derived', folders.outbox === path.join('D:\\GoldenHopeSync', 'outbox'));
check('processed folder is derived', folders.processed === path.join('D:\\GoldenHopeSync', 'processed'));
check('error folder is derived', folders.error === path.join('D:\\GoldenHopeSync', 'error'));
check('tmp folder is derived', folders.tmp === path.join('D:\\GoldenHopeSync', 'tmp'));
check('a child path is inside the root',
  config.isPathInside('D:\\GoldenHopeSync', 'D:\\GoldenHopeSync\\inbox\\a.ghsync') === true);
check('a parent traversal is outside the root',
  config.isPathInside('D:\\GoldenHopeSync', 'D:\\GoldenHopeSync\\..\\Windows\\a.ghsync') === false);
check('a sibling path is outside the root',
  config.isPathInside('D:\\GoldenHopeSync', 'D:\\GoldenHopeSync2\\a.ghsync') === false);

console.log('\n[settings rows]');
const rows = config.settingsRowsForConfig(valid);
check('config rows never include sync.enabled',
  rows.every(([key]) => key !== 'sync.enabled'), rows.map(([key]) => key));
check('booleans are stored as true/false text',
  rows.find(([key]) => key === 'sync.transport.auto_export')[1] === 'true');
check('intervals are stored as text',
  rows.find(([key]) => key === 'sync.transport.poll_export_ms')[1] === '15000');

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
```

Add to `package.json`:

```json
"test:sync-transport-config": "node scripts/test-sync-transport-config.js",
```

Run `npm run test:sync-transport-config` and confirm it fails because the module does not exist.

- [ ] **Step 2: Implement the module**

Create `src/js/sync-transport-config.js`:

```js
// Installation-local configuration for the automatic folder transport.
// This module is deliberately free of Electron and database dependencies so it
// can be unit tested and reused by both the service and the settings UI.

const path = require('path');

const SETTING_KEYS = Object.freeze({
  enabled: 'sync.enabled',
  root: 'sync.transport.root',
  pollExportMs: 'sync.transport.poll_export_ms',
  pollImportMs: 'sync.transport.poll_import_ms',
  autoExport: 'sync.transport.auto_export',
  autoImport: 'sync.transport.auto_import',
  autoAck: 'sync.transport.auto_ack',
});

const LIMITS = Object.freeze({
  MIN_POLL_MS: 5000,
  MAX_POLL_MS: 300000,
});

const DEFAULTS = Object.freeze({
  rootName: 'GoldenHopeSync',
  pollExportMs: 30000,
  pollImportMs: 10000,
  autoExport: true,
  autoImport: true,
  autoAck: 'clean',
});

const FOLDER_NAMES = Object.freeze({
  inbox: 'inbox',
  outbox: 'outbox',
  processed: 'processed',
  error: 'error',
  tmp: 'tmp',
});

const AUTO_ACK_VALUES = Object.freeze(['clean', 'off']);

function defaultRoot(documentsPath) {
  if (typeof documentsPath !== 'string' || documentsPath.trim() === '') {
    throw new Error('documentsPath is required.');
  }
  return path.resolve(path.join(documentsPath, DEFAULTS.rootName));
}

function parseBoolean(value, fallback) {
  const text = String(value == null ? '' : value).trim().toLowerCase();
  if (text === 'true' || text === '1') return true;
  if (text === 'false' || text === '0') return false;
  return fallback;
}

function parseInterval(value, fallback, name, warnings) {
  const text = String(value == null ? '' : value).trim();
  if (text === '') return fallback;
  const number = Number(text);
  if (!Number.isInteger(number)) {
    warnings.push(`${name} is not an integer; using ${fallback}.`);
    return fallback;
  }
  const clamped = Math.min(LIMITS.MAX_POLL_MS, Math.max(LIMITS.MIN_POLL_MS, number));
  if (clamped !== number) warnings.push(`${name} was clamped to ${clamped}.`);
  return clamped;
}

function parseRoot(value, documentsPath, warnings) {
  const text = String(value == null ? '' : value).trim();
  if (text === '') return defaultRoot(documentsPath);
  if (!path.isAbsolute(text)) {
    warnings.push('sync.transport.root is not absolute; using the default root.');
    return defaultRoot(documentsPath);
  }
  return path.resolve(text);
}

function parseAutoAck(value, warnings) {
  const text = String(value == null ? '' : value).trim().toLowerCase();
  if (text === '') return DEFAULTS.autoAck;
  if (!AUTO_ACK_VALUES.includes(text)) {
    warnings.push(`sync.transport.auto_ack must be one of ${AUTO_ACK_VALUES.join(', ')}; using clean.`);
    return DEFAULTS.autoAck;
  }
  return text;
}

function parseTransportSettings(settings = {}, options = {}) {
  const warnings = [];
  const documentsPath = options.documentsPath;
  const enabled = String(settings[SETTING_KEYS.enabled] == null ? '' : settings[SETTING_KEYS.enabled])
    .trim().toLowerCase() === 'true';
  return {
    enabled,
    root: parseRoot(settings[SETTING_KEYS.root], documentsPath, warnings),
    pollExportMs: parseInterval(
      settings[SETTING_KEYS.pollExportMs], DEFAULTS.pollExportMs, SETTING_KEYS.pollExportMs, warnings
    ),
    pollImportMs: parseInterval(
      settings[SETTING_KEYS.pollImportMs], DEFAULTS.pollImportMs, SETTING_KEYS.pollImportMs, warnings
    ),
    autoExport: parseBoolean(settings[SETTING_KEYS.autoExport], DEFAULTS.autoExport),
    autoImport: parseBoolean(settings[SETTING_KEYS.autoImport], DEFAULTS.autoImport),
    autoAck: parseAutoAck(settings[SETTING_KEYS.autoAck], warnings),
    warnings,
  };
}

function assertAbsoluteRoot(root) {
  if (typeof root !== 'string' || root.trim() === '') {
    throw new Error('The synchronization folder is required.');
  }
  if (!path.isAbsolute(root)) {
    throw new Error('The synchronization folder must be an absolute path.');
  }
  return path.resolve(root);
}

function assertInterval(value, name) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < LIMITS.MIN_POLL_MS || number > LIMITS.MAX_POLL_MS) {
    throw new Error(`${name} must be an integer between ${LIMITS.MIN_POLL_MS} and ${LIMITS.MAX_POLL_MS}.`);
  }
  return number;
}

function assertBoolean(value, name) {
  if (typeof value !== 'boolean') throw new Error(`${name} must be true or false.`);
  return value;
}

function validateConfigInput(input = {}, options = {}) {
  if (input == null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Configuration must be an object.');
  }
  const allowed = ['root', 'pollExportMs', 'pollImportMs', 'autoExport', 'autoImport', 'autoAck'];
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) throw new Error(`Unknown configuration field: ${key}.`);
  }
  const autoAck = String(input.autoAck == null ? DEFAULTS.autoAck : input.autoAck).trim().toLowerCase();
  if (!AUTO_ACK_VALUES.includes(autoAck)) {
    throw new Error(`autoAck must be one of ${AUTO_ACK_VALUES.join(', ')}.`);
  }
  const root = assertAbsoluteRoot(
    input.root == null ? defaultRoot(options.documentsPath) : input.root
  );
  return {
    root,
    pollExportMs: assertInterval(
      input.pollExportMs == null ? DEFAULTS.pollExportMs : input.pollExportMs,
      'pollExportMs'
    ),
    pollImportMs: assertInterval(
      input.pollImportMs == null ? DEFAULTS.pollImportMs : input.pollImportMs,
      'pollImportMs'
    ),
    autoExport: assertBoolean(
      input.autoExport == null ? DEFAULTS.autoExport : input.autoExport,
      'autoExport'
    ),
    autoImport: assertBoolean(
      input.autoImport == null ? DEFAULTS.autoImport : input.autoImport,
      'autoImport'
    ),
    autoAck,
  };
}

function resolveFolders(root) {
  const resolved = assertAbsoluteRoot(root);
  return {
    root: resolved,
    inbox: path.join(resolved, FOLDER_NAMES.inbox),
    outbox: path.join(resolved, FOLDER_NAMES.outbox),
    processed: path.join(resolved, FOLDER_NAMES.processed),
    error: path.join(resolved, FOLDER_NAMES.error),
    tmp: path.join(resolved, FOLDER_NAMES.tmp),
  };
}

function isPathInside(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function settingsRowsForConfig(config) {
  return [
    [SETTING_KEYS.root, config.root],
    [SETTING_KEYS.pollExportMs, String(config.pollExportMs)],
    [SETTING_KEYS.pollImportMs, String(config.pollImportMs)],
    [SETTING_KEYS.autoExport, config.autoExport ? 'true' : 'false'],
    [SETTING_KEYS.autoImport, config.autoImport ? 'true' : 'false'],
    [SETTING_KEYS.autoAck, config.autoAck],
  ];
}

module.exports = {
  SETTING_KEYS,
  DEFAULTS,
  LIMITS,
  FOLDER_NAMES,
  AUTO_ACK_VALUES,
  defaultRoot,
  parseTransportSettings,
  validateConfigInput,
  resolveFolders,
  isPathInside,
  settingsRowsForConfig,
};
```

- [ ] **Step 3: Run the test and syntax checks**

```powershell
npm run test:sync-transport-config
node --check src/js/sync-transport-config.js
node --check scripts/test-sync-transport-config.js
```

Expected: all checks pass, both syntax checks exit `0`.

- [ ] **Step 4: Commit**

```powershell
git add src/js/sync-transport-config.js scripts/test-sync-transport-config.js package.json
git commit -m "feat(sync): add transport configuration model"
```

---

### Task 2: Shared exchange service for CLI and automatic transport

**Files:**
- Create: `src/js/sync-exchange-service.js`
- Create: `scripts/test-sync-exchange-service.js`
- Modify: `scripts/sync-exchange.js`
- Modify: `package.json`

**Interfaces:**
- Produces:
  - `timestampSlug(date)`
  - `exportFileName({ branchCode, packageId, acknowledgment, now })`
  - `exportPackage(pool, { identity, recipient, limit, writeEnvelope, now })`
  - `sendAcknowledgment(pool, { packageId, identity, recipient, writeEnvelope, now })`
  - `importEnvelope(pool, { buffer, fileName, identity, ownerBranchId, apply })`
  - `getStatusSummary(pool)`
- `writeEnvelope` contract: called inside the outbound transaction with
  `{ packageId, fileName, envelope, packageType, manifest, fileSha256, eventCount }`.
  It returns `{ filePath, commit }` where `commit` is an optional async function run
  after the package transaction commits and before `markPackageSent`. This lets the
  transport write a temp file inside the transaction and rename it after commit.

- [ ] **Step 1: Write the static test**

Create `scripts/test-sync-exchange-service.js`. Keep the database flow in the
existing outbound/import/ack tests; this script checks the shared module contract
and that the CLI delegates to it.

```js
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    failures++;
    console.log(`  FAIL  ${name}${detail !== undefined ? '  -> ' + JSON.stringify(detail) : ''}`);
  }
}
function read(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }

const exchange = require('../src/js/sync-exchange-service');

console.log('\n[shared service shape]');
check('the service does not require Electron',
  !read('src/js/sync-exchange-service.js').includes("require('electron')"));
for (const name of ['exportPackage', 'sendAcknowledgment', 'importEnvelope', 'getStatusSummary']) {
  check(`the service exports ${name}`, typeof exchange[name] === 'function');
}

console.log('\n[file naming]');
const id = '12345678-1234-1234-1234-123456789abc';
const business = exchange.exportFileName({
  branchCode: 'KAT', packageId: id, acknowledgment: false,
  now: new Date('2026-12-16T01:02:03Z'),
});
check('business file name uses branch, UTC timestamp, and short id',
  business === 'KAT-20261216-010203-12345678.ghsync', business);
const ack = exchange.exportFileName({
  branchCode: 'KAT', packageId: id, acknowledgment: true,
  now: new Date('2026-12-16T01:02:03Z'),
});
check('acknowledgment file name carries the ack marker',
  ack === 'KAT-ack-20261216-010203-12345678.ghsync', ack);

console.log('\n[CLI delegation]');
const cli = read('scripts/sync-exchange.js');
check('the CLI requires the shared service',
  cli.includes("require('../src/js/sync-exchange-service')"));
check('the CLI no longer calls outbound.createOutboundPackage directly',
  !cli.includes('outbound.createOutboundPackage'));
check('the CLI still refuses write commands while sync is enabled',
  cli.includes('assertManualMode'));
check('the CLI keeps identity, fingerprint, and register commands',
  cli.includes('commandIdentity') && cli.includes('commandFingerprint') && cli.includes('commandRegister'));

console.log('\n[static safety]');
const service = read('src/js/sync-exchange-service.js');
check('the service never writes sync.enabled',
  !service.includes("'sync.enabled'") && !service.includes('"sync.enabled"'));
check('the service never registers keys automatically',
  !service.includes('registerPublicKeys'));

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
```

Add `"test:sync-exchange-service": "node scripts/test-sync-exchange-service.js"` to `package.json` and run it to confirm failure.

- [ ] **Step 2: Implement the shared service**

Create `src/js/sync-exchange-service.js` with the operations extracted from `scripts/sync-exchange.js`:

```js
// Shared package operations for the manual CLI and the automatic transport.
// This module has no Electron dependency. Callers supply the loaded identity,
// recipients, file buffers, and write callbacks.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const envelope = require('./sync-envelope');
const outbound = require('./sync-outbound');
const { planImport } = require('./sync-import');
const staging = require('./sync-staging');
const { applyPackage } = require('./sync-applier');
const acknowledgment = require('./sync-acknowledgment');
const ackImport = require('./sync-ack-import');
const dbRegistry = require('./sync-key-registry-db');

function timestampSlug(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    '-',
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds()),
  ].join('');
}

function exportFileName({ branchCode, packageId, acknowledgment: isAck, now } = {}) {
  const code = String(branchCode == null ? '' : branchCode).trim().toUpperCase();
  if (!code) throw new Error('branchCode is required.');
  const id = String(packageId == null ? '' : packageId).toLowerCase();
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('packageId is required.');
  return `${code}${isAck ? '-ack' : ''}-${timestampSlug(now)}-${id.slice(0, 8)}.ghsync`;
}

async function exportPackage(pool, options = {}) {
  const { identity, recipient, writeEnvelope, limit, now } = options;
  if (typeof writeEnvelope !== 'function') throw new Error('writeEnvelope is required.');
  const description = require('./sync-installation').describeInstallation(identity);

  let written = null;
  const built = await outbound.createOutboundPackage(pool, {
    identity,
    recipient,
    limit,
    now,
    writeEnvelope: async (payload) => {
      const fileName = exportFileName({
        branchCode: description.branchCode,
        packageId: payload.packageId,
        acknowledgment: false,
        now: payload.manifest && payload.manifest.createdAtUtc
          ? new Date(payload.manifest.createdAtUtc)
          : new Date(),
      });
      written = { fileName, ...(await writeEnvelope({ ...payload, fileName })) };
    },
  });
  if (!built.ok) return built;
  if (written == null) throw new Error('The outbound package was created without an envelope.');
  if (typeof written.commit === 'function') await written.commit();
  const sent = await outbound.markPackageSent(pool, {
    packageId: built.packageId,
    fileName: written.fileName,
    envelope: built.envelope,
  });
  return {
    ...built,
    fileName: written.fileName,
    filePath: written.filePath || null,
    status: sent.status,
    fileSha256: sent.fileSha256,
  };
}

async function sendAcknowledgment(pool, options = {}) {
  const { packageId, identity, recipient, writeEnvelope, now } = options;
  if (typeof writeEnvelope !== 'function') throw new Error('writeEnvelope is required.');
  const description = require('./sync-installation').describeInstallation(identity);
  const ack = await acknowledgment.acknowledgePackage(pool, {
    packageId,
    receivingInstallationId: description.installationId,
    receivingBranchId: description.branchId,
    now,
  });

  const [existing] = await pool.execute(
    `SELECT package_id, status, file_name
       FROM sync_packages
      WHERE direction = 'OUTBOUND' AND ack_event_id = ?
      LIMIT 1`,
    [ack.acknowledgment.acknowledgmentId]
  );
  if (existing.length > 0) {
    return {
      ok: true,
      packageId: existing[0].package_id,
      status: existing[0].status,
      fileName: existing[0].file_name,
      alreadyPackaged: true,
      originalPackageId: ack.packageId,
      acknowledgmentId: ack.acknowledgment.acknowledgmentId,
      counts: ack.counts,
    };
  }

  let written = null;
  const built = await outbound.createAcknowledgmentPackage(pool, {
    identity,
    recipient,
    acknowledgment: ack.acknowledgment,
    now,
    writeEnvelope: async (payload) => {
      const fileName = exportFileName({
        branchCode: description.branchCode,
        packageId: payload.packageId,
        acknowledgment: true,
        now: payload.manifest && payload.manifest.createdAtUtc
          ? new Date(payload.manifest.createdAtUtc)
          : new Date(),
      });
      written = { fileName, ...(await writeEnvelope({ ...payload, fileName })) };
    },
  });
  if (written == null) throw new Error('The acknowledgment package was created without an envelope.');
  if (typeof written.commit === 'function') await written.commit();
  const sent = await outbound.markPackageSent(pool, {
    packageId: built.packageId,
    fileName: written.fileName,
    envelope: built.envelope,
  });
  return {
    ok: true,
    packageId: built.packageId,
    status: sent.status,
    fileName: written.fileName,
    filePath: written.filePath || null,
    originalPackageId: ack.packageId,
    acknowledgmentId: ack.acknowledgment.acknowledgmentId,
    counts: ack.counts,
    alreadyPackaged: false,
  };
}

async function resolveOwnerBranchId(pool) {
  const [rows] = await pool.execute(
    'SELECT "Id" FROM branches WHERE "Code" = ? ORDER BY "Id" ASC LIMIT 1',
    ['MO']
  );
  if (rows.length === 0) throw new Error('The Main Office branch (MO) was not found.');
  return Number(rows[0].Id);
}

async function importEnvelope(pool, options = {}) {
  const { buffer, fileName, identity, apply, ownerBranchId } = options;
  if (!Buffer.isBuffer(buffer)) throw new Error('buffer must be a Buffer.');
  const description = require('./sync-installation').describeInstallation(identity);
  const unwrapped = envelope.unwrapInnerPackage(buffer, {
    recipientPrivateKey: identity.keys.encryption.privateKey,
  });
  const registry = await dbRegistry.loadRegistry(pool, { status: 'ACTIVE' });
  const plan = planImport({
    header: unwrapped.header,
    manifest: unwrapped.manifest,
    events: unwrapped.events,
    registry,
    receiver: {
      role: description.role,
      installationId: description.installationId,
      branchId: description.branchId,
    },
  });
  const summary = {
    fileName,
    fileSha256: crypto.createHash('sha256').update(buffer).digest('hex'),
    packageId: unwrapped.manifest.packageId,
    packageType: unwrapped.manifest.packageType,
    eventCount: unwrapped.events.length,
    sourceBranchId: plan.ok ? plan.sender.branchId : null,
    sourceInstallationId: plan.ok ? plan.sender.installationId : null,
    applied: false,
  };
  if (!plan.ok) {
    return { ok: false, permanent: true, reason: plan.reason, plan, summary };
  }
  if (apply !== true) {
    return { ok: true, dryRun: true, summary, plan };
  }

  const staged = await staging.stageInboundPackage(pool, {
    manifest: unwrapped.manifest,
    plan,
    receiver: {
      installationId: description.installationId,
      branchId: description.branchId,
    },
    file: { fileName: path.basename(fileName || 'package.ghsync'), fileSha256: summary.fileSha256 },
  });

  if (unwrapped.manifest.packageType === 'ACKNOWLEDGMENT') {
    const result = await ackImport.importAcknowledgment(pool, {
      manifest: unwrapped.manifest,
      acknowledgment: unwrapped.acknowledgment,
      receiver: {
        installationId: description.installationId,
        branchId: description.branchId,
      },
    });
    return {
      ok: true,
      summary: { ...summary, applied: true },
      staged,
      acknowledgment: result,
    };
  }

  const resolvedOwnerBranchId = ownerBranchId == null
    ? await resolveOwnerBranchId(pool)
    : Number(ownerBranchId);
  const applied = await applyPackage(pool, {
    packageId: unwrapped.manifest.packageId,
    ownerBranchId: resolvedOwnerBranchId,
  });
  return {
    ok: true,
    summary: { ...summary, applied: true },
    staged,
    result: applied,
  };
}

async function getStatusSummary(pool) {
  const [outbox] = await pool.execute(
    'SELECT status, COUNT(*) AS cnt FROM sync_outbox GROUP BY status ORDER BY status'
  );
  const [packages] = await pool.execute(
    'SELECT status, COUNT(*) AS cnt FROM sync_packages GROUP BY status ORDER BY status'
  );
  const [conflicts] = await pool.execute(
    "SELECT COUNT(*) AS cnt FROM sync_conflicts WHERE resolution = 'PENDING'"
  );
  return {
    outbox: Object.fromEntries(outbox.map((row) => [row.status, Number(row.cnt)])),
    packages: Object.fromEntries(packages.map((row) => [row.status, Number(row.cnt)])),
    openConflicts: Number(conflicts[0] ? conflicts[0].cnt : 0),
  };
}

module.exports = {
  timestampSlug,
  exportFileName,
  exportPackage,
  sendAcknowledgment,
  resolveOwnerBranchId,
  importEnvelope,
  getStatusSummary,
};
```

Remove the now-unused `fs` import if linting complains; keep it only if used.

- [ ] **Step 3: Refactor the CLI to delegate**

In `scripts/sync-exchange.js`:

1. Replace the envelope/outbound/staging/applier/ack/ackImport requires with:
   ```js
   const exchange = require('../src/js/sync-exchange-service');
   ```
   Keep `installation`, `dbRegistry`, `envelope` only if the fingerprint/import dry-run still needs them. The final file should use `exchange.importEnvelope`, `exchange.exportPackage`, and `exchange.sendAcknowledgment`.

2. Rewrite `commandExport`:
   ```js
   const directory = resolveDirectory(options.out);
   const result = await exchange.exportPackage(pool, {
     identity,
     recipient,
     limit,
     writeEnvelope: async ({ fileName, envelope: buffer }) => {
       const filePath = writeEnvelope(directory, fileName, buffer);
       return { filePath };
     },
   });
   if (!result.ok) {
     console.log(JSON.stringify(result, null, 2));
     return;
   }
   console.log(JSON.stringify({
     packageId: result.packageId,
     packageType: result.packageType,
     eventCount: result.eventCount,
     recipient: {
       installationId: recipient.installationId,
       branchId: recipient.branchId,
       deviceId: recipient.deviceId,
     },
     file: result.filePath,
     fileSha256: result.fileSha256,
     status: result.status,
   }, null, 2));
   ```

3. Rewrite `commandAck` to call `exchange.sendAcknowledgment` with the same
   write callback, then print the returned summary.

4. Rewrite `commandImport` to read the file and call `exchange.importEnvelope`.
   Keep the existing dry-run output shape:
   - `apply` false: print the dry-run summary and ordered event ids.
   - `apply` true: print the applied summary, staged result, and either the
     acknowledgment result or the applier result.

5. Keep `commandStatus`, `commandIdentity`, `commandFingerprint`, and
   `commandRegister`; change `commandStatus` counts to
   `exchange.getStatusSummary(pool)` to avoid duplicate SQL.

- [ ] **Step 4: Run the shared test and all existing exchange-related tests**

```powershell
npm run test:sync-exchange-service
node --check scripts/sync-exchange.js
npm run test:sync-outbound
npm run test:sync-import
npm run test:sync-applier
npm run test:sync-acknowledgment
```

Expected: static checks pass. The `--db` variants of the existing tests must still
pass after the refactor; run them in Task 10.

- [ ] **Step 5: Commit**

```powershell
git add src/js/sync-exchange-service.js scripts/test-sync-exchange-service.js scripts/sync-exchange.js package.json
git commit -m "refactor(sync): share exchange operations with automatic transport"
```

---

### Task 3: Folder files, stability tracking, and terminal moves

**Files:**
- Create: `src/js/sync-transport-files.js`
- Create: `scripts/test-sync-transport-files.js`
- Modify: `package.json`

**Interfaces:**
- Produces:
  - `ensureFolders(folders, { allowCreateRoot })`
  - `listInboxFiles(inboxDir)`
  - `createStabilityTracker({ stableMs, now })` returning `{ observe(files), reset() }`
  - `writeFileDurable(filePath, buffer)`
  - `renameWithRetry(source, target, { attempts })`
  - `moveToProcessed(folders, sourcePath)`
  - `moveToError(folders, sourcePath, reason)`
  - `readRecentLog(filePath, limit)`
  - `sanitizeReason(error)`

- [ ] **Step 1: Write the failing test**

`scripts/test-sync-transport-files.js` uses `os.tmpdir()` plus a unique folder and
always cleans up in `finally`.

Test cases:
1. `ensureFolders` creates all five subfolders when the root exists and
   `allowCreateRoot` is true.
2. `ensureFolders` rejects a missing custom root when `allowCreateRoot` is false.
3. `listInboxFiles` returns only regular `.ghsync` files, skipping dotfiles,
   directories, `.part`, and symlinks.
4. A file is not stable on first observation.
5. A file is stable after `stableMs` with unchanged size and mtime.
6. A changed size or mtime resets stability.
7. `writeFileDurable` writes the exact buffer and leaves no temp file.
8. `moveToProcessed` moves into `processed/YYYY-MM-DD` and adds a suffix on a
   name collision.
9. `moveToError` moves the file and writes a sidecar reason without payload text.
10. `readRecentLog` returns only the last N lines.
11. `sanitizeReason` truncates at 500 characters and redacts `privateKey` and
    `passphrase` values.

Use this harness:

```js
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const files = require('../src/js/sync-transport-files');

const root = path.join(os.tmpdir(), `goldenhope-transport-files-${process.pid}-${Date.now()}`);
// ... checks ...
// finally: await fsp.rm(root, { recursive: true, force: true });
```

Add `"test:sync-transport-files": "node scripts/test-sync-transport-files.js"` and
run it to confirm failure.

- [ ] **Step 2: Implement the module**

Key implementation rules:

```js
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const PACKAGE_EXTENSION = '.ghsync';
const STABLE_MS = 2000;

async function ensureFolders(folders, options = {}) {
  const allowCreateRoot = options.allowCreateRoot !== false;
  const rootExists = await exists(folders.root);
  if (!rootExists && !allowCreateRoot) {
    throw new Error(`The synchronization folder is not available: ${folders.root}`);
  }
  if (!rootExists) await fsp.mkdir(folders.root, { recursive: true });
  await fsp.access(folders.root, fs.constants.R_OK | fs.constants.W_OK);
  for (const key of ['inbox', 'outbox', 'processed', 'error', 'tmp']) {
    await fsp.mkdir(folders[key], { recursive: true });
  }
}
```

`listInboxFiles`:
- `readdir(inboxDir, { withFileTypes: true })`
- skip `!entry.isFile()`, `entry.name.startsWith('.')`,
  `!entry.name.toLowerCase().endsWith(PACKAGE_EXTENSION)`
- `lstat` the resolved path; skip `stat.isSymbolicLink()`
- return `{ path, name, size, mtimeMs }`

`createStabilityTracker`:
```js
function createStabilityTracker(options = {}) {
  const stableMs = options.stableMs == null ? STABLE_MS : Number(options.stableMs);
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const seen = new Map();
  return {
    observe(entries) {
      const stable = [];
      const present = new Set();
      for (const entry of entries) {
        present.add(entry.path);
        const previous = seen.get(entry.path);
        const unchanged = previous
          && previous.size === entry.size
          && previous.mtimeMs === entry.mtimeMs;
        if (unchanged && now() - previous.firstSeenAt >= stableMs) {
          stable.push(entry);
          continue;
        }
        seen.set(entry.path, {
          size: entry.size,
          mtimeMs: entry.mtimeMs,
          firstSeenAt: unchanged ? previous.firstSeenAt : now(),
        });
      }
      for (const key of seen.keys()) {
        if (!present.has(key)) seen.delete(key);
      }
      return stable;
    },
    reset() { seen.clear(); },
  };
}
```

`writeFileDurable`:
- create parent directory
- open with `'wx'` (caller uses a unique temp name)
- write buffer, `fh.sync()`, close

`renameWithRetry`:
- try `fsp.rename(source, target)` up to 3 times
- on `EXDEV`, `copyFile` then `unlink(source)`
- rethrow after the last attempt

`terminalTarget(folders, kind, sourceName)`:
- directory `<folders[kind]>/<YYYY-MM-DD>`
- date from `new Date()` in local time, format `YYYY-MM-DD`
- if the target exists, append `.1`, `.2`, ... before the extension

`moveToError` writes `<target>.error.txt`:
```text
2026-12-16T01:02:03.000Z
Reason: <sanitized reason>
Original file: <basename>
```

`readRecentLog` reads the whole file, splits lines, returns the last `limit`
lines. Missing file returns `[]`.

`sanitizeReason`:
- `String(error && error.message ? error.message : error)`
- replace `/("?(?:privateKey|passphrase)"?\s*[:=]\s*")[^"]+"/gi` with `$1[redacted]"`
- replace `/-----BEGIN[^-]+-----[\s\S]*?-----END[^-]+-----/g` with `[redacted key]`
- slice to 500 characters

- [ ] **Step 3: Run the tests**

```powershell
npm run test:sync-transport-files
node --check src/js/sync-transport-files.js
```

Expected: all checks pass. Windows may refuse symlink creation without privilege;
the symlink check must skip with a message in that case, not fail.

- [ ] **Step 4: Commit**

```powershell
git add src/js/sync-transport-files.js scripts/test-sync-transport-files.js package.json
git commit -m "feat(sync): add transport folder and file primitives"
```

---

### Task 4: Peer resolution, status counts, and settings persistence

**Files:**
- Create: `src/js/sync-transport.js`
- Create: `scripts/test-sync-transport.js`
- Modify: `src/js/sync-outbound.js` (export `resolveEventRoute` for pending-route analysis)
- Modify: `package.json`

**Interfaces:**
- Produces in `sync-transport.js`:
  - `readTransportSettings(pool, { documentsPath })`
  - `saveTransportSettings(pool, input, { documentsPath })`
  - `loadPeerPlan(pool, identity)` → `{ ownerBranchId, peers, warnings }`
  - `recipientsFor(identity, peerPlan)` → peers that should receive packages
  - `buildStatus(pool, { identity, config, peerPlan, folders, state, reason, ... })`
  - `countUnroutablePending(pool, identity, peerPlan)`

**Security rules to encode:**
- Exclude the local installation id.
- Require one ACTIVE signing and one ACTIVE encryption key per peer.
- Require all peer keys to agree on installation, branch, and device.
- Derive role from the branch: `MO` is `OWNER`; every other branch is `BRANCH`.
- A branch exports only to the owner; the owner exports to each branch.
- Duplicate active installations for one branch produce `AMBIGUOUS_PEER` and skip
  that branch. Duplicate owner peers produce `AMBIGUOUS_OWNER_PEER` and skip.
- Never read private key material from the registry.

- [ ] **Step 1: Write static and fake-pool tests**

`scripts/test-sync-transport.js` starts with static checks:

```js
check('the transport module does not require Electron',
  !read('src/js/sync-transport.js').includes("require('electron')"));
check('the transport never enables sync by itself',
  !/sync\.enabled[^\n]*true/i.test(read('src/js/sync-transport.js')));
check('the transport does not register keys',
  !read('src/js/sync-transport.js').includes('registerPublicKeys'));
check('main.js wires only the service, not lower sync modules',
  read('main.js').includes("require('./src/js/sync-service')") &&
  !read('main.js').includes("require('./src/js/sync-outbound')") &&
  !read('main.js').includes("require('./src/js/sync-applier')"));
```

Then fake-pool checks for peer grouping:
- owner identity + two branch peers + one self row → two branch peers.
- branch identity + one owner peer → one owner peer.
- duplicate branch installation → warning and no peer for that branch.
- peer with missing signing key → skipped with `INCOMPLETE_PEER`.
- peer with mismatched branch ids between keys → skipped.

Use a fake pool whose `execute(sql)` returns canned rows based on the SQL text.
This keeps the test database-free and fast. The real SQL is exercised in Task 5's
`--db` integration.

- [ ] **Step 2: Implement peer resolution**

```js
const path = require('path');
const configModule = require('./sync-transport-config');
const dbRegistry = require('./sync-key-registry-db');
const installation = require('./sync-installation');
const outbound = require('./sync-outbound');

const SETTING_KEYS = configModule.SETTING_KEYS;

async function readTransportSettings(pool, options = {}) {
  const [rows] = await pool.execute(
    `SELECT "SettingKey", "SettingValue"
       FROM app_settings
      WHERE "SettingKey" = ANY(?)
      ORDER BY "SettingKey"`,
    [[SETTING_KEYS.enabled, ...Object.values(SETTING_KEYS).filter((key) => key !== SETTING_KEYS.enabled),
      'installation.id']]
  );
  const map = Object.fromEntries(rows.map((row) => [row.SettingKey, row.SettingValue]));
  return {
    ...configModule.parseTransportSettings(map, options),
    installationId: map['installation.id'] || null,
  };
}
```

Note: `pg` parameter style for `ANY(?)` with the project's pool wrapper should be
checked against existing code. If `ANY(?)` behaves differently, use an `IN` list
built from placeholders exactly like `sync-installation-bootstrap.js` does.

`saveTransportSettings`:
- call `configModule.validateConfigInput`
- upsert each `settingsRowsForConfig` row with
  `INSERT ... ON CONFLICT ("SettingKey") DO UPDATE`
- return the validated config

`loadPeerPlan`:
```js
async function loadPeerPlan(pool, identity) {
  const description = installation.describeInstallation(identity);
  const [ownerRows] = await pool.execute(
    'SELECT "Id" FROM branches WHERE "Code" = ? ORDER BY "Id" ASC LIMIT 1',
    ['MO']
  );
  if (ownerRows.length === 0) throw new Error('The Main Office branch (MO) was not found.');
  const ownerBranchId = Number(ownerRows[0].Id);
  const [branchRows] = await pool.execute('SELECT "Id", "Code" FROM branches ORDER BY "Id"');
  const branchCodes = new Map(branchRows.map((row) => [Number(row.Id), String(row.Code)]));

  const entries = await dbRegistry.loadRegistry(pool, { status: 'ACTIVE' });
  const groups = new Map();
  for (const entry of entries) {
    if (entry.installationId === description.installationId) continue;
    if (!groups.has(entry.installationId)) groups.set(entry.installationId, []);
    groups.get(entry.installationId).push(entry);
  }

  const warnings = [];
  const candidates = [];
  for (const [installationId, group] of groups) {
    const signing = group.filter((entry) => entry.purpose === 'SIGNING');
    const encryption = group.filter((entry) => entry.purpose === 'ENCRYPTION');
    if (signing.length !== 1 || encryption.length !== 1) {
      warnings.push(`INCOMPLETE_PEER:${installationId}`);
      continue;
    }
    const branchIds = new Set(group.map((entry) => entry.branchId));
    const devices = new Set(group.map((entry) => entry.deviceId));
    if (branchIds.size !== 1 || devices.size !== 1) {
      warnings.push(`INCONSISTENT_PEER:${installationId}`);
      continue;
    }
    const branchId = Number(group[0].branchId);
    if (!branchCodes.has(branchId)) {
      warnings.push(`UNKNOWN_BRANCH:${branchId}`);
      continue;
    }
    const role = branchId === ownerBranchId ? 'OWNER' : 'BRANCH';
    if (role === description.role) {
      warnings.push(`SAME_ROLE_PEER:${installationId}`);
      continue;
    }
    candidates.push({
      installationId,
      branchId,
      branchCode: branchCodes.get(branchId),
      deviceId: group[0].deviceId,
      role,
      signingKeyId: signing[0].keyId,
      encryptionKeyId: encryption[0].keyId,
      entries: group.map((entry) => ({
        keyId: entry.keyId,
        purpose: entry.purpose,
        algorithm: entry.algorithm,
        publicKey: entry.publicKey,
        status: entry.status,
      })),
    });
  }

  // Resolve duplicate branches only for the role we would send to.
  const wantedRole = description.role === 'OWNER' ? 'BRANCH' : 'OWNER';
  const byBranch = new Map();
  for (const peer of candidates) {
    if (peer.role !== wantedRole) continue;
    if (!byBranch.has(peer.branchId)) byBranch.set(peer.branchId, []);
    byBranch.get(peer.branchId).push(peer);
  }
  const peers = [];
  for (const [branchId, group] of byBranch) {
    if (group.length > 1) {
      warnings.push(`${description.role === 'OWNER' ? 'AMBIGUOUS_PEER' : 'AMBIGUOUS_OWNER_PEER'}:${branchCodes.get(branchId)}`);
      continue;
    }
    peers.push(group[0]);
  }
  return { ownerBranchId, peers, warnings };
}
```

`countUnroutablePending`:
- select up to 1001 PENDING rows
- if identity role is `BRANCH`, return 0 (all pending rows route to the owner,
  subject to the normal outbound filters)
- if `OWNER`, use `outbound.resolveEventRoute(pool, row, cache)` for each row
- a row is routable when its route is complete and its branch id matches one of
  the peer branch ids
- return the count, capped at 1001

Add `resolveEventRoute` to `sync-outbound.js` exports. Do not change its behavior.

`buildStatus` returns the object described in the design spec §8, with:
- `state`, `reason`, `startedAt`, `lastExportAt`, `lastImportAt`, `lastError`
- `installation` from `describeInstallation` (no private keys)
- `folders`
- `peers` (safe fields only: branch, role, device, key ids)
- `outbox` counts from `sync_outbox`
- `packages` counts from `sync_packages`
- `conflicts` from `sync_conflicts WHERE resolution='PENDING'`
- `pendingAcks` from inbound `IMPORTED` packages without an acknowledgment row
- `unroutablePending` from `countUnroutablePending`

- [ ] **Step 3: Run checks**

```powershell
npm run test:sync-transport
node --check src/js/sync-transport.js
node --check src/js/sync-outbound.js
```

Expected: static/fake-pool checks pass. The `--db` section of this script is added
in Task 5.

- [ ] **Step 4: Commit**

```powershell
git add src/js/sync-transport.js scripts/test-sync-transport.js src/js/sync-outbound.js package.json
git commit -m "feat(sync): resolve transport peers and status"
```

---

### Task 5: Inbound processing and clean-import acknowledgments

**Files:**
- Modify: `src/js/sync-transport.js`
- Modify: `scripts/test-sync-transport.js`
- Modify: `package.json`

**Interfaces:**
- Produces:
  - `processInboundFile(pool, { identity, config, folders, filePath, now })`
  - `runImportCycle(pool, { identity, config, folders, tracker, limit })`
  - `runAckPass(pool, { identity, config, peerPlan, writeEnvelope, limit })`

**Behavior:**
- Paired envelope/plan failures are permanent: move the file to `error` with a
  sidecar and write no business rows.
- Staging and apply database failures are transient: leave the file in `inbox`,
  record the error, and retry on the next cycle.
- A duplicate package is staged idempotently and the file is archived once.
- An acknowledgment package is imported through `sync-ack-import` and archived.
- A business package is applied through `sync-applier`. Auto-ack only when
  `applied > 0`, `conflicts === 0`, `rejected === 0`, and `remaining === 0`.
- `runAckPass` retries clean packages that are `IMPORTED` or `ACKED` but have no
  outbound acknowledgment package yet.

- [ ] **Step 1: Add the two-database integration test**

Extend `scripts/test-sync-transport.js` with a `--db` mode following the pattern in
`scripts/test-sync-outbound.js`:
- Two disposable databases: `goldenhope_sync_transport_a_test` and
  `goldenhope_sync_transport_b_test`, overridable with
  `SYNC_TRANSPORT_TEST_DB_A/B`.
- Refuse `goldenhope_db` and the configured DB name unless `--force`.
- Use two temp folder roots, two installations with generated identities, and
  register the public keys in each database.
- The test must use the real schemas and `applySyncSchema`.

Integration steps:
1. Provision database A as `OWNER` (`MO`) and B as `BRANCH` (`KAT`).
2. Insert one test member and one outbox event in B using the existing sync-write
   test helpers or direct SQL.
3. Load B's identity, run `runExportCycle` into B's outbox folder.
4. Copy the produced `.ghsync` file into A's inbox folder.
5. Run `runImportCycle` twice with an injected clock/tracker so the file is stable.
6. Assert:
   - the member exists exactly once in A;
   - B's file moved to A's `processed` folder;
   - A's outbox contains one acknowledgment `.ghsync` file;
   - the original inbound package is `ACKED` in A;
   - the acknowledgment package is `SENT`.
7. Copy A's acknowledgment file into B's inbox and run B's import cycle.
8. Assert B's original outbound package and outbox event are `ACKED`.
9. Repeat the import of the same business package and assert no duplicate rows.
10. Insert a second branch event that conflicts with an existing A row; export,
    import, and assert the package is `IMPORTED`, has conflict rows, and produces
    no outbound acknowledgment.
11. Copy an invalid file into A's inbox; assert it moves to `error` with a
    sidecar and writes no rows.
12. Run `runAckPass` after a simulated ack-write failure; assert it creates the
    acknowledgment exactly once.

- [ ] **Step 2: Implement inbound processing**

```js
async function processInboundFile(pool, options = {}) {
  const { identity, config, folders, filePath } = options;
  const description = installation.describeInstallation(identity);
  let buffer;
  try {
    buffer = await fsp.readFile(filePath);
  } catch (error) {
    return { ok: false, permanent: false, reason: 'READ_FAILED', message: error.message };
  }
  const fileName = path.basename(filePath);
  const sha = crypto.createHash('sha256').update(buffer).digest('hex');

  // Reject a same-id file with a different digest before staging.
  let unwrapped;
  try {
    unwrapped = envelope.unwrapInnerPackage(buffer, {
      recipientPrivateKey: identity.keys.encryption.privateKey,
    });
  } catch (error) {
    return { ok: false, permanent: true, reason: 'ENVELOPE_INVALID', message: error.message };
  }
  const [existing] = await pool.execute(
    'SELECT package_id, file_sha256, status FROM sync_packages WHERE package_id = ?',
    [unwrapped.manifest.packageId]
  );
  if (existing.length > 0 && existing[0].file_sha256
      && String(existing[0].file_sha256).toLowerCase() !== sha) {
    return {
      ok: false,
      permanent: true,
      reason: 'DIGEST_MISMATCH',
      message: 'A package with this id already exists with a different file digest.',
    };
  }

  const imported = await exchange.importEnvelope(pool, {
    buffer,
    fileName,
    identity,
    apply: true,
  });
  if (!imported.ok) {
    if (imported.permanent) return imported;
    return { ...imported, permanent: false };
  }

  let acknowledgmentResult = null;
  if (imported.result && config.autoAck === 'clean') {
    const applied = imported.result;
    if (applied.applied > 0 && applied.conflicts === 0
        && applied.rejected === 0 && applied.remaining === 0) {
      const peerPlan = await loadPeerPlan(pool, identity);
      const peer = peerPlan.peers.find(
        (item) => item.installationId === imported.summary.sourceInstallationId
      );
      if (!peer) throw new Error('The package sender is not an active registered peer.');
      acknowledgmentResult = await exchange.sendAcknowledgment(pool, {
        packageId: imported.summary.packageId,
        identity,
        recipient: peer,
        writeEnvelope: createOutboxWriter({ folders, config }),
      });
    }
  }

  return {
    ok: true,
    permanent: false,
    packageId: imported.summary.packageId,
    packageType: imported.summary.packageType,
    counts: imported.result || imported.acknowledgment || null,
    acknowledgmentPackageId: acknowledgmentResult ? acknowledgmentResult.packageId : null,
    staged: imported.staged,
  };
}
```

`createOutboxWriter` is a small helper shared with export:
```js
function createOutboxWriter({ folders }) {
  return async ({ packageId, fileName, envelope: buffer }) => {
    const tempPath = path.join(folders.tmp, `${packageId}.ghsync.part`);
    await fileModule.writeFileDurable(tempPath, buffer);
    return {
      filePath: path.join(folders.outbox, fileName),
      commit: async () => {
        await fileModule.renameWithRetry(tempPath, path.join(folders.outbox, fileName));
      },
    };
  };
}
```
If `commit` fails, the temp file stays in `tmp` for recovery; the outbox package
row remains `CREATED`.

`runImportCycle`:
- `ensureFolders(folders, { allowCreateRoot: false })`
- `listInboxFiles`
- `const stable = tracker.observe(files)`
- for each stable file, up to `limit` (default 20):
  - `processInboundFile`
  - success → `moveToProcessed`
  - permanent failure → `moveToError(folders, file.path, result.reason + ': ' + result.message)`
  - transient → leave and collect
- return `{ scanned, stable, processed, errors, transient, results }`

`runAckPass`:
```sql
SELECT package_id, from_installation_id, from_branch_id
  FROM sync_packages
 WHERE direction = 'INBOUND' AND status = 'IMPORTED'
   AND package_id NOT IN (SELECT package_id FROM sync_acknowledgments)
 ORDER BY created_at
 LIMIT ?
```
For each package:
- load inbox counts:
  ```sql
  SELECT status, COUNT(*) AS cnt FROM sync_inbox WHERE package_id = ? GROUP BY status
  ```
- require `APPLIED > 0`, `CONFLICT = 0`, `REJECTED = 0`, `RECEIVED = 0`
- find the peer by `from_installation_id`
- call `exchange.sendAcknowledgment`
- record the result

Also handle `ACKED` packages with an `ack_event_id` that have no outbound package:
```sql
SELECT package_id FROM sync_packages p
 WHERE p.direction = 'INBOUND' AND p.status = 'ACKED'
   AND p.ack_event_id IS NOT NULL
   AND NOT EXISTS (
     SELECT 1 FROM sync_packages o
      WHERE o.direction = 'OUTBOUND' AND o.ack_event_id = p.ack_event_id
   )
 LIMIT ?
```
For those, call `exchange.sendAcknowledgment` (which rebuilds the stored
acknowledgment idempotently and packages it).

- [ ] **Step 3: Run the integration test**

```powershell
node scripts/test-sync-transport.js
node scripts/test-sync-transport.js --db
```

Expected: static checks pass; integration proves business export → import → clean
ack → sender closure, plus conflict and invalid-file behavior.

- [ ] **Step 4: Commit**

```powershell
git add src/js/sync-transport.js scripts/test-sync-transport.js package.json
git commit -m "feat(sync): import packages and return clean acknowledgments"
```

---

### Task 6: Outbound export cycle and created-package recovery

**Files:**
- Modify: `src/js/sync-transport.js`
- Modify: `scripts/test-sync-transport.js`

**Interfaces:**
- Produces:
  - `runExportCycle(pool, { identity, config, folders, peerPlan, limit })`
  - `recoverCreatedPackages(pool, { folders })`

**Behavior:**
- One package per peer per cycle.
- No empty package is written.
- The file is written to `tmp` inside the outbound transaction and renamed into
  `outbox` after the transaction commits.
- `markPackageSent` runs only after the rename succeeds.
- A package left `CREATED` after a crash is recovered by finding its file in
  `outbox` or its `.part` file in `tmp`, finishing the rename, and marking it sent.
- If no file exists for a `CREATED` package, it is reported as degraded; no
  outbox row is discarded.

- [ ] **Step 1: Add integration checks**

Extend the `--db` test:
1. Create two pending events for different branches on the owner; run
   `runExportCycle` and assert one package file per branch and each event is
   `PACKAGED`/`SENT` exactly once.
2. Run the cycle again with no pending events; assert no new file.
3. Delete a created package's `SENT` update by directly setting the package row
   back to `CREATED`, then run `recoverCreatedPackages`; assert it is `SENT`
   without writing a second file.
4. Simulate a rename failure (inject a writer that throws in `commit`) and assert
   no outbox event is lost: the transaction rolls back to `PENDING` or the temp
   file is recoverable.

- [ ] **Step 2: Implement the export cycle**

```js
async function runExportCycle(pool, options = {}) {
  const { identity, config, folders, peerPlan, limit } = options;
  const recipients = peerPlan.peers;
  const results = [];
  for (const peer of recipients) {
    const result = await exchange.exportPackage(pool, {
      identity,
      recipient: peer,
      limit,
      writeEnvelope: createOutboxWriter({ folders }),
    });
    results.push({
      installationId: peer.installationId,
      branchCode: peer.branchCode,
      ...result,
    });
  }
  return {
    peers: recipients.length,
    packages: results.filter((result) => result.ok).length,
    skipped: results.filter((result) => !result.ok),
    results,
  };
}
```

`recoverCreatedPackages`:
```js
async function recoverCreatedPackages(pool, options = {}) {
  const { folders } = options;
  const [rows] = await pool.execute(
    `SELECT package_id, file_name
       FROM sync_packages
      WHERE direction = 'OUTBOUND' AND status = 'CREATED'
      ORDER BY created_at`
  );
  const recovered = [];
  for (const row of rows) {
    const packageId = String(row.package_id).toLowerCase();
    const shortId = packageId.slice(0, 8);
    const candidates = [];
    if (row.file_name) candidates.push(path.join(folders.outbox, row.file_name));
    const outboxFiles = await fsp.readdir(folders.outbox, { withFileTypes: true });
    for (const entry of outboxFiles) {
      if (entry.isFile() && entry.name.endsWith(`-${shortId}.ghsync`)) {
        candidates.push(path.join(folders.outbox, entry.name));
      }
    }
    const partPath = path.join(folders.tmp, `${packageId}.ghsync.part`);
    if (await exists(partPath)) {
      const target = candidates[0] || path.join(
        folders.outbox,
        `${packageId}.ghsync`
      );
      await fileModule.renameWithRetry(partPath, target);
      candidates[0] = target;
    }
    const filePath = candidates.find((candidate) => fs.existsSync(candidate));
    if (!filePath) {
      recovered.push({ packageId, status: 'MISSING_FILE' });
      continue;
    }
    const envelopeBuffer = await fsp.readFile(filePath);
    const sent = await outbound.markPackageSent(pool, {
      packageId,
      fileName: path.basename(filePath),
      envelope: envelopeBuffer,
    });
    recovered.push({ packageId, status: sent.status, fileName: path.basename(filePath) });
  }
  return recovered;
}
```

- [ ] **Step 3: Run tests and commit**

```powershell
node scripts/test-sync-transport.js --db
node --check src/js/sync-transport.js
git add src/js/sync-transport.js scripts/test-sync-transport.js
git commit -m "feat(sync): export packages to the watched outbox"
```

---

### Task 7: Service lifecycle, timers, status, and log rotation

**Files:**
- Create: `src/js/sync-service.js`
- Create: `scripts/test-sync-service.js`
- Modify: `package.json`

**Interfaces:**
- Produces: `createSyncTransportService(deps)` returning:
  - `start()`
  - `stop()`
  - `reload()`
  - `getStatus()`
  - `getConfig()`
  - `saveConfig(input)`
  - `setEnabled(enabled)`
  - `runExportNow()`
  - `scanInboxNow()`
  - `listRecent(limit)`
  - `listPeers()`

**Dependencies injected by `main.js`:**
`pool`, `userDataPath`, `safeStorage`, `passphrase`, `documentsPath`, `logger`,
`onStatus`, and optional scheduler/clock functions for tests.

- [ ] **Step 1: Write lifecycle tests**

`scripts/test-sync-service.js` uses a fake pool and temp folders:
1. `start()` with `sync.enabled=false` → state `DISABLED`, no folders created, no
   timers scheduled.
2. `start()` with `sync.enabled=true`, valid identity, complete schema, and
   existing root → state `RUNNING`, five folders created, one export and one
   import timer scheduled.
3. Missing root with a custom root → `BLOCKED`, reason mentions the folder.
4. Missing identity → `BLOCKED`, no folder access.
5. `stop()` clears both timers and sets `DISABLED`.
6. `saveConfig` validates and upserts only transport keys, never `sync.enabled`.
7. `setEnabled(true)` writes `sync.enabled=true` and starts; `setEnabled(false)`
   writes `false` and stops.
8. Export and import single-flight: calling `runExportNow()` twice concurrently
   returns `busy: true` for the second call.
9. A thrown cycle sets `DEGRADED` and records `lastError`; the next successful
   cycle returns to `RUNNING`.
10. Log rotation keeps five files and the newest content.
11. Status payload contains no `privateKey`, `passphrase`, or payload text.

- [ ] **Step 2: Implement the service**

```js
const fs = require('fs');
const path = require('path');

const configModule = require('./sync-transport-config');
const files = require('./sync-transport-files');
const transport = require('./sync-transport');
const installation = require('./sync-installation');
const { getSyncSchemaStatus } = require('./pg-sync-schema');

const MAX_LOG_BYTES = 5 * 1024 * 1024;
const LOG_FILES = 5;
const CYCLE_DELAY_MS = 2000;

function createSyncTransportService(deps = {}) {
  const {
    pool, userDataPath, safeStorage, passphrase, documentsPath,
    logger, onStatus,
  } = deps;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const setTimer = deps.setTimeoutFn || setTimeout;
  const clearTimer = deps.clearTimeoutFn || clearTimeout;
  const logDir = path.join(userDataPath, 'logs');
  const logPath = path.join(logDir, 'sync-transport.log');
  const tracker = files.createStabilityTracker({ stableMs: 2000, now });

  const state = {
    status: 'DISABLED',
    reason: null,
    startedAt: null,
    lastExportAt: null,
    lastImportAt: null,
    lastError: null,
    config: null,
    identity: null,
    peerPlan: null,
    folders: null,
    timers: { export: null, import: null },
    running: { export: false, import: false },
  };

  function log(level, message) {
    const line = `${new Date().toISOString()} [${level}] ${message}`;
    try {
      fs.mkdirSync(logDir, { recursive: true });
      rotateIfNeeded();
      fs.appendFileSync(logPath, `${files.sanitizeReason(line)}\n`, 'utf8');
    } catch (_) { /* logging must never crash sync */ }
    if (typeof logger === 'function') logger(level, message);
  }

  function rotateIfNeeded() { /* stat, rename .4->.5 ... .log->.1 */ }

  async function loadIdentity() {
    const identityFile = installation.identityPath(userDataPath);
    const loaded = installation.loadInstallationIdentity(identityFile, {
      safeStorage, passphrase,
    });
    const description = installation.describeInstallation(loaded.identity);
    const settings = await transport.readTransportSettings(pool, { documentsPath });
    if (String(description.installationId) !== String(settings.installationId)) {
      throw new Error('The installation identity does not belong to this database.');
    }
    return { identity: loaded.identity, description };
  }

  async function refreshStatus(extra = {}) {
    Object.assign(state, extra);
    let counts = { outbox: {}, packages: {}, openConflicts: 0 };
    if (state.identity) {
      counts = await require('./sync-exchange-service').getStatusSummary(pool);
    }
    const status = {
      state: state.status,
      reason: state.reason,
      startedAt: state.startedAt,
      lastExportAt: state.lastExportAt,
      lastImportAt: state.lastImportAt,
      lastError: state.lastError,
      installation: state.identity ? installation.describeInstallation(state.identity) : null,
      folders: state.folders,
      peers: state.peerPlan ? state.peerPlan.peers.map((peer) => ({
        branchCode: peer.branchCode,
        role: peer.role,
        deviceId: peer.deviceId,
        installationId: peer.installationId,
        signingKeyId: peer.signingKeyId,
        encryptionKeyId: peer.encryptionKeyId,
      })) : [],
      outbox: counts.outbox,
      packages: counts.packages,
      conflicts: counts.openConflicts,
      pendingAcks: state.pendingAcks || 0,
      unroutablePending: state.unroutablePending || 0,
    };
    if (typeof onStatus === 'function') {
      try { onStatus(status); } catch (_) { /* ignore */ }
    }
    return status;
  }

  // start/stop/schedule/run functions ...
  return { start, stop, reload, getStatus, getConfig, saveConfig, setEnabled,
    runExportNow, scanInboxNow, listRecent, listPeers };
}
```

`start()`:
- set `STARTING`, emit
- read settings
- if disabled → `DISABLED`, no folder access, return
- schema status must be `ok`
- load identity
- derive folders; `ensureFolders(folders, { allowCreateRoot: config.root === defaultRoot })`
- load peer plan; warnings → `DEGRADED`
- set `RUNNING`, `startedAt`, schedule both loops

`scheduleExport`/`scheduleImport` use recursive `setTimer` and check `state.status`
before running. First run after `CYCLE_DELAY_MS`.

`runExportNow`:
- if disabled/blocked → return `{ ok:false, reason:'NOT_RUNNING' }`
- if `running.export` → return `{ ok:false, busy:true }`
- set running, call `transport.runExportCycle`, update `lastExportAt`, refresh
- catch: `lastError`, `DEGRADED`, log
- finally running false

`scanInboxNow`:
- same for import
- then `transport.runAckPass`
- update `lastImportAt`

`getStatus()` returns `refreshStatus()` (async). But IPC expects data; make
`getStatus` async. `listPeers` returns `{ peers, warnings }`.

`listRecent` uses `files.readRecentLog(logPath, limit)`.

`saveConfig`:
- `const validated = configModule.validateConfigInput(input, { documentsPath })`
- upsert rows
- update `state.config`
- if enabled and running, reload folders/peers and reschedule
- return validated config

`setEnabled`:
- upsert `sync.enabled` with `'true'`/`'false'`
- if true → `start()`; else → `stop()`
- return status

- [ ] **Step 3: Run tests and commit**

```powershell
npm run test:sync-service
node --check src/js/sync-service.js
git add src/js/sync-service.js scripts/test-sync-service.js package.json
git commit -m "feat(sync): add automatic transport service"
```

---

### Task 8: Electron IPC and preload surface

**Files:**
- Modify: `main.js`
- Modify: `preload.js`
- Modify: `scripts/test-sync-transport.js`
- Modify: `scripts/test-electron-smoke.js`

**Interfaces:**
- IPC channels:
  - `sync:transport:status`
  - `sync:transport:getConfig`
  - `sync:transport:saveConfig`
  - `sync:transport:setEnabled`
  - `sync:transport:runExport`
  - `sync:transport:scanInbox`
  - `sync:transport:listPeers`
  - `sync:transport:listRecent`
  - `sync:transport:openFolder`
  - `sync:transport:pickFolder`
- Broadcast: `sync:transport:status-changed`
- Preload: `window.api.syncTransport` with matching methods plus
  `onStatusChanged(callback)` returning an unsubscribe function.

- [ ] **Step 1: Wire the service in `main.js`**

1. Add `shell` and `dialog` to the Electron destructure:
   ```js
   const { app, BrowserWindow, ipcMain, safeStorage, shell, dialog } = require('electron');
   ```
2. Add:
   ```js
   const { createSyncTransportService } = require('./src/js/sync-service');
   let syncTransportService = null;
   ```
3. Add a helper:
   ```js
   function broadcastSyncTransportStatus(status) {
     for (const win of BrowserWindow.getAllWindows()) {
       if (win.isDestroyed()) continue;
       try { win.webContents.send('sync:transport:status-changed', status); } catch (_) { /* ignore */ }
     }
   }
   ```
4. After the sync bootstrap block, before `createWindow()`:
   ```js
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
     syncTransportService.start().catch((error) => {
       mainLog(`[SYNC-TRANSPORT] start failed: ${error.message}`);
     });
   } catch (error) {
     mainLog(`[SYNC-TRANSPORT] creation failed: ${error.message}`);
   }
   ```
5. In `app.on('before-quit')`, call `syncTransportService?.stop()` in a try/catch
   before `cleanupPostgres()`.

- [ ] **Step 2: Register Admin-only IPC handlers**

Add a block near the settings IPC handlers:

```js
function syncTransportUnavailable() {
  return { success: false, error: 'The synchronization service is not ready.' };
}

ipcMain.handle('sync:transport:status', async (event) => {
  const g = authGuard(event, ['Admin']);
  if (!g.ok) return { success: false, error: g.error };
  if (!syncTransportService) return syncTransportUnavailable();
  try {
    return { success: true, data: await syncTransportService.getStatus() };
  } catch (error) {
    return { success: false, error: maskSqlError(error) };
  }
});
```

Repeat the guard for each channel. Key rules:
- `saveConfig` calls `rejectIfLocked` and `syncTransportService.saveConfig(config)`.
- `setEnabled` validates `typeof enabled === 'boolean'`; when enabling, requires
  `confirmation === 'ENABLE'`; calls `rejectIfLocked`; writes an audit row:
  ```js
  await logAudit(pool, g.session.userId,
    enabled ? 'Sync Transport Enabled' : 'Sync Transport Disabled',
    enabled ? 'Automatic folder transport enabled by Admin.' : 'Automatic folder transport disabled by Admin.');
  ```
- `openFolder` accepts only `root|inbox|outbox|processed|error`; resolves the
  path from the current status and calls `shell.openPath`.
- `pickFolder` calls:
  ```js
  const win = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showOpenDialog(win, {
    title: 'Choose the GoldenHope synchronization folder',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled || result.filePaths.length === 0) return { success: true, data: null };
  return { success: true, data: path.resolve(result.filePaths[0]) };
  ```

- [ ] **Step 3: Add the preload API**

Add near the Settings section:

```js
syncTransport: {
  status: () => ipcRenderer.invoke('sync:transport:status'),
  getConfig: () => ipcRenderer.invoke('sync:transport:getConfig'),
  saveConfig: (config) => ipcRenderer.invoke('sync:transport:saveConfig', { config }),
  setEnabled: (enabled, confirmation) =>
    ipcRenderer.invoke('sync:transport:setEnabled', { enabled, confirmation }),
  runExport: () => ipcRenderer.invoke('sync:transport:runExport'),
  scanInbox: () => ipcRenderer.invoke('sync:transport:scanInbox'),
  listPeers: () => ipcRenderer.invoke('sync:transport:listPeers'),
  listRecent: (limit) => ipcRenderer.invoke('sync:transport:listRecent', { limit }),
  openFolder: (folder) => ipcRenderer.invoke('sync:transport:openFolder', { folder }),
  pickFolder: () => ipcRenderer.invoke('sync:transport:pickFolder'),
  onStatusChanged: (callback) => {
    const handler = (_event, status) => callback(status);
    ipcRenderer.on('sync:transport:status-changed', handler);
    return () => ipcRenderer.removeListener('sync:transport:status-changed', handler);
  },
},
```

- [ ] **Step 4: Add IPC static checks and smoke coverage**

In `scripts/test-sync-transport.js`:
- assert every channel string above exists in `main.js`;
- assert `preload.js` exposes `syncTransport`;
- assert `ALLOWED_SETTING_KEYS` in `main.js` is unchanged:
  ```js
  check('the settings allowlist is not widened',
    read('main.js').includes("const ALLOWED_SETTING_KEYS = ['org_name', 'org_address', 'org_contact', 'org_email', 'auto_download_updates'];"));
  ```

In `scripts/test-electron-smoke.js`, after Admin login:
- call the real `sync:transport:status` handler through the hidden window's
  preload API and assert `success === true` and `data.state === 'DISABLED'`;
- log in as Encoder and assert the same call returns
  `success === false` with a permission error;
- assert the smoke database still has `sync.enabled = 'false'` at the end.

- [ ] **Step 5: Run checks**

```powershell
node --check main.js
node --check preload.js
node scripts/test-sync-transport.js
npm run test:electron-smoke
```

Expected: static checks pass; the smoke run does not create sync folders and
leaves the flag false.

- [ ] **Step 6: Commit**

```powershell
git add main.js preload.js scripts/test-sync-transport.js scripts/test-electron-smoke.js
git commit -m "feat(sync): expose automatic transport through Admin IPC"
```

---

### Task 9: Settings > Synchronization tab

**Files:**
- Create: `src/js/sync-settings.js`
- Modify: `src/js/settings.js`
- Modify: `src/pages/main.html`
- Modify: `scripts/test-sync-transport.js`

**Interfaces:**
- Renderer functions:
  - `renderSyncSettingsTab()`
  - `refreshSyncTransportStatus()`
  - `loadSyncTransportConfig()`
  - `saveSyncTransportConfig()`
  - `onSyncEnableInput()`
  - `enableSyncTransport()`
  - `disableSyncTransport()`
  - `runSyncExportNow()`
  - `scanSyncInboxNow()`
  - `openSyncFolder(kind)`
  - `pickSyncFolder()`

- [ ] **Step 1: Add the tab shell**

In `src/js/settings.js`, add the tab only for `isSuperAdmin`:

```js
${isSuperAdmin ? '<div class="tab" data-tab="sync" onclick="switchSettingsTab(\'sync\')">Synchronization</div>' : ''}
```

Add the content placeholder at the end of the `.tab-content` list:

```js
${isSuperAdmin ? '<div class="tab-content" id="tab-sync"><div id="syncTabContent"></div></div>' : ''}
```

At the end of `renderSettings()`:

```js
if (isSuperAdmin) renderSyncSettingsTab();
```

In `src/pages/main.html`, load the new script before `settings.js`:

```html
<script src="../js/sync-settings.js"></script>
<script src="../js/settings.js"></script>
```

- [ ] **Step 2: Implement the renderer module**

`src/js/sync-settings.js` must:
- keep one module-level status subscription and one refresh interval;
- clean both up at the start of every `renderSyncSettingsTab()` call;
- render a status card, enable/disable card, folder and interval form, peer
  table, counts, recent activity, and action buttons;
- escape every dynamic string with the existing `escapeHtml` helper;
- use `textContent` for status reasons and log lines where possible;
- show the gated warning:
  `Real member and financial data remain gated until the cryptographic review and Katipunan pilot are signed off.`
- require typing `ENABLE` before the enable button is clickable;
- call `window.api.syncTransport.*` only; never use raw `ipcRenderer`.

Recommended markup skeleton:

```html
<div class="card" style="padding:18px;border:1px solid var(--border);margin-bottom:16px">
  <div style="display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:center">
    <div>
      <h4 style="margin:0 0 4px;font-size:16px">Automatic Folder Transport</h4>
      <div id="syncStateLine" style="font-size:13px;color:var(--text-light)"></div>
    </div>
    <div id="syncEnableControls"></div>
  </div>
  <div id="syncStatusDetails" class="form-grid" style="margin-top:16px"></div>
</div>

<div class="card" style="padding:18px;border:1px solid var(--border);margin-bottom:16px">
  <h4 style="margin:0 0 12px;font-size:15px">Folders and Schedule</h4>
  <div class="form-grid">
    <div class="form-group"><label>Shared folder root</label>
      <div style="display:flex;gap:8px">
        <input type="text" id="syncRoot" style="flex:1">
        <button class="btn btn-secondary btn-sm" onclick="pickSyncFolder()">Browse</button>
      </div>
    </div>
    <div class="form-group"><label>Export interval (seconds)</label>
      <input type="number" id="syncPollExport" min="5" max="300"></div>
    <div class="form-group"><label>Import interval (seconds)</label>
      <input type="number" id="syncPollImport" min="5" max="300"></div>
  </div>
  <label><input type="checkbox" id="syncAutoExport"> Package eligible events automatically</label>
  <label><input type="checkbox" id="syncAutoImport"> Import valid inbound packages automatically</label>
  <label><input type="checkbox" id="syncAutoAck"> Return acknowledgments for clean imports only</label>
  <div style="margin-top:12px"><button class="btn btn-primary" onclick="saveSyncTransportConfig()">Save Configuration</button></div>
</div>

<div class="card" style="padding:18px;border:1px solid var(--border);margin-bottom:16px">
  <h4 style="margin:0 0 12px;font-size:15px">Peers</h4>
  <div class="table-container"><table><thead><tr>
    <th>Branch</th><th>Role</th><th>Device</th><th>Signing key</th><th>Encryption key</th><th>Status</th>
  </tr></thead><tbody id="syncPeersBody"></tbody></table></div>
</div>

<div class="card" style="padding:18px;border:1px solid var(--border);margin-bottom:16px">
  <h4 style="margin:0 0 12px;font-size:15px">Activity</h4>
  <div id="syncCounts" class="form-grid"></div>
  <div id="syncRecent" style="font-family:monospace;font-size:12px;line-height:1.6;white-space:pre-wrap"></div>
  <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px">
    <button class="btn btn-secondary btn-sm" onclick="runSyncExportNow()">Run export now</button>
    <button class="btn btn-secondary btn-sm" onclick="scanSyncInboxNow()">Scan inbox now</button>
    <button class="btn btn-secondary btn-sm" onclick="openSyncFolder('outbox')">Open outbox</button>
    <button class="btn btn-secondary btn-sm" onclick="openSyncFolder('inbox')">Open inbox</button>
    <button class="btn btn-secondary btn-sm" onclick="openSyncFolder('error')">Open error folder</button>
  </div>
</div>
```

Behavior details:
- `refreshSyncTransportStatus()` calls `status()` and `listPeers()`, updates:
  - state badge text: `Disabled`, `Starting`, `Running`, `Degraded`, `Blocked`,
    `Stopping`;
  - reason, installation profile, last export/import, last error;
  - counts: outbox by status, packages by status, conflicts, pending acks,
    unroutable pending;
  - peer rows;
  - recent log lines from `listRecent(50)`.
- `loadSyncTransportConfig()` calls `getConfig()` and fills the inputs. Convert
  milliseconds to seconds for display and back on save.
- `saveSyncTransportConfig()` validates 5–300 seconds client-side, calls
  `saveConfig`, shows a toast, and refreshes.
- `enableSyncTransport()` requires the typed word exactly `ENABLE`; calls
  `setEnabled(true, 'ENABLE')`; on success clears the input and refreshes.
- `disableSyncTransport()` asks for confirmation, then calls
  `setEnabled(false)`.
- `runSyncExportNow()` and `scanSyncInboxNow()` disable their button while
  running, show a toast with the result count, and refresh.
- `openSyncFolder(kind)` calls `openFolder`.
- `pickSyncFolder()` calls `pickFolder` and sets the root input.
- Refresh the status every 10 seconds while the tab exists:
  ```js
  syncRefreshTimer = setInterval(refreshSyncTransportStatus, 10000);
  ```
  Clear it in `renderSyncSettingsTab()` before re-rendering and in
  `switchSettingsTab()` when leaving `sync`. The simplest safe hook is to clear at
  the start of every `renderSettings()` call by calling
  `stopSyncSettingsRefresh()` if it exists.

- [ ] **Step 3: Add renderer static checks**

In `scripts/test-sync-transport.js`:
- `src/js/sync-settings.js` exists and calls all `window.api.syncTransport`
  methods;
- the tab is gated by `isSuperAdmin`;
- the enable flow checks for `ENABLE`;
- no direct `ipcRenderer` use in the renderer module;
- no `sync.enabled` write from renderer code.

- [ ] **Step 4: Run checks**

```powershell
node --check src/js/sync-settings.js
node --check src/js/settings.js
node scripts/test-sync-transport.js
```

Expected: all checks pass. Manual click-through remains a pilot checklist item.

- [ ] **Step 5: Commit**

```powershell
git add src/js/sync-settings.js src/js/settings.js src/pages/main.html scripts/test-sync-transport.js
git commit -m "feat(sync): add Admin synchronization settings tab"
```

---

### Task 10: Operator documentation and full regression

**Files:**
- Create: `docs/sync/AUTOMATIC_TRANSPORT_OPERATOR_GUIDE.md`
- Modify: `docs/sync/PILOT_RUNBOOK_KAT.md`
- Modify: `package.json` if any test script is missing

**Documentation contents:**
- Purpose and gated status.
- Preconditions: crypto review closed, installer rebuilt, test-data pilot
  approved, owner authorization.
- Folder layout and the USB/shared-folder transfer procedure.
- Enablement: Admin login → Settings → Synchronization → type `ENABLE`.
- What runs automatically and when.
- Status meanings and operator actions.
- Conflicts, pending acknowledgments, and unroutable events.
- How to disable transport and roll back (`sync.enabled=false`).
- CLI rules while automatic transport is enabled: read-only commands only;
  `export`, `ack`, and `import --apply` refuse.
- Log location and what it never contains.
- Pilot test-data checklist and evidence to capture.

Add a short Phase 4 section to `docs/sync/PILOT_RUNBOOK_KAT.md` that links to the
guide and lists the two-installation test-data exchange.

- [ ] **Step 1: Run the full static suite**

```powershell
$scripts = @(
  'test-sync-schema','test-sync-events','test-sync-package','test-sync-envelope',
  'test-sync-installation','test-sync-installation-bootstrap','test-sync-key-registry',
  'test-sync-key-registry-db','test-sync-outbound','test-sync-import','test-sync-staging',
  'test-sync-applier','test-sync-acknowledgment','test-sync-conflicts','test-sync-numbering',
  'test-sync-write','test-sync-backfill','test-sync-provision-branch','test-installation-mode',
  'test-sync-transport-config','test-sync-transport-files','test-sync-exchange-service',
  'test-sync-transport','test-sync-service'
)
foreach ($s in $scripts) {
  Write-Host "`n=== $s ==="
  node "scripts/$s.js"
  if ($LASTEXITCODE -ne 0) { throw "$s failed" }
}
```

- [ ] **Step 2: Run the database integration suites**

```powershell
node scripts/test-sync-outbound.js --db
node scripts/test-sync-import.js --db
node scripts/test-sync-staging.js --db
node scripts/test-sync-applier.js --db
node scripts/test-sync-acknowledgment.js --db
node scripts/test-sync-conflicts.js --db
node scripts/test-sync-installation-bootstrap.js --db
node scripts/test-sync-key-registry-db.js --db
node scripts/test-sync-transport.js --db
npm run test:electron-smoke
```

If a script does not support `--db`, run it without the flag and record that in the
verification notes. These tests use disposable databases and must never touch
`goldenhope_db`.

- [ ] **Step 3: Verify the production flag is untouched**

```powershell
node -e "require('dotenv').config(); const db=require('./src/js/database'); (async()=>{const [r]=await db.getPool().execute(\"SELECT \\\"SettingValue\\\" FROM app_settings WHERE \\\"SettingKey\\\"='sync.enabled'\"); console.log('sync.enabled =', r[0] && r[0].SettingValue); await db.getPool().end();})()"
```

Expected: `sync.enabled = false`.

- [ ] **Step 4: Confirm the working tree and commits**

```powershell
git status --short
git log --oneline -10
```

Expected: clean tree, one conventional commit per task.

- [ ] **Step 5: Commit documentation**

```powershell
git add docs/sync/AUTOMATIC_TRANSPORT_OPERATOR_GUIDE.md docs/sync/PILOT_RUNBOOK_KAT.md package.json
git commit -m "docs(sync): add automatic transport operator guide"
```

---

## Rollout Checklist (after implementation)

- [x] All new and existing tests pass.
- [x] Production `sync.enabled` is still `false`.
- [x] Installer rebuilt only after tests pass.
      `release/GoldenHope-Setup-1.4.13.exe` was rebuilt on 2026-12-17 from
      `49a1cf4` (115,015,545 bytes, SHA-256
      `0AD5E323F5DF8F971ECC4C73CDC071FAC908CAFA0C56702A812513B86294FE51`);
      it is unsigned because no code-signing certificate is configured. Do not
      deploy it until the review and pilot gates close.
- [ ] External cryptographic/key-management review closed with findings resolved
      or accepted.
- [ ] Katipunan test-data pilot complete on two installations.
- [ ] Admin/Encoder UI click-through complete.
- [ ] Owner authorization recorded.
- [ ] Pilot installations enabled first; outbox, acknowledgments, conflicts, and
      errors observed before any other branch.
