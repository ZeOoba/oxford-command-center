// scripts/warehouse-verify-exclusions.ts — files warehouse:verify's approve-path step accepts as UNMAPPED, by name.
//
// Gabriel ruled (2026-12-19) to exclude these ten older history statements from the approve-path expectation
// instead of adding account mappings: their accounts are absent from the gitignored mapping seed, and the files
// were never in the live warehouse. The exclusion is exact (a full file name, never a pattern) and narrow: it
// covers ONLY an approve refusal for unmapped accounts. Any other refusal (property-unresolved, property-mismatch)
// on these files, and ANY refusal on a file not listed here, still fails verify. verify prints the list it used.
import { createHash } from 'node:crypto';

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

// Foot-mismatch exclusions (Gabriel ruling 2026-12-21). The Rent Manager 2026 YTD export for FVC (Sepich) names a GL
// group "5015 INCOME"; the parser reads that group's subtotal "5015 Total INCOME" as the report's stated income total,
// so verify sees two false INCOME foot mismatches. The ledger, accounts and NOI are unaffected. A parser fix was
// stopped after three adversarial review rounds (refute wf_8046afa1-9c5, wf_91d9d496-678, wf_8a49142d-682), so the
// false warnings are excluded instead. The exclusion is pinned to ONE exact file name AND that file's exact content
// (sha256, as ingest stores it in import_batches.file_hash): a re-pulled or edited file has a different hash and fails
// verify again. Each excluded warning is also pinned to its exact text (sha256 of the detail string, so no amounts are
// committed): if a parser change moves either figure, the text changes and verify fails again. Only INCOME-side foot
// mismatches are excluded; an expense-side or any other mismatch on the same file still fails. verify prints every
// exclusion it applied. The same export (same bytes, same sha256) has a different name in each of the two folders verify
// is run against, so it is listed under both exact names. In any one run the other name is reported as "not applied";
// do NOT prune it on that note alone (PR 672 dropped the first name and broke verify on the live import folder).
export const FVC_CODED_GROUP_REASON =
  'Rent Manager group "5015 INCOME": its coded subtotal is read as the stated income total (false warning; ledger and NOI unaffected); excluded by ruling 2026-12-21';

export interface FootMismatchExclusion {
  readonly fileHash: string;
  /** sha256 (hex) of each exact excluded detail string. */
  readonly detailHashes: readonly string[];
  readonly reason: string;
}

const FVC_2026_YTD_EXPORT: FootMismatchExclusion = {
  fileHash: '731571b2184e684be2e45f92d5bf07b323bdb0bbdb68bfc2199620fa90e0038c',
  detailHashes: [
    'e8badfa77ea6d688b0daf539d008ebb94e88f15a26db0dda578b961be71d36d9',
    '59c2afc8c4070109d2115f3c4dcc194fce1f7a303e41b77ae330ddea45a6be72',
  ],
  reason: FVC_CODED_GROUP_REASON,
};

export const EXCLUDED_FOOT_MISMATCH: ReadonlyMap<string, FootMismatchExclusion> = new Map([
  ['P&L 2026 YTD -- FVC.xlsx', FVC_2026_YTD_EXPORT], // live import folder (FINANCIALS_DIR in the main checkout's .env)
  ['P&L 2026 1.1-12.21 Rentmanager -- FVC (Sepich).xlsx', FVC_2026_YTD_EXPORT], // default Property Financials folder
]);

// The two INCOME-side detail forms ingest writes (server/warehouse/ingest.ts): the report-level income foot and the
// INCOME section foot. Anything else (expense side, other sections) is never excluded.
const INCOME_FOOT_DETAIL_RE = /^(income foot mismatch: |section foot mismatch \[INCOME\]: )/;

/**
 * True when a foot-mismatch DQ row is the excluded kind: exact file name on the list, the batch's file hash equals the
 * pinned hash, the detail is an INCOME-side foot mismatch, and its sha256 is one of the pinned detail hashes. Pure.
 */
export function isExcludedFootMismatch(
  fileName: string,
  fileHash: string | null,
  detail: string,
  excluded: ReadonlyMap<string, FootMismatchExclusion> = EXCLUDED_FOOT_MISMATCH,
): boolean {
  const entry = excluded.get(fileName);
  if (entry === undefined || fileHash === null || fileHash !== entry.fileHash) return false;
  if (!INCOME_FOOT_DETAIL_RE.test(detail)) return false;
  return entry.detailHashes.includes(createHash('sha256').update(detail, 'utf8').digest('hex'));
}
