// Static and fake-pool checks for automatic transport peer resolution.
// The two-database integration checks are added in the inbound/export tasks.
//
//   node scripts/test-sync-transport.js
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const fs = require('fs');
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
  check('the transport module never handles private keys',
    !source.includes('privateKey'));
  check('sync-outbound exports resolveEventRoute',
    typeof outbound.resolveEventRoute === 'function');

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
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
