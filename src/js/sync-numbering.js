// Branch-aware numbering primitives for the GoldenHope sync migration.
//
// New formats:
//   AF:          GH-{BRANCH}-{00001}
//   Remittance:  REM-{BRANCH}-{YYYYMM}-{0001}
//
// Historical numbers are never rewritten. Parsers accept both the new formats
// and the legacy formats already present in the database.
//
// These helpers are wired into main.js. nextAfNo()/nextRemittanceNo() run
// inside the same transaction as the member/remittance insert so the counter
// and the business row commit together. allocateCounter() locks the counter
// row until the caller commits. The peek helpers preview the next number
// without consuming it; they are for the form only and are never authoritative.

const AF_COUNTER = 'AF';
const REMITTANCE_COUNTER = 'REMITTANCE';
const MAX_AF_SEQUENCE = 99999;
const MAX_REMITTANCE_SEQUENCE = 9999;

function normalizeBranchCode(value) {
  const code = String(value == null ? '' : value).trim().toUpperCase();
  if (!/^[A-Z0-9]{1,10}$/.test(code)) {
    throw new Error(`Invalid branch code: ${JSON.stringify(value)}. Use 1-10 letters or digits.`);
  }
  return code;
}

function assertSequence(sequence, maximum, label) {
  const value = Number(sequence);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${label} sequence must be a positive integer.`);
  }
  if (value > maximum) {
    throw new Error(`${label} sequence ${value} exceeds the ${maximum} limit.`);
  }
  return value;
}

function formatAfNo(branchCode, sequence) {
  const code = normalizeBranchCode(branchCode);
  const value = assertSequence(sequence, MAX_AF_SEQUENCE, 'AF');
  return `GH-${code}-${String(value).padStart(5, '0')}`;
}

function periodFromDate(date) {
  if (date instanceof Date) {
    if (Number.isNaN(date.getTime())) throw new Error('Invalid date.');
    return `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}`;
  }
  const raw = String(date == null ? '' : date).trim();
  let match = /^(\d{4})-(\d{2})(?:-\d{2})?$/.exec(raw);
  if (!match) match = /^(\d{4})(\d{2})$/.exec(raw);
  if (!match) throw new Error(`Invalid period/date: ${JSON.stringify(date)}. Use YYYY-MM or YYYY-MM-DD.`);
  const month = Number(match[2]);
  if (month < 1 || month > 12) throw new Error(`Invalid month in date: ${JSON.stringify(date)}.`);
  return `${match[1]}${match[2]}`;
}

function formatRemittanceNo(branchCode, date, sequence) {
  const code = normalizeBranchCode(branchCode);
  const period = periodFromDate(date);
  const value = assertSequence(sequence, MAX_REMITTANCE_SEQUENCE, 'Remittance');
  return `REM-${code}-${period}-${String(value).padStart(4, '0')}`;
}

function parseAfNo(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return null;
  const upper = raw.toUpperCase();
  let match = /^GH-([A-Z0-9]{1,10})-(\d{5,})$/.exec(upper);
  if (match) {
    return { format: 'branch', branchCode: match[1], sequence: Number(match[2]), raw };
  }
  match = /^GH-(\d+)$/.exec(upper);
  if (match) return { format: 'legacy-global', sequence: Number(match[1]), raw };
  match = /^(\d+)$/.exec(raw);
  if (match) return { format: 'legacy', sequence: Number(match[1]), raw };
  return null;
}

function parseRemittanceNo(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return null;
  const upper = raw.toUpperCase();
  let match = /^REM-([A-Z0-9]{1,10})-(\d{6})-(\d{4,})$/.exec(upper);
  if (match) {
    return { format: 'branch', branchCode: match[1], period: match[2], sequence: Number(match[3]), raw };
  }
  match = /^REM-(\d{6})-(\d{4,})$/.exec(upper);
  if (match) return { format: 'legacy-monthly', period: match[1], sequence: Number(match[2]), raw };
  match = /^REM-(\d+)$/.exec(upper);
  if (match) return { format: 'legacy', sequence: Number(match[1]), raw };
  return null;
}

async function getBranchCode(conn, branchId) {
  const id = Number(branchId);
  if (!Number.isInteger(id) || id < 1) throw new Error('A valid branch id is required.');
  const [rows] = await conn.execute('SELECT "Code" FROM branches WHERE "Id" = ?', [id]);
  if (rows.length === 0) throw new Error(`Branch ${id} was not found.`);
  return normalizeBranchCode(rows[0].Code);
}

async function getMaxAfSequence(conn, branchCode) {
  const code = normalizeBranchCode(branchCode);
  const [rows] = await conn.execute(
    `SELECT COALESCE(MAX(CAST(SPLIT_PART(af_no, '-', 3) AS INTEGER)), 0) AS max_seq
     FROM members
     WHERE af_no ~ ('^GH-' || ? || '-[0-9]+$')`,
    [code]
  );
  return Number(rows[0].max_seq || 0);
}

async function getMaxRemittanceSequence(conn, branchCode, period) {
  const code = normalizeBranchCode(branchCode);
  const periodValue = periodFromDate(period);
  const [rows] = await conn.execute(
    `SELECT COALESCE(MAX(CAST(SPLIT_PART("RemittanceNo", '-', 4) AS INTEGER)), 0) AS max_seq
     FROM remittances
     WHERE "RemittanceNo" ~ ('^REM-' || ? || '-' || ? || '-[0-9]+$')`,
    [code, periodValue]
  );
  return Number(rows[0].max_seq || 0);
}

// Allocate the next counter value. Caller must already be in a transaction.
// The UPDATE locks the counter row, so concurrent callers serialize and the
// following SELECT always reads this transaction's value.
async function allocateCounter(conn, options) {
  const branchId = Number(options.branchId);
  if (!Number.isInteger(branchId) || branchId < 1) throw new Error('A valid branch id is required.');
  const counterName = String(options.counterName == null ? '' : options.counterName).trim().toUpperCase();
  if (!/^[A-Z0-9_]{1,30}$/.test(counterName)) {
    throw new Error(`Invalid counter name: ${JSON.stringify(options.counterName)}.`);
  }
  const period = String(options.period == null ? '' : options.period);
  if (period.length > 10) throw new Error('Counter period is too long.');
  const startAt = Number(options.startAt == null ? 1 : options.startAt);
  const minimum = Number(options.minimum == null ? 0 : options.minimum);
  if (!Number.isInteger(startAt) || startAt < 1) throw new Error('Counter startAt must be a positive integer.');
  if (!Number.isInteger(minimum) || minimum < 0) throw new Error('Counter minimum must be zero or greater.');

  await conn.execute(
    `INSERT INTO sync_counters (branch_id, counter_name, period, next_value)
     VALUES (?,?,?,?)
     ON CONFLICT (branch_id, counter_name, period) DO NOTHING`,
    [branchId, counterName, period, startAt]
  );
  await conn.execute(
    `UPDATE sync_counters
     SET next_value = GREATEST(next_value, ?) + 1,
         updated_at = CURRENT_TIMESTAMP
     WHERE branch_id = ? AND counter_name = ? AND period = ?`,
    [minimum + 1, branchId, counterName, period]
  );
  const [rows] = await conn.execute(
    `SELECT next_value - 1 AS value
     FROM sync_counters
     WHERE branch_id = ? AND counter_name = ? AND period = ?`,
    [branchId, counterName, period]
  );
  return Number(rows[0].value);
}

async function nextAfNo(conn, branchId) {
  const code = await getBranchCode(conn, branchId);
  const maximum = await getMaxAfSequence(conn, code);
  const sequence = await allocateCounter(conn, {
    branchId,
    counterName: AF_COUNTER,
    period: '',
    startAt: 1,
    minimum: maximum,
  });
  return formatAfNo(code, sequence);
}

// Decide the AF number for a new member. A manually entered legacy number is
// preserved; empty values and anything already in branch format are allocated
// from the local counter, so an edited preview can never pin a stale number.
async function allocateNewMemberAfNo(conn, branchId, requestedAfNo) {
  const raw = String(requestedAfNo == null ? '' : requestedAfNo).trim();
  const parsed = parseAfNo(raw);
  if (raw && (!parsed || parsed.format !== 'branch')) return raw;
  return nextAfNo(conn, branchId);
}

async function nextRemittanceNo(conn, branchId, date) {
  const code = await getBranchCode(conn, branchId);
  const period = periodFromDate(date);
  const maximum = await getMaxRemittanceSequence(conn, code, period);
  const sequence = await allocateCounter(conn, {
    branchId,
    counterName: REMITTANCE_COUNTER,
    period,
    startAt: 1,
    minimum: maximum,
  });
  return formatRemittanceNo(code, date, sequence);
}

// Preview the number the next allocation would return, without writing. The
// form uses this; the insert always re-allocates inside its own transaction so
// two encoders can never store the same number.
async function peekCounter(conn, branchId, counterName, period) {
  const [rows] = await conn.execute(
    `SELECT next_value FROM sync_counters
      WHERE branch_id = ? AND counter_name = ? AND period = ?`,
    [branchId, counterName, period]
  );
  return rows.length > 0 ? Number(rows[0].next_value) : null;
}

async function peekAfNo(conn, branchId) {
  const code = await getBranchCode(conn, branchId);
  const maximum = await getMaxAfSequence(conn, code);
  const next = await peekCounter(conn, branchId, AF_COUNTER, '');
  return formatAfNo(code, Math.max(maximum + 1, next == null ? 1 : next));
}

async function peekRemittanceNo(conn, branchId, date) {
  const code = await getBranchCode(conn, branchId);
  const period = periodFromDate(date);
  const maximum = await getMaxRemittanceSequence(conn, code, period);
  const next = await peekCounter(conn, branchId, REMITTANCE_COUNTER, period);
  return formatRemittanceNo(code, date, Math.max(maximum + 1, next == null ? 1 : next));
}

module.exports = {
  AF_COUNTER,
  REMITTANCE_COUNTER,
  MAX_AF_SEQUENCE,
  MAX_REMITTANCE_SEQUENCE,
  normalizeBranchCode,
  formatAfNo,
  formatRemittanceNo,
  periodFromDate,
  parseAfNo,
  parseRemittanceNo,
  getBranchCode,
  getMaxAfSequence,
  getMaxRemittanceSequence,
  allocateCounter,
  allocateNewMemberAfNo,
  nextAfNo,
  nextRemittanceNo,
  peekAfNo,
  peekRemittanceNo,
};
