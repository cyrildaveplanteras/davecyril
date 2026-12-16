// Tests for automatic transport configuration parsing and folder derivation.
//
//   node scripts/test-sync-transport-config.js
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const path = require('path');
const config = require('../src/js/sync-transport-config');

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    failures++;
    console.log(`  FAIL  ${name}${detail !== undefined ? '  -> ' + JSON.stringify(detail) : ''}`);
  }
}

console.log('\n[defaults]');
const docs = path.join('C:', 'Users', 'Test', 'Documents');
const defaults = config.parseTransportSettings({}, { documentsPath: docs });
check('business sync defaults off', defaults.enabled === false);
check('root defaults under Documents/GoldenHopeSync',
  defaults.root === path.join(docs, 'GoldenHopeSync'), defaults.root);
check('export interval defaults to 30s', defaults.pollExportMs === 30000);
check('import interval defaults to 10s', defaults.pollImportMs === 10000);
check('auto export defaults on', defaults.autoExport === true);
check('auto import defaults on', defaults.autoImport === true);
check('auto ack defaults to clean imports', defaults.autoAck === 'clean');
check('defaults produce no warnings', defaults.warnings.length === 0, defaults.warnings);

console.log('\n[parsing and clamping]');
const parsed = config.parseTransportSettings({
  'sync.enabled': 'true',
  'sync.transport.root': 'D:\\GoldenHopeSync',
  'sync.transport.poll_export_ms': '1000',
  'sync.transport.poll_import_ms': '999999',
  'sync.transport.auto_export': 'false',
  'sync.transport.auto_import': '0',
  'sync.transport.auto_ack': 'OFF',
}, { documentsPath: docs });
check('enabled is read', parsed.enabled === true);
check('absolute root is preserved', parsed.root === 'D:\\GoldenHopeSync', parsed.root);
check('export interval clamps to minimum', parsed.pollExportMs === 5000);
check('import interval clamps to maximum', parsed.pollImportMs === 300000);
check('auto export false is read', parsed.autoExport === false);
check('auto import false is read', parsed.autoImport === false);
check('auto ack is normalized to lower case', parsed.autoAck === 'off');
check('clamping records warnings', parsed.warnings.length >= 2, parsed.warnings);

const invalid = config.parseTransportSettings({
  'sync.transport.poll_export_ms': 'abc',
  'sync.transport.auto_ack': 'always',
}, { documentsPath: docs });
check('invalid interval falls back to default', invalid.pollExportMs === 30000);
check('invalid auto ack falls back to clean', invalid.autoAck === 'clean');
check('invalid values record warnings', invalid.warnings.length >= 2, invalid.warnings);

const relative = config.parseTransportSettings({
  'sync.transport.root': 'relative\\path',
}, { documentsPath: docs });
check('relative root falls back to the default', relative.root === path.join(docs, 'GoldenHopeSync'));
check('relative root records a warning', relative.warnings.length === 1, relative.warnings);

console.log('\n[validation]');
const valid = config.validateConfigInput({
  root: 'D:\\GoldenHopeSync',
  pollExportMs: 15000,
  pollImportMs: 5000,
  autoExport: true,
  autoImport: false,
  autoAck: 'clean',
}, { documentsPath: docs });
check('valid input is normalized', valid.pollExportMs === 15000 && valid.autoImport === false);

let threw = false;
try {
  config.validateConfigInput({
    root: 'relative\\path',
    pollExportMs: 15000,
    pollImportMs: 5000,
    autoExport: true,
    autoImport: true,
    autoAck: 'clean',
  }, { documentsPath: docs });
} catch (_) { threw = true; }
check('relative root is rejected', threw);

threw = false;
try {
  config.validateConfigInput({
    root: 'D:\\GoldenHopeSync',
    pollExportMs: 4999,
    pollImportMs: 5000,
    autoExport: true,
    autoImport: true,
    autoAck: 'clean',
  }, { documentsPath: docs });
} catch (_) { threw = true; }
check('out-of-range interval is rejected on save', threw);

threw = false;
try {
  config.validateConfigInput({
    root: 'D:\\GoldenHopeSync',
    pollExportMs: 15000,
    pollImportMs: 5000,
    autoExport: 'yes',
    autoImport: true,
    autoAck: 'clean',
  }, { documentsPath: docs });
} catch (_) { threw = true; }
check('non-boolean auto export is rejected', threw);

threw = false;
try {
  config.validateConfigInput({
    root: 'D:\\GoldenHopeSync',
    pollExportMs: 15000,
    pollImportMs: 5000,
    autoExport: true,
    autoImport: true,
    autoAck: 'clean',
    extra: true,
  }, { documentsPath: docs });
} catch (_) { threw = true; }
check('unknown configuration fields are rejected', threw);

console.log('\n[folder model]');
const folders = config.resolveFolders('D:\\GoldenHopeSync');
check('inbox folder is derived', folders.inbox === path.join('D:\\GoldenHopeSync', 'inbox'));
check('outbox folder is derived', folders.outbox === path.join('D:\\GoldenHopeSync', 'outbox'));
check('processed folder is derived', folders.processed === path.join('D:\\GoldenHopeSync', 'processed'));
check('error folder is derived', folders.error === path.join('D:\\GoldenHopeSync', 'error'));
check('tmp folder is derived', folders.tmp === path.join('D:\\GoldenHopeSync', 'tmp'));
check('a child path is inside the root',
  config.isPathInside('D:\\GoldenHopeSync', 'D:\\GoldenHopeSync\\inbox\\a.ghsync') === true);
check('a parent traversal is outside the root',
  config.isPathInside('D:\\GoldenHopeSync', 'D:\\GoldenHopeSync\\..\\Windows\\a.ghsync') === false);
check('a sibling path is outside the root',
  config.isPathInside('D:\\GoldenHopeSync', 'D:\\GoldenHopeSync2\\a.ghsync') === false);

console.log('\n[settings rows]');
const rows = config.settingsRowsForConfig(valid);
check('config rows never include sync.enabled',
  rows.every(([key]) => key !== 'sync.enabled'), rows.map(([key]) => key));
check('booleans are stored as true/false text',
  rows.find(([key]) => key === 'sync.transport.auto_export')[1] === 'true');
check('intervals are stored as text',
  rows.find(([key]) => key === 'sync.transport.poll_export_ms')[1] === '15000');

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
