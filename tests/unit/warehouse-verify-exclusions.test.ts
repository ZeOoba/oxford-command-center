// tests/unit/warehouse-verify-exclusions.test.ts
import { describe, expect, it } from 'vitest';
import {
  EXCLUDED_UNMAPPED_HISTORY,
  UNMAPPED_HISTORY_REASON,
  isExcludedUnmappedRefusal,
} from '../../scripts/warehouse-verify-exclusions';

// Invented names only: the helper takes the list as a parameter.
const LIST: ReadonlyMap<string, string> = new Map([['P&L 2019 1.1-12.31 Yardi -- Alpha Test Bldg.xlsx', 'because']]);
const LISTED = 'P&L 2019 1.1-12.31 Yardi -- Alpha Test Bldg.xlsx';

describe('verify approve-path exclusions', () => {
  it('excludes a listed file only for an unmapped-accounts refusal', () => {
    expect(isExcludedUnmappedRefusal(LISTED, { unmapped: ['Some Account'] }, LIST)).toBe(true);
  });

  it('never excludes a file that is not on the list (exact name, no pattern)', () => {
    for (const f of ['P&L 2019 1.1-12.31 Yardi -- Beta Test Bldg.xlsx', 'P&L 2019 1.1-12.31 Yardi -- Alpha Test Bldg.xlsx.bak', 'p&l 2019 1.1-12.31 yardi -- alpha test bldg.xlsx']) {
      expect(isExcludedUnmappedRefusal(f, { unmapped: ['Some Account'] }, LIST)).toBe(false);
    }
  });

  it('still fails a listed file on any refusal that gives a reason, or when nothing is unmapped', () => {
    expect(isExcludedUnmappedRefusal(LISTED, { reason: 'property-unresolved', unmapped: ['x'] }, LIST)).toBe(false);
    expect(isExcludedUnmappedRefusal(LISTED, { reason: 'property-mismatch', unmapped: ['x'] }, LIST)).toBe(false);
    expect(isExcludedUnmappedRefusal(LISTED, { reason: 'side-unclear', unmapped: ['x'] }, LIST)).toBe(false);
    expect(isExcludedUnmappedRefusal(LISTED, { unmapped: [] }, LIST)).toBe(false);
  });

  it('the real list is exactly ten explicit file names with one shared reason, no wildcards', () => {
    expect(EXCLUDED_UNMAPPED_HISTORY.size).toBe(10);
    for (const [name, reason] of EXCLUDED_UNMAPPED_HISTORY) {
      expect(name).toMatch(/^P&L 20(21|22|23) 1\.1-12\.31 (Yardi|Rentmanager) -- [^*?]+\.xlsx$/);
      expect(reason).toBe(UNMAPPED_HISTORY_REASON);
    }
  });
});
