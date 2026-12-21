// @vitest-environment node
//
// Recorded county sales (migration 041): Notion page parsers, eligibility rules, the idempotent importer
// (insert / update / unchanged / retire / reactivate), read-side market and coverage queries, the comps
// merge, and the complete-pull-or-nothing Notion reader. Fresh tmpdir warehouses; every county, address and
// figure is synthetic.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openWarehouse } from '../../server/warehouse/db';
import type { WarehouseDb } from '../../server/warehouse/db';
import {
  COUNTY_MARKET, RecordedPullRefused, importRecordedSales, isPriceEvidence, parseCompsPages, parseCoveragePages,
  knownCountyLabels, recordedCoverageFactsForMarket, recordedCoverageForMarket, recordedSalesForMarket,
} from '../../server/warehouse/recorded-sales';
import type { NotionPageLike } from '../../server/warehouse/recorded-sales';
import { importRawPull } from '../../scripts/import-recorded-sales';
import { pullRecordedSales } from '../../server/sources/notion-recorded-sales';
import { mergeRecordedComps, stripRecordedClaims } from '../../server/ai/comps';
import { CompSet } from '../../src/contracts/index';
import { compSourceCount } from '../../src/modules/market/comps-display';

const opened: WarehouseDb[] = [];
afterEach(() => { for (const db of opened.splice(0)) db.close(); });
const freshDb = (): WarehouseDb => {
  const db = openWarehouse(join(mkdtempSync(join(tmpdir(), 'recorded-sales-')), 'w.sqlite'));
  opened.push(db);
  return db;
};

const rt = (s: string) => ({ rich_text: [{ plain_text: s }] });
const sel = (s: string | null) => ({ select: s === null ? null : { name: s } });
const dt = (s: string | null) => ({ date: s === null ? null : { start: s } });
const nm = (n: number | null) => ({ number: n });

function compPage(o: { key?: string; county?: string; market?: string; address?: string; date?: string | null; price?: number | null; sf?: number | null; psf?: number | null; flags?: string[] }): NotionPageLike {
  const county = o.county ?? 'Alpha';
  const date = o.date === undefined ? '2026-11-02' : o.date;
  const price = o.price === undefined ? 1_000_000 : o.price;
  return {
    id: `page-${o.key ?? 'k'}`,
    properties: {
      'Property Address': { title: [{ plain_text: o.address ?? '1 Test Way' }] },
      'Comp Key': rt(o.key ?? `${county}|P1|${date}|${price}`),
      County: sel(county), State: sel('ZZ'), Market: sel(o.market ?? 'Testville ZZ'),
      'Parcel ID': rt((o.key ?? '').split('|')[1] ?? 'P1'), 'Sale Date': dt(date), 'Sale Price': nm(price), 'Building SF': nm(o.sf === undefined ? 20_000 : o.sf),
      'Price PSF': nm(o.psf === undefined ? 50 : o.psf), 'SF Source': sel('in-layer'), Flags: { multi_select: (o.flags ?? []).map((name) => ({ name })) },
      Source: rt('synthetic'), 'First Seen': dt('2026-11-10'), 'Last Synced': dt('2026-12-14'), 'Parcel Count': nm(1),
    },
  };
}
function coveragePage(o: { county?: string; status?: string; run?: string | null; notes?: string }): NotionPageLike {
  return {
    properties: {
      Name: { title: [{ plain_text: 'x' }] }, County: sel(o.county ?? 'Alpha'), State: sel('ZZ'),
      'Run Date': dt(o.run === undefined ? '2026-12-14' : o.run), Status: sel(o.status ?? 'OK'),
      'Raw Rows': nm(10), Transactions: nm(8), 'Clean $/SF Rows': nm(6), 'NONARMS Rows': nm(1), 'Median PSF': nm(55),
      'Newest Sale Date': dt('2026-12-01'), Notes: rt(o.notes ?? ''),
    },
  };
}

describe('parseCompsPages', () => {
  it('parses a good row and keeps the monitor key verbatim', () => {
    const { rows, rejected } = parseCompsPages([compPage({ key: 'Alpha|P1|2026-11-02|1000000' })]);
    expect(rejected).toEqual([]);
    expect(rows[0]).toMatchObject({ transactionKey: 'Alpha|P1|2026-11-02|1000000', county: 'Alpha', saleDate: '2026-11-02', salePrice: 1_000_000 });
  });
  it.each([
    ['a key that does not start with its county', compPage({ key: 'Beta|P1|2026-11-02|1' }), 'does not start'],
    ['a non-ISO sale date', compPage({ date: '2026-02-30' }), 'strict ISO'],
    ['a missing sale date', compPage({ date: null, key: 'Alpha|P1|x|1' }), 'strict ISO'],
  ])('rejects %s', (_n, page, why) => {
    const { rows, rejected } = parseCompsPages([page]);
    expect(rows).toEqual([]);
    expect(rejected[0]?.reason).toContain(why);
  });
  it('keeps one copy of an identical duplicate key and rejects nothing', () => {
    const { rows, rejected } = parseCompsPages([compPage({}), compPage({})]);
    expect(rows).toHaveLength(1);
    expect(rejected).toHaveLength(0);
  });
  it('rejects EVERY copy of a conflicting duplicate key, whatever the page order', () => {
    for (const pages of [[compPage({}), compPage({ flags: ['NONARMS'] })], [compPage({ flags: ['NONARMS'] }), compPage({})]]) {
      const { rows, rejected } = parseCompsPages(pages);
      expect(rows).toHaveLength(0);
      expect(rejected).toHaveLength(2);
      expect(rejected[0]?.reason).toContain('conflicting duplicate');
    }
  });
  it('treats a zero or negative price/SF as absent', () => {
    const { rows } = parseCompsPages([compPage({ price: 0, sf: -5, key: 'Alpha|P1|2026-11-02|0' })]);
    expect(rows[0]).toMatchObject({ salePrice: null, buildingSf: null });
  });
});

describe('isPriceEvidence', () => {
  it.each([['LATE-POSTED'], ['NONARMS'], ['CONTRACT-SALE'], ['ORA-AFFILIATED']])('%s is not price evidence', (flag) => {
    expect(isPriceEvidence({ salePrice: 1, flags: [flag] })).toBe(false);
  });
  it('a missing price is not price evidence (NO PUBLIC SALE PRICE rows)', () => {
    expect(isPriceEvidence({ salePrice: null, flags: [] })).toBe(false);
  });
  it('RATIO-REVIEW and SF flags keep the price', () => {
    expect(isPriceEvidence({ salePrice: 5, flags: ['RATIO-REVIEW', 'SF-UNPUBLISHED'] })).toBe(true);
  });
});

describe('parseCoveragePages', () => {
  it('keeps the newest run per county and derives market from the county map', () => {
    const { rows } = parseCoveragePages([coveragePage({ county: 'Franklin', run: '2026-12-01' }), coveragePage({ county: 'Franklin', run: '2026-12-08', status: 'WARN' })]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ county: 'Franklin', status: 'WARN', runDate: '2026-12-08', market: 'Columbus OH' });
  });
  it('rejects an unknown status', () => {
    expect(parseCoveragePages([coveragePage({ status: 'GREAT' })]).rejected[0]?.reason).toContain('unknown Status');
  });
});

describe('importRecordedSales', () => {
  const pull = (pages: NotionPageLike[], cov: NotionPageLike[] = []) => ({ comps: parseCompsPages(pages).rows, coverage: parseCoveragePages(cov).rows });

  it('is idempotent: a second run over the same pull changes nothing', () => {
    const db = freshDb();
    const p = pull([compPage({}), compPage({ key: 'Alpha|P2|2026-10-01|2000000', date: '2026-10-01', price: 2_000_000 })], [coveragePage({})]);
    expect(importRecordedSales(db, p, null)).toMatchObject({ inserted: 2, updated: 0, unchanged: 0, retired: 0, coverageUpserted: 1 });
    expect(importRecordedSales(db, p, null)).toMatchObject({ inserted: 0, updated: 0, unchanged: 2, retired: 0 });
    expect((db.prepare('SELECT COUNT(*) AS n FROM recorded_sales').get() as { n: number }).n).toBe(2);
  });
  it('updates a row whose flags changed, and soft-retires then reactivates a row', () => {
    const db = freshDb();
    const other = compPage({ key: 'Alpha|P2|2026-10-01|2000000', date: '2026-10-01', price: 2_000_000, address: '2 Test Way' });
    importRecordedSales(db, pull([compPage({}), other]), null);
    expect(importRecordedSales(db, pull([compPage({ flags: ['LATE-POSTED'] }), other]), null).updated).toBe(1);
    expect(importRecordedSales(db, pull([other]), null).retired).toBe(1);
    expect((db.prepare("SELECT active FROM recorded_sales WHERE transaction_key LIKE 'Alpha|P1|%'").get() as { active: number }).active).toBe(0);
    expect(importRecordedSales(db, pull([compPage({}), other]), null).reactivated).toBe(1);
  });
  it('logs an unknown county label against the contract list once, and still stores the row', () => {
    const db = freshDb();
    importRecordedSales(db, pull([compPage({})]), ['Other']);
    importRecordedSales(db, pull([compPage({})]), ['Other']);
    const dq = db.prepare("SELECT COUNT(*) AS n FROM data_quality_issues WHERE kind = 'recorded-sales-unknown-county'").get() as { n: number };
    expect(dq.n).toBe(1);
    expect((db.prepare('SELECT COUNT(*) AS n FROM recorded_sales').get() as { n: number }).n).toBe(1);
  });
  it('never replaces a newer coverage row with an older one', () => {
    const db = freshDb();
    importRecordedSales(db, pull([], [coveragePage({ run: '2026-12-14', status: 'WARN' })]), null);
    importRecordedSales(db, pull([], [coveragePage({ run: '2026-12-01', status: 'OK' })]), null);
    expect((db.prepare('SELECT status FROM recorded_sales_coverage').get() as { status: string }).status).toBe('WARN');
  });
  it('importRawPull reports rejects and imports the rest', () => {
    const db = freshDb();
    const res = importRawPull(db, { comps: [compPage({}), compPage({ date: 'bad', key: 'Alpha|P9|bad|1' })], coverage: [coveragePage({})] }, null);
    expect(res).toMatchObject({ inserted: 1, rejected: 1 });
  });
});

describe('read side', () => {
  const seed = (db: WarehouseDb) => importRecordedSales(db, {
    comps: parseCompsPages([
      compPage({ market: 'Columbus OH', county: 'Franklin', address: 'A', date: '2026-12-01', key: 'Franklin|PA|2026-12-01|1000000' }),
      compPage({ market: 'Columbus OH', county: 'Franklin', address: 'LATE', date: '2026-12-02', key: 'Franklin|PB|2026-12-02|1000000', flags: ['LATE-POSTED'] }),
      compPage({ market: 'Columbus OH', county: 'Franklin', address: 'OLD', date: '2024-01-01', key: 'Franklin|PC|2024-01-01|1000000' }),
      compPage({ market: 'Columbus OH', county: 'Franklin', address: 'NOPRICE', date: '2026-12-03', price: null, key: 'Franklin|PD|2026-12-03|0' }),
      compPage({ market: 'Maryland (Baltimore metro)', county: 'Baltimore County', address: 'B', date: '2026-11-20', key: 'Baltimore County|PE|2026-11-20|1000000' }),
    ]).rows,
    coverage: parseCoveragePages([coveragePage({ county: 'Franklin', run: '2026-12-14' }), coveragePage({ county: 'Baltimore County', run: '2026-11-01', status: 'OK' })]).rows,
  }, null);

  it('returns only priced, evidence-eligible, in-window rows, newest first', () => {
    const db = freshDb(); seed(db);
    expect(recordedSalesForMarket(db, 'Columbus OH', '2026-12-17').map((r) => r.address)).toEqual(['A']);
  });
  it('maps the monitor market label to the Command Center market', () => {
    const db = freshDb(); seed(db);
    expect(recordedSalesForMarket(db, 'Mid-Atlantic', '2026-12-17').map((r) => r.address)).toEqual(['B']);
  });
  it('flags a stale feed, a degraded county, and an unmonitored market instead of staying silent', () => {
    const db = freshDb(); seed(db);
    expect(recordedCoverageForMarket(db, 'Columbus OH', '2026-12-17')[0]).toMatchObject({ county: 'Franklin', status: 'OK' });
    expect(recordedCoverageForMarket(db, 'Mid-Atlantic', '2026-12-17')[0]).toMatchObject({ status: 'STALE' });
    expect(recordedCoverageForMarket(db, 'Nowhere', '2026-12-17')[0]).toMatchObject({ status: 'NOT MONITORED' });
    db.prepare("UPDATE recorded_sales_coverage SET status = 'WARN', notes = 'transfer file unavailable' WHERE county = 'Franklin'").run();
    expect(recordedCoverageForMarket(db, 'Columbus OH', '2026-12-17')[0]).toMatchObject({ status: 'WARN', note: 'transfer file unavailable' });
  });
});

describe('mergeRecordedComps', () => {
  const web = CompSet.parse({ saleComps: [{ address: 'W', source: 'web', capRate: 0.07, basis: 'recorded' }], rentComps: [], submarketStats: [], sources: ['web'], sourcedAt: '2026-12-17T00:00:00Z' });
  const row = { transactionKey: 'k', county: 'Franklin', state: 'OH', market: 'Columbus OH', parcelId: 'P', address: 'R', saleDate: '2026-12-01', salePrice: 1_000_000, buildingSf: 20_000, pricePsf: 50, sfSource: null, flags: [], parcelCount: 1, source: 'Auditor', firstSeen: null, lastSynced: null };
  it('lists recorded first, relabels web comps (the model cannot claim recorded), and never invents a cap rate', () => {
    const out = mergeRecordedComps(web, [row], [{ county: 'Franklin', status: 'WARN', runDate: '2026-12-14', newestSaleDate: null, note: 'degraded' }]);
    expect(out.saleComps.map((c) => [c.address, c.basis])).toEqual([['R', 'recorded'], ['W', 'web-researched']]);
    expect(out.saleComps[0]).toMatchObject({ capRate: null, pricePerSf: 50, date: '2026-12-01' });
    expect(out.recordedCoverage[0]?.status).toBe('WARN');
  });
  it('shows no $/SF when the row has no building SF, and skips a row with no price', () => {
    const out = mergeRecordedComps(web, [{ ...row, buildingSf: null }, { ...row, salePrice: null }], []);
    expect(out.saleComps.filter((c) => c.basis === 'recorded')).toHaveLength(1);
    expect(out.saleComps[0]?.pricePerSf).toBeNull();
  });
  it('an old cached comp set without basis or coverage still parses', () => {
    const old = CompSet.parse({ saleComps: [{ address: 'X', source: 's' }], rentComps: [], submarketStats: [], sourcedAt: '2026-06-01T00:00:00Z' });
    expect(old.saleComps[0]?.basis).toBe('web-researched');
    expect(old.recordedCoverage).toEqual([]);
  });
});

describe('pullRecordedSales', () => {
  const res = (status: number, body: unknown, headers: Record<string, string> = {}) => ({ ok: status < 300, status, headers: { get: (k: string) => headers[k.toLowerCase()] ?? null }, json: async () => body, text: async () => JSON.stringify(body) }) as unknown as Response;
  const noSleep = async () => {};
  it('pulls every page of both databases, read-only', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url.includes('/databases/')) return res(200, { data_sources: [{ id: 'ds1' }] });
      const body = JSON.parse(String(init?.body));
      return body.start_cursor ? res(200, { results: [{ id: 'b' }], has_more: false }) : res(200, { results: [{ id: 'a' }], has_more: true, next_cursor: 'c2' });
    }) as unknown as typeof fetch;
    const out = await pullRecordedSales({ token: 't', compsDb: 'db1', coverageDb: 'db2', fetchImpl, sleep: noSleep });
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.comps).toHaveLength(2);
    // Only GET database and POST data-source query: nothing is ever written to Notion.
    expect(calls.every((c) => c.startsWith('GET ') || (c.startsWith('POST ') && c.includes('/data_sources/') && c.endsWith('/query')))).toBe(true);
  });
  it('a 429 that does not clear fails the whole pull as quota, with nothing returned', async () => {
    const fetchImpl = (async () => res(429, {}, { 'retry-after': '120' })) as unknown as typeof fetch;
    const out = await pullRecordedSales({ token: 't', compsDb: 'db1', coverageDb: 'db2', fetchImpl, sleep: noSleep });
    expect(out).toMatchObject({ ok: false, quota: true });
  });
  it('a mid-pull HTTP error fails the whole pull (never a partial set)', async () => {
    let n = 0;
    const fetchImpl = (async (url: string) => {
      if (url.includes('/databases/')) return res(200, { data_sources: [{ id: 'ds1' }] });
      return ++n === 1 ? res(200, { results: [{ id: 'a' }], has_more: false }) : res(500, { message: 'boom' });
    }) as unknown as typeof fetch;
    const out = await pullRecordedSales({ token: 't', compsDb: 'db1', coverageDb: 'db2', fetchImpl, sleep: noSleep });
    expect(out).toMatchObject({ ok: false, quota: false });
  });
});


describe('reviewer regressions (2026-12-17 adversarial pass)', () => {
  const pull = (pages: NotionPageLike[], rejected = 0) => ({ comps: parseCompsPages(pages).rows, coverage: [], rejected });
  const many = (n: number) => Array.from({ length: n }, (_x, i) => compPage({ key: `Alpha|P${i}|2026-11-02|${1000 + i}`, price: 1000 + i, address: `${i} Way` }));

  it('refuses an empty comps pull while live rows exist, and writes nothing', () => {
    const db = freshDb();
    importRecordedSales(db, pull(many(3)), null);
    expect(() => importRecordedSales(db, pull([], 3), null)).toThrow(RecordedPullRefused);
    expect((db.prepare('SELECT COUNT(*) AS n FROM recorded_sales WHERE active = 1').get() as { n: number }).n).toBe(3);
  });
  it('skips retirement (but still upserts) when the parser rejected rows', () => {
    const db = freshDb();
    importRecordedSales(db, pull(many(3)), null);
    const res = importRecordedSales(db, pull(many(2), 1), null);
    expect(res.retired).toBe(0);
    expect(res.retirementSkipped).toContain('rejected');
    expect((db.prepare('SELECT COUNT(*) AS n FROM recorded_sales WHERE active = 1').get() as { n: number }).n).toBe(3);
  });
  it('skips retirement when one run would retire more than half the live rows', () => {
    const db = freshDb();
    importRecordedSales(db, pull(many(20)), null);
    const res = importRecordedSales(db, pull(many(5)), null);
    expect(res.retired).toBe(0);
    expect(res.retirementSkipped).toContain('15 of 20');
  });
  it('still retires a plausible small drop', () => {
    const db = freshDb();
    importRecordedSales(db, pull(many(20)), null);
    expect(importRecordedSales(db, pull(many(18)), null)).toMatchObject({ retired: 2, retirementSkipped: null });
  });
  it('counts a coverage row the older-run guard blocked as not upserted', () => {
    const db = freshDb();
    importRecordedSales(db, { comps: [], coverage: parseCoveragePages([coveragePage({ run: '2026-12-14' })]).rows }, null);
    const res = importRecordedSales(db, { comps: [], coverage: parseCoveragePages([coveragePage({ run: '2026-12-01', status: 'ERROR' })]).rows }, null);
    expect(res.coverageUpserted).toBe(0);
  });
  it('maps the monitor Chicago label to the Command Center market', () => {
    const db = freshDb();
    importRecordedSales(db, {
      comps: parseCompsPages([compPage({ county: 'Cook', market: 'Chicago–Greater Cook County IL', key: 'Cook|PX|2026-12-01|1000000', date: '2026-12-01' })]).rows,
      coverage: parseCoveragePages([coveragePage({ county: 'Cook' })]).rows,
    }, null);
    expect(recordedSalesForMarket(db, 'Chicago Cook County IL', '2026-12-17')).toHaveLength(1);
    expect(recordedCoverageForMarket(db, 'Chicago Cook County IL', '2026-12-17')[0]?.status).not.toBe('NOT MONITORED');
  });
  it('the 18-month window clamps at month end (Aug 31 minus 18 months is Feb 28)', () => {
    const db = freshDb();
    importRecordedSales(db, pull([compPage({ market: 'Columbus OH', date: '2025-02-28', key: 'Alpha|PY|2025-02-28|1000000' })]), null);
    expect(recordedSalesForMarket(db, 'Columbus OH', '2026-08-31')).toHaveLength(1);
  });
  it('strips model-claimed recorded basis and coverage', () => {
    const forged = CompSet.parse({ saleComps: [{ address: 'W', source: 's', basis: 'recorded' }], rentComps: [], submarketStats: [], recordedCoverage: [{ county: 'X', status: 'OK', note: 'Coverage OK.' }], sourcedAt: '2026-12-17T00:00:00Z' });
    const out = stripRecordedClaims(forged);
    expect(out.saleComps[0]?.basis).toBe('web-researched');
    expect(out.recordedCoverage).toEqual([]);
  });
  it('shows no SF or $/SF on an SF-INCOMPLETE row and carries multi-parcel caveats into the source', () => {
    const row = { transactionKey: 'k', county: 'Franklin', state: 'OH', market: 'Columbus OH', parcelId: 'P', address: 'R', saleDate: '2026-12-01', salePrice: 1_000_000, buildingSf: 9_000, pricePsf: 111, sfSource: null, flags: ['MULTI-PARCEL', 'SF-INCOMPLETE'], parcelCount: 3, source: null, firstSeen: null, lastSynced: null };
    const web = CompSet.parse({ saleComps: [], rentComps: [], submarketStats: [], sourcedAt: '2026-12-17T00:00:00Z' });
    const c = mergeRecordedComps(web, [row], []).saleComps[0];
    expect(c).toMatchObject({ sf: null, pricePerSf: null });
    expect(c?.source).toContain('MULTI-PARCEL');
  });
  it('a Notion page that says has_more with no cursor fails the pull', async () => {
    const r = (b: unknown) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => b, text: async () => '' }) as unknown as Response;
    const fetchImpl = (async (url: string) => (url.includes('/databases/') ? r({ data_sources: [{ id: 'ds' }] }) : r({ results: [{ id: 'a' }], has_more: true, next_cursor: null }))) as unknown as typeof fetch;
    const out = await pullRecordedSales({ token: 't', compsDb: 'a', coverageDb: 'b', fetchImpl, sleep: async () => {} });
    expect(out).toMatchObject({ ok: false });
  });
});


describe('county labels vs the shared contract (draft v1.1.0 shape)', () => {
  const LIVE = ['Franklin', 'Hamilton', 'Baltimore County', 'Cook', 'Polk', 'Marion IN', 'Hamilton IN', 'Boone IN', 'Hendricks IN', 'Johnson IN', 'Hancock IN'];
  const TIER_C = ['Warren', 'Johnson', 'Platte', 'Kent'];
  const contractRoot = (body: unknown): string => {
    const root = mkdtempSync(join(tmpdir(), 'contract-'));
    mkdirSync(join(root, 'contracts'));
    writeFileSync(join(root, 'contracts', 'ora-shared.contract.json'), JSON.stringify(body));
    return root;
  };
  it('our county-to-market map covers exactly the contract live + tier C labels', () => {
    expect(Object.keys(COUNTY_MARKET).sort()).toEqual([...LIVE, ...TIER_C].sort());
  });
  it('reads live + static_tier_c from the contract, and returns null when the file is absent or unreadable', () => {
    expect(knownCountyLabels(contractRoot({ county_labels: { frozen: true, live: LIVE, static_tier_c: TIER_C } }))?.sort()).toEqual([...LIVE, ...TIER_C].sort());
    expect(knownCountyLabels(mkdtempSync(join(tmpdir(), 'no-contract-')))).toBeNull();
    expect(knownCountyLabels(contractRoot({ county_labels: 'bad' }))).toBeNull();
  });
});

describe('refute round 1 (wf_48973587-b22) regressions', () => {
  const pull = (pages: NotionPageLike[], rejected = 0, cov: NotionPageLike[] = []) => ({ comps: parseCompsPages(pages).rows, coverage: parseCoveragePages(cov).rows, rejected });
  const colAt = (market: string) => ({ market, county: 'Franklin' });

  it('a re-priced sale retires the old key on a clean pull; with a parser reject nothing is retired and the skip is logged', () => {
    const clean = freshDb();
    importRecordedSales(clean, pull([compPage({ ...colAt('Columbus OH'), key: 'Franklin|P1|2026-11-02|1000000', price: 1_000_000 })]), null);
    importRecordedSales(clean, pull([compPage({ ...colAt('Columbus OH'), key: 'Franklin|P1|2026-11-02|1100000', price: 1_100_000 })]), null);
    expect(recordedSalesForMarket(clean, 'Columbus OH', '2026-12-17').map((r) => r.salePrice)).toEqual([1_100_000]);

    const dirty = freshDb();
    importRecordedSales(dirty, pull([compPage({ ...colAt('Columbus OH'), key: 'Franklin|P1|2026-11-02|1000000', price: 1_000_000 })]), null);
    const res = importRecordedSales(dirty, pull([compPage({ ...colAt('Columbus OH'), key: 'Franklin|P1|2026-11-02|1100000', price: 1_100_000 })], 1), null);
    expect(res.retired).toBe(0);
    expect(res.retirementSkipped).toContain('rejected');
    expect((dirty.prepare("SELECT COUNT(*) AS n FROM data_quality_issues WHERE kind = 'recorded-sales-retirement-skipped'").get() as { n: number }).n).toBe(1);
  });
  it('a re-priced sale never retires a different sale on the same parcel and another date', () => {
    const db = freshDb();
    importRecordedSales(db, pull([
      compPage({ ...colAt('Columbus OH'), key: 'Franklin|P1|2026-03-02|900000', date: '2026-03-02', price: 900_000 }),
      compPage({ ...colAt('Columbus OH'), key: 'Franklin|P1|2026-11-02|1000000', price: 1_000_000 }),
    ]), null);
    importRecordedSales(db, pull([
      compPage({ ...colAt('Columbus OH'), key: 'Franklin|P1|2026-03-02|900000', date: '2026-03-02', price: 900_000 }),
      compPage({ ...colAt('Columbus OH'), key: 'Franklin|P1|2026-11-02|1100000', price: 1_100_000 }),
    ]), null);
    expect(recordedSalesForMarket(db, 'Columbus OH', '2026-12-17').map((r) => r.salePrice as number).sort((x, y) => x - y)).toEqual([900_000, 1_100_000]);
  });
  it('a skipped retirement is written to data_quality_issues, not only the CLI output', () => {
    const db = freshDb();
    importRecordedSales(db, pull([compPage({ key: 'Alpha|P1|2026-11-02|1', price: 1 }), compPage({ key: 'Alpha|P2|2026-11-02|2', price: 2 })]), null);
    importRecordedSales(db, pull([compPage({ key: 'Alpha|P1|2026-11-02|1', price: 1 })], 1), null);
    const n = (db.prepare("SELECT COUNT(*) AS n FROM data_quality_issues WHERE kind = 'recorded-sales-retirement-skipped'").get() as { n: number }).n;
    expect(n).toBe(1);
  });

  it('same-day coverage rows resolve to the worst status in either page order', () => {
    const err = coveragePage({ county: 'Franklin', status: 'ERROR', run: '2026-12-15T09:00:00.000Z', notes: 'first run failed' });
    const ok = coveragePage({ county: 'Franklin', status: 'OK', run: '2026-12-15T21:00:00.000Z' });
    expect(parseCoveragePages([err, ok]).rows[0]?.status).toBe('ERROR');
    expect(parseCoveragePages([ok, err]).rows[0]?.status).toBe('ERROR');
  });
  it('the coverage upsert keeps the worse same-day status whatever order the imports arrive in', () => {
    const err = coveragePage({ county: 'Franklin', status: 'ERROR', run: '2026-12-15' });
    const ok = coveragePage({ county: 'Franklin', status: 'OK', run: '2026-12-15' });
    for (const order of [[err, ok], [ok, err]]) {
      const db = freshDb();
      for (const p of order) importRecordedSales(db, { comps: [], coverage: parseCoveragePages([p]).rows }, null);
      expect((db.prepare("SELECT status FROM recorded_sales_coverage WHERE county = 'Franklin'").get() as { status: string }).status).toBe('ERROR');
    }
  });
  it('a newer run still replaces an older worse one', () => {
    const db = freshDb();
    importRecordedSales(db, { comps: [], coverage: parseCoveragePages([coveragePage({ county: 'Franklin', status: 'ERROR', run: '2026-12-08' })]).rows }, null);
    importRecordedSales(db, { comps: [], coverage: parseCoveragePages([coveragePage({ county: 'Franklin', status: 'OK', run: '2026-12-15' })]).rows }, null);
    expect((db.prepare("SELECT status FROM recorded_sales_coverage WHERE county = 'Franklin'").get() as { status: string }).status).toBe('OK');
  });

  it('a county whose recorded comps are shown but has no coverage row gets a NOT MONITORED note, not silence', () => {
    const db = freshDb();
    importRecordedSales(db, {
      comps: parseCompsPages([
        compPage({ ...colAt('Columbus OH'), key: 'Franklin|P1|2026-11-02|1000000' }),
        compPage({ market: 'Columbus OH', county: 'Delaware', key: 'Delaware|P9|2026-11-03|1500000', date: '2026-11-03', price: 1_500_000, address: '9 Way' }),
      ]).rows,
      coverage: parseCoveragePages([coveragePage({ county: 'Franklin', run: '2026-12-14' })]).rows,
    }, null);
    const notes = recordedCoverageForMarket(db, 'Columbus OH', '2026-12-17');
    expect(notes.find((n) => n.county === 'Franklin')?.status).toBe('OK');
    expect(notes.find((n) => n.county === 'Delaware')).toMatchObject({ status: 'NOT MONITORED' });
  });

  it('the comp set lists one source per county feed, not one per caveat combination', () => {
    const db = freshDb();
    importRecordedSales(db, pull([
      compPage({ ...colAt('Columbus OH'), key: 'Franklin|P1|2026-11-02|1000000' }),
      compPage({ ...colAt('Columbus OH'), key: 'Franklin|P2|2026-11-03|1200000', date: '2026-11-03', price: 1_200_000, flags: ['RATIO-REVIEW'] }),
    ]), null);
    const rows = recordedSalesForMarket(db, 'Columbus OH', '2026-12-17');
    const empty = CompSet.parse({ saleComps: [], rentComps: [], submarketStats: [], sources: [], sourcedAt: '2026-12-17T00:00:00Z' });
    const merged = mergeRecordedComps(empty, rows, []);
    expect(merged.sources.length).toBe(1);
    expect(merged.saleComps.find((c) => c.source.includes('RATIO-REVIEW'))).toBeTruthy();
  });
});

describe('refute round 2 (wf_6eb287f5-5b7) regressions', () => {
  const rows6 = Array.from({ length: 6 }, (_x, i) => compPage({ market: 'Columbus OH', county: 'Franklin', key: `Franklin|Q${i}|2026-10-0${i + 1}|${2000 + i}`, date: `2026-10-0${i + 1}`, price: 2000 + i, address: `${i} Q Way` }));
  const fr = (o: Parameters<typeof compPage>[0]) => compPage({ market: 'Columbus OH', county: 'Franklin', ...o });

  it('a corrected SALE DATE supersedes the old key, and one unknown coverage status cannot block it', () => {
    const db = freshDb();
    importRawPull(db, { comps: [fr({ key: 'Franklin|P1|2026-03-01|1000000', date: '2026-03-01', price: 1_000_000 }), ...rows6], coverage: [coveragePage({ county: 'Franklin' })] }, null);
    const res = importRawPull(db, { comps: [fr({ key: 'Franklin|P1|2026-03-04|1000000', date: '2026-03-04', price: 1_000_000 }), ...rows6], coverage: [coveragePage({ county: 'Franklin' }), coveragePage({ county: 'Franklin', status: 'PARTIAL' })] }, null);
    expect(res.coverageRejected).toBe(1);
    expect(recordedSalesForMarket(db, 'Columbus OH', '2026-12-17').filter((r) => r.parcelId === 'P1').map((r) => r.saleDate)).toEqual(['2026-03-04']);
  });
  it('a corrected price on a parcel-less row supersedes the old key (same county, address and date)', () => {
    const db = freshDb();
    importRawPull(db, { comps: [fr({ key: 'Franklin||2026-11-02|1000000', price: 1_000_000 }), ...rows6], coverage: [] }, null);
    importRawPull(db, { comps: [fr({ key: 'Franklin||2026-11-02|1100000', price: 1_100_000 }), ...rows6], coverage: [coveragePage({ county: 'Franklin', status: 'PARTIAL' })] }, null);
    expect(recordedSalesForMarket(db, 'Columbus OH', '2026-12-17').filter((r) => r.address === '1 Test Way').map((r) => r.salePrice)).toEqual([1_100_000]);
  });
  it('supersede does not retire a different parcel or a sale with a different date AND price', () => {
    const db = freshDb();
    importRawPull(db, { comps: [fr({ key: 'Franklin|P1|2026-03-01|900000', date: '2026-03-01', price: 900_000 }), ...rows6], coverage: [] }, null);
    importRawPull(db, { comps: [fr({ key: 'Franklin|P1|2026-09-09|1500000', date: '2026-09-09', price: 1_500_000 }), fr({ key: 'Franklin|P1|2026-03-01|900000', date: '2026-03-01', price: 900_000 }), ...rows6], coverage: [] }, null);
    expect(recordedSalesForMarket(db, 'Columbus OH', '2026-12-17').filter((r) => r.parcelId === 'P1').map((r) => r.salePrice).sort((x, y) => (x ?? 0) - (y ?? 0))).toEqual([900_000, 1_500_000]);
  });

  it('a conflicting duplicate Comp Key stores neither copy and is reported, in either order', () => {
    for (const pages of [[fr({}), fr({ flags: ['NONARMS'] })], [fr({ flags: ['NONARMS'] }), fr({})]]) {
      const db = freshDb();
      const res = importRawPull(db, { comps: [...pages, ...rows6], coverage: [] }, null);
      expect(res.rejected).toBe(2);
      expect(recordedSalesForMarket(db, 'Columbus OH', '2026-12-17').some((r) => r.address === '1 Test Way')).toBe(false);
    }
  });
  it('a repeated skipped retirement keeps ONE open data-quality row, whatever the counts', () => {
    const db = freshDb();
    importRawPull(db, { comps: [...rows6], coverage: [] }, null);
    importRawPull(db, { comps: [...rows6.slice(0, 5), compPage({ date: 'bad', key: 'Franklin|X|bad|1' })], coverage: [] }, null);
    importRawPull(db, { comps: [...rows6.slice(0, 4), compPage({ date: 'bad', key: 'Franklin|X|bad|1' })], coverage: [] }, null);
    const n = (db.prepare("SELECT COUNT(*) AS n FROM data_quality_issues WHERE kind = 'recorded-sales-retirement-skipped' AND status = 'open'").get() as { n: number }).n;
    expect(n).toBe(1);
  });

  it('a county with recorded sales shows its own coverage ERROR even when the coverage row has no market mapping', () => {
    const db = freshDb();
    importRawPull(db, {
      comps: [compPage({ market: 'Columbus OH', county: 'Zeta', key: 'Zeta|P1|2026-11-02|1000000' })],
      coverage: [coveragePage({ county: 'Zeta', status: 'ERROR', notes: 'feed down' })],
    }, null);
    expect(recordedCoverageForMarket(db, 'Columbus OH', '2026-12-17').find((n) => n.county === 'Zeta')).toMatchObject({ status: 'ERROR', note: 'feed down' });
  });

  it('web comps that carry their own source stay counted when the set-level sources list was empty', () => {
    const webOnly = CompSet.parse({ saleComps: [{ address: 'W', source: 'broker report' }], rentComps: [], submarketStats: [], sources: [], sourcedAt: '2026-12-17T00:00:00Z' });
    const row = { transactionKey: 'k', county: 'Franklin', state: 'OH', market: 'Columbus OH', parcelId: 'P', address: 'R', saleDate: '2026-12-01', salePrice: 1_000_000, buildingSf: 20_000, pricePsf: 50, sfSource: null, flags: [], parcelCount: 1, source: 'synthetic', firstSeen: null, lastSynced: null };
    expect(compSourceCount(mergeRecordedComps(webOnly, [row], []))).toBe(2);
  });
});

describe('refute round 3 (wf_df5d2665-a95) regressions', () => {
  const fr = (o: Parameters<typeof compPage>[0]) => compPage({ market: 'Columbus OH', county: 'Franklin', ...o });
  const rows20 = Array.from({ length: 20 }, (_x, i) => fr({ key: `Franklin|R${i}|2026-10-01|${5000 + i}`, date: '2026-10-01', price: 5000 + i, address: `${i} R Way` }));
  const pull = (pages: NotionPageLike[], rejected = 0) => ({ comps: parseCompsPages(pages).rows, coverage: [], rejected });

  it('a reject-bearing pull retires nothing, not even a distinct earlier sale of the same parcel at the same price', () => {
    const db = freshDb();
    const a = fr({ key: 'Franklin|P1|2025-03-01|1000000', date: '2025-03-01', price: 1_000_000, address: 'A' });
    const b = fr({ key: 'Franklin|P1|2026-06-01|1000000', date: '2026-06-01', price: 1_000_000, address: 'B' });
    importRecordedSales(db, pull([a, b, ...rows20]), null);
    const res = importRecordedSales(db, pull([b, ...rows20], 1), null);
    expect(res.retired).toBe(0);
    expect((db.prepare("SELECT active FROM recorded_sales WHERE transaction_key = 'Franklin|P1|2025-03-01|1000000'").get() as { active: number }).active).toBe(1);
  });
  it('a truncated pull retires nothing beyond the guarded bulk limit (no side path)', () => {
    const db = freshDb();
    importRecordedSales(db, pull([fr({ key: 'Franklin|P1|2026-06-01|900000', date: '2026-06-01', price: 900_000, address: 'A' }), fr({ key: 'Franklin|P1|2026-06-01|1000000', date: '2026-06-01', price: 1_000_000, address: 'B' }), ...rows20]), null);
    const res = importRecordedSales(db, pull([fr({ key: 'Franklin|P1|2026-06-01|1000000', date: '2026-06-01', price: 1_000_000, address: 'B' }), ...rows20.slice(0, 2)]), null);
    expect(res.retired).toBe(0);
    expect(res.retirementSkipped).toContain('would retire');
  });

  it('a conflicting duplicate deactivates the key an earlier run stored, logs it, and the sale stops showing as evidence', () => {
    for (const order of [[fr({}), fr({ flags: ['NONARMS'] })], [fr({ flags: ['NONARMS'] }), fr({})]]) {
      const db = freshDb();
      importRawPull(db, { comps: [fr({}), ...rows20], coverage: [] }, null);
      expect(recordedSalesForMarket(db, 'Columbus OH', '2026-12-17').some((r) => r.address === '1 Test Way')).toBe(true);
      const res = importRawPull(db, { comps: [...order, ...rows20], coverage: [] }, null);
      expect(res.conflictsDeactivated).toBe(1);
      expect(recordedSalesForMarket(db, 'Columbus OH', '2026-12-17').some((r) => r.address === '1 Test Way')).toBe(false);
      expect((db.prepare("SELECT COUNT(*) AS n FROM data_quality_issues WHERE kind = 'recorded-sales-conflicting-duplicate'").get() as { n: number }).n).toBe(1);
    }
  });

  it('rent-comp sources stay counted when the set-level sources list was empty', () => {
    const set = CompSet.parse({ saleComps: [{ address: 'W', source: 'LoopNet' }], rentComps: [{ address: 'X', source: 'CoStar' }, { address: 'Y', source: 'Crexi' }], submarketStats: [], sources: [], sourcedAt: '2026-12-17T00:00:00Z' });
    const row = { transactionKey: 'k', county: 'Franklin', state: 'OH', market: 'Columbus OH', parcelId: 'P', address: 'R', saleDate: '2026-12-01', salePrice: 1_000_000, buildingSf: 20_000, pricePsf: 50, sfSource: null, flags: [], parcelCount: 1, source: 'synthetic', firstSeen: null, lastSynced: null };
    expect(compSourceCount(mergeRecordedComps(set, [row], []))).toBeGreaterThanOrEqual(compSourceCount(set));
  });

  it('an identical coverage re-run does not rewrite the row or count as an upsert', () => {
    const db = freshDb();
    const cov = { comps: [], coverage: parseCoveragePages([coveragePage({ county: 'Franklin' })]).rows };
    importRecordedSales(db, cov, null);
    db.prepare("UPDATE recorded_sales_coverage SET imported_at = '2000-01-01 00:00:00'").run();
    const res = importRecordedSales(db, cov, null);
    expect(res.coverageUpserted).toBe(0);
    expect((db.prepare('SELECT imported_at FROM recorded_sales_coverage').get() as { imported_at: string }).imported_at).toBe('2000-01-01 00:00:00');
  });

  it('the CLI loads .env like its sibling Notion-reading scripts', () => {
    const src = readFileSync(join(process.cwd(), 'scripts', 'import-recorded-sales.ts'), 'utf8');
    expect(src).toMatch(/import \{ loadEnvFile \} from '\.\.\/server\/load-env'/);
    expect(src).toMatch(/loadEnvFile\(\)/);
  });
});

describe('refute round 4 (wf_8700451b-45d) regressions', () => {
  const fr = (o: Parameters<typeof compPage>[0]) => compPage({ market: 'Columbus OH', county: 'Franklin', ...o });
  const keyed = (n: number, tag: string) => Array.from({ length: n }, (_x, i) => fr({ key: `Franklin|${tag}${i}|2026-10-01|${7000 + i}`, date: '2026-10-01', price: 7000 + i, address: `${tag}${i} Way` }));
  const pull = (pages: NotionPageLike[]) => ({ comps: parseCompsPages(pages).rows, coverage: [], rejected: 0 });

  it('the over-limit guard counts the live rows from BEFORE the run, so a no-overlap pull with more new keys cannot retire them all', () => {
    const db = freshDb();
    importRecordedSales(db, pull(keyed(10, 'OLD')), null);
    const res = importRecordedSales(db, pull(keyed(11, 'NEW')), null);
    expect(res.retired).toBe(0);
    expect(res.retirementSkipped).toContain('10 of 10');
    expect((db.prepare('SELECT COUNT(*) AS n FROM recorded_sales WHERE active = 1').get() as { n: number }).n).toBe(21);
  });

  it('a future-dated coverage row is rejected and never hides a real ERROR, in either page order', () => {
    const err = coveragePage({ county: 'Franklin', status: 'ERROR', run: '2026-12-18', notes: 'feed down' });
    const future = coveragePage({ county: 'Franklin', status: 'OK', run: '2027-12-01' });
    for (const pages of [[err, future], [future, err]]) {
      const out = parseCoveragePages(pages, '2026-12-19');
      expect(out.rows).toHaveLength(1);
      expect(out.rows[0]).toMatchObject({ status: 'ERROR', runDate: '2026-12-18' });
      expect(out.rejected).toHaveLength(1);
    }
  });
  it('the read side never shows a stored future-dated OK as healthy', () => {
    const db = freshDb();
    db.prepare("INSERT INTO recorded_sales_coverage (county, state, market, status, run_date) VALUES ('Franklin','OH','Columbus OH','OK','2027-12-01')").run();
    expect(recordedCoverageForMarket(db, 'Columbus OH', '2026-12-19')[0]).toMatchObject({ status: 'WARN' });
  });

  it('a newer coverage page the parser cannot read turns the older OK into WARN; an OLDER unreadable page does not touch a newer OK', () => {
    const ok = coveragePage({ county: 'Franklin', status: 'OK', run: '2026-12-08' });
    const bad = coveragePage({ county: 'Franklin', status: 'PARTIAL', run: '2026-12-15' });
    for (const pages of [[ok, bad], [bad, ok]]) {
      const rows = parseCoveragePages(pages, '2026-12-19').rows;
      expect(rows[0]).toMatchObject({ status: 'WARN', runDate: '2026-12-15' });
      expect(rows[0]?.notes).toContain('could not be read');
    }
    const newerOk = coveragePage({ county: 'Franklin', status: 'OK', run: '2026-12-15' });
    const olderBad = coveragePage({ county: 'Franklin', status: 'PARTIAL', run: '2026-12-08' });
    expect(parseCoveragePages([newerOk, olderBad], '2026-12-19').rows[0]).toMatchObject({ status: 'OK' });
  });

  it('a page rejected for a key already stored deactivates that stored row and logs it', () => {
    const db = freshDb();
    const good = fr({ key: 'Franklin|P1|2026-11-02|1000000' });
    const rest = keyed(8, 'Z');
    importRawPull(db, { comps: [good, ...rest], coverage: [] }, null);
    expect(recordedSalesForMarket(db, 'Columbus OH', '2026-12-17').some((r) => r.address === '1 Test Way')).toBe(true);
    const res = importRawPull(db, { comps: [fr({ key: 'Franklin|P1|2026-11-02|1000000', address: '' }), ...rest], coverage: [] }, null);
    expect(res.conflictsDeactivated).toBe(1);
    expect(recordedSalesForMarket(db, 'Columbus OH', '2026-12-17').some((r) => r.address === '1 Test Way')).toBe(false);
    expect((db.prepare("SELECT COUNT(*) AS n FROM data_quality_issues WHERE kind = 'recorded-sales-conflicting-duplicate'").get() as { n: number }).n).toBe(1);
  });
  it('a valid copy next to a rejected copy of the same key is not stored either', () => {
    const out = parseCompsPages([fr({ key: 'Franklin|P1|2026-11-02|1000000' }), fr({ key: 'Franklin|P1|2026-11-02|1000000', address: '' })]);
    expect(out.rows).toHaveLength(0);
    expect(out.conflicts).toEqual(['Franklin|P1|2026-11-02|1000000']);
  });

  it('a county with no market mapping is reported once to data_quality_issues, however often it re-imports', () => {
    const db = freshDb();
    const cov = { comps: [], coverage: parseCoveragePages([coveragePage({ county: 'Zeta' })], '2026-12-19').rows };
    importRecordedSales(db, cov, null);
    importRecordedSales(db, cov, null);
    expect((db.prepare("SELECT COUNT(*) AS n FROM data_quality_issues WHERE kind = 'recorded-sales-unmapped-county'").get() as { n: number }).n).toBe(1);
  });
});

describe('refute round 5 (wf_cf584dd9-556) regressions', () => {
  const fr = (o: Parameters<typeof compPage>[0]) => compPage({ market: 'Columbus OH', county: 'Franklin', ...o });
  const keyed = (n: number, tag: string) => Array.from({ length: n }, (_x, i) => fr({ key: `Franklin|${tag}${i}|2026-10-01|${9000 + i}`, date: '2026-10-01', price: 9000 + i, address: `${tag}${i} Way` }));
  const baseRow = { transactionKey: 'k', county: 'Franklin', state: 'OH', market: 'Columbus OH', parcelId: 'P', address: 'R', saleDate: '2026-12-01', salePrice: 1_000_000, buildingSf: 20_000, pricePsf: 50, sfSource: null as string | null, flags: [] as string[], parcelCount: 1, source: 'synthetic', firstSeen: null, lastSynced: null };
  const empty = CompSet.parse({ saleComps: [], rentComps: [], submarketStats: [], sources: [], sourcedAt: '2026-12-17T00:00:00Z' });

  it('a newer unreadable page never makes an older ERROR look better, and keeps its note', () => {
    const err = coveragePage({ county: 'Franklin', status: 'ERROR', run: '2026-12-08', notes: 'feed down' });
    const bad = coveragePage({ county: 'Franklin', status: 'PARTIAL', run: '2026-12-15' });
    for (const pages of [[err, bad], [bad, err]]) {
      const row = parseCoveragePages(pages, '2026-12-19').rows[0];
      expect(row).toMatchObject({ status: 'ERROR', runDate: '2026-12-15' });
      expect(row?.notes).toContain('feed down');
      expect(row?.notes).toContain('could not be read');
    }
  });
  it('the unreadable-coverage pass gives one result for every ordering of the pages', () => {
    const pages = [coveragePage({ county: 'Franklin', status: 'OK', run: '2026-12-08' }), coveragePage({ county: 'Franklin', status: 'ZZZ', run: null }), coveragePage({ county: 'Franklin', status: 'AAA', run: '2026-12-15' })];
    const perms = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
    const outs = perms.map((o) => JSON.stringify(parseCoveragePages(o.map((i) => pages[i] as NotionPageLike), '2026-12-19').rows));
    expect(new Set(outs).size).toBe(1);
  });
  it('an unreadable coverage page is logged once to data_quality_issues', () => {
    const db = freshDb();
    const raw = { comps: [], coverage: [coveragePage({ county: 'Franklin', status: 'OK', run: '2026-12-08' }), coveragePage({ county: 'Franklin', status: 'PARTIAL', run: '2026-12-15' })] };
    importRawPull(db, raw, null);
    importRawPull(db, raw, null);
    expect((db.prepare("SELECT COUNT(*) AS n FROM data_quality_issues WHERE kind = 'recorded-sales-coverage-unreadable'").get() as { n: number }).n).toBe(1);
  });

  it('rejected-page deactivations obey the same cap as bulk retirement', () => {
    const db = freshDb();
    const live = keyed(12, 'C');
    importRawPull(db, { comps: live, coverage: [] }, null);
    const broken = live.slice(4).map((pg) => ({ ...pg, properties: { ...(pg.properties as Record<string, unknown>), 'Property Address': { title: [{ plain_text: '' }] } } }));
    const res = importRawPull(db, { comps: [...live.slice(0, 4), ...broken], coverage: [] }, null);
    expect(res.conflictsDeactivated).toBe(0);
    expect(res.retirementSkipped).toBeTruthy(); // reported (the bulk-retirement message wins: every active conflict key is also stale)
    expect((db.prepare('SELECT COUNT(*) AS n FROM recorded_sales WHERE active = 1').get() as { n: number }).n).toBe(12);
  });

  it('a comp whose SF came from a building footprint says so beside its SF and $/SF', () => {
    const out = mergeRecordedComps(empty, [{ ...baseRow, sfSource: 'footprint' }, { ...baseRow, transactionKey: 'k2', address: 'S', sfSource: 'in-layer' }], []);
    expect(out.saleComps.find((c) => c.address === 'R')?.source).toContain('SF-FOOTPRINT');
    expect(out.saleComps.find((c) => c.address === 'S')?.source).not.toContain('SF-FOOTPRINT');
  });
  it('rows from one county with different per-row Source strings add ONE feed to the comp set', () => {
    const out = mergeRecordedComps(empty, [{ ...baseRow, source: 'book 1 pg 2' }, { ...baseRow, transactionKey: 'k2', address: 'S', source: 'book 7 pg 9' }], []);
    expect(out.sources).toEqual(['County recorded sale: Franklin']);
  });

  it('the monitor SOURCE UNAVAILABLE status is accepted, stored, and shown as a warning-class note', () => {
    const db = freshDb();
    const cov = parseCoveragePages([coveragePage({ county: 'Franklin', status: 'SOURCE UNAVAILABLE', run: '2026-12-15', notes: 'county retired its feed' })], '2026-12-19');
    expect(cov.rejected).toHaveLength(0);
    importRecordedSales(db, { comps: [], coverage: cov.rows }, null);
    expect(recordedCoverageForMarket(db, 'Columbus OH', '2026-12-19')[0]).toMatchObject({ status: 'SOURCE UNAVAILABLE', note: 'county retired its feed' });
    expect(parseCoveragePages([coveragePage({ county: 'Franklin', status: 'OK', run: '2026-12-15' }), coveragePage({ county: 'Franklin', status: 'SOURCE UNAVAILABLE', run: '2026-12-15' })], '2026-12-19').rows[0]?.status).toBe('SOURCE UNAVAILABLE');
  });
});

describe('display-time coverage (STALE follow-up)', () => {
  const seedStale = (db: WarehouseDb) => importRecordedSales(db, {
    comps: parseCompsPages([compPage({ market: 'Columbus OH', county: 'Franklin', address: 'A', date: '2026-12-01', key: 'Franklin|PA|2026-12-01|1000000' })]).rows,
    coverage: parseCoveragePages([coveragePage({ county: 'Franklin', run: '2026-12-01', notes: 'monitor note' })], '2026-12-19').rows,
  }, null);
  it('the facts read returns the RAW stored verdict (OK even when old) with the monitor notes, never STALE', () => {
    const db = freshDb(); seedStale(db);
    expect(recordedCoverageFactsForMarket(db, 'Columbus OH')[0]).toMatchObject({ county: 'Franklin', status: 'OK', runDate: '2026-12-01', notes: 'monitor note' });
  });
  it('a merged-and-cached set ages: stored OK, rendered STALE later', async () => {
    const { forDisplay } = await import('../../src/lib/recorded-coverage');
    const db = freshDb(); seedStale(db);
    const cached = CompSet.parse(JSON.parse(JSON.stringify(mergeRecordedComps(
      CompSet.parse({ sourcedAt: '2026-12-05T00:00:00Z' }), recordedSalesForMarket(db, 'Columbus OH', '2026-12-05'), recordedCoverageFactsForMarket(db, 'Columbus OH')))));
    expect(cached.recordedCoverage[0]?.status).toBe('OK');
    expect(forDisplay(cached, '2026-12-10').recordedCoverage[0]?.status).toBe('OK');
    expect(forDisplay(cached, '2026-12-20').recordedCoverage[0]?.status).toBe('STALE');
  });
  it('the dated read still derives for callers that pass today', () => {
    const db = freshDb(); seedStale(db);
    expect(recordedCoverageForMarket(db, 'Columbus OH', '2026-12-20')[0]).toMatchObject({ status: 'STALE' });
  });
});
