# Members by Location Screenshot-Matched Widget Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace only the dashboard Members by Location widget with a screenshot-matched three-card layout whose Region → Municipality → Barangay filters and member counts work from database APIs.

**Architecture:** The existing dashboard is generated in `renderDashboardImpl()` by assigning a template literal into `contentArea`. This plan replaces the widget markup, rewrites the renderer-side location state/filter helpers in the same file, and replaces the old widget CSS block. No IPC, preload, schema, or backend changes are required.

**Tech Stack:** Electron renderer JavaScript, plain DOM APIs, existing `window.api` IPC bridge, PostgreSQL through existing IPC handlers, custom CSS.

## Global Constraints

- Do not commit changes unless the user explicitly asks.
- Modify only `src/js/dashboard.js` and `src/css/styles.css`.
- Keep dashboard section order: System Statistics first, Members by Location second, Members List third.
- Do not alter System Statistics, Members List, charts, widgets, or quick actions.
- Use native `<select>` elements with `<option>` children only.
- Use existing APIs: `getRegions`, `getProvinces`, `getMunicipalities`, `getBarangays`, `getMemberFilteredCount`.
- `members:filtered-count` returns `{ success: true, data: { total: number } }`.
- Failed counts display `—`; never substitute `0` for an unknown/failed count.
- Municipality is disabled until Region is selected; Barangay is disabled until Municipality is selected.
- Empty select value means All.
- Desktop shows three cards; tablet shows two per row at `max-width: 1024px`; mobile shows one per row at `max-width: 768px`.
- `node --check src/js/dashboard.js` must pass after implementation.

## File Structure

- `src/js/dashboard.js`
  - Owns dashboard markup, location widget state, cascading option loading, labels, and count rendering.
  - Existing large renderer file; do not restructure unrelated sections.
- `src/css/styles.css`
  - Owns all dashboard styles.
  - Replace only the current Members by Location block at the end of the file.
- `docs/superpowers/specs/2026-11-29-members-by-location-ui-design.md`
  - Read-only source specification for this plan.

---

### Task 1: Replace Members by Location markup and CSS

**Files:**
- Modify: `D:\goldenhope-electron\src\js\dashboard.js:94-125`
- Modify: `D:\goldenhope-electron\src\css\styles.css:7777-7922`

**Interfaces:**
- Consumes: existing `renderDashboardImpl()` template literal and CSS variables (`--white`, `--border`, `--radius`, `--shadow`, `--text-secondary`, `--primary`).
- Produces DOM IDs consumed by Task 2:
  - `locationRegionDropdown`, `locationMunDropdown`, `locationBrgyDropdown`
  - `locationRegionName`, `locationMunicipalityName`, `locationBarangayName`
  - `locationRegionCount`, `locationMunicipalityCount`, `locationBarangayCount`
  - `locationMemberCount`, `locationContext`
  - global functions `resetLocationFilters()`, `selectLocationRegion()`, `selectLocationMunicipality()`, `selectLocationBarangay()`

- [ ] **Step 1: Replace the dashboard widget markup**

Replace the current block beginning with `<!-- MEMBERS BY LOCATION -->` and ending before `<!-- MEMBERS LIST -->` with exactly:

```html
  <!-- MEMBERS BY LOCATION -->
  <div class="members-by-location">
    <div class="mbL-header">
      <div class="mbL-header-title">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>
        <h3>Members by Location</h3>
      </div>
    </div>
    <div class="mbL-grid">
      <div class="mbL-card mbL-card--region">
        <div class="mbL-card-head">
          <span class="mbL-card-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="10" r="3"/><path d="M12 22s7-6.2 7-12a7 7 0 1 0-14 0c0 5.8 7 12 7 12z"/></svg></span>
          <span class="mbL-card-label">Region</span>
        </div>
        <select class="mbL-select" id="locationRegionDropdown" onchange="selectLocationRegion()">
          <option value="">Loading regions...</option>
        </select>
        <div class="mbL-card-value" id="locationRegionName">All Regions</div>
        <div class="mbL-card-count">Total Members: <strong id="locationRegionCount">—</strong></div>
      </div>
      <div class="mbL-card mbL-card--municipality">
        <div class="mbL-card-head">
          <span class="mbL-card-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 21h18"/><path d="M5 21V7l7-4 7 4v14"/><path d="M9 21v-6h6v6"/><path d="M9 10h.01"/><path d="M15 10h.01"/></svg></span>
          <span class="mbL-card-label">Municipality</span>
        </div>
        <select class="mbL-select" id="locationMunDropdown" onchange="selectLocationMunicipality()" disabled>
          <option value="">Select Region First</option>
        </select>
        <div class="mbL-card-value" id="locationMunicipalityName">All Municipalities</div>
        <div class="mbL-card-count">Total Members: <strong id="locationMunicipalityCount">—</strong></div>
      </div>
      <div class="mbL-card mbL-card--barangay">
        <div class="mbL-card-head">
          <span class="mbL-card-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 21V8l8-5 8 5v13"/><path d="M2 21h20"/><path d="M9 21v-6h6v6"/><path d="M8 10h.01"/><path d="M16 10h.01"/></svg></span>
          <span class="mbL-card-label">Barangay</span>
        </div>
        <select class="mbL-select" id="locationBrgyDropdown" onchange="selectLocationBarangay()" disabled>
          <option value="">Select Municipality First</option>
        </select>
        <div class="mbL-card-value" id="locationBarangayName">All Barangays</div>
        <div class="mbL-card-count">Total Members: <strong id="locationBarangayCount">—</strong></div>
      </div>
    </div>
    <div class="mbL-summary">
      <div class="mbL-summary-total">Total Members: <strong id="locationMemberCount">—</strong></div>
      <div class="mbL-context" id="locationContext">Showing all members</div>
      <button type="button" class="mbL-reset" onclick="resetLocationFilters()">Reset Filters</button>
    </div>
  </div>

```

- [ ] **Step 2: Replace the CSS block at the end of `styles.css`**

Replace the existing block from the `@media (max-width: 1024px)` rule for `.members-by-location .mbL-filter-row` through the final `.members-by-location .mbL-filter-count` rule with exactly:

```css
.members-by-location {
  margin-top: 24px;
  background: var(--white);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
  overflow: hidden;
}

.members-by-location .mbL-header {
  padding: 14px 20px;
  background: #174075;
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.members-by-location .mbL-header-title {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.members-by-location .mbL-header-title svg {
  width: 20px;
  height: 20px;
  flex: 0 0 auto;
}

.members-by-location .mbL-header h3 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: #fff;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.members-by-location .mbL-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 16px;
  padding: 20px;
}

.members-by-location .mbL-card {
  min-width: 0;
  padding: 16px;
  border: 1px solid #cbd8ef;
  border-radius: var(--radius);
  background: #e5ebfd;
}

.members-by-location .mbL-card--municipality {
  background: #e4f6ef;
  border-color: #b9dfcf;
}

.members-by-location .mbL-card--barangay {
  background: #eef3fd;
  border-color: #cbd8ef;
}

.members-by-location .mbL-card-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 12px;
}

.members-by-location .mbL-card-icon {
  width: 28px;
  height: 28px;
  border-radius: 50%;
  background: rgba(23, 64, 117, 0.1);
  color: #174075;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
}

.members-by-location .mbL-card-icon svg {
  width: 15px;
  height: 15px;
}

.members-by-location .mbL-card-label {
  font-size: 13px;
  font-weight: 600;
  color: #174075;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.members-by-location .mbL-select {
  width: 100%;
  height: 40px;
  padding: 8px 10px;
  border: 1px solid #b8c8e2;
  border-radius: calc(var(--radius) - 2px);
  background: var(--white);
  color: var(--text-primary);
  font-size: 13px;
  outline: none;
}

.members-by-location .mbL-select:focus {
  border-color: var(--primary);
  box-shadow: 0 0 0 2px rgba(23, 64, 117, 0.12);
}

.members-by-location .mbL-select:disabled {
  background: #edf0f5;
  color: var(--text-secondary);
  cursor: not-allowed;
}

.members-by-location .mbL-card-value {
  margin-top: 10px;
  font-size: 13px;
  font-weight: 500;
  color: #174075;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.members-by-location .mbL-card-count {
  margin-top: 6px;
  font-size: 12px;
  color: var(--text-secondary);
}

.members-by-location .mbL-card-count strong,
.members-by-location .mbL-summary-total strong {
  color: #174075;
}

.members-by-location .mbL-summary {
  margin: 0 20px 20px;
  padding: 14px 16px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--white);
  display: flex;
  align-items: center;
  gap: 16px;
}

.members-by-location .mbL-summary-total {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-secondary);
  white-space: nowrap;
}

.members-by-location .mbL-context {
  flex: 1;
  min-width: 0;
  font-size: 12px;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.members-by-location .mbL-reset {
  padding: 8px 14px;
  border: 1px solid #174075;
  border-radius: var(--radius);
  background: var(--white);
  color: #174075;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}

.members-by-location .mbL-reset:hover {
  background: #e5ebfd;
}

@media (max-width: 1024px) {
  .members-by-location .mbL-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 768px) {
  .members-by-location .mbL-grid {
    grid-template-columns: 1fr;
    gap: 12px;
    padding: 16px;
  }

  .members-by-location .mbL-header {
    padding: 12px 16px;
  }

  .members-by-location .mbL-summary {
    margin: 0 16px 16px;
    flex-direction: column;
    align-items: stretch;
  }

  .members-by-location .mbL-context {
    white-space: normal;
  }

  .members-by-location .mbL-reset {
    width: 100%;
  }
}
```

- [ ] **Step 3: Verify markup and CSS syntax**

Run:

```powershell
node --check src/js/dashboard.js
Select-String -Path src/js/dashboard.js -Pattern 'locationRegionDropdown|locationMunDropdown|locationBrgyDropdown|locationRegionCount|locationMemberCount|locationContext'
```

Expected:
- `node --check` exits with no output.
- `Select-String` prints the new IDs from the dashboard markup.

---

### Task 2: Replace location filtering and count logic

**Files:**
- Modify: `D:\goldenhope-electron\src\js\dashboard.js:1148-1434`

**Interfaces:**
- Consumes: DOM IDs produced by Task 1 and existing `window.api` bridge methods.
- Produces:
  - `initLocationFiltersAfterRender()`
  - `selectLocationRegion()`
  - `selectLocationMunicipality()`
  - `selectLocationBarangay()`
  - `resetLocationFilters()`
  - `fetchMembersByLocation(filters = null)`
  - `refreshLocationCounts()`
  - `updateLocationMemberCount()`
  - `loadMunicipalitiesForRegion(regionId)`
  - `loadBarangaysForMunicipality(municipalityId)`

- [ ] **Step 1: Replace the entire location logic block**

Replace the block beginning with `// ===== MEMBERS BY LOCATION FILTERING =====` and ending immediately before `function renderMemberListInDashboard()` with exactly:

```javascript
// ===== MEMBERS BY LOCATION FILTERING =====

let locationRegionList = [];
let locationMunicipalityList = [];
let locationBarangayList = [];
let selectedLocationRegionId = null;
let selectedLocationMunicipalityId = null;
let selectedLocationBarangayId = null;
let locationOptionLoadId = 0;
let locationCountLoadId = 0;

function getLocationElement(id) {
  return document.getElementById(id);
}

function setLocationText(id, text) {
  const el = getLocationElement(id);
  if (el) el.textContent = text;
}

function parseLocationId(value) {
  const id = parseInt(value, 10);
  return Number.isFinite(id) && id > 0 ? id : null;
}

function sortLocationItems(items) {
  return (Array.isArray(items) ? items : [])
    .slice()
    .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
}

function resetSelect(select, label, disabled) {
  if (!select) return;
  select.innerHTML = '';
  const option = document.createElement('option');
  option.value = '';
  option.textContent = label;
  select.appendChild(option);
  select.selectedIndex = 0;
  select.disabled = disabled;
}

function populateSelect(select, items, allLabel) {
  if (!select) return;
  select.innerHTML = '';
  const all = document.createElement('option');
  all.value = '';
  all.textContent = allLabel;
  select.appendChild(all);
  (Array.isArray(items) ? items : []).forEach(item => {
    if (!parseLocationId(item && item.id)) return;
    const option = document.createElement('option');
    option.value = String(item.id);
    option.textContent = String(item.name || '');
    select.appendChild(option);
  });
  select.selectedIndex = 0;
  select.disabled = false;
}

function selectedOptionText(selectId, fallback) {
  const select = getLocationElement(selectId);
  if (!select || !select.options || !select.options[select.selectedIndex]) return fallback;
  return select.options[select.selectedIndex].textContent || fallback;
}

function updateLocationLabels() {
  setLocationText('locationRegionName', selectedOptionText('locationRegionDropdown', 'All Regions'));
  setLocationText('locationMunicipalityName', selectedOptionText('locationMunDropdown', 'All Municipalities'));
  setLocationText('locationBarangayName', selectedOptionText('locationBrgyDropdown', 'All Barangays'));

  const parts = [];
  if (selectedLocationRegionId) parts.push(`Region: ${selectedOptionText('locationRegionDropdown', 'Selected region')}`);
  if (selectedLocationMunicipalityId) parts.push(`Municipality: ${selectedOptionText('locationMunDropdown', 'Selected municipality')}`);
  if (selectedLocationBarangayId) parts.push(`Barangay: ${selectedOptionText('locationBrgyDropdown', 'Selected barangay')}`);
  setLocationText('locationContext', parts.length ? parts.join(' • ') : 'Showing all members');
}

async function loadMunicipalitiesForRegion(regionId) {
  if (!window.api || !window.api.getProvinces || !window.api.getMunicipalities) {
    throw new Error('Province and municipality APIs are unavailable');
  }

  const provinceResult = await window.api.getProvinces(regionId);
  if (!provinceResult || !provinceResult.success || !Array.isArray(provinceResult.data)) {
    throw new Error(provinceResult && provinceResult.error ? provinceResult.error : 'Failed to load provinces');
  }

  const municipalities = [];
  for (const province of provinceResult.data) {
    if (!province || !parseLocationId(province.id)) continue;
    const municipalityResult = await window.api.getMunicipalities(province.id);
    if (!municipalityResult || !municipalityResult.success || !Array.isArray(municipalityResult.data)) {
      throw new Error(municipalityResult && municipalityResult.error ? municipalityResult.error : 'Failed to load municipalities');
    }
    municipalities.push(...municipalityResult.data);
  }

  const unique = new Map();
  municipalities.forEach(municipality => {
    if (!municipality || !parseLocationId(municipality.id)) return;
    unique.set(String(municipality.id), municipality);
  });
  return sortLocationItems(Array.from(unique.values()));
}

async function loadBarangaysForMunicipality(municipalityId) {
  if (!window.api || !window.api.getBarangays) {
    throw new Error('Barangay API is unavailable');
  }
  const result = await window.api.getBarangays(municipalityId);
  if (!result || !result.success || !Array.isArray(result.data)) {
    throw new Error(result && result.error ? result.error : 'Failed to load barangays');
  }
  return sortLocationItems(result.data);
}

async function initLocationFiltersAfterRender() {
  const loadId = ++locationOptionLoadId;
  selectedLocationRegionId = null;
  selectedLocationMunicipalityId = null;
  selectedLocationBarangayId = null;
  locationRegionList = [];
  locationMunicipalityList = [];
  locationBarangayList = [];

  resetSelect(getLocationElement('locationRegionDropdown'), 'Loading regions...', true);
  resetSelect(getLocationElement('locationMunDropdown'), 'Select Region First', true);
  resetSelect(getLocationElement('locationBrgyDropdown'), 'Select Municipality First', true);
  updateLocationLabels();
  refreshLocationCounts();

  if (!window.api || !window.api.getRegions) {
    if (loadId === locationOptionLoadId) {
      resetSelect(getLocationElement('locationRegionDropdown'), 'Regions unavailable', false);
    }
    return;
  }

  try {
    const result = await window.api.getRegions();
    if (loadId !== locationOptionLoadId) return;
    if (result && result.success && Array.isArray(result.data)) {
      locationRegionList = sortLocationItems(result.data);
      populateSelect(getLocationElement('locationRegionDropdown'), locationRegionList, 'All Regions');
    } else {
      resetSelect(getLocationElement('locationRegionDropdown'), 'No regions available', false);
    }
  } catch (error) {
    console.error('Failed to load regions:', error);
    if (loadId === locationOptionLoadId) {
      resetSelect(getLocationElement('locationRegionDropdown'), 'Regions unavailable', false);
    }
  }

  updateLocationLabels();
}

async function selectLocationRegion() {
  const regionSelect = getLocationElement('locationRegionDropdown');
  selectedLocationRegionId = regionSelect ? parseLocationId(regionSelect.value) : null;
  selectedLocationMunicipalityId = null;
  selectedLocationBarangayId = null;
  locationMunicipalityList = [];
  locationBarangayList = [];

  const loadId = ++locationOptionLoadId;
  resetSelect(
    getLocationElement('locationMunDropdown'),
    selectedLocationRegionId ? 'Loading municipalities...' : 'Select Region First',
    !selectedLocationRegionId
  );
  resetSelect(getLocationElement('locationBrgyDropdown'), 'Select Municipality First', true);
  updateLocationLabels();
  refreshLocationCounts();

  if (!selectedLocationRegionId) return;

  try {
    const municipalities = await loadMunicipalitiesForRegion(selectedLocationRegionId);
    if (loadId !== locationOptionLoadId) return;
    locationMunicipalityList = municipalities;
    populateSelect(getLocationElement('locationMunDropdown'), locationMunicipalityList, 'All Municipalities');
  } catch (error) {
    console.error('Failed to load municipalities for region:', error);
    if (loadId === locationOptionLoadId) {
      resetSelect(getLocationElement('locationMunDropdown'), 'Municipalities unavailable', true);
    }
  }

  updateLocationLabels();
}

async function selectLocationMunicipality() {
  const municipalitySelect = getLocationElement('locationMunDropdown');
  selectedLocationMunicipalityId = municipalitySelect ? parseLocationId(municipalitySelect.value) : null;
  selectedLocationBarangayId = null;
  locationBarangayList = [];

  const loadId = ++locationOptionLoadId;
  resetSelect(
    getLocationElement('locationBrgyDropdown'),
    selectedLocationMunicipalityId ? 'Loading barangays...' : 'Select Municipality First',
    !selectedLocationMunicipalityId
  );
  updateLocationLabels();
  refreshLocationCounts();

  if (!selectedLocationMunicipalityId) return;

  try {
    const barangays = await loadBarangaysForMunicipality(selectedLocationMunicipalityId);
    if (loadId !== locationOptionLoadId) return;
    locationBarangayList = barangays;
    populateSelect(getLocationElement('locationBrgyDropdown'), locationBarangayList, 'All Barangays');
  } catch (error) {
    console.error('Failed to load barangays:', error);
    if (loadId === locationOptionLoadId) {
      resetSelect(getLocationElement('locationBrgyDropdown'), 'Barangays unavailable', true);
    }
  }

  updateLocationLabels();
}

function selectLocationBarangay() {
  const barangaySelect = getLocationElement('locationBrgyDropdown');
  selectedLocationBarangayId = barangaySelect ? parseLocationId(barangaySelect.value) : null;
  updateLocationLabels();
  refreshLocationCounts();
}

function resetLocationFilters() {
  locationOptionLoadId += 1;
  selectedLocationRegionId = null;
  selectedLocationMunicipalityId = null;
  selectedLocationBarangayId = null;
  locationMunicipalityList = [];
  locationBarangayList = [];

  populateSelect(getLocationElement('locationRegionDropdown'), locationRegionList, 'All Regions');
  resetSelect(getLocationElement('locationMunDropdown'), 'Select Region First', true);
  resetSelect(getLocationElement('locationBrgyDropdown'), 'Select Municipality First', true);
  updateLocationLabels();
  refreshLocationCounts();
}

async function fetchMembersByLocation(filters = null) {
  const payload = filters || {
    regionId: selectedLocationRegionId,
    municipalityId: selectedLocationMunicipalityId,
    barangayId: selectedLocationBarangayId
  };
  if (!window.api || !window.api.getMemberFilteredCount) return null;

  const result = await window.api.getMemberFilteredCount(payload);
  if (!result || !result.success || !result.data) {
    console.error('Failed to load filtered member count:', result && result.error ? result.error : result);
    return null;
  }

  const total = result.data.total;
  if (!Number.isSafeInteger(total) || total < 0) {
    console.error('Invalid filtered member count:', total);
    return null;
  }
  return total;
}

function getLocationCountScopes() {
  const regionId = selectedLocationRegionId;
  const municipalityId = selectedLocationMunicipalityId;
  const barangayId = selectedLocationBarangayId;

  return {
    overall: { regionId, municipalityId, barangayId },
    region: { regionId },
    municipality: municipalityId
      ? { regionId, municipalityId }
      : (regionId ? { regionId } : {}),
    barangay: barangayId
      ? { regionId, municipalityId, barangayId }
      : (municipalityId
        ? { regionId, municipalityId }
        : (regionId ? { regionId } : {}))
  };
}

async function refreshLocationCounts() {
  const countId = ++locationCountLoadId;
  const scopes = getLocationCountScopes();
  const targets = {
    overall: 'locationMemberCount',
    region: 'locationRegionCount',
    municipality: 'locationMunicipalityCount',
    barangay: 'locationBarangayCount'
  };

  Object.keys(scopes).forEach(key => setLocationText(targets[key], '—'));

  const entries = Object.entries(scopes);
  const results = await Promise.all(entries.map(async ([key, filters]) => {
    try {
      return [key, await fetchMembersByLocation(filters)];
    } catch (error) {
      console.error(`Failed to load ${key} member count:`, error);
      return [key, null];
    }
  }));

  if (countId !== locationCountLoadId) return;
  results.forEach(([key, total]) => {
    setLocationText(targets[key], total === null || total === undefined ? '—' : String(total));
  });
}

function updateLocationMemberCount() {
  refreshLocationCounts();
}
```

- [ ] **Step 2: Verify JavaScript syntax and removed legacy patterns**

Run:

```powershell
node --check src/js/dashboard.js
Select-String -Path src/js/dashboard.js -Pattern 'combo-item|combo-no-results|locationRegionSearch|locationMunSearch|locationBrgySearch|selectLocationRegion\(this\)|selectLocationMunicipality\(this\)|selectLocationBarangay\(this\)'
$block = [regex]::Match((Get-Content -Raw src/js/dashboard.js), '// ===== MEMBERS BY LOCATION FILTERING =====[\s\S]*?(?=function renderMemberListInDashboard)').Value; $block -match 'result\.total'
```

Expected:
- `node --check` exits with no output.
- First `Select-String` prints no matches.
- Scoped `result.total` check prints `False`.

---

### Task 3: Final verification

**Files:**
- Read/inspect: `D:\goldenhope-electron\src\js\dashboard.js`
- Read/inspect: `D:\goldenhope-electron\src\css\styles.css`

**Interfaces:**
- Consumes: all functions and IDs produced by Tasks 1 and 2.
- Produces: verified implementation with no commit.

- [ ] **Step 1: Run static checks**

Run:

```powershell
node --check src/js/dashboard.js
Select-String -Path src/js/dashboard.js -Pattern 'option\.value|createElement\(.option.\)|getMemberFilteredCount|result\.data\.total|data\.total'
Select-String -Path src/css/styles.css -Pattern '\.mbL-grid|\.mbL-card|\.mbL-select|\.mbL-summary|max-width: 1024px|max-width: 768px'
```

Expected:
- `node --check` exits with no output.
- First `Select-String` shows option creation and filtered-count usage.
- Second `Select-String` shows the new widget CSS and both responsive breakpoints.

- [ ] **Step 2: Manual browser verification checklist**

Open the app dashboard and confirm all of the following:

1. Section order is System Statistics area → Members by Location → Members List.
2. Members by Location shows a dark navy header and three pale cards.
3. Region dropdown loads database regions and includes `All Regions`.
4. Municipality dropdown is disabled before region selection.
5. Selecting a region loads municipalities from every province in that region.
6. Barangay dropdown is disabled before municipality selection.
7. Selecting a municipality loads barangays.
8. Selecting a barangay refreshes the overall count and each card count using that card's own scope; region/municipality card values may stay the same when only barangay changes.
9. Changing region resets municipality and barangay.
10. Changing municipality resets barangay.
11. Reset Filters restores `All Regions`, disabled lower selects, `Showing all members`, and all-member counts.
12. At desktop width there are three cards in one row.
13. At 1024px or below there are two cards per row.
14. At 768px or below there is one card per row and the summary stacks.
15. Browser console has no new errors.

- [ ] **Step 3: Stop without committing**

Do not run `git add` or `git commit`. Report changed files and verification results only.
