import { describe, it, expect } from 'vitest';
import { extractAsOfDateFromFilename, fileNameDateProblem } from '../../server/ar/ar-aging';

describe('fileNameDateProblem', () => {
  const now = Date.parse('2026-12-25T17:00:00Z');
  it('accepts a past or current date, and a name with no date', () => {
    for (const f of ['AR_Aging_2026-12-25.csv', 'X Delinquency 7.15.2026.xlsx', 'AR_Aging.csv', 'Delinquency_202610131852502490.xlsx']) expect(fileNameDateProblem(f, now)).toBeNull();
  });
  it('names a date in the future', () => {
    for (const f of ['X 2062-07-15.pdf', 'X Delinquency 1.25.2027.xlsx', 'X 7.15.2206.pdf', 'X 2206-07-15.pdf']) expect(fileNameDateProblem(f, now)).toMatch(/in the future/);
    // A real date anywhere in the name wins, and part of a longer number is no date.
    for (const f of ['Suite 2206-01-02 Delinquency 7.15.2026.xlsx', 'Unit 5.1.2100 Rarig 7.15.2026.xlsx']) {
      expect(extractAsOfDateFromFilename(f)).toEqual(new Date('2026-07-15'));
      expect(fileNameDateProblem(f, now)).toBeNull();
    }
    for (const f of ['Acct 123456-10-12 Aging.pdf', 'Acct 4412-10-051 aging.pdf', 'X 1.2.34567.pdf']) expect(fileNameDateProblem(f, now)).toBeNull();
  });
});

describe('a file name whose date is not a real day', () => {
  // Setting the file aside lost the hold its unmatched rows place on the series (refute wf_4f3b7b5c-a26).
  it('is imported as undated, not refused', () => {
    for (const f of ['X 9.31.2026.pdf', 'X 9.31.2206.pdf', 'X 7.15.1926.pdf', 'Acct 0012-34-56 aging.pdf']) {
      expect(extractAsOfDateFromFilename(f)).toBeNull();
      expect(fileNameDateProblem(f)).toBeNull();
    }
  });
});

describe('extractAsOfDateFromFilename', () => {
  it('extracts asOfDate from AR_Aging_YYYY-MM-DD.csv pattern', () => {
    const result = extractAsOfDateFromFilename('AR_Aging_2026-06-15.csv');
    expect(result).toEqual(new Date('2026-06-15'));
  });

  it('extracts asOfDate from a path with directory components', () => {
    const result = extractAsOfDateFromFilename('/exports/QB/AR_Aging_2026-01-31.csv');
    expect(result).toEqual(new Date('2026-01-31'));
  });

  it('returns null when filename has no date pattern', () => {
    const result = extractAsOfDateFromFilename('AR_Aging.csv');
    expect(result).toBeNull();
  });

  it('returns null for an arbitrary filename with no date', () => {
    const result = extractAsOfDateFromFilename('report.pdf');
    expect(result).toBeNull();
  });

  it('extracts asOfDate from filename with different prefix', () => {
    const result = extractAsOfDateFromFilename('ExportedAR_2025-12-31.csv');
    expect(result).toEqual(new Date('2025-12-31'));
  });

  it('returns null for impossible calendar dates (e.g. Feb 31)', () => {
    expect(extractAsOfDateFromFilename('AR_Aging_2026-02-31.csv')).toBeNull();
    expect(extractAsOfDateFromFilename('AR_Aging_2026-04-31.csv')).toBeNull();
    expect(extractAsOfDateFromFilename('X Delinquency 7.15.2206.xlsx')).toBeNull(); // a mistyped year
    expect(extractAsOfDateFromFilename('X 1926-07-15.pdf')).toBeNull();
  });

  // Real defect (found 2026-08-16 running Phase 0 Task 5's full dry run): every file in
  // Business/A.R. Reports/ — the actual PM delinquency exports this function exists to serve — uses
  // a dot-separated M.D.YYYY convention, not ISO. The function silently returned null for all of them,
  // which for the two xlsx formats with no in-file as-of date quarantines the ENTIRE file rather than
  // parsing it. This is additive: the existing ISO tests above are unchanged and still pass.
  describe('dot-separated M.D.YYYY convention (real PM delinquency exports)', () => {
    it('extracts asOfDate from the real Northwood filename', () => {
      const result = extractAsOfDateFromFilename('2203-2207 Northwood Delinquency 7.15.2026.xlsx');
      expect(result).toEqual(new Date('2026-07-15'));
    });

    it('extracts asOfDate from the real Info Lane filename, with a path prefix', () => {
      const result = extractAsOfDateFromFilename('/inbox/29000 Info Lane Delinquency 7.15.2026.xlsx');
      expect(result).toEqual(new Date('2026-07-15'));
    });

    it('handles a two-digit day', () => {
      expect(extractAsOfDateFromFilename('Delinquency 12.05.2026.xlsx')).toEqual(new Date('2026-12-05'));
    });

    it('handles a single-digit month and day', () => {
      expect(extractAsOfDateFromFilename('Delinquency 1.5.2026.xlsx')).toEqual(new Date('2026-01-05'));
    });

    it('returns null for an impossible calendar date in dot form', () => {
      expect(extractAsOfDateFromFilename('Delinquency 2.31.2026.xlsx')).toBeNull();
    });

    it('still prefers ISO when both conventions could theoretically appear', () => {
      const result = extractAsOfDateFromFilename('Delinquency 7.15.2026 2026-07-16.xlsx');
      expect(result).toEqual(new Date('2026-07-16'));
    });
  });
});
