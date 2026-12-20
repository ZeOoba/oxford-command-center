// server/warehouse/recorded-sales.ts
//
// Recorded county industrial sales mirrored READ-ONLY from the ora-county-sales-monitor's Notion databases
// (Comps -> recorded_sales, Coverage -> recorded_sales_coverage; migration 041). DISPLAY-ONLY: nothing here
// feeds an engine, score, grader or capital-allocation path. server/ai/comps.ts reads it to label comps
// "recorded" next to the web-researched ones.
//
// RULES (the monitor's doctrine, restated where they gate what we show):
//   - transaction_key is the monitor's `Comp Key` verbatim (`County|Parcel|SaleDate|Price`). Never re-derived,
//     never reformatted: a different format would duplicate every row. County labels are never renamed.
//   - A row is PRICE EVIDENCE only when it has a real price and carries none of LATE-POSTED, NONARMS,
//     CONTRACT-SALE, ORA-AFFILIATED. Ineligible rows are stored (the audit trail) but never shown as a price.
//     NO PUBLIC SALE PRICE counties have no priced rows at all; their coverage row says so.
//   - A pull must be COMPLETE (every page of both databases) or nothing is written: a partial pull would
//     soft-retire live rows. A quota/429 failure is reported as such and leaves the warehouse untouched.
//   - Buyer and seller names are not read or stored.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WarehouseDb } from './db';
import { isIsoCalendarDate } from './placeholder-data';

export const COVERAGE_STATUSES = ['OK', 'WARN', 'ERROR', 'NO PUBLIC SALE PRICE', 'SOURCE UNAVAILABLE'] as const;
export type CoverageStatus = (typeof COVERAGE_STATUSES)[number];

/** Monitor flags that make a row unusable as price evidence (the monitor blanks $/SF for the same ones). */
export const NON_EVIDENCE_FLAGS: ReadonlySet<string> = new Set(['LATE-POSTED', 'NONARMS', 'CONTRACT-SALE', 'ORA-AFFILIATED']);

/** A coverage row older than this reads as a stale feed (the monitor runs weekly). */
export const COVERAGE_STALE_DAYS = 14;
/** Comps older than this are not surfaced for a deal. */
export const RECORDED_WINDOW_MONTHS = 18;

export interface RecordedSaleRow {
  transactionKey: string;
  county: string;
  state: string | null;
  market: string | null;
  parcelId: string | null;
  address: string;
  saleDate: string;
  salePrice: number | null;
  buildingSf: number | null;
  pricePsf: number | null;
  sfSource: string | null;
  flags: string[];
  parcelCount: number | null;
  source: string | null;
  firstSeen: string | null;
  lastSynced: string | null;
}

export interface CoverageRow {
  county: string;
  state: string | null;
  market: string | null;
  status: CoverageStatus;
  runDate: string;
  windowStart: string | null;
  rawRows: number | null;
  transactions: number | null;
  cleanPsfRows: number | null;
  nonarmsRows: number | null;
  medianPsf: number | null;
  newestSaleDate: string | null;
  newestEntryDate: string | null;
  notes: string | null;
}

export interface Rejected { index: number; reason: string }

/**
 * County label -> the monitor's market label, mirrored from ora-county-sales-monitor (src/counties/*.ts and
 * TIER_C in src/index.ts). The Coverage database has no Market column, so coverage rows take their market
 * from here; a county missing from this map yields a null market and is reported by the importer.
 * Labels are frozen by the monitor; the shared contract's county_labels is the drift check.
 */
export const COUNTY_MARKET: Readonly<Record<string, string>> = {
  Franklin: 'Columbus OH',
  Hamilton: 'Cincinnati OH',
  'Baltimore County': 'Maryland (Baltimore metro)',
  Cook: 'Chicago–Greater Cook County IL',
  Polk: 'Des Moines IA',
  'Marion IN': 'Indianapolis IN',
  'Hamilton IN': 'Indianapolis IN',
  'Boone IN': 'Indianapolis IN',
  'Hendricks IN': 'Indianapolis IN',
  'Johnson IN': 'Indianapolis IN',
  'Hancock IN': 'Indianapolis IN',
  Warren: 'Cincinnati OH',
  Johnson: 'Kansas City',
  Platte: 'Kansas City',
  Kent: 'Grand Rapids MI',
};

// ── Notion property readers (tolerant of absent properties; never throw) ─────────────────────────

export interface NotionPageLike { id?: string; properties?: Record<string, unknown> }
type Props = Record<string, unknown>;
const prop = (p: Props, name: string): Record<string, unknown> | null => {
  const v = p[name];
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
};
const textOf = (arr: unknown): string => (Array.isArray(arr) ? arr.map((t) => String((t as { plain_text?: unknown })?.plain_text ?? '')).join('') : '');
const title = (p: Props, n: string): string | null => { const t = textOf(prop(p, n)?.title).trim(); return t || null; };
const richText = (p: Props, n: string): string | null => { const t = textOf(prop(p, n)?.rich_text).trim(); return t || null; };
const select = (p: Props, n: string): string | null => {
  const s = prop(p, n)?.select as { name?: unknown } | null | undefined;
  return s && typeof s.name === 'string' && s.name.trim() ? s.name.trim() : null;
};
const multi = (p: Props, n: string): string[] => {
  const m = prop(p, n)?.multi_select;
  return Array.isArray(m) ? m.map((o) => String((o as { name?: unknown })?.name ?? '').trim()).filter(Boolean) : [];
};
const num = (p: Props, n: string): number | null => {
  const v = prop(p, n)?.number;
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
};
const date = (p: Props, n: string): string | null => {
  const d = prop(p, n)?.date as { start?: unknown } | null | undefined;
  return d && typeof d.start === 'string' ? d.start.slice(0, 10) : null;
};

const pos = (v: number | null): number | null => (v !== null && v > 0 ? v : null);
const isIso = (s: string | null): s is string => s !== null && isIsoCalendarDate(s);

// ── Parsers ──────────────────────────────────────────────────────────────────────────────────────

/** Notion Comps pages -> rows. A malformed row is rejected and reported, never stored or auto-fixed. */
export function parseCompsPages(pages: NotionPageLike[]): { rows: RecordedSaleRow[]; rejected: Rejected[]; conflicts: string[] } {
  const rejected: Rejected[] = [];
  const byKey = new Map<string, { row: RecordedSaleRow; index: number }[]>();
  const badKeys = new Set<string>(); // keys whose page was rejected: a stored row under such a key can no longer be trusted
  pages.forEach((page, index) => {
    const p = (page.properties ?? {}) as Props;
    const key = richText(p, 'Comp Key');
    const county = select(p, 'County');
    const address = title(p, 'Property Address');
    const saleDate = date(p, 'Sale Date');
    if (!key) return void rejected.push({ index, reason: 'missing Comp Key' });
    const bad = (reason: string): void => { badKeys.add(key); rejected.push({ index, reason }); };
    if (!county) return bad(`missing County (${key})`);
    if (!key.startsWith(`${county}|`)) return bad(`Comp Key does not start with its County label (${county})`);
    if (!address) return bad(`missing Property Address (${key})`);
    if (!isIso(saleDate)) return bad(`Sale Date is not a strict ISO calendar date (${key})`);
    const price = pos(num(p, 'Sale Price'));
    const sf = pos(num(p, 'Building SF'));
    const parcelCount = num(p, 'Parcel Count');
    const flags = [...new Set(multi(p, 'Flags'))].sort();
    const row: RecordedSaleRow = {
      transactionKey: key, county, state: select(p, 'State'), market: select(p, 'Market'),
      parcelId: richText(p, 'Parcel ID'), address, saleDate, salePrice: price, buildingSf: sf,
      pricePsf: pos(num(p, 'Price PSF')), sfSource: select(p, 'SF Source'), flags,
      parcelCount: parcelCount !== null && Number.isInteger(parcelCount) ? parcelCount : null,
      source: richText(p, 'Source'), firstSeen: date(p, 'First Seen'), lastSynced: date(p, 'Last Synced'),
    };
    const copies = byKey.get(key);
    if (copies) copies.push({ row, index }); else byKey.set(key, [{ row, index }]);
  });
  // A key that appears twice: identical copies collapse to one; copies that disagree are a data defect, so NONE is
  // stored (never "first page wins": Notion's page order is not stable, and the winner could flip a NONARMS sale into evidence).
  const rows: RecordedSaleRow[] = [];
  const conflicts: string[] = [];
  for (const key of badKeys) {
    // A rejected page for this key: a valid-looking copy of it elsewhere in the pull is not trusted either.
    for (const c of byKey.get(key) ?? []) rejected.push({ index: c.index, reason: `Comp Key ${key} also has a rejected page; not stored` });
    byKey.delete(key);
    conflicts.push(key);
  }
  for (const [key, copies] of byKey) {
    const first = copies[0] as { row: RecordedSaleRow; index: number };
    if (copies.every((c) => rowSig(c.row) === rowSig(first.row))) { rows.push(first.row); continue; }
    conflicts.push(key);
    for (const c of copies) rejected.push({ index: c.index, reason: `conflicting duplicate Comp Key ${key} (${copies.length} copies disagree)` });
  }
  return { rows, rejected, conflicts };
}

/** Notion Coverage pages -> the newest row per county. */
export function parseCoveragePages(pages: NotionPageLike[], today: string = new Date().toISOString().slice(0, 10)): { rows: CoverageRow[]; rejected: Rejected[] } {
  const latest = new Map<string, CoverageRow>();
  const rejected: Rejected[] = [];
  // A county's coverage page we could not read: its older verdict must not stand as "healthy" (applied after every readable row).
  const unreadable: { county: string; runDate: string | null; reason: string }[] = [];
  const horizon = new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10); // one day of clock skew
  pages.forEach((page, index) => {
    const p = (page.properties ?? {}) as Props;
    const county = select(p, 'County');
    const status = select(p, 'Status');
    const runDate = date(p, 'Run Date');
    if (!county) return void rejected.push({ index, reason: 'missing County' });
    const unread = (reason: string): void => { unreadable.push({ county, runDate: isIso(runDate) ? runDate : null, reason }); rejected.push({ index, reason }); };
    if (!status || !(COVERAGE_STATUSES as readonly string[]).includes(status)) return unread(`unknown Status '${status ?? ''}' (${county})`);
    if (!isIso(runDate)) return unread(`Run Date is not a strict ISO calendar date (${county})`);
    if (runDate > horizon) return unread(`Run Date ${runDate} is in the future (${county})`);
    const row: CoverageRow = {
      county, state: select(p, 'State'), market: select(p, 'Market') ?? COUNTY_MARKET[county] ?? null, status: status as CoverageStatus, runDate,
      windowStart: date(p, 'Window Start'), rawRows: num(p, 'Raw Rows'), transactions: num(p, 'Transactions'),
      cleanPsfRows: num(p, 'Clean $/SF Rows'), nonarmsRows: num(p, 'NONARMS Rows'), medianPsf: pos(num(p, 'Median PSF')),
      newestSaleDate: date(p, 'Newest Sale Date'), newestEntryDate: date(p, 'Newest Entry Date'), notes: richText(p, 'Notes'),
    };
    const held = latest.get(county);
    if (!held || coverageSupersedes(row, held)) latest.set(county, row);
  });
  // Unreadable pages are applied to a SNAPSHOT of the readable winners, one reduced entry per county, so neither page order
  // nor a previous unreadable page can change the outcome. The held verdict is never made better: ERROR/WARN keep their
  // status and note; an OK (or no-price) row becomes WARN. An unreadable page OLDER than the readable row changes nothing.
  const byCounty = new Map<string, { runDate: string; reason: string }>();
  for (const u of unreadable) {
    const held = latest.get(u.county);
    if (!held) continue; // no readable run at all: the county falls through to NOT MONITORED on the read side
    const runDate = u.runDate !== null && u.runDate <= horizon ? u.runDate : held.runDate;
    const cur = byCounty.get(u.county);
    if (!cur || runDate > cur.runDate || (runDate === cur.runDate && u.reason > cur.reason)) byCounty.set(u.county, { runDate, reason: u.reason });
  }
  for (const [county, u] of byCounty) {
    const held = latest.get(county) as CoverageRow;
    if (u.runDate < held.runDate) continue;
    const status: CoverageStatus = STATUS_SEVERITY[held.status] >= STATUS_SEVERITY.WARN ? held.status : 'WARN';
    const note = `A coverage page for this county could not be read (${u.reason}); the earlier verdict is not trusted.`;
    latest.set(county, { ...held, status, runDate: u.runDate, notes: [held.notes, note].filter(Boolean).join(' ') });
  }
  return { rows: [...latest.values()], rejected };
}

/** Worse is higher: a same-day tie must never hide a failure behind a later OK (and must not depend on page order). */
const STATUS_SEVERITY: Record<CoverageStatus, number> = { OK: 0, 'NO PUBLIC SALE PRICE': 1, WARN: 2, 'SOURCE UNAVAILABLE': 2, ERROR: 3 };

/** A newer run wins; on the same run day the worse status wins; a full tie keeps the held row (order-independent, see tests). */
function coverageSupersedes(next: CoverageRow, held: CoverageRow): boolean {
  if (next.runDate !== held.runDate) return next.runDate > held.runDate;
  const a = STATUS_SEVERITY[next.status];
  const b = STATUS_SEVERITY[held.status];
  if (a !== b) return a > b;
  return JSON.stringify(next) > JSON.stringify(held);
}

// ── Contract-backed county labels (interface; item 5) ───────────────────────────────────────────

/**
 * The canonical county label set from the shared cross-repo contract (`contracts/ora-shared.contract.json`,
 * `county_labels.live` + `static_tier_c`), or null when the contract is not present in this checkout.
 * null means "accept the labels Notion gives"; a label outside a present contract is logged as a
 * data-quality issue and its rows are still stored (the monitor owns label truth; we only flag drift).
 */
export function knownCountyLabels(root: string = process.cwd()): string[] | null {
  const path = join(root, 'contracts', 'ora-shared.contract.json');
  if (!existsSync(path)) return null;
  try {
    const cl = (JSON.parse(readFileSync(path, 'utf8')) as { county_labels?: { live?: unknown; static_tier_c?: unknown } }).county_labels;
    const out = [...(Array.isArray(cl?.live) ? cl.live : []), ...(Array.isArray(cl?.static_tier_c) ? cl.static_tier_c : [])].filter((x): x is string => typeof x === 'string');
    return out.length ? out : null;
  } catch {
    return null;
  }
}

// ── Eligibility ──────────────────────────────────────────────────────────────────────────────────

/** True only for a row that may be shown as a price: real price, no non-evidence flag. */
export function isPriceEvidence(r: Pick<RecordedSaleRow, 'salePrice' | 'flags'>): boolean {
  return r.salePrice !== null && r.salePrice > 0 && !r.flags.some((f) => NON_EVIDENCE_FLAGS.has(f));
}

// ── Import ───────────────────────────────────────────────────────────────────────────────────────

export interface RecordedSalesImportResult {
  inserted: number;
  updated: number;
  unchanged: number;
  retired: number;
  reactivated: number;
  coverageUpserted: number;
  rejected: number;
  /** Stored rows deactivated because their Comp Key now appears with conflicting content (each logged to data_quality_issues). */
  conflictsDeactivated: number;
  /** Coverage pages the parser rejected (reported; they never block comps retirement). */
  coverageRejected: number;
  /** Why soft-retirement was skipped for this run (set only when it was). Upserts still happen. */
  retirementSkipped: string | null;
}

/** A run may retire at most this share of live rows (and at most MIN_RETIRE_FLOOR regardless): more reads as a bad pull. */
export const MAX_RETIRE_SHARE = 0.5;
export const MIN_RETIRE_FLOOR = 5;

/** Thrown when a pull is refused outright (nothing written). */
export class RecordedPullRefused extends Error {}

const rowSig = (r: RecordedSaleRow): string => JSON.stringify([
  r.county, r.state, r.market, r.parcelId, r.address, r.saleDate, r.salePrice, r.buildingSf, r.pricePsf,
  r.sfSource, r.flags.join(','), r.parcelCount, r.source, r.firstSeen, r.lastSynced,
]);

/**
 * Upsert a COMPLETE pull. `rejected` is the parser's reject count (reported, never persisted per row).
 * Rows absent from this complete pull are soft-retired; a returning key is reactivated. Idempotent: a
 * second run over the same pull reports every row `unchanged`.
 */
export function importRecordedSales(
  db: WarehouseDb,
  pull: { comps: RecordedSaleRow[]; coverage: CoverageRow[]; rejected?: number; coverageRejected?: number; conflictKeys?: string[] },
  known: string[] | null = knownCountyLabels(),
): RecordedSalesImportResult {
  const res: RecordedSalesImportResult = { inserted: 0, updated: 0, unchanged: 0, retired: 0, reactivated: 0, coverageUpserted: 0, rejected: pull.rejected ?? 0, coverageRejected: pull.coverageRejected ?? 0, conflictsDeactivated: 0, retirementSkipped: null };
  const liveBefore = (db.prepare('SELECT COUNT(*) AS n FROM recorded_sales WHERE active = 1').get() as { n: number }).n;
  // An empty comps pull while live rows exist is a bad pull (renamed column, lost share, wrong replay file), not "everything sold".
  if (pull.comps.length === 0 && liveBefore > 0) {
    throw new RecordedPullRefused(`refusing an empty comps pull: ${liveBefore} live rows would be retired (${res.rejected} rows were rejected by the parser); nothing was written`);
  }
  const sel = db.prepare('SELECT * FROM recorded_sales WHERE transaction_key = ?');
  const ins = db.prepare(`INSERT INTO recorded_sales (transaction_key, county, state, market, parcel_id, address, sale_date, sale_price,
    building_sf, price_psf, sf_source, flags, parcel_count, source, first_seen, last_synced) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const upd = db.prepare(`UPDATE recorded_sales SET county=?, state=?, market=?, parcel_id=?, address=?, sale_date=?, sale_price=?,
    building_sf=?, price_psf=?, sf_source=?, flags=?, parcel_count=?, source=?, first_seen=?, last_synced=?, active=1, retired_at=NULL,
    updated_at=datetime('now') WHERE transaction_key=?`);
  const dqOpen = db.prepare("SELECT 1 FROM data_quality_issues WHERE property_id IS NULL AND kind = ? AND detail = ? AND status = 'open'");
  const dqIns = db.prepare("INSERT INTO data_quality_issues (property_id, kind, detail, severity) VALUES (NULL, ?, ?, 'warn')");
  const dqOnce = (kind: string, detail: string): void => { if (!dqOpen.get(kind, detail)) dqIns.run(kind, detail); };

  db.transaction(() => {
    const incoming = new Set<string>();
    for (const r of pull.comps) {
      incoming.add(r.transactionKey);
      const held = sel.get(r.transactionKey) as Record<string, unknown> | undefined;
      const args = [r.county, r.state, r.market, r.parcelId, r.address, r.saleDate, r.salePrice, r.buildingSf, r.pricePsf,
        r.sfSource, r.flags.join(','), r.parcelCount, r.source, r.firstSeen, r.lastSynced] as const;
      if (!held) { ins.run(r.transactionKey, ...args); res.inserted += 1; continue; }
      const heldRow: RecordedSaleRow = {
        transactionKey: r.transactionKey, county: String(held.county), state: (held.state as string | null) ?? null, market: (held.market as string | null) ?? null,
        parcelId: (held.parcel_id as string | null) ?? null, address: String(held.address), saleDate: String(held.sale_date),
        salePrice: (held.sale_price as number | null) ?? null, buildingSf: (held.building_sf as number | null) ?? null,
        pricePsf: (held.price_psf as number | null) ?? null, sfSource: (held.sf_source as string | null) ?? null,
        flags: String(held.flags ?? '').split(',').filter(Boolean), parcelCount: (held.parcel_count as number | null) ?? null,
        source: (held.source as string | null) ?? null, firstSeen: (held.first_seen as string | null) ?? null, lastSynced: (held.last_synced as string | null) ?? null,
      };
      const wasRetired = held.active === 0;
      if (rowSig(heldRow) === rowSig(r) && !wasRetired) { res.unchanged += 1; continue; }
      upd.run(...args, r.transactionKey);
      if (wasRetired) res.reactivated += 1; else res.updated += 1;
    }
    const retire = db.prepare("UPDATE recorded_sales SET active = 0, retired_at = datetime('now'), updated_at = datetime('now') WHERE transaction_key = ?");
    const deactivate = db.prepare("UPDATE recorded_sales SET active = 0, retired_at = datetime('now'), updated_at = datetime('now') WHERE transaction_key = ? AND active = 1");
    // A Comp Key that appears with CONFLICTING content in this pull has no trustworthy version: the parser stored neither copy,
    // so a copy stored by an earlier run must not stay live as price evidence. Deactivate it (targeted, not a bulk retirement) and log it.
    // Deactivations for rejected-page keys count toward the SAME cap as bulk retirement: a pull full of unreadable pages must not
    // switch off most of the live set. Over the cap, none is deactivated and the skip is reported like a skipped bulk retirement.
    const activeConflicts = (pull.conflictKeys ?? []).filter((k) => (db.prepare('SELECT 1 FROM recorded_sales WHERE transaction_key = ? AND active = 1').get(k)) !== undefined);
    let conflictSkipped: string | null = null;
    if (activeConflicts.length > Math.max(MIN_RETIRE_FLOOR, Math.floor(liveBefore * MAX_RETIRE_SHARE))) {
      conflictSkipped = `${activeConflicts.length} of ${liveBefore} live rows have a rejected or conflicting page (over the ${MAX_RETIRE_SHARE * 100}% / ${MIN_RETIRE_FLOOR}-row limit); not deactivated`;
    } else {
      for (const key of activeConflicts) {
        res.conflictsDeactivated += deactivate.run(key).changes;
        dqOnce('recorded-sales-conflicting-duplicate', `import-recorded-sales: Comp Key ${key} appeared with conflicting content in one pull or had a rejected page; any stored row for it was deactivated`);
      }
    }
    // No supersede step: a corrected price/date arrives under a NEW Comp Key and its old key is removed by the guarded
    // bulk retirement below. When that is skipped (a parser reject, or an over-limit drop) both keys stay and the skip is logged.
    const live = db.prepare('SELECT transaction_key FROM recorded_sales WHERE active = 1').all() as { transaction_key: string }[];
    const stale = live.filter((l) => !incoming.has(l.transaction_key));
    // Retirement runs only on a clean, plausible pull: any parser reject means the pull is not provably complete,
    // and a large drop means a bad pull more likely than a real one.
    if (res.rejected > 0 && stale.length > 0) res.retirementSkipped = `${res.rejected} rows were rejected by the parser; ${stale.length} rows not retired`;
    else if (stale.length > Math.max(MIN_RETIRE_FLOOR, Math.floor(liveBefore * MAX_RETIRE_SHARE))) res.retirementSkipped = `${stale.length} of ${liveBefore} live rows would retire (over the ${MAX_RETIRE_SHARE * 100}% / ${MIN_RETIRE_FLOOR}-row limit); not retired`;
    else {
      for (const { transaction_key } of stale) { retire.run(transaction_key); res.retired += 1; }
    }
    // A stuck skip must be visible beyond the CLI output (a rejected row would otherwise block cleanup silently, run after run).
    if (!res.retirementSkipped && conflictSkipped) res.retirementSkipped = conflictSkipped;
    // The detail is constant so a changing count does not open a new row on every run; the counts are in the import output.
    if (res.retirementSkipped) dqOnce('recorded-sales-retirement-skipped', 'import-recorded-sales: bulk retirement skipped (parser rejects or an over-limit drop); see the import output for counts');

    const covUp = db.prepare(`INSERT INTO recorded_sales_coverage (county, state, market, status, run_date, window_start, raw_rows, transactions,
      clean_psf_rows, nonarms_rows, median_psf, newest_sale_date, newest_entry_date, notes) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(county) DO UPDATE SET state=excluded.state, market=excluded.market, status=excluded.status, run_date=excluded.run_date,
      window_start=excluded.window_start, raw_rows=excluded.raw_rows, transactions=excluded.transactions, clean_psf_rows=excluded.clean_psf_rows,
      nonarms_rows=excluded.nonarms_rows, median_psf=excluded.median_psf, newest_sale_date=excluded.newest_sale_date,
      newest_entry_date=excluded.newest_entry_date, notes=excluded.notes, imported_at=datetime('now')
      WHERE excluded.run_date > recorded_sales_coverage.run_date
         OR (excluded.run_date = recorded_sales_coverage.run_date
             AND (CASE excluded.status WHEN 'ERROR' THEN 3 WHEN 'WARN' THEN 2 WHEN 'SOURCE UNAVAILABLE' THEN 2 WHEN 'NO PUBLIC SALE PRICE' THEN 1 ELSE 0 END)
              >= (CASE recorded_sales_coverage.status WHEN 'ERROR' THEN 3 WHEN 'WARN' THEN 2 WHEN 'SOURCE UNAVAILABLE' THEN 2 WHEN 'NO PUBLIC SALE PRICE' THEN 1 ELSE 0 END))`);
    const covSel = db.prepare('SELECT * FROM recorded_sales_coverage WHERE county = ?');
    const covSig = (v: unknown[]): string => JSON.stringify(v);
    for (const c of pull.coverage) {
      // An identical re-run must not rewrite the row (imported_at) or count as an upsert.
      const h = covSel.get(c.county) as Record<string, unknown> | undefined;
      const incomingSig = covSig([c.state, c.market, c.status, c.runDate, c.windowStart, c.rawRows, c.transactions, c.cleanPsfRows, c.nonarmsRows, c.medianPsf, c.newestSaleDate, c.newestEntryDate, c.notes]);
      if (h && covSig([h.state, h.market, h.status, h.run_date, h.window_start, h.raw_rows, h.transactions, h.clean_psf_rows, h.nonarms_rows, h.median_psf, h.newest_sale_date, h.newest_entry_date, h.notes]) === incomingSig) continue;
      const w = covUp.run(c.county, c.state, c.market, c.status, c.runDate, c.windowStart, c.rawRows, c.transactions, c.cleanPsfRows, c.nonarmsRows,
        c.medianPsf, c.newestSaleDate, c.newestEntryDate, c.notes);
      res.coverageUpserted += w.changes;
    }
    if ((pull.coverageRejected ?? 0) > 0) dqOnce('recorded-sales-coverage-unreadable', 'import-recorded-sales: a coverage page could not be read; that county is shown as WARN until a readable newer run arrives (see the import output)');
    for (const c of pull.coverage) {
      if (c.market === null) dqOnce('recorded-sales-unmapped-county', `import-recorded-sales: county label '${c.county}' has no market mapping (COUNTY_MARKET); its coverage cannot be shown against a market until it is mapped`);
    }
    if (known) {
      const set = new Set(known);
      const unknown = new Set([...pull.comps.map((r) => r.county), ...pull.coverage.map((c) => c.county)].filter((c) => !set.has(c)));
      for (const c of unknown) dqOnce('recorded-sales-unknown-county', `import-recorded-sales: county label '${c}' is not in the shared contract county_labels; rows stored, label drift to review`);
    }
  })();
  return res;
}

// ── Read side (used by server/ai/comps.ts) ───────────────────────────────────────────────────────

/** The monitor's market labels that differ from the Command Center Market enum. */
const MONITOR_TO_CC_MARKET: Record<string, string> = {
  'Maryland (Baltimore metro)': 'Mid-Atlantic',
  'Kansas City': 'Kansas City MO',
  'Chicago–Greater Cook County IL': 'Chicago Cook County IL',
};
export const ccMarketOf = (monitorMarket: string | null): string | null => (monitorMarket === null ? null : (MONITOR_TO_CC_MARKET[monitorMarket] ?? monitorMarket));
const monitorMarketsFor = (ccMarket: string): string[] =>
  [ccMarket, ...Object.entries(MONITOR_TO_CC_MARKET).filter(([, v]) => v === ccMarket).map(([k]) => k)];

export interface RecordedCoverageNote {
  county: string;
  status: CoverageStatus | 'STALE' | 'NOT MONITORED';
  runDate: string | null;
  newestSaleDate: string | null;
  note: string;
}

const daysBetween = (a: string, b: string): number => Math.floor((Date.parse(b) - Date.parse(a)) / 86_400_000);
const monthsBack = (iso: string, months: number): string => {
  const d = new Date(`${iso}T00:00:00Z`);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last)); // clamp: Aug 31 minus 18 months is Feb 28, not Mar 3
  return d.toISOString().slice(0, 10);
};

/** Priced, evidence-eligible, active rows for a Command Center market, newest sale first. */
export function recordedSalesForMarket(db: WarehouseDb, ccMarket: string, today: string, limit = 15): RecordedSaleRow[] {
  const markets = monitorMarketsFor(ccMarket);
  const from = monthsBack(today, RECORDED_WINDOW_MONTHS);
  const rows = db.prepare(
    `SELECT * FROM recorded_sales WHERE active = 1 AND sale_price IS NOT NULL AND sale_date >= ? AND sale_date <= ?
       AND market IN (${markets.map(() => '?').join(',')}) ORDER BY sale_date DESC, transaction_key`,
  ).all(from, today, ...markets) as Record<string, unknown>[];
  return rows
    .map((h): RecordedSaleRow => ({
      transactionKey: String(h.transaction_key), county: String(h.county), state: (h.state as string | null) ?? null, market: (h.market as string | null) ?? null,
      parcelId: (h.parcel_id as string | null) ?? null, address: String(h.address), saleDate: String(h.sale_date),
      salePrice: (h.sale_price as number | null) ?? null, buildingSf: (h.building_sf as number | null) ?? null, pricePsf: (h.price_psf as number | null) ?? null,
      sfSource: (h.sf_source as string | null) ?? null, flags: String(h.flags ?? '').split(',').filter(Boolean),
      parcelCount: (h.parcel_count as number | null) ?? null, source: (h.source as string | null) ?? null,
      firstSeen: (h.first_seen as string | null) ?? null, lastSynced: (h.last_synced as string | null) ?? null,
    }))
    .filter(isPriceEvidence)
    .slice(0, limit);
}

/**
 * One note per monitored county in the deal's market. Anything other than a fresh OK is a WARN-class note
 * (WARN, ERROR, STALE feed); a market with no monitored county says NOT MONITORED instead of staying silent.
 */
export function recordedCoverageForMarket(db: WarehouseDb, ccMarket: string, today: string): RecordedCoverageNote[] {
  const markets = monitorMarketsFor(ccMarket);
  const rows = db.prepare(
    `SELECT * FROM recorded_sales_coverage WHERE market IN (${markets.map(() => '?').join(',')})
       OR county IN (SELECT DISTINCT county FROM recorded_sales WHERE active = 1 AND market IN (${markets.map(() => '?').join(',')})) ORDER BY county`,
  ).all(...markets, ...markets) as Record<string, unknown>[];
  // A county that has recorded sales here but no coverage row of its own must not read as healthy by omission.
  const covered = new Set(rows.map((h) => String(h.county)));
  const unmonitored = (db.prepare(
    `SELECT DISTINCT county FROM recorded_sales WHERE active = 1 AND market IN (${markets.map(() => '?').join(',')}) ORDER BY county`,
  ).all(...markets) as { county: string }[]).map((r) => r.county).filter((c) => !covered.has(c));
  const missing: RecordedCoverageNote[] = unmonitored.map((county) => ({
    county, status: 'NOT MONITORED', runDate: null, newestSaleDate: null,
    note: `No coverage row exists for ${county}; its recorded comps are shown without a feed-health check.`,
  }));
  if (rows.length === 0 && missing.length === 0) {
    return [{ county: ccMarket, status: 'NOT MONITORED', runDate: null, newestSaleDate: null, note: `No county-sales coverage row exists for ${ccMarket}; recorded comps are not available there.` }];
  }
  return [...rows.map((h): RecordedCoverageNote => {
    const status = String(h.status) as CoverageStatus;
    const runDate = String(h.run_date);
    const future = runDate > today;
    const stale = daysBetween(runDate, today) > COVERAGE_STALE_DAYS;
    const out = future ? (status === 'ERROR' ? 'ERROR' : 'WARN') : stale && status === 'OK' ? 'STALE' : status;
    const base = (h.notes as string | null) ?? '';
    const note = future
      ? `Coverage run date ${runDate} is later than today; the verdict is not trusted.${base ? ` ${base}` : ''}`
      : stale
      ? `Coverage last ran ${runDate} (${daysBetween(runDate, today)} days ago); recorded comps may be missing recent sales.${base ? ` ${base}` : ''}`
      : status === 'OK' ? 'Coverage OK.' : base || `Coverage ${status}.`;
    return { county: String(h.county), status: out, runDate, newestSaleDate: (h.newest_sale_date as string | null) ?? null, note };
  }), ...missing];
}
