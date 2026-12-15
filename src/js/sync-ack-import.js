// Import a returned acknowledgment package for GoldenHope synchronization.
//
// The receiver of a business package creates an acknowledgment with
// acknowledgePackage(), packages it with createAcknowledgmentPackage(), and
// sends the signed .ghsync file back. This module applies that return package
// to the original sender's bookkeeping:
//
//   - the original OUTBOUND package must be recorded and already SENT;
//   - the acknowledgment must name the same original package and be produced
//     by the installation/branch the original package was sent to;
//   - the inbound acknowledgment package must already be staged;
//   - the original package becomes ACKED with the acknowledgment id;
//   - its packaged/sent outbox rows become ACKED;
//   - one summary row is stored in sync_acknowledgments;
//   - re-importing the same acknowledgment is idempotent, while a different
//     acknowledgment for an already acknowledged package is rejected.
//
// This module does not verify the envelope signature or sender trust. The
// caller must unwrap the envelope and run planImport() first, exactly as for a
// business package. It is not wired into main.js; sync.enabled stays false.

const { validateAcknowledgment } = require('./sync-package');
const { summarize } = require('./sync-acknowledgment');

const OPTION_KEYS = ['manifest', 'acknowledgment', 'receiver'];
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isPlainObject(value) {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertPlainObject(value, name) {
  if (!isPlainObject(value)) throw new Error(`${name} must be a plain object.`);
}

function assertAllowedKeys(value, allowed, name) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`${name} has unknown field: ${key}.`);
  }
}

function assertUuid(value, name) {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new Error(`${name} must be a UUID.`);
  }
  return value.toLowerCase();
}

function assertInteger(value, name, minimum) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < minimum) {
    throw new Error(`${name} must be an integer >= ${minimum}.`);
  }
  return number;
}

function normalizeReceiver(value) {
  assertPlainObject(value, 'receiver');
  assertAllowedKeys(value, ['installationId', 'branchId'], 'receiver');
  return {
    installationId: assertUuid(value.installationId, 'receiver.installationId'),
    branchId: assertInteger(value.branchId, 'receiver.branchId', 1),
  };
}

function normalizedOptionalUuid(value) {
  return value == null ? null : String(value).toLowerCase();
}

async function importAcknowledgment(pool, options = {}) {
  assertPlainObject(options, 'options');
  assertAllowedKeys(options, OPTION_KEYS, 'options');
  if (!pool || typeof pool.getConnection !== 'function') {
    throw new Error('pool is required.');
  }
  const { manifest } = options;
  assertPlainObject(manifest, 'manifest');
  if (manifest.packageType !== 'ACKNOWLEDGMENT') {
    throw new Error('manifest.packageType must be ACKNOWLEDGMENT.');
  }
  const acknowledgment = options.acknowledgment;
  validateAcknowledgment(acknowledgment);
  const receiver = normalizeReceiver(options.receiver);

  const acknowledgmentPackageId = assertUuid(manifest.packageId, 'manifest.packageId');
  const originalPackageId = assertUuid(
    manifest.originalPackageId,
    'manifest.originalPackageId'
  );
  const acknowledgmentId = assertUuid(
    acknowledgment.acknowledgmentId,
    'acknowledgment.acknowledgmentId'
  );
  if (acknowledgment.originalPackageId !== originalPackageId) {
    throw new Error('The acknowledgment does not name the package in its manifest.');
  }
  if (
    manifest.acknowledgment != null
    && assertUuid(
      manifest.acknowledgment.acknowledgmentId,
      'manifest.acknowledgment.acknowledgmentId'
    ) !== acknowledgmentId
  ) {
    throw new Error('The supplied acknowledgment is not the one carried by the package.');
  }
  const sourceInstallationId = assertUuid(
    manifest.sourceInstallationId,
    'manifest.sourceInstallationId'
  );
  const sourceBranchId = assertInteger(
    manifest.sourceBranchId,
    'manifest.sourceBranchId',
    1
  );
  if (Number(manifest.eventCount) !== 0) {
    throw new Error('An acknowledgment package cannot carry business events.');
  }
  if (String(acknowledgment.receivingInstallationId).toLowerCase() !== sourceInstallationId) {
    throw new Error('The acknowledgment was not produced by the package sender.');
  }
  if (Number(acknowledgment.receivingBranchId) !== sourceBranchId) {
    throw new Error('The acknowledgment was not produced by the package sender branch.');
  }
  const intended = manifest.intendedRecipient;
  assertPlainObject(intended, 'manifest.intendedRecipient');
  if (
    intended.installationId != null
    && String(intended.installationId).toLowerCase() !== receiver.installationId
  ) {
    throw new Error('The acknowledgment package is addressed to another installation.');
  }
  if (intended.branchId != null && Number(intended.branchId) !== receiver.branchId) {
    throw new Error('The acknowledgment package is addressed to another branch.');
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [ackPackageRows] = await conn.execute(
      `SELECT package_id, direction, status
         FROM sync_packages
        WHERE package_id = ?
        FOR UPDATE`,
      [acknowledgmentPackageId]
    );
    if (ackPackageRows.length === 0) {
      throw new Error(
        `Acknowledgment package ${acknowledgmentPackageId} is not staged; stage it before importing it.`
      );
    }
    const ackPackage = ackPackageRows[0];
    if (ackPackage.direction !== 'INBOUND') {
      throw new Error(`Package ${acknowledgmentPackageId} is not an inbound package.`);
    }
    if (!['RECEIVED', 'IMPORTED'].includes(ackPackage.status)) {
      throw new Error(
        `Acknowledgment package ${acknowledgmentPackageId} has status ${ackPackage.status}.`
      );
    }

    const [originalRows] = await conn.execute(
      `SELECT package_id, direction, from_installation_id, to_installation_id,
              to_branch_id, status, ack_event_id
         FROM sync_packages
        WHERE package_id = ?
        FOR UPDATE`,
      [originalPackageId]
    );
    if (originalRows.length === 0) {
      throw new Error(`Original package ${originalPackageId} is not recorded locally.`);
    }
    const original = originalRows[0];
    if (original.direction !== 'OUTBOUND') {
      throw new Error(`Package ${originalPackageId} is not an outbound package.`);
    }
    if (
      normalizedOptionalUuid(original.from_installation_id) !== receiver.installationId
    ) {
      throw new Error('The original package was sent by another installation.');
    }
    if (
      original.to_installation_id != null
      && normalizedOptionalUuid(original.to_installation_id) !== sourceInstallationId
    ) {
      throw new Error('The original package was addressed to another installation.');
    }
    if (
      original.to_branch_id != null
      && Number(original.to_branch_id) !== sourceBranchId
    ) {
      throw new Error('The original package was addressed to another branch.');
    }

    // Cross-check the acknowledged event ids against the events actually
    // recorded for the original package (outbox on the sending installation,
    // inbox if the package was inbound). Unknown, foreign, or missing ids fail
    // closed and leave the package unacknowledged.
    const [outboxRows] = await conn.execute(
      'SELECT event_id FROM sync_outbox WHERE package_id = ?',
      [originalPackageId]
    );
    const [inboxRows] = await conn.execute(
      'SELECT event_id FROM sync_inbox WHERE package_id = ?',
      [originalPackageId]
    );
    const packageEventIds = new Set(
      [...outboxRows, ...inboxRows].map((row) => String(row.event_id).toLowerCase())
    );
    if (packageEventIds.size === 0) {
      throw new Error(
        `Package ${originalPackageId} has no recorded events to acknowledge.`
      );
    }
    const acknowledgedEventIds = acknowledgment.results
      .map((result) => String(result.eventId).toLowerCase());
    const unknownEventIds = acknowledgedEventIds
      .filter((eventId) => !packageEventIds.has(eventId));
    if (unknownEventIds.length > 0) {
      throw new Error(
        `Acknowledgment references event ids that are not part of package `
        + `${originalPackageId}: ${unknownEventIds.join(', ')}.`
      );
    }
    const missingEventIds = [...packageEventIds]
      .filter((eventId) => !acknowledgedEventIds.includes(eventId));
    if (missingEventIds.length > 0) {
      throw new Error(
        `Acknowledgment omits event ids from package ${originalPackageId}: `
        + `${missingEventIds.join(', ')}.`
      );
    }
    const summary = summarize(acknowledgment.results);

    let alreadyImported = false;
    if (original.ack_event_id != null) {
      if (assertUuid(original.ack_event_id, 'package.ack_event_id') !== acknowledgmentId) {
        throw new Error(
          `Package ${originalPackageId} was already acknowledged by a different acknowledgment.`
        );
      }
      alreadyImported = true;
    } else {
      if (original.status !== 'SENT') {
        throw new Error(
          `Package ${originalPackageId} has status ${original.status}; mark it SENT before importing its acknowledgment.`
        );
      }
      await conn.execute(
        `UPDATE sync_packages
            SET status = 'ACKED', ack_event_id = ?, updated_at = CURRENT_TIMESTAMP
          WHERE package_id = ?`,
        [acknowledgmentId, originalPackageId]
      );
      await conn.execute(
        `UPDATE sync_outbox
            SET status = 'ACKED'
          WHERE package_id = ? AND status IN ('PACKAGED', 'SENT')`,
        [originalPackageId]
      );
      await conn.execute(
        `INSERT INTO sync_acknowledgments
           (ack_id, package_id, installation_id, status, received_count,
            applied_count, conflict_count, rejected_count, message)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT (ack_id) DO NOTHING`,
        [
          acknowledgmentId,
          originalPackageId,
          sourceInstallationId,
          summary.status,
          summary.counts.received,
          summary.counts.applied,
          summary.counts.conflicts,
          summary.counts.rejected,
          summary.counts.conflicts > 0 || summary.counts.rejected > 0
            ? 'Some events need review; see the acknowledgment result list.'
            : null,
        ]
      );
    }

    const [storedAckRows] = await conn.execute(
      `SELECT package_id, installation_id
         FROM sync_acknowledgments
        WHERE ack_id = ?`,
      [acknowledgmentId]
    );
    if (storedAckRows.length === 0) {
      throw new Error(`Acknowledgment ${acknowledgmentId} was not stored.`);
    }
    if (
      String(storedAckRows[0].package_id).toLowerCase() !== originalPackageId
      || normalizedOptionalUuid(storedAckRows[0].installation_id) !== sourceInstallationId
    ) {
      throw new Error('The stored acknowledgment belongs to another package or installation.');
    }

    if (ackPackage.status === 'RECEIVED') {
      await conn.execute(
        `UPDATE sync_packages
            SET status = 'IMPORTED', updated_at = CURRENT_TIMESTAMP
          WHERE package_id = ?`,
        [acknowledgmentPackageId]
      );
    }

    await conn.commit();
    return {
      ok: true,
      packageId: originalPackageId,
      acknowledgmentPackageId,
      acknowledgmentId,
      alreadyImported,
      status: summary.status,
      counts: summary.counts,
      results: acknowledgment.results,
    };
  } catch (error) {
    try { await conn.rollback(); } catch (_) { /* ignore */ }
    throw error;
  } finally {
    conn.release();
  }
}

module.exports = {
  importAcknowledgment,
};
