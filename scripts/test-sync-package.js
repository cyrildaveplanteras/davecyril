// Tests for the versioned synchronization package codec.
//
//   node scripts/test-sync-package.js
//
// Pure codec checks: no database, no application wiring, no encryption.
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

const INSTALLATION_A = crypto.randomUUID();
const INSTALLATION_B = crypto.randomUUID();

function makeEvent(overrides = {}) {
  return {
    eventId: crypto.randomUUID(),
    entityType: 'member',
    entityId: crypto.randomUUID(),
    entityLegacyId: 1,
    operation: 'INSERT',
    sourceBranchId: 1,
    sourceDeviceId: 'TEST-DEVICE',
    baseVersion: 0,
    occurredAtUtc: '2026-12-11T00:00:00.000Z',
    schemaVersion: '1.0.0',
    dependencies: [],
    payload: { af_no: 'GH-MO-00001', full_name: 'Test Member' },
    ...overrides,
  };
}

function makeOptions(overrides = {}) {
  return {
    packageType: 'BRANCH_TO_OWNER',
    sourceBranchId: 1,
    sourceDeviceId: 'TEST-DEVICE',
    sourceInstallationId: INSTALLATION_A,
    intendedRecipient: { installationId: INSTALLATION_B },
    createdAtUtc: '2026-12-11T00:00:00.000Z',
    ...overrides,
  };
}

console.log('\n[stable JSON and digests]');
check(
  'SHA-256 matches the known abc vector',
  pkg.sha256Hex('abc') === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  pkg.sha256Hex('abc')
);
check(
  'stable stringify sorts keys recursively',
  pkg.stableStringify({ b: 1, a: { d: 2, c: 3 } }) === '{"a":{"c":3,"d":2},"b":1}',
  pkg.stableStringify({ b: 1, a: { d: 2, c: 3 } })
);
check('empty digest is the SHA-256 of the empty string', pkg.sha256Hex('') === 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');

console.log('\n[manifest and event shape]');
const event = makeEvent();
const built = pkg.buildPackage(makeOptions({ events: [event] }));
check('manifest records the event count', built.manifest.eventCount === 1, built.manifest.eventCount);
check('manifest declares the schema version', built.manifest.schemaVersion === '1.0.0', built.manifest.schemaVersion);
check('manifest declares the minimum reader', built.manifest.minimumReaderVersion === '1.0.0');
check('payload digest covers the event lines', built.payloadDigest === pkg.sha256Hex(pkg.stableStringify(built.events[0])), built.payloadDigest);
check('package payload starts with the manifest line', built.payload.toString('utf8').split('\n')[0] === built.manifestLine);
check('package payload ends with exactly one newline', /[^\n]\n$/.test(built.payload.toString('utf8')));
check('one event does not exceed the target size', built.oversizedForTarget === false);
check('event normalization keeps defaults', built.events[0].entityLegacyId === 1 && built.events[0].dependencies.length === 0);

rejects('unknown entity type is rejected', () => pkg.buildPackage(makeOptions({ events: [makeEvent({ entityType: 'invoice' })] })));
rejects('unknown operation is rejected', () => pkg.buildPackage(makeOptions({ events: [makeEvent({ operation: 'PATCH' })] })));
rejects('unknown manifest field is rejected', () => pkg.validateManifest({ ...built.manifest, extra: true }));
rejects('unknown event field is rejected', () => pkg.buildPackage(makeOptions({ events: [makeEvent({ extra: true })] })));
rejects('malformed event UUID is rejected', () => pkg.buildPackage(makeOptions({ events: [makeEvent({ entityId: 'not-a-uuid' })] })));
rejects('non-UTC timestamp is rejected', () => pkg.buildPackage(makeOptions({ events: [makeEvent({ occurredAtUtc: '2026-12-11T00:00:00+08:00' })] })));
rejects('duplicate dependency is rejected', () => pkg.buildPackage(makeOptions({ events: [makeEvent({ dependencies: [INSTALLATION_A, INSTALLATION_A] })] })));
rejects('duplicate event id is rejected', () => pkg.buildPackage(makeOptions({ events: [event, { ...event }] })));
rejects('Date payload is rejected', () => pkg.buildPackage(makeOptions({ events: [makeEvent({ payload: { when: new Date() } })] })));
const circular = {};
circular.self = circular;
rejects('circular payload is rejected', () => pkg.buildPackage(makeOptions({ events: [makeEvent({ payload: circular })] })));
rejects('ack package without originalPackageId is rejected', () => pkg.buildPackage(makeOptions({ packageType: 'ACKNOWLEDGMENT', events: [] })));

console.log('\n[acknowledgment packages]');
const ackDocument = pkg.buildAcknowledgment({
  acknowledgmentId: crypto.randomUUID(),
  originalPackageId: crypto.randomUUID(),
  receivingBranchId: 2,
  receivingInstallationId: INSTALLATION_B,
  receivedAtUtc: '2026-12-11T00:00:00.000Z',
  results: [{
    eventId: crypto.randomUUID(),
    status: 'IMPORTED',
    reasonCode: 'OK',
    message: null,
  }],
});
function makeAckOptions(overrides = {}) {
  return makeOptions({
    packageType: 'ACKNOWLEDGMENT',
    originalPackageId: ackDocument.originalPackageId,
    acknowledgment: ackDocument,
    events: [],
    ...overrides,
  });
}
const ackBuilt = pkg.buildPackage(makeAckOptions());
const ackParsed = pkg.parsePackage(ackBuilt.payload);
check('acknowledgment package round-trips',
  ackParsed.manifest.packageType === 'ACKNOWLEDGMENT'
  && ackParsed.acknowledgment.acknowledgmentId === ackDocument.acknowledgmentId);
check('acknowledgment package has the empty digest',
  ackBuilt.payloadDigest === pkg.sha256Hex(''));
rejects('ack package without a document is rejected', () => pkg.buildPackage(makeOptions({
  packageType: 'ACKNOWLEDGMENT',
  originalPackageId: ackDocument.originalPackageId,
  events: [],
})));
rejects('ack package with business events is rejected', () => pkg.buildPackage(makeAckOptions({
  events: [makeEvent()],
})));
rejects('business package with an acknowledgment is rejected', () => pkg.buildPackage(makeOptions({
  events: [makeEvent()],
  acknowledgment: ackDocument,
})));
rejects('ack package with a mismatched original package is rejected', () => pkg.buildPackage(makeAckOptions({
  originalPackageId: crypto.randomUUID(),
})));

console.log('\n[round-trip and tamper detection]');
const parsed = pkg.parsePackage(built.payload);
check('round-trip event count', parsed.events.length === 1, parsed.events.length);
check('round-trip event id', parsed.events[0].eventId === event.eventId);
check('round-trip payload', parsed.events[0].payload.full_name === 'Test Member');
check('round-trip package id', parsed.manifest.packageId === built.manifest.packageId);
check('round-trip digest', parsed.payloadDigest === built.payloadDigest);

const empty = pkg.buildPackage(makeOptions({ events: [] }));
const emptyParsed = pkg.parsePackage(empty.payload);
check('empty package round-trips', emptyParsed.events.length === 0 && emptyParsed.manifest.eventCount === 0);
check('empty package digest is the empty digest', empty.payloadDigest === pkg.sha256Hex(''));

const withExtraNewline = Buffer.concat([built.payload, Buffer.from('\n')]);
check('extra trailing newline is tolerated', pkg.parsePackage(withExtraNewline).events.length === 1);

const lines = built.payload.toString('utf8').split('\n');
const tamperedLines = [...lines];
tamperedLines[1] = tamperedLines[1].replace('Test Member', 'Tampered Member');
rejects('tampered payload fails the digest check', () => pkg.parsePackage(Buffer.from(tamperedLines.join('\n'), 'utf8')));

const wrongCount = JSON.parse(lines[0]);
wrongCount.eventCount = 2;
const wrongCountLines = [JSON.stringify(wrongCount), ...lines.slice(1)];
rejects('event count mismatch is rejected', () => pkg.parsePackage(Buffer.from(wrongCountLines.join('\n'), 'utf8')));

console.log('\n[version compatibility]');
const futureMajor = pkg.buildPackage(makeOptions({ events: [event], schemaVersion: '2.0.0' }));
rejects('major version 2 is rejected', () => pkg.parsePackage(futureMajor.payload));
const futureReader = pkg.buildPackage(makeOptions({ events: [event], minimumReaderVersion: '1.1.0' }));
rejects('a package needing a newer reader is rejected', () => pkg.parsePackage(futureReader.payload));
check('a sufficiently new reader accepts it', pkg.parsePackage(futureReader.payload, { readerVersion: '1.2.0' }).events.length === 1);
rejects('malformed reader version is rejected', () => pkg.parsePackage(futureReader.payload, { readerVersion: 'v1' }));

console.log('\n[package size policy]');
check('exactly the hard cap is accepted', pkg.assertPackageSize(Buffer.alloc(pkg.HARD_PACKAGE_BYTES)) === pkg.HARD_PACKAGE_BYTES);
rejects('above the hard cap is rejected', () => pkg.assertPackageSize(Buffer.alloc(pkg.HARD_PACKAGE_BYTES + 1)));
check('target is 20 MiB', pkg.TARGET_PACKAGE_BYTES === 20 * 1024 * 1024);
check('hard cap is 50 MiB', pkg.HARD_PACKAGE_BYTES === 50 * 1024 * 1024);

console.log('\n[chunking]');
const manyEvents = [];
for (let i = 0; i < 20; i++) {
  manyEvents.push(makeEvent({ payload: { index: i, note: 'x'.repeat(300) } }));
}
const chunks = pkg.chunkEvents({ ...makeOptions(), maxBytes: 4096, events: manyEvents });
check('chunking produces multiple chunks', chunks.length > 1, chunks.length);
check(
  'chunking keeps every event once and in order',
  chunks.flatMap((chunk) => chunk.events).map((item) => item.payload.index).join(',') ===
    manyEvents.map((_, index) => index).join(',')
);
check('every chunk respects maxBytes', chunks.every((chunk) => chunk.payload.length <= 4096), chunks.map((chunk) => chunk.payload.length));
check('every chunk parses independently', chunks.every((chunk) => pkg.parsePackage(chunk.payload).events.length > 0));
rejects('an event larger than the chunk limit is rejected', () =>
  pkg.chunkEvents({ ...makeOptions(), maxBytes: 1024, events: [makeEvent({ payload: { blob: 'x'.repeat(2000) } })] })
);

console.log('\n[acknowledgments]');
const ackPackageId = built.manifest.packageId;
const imported = pkg.buildAcknowledgment({
  originalPackageId: ackPackageId,
  receivingBranchId: 1,
  receivingInstallationId: INSTALLATION_B,
  results: [{ eventId: event.eventId, status: 'IMPORTED' }],
});
check('acknowledgment records the original package', imported.originalPackageId === ackPackageId);
check('imported result has no reason code', imported.results[0].reasonCode === null);
check('acknowledgment round-trips through validation', pkg.validateAcknowledgment(imported).results.length === 1);

const rejectedAck = pkg.buildAcknowledgment({
  originalPackageId: ackPackageId,
  receivingBranchId: 1,
  receivingInstallationId: INSTALLATION_B,
  results: [{ eventId: event.eventId, status: 'REJECTED', reasonCode: 'CONFLICT', message: 'Version conflict' }],
});
check('rejected result keeps its reason code', rejectedAck.results[0].reasonCode === 'CONFLICT');

rejects('acknowledgment without original package is rejected', () => pkg.buildAcknowledgment({
  receivingBranchId: 1,
  receivingInstallationId: INSTALLATION_B,
  results: [],
}));
rejects('non-imported result without a reason code is rejected', () => pkg.buildAcknowledgment({
  originalPackageId: ackPackageId,
  receivingBranchId: 1,
  receivingInstallationId: INSTALLATION_B,
  results: [{ eventId: event.eventId, status: 'REJECTED' }],
}));
rejects('imported result with a non-OK reason code is rejected', () => pkg.buildAcknowledgment({
  originalPackageId: ackPackageId,
  receivingBranchId: 1,
  receivingInstallationId: INSTALLATION_B,
  results: [{ eventId: event.eventId, status: 'IMPORTED', reasonCode: 'CONFLICT' }],
}));
rejects('unknown acknowledgment status is rejected', () => pkg.buildAcknowledgment({
  originalPackageId: ackPackageId,
  receivingBranchId: 1,
  receivingInstallationId: INSTALLATION_B,
  results: [{ eventId: event.eventId, status: 'MAYBE' }],
}));
rejects('unknown reason code is rejected', () => pkg.buildAcknowledgment({
  originalPackageId: ackPackageId,
  receivingBranchId: 1,
  receivingInstallationId: INSTALLATION_B,
  results: [{ eventId: event.eventId, status: 'REJECTED', reasonCode: 'BECAUSE' }],
}));
rejects('duplicate event ids in an acknowledgment are rejected', () => pkg.buildAcknowledgment({
  originalPackageId: ackPackageId,
  receivingBranchId: 1,
  receivingInstallationId: INSTALLATION_B,
  results: [
    { eventId: event.eventId, status: 'IMPORTED' },
    { eventId: event.eventId, status: 'IMPORTED' },
  ],
}));

console.log('\n[unwired safety]');
check('main.js does not require the package codec yet', !read('main.js').includes('sync-package'));
check('the codec has no database dependency', !read('src/js/sync-package.js').includes("require('./database')"));
check('the codec has no Electron dependency', !read('src/js/sync-package.js').includes("require('electron')"));
check('the codec is not referenced by preload.js', !read('preload.js').includes('sync-package'));

console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAILURE(S) ===`);
process.exit(failures === 0 ? 0 : 1);
