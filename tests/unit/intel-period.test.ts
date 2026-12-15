// tests/unit/intel-period.test.ts
//
// Pure helpers backing the module-level time control (PFI Phase B.3 item 3). The control
// governs which period's LEVELS/benchmarks display; scores stay on the latest full year.
// availablePeriods offers full years (latest first) then every other period, with FY{p} /
// {p} YTD / {p} (FY + YTD) labels; defaultPeriod selects the latest year full for every property; isYtdPeriod drives the
// persistent "YTD (partial)" banner. Deterministic, null/empty-safe.
import { describe, expect, it } from 'vitest';
import { availablePeriods, defaultPeriod, isYtdPeriod } from '../../src/modules/intel/period-intel';
import type { PeriodMetrics } from '../../src/modules/intel/analytics-hooks';

const pm = (propertyId: string, period: string, grainHint: string | null): PeriodMetrics => ({
  propertyId,
  propertyName: propertyId,
  period,
  grainHint,
  basis: 'cash',
  rentableSf: 10000,
  ownershipPct: 1,
  revenue: 100,
  opex: 40,
  noi: 60,
  noiMargin: 0.6,
  expenseRatio: 0.4,
  capex: 0,
  ti: 0,
  leasing: 0,
  categories: {},
  revenueCategories: {},
  revenuePerSf: 0.01,
  noiPerSf: 0.006,
  expensePerSf: 0.004,
  taxesPerSf: 0.001,
  insurancePerSf: 0.0005,
  repairsPerSf: 0.0008,
  oxfordNoi: 60,
});

describe('availablePeriods', () => {
  it('returns distinct periods, full years (latest first) then YTD last, with FY/YTD labels', () => {
    const opts = availablePeriods([
      pm('a', '2024', 'year'),
      pm('b', '2024', 'year'), // duplicate period collapses
      pm('a', '2026', 'ytd'),
      pm('a', '2023', 'year'),
      pm('a', '2025', 'year'),
    ]);
    expect(opts).toEqual([
      { period: '2025', grainHint: 'year', isYtd: false, label: 'FY2025' },
      { period: '2024', grainHint: 'year', isYtd: false, label: 'FY2024' },
      { period: '2023', grainHint: 'year', isYtd: false, label: 'FY2023' },
      { period: '2026', grainHint: 'ytd', isYtd: true, label: '2026 YTD' },
    ]);
  });

  it('is empty-safe', () => {
    expect(availablePeriods([])).toEqual([]);
  });
});

// Live data stores both grains under the plain year, so one year can be full for some properties and
// year-to-date for others. Nothing here may depend on which row comes first.
describe('a year whose properties do not share a grain', () => {
  const FULL = [pm('a', '2024', 'year'), pm('b', '2024', 'year'), pm('a', '2025', 'year'), pm('b', '2025', 'year')];
  const bothOrders = (rows: PeriodMetrics[]) => [rows, [...rows].reverse()].map(availablePeriods);

  it('labels a full + year-to-date year as both, partial, and never the default', () => {
    for (const opts of bothOrders([...FULL, pm('a', '2026', 'year'), pm('b', '2026', 'ytd')])) {
      expect(opts.map((o) => o.label)).toEqual(['FY2025', 'FY2024', '2026 (FY + YTD)']);
      expect(isYtdPeriod(opts, '2026')).toBe(true);
      expect(defaultPeriod(opts)).toBe('2025');
    }
  });

  it.each([
    ['full + unknown', ['year', null], false],
    ['year-to-date + unknown', ['ytd', null], true],
    ['full + year-to-date + unknown', ['year', 'ytd', null], true],
    ['unknown only', [null, null], false],
    ['unrecognized only', ['month', 'month'], false],
  ])('%s: shows the bare year, never FY, and is never the default', (_name, grains, partial) => {
    for (const opts of bothOrders([...FULL, ...grains.map((g, i) => pm(`p${i}`, '2026', g))])) {
      expect(opts.map((o) => o.label)).toEqual(['FY2025', 'FY2024', '2026']);
      expect(isYtdPeriod(opts, '2026')).toBe(partial);
      expect(defaultPeriod(opts)).toBe('2025');
    }
  });

  it('defaults to the latest period when no year is full for every property', () => {
    for (const opts of bothOrders([pm('a', '2025', null), pm('a', '2026', 'year'), pm('b', '2026', 'ytd')])) {
      expect(defaultPeriod(opts)).toBe('2026');
    }
  });
});

describe('defaultPeriod', () => {
  it('selects the latest full year', () => {
    expect(defaultPeriod(availablePeriods([pm('a', '2024', 'year'), pm('a', '2025', 'year'), pm('a', '2026', 'ytd')]))).toBe(
      '2025',
    );
  });

  it('falls back to the latest available when there is no full year', () => {
    expect(defaultPeriod(availablePeriods([pm('a', '2026', 'ytd')]))).toBe('2026');
  });

  it('is empty-safe', () => {
    expect(defaultPeriod([])).toBeNull();
  });
});

describe('isYtdPeriod', () => {
  const opts = availablePeriods([pm('a', '2025', 'year'), pm('a', '2026', 'ytd')]);

  it('is true only for a YTD/partial period', () => {
    expect(isYtdPeriod(opts, '2026')).toBe(true);
    expect(isYtdPeriod(opts, '2025')).toBe(false);
  });

  it('is false for an unknown or null period', () => {
    expect(isYtdPeriod(opts, '2099')).toBe(false);
    expect(isYtdPeriod(opts, null)).toBe(false);
  });
});
