// ===== ORGANIZATION IDENTITY =====
// Single source of truth for printed forms and reports. Previously the SEC
// registration number was hardcoded with several different (typo) values
// across templates; keep it here so every render uses the same number.
const ORG_SEC_REG_NO = '2025110227750-03';

// ===== TOAST NOTIFICATIONS =====
function showToast(message, type = 'success', duration = 4000) {
  const container = document.getElementById('toastContainer');
  if (!container) return;
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  const icons = { success: '&#10003;', error: '&#10007;', warning: '&#9888;', info: '&#8505;' };
  toast.innerHTML = `<span>${icons[type] || ''}</span> ${escapeHtml(String(message))}`;
  container.appendChild(toast);
  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateX(100%)';
    setTimeout(() => toast.remove(), 300);
  }, duration);
}

// ===== SAFE DOM WRITERS =====
// An async renderer may resume after the user has navigated away, at which
// point the target element no longer exists. Writing to it directly throws
// "Cannot set properties of null (setting 'innerHTML')" as an unhandled
// promise rejection. These helpers no-op when the element is gone.
function setInnerHTML(id, html) {
  const el = document.getElementById(id);
  if (el) el.innerHTML = html;
}

function setText(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

// ===== MODAL =====
function showModal(title, bodyHtml, footerHtml) {
  const titleEl = document.getElementById('modalTitle');
  const bodyEl = document.getElementById('modalBody');
  const footerEl = document.getElementById('modalFooter');
  if (titleEl) titleEl.textContent = title;
  if (bodyEl) bodyEl.innerHTML = bodyHtml;
  if (footerEl) footerEl.innerHTML = footerHtml;
  document.getElementById('modalOverlay')?.classList.add('show');
}

function closeModal() {
  document.getElementById('modalOverlay').classList.remove('show');
}

// Close modal on overlay click
document.addEventListener('DOMContentLoaded', () => {
  const overlay = document.getElementById('modalOverlay');
  if (overlay) {
    overlay.addEventListener('click', function(e) {
      if (e.target === this) closeModal();
    });
  }
});

// ===== LOADING =====
function showLoading() {
  document.getElementById('loadingOverlay')?.classList.remove('hidden');
}

function hideLoading() {
  document.getElementById('loadingOverlay')?.classList.add('hidden');
}

// ===== LOCAL DATE FORMATTING (timezone-safe) =====
// Using toISOString().slice(0,10) converts to UTC first. In the Philippine
// timezone (+08:00) local midnight becomes the *previous* day in UTC, so
// dates silently drift backwards between midnight and 08:00 PHT.
// These helpers format using LOCAL calendar components to avoid that bug.
function fmtLocalDate(d) {
  if (!d) d = new Date();
  if (typeof d === 'string') d = new Date(d);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function fmtLocalMonth(d) {
  if (!d) d = new Date();
  if (typeof d === 'string') d = new Date(d);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}

// ===== FORMAT HELPERS =====
function formatCurrency(amount) {
  return '₱' + parseFloat(amount || 0).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function formatDate(val) {
  if (!val) return '';
  const d = val instanceof Date ? val : new Date(val.split('T')[0].split(' ')[0]);
  if (isNaN(d.getTime())) return String(val);
  return d.toLocaleDateString('en-PH', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'Asia/Manila' });
}

function formatDateTime(dateStr) {
  if (!dateStr) return '';
  const d = dateStr instanceof Date ? dateStr : new Date(dateStr);
  if (isNaN(d.getTime())) return String(dateStr);
  return d.toLocaleDateString('en-PH', { year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Manila' });
}

function formatDateOnly(dateStr) {
  if (!dateStr) return '';
  const d = dateStr instanceof Date ? dateStr : new Date(dateStr);
  if (isNaN(d.getTime())) return String(dateStr);
  return d.toLocaleDateString('en-PH', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'Asia/Manila' });
}

function formatTimeOnly(dateStr) {
  if (!dateStr) return '';
  const d = dateStr instanceof Date ? dateStr : new Date(dateStr);
  if (isNaN(d.getTime())) return String(dateStr);
  return d.toLocaleTimeString('en-PH', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true, timeZone: 'Asia/Manila' });
}

function statusBadge(status) {
  const map = {
    'Active': 'badge-active',
    'Inactive': 'badge-inactive',
    'Deceased': 'badge-deceased',
    'Suspended': 'badge-pending',
    'Pending': 'badge-pending',
    'Locked': 'badge-locked'
  };
  return `<span class="badge ${map[status] || 'badge-active'}">${escapeHtml(status)}</span>`;
}

// Honorary members always display at least 1/10. The registration year is
// shown as year 1 even though only annual renewal payments advance the real
// counter; the stored honorary_years_completed value is left untouched.
function honoraryDisplayYears(years) {
  const n = parseInt(years, 10);
  if (!Number.isFinite(n)) return 1;
  return Math.min(10, Math.max(1, n));
}

// Single plain-text Membership value for report tables and exports. The
// classification is preserved; the existing Honorary X/10 progress is shown
// in the same cell. Regular members have no applicable 1/10 value.
// Progress is based on actual member records (honorary_years_completed,
// kept in sync with member_renewals transaction history). Minimum valid
// displayed progress is 1/10; 0/10 is never shown. Missing/inconsistent
// records are validated against renewal history when available.
function formatMembershipProgress(status, honoraryYears, renewalCount) {
  const classification = String(status || 'Regular').trim() || 'Regular';
  if (classification === 'Honorary') {
    const raw = honoraryYears;
    const hasRecord = raw !== null && raw !== undefined && raw !== '' && Number.isFinite(Number(raw));
    const hasRenewalCount = renewalCount !== null && renewalCount !== undefined && renewalCount !== '' && Number.isFinite(Number(renewalCount));
    const rc = hasRenewalCount ? Math.max(0, parseInt(renewalCount, 10)) : null;
    let years = null;

    if (hasRecord) {
      years = parseInt(raw, 10);
      if (!Number.isFinite(years)) years = null;
      if (years !== null && rc !== null && years < rc) {
        // Validate against actual transaction history: never under-report renewals.
        years = rc;
      }
      if (years !== null && years < 1) {
        // 0/inconsistent stored value: validate before applying baseline.
        // Registration baseline is 1/10 for a registered Honorary member record;
        // if renewal history exists, use it.
        years = (rc !== null && rc > 0) ? rc : 1;
      }
    } else if (rc !== null) {
      // No stored progress field, but we have transaction-history evidence.
      years = rc > 0 ? rc : null;
    }

    if (years === null || !Number.isFinite(years)) return `${classification} \u2013 N/A`;
    years = Math.min(10, Math.max(1, years));
    return `${classification} \u2013 ${years}/10`;
  }
  return `${classification} \u2013 N/A`;
}

function roleBadge(role) {
  const adminRoles = ['Admin', 'Branch Manager'];
  const staffRoles = ['Encoder', 'Branch Staff'];
  if (adminRoles.includes(role)) return `<span class="badge badge-admin">${escapeHtml(role)}</span>`;
  if (staffRoles.includes(role)) return `<span class="badge badge-encoder">${escapeHtml(role)}</span>`;
  return `<span class="badge badge-encoder">${escapeHtml(role)}</span>`;
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Serialize one value for a CSV export. Neutralizes spreadsheet formula
// injection by prefixing a single quote to values starting with =, +, -, @,
// tab or CR (which Excel would otherwise execute as a formula), then applies
// RFC 4180 quoting. Plain numeric values (including negatives) are left intact
// so legitimate numbers stay numeric. Always returns a string.
function csvCell(value) {
  if (value === null || value === undefined) return '';
  let s = String(value);
  const isNumber = /^-?\d+(\.\d+)?$/.test(s);
  if (!isNumber && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
  if (/[",\n\r]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
  return s;
}

// ===== GET CURRENT USER =====
function getCurrentUser() {
  const data = sessionStorage.getItem('currentUser');
  return data ? JSON.parse(data) : null;
}

// Cached system lock state (updated by app.js checkSystemLockStatus)
let _cachedLocked = false;
let _cachedSchedule = null; // { Status, LockStart, LockEnd, Reason, LockedBy }
function isSystemLocked() {
  return _cachedLocked;
}
function setSystemLocked(val, schedule) {
  _cachedLocked = !!val;
  if (schedule !== undefined) _cachedSchedule = schedule;
}
function getLockSchedule() {
  return _cachedSchedule;
}
