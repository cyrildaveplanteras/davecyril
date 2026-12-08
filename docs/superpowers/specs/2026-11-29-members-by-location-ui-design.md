# Members by Location Screenshot-Matched Widget Design

Date: 2026-11-29

## Status

Approved by the user for written spec review. Implementation has not started.

## Context

The user provided `D:\goldenhope-electron\images\Screenshot 2026-11-29 101034.png`. The current model cannot view PNG input directly, so the screenshot was inspected locally with image metadata, pixel-layout sampling, and Windows OCR. Recovered content includes:

- `Members by Location`
- `Region`
- `Municipality`
- `Barangay`
- `Total Members` values per area
- selected location values and a contextual location summary

The screenshot visually resolves to a dark navy header, three side-by-side pale location cards, light borders, and a lower summary/status row. Dominant sampled colors are white (`rgb(252,252,254)`), pale blue (`rgb(229,235,253)`), dark navy (`rgb(23,64,117)`), and pale green (`rgb(228,246,239)`).

## Goal

Replace only the dashboard's **Members by Location** widget with a screenshot-matched three-card widget that functions correctly with real database-backed counts.

## Scope

### In scope

- `D:\goldenhope-electron\src\js\dashboard.js`
  - Members by Location markup in `renderDashboardImpl()`
  - Region/municipality/barangay state and filtering functions
  - Count rendering functions
- `D:\goldenhope-electron\src\css\styles.css`
  - Members by Location styles and responsive rules

### Out of scope

- System Statistics/KPI grid
- Members List section
- Charts, widgets, quick actions
- `main.js`, `preload.js`, and database schema changes
- Any other dashboard or member-management screens

## UI Design

The widget remains the second dashboard section, directly below System Statistics and directly above Members List.

Structure:

1. `.members-by-location`
   - full-width section card
   - dark navy header bar using approximately `#174075`
   - home/location icon and title `Members by Location`
2. `.mbL-grid`
   - three equal cards on desktop
   - two cards per row at `max-width: 1024px`
   - one card per row at `max-width: 768px`
3. Each card:
   - small circular icon
   - label: `Region`, `Municipality`, or `Barangay`
   - native `<select>` with valid `<option>` children
   - selected-value text line
   - `Total Members: N` count line
   - pale blue or pale green background consistent with screenshot
4. Bottom summary strip:
   - overall `Total Members: N`
   - contextual text such as `Showing all members` or `Region: X • Municipality: Y • Barangay: Z`
   - `Reset Filters` button

Dependent selects are disabled until their parent location is selected:

- Municipality disabled until region is selected.
- Barangay disabled until municipality is selected.
- An empty value means “All”.

## Data and Behavior

### State

Retain these module-level variables:

- `locationRegionList`
- `locationMunicipalityList`
- `locationBarangayList`
- `selectedLocationRegionId`
- `selectedLocationMunicipalityId`
- `selectedLocationBarangayId`

Add stale-response guards:

- one generation counter for cascading option loads
- one generation counter for count requests

### Existing APIs

Use only current preload APIs:

- `window.api.getRegions()`
- `window.api.getProvinces(regionId)`
- `window.api.getMunicipalities(provinceId)`
- `window.api.getBarangays(municipalityId)`
- `window.api.getMemberFilteredCount({ regionId, municipalityId, barangayId })`

`members:filtered-count` returns:

```js
{ success: true, data: { total: number } }
```

Current `fetchMembersByLocation()` reads `result.total`; this must be fixed to read only `result.data.total`. Missing, malformed, or failed responses are unknown counts and display `—`, never `0`.

### Option loading

- `initLocationFiltersAfterRender()`
  - builds an initial region option list
  - loads regions through `getRegions()`
  - sorts by name
  - repopulates the region select with `All Regions`
  - clears and disables municipality and barangay selects
  - refreshes all counts
- `loadMunicipalitiesForRegion(regionId)`
  - calls `getProvinces(regionId)`
  - calls `getMunicipalities(provinceId)` for every returned province
  - concatenates and sorts municipalities by name
  - replaces the existing behavior that only used the first province
- `loadBarangaysForMunicipality(municipalityId)`
  - calls `getBarangays(municipalityId)`
  - sorts by name

All list builders must create real `<option>` elements using `document.createElement('option')` and `textContent`. They must never insert `<div>` children into `<select>`.

### Change handlers

Use inline handlers without arguments:

- `onchange="selectLocationRegion()"`
- `onchange="selectLocationMunicipality()"`
- `onchange="selectLocationBarangay()"`

Behavior:

- `selectLocationRegion()`
  - reads `locationRegionDropdown.value`
  - stores numeric ID or `null`
  - clears municipality and barangay state/options
  - loads municipalities when a region is selected
  - refreshes counts
- `selectLocationMunicipality()`
  - reads `locationMunDropdown.value`
  - stores numeric ID or `null`
  - clears barangay state/options
  - loads barangays when a municipality is selected
  - refreshes counts
- `selectLocationBarangay()`
  - reads `locationBrgyDropdown.value`
  - stores numeric ID or `null`
  - refreshes counts
- `resetLocationFilters()`
  - clears all selected IDs
  - resets region select to `All Regions`
  - clears and disables lower selects
  - refreshes all counts

Remove or replace the obsolete `setupLocationFilterListeners()` path that targets deleted IDs (`locationRegionSearch`, `locationMunSearch`, `locationBrgySearch`).

### Counts

Counts come from `getMemberFilteredCount()` only; no hardcoded totals.

Scope rules:

- Overall count: exact current `{ regionId, municipalityId, barangayId }`.
- Region card count: selected region scope, otherwise all members.
- Municipality card count: selected municipality scope, otherwise selected region scope, otherwise all members.
- Barangay card count: selected barangay scope, otherwise selected municipality scope, otherwise selected region scope, otherwise all members.

Use `—` while a count is loading. On API failure, keep showing `—`, log the error, and leave the UI usable. Do not substitute `0` for a failed count because that would misrepresent unknown data.

## Error Handling

- Never throw on missing DOM nodes; guard each element lookup.
- Never allow stale async results to overwrite newer selections.
- Disable dependent selects while loading and keep them disabled when their option API fails.
- Log count and address API failures to the browser console while leaving the UI usable.
- Use DOM APIs/text content for location names to avoid HTML injection.
- Keep all other dashboard sections functional if location APIs fail.
- No new dependencies.

## Verification

Static checks:

- `node --check src/js/dashboard.js`
- grep for `<div class="combo-item"` or other non-`<option>` children being appended to location selects
- grep for obsolete IDs: `locationRegionSearch`, `locationMunSearch`, `locationBrgySearch`
- grep for direct `result.total` parsing in `fetchMembersByLocation()`

Manual browser checks:

1. Dashboard loads with the System Statistics area, Members by Location, then Members List.
2. Region dropdown is populated from DB and shows `All Regions`.
3. Municipality is disabled before region selection.
4. Selecting a region loads municipalities from all provinces in that region.
5. Barangay is disabled before municipality selection.
6. Selecting a municipality loads barangays.
7. Selecting a barangay refreshes the overall count and each card count using that card's own scope; region/municipality card values may stay the same when only barangay changes.
8. Changing region resets municipality and barangay.
9. Changing municipality resets barangay.
10. Reset Filters restores the initial state and all-member counts.
11. Desktop/tablet/mobile layouts stack correctly.
12. Browser console has no new errors.

## Acceptance Criteria

- Only the Members by Location widget is visually replaced.
- UI follows the screenshot's dark header, three pale cards, and summary strip.
- All three dropdowns contain valid `<option>` elements.
- Regions, municipalities, and barangays load from existing address APIs.
- All counts load from `getMemberFilteredCount()` and parse `data.total`.
- Changing a parent filter resets all descendant filters.
- Reset Filters returns to the all-members view.
- Responsive behavior works at desktop, tablet, and mobile widths.
- `node --check src/js/dashboard.js` passes.
