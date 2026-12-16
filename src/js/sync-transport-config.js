// Installation-local configuration for the automatic folder transport.
// This module is deliberately free of Electron and database dependencies so it
// can be unit tested and reused by both the service and the settings UI.

const path = require('path');

const SETTING_KEYS = Object.freeze({
  enabled: 'sync.enabled',
  root: 'sync.transport.root',
  pollExportMs: 'sync.transport.poll_export_ms',
  pollImportMs: 'sync.transport.poll_import_ms',
  autoExport: 'sync.transport.auto_export',
  autoImport: 'sync.transport.auto_import',
  autoAck: 'sync.transport.auto_ack',
});

const LIMITS = Object.freeze({
  MIN_POLL_MS: 5000,
  MAX_POLL_MS: 300000,
});

const DEFAULTS = Object.freeze({
  rootName: 'GoldenHopeSync',
  pollExportMs: 30000,
  pollImportMs: 10000,
  autoExport: true,
  autoImport: true,
  autoAck: 'clean',
});

const FOLDER_NAMES = Object.freeze({
  inbox: 'inbox',
  outbox: 'outbox',
  processed: 'processed',
  error: 'error',
  tmp: 'tmp',
});

const AUTO_ACK_VALUES = Object.freeze(['clean', 'off']);

function defaultRoot(documentsPath) {
  if (typeof documentsPath !== 'string' || documentsPath.trim() === '') {
    throw new Error('documentsPath is required.');
  }
  return path.resolve(path.join(documentsPath, DEFAULTS.rootName));
}

function parseBoolean(value, fallback) {
  const text = String(value == null ? '' : value).trim().toLowerCase();
  if (text === 'true' || text === '1') return true;
  if (text === 'false' || text === '0') return false;
  return fallback;
}

function parseInterval(value, fallback, name, warnings) {
  const text = String(value == null ? '' : value).trim();
  if (text === '') return fallback;
  const number = Number(text);
  if (!Number.isInteger(number)) {
    warnings.push(`${name} is not an integer; using ${fallback}.`);
    return fallback;
  }
  const clamped = Math.min(LIMITS.MAX_POLL_MS, Math.max(LIMITS.MIN_POLL_MS, number));
  if (clamped !== number) warnings.push(`${name} was clamped to ${clamped}.`);
  return clamped;
}

function parseRoot(value, documentsPath, warnings) {
  const text = String(value == null ? '' : value).trim();
  if (text === '') return defaultRoot(documentsPath);
  if (!path.isAbsolute(text)) {
    warnings.push('sync.transport.root is not absolute; using the default root.');
    return defaultRoot(documentsPath);
  }
  return path.resolve(text);
}

function parseAutoAck(value, warnings) {
  const text = String(value == null ? '' : value).trim().toLowerCase();
  if (text === '') return DEFAULTS.autoAck;
  if (!AUTO_ACK_VALUES.includes(text)) {
    warnings.push(
      `sync.transport.auto_ack must be one of ${AUTO_ACK_VALUES.join(', ')}; using clean.`
    );
    return DEFAULTS.autoAck;
  }
  return text;
}

function parseTransportSettings(settings = {}, options = {}) {
  const warnings = [];
  const documentsPath = options.documentsPath;
  const enabled = String(
    settings[SETTING_KEYS.enabled] == null ? '' : settings[SETTING_KEYS.enabled]
  ).trim().toLowerCase() === 'true';
  return {
    enabled,
    root: parseRoot(settings[SETTING_KEYS.root], documentsPath, warnings),
    pollExportMs: parseInterval(
      settings[SETTING_KEYS.pollExportMs],
      DEFAULTS.pollExportMs,
      SETTING_KEYS.pollExportMs,
      warnings
    ),
    pollImportMs: parseInterval(
      settings[SETTING_KEYS.pollImportMs],
      DEFAULTS.pollImportMs,
      SETTING_KEYS.pollImportMs,
      warnings
    ),
    autoExport: parseBoolean(settings[SETTING_KEYS.autoExport], DEFAULTS.autoExport),
    autoImport: parseBoolean(settings[SETTING_KEYS.autoImport], DEFAULTS.autoImport),
    autoAck: parseAutoAck(settings[SETTING_KEYS.autoAck], warnings),
    warnings,
  };
}

function assertAbsoluteRoot(root) {
  if (typeof root !== 'string' || root.trim() === '') {
    throw new Error('The synchronization folder is required.');
  }
  if (!path.isAbsolute(root)) {
    throw new Error('The synchronization folder must be an absolute path.');
  }
  return path.resolve(root);
}

function assertInterval(value, name) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < LIMITS.MIN_POLL_MS || number > LIMITS.MAX_POLL_MS) {
    throw new Error(
      `${name} must be an integer between ${LIMITS.MIN_POLL_MS} and ${LIMITS.MAX_POLL_MS}.`
    );
  }
  return number;
}

function assertBoolean(value, name) {
  if (typeof value !== 'boolean') throw new Error(`${name} must be true or false.`);
  return value;
}

function validateConfigInput(input = {}, options = {}) {
  if (input == null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Configuration must be an object.');
  }
  const allowed = ['root', 'pollExportMs', 'pollImportMs', 'autoExport', 'autoImport', 'autoAck'];
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) throw new Error(`Unknown configuration field: ${key}.`);
  }
  const autoAck = String(
    input.autoAck == null ? DEFAULTS.autoAck : input.autoAck
  ).trim().toLowerCase();
  if (!AUTO_ACK_VALUES.includes(autoAck)) {
    throw new Error(`autoAck must be one of ${AUTO_ACK_VALUES.join(', ')}.`);
  }
  const root = assertAbsoluteRoot(
    input.root == null ? defaultRoot(options.documentsPath) : input.root
  );
  return {
    root,
    pollExportMs: assertInterval(
      input.pollExportMs == null ? DEFAULTS.pollExportMs : input.pollExportMs,
      'pollExportMs'
    ),
    pollImportMs: assertInterval(
      input.pollImportMs == null ? DEFAULTS.pollImportMs : input.pollImportMs,
      'pollImportMs'
    ),
    autoExport: assertBoolean(
      input.autoExport == null ? DEFAULTS.autoExport : input.autoExport,
      'autoExport'
    ),
    autoImport: assertBoolean(
      input.autoImport == null ? DEFAULTS.autoImport : input.autoImport,
      'autoImport'
    ),
    autoAck,
  };
}

function resolveFolders(root) {
  const resolved = assertAbsoluteRoot(root);
  return {
    root: resolved,
    inbox: path.join(resolved, FOLDER_NAMES.inbox),
    outbox: path.join(resolved, FOLDER_NAMES.outbox),
    processed: path.join(resolved, FOLDER_NAMES.processed),
    error: path.join(resolved, FOLDER_NAMES.error),
    tmp: path.join(resolved, FOLDER_NAMES.tmp),
  };
}

function isPathInside(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function settingsRowsForConfig(config) {
  return [
    [SETTING_KEYS.root, config.root],
    [SETTING_KEYS.pollExportMs, String(config.pollExportMs)],
    [SETTING_KEYS.pollImportMs, String(config.pollImportMs)],
    [SETTING_KEYS.autoExport, config.autoExport ? 'true' : 'false'],
    [SETTING_KEYS.autoImport, config.autoImport ? 'true' : 'false'],
    [SETTING_KEYS.autoAck, config.autoAck],
  ];
}

module.exports = {
  SETTING_KEYS,
  DEFAULTS,
  LIMITS,
  FOLDER_NAMES,
  AUTO_ACK_VALUES,
  defaultRoot,
  parseTransportSettings,
  validateConfigInput,
  resolveFolders,
  isPathInside,
  settingsRowsForConfig,
};
