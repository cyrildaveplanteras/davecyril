// Shared package operations for the manual CLI and the automatic transport.
// This module has no Electron dependency. Callers supply the loaded identity,
// recipients, file buffers, and write callbacks.
//
// The outbound envelope is written by a caller-supplied callback inside the
// outbound transaction. The callback may return a `commit` function; it runs
// after the transaction commits and before the package is marked SENT. The
// automatic transport uses that hook to write a temp file first and atomically
// rename it into the outbox.

const crypto = require('crypto');
const path = require('path');

const envelope = require('./sync-envelope');
const outbound = require('./sync-outbound');
const { planImport } = require('./sync-import');
const staging = require('./sync-staging');
const { applyPackage } = require('./sync-applier');
const acknowledgment = require('./sync-acknowledgment');
const ackImport = require('./sync-ack-import');
const dbRegistry = require('./sync-key-registry-db');
const installation = require('./sync-installation');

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

function manifestTime(payload) {
  const created = payload && payload.manifest && payload.manifest.createdAtUtc;
  if (created == null) return new Date();
  const date = new Date(created);
  return Number.isNaN(date.getTime()) ? new Date() : date;
}

async function exportPackage(pool, options = {}) {
  const { identity, recipient, writeEnvelope, limit, now } = options;
  if (identity == null) throw new Error('identity is required.');
  if (recipient == null) throw new Error('recipient is required.');
  if (typeof writeEnvelope !== 'function') throw new Error('writeEnvelope is required.');
  const description = installation.describeInstallation(identity);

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
        now: manifestTime(payload),
      });
      const result = await writeEnvelope({ ...payload, fileName });
      written = { fileName, ...(result || {}) };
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
  if (identity == null) throw new Error('identity is required.');
  if (recipient == null) throw new Error('recipient is required.');
  if (typeof writeEnvelope !== 'function') throw new Error('writeEnvelope is required.');
  const description = installation.describeInstallation(identity);
  const ack = await acknowledgment.acknowledgePackage(pool, {
    packageId,
    receivingInstallationId: description.installationId,
    receivingBranchId: description.branchId,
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
      ackStatus: ack.status,
      counts: ack.counts,
      fileSha256: null,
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
        now: manifestTime(payload),
      });
      const result = await writeEnvelope({ ...payload, fileName });
      written = { fileName, ...(result || {}) };
    },
  });
  if (written == null) {
    throw new Error('The acknowledgment package was created without an envelope.');
  }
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
    ackStatus: ack.status,
    counts: ack.counts,
    fileSha256: sent.fileSha256,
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
  if (identity == null) throw new Error('identity is required.');
  const description = installation.describeInstallation(identity);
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
    fileName: fileName == null ? null : path.basename(fileName),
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
    file: {
      fileName: summary.fileName || 'package.ghsync',
      fileSha256: summary.fileSha256,
    },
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
