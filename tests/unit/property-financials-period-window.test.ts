// The year-to-date length and every YTD / TTM label follow the dataset's own as-of date. They were
// hard-coded to a Sep-30 as-of (9 months, "Jan-Sep", "TTM Sep-26"): a Nov-30 refresh would have printed
// "Jan-Sep" over eleven months and passed a property holding 9 of 11 months as complete, giving it a
// year-over-year percent (data-dictionary rule 1). Synthetic windows only: no dataset figures here.
import { describe, expect, it } from 'vitest';
import { yoy } from '@analytics/property-financials/metrics';
import { expectedMonths, isPartialPeriod, partialReason, periodLabel, type PeriodWindows } from '@analytics/property-financials/periods';

const ym = (y: number, m: number) => `${y}-${String(m).padStart(2, '0')}`;
const ytd = (y: number, m: number) => Array.from({ length: m }, (_, i) => ym(y, i + 1));
const ttm = (y: number, m: number) => Array.from({ length: 12 }, (_, i) => { const k = y * 12 + m - 12 + i; return ym(Math.floor(k / 12), (k % 12) + 1); });
const at = (m: number): PeriodWindows => ({
  FY2024: { months: ytd(2024, 12) }, FY2025: { months: ytd(2025, 12) },
  YTD25: { months: ytd(2025, m) }, YTD26: { months: ytd(2026, m) },
  TTM25: { months: ttm(2025, m) }, TTM26: { months: ttm(2026, m) },
});
const SEP = at(9);
const NOV = at(11);

describe('period windows follow the as-of date', () => {
  it('fixture sanity: TTM windows are 12 months ending at the as-of month', () => {
    expect([NOV.TTM26.months[0], NOV.TTM26.months[11], NOV.TTM26.months.length]).toEqual(['2025-12', '2026-11', 12]);
  });

  it('a complete year to date is 9 months at Sep-30 and 11 at Nov-30; FY, TTM and the annual partial stay 12', () => {
    expect(expectedMonths('YTD26', SEP)).toBe(9);
    expect(expectedMonths('YTD26', NOV)).toBe(11);
    for (const w of [SEP, NOV]) for (const id of ['FY2025', 'TTM26', 'YTD26_partial_thru_2026-06-12']) expect(expectedMonths(id, w), id).toBe(12);
  });

  it('labels name the months the figures cover', () => {
    expect(['YTD25', 'YTD26', 'TTM25', 'TTM26'].map((id) => periodLabel(id, SEP))).toEqual(['Jan-Sep 25', 'Jan-Sep 26', 'TTM Sep-25', 'TTM Sep-26']);
    expect(['YTD25', 'YTD26', 'TTM25', 'TTM26'].map((id) => periodLabel(id, NOV))).toEqual(['Jan-Nov 25', 'Jan-Nov 26', 'TTM Nov-25', 'TTM Nov-26']);
    expect(periodLabel('YTD26', at(1))).toBe('Jan 26');
    expect(['FY2024', 'FY2025', 'YTD26_partial_thru_2026-06-12'].map((id) => periodLabel(id, NOV))).toEqual(['FY24', 'FY25', '2026 YTD to 6/12']);
  });

  it('9 months of data is complete at Sep-30 and partial at Nov-30, so it produces no year-over-year there', () => {
    expect(isPartialPeriod('YTD26', 9, SEP)).toBe(false);
    expect(partialReason('YTD26', 9, NOV)).toBe('partial period: 9 of 11 months');
    const args = { current: 90, prior: 100, currentPeriod: { id: 'YTD26', n_months: 9 }, priorPeriod: { id: 'YTD25', n_months: 11 } };
    expect(yoy({ ...args, windows: NOV })).toEqual({ value: null, reason: 'YTD26: partial period: 9 of 11 months' });
    expect(yoy({ ...args, priorPeriod: { id: 'YTD25', n_months: 9 }, windows: SEP }).value).toBeCloseTo(-0.1);
  });

  it('a year-to-date id the dataset does not carry is refused, never assumed complete', () => {
    expect(expectedMonths('YTD27', NOV)).toBeNull();
    expect(isPartialPeriod('YTD27', 11, NOV)).toBe(true);
    expect(periodLabel('YTD27', NOV)).toBe('YTD27');
  });
});
