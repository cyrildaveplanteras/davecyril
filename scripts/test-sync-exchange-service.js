// Static checks for the shared exchange service used by the CLI and the
// automatic folder transport.
//
//   node scripts/test-sync-exchange-service.js
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    failures++;
    console.log(`  FAIL  ${name}${detail !== undefined ? '  -> ' + JSON.stringify(detail) : ''}`);
  }
}
function read(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }

const exchange = require('../src/js/sync-exchange-service');

console.log('\n[shared service shape]');
check('the service does not require Electron',
  !read('src/js/sync-exchange-service.js').includes("require('electron')"));
for (const name of ['exportPackage', 'sendAcknowledgment', 'importEnvelope', 'getStatusSummary']) {
  check(`the service exports ${name}`, typeof exchange[name] === 'function');
}

console.log('\n[file naming]');
const id = '12345678-1234-1234-1234-123456789abc';
const business = exchange.exportFileName({
  branchCode: 'KAT',
  packageId: id,
  acknowledgment: false,
  now: new Date('2026-12-16T01:02:03Z'),
});
check('business file name uses branch, UTC timestamp, and short id',
  business === 'KAT-20261216-010203-12345678.ghsync', business);
const ack = exchange.exportFileName({
  branchCode: 'KAT',
  packageId: id,
  acknowledgment: true,
  now: new Date('2026-12-16T01:02:03Z'),
});
check('acknowledgment file name carries the ack marker',
  ack === 'KAT-ack-20261216-010203-12345678.ghsync', ack);

console.log('\n[CLI delegation]');
const cli = read('scripts/sync-exchange.js');
check('the CLI requires the shared service',
  cli.includes("require('../src/js/sync-exchange-service')"));
check('the CLI no longer calls outbound.createOutboundPackage directly',
  !cli.includes('outbound.createOutboundPackage'));
check('the CLI no longer calls outbound.createAcknowledgmentPackage directly',
  !cli.includes('outbound.createAcknowledgmentPackage'));
check('the CLI still refuses write commands while sync is enabled',
  cli.includes('assertManualMode'));
check('the CLI keeps identity, fingerprint, and register commands',
  cli.includes('commandIdentity') && cli.includes('commandFingerprint')
  && cli.includes('commandRegister'));

console.log('\n[static safety]');
const service = read('src/js/sync-exchange-service.js');
check('the service never writes sync.enabled',
  !service.includes("'sync.enabled'") && !service.includes('"sync.enabled"'));
check('the service never registers keys automatically',
  !service.includes('registerPublicKeys'));

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
