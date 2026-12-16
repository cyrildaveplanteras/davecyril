// ===== SETTINGS > SYNCHRONIZATION =====
// Admin-only renderer for the automatic folder transport. All privileged work
// stays in the main process: this module only calls window.api.syncTransport
// and never touches ipcRenderer, the database, or the master sync setting
// directly. The service stays disabled in production until the crypto review
// and pilot gates clear.

let syncSettingsUnsubscribe = null;
let syncRefreshTimer = null;
let syncControlsEnabled = null;

const SYNC_STATE_LABELS = {
  DISABLED: { label: 'Disabled', badge: 'badge-inactive' },
  STARTING: { label: 'Starting', badge: 'badge-info' },
  RUNNING: { label: 'Running', badge: 'badge-success' },
  DEGRADED: { label: 'Degraded', badge: 'badge-warning' },
  BLOCKED: { label: 'Blocked', badge: 'badge-inactive' },
  STOPPING: { label: 'Stopping', badge: 'badge-info' },
};

function syncStateLabel(state) {
  return SYNC_STATE_LABELS[state] || { label: String(state || 'Unknown'), badge: 'badge-inactive' };
}

function formatSyncTime(value) {
  if (!value) return 'Never';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString();
}

function renderSyncSettingsTab() {
  stopSyncSettingsRefresh();
  const container = document.getElementById('syncTabContent');
  if (!container) return;
  syncControlsEnabled = null;

  container.innerHTML = `
    <div class="card" style="padding:18px;border:1px solid var(--border);margin-bottom:16px">
      <div style="display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:center">
        <div>
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px">
            <h4 style="margin:0;font-size:16px">Automatic Folder Transport</h4>
            <span id="syncStateBadge" class="badge badge-inactive">Loading</span>
          </div>
          <div id="syncStateLine" style="font-size:13px;color:var(--text-light)">Loading transport status...</div>
        </div>
        <div id="syncEnableControls"></div>
      </div>
      <div id="syncReason" style="display:none;margin-top:10px;padding:8px 10px;border-radius:6px;background:var(--bg-main);font-size:13px"></div>
      <div id="syncStatusDetails" class="form-grid" style="margin-top:16px"></div>
      <div id="syncWarnings" style="display:none;margin-top:10px;font-size:13px;color:var(--danger-text)"></div>
    </div>

    <div class="card" style="padding:18px;border:1px solid var(--border);margin-bottom:16px">
      <h4 style="margin:0 0 12px;font-size:15px">Folders and Schedule</h4>
      <div style="margin-bottom:12px;padding:10px 12px;border-radius:6px;background:var(--bg-main);font-size:13px;color:var(--text-secondary)">
        Real member and financial data remain gated until the cryptographic review and Katipunan pilot are signed off.
      </div>
      <div class="form-grid">
        <div class="form-group"><label>Shared folder root</label>
          <div style="display:flex;gap:8px">
            <input type="text" id="syncRoot" style="flex:1" autocomplete="off">
            <button class="btn btn-secondary btn-sm" onclick="pickSyncFolder()">Browse</button>
          </div>
        </div>
        <div class="form-group"><label>Export interval (seconds)</label>
          <input type="number" id="syncPollExport" min="5" max="300" step="1"></div>
        <div class="form-group"><label>Import interval (seconds)</label>
          <input type="number" id="syncPollImport" min="5" max="300" step="1"></div>
      </div>
      <label style="display:flex;align-items:center;gap:8px;font-size:14px;margin:8px 0"><input type="checkbox" id="syncAutoExport"> Package eligible events automatically</label>
      <label style="display:flex;align-items:center;gap:8px;font-size:14px;margin:8px 0"><input type="checkbox" id="syncAutoImport"> Import valid inbound packages automatically</label>
      <label style="display:flex;align-items:center;gap:8px;font-size:14px;margin:8px 0"><input type="checkbox" id="syncAutoAck"> Return acknowledgments for clean imports only</label>
      <div style="margin-top:12px"><button class="btn btn-primary" id="syncSaveBtn" onclick="saveSyncTransportConfig()">Save Configuration</button></div>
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
      <div id="syncRecent" style="margin-top:12px;max-height:220px;overflow:auto;background:var(--bg-main);padding:10px;border-radius:6px;font-family:monospace;font-size:12px;line-height:1.6;white-space:pre-wrap">No transport activity yet.</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px">
        <button class="btn btn-secondary btn-sm" id="syncExportBtn" onclick="runSyncExportNow()">Run export now</button>
        <button class="btn btn-secondary btn-sm" id="syncScanBtn" onclick="scanSyncInboxNow()">Scan inbox now</button>
        <button class="btn btn-secondary btn-sm" onclick="openSyncFolder('outbox')">Open outbox</button>
        <button class="btn btn-secondary btn-sm" onclick="openSyncFolder('inbox')">Open inbox</button>
        <button class="btn btn-secondary btn-sm" onclick="openSyncFolder('error')">Open error folder</button>
      </div>
    </div>`;

  startSyncSettingsRefresh();
  loadSyncTransportConfig();
  refreshSyncTransportStatus();
}

function startSyncSettingsRefresh() {
  if (!document.getElementById('syncTabContent')) return;
  if (!syncSettingsUnsubscribe && window.api && window.api.syncTransport
      && typeof window.api.syncTransport.onStatusChanged === 'function') {
    syncSettingsUnsubscribe = window.api.syncTransport.onStatusChanged((status) => {
      applySyncTransportStatus(status);
    });
  }
  if (syncRefreshTimer == null) {
    syncRefreshTimer = setInterval(refreshSyncTransportStatus, 10000);
  }
}

function stopSyncSettingsRefresh() {
  if (syncRefreshTimer != null) {
    clearInterval(syncRefreshTimer);
    syncRefreshTimer = null;
  }
  if (typeof syncSettingsUnsubscribe === 'function') {
    try { syncSettingsUnsubscribe(); } catch (_) { /* window closing */ }
  }
  syncSettingsUnsubscribe = null;
}

function renderSyncEnableControls(enabled) {
  const controls = document.getElementById('syncEnableControls');
  if (!controls) return;
  if (syncControlsEnabled === enabled) return;
  syncControlsEnabled = enabled;
  if (enabled) {
    controls.innerHTML = `
      <button class="btn btn-danger btn-sm" id="syncDisableBtn" onclick="disableSyncTransport()">Disable Transport</button>`;
    return;
  }
  controls.innerHTML = `
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
      <input type="text" id="syncEnableConfirm" placeholder="Type ENABLE" autocomplete="off"
        style="width:140px" oninput="onSyncEnableInput()">
      <button class="btn btn-primary btn-sm" id="syncEnableBtn" onclick="enableSyncTransport()" disabled>Enable Transport</button>
    </div>`;
}

function onSyncEnableInput() {
  const input = document.getElementById('syncEnableConfirm');
  const button = document.getElementById('syncEnableBtn');
  if (button) button.disabled = !(input && input.value === 'ENABLE');
}

function applySyncTransportStatus(status) {
  if (!status) return;
  const info = syncStateLabel(status.state);
  const badge = document.getElementById('syncStateBadge');
  if (badge) {
    badge.className = `badge ${info.badge}`;
    badge.textContent = info.label;
  }
  const line = document.getElementById('syncStateLine');
  if (line) {
    const profile = status.installation
      ? `${status.installation.role} / ${status.installation.branchCode} / ${status.installation.deviceId}`
      : 'No installation profile';
    line.textContent = profile;
  }
  const reason = document.getElementById('syncReason');
  if (reason) {
    reason.textContent = status.reason ? String(status.reason) : '';
    reason.style.display = status.reason ? '' : 'none';
  }

  const details = document.getElementById('syncStatusDetails');
  if (details) {
    const rows = [];
    rows.push(`<div class="form-group"><label>Started</label><div>${escapeHtml(formatSyncTime(status.startedAt))}</div></div>`);
    rows.push(`<div class="form-group"><label>Last export</label><div>${escapeHtml(formatSyncTime(status.lastExportAt))}</div></div>`);
    rows.push(`<div class="form-group"><label>Last import</label><div>${escapeHtml(formatSyncTime(status.lastImportAt))}</div></div>`);
    rows.push(`<div class="form-group"><label>Last error</label><div>${escapeHtml(status.lastError || 'None')}</div></div>`);
    rows.push(`<div class="form-group"><label>Root folder</label><div style="word-break:break-all">${escapeHtml(status.folders ? status.folders.root : 'Not available')}</div></div>`);
    details.innerHTML = rows.join('');
  }

  renderSyncEnableControls(status.config ? status.config.enabled === true : false);
  renderSyncWarnings(status.warnings || []);
  renderSyncCounts(status);
}

function renderSyncWarnings(warnings) {
  const element = document.getElementById('syncWarnings');
  if (!element) return;
  element.textContent = warnings.length > 0
    ? `Peer warnings: ${warnings.join(', ')}`
    : '';
  element.style.display = warnings.length > 0 ? '' : 'none';
}

function renderSyncCounts(status) {
  const container = document.getElementById('syncCounts');
  if (!container) return;
  const chips = (map) => {
    const entries = Object.entries(map || {});
    if (entries.length === 0) {
      return '<span style="font-size:13px;color:var(--text-light)">None</span>';
    }
    return entries.map(([key, value]) => (
      `<span class="badge badge-info" style="margin:2px 4px 2px 0">${escapeHtml(key)}: ${escapeHtml(String(value))}</span>`
    )).join('');
  };
  container.innerHTML = `
    <div class="form-group"><label>Outbox</label><div>${chips(status.outbox)}</div></div>
    <div class="form-group"><label>Packages</label><div>${chips(status.packages)}</div></div>
    <div class="form-group"><label>Open conflicts</label><div>${escapeHtml(String(status.conflicts || 0))}</div></div>
    <div class="form-group"><label>Pending acknowledgments</label><div>${escapeHtml(String(status.pendingAcks || 0))}</div></div>
    <div class="form-group"><label>Unroutable pending events</label><div>${escapeHtml(String(status.unroutablePending || 0))}</div></div>`;
}

function applySyncPeers(peers, warnings) {
  const body = document.getElementById('syncPeersBody');
  if (!body) return;
  const list = Array.isArray(peers) ? peers : [];
  if (list.length === 0) {
    body.innerHTML = '<tr><td colspan="6" style="text-align:center;color:var(--text-light)">No peers registered yet.</td></tr>';
  } else {
    body.innerHTML = list.map((peer) => `<tr>
      <td>${escapeHtml(peer.branchCode || '')}</td>
      <td>${escapeHtml(peer.role || '')}</td>
      <td>${escapeHtml(peer.deviceId || '')}</td>
      <td style="font-family:monospace;font-size:11px">${escapeHtml(peer.signingKeyId || '')}</td>
      <td style="font-family:monospace;font-size:11px">${escapeHtml(peer.encryptionKeyId || '')}</td>
      <td><span class="badge badge-success">Ready</span></td>
    </tr>`).join('');
  }
  renderSyncWarnings(Array.isArray(warnings) ? warnings : []);
}

function applySyncRecent(lines) {
  const element = document.getElementById('syncRecent');
  if (!element) return;
  if (!Array.isArray(lines) || lines.length === 0) {
    element.textContent = 'No transport activity yet.';
    return;
  }
  element.textContent = lines.join('\n');
  element.scrollTop = element.scrollHeight;
}

function syncStatusError(message) {
  const line = document.getElementById('syncStateLine');
  if (line) line.textContent = String(message || 'Unable to read transport status.');
  const badge = document.getElementById('syncStateBadge');
  if (badge) {
    badge.className = 'badge badge-inactive';
    badge.textContent = 'Unavailable';
  }
}

async function refreshSyncTransportStatus() {
  if (!document.getElementById('syncStateLine')) return;
  try {
    const [statusResult, peersResult, recentResult] = await Promise.all([
      window.api.syncTransport.status(),
      window.api.syncTransport.listPeers(),
      window.api.syncTransport.listRecent(50),
    ]);
    if (!statusResult || statusResult.success !== true) {
      syncStatusError(statusResult ? statusResult.error : 'Unable to read transport status.');
      return;
    }
    applySyncTransportStatus(statusResult.data);
    if (peersResult && peersResult.success === true) {
      applySyncPeers(peersResult.data.peers, peersResult.data.warnings);
    }
    if (recentResult && recentResult.success === true) {
      applySyncRecent(recentResult.data);
    }
  } catch (error) {
    syncStatusError(error && error.message ? error.message : String(error));
  }
}

async function loadSyncTransportConfig() {
  try {
    const result = await window.api.syncTransport.getConfig();
    if (!result || result.success !== true) {
      showToast(result ? result.error : 'Could not load the synchronization configuration.', 'error');
      return;
    }
    const config = result.data || {};
    const root = document.getElementById('syncRoot');
    if (root) root.value = config.root || '';
    const exportInput = document.getElementById('syncPollExport');
    if (exportInput) exportInput.value = String(Math.round(Number(config.pollExportMs || 30000) / 1000));
    const importInput = document.getElementById('syncPollImport');
    if (importInput) importInput.value = String(Math.round(Number(config.pollImportMs || 10000) / 1000));
    const autoExport = document.getElementById('syncAutoExport');
    if (autoExport) autoExport.checked = config.autoExport === true;
    const autoImport = document.getElementById('syncAutoImport');
    if (autoImport) autoImport.checked = config.autoImport === true;
    const autoAck = document.getElementById('syncAutoAck');
    if (autoAck) autoAck.checked = config.autoAck === 'clean';
  } catch (error) {
    showToast(error && error.message ? error.message : String(error), 'error');
  }
}

function readSyncInterval(inputId, label) {
  const input = document.getElementById(inputId);
  const seconds = Number(input ? input.value : NaN);
  if (!Number.isInteger(seconds) || seconds < 5 || seconds > 300) {
    throw new Error(`${label} must be a whole number between 5 and 300 seconds.`);
  }
  return seconds * 1000;
}

async function saveSyncTransportConfig() {
  const button = document.getElementById('syncSaveBtn');
  try {
    const root = String((document.getElementById('syncRoot') || {}).value || '').trim();
    if (!root) throw new Error('The synchronization folder is required.');
    const config = {
      root,
      pollExportMs: readSyncInterval('syncPollExport', 'Export interval'),
      pollImportMs: readSyncInterval('syncPollImport', 'Import interval'),
      autoExport: !!(document.getElementById('syncAutoExport') || {}).checked,
      autoImport: !!(document.getElementById('syncAutoImport') || {}).checked,
      autoAck: (document.getElementById('syncAutoAck') || {}).checked ? 'clean' : 'off',
    };
    if (button) button.disabled = true;
    const result = await window.api.syncTransport.saveConfig(config);
    if (!result || result.success !== true) {
      throw new Error(result ? result.error : 'Could not save the synchronization configuration.');
    }
    showToast('Synchronization configuration saved.', 'success');
    await loadSyncTransportConfig();
    await refreshSyncTransportStatus();
  } catch (error) {
    showToast(error && error.message ? error.message : String(error), 'error');
  } finally {
    if (button) button.disabled = false;
  }
}

async function enableSyncTransport() {
  const input = document.getElementById('syncEnableConfirm');
  if (!input || input.value !== 'ENABLE') {
    showToast('Type ENABLE exactly to enable automatic synchronization.', 'error');
    return;
  }
  const button = document.getElementById('syncEnableBtn');
  if (button) button.disabled = true;
  try {
    const result = await window.api.syncTransport.setEnabled(true, 'ENABLE');
    if (!result || result.success !== true) {
      throw new Error(result ? result.error : 'Could not enable automatic synchronization.');
    }
    if (input) input.value = '';
    syncControlsEnabled = null;
    if (result.data && (result.data.state === 'RUNNING' || result.data.state === 'DEGRADED')) {
      showToast('Automatic folder transport enabled.', 'success');
    } else {
      showToast(`Enabled, but transport is ${syncStateLabel(result.data ? result.data.state : '').label.toLowerCase()}: ${(result.data && result.data.reason) || 'check the status card.'}`, 'warning');
    }
    await refreshSyncTransportStatus();
  } catch (error) {
    showToast(error && error.message ? error.message : String(error), 'error');
    if (button) button.disabled = false;
  }
}

function disableSyncTransport() {
  showModal(
    'Disable Automatic Transport',
    '<p>Stop automatic folder transport on this installation? Pending outbox events stay queued and no files are deleted.</p>',
    `<button class="btn btn-secondary" onclick="closeModal()">Cancel</button>
     <button class="btn btn-danger" onclick="closeModal(); performDisableSyncTransport()">Disable</button>`
  );
}

async function performDisableSyncTransport() {
  try {
    const result = await window.api.syncTransport.setEnabled(false);
    if (!result || result.success !== true) {
      throw new Error(result ? result.error : 'Could not disable automatic synchronization.');
    }
    syncControlsEnabled = null;
    showToast('Automatic folder transport disabled.', 'success');
    await refreshSyncTransportStatus();
  } catch (error) {
    showToast(error && error.message ? error.message : String(error), 'error');
  }
}

async function runSyncExportNow() {
  const button = document.getElementById('syncExportBtn');
  if (button) button.disabled = true;
  try {
    const result = await window.api.syncTransport.runExport();
    if (!result || result.success !== true) {
      throw new Error(result ? result.error : 'Export failed.');
    }
    const data = result.data || {};
    if (data.busy) showToast('An export cycle is already running.', 'info');
    else if (data.ok) showToast(`Export finished: ${Number(data.packages) || 0} package(s) for ${Number(data.peers) || 0} peer(s).`, 'success');
    else if (data.reason === 'NOT_RUNNING') showToast('Enable automatic transport before running an export.', 'warning');
    else showToast(data.error || 'Export did not complete.', 'error');
    await refreshSyncTransportStatus();
  } catch (error) {
    showToast(error && error.message ? error.message : String(error), 'error');
  } finally {
    if (button) button.disabled = false;
  }
}

async function scanSyncInboxNow() {
  const button = document.getElementById('syncScanBtn');
  if (button) button.disabled = true;
  try {
    const result = await window.api.syncTransport.scanInbox();
    if (!result || result.success !== true) {
      throw new Error(result ? result.error : 'Inbox scan failed.');
    }
    const data = result.data || {};
    if (data.busy) showToast('An import cycle is already running.', 'info');
    else if (data.ok) showToast(`Inbox scan: ${Number(data.processed) || 0} imported, ${Number(data.errors) || 0} rejected, ${Number(data.transient) || 0} retrying.`, 'success');
    else if (data.reason === 'NOT_RUNNING') showToast('Enable automatic transport before scanning the inbox.', 'warning');
    else showToast(data.error || 'Inbox scan did not complete.', 'error');
    await refreshSyncTransportStatus();
  } catch (error) {
    showToast(error && error.message ? error.message : String(error), 'error');
  } finally {
    if (button) button.disabled = false;
  }
}

async function openSyncFolder(kind) {
  try {
    const result = await window.api.syncTransport.openFolder(kind);
    if (!result || result.success !== true) {
      throw new Error(result ? result.error : 'Could not open the folder.');
    }
  } catch (error) {
    showToast(error && error.message ? error.message : String(error), 'error');
  }
}

async function pickSyncFolder() {
  try {
    const result = await window.api.syncTransport.pickFolder();
    if (!result || result.success !== true) {
      throw new Error(result ? result.error : 'Could not choose a folder.');
    }
    if (result.data) {
      const root = document.getElementById('syncRoot');
      if (root) root.value = result.data;
    }
  } catch (error) {
    showToast(error && error.message ? error.message : String(error), 'error');
  }
}
