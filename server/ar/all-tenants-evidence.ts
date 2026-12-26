// server/ar/all-tenants-evidence.ts
//
// What the last all-tenants exports said about past tenants nobody has ruled on, or ruled SKIP, kept between
// sweeps.
//
// An all-tenants export can list a past tenant who may be the very lease about to be cleared
// (past-tenants.ts), so that lease is HELD. The export is archived after its sweep, and the next file is
// usually a current-tenants one, which cannot see past tenants. Without this record it would clear the
// balance one sweep after the importer refused to.
//
// Evidence only ever holds a lease; it never clears or writes one. The rows are judged again on every
// sweep against the current mapping cache, so a ruling releases the hold (a SKIP keeps the leases
// the row names, skipped-rows.ts). A newer FULL all-tenants export
// of the series replaces everything older.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { renameSyncWithRetry } from '../lib/rename-retry';
import { reportSeriesKey } from './clear-dropped-leases';
import { savedReportDate } from './import-memory';

const RowSchema = z.object({
  tenant: z.string(),
  property: z.string().nullable(),
  d30: z.number(),
  d60: z.number(),
  d90: z.number(),
  d90plus: z.number(),
  unit: z.string().optional(),
  pastTenant: z.literal(true).optional(),
  untied: z.literal(true).optional(),
});

const EvidenceSchema = z.object({
  /** The report's provenance label, which carries its series. */
  sourceFile: z.string(),
  asOfDate: savedReportDate,
  /** False when the export covers part of its series or misses its printed totals: it does not replace
   *  older evidence. */
  full: z.boolean(),
  unresolvedPast: z.array(RowSchema),
  /** Current tenants of the same report that share a name with one of those rows: a plain-name ruling
   *  belongs to them, not to the past tenant. */
  currentNamesakes: z.array(z.string()),
});
export type AllTenantsEvidence = z.infer<typeof EvidenceSchema>;

/** Throws on a file that exists but cannot be read: guessing "no holds" could clear a balance that is owed. */
export function loadEvidence(path: string): AllTenantsEvidence[] {
  if (!existsSync(path)) return [];
  try {
    return z.array(EvidenceSchema).parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch (e) {
    throw new Error(
      `${path} cannot be read (${e instanceof Error ? e.message : String(e)}) — it records which balances must not be cleared, so nothing was imported. Restore it, or move it aside and re-import the latest "All tenants" exports.`,
    );
  }
}

/** Prior evidence plus this sweep's, keeping per series only what no newer full export has replaced. */
export function mergeEvidence(prior: readonly AllTenantsEvidence[], fresh: readonly AllTenantsEvidence[]): AllTenantsEvidence[] {
  const bySource = new Map([...prior, ...fresh].map((e) => [e.sourceFile, e] as const));
  const time = (e: AllTenantsEvidence): number => new Date(e.asOfDate).getTime();
  const newestFull = new Map<string, number>();
  for (const e of bySource.values()) {
    const key = reportSeriesKey(e.sourceFile);
    if (e.full) newestFull.set(key, Math.max(newestFull.get(key) ?? -Infinity, time(e)));
  }
  return [...bySource.values()]
    .filter((e) => (e.full || e.unresolvedPast.length > 0) && time(e) >= (newestFull.get(reportSeriesKey(e.sourceFile)) ?? -Infinity))
    .sort((a, b) => (a.sourceFile < b.sourceFile ? -1 : 1));
}

export function saveEvidence(path: string, evidence: readonly AllTenantsEvidence[]): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(evidence, null, 2));
  renameSyncWithRetry(tmp, path);
}
