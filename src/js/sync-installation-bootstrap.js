// Startup bootstrap for the per-installation sync identity.
//
// The main process calls bootstrapSyncInstallation() after migrations. The
// bootstrap is deliberately conservative:
//
//   - an existing identity file is only loaded and checked; it is never
//     replaced, even when it is corrupt or cannot be decrypted;
//   - a missing identity is created only when the installation profile is
//     present in app_settings AND the explicit one-shot
//     sync.installation.provision flag is "true";
//   - after creation the flag is cleared, so deleting the identity file can
//     never silently mint replacement keys that the owner registry does not
//     know about;
//   - business sync stays untouched. This bootstrap only makes the local
//     identity available for later phases; sync.enabled remains false.
//
// Profile settings (normally written by the provisioning command):
//
//   sync.installation.role        OWNER | BRANCH
//   sync.installation.branch_id   branches."Id"
//   sync.installation.branch_code branches."Code"
//   sync.installation.device_id   stable device id
//   sync.installation.provision   "true" for exactly one startup
//
// On the load path, any missing non-secret profile row is restored from the
// identity file so the outbox writer always knows the local branch.
//
// The module takes the pool, userData path, safeStorage adapter, and passphrase
// as arguments so it can be tested without Electron and without a real DB.

const fs = require('fs');
const installation = require('./sync-installation');

const SETTING_KEYS = {
  role: 'sync.installation.role',
  branchId: 'sync.installation.branch_id',
  branchCode: 'sync.installation.branch_code',
  deviceId: 'sync.installation.device_id',
  provision: 'sync.installation.provision',
};

const PROFILE_SETTING_KEYS = Object.values(SETTING_KEYS);
const OPTION_KEYS = ['pool', 'userDataPath', 'safeStorage', 'passphrase', 'logger'];

function log(logger, level, message) {
  if (!logger) return;
  const fn = logger[level];
  if (typeof fn === 'function') {
    try { fn.call(logger, message); } catch (_) { /* logging must never fail startup */ }
  }
}

function errorMessage(error) {
  return error && error.message ? error.message : String(error);
}

async function readSettings(pool, keys) {
  const placeholders = keys.map(() => '?').join(',');
  const [rows] = await pool.execute(
    `SELECT "SettingKey","SettingValue" FROM app_settings WHERE "SettingKey" IN (${placeholders})`,
    keys
  );
  const values = {};
  for (const row of rows) values[row.SettingKey] = row.SettingValue;
  return values;
}

async function writeSetting(pool, key, value) {
  await pool.execute(
    'INSERT INTO app_settings ("SettingKey","SettingValue") VALUES (?,?) '
      + 'ON CONFLICT ("SettingKey") DO UPDATE SET "SettingValue" = EXCLUDED."SettingValue"',
    [key, value]
  );
}

// The profile is needed by the outbox writer, not just by first-time
// provisioning. If an older installation still has the identity file but lost
// the non-secret profile rows, restore only the missing keys from the loaded
// identity. Never overwrite a value that exists.
async function backfillProfileSettings(pool, identity) {
  const current = await readSettings(pool, PROFILE_SETTING_KEYS);
  const entries = [
    [SETTING_KEYS.role, identity.role],
    [SETTING_KEYS.branchId, identity.branchId],
    [SETTING_KEYS.branchCode, identity.branchCode],
    [SETTING_KEYS.deviceId, identity.deviceId],
  ];
  for (const [key, value] of entries) {
    if (value == null || String(value).trim() === '') continue;
    if (current[key] != null && String(current[key]).trim() !== '') continue;
    await pool.execute(
      'INSERT INTO app_settings ("SettingKey","SettingValue") VALUES (?,?) '
        + 'ON CONFLICT ("SettingKey") DO NOTHING',
      [key, String(value)]
    );
  }
}

function readProfile(settings) {
  const text = (value) => (value == null ? '' : String(value).trim());
  return {
    role: text(settings[SETTING_KEYS.role]).toUpperCase(),
    branchId: text(settings[SETTING_KEYS.branchId]),
    branchCode: text(settings[SETTING_KEYS.branchCode]).toUpperCase(),
    deviceId: text(settings[SETTING_KEYS.deviceId]),
    provision: text(settings[SETTING_KEYS.provision]).toLowerCase() === 'true',  };
}

function profileMismatches(identity, profile) {
  const mismatches = [];
  if (profile.role && identity.role !== profile.role) mismatches.push('role');
  if (profile.branchId && String(identity.branchId) !== profile.branchId) mismatches.push('branch_id');
  if (profile.branchCode && identity.branchCode !== profile.branchCode) mismatches.push('branch_code');
  if (profile.deviceId && identity.deviceId !== profile.deviceId) mismatches.push('device_id');
  return mismatches;
}

function safeStorageUsable(safeStorage) {
  if (!safeStorage || typeof safeStorage.isEncryptionAvailable !== 'function') return false;
  try {
    if (!safeStorage.isEncryptionAvailable()) return false;
  } catch (_) {
    return false;
  }
  // On Linux, Electron can fall back to a plaintext-ish backend. Treat it as
  // unavailable so the caller uses the passphrase encryption path instead.
  if (typeof safeStorage.getSelectedStorageBackend === 'function') {
    try {
      if (safeStorage.getSelectedStorageBackend() === 'basic_text') return false;
    } catch (_) { /* not Linux or backend not queryable */ }
  }
  return true;
}

function publicResult(fields) {
  return { businessSyncEnabled: false, ...fields };
}

async function bootstrapSyncInstallation(options = {}) {
  for (const key of Object.keys(options)) {
    if (!OPTION_KEYS.includes(key)) throw new Error(`Unknown bootstrap option: ${key}.`);
  }
  const { pool, userDataPath, safeStorage, passphrase, logger } = options;
  if (!pool || typeof pool.execute !== 'function') {
    throw new Error('pool is required.');
  }
  if (typeof userDataPath !== 'string' || userDataPath.length === 0) {
    throw new Error('userDataPath is required.');
  }
  if (passphrase != null && typeof passphrase !== 'string') {
    throw new Error('passphrase must be a string when supplied.');
  }

  const identityFile = installation.identityPath(userDataPath);
  let settings;
  try {
    settings = await readSettings(pool, [...PROFILE_SETTING_KEYS, 'installation.id', 'sync.enabled']);
  } catch (error) {
    return publicResult({
      ok: false,
      status: 'settings-unavailable',
      identityFile,
      reason: errorMessage(error),
    });
  }
  const businessSyncEnabled = String(settings['sync.enabled'] ?? 'false').toLowerCase() === 'true';

  const installationId = String(settings['installation.id'] ?? '').trim().toLowerCase();
  if (!installationId) {
    return publicResult({
      ok: false,
      status: 'installation-id-missing',
      identityFile,
      reason: 'app_settings["installation.id"] is not set.',
    });
  }

  const profile = readProfile(settings);

  if (fs.existsSync(identityFile)) {
    let envelope;
    try {
      envelope = installation.readIdentityFile(identityFile);
    } catch (error) {
      log(logger, 'error', `sync identity file is unreadable: ${errorMessage(error)}`);
      return publicResult({
        ok: false,
        status: 'unreadable',
        identityFile,
        reason: errorMessage(error),
      });
    }

    if (envelope.protection === 'passphrase' && !passphrase) {
      return publicResult({
        ok: false,
        status: 'passphrase-required',
        identityFile,
        reason: 'The identity file is passphrase-protected.',
      });
    }
    if (envelope.protection === 'safeStorage' && !safeStorageUsable(safeStorage)) {
      return publicResult({
        ok: false,
        status: 'safe-storage-unavailable',
        identityFile,
        reason: 'The identity file is protected by the OS credential store, which is unavailable.',
      });
    }

    let loaded;
    try {
      loaded = installation.loadInstallationIdentity(identityFile, { safeStorage, passphrase });
    } catch (error) {
      log(logger, 'error', `sync identity file could not be decrypted: ${errorMessage(error)}`);
      return publicResult({
        ok: false,
        status: 'unreadable',
        identityFile,
        reason: errorMessage(error),
      });
    }

    const identity = loaded.identity;
    if (identity.installationId !== installationId) {
      return publicResult({
        ok: false,
        status: 'installation-mismatch',
        identityFile,
        reason: 'The identity file belongs to a different installation id than app_settings.',
        expectedInstallationId: installationId,
        actualInstallationId: identity.installationId,
      });
    }

    const mismatches = profileMismatches(identity, profile);
    if (mismatches.length > 0) {
      return publicResult({
        ok: false,
        status: 'profile-mismatch',
        identityFile,
        reason: `The identity file does not match the configured profile (${mismatches.join(', ')}).`,
        mismatches,
      });
    }

    // Restore missing non-secret profile rows for older installations. The
    // identity file is authoritative; existing settings are never changed.
    try {
      await backfillProfileSettings(pool, identity);
    } catch (error) {
      log(logger, 'warn', `sync profile settings could not be completed: ${errorMessage(error)}`);
    }

    return publicResult({
      ok: true,
      status: 'loaded',
      created: false,
      identityFile,
      protection: loaded.protection,
      businessSyncEnabled,
      identity: installation.describeInstallation(identity),
    });
  }

  const missingProfile = [];
  if (!profile.role) missingProfile.push(SETTING_KEYS.role);
  if (!profile.branchId) missingProfile.push(SETTING_KEYS.branchId);
  if (!profile.branchCode) missingProfile.push(SETTING_KEYS.branchCode);
  if (!profile.deviceId) missingProfile.push(SETTING_KEYS.deviceId);
  if (missingProfile.length > 0) {
    return publicResult({
      ok: false,
      status: 'profile-missing',
      identityFile,
      reason: `Installation profile is incomplete: ${missingProfile.join(', ')}.`,
      missing: missingProfile,
    });
  }

  if (!profile.provision) {
    return publicResult({
      ok: false,
      status: 'not-provisioned',
      identityFile,
      reason: `Set ${SETTING_KEYS.provision}="true" once to create the installation identity.`,
    });
  }

  const branchId = Number(profile.branchId);
  if (!installation.ROLES.includes(profile.role) || !Number.isInteger(branchId) || branchId < 1) {
    return publicResult({
      ok: false,
      status: 'profile-invalid',
      identityFile,
      reason: 'The installation profile contains an invalid role or branch id.',
    });
  }

  let branch;
  try {
    const [rows] = await pool.execute(
      'SELECT "Id","Code","Name" FROM branches WHERE "Id" = ?',
      [branchId]
    );
    branch = rows[0] || null;
  } catch (error) {
    return publicResult({
      ok: false,
      status: 'settings-unavailable',
      identityFile,
      reason: errorMessage(error),
    });
  }
  if (!branch) {
    return publicResult({
      ok: false,
      status: 'branch-not-found',
      identityFile,
      reason: `Branch Id ${profile.branchId} does not exist.`,
    });
  }
  if (String(branch.Code).toUpperCase() !== profile.branchCode) {
    return publicResult({
      ok: false,
      status: 'branch-not-found',
      identityFile,
      reason: `Branch Id ${profile.branchId} is "${branch.Code}", not "${profile.branchCode}".`,
    });
  }

  let identity;
  try {
    identity = installation.createInstallationIdentity({
      installationId,
      role: profile.role,
      branchId,
      branchCode: profile.branchCode,
      deviceId: profile.deviceId,
    });
  } catch (error) {
    return publicResult({
      ok: false,
      status: 'profile-invalid',
      identityFile,
      reason: errorMessage(error),
    });
  }

  let saved;
  try {
    saved = installation.saveInstallationIdentity(identityFile, identity, {
      safeStorage: safeStorageUsable(safeStorage) ? safeStorage : undefined,
      passphrase,
    });
  } catch (error) {
    log(logger, 'error', `sync identity file could not be written: ${errorMessage(error)}`);
    return publicResult({
      ok: false,
      status: 'identity-write-failed',
      identityFile,
      reason: errorMessage(error),
    });
  }

  // The file now exists, so a crash before this write is harmless: the next
  // startup takes the load path. If this write fails, provisioning remains
  // armed but the existing file still wins, so keys are never replaced.
  try {
    await writeSetting(pool, SETTING_KEYS.provision, 'false');
  } catch (error) {
    log(logger, 'warn', `sync identity provision flag could not be cleared: ${errorMessage(error)}`);
  }

  return publicResult({
    ok: true,
    status: 'created',
    created: true,
    identityFile,
    protection: saved.protection,
    businessSyncEnabled,
    identity: installation.describeInstallation(identity),
  });
}

module.exports = {
  SETTING_KEYS,
  PROFILE_SETTING_KEYS,
  readProfile,
  bootstrapSyncInstallation,
};
