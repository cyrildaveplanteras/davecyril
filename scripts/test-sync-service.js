// Lifecycle, status, and log rotation checks for the automatic transport
// service. Cycles are injected so no database or filesystem transport runs.
//
//   node scripts/test-sync-service.js
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const installation = require('../src/js/sync-installation');
const { createSyncTransportService } = require('../src/js/sync-service');

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    failures++;
    console.log(`  FAIL  ${name}${detail !== undefined ? '  -> ' + JSON.stringify(detail) : ''}`);
  }
}

function makeIdentity() {
  return installation.createInstallationIdentity({
    role: 'OWNER',
    branchId: 1,
    branchCode: 'MO',
    deviceId: 'OWNER-MO-01',
    createdAtUtc: '2026-01-01T00:00:00.000Z',
  });
}

function createFakePool(identity, initialSettings) {
  const settings = {
    'sync.enabled': 'false',
    'installation.id': identity.installationId,
    ...(initialSettings || {}),
  };
  const executed = [];
  async function execute(sql, params) {
    const text = String(sql).trim();
    executed.push({ sql: text, params: params || [] });
    if (/^INSERT INTO app_settings/.test(text)) {
      settings[params[0]] = params[1];
      return [{ affectedRows: 1 }];
    }
    if (/FROM app_settings/.test(text)) {
      return [Object.entries(settings).map(([SettingKey, SettingValue]) => ({
        SettingKey,
        SettingValue: String(SettingValue),
      }))];
    }
    if (/FROM sync_conflicts/.test(text)) {
      return [[{ cnt: '0' }]];
    }
    if (/FROM sync_packages/.test(text)) {
      if (/GROUP BY status/.test(text)) return [[{ status: 'SENT', cnt: '1' }]];
      if (/COUNT\(\*\)/.test(text)) return [[{ cnt: '0' }]];
      return [[]];
    }
    if (/FROM sync_outbox/.test(text)) {
      if (/GROUP BY status/.test(text)) return [[{ status: 'PENDING', cnt: '2' }]];
      if (/COUNT\(\*\)/.test(text)) return [[{ cnt: '0' }]];
      return [[]];
    }
    if (/FROM branches WHERE "Code"/.test(text)) return [[{ Id: 1 }]];
    if (/FROM branches ORDER BY/.test(text)) {
      return [[{ Id: 1, Code: 'MO' }, { Id: 2, Code: 'KAT' }]];
    }
    if (/FROM sync_key_registry/.test(text)) return [[]];
    throw new Error(`Unexpected SQL in fake service pool: ${text}`);
  }
  return {
    settings,
    executed,
    execute,
    getConnection: async () => {
      throw new Error('The fake service pool has no connections.');
    },
  };
}

function createHarness(options) {
  const settings = {
    ...(options.settings || {}),
  };
  const pool = createFakePool(options.identity, settings);
  const timers = [];
  const cleared = [];
  let nextTimerId = 1;
  const service = createSyncTransportService({
    pool,
    userDataPath: options.userDataPath,
    documentsPath: options.documentsPath,
    loadIdentity: async () => {
      if (options.identityError) throw options.identityError;
      return {
        identity: options.identity,
        description: installation.describeInstallation(options.identity),
      };
    },
    getSchemaStatus: async () => options.schema || { ok: true },
    setTimeoutFn: (fn, ms) => {
      const id = nextTimerId++;
      timers.push({ id, fn, ms });
      return id;
    },
    clearTimeoutFn: (id) => { cleared.push(id); },
    runExportCycle: options.runExportCycle
      || (async () => ({ peers: 0, packages: 0, skipped: [], results: [] })),
    runImportCycle: options.runImportCycle
      || (async () => ({ scanned: 0, stable: 0, processed: 0, errors: 0, transient: 0 })),
    runAckPass: options.runAckPass || (async () => ({ candidates: 0, sent: 0 })),
    maxLogBytes: options.maxLogBytes,
    now: options.now,
  });
  return { pool, timers, cleared, service };
}

async function main() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'goldenhope-sync-service-'));
  const identity = makeIdentity();
  try {
    console.log('\n[disabled start]');
    const docs1 = path.join(base, 'docs1');
    fs.mkdirSync(docs1, { recursive: true });
    const h1 = createHarness({
      identity,
      documentsPath: docs1,
      userDataPath: path.join(base, 'ud1'),
    });
    const status1 = await h1.service.start();
    check('sync.enabled=false starts DISABLED', status1.state === 'DISABLED', status1);
    check('disabled start creates no folders',
      !fs.existsSync(path.join(docs1, 'GoldenHopeSync')));
    check('disabled start schedules no timers', h1.timers.length === 0);

    console.log('\n[enabled start]');
    const docs2 = path.join(base, 'docs2');
    fs.mkdirSync(docs2, { recursive: true });
    const h2 = createHarness({
      identity,
      enabled: true,
      settings: { 'sync.enabled': 'true' },
      documentsPath: docs2,
      userDataPath: path.join(base, 'ud2'),
    });
    const status2 = await h2.service.start();
    check('enabled start reaches RUNNING', status2.state === 'RUNNING', status2);
    for (const folder of ['inbox', 'outbox', 'processed', 'error', 'tmp']) {
      check(`the ${folder} folder is created`,
        fs.existsSync(path.join(docs2, 'GoldenHopeSync', folder)));
    }
    check('two cycles are scheduled', h2.timers.length === 2, h2.timers);
    check('the first cycles are staggered after startup',
      h2.timers.every((timer) => timer.ms === 2000), h2.timers.map((timer) => timer.ms));

    console.log('\n[configured intervals]');
    const docs2b = path.join(base, 'docs2b');
    fs.mkdirSync(docs2b, { recursive: true });
    const h2b = createHarness({
      identity,
      enabled: true,
      settings: { 'sync.enabled': 'true' },
      documentsPath: docs2b,
      userDataPath: path.join(base, 'ud2b'),
    });
    await h2b.service.start();
    const firstExportTimer = h2b.timers[0];
    const firstImportTimer = h2b.timers[1];
    await firstExportTimer.fn();
    await firstImportTimer.fn();
    const nextDelays = h2b.timers.slice(2).map((timer) => timer.ms).sort((a, b) => a - b);
    check('later cycles use the configured intervals',
      nextDelays.length === 2 && nextDelays[0] === 10000 && nextDelays[1] === 30000, nextDelays);
    await h2b.service.stop();

    console.log('\n[missing custom root]');
    const docs3 = path.join(base, 'docs3');
    fs.mkdirSync(docs3, { recursive: true });
    const missingRoot = path.join(base, 'missing-share');
    const h3 = createHarness({
      identity,
      enabled: true,
      settings: { 'sync.enabled': 'true', 'sync.transport.root': missingRoot },
      documentsPath: docs3,
      userDataPath: path.join(base, 'ud3'),
    });
    const status3 = await h3.service.start();
    check('a missing custom root blocks the service', status3.state === 'BLOCKED', status3);
    check('the block reason names the folder',
      /not available/i.test(status3.reason || ''), status3.reason);
    check('a missing custom root is not created', !fs.existsSync(missingRoot));

    console.log('\n[missing identity]');
    const docs4 = path.join(base, 'docs4');
    fs.mkdirSync(docs4, { recursive: true });
    const h4 = createHarness({
      identity,
      enabled: true,
      settings: { 'sync.enabled': 'true' },
      documentsPath: docs4,
      userDataPath: path.join(base, 'ud4'),
      identityError: new Error('identity file is missing'),
    });
    const status4 = await h4.service.start();
    check('a missing identity blocks the service', status4.state === 'BLOCKED', status4);
    check('the block reason carries the identity error',
      /identity file is missing/.test(status4.reason || ''), status4.reason);
    check('a blocked identity creates no folders',
      !fs.existsSync(path.join(docs4, 'GoldenHopeSync')));

    console.log('\n[missing schema]');
    const docs4b = path.join(base, 'docs4b');
    fs.mkdirSync(docs4b, { recursive: true });
    const h4b = createHarness({
      identity,
      enabled: true,
      settings: { 'sync.enabled': 'true' },
      documentsPath: docs4b,
      userDataPath: path.join(base, 'ud4b'),
      schema: { ok: false },
    });
    const status4b = await h4b.service.start();
    check('a missing schema blocks the service', status4b.state === 'BLOCKED', status4b);
    check('the schema block names the schema',
      /schema/i.test(status4b.reason || ''), status4b.reason);
    check('a blocked schema creates no folders',
      !fs.existsSync(path.join(docs4b, 'GoldenHopeSync')));

    console.log('\n[identity mismatch]');
    const docs5 = path.join(base, 'docs5');
    fs.mkdirSync(docs5, { recursive: true });
    const h5 = createHarness({
      identity,
      enabled: true,
      settings: {
        'sync.enabled': 'true',
        'installation.id': crypto.randomUUID(),
      },
      documentsPath: docs5,
      userDataPath: path.join(base, 'ud5'),
    });
    const status5 = await h5.service.start();
    check('an identity mismatch blocks the service', status5.state === 'BLOCKED', status5);
    check('the mismatch block names the installation',
      /installation identity/i.test(status5.reason || ''), status5.reason);
    check('a blocked identity mismatch creates no folders',
      !fs.existsSync(path.join(docs5, 'GoldenHopeSync')));

    console.log('\n[auto-ack policy]');
    const docsAckOff = path.join(base, 'docsAckOff');
    fs.mkdirSync(docsAckOff, { recursive: true });
    let ackCallsOff = 0;
    const hAckOff = createHarness({
      identity,
      enabled: true,
      settings: { 'sync.enabled': 'true', 'sync.transport.auto_ack': 'off' },
      documentsPath: docsAckOff,
      userDataPath: path.join(base, 'udAckOff'),
      runAckPass: async () => {
        ackCallsOff++;
        return { candidates: 0, sent: 0, skipped: 0, failed: 0, results: [] };
      },
    });
    await hAckOff.service.start();
    const scanAckOff = await hAckOff.service.scanInboxNow();
    check('scanInboxNow succeeds with auto-ack off', scanAckOff.ok === true, scanAckOff);
    check('auto-ack off skips the acknowledgment pass', ackCallsOff === 0, ackCallsOff);
    await hAckOff.service.stop();

    const docsAckClean = path.join(base, 'docsAckClean');
    fs.mkdirSync(docsAckClean, { recursive: true });
    let ackCallsClean = 0;
    const hAckClean = createHarness({
      identity,
      enabled: true,
      settings: { 'sync.enabled': 'true' },
      documentsPath: docsAckClean,
      userDataPath: path.join(base, 'udAckClean'),
      runAckPass: async () => {
        ackCallsClean++;
        return { candidates: 0, sent: 0, skipped: 0, failed: 0, results: [] };
      },
    });
    await hAckClean.service.start();
    const scanAckClean = await hAckClean.service.scanInboxNow();
    check('scanInboxNow succeeds with the default policy', scanAckClean.ok === true, scanAckClean);
    check('the default policy runs one acknowledgment pass', ackCallsClean === 1, ackCallsClean);
    await hAckClean.service.stop();

    console.log('\n[stop]');
    const stopped = await h2.service.stop();
    check('stop reaches DISABLED', stopped.state === 'DISABLED');
    check('stop clears both timers',
      h2.cleared.length === 2
      && h2.timers.every((timer) => h2.cleared.includes(timer.id)),
      { cleared: h2.cleared, timers: h2.timers.map((timer) => timer.id) });

    console.log('\n[save configuration]');
    const docs6 = path.join(base, 'docs6');
    fs.mkdirSync(docs6, { recursive: true });
    const h6 = createHarness({
      identity,
      enabled: true,
      settings: { 'sync.enabled': 'true' },
      documentsPath: docs6,
      userDataPath: path.join(base, 'ud6'),
    });
    await h6.service.start();
    const saved = await h6.service.saveConfig({
      root: path.join(docs6, 'GoldenHopeSync'),
      pollExportMs: 15000,
      pollImportMs: 5000,
      autoExport: true,
      autoImport: false,
      autoAck: 'off',
    });
    check('saveConfig returns the validated values',
      saved.pollExportMs === 15000 && saved.autoImport === false && saved.autoAck === 'off');
    const configWrites = h6.pool.executed.filter((entry) => (
      /^INSERT INTO app_settings/.test(entry.sql)
    ));
    check('configuration writes only transport keys',
      configWrites.length === 6
      && configWrites.every((entry) => entry.params[0].startsWith('sync.transport.')),
      configWrites.map((entry) => entry.params[0]));
    check('configuration never writes sync.enabled',
      configWrites.every((entry) => entry.params[0] !== 'sync.enabled'));
    const reread = await h6.service.getConfig();
    check('saved configuration is read back',
      reread.pollExportMs === 15000 && reread.pollImportMs === 5000
      && reread.autoImport === false && reread.autoAck === 'off', reread);

    console.log('\n[enable and disable]');
    const docs7 = path.join(base, 'docs7');
    fs.mkdirSync(docs7, { recursive: true });
    const h7 = createHarness({
      identity,
      documentsPath: docs7,
      userDataPath: path.join(base, 'ud7'),
    });
    await h7.service.start();
    const enabled = await h7.service.setEnabled(true);
    check('setEnabled(true) starts the service', enabled.state === 'RUNNING', enabled);
    check('setEnabled(true) writes the setting',
      h7.pool.settings['sync.enabled'] === 'true');
    check('setEnabled(true) reports the config as enabled',
      enabled.config != null && enabled.config.enabled === true, enabled.config);
    const disabled = await h7.service.setEnabled(false);
    check('setEnabled(false) stops the service', disabled.state === 'DISABLED');
    check('setEnabled(false) writes the setting',
      h7.pool.settings['sync.enabled'] === 'false');
    check('setEnabled(false) reports the config as disabled',
      disabled.config != null && disabled.config.enabled === false, disabled.config);

    console.log('\n[single-flight cycles]');
    const docs8 = path.join(base, 'docs8');
    fs.mkdirSync(docs8, { recursive: true });
    let releaseExport = null;
    const exportPromise = new Promise((resolve) => { releaseExport = resolve; });
    const h8 = createHarness({
      identity,
      enabled: true,
      settings: { 'sync.enabled': 'true' },
      documentsPath: docs8,
      userDataPath: path.join(base, 'ud8'),
      runExportCycle: () => exportPromise,
    });
    await h8.service.start();
    const firstExport = h8.service.runExportNow();
    await Promise.resolve();
    const secondExport = await h8.service.runExportNow();
    check('a concurrent export reports busy',
      secondExport.ok === false && secondExport.busy === true, secondExport);
    releaseExport({ peers: 1, packages: 0, skipped: [], results: [] });
    const firstResult = await firstExport;
    check('the first export completes', firstResult.ok === true, firstResult);

    console.log('\n[cycle failure and recovery]');
    const docs9 = path.join(base, 'docs9');
    fs.mkdirSync(docs9, { recursive: true });
    let shouldFail = true;
    const h9 = createHarness({
      identity,
      enabled: true,
      settings: { 'sync.enabled': 'true' },
      documentsPath: docs9,
      userDataPath: path.join(base, 'ud9'),
      runExportCycle: async () => {
        if (shouldFail) throw new Error('simulated cycle failure');
        return { peers: 0, packages: 0, skipped: [], results: [] };
      },
    });
    await h9.service.start();
    const failedExport = await h9.service.runExportNow();
    check('a failed cycle returns an error',
      failedExport.ok === false && /simulated cycle failure/.test(failedExport.error));
    const degraded = await h9.service.getStatus();
    check('a failed cycle degrades the service',
      degraded.state === 'DEGRADED' && /simulated cycle failure/.test(degraded.lastError),
      degraded);
    shouldFail = false;
    const recoveredExport = await h9.service.runExportNow();
    check('the next successful cycle returns RUNNING', recoveredExport.ok === true);
    const runningAgain = await h9.service.getStatus();
    check('the service status returns to RUNNING', runningAgain.state === 'RUNNING');
    check('the recovered status clears the last error', runningAgain.lastError === null,
      runningAgain.lastError);

    console.log('\n[log rotation]');
    const docs10 = path.join(base, 'docs10');
    fs.mkdirSync(docs10, { recursive: true });
    const userData10 = path.join(base, 'ud10');
    const h10 = createHarness({
      identity,
      enabled: true,
      settings: { 'sync.enabled': 'true' },
      documentsPath: docs10,
      userDataPath: userData10,
      maxLogBytes: 120,
      runExportCycle: async () => { throw new Error('rotate this log line'); },
    });
    await h10.service.start();
    for (let index = 0; index < 20; index++) await h10.service.runExportNow();
    const logDir = path.join(userData10, 'logs');
    const logFiles = fs.readdirSync(logDir).filter((name) => name.startsWith('sync-transport.log'));
    check('the current log exists', logFiles.includes('sync-transport.log'), logFiles);
    check('the log rotates', logFiles.length > 1, logFiles);
    check('at most five rotated logs are kept',
      logFiles.filter((name) => /\.\d+$/.test(name)).length <= 5, logFiles);
    const recent = await h10.service.listRecent(5);
    check('the newest log keeps the newest line',
      recent.length > 0 && recent[recent.length - 1].includes('export failed'), recent);

    console.log('\n[status safety]');
    const docs11 = path.join(base, 'docs11');
    fs.mkdirSync(docs11, { recursive: true });
    const h11 = createHarness({
      identity,
      enabled: true,
      settings: { 'sync.enabled': 'true' },
      documentsPath: docs11,
      userDataPath: path.join(base, 'ud11'),
    });
    const status11 = await h11.service.start();
    const serialized = JSON.stringify(status11);
    check('status carries no private key material',
      !/privateKey|passphrase/i.test(serialized));
    check('status carries no business payload',
      !serialized.includes('Transport Katipunan Member'));
    check('status reports outbox counts',
      status11.outbox && status11.outbox.PENDING === 2, status11.outbox);
    check('status reports the folder layout',
      status11.folders && status11.folders.root === path.join(docs11, 'GoldenHopeSync'));
    const peers = h11.service.listPeers();
    check('the peer list is empty and warning-free',
      peers.peers.length === 0 && peers.warnings.length === 0, peers);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }

  console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
