# GoldenHope Sync — Correction and Deletion Rules

Status: **Approved for implementation (v1 deletion gate)**
Approval date: **2026-12-13**
Approval basis: owner selection of the proposed v1 policy in the OpenCode session.
Companions: `PHASE0_DECISION_REGISTER.md`, `PILOT_RUNBOOK_KAT.md`

This document records the decision that closed the open item in the register.
The v1 gate (R1–R4 and R8) is implemented: a local delete cancels only wholly
pending outbox rows, every other delete is refused, and the applier rejects
every `DELETE` event. Renewals, HDA deductions, and death cases are now wired as
insert-only events; remittance deletes and all other deletes still run on the
existing business paths behind the gate. `sync.enabled` stays `false` during the
pilot, and no delete or correction event is produced.

## 1. Scope

The rules cover how a sync-enabled installation treats:

- local deletes of synchronized business rows;
- corrections to posted financial rows;
- outbox rows that belong to a business row that is deleted locally;
- the future reversal/adjustment event model.

They do not change AF or remittance numbering, calculations, roles, or any
existing business rule.

## 2. Current behavior

| Path | Behavior today | Sync wiring |
|---|---|---|
| Member create/update/status | Normal member form and status toggle | Wired (`members:save`, `members:toggleStatus`) |
| Member delete | Hard deletes the member, HDA deductions, commissions, death cases, damayan deductions, and remittance details; recomputes affected remittance totals | Gated locally (R2/R3); no `DELETE` event |
| Remittance save | Draft or Completed; details and commissions are deleted and reinserted on every save | Wired as one aggregate event |
| Remittance delete | Allowed for any status; marks commissions `Reversed`, rolls back renewal dates, hard deletes details and the header | Gated locally (R4); no `DELETE` event; the applier rejects every remittance delete |
| Renewal ledger and member updates | `handleMemberRenewal` inserts `member_renewals` and updates renewal dates, MF lock, honorary years/status inside a remittance save | Wired: one ledger INSERT and one member UPDATE per renewed member, after the remittance aggregate |
| Death case, bulk deduction, individual deduction | Insert one `death_cases` row plus one `damayan_deductions` row per affected active member | Wired as one aggregate event carrying the explicit affected-member set |
| HDA deduction | Insert one `hda_deductions` row per eligible member | Wired: one INSERT event per deduction |
| Coordinator, personnel, branch delete | Hard delete | Gated locally (R2); no `DELETE` event |
| Applier `DELETE` | Refuses every delete event in v1; the tombstone branch is kept behind a disabled flag for the future policy | No producer emits `DELETE` today |

Two properties of the current code make this gate necessary:

1. **`deleted_at` is not observed by business queries.** Outside the sync
   modules, no query filters `deleted_at`. A row soft-deleted by the applier
   would still be listed, counted, and included in totals. Applying a synced
   delete today would therefore neither remove nor reverse the record, and the
   row would block a later insert with the same `sync_uuid`.

2. **Outbox events can outlive a locally deleted row.** The outbox writer runs
   when the sync schema and installation profile are present, even while
   `sync.enabled = false`. Export is manual. Concrete failures:

   - Branch creates member M, then deletes M before export. The hard delete
     leaves M's `PENDING` INSERT in the outbox. Export sends it; the owner
     creates M. M exists only on the owner, and no event records the delete.
   - Branch creates Draft remittance R, then deletes R before export. The
     pending INSERT resurrects R as a Draft on the owner.
   - Branch deletes a member whose details belong to an already exported
     completed remittance. The local delete removes those details and rewrites
     `TotalDeposit` without any event. The peer keeps the old aggregate.

The last case is the most dangerous: a member delete mutates exported
remittance data, not just the member row.

## 3. Findings that drive the rules

- **F1.** A synced `DELETE` is currently a soft delete that business code does
  not honor.
- **F2.** A local hard delete does not cancel pending outbox rows.
- **F3.** Remittance deletion has side effects that depend on local state:
  commission status changes, renewal-date rollback, and total recomputation.
  Replaying those effects on a peer is not guaranteed to produce the same
  result.
- **F4.** Bulk death cases and deductions snapshot the active member set at
  process time. A peer applying the same command later could affect a different
  set; the original affected set must travel explicitly. The death-case
  aggregate now carries that set.
- **F5.** Member deletion is a cascade that touches financial history and
  exported aggregates.

## 4. Proposed v1 rules

These rules keep the existing UI and behavior for data that has not left the
installation, and refuse only operations that would make two installations
diverge.

**R1 — No delete events in v1.** No producer emits `DELETE`. The applier
rejects every `DELETE` event until business queries honor `deleted_at` and a
tombstone policy is approved. This prevents an invisible tombstone from being
created by a hand-built or future package.

**R2 — Outbox-aware delete gate.** A local hard delete is allowed only when
every outbox row for every affected entity is still `PENDING`. In the same
transaction as the business delete:

1. collect the `sync_uuid` values of the row and every row the existing delete
   path removes or updates;
2. lock their outbox rows and check the status;
3. if any row is not `PENDING` (for example `PACKAGED`, `SENT`, `ACKED`, or
   `FAILED`), refuse the delete with a stable operator code:
   `SYNC_DELETE_BLOCKED_EXPORTED` for an exported event, or
   `SYNC_DELETE_BLOCKED_AGGREGATE` for a surviving aggregate;
4. otherwise delete the `PENDING` outbox rows and run the existing delete
   unchanged.

Rows with no outbox rows (created before the sync schema, or on an installation
without the profile) pass the gate and keep today's behavior.

Aggregate payloads are immutable snapshots. Cancelling a `PENDING` event is safe
only when the delete removes the entire entity that the event describes. For a
remittance delete, the whole aggregate disappears, so cancelling its pending
event is correct. For a member delete, the remittance aggregate survives but one
of its details disappears; a pending remittance event cannot be patched by
cancelling it. That case is blocked (R3) unless the remittance is re-recorded
after the member change.

**R3 — Member delete is gated over the whole cascade.** The gate covers the
member plus the rows the cascade touches: remittance details, commissions,
renewals, HDA deductions, death cases, damayan deductions, and every affected
remittance header whose `TotalDeposit` would be recomputed. Any exported event
on any of those rows blocks the delete. Any affected remittance header with an
outbox row of any status also blocks the delete, because the header's aggregate
snapshot still references the member's detail. A member whose financial history
has left the installation must be retired through status
(`Inactive`/`Deceased`), not deleted.

**R4 — Remittance delete follows the same gate.** A Draft or Completed
remittance may still be deleted while all of its outbox rows are `PENDING`,
preserving current behavior for never-exported data. If any event has been
packaged, the delete is refused and a future reversal flow is required. R4 does
not authorize replaying the current commission/renewal side effects on a peer.

**R5 — No posted-financial updates.** `UPDATE` attempts on posted financial
rows remain conflicts, as today. A correction is not an update.

**R6 — `sync.enabled` is not the gate.** The gate keys off actual outbox
provenance, because outbox writes and manual export already work while
`sync.enabled = false`.

**R7 — No insert wiring before the gate ships.** Renewals, death cases,
deductions, and HDA deductions must not be wired until R2–R4 are implemented and
tested, so a newly created row cannot be locally deleted while its event is
pending.

**R8 — Schema-disabled installations are untouched.** With no sync schema or
incomplete profile, the helper returns "no sync" and the existing delete runs
exactly as it does today.

**R9 — Cancellation removes bookkeeping only.** Deleting `PENDING` outbox rows
is not a business delete and removes no business history. Once packaged, an
event is immutable; the package and acknowledgment records remain.

## 5. Future reversal and adjustment model (v2)

Corrections need an explicit, referenced compensating record. Three options
were considered:

| Option | Description | Verdict |
|---|---|---|
| A. Compensating adjustment rows | Append a new row that references the original (`adjusts_sync_uuid`, `adjusts_event_id`, reason, amount/effect) and is netted by reports | **Recommended** |
| B. Status reversal | Change `Status` to `Reversed` and exclude reversed rows from reports | Rejected for v1: changes business columns, UI, and every calculation |
| C. Soft-delete tombstone | Mark rows deleted and filter every query | Rejected for v1: all business queries and reports would need changes |

Recommended v2 shape:

- A completed-remittance reversal is one aggregate event: reversal header,
  commission reversals, and renewal-date compensation. It never hard-deletes
  the remittance, its details, or its commissions.
- A death-case or deduction reversal enumerates the exact original affected
  members and amounts. It never recomputes the affected set on the peer.
- Adjustments carry the original entity/event reference, a reason, the actor,
  and the effective date. Reports net the adjustment against the original.
- The event model, schema, applier, conflict handling, audit trail, and reports
  change together, after owner approval. A new operation or entity type needs a
  schema migration for the outbox/inbox operation constraints.
- Reversals require an explicit operator action and an audit record; they are
  never automatic.

## 6. Pilot policy

The pilot remains test-data only and creates no deletes or corrections. The
runbook already forbids editing or deleting existing rows. Acceptance adds one
check:

```sql
SELECT o.entity_type, o.entity_sync_uuid, o.status
  FROM sync_outbox o
 WHERE o.status <> 'ACKED'
   AND (
     (o.entity_type = 'member'
       AND NOT EXISTS (SELECT 1 FROM members x WHERE x.sync_uuid = o.entity_sync_uuid))
     OR
     (o.entity_type = 'remittance'
       AND NOT EXISTS (SELECT 1 FROM remittances x WHERE x.sync_uuid = o.entity_sync_uuid))
   );
```

The result must be empty: no pending, packaged, or sent event may reference a
row that no longer exists locally.

## 7. Implementation plan after approval

Status as of 2026-12-13: steps 1–5 are implemented and tested. The full
25-suite sweep passes. A read-only rehearsal against a restored production copy
(3,320 members, 164 remittances) produced cancel/protect sets that exactly
matched independent SQL, with no business rows changed. Insert wiring in step 5
is implemented and was rehearsed on a restored production copy (HDA, death-case
aggregate, renewal ledger, and member snapshot; all rolled back). A six-event
pilot package was also applied end to end between two disposable databases with
the acknowledgment closing every outbox row.

1. Add the outbox cancellation helper with unit and database tests. No business
   path calls it yet.
2. Gate `remittances:delete` and `members:delete` (R2–R4) with transactional
   tests, including the member cascade and schema-disabled regression.
3. Gate coordinator, personnel, and branch deletes, which are single-entity
   cases.
4. Run the full regression sweep and a disposable-copy rehearsal.
5. Wire append-only inserts in this order: HDA deductions, death cases with
   their deduction children as one aggregate, then renewals (ledger plus a
   member update event).
6. Re-run the platform pilot with test data only.

## 8. Approval checklist

- [x] Approve R1–R9 as the v1 policy.
- [x] Confirm that a never-exported Completed remittance may still be deleted
      (recommended, preserves current behavior) rather than blocking all
      completed deletes immediately.
- [x] Confirm the applier rejects every `DELETE` event in v1.
- [x] Confirm no reversal/adjustment UI or event is built for v1.
- [x] Approve the implementation order in section 7.

The v2 reversal/adjustment model in section 5 remains a proposal. Nothing in v2
is approved or implemented by this checklist.
