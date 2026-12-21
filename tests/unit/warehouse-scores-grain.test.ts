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
    // The reasons differ only by the one disclosure line (asserted below).
    const noNote = (s: { reasons: string[] }) => ({ ...strip(s), reasons: s.reasons.filter((r) => !r.startsWith(NOTE)) });
    expect(noNote(mixedA)).toEqual(noNote(allYear));
    expect(allYear.reasons).toEqual(noNote(allYear).reasons);
  });
});

const NOTE = 'NOI/SF quartile drawn from a cohort';

describe('scores — the reasons text says when the quartile cohort mixes period lengths', () => {
  const reasonsOf = (rows: PeriodMetrics[], id: string) => scoreProperties(db(), rows).find((s) => s.propertyId === id)!.reasons;

  it('adds one line right after the quartile line, whatever the row order', () => {
    for (const rows of [MIXED, [...MIXED].reverse()]) {
      const reasons = reasonsOf(rows, A);
      const at = reasons.findIndex((r) => r.startsWith('NOI/SF ranks '));
      expect(at).toBeGreaterThan(0); // the health line stays first
      expect(reasons[0]).toMatch(/^Health /);
      expect(reasons[at + 1]).toBe('NOI/SF quartile drawn from a cohort of mixed period length (full-year and year-to-date).');
      expect(reasons.filter((r) => r.startsWith(NOTE))).toHaveLength(1);
    }
  });

  it('adds no line for a cohort that is all full-year', () => {
    expect(reasonsOf(MIXED, B).some((r) => r.startsWith(NOTE))).toBe(false);
  });

  it('says so when a peer has no known period length, and never calls it a full year', () => {
    for (const odd of [null, 'month']) {
      const reasons = reasonsOf([...HISTORY, pm(A, '2026', 'year', 6), pm(B, '2026', odd, 4)], A);
      expect(reasons).toContain('NOI/SF quartile drawn from a cohort whose period lengths are not all known.');
    }
  });

  it('names both when the cohort mixes full-year, year-to-date and unknown', () => {
    const reasons = reasonsOf([...HISTORY, pm(A, '2026', 'year', 6), pm(B, '2026', 'ytd', 4), pm(C, '2026', null, 4.1)], A);
    expect(reasons).toContain('NOI/SF quartile drawn from a cohort of mixed period length (full-year and year-to-date, some of unknown length).');
  });

  it('adds no line when the property has no quartile', () => {
    const reasons = reasonsOf([...HISTORY.filter((m) => m.propertyId === A), pm(A, '2026', 'year', 6)], A);
    expect(reasons.some((r) => r.startsWith('NOI/SF ranks '))).toBe(false);
    expect(reasons.some((r) => r.startsWith(NOTE))).toBe(false);
  });

  it('adds no line for an unranked property even when its peers mix period lengths', () => {
    const unranked = { ...pm(A, '2026', 'year', 6), noiPerSf: null } as unknown as PeriodMetrics;
    const a = scoreProperties(db(), [...HISTORY, unranked, pm(B, '2026', 'year', 4), pm(C, '2026', 'ytd', 4.1)]).find((s) => s.propertyId === A)!;
    expect(a.period).toBe('2026');
    expect(a.noiPerSfQuartile).toBeNull();
    expect(a.benchmarkGrains).toEqual(['year', 'ytd']);
    expect(a.reasons.some((r) => r.startsWith('NOI/SF ranks ') || r.startsWith(NOTE))).toBe(false);
  });
});
