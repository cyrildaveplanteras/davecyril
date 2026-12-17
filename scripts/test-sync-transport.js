// Static and fake-pool checks for automatic transport peer resolution.
// The two-database integration checks are added in the inbound/export tasks.
//
//   node scripts/test-sync-transport.js
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const installation = require('../src/js/sync-installation');
const transport = require('../src/js/sync-transport');
const outbound = require('../src/js/sync-outbound');

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    failures++;
    console.log(`  FAIL  ${name}${detail !== undefined ? '  -> ' + JSON.stringify(detail) : ''}`);
  }
}
function read(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }

function makeIdentity(role, branchId, branchCode, deviceId) {
  return installation.createInstallationIdentity({
    role,
    branchId,
    branchCode,
    deviceId,
    createdAtUtc: '2026-01-01T00:00:00.000Z',
  });
}

function registryRowsFor(identity) {
  return installation.publicRegistryEntries(identity).map((entry) => ({
    key_id: entry.keyId,
    installation_id: entry.installationId,
    branch_id: entry.branchId,
    device_id: entry.deviceId,
    purpose: entry.purpose,
    algorithm: entry.algorithm,
    public_key: entry.publicKey,
    status: entry.status,
    valid_from: entry.validFrom,
    valid_until: null,
    revoked_at: null,
    revoked_reason: null,
  }));
}

function createFakePool(options = {}) {
  const calls = [];
  return {
    calls,
    execute: async (sql) => {
      calls.push(sql);
      if (/FROM branches WHERE "Code" = \?/.test(sql)) {
        return [options.ownerRows || [{ Id: 1 }]];
      }
      if (/FROM branches ORDER BY "Id"/.test(sql)) {
        return [options.branchRows || [
          { Id: 1, Code: 'MO' },
          { Id: 2, Code: 'KAT' },
          { Id: 3, Code: 'MAN' },
          { Id: 4, Code: 'SIN' },
        ]];
      }
      if (/FROM sync_key_registry/.test(sql)) {
        return [options.registryRows || []];
      }
      if (/FROM sync_outbox/.test(sql)) {
        return [options.pendingOutboxRows || []];
      }
      throw new Error(`Unexpected SQL in fake pool: ${sql}`);
    },
    getConnection: async () => ({
      execute: async () => { throw new Error('Unexpected connection query.'); },
      release: () => {},
    }),
  };
}

async function main() {
  console.log('\n[static checks]');
  const source = read('src/js/sync-transport.js');
  check('the transport module does not require Electron',
    !source.includes("require('electron')"));
  check('the transport module never mentions sync.enabled',
    !source.includes('sync.enabled'));
  check('the transport module never registers keys',
    !source.includes('registerPublicKeys'));
  check('the transport module never serializes the identity',
    !source.includes('JSON.stringify(identity'));
  check('sync-outbound exports resolveEventRoute',
    typeof outbound.resolveEventRoute === 'function');

  const mainSource = read('main.js');
  const preloadSource = read('preload.js');
  const serviceSource = read('src/js/sync-service.js');
  const channels = [
    'sync:transport:status',
    'sync:transport:getConfig',
    'sync:transport:saveConfig',
    'sync:transport:setEnabled',
    'sync:transport:runExport',
    'sync:transport:scanInbox',
    'sync:transport:listPeers',
    'sync:transport:listRecent',
    'sync:transport:openFolder',
    'sync:transport:pickFolder',
  ];
  check('every transport channel is registered in main.js',
    channels.every((channel) => mainSource.includes(`'${channel}'`)));
  check('main.js registers the status broadcast channel',
    mainSource.includes("'sync:transport:status-changed'"));
  check('main.js creates the transport service after the sync bootstrap',
    mainSource.includes('createSyncTransportService')
    && mainSource.indexOf('const transportService = createSyncTransport();')
      > mainSource.indexOf('await bootstrapSyncInstallation({'));
  check('main.js stops the service on quit',
    /before-quit[\s\S]{0,400}syncTransportService\.stop\(\)/.test(mainSource));
  check('a database restore stops the old transport service before ending the pool',
    (mainSource.match(/stopSyncTransportService\(/g) || []).length >= 2
    && /await stopSyncTransportService\(\);[\s\S]{0,160}const livePool = db\.getPool\(\)/.test(mainSource));
  check('a database restore starts a transport service against the new pool',
    (mainSource.match(/startSyncTransportService\(/g) || []).length >= 2
    && /db\.resetPool\(\);[\s\S]{0,120}startSyncTransportService\(\)/.test(mainSource));
  check('the transport service is discarded on a pool reset',
    /syncTransportService = null;/.test(mainSource));
  check('a restore cannot recreate the transport service mid-reset',
    /function createSyncTransport\(\) \{[\s\S]{0,600}if \(restoreInProgress\) return null;/
      .test(mainSource));
  check('the transport IPC is Admin-only',
    /function syncTransportAccess\(event\)[\s\S]{0,200}authGuard\(event, \['Admin'\]\)/
      .test(mainSource));
  check('setEnabled requires typing ENABLE',
    /confirmation !== 'ENABLE'/.test(mainSource));
  check('transport changes are audited',
    mainSource.includes("'Sync Transport Enabled'")
    && mainSource.includes("'Sync Transport Disabled'"));
  check('preload exposes the transport API', preloadSource.includes('syncTransport: {'));
  check('preload forwards every transport channel',
    channels.every((channel) => preloadSource.includes(`ipcRenderer.invoke('${channel}'`)));
  check('preload exposes the status subscription',
    preloadSource.includes("ipcRenderer.on('sync:transport:status-changed'"));
  check('the settings allowlist is not widened',
    mainSource.includes("const ALLOWED_SETTING_KEYS = ['org_name', 'org_address', 'org_contact', 'org_email', 'auto_download_updates'];"));
  check('main.js wires only the transport service, not lower sync modules',
    !/require\('\.\/src\/js\/sync-(?:outbound|import|applier|staging|acknowledgment|exchange)/.test(mainSource));
  check('the service module does not require Electron',
    !serviceSource.includes("require('electron')"));
  check('the service module never speaks IPC itself',
    !serviceSource.includes('ipcMain'));

  const syncSettingsSource = read('src/js/sync-settings.js');
  const settingsSource = read('src/js/settings.js');
  const mainHtml = read('src/pages/main.html');
  const rendererMethods = [
    'status', 'getConfig', 'saveConfig', 'setEnabled', 'runExport', 'scanInbox',
    'listPeers', 'listRecent', 'openFolder', 'pickFolder', 'onStatusChanged',
  ];
  check('the synchronization renderer calls every transport method',
    rendererMethods.every((method) => syncSettingsSource.includes(`syncTransport.${method}(`)));
  check('the synchronization tab is Admin-only',
    settingsSource.includes("isSuperAdmin ? '<div class=\"tab\" data-tab=\"sync\""));
  check('the synchronization tab content is Admin-only',
    settingsSource.includes("isSuperAdmin ? '<div class=\"tab-content\" id=\"tab-sync\""));
  check('the renderer renders the tab after settings load',
    settingsSource.includes('renderSyncSettingsTab();'));
  check('the enable flow requires the exact word ENABLE',
    syncSettingsSource.includes("input.value !== 'ENABLE'")
    && syncSettingsSource.includes("setEnabled(true, 'ENABLE')"));
  check('the renderer never uses ipcRenderer directly',
    !syncSettingsSource.includes('ipcRenderer.')
    && !syncSettingsSource.includes("require('electron')"));
  check('the renderer never writes sync.enabled',
    !syncSettingsSource.includes('sync.enabled'));
  check('the renderer escapes dynamic status text',
    syncSettingsSource.includes('escapeHtml('));
  check('the gated warning is present',
    syncSettingsSource.includes('Real member and financial data remain gated'));
  check('main.html loads the synchronization renderer before settings',
    mainHtml.indexOf('../js/sync-settings.js') > 0
    && mainHtml.indexOf('../js/sync-settings.js') < mainHtml.indexOf('../js/settings.js'));

  console.log('\n[owner peer plan]');
  const owner = makeIdentity('OWNER', 1, 'MO', 'OWNER-MO-01');
  const kat = makeIdentity('BRANCH', 2, 'KAT', 'BRANCH-KAT-01');
  const man = makeIdentity('BRANCH', 3, 'MAN', 'BRANCH-MAN-01');
  const otherOwner = makeIdentity('OWNER', 1, 'MO', 'OWNER-MO-02');
  const katIncomplete = makeIdentity('BRANCH', 2, 'KAT', 'BRANCH-KAT-02');
  const katInconsistent = makeIdentity('BRANCH', 2, 'KAT', 'BRANCH-KAT-03');
  const sinA = makeIdentity('BRANCH', 4, 'SIN', 'BRANCH-SIN-01');
  const sinB = makeIdentity('BRANCH', 4, 'SIN', 'BRANCH-SIN-02');

  const incompleteRows = registryRowsFor(katIncomplete)
    .filter((row) => row.purpose === 'SIGNING');
  const inconsistentRows = registryRowsFor(katInconsistent).map((row, index) => ({
    ...row,
    branch_id: index === 0 ? 2 : 3,
  }));

  const ownerRows = [
    ...registryRowsFor(owner),
    ...registryRowsFor(kat),
    ...registryRowsFor(man),
    ...registryRowsFor(otherOwner),
    ...incompleteRows,
    ...inconsistentRows,
    ...registryRowsFor(sinA),
    ...registryRowsFor(sinB),
  ];
  const ownerPool = createFakePool({ registryRows: ownerRows });
  const ownerPlan = await transport.loadPeerPlan(ownerPool, owner);

  check('the owner plan lists the two complete branch peers',
    ownerPlan.peers.map((peer) => peer.branchCode).join(',') === 'KAT,MAN',
    ownerPlan.peers.map((peer) => peer.branchCode));
  check('peers never include the local installation',
    ownerPlan.peers.every((peer) => peer.installationId !== owner.installationId));
  check('a duplicate branch installation is ambiguous',
    ownerPlan.warnings.includes(`AMBIGUOUS_PEER:SIN`), ownerPlan.warnings);
  check('an incomplete peer is reported and skipped',
    ownerPlan.warnings.includes(`INCOMPLETE_PEER:${katIncomplete.installationId}`),
    ownerPlan.warnings);
  check('an inconsistent peer is reported and skipped',
    ownerPlan.warnings.includes(`INCONSISTENT_PEER:${katInconsistent.installationId}`),
    ownerPlan.warnings);
  check('a same-role peer is reported and skipped',
    ownerPlan.warnings.includes(`SAME_ROLE_PEER:${otherOwner.installationId}`),
    ownerPlan.warnings);
  check('the owner branch id is resolved', ownerPlan.ownerBranchId === 1);
  check('peers expose only public key ids',
    ownerPlan.peers.every((peer) => peer.entries.every((entry) => (
      typeof entry.publicKey === 'string' && entry.privateKey === undefined
    ))));

  console.log('\n[branch peer plan]');
  const branchPool = createFakePool({
    registryRows: [
      ...registryRowsFor(owner),
      ...registryRowsFor(kat),
      ...registryRowsFor(man),
    ],
  });
  const branchPlan = await transport.loadPeerPlan(branchPool, kat);
  check('a branch exports only to the owner',
    branchPlan.peers.length === 1 && branchPlan.peers[0].branchCode === 'MO',
    branchPlan.peers.map((peer) => peer.branchCode));
  check('the owner peer role is OWNER', branchPlan.peers[0].role === 'OWNER');

  console.log('\n[ambiguous owner]');
  const secondOwner = makeIdentity('OWNER', 1, 'MO', 'OWNER-MO-03');
  const ambiguousPool = createFakePool({
    registryRows: [
      ...registryRowsFor(owner),
      ...registryRowsFor(secondOwner),
      ...registryRowsFor(kat),
    ],
  });
  const ambiguousPlan = await transport.loadPeerPlan(ambiguousPool, kat);
  check('two owner installations are ambiguous',
    ambiguousPlan.peers.length === 0
    && ambiguousPlan.warnings.includes('AMBIGUOUS_OWNER_PEER:MO'),
    ambiguousPlan.warnings);

  console.log('\n[recipient selection]');
  const recipients = transport.recipientsFor(owner, ownerPlan);
  check('recipients are the resolved peers',
    recipients.length === 2 && recipients.every((peer) => peer.installationId !== owner.installationId));

  console.log('\n[unroutable pending]');
  const branchPoolCount = createFakePool({ pendingOutboxRows: [] });
  const branchUnroutable = await transport.countUnroutablePending(branchPoolCount, kat, branchPlan);
  check('a branch never reports unroutable pending rows', branchUnroutable === 0);
  check('a branch does not query pending rows',
    !branchPoolCount.calls.some((sql) => /FROM sync_outbox/.test(sql)));

  const ownerPoolCount = createFakePool({
    registryRows: ownerRows,
    pendingOutboxRows: [
      { id: 1, entity_type: 'member', entity_sync_uuid: null, payload: { BranchId: 2 } },
      { id: 2, entity_type: 'member', entity_sync_uuid: null, payload: { BranchId: 99 } },
      { id: 3, entity_type: 'payout', entity_sync_uuid: null, payload: {} },
    ],
  });
  const ownerUnroutable = await transport.countUnroutablePending(
    ownerPoolCount, owner, ownerPlan
  );
  check('owner-local and unknown-branch rows are unroutable', ownerUnroutable === 2,
    ownerUnroutable);

  console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`);

  if (!process.argv.includes('--db')) {
    console.log('(database checks skipped; pass --db to run them)');
    process.exit(failures === 0 ? 0 : 1);
  }

  await runDatabaseChecks();
  console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`);
  process.exit(failures === 0 ? 0 : 1);
}

function todayFolder() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

async function listFiles(directory) {
  try {
    const entries = await fs.promises.readdir(directory, { withFileTypes: true });
    return entries.filter((entry) => entry.isFile()).map((entry) => entry.name).sort();
  } catch (_) {
    return [];
  }
}

async function runDatabaseChecks() {
  const configuredName = process.env.DB_NAME || 'goldenhope_db';
  const testA = process.env.SYNC_TRANSPORT_TEST_DB_A || 'goldenhope_sync_transport_a_test';
  const testB = process.env.SYNC_TRANSPORT_TEST_DB_B || 'goldenhope_sync_transport_b_test';
  for (const name of [testA, testB]) {
    if (name === 'goldenhope_db' && !process.argv.includes('--force')) {
      console.error(`\nRefusing to run against "${name}". Set SYNC_TRANSPORT_TEST_DB_A/B to disposable names, or pass --force.`);
      process.exit(1);
    }
  }
  check('both test databases differ from the configured database',
    testA !== configuredName && testB !== configuredName && testA !== testB);
  if (failures > 0) return;

  const { Pool } = require('pg');
  const db = require('../src/js/database');
  const { convertPlaceholders, Connection } = db;
  const { applySchema } = require('../src/js/pg-schema');
  const { applySyncSchema } = require('../src/js/pg-sync-schema');
  const syncWrite = require('../src/js/sync-write');
  const dbRegistry = require('../src/js/sync-key-registry-db');
  const configModule = require('../src/js/sync-transport-config');
  const filesModule = require('../src/js/sync-transport-files');
  const exchange = require('../src/js/sync-exchange-service');

  function prepareTestStatement(sql) {
    let stmt = String(sql).trim();
    while (stmt.endsWith(';')) stmt = stmt.slice(0, -1).trimEnd();
    if (/^\s*INSERT\b/i.test(stmt) && !/\bRETURNING\b/i.test(stmt)) {
      stmt += ' RETURNING *';
    }
    return convertPlaceholders(stmt);
  }

  function createTestPool(databaseName) {
    const pgPool = new Pool({
      host: process.env.DB_HOST || 'localhost',
      port: parseInt(process.env.DB_PORT, 10) || 5433,
      user: process.env.DB_USER || 'goldenhope',
      password: process.env.DB_PASSWORD || '',
      database: databaseName,
      max: 5,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 15000,
      options: '-c timezone=Asia/Manila',
    });
    const execute = async (sql, params) => {
      const text = prepareTestStatement(sql);
      const result = await pgPool.query({ text, values: params || [] });
      if (/^\s*(SELECT|WITH|SHOW|EXPLAIN|VALUES)\b/i.test(text)) {
        return [result.rows];
      }
      if (/^\s*INSERT\b/i.test(text)) {
        const row = result.rows && result.rows[0] ? result.rows[0] : null;
        return [{
          insertId: row ? (row.Id ?? row.id ?? 0) : 0,
          affectedRows: result.rowCount || 0,
        }];
      }
      return [{ insertId: 0, affectedRows: result.rowCount || 0 }];
    };
    return {
      execute,
      query: execute,
      getConnection: async () => new Connection(await pgPool.connect()),
      end: () => pgPool.end(),
    };
  }

  async function ensureTestDatabase(name) {
    process.env.DB_NAME = name;
    db.resetPool();
    await db.ensureDatabase();
  }

  const DELETE_ORDER = [
    'sync_conflicts',
    'sync_inbox',
    'sync_packages',
    'sync_outbox',
    'sync_acknowledgments',
    'sync_id_crosswalk',
    'sync_counters',
    'sync_key_events',
    'sync_key_registry',
    'commission_transactions',
    'member_renewals',
    'damayan_deductions',
    'hda_deductions',
    'remittance_details',
    'death_cases',
    'remittances',
    'members',
    'personnel',
    'sales_coordinators',
    'barangay_coordinators',
    'branches',
  ];

  async function setSetting(pool, key, value) {
    await pool.execute(
      `INSERT INTO app_settings ("SettingKey","SettingValue") VALUES (?,?)
       ON CONFLICT ("SettingKey") DO UPDATE SET "SettingValue" = EXCLUDED."SettingValue"`,
      [key, value]
    );
  }

  async function initialize(pool, installationId, branchId, role, branchCode, deviceId) {
    for (const table of DELETE_ORDER) await pool.execute(`DELETE FROM ${table}`);
    const originInstallation = crypto.randomUUID();
    const branches = [
      { id: 1, code: 'MO', name: 'Main Office', uuid: crypto.randomUUID() },
      { id: 2, code: 'KAT', name: 'Katipunan Branch', uuid: crypto.randomUUID() },
      { id: 3, code: 'MAN', name: 'Manila Branch', uuid: crypto.randomUUID() },
    ];
    for (const branch of branches) {
      await pool.execute(
        `INSERT INTO branches
           ("Id","Code","Name","Address","Status", sync_uuid, record_version,
            origin_branch_id, origin_installation_id, "CreatedAt","UpdatedAt")
         VALUES (?,?,?,'Test Address','Active',?,1,?,?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
        [branch.id, branch.code, branch.name, branch.uuid, branch.id, originInstallation]
      );
    }
    await setSetting(pool, 'installation.id', installationId);
    await setSetting(pool, 'sync.enabled', 'false');
    await setSetting(pool, 'sync.schema.enabled', 'true');
    await setSetting(pool, 'sync.schema_version', '1');
    await setSetting(pool, 'sync.installation.branch_id', String(branchId));
    await setSetting(pool, 'sync.installation.role', role);
    await setSetting(pool, 'sync.installation.branch_code', branchCode);
    await setSetting(pool, 'sync.installation.device_id', deviceId);
  }

  async function createMemberEvent(pool, afNo, fullName, branchId) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [result] = await conn.execute(
        `INSERT INTO members (af_no, registration_date, renewal_date, full_name, branch_id, member_status)
         VALUES (?, '2026-01-05', '2026-12-05', ?, ?, 'Active')`,
        [afNo, fullName, branchId]
      );
      const localId = Number(result.insertId);
      const recorded = await syncWrite.recordEntityWrite(conn, {
        entityType: 'member',
        localId,
        operation: 'INSERT',
        actorUserId: 1,
      });
      await conn.commit();
      return { localId, syncUuid: recorded.syncUuid, eventId: recorded.eventId };
    } catch (error) {
      try { await conn.rollback(); } catch (_) { /* ignore */ }
      throw error;
    } finally {
      conn.release();
    }
  }

  function makeTracker() {
    return filesModule.createStabilityTracker({ stableMs: 0, now: () => 0 });
  }

  async function importPending(pool, identity, config, folders, tracker) {
    const first = await transport.runImportCycle(pool, { identity, config, folders, tracker });
    const second = await transport.runImportCycle(pool, { identity, config, folders, tracker });
    return { first, second };
  }

  const stamp = `${process.pid}-${Date.now()}`;
  const rootA = path.join(os.tmpdir(), `goldenhope-transport-a-${stamp}`);
  const rootB = path.join(os.tmpdir(), `goldenhope-transport-b-${stamp}`);
  const foldersA = configModule.resolveFolders(rootA);
  const foldersB = configModule.resolveFolders(rootB);

  let poolA = null;
  let poolB = null;
  try {
    console.log(`\n[databases: ${testA} -> ${testB}]`);
    await ensureTestDatabase(testA);
    await ensureTestDatabase(testB);
    poolA = createTestPool(testA);
    poolB = createTestPool(testB);
    for (const pool of [poolA, poolB]) {
      await applySchema(pool);
      await pool.execute("ALTER TABLE members ADD COLUMN IF NOT EXISTS house_no VARCHAR(50) DEFAULT ''");
      await applySyncSchema(pool);
    }

    const identityA = installation.createInstallationIdentity({
      role: 'OWNER', branchId: 1, branchCode: 'MO', deviceId: 'OWNER-MO-01',
      createdAtUtc: '2026-01-01T00:00:00.000Z',
    });
    const identityB = installation.createInstallationIdentity({
      role: 'BRANCH', branchId: 2, branchCode: 'KAT', deviceId: 'BRANCH-KAT-01',
      createdAtUtc: '2026-01-01T00:00:00.000Z',
    });
    const identityC = installation.createInstallationIdentity({
      role: 'BRANCH', branchId: 3, branchCode: 'MAN', deviceId: 'BRANCH-MAN-01',
      createdAtUtc: '2026-01-01T00:00:00.000Z',
    });
    await initialize(poolA, identityA.installationId, 1, 'OWNER', 'MO', identityA.deviceId);
    await initialize(poolB, identityB.installationId, 2, 'BRANCH', 'KAT', identityB.deviceId);
    await dbRegistry.registerPublicKeys(poolA, {
      entries: installation.publicRegistryEntries(identityB),
    });
    await dbRegistry.registerPublicKeys(poolA, {
      entries: installation.publicRegistryEntries(identityC),
    });
    await dbRegistry.registerPublicKeys(poolB, {
      entries: installation.publicRegistryEntries(identityA),
    });

    await filesModule.ensureFolders(foldersA, { allowCreateRoot: true });
    await filesModule.ensureFolders(foldersB, { allowCreateRoot: true });
    const configA = { enabled: true, autoAck: 'clean' };
    const configB = { enabled: true, autoAck: 'clean' };
    const planA = await transport.loadPeerPlan(poolA, identityA);
    const planB = await transport.loadPeerPlan(poolB, identityB);
    check('the owner resolves the branch peers', planA.peers.length === 2
      && planA.peers.map((peer) => peer.branchCode).join(',') === 'KAT,MAN', planA.peers);
    check('the branch resolves the owner peer', planB.peers.length === 1
      && planB.peers[0].branchCode === 'MO', planB.peers);

    console.log('\n[business package: branch -> owner -> acknowledgment]');
    await createMemberEvent(poolB, 'GH-KAT-00001', 'Transport Katipunan Member', 2);
    const exportB = await transport.runExportCycle(poolB, {
      identity: identityB, config: configB, folders: foldersB, peerPlan: planB, limit: 10,
    });
    check('the branch export creates one package', exportB.packages === 1, exportB);
    const businessFiles = await listFiles(foldersB.outbox);
    check('the branch outbox holds one package file', businessFiles.length === 1, businessFiles);
    const businessName = businessFiles[0];
    const businessBuffer = await fs.promises.readFile(path.join(foldersB.outbox, businessName));
    const [sentPackage] = await poolB.execute(
      "SELECT status FROM sync_packages WHERE direction = 'OUTBOUND'"
    );
    check('the exported package is SENT', sentPackage[0].status === 'SENT');
    const [sentOutbox] = await poolB.execute(
      "SELECT status FROM sync_outbox WHERE entity_type = 'member'"
    );
    check('the exported outbox event is SENT', sentOutbox[0].status === 'SENT');

    await fs.promises.writeFile(path.join(foldersA.inbox, businessName), businessBuffer);
    const trackerA = makeTracker();
    const importA = await importPending(poolA, identityA, configA, foldersA, trackerA);
    check('the first scan only observes the inbound file',
      importA.first.stable === 0 && importA.first.processed === 0, importA.first);
    check('the stable business package is imported', importA.second.processed === 1, importA.second);
    const [membersA] = await poolA.execute(
      "SELECT af_no, full_name FROM members WHERE af_no = 'GH-KAT-00001'"
    );
    check('the member is applied exactly once',
      membersA.length === 1 && membersA[0].full_name === 'Transport Katipunan Member', membersA);
    check('the inbound file is archived in processed',
      (await listFiles(path.join(foldersA.processed, todayFolder()))).includes(businessName));
    const [inboundPackage] = await poolA.execute(
      "SELECT status FROM sync_packages WHERE direction = 'INBOUND'"
    );
    check('the inbound business package is ACKED', inboundPackage[0].status === 'ACKED');
    const ackFilesA = (await listFiles(foldersA.outbox)).filter((name) => name.includes('-ack-'));
    check('a clean import produces one acknowledgment file', ackFilesA.length === 1, ackFilesA);
    const [ackPackage] = await poolA.execute(
      "SELECT status FROM sync_packages WHERE direction = 'OUTBOUND' AND ack_event_id IS NOT NULL"
    );
    check('the acknowledgment package is SENT',
      ackPackage.length === 1 && ackPackage[0].status === 'SENT', ackPackage);
    const [ackRows] = await poolA.execute('SELECT COUNT(*) AS cnt FROM sync_acknowledgments');
    check('the acknowledgment is stored', Number(ackRows[0].cnt) === 1);
    check('no acknowledgment is pending after a clean import',
      (await transport.countPendingAcks(poolA)) === 0);

    const ackName = ackFilesA[0];
    await fs.promises.copyFile(path.join(foldersA.outbox, ackName), path.join(foldersB.inbox, ackName));
    const trackerB = makeTracker();
    const importAck = await importPending(poolB, identityB, configB, foldersB, trackerB);
    check('the acknowledgment package is imported', importAck.second.processed === 1, importAck.second);
    const [closedPackage] = await poolB.execute(
      "SELECT status, ack_event_id FROM sync_packages WHERE direction = 'OUTBOUND'"
    );
    check('the original outbound package is ACKED',
      closedPackage[0].status === 'ACKED' && closedPackage[0].ack_event_id != null, closedPackage);
    const [closedOutbox] = await poolB.execute(
      "SELECT status FROM sync_outbox WHERE entity_type = 'member'"
    );
    check('the original outbox event is ACKED', closedOutbox[0].status === 'ACKED');

    console.log('\n[duplicate import]');
    await fs.promises.writeFile(path.join(foldersA.inbox, businessName), businessBuffer);
    const duplicate = await importPending(poolA, identityA, configA, foldersA, trackerA);
    check('a duplicate package is archived without error', duplicate.second.processed === 1);
    const [membersAfterDuplicate] = await poolA.execute(
      "SELECT COUNT(*) AS cnt FROM members WHERE af_no = 'GH-KAT-00001'"
    );
    check('the duplicate import creates no second member', Number(membersAfterDuplicate[0].cnt) === 1);
    const ackFilesAfterDuplicate = (await listFiles(foldersA.outbox))
      .filter((name) => name.includes('-ack-'));
    check('the duplicate import sends no second acknowledgment',
      ackFilesAfterDuplicate.length === 1, ackFilesAfterDuplicate);

    console.log('\n[conflict package]');
    await poolA.execute(
      `INSERT INTO members (af_no, registration_date, renewal_date, full_name, branch_id, member_status)
       VALUES ('GH-KAT-00002', '2026-02-01', '2026-12-01', 'Owner Local Member', 1, 'Active')`
    );
    await createMemberEvent(poolB, 'GH-KAT-00002', 'Katipunan Duplicate AF', 2);
    const conflictExport = await transport.runExportCycle(poolB, {
      identity: identityB, config: configB, folders: foldersB, peerPlan: planB, limit: 10,
    });
    check('the conflicting event is exported', conflictExport.packages === 1, conflictExport);
    const conflictFiles = (await listFiles(foldersB.outbox))
      .filter((name) => name !== businessName && name !== ackName);
    check('the conflict package file exists', conflictFiles.length === 1, conflictFiles);
    await fs.promises.copyFile(
      path.join(foldersB.outbox, conflictFiles[0]),
      path.join(foldersA.inbox, conflictFiles[0])
    );
    const conflictImport = await importPending(poolA, identityA, configA, foldersA, trackerA);
    check('the conflicting package is imported', conflictImport.second.processed === 1);
    const [conflictPackageRow] = await poolA.execute(
      "SELECT status FROM sync_packages WHERE direction = 'INBOUND' ORDER BY created_at DESC, package_id LIMIT 1"
    );
    check('the conflicting package stops at IMPORTED', conflictPackageRow[0].status === 'IMPORTED');
    const [conflictInbox] = await poolA.execute(
      "SELECT status FROM sync_inbox WHERE entity_type = 'member' AND origin_branch_id = 2 ORDER BY id DESC LIMIT 1"
    );
    check('the conflicting event is marked CONFLICT', conflictInbox[0].status === 'CONFLICT');
    const [conflictRows] = await poolA.execute(
      "SELECT resolution FROM sync_conflicts WHERE field_name = 'af_no' AND resolution = 'PENDING'"
    );
    check('the AF conflict is recorded for review', conflictRows.length === 1, conflictRows);
    const ackFilesAfterConflict = (await listFiles(foldersA.outbox))
      .filter((name) => name.includes('-ack-'));
    check('a conflict produces no acknowledgment', ackFilesAfterConflict.length === 1);
    check('a conflicted package is not counted as a pending acknowledgment',
      (await transport.countPendingAcks(poolA)) === 0);

    console.log('\n[invalid file]');
    await fs.promises.writeFile(path.join(foldersA.inbox, 'BROKEN-0000.ghsync'), 'not a package');
    const invalid = await importPending(poolA, identityA, configA, foldersA, trackerA);
    check('the invalid file is quarantined', invalid.second.errors === 1, invalid.second);
    const errorFiles = await listFiles(path.join(foldersA.error, todayFolder()));
    check('the rejected file and its sidecar are preserved',
      errorFiles.includes('BROKEN-0000.ghsync')
      && errorFiles.some((name) => name === 'BROKEN-0000.ghsync.error.txt'), errorFiles);

    console.log('\n[acknowledgment retry]');
    await poolA.execute(
      "DELETE FROM sync_packages WHERE direction = 'OUTBOUND' AND ack_event_id IS NOT NULL"
    );
    await fs.promises.unlink(path.join(foldersA.outbox, ackName));
    const retry = await transport.runAckPass(poolA, {
      identity: identityA, peerPlan: planA, folders: foldersA,
    });
    check('the retry sends the missing acknowledgment',
      retry.sent === 1 && retry.failed === 0, retry);
    const retryAcks = (await listFiles(foldersA.outbox)).filter((name) => name.includes('-ack-'));
    check('the retry writes exactly one acknowledgment file', retryAcks.length === 1, retryAcks);
    const [retryPackage] = await poolA.execute(
      "SELECT status FROM sync_packages WHERE direction = 'OUTBOUND' AND ack_event_id IS NOT NULL"
    );
    check('the retried acknowledgment package is SENT', retryPackage[0].status === 'SENT');
    const secondRetry = await transport.runAckPass(poolA, {
      identity: identityA, peerPlan: planA, folders: foldersA,
    });
    check('a second retry is a no-op',
      secondRetry.sent === 0 && secondRetry.candidates === 0, secondRetry);
    const afterSecondRetry = (await listFiles(foldersA.outbox)).filter((name) => name.includes('-ack-'));
    check('a second retry writes no duplicate file', afterSecondRetry.length === 1);

    console.log('\n[owner export]');
    const routedKat = await createMemberEvent(poolA, 'GH-MO-00001', 'Owner Routed KAT Member', 2);
    const routedMan = await createMemberEvent(poolA, 'GH-MO-00002', 'Owner Routed MAN Member', 3);
    const outboxBeforeExport = await listFiles(foldersA.outbox);
    const ownerExport = await transport.runExportCycle(poolA, {
      identity: identityA, config: configA, folders: foldersA, peerPlan: planA, limit: 10,
    });
    check('the owner writes one package per branch',
      ownerExport.peers === 2 && ownerExport.packages === 2, ownerExport);
    const outboxAfterExport = await listFiles(foldersA.outbox);
    check('two package files are added',
      outboxAfterExport.length === outboxBeforeExport.length + 2,
      { before: outboxBeforeExport, after: outboxAfterExport });
    const [routedRows] = await poolA.execute(
      'SELECT package_id, status FROM sync_outbox WHERE event_id IN (?,?) ORDER BY id',
      [routedKat.eventId, routedMan.eventId]
    );
    check('each routed event is sent exactly once',
      routedRows.length === 2
      && routedRows.every((row) => row.status === 'SENT')
      && routedRows[0].package_id !== routedRows[1].package_id, routedRows);
    const noPendingExport = await transport.runExportCycle(poolA, {
      identity: identityA, config: configA, folders: foldersA, peerPlan: planA, limit: 10,
    });
    check('a second export writes nothing',
      noPendingExport.packages === 0
      && (await listFiles(foldersA.outbox)).length === outboxAfterExport.length, noPendingExport);

    console.log('\n[created-package recovery]');
    await createMemberEvent(poolA, 'GH-MO-00003', 'Owner Recovery Member', 2);
    const recoveryExport = await transport.runExportCycle(poolA, {
      identity: identityA, config: configA, folders: foldersA, peerPlan: planA, limit: 10,
    });
    const recoveryPackage = recoveryExport.results.find((result) => result.ok);
    await poolA.execute(
      "UPDATE sync_packages SET status = 'CREATED' WHERE package_id = ?",
      [recoveryPackage.packageId]
    );
    const filesBeforeRecovery = await listFiles(foldersA.outbox);
    const recovered = await transport.recoverCreatedPackages(poolA, { folders: foldersA });
    check('a created package with an existing file is recovered',
      recovered.some((item) => item.packageId === recoveryPackage.packageId
        && item.status === 'SENT'), recovered);
    check('recovery does not write a second file',
      (await listFiles(foldersA.outbox)).length === filesBeforeRecovery.length);

    console.log('\n[partial rename recovery]');
    await createMemberEvent(poolA, 'GH-MO-00004', 'Owner Rename Failure Member', 2);
    const filesBeforeFailure = await listFiles(foldersA.outbox);
    const katRecipient = outbound.recipientFromPublicIdentity(
      installation.exportPublicIdentity(identityB)
    );
    let failedPackageId = null;
    let renameFailed = false;
    try {
      await exchange.exportPackage(poolA, {
        identity: identityA,
        recipient: katRecipient,
        writeEnvelope: async ({ packageId, fileName, envelope }) => {
          failedPackageId = packageId;
          const tempPath = path.join(foldersA.tmp, `${packageId}.ghsync.part`);
          await filesModule.writeFileDurable(tempPath, envelope);
          return {
            filePath: path.join(foldersA.outbox, fileName),
            commit: async () => { throw new Error('simulated rename failure'); },
          };
        },
      });
    } catch (error) {
      renameFailed = /simulated rename failure/.test(error.message);
    }
    check('a failed rename is reported', renameFailed);
    const [createdRows] = await poolA.execute(
      "SELECT status FROM sync_packages WHERE package_id = ?",
      [failedPackageId]
    );
    check('the package stays CREATED after a failed rename',
      createdRows.length === 1 && createdRows[0].status === 'CREATED', createdRows);
    const [packagedRows] = await poolA.execute(
      "SELECT COUNT(*) AS cnt FROM sync_outbox WHERE status = 'PACKAGED'"
    );
    check('its outbox events stay PACKAGED', Number(packagedRows[0].cnt) >= 1);
    const recoveredFailure = await transport.recoverCreatedPackages(poolA, { folders: foldersA });
    check('recovery finishes the partial rename',
      recoveredFailure.some((item) => item.packageId === failedPackageId
        && item.status === 'SENT'), recoveredFailure);
    check('recovery produces one outbox file',
      (await listFiles(foldersA.outbox)).length === filesBeforeFailure.length + 1);

    console.log('\n[cleaning temporary folders]');
    await fs.promises.rm(rootA, { recursive: true, force: true });
    await fs.promises.rm(rootB, { recursive: true, force: true });
    check('temporary folders are removed',
      !fs.existsSync(rootA) && !fs.existsSync(rootB));
  } finally {
    if (poolA) { try { await poolA.end(); } catch (_) { /* ignore */ } }
    if (poolB) { try { await poolB.end(); } catch (_) { /* ignore */ } }
    await fs.promises.rm(rootA, { recursive: true, force: true }).catch(() => {});
    await fs.promises.rm(rootB, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
