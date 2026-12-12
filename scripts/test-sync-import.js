// Tests for package-import planning: sender/recipient authorization, package
// metadata checks, event provenance, and dependency ordering.
//
//   node scripts/test-sync-import.js
//
// Pure planning checks: no database writes, no staging, no application wiring.
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    failures++;
    console.log(`  FAIL  ${name}${detail !== undefined ? '  -> ' + JSON.stringify(detail) : ''}`);
  }
}
function rejects(name, fn) {
  let threw = false;
  try { fn(); } catch (_) { threw = true; }
  check(name, threw);
}
function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

const pkg = require('../src/js/sync-package');
const env = require('../src/js/sync-envelope');
const importer = require('../src/js/sync-import');

const NOW = '2026-06-01T00:00:00.000Z';
const sender = env.generateInstallationKeys();
const recipient = env.generateInstallationKeys();
const senderInstallationId = crypto.randomUUID();
const recipientInstallationId = crypto.randomUUID();

function senderEntry(overrides = {}) {
  return {
    keyId: sender.signing.keyId,
    installationId: senderInstallationId,
    branchId: 1,
    deviceId: 'SENDER-DEVICE',
    purpose: 'SIGNING',
    algorithm: 'Ed25519',
    publicKey: Buffer.from(sender.signing.publicKey.x, 'base64url').toString('base64'),
    status: 'ACTIVE',
    validFrom: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeEvent(overrides = {}) {
  return {
    eventId: crypto.randomUUID(),
    entityType: 'member',
    entityId: crypto.randomUUID(),
    entityLegacyId: 1,
    operation: 'INSERT',
    sourceBranchId: 1,
    sourceDeviceId: 'SENDER-DEVICE',
    baseVersion: 0,
    occurredAtUtc: NOW,
    schemaVersion: '1.0.0',
    dependencies: [],
    payload: { af_no: 'GH-MO-00001', full_name: 'Import Test Member' },
    ...overrides,
  };
}

function makeAcknowledgment(overrides = {}) {
  return {
    acknowledgmentId: crypto.randomUUID(),
    originalPackageId: crypto.randomUUID(),
    receivingBranchId: 1,
    receivingInstallationId: senderInstallationId,
    receivedAtUtc: NOW,
    schemaVersion: '1.0.0',
    results: [
      {
        eventId: crypto.randomUUID(),
        status: 'IMPORTED',
        reasonCode: 'OK',
        message: null,
      },
    ],
    ...overrides,
  };
}

function makeInner(events, overrides = {}) {
  return pkg.buildPackage({
    packageType: 'BRANCH_TO_OWNER',
    sourceBranchId: 1,
    sourceDeviceId: 'SENDER-DEVICE',
    sourceInstallationId: senderInstallationId,
    intendedRecipient: { installationId: recipientInstallationId },
    createdAtUtc: NOW,
    keyId: sender.signing.keyId,
    schemaVersion: '1.0.0',
    events,
    ...overrides,
  });
}

function wrapInner(inner) {
  return env.wrapPackage({
    innerPayload: inner.payload,
    packageId: inner.manifest.packageId,
    createdAtUtc: inner.manifest.createdAtUtc,
    sender: sender.signing,
    recipient: recipient.encryption,
  });
}

function planFor(inner, overrides = {}) {
  const wrapped = wrapInner(inner);
  return importer.planImport({
    header: wrapped.header,
    manifest: inner.manifest,
    events: inner.events,
    registry: [senderEntry()],
    receiver: {
      role: 'OWNER',
      installationId: recipientInstallationId,
      branchId: 2,
    },
    now: NOW,
    ...overrides,
  });
}

const baseline = makeInner([makeEvent()]);
const accepted = planFor(baseline);
check('a valid package is accepted', accepted.ok === true, accepted);
check('plan reports the package id', accepted.packageId === baseline.manifest.packageId);
check('plan reports the trusted sender', accepted.sender.keyId === sender.signing.keyId);
check('plan orders events', accepted.orderedEvents.length === 1);
check('a package without external dependencies reports none', accepted.externalDependencies.length === 0);

console.log('\n[sender authorization]');
check('a revoked sender is rejected', planFor(baseline, {
  registry: [senderEntry({ status: 'REVOKED', revokedAt: '2026-05-01T00:00:00.000Z' })],
}).reason === 'UNAUTHORIZED_SENDER');
check('an empty registry rejects the package', planFor(baseline, {
  registry: [],
}).reason === 'UNAUTHORIZED_SENDER');
check('a sender with a mismatched branch is rejected', planFor(makeInner([makeEvent()], {
  sourceBranchId: 2,
})).reason === 'SENDER_MISMATCH');
check('a sender with a mismatched installation is rejected', planFor(makeInner([makeEvent()], {
  sourceInstallationId: crypto.randomUUID(),
})).reason === 'SENDER_MISMATCH');
check('a sender with a mismatched device is rejected', planFor(makeInner([makeEvent()], {
  sourceDeviceId: 'OTHER-DEVICE',
}), {
  registry: [senderEntry()],
}).reason === 'SENDER_MISMATCH');

console.log('\n[recipient authorization]');
check('a package addressed to another installation is rejected', planFor(baseline, {
  receiver: { role: 'OWNER', installationId: crypto.randomUUID(), branchId: 2 },
}).reason === 'RECIPIENT_MISMATCH');
check('a package addressed to another branch is rejected', planFor(makeInner([makeEvent()], {
  intendedRecipient: { branchId: 9 },
}), {
  receiver: { role: 'OWNER', installationId: recipientInstallationId, branchId: 2 },
}).reason === 'RECIPIENT_MISMATCH');
check('an unverifiable installation is rejected', planFor(baseline, {
  receiver: { role: 'OWNER', branchId: 2 },
}).reason === 'RECIPIENT_UNVERIFIED');
check('an unverifiable branch is rejected', planFor(makeInner([makeEvent()], {
  intendedRecipient: { branchId: 2 },
}), {
  receiver: { role: 'OWNER', installationId: recipientInstallationId },
}).reason === 'RECIPIENT_UNVERIFIED');
check('a branch receiver cannot accept a branch-to-owner package', planFor(baseline, {
  receiver: { role: 'BRANCH', branchId: 2 },
}).reason === 'UNSUPPORTED_PACKAGE_TYPE');
const ackDocument = makeAcknowledgment();
const ackInner = makeInner([], {
  packageType: 'ACKNOWLEDGMENT',
  originalPackageId: ackDocument.originalPackageId,
  acknowledgment: ackDocument,
});
const ackPlan = planFor(ackInner);
check('an acknowledgment package passes planning', ackPlan.ok === true, ackPlan);
check('an acknowledgment package plans no business events', ackPlan.orderedEvents.length === 0);
const ackWrapped = wrapInner(ackInner);
check('a mismatched acknowledgment package is rejected', importer.planImport({
  header: ackWrapped.header,
  manifest: { ...ackInner.manifest, originalPackageId: crypto.randomUUID() },
  events: ackInner.events,
  registry: [senderEntry()],
  receiver: {
    role: 'OWNER',
    installationId: recipientInstallationId,
    branchId: 2,
  },
  now: NOW,
}).reason === 'ACKNOWLEDGMENT_MISMATCH');
rejects('an acknowledgment package requires a document', () => makeInner([], {
  packageType: 'ACKNOWLEDGMENT',
  originalPackageId: crypto.randomUUID(),
}));
rejects('business packages cannot carry an acknowledgment document', () => makeInner([makeEvent()], {
  acknowledgment: ackDocument,
}));

console.log('\n[package metadata]');
const wrappedBaseline = wrapInner(baseline);
check('a header/manifest package id mismatch is rejected', importer.planImport({
  header: { ...wrappedBaseline.header, packageId: crypto.randomUUID() },
  manifest: baseline.manifest,
  events: baseline.events,
  registry: [senderEntry()],
  receiver: { role: 'OWNER', installationId: recipientInstallationId, branchId: 2 },
  now: NOW,
}).reason === 'PACKAGE_ID_MISMATCH');
check('an event count mismatch is rejected', importer.planImport({
  header: wrappedBaseline.header,
  manifest: { ...baseline.manifest, eventCount: 2 },
  events: baseline.events,
  registry: [senderEntry()],
  receiver: { role: 'OWNER', installationId: recipientInstallationId, branchId: 2 },
  now: NOW,
}).reason === 'EVENT_COUNT_MISMATCH');
check('an event with a different source device is rejected', planFor(makeInner([makeEvent({
  sourceDeviceId: 'OTHER-DEVICE',
})])).reason === 'EVENT_SENDER_MISMATCH');
check('an event with a different source branch is rejected', planFor(makeInner([makeEvent({
  sourceBranchId: 2,
})])).reason === 'EVENT_SENDER_MISMATCH');
check('an event with an incompatible schema major is rejected', planFor(makeInner([makeEvent({
  schemaVersion: '2.0.0',
})])).reason === 'EVENT_SCHEMA_MISMATCH');

rejects('an unknown option is rejected', () => planFor(baseline, { extra: true }));
rejects('a receiver without identity is rejected', () => planFor(baseline, { receiver: {} }));
rejects('an event without dependencies is rejected', () => planFor(makeInner([makeEvent()]), {
  events: [{ ...baseline.events[0], dependencies: undefined }],
}));

console.log('\n[dependency ordering]');
const parent = makeEvent();
const child = makeEvent({
  entityType: 'member_renewal',
  dependencies: [parent.eventId],
});
const eventOrder = planFor(makeInner([child, parent])).orderedEvents;
check('an event-id dependency orders the parent first', eventOrder.map((event) => event.eventId).join(',') ===
  `${parent.eventId},${child.eventId}`, eventOrder.map((event) => event.eventId));

const parentEntity = crypto.randomUUID();
const entityParent = makeEvent({ entityId: parentEntity });
const entityChild = makeEvent({ dependencies: [parentEntity] });
const entityOrder = planFor(makeInner([entityChild, entityParent])).orderedEvents;
check('an entity-id dependency orders the producer first', entityOrder.map((event) => event.eventId).join(',') ===
  `${entityParent.eventId},${entityChild.eventId}`, entityOrder.map((event) => event.eventId));

const chainEntity = crypto.randomUUID();
const chainFirst = makeEvent({ entityId: chainEntity, operation: 'INSERT' });
const chainSecond = makeEvent({ entityId: chainEntity, operation: 'UPDATE' });
const chainChild = makeEvent({ dependencies: [chainEntity] });
const chainOrder = planFor(makeInner([chainFirst, chainSecond, chainChild])).orderedEvents;
check('same-entity events keep package order before dependents', chainOrder.map((event) => event.eventId).join(',') ===
  `${chainFirst.eventId},${chainSecond.eventId},${chainChild.eventId}`,
  chainOrder.map((event) => event.eventId));

const external = crypto.randomUUID();
const externalPlan = planFor(makeInner([makeEvent({ dependencies: [external] })]));
check('an external dependency does not block the plan', externalPlan.ok === true);
check('external dependencies are reported for local verification',
  externalPlan.externalDependencies.length === 1 && externalPlan.externalDependencies[0] === external,
  externalPlan.externalDependencies);

const selfDependent = makeEvent();
selfDependent.dependencies = [selfDependent.eventId];
check('a self-dependency is rejected', planFor(makeInner([selfDependent])).reason === 'SELF_DEPENDENCY');

const cycleA = makeEvent();
const cycleB = makeEvent();
cycleA.dependencies = [cycleB.eventId];
cycleB.dependencies = [cycleA.eventId];
const cyclePlan = planFor(makeInner([cycleA, cycleB]));
check('an event-id cycle is rejected', cyclePlan.reason === 'DEPENDENCY_CYCLE', cyclePlan);
check('a cycle reports the blocked events', cyclePlan.eventIds.length === 2, cyclePlan.eventIds);

const entityCycleA = makeEvent();
const entityCycleB = makeEvent();
const entityCycleAId = entityCycleA.entityId;
const entityCycleBId = entityCycleB.entityId;
entityCycleA.dependencies = [entityCycleBId];
entityCycleB.dependencies = [entityCycleAId];
check('an entity-id cycle is rejected', planFor(makeInner([entityCycleA, entityCycleB])).reason === 'DEPENDENCY_CYCLE');

console.log('\n[unwired safety]');
check('main.js does not require the import planner yet', !read('main.js').includes('sync-import'));
check('the import planner has no database dependency', !read('src/js/sync-import.js').includes("require('./database')"));
check('the import planner has no Electron dependency', !read('src/js/sync-import.js').includes("require('electron')"));
check('preload.js does not reference the import planner', !read('preload.js').includes('sync-import'));

console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAILURE(S) ===`);
process.exit(failures === 0 ? 0 : 1);
