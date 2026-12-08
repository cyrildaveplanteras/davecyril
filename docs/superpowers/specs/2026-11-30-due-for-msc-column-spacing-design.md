# Compact DFM Fit and Full Member Names in Printed Reports — Design

## Status

Draft for user review.

## Objective

Tighten the Due for MSC (DFM) table on-screen and in generated PDF/print output so all 10 columns fit without clipped or oversized columns, and ensure every printable/PDF report that shows a member name displays the full name without truncation.

## Scope

### In scope

- DFM-only on-screen table density in `renderDFMResult()`.
- DFM-only inline print CSS and column markup in `generateDFMHTML()`.
- Full member-name display rule in every printable/PDF output that shows a member name:
  - `src/js/reports.js`: remittance slip fragment/HTML, generic `printReport()` / `exportReportPDF()`, `generateMMLHTML()`, inactive-members report via MML, `generateRFRHTML()`, and `generateDFMHTML()`.
  - `src/js/print-remittance.js`: remittance slip HTML.
  - `src/js/members.js`: member form print/PDF.
  - `src/js/soa.js`: statement of account print/PDF.
  - `src/js/member-list.js` and `src/css/styles.css`: whole-page member-list print.
  - `src/js/dashboard.js` and `src/css/styles.css`: dashboard member-records print.
- Static verification and user-run visual verification.

### Out of scope

- Backend, IPC, preload, API, and data-shape changes.
- DFM filters, filter behavior, data loading, result contents, CSV, and Excel exports.
- Column additions, removals, reordering, or renaming.
- Compact font/column-density changes outside DFM.
- MML print-options modal, paper-size selector, density selector, printer selection, preview dialog, or silent print for DFM.
- Changes to exported CSV/Excel member-name values.
- Git commit.

## Decisions

- Scope is on-screen result plus PDF/print layout for DFM, and PDF/print layout for all other member-name reports.
- “Match” means the same compact feel as MML, not exact MML styling; DFM keeps its own 10-column set.
- Fit priority for DFM is that all 10 columns are visible without clipping or horizontal overflow. Rows may span pages.
- Member Name gets the largest DFM column share so full names are displayed; long names wrap to multiple lines rather than being clipped, ellipsized, or forced onto one line.
- The full member-name rule applies to all printable/PDF reports; non-DFM reports keep their existing fonts, spacing, and column plans, with only minimal width or wrapping changes required to prevent truncation.
- On-screen DFM uses compact pixel sizes equivalent to the dense print style: `10px` body and `9px` header text.
- Print DFM uses MML-like dense sizes: `7.5pt` body and `8.5pt` header text.
- All DFM columns use one explicit percentage width plan in both on-screen and print markup.
- The implementation approach is targeted edits in existing generators and CSS; no shared renderer or style-helper extraction.
- Do not restore the removed `due-for-msc-report` wrapper class or its old override block. Use a DFM-only table class instead.

## Current state

- DFM on-screen currently inherits shared MML table styles, including `min-width: 1200px`, auto table layout, `12px` body text, `10px` header text, and relatively loose cell padding.
- DFM on-screen has mixed absolute pixel width hints on only some headers, so auto layout lets unsized columns absorb excess width.
- DFM print currently uses `table-layout: fixed`, `8.5pt` body/header text, and mixed absolute pixel width hints on only some headers.
- MML and DFM generated print tables already use wrapping, but other generated print/PDF documents rely on browser defaults or explicit truncation:
  - Member-list print uses `overflow: hidden` and `text-overflow: ellipsis`.
  - Remittance slips, RFR, member forms, SOA, and generic print/PDF tables have no reliable full-name wrapping rule.
- Existing generated print documents are standalone HTML strings, so app-level CSS alone cannot guarantee their behavior.

## Requirements

### DFM column plan

Use the following widths in both on-screen and print DFM table markup:

| Column | Width |
| --- | ---: |
| No. | 3.5% |
| Member ID | 9% |
| Member Name | 22% |
| District | 8% |
| Current MSC Balance | 10% |
| Required MSC | 10% |
| Balance Shortage | 10% |
| Last Deposit Date | 9% |
| Contact Number | 8% |
| Remarks | 10.5% |

- The values total 100%.
- Member Name is the largest column and must have enough room to display full names.
- Use a `<colgroup>` with these widths in both on-screen and print DFM table markup.
- Remove the existing mixed absolute pixel header widths from DFM on-screen and print table headers.
- Keep currency columns right-aligned and centered columns centered.
- Do not apply `white-space: nowrap`, `overflow: hidden`, or text ellipsis to DFM Member Name cells.

### DFM on-screen result

- Add a DFM-only compact table class to the generated result table.
- Apply DFM-only CSS rules:
  - Body and cell text `10px`.
  - Header text `9px`, normal wrapping, and no MML letter spacing.
  - `table-layout: fixed`.
  - `min-width: 0` so the table can fit the container.
  - `thead th` padding `3px 4px`.
  - `tbody td` padding `2px 4px`.
  - `line-height: 1.15`.
  - Right-aligned numeric cells retain `5px` extra right padding.
- Use the DFM column plan via `<colgroup>`.
- Keep shared MML page header, summary bar, metadata, card layout, count chip, title, export buttons, totals, and no-data behavior unchanged.

### DFM PDF/print output

- Keep `generateDFMHTML(logoUrl, orientation)` and the title `Subscription (Due for MSC)`.
- Keep `Legal landscape`, `A4 portrait`, and `@page { margin: 8mm; }`.
- Keep organization/text content unchanged:
  - `Poblacion, Manukan, Zamboanga del Norte`
  - `SEC REG. NO. ${ORG_SEC_REG_NO}`
- Set print density:
  - Body, table, and `tbody td` text `7.5pt`.
  - Document header and `thead th` text `8.5pt`.
  - `thead th` and `tbody td` padding `2px 3px`.
  - `tbody td` line-height `1.2`.
- Keep black-and-white compact styling:
  - Times New Roman.
  - Black text and black table borders.
  - White header background.
  - No dark header, zebra striping, or red shortage styling.
- Use the DFM column plan via `<colgroup>` so all 10 columns fit the available page width.
- Keep DFM-specific content unchanged:
  - Current columns.
  - Total-shortage footer note.
  - Page counter.
  - Prepared/Checked/Approved signature block.
  - Existing export button behavior outside the generated document.

### Full member-name rule for all printed/PDF reports

- In every printable/PDF report that displays a member name:
  - Do not truncate, ellipsize, or hide the member name in print/PDF output.
  - Do not apply `white-space: nowrap` to member-name cells or values.
  - Apply `white-space: normal`, `overflow-wrap: anywhere`, and `word-wrap: break-word` to every member-name cell or value.
  - Allow rows or form fields to grow vertically when a name wraps.
  - Preserve the full value produced by `parseMemberNameForDisplay()` or the equivalent name field; do not shorten it for layout.
- For generated standalone HTML documents, add the rule to the document’s inline `<style>` block.
- For whole-page member-list print, add a print-media override so the on-screen ellipsis rule does not apply to print/PDF.
- For dashboard member-records print, add a print-media name-cell override that guarantees the full-name rule.
- Keep each non-DFM report’s existing font sizes, padding, and column widths except for the minimum changes required by this rule.

### Data flow and error handling

- No changes to `reportData`, API calls, IPC handlers, preload bindings, filter state, or generated row values.
- No changes to no-data behavior.

## Verification

### Static

- Run `node --check` on every modified JavaScript file.
- Run `git diff --check` on every modified JavaScript/CSS file.
- Grep/confirm:
  - DFM print CSS uses `7.5pt` dense text and `8.5pt` headers.
  - DFM print and on-screen markup contain the DFM column plan.
  - Member Name uses the largest DFM width share.
  - No mixed absolute pixel header width hints remain in DFM on-screen or print tables.
  - No old `due-for-msc-report` wrapper or override block is restored.
  - No member-name print/PDF cell or value retains `text-overflow: ellipsis`, `overflow: hidden`, or `white-space: nowrap` without a print/PDF override that restores wrapping.
  - Non-DFM reports do not receive DFM’s compact font sizes or DFM column widths.

### Manual

- Reload the app and generate Due for MSC.
- Confirm the on-screen table is compact, all headers fit, and no column has excessive unused space.
- Confirm full member names are shown and long names wrap without clipping or ellipsis.
- Confirm export buttons still work.
- Generate PDF landscape and PDF portrait.
- Confirm all 10 DFM columns fit within the page width.
- Confirm print text and spacing have the same compact feel as MML.
- Confirm `8mm` margins remain visually compact.
- Confirm DFM title, totals, footer note, page counter, and signature block remain.
- Print or generate PDF for each member-name report covered by scope and confirm full names appear without truncation, clipping, or ellipsis.

## Success criteria

- All 10 DFM columns fit on-screen and in PDF/print without clipping.
- Full member names are visible in every covered printed/PDF report, with long names wrapping instead of being truncated.
- The DFM table no longer has large empty gaps caused by auto-layout slack.
- DFM text is compact but readable, matching MML’s dense feel.
- Non-DFM print/PDF layout and DFM data behavior are otherwise unchanged.
