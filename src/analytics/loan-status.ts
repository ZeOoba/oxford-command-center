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
  [/\b(?:int(?:erest)? only|io)\b/, 'interest only'], [/\bamortizing\b/, 'amortizing'], [/\bballoon\b/, 'balloon'], [/\bclosed end\b/, 'closed end'],
  [/\bconstruction\b/, 'construction'], [/\bbridge\b/, 'bridge'], [/\bdemand\b/, 'demand'],
];
/** Words around a loan type that change nothing about it. Anything else in the cell is pointed to, never dropped. */
const PLAIN_WORDS = /\b(?:active|loan|note|mortgage|payment|payments|only|fixed|rate|term|current)\b|[^a-z0-9]+/g;
const STARTS_KNOWN = /^(?:int(?:erest)? only|io|amortizing|balloon|closed end|construction|bridge|demand|active)\b/;

/** The status in words from this list only. The workbook cell is typed text and can carry a note, so an outside
 *  surface gets this instead of the cell. A cell that also says the loan ended, or names two loan types, is not
 *  reduced to its first word. */
export function loanStatusLabel(status: string | null): string | null {
  if (!status?.trim()) return null;
  const text = normalizeLoanStatusText(status);
  if (classifyLoanStatus(status) === 'terminal') return 'ended (paid off, refinanced or similar)';
  if (!STARTS_KNOWN.test(text)) return 'other; the Debt screen shows it as typed';
  if (KNOWN_TERMINAL_PATTERN.test(text)) return 'unclear, may have ended; the Debt screen shows it as typed';
  const types = STATUS_LABELS.filter(([re]) => re.test(text)).map(([, label]) => label);
  // After "Active" a type can be negated or over ("Active - no balloon"), so it is not taken as the loan's type.
  if (text.startsWith('active')) return text.replace(PLAIN_WORDS, '') !== '' ? 'active; more is typed on the Debt screen' : 'active';
  if (types.length > 1) return 'more than one term typed; the Debt screen shows it as typed';
  // "Amortizing - in default" is not just "amortizing".
  const rest = STATUS_LABELS.reduce((t, [re]) => t.replace(new RegExp(re.source, 'g'), ' '), text).replace(PLAIN_WORDS, '');
  return rest === '' ? types[0]! : `${types[0]!}; more is typed on the Debt screen`;
}

/** The loan obligation has ended, so it is not debt. */
export const isRetiredLoan = (l: { readonly status: string | null }): boolean =>
  l.status !== null && l.status !== undefined && classifyLoanStatus(l.status) === 'terminal';
