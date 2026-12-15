import { describe, expect, it } from 'vitest';
import { mergeEvidence, type AllTenantsEvidence } from '../../server/ar/all-tenants-evidence';

const ev = (day: number, full: boolean, rows = 1, series = 'Sample Delinquency'): AllTenantsEvidence => ({
  sourceFile: `${series} [All tenants, d${day}.xls] 2026-10-${day}.xls`,
  asOfDate: `2026-10-${day}T00:00:00.000Z`,
  full,
  unresolvedPast: Array.from({ length: rows }, () => ({ tenant: 'Old Co', property: null, d30: 1, d60: 0, d90: 0, d90plus: 0 })),
  currentNamesakes: [],
});
const days = (xs: AllTenantsEvidence[]): string[] => xs.map((x) => x.asOfDate.slice(8, 10));

describe('mergeEvidence', () => {
  it('a newer full export replaces older evidence of its series only, whichever arrives first', () => {
    const other = ev(11, true, 1, 'Other Delinquency');
    expect(days(mergeEvidence([ev(13, true), other], [ev(20, true, 0)]))).toEqual(['11', '20']);
    expect(days(mergeEvidence([ev(20, true, 0)], [ev(13, true)]))).toEqual(['20']);
  });
  it('a partial or unreconciled export adds to the evidence without replacing any', () => {
    expect(days(mergeEvidence([ev(13, true)], [ev(20, false)]))).toEqual(['13', '20']);
    expect(days(mergeEvidence([ev(13, true)], [ev(20, false, 0)]))).toEqual(['13']);
  });
});
