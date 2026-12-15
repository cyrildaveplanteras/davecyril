# GoldenHope Sync — Phase 0 Decision Register

Status: **Approved for implementation**
Approval date: **2026-12-11**
Approval basis: owner instruction in the OpenCode session to proceed with the named branches and delegate the remaining Phase 0 inputs.

This register records the decisions that the synchronization implementation depends on. It does not authorize member or financial data exchange by itself; the security review gate at the end still applies.

## 1. Branch register

| Branch | Code | Database Id | Role | Notes |
|---|---|---:|---|---|
| Main Office | `MO` | 1 | Owner / existing data | Existing 3,320 members and all existing financial records remain here. |
| Katipunan Branch | `KAT` | 2 | Pilot branch | First branch installation to be provisioned. |
| Manukan Branch | `MAN` | 3 | Branch | Provisioned after the pilot. |
| Sindangan Branch | `SIN` | 4 | Branch | Provisioned after the pilot. |

- Codes are uppercase, 1–10 letters/digits, and unique. `KAT` follows the example in the approved architecture document.
- Codes become permanent once a new-format AF or remittance number is issued. Before that cutover, a code change requires an owner-approved decision-register update.
- No existing member, remittance, detail, renewal, commission, or deduction was reassigned to a new branch. The new branches start empty until real branch data is entered or transferred under an approved policy.
- Branch addresses and contact numbers are intentionally blank until supplied; they are display data only.

## 2. Owner installation and pilot

| Item | Decision |
|---|---|
| Owner installation | Current owner machine at Main Office (`MO`, Id 1) |
| Owner role | Existing `Admin` role; no new role |
| Owner device id | `OWNER-MO-01` |
| Owner installation id | `406bdfc9-dbaa-4c97-a396-12cbd4eb3381` |
| Owner Admin user | User Id 1 (`admin`) |
| Pilot branch | Katipunan (`KAT`, Id 2) |
| Pilot device id | `BRANCH-KAT-01` when the pilot machine is provisioned |
| Business sync | Disabled: `sync.enabled = false` |

User accounts remain local to each installation. Branch users are not synchronized. Branch Manager and Encoder permissions are unchanged.

## 3. Numbering

- New AF format: `GH-{BRANCH}-{00001}`.
- New remittance format: `REM-{BRANCH}-{YYYYMM}-{0001}`.
- Sequences are branch-local and allocated transactionally through `sync_counters` in the same transaction as the business insert.
- Historical AF and remittance numbers are immutable and are never parsed for renumbering. Legacy numeric AF values and `REM-YYYYMM-NNNN` values remain exactly as recorded.
- The write path is wired: new members and remittances receive a branch-format number when `sync.schema.enabled` is true and the branch profile is complete. Legacy numeric AF values and `REM-YYYYMM-NNNN` values are never rewritten.
- The member form previews the next number without consuming it (`peekAfNo`). The authoritative allocation runs inside the member insert transaction. A manually entered legacy AF number is preserved; a value already in branch format is re-allocated so two encoders can never store the same number.
- New remittances allocate `REM-{BRANCH}-{YYYYMM}-{0001}` inside the remittance transaction. Existing remittances are never renumbered.

## 4. Installation keys and registry

- Each installation generates one Ed25519 signing key and one X25519 encryption key.
- Private keys are protected with Electron `safeStorage`. A passphrase fallback (scrypt + AES-256-GCM) is available when the OS credential store is unavailable.
- Private keys never leave the installation and are never emailed, logged, or placed in a package.
- Public halves are exchanged as a `goldenhope-public-identity` bundle and registered by the owner in `sync_key_registry`.
- The owner registry is authoritative for sender trust, revocation, validity, branch, and installation identity.
- A key id is bound to its public key, branch, device, and purpose. Re-registration cannot rebind it; revocation is not silently reversed.
- Rotation and revocation require an owner-approved procedure. Old public keys remain for historical package verification.

### Owner public keys

| Purpose | Algorithm | Key id |
|---|---|---|
| Signing | Ed25519 | `ed25519-82b2acb9e3eb58cd7a3b8b02e571589a` |
| Encryption | X25519 | `x25519-7d67f4c8cb0792dbf9b29f5d99f17f3f` |

Owner public identity bundle: `C:\Users\Hp\OneDrive\Documents\GoldenHopeSync\owner-public-identity.json`

The owner private identity remains only in `C:\Users\Hp\AppData\Roaming\goldenhope-app\sync\installation.identity` under `safeStorage` protection.

### Startup identity bootstrap

- On every start the main process loads and validates the protected identity file. It never replaces an existing file, even when the file is corrupt or cannot be decrypted.
- A missing identity is created only when all profile values are present and `app_settings["sync.installation.provision"]` is exactly `true`. The flag is cleared after the file is written, so deleting the identity can never silently mint keys the owner registry does not know about.
- Profile settings: `sync.installation.role`, `sync.installation.branch_id`, `sync.installation.branch_code`, `sync.installation.device_id`.
- The database `installation.id` must match the identity file. A mismatch is logged and blocks sync; it never regenerates keys.
- If the OS credential store is unavailable, the bootstrap accepts `GOLDENHOPE_SYNC_PASSPHRASE` for the scrypt/AES-256-GCM fallback. The passphrase is not stored by the application.
- Bootstrap failures are logged to `main-startup.log` and never block the normal application window. Business sync (`sync.enabled`) remains untouched and false.
- `sync-provision-branch.js` (`npm run sync:provision-branch`) writes the branch profile. It is a dry run unless `--apply` is supplied, requires the sync schema, the approved branch row, and the owner public identity bundle, and refuses to run on the owner database or to overwrite a different existing profile. It writes no key material and no business data.

## 5. Package and conflict policy

- One encrypted `.ghsync` container for manual transfer. Package format v1, schema v1.0.0.
- gzip compression, AES-256-GCM payload encryption, X25519 + HKDF-SHA256 key wrapping, Ed25519 signature over the canonical header and ciphertext digest.
- Packages are validated before any business row is changed. Import is validate-first, stage-then-commit.
- Event dependencies are ordered deterministically; cycles and self-references are rejected.
- Routine branch data is owned by its source branch. Cross-branch edits require owner review.
- Member UUIDs, originating branch ids, AF numbers, and remittance numbers are immutable.
- Posted remittances, renewals, savings, commissions, and deductions are append-only. Corrections require referenced reversal/adjustment events, never overwrite or addition.
- Concurrent edits to the same field create a conflict record with both values and source metadata. No global last-write-wins.
- Owner-only fields and policy changes are distributed as signed events; branches treat them as read-only.

### Outbound package assembly

- `sync-outbound.js` turns PENDING `sync_outbox` rows into one package per call. It locks the selected rows (`FOR UPDATE SKIP LOCKED`), builds a v1 package, wraps it in the signed encrypted envelope, inserts a `CREATED` outbound `sync_packages` row, marks the rows `PACKAGED` with the package id, and commits. A failure rolls back both the package row and the outbox status change.
- Only rows whose origin installation and branch match the loaded installation identity are eligible. A mismatch aborts the package instead of mixing provenance.
- Package type follows the sender role: `OWNER` sends `OWNER_TO_BRANCH`, `BRANCH` sends `BRANCH_TO_OWNER`. Other package types are not produced from the outbox.
- The recipient is resolved from its public identity bundle. Its active X25519 encryption key is checked against its key id; the private half never leaves the recipient installation. The sender signs with its Ed25519 key.
- The manifest and envelope share one package id. The manifest key id is the sender signing key; the envelope signature is authoritative, and the manifest `signature` field stays null for now.
- The envelope buffer is returned to the caller. `markPackageSent()` records the file name and SHA-256 digest and moves the package to `SENT` only after the caller has written the file. A different file cannot be labelled with an existing package id.
- An optional `writeEnvelope` callback runs after the envelope is built but before the package row and outbox update are committed. If the file write fails, the transaction rolls back and the outbox rows stay `PENDING`, so no envelope is lost. A later commit failure can leave an orphan file, which is safe to delete.
- Export never changes `sync.enabled` and is not wired into `main.js`.
- Rehearsal: `scripts/test-sync-outbound.js --db` builds a KAT branch package in one disposable database and imports it into a separate OWNER database, then returns the acknowledgment to the branch. It covers outbox packaging, unwrap, sender trust, recipient match, staging, apply, acknowledgment, return packaging, acknowledgment import, outbox closure, and idempotent replay.

### Inbound staging and transactional application

- `sync-staging.js` stages a fully validated package into `sync_inbox`. It writes no business rows and is idempotent on package id and event id. A package id already recorded with different sender, branch, direction, or file digest is rejected rather than overwritten.
- `sync-applier.js` applies all still-received events of one inbound package in one database transaction. Each event runs in its own savepoint, so a malformed or unfulfillable event is recorded as `REJECTED` without losing the safe events in the same package.
- `sync-entity-contract.js` defines the exact payload columns per entity. Local integer keys and local user-account ids never travel. References travel as UUIDs and are resolved to the receiving database's own integer ids.
- Entity ownership rules:
  - Branch-owned rows (members, personnel) are created only by their own branch and edited only by the current owning branch. Branch reassignment is owner-only and retains the historical origin.
  - Posted financial rows are append-only. UPDATE and DELETE attempts create review conflicts and never overwrite amounts, dates, or references. A remittance is still mutable while its status is `Draft`; once `Completed`, it follows the posted append-only rule. Unknown statuses are treated as posted.
  - Global coordinators may be created by any branch; only the originating installation/branch, or the owner, may edit or delete them.
  - The `branches` reference table is owner-only.
- Version rules: INSERT creates record version 1. UPDATE requires `baseVersion`. An equal base version applies and increments the version. An older base version is compared field by field; any carried field that differs becomes a pending `sync_conflicts` row, and an older event with no differing fields is an idempotent no-op. A base version ahead of the local record is rejected.
- Unique business references (`af_no`, `RemittanceNo`, branch `Code`, and the member/remittance renewal pair) are checked before writing. A collision becomes a conflict for review instead of a raw database error.
- Replaying an event or a completed package is a no-op. Two concurrent applies serialize on the package row and each event is processed once.
- Application-generated timestamps use Philippine wall time to match the existing `TIMESTAMP WITHOUT TIME ZONE` columns. Source business timestamps that already arrive as wall time are preserved exactly.
- The applier never enables `sync.enabled` and does not verify the envelope itself. Callers must complete container, signature, sender-trust, recipient, and dependency-plan checks first.
- `applyPackage({ dryRun: true })` exercises every event inside the same transaction and then rolls back. It returns the would-be applied/conflict/rejected counts and package status without writing business rows, inbox statuses, conflicts, or the package status.
- `sync-acknowledgment.js` converts the stored inbox outcomes into the v1 ACKNOWLEDGMENT document. Applied events become `IMPORTED/OK`; conflicts become `PENDING_REVIEW/CONFLICT`; rejections carry a stable reason code such as `DEPENDENCY_MISSING`, `BUSINESS_RULE_VIOLATION`, or `VALIDATION_FAILED`.
- A package cannot be acknowledged while any event is still `RECEIVED`. Acknowledging stores one summary row in `sync_acknowledgments`, sets the package to `ACKED`, and records the acknowledgment id in `sync_packages.ack_event_id`.
- Rebuilding the acknowledgment for an already acknowledged package returns the same acknowledgment id, timestamp, and result list; it never creates a second acknowledgment row.
- The acknowledgment module does not sign or encrypt. The returned document is placed inside a signed `.ghsync` container by the caller.

### Acknowledgment return package

- An `ACKNOWLEDGMENT` package carries the v1 acknowledgment document in an optional manifest field named `acknowledgment`. It carries zero business events; `originalPackageId` and `acknowledgment.originalPackageId` must match. Business packages cannot carry an acknowledgment document.
- `createAcknowledgmentPackage()` requires the original package to be locally recorded as inbound, already `ACKED`, and acknowledged by the same acknowledgment id. It resolves the recipient from the original package's sender and refuses to package the same acknowledgment twice.
- The return package is recorded as an outbound `CREATED` row with `record_count = 0` and the acknowledgment id in `ack_event_id`. `markPackageSent()` moves it to `SENT` after the file is written, exactly like a business package.
- `importAcknowledgment()` requires the return package to be staged first. It verifies that the acknowledgment was produced by the installation and branch the original package was sent to, cross-checks every acknowledgment result event id against the event ids recorded for the original package in `sync_outbox`/`sync_inbox` (unknown, foreign, missing, or empty sets fail closed), marks the original outbound package `ACKED`, and moves its packaged/sent outbox rows to `ACKED` in the same transaction.
- The acknowledgment summary is stored in `sync_acknowledgments` under the same acknowledgment id on both installations. Re-importing the same acknowledgment is idempotent; a different acknowledgment for an already acknowledged package is rejected.
- The acknowledgment return path does not enable `sync.enabled` and is not wired into `main.js`.

### Manual exchange CLI

- `scripts/sync-exchange.js` (`npm run sync:exchange -- <command>`) is the gated operator tool for the pilot. It runs under Electron so it can load the installation identity from `safeStorage`, with the passphrase fallback.
- `status` is read-only. `export` packages pending outbox rows and writes the `.ghsync` file inside the packaging transaction, then marks it `SENT`; a failed write leaves the events pending. `ack` rebuilds the stored acknowledgment and packages its return the same way. `identity` writes the local public identity bundle (public keys only) for out-of-band sharing. `fingerprint [--identity <file>]` prints the SHA-256 public-identity fingerprint plus the installation profile and both key ids/full public keys for second-channel verification before registration. `register` trusts a peer's public bundle idempotently, records `REGISTERED` key audit events, and rejects conflicting keys. `import` only parses and plans unless `--apply` is supplied, then stages and applies the package.
- The CLI refuses to run while `sync.enabled` is true. It never acknowledges a business package automatically; the operator runs `ack` after reviewing the applied result. Envelope files are written with owner-only permissions.

### Transactional outbox writes

- `sync-write.js` records a synchronized row change in `sync_outbox` inside the same transaction as the business write. A business write that rolls back also removes its event.
- The writer runs only when `sync.schema.enabled = "true"`. On an installation without the sync schema it returns `skipped: true` and changes nothing, so existing installations keep working unchanged. It also skips with `INSTALLATION_PROFILE_INCOMPLETE` when the identity or branch profile is missing, rather than writing an event with no origin.
- INSERT assigns `sync_uuid`, `origin_branch_id`, and `origin_installation_id` when missing. Existing UUIDs and origins are never replaced.
- UPDATE increments `record_version` and emits the previous version as `baseVersion`. The payload is a full contract snapshot, not only the changed columns.
- DELETE emits an empty payload. Deletes of financial rows are not wired; they still require an explicit reversal design.
- Payloads are projected through `sync-entity-contract`. Local integer primary keys, local user-account ids, and local user columns never leave the installation. Foreign keys are resolved to the referenced row's `sync_uuid`.
- A remittance travels as one aggregate event: the header, its detail rows, and each detail's commission rows. The desktop save path deletes and reinserts child rows; the writer emits one header event per save instead of child-row churn.
- A death case travels as one aggregate event: the header plus every `damayan_deductions` row it created. The affected-member set is carried explicitly; the receiving installation resolves each member UUID locally and never recomputes the set from its own member list.
- HDA deductions are append-only rows and each emits one `hda_deduction` INSERT event that resolves its member UUID locally.
- A renewal save emits the remittance aggregate first, then one `member_renewal` ledger INSERT followed by a member UPDATE snapshot. The ordering lets the remote resolve the remittance UUID before the ledger row, and the member snapshot carries the final renewal dates, MF lock, and honorary-year state.
- The applier replaces an aggregate's children only when the local remittance is `Draft` (or when the aggregate is first inserted). Replacing a `Completed` remittance is a conflict, and draft-to-completed transitions apply normally.
- Aggregate children inherit the event's origin branch and installation. They receive fresh local `sync_uuid` values; no local integer ids or user ids travel. Nested commission rows resolve `SalesCoordinatorId`, `MemberId`, and `RemittanceDetailId` from the aggregate context.
- Application-generated timestamps use Philippine wall time. Source `CreatedAt` values are carried on INSERT. Nested child rows carry their creation timestamp so a replayed update keeps the original row time.
- The write path is wired for member create/update/status, remittance aggregate create/update, coordinator, branch, and personnel create/update, HDA deductions, death cases with their damayan children, and renewal ledger rows. Remittance deletes and all other deletes remain on the existing business paths behind the v1 delete gate until their reversal rules are implemented.
- The insert wiring was rehearsed on the restored production copy on 2026-12-13. HDA, a death-case aggregate, a renewal ledger row, and a member snapshot were written and rolled back; a full 3,199-active-member death case produced a 0.51 MB payload in 216 ms, and every table plus the outbox returned to its original count.
- The full pilot event set was then rehearsed end to end between two disposable databases with `node scripts/test-sync-outbound.js --db`. One package carried a member INSERT, a completed remittance aggregate with its detail and commission, a renewal ledger row and member UPDATE snapshot, an HDA deduction, and a death-case aggregate with its damayan child. All six events applied, the acknowledgment returned, and every branch outbox row closed as `ACKED`.
- The proposed delete and correction policy is recorded in `CORRECTION_AND_DELETION_RULES.md`. It is approved for v1 implementation and the gate is wired. No `DELETE` event is produced or applied; the applier refuses every delete event, and the remaining delete paths cancel only wholly pending outbox rows. The gate was rehearsed against a restored production copy on 2026-12-13.
- The startup bootstrap restores any missing non-secret `sync.installation.*` profile row from the loaded identity file. It never overwrites an existing setting and never writes private key material.
- Outbox writes never change `sync.enabled`; package export remains disabled.

## 6. Retention and audit

- Package and acknowledgment retention target: **5 years**.
- Soft-delete tombstones are retained; financial history is never physically deleted by synchronization.
- Conflict decisions, key approvals, and revocations are append-only audit records. Key registration and revocation append to the `sync_key_events` table with actor, timestamp, reason, and old/new snapshots.
- Existing application audit and change logs are left unchanged.

## 7. Phase 0 migration record

A verified pre-sync backup was taken before any production write:

- Backup: `C:\Users\Hp\Documents\GoldenHopeBackups\goldenhope_pre_sync_20261211130502.dump`
- Format: PostgreSQL custom dump (`PGDMP`), 1,503,558 bytes.
- Rehearsal database: `goldenhope_phase1_rehearsal_20261211`, restored with matching row counts.

Production changes applied:

- Added branches `KAT` (Id 2), `MAN` (Id 3), `SIN` (Id 4); ignored `MO` because it already existed.
- Applied the additive sync schema: 72 column definitions, 8 bookkeeping tables, 24 indexes.
- Backfilled stable UUIDs and crosswalk rows for all existing business tables.
- Left `sync.enabled = false`.

Legacy-number integrity check before and after the migration:

| Check | Before | After |
|---|---|---|
| Members | 3,320 | 3,320 |
| Remittance details | 4,787 | 4,787 |
| Damayan deductions | 7,618 | 7,618 |
| AF number SHA-256 | `d5d953c02b4bbbe1f91237828c4719bd4b028aa65b624099980a4f11ac843ccc` | same |
| Remittance number SHA-256 | `ae818fecbb77439b942de1a4147cb1330da6555cc8935e239a8fd869b4b9c9e6` | same |

Backfill validation: every synchronized table reports 100% UUIDs, zero duplicates, zero missing crosswalk rows, and zero integrity anomalies. The first and last legacy AF values remain `0538` and `4217`; the first and last legacy remittance values remain `REM-202607-0001` and `REM-202612-0003`.

### Hardening schema migration record (2026-12-15)

- Backup: `C:\Users\Hp\Documents\GoldenHopeBackups\goldenhope_pre_sync_key_events_20261215_203628.dump`, PostgreSQL custom dump (`PGDMP`), 2,695,920 bytes, header and `pg_restore --list` (324 entries) verified.
- Rehearsal database: `goldenhope_sync_key_events_rehearsal_20261215`, restored with matching row counts and settings, migrated successfully, verified `ok: true` with all nine bookkeeping tables and 26 indexes, and business counts unchanged.
- Production apply: `node scripts/sync-migrate.js --apply` against `goldenhope_db`; applied/verified 72 column definitions, 9 tables, and 26 indexes.
- Post-apply verification: `sync-migrate` status `ok: true`; `sync_key_events` columns, primary key, `ck_sync_key_event_type` check constraint, and both indexes present; business row counts unchanged (3,320 members, 164 remittances, 4,787 details, 4,311 commissions, 637 renewals, 7,618 damayan deductions, 55 death cases, 20,944 crosswalk rows); both owner keys still `ACTIVE`; `sync.enabled` remains `false`; `sync_key_events` contains 0 rows.

## 8. Open items before real data exchange

1. Provision the Katipunan pilot installation and send its public identity bundle to the owner.
2. Create branch-local Admin/Encoder accounts; do not reuse the owner account.
3. Supply branch addresses/contact numbers if they should appear on printed forms.
4. Complete a qualified review of the cryptographic library, safeStorage behavior, key provisioning, recovery, rotation, and revocation.
5. Define and sign the pilot acceptance criteria, including a real two-installation package exchange with test data.
6. Keep `sync.enabled = false` until the pilot passes.
7. The outbox-aware delete gate in `CORRECTION_AND_DELETION_RULES.md` is implemented and rehearsed. Any future delete or reversal path must use it.
8. **Resolved 2026-12-14 — cross-branch distribution.** Batch handlers now read the installation profile and cover only members owned by the local branch: `deathcases:process`, `deduction:bulk`, `deduction:preview`, `deduction:individual`, and `hdaDeduction:bulk` (fallback member set and explicit ids). A death case for a foreign member is rejected; explicit foreign HDA ids are reported as skipped. Outbound packaging routes an owner-to-branch package only when every affected member of an event belongs to the recipient branch; mixed or unresolved member sets stay owner-only and remain `PENDING`. A legacy or incomplete profile keeps the previous all-member behavior. Covered by `scripts/test-installation-mode.js --db` and `scripts/test-sync-outbound.js --db`.
9. Enable outbox writing for real users only after the pilot and the cryptographic review. Outbox writing is currently active in production when the schema and profile exist, even though `sync.enabled` is false; the delete gate prevents dangling pending inserts.
10. Decide how member edits that rewrite append-only history should sync. Saving a member with a different Sales Coordinator rewrites `SalesCoordinatorId` on every completed commission row, and changing the AF No rewrites `remittance_details.AFNo` (including orphan details matched by the old number). Both are existing business behavior, neither produces an event, and the v1 applier rejects updates to completed commissions and posted remittance children. Until a correction rule is approved, do not change these fields on synchronized members after export.
11. `notifications:checkRenewals` can heal `members.renewal_date` and change `member_status` directly without an outbox event. Wire it through the writer or stop using it once real exchange starts.
12. Startup repair migrations can write synchronized rows outside the outbox: `cleanupDraftRemittances` hard-deletes placeholder remittances (bypassing the delete gate), `fixCommissionValues` and `fixOrphanCommissions` rewrite details and commissions, and `reconcileMemberAddresses` clears dangling member addresses. They are idempotent on a consistent database, but before real exchange decide whether to disable them when the sync schema is enabled or route their changes through the writer.
13. **Resolved 2026-12-14 — branch renewal cutoff.** The `remittance.Id >= 11` exclusion now applies only when the installation is the Main Office (`MO`) or has no complete sync profile. Branch installations use cutoff 0, so their first genuine post-registration payment writes the ledger row that locks MF; the 90-day initial-fee guard still excludes the registration fee. Implemented through `BusinessRules.renewalCutoffId` in `getMemberPaidThroughDate`, `handleMemberRenewal` (including the honorary ledger gate), and `backfillMemberRenewals`. Main Office history is unchanged: the 637 existing renewals and their ids are untouched. Covered by `scripts/test-installation-mode.js --db`, `scripts/test-business-rules.js`, and `scripts/test-mf-lock.js`.
14. **Resolved 2026-12-15 — `sync_key_events` migration applied to production.** After a verified `pg_dump` backup and a restored-copy rehearsal, `npm run sync:migrate -- --apply` created the additive ninth bookkeeping table and its indexes on `goldenhope_db`. Business row counts and key registry rows are unchanged, `sync.enabled` remains `false`, and `sync_key_events` is empty until the first registration or revocation.

Review packet prepared: `docs/sync/CRYPTO_KEY_MANAGEMENT_REVIEW.md` (2026-12-15,
baseline `db603ed`). It records the design, key lifecycle, threat model,
self-identified findings KM-01 through KM-20, and a reviewer sign-off block.
KM-05 (recipient registry enforcement) is fixed in the same baseline; packaging
now refuses an unregistered or inactive recipient encryption key. Preparing the
packet does not satisfy item 4; the qualified review remains open.

Hardening pass `060948a` resolved KM-01 (fingerprint command and mandatory
second-channel verification in the runbook), KM-07 (append-only `sync_key_events`
audit log and `revokedBy` tracking), KM-09 (centralized `safeStorage` policy
rejecting `basic_text`), KM-12 (low-order X25519 and all-zero shared-secret
rejection), and KM-18 (acknowledgment event-id cross-check against the original
package). Packet revision 1.2 records the resolutions and refreshed evidence:
1,196 passing checks. The remaining findings and the qualified review gate are
unchanged.

The owner key registered in this phase is suitable for controlled pilot testing. It is not a substitute for the security review required before exchanging real member or financial data.
