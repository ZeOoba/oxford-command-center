// tests/unit/warehouse-verify-exclusions.test.ts
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  EXCLUDED_FOOT_MISMATCH,
  EXCLUDED_UNMAPPED_HISTORY,
  isExcludedFootMismatch,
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

  it('still fails a listed file on a property refusal or when nothing is unmapped', () => {
    expect(isExcludedUnmappedRefusal(LISTED, { reason: 'property-unresolved', unmapped: ['x'] }, LIST)).toBe(false);
    expect(isExcludedUnmappedRefusal(LISTED, { reason: 'property-mismatch', unmapped: ['x'] }, LIST)).toBe(false);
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

// Invented name and hash only: the helper takes the list as a parameter.
const FOOT_NAME = 'P&L 2019 YTD -- Alpha Test Bldg.xlsx';
const FOOT_HASH = 'a'.repeat(64);
const INCOME_DETAIL = 'income foot mismatch: report-stated total 1 vs parsed income-side sum 2 (|stated| 1.00 vs |parsed| 2.00)';
const SECTION_DETAIL = 'section foot mismatch [INCOME]: report-stated total 1 vs section-scoped leaf sum 2 (|stated| 1.00 vs |leaves| 2.00)';
const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');
// The pinned detail hashes also cover the expense/other-section variants, so those tests prove the side and
// section check rejects them on its own, not only the hash.
const VARIANTS = [
  INCOME_DETAIL.replace('income foot', 'expense foot'),
  SECTION_DETAIL.replace('[INCOME]', '[EXPENSE]'),
  SECTION_DETAIL.replace('[INCOME]', '[INCOME (file total)]'),
];
const FOOT_LIST = new Map([
  [FOOT_NAME, { fileHash: FOOT_HASH, detailHashes: [INCOME_DETAIL, SECTION_DETAIL, ...VARIANTS].map(sha), reason: 'because' }],
]);

describe('verify foot-mismatch exclusions', () => {
  it('excludes the income and INCOME-section warnings for the listed file at its pinned hash', () => {
    expect(isExcludedFootMismatch(FOOT_NAME, FOOT_HASH, INCOME_DETAIL, FOOT_LIST)).toBe(true);
    expect(isExcludedFootMismatch(FOOT_NAME, FOOT_HASH, SECTION_DETAIL, FOOT_LIST)).toBe(true);
  });

  it('fails again once the file content changes (re-pull or edit) or the hash is missing', () => {
    expect(isExcludedFootMismatch(FOOT_NAME, 'b'.repeat(64), INCOME_DETAIL, FOOT_LIST)).toBe(false);
    expect(isExcludedFootMismatch(FOOT_NAME, null, INCOME_DETAIL, FOOT_LIST)).toBe(false);
  });

  it('fails again when a figure in the warning changes (e.g. a parser regression on the pinned file)', () => {
    expect(isExcludedFootMismatch(FOOT_NAME, FOOT_HASH, INCOME_DETAIL.replace('sum 2', 'sum 3'), FOOT_LIST)).toBe(false);
    expect(isExcludedFootMismatch(FOOT_NAME, FOOT_HASH, SECTION_DETAIL.replace('sum 2', 'sum 3'), FOOT_LIST)).toBe(false);
  });

  it('never excludes another file, an expense-side warning or another section', () => {
    expect(isExcludedFootMismatch('P&L 2019 YTD -- Beta Test Bldg.xlsx', FOOT_HASH, INCOME_DETAIL, FOOT_LIST)).toBe(false);
    expect(isExcludedFootMismatch(FOOT_NAME, FOOT_HASH, INCOME_DETAIL.replace('income foot', 'expense foot'), FOOT_LIST)).toBe(false);
    expect(isExcludedFootMismatch(FOOT_NAME, FOOT_HASH, SECTION_DETAIL.replace('[INCOME]', '[EXPENSE]'), FOOT_LIST)).toBe(false);
    expect(isExcludedFootMismatch(FOOT_NAME, FOOT_HASH, SECTION_DETAIL.replace('[INCOME]', '[INCOME (file total)]'), FOOT_LIST)).toBe(false);
  });

  it('the real list is one export, pinned to a full sha256, under the exact name it has in each P&L folder', () => {
    // Same bytes, two folders: the live import folder (FINANCIALS_DIR) and the default Property Financials folder.
    // Dropping either name makes warehouse:verify fail in the checkouts that read that folder.
    expect([...EXCLUDED_FOOT_MISMATCH.keys()].sort()).toEqual([
      'P&L 2026 1.1-12.21 Rentmanager -- FVC (Sepich).xlsx',
      'P&L 2026 YTD -- FVC.xlsx',
    ]);
    const [first, second] = [...EXCLUDED_FOOT_MISMATCH.values()];
    expect(second).toEqual(first);
    for (const entry of EXCLUDED_FOOT_MISMATCH.values()) {
      expect(entry.fileHash).toMatch(/^[0-9a-f]{64}$/);
      expect(entry.detailHashes.length).toBe(2);
      for (const h of entry.detailHashes) expect(h).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});
