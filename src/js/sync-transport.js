// Peer resolution and status for the automatic folder transport.
//
// This module has no Electron dependency. The service owns timers and file
// movement; this module turns the key registry and branch table into a small,
// conservative peer plan:
//
//   - the local installation is never its own peer;
//   - a peer needs exactly one ACTIVE signing key and one ACTIVE encryption key;
//   - every key for a peer must agree on installation, branch, and device;
//   - the role comes from the branch: MO is OWNER, every other branch is BRANCH;
//   - a branch sends to the owner; the owner sends to each branch;
//   - duplicate or incomplete peers are reported and skipped, never guessed;
//   - private key material is never read from the registry.
//
// Nothing here turns synchronization on. Callers pass the validated config and
// the loaded installation identity.

const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const installation = require('./sync-installation');
const dbRegistry = require('./sync-key-registry-db');
const configModule = require('./sync-transport-config');
const outbound = require('./sync-outbound');
const exchange = require('./sync-exchange-service');
const envelope = require('./sync-envelope');
const fileModule = require('./sync-transport-files');

const SETTING_KEYS = configModule.SETTING_KEYS;

function settingsSelectKeys() {
  return [
    SETTING_KEYS.enabled,
    SETTING_KEYS.root,
    SETTING_KEYS.pollExportMs,
    SETTING_KEYS.pollImportMs,
    SETTING_KEYS.autoExport,
    SETTING_KEYS.autoImport,
    SETTING_KEYS.autoAck,
    'installation.id',
  ];
}

async function readTransportSettings(pool, options = {}) {
  const keys = settingsSelectKeys();
  const placeholders = keys.map(() => '?').join(',');
  const [rows] = await pool.execute(
    `SELECT "SettingKey", "SettingValue"
       FROM app_settings
      WHERE "SettingKey" IN (${placeholders})
      ORDER BY "SettingKey"`,
    keys
  );
  const map = {};
  for (const row of rows) {
    map[row.SettingKey] = row.SettingValue;
  }
  return {
    ...configModule.parseTransportSettings(map, options),
    installationId: map['installation.id'] || null,
  };
}

async function saveTransportSettings(pool, input, options = {}) {
  const validated = configModule.validateConfigInput(input, options);
  for (const [key, value] of configModule.settingsRowsForConfig(validated)) {
    await pool.execute(
      `INSERT INTO app_settings ("SettingKey","SettingValue") VALUES (?,?)
       ON CONFLICT ("SettingKey") DO UPDATE SET "SettingValue" = EXCLUDED."SettingValue"`,
      [key, value]
    );
  }
  return validated;
}

async function loadPeerPlan(pool, identity) {
  const description = installation.describeInstallation(identity);
  const [ownerRows] = await pool.execute(
    'SELECT "Id" FROM branches WHERE "Code" = ? ORDER BY "Id" ASC LIMIT 1',
    ['MO']
  );
  if (ownerRows.length === 0) {
    throw new Error('The Main Office branch (MO) was not found.');
  }
  const ownerBranchId = Number(ownerRows[0].Id);
  const [branchRows] = await pool.execute('SELECT "Id", "Code" FROM branches ORDER BY "Id"');
  const branchCodes = new Map(
    branchRows.map((row) => [Number(row.Id), String(row.Code).trim().toUpperCase()])
  );

  const entries = await dbRegistry.loadRegistry(pool, { status: 'ACTIVE' });
  const groups = new Map();
  for (const entry of entries) {
    if (String(entry.installationId) === String(description.installationId)) continue;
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
    const branchIds = new Set(group.map((entry) => Number(entry.branchId)));
    const devices = new Set(group.map((entry) => String(entry.deviceId)));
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
      deviceId: String(group[0].deviceId),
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
      const code = branchCodes.get(branchId) || String(branchId);
      warnings.push(
        `${description.role === 'OWNER' ? 'AMBIGUOUS_PEER' : 'AMBIGUOUS_OWNER_PEER'}:${code}`
      );
      continue;
    }
    peers.push(group[0]);
  }
  peers.sort((a, b) => a.branchId - b.branchId);

  return { ownerBranchId, peers, warnings };
}

function recipientsFor(identity, peerPlan) {
  const description = installation.describeInstallation(identity);
  const wantedRole = description.role === 'OWNER' ? 'BRANCH' : 'OWNER';
  const peers = peerPlan && Array.isArray(peerPlan.peers) ? peerPlan.peers : [];
  return peers.filter((peer) => (
    peer.role === wantedRole
    && String(peer.installationId) !== String(description.installationId)
  ));
}

// The registry-backed peer carries display fields; the outbound package only
// accepts the documented recipient shape.
function recipientFromPeer(peer) {
  return {
    installationId: peer.installationId,
    branchId: peer.branchId,
    deviceId: peer.deviceId,
    role: peer.role,
    encryptionKeyId: peer.encryptionKeyId,
    entries: peer.entries.map((entry) => ({
      keyId: entry.keyId,
      purpose: entry.purpose,
      algorithm: entry.algorithm,
      publicKey: entry.publicKey,
    })),
  };
}

async function countPendingAcks(pool) {
  const [rows] = await pool.execute(
    `SELECT COUNT(*) AS cnt
       FROM sync_packages p
      WHERE p.direction = 'INBOUND'
        AND (
          (p.status = 'IMPORTED'
            AND EXISTS (
              SELECT 1 FROM sync_inbox i WHERE i.package_id = p.package_id
            )
            AND NOT EXISTS (
              SELECT 1 FROM sync_inbox i
               WHERE i.package_id = p.package_id AND i.status <> 'APPLIED'
            )
            AND NOT EXISTS (
              SELECT 1 FROM sync_acknowledgments a WHERE a.package_id = p.package_id
            ))
          OR (p.status = 'ACKED' AND p.ack_event_id IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM sync_packages o
               WHERE o.direction = 'OUTBOUND' AND o.ack_event_id = p.ack_event_id
            ))
        )`
  );
  return Number(rows[0] ? rows[0].cnt : 0);
}

// Owner-local events (no single branch route) cannot be delivered by the
// folder transport: there is one outbox per branch recipient and no owner
// peer. Count them so the Admin can see why they stay PENDING.
async function countUnroutablePending(pool, identity, peerPlan) {
  const description = installation.describeInstallation(identity);
  if (description.role !== 'OWNER') return 0;
  const peerBranches = new Set(
    (peerPlan && Array.isArray(peerPlan.peers) ? peerPlan.peers : [])
      .map((peer) => Number(peer.branchId))
  );
  const [rows] = await pool.execute(
    `SELECT id, entity_type, entity_sync_uuid, payload
       FROM sync_outbox
      WHERE status = 'PENDING'
      ORDER BY id
      LIMIT 1001`
  );
  if (rows.length === 0) return 0;
  const conn = await pool.getConnection();
  let unroutable = 0;
  try {
    const cache = {};
    for (const row of rows) {
      const route = await outbound.resolveEventRoute(conn, row, cache);
      if (!route.complete || route.branchId == null
          || !peerBranches.has(Number(route.branchId))) {
        unroutable++;
      }
    }
  } finally {
    conn.release();
  }
  return unroutable;
}

function publicConfig(config) {
  if (!config) return null;
  return {
    enabled: config.enabled === true,
    root: config.root,
    pollExportMs: config.pollExportMs,
    pollImportMs: config.pollImportMs,
    autoExport: config.autoExport === true,
    autoImport: config.autoImport === true,
    autoAck: config.autoAck,
  };
}

function safePeer(peer) {
  return {
    installationId: peer.installationId,
    branchId: peer.branchId,
    branchCode: peer.branchCode,
    deviceId: peer.deviceId,
    role: peer.role,
    signingKeyId: peer.signingKeyId,
    encryptionKeyId: peer.encryptionKeyId,
  };
}

async function buildStatus(pool, options = {}) {
  const { identity, config, peerPlan, folders, state } = options;
  const status = state || {};
  let counts = { outbox: {}, packages: {}, openConflicts: 0 };
  let pendingAcks = 0;
  let unroutablePending = 0;
  try {
    counts = await exchange.getStatusSummary(pool);
    pendingAcks = await countPendingAcks(pool);
    if (identity) {
      unroutablePending = await countUnroutablePending(pool, identity, peerPlan);
    }
  } catch (_) {
    // Status must stay readable while the schema or connection is starting.
  }
  return {
    state: status.status || 'DISABLED',
    reason: status.reason || null,
    startedAt: status.startedAt || null,
    lastExportAt: status.lastExportAt || null,
    lastImportAt: status.lastImportAt || null,
    lastError: status.lastError || null,
    installation: identity ? installation.describeInstallation(identity) : null,
    config: publicConfig(config),
    folders: folders ? { ...folders } : null,
    peers: peerPlan ? peerPlan.peers.map(safePeer) : [],
    warnings: peerPlan ? [...peerPlan.warnings] : [],
    outbox: counts.outbox,
    packages: counts.packages,
    conflicts: counts.openConflicts,
    pendingAcks,
    unroutablePending,
  };
}

function createOutboxWriter(folders) {
  return async ({ packageId, fileName, envelope: buffer }) => {
    const tempPath = path.join(folders.tmp, `${packageId}.ghsync.part`);
    await fileModule.writeFileDurable(tempPath, buffer);
    const target = path.join(folders.outbox, fileName);
    return {
      filePath: target,
      commit: async () => {
        await fileModule.renameWithRetry(tempPath, target);
      },
    };
  };
}

function isCleanApply(result) {
  return result != null
    && Number(result.applied) > 0
    && Number(result.conflicts) === 0
    && Number(result.rejected) === 0
    && Number(result.remaining) === 0;
}

async function processInboundFile(pool, options = {}) {
  const { identity, config, folders, filePath } = options;
  const fileName = path.basename(filePath);
  let buffer;
  try {
    buffer = await fsp.readFile(filePath);
  } catch (error) {
    return {
      ok: false,
      permanent: false,
      reason: 'READ_FAILED',
      message: fileModule.sanitizeReason(error),
    };
  }

  let unwrapped;
  try {
    unwrapped = envelope.unwrapInnerPackage(buffer, {
      recipientPrivateKey: identity.keys.encryption.privateKey,
    });
  } catch (error) {
    return {
      ok: false,
      permanent: true,
      reason: 'ENVELOPE_INVALID',
      message: fileModule.sanitizeReason(error),
    };
  }

  const digest = crypto.createHash('sha256').update(buffer).digest('hex');
  const [existing] = await pool.execute(
    'SELECT package_id, file_sha256 FROM sync_packages WHERE package_id = ?',
    [unwrapped.manifest.packageId]
  );
  if (existing.length > 0 && existing[0].file_sha256 != null
      && String(existing[0].file_sha256).toLowerCase() !== digest) {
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
  if (!imported.ok) return imported;

  let acknowledgment = null;
  let acknowledgmentError = null;
  if (imported.result && config && config.autoAck === 'clean' && isCleanApply(imported.result)) {
    try {
      const peerPlan = await loadPeerPlan(pool, identity);
      const sourceInstallationId = imported.summary.sourceInstallationId;
      const peer = peerPlan.peers.find((item) => (
        String(item.installationId) === String(sourceInstallationId)
      ));
      if (!peer) {
        acknowledgmentError = 'PEER_NOT_FOUND';
      } else {
        acknowledgment = await exchange.sendAcknowledgment(pool, {
          packageId: imported.summary.packageId,
          identity,
          recipient: recipientFromPeer(peer),
          writeEnvelope: createOutboxWriter(folders),
        });
      }
    } catch (error) {
      acknowledgmentError = fileModule.sanitizeReason(error);
    }
  }

  return {
    ok: true,
    permanent: false,
    packageId: imported.summary.packageId,
    packageType: imported.summary.packageType,
    sourceInstallationId: imported.summary.sourceInstallationId,
    counts: imported.result || imported.acknowledgment || null,
    acknowledgment,
    acknowledgmentError,
    staged: imported.staged,
  };
}

async function runImportCycle(pool, options = {}) {
  const { identity, config, folders, tracker, limit } = options;
  await fileModule.ensureFolders(folders, { allowCreateRoot: false });
  const scanned = await fileModule.listInboxFiles(folders.inbox);
  const stable = tracker.observe(scanned);
  const max = limit == null ? 20 : Number(limit);
  const results = [];
  let processed = 0;
  let errors = 0;
  let transient = 0;
  for (const file of stable.slice(0, max)) {
    let result;
    try {
      result = await processInboundFile(pool, {
        identity,
        config,
        folders,
        filePath: file.path,
      });
    } catch (error) {
      result = {
        ok: false,
        permanent: false,
        reason: 'IMPORT_FAILED',
        message: fileModule.sanitizeReason(error),
      };
    }
    if (result.ok) {
      await fileModule.moveToProcessed(folders, file.path);
      processed++;
    } else if (result.permanent) {
      await fileModule.moveToError(
        folders,
        file.path,
        `${result.reason}: ${result.message || ''}`
      );
      errors++;
    } else {
      transient++;
    }
    results.push({ name: file.name, ...result });
  }
  return {
    scanned: scanned.length,
    stable: stable.length,
    processed,
    errors,
    transient,
    results,
  };
}

const ACKABLE_WHERE = `
  p.direction = 'INBOUND'
  AND (
    (p.status = 'IMPORTED'
      AND EXISTS (
        SELECT 1 FROM sync_inbox i WHERE i.package_id = p.package_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM sync_inbox i
         WHERE i.package_id = p.package_id AND i.status <> 'APPLIED'
      )
      AND NOT EXISTS (
        SELECT 1 FROM sync_acknowledgments a WHERE a.package_id = p.package_id
      ))
    OR (p.status = 'ACKED' AND p.ack_event_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM sync_packages o
         WHERE o.direction = 'OUTBOUND' AND o.ack_event_id = p.ack_event_id
      ))
  )`;

async function runAckPass(pool, options = {}) {
  const { identity, config, peerPlan, folders, limit } = options;
  if (config && config.autoAck !== 'clean') {
    return { candidates: 0, sent: 0, skipped: 0, failed: 0, disabled: true, results: [] };
  }
  const max = limit == null ? 20 : Number(limit);
  const [rows] = await pool.execute(
    `SELECT p.package_id, p.from_installation_id, p.status
       FROM sync_packages p
      WHERE ${ACKABLE_WHERE}
      ORDER BY p.created_at, p.package_id
      LIMIT ?`,
    [max]
  );
  const results = [];
  let sent = 0;
  let skipped = 0;
  let failed = 0;
  for (const row of rows) {
    const sourceInstallationId = row.from_installation_id == null
      ? null
      : String(row.from_installation_id).toLowerCase();
    const peer = (peerPlan && peerPlan.peers ? peerPlan.peers : []).find((item) => (
      String(item.installationId) === sourceInstallationId
    ));
    if (!peer) {
      skipped++;
      results.push({ packageId: row.package_id, reason: 'PEER_NOT_FOUND' });
      continue;
    }
    try {
      const acknowledgment = await exchange.sendAcknowledgment(pool, {
        packageId: row.package_id,
        identity,
        recipient: recipientFromPeer(peer),
        writeEnvelope: createOutboxWriter(folders),
      });
      sent++;
      results.push({ packageId: row.package_id, acknowledgment });
    } catch (error) {
      failed++;
      results.push({
        packageId: row.package_id,
        reason: 'ACK_FAILED',
        message: fileModule.sanitizeReason(error),
      });
    }
  }
  return { candidates: rows.length, sent, skipped, failed, results };
}

async function runExportCycle(pool, options = {}) {
  const { identity, config, folders, peerPlan, limit } = options;
  const recipients = recipientsFor(identity, peerPlan);
  const results = [];
  for (const peer of recipients) {
    const result = await exchange.exportPackage(pool, {
      identity,
      recipient: recipientFromPeer(peer),
      limit,
      writeEnvelope: createOutboxWriter(folders),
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

async function recoverCreatedPackages(pool, options = {}) {
  const { folders } = options;
  const [rows] = await pool.execute(
    `SELECT package_id, file_name
       FROM sync_packages
      WHERE direction = 'OUTBOUND' AND status = 'CREATED'
      ORDER BY created_at, package_id`
  );
  const recovered = [];
  for (const row of rows) {
    const packageId = String(row.package_id).toLowerCase();
    const shortId = packageId.slice(0, 8);
    const candidates = [];
    if (row.file_name) candidates.push(path.join(folders.outbox, row.file_name));
    const partPath = path.join(folders.tmp, `${packageId}.ghsync.part`);
    const partExists = fs.existsSync(partPath);
    if (partExists) {
      let target = candidates[0];
      if (!target) {
        let entries = [];
        try {
          entries = await fsp.readdir(folders.outbox, { withFileTypes: true });
        } catch (_) { /* outbox may not exist yet */ }
        const match = entries.find((entry) => (
          entry.isFile() && entry.name.endsWith(`-${shortId}.ghsync`)
        ));
        target = match
          ? path.join(folders.outbox, match.name)
          : path.join(folders.outbox, `${packageId}.ghsync`);
      }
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
    recovered.push({
      packageId,
      status: sent.status,
      fileName: path.basename(filePath),
    });
  }
  return recovered;
}

module.exports = {
  readTransportSettings,
  saveTransportSettings,
  loadPeerPlan,
  recipientsFor,
  countPendingAcks,
  countUnroutablePending,
  buildStatus,
  processInboundFile,
  runImportCycle,
  runAckPass,
  runExportCycle,
  recoverCreatedPackages,
};
