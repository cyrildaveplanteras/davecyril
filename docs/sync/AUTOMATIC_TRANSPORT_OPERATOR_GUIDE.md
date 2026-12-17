# Automatic Folder Transport Operator Guide

GoldenHope can exchange synchronization packages automatically through a watched
folder on the same machine, a shared network folder, or a USB drive. It is still
file-based and offline: there is no server, mailbox, or background cloud
connection. The application only watches and writes folders while it is open.

> **Gated feature.** Automatic transport is delivered disabled. Real member and
> financial data must not be exchanged until the qualified external
> cryptographic/key-management review is closed with its findings resolved or
> accepted, the Windows installer is rebuilt from the reviewed source, and the
> Katipunan test-data pilot is signed off. `sync.enabled` remains `false` until
> the owner authorizes enablement in writing.

## 1. Preconditions

Before enabling automatic transport on any installation:

1. The cryptographic/key-management review packet in
   `docs/sync/CRYPTO_KEY_MANAGEMENT_REVIEW.md` is closed. Findings KM-02,
   KM-03, KM-04, KM-06, KM-08, KM-10, KM-11, KM-13 through KM-17, KM-19, and
   KM-20 are resolved or formally accepted by the owner.
2. The installer under `release/` has been rebuilt from the final reviewed
   source. A post-hardening build exists (`GoldenHope-Setup-1.4.13.exe`,
   unsigned, built 2026-12-17 from `49a1cf4`); rebuild it if the review or
   pilot changes code, and do not deploy it before the gates in this section
   close.
3. The sync schema is installed (`sync.schema.enabled = true`) and the
   installation identity is present.
4. Both installations have exchanged and fingerprinted public identity bundles
   over a second channel, and each has registered the other's public keys.
5. The Katipunan two-installation test-data pilot is complete and signed off.
6. A verified database backup exists on both installations.
7. The Admin and Encoder UI click-through is complete, including the manual
   renewal save.

## 2. Folder layout

The default root is `%USERPROFILE%\Documents\GoldenHopeSync`. The service derives
five folders under the root:

| Folder | Purpose |
| --- | --- |
| `inbox` | Packages copied in from the other installation. The service only reads files here. |
| `outbox` | Packages created by this installation, ready to carry to the other installation. |
| `processed` | Imported inbound packages, archived by local date (`YYYY-MM-DD`). |
| `error` | Rejected inbound packages, archived by local date with an `.error.txt` sidecar. |
| `tmp` | Durable partial writes. Files here are recovered, not imported. |

A custom root can be selected in Settings, but it must already exist. The service
never creates a custom root; a missing custom root stops transport with a
`BLOCKED` status.

## 3. USB or shared-folder transfer procedure

1. On the sending installation, confirm the package is in `outbox`. The package
   is complete only when it appears there; `.part` files in `tmp` are not ready.
2. Copy the `.ghsync` file to the USB drive or shared folder. Do not rename it.
3. Carry the USB drive to the receiving installation and copy the file into that
   installation's `inbox`. Keep the original name.
4. Wait for the import interval (10 seconds by default), or use **Scan inbox
   now** in Settings. The file moves to `processed` when imported, or to `error`
   with a sidecar when rejected.
5. Copy the acknowledgment package from the receiver's `outbox` back to the
   sender's `inbox` using the same procedure. The sender's original package and
   outbox events close as `ACKED`.
6. Eject the USB drive safely and verify the file digest after each transfer.

The application does not delete packages from `outbox`; archive or remove copied
files according to the pilot evidence-retention instructions after closure.

## 4. Enable and configure

1. Log in as an Admin.
2. Open **Settings > Synchronization**.
3. Review the installation profile, peer list, and warnings. Resolve any warning
   before enabling.
4. Set the shared folder root, export interval (5–300 seconds), import interval
   (5–300 seconds), automatic export/import, and clean-import acknowledgment.
5. Click **Save Configuration**.
6. Type `ENABLE` exactly in the confirmation box, then click **Enable Transport**.
7. Confirm the status badge changes to `Running` (or `Degraded` when a peer needs
   attention).

Enabling writes `sync.enabled = true`. Disabling stops the timers immediately and
writes `sync.enabled = false`. Both actions are recorded in the audit log.

## 5. What runs automatically

While the application is open and `sync.enabled = true`:

- **Export cycle (default every 30 seconds):** a branch packages its eligible
  events for the Main Office owner. The owner packages events for each resolved
  branch separately. Every package is written to `outbox`.
- **Import cycle (default every 10 seconds):** stable files in `inbox` are
  verified, staged, applied, and archived. Files are only considered stable
  after two consecutive scans.
- **Clean-import acknowledgment:** when `auto_ack = clean`, an inbound business
  package is acknowledged automatically only when it applied at least one event
  and has no conflicts, rejections, or remaining events. A conflict, rejection,
  duplicate, or empty apply leaves the acknowledgment pending for operator
  review.
- **Acknowledgment retry:** a clean inbound package that is waiting for an
  outbound acknowledgment package is retried on later import cycles.
- **Created-package recovery:** outbound rows left as `CREATED` after a partial
  write or rename are finished at startup and before exports continue.

Transport never opens a network connection, never reads a mailbox, and never runs
while the application is closed.

## 6. Status meanings and operator actions

| Status | Meaning | Operator action |
| --- | --- | --- |
| `Disabled` | `sync.enabled` is false, or an Admin disabled transport. | None. Enable only after the gates clear. |
| `Starting` | Settings, schema, identity, and folders are being checked. | Wait for the next status refresh. |
| `Running` | Timers are active and the last cycle completed without a peer warning. | None. Monitor counts. |
| `Degraded` | Transport works, but a peer warning or the last cycle failed. | Read the reason and recent activity; fix the peer, folder, or database issue. |
| `Blocked` | Missing schema, missing identity, missing custom root, or an identity mismatch. | Correct the blocker, then disable and re-enable transport. |
| `Stopping` | Shutdown in progress. | None. |

Peer warnings include:

- `INCOMPLETE_PEER` — the registered installation lacks exactly one signing or
  encryption key.
- `INCONSISTENT_PEER` — registry rows disagree on branch or device.
- `UNKNOWN_BRANCH` — the registry branch id is not in the local `branches` table.
- `SAME_ROLE_PEER` — two owner installations, or two branch installations for
  the same role, were registered.
- `AMBIGUOUS_PEER:<code>` — more than one installation claims the same branch.
- `AMBIGUOUS_OWNER_PEER:MO` — more than one owner installation is registered.

The service reports and skips ambiguous or incomplete peers. It never
auto-registers a peer and never guesses which installation is correct.

## 7. Conflicts, pending acknowledgments, and unroutable events

- **Conflict:** the inbound event stays in `sync_inbox` as `CONFLICT`, the
  package stops at `IMPORTED`, and the conflict is recorded in `sync_conflicts`
  with `resolution = 'PENDING'`. No acknowledgment is sent automatically. Review
  the conflict in the existing conflict workflow before resolving it.
- **Rejected event:** the package is not acknowledged automatically. Inspect the
  rejection reason in the package or staging records.
- **Pending acknowledgment:** an inbound business package that is clean but has
  no acknowledgment row, or an `ACKED` package whose outbound acknowledgment
  package is missing, is retried by the acknowledgment pass. The Settings tab
  shows the pending count.
- **Unroutable pending event:** on the owner, an event whose affected branch is
  unknown, incomplete, or has no registered peer cannot be packaged. It stays
  `PENDING` and is counted as unroutable. Do not enable transport for real data
  while this count is above zero.
- **Owner-local events:** events that affect only Main Office members have no
  branch recipient and remain `PENDING` by design.

Known limitations that remain design gaps:

- Cross-branch remittance handling is not automatic.
- Remittance DELETE events are not synchronized automatically.

Do not work around either gap by editing sync tables or deleting rows manually.

## 8. Disable and roll back

1. Open **Settings > Synchronization** and click **Disable Transport**. Confirm
   the dialog. Timers stop immediately and `sync.enabled` becomes `false`.
2. Close the application. Pending outbox events stay queued; no files are
   deleted.
3. If the pilot must be rolled back, restore the pre-pilot database backups with
   `pg_restore` after verifying each dump with `pg_restore --list`.
4. Do not delete individual sync or business rows to repair a failed run.
5. Re-run the normal business smoke tests and `npm run sync:exchange -- status`
   before resuming.

Restoring a backup from **Settings > Backup & Restore** stops transport before
the database pool is replaced and restarts it against the restored database, so
the stored `sync.enabled` value takes effect again. Do not toggle transport while
a restore is running.

## 9. CLI rules while automatic transport is enabled

The CLI remains the recovery and diagnostic tool. While `sync.enabled = true`:

- `export`, `ack`, and `import --apply` refuse to run. Use the Settings tab or
  disable transport first.
- Read-only diagnostics such as `status`, `identity`, and `fingerprint` remain
  available.
- Key registration must be completed before transport is enabled. Re-running
  `register` with a verified bundle is idempotent.

## 10. Logs

The service writes `%APPDATA%\goldenhope-app\logs\sync-transport.log`. The log
rotates at approximately 5 MB and keeps up to five rotated files. It records
state changes, cycle counts, package ids, and sanitized error messages. It never
contains payload contents, private keys, or passphrases. The Settings tab shows
the most recent 50 lines.

## 11. Pilot test-data checklist

Run this on two disposable installations (owner `MO` and branch `KAT`) with test
data only:

1. Confirm `sync.enabled = false` on both installations before starting.
2. Register the peer public keys after fingerprint verification.
3. Enable transport on both installations and confirm `Running`.
4. Create one clearly named KAT test member and confirm the outbox event is
   `PENDING`, then packaged and `SENT`.
5. Confirm one package file appears in the owner `outbox` for KAT and one for
   every other resolved branch; confirm owner-local events stay `PENDING`.
6. Copy the KAT package to the owner `inbox`, wait for the import, and verify the
   member applies exactly once with the same AF number and KAT ownership.
7. Confirm the owner returns one acknowledgment package, the inbound package
   becomes `ACKED`, and the acknowledgement is stored.
8. Copy the acknowledgment to KAT and confirm the original package and outbox
   events close as `ACKED`.
9. Re-import the same business and acknowledgment files and confirm no duplicate
   member, package, acknowledgment, or outbox closure is created.
10. Create a deliberate duplicate AF number on both sides, export the branch
    member, and confirm the owner records one `PENDING` conflict and sends no
    acknowledgment.
11. Place an invalid `.ghsync` file in `inbox` and confirm it moves to `error`
    with a sidecar and does not block later imports.
12. Simulate an acknowledgment write failure, confirm the package stays pending,
    then confirm the acknowledgment retry creates exactly one replacement file.
13. Disable transport on both installations and confirm the timers stop and
    `sync.enabled = false`.
14. Capture evidence: package ids, file names, SHA-256 digests, applied/conflict/
    rejected counts, acknowledgment ids, status screenshots, log excerpts, and
    the audit rows for enable/disable.
