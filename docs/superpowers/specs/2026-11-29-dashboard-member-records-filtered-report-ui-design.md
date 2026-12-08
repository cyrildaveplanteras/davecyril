# Dashboard Member Records Filtered Report UI Design

Date: 2026-11-29

## Status

Approved by the user for written spec review. Implementation has not started.

## Context

The dashboard's current `Member Records` block is a general management table. It calls `getMembers({ page: 1, pageSize: 50 })`, ignores the `Members by Location` selections, and includes 17 columns with row action icons. The Reports page already has a compact `Member Master List` result layout using `.report-result-wrap`, `.mml-summary-bar`, `.card.report-result-card`, and `.mml-report-table`.

The user wants the dashboard `Member Records` area to:

1. Match the location currently selected in `Members by Location`.
2. Use the visual design of the Reports `Member Master List` result table.

## Goal

Replace the dashboard `Member Records` block with a compact Reports-style result card driven by the existing region, municipality, and barangay selections.

## Scope

### In scope

- `D:\goldenhope-electron\src\js\dashboard.js`
  - Replace the `<!-- MEMBERS LIST -->` markup.
  - Replace `renderMemberListInDashboard()` with a filter-aware renderer.
  - Refresh member records on initial render and on every location filter change/reset.
  - Add client-side Export CSV and Print handlers for the visible rows.
  - Remove stale dashboard calls to `mlTotalCount`, `mlPageSize`, `mlBody`, `mlFoot`, `mlPagination`, `changeMemberPageSize()`, `selectMemberRow()`, and `selectedMemberId`.
- `D:\goldenhope-electron\src\css\styles.css`
  - Add dashboard-scoped styles that reuse the Reports result/MML table look.
  - Add responsive rules for the report-style table.
- Keep the temporary worktree files in sync after main checkout changes:
  - `C:\Users\Hp\AppData\Local\Temp\opencode\goldenhope-worktrees\members-by-location-widget\src\js\dashboard.js`
  - `C:\Users\Hp\AppData\Local\Temp\opencode\goldenhope-worktrees\members-by-location-widget\src\css\styles.css`

### Out of scope

- `main.js`, `preload.js`, database schema, and report APIs.
- Reports page behavior or `reports.js`.
- The full-page Member Records screen in `member-list.js`.
- Adding row action buttons, pagination, or extra backend columns.
- Git commits.

## UI Design

The `Members by Location` widget remains unchanged and directly above the new member records result.

Replace the current `.members-list` block with a Reports-style result:

```html
<div class="member-records-report report-result-wrap">
  <div class="report-result-header">
    <h3>Member Records</h3>
    <span class="report-result-count" id="memberRecordsCount">—</span>
  </div>

  <div class="mml-summary-bar">
    <div class="mml-summary-item">
      <span class="mml-summary-label">Region</span>
      <span class="mml-summary-value" id="memberRecordsRegion">All Regions</span>
    </div>
    <div class="mml-summary-item">
      <span class="mml-summary-label">Municipality</span>
      <span class="mml-summary-value" id="memberRecordsMunicipality">All Municipalities</span>
    </div>
    <div class="mml-summary-item">
      <span class="mml-summary-label">Barangay</span>
      <span class="mml-summary-value" id="memberRecordsBarangay">All Barangays</span>
    </div>
    <div class="mml-summary-item">
      <span class="mml-summary-label">Total</span>
      <span class="mml-summary-value" id="memberRecordsTotal">—</span>
    </div>
  </div>

  <div class="card report-result-card member-records-card">
    <div class="card-header">
      <h3>Member Master List</h3>
      <div class="btn-group">
        <button type="button" class="btn btn-primary btn-sm" id="memberRecordsExportBtn" onclick="exportDashboardMemberRecordsCSV()">Export CSV</button>
        <button type="button" class="btn btn-success btn-sm" id="memberRecordsPrintBtn" onclick="printDashboardMemberRecords()">Print</button>
      </div>
    </div>
    <div class="card-body">
      <div class="table-container mml-table-container">
        <div class="mml-meta">
          <span id="memberRecordsMeta">Generated from current location filters</span>
          <span id="memberRecordsLimitNote"></span>
        </div>
        <table class="mml-report-table member-records-table">
          <thead>
            <tr>
              <th>No.</th>
              <th>Member's Name</th>
              <th>Address</th>
              <th>AF No.</th>
              <th>Contact No.</th>
              <th>MSC</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody id="memberRecordsBody"></tbody>
        </table>
      </div>
    </div>
  </div>
</div>
```

Column mapping from `getMemberFilteredList` rows:

- No. = 1-based index of the loaded rows.
- Member’s Name = `full_name`.
- Address = `barangay_name`, `municipality_name`, `region_name` joined with commas; omit missing parts.
- AF No. = `af_no`.
- Contact No. = `contact_no`.
- MSC = `msc`.
- Status = `member_status`, rendered with the existing `statusBadge()` helper.

No row action icons and no pagination controls are shown.

## Data and Behavior

### State

Read the existing module-level location state in `dashboard.js`:

- `selectedLocationRegionId`
- `selectedLocationMunicipalityId`
- `selectedLocationBarangayId`

Use the existing select helpers for display text:

- `getLocationElement('region')`
- `getLocationElement('municipality')`
- `getLocationElement('barangay')`
- `selectedOptionText(select)`

### API

Use only the existing preload API:

```js
window.api.getMemberFilteredList({
  regionId,
  municipalityId,
  barangayId,
  page: 1,
  pageSize: 500
})
```

Response shape from `members:filtered-list`:

```js
{
  success: true,
  data: rows,
  total: number,
  page: number,
  pageSize: number
}
```

- `pageSize: 500` is the current backend maximum.
- If `total > rows.length`, show `Showing first 500 of N matching members` in `#memberRecordsLimitNote`.
- Valid `total` values render as the count.
- Failed or malformed responses render `—`; never substitute `0` for unknown values.
- Failures are logged with `console.error`.

### Refresh triggers

Call `renderMemberRecordsInDashboard()` from:

- dashboard initial render, next to the current `renderMemberListInDashboard()` call
- `selectLocationRegion()`
- `selectLocationMunicipality()`
- `selectLocationBarangay()`
- `resetLocationFilters()`

Refresh member records in addition to `refreshLocationCounts()`; do not replace count refreshing.

### Load sequencing

Add a module-level `memberRecordsLoadId` counter.

- Increment at the start of every `renderMemberRecordsInDashboard()` call.
- Capture the generated ID before calling `getMemberFilteredList`.
- Ignore `.then()` and `.catch()` results when the captured ID no longer matches the current counter.
- This prevents slower older location selections from overwriting newer results.

### Rendering states

- Loading: one row spanning all 7 columns with `Loading members for the selected location...`.
- Empty: one row spanning all 7 columns with `No members found for the selected location.` and count `0`.
- Error: one row spanning all 7 columns with `Unable to load member records.` and count `—`.
- Unknown/failed total: count `—`.
- Rows are escaped with `escapeHtml()` before insertion into HTML.

## Actions

### Export CSV

`exportDashboardMemberRecordsCSV()`:

- Exports the currently loaded rows only, maximum 500.
- Uses the visible columns and headers.
- Properly quotes CSV values and escapes embedded double quotes.
- Uses a Blob download named `member-records-<date>.csv`.

### Print

`printDashboardMemberRecords()`:

- Calls `window.print()`.
- Uses existing card/table print behavior; no new print backend.

## Styling

- Use existing Reports classes where possible:
  - `.report-result-wrap`
  - `.report-result-header`
  - `.report-result-count`
  - `.mml-summary-bar`
  - `.mml-summary-item`
  - `.mml-summary-label`
  - `.mml-summary-value`
  - `.card.report-result-card`
  - `.mml-meta`
  - `.mml-table-container`
  - `.mml-report-table`
- Add a dashboard-specific wrapper rule so the result appears below the Members by Location widget with appropriate spacing.
- Keep `.mml-report-table` compact with dark green header, borders, zebra rows, and hover state consistent with Reports.
- Adjust `min-width` for the 7-column dashboard table instead of inheriting Reports' 1200px minimum.
- Responsive behavior:
  - below `768px`, summary items stack or wrap naturally
  - table remains horizontally scrollable via `.mml-table-container`

## Acceptance Criteria

1. Selecting a region, municipality, or barangay updates both the location counts and the Member Records table without a page reload.
2. Resetting location filters refreshes Member Records back to all members.
3. Member Records uses the compact Reports `Member Master List` result layout and `.mml-report-table` styling.
4. The table has exactly 7 columns: No., Member’s Name, Address, AF No., Contact No., MSC, Status.
5. No pagination controls, row action icons, or `ml*` IDs remain in the dashboard Member Records block.
6. Counts and empty/error states behave as specified.
7. Export CSV and Print act on the currently loaded filtered rows.
8. No backend files are changed.
9. `node --check src/js/dashboard.js` passes.
10. Targeted `git diff --check -- src/js/dashboard.js src/css/styles.css` passes.
11. Main checkout and temporary worktree copies of `dashboard.js` and `styles.css` match.

## Verification Plan

- Run `node --check` on both main and worktree `dashboard.js`.
- Run targeted `git diff --check` on both copies.
- Static checks:
  - exactly one `Member Records` heading
  - no `mlBody`, `mlTotalCount`, `mlPageSize`, `mlPagination`, `mlFoot` in dashboard markup
  - `getMemberFilteredList` called in the dashboard renderer
  - location handlers call `renderMemberRecordsInDashboard`
  - `.mml-report-table` present in dashboard markup
- Manual browser verification is unavailable in this environment; user must reload the app and visually verify.

## Self-Review Checklist

- [x] No backend changes.
- [x] Uses existing API response shape.
- [x] Avoids duplicate IDs from the old Member Records block.
- [x] Handles stale async responses.
- [x] Handles empty, error, and unknown-count cases.
- [x] Escapes all dynamic strings rendered into HTML.
- [x] Preserves existing Members by Location widget.
- [x] Keeps main checkout and worktree in sync.
- [x] No git commit included.
