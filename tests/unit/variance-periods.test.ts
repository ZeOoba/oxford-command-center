// tests/unit/variance-periods.test.ts
// Pure date/period logic for the closed-deal variance extractor. Spec:
// docs/superpowers/specs/2026-12-17-closed-deal-variance-loop-design.md ("Review marks", "Period alignment").
// The ledger holds full calendar years plus a YTD period, not trailing-12-month series, so the
// extractor must pick a full post-close year near the mark, tag the offset, and refuse otherwise.
import { describe, expect, it } from 'vitest';
import { addMonths, reviewMarks, selectActualPeriod } from '../../server/warehouse/variance-periods';

describe('variance periods / addMonths', () => {
  it('adds whole months and keeps the day when it exists', () => {
    expect(addMonths('2025-03-15', 12)).toBe('2026-03-15');
    expect(addMonths('2025-03-15', 24)).toBe('2027-03-15');
  });
  it('clamps to month end instead of rolling into the next month', () => {
    expect(addMonths('2024-02-29', 12)).toBe('2025-02-28'); // leap day
    expect(addMonths('2025-01-31', 1)).toBe('2025-02-28');
    expect(addMonths('2025-03-31', 12)).toBe('2026-03-31');
  });
});

describe('variance periods / reviewMarks', () => {
  it('reports no crossed mark before 12 months and names the first as next', () => {
    const r = reviewMarks('2026-06-01', '2026-12-17');
    expect(r.crossed).toEqual([]);
    expect(r.latest).toBeNull();
    expect(r.next).toEqual({ months: 12, date: '2027-06-01' });
  });
  it('treats the mark date itself as crossed (as-of on the anniversary)', () => {
    const r = reviewMarks('2025-12-17', '2026-12-17');
    expect(r.latest).toEqual({ months: 12, date: '2026-12-17' });
  });
  it('is one day short of a mark when as-of is the day before', () => {
    const r = reviewMarks('2025-12-18', '2026-12-17');
    expect(r.latest).toBeNull();
    expect(r.next?.date).toBe('2026-12-18');
  });
  it('returns the latest crossed of 12/24/36 and no next after 36', () => {
    const r = reviewMarks('2023-01-10', '2026-12-17');
    expect(r.crossed.map((m) => m.months)).toEqual([12, 24, 36]);
    expect(r.latest?.months).toBe(36);
    expect(r.next).toBeNull();
  });
  it('matches the workbook note: a late-January close crosses 12 months after a mid-December as-of', () => {
    const r = reviewMarks('2026-01-27', '2026-12-17');
    expect(r.latest).toBeNull();
    expect(r.next).toEqual({ months: 12, date: '2027-01-27' });
  });
  it('rejects an impossible date rather than rolling it forward', () => {
    expect(() => reviewMarks('2025-02-30', '2026-12-17')).toThrow();
  });
});

const yr = (period: string, grainHint: string | null = 'year') => ({ period, grainHint });

describe('variance periods / selectActualPeriod', () => {
  it('picks the full post-close year nearest the mark and tags the offset', () => {
    // close 2024-03-31, mark 24 = 2026-03-31, as-of 2026-12-17: FY2025 ends 2025-12-31 (-3 mo from mark)
    const r = selectActualPeriod({
      closeDate: '2024-03-31',
      markDate: '2026-03-31',
      asOf: '2026-12-17',
      periods: [yr('2024'), yr('2025')],
    });
    expect(r).toEqual({ ok: true, period: '2025', offsetMonths: -3, label: 'FY2025 (offset -3 mo from mark)' });
  });

  it('refuses a year that starts before the close date (pre-close months are not post-close actuals)', () => {
    const r = selectActualPeriod({
      closeDate: '2025-03-31',
      markDate: '2026-03-31',
      asOf: '2026-12-17',
      periods: [yr('2025')],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/no full post-close year/i);
  });

  it('refuses a year that has not finished by the as-of date', () => {
    const r = selectActualPeriod({
      closeDate: '2025-01-01',
      markDate: '2026-01-01',
      asOf: '2026-12-17',
      periods: [yr('2026')],
    });
    expect(r.ok).toBe(false);
  });

  it('accepts a year that starts exactly on the close date', () => {
    const r = selectActualPeriod({
      closeDate: '2025-01-01',
      markDate: '2026-01-01',
      asOf: '2026-12-17',
      periods: [yr('2025')],
    });
    expect(r.ok).toBe(true);
  });

  it('never selects a YTD period, even when it is the only one', () => {
    const r = selectActualPeriod({
      closeDate: '2024-03-31',
      markDate: '2026-03-31',
      asOf: '2026-12-17',
      periods: [yr('2026', 'ytd')],
    });
    expect(r.ok).toBe(false);
  });

  it('refuses when the nearest full year is more than 6 months from the mark', () => {
    // mark 2025-03-31 vs FY2025 end 2025-12-31 = +9 months
    const r = selectActualPeriod({
      closeDate: '2024-03-31',
      markDate: '2025-03-31',
      asOf: '2026-12-17',
      periods: [yr('2025')],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/more than 6 months/i);
  });

  it('breaks an exact tie toward the earlier year so the answer does not depend on row order', () => {
    // mark 2026-06-30: FY2025 end is -6 mo (2025-12-31), FY2026 end is +6 mo (2026-12-31); as-of after both.
    const a = selectActualPeriod({
      closeDate: '2024-01-01', markDate: '2026-06-30', asOf: '2027-02-01',
      periods: [yr('2025'), yr('2026')],
    });
    const b = selectActualPeriod({
      closeDate: '2024-01-01', markDate: '2026-06-30', asOf: '2027-02-01',
      periods: [yr('2026'), yr('2025')],
    });
    expect(a).toEqual(b);
    expect(a.ok && a.period).toBe('2025');
  });

  it('ignores periods that are not a four-digit year', () => {
    const r = selectActualPeriod({
      closeDate: '2024-03-31', markDate: '2026-03-31', asOf: '2026-12-17',
      periods: [yr('2025-Q3'), yr('FY25')],
    });
    expect(r.ok).toBe(false);
  });
});
