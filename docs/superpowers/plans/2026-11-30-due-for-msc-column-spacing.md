# Compact DFM Fit and Full Printed Member Names Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the Due for MSC table fit all 10 columns compactly on screen and in PDF/print, and ensure every printable/PDF report shows full member names without truncation.

**Architecture:** Apply DFM-only density and explicit percentage column widths in `renderDFMResult()` and `generateDFMHTML()`. Keep all other report layouts unchanged except for targeted wrapping/overflow rules on member-name cells and values in generated print HTML and print-media CSS.

**Tech Stack:** Electron renderer JavaScript, template-string HTML documents, inline print CSS, existing global `styles.css`.

## Global Constraints

- Scope is on-screen result plus PDF/print layout for DFM, and PDF/print layout for all other member-name reports.
- DFM keeps its current columns, title, totals, export buttons, signature block, and `8mm` page margins.
- DFM column order is: No., Member ID, Member Name, District, Current MSC Balance, Required MSC, Balance Shortage, Last Deposit Date, Contact Number, Remarks.
- DFM column widths are exactly: `3.5%`, `9%`, `22%`, `8%`, `10%`, `10%`, `10%`, `9%`, `8%`, `10.5%`.
- DFM Member Name is the largest column.
- DFM on-screen text is `10px` body / `9px` header.
- DFM print text is `7.5pt` body / `8.5pt` header.
- Full member names must wrap, not clip, ellipsize, or truncate, in every printable/PDF report.
- Non-DFM reports keep their existing fonts, spacing, and column plans except minimal width or wrapping changes required to prevent truncation.
- Do not restore the removed `due-for-msc-report` wrapper class or its old override block.
- No backend, IPC, preload, API, data-shape, filter, data-loading, CSV, or Excel changes.
- No MML print-options modal, paper-size selector, density selector, printer selection, preview dialog, or silent print for DFM.
- No `git add`, no `git commit`, no amend, no push.
- No browser-driving tool is available; user-run visual verification remains pending by design.

---

### Task 1: Add DFM-only compact on-screen table styling

**Files:**
- Modify: `src/js/reports.js:1912-1986`
- Modify: `src/css/styles.css:7588-7613`

**Interfaces:**
- Consumes: `reportData`, `escapeHtml`, `formatCurrency`, `formatDate`.
- Produces: `.dfm-compact-table` on the DFM result table and a 10-column `<colgroup>` using the exact DFM width array.

- [ ] **Step 1: Add the DFM width array inside `renderDFMResult()`**

Insert immediately before `let totalShortage = 0;`:

```js
  const dfmColWidths = ['3.5%', '9%', '22%', '8%', '10%', '10%', '10%', '9%', '8%', '10.5%'];
```

- [ ] **Step 2: Replace the DFM table markup**

Replace the existing `<table class="mml-report-table">` block at `src/js/reports.js:1970-1986` with:

```js
            <table class="mml-report-table dfm-compact-table">
              <colgroup>${dfmColWidths.map(w => `<col style="width:${w}">`).join('')}</colgroup>
              <thead>
                <tr>
                  <th>No.</th>
                  <th>Member ID</th>
                  <th>Member Name</th>
                  <th>District</th>
                  <th>Current MSC Balance</th>
                  <th>Required MSC</th>
                  <th>Balance Shortage</th>
                  <th>Last Deposit Date</th>
                  <th>Contact Number</th>
                  <th>Remarks</th>
                </tr>
              </thead>
              <tbody>${rows}</tbody>
            </table>
```

- [ ] **Step 3: Add DFM-only CSS after the `.mml-report-table td` block**

Insert after `src/css/styles.css:7613`:

```css
.dfm-compact-table {
  table-layout: fixed;
  min-width: 0;
  font-size: 10px;
}

.dfm-compact-table th {
  font-size: 9px;
  padding: 3px 4px;
  letter-spacing: 0;
  white-space: normal;
}

.dfm-compact-table td {
  padding: 2px 4px;
  line-height: 1.15;
  white-space: normal;
  overflow-wrap: anywhere;
  word-wrap: break-word;
}

.dfm-compact-table td.text-right {
  padding-right: 5px;
}

.dfm-compact-table .badge {
  font-size: 9px;
  padding: 1px 4px;
}
```

- [ ] **Step 4: Verify Task 1**

Run:

```powershell
node --check "D:\goldenhope-electron\src\js\reports.js"
git -C "D:\goldenhope-electron" diff --check -- src/js/reports.js src/css/styles.css
Select-String -Path "D:\goldenhope-electron\src\js\reports.js" -Pattern 'dfm-compact-table|10\.5%'
Select-String -Path "D:\goldenhope-electron\src\css\styles.css" -Pattern '\.dfm-compact-table'
```

Expected:
- `node --check` exits `0`.
- `git diff --check` exits `0`, aside from Git’s LF/CRLF warning if present.
- `dfm-compact-table`, `10.5%`, and the CSS block are present.

- [ ] **Step 5: Do not commit**

Do not run `git add` and do not run `git commit`.

---

### Task 2: Restyle DFM PDF/print with compact density and explicit columns

**Files:**
- Modify: `src/js/reports.js:3428-3688`

**Interfaces:**
- Consumes: `generateDFMHTML(logoUrl, orientation)`, `reportData`, `formatCurrency`, `formatDate`, `escapeHtml`.
- Produces: same function signature, with `7.5pt` body text, `8.5pt` header text, and the exact 10-column `<colgroup>`.

- [ ] **Step 1: Change density constants**

Replace:

```js
  const fontSize = '8.5pt';
  const headerFontSize = '8.5pt';
```

with:

```js
  const dfmColWidths = ['3.5%', '9%', '22%', '8%', '10%', '10%', '10%', '9%', '8%', '10.5%'];
  const fontSize = '7.5pt';
  const headerFontSize = '8.5pt';
```

- [ ] **Step 2: Add normal wrapping to print table cells**

Replace the `thead th` block with:

```css
  thead th {
    font-weight: 700;
    font-size: ${headerFontSize};
    padding: 2px 3px;
    border: 1px solid #000;
    text-align: center;
    vertical-align: middle;
    color: #000;
    background: #fff;
    white-space: normal;
    line-height: 1.15;
  }
```

Replace the `tbody td` block with:

```css
  tbody td {
    padding: 2px 3px;
    border: 1px solid #000;
    vertical-align: middle;
    color: #000;
    font-size: ${fontSize};
    line-height: 1.2;
    white-space: normal;
    overflow-wrap: break-word;
    word-wrap: break-word;
  }
```

- [ ] **Step 3: Replace DFM print header width hints with a colgroup**

Replace the `<table>` opening and `<thead>` block at `src/js/reports.js:3653-3667` with:

```js
<table>
  <colgroup>${dfmColWidths.map(w => `<col style="width:${w}">`).join('')}</colgroup>
  <thead>
    <tr>
      <th>No.</th>
      <th>Member ID</th>
      <th>Member Name</th>
      <th>District</th>
      <th>Current MSC Balance</th>
      <th>Required MSC</th>
      <th>Balance Shortage</th>
      <th>Last Deposit Date</th>
      <th>Contact Number</th>
      <th>Remarks</th>
    </tr>
  </thead>
```

- [ ] **Step 4: Verify Task 2**

Run:

```powershell
node --check "D:\goldenhope-electron\src\js\reports.js"
git -C "D:\goldenhope-electron" diff --check -- src/js/reports.js
Select-String -Path "D:\goldenhope-electron\src\js\reports.js" -Pattern "const fontSize = '7\.5pt'|const headerFontSize = '8\.5pt'|dfmColWidths\.map"
```

Expected:
- `node --check` exits `0`.
- `git diff --check` exits `0`, aside from Git’s LF/CRLF warning if present.
- DFM print constants and colgroup are present.
- No `style="width:` remains inside the DFM print `<thead>`.

- [ ] **Step 5: Do not commit**

Do not run `git add` and do not run `git commit`.

---

### Task 3: Add full member-name wrapping to generated print/PDF HTML

**Files:**
- Modify: `src/js/reports.js:733,779,892,935,2017-2020,2082-2084,2191,2400-2407,3248-3250`
- Modify: `src/js/print-remittance.js:32,215-223`
- Modify: `src/js/members.js:1463,1509,1516`
- Modify: `src/js/soa.js:638-641,801-804`

**Interfaces:**
- Consumes: existing generated HTML strings and member-name cells/values.
- Produces: same generator function signatures and output structure, with full-name wrapping rules applied.

- [ ] **Step 1: Add name-cell class and wrapping to remittance slip fragment in `reports.js`**

At `src/js/reports.js:733`, replace:

```js
      <td class="l">${escapeHtml(parseMemberNameForDisplay(name))}</td>
```

with:

```js
      <td class="l name-cell">${escapeHtml(parseMemberNameForDisplay(name))}</td>
```

At `src/js/reports.js:892`, make the same replacement.

After `src/js/reports.js:779`, add:

```css
  .slip-fragment td.name-cell { white-space: normal; overflow-wrap: anywhere; word-wrap: break-word; }
```

- [ ] **Step 2: Add wrapping to standalone remittance slip in `reports.js`**

At `src/js/reports.js:892`, ensure the member-name cell uses:

```js
      <td class="l name-cell">${escapeHtml(parseMemberNameForDisplay(name))}</td>
```

After `src/js/reports.js:935`, add:

```css
  td.name-cell { white-space: normal; overflow-wrap: anywhere; word-wrap: break-word; }
```

In `getSlipPrintOverrideStyle()`, after `src/js/reports.js:1024`, add:

```css
  td.name-cell { height:auto !important; }
```

- [ ] **Step 3: Add wrapping to generic print and PDF reports in `reports.js`**

Replace the `th,td` rule at `src/js/reports.js:2019` with:

```css
    th,td{padding:6px 8px;border:1px solid #E5E7EB;font-size:12px;white-space:normal;overflow-wrap:anywhere;word-wrap:break-word}
```

Replace the `td` rule at `src/js/reports.js:2084` with:

```css
  td { padding: 6px 10px; border-bottom: 1px solid #E5E7EB; color: #1F2937; font-size: 12pt; white-space: normal; overflow-wrap: anywhere; word-wrap: break-word; }
```

- [ ] **Step 4: Add explicit normal wrapping to MML print cells**

In `generateMMLHTML()`, replace the `tbody td` block at `src/js/reports.js:2400-2408` with:

```css
  tbody td {
    padding: ${cellPad};
    border: 1px solid #000;
    vertical-align: middle;
    color: #000;
    font-size: ${F}pt;
    white-space: normal;
    overflow-wrap: break-word;
    word-wrap: break-word;
  }
```

Do not change MML widths or fonts.

- [ ] **Step 5: Add wrapping to RFR print cells**

In `generateRFRHTML()`, replace the `td` rule at `src/js/reports.js:3250` with:

```css
  td { padding: 3px 4px; border: 0.5px solid #999; vertical-align: middle; font-size: 12pt; white-space: normal; overflow-wrap: anywhere; word-wrap: break-word; }
```

- [ ] **Step 6: Add name-cell wrapping to `print-remittance.js`**

At `src/js/print-remittance.js:32`, replace:

```js
      <td style="padding-left:8px">${escapeHtml(name)}${honoraryBadge}</td>
```

with:

```js
      <td class="name-cell" style="padding-left:8px">${escapeHtml(name)}${honoraryBadge}</td>
```

After `src/js/print-remittance.js:223`, add:

```css
  tbody td.name-cell {
    white-space: normal;
    overflow-wrap: anywhere;
    word-wrap: break-word;
  }
```

- [ ] **Step 7: Add wrapping to member form name values**

In `src/js/members.js:1463`, replace:

```css
  .fval { flex:1; font-size:8.5pt; color:#000; padding-left:2px; border-bottom:1px solid #000; min-height:19px; }
```

with:

```css
  .fval { flex:1; font-size:8.5pt; color:#000; padding-left:2px; border-bottom:1px solid #000; min-height:19px; white-space:normal; overflow-wrap:anywhere; word-wrap:break-word; }
```

In `src/js/members.js:1509`, replace:

```css
  .rep-fields .rf .rfv { border-bottom:1px solid #000; min-width:70px; padding:0 3px; font-size:7.5pt; }
```

with:

```css
  .rep-fields .rf .rfv { border-bottom:1px solid #000; min-width:70px; padding:0 3px; font-size:7.5pt; white-space:normal; overflow-wrap:anywhere; word-wrap:break-word; }
```

In `src/js/members.js:1516`, replace:

```css
  .rep-col .rlin .rval { flex:1; }
```

with:

```css
  .rep-col .rlin .rval { flex:1; min-width:0; white-space:normal; overflow-wrap:anywhere; word-wrap:break-word; }
```

- [ ] **Step 8: Add wrapping to SOA member-name values**

In both SOA style blocks, after the `.info-grid .value` rules at `src/js/soa.js:641` and `src/js/soa.js:804`, add:

```css
      .info-grid .field { min-width: 0; }
      .info-grid .value { min-width: 0; white-space: normal; overflow-wrap: anywhere; word-wrap: break-word; }
```

- [ ] **Step 9: Verify Task 3**

Run:

```powershell
node --check "D:\goldenhope-electron\src\js\reports.js"
node --check "D:\goldenhope-electron\src\js\print-remittance.js"
node --check "D:\goldenhope-electron\src\js\members.js"
node --check "D:\goldenhope-electron\src\js\soa.js"
git -C "D:\goldenhope-electron" diff --check -- src/js/reports.js src/js/print-remittance.js src/js/members.js src/js/soa.js
Select-String -Path "D:\goldenhope-electron\src\js\reports.js","D:\goldenhope-electron\src\js\print-remittance.js","D:\goldenhope-electron\src\js\members.js","D:\goldenhope-electron\src\js\soa.js" -Pattern 'name-cell|overflow-wrap:anywhere|overflow-wrap: anywhere'
```

Expected:
- Every `node --check` exits `0`.
- `git diff --check` exits `0`, aside from Git’s LF/CRLF warning if present.
- Name/value wrapping rules are present in all four files.

- [ ] **Step 10: Do not commit**

Do not run `git add` and do not run `git commit`.

---

### Task 4: Add print-media full-name overrides for app-page reports

**Files:**
- Modify: `src/css/styles.css:7782-7824`

**Interfaces:**
- Consumes: `.ml-table`, `.ml-name`, `.member-records-table`, and `.ml-mr-name`.
- Produces: print-only rules that remove truncation for full member names without changing on-screen styles.

- [ ] **Step 1: Add member-list print override**

Inside the existing `@media print` block at `src/css/styles.css:7782-7824`, before its closing brace, add:

```css
  .ml-table tbody td .ml-name {
    overflow: visible !important;
    text-overflow: clip !important;
    white-space: normal !important;
    overflow-wrap: anywhere !important;
    word-wrap: break-word !important;
  }
```

- [ ] **Step 2: Add dashboard member-records print override**

Inside the same `@media print` block, before its closing brace, add:

```css
  .member-records-table td.ml-mr-name {
    overflow: visible !important;
    text-overflow: clip !important;
    white-space: normal !important;
    overflow-wrap: anywhere !important;
    word-wrap: break-word !important;
  }
```

- [ ] **Step 3: Verify Task 4**

Run:

```powershell
git -C "D:\goldenhope-electron" diff --check -- src/css/styles.css
Select-String -Path "D:\goldenhope-electron\src\css\styles.css" -Pattern '\.ml-table tbody td \.ml-name|\.member-records-table td\.ml-mr-name'
```

Expected:
- `git diff --check` exits `0`, aside from Git’s LF/CRLF warning if present.
- Both print-media rules are present.
- The on-screen `.ml-table tbody td` rule at `src/css/styles.css:3188-3196` still keeps its existing ellipsis behavior.

- [ ] **Step 4: Do not commit**

Do not run `git add` and do not run `git commit`.

---

### Task 5: Final verification

**Files:**
- No file changes; verification only.

**Interfaces:**
- Consumes: all modified files from Tasks 1-4.
- Produces: verification evidence only.

- [ ] **Step 1: Run static checks**

Run:

```powershell
node --check "D:\goldenhope-electron\src\js\reports.js"
node --check "D:\goldenhope-electron\src\js\print-remittance.js"
node --check "D:\goldenhope-electron\src\js\members.js"
node --check "D:\goldenhope-electron\src\js\soa.js"
git -C "D:\goldenhope-electron" diff --check -- src/js/reports.js src/js/print-remittance.js src/js/members.js src/js/soa.js src/css/styles.css
```

Expected:
- Every `node --check` exits `0`.
- `git diff --check` exits `0`, aside from Git’s LF/CRLF warning if present.

- [ ] **Step 2: Confirm DFM-only compact styling**

Run:

```powershell
Select-String -Path "D:\goldenhope-electron\src\js\reports.js" -Pattern "dfmColWidths|10\.5%|const fontSize = '7\.5pt'|const headerFontSize = '8\.5pt'"
Select-String -Path "D:\goldenhope-electron\src\css\styles.css" -Pattern '\.dfm-compact-table'
Select-String -Path "D:\goldenhope-electron\src\js\reports.js" -Pattern 'due-for-msc-report'
```

Expected:
- DFM width array, `10.5%`, density constants, and `.dfm-compact-table` are present.
- No `due-for-msc-report` references remain.

- [ ] **Step 3: Confirm full-name rules across print/PDF outputs**

Run:

```powershell
Select-String -Path "D:\goldenhope-electron\src\js\reports.js","D:\goldenhope-electron\src\js\print-remittance.js","D:\goldenhope-electron\src\js\members.js","D:\goldenhope-electron\src\js\soa.js" -Pattern 'name-cell|white-space:normal|white-space: normal'
Select-String -Path "D:\goldenhope-electron\src\css\styles.css" -Pattern '\.ml-table tbody td \.ml-name|\.member-records-table td\.ml-mr-name'
```

Expected:
- Name/value wrapping rules are present in every generator file.
- Both print-media overrides are present in `styles.css`.

- [ ] **Step 4: User-run visual verification**

Ask the user to reload the app and verify:
- Due for MSC on-screen table is compact and all headers fit.
- Member Name is visibly the largest DFM column and long names wrap without clipping.
- No DFM column has excessive empty space.
- PDF landscape and PDF portrait keep all 10 columns on the page.
- DFM export buttons, title, totals, footer note, page counter, and signature block remain.
- Every printable/PDF member-name report covered by the spec shows full member names without truncation or ellipsis.

- [ ] **Step 5: Do not commit**

Do not run `git add` and do not run `git commit`.
