# Due for MSC Members-List-Style Report — Design

## Status

Draft for user review.

## Objective

Make the Due for MSC report visually match the Member Master List report on-screen and in generated PDF/print output, while preserving all Due for MSC content, filters, export buttons, and data behavior.

## Scope

### In scope

- On-screen result card, summary bar, metadata line, and table styling for Due for MSC.
- Generated PDF/print document styling in `generateDFMHTML()`.
- Organization header text in generated PDF/print output.
- Static verification and user-run visual verification.

### Out of scope

- Backend, IPC, preload, API, and data-shape changes.
- Due for MSC filters, filter behavior, data loading, and result contents.
- Due for MSC column changes.
- MML print-options modal, paper-size selector, density selector, printer selection, preview dialog, and silent print for DFM.
- Changes to MML report behavior or MML print output.
- Git commit.

## Decisions

- Scope is on-screen result plus PDF/print layout, not full MML behavior.
- DFM keeps its current columns, title, totals, export buttons, and signature block.
- PDF/print uses MML’s black-and-white compact table style.
- Organization header text in PDF/print uses MML’s exact text:
  - `Poblacion, Manukan, Zamboanga del Norte`
  - `SEC REG. NO. ${ORG_SEC_REG_NO}`
- DFM keeps compact `8mm` page margins to preserve the tighter one-page/legal fit requested earlier.
- Existing DFM PDF buttons continue to control landscape/portrait output.
- Implementation approach is targeted DFM styling; no shared renderer or style-helper extraction.

## Current state

- `renderDFMResult()` in `src/js/reports.js` uses shared MML-style markup but adds `due-for-msc-report` on the wrapper.
- `src/css/styles.css` contains a `.due-for-msc-report ...` override block that makes DFM smaller and different from MML.
- `generateDFMHTML()` in `src/js/reports.js` has a separate inline style block using dark table headers, zebra rows, red shortage text, DFM-specific organization text, and signature boxes.
- MML’s generated print style in `generateMMLHTML()` uses Times New Roman, black borders, fixed layout, wrapped cells, and no dark/zebra styling.

## Requirements

### On-screen result

- Remove the `due-for-msc-report` class from both DFM result wrapper render paths in `renderDFMResult()`.
- Remove the `.due-for-msc-report ...` CSS override block from `src/css/styles.css`.
- After removal, DFM must inherit the existing shared styles:
  - `.report-result-wrap`
  - `.report-result-header`
  - `.mml-summary-bar`
  - `.mml-summary-item`
  - `.mml-summary-label`
  - `.mml-summary-value`
  - `.card-body`
  - `.mml-meta`
  - `.mml-table-container`
  - `.mml-report-table`
- Keep the DFM-specific result content:
  - Title `Due for MSC`.
  - Count chip.
  - Summary values `Total Members` and `Total Shortage`.
  - Current columns.
  - Existing export buttons.

### PDF/print output

- Keep `generateDFMHTML(logoUrl, orientation)` as the DFM print generator.
- Keep `Legal landscape` for landscape and `A4 portrait` for portrait.
- Keep `@page { margin: 8mm; }`.
- Rewrite only the inline CSS and header text portions of the generated document to match MML’s compact black-and-white style:
  - Times New Roman.
  - Black text.
  - Black-border table.
  - Fixed table layout.
  - Wrapped cell text.
  - No dark table header.
  - No zebra row striping.
  - No red shortage styling.
- Update organization header text to MML’s exact strings.
- Keep DFM-specific document content:
  - `Subscription (Due for MSC)`.
  - `Members with MSC Balance Below ₱100.00`.
  - Generated-by/generated-on meta.
  - Current table columns.
  - Total-shortage footer note.
  - Prepared/Checked/Approved signature block.
  - Page counter.

### Data flow and error handling

- No changes to `reportData`, API calls, IPC handlers, preload bindings, or filter state.
- No changes to no-data behavior:
  - On-screen empty state remains.
  - Export no-data toast remains.
- No changes to CSV or Excel exports.

## Verification

### Static

- `node --check src/js/reports.js` passes.
- `git diff --check -- src/js/reports.js src/css/styles.css` passes.
- Grep confirms:
  - No `due-for-msc-report` references remain in `src/js/reports.js`.
  - No `.due-for-msc-report` CSS rules remain in `src/css/styles.css`.
  - DFM PDF/print CSS no longer contains dark header, zebra, or red shortage styling.
  - MML report functions and CSS are unchanged except for unrelated prior work already present in the working tree.

### Manual

- Reload the app and generate Due for MSC.
- Confirm the on-screen result uses the same visual style as Member Master List.
- Confirm export buttons still work.
- Confirm PDF landscape and portrait use MML-style black-and-white compact table styling.
- Confirm organization header uses MML exact text.
- Confirm DFM title, totals, columns, footer note, and signature block remain.
- Confirm compact `8mm` margins remain.

## Risks

- Removing DFM compact on-screen CSS may reintroduce horizontal scrolling for the 10-column table; this is expected because MML uses `min-width: 1200px` with `overflow-x: auto`.
- Restyling generated PDF/print could change page count; compact MML-style CSS and `8mm` margins are intended to minimize this.
- SVG/logo sizing inside generated print must remain visually consistent with MML’s centered header.

## Acceptance criteria

- Due for MSC on-screen result visually matches MML result styling without changing DFM content.
- Due for MSC PDF/print visually matches MML’s black-and-white compact table style without changing DFM content.
- DFM filters, data, CSV, Excel, and export buttons behave as before.
- Static checks pass.
- No commit is created.
