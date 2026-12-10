// server/ar/derive-ar-balances.ts
//
// Projects the per-lease `tenantArrears` record into the denormalized `arBalances[]` read model
// (contract: ArBalance). Each entry joins a lease's arrears buckets to its tenant/property
// identity, so flat-JSON consumers — chiefly the daily brief's Section 4c (collections) — can read
// AR without doing a leaseId→lease lookup themselves. Pure; no I/O.
//
// Called from applyOverlay (server/overlay.ts) so arBalances is recomputed on every derive and can
// never drift from tenantArrears. Empty tenantArrears → [].

import type { Lease } from '../../src/contracts/lease';
import type { ArBalance, TenantArrears } from '../../src/contracts/quickbooks';
import type { ArOnlyLease } from './ar-only-leases';

/**
 * Build arBalances[] from the tenantArrears map and the lease list.
 *
 * - total = d30 + d60 + d90 + d90plus.
 * - Sorted worst-first: total desc, then tenantName asc for a stable tie-break.
 * - Orphan arrears (a leaseId with no matching lease) are SKIPPED: an unattributable balance is
 *   not actionable in the brief, and the import validates leaseId against the live snapshot, so
 *   this should not occur — skipping beats emitting an identity-less row.
 * - All-zero entries are KEPT: a written all-zero record means "checked, current", which is
 *   distinct from an absent entry ("no AR data"). Consumers filter `total > 0` when they want
 *   only live delinquencies.
 * - `arOnlyLeases` (server/ar/ar-only-leases.ts) supply the identity of a former tenant who vacated
 *   but still owes rent and so has no roster lease. They are a join fallback only: a roster lease
 *   with the same id always wins.
 */
export function deriveArBalances(
  leases: readonly Lease[],
  tenantArrears: Readonly<Record<string, TenantArrears>>,
  arOnlyLeases: readonly ArOnlyLease[] = [],
): ArBalance[] {
  // Guard a nullish leases array: applyOverlay historically tolerated a base snapshot without a
  // populated leases list, and this projection must not newly break that. No leases → no join → [].
  const byId = new Map<string, Pick<Lease, 'tenantName' | 'company' | 'unit' | 'propertyKey' | 'propertyId'>>(
    (leases ?? []).map((l) => [l.id, l]),
  );
  for (const l of arOnlyLeases) if (!byId.has(l.id)) byId.set(l.id, l);
  const out: ArBalance[] = [];
  for (const [leaseId, a] of Object.entries(tenantArrears)) {
    const lease = byId.get(leaseId);
    if (!lease) continue; // orphan — unattributable, skip
    out.push({
      leaseId,
      tenantName: lease.tenantName,
      company: lease.company,
      unit: lease.unit,
      propertyKey: lease.propertyKey,
      propertyId: lease.propertyId,
      d30: a.d30,
      d60: a.d60,
      d90: a.d90,
      d90plus: a.d90plus,
      total: a.d30 + a.d60 + a.d90 + a.d90plus,
      asOfDate: a.asOfDate ?? null,
      sourceFile: a.sourceFile ?? null,
    });
  }
  // leaseId is the final, unique tie-break so the order is total: two rows with the same total and
  // tenantName (a tenant with two leases, or a former suite carried AR-only next to its current one)
  // must not take their order from tenantArrears key insertion order, which differs by writer.
  out.sort((x, y) => y.total - x.total || x.tenantName.localeCompare(y.tenantName) || (x.leaseId < y.leaseId ? -1 : x.leaseId > y.leaseId ? 1 : 0));
  return out;
}
