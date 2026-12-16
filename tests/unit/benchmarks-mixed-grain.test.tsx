// A year can be full for one property and year-to-date for another: both rows carry the plain year and
// only grainHint tells them apart. The server ranks them together (its cohort is not changed here), so
// the rankings table, its bars and the summary strip must say so. The cohort comes from the real engine
// functions, so a row the server leaves out cannot colour the disclosure.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { benchmarkMetric, rankProperties } from '../../server/warehouse/benchmarks';
import type { NumericMetricKey, PeriodMetrics } from '../../src/modules/intel/analytics-hooks';

/** `server` is what the benchmarks response was built from, when it differs from the cached metrics rows. */
const state = { metrics: [] as PeriodMetrics[], server: null as PeriodMetrics[] | null, oldServer: false };
vi.mock('../../src/modules/intel/analytics-hooks', () => ({
  useMetrics: () => ({ data: state.metrics, isLoading: false, error: null }),
  useBenchmarks: (period: string, metric: NumericMetricKey) => ({
    data: {
      byMetric: benchmarkMetric(state.server ?? state.metrics, period, metric),
      // An older server (or a mirror file baked by one) sends ranked rows with no grainHint at all.
      rankings: rankProperties(state.server ?? state.metrics, period, metric).map(({ grainHint, ...r }) => (state.oldServer ? r : { ...r, grainHint })),
    },
    isLoading: false,
  }),
}));
vi.mock('../../src/modules/intel/hooks', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  // No NOI matrix: every tag found below belongs to the strip or the rankings.
  useNoiMatrix: () => ({ data: [], isLoading: false, error: null }),
}));

import { BenchmarksView } from '../../src/modules/intel/BenchmarksView';

const row = (propertyId: string, propertyName: string, period: string, grainHint: string | null, noiPerSf: number, over: Partial<PeriodMetrics> = {}) =>
  ({ propertyId, propertyName, period, grainHint, basis: 'cash', rentableSf: 10_000, noi: noiPerSf * 10_000, noiPerSf, noiMargin: 0.5, ...over }) as PeriodMetrics;

const ALPHA = row('a', 'Alpha Industrial', '2026', 'year', 6);
const BRAVO = row('b', 'Bravo Flex', '2026', 'ytd', 3);
const CHARLIE = row('c', 'Charlie Park', '2026', 'year', 5);
const SOLAR_YTD = row('s', 'Solar Royalty', '2026', 'ytd', 0, { rentableSf: null, noiPerSf: null, noi: 9_000 });
/** Full-year history: keeps the tab populated, and must never lend its grain to the 2026 rows. */
const HISTORY = [row('a', 'Alpha Industrial', '2025', 'year', 6), row('b', 'Bravo Flex', '2025', 'year', 6), row('c', 'Charlie Park', '2025', 'year', 5)];

/** Renders with the metrics rows in the given order, then reversed. */
function inBothOrders(rows: PeriodMetrics[], check: () => void, periodLabel = '2026 (FY + YTD)', period = '2026') {
  for (const metrics of [rows, [...rows].reverse()]) {
    state.metrics = metrics;
    render(<BenchmarksView onOpenProperty={() => {}} period={period} periodLabel={periodLabel} />);
    check();
    cleanup();
  }
}
const valueCell = (name: string) =>
  within(within(screen.getByRole('table')).getByText(name).closest('tr')!).getAllByRole('cell')[2]!.textContent;
const bar = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name}`) }).textContent;
const strip = () => screen.getByRole('heading', { name: / · /, level: 3 }).parentElement!.textContent;

beforeEach(() => { state.metrics = []; state.server = null; state.oldServer = false; });
afterEach(cleanup);

describe('Benchmarks — a year that is full for some properties and year-to-date for others', () => {
  it('tags each ranking row and bar with its own period length, whatever the row order', () => {
    inBothOrders([...HISTORY, ALPHA, BRAVO, CHARLIE], () => {
      expect(valueCell('Alpha Industrial')).toBe('$6.00FY');
      expect(valueCell('Bravo Flex')).toBe('$3.00YTD');
      expect(valueCell('Charlie Park')).toBe('$5.00FY');
      expect(bar('Bravo Flex')).toBe('Bravo Flex$3.00 YTD');
      expect(bar('Alpha Industrial')).toBe('Alpha Industrial$6.00 FY');
    });
  });

  it('says in the summary strip that the cohort mixes full and partial years', () => {
    inBothOrders([...HISTORY, ALPHA, BRAVO, CHARLIE], () => {
      expect(strip()).toContain('2026 (FY + YTD)');
      expect(strip()).toContain('Mixes full and partial years');
      expect(strip()).not.toContain('portfolio cohort');
    });
  });

  it('keeps the accounting-basis warning beside the period-length one', () => {
    inBothOrders([...HISTORY, ALPHA, { ...BRAVO, basis: 'accrual' }], () => {
      expect(strip()).toContain('Mixed accounting basis (accrual + cash)');
      expect(strip()).toContain('Mixes full and partial years');
    });
  });

  it('still tags rows after switching to a dollar metric', () => {
    inBothOrders([...HISTORY, ALPHA, BRAVO], () => {
      fireEvent.change(screen.getByRole('combobox'), { target: { value: 'noi' } });
      expect(valueCell('Alpha Industrial')).toBe('$60,000FY');
      expect(valueCell('Bravo Flex')).toBe('$30,000YTD');
    });
  });

  it('ignores the grain of an entity the server leaves out of the cohort', () => {
    inBothOrders([...HISTORY, ALPHA, CHARLIE, SOLAR_YTD], () => {
      fireEvent.change(screen.getByRole('combobox'), { target: { value: 'noi' } });
      expect(within(screen.getByRole('table')).queryByText('Solar Royalty')).toBeNull();
      expect(valueCell('Alpha Industrial')).toBe('$60,000');
      expect(strip()).toContain('portfolio cohort');
      expect(strip()).not.toContain('Mixes');
      // The module's label covers every property; this strip's figures are all full-year.
      expect(strip()).toContain('FY2026');
      expect(strip()).not.toContain('FY + YTD');
    });
  });

  it('ignores the grain of a property with no value for the chosen metric', () => {
    inBothOrders([...HISTORY, ALPHA, CHARLIE, { ...BRAVO, noiPerSf: null }], () => {
      expect(valueCell('Alpha Industrial')).toBe('$6.00');
      expect(strip()).not.toContain('Mixes');
    });
  });

  it('never calls a figure of unknown length a full year', () => {
    inBothOrders([...HISTORY, ALPHA, { ...BRAVO, grainHint: null }], () => {
      expect(valueCell('Alpha Industrial')).toBe('$6.00FY');
      expect(valueCell('Bravo Flex')).toBe('$3.00length unknown');
      expect(strip()).toContain('Period length unknown for some properties');
      expect(strip()).not.toContain('portfolio cohort');
    }, '2026');
  });

  it('takes each tag from the ranked row itself, not from separately cached metrics rows', () => {
    // An import landed outside the app: the rankings are fresh (Bravo is now a full year, the cohort
    // is uniform) while the cached metrics rows still say year-to-date.
    state.server = [...HISTORY, ALPHA, { ...BRAVO, grainHint: 'year' }, CHARLIE];
    inBothOrders([...HISTORY, ALPHA, BRAVO, CHARLIE], () => {
      expect(valueCell('Bravo Flex')).toBe('$3.00');
      expect(strip()).toContain('FY2026');
      expect(strip()).toContain('portfolio cohort');
    });
    state.server = [...HISTORY, ALPHA, BRAVO, CHARLIE];
    inBothOrders([...HISTORY, ALPHA, { ...BRAVO, grainHint: 'year' }, CHARLIE], () => {
      expect(valueCell('Bravo Flex')).toBe('$3.00YTD');
      expect(strip()).toContain('Mixes full and partial years');
    });
  });

  it('falls back to the metrics rows when the response predates per-row grains', () => {
    state.oldServer = true;
    inBothOrders(HISTORY, () => {
      expect(strip()).toContain('FY2025');
      expect(strip()).toContain('portfolio cohort');
      expect(strip()).not.toContain('unknown');
    }, 'FY2025', '2025');
    inBothOrders([...HISTORY, ALPHA, BRAVO, CHARLIE], () => {
      expect(valueCell('Bravo Flex')).toBe('$3.00YTD');
      expect(strip()).toContain('Mixes full and partial years');
    });
  });

  it('warns when no figure in the cohort has a known length', () => {
    inBothOrders([...HISTORY, { ...ALPHA, grainHint: null }, { ...BRAVO, grainHint: null }], () => {
      expect(valueCell('Alpha Industrial')).toBe('$6.00');
      expect(strip()).toContain('Period length unknown');
      expect(strip()).not.toContain('portfolio cohort');
      expect(strip()).not.toContain('FY');
    }, '2026');
  });

  it('names the unknown lengths in a cohort that also mixes full and partial years', () => {
    inBothOrders([...HISTORY, ALPHA, BRAVO, { ...CHARLIE, grainHint: null }], () => {
      expect(valueCell('Charlie Park')).toBe('$5.00length unknown');
      expect(strip()).toContain('Mixes full and partial years, some of unknown length');
    }, '2026');
  });

  it('adds no tags or warning when every property has the same period length', () => {
    inBothOrders(HISTORY, () => {
      expect(valueCell('Alpha Industrial')).toBe('$6.00');
      expect(bar('Alpha Industrial')).toBe('Alpha Industrial$6.00');
      expect(strip()).toContain('FY2025');
      expect(strip()).toContain('portfolio cohort');
    }, 'FY2025', '2025');
    inBothOrders([...HISTORY, BRAVO, { ...ALPHA, grainHint: 'ytd' }], () => {
      expect(valueCell('Bravo Flex')).toBe('$3.00');
      expect(strip()).toContain('2026 YTD');
      expect(strip()).toContain('portfolio cohort');
    }, '2026 YTD');
  });

  it('keeps the module period label when the cohort is empty', () => {
    inBothOrders([...HISTORY, { ...ALPHA, noiPerSf: null }, { ...BRAVO, noiPerSf: null }], () => {
      expect(strip()).toContain('2026 (FY + YTD)');
      expect(strip()).not.toContain('Mixes');
    });
  });
});
