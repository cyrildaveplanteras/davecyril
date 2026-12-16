# Automatic Folder Transport for GoldenHope Sync

Date: 2026-12-16
Status: Implemented; disabled in production pending rollout gates
Scope: Phase 4 — automatic packaging, import, and acknowledgment through watched folders

Implementation status (2026-12-16): Tasks 1–10 of
`docs/superpowers/plans/2026-12-16-automatic-folder-transport.md` are complete and
merged on `main`. Automatic transport is delivered disabled; real-data use remains
blocked on the rollout gates in that plan.

## 1. Context

The current synchronization foundation is manual. An operator runs
`npm run sync:exchange -- export`, transfers the `.ghsync` file by email or USB,
then runs `import` and `ack` on the other installation. `sync.enabled` is false
on every installation, including production.

The next phase adds an in-app automatic transport that preserves the offline,
file-based security model. Packages still move through a folder that a person
copies to USB or places on a shared drive. The application removes the repeated
CLI work: it packages eligible events, notices new inbound files, applies them,
and returns clean acknowledgments.

Real member and financial data remain gated. This feature is built behind
`sync.enabled` and is tested only with disposable databases and test data until
the cryptographic review, Katipunan pilot, installer rebuild, and manual UI
checks are complete.

## 2. Goals

- Package eligible outbox events automatically while the app is running.
- Detect, validate, stage, and apply inbound packages from a configured folder.
- Return an acknowledgment automatically only when an inbound package applies
  with zero conflicts and zero rejected events.
- Show an Admin operator what the transport is doing, what is waiting, and what
  needs review.
- Reuse the existing package, envelope, registry, staging, applier, delete, and
  acknowledgment modules without changing their security rules.
- Keep `sync.enabled = false` as the default and require an explicit,
  confirmed Admin action to turn automatic transport on.

## 3. Non-goals

- No internet, email, Gmail, SMTP, IMAP, LAN, VPN, or cloud transport.
- No automatic trust registration or key exchange.
- No automatic conflict resolution.
- No delete or correction events beyond the approved v1 rules.
- No new synchronization schema tables or columns.
- No change to business calculations, UI behavior outside the new
  Synchronization settings tab, roles, or existing data.
- No real-data pilot enablement in this phase.
- No background operation while the Electron app is closed.

## 4. Architecture

### 4.1 New modules

`src/js/sync-transport.js`
: Pure orchestration for one export or import cycle. It receives the pool,
  identity, configuration, and callbacks. It does not own timers or Electron
  state. Responsibilities:

- Resolve the configured root and derived `inbox`, `outbox`, `processed`,
  `error`, and `tmp` folders.
- Resolve eligible peers from `sync_key_registry`.
- Build outbound packages through `sync-outbound`.
- Write envelope files atomically.
- Scan inbound files for stability and read them.
- Unwrap, plan, stage, apply, and acknowledge through the existing modules.
- Move terminal files to `processed` or `error`.
- Return a structured result for logging and UI status.

`src/js/sync-service.js`
: Electron-facing lifecycle wrapper. Responsibilities:

- Read `sync.enabled` and transport settings.
- Start, stop, and restart the polling loops.
- Enforce one export and one import cycle at a time.
- Emit status changes to all BrowserWindows.
- Write a rotating transport log under the Electron userData directory.
- Expose status and manual-run methods to the IPC layer.

`src/js/sync-exchange-service.js`
: Shared command implementations extracted from `scripts/sync-exchange.js`:
  `status`, `identity`, `fingerprint`, `register`, `export`, `import`, `ack`.
  Both the CLI and the automatic service call these functions so behavior
  cannot drift. The CLI keeps its argument parsing and console output.

### 4.2 Existing modules reused unchanged

- `sync-envelope.js` — container, signature, encryption, decryption.
- `sync-package.js` — inner package codec.
- `sync-outbound.js` — outbox selection, routing, package creation, `SENT`.
- `sync-import.js` — manifest and dependency planning.
- `sync-staging.js` — package and inbox staging.
- `sync-applier.js` — transactional application and conflicts.
- `sync-acknowledgment.js` — acknowledgment document creation.
- `sync-ack-import.js` — acknowledgment return import.
- `sync-key-registry-db.js` — active public-key lookup.
- `sync-installation.js` — protected identity and profile.

### 4.3 Main-process integration

`main.js` creates the service after the database and sync bootstrap are ready.
The service starts only when:

1. `sync.enabled` is `true`.
2. The sync schema status is complete.
3. The installation identity is loaded and matches `installation.id`.
4. The installation profile is complete.
5. The configured root exists or can be created.

If any condition fails, the service reports `BLOCKED` with a reason and does not
poll. It never turns `sync.enabled` on by itself.

## 5. Configuration

Configuration lives in `app_settings`. No new table is required.

| Key | Default | Meaning |
|---|---|---|
| `sync.enabled` | `false` | Starts automatic transport when true |
| `sync.transport.root` | `%USERPROFILE%\Documents\GoldenHopeSync` | Root folder |
| `sync.transport.poll_export_ms` | `30000` | Export interval, 5s–300s |
| `sync.transport.poll_import_ms` | `10000` | Import scan interval, 5s–300s |
| `sync.transport.auto_export` | `true` | Package pending events automatically |
| `sync.transport.auto_import` | `true` | Apply valid inbound packages automatically |
| `sync.transport.auto_ack` | `clean` | `clean` or `off` |

Derived folders:

```text
<root>\outbox
<root>\inbox
<root>\processed
<root>\error
<root>\tmp
```

For the default local Documents root, the service may create the root and its
subfolders. For an operator-supplied root, the root must already exist; only the
subfolders are created inside it. A missing removable drive is reported as
`BLOCKED` and is not silently recreated on a different path. Folder paths are
not synchronized between installations.

The settings values are installation-local. They are read at service start and
on every cycle, so a change takes effect without restarting the application.
Interval values are clamped to the allowed range. Invalid values fall back to
the defaults and produce a warning in the status.

## 6. Peer resolution

A peer is an active installation in `sync_key_registry` other than the local
installation.

- A `BRANCH` installation exports to the active `OWNER` installation.
- An `OWNER` installation exports to each active `BRANCH` installation.
- Peer role is derived from the branch row: `MO` is `OWNER`; every other branch
  is `BRANCH`. The local installation is excluded.
- One installation per branch is supported in this phase. If the registry
  contains more than one active installation for the same branch, the transport
  reports `AMBIGUOUS_PEER` and skips that branch rather than guessing.
- A peer must have exactly one active signing key and one active encryption key
  with matching installation, branch, device, and public key. Incomplete peers
  are reported and skipped.
- The service never registers a peer automatically. Registration remains the
  fingerprinted, second-channel procedure in the pilot runbook.

For owner-to-branch export, the existing routing rules decide which events can
travel. Events whose affected members do not all belong to the recipient branch
remain `PENDING`. Owner-local events for Main Office members have no branch
recipient and remain `PENDING`; the UI reports them as local or unroutable but
never discards or acknowledges them.

## 7. Runtime behavior

### 7.1 Startup

1. Read `sync.enabled` and transport settings.
2. If disabled, set status `DISABLED`; no timers and no folder access.
3. If enabled, validate schema, identity, profile, root, and peers.
4. Set status `RUNNING` or `BLOCKED`.
5. Schedule the first export and import passes after a short delay.

### 7.2 Export cycle

1. Skip if `auto_export` is off or another export cycle is running.
2. Resolve peers. For each peer:
   - Call the shared export service with the peer public identity.
   - The existing outbound module locks and marks eligible rows `PACKAGED`,
     writes the envelope through a callback, and records the package.
   - Write to `<root>\tmp\<package-id>.ghsync.part`, flush the file, then rename
     to `<root>\outbox\<branch>-<timestamp>-<package-id>.ghsync`.
   - Call `markPackageSent` only after the rename succeeds.
   - If the file write or rename fails, leave outbox rows `PENDING` where the
     existing transaction allows it and record the error.
3. If there are no eligible rows, do nothing and do not write an empty package.
4. Update status counts and last-export time.

The export interval uses recursive `setTimeout`, not `setInterval`, so a slow
cycle cannot overlap the next one.

### 7.3 Import cycle

1. Skip if `auto_import` is off or another import cycle is running.
2. List regular files in `<root>\inbox` ending in `.ghsync`. Ignore hidden
   files, directories, symlinks, and `.part` files.
3. A file is stable when its size and modification time are unchanged across
   two scans at least two seconds apart. This prevents reading a partially
   copied USB file.
4. For each stable file:
   - Read the buffer and compute SHA-256.
   - Unwrap with the local encryption key.
   - Load the active registry and plan the import.
   - If the plan fails, move the file to `error` with a sidecar `.error.txt`
     containing the reason. Do not write business rows.
   - If the package is an acknowledgment, import it through the existing
     acknowledgment path. A successful import moves the file to `processed`.
   - If the package is a business package, stage it, then apply it in one
     transaction. The existing applier enforces ownership, append-only,
     version, and unique-reference rules.
   - If application succeeds, leave the package at `IMPORTED` (or `ACKED` when
     the applier says so) and move the file to `processed`.
   - If the file is a duplicate, the existing idempotency rules make the
     operation a no-op; still move it to `processed`.
5. Never modify or delete the only copy of a failed file. Move it to `error`.
6. Update status counts and last-import time.

### 7.4 Acknowledgment cycle

After a business package applies, the service reads the package outcome counts.

- If `appliedCount > 0`, `conflictCount = 0`, and `rejectedCount = 0`, and
  `auto_ack` is `clean`, build the acknowledgment, package it to the original
  sender, write it atomically to the outbox, and mark it `SENT`.
- If any conflict or rejection exists, do not acknowledge automatically. The
  package remains `IMPORTED`; the UI shows it as awaiting review.
- If `auto_ack` is `off`, never acknowledge automatically.
- Rebuilding an acknowledgment for an already acknowledged package is
  idempotent. A failed acknowledgment write is retried on the next import or
  acknowledgment pass; no duplicate acknowledgment row is created.

The acknowledgment package is written to the same outbox folder and follows the
same transfer procedure as a business package.

### 7.5 Terminal file handling

- `processed` keeps successfully handled envelopes for audit. Files are grouped
  by date: `<root>\processed\YYYY-MM-DD\`.
- `error` keeps rejected files and a sidecar reason file.
- The service never deletes package files automatically. Retention remains an
  operational decision under the five-year package policy.
- Moving a file across volumes uses copy, flush, and unlink. A failed move is
  logged and retried; the source file stays in place.

## 8. Status model

The service exposes one status object to the UI:

```json
{
  "state": "DISABLED",
  "reason": null,
  "startedAt": null,
  "lastExportAt": null,
  "lastImportAt": null,
  "lastError": null,
  "installation": { "role": "OWNER", "branchCode": "MO", "deviceId": "OWNER-MO-01" },
  "folders": { "root": "...", "inbox": "...", "outbox": "...", "processed": "...", "error": "..." },
  "peers": [],
  "outbox": { "PENDING": 0, "PACKAGED": 0, "SENT": 0, "ACKED": 0, "FAILED": 0 },
  "packages": { "RECEIVED": 0, "IMPORTED": 0, "ACKED": 0, "REJECTED": 0 },
  "conflicts": 0,
  "pendingAcks": 0,
  "unroutablePending": 0
}
```

States: `DISABLED`, `STARTING`, `RUNNING`, `DEGRADED`, `BLOCKED`, `STOPPING`.
`DEGRADED` means the service is running but at least one peer or folder is
failing. Status is in memory and is rebuilt on restart; persistent facts come
from the sync tables.

## 9. Operator UI

Add a new `Synchronization` tab under Settings. It is visible only to users with
the existing `Admin` role. No new role is introduced.

The tab contains:

- Status card: state, reason, installation profile, last export/import, last
  error.
- Enable/disable control. Enabling requires a confirmation that names the
  cryptographic-review and pilot gates and requires the operator to type
  `ENABLE`. Disabling stops the service immediately.
- Folder root field with a browse button and derived folder paths. The folder
  must exist or be creatable; the UI does not silently switch drives.
- Interval inputs for export and import, bounded to 5–300 seconds.
- Checkboxes for automatic export and automatic import. Auto-acknowledgment is
  shown as `Clean imports only` and can be turned off.
- Peer table: branch, role, device, key ids, status, last package.
- Counts: outbox by status, packages by status, pending acknowledgments,
  conflicts, unroutable pending events.
- Recent activity list from the transport log, limited to the last 50 entries.
- Buttons: `Run export now`, `Scan inbox now`, `Open outbox`, `Open inbox`,
  `Open error folder`.
- A link to the pilot runbook and a warning that real-data exchange remains
  gated.

No existing page layout or business screen changes. The tab is additive and
uses the existing Settings card, table, button, and form styles. The settings
IPC allowlist is not widened; synchronization uses dedicated handlers with
Admin checks.

## 10. IPC surface

All handlers require an authenticated session. Configuration, start/stop, and
all read-only synchronization status handlers require the existing `Admin`
role in this phase. No new role is introduced.

- `sync:transport:status`
- `sync:transport:getConfig`
- `sync:transport:saveConfig`
- `sync:transport:setEnabled`
- `sync:transport:runExport`
- `sync:transport:scanInbox`
- `sync:transport:listPeers`
- `sync:transport:listRecent`
- `sync:transport:openFolder`

Handlers validate keys, types, ranges, and paths. They return masked errors, not
raw SQL or stack traces. The service emits `sync:transport:status-changed` to
all windows after each cycle.

## 11. Manual CLI behavior

The CLI remains the recovery and diagnostic tool.

- `status`, `identity`, and `fingerprint` remain available while automatic
  transport is enabled.
- `export`, `ack`, and `import --apply` refuse to run while
  `sync.enabled = true`, preserving the single-writer rule and preventing
  duplicate packaging.
- With `sync.enabled = false`, all existing CLI commands behave as they do
  today.
- The CLI and UI share the same service functions; neither bypasses validation,
  registry checks, or the delete gate.

## 12. Error handling and observability

- A transport log is written to
  `%APPDATA%\goldenhope-app\logs\sync-transport.log`.
- Rotate at 5 MiB, keep five files.
- Log timestamps, package ids, peer installation ids, event counts, statuses,
  file names, and error messages. Never log payloads, private keys, passphrases,
  or full public identity bundles.
- Per-cycle errors do not stop the service. A folder root that disappears
  produces `DEGRADED`/`BLOCKED` and is retried.
- A malformed inbound file never blocks other files; each file is isolated.
- A failed export leaves rows `PENDING` where the existing transaction can; a
  failed acknowledgment leaves the package `IMPORTED` with a pending ack.
- The service exposes the last error and a timestamp in the status object.

## 13. Security and safety rules

- Default `sync.enabled = false`; the service never enables it.
- No automatic key registration or trust-on-first-use.
- No private key leaves the protected identity file.
- No business package is acknowledged automatically unless the clean-import
  condition is met.
- No automatic conflict resolution, delete, or correction.
- No package is applied until envelope, signature, sender trust, recipient
  scope, schema, dependency, and size checks pass.
- One export and one import at a time; the service uses an in-process mutex and
  checks the database state before each step.
- File paths are normalized and constrained to the configured root. Symlinks
  and non-regular files are skipped.
- Atomic writes use a temporary file and rename; partial files are never
  presented as packages.
- The UI warning and confirmation are not a substitute for the external review
  and pilot gates; they are an additional barrier against accidental
  enablement.

## 14. Testing

### 14.1 Unit tests

- Configuration defaults, range clamping, and invalid values.
- Folder derivation, root availability, and path traversal rejection.
- File stability: growing file, stable file, hidden file, symlink, `.part`.
- Peer resolution: owner, branch, self-exclusion, ambiguous branch, incomplete
  registry row.
- Atomic write: successful rename, failed rename leaves no final file.
- Terminal moves: processed, error, cross-volume fallback.
- Auto-ack predicate: clean, conflicts, rejections, zero events, auto-ack off.
- Status object and state transitions.
- Log redaction: no private keys or payloads.

### 14.2 Integration tests

Use disposable databases and temporary folders. Never touch `goldenhope_db` or
real userData.

1. Branch exports a test member package; owner imports it; clean ack returns;
   branch imports the ack; outbox rows become `ACKED`.
2. Owner exports a branch-scoped renewal package; branch applies it.
3. Invalid envelope moves to `error` and writes no business rows.
4. Duplicate package is a no-op and is archived once.
5. Conflicted package applies with conflict rows and does not auto-ack.
6. Rejected event package does not auto-ack.
7. Service restart does not duplicate packages or acknowledgments.
8. Flag off produces no timers, folder writes, or package rows.
9. Missing folder root reports `BLOCKED` without throwing.
10. Manual CLI write commands refuse while the flag is true.

### 14.3 Electron smoke

- Settings tab is visible to Admin and hidden from Encoder.
- Enable confirmation requires the typed word and writes the flag only after
  confirmation.
- Status changes propagate to the renderer.
- Manual-run buttons call the service and report errors without crashing.
- Existing login, dashboard, member, and remittance smoke checks still pass.

### 14.4 Regression

Run the full existing suite (1,196 checks at the last baseline) plus the new
transport tests. Any existing sync, installation, numbering, delete, or
Electron smoke failure blocks completion.

## 15. Rollout

1. Implement behind `sync.enabled = false`; do not enable production.
2. Test with disposable databases and temporary folders.
3. Rebuild the Windows installer only after code and tests pass.
4. Keep the production flag false through the external review and KAT pilot.
5. After the review, pilot acceptance, installer rebuild, and owner
   authorization, enable automatic transport on the pilot installations first.
6. Observe outbox growth, package failures, conflicts, and acknowledgments
   before enabling any other branch.

## 16. Acceptance criteria

- With the flag false, there is no polling, folder access, or automatic package
  activity.
- With the flag true and two provisioned installations, a test-data package
  moves from outbox to inbox, applies, returns a clean acknowledgment, and
  closes the sender's outbox.
- Conflicts and rejections stop automatic acknowledgment and appear in the UI.
- Invalid or duplicate files are handled without duplicate business rows or
  data loss.
- No private key or payload is written to logs or UI.
- The Admin/Encoder permission model, existing business UI, calculations, and
  data are unchanged outside the new tab.
- Existing regression tests pass.

## 17. Risks and limitations

- The app must be open for automatic transport to run.
- A USB or network folder can disappear or be locked; status and retries cover
  this, but the operator must restore the path.
- Owner-local events remain pending because there is no owner-to-owner peer.
- One installation per branch is supported; multiple installations per branch
  are reported as ambiguous.
- Outbox rows become `PACKAGED` on the first package, so one event cannot be
  sent to multiple branch recipients.
- Auto-acknowledgment reports results but does not resolve conflicts.
- This phase does not open the real-data gate; the external cryptographic
  review and Katipunan pilot remain mandatory.
