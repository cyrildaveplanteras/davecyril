// Automatic folder transport service.
//
// Owns the timers and the state machine; all package and file work lives in
// sync-transport.js and sync-transport-files.js. Electron supplies the pool,
// paths, safeStorage, and a status callback. The service never enables
// synchronization by itself: start() obeys the stored sync.enabled value.
//
// States:
//   DISABLED  sync.enabled is false or the service was stopped
//   STARTING  the service is loading settings, schema, and identity
//   RUNNING   timers are scheduled and the last cycle succeeded
//   DEGRADED  the transport works but a peer or the last cycle needs attention
//   BLOCKED   missing schema, identity, folder, or a configuration error
//   STOPPING  shutdown in progress
//
// The log is rotated at a configurable size and never contains payloads,
// private keys, or passphrases.

const fs = require('fs');
const path = require('path');

const configModule = require('./sync-transport-config');
const fileModule = require('./sync-transport-files');
const transport = require('./sync-transport');
const installation = require('./sync-installation');

const DEFAULT_MAX_LOG_BYTES = 5 * 1024 * 1024;
const LOG_FILES = 5;
const CYCLE_DELAY_MS = 2000;
const STABLE_MS = 2000;

function safePeers(peerPlan) {
  if (!peerPlan || !Array.isArray(peerPlan.peers)) return [];
  return peerPlan.peers.map((peer) => ({
    installationId: peer.installationId,
    branchId: peer.branchId,
    branchCode: peer.branchCode,
    deviceId: peer.deviceId,
    role: peer.role,
    signingKeyId: peer.signingKeyId,
    encryptionKeyId: peer.encryptionKeyId,
  }));
}

function warningsReason(warnings) {
  if (!warnings || warnings.length === 0) return null;
  return `Peer warnings: ${warnings.join(', ')}`;
}

function createSyncTransportService(deps = {}) {
  const {
    pool,
    userDataPath,
    documentsPath,
    safeStorage,
    passphrase,
    logger,
    onStatus,
  } = deps;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const setTimer = deps.setTimeoutFn || setTimeout;
  const clearTimer = deps.clearTimeoutFn || clearTimeout;
  const runExportCycle = deps.runExportCycle || transport.runExportCycle;
  const runImportCycle = deps.runImportCycle || transport.runImportCycle;
  const runAckPass = deps.runAckPass || transport.runAckPass;
  const maxLogBytes = deps.maxLogBytes == null
    ? DEFAULT_MAX_LOG_BYTES
    : Number(deps.maxLogBytes);
  const logDir = path.join(userDataPath, 'logs');
  const logPath = path.join(logDir, 'sync-transport.log');

  async function defaultLoadIdentity() {
    const identityFile = installation.identityPath(userDataPath);
    const loaded = installation.loadInstallationIdentity(identityFile, {
      safeStorage,
      passphrase,
    });
    return {
      identity: loaded.identity,
      description: installation.describeInstallation(loaded.identity),
    };
  }

  const loadIdentity = deps.loadIdentity || defaultLoadIdentity;
  const getSchemaStatus = deps.getSchemaStatus
    || ((targetPool) => require('./pg-sync-schema').getSyncSchemaStatus(targetPool));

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
  const tracker = fileModule.createStabilityTracker({
    stableMs: deps.stableMs == null ? STABLE_MS : deps.stableMs,
    now,
  });

  function rotateIfNeeded() {
    let stat;
    try {
      stat = fs.statSync(logPath);
    } catch (_) {
      return;
    }
    if (!(maxLogBytes > 0) || stat.size < maxLogBytes) return;
    try { fs.rmSync(`${logPath}.${LOG_FILES}`, { force: true }); } catch (_) { /* ignore */ }
    for (let index = LOG_FILES - 1; index >= 1; index--) {
      const from = `${logPath}.${index}`;
      const to = `${logPath}.${index + 1}`;
      try {
        if (fs.existsSync(from)) fs.renameSync(from, to);
      } catch (_) { /* ignore */ }
    }
    try { fs.renameSync(logPath, `${logPath}.1`); } catch (_) { /* ignore */ }
  }

  function log(level, message) {
    const line = `${new Date(now()).toISOString()} [${level}] ${message}`;
    try {
      fs.mkdirSync(logDir, { recursive: true });
      rotateIfNeeded();
      fs.appendFileSync(logPath, `${fileModule.sanitizeReason(line)}\n`, 'utf8');
    } catch (_) { /* logging must never crash sync */ }
    if (typeof logger === 'function') {
      try { logger(level, message); } catch (_) { /* ignore */ }
    }
  }

  function isActive() {
    return state.status === 'RUNNING' || state.status === 'DEGRADED';
  }

  function clearTimers() {
    for (const kind of ['export', 'import']) {
      if (state.timers[kind] != null) {
        try { clearTimer(state.timers[kind]); } catch (_) { /* ignore */ }
        state.timers[kind] = null;
      }
    }
  }

  async function refreshStatus() {
    let status;
    try {
      status = await transport.buildStatus(pool, {
        identity: state.identity,
        config: state.config,
        peerPlan: state.peerPlan,
        folders: state.folders,
        state,
      });
    } catch (error) {
      status = {
        state: state.status,
        reason: state.reason,
        startedAt: state.startedAt,
        lastExportAt: state.lastExportAt,
        lastImportAt: state.lastImportAt,
        lastError: state.lastError,
        installation: null,
        config: null,
        folders: null,
        peers: [],
        warnings: [],
        outbox: {},
        packages: {},
        conflicts: 0,
        pendingAcks: 0,
        unroutablePending: 0,
        error: fileModule.sanitizeReason(error),
      };
    }
    if (typeof onStatus === 'function') {
      try { onStatus(status); } catch (_) { /* renderer closed */ }
    }
    return status;
  }

  function intervalFor(kind) {
    if (!state.config) return CYCLE_DELAY_MS;
    return kind === 'export' ? state.config.pollExportMs : state.config.pollImportMs;
  }

  function scheduleNext(kind, delay) {
    state.timers[kind] = setTimer(async () => {
      state.timers[kind] = null;
      try {
        if (kind === 'export') {
          if (state.config && state.config.autoExport !== false) await runExportNow();
        } else if (state.config && state.config.autoImport !== false) {
          await scanInboxNow();
        }
      } finally {
        if (isActive()) scheduleNext(kind, intervalFor(kind));
      }
    }, delay);
  }

  function scheduleAll() {
    clearTimers();
    scheduleNext('export', CYCLE_DELAY_MS);
    scheduleNext('import', CYCLE_DELAY_MS);
  }

  function applyPeerState() {
    const warnings = state.peerPlan ? state.peerPlan.warnings : [];
    if (warnings.length > 0) {
      state.status = 'DEGRADED';
      state.reason = warningsReason(warnings);
    } else {
      state.status = 'RUNNING';
      state.reason = null;
    }
  }

  async function loadRuntimeConfig() {
    const config = await transport.readTransportSettings(pool, { documentsPath });
    state.config = config;
    return config;
  }

  async function loadFolders(config) {
    const folders = configModule.resolveFolders(config.root);
    const defaultRoot = configModule.defaultRoot(documentsPath);
    await fileModule.ensureFolders(folders, {
      allowCreateRoot: config.root === defaultRoot,
    });
    state.folders = folders;
    return folders;
  }

  async function start() {
    if (state.status === 'STARTING' || state.status === 'RUNNING') {
      return refreshStatus();
    }
    state.status = 'STARTING';
    state.reason = null;
    await refreshStatus();

    try {
      const config = await loadRuntimeConfig();
      if (!config.enabled) {
        state.status = 'DISABLED';
        state.reason = null;
        state.startedAt = null;
        state.identity = null;
        state.peerPlan = null;
        state.folders = null;
        log('INFO', 'automatic transport is disabled.');
        return refreshStatus();
      }

      const schema = await getSchemaStatus(pool);
      if (!schema || schema.ok !== true) {
        state.status = 'BLOCKED';
        state.reason = 'The synchronization schema is not ready.';
        log('ERROR', state.reason);
        return refreshStatus();
      }

      const loaded = await loadIdentity();
      state.identity = loaded.identity;
      const description = loaded.description
        || installation.describeInstallation(loaded.identity);
      if (config.installationId != null
          && String(description.installationId) !== String(config.installationId)) {
        state.identity = null;
        state.status = 'BLOCKED';
        state.reason = 'The installation identity does not match this database.';
        log('ERROR', state.reason);
        return refreshStatus();
      }

      await loadFolders(config);
      state.peerPlan = await transport.loadPeerPlan(pool, state.identity);
      state.startedAt = new Date(now()).toISOString();
      applyPeerState();
      log('INFO', `automatic transport started for ${description.branchCode}.`);
      try {
        const recovered = await transport.recoverCreatedPackages(pool, {
          folders: state.folders,
        });
        if (recovered.length > 0) {
          log('INFO', `recovered ${recovered.length} created package(s).`);
        }
      } catch (error) {
        log('ERROR', `created-package recovery failed: ${fileModule.sanitizeReason(error)}`);
      }
      scheduleAll();
      return refreshStatus();
    } catch (error) {
      state.status = 'BLOCKED';
      state.reason = fileModule.sanitizeReason(error);
      state.lastError = state.reason;
      clearTimers();
      log('ERROR', `start failed: ${state.reason}`);
      return refreshStatus();
    }
  }

  async function stop() {
    state.status = 'STOPPING';
    clearTimers();
    state.status = 'DISABLED';
    state.reason = null;
    state.startedAt = null;
    state.peerPlan = null;
    if (state.config) state.config = { ...state.config, enabled: false };
    log('INFO', 'automatic transport stopped.');
    return refreshStatus();
  }

  async function reload() {
    if (!isActive()) return refreshStatus();
    try {
      const config = await loadRuntimeConfig();
      if (!config.enabled) {
        return stop();
      }
      await loadFolders(config);
      state.peerPlan = await transport.loadPeerPlan(pool, state.identity);
      applyPeerState();
      scheduleAll();
      log('INFO', 'automatic transport configuration reloaded.');
    } catch (error) {
      state.status = 'BLOCKED';
      state.reason = fileModule.sanitizeReason(error);
      clearTimers();
      log('ERROR', `reload failed: ${state.reason}`);
    }
    return refreshStatus();
  }

  async function runExportNow() {
    if (!isActive()) return { ok: false, reason: 'NOT_RUNNING' };
    if (state.running.export) return { ok: false, busy: true };
    state.running.export = true;
    try {
      const result = await runExportCycle(pool, {
        identity: state.identity,
        config: state.config,
        folders: state.folders,
        peerPlan: state.peerPlan,
      });
      state.lastExportAt = new Date(now()).toISOString();
      state.lastError = null;
      if (isActive()) applyPeerState();
      log('INFO', `export cycle: ${result.packages} package(s) for ${result.peers} peer(s).`);
      await refreshStatus();
      return { ok: true, ...result };
    } catch (error) {
      const message = fileModule.sanitizeReason(error);
      state.lastError = message;
      if (isActive()) {
        state.status = 'DEGRADED';
        state.reason = message;
      }
      log('ERROR', `export failed: ${message}`);
      await refreshStatus();
      return { ok: false, reason: 'EXPORT_FAILED', error: message };
    } finally {
      state.running.export = false;
    }
  }

  async function scanInboxNow() {
    if (!isActive()) return { ok: false, reason: 'NOT_RUNNING' };
    if (state.running.import) return { ok: false, busy: true };
    state.running.import = true;
    try {
      const imported = await runImportCycle(pool, {
        identity: state.identity,
        config: state.config,
        folders: state.folders,
        tracker,
      });
      let acknowledgment = null;
      let ackError = null;
      if (state.config && state.config.autoAck === 'clean') {
        try {
          acknowledgment = await runAckPass(pool, {
            identity: state.identity,
            config: state.config,
            peerPlan: state.peerPlan,
            folders: state.folders,
          });
        } catch (error) {
          ackError = fileModule.sanitizeReason(error);
          log('ERROR', `acknowledgment pass failed: ${ackError}`);
        }
      }
      state.lastImportAt = new Date(now()).toISOString();
      state.lastError = null;
      if (isActive()) applyPeerState();
      log('INFO', `import cycle: ${imported.processed} processed, ${imported.errors} rejected, `
        + `${imported.transient} retried.`);
      await refreshStatus();
      return {
        ok: true,
        ...imported,
        acknowledgment,
        acknowledgmentError: ackError,
      };
    } catch (error) {
      const message = fileModule.sanitizeReason(error);
      state.lastError = message;
      if (isActive()) {
        state.status = 'DEGRADED';
        state.reason = message;
      }
      log('ERROR', `import failed: ${message}`);
      await refreshStatus();
      return { ok: false, reason: 'IMPORT_FAILED', error: message };
    } finally {
      state.running.import = false;
    }
  }

  async function getStatus() {
    return refreshStatus();
  }

  async function getConfig() {
    return transport.readTransportSettings(pool, { documentsPath });
  }

  async function saveConfig(input) {
    const validated = await transport.saveTransportSettings(pool, input, {
      documentsPath,
    });
    state.config = {
      ...(state.config || {}),
      ...validated,
      enabled: state.config ? state.config.enabled : false,
    };
    log('INFO', 'automatic transport configuration saved.');
    if (isActive()) await reload();
    return validated;
  }

  async function setEnabled(enabled) {
    if (typeof enabled !== 'boolean') throw new Error('enabled must be true or false.');
    await pool.execute(
      `INSERT INTO app_settings ("SettingKey","SettingValue") VALUES (?,?)
       ON CONFLICT ("SettingKey") DO UPDATE SET "SettingValue" = EXCLUDED."SettingValue"`,
      [configModule.SETTING_KEYS.enabled, enabled ? 'true' : 'false']
    );
    log('INFO', enabled
      ? 'automatic transport enabled by Admin.'
      : 'automatic transport disabled by Admin.');
    if (enabled) await start();
    else await stop();
    return getStatus();
  }

  function listPeers() {
    return {
      peers: safePeers(state.peerPlan),
      warnings: state.peerPlan ? [...state.peerPlan.warnings] : [],
    };
  }

  async function listRecent(limit) {
    return fileModule.readRecentLog(logPath, limit == null ? 50 : Number(limit));
  }

  return {
    start,
    stop,
    reload,
    getStatus,
    getConfig,
    saveConfig,
    setEnabled,
    runExportNow,
    scanInboxNow,
    listPeers,
    listRecent,
  };
}

module.exports = { createSyncTransportService };
