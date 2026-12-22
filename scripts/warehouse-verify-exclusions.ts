// scripts/warehouse-verify-exclusions.ts — files warehouse:verify's approve-path step accepts as UNMAPPED, by name.
//
// Gabriel ruled (2026-12-19) to exclude these ten older history statements from the approve-path expectation
// instead of adding account mappings: their accounts are absent from the gitignored mapping seed, and the files
// were never in the live warehouse. The exclusion is exact (a full file name, never a pattern) and narrow: it
// covers ONLY an approve refusal for unmapped accounts. Any other refusal (property-unresolved, property-mismatch)
// on these files, and ANY refusal on a file not listed here, still fails verify. verify prints the list it used.
export const UNMAPPED_HISTORY_REASON =
  'older history statement: accounts missing from the mapping seed, never in the live warehouse; excluded from the approve-path expectation by ruling 2026-12-19 (mappings not added)';

export const EXCLUDED_UNMAPPED_HISTORY: ReadonlyMap<string, string> = new Map(
  [
    'P&L 2021 1.1-12.31 Yardi -- 1900 Broadway.xlsx',
    'P&L 2021 1.1-12.31 Yardi -- 29000 Info Lane.xlsx',
    'P&L 2021 1.1-12.31 Yardi -- 9050 Red Branch.xlsx',
    'P&L 2022 1.1-12.31 Rentmanager -- FVC (Sepich).xlsx',
    'P&L 2022 1.1-12.31 Yardi -- 1900 Broadway.xlsx',
    'P&L 2022 1.1-12.31 Yardi -- 29000 Info Lane.xlsx',
    'P&L 2022 1.1-12.31 Yardi -- 9050 Red Branch.xlsx',
    'P&L 2023 1.1-12.31 Yardi -- 1900 Broadway.xlsx',
    'P&L 2023 1.1-12.31 Yardi -- 29000 Info Lane.xlsx',
    'P&L 2023 1.1-12.31 Yardi -- 9050 Red Branch.xlsx',
  ].map((f): [string, string] => [f, UNMAPPED_HISTORY_REASON]),
);

/**
 * True when an approve refusal on `fileName` is the excluded kind: the file is on the list AND the refusal is for
 * unmapped accounts (reason is neither property gate, and at least one account is unmapped). Pure.
 */
export function isExcludedUnmappedRefusal(
  fileName: string,
  refusal: { reason?: string; unmapped: readonly string[] },
  excluded: ReadonlyMap<string, string> = EXCLUDED_UNMAPPED_HISTORY,
): boolean {
  if (!excluded.has(fileName)) return false;
  if (refusal.reason === 'property-unresolved' || refusal.reason === 'property-mismatch') return false;
  return refusal.unmapped.length > 0;
}
