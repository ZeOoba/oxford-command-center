// server/sources/notion-recorded-sales.ts
//
// READ-ONLY reader for the ora-county-sales-monitor's two Notion databases (Comps, Coverage). Mirrors the
// request shape of notion-deals.ts (data-source discovery, /data_sources/{id}/query, bearer token) but is
// stricter on completeness: ANY failure (HTTP error, timeout, truncation by the page bound, a 429 that does
// not clear) fails the WHOLE pull, so the importer never sees a partial set and never soft-retires live rows.
// Writes nothing to Notion: only POST /data_sources/{id}/query and GET /databases/{id}.
//
// A quota/rate-limit failure is reported distinctly (`quota: true`) so the caller can leave the warehouse
// untouched and try again later instead of retrying in a loop (notion-quota-fallback doctrine).
import type { NotionPageLike } from '../warehouse/recorded-sales';

const NOTION = 'https://api.notion.com/v1';
const NOTION_VERSION = process.env.NOTION_VERSION ?? '2025-09-03';
const TIMEOUT_MS = 20_000;
const PAGE_SIZE = 100;
/** Hitting this with has_more still true is a truncation and fails the pull. 200 pages = 20,000 rows. */
const MAX_PAGES = 200;
/** The monitor's own pacer is 4 req/s; stay at or below it. */
const PACE_MS = 260;
const MAX_429_RETRIES = 2;
const MAX_RETRY_AFTER_S = 30;

export type RecordedPull =
  | { ok: true; comps: NotionPageLike[]; coverage: NotionPageLike[] }
  | { ok: false; quota: boolean; error: string };

export interface PullOptions {
  token: string;
  compsDb: string;
  coverageDb: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

class PullError extends Error {
  constructor(message: string, readonly quota = false) { super(message); }
}

const headers = (token: string) => ({ authorization: `Bearer ${token}`, 'notion-version': NOTION_VERSION, 'content-type': 'application/json' });

async function call(o: Required<Pick<PullOptions, 'fetchImpl' | 'sleep'>> & { token: string }, url: string, init: RequestInit): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    const res = await o.fetchImpl(url, { ...init, headers: headers(o.token), signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.ok) return res.json();
    if (res.status === 429) {
      const wait = Number(res.headers.get('retry-after') ?? '');
      if (attempt >= MAX_429_RETRIES || !Number.isFinite(wait) || wait > MAX_RETRY_AFTER_S) {
        throw new PullError('Notion rate limit / quota reached (429); nothing was imported', true);
      }
      await o.sleep(Math.max(wait, 1) * 1000);
      continue;
    }
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    // Notion reports exhausted usage quotas as 403/402 with a quota message on some plans.
    throw new PullError(`Notion ${res.status}: ${detail}`, /quota|usage limit/i.test(detail));
  }
}

async function dataSourceIds(o: Parameters<typeof call>[0], db: string): Promise<string[]> {
  const j = (await call(o, `${NOTION}/databases/${db}`, { method: 'GET' })) as { data_sources?: Array<{ id?: string }> };
  const ids = (j.data_sources ?? []).map((d) => d.id).filter((x): x is string => !!x);
  if (!ids.length) throw new PullError(`Notion database ${db.slice(0, 8)}… has no data sources`);
  return ids;
}

async function queryAll(o: Parameters<typeof call>[0], db: string): Promise<NotionPageLike[]> {
  const out = new Map<string, NotionPageLike>();
  for (const ds of await dataSourceIds(o, db)) {
    let cursor: string | undefined;
    let done = false;
    for (let i = 0; i < MAX_PAGES; i++) {
      await o.sleep(PACE_MS);
      const j = (await call(o, `${NOTION}/data_sources/${ds}/query`, {
        method: 'POST',
        body: JSON.stringify(cursor ? { page_size: PAGE_SIZE, start_cursor: cursor } : { page_size: PAGE_SIZE }),
      })) as { results?: NotionPageLike[]; has_more?: boolean; next_cursor?: string };
      for (const p of j.results ?? []) out.set(p.id ?? `anon-${out.size}`, p);
      if (j.has_more && !j.next_cursor) throw new PullError('Notion said more pages exist but gave no cursor; refusing a partial import');
      if (!j.has_more) { done = true; break; }
      cursor = j.next_cursor;
    }
    if (!done) throw new PullError(`Notion pull truncated at ${MAX_PAGES} pages; refusing a partial import`);
  }
  return [...out.values()];
}

/** Pull both databases completely, or fail as a whole. Never throws. */
export async function pullRecordedSales(opts: PullOptions): Promise<RecordedPull> {
  const o = { token: opts.token, fetchImpl: opts.fetchImpl ?? fetch, sleep: opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))) };
  try {
    const comps = await queryAll(o, opts.compsDb);
    const coverage = await queryAll(o, opts.coverageDb);
    return { ok: true, comps, coverage };
  } catch (e) {
    if (e instanceof PullError) return { ok: false, quota: e.quota, error: e.message };
    return { ok: false, quota: false, error: `Notion pull failed: ${e instanceof Error ? e.message : String(e)}` };
  }
}
