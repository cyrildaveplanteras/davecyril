// Tests for automatic transport folder and file primitives.
//
//   node scripts/test-sync-transport-files.js
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');

const files = require('../src/js/sync-transport-files');

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    failures++;
    console.log(`  FAIL  ${name}${detail !== undefined ? '  -> ' + JSON.stringify(detail) : ''}`);
  }
}
function skipped(name, reason) {
  console.log(`  SKIP  ${name}${reason ? '  -> ' + reason : ''}`);
}

async function main() {
  const root = path.join(os.tmpdir(), `goldenhope-transport-files-${process.pid}-${Date.now()}`);
  const folders = {
    root,
    inbox: path.join(root, 'inbox'),
    outbox: path.join(root, 'outbox'),
    processed: path.join(root, 'processed'),
    error: path.join(root, 'error'),
    tmp: path.join(root, 'tmp'),
  };

  try {
    console.log('\n[folder creation]');
    await files.ensureFolders(folders, { allowCreateRoot: true });
    check('inbox is created', fs.existsSync(folders.inbox));
    check('outbox is created', fs.existsSync(folders.outbox));
    check('processed is created', fs.existsSync(folders.processed));
    check('error is created', fs.existsSync(folders.error));
    check('tmp is created', fs.existsSync(folders.tmp));

    const missing = path.join(root, 'missing-root');
    const missingFolders = {
      root: missing,
      inbox: path.join(missing, 'inbox'),
      outbox: path.join(missing, 'outbox'),
      processed: path.join(missing, 'processed'),
      error: path.join(missing, 'error'),
      tmp: path.join(missing, 'tmp'),
    };
    let threw = false;
    try {
      await files.ensureFolders(missingFolders, { allowCreateRoot: false });
    } catch (_) { threw = true; }
    check('a missing custom root is rejected when root creation is disabled', threw);
    check('the rejected root was not created', !fs.existsSync(missing));

    console.log('\n[inbox listing]');
    const good = path.join(folders.inbox, 'good.ghsync');
    await fsp.writeFile(good, 'good');
    await fsp.writeFile(path.join(folders.inbox, 'partial.ghsync.part'), 'part');
    await fsp.writeFile(path.join(folders.inbox, '.hidden.ghsync'), 'hidden');
    await fsp.writeFile(path.join(folders.inbox, 'note.txt'), 'note');
    await fsp.mkdir(path.join(folders.inbox, 'directory.ghsync'));
    let listed = await files.listInboxFiles(folders.inbox);
    check('only regular .ghsync files are listed',
      listed.length === 1 && listed[0].name === 'good.ghsync', listed.map((item) => item.name));

    const linkPath = path.join(folders.inbox, 'link.ghsync');
    let symlinkCreated = false;
    try {
      await fsp.symlink(good, linkPath, 'file');
      symlinkCreated = true;
    } catch (_) { /* Windows without developer mode */ }
    if (symlinkCreated) {
      listed = await files.listInboxFiles(folders.inbox);
      check('symlinks are skipped',
        listed.every((item) => item.name !== 'link.ghsync'), listed.map((item) => item.name));
    } else {
      skipped('symlinks are skipped', 'symlink creation is unavailable');
    }

    console.log('\n[stability]');
    let clock = 0;
    const tracker = files.createStabilityTracker({ stableMs: 2000, now: () => clock });
    const entry = { path: good, name: 'good.ghsync', size: 4, mtimeMs: 1000 };
    check('first observation is not stable', tracker.observe([entry]).length === 0);
    clock = 1000;
    check('less than two seconds is not stable', tracker.observe([entry]).length === 0);
    clock = 2000;
    check('two unchanged seconds are stable', tracker.observe([entry]).length === 1);
    clock = 3000;
    const changed = { ...entry, size: 5 };
    check('a size change resets stability', tracker.observe([changed]).length === 0);
    clock = 4000;
    check('the changed file is not stable yet', tracker.observe([changed]).length === 0);
    clock = 5001;
    check('the changed file becomes stable later', tracker.observe([changed]).length === 1);

    clock = 6000;
    const mtimeChanged = { ...changed, mtimeMs: 2000 };
    check('an mtime change resets stability', tracker.observe([mtimeChanged]).length === 0);
    clock = 8001;
    check('the mtime-changed file becomes stable later',
      tracker.observe([mtimeChanged]).length === 1);

    const second = { path: path.join(folders.inbox, 'second.ghsync'), size: 1, mtimeMs: 1 };
    clock = 9000;
    tracker.observe([entry, second]);
    clock = 11000;
    check('one stable file does not make another stable',
      tracker.observe([entry, second]).length === 2);

    console.log('\n[durable write]');
    const tempPath = path.join(folders.tmp, 'write-test.ghsync.part');
    const payload = Buffer.from('package-bytes');
    await files.writeFileDurable(tempPath, payload);
    check('the exact buffer is written', (await fsp.readFile(tempPath)).equals(payload));
    const leftovers = (await fsp.readdir(folders.tmp)).filter((name) => name.includes('.tmp'));
    check('no temporary sibling remains', leftovers.length === 0, leftovers);
    threw = false;
    try { await files.writeFileDurable(tempPath, payload); } catch (_) { threw = true; }
    check('an existing durable target is not overwritten', threw);

    console.log('\n[terminal moves]');
    const processedSource = path.join(folders.inbox, 'process-me.ghsync');
    await fsp.writeFile(processedSource, 'processed');
    const processedTarget = await files.moveToProcessed(folders, processedSource, {
      now: new Date('2026-12-16T01:02:03Z'),
    });
    check('processed target uses the date folder',
      path.basename(path.dirname(processedTarget)) === '2026-12-16', processedTarget);
    check('the source file is gone', !fs.existsSync(processedSource));
    check('the target file exists', fs.existsSync(processedTarget));

    const duplicateSource = path.join(folders.inbox, 'process-me.ghsync');
    await fsp.writeFile(duplicateSource, 'processed-again');
    const duplicateTarget = await files.moveToProcessed(folders, duplicateSource, {
      now: new Date('2026-12-16T01:02:03Z'),
    });
    check('a name collision gets a suffix',
      path.basename(duplicateTarget) === 'process-me.1.ghsync', duplicateTarget);

    const errorSource = path.join(folders.inbox, 'bad.ghsync');
    await fsp.writeFile(errorSource, 'bad');
    const errorResult = await files.moveToError(
      folders,
      errorSource,
      'ENVELOPE_INVALID: privateKey="secret" passphrase=hidden',
      { now: new Date('2026-12-16T01:02:03Z') }
    );
    check('the rejected file moves to the error folder',
      fs.existsSync(errorResult.filePath));
    const sidecar = await fsp.readFile(errorResult.reasonPath, 'utf8');
    check('the sidecar records the reason', sidecar.includes('ENVELOPE_INVALID'));
    check('the sidecar redacts private key material', !sidecar.includes('secret')
      && !sidecar.includes('hidden'), sidecar);

    console.log('\n[log tail]');
    const logPath = path.join(root, 'sync-transport.log');
    await fsp.writeFile(logPath, ['one', 'two', 'three', 'four'].join('\r\n'));
    const tail = await files.readRecentLog(logPath, 2);
    check('the last lines are returned', tail.length === 2
      && tail[0] === 'three' && tail[1] === 'four', tail);
    check('a missing log returns an empty list',
      (await files.readRecentLog(path.join(root, 'missing.log'), 5)).length === 0);

    console.log('\n[reason sanitizing]');
    const long = 'x'.repeat(800);
    check('reasons are capped at 500 characters',
      files.sanitizeReason(long).length === 500);
    check('line breaks are flattened',
      files.sanitizeReason('one\ntwo').indexOf('\n') === -1);
    check('pem blocks are redacted',
      files.sanitizeReason('-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----')
        .includes('[redacted key]'));
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }

  console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
