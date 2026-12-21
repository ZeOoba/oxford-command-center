// server/warehouse/feed-status.ts
//
// Cross-repo feed status (item 6). One private JSON file per feed under ~/.ora-private/status/
// (override: ORA_FEED_STATUS_DIR, used by tests). The file tells a reader how fresh and healthy a
// feed is, so automation-health-monitor and the daily brief can show one line per feed.
//
// Rules:
//  - Aggregates only: `rows` is a count, `errors` holds short codes with counts. Never tenant
//    names, ids, amounts or deal terms.
//  - A failed run replaces `errors` with that run's codes and leaves `last_success` unchanged. Freshness is judged by
//    readers from `last_success`, never from file mtime.
//  - Writes are atomic (temp file + rename). One writer per feed.
//  - Best effort: a status write failure must never fail or roll back the importer run.
//  - Not the Command Center architecture/status.json work ledger, and not AAOS.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { renameSyncWithRetry } from '../lib/rename-retry';

export const FEED_STATUS_SCHEMA = 'ora.feed-status/1';

export interface FeedStatus {
  schema: typeof FEED_STATUS_SCHEMA;
  feed: string;
  repo: string;
  contract_version: string | null;
  last_success: string | null;
  as_of: string | null;
  rows: number | null;
  stale_after_days: number;
  errors: string[];
}

export function feedStatusDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.ORA_FEED_STATUS_DIR || join(homedir(), '.ora-private', 'status');
}

const FEED_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Reads contract_version from the committed shared contract when present (item 5); null if absent. */
export function readContractVersion(contractPath = join(process.cwd(), 'contracts', 'ora-shared.contract.json')): string | null {
  try {
    const v = (JSON.parse(readFileSync(contractPath, 'utf8')) as { contract_version?: unknown }).contract_version;
    return typeof v === 'string' ? v : null;
  } catch {
    return null;
  }
}

export interface FeedRun {
  feed: string;
  repo: string;
  staleAfterDays: number;
  ok: boolean;
  /** ISO timestamp with offset; defaults to now. */
  at?: string;
  /** Source data date (ISO date). Kept from the previous file when a failed run has none. */
  asOf?: string | null;
  rows?: number | null;
  /** Short codes, e.g. "unmapped-property-id: 3". No identifiers or amounts. */
  errors?: string[];
  contractVersion?: string | null;
}

/** Local calendar date (YYYY-MM-DD), the same clock as last_success. */
export function localDate(d = new Date()): string {
  return localIso(d).slice(0, 10);
}

function localIso(d = new Date()): string {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const pad = (n: number) => String(Math.trunc(Math.abs(n))).padStart(2, '0');
  const base = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 19);
  return `${base}${sign}${pad(off / 60)}:${pad(off % 60)}`;
}

/** Writes the feed file. Returns the path written, or null when the write failed (never throws). */
export function writeFeedStatus(run: FeedRun, dir: string = feedStatusDir()): string | null {
  if (!FEED_NAME.test(run.feed)) return null;
  try {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${run.feed}.json`);
    let prev: Partial<FeedStatus> = {};
    if (existsSync(path)) {
      try { prev = JSON.parse(readFileSync(path, 'utf8')) as Partial<FeedStatus>; } catch { prev = {}; }
    }
    const errors = (run.errors ?? []).map((e) => String(e).slice(0, 200));
    const next: FeedStatus = {
      schema: FEED_STATUS_SCHEMA,
      feed: run.feed,
      repo: run.repo,
      contract_version: run.contractVersion ?? prev.contract_version ?? null,
      last_success: run.ok ? (run.at ?? localIso()) : (prev.last_success ?? null),
      as_of: run.ok ? (run.asOf ?? null) : (prev.as_of ?? null),
      rows: run.ok ? (run.rows ?? null) : (prev.rows ?? null),
      stale_after_days: run.staleAfterDays,
      errors: run.ok ? errors : (errors.length ? errors : ['run-failed']),
    };
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
    renameSyncWithRetry(tmp, path);
    return path;
  } catch {
    return null;
  }
}
