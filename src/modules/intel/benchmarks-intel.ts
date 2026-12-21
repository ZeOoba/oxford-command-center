// src/modules/intel/benchmarks-intel.ts
//
// Pure, deterministic helpers backing BenchmarksView — the period selector's options and
// the per-metric value formatter. No I/O, no React, no clock; inputs are never mutated.
//
// The cohort period comes from the module-level period control; the server ranks every row for
// that year, whether full-year or year-to-date, so cohortGrains / mixedGrainNote / grainTag say
// which is which. The metric selector offers only the 12 metric enum
// keys, so the route's `?period=&metric=` never 400s (pre-mortem #7). Each metric formats
// per its unit: dollar levels + $/SF as USD (cents on $/SF), ratios as percentages, null
// as an em-dash (never `.toFixed(null)` — pre-mortem #2).
import { fmtPct, fmtUsd } from '@analytics/index';
import type { NumericMetricKey, PeriodMetrics } from './analytics-hooks';
import { periodLabel } from './property-intel';

/** The 12 benchmarkable metric keys, in the order the engine's enum declares them. The
 *  selector offers exactly these (and only present full-year periods) so the route never
 *  400s on an out-of-enum metric. */
export const METRIC_KEYS: readonly NumericMetricKey[] = [
  'revenue',
  'opex',
  'noi',
  'oxfordNoi',
  'noiMargin',
  'expenseRatio',
  'revenuePerSf',
  'noiPerSf',
  'expensePerSf',
  'taxesPerSf',
  'insurancePerSf',
  'repairsPerSf',
] as const;

/** Friendly selector labels per metric key. */
export const METRIC_LABELS: Record<NumericMetricKey, string> = {
  revenue: 'Revenue',
  opex: 'Operating Expenses',
  noi: 'NOI',
  oxfordNoi: 'Oxford-Share NOI',
  noiMargin: 'NOI Margin',
  expenseRatio: 'Expense Ratio',
  revenuePerSf: 'Revenue / SF',
  noiPerSf: 'NOI / SF',
  expensePerSf: 'Expense / SF',
  taxesPerSf: 'Taxes / SF',
  insurancePerSf: 'Insurance / SF',
  repairsPerSf: 'Repairs / SF',
};

/** Ratio metrics render as percentages; the rest are dollars. */
const RATIO_METRICS: ReadonlySet<NumericMetricKey> = new Set(['noiMargin', 'expenseRatio']);

/** Per-SF metrics carry cents ($6.25); dollar levels are whole-dollar ($1,234,567). */
const PER_SF_METRICS: ReadonlySet<NumericMetricKey> = new Set([
  'revenuePerSf',
  'noiPerSf',
  'expensePerSf',
  'taxesPerSf',
  'insurancePerSf',
  'repairsPerSf',
]);

/** Distinct FULL-YEAR periods present in metrics, LATEST FIRST (so the default selection is
 *  the latest FY). YTD/partial rows are excluded — the benchmark cohort is full-year only. */
export function availableFyPeriods(metrics: PeriodMetrics[]): string[] {
  const set = new Set<string>();
  for (const m of metrics) {
    if (m.grainHint === 'year') set.add(m.period);
  }
  return [...set].sort((a, b) => b.localeCompare(a));
}

/** NOI-matrix column label from the grain behind each figure in it: 'FY2025', '2026 YTD', or
 *  '2026 (FY + YTD)' when properties differ. Any unknown grain gives the bare year, never 'FY'. */
export function matrixPeriodLabel(period: string, grains: ReadonlyArray<string | null>): string {
  const distinct = new Set(grains);
  if (distinct.size === 1) return periodLabel(period, grains[0] ?? null);
  const known = [...distinct].every((g) => g === 'year' || g === 'ytd');
  return known && distinct.size === 2 ? `${period} (FY + YTD)` : period;
}

/** Per-figure tag, shown where the figures in one column do not all share a grain. */
export function grainTag(grain: string | null): string {
  return grain === 'year' ? 'FY' : grain === 'ytd' ? 'YTD' : 'length unknown';
}

/** The grain behind each ranked figure, keyed by property. Read from the ranked rows themselves, so
 *  the tag and the figure come from one response, and an entity the server leaves out of the cohort
 *  (no rentable SF, no value for the metric) has no say. A response that predates per-row grains (an
 *  older server, or a mirror file baked by one) has no grainHint at all: only then is the grain looked
 *  up in the metrics rows. An explicit null is unknown. */
export function cohortGrains(
  rankings: ReadonlyArray<{ propertyId: string; grainHint?: string | null }>,
  metrics: PeriodMetrics[],
  period: string | null,
): Map<string, string | null> {
  return new Map(
    rankings.map((r) => [
      r.propertyId,
      r.grainHint !== undefined
        ? r.grainHint
        : (metrics.find((m) => m.propertyId === r.propertyId && m.period === period)?.grainHint ?? null),
    ]),
  );
}

/** Warning for a cohort whose figures are not known to cover the same length of time; null when every
 *  figure is a full year, every figure is year-to-date, or the cohort is empty. Two year-to-date
 *  figures can still differ in length: grainHint does not say how many months each covers. */
export function mixedGrainNote(grains: ReadonlyArray<string | null>): string | null {
  const distinct = new Set(grains);
  const unknown = [...distinct].some((g) => g !== 'year' && g !== 'ytd');
  if (distinct.has('year') && distinct.has('ytd')) {
    return unknown ? 'Mixes full and partial years, some of unknown length' : 'Mixes full and partial years';
  }
  if (!unknown) return null;
  return distinct.size > 1 ? 'Period length unknown for some properties' : 'Period length unknown';
}

/** The value formatter for a metric: ratios → fmtPct, $/SF → fmtUsd with cents, other dollar
 *  levels → whole-dollar fmtUsd. Null / non-finite → em-dash (never coerced). */
export function metricFormatter(metric: NumericMetricKey): (n: number | null) => string {
  if (RATIO_METRICS.has(metric)) return (n) => fmtPct(n);
  if (PER_SF_METRICS.has(metric)) return (n) => fmtUsd(n, true);
  return (n) => fmtUsd(n);
}

/** Cross-basis benchmark warning (G2). The engine flags a cohort that mixes accounting bases
 *  (cash / accrual / tax) — comparing NOI or cost ratios across bases is not like-for-like. Returns
 *  the warning text to surface (naming the bases when known) or null for a single-basis cohort.
 *  Null-safe over a missing summary or omitted fields. */
export function mixedBasisNote(
  summary: { mixedBasis?: boolean; bases?: string[] } | null | undefined,
): string | null {
  if (!summary || !summary.mixedBasis) return null;
  const bases = (summary.bases ?? []).filter((b) => typeof b === 'string' && b.length > 0);
  return bases.length
    ? `Mixed accounting basis (${bases.join(' + ')}) — not like-for-like`
    : 'Mixed accounting basis — not like-for-like';
}
