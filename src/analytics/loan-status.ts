// src/analytics/loan-status.ts
//
// Whether a free-text loan status says the loan has ended. One classifier for the warehouse writer
// (server/warehouse/debt-snapshot.ts, which holds the design note) and the LTV verdicts: a 'Refinanced'
// row read as live double-counts debt against its own replacement loan.

function normalizeLoanStatusText(status: string): string {
  return status.trim().toLowerCase().replace(/[-–—]/g, ' ').replace(/\s+/g, ' ');
}

const KNOWN_ACTIVE_PREFIXES = [
  'active', 'amortizing', 'interest only', 'io', 'balloon', 'closed end', 'construction', 'bridge', 'demand',
];

const KNOWN_TERMINAL_TOKENS = [
  'paid off', 'paidoff', 'paid in full', 'pif',
  'satisfied', 'released', 'refinanced', 'repaid',
  'defeased', 'extinguished', 'cancelled', 'canceled',
  'assumed', 'retired', 'inactive', 'discharged',
];
const KNOWN_TERMINAL_PATTERN = new RegExp(
  `\\b(${KNOWN_TERMINAL_TOKENS.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`,
);

/** Three buckets, never a binary guess: an unrecognized status stays active and is flagged. */
export function classifyLoanStatus(status: string): 'active' | 'terminal' | 'unrecognized' {
  const normalized = normalizeLoanStatusText(status);
  if (KNOWN_ACTIVE_PREFIXES.some((p) => normalized.startsWith(p))) return 'active';
  if (KNOWN_TERMINAL_PATTERN.test(normalized)) return 'terminal';
  return 'unrecognized';
}

const STATUS_LABELS: Array<[RegExp, string]> = [
  [/^(?:int(?:erest)? only|io\b)/, 'interest only'], [/^amortizing/, 'amortizing'], [/^balloon/, 'balloon'], [/^closed end/, 'closed end'],
  [/^construction/, 'construction'], [/^bridge/, 'bridge'], [/^demand/, 'demand'], [/^active/, 'active'],
];

/** The status in words from this list only. The workbook cell is typed text and can carry a note, so an outside
 *  surface gets this instead of the cell. */
export function loanStatusLabel(status: string | null): string | null {
  if (!status?.trim()) return null;
  const known = STATUS_LABELS.find(([re]) => re.test(normalizeLoanStatusText(status)));
  if (known) return known[1];
  return classifyLoanStatus(status) === 'terminal' ? 'ended (paid off, refinanced or similar)' : 'other; the Debt screen shows it as typed';
}

/** The loan obligation has ended, so it is not debt. */
export const isRetiredLoan = (l: { readonly status: string | null }): boolean =>
  l.status !== null && l.status !== undefined && classifyLoanStatus(l.status) === 'terminal';
