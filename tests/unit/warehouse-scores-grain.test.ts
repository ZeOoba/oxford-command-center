// A property is scored on its own latest FULL year, but a peer's row for that same year can be
// year-to-date (same period string, only grainHint differs) and is pooled into the cohort. Ruling
// 2026-12-15: disclose it; do not change the cohort. These tests pin both halves.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openWarehouse } from '../../server/warehouse/db';
import { scoreProperties } from '../../server/warehouse/scores';
import { seedPropertyMaster } from '../../server/warehouse/property-master';
import type { PeriodMetrics } from '../../server/warehouse/metrics';

const pm = (propertyId: string, period: string, grainHint: string | null, noiPerSf: number): PeriodMetrics =>
  ({
    propertyId, propertyName: propertyId, period, grainHint, basis: 'cash', rentableSf: 20000, noiPerSf,
    revenue: 100000, opex: 40000, noi: 60000, noiMargin: 0.6, expenseRatio: 0.4, revenuePerSf: noiPerSf * 2,
    taxesPerSf: 1, insurancePerSf: 0.5, repairsPerSf: 0.5, ownershipPct: 1, categories: {}, revenueCategories: {},
  } as unknown as PeriodMetrics);

function db() {
  const d = openWarehouse(join(mkdtempSync(join(tmpdir(), 'whs-grain-')), 'f.sqlite'));
  seedPropertyMaster(d);
  return d;
}

const A = '1100-rarig-ave-columbus-oh';
const B = '9050-red-branch-rd-columbia-md';
const C = '3540-e-5th-ave-columbus-oh';
const D = '3034-westerville-rd-columbus-oh';
const HISTORY = [A, B, C, D].map((id) => pm(id, '2025', 'year', 5));
/** A has a full 2026; its three peers are still year-to-date. */
const MIXED = [...HISTORY, pm(A, '2026', 'year', 6), pm(B, '2026', 'ytd', 4), pm(C, '2026', 'ytd', 4.1), pm(D, '2026', 'ytd', 3.9)];
const strip = (s: object) => { const { benchmarkGrains: _g, ...rest } = s as Record<string, unknown>; return rest; };

describe('scores — period length of the benchmark cohort', () => {
  it('flags a full-year property ranked against year-to-date peers, whatever the row order', () => {
    for (const rows of [MIXED, [...MIXED].reverse()]) {
      const a = scoreProperties(db(), rows).find((s) => s.propertyId === A)!;
      expect(a.period).toBe('2026');
      expect(a.noiPerSfQuartile).toBe(1); // the cohort is still pooled (not changed here)
      expect(a.benchmarkCohortSize).toBe(4);
      expect(a.benchmarkGrains).toEqual(['year', 'ytd']);
    }
  });

  it('does not flag a property whose cohort is all full-year', () => {
    for (const rows of [MIXED, [...MIXED].reverse()]) {
      const b = scoreProperties(db(), rows).find((s) => s.propertyId === B)!;
      expect(b.period).toBe('2025'); // scored on its latest full year
      expect(b.benchmarkGrains).toEqual(['year']);
    }
  });

  it('reports a missing or unrecognised peer grain as unknown', () => {
    for (const odd of [null, 'month']) {
      const rows = [...HISTORY, pm(A, '2026', 'year', 6), pm(B, '2026', odd, 4)];
      const a = scoreProperties(db(), rows).find((s) => s.propertyId === A)!;
      expect(a.benchmarkGrains).toEqual(['unknown', 'year']);
    }
  });

  it('changes no other score field: relabelling the peers full-year moves only the grain field', () => {
    const mixedA = scoreProperties(db(), MIXED).find((s) => s.propertyId === A)!;
    // The same cohort values with A's three 2026 peers marked full-year instead of year-to-date.
    const allYear = scoreProperties(db(), MIXED.map((m) => (m.period === '2026' ? { ...m, grainHint: 'year' } : m))).find((s) => s.propertyId === A)!;
    expect(allYear.benchmarkGrains).toEqual(['year']);
    expect(mixedA.benchmarkGrains).toEqual(['year', 'ytd']);
    expect(strip(mixedA)).toEqual(strip(allYear));
  });
});
