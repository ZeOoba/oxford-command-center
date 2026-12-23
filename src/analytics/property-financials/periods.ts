// src/analytics/property-financials/periods.ts
//
// Period definitions and the two rules every consumer of the Property Financials dataset must obey
// (data-dictionary.md "Periods" / "Known gaps"; plan pre-mortem #3):
//   1. A partial period (n_months below the period length) is DISPLAYED but never produces a YoY
//      and is never annualized.
//   2. A zero / negative / missing base never produces a percent.
// Both refusals come back as a MetricResult carrying a reason string for the tooltip, so the UI
// renders "n/m" with a why instead of a blank.
//
// Pure TypeScript: no React, no fs, no dataset import.
import type { PfComparisonId, StandardPeriodId } from '@contracts/property-financials';

export type PeriodFamily = 'FY' | 'TTM' | 'YTD' | 'ANNUAL_PARTIAL';

/**
 * The month list behind each standard period: the dataset's own `meta.periods`, which build-dataset
 * derives from `as_of`. The year-to-date length (9 months at a Sep-30 as-of, 11 at Nov-30) and the
 * YTD / TTM labels come from here and nowhere else. With a length hard-coded in this file, a later as-of
 * date would pass a property holding 9 of 11 months as complete and print "Jan-Sep" over Jan-Nov.
 */
export type PeriodWindows = Readonly<Record<StandardPeriodId, { readonly months: readonly string[] }>>;

/** Month count of a complete period where the family fixes it. YTD has none: it depends on the as-of date. */
const FAMILY_MONTHS: Readonly<Record<PeriodFamily, number | null>> = {
  FY: 12,
  TTM: 12,
  YTD: null,
  // Calendar 2026 through the last QuickBooks statement date: partial by construction.
  ANNUAL_PARTIAL: 12,
};

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

/** The three comparisons the dataset carries for monthly entities. */
export const COMPARISONS: Readonly<Record<PfComparisonId, { current: StandardPeriodId; prior: StandardPeriodId }>> = {
  FY2025_vs_FY2024: { current: 'FY2025', prior: 'FY2024' },
  TTM26_vs_TTM25: { current: 'TTM26', prior: 'TTM25' },
  YTD26_vs_YTD25: { current: 'YTD26', prior: 'YTD25' },
};

/** Family of an arbitrary period id, by prefix convention; null when unrecognised. */
export function periodFamily(id: string): PeriodFamily | null {
  if (/^FY\d{4}$/.test(id)) return 'FY';
  if (/^TTM\d{2}$/.test(id)) return 'TTM';
  if (/^YTD\d{2}_partial/.test(id)) return 'ANNUAL_PARTIAL';
  if (/^YTD\d{2}$/.test(id)) return 'YTD';
  return null;
}

function windowMonths(id: string, windows: PeriodWindows): readonly string[] | null {
  const months = (windows as Readonly<Record<string, { readonly months: readonly string[] } | undefined>>)[id]?.months;
  return months && months.length > 0 ? months : null;
}

/** Months in a complete period, or null when unknown (unrecognised id, or a YTD id the dataset does not carry). */
export function expectedMonths(id: string, windows: PeriodWindows): number | null {
  const fam = periodFamily(id);
  if (fam === null) return null;
  return FAMILY_MONTHS[fam] ?? windowMonths(id, windows)?.length ?? null;
}

/** `2026-09` -> { mon: 'Sep', yy: '26' }; null when it is not a month. */
function monthParts(ym: string | undefined): { mon: string; yy: string } | null {
  const m = /^\d{2}(\d{2})-(\d{2})$/.exec(ym ?? '');
  const mon = m ? MONTH_ABBR[Number(m[2]) - 1] : undefined;
  return m && mon ? { mon, yy: m[1]! } : null;
}

/** Column label as the reference artifact prints it: 'FY25', 'Jan-Sep 26', 'TTM Sep-26', '2026 YTD to 6/12'. */
export function periodLabel(id: string, windows: PeriodWindows): string {
  const fam = periodFamily(id);
  if (fam === 'FY') return `FY${id.slice(4)}`;
  if (fam === 'ANNUAL_PARTIAL') {
    const m = /_thru_(\d{4})-(\d{2})-(\d{2})$/.exec(id);
    return m ? `${m[1]} YTD to ${Number(m[2])}/${Number(m[3])}` : id;
  }
  const months = fam === null ? null : windowMonths(id, windows);
  const first = monthParts(months?.[0]);
  const last = monthParts(months?.[months.length - 1]);
  if (!first || !last) return id;
  if (fam === 'TTM') return `TTM ${last.mon}-${last.yy}`;
  return `${first.mon === last.mon ? last.mon : `${first.mon}-${last.mon}`} ${last.yy}`;
}

/** True when the window has fewer months of data than the period length (unknown length = partial). */
export function isPartialPeriod(id: string, nMonths: number, windows: PeriodWindows): boolean {
  const expected = expectedMonths(id, windows);
  if (expected === null) return true;
  return nMonths < expected - 1e-9;
}

/** Tooltip text for a partial period, or null when the period is complete. */
export function partialReason(id: string, nMonths: number, windows: PeriodWindows): string | null {
  if (!isPartialPeriod(id, nMonths, windows)) return null;
  const expected = expectedMonths(id, windows);
  return expected === null
    ? `unrecognised period ${id}`
    : `partial period: ${formatMonths(nMonths)} of ${expected} months`;
}

function formatMonths(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

/** A computed figure, or a refusal with the reason the UI shows on hover. */
export type MetricResult = { readonly value: number; readonly reason: null } | { readonly value: null; readonly reason: string };

export function ok(value: number): MetricResult {
  return { value, reason: null };
}

export function notMeaningful(reason: string): MetricResult {
  return { value: null, reason };
}
