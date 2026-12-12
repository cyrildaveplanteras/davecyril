// Versioned synchronization package payloads for GoldenHope.
//
// This module implements the INNER package: a UTF-8 JSON manifest line plus
// UTF-8 JSON Lines events. It does not encrypt, sign, compress, or import yet.
// The outer .ghsync container and cryptographic envelope are a separate,
// review-gated step.
//
// The manifest is line 1. Each event is one subsequent line. The payload digest
// is SHA-256 over the event lines joined with "\n" (no trailing newline). The
// file ends with a single trailing newline.
//
// Size policy: 20 MiB target, 50 MiB hard cap. chunkEvents() targets 20 MiB and
// buildPackage() refuses anything above the hard cap.
//
// This module is not wired into main.js. No application behavior changes.

const crypto = require('crypto');
const { SYNC_ENTITY_DEFS } = require('./sync-uuid');

const SCHEMA_VERSION = '1.0.0';
const MINIMUM_READER_VERSION = '1.0.0';
const SUPPORTED_MAJOR = 1;
const TARGET_PACKAGE_BYTES = 20 * 1024 * 1024;
const HARD_PACKAGE_BYTES = 50 * 1024 * 1024;
const MANIFEST_RESERVE_BYTES = 2048;

const PACKAGE_TYPES = new Set([
  'BRANCH_TO_OWNER',
  'OWNER_TO_BRANCH',
  'ACKNOWLEDGMENT',
  'KEY_REGISTRY',
]);

const ENTITY_TYPES = new Set(SYNC_ENTITY_DEFS.map((def) => def.entityType));
const OPERATIONS = new Set(['INSERT', 'UPDATE', 'DELETE', 'UPSERT']);
const ACK_STATUSES = new Set(['IMPORTED', 'ALREADY_PROCESSED', 'REJECTED', 'PENDING_REVIEW']);
const ACK_REASON_CODES = new Set([
  'OK',
  'DUPLICATE_EVENT',
  'DUPLICATE_PACKAGE',
  'VALIDATION_FAILED',
  'CONFLICT',
  'UNAUTHORIZED_SENDER',
  'UNSUPPORTED_VERSION',
  'DEPENDENCY_MISSING',
  'BUSINESS_RULE_VIOLATION',
  'INTERNAL_ERROR',
]);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const SEMVER_PATTERN = /^\d+\.\d+\.\d+$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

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

function assertString(value, name, minimum = 1, maximum = 200) {
  if (typeof value !== 'string') throw new Error(`${name} must be a string.`);
  if (value.length < minimum || value.length > maximum) {
    throw new Error(`${name} must be ${minimum}-${maximum} characters.`);
  }
}

function assertUuid(value, name) {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new Error(`${name} must be a UUID.`);
  }
}

function assertInteger(value, name, minimum = 0, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}.`);
  }
}

function assertIsoUtc(value, name) {
  if (typeof value !== 'string' || !ISO_UTC_PATTERN.test(value) || Number.isNaN(Date.parse(value))) {
    throw new Error(`${name} must be an ISO-8601 UTC timestamp ending in Z.`);
  }
}

function assertSemver(value, name) {
  if (typeof value !== 'string' || !SEMVER_PATTERN.test(value)) {
    throw new Error(`${name} must be a MAJOR.MINOR.PATCH version.`);
  }
}

function parseSemver(value) {
  const [major, minor, patch] = String(value).split('.').map(Number);
  return { major, minor, patch };
}

function compareSemver(left, right) {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

function assertCompatible(manifest, readerVersion = MINIMUM_READER_VERSION) {
  assertSemver(readerVersion, 'readerVersion');
  const version = parseSemver(manifest.schemaVersion);
  if (version.major !== SUPPORTED_MAJOR) {
    throw new Error(`Unsupported schema major version: ${manifest.schemaVersion}.`);
  }
  if (compareSemver(manifest.minimumReaderVersion, readerVersion) > 0) {
    throw new Error(
      `Package requires reader ${manifest.minimumReaderVersion}; this reader is ${readerVersion}.`
    );
  }
}

// Reject values JSON cannot round-trip deterministically. Payloads are data, not
// class instances, so Dates, Maps, undefined, BigInt, and circular graphs fail.
function assertJsonValue(value, path, seen) {
  if (value === null) return;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return;
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new Error(`${path} must be a finite number.`);
    return;
  }
  if (type === 'undefined' || type === 'function' || type === 'symbol' || type === 'bigint') {
    throw new Error(`${path} contains a non-JSON ${type}.`);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new Error(`${path} contains a circular reference.`);
    seen.add(value);
    for (let i = 0; i < value.length; i++) assertJsonValue(value[i], `${path}[${i}]`, seen);
    seen.delete(value);
    return;
  }
  if (!isPlainObject(value)) {
    throw new Error(`${path} must be a plain object.`);
  }
  if (seen.has(value)) throw new Error(`${path} contains a circular reference.`);
  seen.add(value);
  for (const key of Object.keys(value)) assertJsonValue(value[key], `${path}.${key}`, seen);
  seen.delete(value);
}

function assertJsonObject(value, name) {
  assertPlainObject(value, name);
  assertJsonValue(value, name, new WeakSet());
}

function stableStringify(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'string' || type === 'boolean' || type === 'number') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  throw new Error(`Cannot serialize ${type} as stable JSON.`);
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function assertPackageSize(buffer) {
  const size = Buffer.isBuffer(buffer) ? buffer.length : Buffer.byteLength(String(buffer), 'utf8');
  if (size > HARD_PACKAGE_BYTES) {
    throw new Error(`Package is ${size} bytes; the hard limit is ${HARD_PACKAGE_BYTES}.`);
  }
  return size;
}

const MANIFEST_KEYS = [
  'packageId',
  'packageType',
  'sourceBranchId',
  'sourceDeviceId',
  'sourceInstallationId',
  'intendedRecipient',
  'createdAtUtc',
  'schemaVersion',
  'minimumReaderVersion',
  'eventCount',
  'payloadDigest',
  'keyId',
  'signature',
  'originalPackageId',
  'acknowledgment',
];

function validateIntendedRecipient(value) {
  assertPlainObject(value, 'intendedRecipient');
  assertAllowedKeys(value, ['branchId', 'installationId'], 'intendedRecipient');
  const branchId = value.branchId == null ? null : value.branchId;
  const installationId = value.installationId == null || value.installationId === ''
    ? null
    : value.installationId;
  if (branchId === null && installationId === null) {
    throw new Error('intendedRecipient must identify a branch or an installation.');
  }
  if (branchId !== null) assertInteger(branchId, 'intendedRecipient.branchId', 0);
  if (installationId !== null) assertUuid(installationId, 'intendedRecipient.installationId');
  return { branchId, installationId };
}

function validateSignature(value) {
  if (value == null) return null;
  assertPlainObject(value, 'signature');
  assertAllowedKeys(value, ['algorithm', 'keyId', 'value'], 'signature');
  if (value.algorithm !== 'ed25519') throw new Error('signature.algorithm must be "ed25519".');
  assertString(value.keyId, 'signature.keyId', 1, 100);
  assertString(value.value, 'signature.value', 1, 20000);
  if (!BASE64_PATTERN.test(value.value)) throw new Error('signature.value must be base64.');
  return value;
}

function validateManifest(manifest) {
  assertPlainObject(manifest, 'manifest');
  assertAllowedKeys(manifest, MANIFEST_KEYS, 'manifest');

  assertUuid(manifest.packageId, 'manifest.packageId');
  if (typeof manifest.packageType !== 'string' || !PACKAGE_TYPES.has(manifest.packageType)) {
    throw new Error(`Unknown package type: ${JSON.stringify(manifest.packageType)}.`);
  }
  assertInteger(manifest.sourceBranchId, 'manifest.sourceBranchId', 0);
  assertString(manifest.sourceDeviceId, 'manifest.sourceDeviceId', 1, 100);
  assertUuid(manifest.sourceInstallationId, 'manifest.sourceInstallationId');
  validateIntendedRecipient(manifest.intendedRecipient);
  assertIsoUtc(manifest.createdAtUtc, 'manifest.createdAtUtc');
  assertSemver(manifest.schemaVersion, 'manifest.schemaVersion');
  assertSemver(manifest.minimumReaderVersion, 'manifest.minimumReaderVersion');
  assertInteger(manifest.eventCount, 'manifest.eventCount', 0, 1000000);
  if (typeof manifest.payloadDigest !== 'string' || !SHA256_PATTERN.test(manifest.payloadDigest)) {
    throw new Error('manifest.payloadDigest must be 64 lowercase hex characters.');
  }
  if (manifest.keyId != null) assertString(manifest.keyId, 'manifest.keyId', 1, 100);
  validateSignature(manifest.signature);
  if (manifest.originalPackageId != null) {
    assertUuid(manifest.originalPackageId, 'manifest.originalPackageId');
  }
  if (manifest.packageType === 'ACKNOWLEDGMENT') {
    if (manifest.originalPackageId == null) {
      throw new Error('An acknowledgment package requires originalPackageId.');
    }
    if (manifest.acknowledgment == null) {
      throw new Error('An acknowledgment package requires an acknowledgment document.');
    }
    if (manifest.eventCount !== 0) {
      throw new Error('An acknowledgment package cannot carry business events.');
    }
    validateAcknowledgment(manifest.acknowledgment);
    if (
      String(manifest.acknowledgment.originalPackageId).toLowerCase()
      !== String(manifest.originalPackageId).toLowerCase()
    ) {
      throw new Error('manifest.acknowledgment.originalPackageId must match originalPackageId.');
    }
  } else if (manifest.acknowledgment != null) {
    throw new Error('Only an acknowledgment package may carry an acknowledgment document.');
  }
  return manifest;
}

const EVENT_KEYS = [
  'eventId',
  'entityType',
  'entityId',
  'entityLegacyId',
  'operation',
  'sourceBranchId',
  'sourceDeviceId',
  'baseVersion',
  'occurredAtUtc',
  'schemaVersion',
  'dependencies',
  'payload',
];

function validateEvent(event) {
  assertPlainObject(event, 'event');
  assertAllowedKeys(event, EVENT_KEYS, 'event');

  assertUuid(event.eventId, 'event.eventId');
  if (typeof event.entityType !== 'string' || !ENTITY_TYPES.has(event.entityType)) {
    throw new Error(`Unknown entity type: ${JSON.stringify(event.entityType)}.`);
  }
  assertUuid(event.entityId, 'event.entityId');
  if (event.entityLegacyId != null) {
    assertInteger(event.entityLegacyId, 'event.entityLegacyId', 0);
  }
  if (typeof event.operation !== 'string' || !OPERATIONS.has(event.operation)) {
    throw new Error(`Unknown operation: ${JSON.stringify(event.operation)}.`);
  }
  assertInteger(event.sourceBranchId, 'event.sourceBranchId', 0);
  assertString(event.sourceDeviceId, 'event.sourceDeviceId', 1, 100);
  if (event.baseVersion != null) assertInteger(event.baseVersion, 'event.baseVersion', 0);
  assertIsoUtc(event.occurredAtUtc, 'event.occurredAtUtc');
  assertSemver(event.schemaVersion, 'event.schemaVersion');

  if (!Array.isArray(event.dependencies)) {
    throw new Error('event.dependencies must be an array.');
  }
  const dependencies = [];
  const seenDependencies = new Set();
  for (const dependency of event.dependencies) {
    assertUuid(dependency, 'event.dependencies[]');
    if (seenDependencies.has(dependency)) throw new Error('event.dependencies contains a duplicate.');
    seenDependencies.add(dependency);
    dependencies.push(dependency);
  }

  assertJsonObject(event.payload, 'event.payload');

  return {
    ...event,
    dependencies,
  };
}

function normalizeEvent(event) {
  const normalized = validateEvent({
    entityLegacyId: null,
    baseVersion: null,
    dependencies: [],
    ...event,
  });
  return normalized;
}

function buildPackage(options = {}) {
  assertPlainObject(options, 'options');
  const events = (options.events || []).map(normalizeEvent);
  const seenEvents = new Set();
  for (const event of events) {
    if (seenEvents.has(event.eventId)) {
      throw new Error(`Duplicate event id in package: ${event.eventId}.`);
    }
    seenEvents.add(event.eventId);
  }

  const eventLines = events.map(stableStringify);
  const payloadDigest = sha256Hex(eventLines.join('\n'));
  const manifest = {
    packageId: options.packageId || crypto.randomUUID(),
    packageType: options.packageType,
    sourceBranchId: options.sourceBranchId,
    sourceDeviceId: options.sourceDeviceId,
    sourceInstallationId: options.sourceInstallationId,
    intendedRecipient: options.intendedRecipient,
    createdAtUtc: options.createdAtUtc || new Date().toISOString(),
    schemaVersion: options.schemaVersion || SCHEMA_VERSION,
    minimumReaderVersion: options.minimumReaderVersion || MINIMUM_READER_VERSION,
    eventCount: events.length,
    payloadDigest,
    keyId: options.keyId == null ? null : options.keyId,
    signature: options.signature == null ? null : options.signature,
    originalPackageId: options.originalPackageId == null ? null : options.originalPackageId,
    acknowledgment: options.acknowledgment == null ? null : options.acknowledgment,
  };
  validateManifest(manifest);

  const manifestLine = stableStringify(manifest);
  const payload = Buffer.from(
    [manifestLine, ...eventLines].join('\n') + '\n',
    'utf8'
  );
  assertPackageSize(payload);

  return {
    manifest,
    events,
    acknowledgment: manifest.acknowledgment,
    payload,
    payloadDigest,
    manifestLine,
    oversizedForTarget: payload.length > TARGET_PACKAGE_BYTES,
  };
}

function parsePackage(payload, options = {}) {
  const buffer = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  assertPackageSize(buffer);

  const text = buffer.toString('utf8');
  const lines = text.split('\n');
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  if (lines.length === 0) throw new Error('Package is empty.');

  let manifest;
  try {
    manifest = JSON.parse(lines[0]);
  } catch (error) {
    throw new Error(`Package manifest is not valid JSON: ${error.message}`);
  }
  validateManifest(manifest);
  assertCompatible(manifest, options.readerVersion || MINIMUM_READER_VERSION);

  const eventLines = lines.slice(1);
  if (eventLines.length !== manifest.eventCount) {
    throw new Error(
      `Package event count mismatch: manifest says ${manifest.eventCount}, found ${eventLines.length}.`
    );
  }

  const events = eventLines.map((line, index) => {
    let event;
    try {
      event = JSON.parse(line);
    } catch (error) {
      throw new Error(`Event line ${index + 1} is not valid JSON: ${error.message}`);
    }
    return normalizeEvent(event);
  });

  const payloadDigest = sha256Hex(eventLines.join('\n'));
  if (payloadDigest !== manifest.payloadDigest) {
    throw new Error('Package payload digest does not match the manifest.');
  }

  const seenEvents = new Set();
  for (const event of events) {
    if (seenEvents.has(event.eventId)) {
      throw new Error(`Duplicate event id in package: ${event.eventId}.`);
    }
    seenEvents.add(event.eventId);
  }

  return {
    manifest,
    events,
    acknowledgment: manifest.acknowledgment,
    payloadDigest,
    oversizedForTarget: buffer.length > TARGET_PACKAGE_BYTES,
  };
}

// Split events into packages that stay under the requested payload size. The
// default target leaves a 1 MiB reserve below the 20 MiB guidance for the
// eventual compressed/encrypted container overhead.
function chunkEvents(options = {}) {
  assertPlainObject(options, 'options');
  const events = options.events || [];
  const maxBytes = options.maxBytes || (TARGET_PACKAGE_BYTES - MANIFEST_RESERVE_BYTES);
  assertInteger(maxBytes, 'maxBytes', 1024, HARD_PACKAGE_BYTES);
  const base = { ...options };
  delete base.events;
  delete base.maxBytes;

  const chunks = [];
  let current = [];
  let currentBytes = MANIFEST_RESERVE_BYTES;

  for (const input of events) {
    const event = normalizeEvent(input);
    const line = stableStringify(event);
    const bytes = Buffer.byteLength(line, 'utf8') + 1;
    if (bytes + MANIFEST_RESERVE_BYTES > maxBytes) {
      throw new Error(`Event ${event.eventId} is too large for a ${maxBytes}-byte package.`);
    }
    if (current.length > 0 && currentBytes + bytes > maxBytes) {
      chunks.push(buildPackage({ ...base, events: current }));
      current = [];
      currentBytes = MANIFEST_RESERVE_BYTES;
    }
    current.push(event);
    currentBytes += bytes;
  }
  if (current.length > 0) chunks.push(buildPackage({ ...base, events: current }));

  for (const chunk of chunks) {
    if (chunk.payload.length > maxBytes) {
      throw new Error(
        `Chunk ${chunk.manifest.packageId} is ${chunk.payload.length} bytes; target is ${maxBytes}.`
      );
    }
  }
  return chunks;
}

const ACK_KEYS = [
  'acknowledgmentId',
  'originalPackageId',
  'receivingBranchId',
  'receivingInstallationId',
  'receivedAtUtc',
  'schemaVersion',
  'results',
];

const ACK_RESULT_KEYS = ['eventId', 'status', 'reasonCode', 'message'];

function validateAckResult(result) {
  assertPlainObject(result, 'acknowledgment result');
  assertAllowedKeys(result, ACK_RESULT_KEYS, 'acknowledgment result');
  assertUuid(result.eventId, 'acknowledgment result.eventId');
  if (typeof result.status !== 'string' || !ACK_STATUSES.has(result.status)) {
    throw new Error(`Unknown acknowledgment status: ${JSON.stringify(result.status)}.`);
  }
  const reasonCode = result.reasonCode == null ? null : result.reasonCode;
  if (reasonCode !== null) {
    if (typeof reasonCode !== 'string' || !ACK_REASON_CODES.has(reasonCode)) {
      throw new Error(`Unknown acknowledgment reason code: ${JSON.stringify(reasonCode)}.`);
    }
  }
  if (result.status !== 'IMPORTED' && reasonCode === null) {
    throw new Error(`Acknowledgment status ${result.status} requires a reason code.`);
  }
  if (result.status === 'IMPORTED' && reasonCode !== null && reasonCode !== 'OK') {
    throw new Error('An imported event may only use reason code OK.');
  }
  if (result.message != null) assertString(result.message, 'acknowledgment result.message', 1, 500);
  return {
    eventId: result.eventId,
    status: result.status,
    reasonCode,
    message: result.message == null ? null : result.message,
  };
}

function validateAcknowledgment(ack) {
  assertPlainObject(ack, 'acknowledgment');
  assertAllowedKeys(ack, ACK_KEYS, 'acknowledgment');
  assertUuid(ack.acknowledgmentId, 'acknowledgment.acknowledgmentId');
  assertUuid(ack.originalPackageId, 'acknowledgment.originalPackageId');
  assertInteger(ack.receivingBranchId, 'acknowledgment.receivingBranchId', 0);
  assertUuid(ack.receivingInstallationId, 'acknowledgment.receivingInstallationId');
  assertIsoUtc(ack.receivedAtUtc, 'acknowledgment.receivedAtUtc');
  assertSemver(ack.schemaVersion, 'acknowledgment.schemaVersion');
  if (!Array.isArray(ack.results)) throw new Error('acknowledgment.results must be an array.');

  const seen = new Set();
  const results = ack.results.map(validateAckResult);
  for (const result of results) {
    if (seen.has(result.eventId)) {
      throw new Error(`Duplicate event id in acknowledgment: ${result.eventId}.`);
    }
    seen.add(result.eventId);
  }
  return { ...ack, results };
}

function buildAcknowledgment(options = {}) {
  assertPlainObject(options, 'options');
  const ack = {
    acknowledgmentId: options.acknowledgmentId || crypto.randomUUID(),
    originalPackageId: options.originalPackageId,
    receivingBranchId: options.receivingBranchId,
    receivingInstallationId: options.receivingInstallationId,
    receivedAtUtc: options.receivedAtUtc || new Date().toISOString(),
    schemaVersion: options.schemaVersion || SCHEMA_VERSION,
    results: options.results || [],
  };
  return validateAcknowledgment(ack);
}

module.exports = {
  SCHEMA_VERSION,
  MINIMUM_READER_VERSION,
  SUPPORTED_MAJOR,
  TARGET_PACKAGE_BYTES,
  HARD_PACKAGE_BYTES,
  MANIFEST_RESERVE_BYTES,
  PACKAGE_TYPES,
  ENTITY_TYPES,
  OPERATIONS,
  ACK_STATUSES,
  ACK_REASON_CODES,
  stableStringify,
  sha256Hex,
  assertPackageSize,
  assertCompatible,
  validateManifest,
  validateEvent,
  buildPackage,
  parsePackage,
  chunkEvents,
  validateAcknowledgment,
  buildAcknowledgment,
};
