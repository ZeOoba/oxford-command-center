// src/modules/data/edit-history-format.ts — how a saved value reads in the Edit history table.
import type { EditKind, EditValue } from '@/lib/edit-history';

const FIELD_LABELS: Record<string, string> = {
  d30: '1–30 days',
  d60: '31–60 days',
  d90: '61–90 days',
  d90plus: '90+ days',
  asOfDate: 'As of',
};

/** Rates their contract defines as fractions (0.03 = 3%). Any other number is shown as it was saved. */
const FRACTION_FIELDS: ReadonlySet<string> = new Set([
  'managementFeePct',
  'vacancyCreditLossPct',
  'renewalMarketGrowthPct',
  'indicativeCapRate',
  'officePct',
  'stabilizedYoc',
  'unleveredIrr10yr',
  'ust10yr',
  'vacantSfShareAtClose',
  'exitCapPct',
  'leveredIrr',
  'envRemediationPctOfPrice',
]);

/** Exact to the digits saved: rounding could show a real change as the same number twice. */
const digits = (v: number, min: number): string => v.toLocaleString('en-US', { minimumFractionDigits: min, maximumFractionDigits: 10 });

export function showValue(kind: EditKind, field: string, v: EditValue): string {
  if (v === null) return 'none';
  if (typeof v === 'number') {
    if (kind === 'marketRents') return `$${digits(v, 2)}/SF`;
    if (kind === 'noiBudgets' || (kind === 'tenantArrears' && field.startsWith('d'))) {
      return `${v < 0 ? '-' : ''}$${digits(Math.abs(v), Number.isInteger(v) ? 0 : 2)}`;
    }
    if (FRACTION_FIELDS.has(field)) return `${digits(Number((v * 100).toPrecision(12)), 0)}%`;
    return String(v); // no separators: it may be a year
  }
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  return field === 'asOfDate' ? v.slice(0, 10) : v;
}

/** managementFeePct reads "Management fee pct". */
export function fieldLabel(field: string): string {
  const words = field.replace(/([a-z\d])([A-Z])/g, (_m, a: string, b: string) => `${a} ${b.toLowerCase()}`);
  return FIELD_LABELS[field] ?? words.charAt(0).toUpperCase() + words.slice(1);
}
