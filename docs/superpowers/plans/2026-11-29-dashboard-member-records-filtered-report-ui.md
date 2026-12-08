# Dashboard Member Records Filtered Report UI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the dashboard Member Records section use the Members by Location selections and display results with the compact Reports Member Master List styling.

**Architecture:** Replace only the dashboard’s Member Records block with a report-style result card. Use the existing `getMemberFilteredList` preload API, keep all logic in `dashboard.js`, and reuse existing Reports CSS classes with dashboard-scoped refinements in `styles.css`.

**Tech Stack:** Electron renderer JavaScript, plain CSS, existing preload IPC bridge.

## Global Constraints

- Do not commit changes.
- Do not modify `main.js`, `preload.js`, `reports.js`, `member-list.js`, or any database/report API.
- Use only `window.api.getMemberFilteredList({ regionId, municipalityId, barangayId, page: 1, pageSize: 500 })`.
- Backend `pageSize` maximum is 500; show a note when results are truncated.
- Failed or malformed responses show `—`; never substitute `0` for an unknown count.
- Do not add row action icons, pagination, or `ml*` IDs to the dashboard Member Records block.
- Main checkout and temporary worktree copies of `dashboard.js` and `styles.css` must match after implementation.
- No browser-driving tool is available; verify with static checks and tell the user to reload visually.

---

### Task 1: Replace dashboard Member Records markup and add report styling

**Files:**
- Modify: `D:\goldenhope-electron\src\js\dashboard.js:144-198`
- Modify: `D:\goldenhope-electron\src\css\styles.css` near the MML CSS block at `7528-7630`
- Mirror later: worktree copies of both files

**Interfaces:**
- Consumes: existing Reports CSS classes `.report-result-wrap`, `.report-result-header`, `.report-result-count`, `.mml-summary-bar`, `.mml-summary-item`, `.card.report-result-card`, `.mml-meta`, `.mml-table-container`, `.mml-report-table`.
- Produces: DOM IDs `memberRecordsCount`, `memberRecordsRegion`, `memberRecordsMunicipality`, `memberRecordsBarangay`, `memberRecordsTotal`, `memberRecordsMeta`, `memberRecordsLimitNote`, `memberRecordsBody`; buttons call `exportDashboardMemberRecordsCSV()` and `printDashboardMemberRecords()`.

- [ ] **Step 1: Replace the old `<!-- MEMBERS LIST -->` block**

Replace the entire block from `<!-- MEMBERS LIST -->` through its closing `</div>` with exactly:

```html
  <!-- MEMBER RECORDS REPORT -->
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

- [ ] **Step 2: Add dashboard-scoped CSS**

Append this CSS after the existing `.mml-report-table tr:hover td` rule near `styles.css:7630`:

```css
/* ===== DASHBOARD MEMBER RECORDS REPORT ===== */
.member-records-report {
  margin-top: 24px;
}

.member-records-report .report-result-header {
  margin-bottom: 12px;
}

.member-records-card .card-header {
  align-items: center;
  justify-content: space-between;
}

.member-records-card .mml-meta {
  gap: 16px;
  flex-wrap: wrap;
}

.member-records-table {
  min-width: 900px;
}

.member-records-table td.ml-mr-number,
.member-records-table td.ml-mr-af,
.member-records-table td.ml-mr-contact,
.member-records-table td.ml-mr-msc,
.member-records-table td.ml-mr-status {
  text-align: center;
}

.member-records-table td.ml-mr-name {
  font-weight: 600;
}

.member-records-table td.ml-mr-address {
  min-width: 220px;
}

@media (max-width: 768px) {
  .member-records-report .mml-summary-item {
    min-width: 120px;
  }

  .member-records-table {
    min-width: 760px;
  }
}
```

- [ ] **Step 3: Verify markup and syntax**

Run:

```powershell
node --check "D:\goldenhope-electron\src\js\dashboard.js"
```

Expected: exit `0`.

Run:

```powershell
"HEADINGS=$((Select-String -Path 'D:\goldenhope-electron\src\js\dashboard.js' -Pattern '<h3>Member Records</h3>' | Measure-Object).Count)"
"OLD_IDS=$((Select-String -Path 'D:\goldenhope-electron\src\js\dashboard.js' -Pattern 'mlBody|mlTotalCount|mlPageSize|mlPagination|mlFoot' | Measure-Object).Count)"
"REPORT_TABLE=$((Select-String -Path 'D:\goldenhope-electron\src\js\dashboard.js' -Pattern 'mml-report-table member-records-table' | Measure-Object).Count)"
```

Expected: `HEADINGS=1`, `OLD_IDS=0`, `REPORT_TABLE=1`.

---

### Task 2: Implement filtered report renderer and actions

**Files:**
- Modify: `D:\goldenhope-electron\src\js\dashboard.js:1163-1170` and `1481-1532`

**Interfaces:**
- Consumes: `getLocationElement`, `selectedOptionText`, `selectedLocationRegionId`, `selectedLocationMunicipalityId`, `selectedLocationBarangayId`, `statusBadge`, `escapeHtml`, `window.api.getMemberFilteredList`.
- Produces: `memberRecordsRows`, `memberRecordsLoadId`, `renderMemberRecordsInDashboard()`, `updateDashboardMemberRecordsSummary()`, `buildDashboardMemberAddress()`, `exportDashboardMemberRecordsCSV()`, `printDashboardMemberRecords()`.

- [ ] **Step 1: Add member records state**

Immediately after `let locationCountLoadId = 0;` add:

```js
let memberRecordsRows = [];
let memberRecordsLoadId = 0;
```

- [ ] **Step 2: Replace `renderMemberListInDashboard()`**

Replace the entire existing `function renderMemberListInDashboard() { ... }` block with:

```js
function updateDashboardMemberRecordsSummary() {
  setLocationText('memberRecordsRegion', selectedOptionText('locationRegionDropdown', 'All Regions'));
  setLocationText('memberRecordsMunicipality', selectedOptionText('locationMunDropdown', 'All Municipalities'));
  setLocationText('memberRecordsBarangay', selectedOptionText('locationBrgyDropdown', 'All Barangays'));

  const meta = [
    'Generated from current location filters:',
    selectedOptionText('locationRegionDropdown', 'All Regions'),
    selectedOptionText('locationMunDropdown', 'All Municipalities'),
    selectedOptionText('locationBrgyDropdown', 'All Barangays')
  ].join(' ');
  setLocationText('memberRecordsMeta', meta);
}

function buildDashboardMemberAddress(member) {
  return [member && member.barangay_name, member && member.municipality_name, member && member.region_name]
    .map(part => String(part || '').trim())
    .filter(Boolean)
    .join(', ');
}

function renderMemberRecordsInDashboard() {
  const tbody = document.getElementById('memberRecordsBody');
  if (!tbody) return;

  const countEl = document.getElementById('memberRecordsCount');
  const totalEl = document.getElementById('memberRecordsTotal');
  const limitEl = document.getElementById('memberRecordsLimitNote');
  const loadId = ++memberRecordsLoadId;

  memberRecordsRows = [];
  updateDashboardMemberRecordsSummary();

  tbody.innerHTML = '<tr><td colspan="7" class="text-center">Loading members for the selected location...</td></tr>';
  if (countEl) countEl.textContent = '—';
  if (totalEl) totalEl.textContent = '—';
  if (limitEl) limitEl.textContent = '';

  if (!window.api || typeof window.api.getMemberFilteredList !== 'function') {
    console.error('[Dashboard] getMemberFilteredList is unavailable');
    tbody.innerHTML = '<tr><td colspan="7" class="text-center" style="color:var(--danger)">Unable to load member records.</td></tr>';
    return;
  }

  window.api.getMemberFilteredList({
    regionId: selectedLocationRegionId,
    municipalityId: selectedLocationMunicipalityId,
    barangayId: selectedLocationBarangayId,
    page: 1,
    pageSize: 500
  }).then(result => {
    if (loadId !== memberRecordsLoadId) return;

    if (!result || result.success !== true || !Array.isArray(result.data) || !Number.isSafeInteger(result.total) || result.total < 0) {
      throw new Error('Invalid filtered member response');
    }

    const rows = result.data;
    const total = result.total;
    memberRecordsRows = rows;

    if (countEl) countEl.textContent = `${total} members`;
    if (totalEl) totalEl.textContent = String(total);
    if (limitEl) limitEl.textContent = rows.length < total ? `Showing first ${rows.length} of ${total} matching members` : '';

    if (rows.length === 0) {
      tbody.innerHTML = '<tr><td colspan="7" class="text-center">No members found for the selected location.</td></tr>';
      return;
    }

    tbody.innerHTML = rows.map((member, index) => `
      <tr>
        <td class="ml-mr-number">${index + 1}</td>
        <td class="ml-mr-name">${escapeHtml(member.full_name || '') || '<span class="ml-na">—</span>'}</td>
        <td class="ml-mr-address">${escapeHtml(buildDashboardMemberAddress(member)) || '<span class="ml-na">—</span>'}</td>
        <td class="ml-mr-af">${escapeHtml(member.af_no || '') || '<span class="ml-na">—</span>'}</td>
        <td class="ml-mr-contact">${escapeHtml(member.contact_no || '') || '<span class="ml-na">—</span>'}</td>
        <td class="ml-mr-msc">${escapeHtml(member.msc || '') || '<span class="ml-na">—</span>'}</td>
        <td class="ml-mr-status">${statusBadge(member.member_status || 'Active')}</td>
      </tr>
    `).join('');
  }).catch(error => {
    if (loadId !== memberRecordsLoadId) return;

    console.error('[Dashboard] Failed to load filtered member records:', error);
    memberRecordsRows = [];
    if (countEl) countEl.textContent = '—';
    if (totalEl) totalEl.textContent = '—';
    if (limitEl) limitEl.textContent = '';
    tbody.innerHTML = '<tr><td colspan="7" class="text-center" style="color:var(--danger)">Unable to load member records.</td></tr>';
  });
}

function exportDashboardMemberRecordsCSV() {
  if (!Array.isArray(memberRecordsRows) || memberRecordsRows.length === 0) return;

  const headers = ['No.', "Member's Name", 'Address', 'AF No.', 'Contact No.', 'MSC', 'Status'];
  const quote = value => `"${String(value === null || value === undefined ? '' : value).replace(/"/g, '""')}"`;
  const rows = memberRecordsRows.map((member, index) => [
    String(index + 1),
    member.full_name || '',
    buildDashboardMemberAddress(member),
    member.af_no || '',
    member.contact_no || '',
    member.msc || '',
    member.member_status || 'Active'
  ].map(quote).join(','));

  const csv = [headers.map(quote).join(','), ...rows].join('\r\n');
  const blob = new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `member-records-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

function printDashboardMemberRecords() {
  window.print();
}
```

- [ ] **Step 3: Verify renderer statically**

Run:

```powershell
node --check "D:\goldenhope-electron\src\js\dashboard.js"
```

Expected: exit `0`.

Run:

```powershell
"RENDERER=$((Select-String -Path 'D:\goldenhope-electron\src\js\dashboard.js' -Pattern 'function renderMemberRecordsInDashboard' | Measure-Object).Count)"
"OLD_RENDERER=$((Select-String -Path 'D:\goldenhope-electron\src\js\dashboard.js' -Pattern 'function renderMemberListInDashboard' | Measure-Object).Count)"
"FILTERED_LIST=$((Select-String -Path 'D:\goldenhope-electron\src\js\dashboard.js' -Pattern 'getMemberFilteredList' | Measure-Object).Count)"
"LOAD_GUARD=$((Select-String -Path 'D:\goldenhope-electron\src\js\dashboard.js' -Pattern 'memberRecordsLoadId' | Measure-Object).Count)"
```

Expected: `RENDERER=1`, `OLD_RENDERER=0`, `FILTERED_LIST=1`, `LOAD_GUARD>=4`.

---

### Task 3: Wire refresh triggers, sync worktree, and run final checks

**Files:**
- Modify: `D:\goldenhope-electron\src\js\dashboard.js:352-353`, `1334-1335`, `1366-1367`, `1389-1390`, `1404-1405`
- Copy: main `src/js/dashboard.js` and `src/css/styles.css` to matching worktree paths

**Interfaces:**
- Consumes: `renderMemberRecordsInDashboard()` from Task 2.
- Produces: Member Records refreshes on all location changes/reset and identical main/worktree files.

- [ ] **Step 1: Change initial render call**

Replace:

```js
  initLocationFiltersAfterRender();
  renderMemberListInDashboard();
```

with:

```js
  initLocationFiltersAfterRender();
  renderMemberRecordsInDashboard();
```

- [ ] **Step 2: Add refresh to region change**

Replace:

```js
  updateLocationLabels();
  refreshLocationCounts();

  if (!selectedLocationRegionId) return;
```

with:

```js
  updateLocationLabels();
  refreshLocationCounts();
  renderMemberRecordsInDashboard();

  if (!selectedLocationRegionId) return;
```

- [ ] **Step 3: Add refresh to municipality change**

Replace:

```js
  updateLocationLabels();
  refreshLocationCounts();

  if (!selectedLocationMunicipalityId) return;
```

with:

```js
  updateLocationLabels();
  refreshLocationCounts();
  renderMemberRecordsInDashboard();

  if (!selectedLocationMunicipalityId) return;
```

- [ ] **Step 4: Add refresh to barangay change**

Replace:

```js
function selectLocationBarangay() {
  const barangaySelect = getLocationElement('locationBrgyDropdown');
  selectedLocationBarangayId = barangaySelect ? parseLocationId(barangaySelect.value) : null;
  updateLocationLabels();
  refreshLocationCounts();
}
```

with:

```js
function selectLocationBarangay() {
  const barangaySelect = getLocationElement('locationBrgyDropdown');
  selectedLocationBarangayId = barangaySelect ? parseLocationId(barangaySelect.value) : null;
  updateLocationLabels();
  refreshLocationCounts();
  renderMemberRecordsInDashboard();
}
```

- [ ] **Step 5: Add refresh to reset**

Replace:

```js
  updateLocationLabels();
  refreshLocationCounts();
}

async function fetchMembersByLocation(filters = null) {
```

with:

```js
  updateLocationLabels();
  refreshLocationCounts();
  renderMemberRecordsInDashboard();
}

async function fetchMembersByLocation(filters = null) {
```

- [ ] **Step 6: Sync worktree files**

Copy main files to worktree:

```powershell
Copy-Item -LiteralPath 'D:\goldenhope-electron\src\js\dashboard.js' -Destination 'C:\Users\Hp\AppData\Local\Temp\opencode\goldenhope-worktrees\members-by-location-widget\src\js\dashboard.js' -Force
Copy-Item -LiteralPath 'D:\goldenhope-electron\src\css\styles.css' -Destination 'C:\Users\Hp\AppData\Local\Temp\opencode\goldenhope-worktrees\members-by-location-widget\src\css\styles.css' -Force
```

Expected: no output; both command exits are success.

- [ ] **Step 7: Run final verification**

Run:

```powershell
node --check "D:\goldenhope-electron\src\js\dashboard.js"
"MAIN_NODE_EXIT=$LASTEXITCODE"
node --check "src\js\dashboard.js"
"WT_NODE_EXIT=$LASTEXITCODE"
git -C "D:\goldenhope-electron" diff --check -- src/js/dashboard.js src/css/styles.css
"MAIN_DIFF_EXIT=$LASTEXITCODE"
git diff --check -- src/js/dashboard.js src/css/styles.css
"WT_DIFF_EXIT=$LASTEXITCODE"
```

Expected: all four `*_EXIT=0`.

Run from `D:\goldenhope-electron`:

```powershell
"CALL_COUNT=$((Select-String -Path 'src\js\dashboard.js' -Pattern 'renderMemberRecordsInDashboard\(\)' | Measure-Object).Count)"
"OLD_CALL=$((Select-String -Path 'src\js\dashboard.js' -Pattern 'renderMemberListInDashboard' | Measure-Object).Count)"
"HEADINGS=$((Select-String -Path 'src\js\dashboard.js' -Pattern '<h3>Member Records</h3>' | Measure-Object).Count)"
"OLD_IDS=$((Select-String -Path 'src\js\dashboard.js' -Pattern 'mlBody|mlTotalCount|mlPageSize|mlPagination|mlFoot' | Measure-Object).Count)"
"EXPORT_BTN=$((Select-String -Path 'src\js\dashboard.js' -Pattern 'exportDashboardMemberRecordsCSV' | Measure-Object).Count)"
"PRINT_BTN=$((Select-String -Path 'src\js\dashboard.js' -Pattern 'printDashboardMemberRecords' | Measure-Object).Count)"
```

Expected: `CALL_COUNT>=6`, `OLD_CALL=0`, `HEADINGS=1`, `OLD_IDS=0`, `EXPORT_BTN>=2`, `PRINT_BTN>=2`.

- [ ] **Step 8: Report verification limits**

Tell the user static checks passed and ask them to reload the app and visually verify:

- region/municipality/barangay selections update Member Records
- Report-style table and summary bar render correctly
- reset restores all members
- Export CSV downloads visible rows
- Print opens the print dialog

Do not claim browser verification was performed.

---

## Self-Review

- [x] Spec coverage: markup, styling, API, refresh triggers, stale-response guard, truncation note, export/print, empty/error states, sync, and verification are all assigned to tasks.
- [x] Placeholder scan: no `TBD`, `TODO`, “implement later”, or unspecified behavior remains.
- [x] Type consistency: `getMemberFilteredList` payload uses camelCase keys; response uses `success`, `data`, `total`; generated DOM IDs and function names match across tasks.
- [x] No commits are included, matching the user’s standing constraint.
