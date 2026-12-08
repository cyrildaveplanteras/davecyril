# Due for MSC Members-List-Style Report Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the Due for MSC on-screen result and generated PDF/print output visually match the Member Master List report while preserving all Due for MSC content and behavior.

**Architecture:** Targeted styling only. Remove the DFM-specific compact CSS overrides so DFM inherits the shared MML report styles, then rewrite the inline CSS/header markup inside `generateDFMHTML()` to use MML’s black-and-white compact print style. No shared renderer extraction and no backend changes.

**Tech Stack:** Electron app, vanilla JavaScript DOM templates, CSS, Chromium print-to-PDF IPC.

## Global Constraints

- Scope is on-screen result plus PDF/print layout, not full MML behavior.
- DFM keeps its current columns, title, totals, export buttons, and signature block.
- PDF/print uses MML’s black-and-white compact table style.
- Organization header text in PDF/print uses MML’s exact text: `Poblacion, Manukan, Zamboanga del Norte` and `SEC REG. NO. ${ORG_SEC_REG_NO}`.
- DFM keeps compact `8mm` page margins.
- Existing DFM PDF buttons continue to control landscape/portrait output.
- Implementation approach is targeted DFM styling; no shared renderer or style-helper extraction.
- No backend, IPC, preload, API, or data-shape changes.
- No changes to DFM filters, data loading, CSV, Excel, or no-data behavior.
- No changes to MML report behavior or MML print output.
- No `git add` and no commit.

---

### Task 1: Restore shared on-screen MML report styling for DFM

**Files:**
- Modify: `src/js/reports.js` (both `report-result-wrap due-for-msc-report` wrapper lines in `renderDFMResult()`)
- Modify: `src/css/styles.css` (remove the `.due-for-msc-report ...` override block)

**Interfaces:**
- Consumes: existing shared CSS selectors `.report-result-wrap`, `.report-result-header`, `.mml-summary-bar`, `.mml-summary-item`, `.mml-summary-label`, `.mml-summary-value`, `.card-body`, `.mml-meta`, `.mml-table-container`, and `.mml-report-table`.
- Produces: DFM on-screen result markup with no report-specific class and no DFM-only style overrides.

- [ ] **Step 1: Confirm the current DFM-only references**

Run:

```powershell
Select-String -Path "D:\goldenhope-electron\src\js\reports.js" -Pattern 'due-for-msc-report'
Select-String -Path "D:\goldenhope-electron\src\css\styles.css" -Pattern 'due-for-msc-report'
```

Expected:
- `src/js/reports.js` has exactly two matches.
- `src/css/styles.css` has multiple matches in one contiguous block.

- [ ] **Step 2: Remove the wrapper class from the DFM empty-state path**

In `src/js/reports.js`, replace:

```js
    container.innerHTML = `
      <div class="report-result-wrap due-for-msc-report">
        <div class="report-result-header">
```

with:

```js
    container.innerHTML = `
      <div class="report-result-wrap">
        <div class="report-result-header">
```

- [ ] **Step 3: Remove the wrapper class from the DFM populated-result path**

In `src/js/reports.js`, replace:

```js
  container.innerHTML = `
    <div class="report-result-wrap due-for-msc-report">
      <div class="report-result-header">
```

with:

```js
  container.innerHTML = `
    <div class="report-result-wrap">
      <div class="report-result-header">
```

- [ ] **Step 4: Remove the DFM-only CSS override block**

In `src/css/styles.css`, delete this entire block:

```css
.due-for-msc-report.report-result-wrap {
  margin-top: 16px;
}

.due-for-msc-report .report-result-header {
  margin-bottom: 8px;
}

.due-for-msc-report .mml-summary-bar {
  margin-bottom: 10px;
}

.due-for-msc-report .mml-summary-item {
  min-width: 110px;
  padding: 8px 10px;
}

.due-for-msc-report .mml-summary-label {
  font-size: 10px;
  margin-bottom: 2px;
}

.due-for-msc-report .mml-summary-value {
  font-size: 15px;
}

.due-for-msc-report .card-body {
  padding: 10px 12px 12px;
}

.due-for-msc-report .mml-meta {
  font-size: 10px;
  padding: 4px 0;
  margin-bottom: 4px;
}

.due-for-msc-report .mml-table-container {
  overflow-x: visible;
}

.due-for-msc-report .mml-report-table {
  min-width: 0;
  font-size: 10px;
  table-layout: fixed;
}

.due-for-msc-report .mml-report-table th {
  padding: 4px 3px;
  font-size: 9px;
  line-height: 1.15;
  white-space: normal;
}

.due-for-msc-report .mml-report-table td {
  padding: 2px 3px;
  overflow-wrap: anywhere;
}

.due-for-msc-report .mml-report-table td.text-right {
  padding-right: 4px;
}

.due-for-msc-report .badge {
  padding: 1px 4px;
  font-size: 9px;
}
```

- [ ] **Step 5: Verify removal**

Run:

```powershell
Select-String -Path "D:\goldenhope-electron\src\js\reports.js" -Pattern 'due-for-msc-report'
Select-String -Path "D:\goldenhope-electron\src\css\styles.css" -Pattern 'due-for-msc-report'
node --check "D:\goldenhope-electron\src\js\reports.js"
```

Expected:
- Both `Select-String` commands return no matches.
- `node --check` exits `0`.

---

### Task 2: Restyle generated DFM PDF/print output to MML compact style

**Files:**
- Modify: `src/js/reports.js` (`generateDFMHTML()`)

**Interfaces:**
- Consumes: `reportData`, `logoUrl`, `orientation`, `ORG_SEC_REG_NO`, `formatDate()`, `fmtLocalDate()`, `formatCurrency()`, `escapeHtml()`, and `getCurrentUser()`.
- Produces: `generateDFMHTML(logoUrl, orientation)` still returns a complete HTML document string used by DFM PDF/print functions.

- [ ] **Step 1: Change DFM print font constants and logo markup**

In `generateDFMHTML()`, replace:

```js
  const fontSize = '8.5pt';
  const headerFontSize = '8pt';

  const logoHtml = logoUrl ? `<img src="${logoUrl}" style="height:38px;width:auto;display:block;margin:0 auto 3px">` : '';
```

with:

```js
  const fontSize = '8.5pt';
  const headerFontSize = '8.5pt';

  const logoHtml = logoUrl ? `<img class="logo-img" src="${logoUrl}">` : '';
```

- [ ] **Step 2: Replace the generated print style block**

In `generateDFMHTML()`, replace the entire existing `<style>...</style>` block with:

```html
<style>
  @page {
    size: ${pageSize};
    margin: 8mm;
    @bottom-center {
      content: "Page " counter(page);
      font-size: 8pt;
      color: #555;
      font-family: 'Times New Roman', Times, serif;
    }
  }
  @media print {
    html, body {
      width: 100%;
      margin: 0;
      padding: 0;
    }
    thead {
      display: table-header-group;
    }
    tfoot {
      display: table-footer-group;
    }
    tr {
      page-break-inside: avoid;
    }
    .no-print {
      display: none;
    }
    .page-break {
      page-break-before: always;
    }
  }
  * {
    margin: 0;
    padding: 0;
    box-sizing: border-box;
  }
  body {
    font-family: 'Times New Roman', Times, serif;
    font-size: ${fontSize};
    line-height: 1.25;
    color: #000;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  .header-row {
    text-align: center;
    margin-bottom: 4px;
  }
  .header-inner {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    text-align: center;
  }
  .header-left {
    width: 38px;
    flex-shrink: 0;
  }
  .logo-img {
    width: 32px;
    height: auto;
    display: block;
  }
  .header-center {
    text-align: center;
  }
  .org-name {
    font-size: ${headerFontSize};
    font-weight: 700;
    color: #000;
    text-transform: uppercase;
    letter-spacing: 0.3px;
    line-height: 1.15;
  }
  .org-address,
  .sec-reg {
    font-size: ${headerFontSize};
    color: #000;
    margin-top: 1px;
  }
  .report-title {
    text-align: center;
    margin: 4px 0 2px 0;
  }
  .report-title h1 {
    font-size: ${headerFontSize};
    font-weight: 700;
    color: #000;
    text-transform: uppercase;
    letter-spacing: 1px;
  }
  .report-title h2 {
    font-size: ${fontSize};
    font-weight: 700;
    color: #000;
    margin-top: 2px;
  }
  .report-meta {
    display: flex;
    justify-content: space-between;
    font-size: ${fontSize};
    font-weight: 700;
    color: #000;
    margin: 2px 0 2px 0;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
    font-size: ${fontSize};
  }
  thead th {
    font-weight: 700;
    font-size: ${headerFontSize};
    padding: 2px 3px;
    border: 1px solid #000;
    text-align: center;
    vertical-align: middle;
    color: #000;
    background: #fff;
  }
  tbody td {
    padding: 2px 3px;
    border: 1px solid #000;
    vertical-align: middle;
    color: #000;
    font-size: ${fontSize};
    overflow-wrap: break-word;
    word-wrap: break-word;
  }
  td.c {
    text-align: center;
  }
  td.r {
    text-align: right;
    padding-right: 4px;
  }
  .report-footer {
    margin-top: 8px;
    padding-top: 4px;
    border-top: 1px solid #000;
  }
  .report-footer .signature-area {
    display: flex;
    justify-content: space-between;
    margin-top: 10px;
    padding: 0 8px;
  }
  .report-footer .signature-box {
    text-align: center;
    min-width: 150px;
  }
  .report-footer .signature-box .line {
    width: 100%;
    border-top: 1px solid #000;
    margin-top: 18px;
  }
  .report-footer .signature-box .label {
    font-size: ${fontSize};
    color: #000;
    margin-top: 2px;
    font-weight: 700;
  }
  .footer-note {
    text-align: center;
    font-size: ${fontSize};
    color: #000;
    margin-top: 5px;
  }
</style></head><body>
```

- [ ] **Step 3: Replace the generated organization header markup**

In `generateDFMHTML()`, replace the existing `<div class="report-header">...</div>` block with:

```html
<div class="header-row">
  <div class="header-inner">
    ${logoHtml ? `<div class="header-left">${logoHtml}</div>` : ''}
    <div class="header-center">
      <div class="org-name">GoldenHope Damayan Association and Support Inc.</div>
      <div class="org-address">Poblacion, Manukan, Zamboanga del Norte</div>
      <div class="sec-reg">SEC REG. NO. ${ORG_SEC_REG_NO}</div>
    </div>
  </div>
</div>
```

- [ ] **Step 4: Remove red/colored table cell markup**

In the `rows` mapping inside `generateDFMHTML()`, replace:

```js
      <td class="r text-danger">${formatCurrency(shortage)}</td>
```

with:

```js
      <td class="r">${formatCurrency(shortage)}</td>
```

Then replace:

```js
      <td><span class="badge badge-red">${escapeHtml(m.remarks || 'Subscription')}</span></td>
```

with:

```js
      <td>${escapeHtml(m.remarks || 'Subscription')}</td>
```

- [ ] **Step 5: Verify generated document syntax**

Run:

```powershell
node --check "D:\goldenhope-electron\src\js\reports.js"
```

Expected: exit `0`.

---

### Task 3: Final verification

**Files:**
- No file changes; verification only.

**Interfaces:**
- Consumes: modified `src/js/reports.js` and `src/css/styles.css`.
- Produces: verification evidence only.

- [ ] **Step 1: Run static checks**

Run:

```powershell
node --check "D:\goldenhope-electron\src\js\reports.js"
git -C "D:\goldenhope-electron" diff --check -- src/js/reports.js src/css/styles.css
```

Expected:
- `node --check` exits `0`.
- `git diff --check` exits `0`, aside from Git’s LF/CRLF warning if present.

- [ ] **Step 2: Confirm DFM-only compact styling is gone**

Run:

```powershell
Select-String -Path "D:\goldenhope-electron\src\js\reports.js" -Pattern 'due-for-msc-report'
Select-String -Path "D:\goldenhope-electron\src\css\styles.css" -Pattern 'due-for-msc-report'
```

Expected: no matches.

- [ ] **Step 3: Confirm generated print styling is MML-like**

Run:

```powershell
Select-String -Path "D:\goldenhope-electron\src\js\reports.js" -Pattern 'text-danger|badge-red|background: #1e1e1e|zebra|Population, Manukan|SEC Registration No\.'
```

Expected:
- Matches in other report functions, such as the on-screen shortage cell or the RFR generator, are acceptable and must not be edited.
- No matches remain inside `generateDFMHTML()`; confirm by inspecting the matched line numbers against the `generateDFMHTML()` function range.

- [ ] **Step 4: Confirm exact MML organization text in DFM print**

Run:

```powershell
Select-String -Path "D:\goldenhope-electron\src\js\reports.js" -Pattern 'Poblacion, Manukan, Zamboanga del Norte|SEC REG\. NO\.'
```

Expected: MML and DFM generators both contain the exact MML organization text.

- [ ] **Step 5: User-run visual verification**

Ask the user to reload the app and verify:
- Due for MSC on-screen result uses the same visual style as Member Master List.
- Export buttons still work.
- PDF landscape and PDF portrait use black-and-white compact table styling.
- Organization header text matches Member Master List.
- DFM title, totals, current columns, footer note, page counter, and signature block remain.
- `8mm` compact margins remain.

- [ ] **Step 6: Do not commit**

Do not run `git add` and do not run `git commit`.
