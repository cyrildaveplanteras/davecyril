// Pure package-import planning for GoldenHope synchronization.
//
// The importer must validate everything before touching business data:
// sender trust, package metadata, recipient scope, event provenance, and
// dependency order. planImport() does exactly that and returns a plan; it
// never writes to the database and never stages anything.
//
// Event dependencies may reference either:
//   - another event's eventId, or
//   - an entity's entityId (the event that last updates that entity in this
//     package is used as the dependency).
// Dependencies not produced by this package are returned as
// externalDependencies so the importer can verify them locally.
//
// This module is not wired into main.js. Import/staging is a later, gated
// phase; sync.enabled stays false.

const { evaluateSenderTrust } = require('./sync-key-registry');

const PACKAGE_TYPES = ['BRANCH_TO_OWNER', 'OWNER_TO_BRANCH', 'ACKNOWLEDGMENT', 'KEY_REGISTRY'];
const BUSINESS_PACKAGE_TYPES = ['BRANCH_TO_OWNER', 'OWNER_TO_BRANCH'];
const EXPECTED_TYPE_BY_ROLE = {
  OWNER: 'BRANCH_TO_OWNER',
  BRANCH: 'OWNER_TO_BRANCH',
};
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SEMVER_PATTERN = /^(\d+)\.(\d+)\.(\d+)$/;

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
}

function parseSemver(value, name) {
  if (typeof value !== 'string' || !SEMVER_PATTERN.test(value)) {
    throw new Error(`${name} must be a MAJOR.MINOR.PATCH version.`);
  }
  const match = SEMVER_PATTERN.exec(value);
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

function normalizeReceiver(receiver) {
  assertPlainObject(receiver, 'receiver');
  assertAllowedKeys(receiver, ['role', 'installationId', 'branchId'], 'receiver');

  let role = null;
  if (receiver.role != null) {
    role = String(receiver.role).trim().toUpperCase();
    if (!Object.keys(EXPECTED_TYPE_BY_ROLE).includes(role)) {
      throw new Error('receiver.role must be OWNER or BRANCH.');
    }
  }
  let installationId = null;
  if (receiver.installationId != null) {
    installationId = String(receiver.installationId).toLowerCase();
    assertUuid(installationId, 'receiver.installationId');
  }
  let branchId = null;
  if (receiver.branchId != null) {
    branchId = Number(receiver.branchId);
    if (!Number.isInteger(branchId) || branchId < 1) {
      throw new Error('receiver.branchId must be an integer >= 1.');
    }
  }
  if (installationId == null && branchId == null) {
    throw new Error('receiver must identify an installationId or branchId.');
  }
  return { role, installationId, branchId };
}

function assertEventShape(event, index) {
  assertPlainObject(event, `events[${index}]`);
  assertUuid(event.eventId, `events[${index}].eventId`);
  assertUuid(event.entityId, `events[${index}].entityId`);
  if (!Array.isArray(event.dependencies)) {
    throw new Error(`events[${index}].dependencies must be an array.`);
  }
  for (const dependency of event.dependencies) {
    assertUuid(dependency, `events[${index}].dependencies[]`);
  }
  parseSemver(event.schemaVersion, `events[${index}].schemaVersion`);
}

function planDependencyOrder(events) {
  const nodes = events.map((event, index) => ({
    event,
    index,
    deps: new Set(),
  }));
  const byEventId = new Map();
  const byEntityId = new Map();

  for (const node of nodes) {
    if (byEventId.has(node.event.eventId)) {
      throw new Error(`Duplicate event id in package: ${node.event.eventId}.`);
    }
    byEventId.set(node.event.eventId, node);
    if (!byEntityId.has(node.event.entityId)) byEntityId.set(node.event.entityId, []);
    byEntityId.get(node.event.entityId).push(node);
  }

  // Preserve package order for multiple events that touch the same entity.
  for (const chain of byEntityId.values()) {
    for (let i = 1; i < chain.length; i++) {
      chain[i].deps.add(chain[i - 1]);
    }
  }

  const externalDependencies = new Set();
  for (const node of nodes) {
    for (const dependency of node.event.dependencies) {
      if (dependency === node.event.eventId) {
        return { ok: false, reason: 'SELF_DEPENDENCY', eventId: node.event.eventId };
      }
      if (byEventId.has(dependency)) {
        node.deps.add(byEventId.get(dependency));
        continue;
      }
      if (byEntityId.has(dependency)) {
        const prior = byEntityId.get(dependency).filter((candidate) => candidate.index < node.index);
        if (prior.length > 0) {
          node.deps.add(prior[prior.length - 1]);
          continue;
        }
        const chain = byEntityId.get(dependency);
        if (chain.length > 0 && chain[chain.length - 1] !== node) {
          node.deps.add(chain[chain.length - 1]);
          continue;
        }
      }
      externalDependencies.add(dependency);
    }
  }

  const ordered = [];
  const satisfied = new Set();
  while (ordered.length < nodes.length) {
    let progress = false;
    for (const node of nodes) {
      if (satisfied.has(node)) continue;
      let ready = true;
      for (const dependency of node.deps) {
        if (!satisfied.has(dependency)) {
          ready = false;
          break;
        }
      }
      if (!ready) continue;
      ordered.push(node.event);
      satisfied.add(node);
      progress = true;
    }
    if (!progress) break;
  }

  if (ordered.length !== nodes.length) {
    return {
      ok: false,
      reason: 'DEPENDENCY_CYCLE',
      eventIds: nodes.filter((node) => !satisfied.has(node)).map((node) => node.event.eventId),
    };
  }
  return {
    ok: true,
    orderedEvents: ordered,
    externalDependencies: [...externalDependencies],
  };
}

function rejected(reason, extra = {}) {
  return { ok: false, reason, ...extra };
}

function planImport(options = {}) {
  assertPlainObject(options, 'options');
  assertAllowedKeys(
    options,
    ['header', 'manifest', 'events', 'registry', 'receiver', 'now'],
    'options'
  );

  const { header, manifest, events } = options;
  assertPlainObject(header, 'header');
  assertPlainObject(manifest, 'manifest');
  if (!Array.isArray(events)) throw new Error('events must be an array.');
  assertUuid(manifest.packageId, 'manifest.packageId');
  assertUuid(header.packageId, 'header.packageId');
  if (!PACKAGE_TYPES.includes(manifest.packageType)) {
    return rejected('UNSUPPORTED_PACKAGE_TYPE', { packageType: manifest.packageType });
  }

  const receiver = normalizeReceiver(options.receiver);
  const isAcknowledgment = manifest.packageType === 'ACKNOWLEDGMENT';
  if (
    receiver.role
    && !isAcknowledgment
    && EXPECTED_TYPE_BY_ROLE[receiver.role] !== manifest.packageType
  ) {
    return rejected('UNSUPPORTED_PACKAGE_TYPE', {
      packageType: manifest.packageType,
      expectedType: EXPECTED_TYPE_BY_ROLE[receiver.role],
    });
  }
  if (
    !receiver.role
    && !BUSINESS_PACKAGE_TYPES.includes(manifest.packageType)
    && !isAcknowledgment
  ) {
    return rejected('UNSUPPORTED_PACKAGE_TYPE', { packageType: manifest.packageType });
  }
  if (header.packageId.toLowerCase() !== manifest.packageId.toLowerCase()) {
    return rejected('PACKAGE_ID_MISMATCH', {
      headerPackageId: header.packageId,
      manifestPackageId: manifest.packageId,
    });
  }

  if (isAcknowledgment) {
    if (!isPlainObject(manifest.acknowledgment)) {
      return rejected('ACKNOWLEDGMENT_MISSING');
    }
    if (
      String(manifest.originalPackageId == null ? '' : manifest.originalPackageId).toLowerCase()
      !== String(manifest.acknowledgment.originalPackageId == null
        ? ''
        : manifest.acknowledgment.originalPackageId).toLowerCase()
    ) {
      return rejected('ACKNOWLEDGMENT_MISMATCH', { field: 'originalPackageId' });
    }
    if (manifest.eventCount !== 0 || events.length !== 0) {
      return rejected('EVENT_COUNT_MISMATCH', {
        manifestEventCount: manifest.eventCount,
        receivedEventCount: events.length,
      });
    }
  }

  const trust = evaluateSenderTrust(header, options.registry, { now: options.now });
  if (!trust.trusted) {
    return rejected('UNAUTHORIZED_SENDER', {
      senderKeyId: header.sender?.keyId ?? null,
      trustReason: trust.reason,
    });
  }
  const sender = trust.entry;

  const manifestInstallationId = String(manifest.sourceInstallationId).toLowerCase();
  if (
    manifest.sourceBranchId !== sender.branchId ||
    manifestInstallationId !== sender.installationId ||
    manifest.sourceDeviceId !== sender.deviceId
  ) {
    return rejected('SENDER_MISMATCH', {
      senderKeyId: sender.keyId,
      registry: {
        branchId: sender.branchId,
        installationId: sender.installationId,
        deviceId: sender.deviceId,
      },
      manifest: {
        branchId: manifest.sourceBranchId,
        installationId: manifestInstallationId,
        deviceId: manifest.sourceDeviceId,
      },
    });
  }

  const intended = manifest.intendedRecipient;
  assertPlainObject(intended, 'manifest.intendedRecipient');
  const intendedInstallationId = intended.installationId == null
    ? null
    : String(intended.installationId).toLowerCase();
  if (intendedInstallationId != null) {
    if (receiver.installationId == null) {
      return rejected('RECIPIENT_UNVERIFIED', { field: 'installationId' });
    }
    if (intendedInstallationId !== receiver.installationId) {
      return rejected('RECIPIENT_MISMATCH', {
        field: 'installationId',
        intended: intendedInstallationId,
        receiver: receiver.installationId,
      });
    }
  }
  if (intended.branchId != null) {
    if (receiver.branchId == null) {
      return rejected('RECIPIENT_UNVERIFIED', { field: 'branchId' });
    }
    if (intended.branchId !== receiver.branchId) {
      return rejected('RECIPIENT_MISMATCH', {
        field: 'branchId',
        intended: intended.branchId,
        receiver: receiver.branchId,
      });
    }
  }

  if (manifest.eventCount !== events.length) {
    return rejected('EVENT_COUNT_MISMATCH', {
      manifestEventCount: manifest.eventCount,
      receivedEventCount: events.length,
    });
  }

  const manifestVersion = parseSemver(manifest.schemaVersion, 'manifest.schemaVersion');
  for (let index = 0; index < events.length; index++) {
    assertEventShape(events[index], index);
    const event = events[index];
    if (
      event.sourceBranchId !== manifest.sourceBranchId ||
      event.sourceDeviceId !== manifest.sourceDeviceId
    ) {
      return rejected('EVENT_SENDER_MISMATCH', {
        eventId: event.eventId,
        expected: {
          branchId: manifest.sourceBranchId,
          deviceId: manifest.sourceDeviceId,
        },
        received: {
          branchId: event.sourceBranchId,
          deviceId: event.sourceDeviceId,
        },
      });
    }
    const eventVersion = parseSemver(event.schemaVersion, `events[${index}].schemaVersion`);
    if (eventVersion.major !== manifestVersion.major) {
      return rejected('EVENT_SCHEMA_MISMATCH', {
        eventId: event.eventId,
        eventSchemaVersion: event.schemaVersion,
        manifestSchemaVersion: manifest.schemaVersion,
      });
    }
  }

  const order = planDependencyOrder(events);
  if (!order.ok) {
    return rejected(order.reason, {
      ...(order.eventId ? { eventId: order.eventId } : {}),
      ...(order.eventIds ? { eventIds: order.eventIds } : {}),
    });
  }

  return {
    ok: true,
    reason: 'OK',
    packageId: manifest.packageId,
    sender: {
      keyId: sender.keyId,
      branchId: sender.branchId,
      installationId: sender.installationId,
      deviceId: sender.deviceId,
    },
    orderedEvents: order.orderedEvents,
    externalDependencies: order.externalDependencies,
  };
}

module.exports = {
  PACKAGE_TYPES,
  BUSINESS_PACKAGE_TYPES,
  EXPECTED_TYPE_BY_ROLE,
  planImport,
  planDependencyOrder,
};
