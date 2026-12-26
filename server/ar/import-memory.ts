// server/ar/import-memory.ts
//
// The leases a report date could not settle, kept between sweeps so that two files of one date cannot change a
// balance by arriving apart (OI-415).
//
//   doubts: a lease that a report of that date lists but could not read in full, or whose reports of that date
//           disagree (with each other, or with the record already on file for that date). Nothing dated that day
//           may then write or clear it, whichever file arrives or arrives again; a report with a later as-of date
//           settles it.
//   listings: a lease a report of that date tied a row to but did not write (part of a combined balance, a
//           conflict). It does not freeze the date, but it says money is owed: the lease is not cleared until a
//           newer report of that row's own series omits the tenant.
//   holds:    a report whose rows include one in review (it might be any tenant of its series) or an owing SKIP
//           row naming leases. It can never prove anyone paid; it only stops a clear of that date, as it would
//           in one sweep, until a newer whole all-tenants report of its series is imported. An undated
//           report's hold cannot be dated: its file stays in the inbox and is read again each sweep.
//
// Nothing else is carried between sweeps (Gabriel, 2026-12-14: hold, don't combine). Both only ever keep a
// balance; neither writes one. An entry lapses once the lease's record is newer than it.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { renameSyncWithRetry } from '../lib/rename-retry';
import type { TenantArrears } from '../../src/contracts/index';
import { isReportDate } from '../../src/lib/as-of-date';
import { asOfMs } from './resolve-latest';

/** An as-of date in a saved file. One that no report can have would outrank every genuine report. */
export const savedReportDate = z
  .string()
  .datetime()
  .refine((v) => isReportDate(v), 'not a date a report can have: outside 2000-2099, or in the future');

const Doubt = z.object({ leaseId: z.string(), asOfDate: savedReportDate, sourceFile: z.string() });
const Hold = z.object({ sourceFile: z.string(), asOfDate: savedReportDate, hadUnresolvedRow: z.boolean(), skippedLeaseIds: z.array(z.string()) });
// Older files of this branch lack a list: a missing list only loses holds, so it loads as empty.
const MemorySchema = z.object({ doubts: z.array(Doubt), listings: z.array(Doubt).default([]), holds: z.array(Hold).default([]) });

export type Doubt = z.infer<typeof Doubt>;
export type ReportHold = z.infer<typeof Hold>;
export type ImportMemory = z.infer<typeof MemorySchema>;

export const EMPTY_MEMORY: ImportMemory = { doubts: [], listings: [], holds: [] };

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

/** Only the doubts and listings that can still matter: none older than the lease's record. Deduplicated and
 *  sorted. Holds are pruned by the sweep, which knows each series' newest report. */
export function pruneMemory(memory: ImportMemory, records: Readonly<Record<string, TenantArrears>>): ImportMemory {
  const keep = (list: readonly Doubt[]): Doubt[] => {
    const seen = new Set<string>();
    return list
      .filter((d) => {
        const record = records[d.leaseId];
        return record === undefined || asOfMs(record) <= Date.parse(d.asOfDate);
      })
      .filter((d) => {
        const key = `${d.leaseId}|${d.asOfDate}|${d.sourceFile}`;
        return !seen.has(key) && (seen.add(key), true);
      })
      .sort((a, b) => (a.leaseId + a.asOfDate + a.sourceFile < b.leaseId + b.asOfDate + b.sourceFile ? -1 : 1));
  };
  return { doubts: keep(memory.doubts), listings: keep(memory.listings), holds: memory.holds };
}
