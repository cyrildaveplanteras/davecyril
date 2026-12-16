# Katipunan Pilot Runbook

Manual, file-based synchronization between the Main Office owner installation
(`MO`, `OWNER-MO-01`) and the Katipunan branch (`KAT`, `BRANCH-KAT-01`).

**Gate:** this pilot is for test data only. Do not exchange real member or
financial data until the cryptographic design and key-management procedures
have been reviewed by a qualified reviewer.

The review packet is `docs/sync/CRYPTO_KEY_MANAGEMENT_REVIEW.md`. It is
prepared, not approved. Read it before provisioning: it lists the blocking
findings that apply even to the pilot, especially the public-identity
fingerprint check. Recipient registry enforcement is already implemented: the
packager refuses an unregistered or inactive recipient key.

**Mandatory before registration:** fingerprint each public identity bundle with
`npm run sync:exchange -- fingerprint --identity <bundle>`, compare the
fingerprint plus the installation profile, both key ids, and both full public
keys with the other installation over a second channel, and record the verified
values in the pilot log. Do not register a bundle that has not passed this
check. Registration and revocation append audit rows to `sync_key_events`; an
idempotent re-registration appends nothing.

**Rules carried into the pilot:**

- `sync.enabled` stays `false` on both installations. The exchange is manual.
- Existing members, remittances, numbers, users, roles, and calculations are
  never changed by this runbook.
- Historical AF and remittance numbers are never renumbered.
- Test rows are new and clearly named. Do not edit or delete existing rows.
- Do not change a test member's AF No or Sales Coordinator after its member
  event has been exported. Those edits rewrite append-only history in v1.
- A qualifying KAT-originated renewal is now valid in this pilot: the Main
  Office ids 1-10 exclusion applies only on the Main Office installation, so a
  branch-local payment writes the renewal ledger row and locks MF. The owner-to-
  branch renewal check in section 6 is still required to cover the other
  direction.
- Keep both pre-pilot backups until the pilot is signed off.
- Rehearse every step on disposable copies before touching production data.

## 1. Preconditions

On both installations:

1. GoldenHope starts normally and the normal Admin/Encoder workflows still pass
   the manual smoke test. The handler paths can be checked beforehand with
   `npm run test:electron-smoke` (disposable database only).
2. The sync schema is present. `npm run sync:exchange -- status` must report
   `"schemaEnabled": true`, `"syncEnabled": false`, and a valid installation
   identity.
3. `npm run sync:branches -- --apply` has been run so all approved branch codes
   exist.
4. A verified database backup exists. On the owner machine, keep
   `goldenhope_pre_sync_20261211130502.dump` untouched as the pre-sync baseline.
5. The public identity bundles have been exchanged out of band:
   - owner: `owner-public-identity.json`
   - branch: `KAT-public-identity.json`
6. Each bundle has been fingerprinted and the fingerprint display/digest,
   installation id, branch, device, both key ids, and both full public keys have
   been compared between operators over a second channel and recorded in the
   pilot log before registration.

## 2. Provision the Katipunan identity (first time only)

Run these steps on the KAT machine. The installation id must be unique to KAT;
never copy the owner database's `installation.id`.

1. Apply the sync schema and generate `installation.id` if it is missing:

   ```powershell
   npm run sync:migrate -- --apply
   ```

2. Confirm the generated installation id is not the owner's id:

   ```sql
   SELECT "SettingKey", "SettingValue" FROM app_settings
    WHERE "SettingKey" IN ('installation.id','sync.enabled');
   ```

3. Provision the branch profile with the guarded script. It is a dry run unless
   `--apply` is supplied, refuses to run on the owner database, and refuses to
   overwrite a different existing profile:

   ```powershell
   npm run sync:provision-branch -- --branch KAT --device BRANCH-KAT-01 --owner-identity C:\path\to\owner-public-identity.json
   npm run sync:provision-branch -- --branch KAT --device BRANCH-KAT-01 --owner-identity C:\path\to\owner-public-identity.json --apply
   ```

4. Start GoldenHope once. Startup creates the identity, protects it with
   `safeStorage` (or the passphrase fallback), clears the provision flag, and
   restores the profile settings. Close the application after it starts.
5. Verify:

   ```powershell
   npm run sync:exchange -- status
   ```

   The output must show `KAT`, `BRANCH-KAT-01`, branch id `2`, and
   `"syncEnabled": false`.
6. Export the KAT public identity bundle (public keys only):

   ```powershell
   npm run sync:exchange -- identity
   ```

   This writes `KAT-public-identity.json` to
   `%USERPROFILE%\Documents\GoldenHopeSync`. The private keys stay in
   `%APPDATA%\goldenhope-app\sync\installation.identity`; never copy that file
   to the other machine.
7. Fingerprint the exported bundle and record its fingerprint display, full
   digest, both key ids, both full public keys, and the bundle SHA-256 in the
   pilot log:

   ```powershell
   npm run sync:exchange -- fingerprint --identity %USERPROFILE%\Documents\GoldenHopeSync\KAT-public-identity.json
   ```

   Compare those values with the owner operator over a second channel (in
   person, phone, or a separately authenticated message) before the owner
   registers the KAT bundle. A mismatch stops the pilot.

## 3. Verify fingerprints and register the peer keys

Before registering on each side, fingerprint the received bundle and compare
the result with the values supplied by the other installation over the second
channel. Confirm the fingerprint display and full digest, installation id,
role, branch id/code, device id, both key ids, and both full public keys. Record
the date, both operators, and the verified values in the pilot log. Do not
register if anything differs.

On the KAT machine, verify and then trust the owner bundle:

```powershell
npm run sync:exchange -- fingerprint --identity C:\path\to\owner-public-identity.json
npm run sync:exchange -- register --identity C:\path\to\owner-public-identity.json
```

On the owner machine, verify and then trust the KAT bundle:

```powershell
npm run sync:exchange -- fingerprint --identity C:\path\to\KAT-public-identity.json
npm run sync:exchange -- register --identity C:\path\to\KAT-public-identity.json
```

Both `register` commands are idempotent. A conflicting key under the same key
id must stop the pilot and be investigated. Actual insertion appends one
`REGISTERED` row per key to `sync_key_events`; an idempotent re-registration
appends no event. Confirm the audit rows after registration:

```sql
SELECT key_id, event_type, actor_user_id, occurred_at, reason
  FROM sync_key_events ORDER BY id;
```

Registration must happen before any export or acknowledgment. The packager loads
the recipient's local registry rows and refuses the package if the encryption
key is missing, not `ACTIVE`, outside its validity window, or bound to a
different installation, branch, device, or public key. If an `export` or `ack`
fails with a recipient-registration error, re-run `register` with the verified
bundle and check the key ids over the second channel; do not work around it.

## 4. Rehearsal on disposable copies

Repeat the full sequence below on disposable copies of both databases first.
Use a clearly named test member, for example `KAT Pilot Test Member`, with a
new AF number generated by the branch numbering rules (`GH-KAT-00001` for the
first pilot member).

The automated transport rehearsal for this package is:

```powershell
node scripts/test-sync-outbound.js --db
```

It builds a six-event branch package (member, completed remittance aggregate,
renewal ledger, member snapshot, HDA deduction, and a single-member death-case
aggregate), imports and applies it into a second disposable database, returns
the acknowledgment, and verifies closure. It also verifies owner-to-branch
routing and the installation-mode renewal cutoff.

The Electron handlers are exercised by an automated harness against a disposable
database:

```powershell
npm run test:electron-smoke
```

It logs in as an Admin, then covers the deduction preview, HDA deduction, bulk
and individual deductions, death-case processing, and the two-payment renewal
save (the first payment is treated as the initial fee; the second writes the
renewal ledger row and MF lock, and emits the remittance, `member_renewal`, and
member snapshot outbox events in that order). It then logs in as an Encoder and
verifies that remittance saves are allowed while death-case and bulk-deduction
handlers are denied. The harness refuses to run against `goldenhope_db` and
never touches the real userData or identity files.

A human click-through of the normal UI and the live renewal save remain manual
checks.

## 5. Live pilot sequence (test data)

### KAT: create and export

1. Create one test member through the normal UI. In the District field select
   `Katipunan Branch`, so the member is owned by branch `2`. The AF No. field
   previews `GH-KAT-00001`; the save allocates the real number inside its
   transaction. Confirm the stored AF number uses `GH-KAT-`, the member is
   `Active`, and no existing AF number changed.
2. For the HDA and death-case checks, create a completed test remittance owned
   by Katipunan Branch for the member with HDA greater than zero and MF zero
   (for example HDA ₱100), then record an HDA deduction against that balance
   (for example ₱25) and a single-member individual deduction (for example ₱5).
   Confirm the outbox contains the remittance aggregate, the HDA INSERT, and
   the death-case aggregate with its damayan child. Batch and death-case
   handlers cover only KAT-owned members in this installation; a foreign member
   is rejected or reported as skipped.

3. Confirm the outbox rows exist and are `PENDING`:

   ```sql
   SELECT event_id, entity_type, status, package_id FROM sync_outbox
    ORDER BY id DESC LIMIT 10;
   ```

   Expected: the member INSERT, the remittance aggregate, the HDA INSERT, and
   the death-case aggregate. There must be no separate `damayan_deduction`
   event.

4. Export the package:

   ```powershell
   npm run sync:exchange -- export --recipient C:\path\to\owner-public-identity.json
   ```

   Record the package id, event count, file path, and SHA-256 digest. The
   outbox rows become `PACKAGED`, then `SENT`.

5. Transfer the `.ghsync` file to the owner machine over the approved secure
   channel. Verify the digest after transfer.

### Owner: plan, apply, verify

1. Plan without writing:

   ```powershell
   npm run sync:exchange -- import C:\path\to\KAT-....ghsync
   ```

   Confirm the sender is KAT, the package type is `BRANCH_TO_OWNER`, and the
   event count is four (member, remittance aggregate, HDA, death case).

2. Apply:

   ```powershell
   npm run sync:exchange -- import C:\path\to\KAT-....ghsync --apply
   ```

3. Verify:

   ```sql
   SELECT af_no, full_name, branch_id, origin_installation_id, record_version
     FROM members WHERE af_no = 'GH-KAT-00001';

   SELECT r."RemittanceNo", r."Status", rd."MF", rd."HDA"
     FROM remittances r
     JOIN remittance_details rd ON rd."RemittanceId" = r."Id"
    WHERE rd."AFNo" = 'GH-KAT-00001';

   SELECT h."Amount"
     FROM hda_deductions h
     JOIN members m ON m."Id" = h."MemberId"
    WHERE m.af_no = 'GH-KAT-00001';

   SELECT dc."DeceasedName", dd."Amount"
     FROM death_cases dc
     JOIN damayan_deductions dd ON dd."DeathCaseId" = dc."Id"
     JOIN members m ON m."Id" = dd."MemberId"
    WHERE m.af_no = 'GH-KAT-00001';

   SELECT status, record_count, package_id FROM sync_packages
    WHERE package_id = '<package id>';

   SELECT COUNT(*) FROM sync_conflicts;
   ```

   Acceptance at this point:
   - exactly one test member exists with the expected AF number and branch `2`;
   - `origin_installation_id` is the KAT installation id;
   - the completed test remittance, its detail, the HDA deduction, and the
     death case with its one damayan child all exist and point at that member;
   - no new conflict rows;
   - existing member/remittance counts and totals are unchanged apart from the
     test rows;
   - the package is `IMPORTED`.

4. Acknowledge and package the return:

   ```powershell
   npm run sync:exchange -- ack --package-id <package id> --recipient C:\path\to\KAT-public-identity.json
   ```

   Record the acknowledgment package id, acknowledgment id, and file digest.

### KAT: import the acknowledgment

1. Transfer the acknowledgment `.ghsync` file back to KAT and verify its digest.
2. Apply it:

   ```powershell
   npm run sync:exchange -- import C:\path\to\KAT-ack-....ghsync --apply
   ```

3. Verify closure:

   ```sql
   SELECT status, ack_event_id FROM sync_packages WHERE package_id = '<package id>';
   SELECT status FROM sync_outbox WHERE package_id = '<package id>';
   SELECT ack_id, package_id, status, applied_count FROM sync_acknowledgments;
   ```

   Expected: package `ACKED`, outbox rows `ACKED`, one acknowledgment summary
   with `APPLIED` and the expected applied count.

4. Re-import the same acknowledgment file. It must be a no-op and must not
   create a second acknowledgment row.

## 6. Renewal exchange checks (test data)

Two directions are checked. A branch-local renewal (KAT creates the payment)
verifies the branch cutoff: the first genuine post-registration MF payment must
write the ledger row locally. An owner-posted renewal verifies that the
remittance aggregate, ledger row, and member snapshot reach KAT together. Run
both against disposable copies before the live pilot.

### KAT: branch-local renewal

1. On KAT, record a completed MF 250 (or 350) test remittance for
   `GH-KAT-00001` dated more than 90 days after registration. If the member has
   no earlier qualifying MF payment, this is the first genuine renewal: it must
   emit the remittance aggregate, one `member_renewal` ledger row, and one
   member UPDATE snapshot, in that order.
2. Confirm the ledger row, the MF lock, and the advanced renewal date:

   ```sql
   SELECT mr.mf, mr.renewed_at
     FROM member_renewals mr
     JOIN members m ON m."Id" = mr.member_id
    WHERE m.af_no = 'GH-KAT-00001';

   SELECT renewal_date, mf_locked, mf_locked_amount
     FROM members WHERE af_no = 'GH-KAT-00001';
   ```

   Acceptance: exactly one ledger row for the local remittance, `mf_locked` is
   true, and `mf_locked_amount` is the qualifying amount.

### Owner: create and export

1. On the owner, record a completed MF 250 (or 350) test remittance for
   `GH-KAT-00001`. This is the member's first qualifying MF payment and is
   treated as the initial fee; it emits only the remittance aggregate.
2. Record a second completed MF 250 (or 350) test remittance for the same
   member. This save emits the remittance aggregate, one `member_renewal`
   ledger row, and one member UPDATE snapshot, in that order. Confirm the
   outbox rows are in that order:

   ```sql
   SELECT event_id, entity_type, operation FROM sync_outbox
    WHERE status = 'PENDING' ORDER BY id;
   ```

3. Export the pending owner events to KAT:

   ```powershell
   npm run sync:exchange -- export --recipient C:\path\to\KAT-public-identity.json
   ```

   The export includes only events whose affected members belong to KAT. Events
   for owner-branch members stay `PENDING`; the command reports the skipped
   count.

4. Transfer the package to KAT and verify its digest.

### KAT: plan, apply, verify

1. Plan without writing, then apply:

   ```powershell
   npm run sync:exchange -- import C:\path\to\MO-....ghsync
   npm run sync:exchange -- import C:\path\to\MO-....ghsync --apply
   ```

2. Verify the remittance aggregate, the renewal ledger, and the member
   snapshot:

   ```sql
   SELECT r."RemittanceNo", r."Status", r."BranchId", rd."MF"
     FROM remittances r
     JOIN remittance_details rd ON rd."RemittanceId" = r."Id"
    WHERE rd."AFNo" = 'GH-KAT-00001';

   SELECT mr.mf, mr.renewed_at
     FROM member_renewals mr
     JOIN members m ON m."Id" = mr.member_id
    WHERE m.af_no = 'GH-KAT-00001';

   SELECT renewal_date, mf_locked, mf_locked_amount, honorary_years_completed
     FROM members WHERE af_no = 'GH-KAT-00001';

   SELECT COUNT(*) FROM sync_conflicts;
   ```

   Acceptance: both test remittances are present, the ledger row resolves the
   local member and the second remittance, `mf_locked` is true and
   `mf_locked_amount` is the qualifying amount, the renewal date advanced, and
   no conflict was recorded.

3. Acknowledge the package and import the return on the owner as in section 5.
   Confirm the owner package and outbox rows close as `ACKED`.

## 7. Acceptance criteria

The pilot passes only when all of these are true:

- one test member travels from KAT to MO with the same AF number and KAT
  branch ownership;
- the package digest and signature verify on both sides;
- both public identity bundles were fingerprinted; the fingerprint display and
  full digest, installation profile, key ids, and full public keys were
  verified over a second channel and recorded before registration; and
  `sync_key_events` shows the expected `REGISTERED` rows with no unexpected
  events;
- the owner applies the branch package once and records no conflicts;
- a completed HDA-bearing remittance, an HDA deduction, and a single-member
  death case created on KAT apply to the owner once, resolve the KAT test
  member, and carry every damayan child;
- a qualifying renewal on a posted owner remittance emits the remittance
  aggregate, one ledger row, and one member snapshot in that order, and the
  branch applies all three without a missing-reference rejection (section 6);
- a qualifying branch-local renewal writes its ledger row and locks MF on KAT,
  and its package reaches the owner without conflicts;
- an owner-to-branch export contains only events whose affected members belong
  to that branch; unrelated owner-branch events stay `PENDING`;
- an export or acknowledgment to a recipient whose encryption key is not
  `ACTIVE` in the local registry is refused before a package is written, and
  the outbox rows stay `PENDING`;
- the acknowledgment returns and closes the package and outbox rows;
- replaying the package or acknowledgment changes nothing;
- existing MO members, remittances, totals, numbers, users, roles, and settings
  are unchanged (compare counts and the recorded legacy hashes);
- `sync.enabled` is still `false` on both installations;
- no private key material was copied, printed, or stored outside the protected
  identity file;
- the manual Admin and Encoder smoke tests still pass.

If any check fails, stop. Do not repair rows by hand. Record the package id,
digest, error text, and database names, then restore from the verified backups
if the database is no longer trustworthy.

## 8. Rollback

1. Stop both applications.
2. Restore the pre-pilot backups with `pg_restore` after verifying each dump
   with `pg_restore --list`.
3. Do not delete individual sync rows or business rows to "fix" a failed run.
4. Re-run `npm run sync:exchange -- status` and the normal business smoke tests
   before resuming.

## 9. Log sheet

Record for each exchange:

- date and operator;
- source and destination installation ids;
- package id, type, event count, file name, SHA-256 digest;
- verified public-identity fingerprint display and full digest, installation
  id, branch, device, and both key ids/full public keys from the initial
  exchange;
- key audit events recorded in `sync_key_events` (key id, event type, actor,
  timestamp, reason);
- sender and recipient key ids;
- apply result (applied/conflicts/rejected), acknowledgment id and result;
- outbox/package status after closure;
- any anomaly, with the exact error text.

## 10. Phase 4: automatic folder transport (test data)

Automatic folder transport replaces the manual copy-and-command steps in sections
5 and 6 with watched `inbox` and `outbox` folders. The operator guide is
`docs/sync/AUTOMATIC_TRANSPORT_OPERATOR_GUIDE.md`.

Run Phase 4 only on disposable databases with test data, after the manual pilot
above passes:

1. Confirm `sync.enabled = false` on both installations and keep the manual
   backups.
2. Register the verified peer public keys and complete the fingerprint checks in
   section 3.
3. Enable transport as Admin on both installations (Settings >
   Synchronization), type `ENABLE`, and confirm `Running`.
4. Create one KAT test member and one owner test member routed to KAT.
5. Verify one package per branch appears in the owner `outbox` and one KAT
   package appears in the branch `outbox`; owner-local events stay `PENDING`.
6. Exchange the package files through the shared folder or USB drive and confirm
   each applies once and receives a clean-import acknowledgment.
7. Return the acknowledgments and confirm the original packages and outbox rows
   close as `ACKED`.
8. Repeat the file once to confirm duplicate imports are no-ops.
9. Introduce a duplicate AF conflict and confirm it stops without an automatic
   acknowledgment and appears in `sync_conflicts`.
10. Disable transport on both installations and confirm `sync.enabled = false`.
11. Record package ids, digests, counts, acknowledgment ids, log excerpts, and
    the enable/disable audit rows in the log sheet above.

