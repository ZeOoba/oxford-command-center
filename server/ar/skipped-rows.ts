// server/ar/skipped-rows.ts
//
// A cached SKIP means "never write this name's balance to a lease". It does not mean the tenant paid: the
// row is still on the report, still owing. A report therefore cannot clear a lease one of its SKIP rows
// names, although the row itself is dropped.
//
// The hold is per lease, not per series. A SKIP stands forever, and one for a name that is no tenant of ours
// reappears on every export, so a series-wide hold would stop the series from ever clearing
// (clear-dropped-leases.ts, SweepReportInfo.hadUnresolvedRow). For the same reason one shared word is not a
// match: it would freeze a paid-off tenant for as long as the SKIP stands. The importer lists the owing SKIP
// rows that matched nothing, so a wrong clear is never silent.
//
// A past account on an all-tenants export is remembered between sweeps (all-tenants-evidence.ts). A current
// row is not: an older export imported after a newer one can still clear the lease the newer one named.

import { matchTenantToLease } from './match-tenant';
import { compareUnits, type RosterLease } from './past-tenants';

export interface SkippedRow {
  tenant: string;
  d30: number;
  d60: number;
  d90: number;
  d90plus: number;
  /** Rent Manager exports only. */
  unit?: string | null;
  pastTenant?: boolean;
  /** Some charges were lost in reading, so the sum proves nothing. */
  untied?: boolean;
}

const PAST_PREFIX = /^\s*\(past\)\s*/i;

export const rowTotal = (r: Pick<SkippedRow, 'd30' | 'd60' | 'd90' | 'd90plus'>): number => r.d30 + r.d60 + r.d90 + r.d90plus;
export const rowOwes = (r: SkippedRow): boolean => r.untied === true || Math.round(rowTotal(r) * 100) > 0;

/** Of `leaseIds`, those an owing SKIP row names, with the rows that name them. A row names a lease by a strong
 *  match on its tenant, its company, a name the mapping cache points at it, or its id when the roster no
 *  longer has it. A current row also names the live lease of its own suite: a name that needed a ruling often
 *  looks nothing like the roster's. A past account in another suite is not the live lease of that name. */
export function leasesNamedBySkips<R extends SkippedRow>(
  rows: readonly R[],
  leaseIds: readonly string[],
  roster: readonly RosterLease[],
  cacheEntries: Readonly<Record<string, string>>,
): Map<string, R[]> {
  const owing = rows.filter(rowOwes);
  const named = new Map<string, R[]>();
  if (owing.length === 0) return named;
  const byId = new Map(roster.map((l) => [l.id, l] as const));
  const aliases = new Map<string, string[]>();
  for (const [key, id] of Object.entries(cacheEntries)) aliases.set(id, [...(aliases.get(id) ?? []), key.replace(/^past::/, '')]);
  for (const id of leaseIds) {
    const lease = byId.get(id);
    const names = [...(lease ? [lease.tenantName, lease.company] : [id]), ...(aliases.get(id) ?? [])];
    const candidates = names.filter((n): n is string => !!n).map((tenantName) => ({ id, tenantName, company: null }));
    const hits = owing.filter((row) => {
      const past = row.pastTenant === true || PAST_PREFIX.test(row.tenant);
      const suite = compareUnits(row.unit, lease?.unit);
      if (!past && lease?.live && suite === 'same') return true;
      if (past && lease?.live && suite === 'different') return false;
      const { confidence } = matchTenantToLease(row.tenant.replace(PAST_PREFIX, ''), candidates);
      return confidence === 'exact' || confidence === 'high';
    });
    if (hits.length > 0) named.set(id, hits);
  }
  return named;
}
