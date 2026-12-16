// File primitives for the automatic folder transport.
//
// The transport never deletes a package file. Successful files move to
// processed/YYYY-MM-DD; rejected files move to error/YYYY-MM-DD with a small
// sidecar reason file. A file is only considered safe to read after two scans
// at least two seconds apart report the same size and modification time.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const PACKAGE_EXTENSION = '.ghsync';
const STABLE_MS = 2000;
const SIDECAR_EXTENSION = '.error.txt';

function exists(filePath) {
  try {
    fs.accessSync(filePath);
    return true;
  } catch (_) {
    return false;
  }
}

async function pathExists(filePath) {
  try {
    await fsp.access(filePath);
    return true;
  } catch (_) {
    return false;
  }
}

async function ensureFolders(folders, options = {}) {
  if (!folders || typeof folders !== 'object') throw new Error('folders is required.');
  const allowCreateRoot = options.allowCreateRoot !== false;
  const rootExists = await pathExists(folders.root);
  if (!rootExists && !allowCreateRoot) {
    throw new Error(`The synchronization folder is not available: ${folders.root}`);
  }
  if (!rootExists) await fsp.mkdir(folders.root, { recursive: true });
  await fsp.access(folders.root, fs.constants.R_OK | fs.constants.W_OK);
  for (const key of ['inbox', 'outbox', 'processed', 'error', 'tmp']) {
    if (!folders[key]) throw new Error(`folders.${key} is required.`);
    await fsp.mkdir(folders[key], { recursive: true });
  }
}

async function listInboxFiles(inboxDir) {
  let entries;
  try {
    entries = await fsp.readdir(inboxDir, { withFileTypes: true });
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    throw error;
  }
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name.startsWith('.')) continue;
    if (!entry.name.toLowerCase().endsWith(PACKAGE_EXTENSION)) continue;
    const filePath = path.join(inboxDir, entry.name);
    let stat;
    try {
      stat = await fsp.lstat(filePath);
    } catch (_) {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) continue;
    files.push({
      path: filePath,
      name: entry.name,
      size: Number(stat.size),
      mtimeMs: Number(stat.mtimeMs),
    });
  }
  files.sort((a, b) => a.name.localeCompare(b.name));
  return files;
}

function createStabilityTracker(options = {}) {
  const stableMs = options.stableMs == null ? STABLE_MS : Number(options.stableMs);
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const seen = new Map();
  return {
    observe(entries) {
      const stable = [];
      const present = new Set();
      for (const entry of entries) {
        present.add(entry.path);
        const previous = seen.get(entry.path);
        const unchanged = previous
          && previous.size === entry.size
          && previous.mtimeMs === entry.mtimeMs;
        if (unchanged && now() - previous.firstSeenAt >= stableMs) {
          stable.push(entry);
          continue;
        }
        seen.set(entry.path, {
          size: entry.size,
          mtimeMs: entry.mtimeMs,
          firstSeenAt: unchanged ? previous.firstSeenAt : now(),
        });
      }
      for (const key of seen.keys()) {
        if (!present.has(key)) seen.delete(key);
      }
      return stable;
    },
    reset() {
      seen.clear();
    },
  };
}

async function writeFileDurable(filePath, buffer) {
  if (!Buffer.isBuffer(buffer)) throw new Error('buffer must be a Buffer.');
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const handle = await fsp.open(filePath, 'wx', 0o600);
  try {
    await handle.writeFile(buffer);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function renameWithRetry(source, target, options = {}) {
  const attempts = options.attempts == null ? 3 : Number(options.attempts);
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      await fsp.rename(source, target);
      return target;
    } catch (error) {
      lastError = error;
      if (error && error.code === 'EXDEV') {
        await fsp.mkdir(path.dirname(target), { recursive: true });
        await fsp.copyFile(source, target);
        await fsp.unlink(source);
        return target;
      }
      if (attempt < attempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }
  throw lastError || new Error('Rename failed.');
}

function localDateFolder(now = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

async function uniqueTarget(directory, fileName) {
  await fsp.mkdir(directory, { recursive: true });
  const extension = path.extname(fileName);
  const base = extension ? fileName.slice(0, -extension.length) : fileName;
  let candidate = path.join(directory, fileName);
  let counter = 1;
  while (await pathExists(candidate)) {
    candidate = path.join(directory, `${base}.${counter}${extension}`);
    counter++;
  }
  return candidate;
}

async function moveToProcessed(folders, sourcePath, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const directory = path.join(folders.processed, localDateFolder(now));
  const target = await uniqueTarget(directory, path.basename(sourcePath));
  await renameWithRetry(sourcePath, target);
  return target;
}

async function moveToError(folders, sourcePath, reason, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const directory = path.join(folders.error, localDateFolder(now));
  const target = await uniqueTarget(directory, path.basename(sourcePath));
  await renameWithRetry(sourcePath, target);
  const reasonPath = `${target}${SIDECAR_EXTENSION}`;
  const content = [
    new Date().toISOString(),
    `Reason: ${sanitizeReason(reason)}`,
    `Original file: ${path.basename(sourcePath)}`,
    '',
  ].join('\n');
  await fsp.writeFile(reasonPath, content, { encoding: 'utf8', mode: 0o600 });
  return { filePath: target, reasonPath };
}

async function readRecentLog(filePath, limit = 50) {
  let text;
  try {
    text = await fsp.readFile(filePath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    throw error;
  }
  const count = Math.max(1, Number(limit) || 50);
  const lines = text.replace(/\r\n/g, '\n').split('\n').filter((line) => line.length > 0);
  return lines.slice(-count);
}

function sanitizeReason(error) {
  let text = typeof error === 'string'
    ? error
    : (error && error.message ? error.message : String(error));
  text = text.replace(/\r?\n/g, ' ');
  text = text.replace(/-----BEGIN[^-]+-----[\s\S]*?-----END[^-]+-----/g, '[redacted key]');
  text = text.replace(
    /(["']?(?:privateKey|passphrase)["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,}]+)/gi,
    '$1[redacted]'
  );
  return text.slice(0, 500);
}

module.exports = {
  PACKAGE_EXTENSION,
  STABLE_MS,
  SIDECAR_EXTENSION,
  ensureFolders,
  listInboxFiles,
  createStabilityTracker,
  writeFileDurable,
  renameWithRetry,
  moveToProcessed,
  moveToError,
  readRecentLog,
  sanitizeReason,
};
