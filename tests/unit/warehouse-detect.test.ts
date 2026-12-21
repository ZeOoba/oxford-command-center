// tests/unit/warehouse-detect.test.ts
import { describe, expect, it } from 'vitest';
import { detectFromFilename } from '../../server/warehouse/detect';

describe('filename detection', () => {
  it('parses "P&L <year> -- <token>" forms', () => {
    const d = detectFromFilename('P&L 2025 -- 1100 Rarig.xlsx');
    expect(d).toMatchObject({
      propertyId: '1100-rarig-ave-columbus-oh', year: 2025, grain: 'year', format: 'xlsx',
    });
    expect(d?.confidence).toBeGreaterThanOrEqual(0.85);
  });

  it('parses YTD and year-first PDF forms', () => {
    expect(detectFromFilename('P&L 2026 YTD -- FVC.xlsx')).toMatchObject({
      propertyId: 'sepich-portfolio-columbus-oh-8-props', year: 2026, grain: 'ytd',
    });
    expect(detectFromFilename('2025 P&L -- 2203-2207 Northwood.pdf')).toMatchObject({
      propertyId: '2203-2207-northwood-dr-salisbury-md', year: 2025, format: 'pdf',
    });
  });

  it('resolves every real staged token', () => {
    const cases: Array<[string, string]> = [
      ['P&L 2024 -- 1851 South Club Solar.xlsm', '1851-s-club-solar'],
      ['P&L 2024 -- 1900 Broadway.xlsx', '1900-n-broadway-baltimore-md'],
      ['P&L 2024 -- 29000 Info Lane.xlsx', '29000-information-lane-easton-md'],
      ['P&L 2024 -- 3540 E 5th.xlsx', '3540-e-5th-ave-columbus-oh'],
      ['P&L 2024 -- 55 New Plant (EGFLLC).xlsx', '55-new-plant-ct-owings-mills-md'],
      ['P&L 2024 -- 9050 Red Branch.xlsx', '9050-red-branch-rd-columbia-md'],
      ['P&L 2025 -- 3034 Westerville.xlsx', '3034-westerville-rd-columbus-oh'],
      ['P&L 2025 -- 3883 Livingston.xlsx', '3875-3883-e-livingston-ave-columbus-oh'],
      ['P&L 2025 -- 9620 State 350.xlsx', '9620-e-state-route-350-raytown-mo'],
    ];
    for (const [file, id] of cases) expect(detectFromFilename(file)?.propertyId).toBe(id);
  });

  it('normalizes stray spaces around hyphens in the token (AppFolio "2203 -2207 Northwood" naming)', () => {
    const d = detectFromFilename('P&L 2025 -- 2203 -2207 Northwood.xlsx');
    expect(d).toMatchObject({
      propertyId: '2203-2207-northwood-dr-salisbury-md', year: 2025, grain: 'year', format: 'xlsx',
    });
    expect(d?.confidence).toBeGreaterThanOrEqual(0.85);
    expect(detectFromFilename('P&L 2026 YTD -- 2203 -2207 Northwood.xlsx')).toMatchObject({
      propertyId: '2203-2207-northwood-dr-salisbury-md', year: 2026, grain: 'ytd',
    });
  });

  it('returns null for non-financial files and unknown tokens', () => {
    expect(detectFromFilename('Lease Tenant 155 LLC -- 55 New Plant Court 10-2022.pdf')).toBeNull();
    const unknown = detectFromFilename('P&L 2025 -- Mystery Building.xlsx');
    expect(unknown?.propertyId).toBeNull();
    expect(unknown?.confidence).toBeLessThan(0.85);
  });

  describe('renamed form "P&L <year> <m.d-m.d> <System> -- <token>"', () => {
    it('keeps full-calendar-year ranges at grain "year" and records range + system tag', () => {
      const d = detectFromFilename('P&L 2025 1.1-12.31 Yardi -- 1900 Broadway.xlsx');
      expect(d).toMatchObject({
        propertyId: '1900-n-broadway-baltimore-md', year: 2025, grain: 'year', format: 'xlsx', softwareTag: 'Yardi',
        range: { startMonth: 1, startDay: 1, endMonth: 12, endDay: 31 },
      });
      expect(d?.confidence).toBeGreaterThanOrEqual(0.85);
    });

    it('treats a Jan-1 start with an earlier end as year-to-date, never a full year', () => {
      for (const f of ['P&L 2026 1.1-11.30 Rentmanager -- 1100 Rarig.xlsx', 'P&L 2026 1.1-6.12 Quickbooks -- 55 New Plant (EGFLLC).xlsx']) {
        expect(detectFromFilename(f)).toMatchObject({ year: 2026, grain: 'ytd' });
      }
    });

    it('skips a range that does not start on Jan 1 (single month or mid-year) instead of labelling it year or ytd', () => {
      for (const f of [
        'P&L 2023 12.1-12.31 Rentmanager -- FVC (Sepich).xlsx',
        'P&L 2025 7.1-9.30 Yardi -- 1900 Broadway.xlsx',
        'P&L 2025 1.2-12.31 Yardi -- 1900 Broadway.xlsx',
      ]) expect(detectFromFilename(f)).toBeNull();
    });

    it('skips names whose extra word is not a known source system (partial-period, scenario, month words)', () => {
      for (const w of ['Q3', 'T12', 'Budget', 'Forecast', 'December', 'YTD2', 'Buildium']) {
        expect(detectFromFilename(`P&L 2025 ${w} -- 1900 Broadway.xlsx`)).toBeNull();
        expect(detectFromFilename(`P&L 2025 1.1-12.31 ${w} -- 1900 Broadway.xlsx`)).toBeNull();
      }
    });

    it('keeps YTD-flagged names at grain "ytd" even with a full-year range', () => {
      expect(detectFromFilename('P&L 2026 1.1-12.31 YTD Yardi -- 9050 Red Branch.xlsx')).toMatchObject({ grain: 'ytd' });
    });

    it('accepts each known source-system tag and the optional-range / optional-tag combinations', () => {
      expect(detectFromFilename('P&L 2025 1.1-12.31 Appfolio -- 2203 Northwood.xlsx')).toMatchObject({
        propertyId: '2203-2207-northwood-dr-salisbury-md', softwareTag: 'Appfolio',
      });
      expect(detectFromFilename('P&L 2025 Yardi -- 9050 Red Branch.xlsx')).toMatchObject({ grain: 'year', range: null, softwareTag: 'Yardi' });
      expect(detectFromFilename('P&L 2025 1.1-12.31 -- 9050 Red Branch.xlsx')).toMatchObject({ grain: 'year', softwareTag: null });
      expect(detectFromFilename('P&L 2025 1.1-12.31 Quickbooks -- Mystery Building.xlsx')).toMatchObject({ propertyId: null, softwareTag: 'Quickbooks' });
    });

    it('resolves "FVC (Sepich)" and "2203 Northwood" to the same ids as the older tokens', () => {
      const ids = (f: string) => detectFromFilename(f)?.propertyId;
      expect(ids('P&L 2022 1.1-12.31 Rentmanager -- FVC (Sepich).xlsx')).toBe(ids('P&L 2022 -- FVC.xlsx'));
      expect(ids('P&L 2025 1.1-12.31 Appfolio -- 2203 Northwood.xlsx')).toBe(ids('P&L 2025 -- 2203-2207 Northwood.xlsx'));
    });

    it('skips impossible or reversed ranges instead of guessing a grain', () => {
      for (const f of [
        'P&L 2025 13.1-12.31 Yardi -- 1900 Broadway.xlsx',
        'P&L 2025 1.1-2.30 Yardi -- 1900 Broadway.xlsx',
        'P&L 2025 6.1-1.31 Yardi -- 1900 Broadway.xlsx',
        'P&L 2025 0.1-12.31 Yardi -- 1900 Broadway.xlsx',
      ]) expect(detectFromFilename(f)).toBeNull();
    });

    it('still returns null for non-P&L names that merely contain a range', () => {
      expect(detectFromFilename('Portfolio OM.pdf')).toBeNull();
      expect(detectFromFilename('Personal Financial Statement 12.10.2026.pdf')).toBeNull();
      expect(detectFromFilename('Lease 2025 1.1-12.31 Yardi Tenant Co.pdf')).toBeNull();
    });
  });
});
