// server/ar/import-memory.ts
//
// What one report date settled, kept between sweeps so that two files of one date give the same result
// whether they arrive together or apart (OI-415).
//
//   doubts:   a lease that a report of that date lists but could not read in full, or whose reports of that
//             date disagree. Nothing dated that day may then write or clear it; a newer report settles it.
//   replaced: the balance a lease had before a report of that date first changed it. If a doubt about the
//             same date turns up in a later sweep, a higher old balance comes back, so the order the files
//             arrive in cannot lower it.
//   listings: a lease a report of that date tied a row to but did not write (part of a combined balance,
//             a conflict). It does not freeze the date, but it is evidence the money is owed: only a newer report
//             of its series that omits the tenant may clear the lease.
//   proofs:   each series' newest reports (whole and partial), so a sweep that holds no report of a series
//             can still answer a listing with them, as one sweep holding every report would.
//   halves:   for a balance that sums a current and a past account, what the current one came to. A
//             current-tenants list of the same date is explained by it only if it matches.
//
// Both only ever keep or restore a balance; neither writes a new one. An entry lapses once the lease's record
// is newer than it, or no longer the one the importer wrote (a manual correction).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { renameSyncWithRetry } from '../lib/rename-retry';
import { TenantArrears } from '../../src/contracts/index';
import { asOfMs, sameBuckets } from './resolve-latest';

const Doubt = z.object({ leaseId: z.string(), asOfDate: z.string().datetime(), sourceFile: z.string() });
const Replaced = z.object({ asOfDate: z.string().datetime(), before: TenantArrears.nullable(), after: TenantArrears });
const Buckets = z.object({ d30: z.number(), d60: z.number(), d90: z.number(), d90plus: z.number() });
const Half = z.object({ asOfDate: z.string().datetime(), sourceFile: z.string(), half: Buckets });
const Proof = z.object({
  sourceFile: z.string(),
  asOfDate: z.string().datetime(),
  audience: z.enum(['all', 'current']).optional(),
  /** Covers part of its series: it proves nobody absent, but its SKIP rows and past tenants still hold. */
  partial: z.boolean(),
  hadUnresolvedRow: z.boolean(),
  holdLeaseIds: z.array(z.string()),
  skippedLeaseIds: z.array(z.string()),
});
const MemorySchema = z.object({
  doubts: z.array(Doubt),
  listings: z.array(Doubt),
  proofs: z.array(Proof),
  replaced: z.record(z.string(), Replaced),
  halves: z.record(z.string(), Half),
});
export type RememberedProof = z.infer<typeof Proof>;

export type Doubt = z.infer<typeof Doubt>;
export type ImportMemory = z.infer<typeof MemorySchema>;

export const EMPTY_MEMORY: ImportMemory = { doubts: [], listings: [], proofs: [], replaced: {}, halves: {} };

/** Throws on a file that exists but cannot be read: forgetting a doubt could lower a balance that is owed. */
export function loadMemory(path: string): ImportMemory {
  if (!existsSync(path)) return EMPTY_MEMORY;
  try {
    return MemorySchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch (e) {
    throw new Error(
      `${path} cannot be read (${e instanceof Error ? e.message : String(e)}) — it records which balances a report could not settle, so nothing was imported. Restore it, or move it aside if every report since the last good import has been re-exported.`,
    );
  }
}

export function saveMemory(path: string, memory: ImportMemory): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(memory, null, 2));
  renameSyncWithRetry(tmp, path);
}

/** Is this still the record the importer wrote? A record changed by hand since is a person's ruling. */
export function stillWritten(record: TenantArrears | undefined, wrote: TenantArrears): boolean {
  return record !== undefined && asOfMs(record) === asOfMs(wrote) && (record.sourceFile ?? null) === (wrote.sourceFile ?? null) && sameBuckets(record, wrote);
}

/** Only what can still matter: entries no older than the record they protect. */
export function pruneMemory(memory: ImportMemory, records: Readonly<Record<string, TenantArrears>>): ImportMemory {
  const live = (leaseId: string, iso: string): boolean => {
    const record = records[leaseId];
    return record === undefined || asOfMs(record) <= Date.parse(iso);
  };
  const keep = (list: readonly Doubt[]): Doubt[] => {
    const seen = new Set<string>();
    return list
      .filter((d) => live(d.leaseId, d.asOfDate))
      .filter((d) => {
        const key = `${d.leaseId}|${d.asOfDate}|${d.sourceFile}`;
        return !seen.has(key) && (seen.add(key), true);
      })
      .sort((a, b) => (a.leaseId + a.asOfDate + a.sourceFile < b.leaseId + b.asOfDate + b.sourceFile ? -1 : 1));
  };
  const doubts = keep(memory.doubts);
  const listings = keep(memory.listings);
  const byId = <T>(entries: Array<[string, T]>): Record<string, T> => Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : 1)));
  const replaced = byId(Object.entries(memory.replaced).filter(([id, r]) => stillWritten(records[id], r.after)));
  const halves = byId(
    Object.entries(memory.halves).filter(([id, h]) => records[id]?.sourceFile === h.sourceFile && asOfMs(records[id]!) === Date.parse(h.asOfDate)),
  );
  return { doubts, listings, proofs: memory.proofs, replaced, halves };
}
