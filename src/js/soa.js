let currentSOAMember = null;
let currentSOADeathStats = null;
let currentSOADeathDeductions = [];
let soaDeathBreakdownState = { year: new Date().getFullYear(), months: [], years: [] };
let soaTransactionState = { page: 1, pageSize: 25, search: '', sortBy: 'effective_date', sortDir: 'DESC' };
let soaMemberId = null;

const SOA_MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function soaSearchHandler() {
  soaTransactionState.search = document.getElementById('soaSearchInput').value.trim();
  soaTransactionState.page = 1;
  loadSOATransactions();
}

function renderSOA(memberId) {
  const area = document.getElementById('contentArea');
  area.innerHTML = `
    <div class="soa-wrapper" id="soaWrapper">
      <div class="soa-top-bar">
        <button class="btn btn-outline btn-sm" onclick="backToMemberRecords()">
          <span class="soa-icon">&larr;</span> Back to Member Records
        </button>
        <div class="soa-top-actions">
          <button class="btn btn-primary btn-sm" onclick="printStatement()">
            <span class="soa-icon">&#128424;</span> Print Statement
          </button>
          <button class="btn btn-secondary btn-sm" onclick="exportSOAPDF()">
            <span class="soa-icon">&#128196;</span> Export PDF
          </button>
        </div>
      </div>

      <div class="soa-page-title">
        <h2>Statement of Account</h2>
        <p>Complete contribution and account history of the selected member.</p>
      </div>

      <div id="soaSkeleton" class="soa-skeleton">
        <div class="skeleton-card">
          <div class="skeleton-line skeleton-title"></div>
          <div class="skeleton-grid">
            <div><div class="skeleton-line"></div><div class="skeleton-line skeleton-short"></div></div>
            <div><div class="skeleton-line"></div><div class="skeleton-line skeleton-short"></div></div>
            <div><div class="skeleton-line"></div><div class="skeleton-line skeleton-short"></div></div>
            <div><div class="skeleton-line"></div><div class="skeleton-line skeleton-short"></div></div>
          </div>
        </div>
        <div class="skeleton-card">
          <div class="skeleton-line skeleton-title"></div>
          <div class="skeleton-line" style="height:200px"></div>
        </div>
      </div>

      <div id="soaContent" class="soa-content" style="display:none">
        <div class="soa-member-card card">
          <div class="card-header">
            <h3>Member Information</h3>
          </div>
          <div class="card-body">
            <div class="soa-member-grid">
              <div class="soa-field"><span class="soa-label">Name</span><span class="soa-value" id="soaName">-</span></div>
              <div class="soa-field"><span class="soa-label">SC Number</span><span class="soa-value" id="soaSCNo">-</span></div>
              <div class="soa-field"><span class="soa-label">Age</span><span class="soa-value" id="soaAge">-</span></div>
              <div class="soa-field"><span class="soa-label">Gender</span><span class="soa-value" id="soaGender">-</span></div>
              <div class="soa-field"><span class="soa-label">Address</span><span class="soa-value" id="soaAddress">-</span></div>
              <div class="soa-field"><span class="soa-label">Representative</span><span class="soa-value" id="soaRep">-</span></div>
              <div class="soa-field"><span class="soa-label">Contact Number</span><span class="soa-value" id="soaContact">-</span></div>
              <div class="soa-field"><span class="soa-label">Date Registered</span><span class="soa-value" id="soaDateReg">-</span></div>
              <div class="soa-field"><span class="soa-label">Death Benefit</span><span class="soa-value" id="soaDeathBenefit">-</span></div>
              <div class="soa-field"><span class="soa-label">MSC Balance</span><span class="soa-value" id="soaMSCBalance">-</span></div>
              <div class="soa-field"><span class="soa-label">Current Status</span><span class="soa-value" id="soaStatus">-</span></div>
              <div class="soa-field"><span class="soa-label">Membership Type</span><span class="soa-value" id="soaMembershipType">-</span></div>
            </div>
          </div>
        </div>

        <div class="soa-table-card card mt-4">
          <div class="card-header">
            <h3>Statement of Account</h3>
          </div>
          <div class="card-body">
            <div class="soa-table-controls">
              <div class="soa-search-box">
                <input type="text" id="soaSearchInput" placeholder="Search transactions..." value="">
                <span class="soa-search-icon">&#128269;</span>
              </div>
              <span class="soa-member-status-label" id="soaStatusFilterLabel" style="display:inline-flex;align-items:center;gap:6px;font-size:13px;color:var(--text-secondary)">Status: <span id="soaStatusFilterValue" class="badge badge-active">Active</span></span>
              <select class="page-size-select" id="soaPageSize" onchange="changeSOAPageSize()">
                <option value="25">25</option>
                <option value="50">50</option>
                <option value="100">100</option>
              </select>
            </div>
            <div id="soaEmptyState" class="soa-empty-state" style="display:none">
              <div class="soa-empty-icon">&#128202;</div>
              <h4>No Statement of Account Found</h4>
              <p>This member has no recorded contributions yet.</p>
            </div>
            <div id="soaErrorState" class="soa-error-state" style="display:none">
              <div class="soa-empty-icon">&#9888;</div>
              <h4>Unable to load Statement of Account</h4>
              <p>Please try again.</p>
              <button class="btn btn-primary btn-sm mt-2" onclick="loadSOATransactions()">Retry</button>
            </div>
            <div id="soaTableWrapper" class="soa-table-wrapper">
              <div class="table-container">
                <table class="soa-table" id="soaTable">
                  <thead>
                    <tr>
                      <th data-sort="xf_no" onclick="sortSOATable('xf_no')">XF No. <span class="sort-icon">&#8597;</span></th>
                      <th data-sort="effective_date" onclick="sortSOATable('effective_date')">Effective Date <span class="sort-icon">&#8597;</span></th>
                      <th data-sort="mf_mk" onclick="sortSOATable('mf_mk')">MF / MK <span class="sort-icon">&#8597;</span></th>
                      <th data-sort="msc_savings" onclick="sortSOATable('msc_savings')">MSC Savings (2BRK) <span class="sort-icon">&#8597;</span></th>
                      <th data-sort="hda_amount" onclick="sortSOATable('hda_amount')">HDA <span class="sort-icon">&#8597;</span></th>
                      <th data-sort="total" onclick="sortSOATable('total')">Total <span class="sort-icon">&#8597;</span></th>
                      <th data-sort="status" onclick="sortSOATable('status')">Status <span class="sort-icon">&#8597;</span></th>
                      <th>Remarks</th>
                    </tr>
                  </thead>
                  <tbody id="soaTableBody">
                    <tr><td colspan="8" class="text-center" style="padding:40px;color:var(--text-light)">Loading transactions...</td></tr>
                  </tbody>
                </table>
              </div>
            </div>
            <div class="soa-pagination" id="soaPagination"></div>
          </div>
        </div>

        <div class="soa-deaths-card card mt-4">
          <div class="card-header">
            <h3>Number of Deaths <small style="font-weight:400;font-size:11px;color:var(--text-light)">(System-wide)</small></h3>
          </div>
          <div class="card-body">
            <div class="soa-deaths-grid">
              <div class="soa-death-stat">
                <div class="soa-death-num" id="soaDeathTotal">0</div>
                <div class="soa-death-label">Total Death Claims</div>
              </div>
              <div class="soa-death-stat">
                <div class="soa-death-num" id="soaDeathCurYear">0</div>
                <div class="soa-death-label">Current Year</div>
              </div>
              <div class="soa-death-stat">
                <div class="soa-death-num" id="soaDeathPrevYear">0</div>
                <div class="soa-death-label">Previous Year</div>
              </div>
            </div>
          </div>
        </div>

        <div class="soa-dd-card card mt-4">
          <div class="card-header soa-dd-header">
            <div>
              <h3>Monthly Death Deduction Breakdown</h3>
              <p class="soa-dd-subtitle">Recorded death deductions applied to this member's account.</p>
            </div>
            <div class="soa-dd-year-control">
              <label for="soaDeathYear">Year</label>
              <select id="soaDeathYear" onchange="changeSOADeathYear()"></select>
            </div>
          </div>
          <div class="card-body">
            <div class="soa-dd-table-wrap">
              <table class="soa-dd-table">
                <thead>
                  <tr>
                    <th>Month</th>
                    <th class="text-right">No. of Deaths</th>
                    <th class="text-right">Total Amount Deduction</th>
                  </tr>
                </thead>
                <tbody id="soaDeathBreakdownBody">
                  <tr><td colspan="3" class="text-center" style="padding:24px;color:var(--text-light)"><div class="spinner" style="margin:0 auto"></div></td></tr>
                </tbody>
                <tfoot>
                  <tr class="soa-dd-total-row">
                    <td>TOTAL</td>
                    <td class="text-right" id="soaDeathBreakdownTotalDeaths">0</td>
                    <td class="text-right" id="soaDeathBreakdownTotalAmount">₱0.00</td>
                  </tr>
                </tfoot>
              </table>
            </div>
            <p class="soa-dd-note">Monthly deduction is based on the member's actual recorded death deductions (₱5.00 per death). Bulk and individual deductions reflect their recorded amounts.</p>
          </div>
        </div>

        <div class="soa-footer-text">
          <p>This Statement of Account is system-generated.</p>
          <p>No signature is required.</p>
          <p class="soa-footer-stamp">Generated on: <span id="soaGenDate">-</span></p>
          <p class="soa-footer-stamp">Printed by: <span id="soaPrintedBy">-</span></p>
        </div>
      </div>
    </div>`;

  if (memberId) {
    soaMemberId = memberId;
    loadSOAData(memberId);
  } else {
    document.getElementById('soaSkeleton').style.display = 'none';
    document.getElementById('soaContent').style.display = 'none';
    document.getElementById('soaWrapper').insertAdjacentHTML('beforeend', `
      <div class="soa-empty-state" style="margin-top:40px">
        <div class="soa-empty-icon">&#128200;</div>
        <h4>Select a Member</h4>
        <p>Go to <strong>Member List</strong> and click <strong>View SOA</strong> on any member to view their Statement of Account.</p>
        <button class="btn btn-primary mt-4" onclick="navigateTo('member-list')">Go to Member List</button>
      </div>
    `);
  }
}

async function loadSOAData(memberId) {
  if (memberId == null) {
    showToast('Unable to load Statement of Account: Invalid member ID', 'error');
    return;
  }
  document.getElementById('soaSkeleton').style.display = 'block';
  document.getElementById('soaContent').style.display = 'none';

  const result = await window.api.getSOA(memberId);

  // The user may have navigated away while the request was in flight; in that
  // case the SOA nodes are gone and every write below would throw.
  const skeleton = document.getElementById('soaSkeleton');
  const content = document.getElementById('soaContent');
  if (!skeleton || !content) return;

  if (!result.success) {
    skeleton.style.display = 'none';
    content.style.display = 'block';
    const tableWrapper = document.getElementById('soaTableWrapper');
    const errorState = document.getElementById('soaErrorState');
    if (tableWrapper) tableWrapper.style.display = 'none';
    if (errorState) errorState.style.display = 'block';
    showToast('Unable to load Statement of Account: ' + result.error, 'error');
    return;
  }

  currentSOAMember = result.member;
  currentSOADeathStats = result.deathStats;

  // Fetch death deductions for this member
  window.api.getSOADeathDeductions(memberId).then(dedResult => {
    if (dedResult && dedResult.success) {
      currentSOADeathDeductions = dedResult.data;
    } else {
      currentSOADeathDeductions = [];
    }
  }).catch(() => {
    currentSOADeathDeductions = [];
  });

  updateDeathStats(result.deathStats);

  fillMemberInfo(result.member);
  const benefitEl = document.getElementById('soaDeathBenefit');
  if (benefitEl) {
    const benefit = result.deathBenefit || 0;
    const memberStatus = result.membershipStatus;
    if (benefit >= 50000) {
      benefitEl.innerHTML = '<span class="badge badge-success" style="background:rgba(16,185,129,0.12);color:#059669;font-weight:700">Eligible for ₱50,000</span>';
    } else if (benefit >= 20000) {
      benefitEl.innerHTML = '<span class="badge badge-success" style="background:rgba(16,185,129,0.12);color:#059669;font-weight:700">Eligible for ₱20,000</span>';
    } else if (memberStatus?.trim()?.toLowerCase() === 'regular') {
      benefitEl.innerHTML = '<span class="badge badge-inactive" style="background:#F1F5F9;color:#64748B">Not eligible</span>';
    } else {
      benefitEl.innerHTML = '<span class="badge badge-inactive" style="background:#F1F5F9;color:#64748B">Not eligible - Regular membership required</span>';
    }
  }

  const balanceEl = document.getElementById('soaMSCBalance');
  const balance = parseFloat(result.member.computed_balance) || 0;
  if (balanceEl) {
    balanceEl.innerHTML = `<strong style="color:#059669">${formatCurrency(balance)}</strong>`;
  }

  const now = new Date();
  setText('soaGenDate', formatDateTime(fmtLocalDate(now)));

  const searchInput = document.getElementById('soaSearchInput');
  if (searchInput) {
    searchInput.removeEventListener('input', soaSearchHandler);
    searchInput.addEventListener('input', soaSearchHandler);
  }

  const statusValueEl = document.getElementById('soaStatusFilterValue');
  if (statusValueEl) {
    const badgeClass = {
      'Active': 'badge-active',
      'Inactive': 'badge-inactive',
      'Suspended': 'badge-pending',
      'Deceased': 'badge-deceased'
    }[result.member.member_status] || 'badge-active';
    statusValueEl.className = `badge ${badgeClass}`;
    statusValueEl.textContent = result.member.member_status || 'Active';
  }

  skeleton.style.display = 'none';
  content.style.display = 'block';

  loadSOATransactions();
  loadSOADeathBreakdown(memberId);
}

async function loadSOADeathBreakdown(memberId) {
  const tbody = document.getElementById('soaDeathBreakdownBody');
  if (!tbody) return;
  tbody.innerHTML = '<tr><td colspan="3" class="text-center" style="padding:24px;color:var(--text-light)"><div class="spinner" style="margin:0 auto"></div></td></tr>';

  let result = null;
  try {
    result = await window.api.getSOADeathDeductionMonthly(memberId, soaDeathBreakdownState.year);
  } catch (_) {
    result = null;
  }

  if (!document.body.contains(tbody)) return;

  if (!result || !result.success) {
    tbody.innerHTML = '<tr><td colspan="3" class="text-center" style="padding:24px;color:var(--danger)">Unable to load death deduction breakdown</td></tr>';
    return;
  }

  soaDeathBreakdownState.year = result.year;
  soaDeathBreakdownState.months = result.months || [];
  soaDeathBreakdownState.years = result.years || [result.year];
  renderSOADeathYearOptions();
  renderSOADeathBreakdown();
}

function changeSOADeathYear() {
  const sel = document.getElementById('soaDeathYear');
  if (!sel) return;
  const year = parseInt(sel.value, 10);
  if (!Number.isInteger(year)) return;
  soaDeathBreakdownState.year = year;
  const memberId = soaMemberId || (currentSOAMember ? currentSOAMember.Id : null);
  if (memberId != null) loadSOADeathBreakdown(memberId);
}

function renderSOADeathYearOptions() {
  const sel = document.getElementById('soaDeathYear');
  if (!sel) return;
  const years = soaDeathBreakdownState.years.length ? soaDeathBreakdownState.years : [soaDeathBreakdownState.year];
  sel.innerHTML = years.map(y => `<option value="${y}"${y === soaDeathBreakdownState.year ? ' selected' : ''}>${y}</option>`).join('');
}

function buildSOADeathBreakdownRows(months) {
  const byMonth = {};
  (months || []).forEach(m => { byMonth[parseInt(m.month, 10)] = m; });
  let totalDeaths = 0;
  let totalAmount = 0;
  const rows = SOA_MONTH_NAMES.map((name, idx) => {
    const rec = byMonth[idx + 1] || {};
    const deaths = parseInt(rec.deaths, 10) || 0;
    const amount = parseFloat(rec.amount) || 0;
    totalDeaths += deaths;
    totalAmount += amount;
    return `<tr class="${deaths === 0 ? 'soa-dd-zero' : ''}">
      <td>${name}</td>
      <td class="text-right soa-dd-count">${deaths}</td>
      <td class="text-right soa-dd-amount">${formatCurrency(amount)}</td>
    </tr>`;
  }).join('');
  return { rows, totalDeaths, totalAmount };
}

function renderSOADeathBreakdown() {
  const tbody = document.getElementById('soaDeathBreakdownBody');
  if (!tbody) return;
  const { rows, totalDeaths, totalAmount } = buildSOADeathBreakdownRows(soaDeathBreakdownState.months);
  tbody.innerHTML = rows;
  setText('soaDeathBreakdownTotalDeaths', totalDeaths);
  setText('soaDeathBreakdownTotalAmount', formatCurrency(totalAmount));
}

function fillMemberInfo(m) {
  setText('soaName', m.full_name || '-');
  setText('soaSCNo', m.af_no || '-');
  setText('soaAge', m.age || '-');
  setText('soaGender', m.gender || '-');
  setText('soaAddress', m.complete_address || m.address || '-');
  setText('soaRep', m.family_rep_name || '-');
  setText('soaContact', m.contact_no || '-');
  setText('soaDateReg', m.registration_date ? formatDate(m.registration_date) : '-');

  const status = m.member_status || 'Active';
  const badgeClass = {
    'Active': 'badge-active',
    'Inactive': 'badge-inactive',
    'Suspended': 'badge-pending',
    'Deceased': 'badge-deceased'
  }[status] || 'badge-active';
  setInnerHTML('soaStatus', `<span class="badge ${badgeClass}">${escapeHtml(status)}</span>`);

  const memType = m.membership_status || 'Regular';
  const memTypeBadge = memType === 'Honorary'
    ? `<span style="background:rgba(245,158,11,0.1);border:1px solid rgba(245,158,11,0.2);border-radius:4px;padding:2px 8px;font-size:11px;font-weight:600;color:#D97706">Honorary</span>`
    : `<span style="background:rgba(16,185,129,0.08);border:1px solid rgba(16,185,129,0.2);border-radius:4px;padding:2px 8px;font-size:11px;font-weight:600;color:#059669">Regular</span>`;
  setInnerHTML('soaMembershipType', memTypeBadge);
}

function updateDeathStats(stats) {
  setText('soaDeathTotal', stats?.Total || 0);
  setText('soaDeathCurYear', stats?.CurrentYear || 0);
  setText('soaDeathPrevYear', stats?.PreviousYear || 0);
}

async function loadSOATransactions() {
  if (!soaMemberId && !currentSOAMember) return;

  const memberId = soaMemberId || (currentSOAMember ? currentSOAMember.Id : null);
  if (memberId == null) return;
  const tbody = document.getElementById('soaTableBody');
  const emptyState = document.getElementById('soaEmptyState');
  const errorState = document.getElementById('soaErrorState');
  const tableWrapper = document.getElementById('soaTableWrapper');
  if (!tbody || !emptyState || !errorState || !tableWrapper) return;

  tbody.innerHTML = '<tr><td colspan="8" class="text-center" style="padding:40px;color:var(--text-light)"><div class="spinner" style="margin:0 auto"></div></td></tr>';
  emptyState.style.display = 'none';
  errorState.style.display = 'none';
  tableWrapper.style.display = 'block';

  const result = await window.api.getSOATransactions(memberId, {
    page: soaTransactionState.page,
    pageSize: soaTransactionState.pageSize,
    search: soaTransactionState.search
  });

  // Navigation may have happened while the request was in flight.
  if (!document.body.contains(tbody)) return;

  if (!result.success) {
    tbody.innerHTML = '<tr><td colspan="8" class="text-center" style="padding:40px;color:var(--danger)">Error loading transactions</td></tr>';
    return;
  }

  if (result.data.length === 0) {
    tbody.innerHTML = '';
    tableWrapper.style.display = 'none';
    emptyState.style.display = 'block';
  } else {
    emptyState.style.display = 'none';
    tableWrapper.style.display = 'block';
    let rows = result.data;

    // Sort remittance rows if needed
    if (soaTransactionState.sortBy) {
      const dir = soaTransactionState.sortDir === 'ASC' ? 1 : -1;
      rows.sort((a, b) => {
        let va = a[soaTransactionState.sortBy] || '';
        let vb = b[soaTransactionState.sortBy] || '';
        if (soaTransactionState.sortBy === 'mf_mk' || soaTransactionState.sortBy === 'msc_savings' || soaTransactionState.sortBy === 'hda_amount' || soaTransactionState.sortBy === 'total') {
          va = parseFloat(va) || 0;
          vb = parseFloat(vb) || 0;
        }
        return va < vb ? -dir : va > vb ? dir : 0;
      });
    }

    // Build remittance rows
    const remittanceRows = rows.map(t => `
      <tr>
        <td><strong>${escapeHtml(t.xf_no || '')}</strong></td>
        <td>${t.effective_date ? formatDate(t.effective_date) : '-'}</td>
        <td class="text-right">${formatCurrency(t.mf_mk)}</td>
        <td class="text-right">${formatCurrency(t.msc_savings)}</td>
        <td class="text-right">${formatCurrency(t.hda_amount)}</td>
        <td class="text-right"><strong>${formatCurrency(t.total)}</strong></td>
        <td>${statusBadge(t.status || 'Active')}</td>
        <td class="soa-remarks">${t.RemittanceNo ? escapeHtml(t.RemittanceNo) : '-'}</td>
      </tr>
    `).join('');

    // Add death deduction rows after remittance rows (only on first page to avoid duplication across pagination)
    const showDeathRows = soaTransactionState.page === 1;
    const deathRows = showDeathRows ? (currentSOADeathDeductions || []).map(dd => {
      const deathDate = dd.DateOfDeath ? formatDate(new Date(dd.DateOfDeath)) : (dd.DeductedAt ? new Date(dd.DeductedAt).toISOString().split('T')[0] : '-');
      const cause = dd.CauseOfDeath || 'Death Benefit';
      return `
        <tr>
          <td></td>
          <td>${deathDate}</td>
          <td class="text-right">-</td>
          <td class="text-right">-</td>
          <td class="text-right">-</td>
          <td class="text-right"><strong>${formatCurrency(dd.Amount)}</strong></td>
          <td>Death Deduction</td>
          <td class="soa-remarks">${escapeHtml(cause)}</td>
        </tr>
      `;
    }).join('') : '';

    tbody.innerHTML = remittanceRows + deathRows;
  }

  renderSOAPagination(result.total, result.page, result.totalPages);
}

function renderSOAPagination(total, page, totalPages) {
  const el = document.getElementById('soaPagination');
  if (!el) return;
  if (!total || total <= 0) {
    el.innerHTML = '';
    return;
  }
  let pages = [];
  for (let i = Math.max(1, page - 2); i <= Math.min(totalPages, page + 2); i++) {
    pages.push(i);
  }
  el.innerHTML = `
    <span class="pagination-info">Showing ${Math.min((page - 1) * soaTransactionState.pageSize + 1, total)}-${Math.min(page * soaTransactionState.pageSize, total)} of ${total} transactions</span>
    <div class="pagination-controls">
      <button onclick="goToSOAPage(1)" ${page <= 1 ? 'disabled' : ''}>&#171;</button>
      <button onclick="goToSOAPage(${page - 1})" ${page <= 1 ? 'disabled' : ''}>&#8249;</button>
      ${pages.map(p => `<button class="${p === page ? 'active' : ''}" onclick="goToSOAPage(${p})">${p}</button>`).join('')}
      <button onclick="goToSOAPage(${page + 1})" ${page >= totalPages ? 'disabled' : ''}>&#8250;</button>
      <button onclick="goToSOAPage(${totalPages})" ${page >= totalPages ? 'disabled' : ''}>&#187;</button>
    </div>
  `;
}

function goToSOAPage(page) {
  if (page < 1) return;
  soaTransactionState.page = page;
  loadSOATransactions();
}

function changeSOAPageSize() {
  soaTransactionState.pageSize = parseInt(document.getElementById('soaPageSize').value);
  soaTransactionState.page = 1;
  loadSOATransactions();
}

function sortSOATable(column) {
  if (soaTransactionState.sortBy === column) {
    soaTransactionState.sortDir = soaTransactionState.sortDir === 'ASC' ? 'DESC' : 'ASC';
  } else {
    soaTransactionState.sortBy = column;
    soaTransactionState.sortDir = 'DESC';
  }
  document.querySelectorAll('.soa-table th .sort-icon').forEach(el => el.textContent = '\u2197');
  const th = document.querySelector(`.soa-table th[data-sort="${column}"]`);
  if (th) {
    th.querySelector('.sort-icon').textContent = soaTransactionState.sortDir === 'ASC' ? '\u2191' : '\u2193';
  }
  loadSOATransactions();
}

function backToMemberRecords() {
  navigateTo('member-list');
}

async function printStatement() {
  if (!currentSOAMember) return;

  showToast('Preparing print...', 'info');

  const user = getCurrentUser();
  const now = new Date();
  const genDateTime = formatDateTime(fmtLocalDate(now));
  const printedBy = user ? user.fullName || user.username : 'Unknown';

  const member = currentSOAMember;
  const deathStats = currentSOADeathStats;
  const status = member.member_status || 'Active';

  const result = await window.api.getSOATransactions(member.Id, { page: 1, pageSize: 500 });

  let ddBreakdown = null;
  try {
    const ddResult = await window.api.getSOADeathDeductionMonthly(member.Id, soaDeathBreakdownState.year);
    if (ddResult && ddResult.success) ddBreakdown = ddResult;
  } catch (_) { /* ignore */ }
  const ddYear = ddBreakdown ? ddBreakdown.year : soaDeathBreakdownState.year;
  const ddTable = buildSOADeathBreakdownRows(ddBreakdown ? ddBreakdown.months : []);

  let rows = '';
  if (result.success && result.data && result.data.length > 0) {
    // Remittance rows
    const remittanceRows = result.data.map(t => `
      <tr>
        <td>${escapeHtml(t.xf_no || '')}</td>
        <td>${t.effective_date ? formatDate(t.effective_date) : '-'}</td>
        <td class="text-right">${formatCurrency(t.mf_mk)}</td>
        <td class="text-right">${formatCurrency(t.msc_savings)}</td>
        <td class="text-right">${formatCurrency(t.hda_amount)}</td>
        <td class="text-right"><strong>${formatCurrency(t.total)}</strong></td>
        <td><span class="badge-print">Active</span></td>
        <td>-</td>
      </tr>`).join('');

    // Death deduction rows
    const deathRows = (currentSOADeathDeductions || []).map(dd => {
      const deathDate = dd.DateOfDeath ? formatDate(new Date(dd.DateOfDeath)) : (dd.DeductedAt ? new Date(dd.DeductedAt).toISOString().split('T')[0] : '-');
      const cause = dd.CauseOfDeath || 'Death Benefit';
      return `
        <tr>
          <td></td>
          <td>${deathDate}</td>
          <td class="text-right">-</td>
          <td class="text-right">-</td>
          <td class="text-right">-</td>
          <td class="text-right"><strong>${formatCurrency(dd.Amount)}</strong></td>
          <td>Death Deduction</td>
          <td class="soa-remarks">${escapeHtml(cause)}</td>
        </tr>`;
    }).join('');

    rows = remittanceRows + deathRows;
  } else {
    rows = '<tr><td colspan="8" style="text-align:center;color:#94A3B8">No transactions found</td></tr>';
  }

  const printWin = window.open('', '_blank');
  if (!printWin) {
    showToast('Popup blocked. Please allow popups for this window and try again.', 'error');
    return;
  }
  printWin.document.write(`
    <html><head><title>SOA - ${escapeHtml(member.full_name)}</title>
    <style>
      * { margin: 0; padding: 0; box-sizing: border-box; }
      body { font-family: 'Times New Roman', Times, serif; font-size: 12pt; padding: 30px; color: #1E293B; }
      .print-header { margin-bottom: 24px; border-bottom: 2px solid #16A34A; padding-bottom: 16px; }
      .print-header-inner { display: flex; align-items: center; justify-content: center; gap: 16px; }
      .print-header img { width: 55px; height: 55px; }
      .print-header-text { text-align: left; }
      .print-header-text h1 { color: #16A34A; font-size: 12pt; font-weight: 700; letter-spacing: 1px; margin: 0; }
      .print-header-text h2 { color: #1F2937; font-size: 12pt; font-weight: 700; margin: 2px 0 0 0; }
      .print-header-text p { color: #6B7280; font-size: 12pt; margin: 2px 0 0 0; }
      .section-title { font-size: 12pt; font-weight: 700; color: #16A34A; margin-bottom: 12px; border-bottom: 1px solid #E5E7EB; padding-bottom: 6px; }
      .info-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px 24px; margin-bottom: 20px; font-size: 12pt; }
      .info-grid .field { display: flex; }
      .info-grid .label { color: #64748B; min-width: 120px; font-weight: 500; }
      .info-grid .value { color: #1E293B; font-weight: 600; }
      .info-grid .field { min-width: 0; }
      .info-grid .value { min-width: 0; white-space: normal; overflow-wrap: anywhere; word-wrap: break-word; }
      table { width: 100%; border-collapse: collapse; font-size: 12pt; margin-bottom: 20px; }
      th { background: #F8FAFC; padding: 8px 10px; text-align: left; font-weight: 700; color: #6B7280; text-transform: uppercase; letter-spacing: 0.3px; border-bottom: 2px solid #E5E7EB; font-size: 12pt; }
      td { padding: 7px 10px; border-bottom: 1px solid #E5E7EB; color: #1F2937; font-size: 12pt; }
      tr:nth-child(even) td { background: #F8FAFC; }
      .text-right { text-align: right; }
      .badge-print { display: inline-block; padding: 2px 8px; border-radius: 10px; font-size: 12pt; font-weight: 600; background: #D1FAE5; color: #065F46; }
      .deaths-grid { display: flex; gap: 16px; margin-bottom: 20px; }
      .death-stat { flex: 1; text-align: center; padding: 12px; background: #F8FAFC; border-radius: 8px; }
      .death-stat .num { font-size: 12pt; font-weight: 700; color: #16A34A; }
      .death-stat .lbl { font-size: 12pt; color: #6B7280; margin-top: 2px; }
      .dd-table { page-break-inside: avoid; margin-top: 8px; }
      .dd-table th { background: #16A34A !important; color: #FFFFFF !important; border-bottom: 2px solid #15803D !important; }
      .dd-table td { background: #FFFDF5 !important; border-bottom: 1px solid #E7E2C9 !important; }
      .dd-table tbody tr:nth-child(even) td { background: #FFFBEB !important; }
      .dd-table tbody tr.soa-dd-zero td { color: #9CA3AF !important; }
      .dd-table .soa-dd-count, .dd-table .soa-dd-amount { font-weight: 700 !important; }
      .dd-table .dd-total td { background: #FEF9C3 !important; color: #14532D !important; font-weight: 800 !important; border-top: 2px solid #D4A017 !important; }
      .print-footer { text-align: center; margin-top: 32px; padding-top: 16px; border-top: 1px solid #E5E7EB; }
      .print-footer p { font-size: 12pt; color: #9CA3AF; margin-bottom: 2px; }
      @media print { body { padding: 20px; } @page { size: A4 portrait; margin: 12.7mm; } }
    </style></head><body>
    <div class="print-header">
      <div class="print-header-inner">
        <img src="../../assets/logo.png" onerror="this.style.display='none'" alt="Logo">
        <div class="print-header-text">
          <h1>GOLDENHOPE</h1>
          <h2>Statement of Account</h2>
          <p>Damayan Association and Support Inc.</p>
        </div>
      </div>
    </div>
    <div class="section-title">Member Information</div>
    <div class="info-grid">
      <div class="field"><span class="label">Name</span><span class="value">${escapeHtml(member.full_name || '-')}</span></div>
      <div class="field"><span class="label">SC Number</span><span class="value">${escapeHtml(member.af_no || '-')}</span></div>
      <div class="field"><span class="label">Age</span><span class="value">${member.age || '-'}</span></div>
      <div class="field"><span class="label">Gender</span><span class="value">${escapeHtml(member.gender || '-')}</span></div>
      <div class="field"><span class="label">Address</span><span class="value">${escapeHtml(member.address || '-')}</span></div>
      <div class="field"><span class="label">Representative</span><span class="value">${escapeHtml(member.family_rep_name || '-')}</span></div>
      <div class="field"><span class="label">Contact Number</span><span class="value">${escapeHtml(member.contact_no || '-')}</span></div>
      <div class="field"><span class="label">Date Registered</span><span class="value">${member.registration_date ? formatDate(member.registration_date) : '-'}</span></div>
      <div class="field"><span class="label">MSC Balance</span><span class="value">${formatCurrency(parseFloat(member.computed_balance) || 0)}</span></div>
      <div class="field"><span class="label">Current Status</span><span class="value"><span class="badge-print">${escapeHtml(status)}</span></span></div>
    </div>

    <div class="section-title">Statement of Account</div>
    <table>
      <thead><tr>
        <th>XF No.</th><th>Effective Date</th><th>MF / MK</th><th>MSC Savings (2BRK)</th><th>HDA</th><th>Total</th><th>Status</th><th>Remarks</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>

    <div class="section-title">Number of Deaths <span style="font-weight:400;font-size:10px;color:#9CA3AF">(System-wide)</span></div>
    <div class="deaths-grid">
      <div class="death-stat"><div class="num">${deathStats?.Total || 0}</div><div class="lbl">Total Death Claims</div></div>
      <div class="death-stat"><div class="num">${deathStats?.CurrentYear || 0}</div><div class="lbl">Current Year</div></div>
      <div class="death-stat"><div class="num">${deathStats?.PreviousYear || 0}</div><div class="lbl">Previous Year</div></div>
    </div>

    <div class="section-title">Monthly Death Deduction Breakdown (${ddYear})</div>
    <table class="dd-table">
      <thead><tr><th>Month</th><th class="text-right">No. of Deaths</th><th class="text-right">Total Amount Deduction</th></tr></thead>
      <tbody>${ddTable.rows}</tbody>
      <tfoot><tr class="dd-total"><td>TOTAL</td><td class="text-right">${ddTable.totalDeaths}</td><td class="text-right">${formatCurrency(ddTable.totalAmount)}</td></tr></tfoot>
    </table>

    <div class="print-footer">
      <p>This Statement of Account is system-generated.</p>
      <p>No signature is required.</p>
      <p>Generated on: ${genDateTime}</p>
      <p>Printed by: ${escapeHtml(printedBy)}</p>
    </div>

    <script>window.onload = function() { window.print(); };<\/script>
    </body></html>`);
  printWin.document.close();
}

async function exportSOAPDF() {
  if (!currentSOAMember) return;

  showModal('Export PDF',
    `<p>Generating PDF for <strong>${escapeHtml(currentSOAMember.full_name)}</strong>...</p>
     <div class="spinner" style="margin:16px auto"></div>`,
    ''
  );

  const member = currentSOAMember;
  const deathStats = currentSOADeathStats;
  const user = getCurrentUser();
  const now = new Date();
  const genDateTime = formatDateTime(fmtLocalDate(now));
  const printedBy = user ? user.fullName || user.username : 'Unknown';
  const filename = `SOA_${String(member.af_no || '').replace(/[\\/:*?"<>|]/g, '')}_${member.full_name ? member.full_name.replace(/\s+/g, '').replace(/[\\/:*?"<>|]/g, '') : 'Unknown'}_${fmtLocalDate(now)}.pdf`;

try {
    const result = await window.api.getSOATransactions(member.Id, { page: 1, pageSize: 500 });

    let ddBreakdown = null;
    try {
      const ddResult = await window.api.getSOADeathDeductionMonthly(member.Id, soaDeathBreakdownState.year);
      if (ddResult && ddResult.success) ddBreakdown = ddResult;
    } catch (_) { /* ignore */ }
    const ddYear = ddBreakdown ? ddBreakdown.year : soaDeathBreakdownState.year;
    const ddTable = buildSOADeathBreakdownRows(ddBreakdown ? ddBreakdown.months : []);

    let rows = '';
    if (result.success && result.data && result.data.length > 0) {
      // Remittance rows
      const remittanceRows = result.data.map(t => `
        <tr>
          <td>${escapeHtml(t.xf_no || '')}</td>
          <td>${t.effective_date ? formatDate(t.effective_date) : '-'}</td>
          <td class="text-right">${formatCurrency(t.mf_mk)}</td>
          <td class="text-right">${formatCurrency(t.msc_savings)}</td>
          <td class="text-right">${formatCurrency(t.hda_amount)}</td>
          <td class="text-right"><strong>${formatCurrency(t.total)}</strong></td>
          <td><span class="badge-print">Active</span></td>
          <td>-</td>
        </tr>`).join('');

      // Death deduction rows
      const deathRows = (currentSOADeathDeductions || []).map(dd => {
        const deathDate = dd.DateOfDeath ? formatDate(new Date(dd.DateOfDeath)) : (dd.DeductedAt ? new Date(dd.DeductedAt).toISOString().split('T')[0] : '-');
        const cause = dd.CauseOfDeath || 'Death Benefit';
        return `
          <tr>
            <td></td>
            <td>${deathDate}</td>
            <td class="text-right">-</td>
            <td class="text-right">-</td>
            <td class="text-right">-</td>
            <td class="text-right"><strong>${formatCurrency(dd.Amount)}</strong></td>
            <td>Death Deduction</td>
            <td class="soa-remarks">${escapeHtml(cause)}</td>
          </tr>`;
      }).join('');

      rows = remittanceRows + deathRows;
    } else {
      rows = '<tr><td colspan="8" style="text-align:center;color:#94A3B8">No transactions</td></tr>';
    }

    const status = member.member_status || 'Active';

    const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${escapeHtml(filename)}</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: 'Times New Roman', Times, serif; font-size: 12pt; padding: 40px; color: #1F2937; }
  .header { margin-bottom: 32px; border-bottom: 2px solid #16A34A; padding-bottom: 20px; }
  .header-inner { display: flex; align-items: center; justify-content: center; gap: 16px; }
  .header img { width: 55px; height: 55px; }
  .header-text { text-align: left; }
  .header-text h1 { color: #16A34A; font-size: 12pt; font-weight: 700; letter-spacing: 1px; margin: 0; }
  .header-text h2 { color: #1F2937; font-size: 12pt; font-weight: 700; margin: 2px 0 0 0; }
  .header-text p { color: #6B7280; font-size: 12pt; margin: 2px 0 0 0; }
  .section-title { font-size: 12pt; font-weight: 700; color: #16A34A; margin-bottom: 16px; border-bottom: 1px solid #E5E7EB; padding-bottom: 8px; margin-top: 24px; }
  .info-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 32px; margin-bottom: 24px; font-size: 12pt; }
  .info-grid .field { display: flex; padding: 4px 0; border-bottom: 1px solid #F8FAFC; }
  .info-grid .label { color: #6B7280; min-width: 130px; font-weight: 500; }
  .info-grid .value { color: #1F2937; font-weight: 600; }
      .info-grid .field { min-width: 0; }
      .info-grid .value { min-width: 0; white-space: normal; overflow-wrap: anywhere; word-wrap: break-word; }
  table { width: 100%; border-collapse: collapse; font-size: 12pt; margin-bottom: 24px; }
  th { background: #F8FAFC; padding: 8px 10px; text-align: left; font-weight: 700; color: #6B7280; text-transform: uppercase; letter-spacing: 0.3px; border-bottom: 2px solid #E5E7EB; font-size: 12pt; }
  td { padding: 6px 10px; border-bottom: 1px solid #E5E7EB; color: #1F2937; font-size: 12pt; }
  tr:nth-child(even) td { background: #F8FAFC; }
  .text-right { text-align: right; }
  .badge-print { display: inline-block; padding: 2px 8px; border-radius: 10px; font-size: 12pt; font-weight: 600; background: #D1FAE5; color: #065F46; }
  .deaths { display: flex; gap: 20px; margin-bottom: 24px; }
  .death-stat { flex: 1; text-align: center; padding: 16px; background: #F8FAFC; border-radius: 8px; border: 1px solid #E5E7EB; }
  .death-stat .num { font-size: 12pt; font-weight: 700; color: #16A34A; }
  .death-stat .lbl { font-size: 12pt; color: #6B7280; margin-top: 4px; }
  .dd-table { page-break-inside: avoid; margin-top: 8px; }
  .dd-table th { background: #16A34A !important; color: #FFFFFF !important; border-bottom: 2px solid #15803D !important; }
  .dd-table td { background: #FFFDF5 !important; border-bottom: 1px solid #E7E2C9 !important; }
  .dd-table tbody tr:nth-child(even) td { background: #FFFBEB !important; }
  .dd-table tbody tr.soa-dd-zero td { color: #9CA3AF !important; }
  .dd-table .soa-dd-count, .dd-table .soa-dd-amount { font-weight: 700 !important; }
  .dd-table .dd-total td { background: #FEF9C3 !important; color: #14532D !important; font-weight: 800 !important; border-top: 2px solid #D4A017 !important; }
  .footer { text-align: center; margin-top: 40px; padding-top: 20px; border-top: 1px solid #E5E7EB; }
  .footer p { font-size: 12pt; color: #9CA3AF; margin-bottom: 2px; }
  @page { size: A4 portrait; margin: 12.7mm; }
</style></head><body>
<div class="header">
  <div class="header-inner">
    <img src="../../assets/logo.png" onerror="this.style.display='none'" alt="Logo">
    <div class="header-text">
      <h1>GOLDENHOPE</h1>
      <h2>Statement of Account</h2>
      <p>Damayan Association and Support Inc. | Generated: ${genDateTime}</p>
    </div>
  </div>
</div>
<div class="section-title">Member Information</div>
<div class="info-grid">
  <div class="field"><span class="label">Name</span><span class="value">${escapeHtml(member.full_name || '-')}</span></div>
  <div class="field"><span class="label">SC Number</span><span class="value">${escapeHtml(member.af_no || '-')}</span></div>
  <div class="field"><span class="label">Age / Gender</span><span class="value">${member.age || '-'} / ${escapeHtml(member.gender || '-')}</span></div>
  <div class="field"><span class="label">Address</span><span class="value">${escapeHtml(member.address || '-')}</span></div>
  <div class="field"><span class="label">Representative</span><span class="value">${escapeHtml(member.family_rep_name || '-')}</span></div>
  <div class="field"><span class="label">Contact Number</span><span class="value">${escapeHtml(member.contact_no || '-')}</span></div>
  <div class="field"><span class="label">Date Registered</span><span class="value">${member.registration_date ? formatDate(member.registration_date) : '-'}</span></div>
  <div class="field"><span class="label">MSC Balance</span><span class="value">${formatCurrency(parseFloat(member.computed_balance) || 0)}</span></div>
  <div class="field"><span class="label">Current Status</span><span class="value"><span class="badge-print">${escapeHtml(status)}</span></span></div>
</div>
<div class="section-title">Statement of Account</div>
    <table>
      <thead><tr><th>XF No.</th><th>Effective Date</th><th>MF / MK</th><th>MSC Savings (2BRK)</th><th>HDA</th><th>Total</th><th>Status</th><th>Remarks</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="8" style="text-align:center;color:#94A3B8">No transactions</td></tr>'}</tbody>
    </table>
    <div class="section-title">Number of Deaths <span style="font-weight:400;font-size:10px;color:#9CA3AF">(System-wide)</span></div>
    <div class="deaths">
      <div class="death-stat"><div class="num">${deathStats?.Total || 0}</div><div class="lbl">Total Death Claims</div></div>
      <div class="death-stat"><div class="num">${deathStats?.CurrentYear || 0}</div><div class="lbl">Current Year</div></div>
      <div class="death-stat"><div class="num">${deathStats?.PreviousYear || 0}</div><div class="lbl">Previous Year</div></div>
    </div>
    <div class="section-title">Monthly Death Deduction Breakdown (${ddYear})</div>
    <table class="dd-table">
      <thead><tr><th>Month</th><th class="text-right">No. of Deaths</th><th class="text-right">Total Amount Deduction</th></tr></thead>
      <tbody>${ddTable.rows}</tbody>
      <tfoot><tr class="dd-total"><td>TOTAL</td><td class="text-right">${ddTable.totalDeaths}</td><td class="text-right">${formatCurrency(ddTable.totalAmount)}</td></tr></tfoot>
    </table>
    <div class="footer">
      <p>This Statement of Account is system-generated.</p>
      <p>No signature is required.</p>
      <p>Generated on: ${genDateTime} | Printed by: ${escapeHtml(printedBy)}</p>
    </div>
</body></html>`;

    const pdfResult = await window.api.printToPDF(html, filename);
    closeModal();

    if (!pdfResult.success) {
      showToast('PDF Export Failed: ' + pdfResult.error, 'error');
      return;
    }

    const blob = new Blob([new Uint8Array(pdfResult.data)], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = pdfResult.filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showToast('PDF exported successfully: ' + pdfResult.filename);
  } catch (e) {
    closeModal();
    showToast('PDF Export Failed: ' + e.message, 'error');
  }
}