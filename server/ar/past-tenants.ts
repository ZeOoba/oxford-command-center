// server/ar/past-tenants.ts
//
// Rules for the past tenants a Rent Manager "All tenants" export lists (names marked "*", OI-415).
// Three ways they could corrupt collections data, and the rule for each:
//
//   1. A past tenant's debt written onto a LIVE lease. Former and current accounts often share a name
//      (a tenant who moved suites, a re-let under a similar entity), so a name match proves nothing. A
//      past row is written only through a human-confirmed mapping to a lease that has itself ended;
//      everything else goes to review.
//   2. A past tenant's balance cleared because it is "absent". A CURRENT-tenants report omits every past
//      tenant by design, so it proves nothing about a lease that has ended. An ALL-tenants report does
//      list them, but a row nobody has mapped might be the very lease about to be cleared, under another
//      name. Such a row holds only the leases it could be (same unit, similar name, or an identity we do
//      not have), not the whole series: these exports carry dozens of years-old past rows, and one
//      series-wide hold would mean no paid-off tenant ever clears. A durable SKIP or mapping in
//      the AR mapping cache settles the row and releases the hold; a SKIP row that still owes
//      keeps holding the leases it names (skipped-rows.ts). Past rulings have their own keys
//      ("past::<name>"): a plain-name ruling governs the CURRENT tenant of that name, so one shared key
//      would drop or redirect a live tenant's balance. A plain-name ruling still counts for a past row
//      when no current tenant in the report has the name: a ruled tenant who then moved out.
//   3. A past account's balance overwritten. A lease reached from both a current and a past account
//      owes the sum, but the next current-tenants report prints only the current half
//      (plan-arrears-writes.ts).
//
// A hold outlives its sweep: all-tenants-evidence.ts keeps the unsettled rows.

import { cacheKey, pastCacheKey } from './mapping-cache';
import { matchTenantToLease } from './match-tenant';
import { mergeByLease, type MergedRow } from './merge-buckets';
import { expandUnitTokens } from './resolve-by-unit';
import type { ArReviewRow } from './partition-confidence';
import type { RentManagerRow, ReportAudience } from './rent-manager-delinquency';

export interface RosterLease {
  id: string;
  tenantName: string;
  company: string | null;
  unit: string | null;
  /** False for a lease that has ended (isDeadLease) or is carried AR-only for a former tenant. */
  live: boolean;
}

/** A past row nobody has settled. `ruledLeaseId` is the lease a person tied it to when the importer could
 *  not write there (the lease is live, or the row's charges do not add up). */
export type UnresolvedPastRow = RentManagerRow & { ruledLeaseId?: string };

export interface PastPartition {
  write: MergedRow[];
  review: ArReviewRow[];
  skipped: number;
  /** The rows behind `skipped` (skipped-rows.ts). */
  skippedRows: RentManagerRow[];
  /** The rows behind `review`, kept whole (with unit) for leasesNotProvenPaid. */
  unresolved: UnresolvedPastRow[];
}

export function partitionPastTenantRows(
  rows: readonly RentManagerRow[],
  cacheEntries: Readonly<Record<string, string>>,
  roster: readonly RosterLease[],
  /** Names on the current rows of the whole file, every series of it. */
  currentTenants: readonly string[],
): PastPartition {
  const currentKeys = new Set(currentTenants.map(cacheKey));
  const ruling = (k: string): string | undefined => (Object.hasOwn(cacheEntries, k) ? cacheEntries[k] : undefined);
  const liveById = new Map(roster.map((l) => [l.id, l.live] as const));
  const write: Array<{ leaseId: string; arrears: { d30: number; d60: number; d90: number; d90plus: number }; tenant: string }> = [];
  const review: ArReviewRow[] = [];
  const unresolved: UnresolvedPastRow[] = [];
  const skippedRows: RentManagerRow[] = [];
  for (const row of rows) {
    const { tenant, property, d30, d60, d90, d90plus } = row;
    const key = pastCacheKey(tenant);
    const plain = cacheKey(tenant);
    const cached = ruling(key) ?? (currentKeys.has(plain) ? undefined : ruling(plain));
    if (cached === 'SKIP') {
      skippedRows.push(row);
      continue;
    }
    if (cached !== undefined && liveById.get(cached) === false && !row.untied) {
      write.push({ leaseId: cached, arrears: { d30, d60, d90, d90plus }, tenant });
      continue;
    }
    const why =
      cached === undefined
        ? 'no confirmed mapping'
        : liveById.get(cached) === false
          ? `mapped to ${cached}, but its charges do not add up to its printed subtotal`
          : liveById.has(cached)
            ? `mapped to ${cached}, which is a live lease`
            : `mapped to ${cached}, which is not in the lease roster`;
    unresolved.push(cached === undefined ? row : { ...row, ruledLeaseId: cached });
    review.push({
      tenant,
      property,
      d30,
      d60,
      d90,
      d90plus,
      proposedLeaseId: cached ?? null,
      proposedCandidate: null,
      confidence: 'none',
      ambiguous: false,
      reason: `past tenant on an all-tenants export (${why}) — set "${key}" in the AR mapping cache to the ended lease's id, or to SKIP if it is no lease of ours (while the row still owes, a SKIP keeps the last balance of any lease of that name)`,
    });
  }
  // A lease with one unsettled account gets no write from the others: their sum would be too low.
  const incomplete = new Set(unresolved.map((r) => r.ruledLeaseId));
  return { write: mergeByLease(write.filter((w) => !incomplete.has(w.leaseId))), review, skipped: skippedRows.length, skippedRows, unresolved };
}

/** A token the two sides can be compared on: a suite ("B", "A12", "2802") or a known named space. Any
 *  other word may be another name for the same space, so it is not comparable. */
const COMPARABLE_UNIT_RE = /^(?:[A-Z]{0,2}\d{1,5}|[A-Z]|BILLBOARD)$/;

/** The unit's tokens, or null when the label names no particular unit ("<Multi>", blank) or cannot be
 *  read as one. "10 Sample Rd #B" is suite B: the portal prints the street address before the "#". */
function unitTokens(unit: string | null | undefined): Set<string> | null {
  if (!unit || /multi/i.test(unit)) return null;
  if (unit.indexOf('#') !== unit.lastIndexOf('#')) return null; // several suites in one label
  const label = unit.slice(unit.lastIndexOf('#') + 1).replace(/^\s*(?:suite|ste|units?)\b\.?\s*/i, '');
  const range = label.match(/^\s*(\d{1,5})\s*[-–]\s*(\d{1,5})\s*$/);
  if (range) {
    const [lo, hi] = [Number(range[1]), Number(range[2])];
    return hi < lo || hi - lo > 200 ? null : new Set(Array.from({ length: hi - lo + 1 }, (_, i) => String(lo + i)));
  }
  if (/\d\s*[-–]|\b[A-Z]\s*[-–]\s*[A-Z]\b/i.test(label)) return null; // a letter range, or one mixed with other units
  const tokens = [...expandUnitTokens(label)].filter((t) => t !== '').map((t) => t.replace(/^0+(?=\d+$)/, ''));
  return tokens.length > 0 && tokens.every((t) => COMPARABLE_UNIT_RE.test(t)) ? new Set(tokens) : null;
}

/** 'unknown' when either label cannot be read as a unit. */
export function compareUnits(x: string | null | undefined, y: string | null | undefined): 'same' | 'different' | 'unknown' {
  const a = unitTokens(x);
  const b = unitTokens(y);
  if (a === null || b === null) return 'unknown';
  return [...a].some((t) => b.has(t)) ? 'same' : 'different';
}

/** Could this unmapped past row be this lease? Unknown on either side counts as yes. */
function couldBe(row: RentManagerRow, lease: RosterLease): boolean {
  if (compareUnits(row.unit, lease.unit) !== 'different') return true;
  return matchTenantToLease(row.tenant, [lease]).leaseId !== null;
}

/** Of `leaseIds`, those this report cannot prove paid even though it does not list them. */
export function leasesNotProvenPaid(
  report: { audience: ReportAudience; unresolvedPast: readonly UnresolvedPastRow[] },
  leaseIds: readonly string[],
  roster: readonly RosterLease[],
): Set<string> {
  const byId = new Map(roster.map((l) => [l.id, l] as const));
  return new Set(
    leaseIds.filter((id) => {
      const lease = byId.get(id);
      if (report.audience === 'current' && !lease?.live) return true;
      return report.unresolvedPast.some((row) => row.ruledLeaseId === id || lease === undefined || couldBe(row, lease));
    }),
  );
}
