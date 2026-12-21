// src/modules/intel/period-intel.ts
//
// Pure, deterministic helpers backing the module-level time control (PFI Phase B.3 item 3).
// The control governs which period's LEVELS/benchmarks the intelligence tabs display; scores,
// attention, capital actions and the verdict stay on the latest FULL YEAR regardless. The
// option list offers full years (latest first) then any other period; a selection holding any
// YTD figure raises the persistent "YTD (partial)" banner so the cross-grain caveat is ambient.
// No I/O, no React, no clock; inputs are never mutated.
import type { PeriodMetrics } from './analytics-hooks';
import { matrixPeriodLabel } from './benchmarks-intel';

export interface PeriodOption {
  /** The raw period string ('YYYY'). */
  period: string;
  /** 'year' | 'ytd' when every property's row agrees; null when they differ or it is unknown. */
  grainHint: string | null;
  /** True when any property's figure is year-to-date — drives the banner. */
  isYtd: boolean;
  /** Display label: 'FY2025', '2026 YTD', '2026 (FY + YTD)' when properties differ, or the bare
   *  period when any grain is unknown (never 'FY'). */
  label: string;
}

/** Distinct periods present in metrics as selectable options: full years latest-first, then every
 *  other period latest-first. The grain comes from ALL of a period's rows, so row order never
 *  matters: one year can be full for some properties and year-to-date for others. Empty-safe. */
export function availablePeriods(metrics: PeriodMetrics[]): PeriodOption[] {
  const grainsByPeriod = new Map<string, Set<string | null>>();
  for (const m of metrics) {
    grainsByPeriod.set(m.period, (grainsByPeriod.get(m.period) ?? new Set<string | null>()).add(m.grainHint));
  }
  const options: PeriodOption[] = [...grainsByPeriod].map(([period, set]) => {
    const grains = [...set];
    return {
      period,
      grainHint: grains.length === 1 ? (grains[0] ?? null) : null,
      isYtd: set.has('ytd'),
      label: matrixPeriodLabel(period, grains),
    };
  });
  return options.sort(
    (a, b) => Number(isFullYearOption(b)) - Number(isFullYearOption(a)) || b.period.localeCompare(a.period),
  );
}

/** True only when every property with a row for the period has a full year there. */
function isFullYearOption(o: PeriodOption): boolean {
  return o.grainHint === 'year';
}

/** The default selection: the latest year that is full for every property with a row, else the latest
 *  available period, else null. */
export function defaultPeriod(options: PeriodOption[]): string | null {
  return (options.find(isFullYearOption) ?? options[0])?.period ?? null;
}

/** Whether any figure in the given period is year-to-date (drives the banner). False for unknown/null. */
export function isYtdPeriod(options: PeriodOption[], period: string | null): boolean {
  if (period === null) return false;
  return options.find((o) => o.period === period)?.isYtd ?? false;
}
