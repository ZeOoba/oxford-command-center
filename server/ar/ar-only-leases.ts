// server/ar/ar-only-leases.ts
//
// AR-only (former-tenant) leases. A tenant who has vacated but stays liable for unpaid rent has no
// row on the workbook roster, so its lease id disappears from snapshot.leases on the next parse.
// Three things then break at once: the human-confirmed AR mapping-cache entry for that tenant dangles
// (scripts/reconcile.ts fails), partitionArRows routes the tenant's next AR rows to the
// resolver-less review queue, and deriveArBalances skips the persisted arrears as an orphan, so the
// balance vanishes from every read model. Adding a placeholder roster row was tried (0 SF, $0 rent)
// and was later deleted by hand, which is the failure this module removes the need for.
//
// The registry lives in config/local/ar-only-leases.local.json (gitignored: tenant identities must
// not be committed to this public repo). Shape: { "leases": [ { id, tenantName, company, unit,
// propertyKey, propertyId, note } ] }. An absent file means "no AR-only leases" and every caller
// behaves exactly as it did before this module existed; a present but malformed file throws, naming
// the file, so a typo can never silently drop an attribution.
//
// SCOPE -- read before widening. An AR-only lease is honored ONLY where a previously human-confirmed
// decision or a read model needs the identity:
//   - the reconcile mapping-cache check and the importers' confirmed-mapping validation (validLeaseIds),
//   - the unit-only (Format B) resolver, as an EXPIRED sibling, so a row on a re-let suite downgrades to
//     review instead of auto-writing the former tenant's debt onto the new tenant,
//   - the arBalances join, and through it the collections alerts and the ar-stale notice in
//     src/analytics/conditions.ts, which take an AR-only lease's identity from snapshot.arBalances when
//     its tenantArrears key is not on snapshot.leases (roster first; buckets still from tenantArrears),
//     and resolveInsightPropertyId (src/modules/insights/insights.logic.ts), which takes the alert's
//     property from the same arBalances row (roster first) for property + family dedup.
// NOT covered (display only; no figure changes):
//   - the property page (src/modules/property/property-page-model.ts) matches lease insights by its
//     roster lease ids, so an AR-only collections alert shows in the portfolio alert list only;
//   - the alert's View action opens the lease drawer, which looks the id up on the roster and shows
//     "Record not found" for an AR-only lease.
// A tenantArrears record on neither the roster nor the registry (a malformed registry the snapshot
// writers skip, or an entry retired while a balance remains) still raises no collections alert; the
// ar-stale notice names it as an unmatched record only once it is stale.
// It is NEVER a fresh name-match candidate and NEVER enters snapshot.leases, so rent roll, occupancy,
// NOI, WALT and vacancy figures are untouched. When the roster carries the same id again, the roster
// lease wins everywhere and the registry entry is reported as a collision (stale, safe to remove).
// RETIRING an entry (balance settled or written off): remove it from the registry AND flip the tenant's
// mapping in data/ar-mapping-cache.json to "SKIP" (or delete it) in the same sitting, under both its plain
// key and its "past::" key when it has one. Removing only the
// registry entry leaves the cache mapping dangling, and reconcile fails exactly as it did before.
// FORMAT B NOTE: on a Format B (unit-only) property, an entry acts as an Expired sibling on its suite. A
// unit-only row there goes to review, and that unresolved row exempts the whole report series from
// clear-dropped-leases retraction (server/ar/clear-dropped-leases.ts), the same as an Expired roster row
// does. Retire entries promptly there.

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { UnitLease } from './resolve-by-unit';

export const AR_ONLY_LEASES_REL = 'config/local/ar-only-leases.local.json';

export interface ArOnlyLease {
  id: string;
  tenantName: string;
  company: string | null;
  unit: string | null;
  propertyKey: string;
  propertyId: string | null;
  /** Why the lease is carried AR-only (e.g. "vacated; liable until re-let"). Required so every entry
   *  states its reason. */
  note: string;
}

function str(v: unknown): v is string {
  return typeof v === 'string' && v.trim() !== '';
}

/** Validate a parsed registry. Throws with `source` in the message on any malformed entry. */
export function parseArOnlyLeases(raw: unknown, source: string): ArOnlyLease[] {
  const leases = (raw as { leases?: unknown } | null)?.leases;
  if (!Array.isArray(leases)) throw new Error(`${source}: "leases" must be an array`);
  const seen = new Set<string>();
  return leases.map((e, i) => {
    const r = (e ?? {}) as Record<string, unknown>;
    for (const k of ['id', 'tenantName', 'propertyKey', 'note'] as const) {
      if (!str(r[k])) throw new Error(`${source}: leases[${i}].${k} must be a non-empty string`);
    }
    for (const k of ['company', 'unit', 'propertyId'] as const) {
      if (r[k] !== null && !str(r[k])) throw new Error(`${source}: leases[${i}].${k} must be a non-empty string or null`);
    }
    const id = r['id'] as string;
    if (seen.has(id)) throw new Error(`${source}: duplicate AR-only lease id ${id}`);
    seen.add(id);
    return {
      id,
      tenantName: r['tenantName'] as string,
      company: r['company'] as string | null,
      unit: r['unit'] as string | null,
      propertyKey: r['propertyKey'] as string,
      propertyId: r['propertyId'] as string | null,
      note: r['note'] as string,
    };
  });
}

/** Where the registry is read from. An explicit `root` always reads `<root>/config/local/...` (tests
 *  pass a temp root). With no root, AR_ONLY_LEASES (an absolute or cwd-relative path) overrides the
 *  default, which is how the test suite points every implicit read at an absent file (tests/setup.ts)
 *  so no test can read the live registry. */
export function arOnlyLeasesPath(root?: string, env: NodeJS.ProcessEnv = process.env): string {
  if (root !== undefined) return join(root, AR_ONLY_LEASES_REL);
  const override = env['AR_ONLY_LEASES'];
  return override ? resolve(override) : join(process.cwd(), AR_ONLY_LEASES_REL);
}

/** Read the registry. Absent file → []. Malformed → throws, naming the file. */
export function loadArOnlyLeases(root?: string): ArOnlyLease[] {
  const path = arOnlyLeasesPath(root);
  if (!existsSync(path)) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new Error(`${path}: unreadable (${(e as Error).message})`);
  }
  return parseArOnlyLeases(raw, path);
}

/** Split the registry against the live roster: entries whose id is not on the roster are `active`;
 *  an id the roster carries again is a `collision` and is dropped (the roster lease wins). */
export function arOnlyOutsideRoster(
  arOnly: readonly ArOnlyLease[],
  rosterIds: Iterable<string>,
): { active: ArOnlyLease[]; collisions: string[] } {
  const roster = new Set(rosterIds);
  const active: ArOnlyLease[] = [];
  const collisions: string[] = [];
  for (const l of arOnly) {
    if (roster.has(l.id)) collisions.push(l.id);
    else active.push(l);
  }
  return { active, collisions };
}

/** AR-only leases as dead (Expired, $0) unit-resolution siblings, so resolveByUnit downgrades a
 *  unit-only row on a re-let suite to review. Entries already on the roster, or with no propertyId
 *  (a unit cannot be scoped without one), are omitted. */
export function arOnlyUnitLeases(arOnly: readonly ArOnlyLease[], rosterIds: Iterable<string>): UnitLease[] {
  return arOnlyOutsideRoster(arOnly, rosterIds)
    .active.filter((l): l is ArOnlyLease & { propertyId: string } => l.propertyId !== null)
    .map((l) => ({
      id: l.id,
      unit: l.unit,
      propertyId: l.propertyId,
      status: 'Expired',
      annualRent: 0,
      monthlyRent: 0,
      tenantName: l.tenantName,
    }));
}

/** loadArOnlyLeases for the snapshot WRITERS (Brain refresh/rederive, extract, the drift check): a
 *  malformed registry must not stop a portfolio refresh, so it warns and returns [] (the pre-registry
 *  behavior: the AR-only balance is simply absent from arBalances). The reconcile gate and the AR
 *  importers use the strict loader, so the same typo still fails loudly where attribution is decided. */
export function loadArOnlyLeasesOrWarn(root?: string, warn: (msg: string) => void = console.error): ArOnlyLease[] {
  try {
    return loadArOnlyLeases(root);
  } catch (e) {
    warn(`⚠ AR-only lease registry ignored: ${(e as Error).message}`);
    return [];
  }
}
