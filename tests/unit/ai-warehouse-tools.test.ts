// @vitest-environment node
//
// Ask over the warehouse (server/ai/warehouse-tools.ts) and its injection into runAgent.
// All names and amounts are synthetic.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PortfolioSnapshot } from '../../src/contracts/index';
import { AcquisitionInput } from '../../src/contracts/acquisition';
import { runAgent, type AgentEvent } from '../../server/ai/agent';
import { TOOL_DEFS, type WarehouseToolContext } from '../../server/ai/tools';
import { WAREHOUSE_TOOL_DEFS, warehouseToolset } from '../../server/ai/warehouse-tools';
import { openWarehouse } from '../../server/warehouse/db';
import type { WarehouseDb } from '../../server/warehouse/db';
import { persistAndLogScore } from '../../server/warehouse/acq-engine';
import { parseRuleset } from '../../server/warehouse/acquisition';
import type { PcaOverlay } from '../../src/analytics/pca-intelligence';
import type { ExtraAssetFact } from '../../src/analytics/asset-clock';
import { loadTestRct } from '../support/rct';

const RULESET = parseRuleset(JSON.parse(readFileSync(resolve(process.cwd(), 'config/acquisition-ruleset.v1.json'), 'utf8')));
const STRONG = {
  dealId: 'x', price: 3_500_000, maxBuildingSf: 42_000, totalSf: 60_000, productType: 'shallow-bay-multi', officePct: 0.1,
  clearHeightFt: 28, hasDriveIn: true, hasDock: true, dockCount: 6, driveInCount: 6, multiStory: false, truckCourtFt: 120,
  constructionType: 'tilt-precast', yearBuilt: 2005, sfhaOnPad: false, groundLeased: false, envRemediationPctOfPrice: 0,
  use: { automotive: false, childRelated: false, childSafetyReviewed: false },
  allInBasis: 3_600_000, stabilizedYoc: 0.12, leveredIrr: 0.18, unleveredIrr10yr: 0.12, singleTenant: false, environmentalHeavyUse: false,
  exitCapPct: 0.075, ust10yr: 0.043, ustAsOf: '2026-11-10', underwriteHorizonYrs: 5, clusterTier: 'owned-submarket', sellerMotivationScore: 0.8,
  isVacant: false, inPlaceRentPsf: 4.5, marketRentPsf: 6.0, waltYears: 1.5, valueAddScore: 0.5,
  ddKnown: { flood: true, zoning: true, roof: true, 'deferred-maintenance-capex': true },
};

let dir: string;
let dbPath: string;
let db: WarehouseDb;

function ledger(propertyId: string, period: string, grain: 'year' | 'ytd', rows: Array<[string, string, number]>): void {
  const id = db.prepare(
    `INSERT INTO import_batches (file_name, file_hash, raw_path, imported_at, property_id, period_start, period_end, period_grain, basis, status, version)
     VALUES (?, ?, 'x', '2026-02-01T00:00:00Z', ?, ?, ?, ?, 'cash', 'committed', 1)`,
  ).run(`${propertyId}-${period}`, `${propertyId}-${period}`, propertyId, `${period}-01-01`, grain === 'year' ? `${period}-12-31` : `${period}-06-30`, grain).lastInsertRowid;
  for (const [cat, cls, amount] of rows) {
    db.prepare(
      `INSERT INTO ledger_entries (import_id, property_id, period, raw_account, amount, normalized_category, classification, is_active) VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
    ).run(id, propertyId, period, cat, amount, cat, cls);
  }
}

const candidate = (id: string, source: string, address: string, notionDealId: string | null = null): void => {
  db.prepare(`INSERT INTO acq_candidates (id, source, address, status, notion_deal_id) VALUES (?, ?, ?, 'active', ?)`).run(id, source, address, notionDealId);
};
const score = (id: string) => persistAndLogScore(db, id, AcquisitionInput.parse({ ...STRONG, dealId: id }), RULESET, loadTestRct());

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ask-wh-'));
  dbPath = join(dir, 'w.sqlite');
  db = openWarehouse(dbPath);
  for (const [id, name, sf] of [['alpha', '10 Alpha Rd, Testville', 10_000], ['beta', '20 Beta Rd, Testville', 20_000]] as const) {
    db.prepare(`INSERT INTO property_master (id, name, rentable_sf, ownership_pct, property_manager) VALUES (?, ?, ?, 0.5, 'Manager One')`).run(id, name, sf);
  }
  ledger('alpha', '2024', 'year', [['Rent', 'revenue', 90_000], ['Taxes', 'opex', 10_000]]);
  ledger('alpha', '2025', 'year', [['Rent', 'revenue', 100_000], ['Taxes', 'opex', 30_000]]);
  ledger('alpha', '2026', 'ytd', [['Rent', 'revenue', 50_000], ['Taxes', 'opex', 5_000]]);
  ledger('beta', '2025', 'year', [['Rent', 'revenue', 200_000], ['Taxes', 'opex', 40_000]]);
  // Usable data in an unclassified cohort: the shape that makes buildInsuranceAnalysis INSERT a flag.
  db.prepare(
    `INSERT INTO property_insurance_policies (property_id, insurer, policy_number, effective_date, expiration_date, premium_annual, coverage_tiv, policy_type, source, source_date, ingested_by)
     VALUES ('alpha', 'Carrier One', 'P1', '2026-01-01', '2027-01-01', 5000, 1000000, 'Flood', 't', '2026-01-01', 't')`,
  ).run();
  db.prepare(
    `INSERT INTO property_tax_assessments (property_id, tax_year, jurisdiction, assessed_value, assessment_ratio, millage_rate, annual_tax_billed, source) VALUES ('alpha', 2025, 'Test County', 500000, 1, 20, 10000, 'portal')`,
  ).run();
  candidate('parcel:1', 'parcel-screen', '1 Parcel Way');
  candidate('deal:page-pub', 'notion-pipeline', 'Public Flex', 'page-pub');
  candidate('deal:page-sec', 'notion-pipeline', 'Hidden Harbor', 'page-sec');
  candidate('deal:page-unk', 'notion-pipeline', 'Unmatched Place', 'page-unk');
  candidate('manual:9', 'manual', 'Manual Place');
  candidate('parcel:2', 'parcel-screen', '2 Rosterclaimed St');
  for (const id of ['parcel:1', 'deal:page-pub', 'deal:page-sec', 'deal:page-unk', 'manual:9', 'parcel:2']) await score(id);
});
afterAll(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
afterEach(() => vi.unstubAllGlobals());

const snapshot = (over: Record<string, unknown> = {}): PortfolioSnapshot =>
  ({
    meta: { asOf: '2026-06-01', scenario: 'Base' },
    properties: [{ id: 'alpha', name: '10 Alpha Rd, Testville', estValue100: 400_000, oxfordOwnPct: 0.5 }],
    deals: [
      { id: 'pub', name: 'Public Flex', shortName: null, location: null, confidential: false, notionDealId: null },
      { id: 'sec', name: 'Hidden Harbor', shortName: null, location: null, confidential: true, notionDealId: null },
    ],
    ...over,
  }) as unknown as PortfolioSnapshot;

const scan = (v: unknown) => (JSON.stringify(v).includes('Rosterclaimed') ? { dealLabel: 'X' } : null);
const run = (name: string, input: Record<string, unknown> = {}, ctx: Partial<WarehouseToolContext> = {}) =>
  warehouseToolset(() => dbPath).run(name, input, { snapshot: snapshot(), confidentialScan: scan, ...ctx });

describe('warehouse tools: P&L', () => {
  it('returns a property\'s history with period, grain and the 100% basis on the result', () => {
    const r = run('get_property_financials', { property: 'ALPHA rd.' });
    const d = r.data as { basis: string; properties: Array<{ periods: Array<Record<string, unknown>>; expensesByCategoryUsd: Record<string, unknown> }> };
    expect(d.basis).toMatch(/100% of the property/);
    expect(d.properties).toHaveLength(1);
    expect(d.properties[0]!.periods.map((p) => [p.period, p.grain, p.noiUsd])).toEqual([['2024', 'year', 80_000], ['2025', 'year', 70_000], ['2026', 'ytd', 45_000]]);
    expect(d.properties[0]!.periods[1]!.noiGrowth).toBe('-12.5%');
    expect(d.properties[0]!.periods[2]).not.toHaveProperty('noiGrowth'); // partial vs full year
    expect(d.properties[0]!.expensesByCategoryUsd['2025']).toEqual({ Taxes: 30_000 });
    expect(r.refs).toEqual([{ type: 'property', id: 'alpha', label: '10 Alpha Rd, Testville' }]);
  });

  it('with no property, shows each one\'s latest FULL year, not the partial one, and cites only snapshot properties', () => {
    const r = run('get_property_financials');
    expect((r.data as { properties: Array<{ period: string }> }).properties.map((p) => p.period)).toEqual(['2025', '2025']);
    expect(r.refs.map((x) => x.id)).toEqual(['alpha']); // beta is not in this snapshot
  });

  it('an unknown property names the choices instead of answering for everyone', () => {
    const d = run('get_property_financials', { property: 'nowhere' }).data as { error: string; properties: string[] };
    expect(d.error).toMatch(/No warehouse property/);
    expect(d.properties).toHaveLength(2);
    expect(run('get_property_financials', { property: '...' }).data).toHaveProperty('error'); // punctuation is not "all"
  });

  it('decomposes the NOI change between the two latest full years, expenses signed as NOI effects', () => {
    const d = run('get_noi_drivers', { property: 'alpha' }).data as Record<string, unknown>;
    expect(d).toMatchObject({ from: '2024', to: '2025', noiChangeUsd: -10_000 });
    expect(d.drivers).toEqual([
      { category: 'Taxes', noiEffectUsd: -20_000, shareOfChange: '200.0%' },
      { category: 'Rent', noiEffectUsd: 10_000, shareOfChange: '-100.0%' },
    ]);
  });

  it('refuses to compare a full year with a partial one, reversed periods, or an ambiguous property', () => {
    expect((run('get_noi_drivers', { property: 'alpha', from: '2025', to: '2026' }).data as { error: string }).error).toMatch(/different lengths/);
    expect(run('get_noi_drivers', { property: 'alpha', from: '2025', to: '2024' }).data).toHaveProperty('error');
    expect((run('get_noi_drivers', { property: 'testville' }).data as { error: string }).error).toMatch(/More than one/);
  });

  it('ranks a cost metric with the direction spelled out and defaults to the latest full-year cohort', () => {
    const d = run('get_property_benchmarks', { metric: 'taxesPerSf' }).data as { period: string; rankOrder: string; ranking: Array<{ value: number }>; cohort: string };
    expect(d.period).toBe('2025');
    expect(d.rankOrder).toMatch(/worst/);
    expect(d.ranking.map((x) => x.value)).toEqual([3, 2]);
    expect(d.cohort).toMatch(/not a market/);
    expect(run('get_property_benchmarks', { metric: 'nope' }).data).toHaveProperty('metrics');
  });
});

describe('warehouse tools: deal scores', () => {
  const addresses = (ctx: Partial<WarehouseToolContext> = {}): string[] =>
    (run('get_deal_scores', {}, ctx).data as { candidates: Array<{ deal: string }> }).candidates.map((c) => c.deal).sort();

  it('shows deals cleared as public; drops county rows, confidential, unmatched, manual and roster-claimed ones', () => {
    const r = run('get_deal_scores');
    expect(addresses()).toEqual(['Public Flex']);
    expect(JSON.stringify(r)).not.toMatch(/Hidden|Unmatched|Manual Place|Rosterclaimed|page-sec/);
    expect(r.refs).toEqual([{ type: 'deal', id: 'pub', label: 'Public Flex' }]);
  });

  it('drops a deal the moment the live roster tightens it', () => {
    const s = snapshot();
    s.deals = s.deals.map((d) => ({ ...d, confidential: true }));
    expect(addresses({ snapshot: s })).toEqual([]);
  });

  it('a public deal does not clear a candidate that shares a confidential deal\'s address', () => {
    db.prepare(`UPDATE acq_candidates SET address = '4410 SAMPLE RD', state = 'OH' WHERE id = 'manual:9'`).run();
    try {
      const s = snapshot();
      s.deals.push({ ...s.deals[0]!, id: 'p2', name: '4410 SAMPLE RD', location: 'Exampleville, OH' });
      expect(addresses({ snapshot: s })).toContain('4410 SAMPLE RD');
      s.deals.push({ ...s.deals[1]!, id: 'k', name: 'Project Kestrel', location: '4410 E. Sample Road, Exampleville, OH' });
      expect(addresses({ snapshot: s })).toEqual(['Public Flex']);
    } finally { db.prepare(`UPDATE acq_candidates SET address = 'Manual Place', state = NULL WHERE id = 'manual:9'`).run(); }
  });

  it('refuses while the deal pipeline is unreadable, since confidential deals may be missing from the list', () => {
    const s = snapshot({ dataQuality: [{ entity: 'deals', field: 'pipeline', severity: 'error' }] });
    expect(run('get_deal_scores', {}, { snapshot: s }).data).toEqual({ error: expect.stringMatching(/unavailable/) });
  });

  it('a search for a withheld deal reads exactly like a search for one that does not exist', () => {
    expect(run('get_deal_scores', { query: 'hidden harbor' })).toEqual(run('get_deal_scores', { query: 'zzz' }));
  });

  it('a score from an older regime is a past result, with no top-level verdict', () => {
    db.prepare(`UPDATE acq_score_inputs SET ruleset_version = '1.0.0' WHERE candidate_id = 'deal:page-pub'`).run();
    const c = (run('get_deal_scores', { query: 'public flex' }).data as { candidates: Array<Record<string, unknown>> }).candidates[0]!;
    expect(c.scoreState).toBe('stale');
    expect(c).not.toHaveProperty('verdict');
    expect(c).not.toHaveProperty('composite');
    expect(c).toHaveProperty('pastResult.verdict');
    expect((c.outOfDateBecause as string[]).join()).toMatch(/1\.0\.0/);
  });
});

describe('warehouse tools: registers and safety', () => {
  it('tax separates the 100% bill from the Oxford-share saving', () => {
    const d = run('get_property_tax', { property: 'alpha' }).data as { basis: string; assessments: unknown[]; opportunities: Array<{ savingsOxfordShareUsd: number }> };
    expect(d.assessments).toHaveLength(1);
    expect(d.basis).toMatch(/Oxford-share/);
    expect(d.opportunities[0]!.savingsOxfordShareUsd).toBe(1_000); // (500k-400k) x 20/1000 x 50%
  });

  it('asking about insurance answers but never writes the engine\'s data-quality flag', () => {
    const count = () => (db.prepare('SELECT COUNT(*) AS n FROM data_quality_issues').get() as { n: number }).n;
    const before = count();
    const d = run('get_insurance', { property: 'alpha' }).data as { byExpiry: Array<{ carrier: string }> };
    expect(d.byExpiry.map((p) => p.carrier)).toEqual(['Carrier One']);
    expect(count()).toBe(before);
  });

  it('condition figures are sent without the typed text beside them', () => {
    db.prepare(`INSERT INTO pca_open_items (item_no, severity, property_text, issue, action_needed) VALUES (1, 'High', '10 Alpha Rd', 'Roof priced against Hidden Harbor', 'Call roofer')`).run();
    db.prepare(`INSERT INTO pca_reports (report_id, property_key, property_label, property_master_id, report_date, usability_class, immediate_usd) VALUES ('r1', 'alpha', '10 Alpha Rd', 'alpha', '2026-01', 'current', 7000)`).run();
    const text = JSON.stringify(run('get_property_condition', { property: 'alpha' }).data);
    expect(text).toContain('7000');
    expect(text).not.toMatch(/Hidden Harbor|Call roofer/);
  });

  it('condition records for buildings not owned never appear, in rows, quotes, open items or the error list', () => {
    db.prepare(`INSERT INTO pca_reports (report_id, property_key, property_label, report_date, usability_class, immediate_usd) VALUES ('r2', 'target', 'Diligence Target', '2026-01', 'current', 9)`).run();
    db.prepare(`INSERT INTO pca_open_items (item_no, severity, property_text, issue) VALUES (2, 'High', 'Diligence Target', 'Sinkhole')`).run();
    for (const input of [{}, { property: 'target' }, { property: 'zzz' }]) {
      expect(JSON.stringify(run('get_property_condition', input))).not.toMatch(/Diligence|Sinkhole/);
    }
    expect(run('get_property_condition', { property: 'target' })).toEqual(run('get_property_condition', { property: 'zzz' }));
  });

  // The tool opens its own connection, so extra rows are committed and then removed.
  const withRows = (insert: () => void, undo: string[], check: () => void): void => {
    insert();
    try { check(); } finally { for (const q of undo) db.prepare(q).run(); }
  };

  it('condition figures carry the same curated corrections as the screen', () => {
    // fixtures/synthetic pca-overlay corrects report R08 to $900 immediate, $0 short-term.
    const table = JSON.parse(readFileSync(resolve(process.cwd(), 'config/local/pca-overlay.json'), 'utf8')) as { overlay: PcaOverlay };
    const c = table.overlay.corrections.find((x) => x.set.immediateUsd !== undefined)!;
    withRows(
      () => db.prepare(`INSERT INTO pca_reports (report_id, property_key, property_master_id, property_label, report_date, usability_class, immediate_usd, short_term_usd) VALUES (?, ?, 'beta', 'x', '2025-10', 'current', 99000, 88000)`).run(c.reportId, c.propertyKey),
      [`DELETE FROM pca_reports WHERE report_id = '${c.reportId}'`],
      () => {
        const d = run('get_property_condition', { property: 'beta' }).data as { reports: Array<Record<string, unknown>> };
        expect(d.reports[0]!.immediateUsd).toBe(Math.round(c.set.immediateUsd!));
        expect(d.reports[0]!.immediateUsd).not.toBe(99_000);
      },
    );
  });

  it('deal scores rank a clean PURSUE above flagged rows with a higher composite, and leave out killed ones', () => {
    const verdict = (id: string): string => (db.prepare('SELECT s.verdict AS v FROM acq_candidates c JOIN acq_scores s ON s.id = c.current_score_id WHERE c.id = ?').get(id) as { v: string }).v;
    const set = (id: string, v: string, composite: number): void => {
      db.prepare('UPDATE acq_scores SET verdict = ?, composite = ? WHERE id = (SELECT current_score_id FROM acq_candidates WHERE id = ?)').run(v, composite, id);
    };
    const before = verdict('manual:9');
    const snap = snapshot();
    snap.deals.push({ ...snap.deals[0]!, id: 'p9', name: 'Manual Place', location: 'Exampleville, OH' });
    db.prepare(`UPDATE acq_candidates SET state = 'OH' WHERE id = 'manual:9'`).run();
    const deals = (): string[] => (run('get_deal_scores', {}, { snapshot: snap }).data as { candidates: Array<{ deal: string }> }).candidates.map((c) => c.deal);
    try {
      set('manual:9', 'PURSUE', 80); set('deal:page-pub', 'GATE-FLAGGED', 95);
      expect(deals()).toEqual(['Manual Place', 'Public Flex']);
      set('deal:page-pub', 'KILLED', 95);
      expect(deals()).toEqual(['Manual Place']);
    } finally { db.prepare(`UPDATE acq_candidates SET state = NULL WHERE id = 'manual:9'`).run(); set('manual:9', before, 90); set('deal:page-pub', before, 90); }
  });

  it('health anomalies come from the latest comparable period, so a trailing ytd does not hide them', () => {
    const d = run('get_property_health', { property: 'alpha' }).data as { properties: Array<{ anomalyPeriod: string; anomalies: unknown[] }> };
    expect(d.properties[0]!.anomalyPeriod).toBe('2025');
    expect(d.properties[0]!.anomalies.length).toBeGreaterThan(0); // taxes tripled 2024 to 2025
  });

  it('an assessed value travels with its ratio', () => {
    withRows(
      () => db.prepare(`INSERT INTO property_tax_assessments (property_id, tax_year, jurisdiction, assessed_value, assessment_ratio, annual_tax_billed, source) VALUES ('beta', 2025, 'Test County', 350000, 0.35, 9000, 'portal')`).run(),
      [`DELETE FROM property_tax_assessments WHERE property_id = 'beta'`],
      () => {
        const text = JSON.stringify(run('get_property_tax', { property: 'beta' }).data);
        expect(text).toMatch(/"assessedValueUsd":350000,"assessmentRatio":"35\.0%"/);
        expect(text).toMatch(/only when assessmentRatio is 100%/);
      },
    );
  });

  it('a shared number prefix is not the same property, and a match without P&L is named, not skipped', () => {
    withRows(
      () => { for (const [id, name] of [['a110', '110 Alpha Rd'], ['a10b', '10 Alpha Rd Annex']]) db.prepare(`INSERT INTO property_master (id, name, rentable_sf) VALUES (?, ?, 1000)`).run(id, name); },
      [`DELETE FROM property_master WHERE id IN ('a110', 'a10b')`],
      () => {
        const d = run('get_property_financials', { property: '10 alpha' }).data as { noHistoryFor: string[]; properties: unknown[] };
        expect(d.properties).toHaveLength(1);
        expect(d.noHistoryFor).toEqual(['10 Alpha Rd Annex']);
        // One has a ledger and one does not: still ambiguous, never quietly answered for the one with data.
        expect((run('get_noi_drivers', { property: '10 alpha' }).data as { error: string }).error).toMatch(/More than one/);
      },
    );
  });

  it('insurance says when the total holds expired terms or a premium that is not on file', () => {
    withRows(
      () => {
        const add = db.prepare(`INSERT INTO property_insurance_policies (property_id, insurer, policy_number, effective_date, expiration_date, premium_annual, coverage_tiv, policy_type, source, source_date, ingested_by) VALUES (?, 'Carrier Two', ?, '2019-01-01', '2020-01-01', ?, 1000000, ?, 't', '2026-01-01', 't')`);
        add.run('beta', 'B1', 9000, 'Property'); add.run('beta', 'B2', null, 'Umbrella');
      },
      [`DELETE FROM property_insurance_policies WHERE property_id = 'beta'`],
      () => {
        const d = run('get_insurance', { property: 'beta' }).data as { totalCovers: Record<string, number>; byExpiry: Array<{ premiumUsd: unknown }> };
        expect(d.totalCovers).toMatchObject({ policies: 2, expired: 2, premiumNotOnFile: 1 });
        expect(d.byExpiry.map((p) => p.premiumUsd)).toContain('not on file');
      },
    );
  });

  it('a policy the workbook marks cancelled is never shown as in force, and only that term is', () => {
    const at = (status: string, expires: string) => ({ snapshot: { ...snapshot(), insurance: [{ id: 'alpha', status, expires }] } as unknown as PortfolioSnapshot });
    type D = { totalPremiumUsd: number; totalCovers: { cancelled: number }; byExpiry: Array<{ renewal: string }> };
    const read = (...x: Parameters<typeof at>) => run('get_insurance', { property: 'alpha' }, at(...x)).data as D;
    expect(read('Cancelled', '2027-01-01')).toMatchObject({ totalPremiumUsd: 5000, totalCovers: { cancelled: 1 }, byExpiry: [{ renewal: 'cancelled' }] });
    for (const d of [read('Current', '2027-01-01'), read('Cancelled', '2026-01-01')]) {
      expect(d.totalCovers.cancelled).toBe(0);
      expect(d.byExpiry[0]!.renewal).not.toBe('cancelled');
    }
    // A replacement under the same line and dates: the number says which one was cancelled.
    const row = { id: 'alpha', expires: '2027-01-01' };
    const pair = (a: unknown, b: unknown) => (run('get_insurance', { property: 'alpha' }, { snapshot: { ...snapshot(), insurance: [a, b] } as unknown as PortfolioSnapshot }).data as D).totalCovers.cancelled;
    expect(pair({ ...row, policyNo: 'P0', status: 'Cancelled' }, { ...row, policyNo: 'P1', status: 'Current' })).toBe(0);
    expect(pair({ ...row, policyNo: 'P1', status: 'Cancelled' }, { ...row, policyNo: 'P2', status: 'Current' })).toBe(1);
    expect(pair({ ...row, policyNo: null, status: 'Cancelled' }, { ...row, policyNo: null, status: 'Current' })).toBe(0);
    expect(pair({ ...row, policyNo: ' p-1 ', status: 'Cancelled' }, { ...row, policyNo: 'P2', status: 'Current' })).toBe(1); // typed differently
    expect(pair({ ...row, policyNo: 'P0', status: 'Cancelled' }, { ...row, policyNo: 'P9', status: 'Cancelled' })).toBe(0); // other policies
    expect(pair({ ...row, policyNo: null, status: 'Cancelled' }, { ...row, policyNo: '', status: 'Cancelled' })).toBe(1);
  });

  it('bills paid from lender escrow carry the warning in every tool that quotes NOI', () => {
    const batch = (db.prepare(`SELECT id FROM import_batches WHERE property_id = 'alpha' AND period_start = '2025-01-01'`).get() as { id: number }).id;
    withRows(
      () => db.prepare(`INSERT INTO ledger_entries (import_id, property_id, period, raw_account, amount, normalized_category, classification, is_active) VALUES (?, 'alpha', '2025', 'Insurance escrow', 9000, 'Insurance', 'excluded', 1)`).run(batch),
      [`DELETE FROM ledger_entries WHERE raw_account = 'Insurance escrow'`],
      () => {
        for (const [name, input] of [['get_property_financials', { property: 'alpha' }], ['get_noi_drivers', { property: 'alpha' }], ['get_property_benchmarks', { metric: 'noi' }], ['get_property_health', { property: 'alpha' }], ['get_manager_scorecards', {}]] as const) {
          const text = JSON.stringify(run(name, input).data);
          expect(text, name).toMatch(/escrow/i);
          expect(text, name).toContain('9000');
        }
      },
    );
  });

  it('benchmarks name an owned entity that could not be ranked', () => {
    db.prepare(`INSERT INTO property_master (id, name) VALUES ('solar', 'Solar Entity')`).run();
    ledger('solar', '2025', 'year', [['Rent', 'revenue', 7_000]]);
    try {
      expect(run('get_property_benchmarks', { metric: 'noi' }).data).toMatchObject({ notRanked: [{ property: 'Solar Entity', reason: expect.stringMatching(/rentable SF/) }] });
    } finally {
      db.prepare(`DELETE FROM ledger_entries WHERE property_id = 'solar'`).run();
      db.prepare(`DELETE FROM import_batches WHERE property_id = 'solar'`).run();
      db.prepare(`DELETE FROM property_master WHERE id = 'solar'`).run();
    }
  });

  describe('second review, 2026-12-24', () => {
    const withDeal = (over: Record<string, unknown> = {}): PortfolioSnapshot => {
      const s = snapshot(over);
      s.deals.push({ ...s.deals[1]!, id: 'k', name: 'Project Kestrel', location: '4410 Sample Rd, Testville, OH' });
      return s;
    };
    const policy = (property: string, no: string, carrier = 'Carrier Two'): unknown =>
      db.prepare(`INSERT INTO property_insurance_policies (property_id, insurer, policy_number, effective_date, expiration_date, premium_annual, coverage_tiv, policy_type, source, source_date, ingested_by) VALUES (?, ?, ?, '2026-01-01', '2027-01-01', 100, 1000, 'Property', 't', '2026-01-01', 't')`).run(property, carrier, no);
    const quote = (key: string, master: string | null, label: string, scope: string): void => {
      db.prepare(`INSERT INTO capex_quotes (quote_key, title, property_key, property_master_id, property_label, scope_summary) VALUES (?, 'Roof bid', ?, ?, ?, ?)`).run(`q-${key}`, key, master, label, scope);
    };
    const UNDO = [`DELETE FROM property_insurance_policies WHERE policy_number LIKE 'Z%'`, `DELETE FROM capex_quotes`, `DELETE FROM pca_open_items WHERE item_no >= 50`];

    it('a deal address inside notes, labels or carriers is withheld, and search cannot confirm it', () => {
      withRows(
        () => {
          policy('4410 Sample Rd', 'Z1'); policy('beta', 'Z2', 'Pooled with 4410 Sample Rd');
          quote('alpha', 'alpha', 'Alpha', 'Bundle price with 4410 Sample Rd');
          db.prepare(`INSERT INTO pca_open_items (item_no, severity, property_text, issue) VALUES (50, 'High', '10 Alpha Rd / 4410 Sample Rd', 'x'), (51, 'High', '10 Alpha Rd', 'Same roof as 4410 Sample Rd')`).run();
        },
        UNDO,
        () => {
          const ctx = { snapshot: withDeal() };
          for (const [name, input] of [['get_insurance', {}], ['get_insurance', { property: 'zzz' }], ['get_property_condition', {}], ['get_property_condition', { property: 'alpha' }]] as const) {
            expect(JSON.stringify(run(name, input, ctx)), name).not.toMatch(/4410|Sample/);
          }
          const generic = (d: unknown): string => JSON.stringify(d).replace(/zzzz|4410 sample/g, 'Q');
          for (const name of ['get_insurance', 'get_property_condition']) {
            expect(generic(run(name, { property: '4410 sample' }, ctx))).toBe(generic(run(name, { property: 'zzzz' }, ctx)));
          }
          expect(JSON.stringify(run('get_insurance', {}).data)).toContain('4410 Sample Rd'); // shown when no deal claims it
        },
      );
    });

    it('while the deal pipeline is down, no typed text or unmapped label leaves, but owned figures still do', () => {
      withRows(
        () => {
          policy('Kestrel Annex', 'Z1');
          quote('alpha', 'alpha', 'Alpha', 'Kestrel bundle');
          db.prepare(`UPDATE property_tax_assessments SET source = 'Kestrel file' WHERE property_id = 'alpha'`).run();
        },
        [...UNDO, `UPDATE property_tax_assessments SET source = 'portal' WHERE property_id = 'alpha'`],
        () => {
          const ctx = { snapshot: snapshot({ dataQuality: [{ entity: 'deals', field: 'pipeline', severity: 'error' }] }) };
          const all = ['get_insurance', 'get_property_condition', 'get_property_tax'].map((n) => JSON.stringify(run(n, {}, ctx)));
          expect(all.join()).not.toMatch(/Kestrel/);
          expect(all[2]).toContain('"annualTaxBilledUsd":10000');
        },
      );
    });

    // Third review, 2026-12-24.
    const townDeal = (over: Record<string, unknown> = {}): PortfolioSnapshot => {
      const s = snapshot(over);
      s.deals.push({ ...s.deals[1]!, id: 'k', name: 'Kestrel Commerce Center — Exampleville, OH', location: '4410 Blue Branch Rd, Exampleville, OH' });
      return s;
    };

    it('the bare name of a deal titled "Name — City, ST" is withheld everywhere it can be typed', () => {
      withRows(
        () => {
          policy('ins-kestrel-prop', 'Z1'); policy('ins-4410bluebranch-prop', 'Z2');
          db.prepare(`UPDATE property_insurance_policies SET policy_type = 'Umbrella with Kestrel Commerce Center' WHERE policy_number = 'P1'`).run();
          db.prepare(`UPDATE property_master SET property_manager = 'Kestrel Commerce Center Mgmt'`).run();
          db.prepare(`UPDATE ledger_entries SET normalized_category = 'Shared with Kestrel Commerce Center' WHERE normalized_category = 'Taxes'`).run();
          ledger('alpha', '2023', 'year', [['Rent', 'revenue', 1], ['Kestrel Commerce Center legal', 'opex', 500]]); // gone in 2024
          ledger('beta', '2024', 'year', [['Rent', 'revenue', 190_000]]);
          db.prepare(`UPDATE ledger_entries SET normalized_category = 'Kestrel Commerce Center legal' WHERE property_id = 'beta' AND period = '2025' AND classification = 'opex'`).run(); // new-category anomaly
          quote('alpha', 'alpha', 'Alpha', 'Bundle price with Kestrel Commerce Center');
          db.prepare(`INSERT INTO pca_open_items (item_no, severity, property_text, issue) VALUES (50, 'High', '10 Alpha Rd / Kestrel Commerce Center', 'x'), (51, 'High', '10 Alpha Rd / bluebranch', 'x')`).run();
        },
        [...UNDO, `UPDATE property_insurance_policies SET policy_type = 'Flood' WHERE policy_number = 'P1'`, `UPDATE property_master SET property_manager = 'Manager One'`,
          `DELETE FROM ledger_entries WHERE (property_id = 'alpha' AND period = '2023') OR (property_id = 'beta' AND period = '2024')`,
          `DELETE FROM import_batches WHERE (property_id = 'alpha' AND period_start = '2023-01-01') OR (property_id = 'beta' AND period_start = '2024-01-01')`,
          `UPDATE ledger_entries SET normalized_category = 'Taxes' WHERE normalized_category LIKE 'Shared%' OR normalized_category LIKE 'Kestrel%'`],
        () => {
          const ctx = { snapshot: townDeal() };
          for (const [name, input] of [['get_insurance', {}], ['get_property_condition', {}], ['get_manager_scorecards', {}], ['get_property_financials', { property: 'alpha' }], ['get_noi_drivers', { property: 'alpha' }], ['get_property_health', {}]] as const) {
            expect(JSON.stringify(run(name, input, ctx)), name).not.toMatch(/Kestrel|blue ?branch/i);
          }
          expect(run('get_insurance', { property: 'ins kestrel' }, ctx).data).toHaveProperty('error');
          const fin = run('get_property_financials', { property: 'alpha' }, ctx).data as { properties: Array<{ expensesByCategoryUsd: Record<string, Record<string, number>> }> };
          expect(Object.values(fin.properties[0]!.expensesByCategoryUsd['2025']!)).toEqual([30_000]); // the amount stays
          const health = run('get_property_health', { property: 'beta' }, ctx).data as { properties: Array<{ anomalies: Array<{ detail: string }> }> };
          expect(health.properties[0]!.anomalies.map((a) => a.detail)).toContain('Detail withheld — references a confidential deal.');
          // one hidden category keeps one number across years
          const keyOf = (y: string): string => Object.keys(fin.properties[0]!.expensesByCategoryUsd[y]!)[0]!;
          expect(keyOf('2024')).toBe(keyOf('2025'));
        },
      );
    });

    it('the insurance median is not quoted when a policy was left out of it', () => {
      withRows(
        () => { for (let i = 0; i < 7; i++) policy('alpha', `Z${i}`); db.prepare(`UPDATE property_insurance_policies SET expiration_date = '2099-01-01', policy_type = 'Property ' || policy_number WHERE policy_number LIKE 'Z%'`).run(); }, // one term is kept per property and type
        UNDO,
        () => {
          const med = (s: PortfolioSnapshot) => (run('get_insurance', {}, { snapshot: s }).data as { medianRatePer100InsuredValue: unknown }).medianRatePer100InsuredValue;
          expect(med(snapshot())).toBeTypeOf('number');
          // one policy matched to no owned property, whether or not it points at a deal
          db.prepare(`UPDATE property_insurance_policies SET property_id = 'ins-sitea-prop' WHERE policy_number = 'Z0'`).run();
          expect(med(snapshot())).toBe('not available');
          expect(med(townDeal())).toBe('not available');
          // a left-out policy the median never counted does not take it away
          db.prepare(`UPDATE property_insurance_policies SET policy_type = 'General Liability' WHERE policy_number = 'Z0'`).run();
          expect(med(townDeal())).toBeTypeOf('number');
        },
      );
    });

    it('a failed workbook read counts as an outage: the deal list on hand can be missing a newer deal', () => {
      const ctx = { snapshot: snapshot({ meta: { asOf: '2026-06-01', scenario: 'Base', fallback: true } }) };
      expect(run('get_deal_scores', {}, ctx).data).toHaveProperty('error');
      const cards = run('get_manager_scorecards', {}, ctx).data as { managers: Array<{ manager: string }> };
      expect(cards.managers[0]!.manager).toBe('Manager One'); // curated names survive an outage
    });

    it('a building known only from quotes is not named by an owned building\'s records', () => {
      withRows(
        () => { quote('target', null, 'Quoteonly Target', 'x'); quote('alpha', 'alpha', 'Alpha', 'Compare to Quoteonly Target'); },
        UNDO,
        () => expect(JSON.stringify(run('get_property_condition'))).not.toMatch(/Quoteonly/),
      );
    });

    it('a public deal located only by town does not clear a candidate titled with that town', () => {
      db.prepare(`UPDATE acq_candidates SET address = 'Testville, OH' WHERE id = 'manual:9'`).run();
      try {
        const s = snapshot();
        s.deals[0] = { ...s.deals[0]!, location: 'Testville, OH' };
        expect(JSON.stringify(run('get_deal_scores', {}, { snapshot: s }).data)).not.toContain('"Testville, OH"');
      } finally { db.prepare(`UPDATE acq_candidates SET address = 'Manual Place' WHERE id = 'manual:9'`).run(); }
    });

    it('escrow: Oxford-share NOI quotes the Oxford-share gap, and a prior-year gap flags the growth', () => {
      const batch = (y: string): number => (db.prepare(`SELECT id FROM import_batches WHERE property_id = 'alpha' AND period_start = ?`).get(`${y}-01-01`) as { id: number }).id;
      const add = (y: string): unknown => db.prepare(`INSERT INTO ledger_entries (import_id, property_id, period, raw_account, amount, normalized_category, classification, is_active) VALUES (?, 'alpha', ?, 'Insurance escrow', 9000, 'Insurance', 'excluded', 1)`).run(batch(y), y);
      const undo = [`DELETE FROM ledger_entries WHERE raw_account = 'Insurance escrow'`];
      withRows(() => add('2025'), undo, () => {
        const rows = (m: string) => (run('get_property_benchmarks', { metric: m }).data as { ranking: Array<Record<string, unknown>> }).ranking;
        expect(rows('oxfordNoi').find((x) => x.noiCaveat)!.noiOverstatedByAboutUsd).toBe(4500);
        expect(rows('noi').find((x) => x.noiCaveat)!.noiOverstatedByAboutUsd).toBe(9000);
        const tax = rows('taxesPerSf').find((x) => x.costCaveat)!;
        expect(tax).not.toHaveProperty('noiCaveat');
      });
      withRows(() => add('2024'), undo, () => {
        const h = run('get_property_health', { property: 'alpha' }).data as { properties: Array<Record<string, unknown>> };
        expect(h.properties[0]).toMatchObject({ comparedWith: '2024', anomalyPeriod: '2025', notBookedUsd: { 2024: 9000, 2025: 0 } });
        expect(h.properties[0]).not.toHaveProperty('noiCaveat');
        const m = run('get_manager_scorecards').data as { managers: Array<Record<string, unknown>> };
        expect(m.managers[0]).toMatchObject({ escrowCaveats: [{ property: '10 Alpha Rd, Testville', growthCaveat: expect.any(String) }] });
      });
    });

    it('partial answers name what is missing, under a key that says why', () => {
      expect(run('get_property_benchmarks', { metric: 'noi', period: '2024' }).data).toMatchObject({ noDataForThisPeriod: ['20 Beta Rd, Testville'] });
      expect(run('get_property_tax', { property: 'testville' }).data).toMatchObject({ noAssessmentFor: ['20 Beta Rd, Testville'] });
      expect(run('get_insurance', { property: 'testville' }).data).toMatchObject({ noMatchedPolicyFor: ['20 Beta Rd, Testville'] });
    });

    it('warranties use the curated facts the screen uses, and reports say how many data flags the screen shows', () => {
      const table = JSON.parse(readFileSync(resolve(process.cwd(), 'config/local/pca-overlay.json'), 'utf8')) as { overlay: PcaOverlay; extraAssetFacts: ExtraAssetFact[] };
      const x = table.extraAssetFacts.find((f) => f.supersedes !== null && f.warrantyEndYear !== null)!;
      const key = x.supersedesPropertyKey ?? x.propertyKey;
      const flagKey = Object.keys(table.overlay.flags)[0]!;
      withRows(
        () => {
          db.prepare(`INSERT INTO asset_facts (property_key, property_master_id, property_label, row_seq, component, warranty_end_year) VALUES (?, 'beta', 'B', 900, ?, 2001)`).run(key, `${x.supersedes!} old`);
          db.prepare(`INSERT INTO pca_reports (report_id, property_key, property_master_id, property_label, report_date, usability_class, reserves_infl_usd) VALUES ('ZF', ?, 'beta', 'B', '2025-10', 'current', 250000)`).run(flagKey);
        },
        [`DELETE FROM asset_facts WHERE row_seq = 900`, `DELETE FROM pca_reports WHERE report_id = 'ZF'`],
        () => {
          const d = run('get_property_condition', { property: 'beta' }).data as { warranties: Array<{ warrantyEnds: number }>; reports: Array<{ dataFlagsOnScreen: number; reservesInflatedUsd: number }> };
          expect(d.warranties.map((w) => w.warrantyEnds)).toContain(x.warrantyEndYear);
          expect(d.warranties.map((w) => w.warrantyEnds)).not.toContain(2001);
          expect(d.reports[0]!.dataFlagsOnScreen).toBe(table.overlay.flags[flagKey]!.length);
          expect(d.reports[0]!.reservesInflatedUsd).toBe(250_000);
        },
      );
    });
  });

  it('every tool answers on an empty warehouse, and none throws', () => {
    const p = join(dir, 'empty.sqlite');
    openWarehouse(p).close();
    const t = warehouseToolset(() => p);
    for (const def of WAREHOUSE_TOOL_DEFS) {
      const out = JSON.stringify(t.run(def.name, { metric: 'noi' }, { snapshot: snapshot() }).data);
      expect(out, def.name).not.toMatch(/lookup failed|Unknown tool/);
      expect(t.labels[def.name], def.name).toBeTruthy();
    }
  });

  it('a missing warehouse is an unavailable answer: no file created, no path leaked', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const p = join(dir, 'absent.sqlite');
    const r = warehouseToolset(() => p).run('get_insurance', {}, { snapshot: snapshot() });
    expect(JSON.stringify(r)).toMatch(/not available/);
    expect(JSON.stringify(r)).not.toContain(dir);
    expect(existsSync(p)).toBe(false);
    vi.restoreAllMocks();
  });
});

// Regressions for refute run wf_6fbe7a6d-43e. Every name and address is synthetic.
describe('warehouse tools: refute wf_6fbe7a6d-43e', () => {
  const rows = (inserts: Array<[string, ...unknown[]]>, undo: string[], check: () => void): void => {
    for (const [sql, ...args] of inserts) db.prepare(sql).run(...args);
    try { check(); } finally { for (const q of undo) db.prepare(q).run(); }
  };
  const withDeal = (deal: Record<string, unknown>): PortfolioSnapshot => {
    const s = snapshot();
    s.deals.push({ ...s.deals[1]!, id: 'k', name: 'Project Kestrel', location: null, ...deal });
    return s;
  };
  const policy = `INSERT INTO property_insurance_policies (property_id, insurer, policy_number, effective_date, expiration_date, premium_annual, coverage_tiv, policy_type, source, source_date, ingested_by) VALUES (?, ?, 'X1', '2026-01-01', '2027-01-01', 700, 1000, ?, 't', '2026-01-01', 't')`;
  it.each(['Harborview', 'ins-88targetct-property'])('a policy filed under a label with no owned property (%s) is never named or searchable', (label) => {
    rows([[policy, label, 'Carrier Three', 'Property']], [`DELETE FROM property_insurance_policies WHERE policy_number = 'X1'`], () => {
      const s = withDeal({ name: 'Harborview Industrial Portfolio', shortName: 'Harborview', location: '88 Target Ct' });
      const all = run('get_insurance', {}, { snapshot: s });
      expect(JSON.stringify(all)).not.toMatch(/harborview|88targetct/i);
      expect(all.data).toMatchObject({ totalPremiumUsd: 5_000 });
      const miss = JSON.stringify(run('get_insurance', { property: 'zzz' }, { snapshot: s }).data);
      expect(miss).not.toMatch(/harborview|88targetct/i);
      expect(JSON.stringify(run('get_insurance', { property: label }, { snapshot: s }).data)).toBe(miss.replace('zzz', label));
    });
  });

  it('insurance free text that names a confidential deal is withheld', () => {
    rows([[policy, 'beta', 'Hidden Harbor Mutual', 'Property']], [`DELETE FROM property_insurance_policies WHERE policy_number = 'X1'`], () => {
      expect(JSON.stringify(run('get_insurance'))).not.toContain('Hidden Harbor');
    });
  });

  it('a corrected report date drives the age, and a report it makes stale leaves the due list', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ask-cwd-'));
    mkdirSync(join(cwd, 'config', 'local'), { recursive: true });
    const provenance = { sourceFile: 't', sourceDate: '2026-01-01', priceBasis: 'PCA_CONSULTANT_ESTIMATE', status: 'STALE' };
    writeFileSync(join(cwd, 'config', 'local', 'pca-overlay.json'), JSON.stringify({ overlay: { corrections: [{ propertyKey: 'beta', reportId: 'z4', set: { reportDate: '2019-05' }, reason: 't', provenance }], flags: {}, rentRolls: [] }, extraAssetFacts: [] }));
    const spy = vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    try {
      rows(
        [[`INSERT INTO pca_reports (report_id, property_key, property_master_id, property_label, report_date, usability_class) VALUES ('z4', 'beta', 'beta', 'x', '2025-05', 'current')`],
          [`INSERT INTO pca_components (report_id, row_seq, system, rul, total_usd, basis) VALUES ('z4', 1, 'Roof', 2, 250000, 'estimate')`]],
        [`DELETE FROM pca_components WHERE report_id = 'z4'`, `DELETE FROM pca_reports WHERE report_id = 'z4'`],
        () => {
          const d = run('get_property_condition', { property: 'beta' }).data as { asOf: string; reports: unknown[]; componentsDue: unknown[] };
          expect(d.reports[0]).toMatchObject({ reportDate: '2019-05', status: 'STALE', ageYears: Number(d.asOf.slice(0, 4)) - 2019 });
          expect(d.componentsDue).toEqual([]);
        },
      );
    } finally { spy.mockRestore(); rmSync(cwd, { recursive: true, force: true }); }
  });

  it('which quotes are cut at the limit does not depend on insertion order', () => {
    const add = (n: number): [string, ...unknown[]] => [`INSERT INTO capex_quotes (quote_key, title, property_key, property_label, property_master_id, doc_date, quoted_usd) VALUES (?, 'Roof proposal', 'beta', 'x', 'beta', '2026-01-01', ?)`, `tie-${String(n).padStart(2, '0')}`, n * 1000];
    const ns = Array.from({ length: 26 }, (_, i) => i + 1);
    const seen = [ns, [...ns].reverse()].map((order) => {
      let out: unknown;
      rows(order.map(add), [`DELETE FROM capex_quotes WHERE quote_key LIKE 'tie-%'`], () => { out = (run('get_property_condition', { property: 'beta' }).data as { quotes: unknown }).quotes; });
      return out;
    });
    expect(seen[0]).toHaveLength(25);
    expect(seen[1]).toEqual(seen[0]);
  });

  // gamma: year-to-date only, two pulls covering different months, the later one with escrow not booked.
  const withGamma = (check: () => void, manager = 'Manager Two'): void => {
    db.prepare(`INSERT INTO property_master (id, name, rentable_sf, ownership_pct, property_manager) VALUES ('gamma', '30 Gamma Rd', 10000, 0.25, ?)`).run(manager);
    ledger('gamma', '2025', 'ytd', [['Rent', 'revenue', 110_000]]);
    ledger('gamma', '2026', 'ytd', [['Rent', 'revenue', 30_000], ['Insurance', 'excluded', 8_000]]);
    db.prepare(`UPDATE ledger_entries SET raw_account = 'Insurance escrow' WHERE property_id = 'gamma' AND classification = 'excluded'`).run();
    try { check(); } finally { for (const t of ['ledger_entries', 'import_batches']) db.prepare(`DELETE FROM ${t} WHERE property_id = 'gamma'`).run(); db.prepare(`DELETE FROM property_master WHERE id = 'gamma'`).run(); }
  };

  it('manager averages warn when a level or a growth figure rests on partial years', () => {
    type Card = { manager: string; warningGrain?: string; growthWarnings?: Array<Record<string, unknown>>; escrowCaveats?: Array<Record<string, unknown>> };
    const card = (name: string): Card => (run('get_manager_scorecards').data as { managers: Card[] }).managers.find((m) => m.manager === name)!;
    for (const manager of ['Manager One', 'Manager Two']) {
      withGamma(() => {
        const c = card(manager);
        expect(c.warningGrain, manager).toMatch(/partial-year/); // mixed with full years, or nothing but partial ones
        expect(c.growthWarnings, manager).toContainEqual({ property: '30 Gamma Rd', warningYtd: expect.any(String) });
        expect(c.escrowCaveats, manager).toContainEqual(expect.objectContaining({ property: '30 Gamma Rd', noiOverstatedByAboutUsd: 8_000 }));
      }, manager);
    }
    expect(card('Manager One')).not.toHaveProperty('warningGrain');
    expect(card('Manager One')).not.toHaveProperty('growthWarnings');
  });

  it('health states the grain and never calls two year-to-date periods the same length', () => {
    withGamma(() => {
      const d = run('get_property_health', { property: 'gamma' }).data as { note: string; properties: Array<Record<string, unknown>> };
      expect(d.note).not.toMatch(/same length/);
      expect(d.properties[0]).toMatchObject({ grain: 'ytd', anomalyPeriod: '2026', comparedWith: '2025', warningYtd: expect.any(String) });
    });
  });

  it('year-to-date growth carries its own warning in the P&L history', () => {
    withGamma(() => {
      const p = (run('get_property_financials', { property: 'gamma' }).data as { properties: Array<{ periods: Array<Record<string, unknown>>; sinceFirstPeriod: Record<string, unknown> }> }).properties[0]!;
      expect(p.periods[1]).toMatchObject({ warningYtd: expect.any(String) });
      expect(p.sinceFirstPeriod).toMatchObject({ warningYtd: expect.any(String) });
    });
    const alpha = JSON.stringify(run('get_property_financials', { property: 'alpha' }).data);
    expect(alpha).not.toContain('warningYtd');
  });

  it('an accounting-basis change is flagged on every growth figure, not only in the drivers', () => {
    const set = (b: string) => db.prepare(`UPDATE import_batches SET basis = ? WHERE property_id = 'alpha' AND period_start = '2025-01-01'`).run(b);
    set('accrual');
    try {
      const p = (run('get_property_financials', { property: 'alpha' }).data as { properties: Array<{ periods: Array<Record<string, unknown>>; sinceFirstPeriod: unknown }> }).properties[0]!;
      const flagged = { warningBasis: expect.stringMatching(/cash to accrual/) };
      expect(p.periods[1]).toMatchObject(flagged);
      expect(p.sinceFirstPeriod).toMatchObject(flagged);
      expect((run('get_property_health', { property: 'alpha' }).data as { properties: unknown[] }).properties[0]).toMatchObject(flagged);
      expect((run('get_manager_scorecards').data as { managers: Array<{ growthWarnings: unknown[] }> }).managers[0]!.growthWarnings).toContainEqual(expect.objectContaining(flagged));
      expect(run('get_noi_drivers', { property: 'alpha' }).data).toMatchObject(flagged);
    } finally { set('cash'); }
  });

});

// Narrowed 2026-12-24 (Gabriel, after refute wf_e63dbe12-d69): what these tools never send needs no matching.
// Every name and address is synthetic.
describe('warehouse tools: refute wf_e63dbe12-d69', () => {
  type Row = Record<string, unknown>;
  const rows = (inserts: Array<[string, ...unknown[]]>, undo: string[], check: () => void): void => {
    try { for (const [sql, ...args] of inserts) db.prepare(sql).run(...args); check(); } finally { for (const q of undo) db.prepare(q).run(); }
  };
  const POLICY = `INSERT INTO property_insurance_policies (property_id, insurer, policy_number, effective_date, expiration_date, premium_annual, coverage_tiv, policy_type, source, source_date, ingested_by) VALUES (?, ?, ?, '2026-01-01', '2027-01-01', ?, 1000, ?, 't', '2026-01-01', 't')`;
  const REPORT = `INSERT INTO pca_reports (report_id, property_key, property_master_id, property_label, report_date, usability_class) VALUES (?, 'beta', 'beta', 'x', ?, 'current')`;
  const COMPONENT = `INSERT INTO pca_components (report_id, row_seq, system, rul, total_usd, basis) VALUES (?, ?, 'Roof', 2, ?, 'estimate')`;
  const withOverlay = (overlay: Row, extraAssetFacts: Row[], check: () => void): void => {
    const cwd = mkdtempSync(join(tmpdir(), 'ask-cwd-'));
    mkdirSync(join(cwd, 'config', 'local'), { recursive: true });
    writeFileSync(join(cwd, 'config', 'local', 'pca-overlay.json'), JSON.stringify({ overlay: { corrections: [], flags: {}, rentRolls: [], ...overlay }, extraAssetFacts }));
    const spy = vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    try { check(); } finally { spy.mockRestore(); rmSync(cwd, { recursive: true, force: true }); }
  };
  const condition = (): Row & { reports: Row[]; componentsDue: Row[]; warranties: Row[] } => run('get_property_condition', { property: 'beta' }).data as never;

  it('deal scores show only deals cleared as public, under the deal\'s own name, even with nothing confidential on file', () => {
    const s = snapshot();
    s.deals = [s.deals[0]!];
    db.prepare(`UPDATE acq_candidates SET county = 'Typed County', market = 'Typed Market' WHERE id = 'deal:page-pub'`).run();
    const r = run('get_deal_scores', {}, { snapshot: s });
    expect((r.data as { candidates: Row[] }).candidates.map((c) => c.deal)).toEqual(['Public Flex']);
    expect(JSON.stringify(r)).not.toMatch(/Parcel Way|Rosterclaimed|Typed/);
  });

  it('engine-written score reasons are not withheld over a number that happens to match an address', () => {
    const s = snapshot();
    s.deals.push({ ...s.deals[1]!, id: 'k', name: 'Project Kestrel', location: '100 Quarry Ct, Exampleville, OH' });
    const text = JSON.stringify(run('get_deal_scores', {}, { snapshot: s }).data);
    expect(text).toMatch(/Composite [\d.]+\/100/);
  });

  it('typed notes are never sent, whoever they name; the figures beside them are', () => {
    rows(
      [
        [`INSERT INTO pca_open_items (item_no, severity, property_text, issue, action_needed) VALUES (90, 'High', '10 Alpha Rd', 'Typed issue', 'Typed action')`],
        [`INSERT INTO capex_quotes (quote_key, title, property_key, property_master_id, property_label, vendor, quoted_usd, scope_summary) VALUES ('n1', 'Typed title', 'alpha', 'alpha', 'x', 'Vendor One', 4321, 'Typed scope')`],
        [`INSERT INTO tax_appeals (id, property_id, tax_year, status, est_savings_annual, notes) VALUES ('ap1', 'alpha', 2025, 'filed', 987, 'Typed note')`],
        [`UPDATE property_tax_assessments SET source = 'Typed source' WHERE property_id = 'alpha'`],
      ],
      ['DELETE FROM pca_open_items WHERE item_no = 90', `DELETE FROM capex_quotes WHERE quote_key = 'n1'`, 'DELETE FROM tax_appeals', `UPDATE property_tax_assessments SET source = 'portal' WHERE property_id = 'alpha'`],
      () => {
        const text = JSON.stringify([run('get_property_condition'), run('get_property_condition', { property: 'alpha' }), run('get_property_tax')]);
        expect(text).not.toMatch(/Typed/);
        expect(text).toMatch(/Vendor One/);
        expect(text).toMatch(/4321/);
        expect(text).toMatch(/987/);
        expect(text).toMatch(/Property Condition screen/); // says where the notes are
      },
    );
  });

  it('a policy not tied to an owned property is never sent, and the answer does not call the building uninsured', () => {
    rows([[POLICY, 'Somewhere Else', 'Carrier Three', 'U1', 700, 'Property'], [POLICY, 'ins-20beta-prop', 'Carrier Four', 'U2', 800, 'Property']], [`DELETE FROM property_insurance_policies WHERE policy_number LIKE 'U%'`], () => {
      const d = run('get_insurance').data as Row;
      expect(JSON.stringify(d)).not.toMatch(/Somewhere|20beta|Carrier (Three|Four)/);
      expect(d).toMatchObject({ totalPremiumUsd: 5_000, noMatchedPolicyFor: ['20 Beta Rd, Testville'], coverage: expect.stringMatching(/may still be insured/) });
      expect(d.coverage).toBe((run('get_insurance', { property: 'alpha' }).data as Row).coverage); // constant, so it discloses nothing
      const miss = run('get_insurance', { property: 'beta' }).data as Row;
      expect(JSON.stringify(miss)).not.toMatch(/No policies are loaded/);
    });
  });

  it('a short label that shares one street word with a confidential deal is withheld', () => {
    rows([[POLICY, 'beta', 'Quarry Mutual', 'U3', 700, 'Property']], [`DELETE FROM property_insurance_policies WHERE policy_number = 'U3'`], () => {
      const s = snapshot();
      s.deals.push({ ...s.deals[1]!, id: 'k', name: 'Project Kestrel', location: '7 Quarry Ct, Exampleville, OH' });
      expect(JSON.stringify(run('get_insurance', {}, { snapshot: s }))).not.toContain('Quarry');
      expect(JSON.stringify(run('get_insurance'))).toContain('Quarry Mutual');
    });
  });

  it('growth in the P&L history says when it may be an escrow booking change', () => {
    const batch = (db.prepare(`SELECT id FROM import_batches WHERE property_id = 'alpha' AND period_start = '2024-01-01'`).get() as { id: number }).id;
    rows(
      [[`INSERT INTO ledger_entries (import_id, property_id, period, raw_account, amount, normalized_category, classification, is_active) VALUES (?, 'alpha', '2024', 'Insurance escrow', 9000, 'Insurance', 'excluded', 1)`, batch]],
      [`DELETE FROM ledger_entries WHERE raw_account = 'Insurance escrow'`],
      () => {
        const p = (run('get_property_financials', { property: 'alpha' }).data as { properties: Array<{ periods: Row[]; sinceFirstPeriod: Row }> }).properties[0]!;
        const flagged = { growthCaveat: expect.any(String), notBookedUsd: { 2024: 9000, 2025: 0 } };
        expect(p.periods[1]).toMatchObject(flagged);
        expect(p.sinceFirstPeriod).toMatchObject(flagged);
      },
    );
  });

  it('a manager average lists only the properties in it, says who is left out, and flags mixed accounting', () => {
    const add = (id: string, name: string, sf: number | null): void => { db.prepare(`INSERT INTO property_master (id, name, rentable_sf, property_manager) VALUES (?, ?, ?, 'Manager Three')`).run(id, name, sf); };
    add('m1', '1 First Rd', 10_000); add('m2', '2 Second Rd', 10_000); add('m3', '3 Third Rd', null);
    ledger('m1', '2024', 'year', [['Rent', 'revenue', 100_000]]); ledger('m1', '2025', 'year', [['Rent', 'revenue', 110_000]]);
    ledger('m2', '2024', 'year', [['Rent', 'revenue', 10_000], ['Taxes', 'opex', 20_000]]); ledger('m2', '2025', 'year', [['Rent', 'revenue', 50_000], ['Taxes', 'opex', 20_000]]);
    ledger('m3', '2026', 'ytd', [['Rent', 'revenue', 5_000]]);
    db.prepare(`UPDATE import_batches SET basis = 'accrual' WHERE property_id = 'm2'`).run();
    try {
      const c = (run('get_manager_scorecards').data as { managers: Row[] }).managers.find((m) => m.manager === 'Manager Three')!;
      expect(c).toMatchObject({ avgNoiPerSf: 7, avgNoiGrowth: '10.0%', warningBasis: expect.stringMatching(/accrual, cash/) });
      expect(JSON.stringify(c.noiPerSfFrom)).not.toMatch(/Third/);
      expect(c).not.toHaveProperty('warningGrain'); // the only partial-year property is not in the average
      expect(c.noiGrowthFrom).toEqual(['1 First Rd: 2024 to 2025 (year)']);
      expect(c.expenseGrowthFrom).toEqual(['2 Second Rd: 2024 to 2025 (year)']);
      expect(c.notInAverage).toMatchObject({ noiPerSf: ['3 Third Rd'], noiGrowth: ['2 Second Rd', '3 Third Rd'] });
    } finally {
      for (const t of ['ledger_entries', 'import_batches']) db.prepare(`DELETE FROM ${t} WHERE property_id IN ('m1','m2','m3')`).run();
      db.prepare(`DELETE FROM property_master WHERE id IN ('m1','m2','m3')`).run();
    }
  });

  it('due years computed from a report date that was later corrected are left out, and the report says so', () => {
    const provenance = { sourceFile: 't', sourceDate: '2026-01-01', priceBasis: 'PCA_CONSULTANT_ESTIMATE', status: 'CURRENT' };
    const undo = [`DELETE FROM pca_components WHERE report_id = 'y1'`, `DELETE FROM pca_reports WHERE report_id = 'y1'`];
    for (const [stored, fixed, shows] of [['2026-01', '2024-05', false], ['2019-01', '2025-05', false], ['2026-01', '2026-03', true]] as const) {
      withOverlay({ corrections: [{ propertyKey: 'beta', reportId: 'y1', set: { reportDate: fixed }, reason: 't', provenance }] }, [], () => {
        rows([[REPORT, 'y1', stored], [COMPONENT, 'y1', 1, 250_000]], undo, () => {
          const d = condition();
          expect(d.componentsDue, stored).toHaveLength(shows ? 1 : 0);
          expect('componentsNote' in d.reports[0]!, stored).toBe(!shows);
        });
      });
    }
  });

  it('rows cut at a limit are the least urgent, whatever order they were stored in', () => {
    const fact = (component: string): Row => ({ propertyKey: 'beta', propertyLabel: 'x', component, installYear: null, eul: null, rul: null, rulAsOfYear: null, warrantyEndYear: 2010, note: null, supersedes: null, provenance: {} });
    const facts = Array.from({ length: 25 }, (_, i): [string, ...unknown[]] => [`INSERT INTO asset_facts (property_key, property_master_id, property_label, row_seq, component, warranty_end_year) VALUES ('beta', 'beta', 'x', ?, ?, ?)`, 700 + i, `HVAC ${i}`, new Date().getFullYear() + 1]);
    const seen = [['Roof A', 'Roof B'], ['Roof B', 'Roof A']].map((order) => {
      let out: Row[] = [];
      withOverlay({}, order.map(fact), () => rows(facts, ['DELETE FROM asset_facts WHERE row_seq >= 700'], () => { out = condition().warranties; }));
      return out;
    });
    expect(seen[0]!.slice(0, 2).map((w) => w.component)).toEqual(['Roof A', 'Roof B']);
    expect(seen[1]).toEqual(seen[0]);

    const policies = Array.from({ length: 41 }, (_, i): [string, ...unknown[]] => [POLICY, 'beta', `Carrier ${String(i).padStart(2, '0')}`, `V${i}`, 1000 + i, `Type ${String(i).padStart(2, '0')}`]);
    const kept = [policies, [...policies].reverse()].map((order) => {
      let out: unknown;
      rows(order, [`DELETE FROM property_insurance_policies WHERE policy_number LIKE 'V%'`], () => { out = (run('get_insurance', { property: 'beta' }).data as Row).byExpiry; });
      return out;
    });
    expect(kept[0]).toHaveLength(40);
    expect(kept[1]).toEqual(kept[0]);

    const cost = [[null, 0], [0, null]].map((pair) => {
      let out: Row[] = [];
      withOverlay({}, [], () => rows([[REPORT, 'y2', '2026-01'], [COMPONENT, 'y2', 1, pair[0]], [COMPONENT, 'y2', 2, pair[1]]], [`DELETE FROM pca_components WHERE report_id = 'y2'`, `DELETE FROM pca_reports WHERE report_id = 'y2'`], () => { out = condition().componentsDue; }));
      return out.map((c) => c.estimateUsd);
    });
    expect(cost).toEqual([[0, null], [0, null]]);
  });

  it('a year sent as a number is read, not swapped for the default', () => {
    expect((run('get_noi_drivers', { property: 'alpha', from: 2022, to: 2023 }).data as Row).error).toMatch(/periods/);
    expect(run('get_property_benchmarks', { metric: 'noi', period: 2024 }).data).toMatchObject({ period: '2024' });
  });

  // Refute wf_a794e2f0-b2a, 2026-12-24.
  const twin = (id: string, name: string, over: Row = {}): PortfolioSnapshot['deals'][number] =>
    ({ id, name, shortName: null, location: '500 Example Ave, Exampleville, OH', confidential: false, notionDealId: null, ...over }) as never;
  const CANDIDATE = `INSERT INTO acq_candidates (id, source, address, county, state, status, notion_deal_id, rentable_sf) VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`;
  const withScored = async (list: unknown[][], check: () => void): Promise<void> => {
    const ids = list.map((x) => x[0] as string);
    try {
      for (const args of list) { db.prepare(CANDIDATE).run(...args); await score(args[0] as string); }
      check();
    } finally {
      db.exec('PRAGMA foreign_keys = OFF'); // scores and candidates point at each other
      const children = (db.prepare(`SELECT m.name FROM sqlite_master m, pragma_table_info(m.name) c WHERE m.type = 'table' AND c.name = 'candidate_id'`).all() as Array<{ name: string }>).map((x) => x.name);
      for (const t of children) db.prepare(`DELETE FROM ${t} WHERE candidate_id IN (${ids.map(() => '?').join()})`).run(...ids);
      db.prepare(`DELETE FROM acq_candidates WHERE id IN (${ids.map(() => '?').join()})`).run(...ids);
      db.exec('PRAGMA foreign_keys = ON');
    }
  };
  const scored = (s: PortfolioSnapshot, input: Row = {}): { rows: Row[]; refs: string[] } => {
    const r = run('get_deal_scores', input, { snapshot: s });
    return { rows: (r.data as { candidates: Row[] }).candidates, refs: r.refs.map((x) => x.id) };
  };

  it('a score goes to the deal its record is linked to, whatever other deal shares the address and in any order', async () => {
    const [a, b] = [twin('page-a', 'Example Old Bid'), twin('page-b', 'Example Phase Two')];
    await withScored([['deal:page-b', 'notion-pipeline', '500 Example Ave, Exampleville, OH', null, 'OH', 'page-b', 111]], () => {
      for (const deals of [[a, b], [b, a]]) {
        const out = scored(snapshot({ deals }));
        expect(out.rows.map((c) => c.deal)).toEqual(['Example Phase Two']);
        expect(out.refs).toEqual(['page-b']);
        expect(scored(snapshot({ deals }), { query: 'phase two' }).rows).toHaveLength(1);
      }
    });
  });

  it('a record with no link is shown only when exactly one deal fits, and two records for one deal are told apart', async () => {
    const [a, b] = [twin('page-a', 'Example Old Bid'), twin('page-b', 'Example Phase Two')];
    await withScored([
      ['hubspot:9', 'hubspot-pipeline', '500 Example Ave, Exampleville, OH', null, 'OH', null, 111],
      ['deal:page-a', 'notion-pipeline', '500 Example Ave, Exampleville, OH', null, 'OH', 'page-a', 111],
    ], () => {
      expect(scored(snapshot({ deals: [a, b] })).rows).toHaveLength(1); // the unlinked one fits both
      const out = scored(snapshot({ deals: [a] })).rows;
      expect(out.map((c) => [c.deal, c.record]).sort()).toEqual([['Example Old Bid', 'hubspot-pipeline'], ['Example Old Bid', 'notion-pipeline']]);
      expect(scored(snapshot({ deals: [a, twin('sec2', 'Hidden Twin', { confidential: true })] })).rows).toEqual([]); // a confidential twin hides both
    });
  });

  it('a county parcel is never sent, even at a public deal\'s own address; nor is a namesake in another state', async () => {
    const deals = [twin('page-a', '410 Sample Rd', { location: '410 Sample Rd, Exampleville, OH' })];
    await withScored([
      ['parcel:oh:x:1', 'parcel-screen', '410 SAMPLE RD', 'Other County', 'OH', null, 77_777],
      ['manual:77', 'manual', '410 Sample Rd', null, 'MD', null, 66_666],
      ['manual:78', 'manual', '410 Sample Rd', null, 'OH', null, 55_555],
    ], () => expect(scored(snapshot({ deals })).rows.map((c) => c.sf)).toEqual([55_555]));
  });

  it('manager scorecards name the properties and managers with no P&L history', () => {
    const add = `INSERT INTO property_master (id, name, rentable_sf, property_manager) VALUES (?, ?, 10000, ?)`;
    rows([[add, 'n1', '1 Noledger Rd', 'Manager One'], [add, 'n2', '2 Noledger Rd', 'Manager Two'], [add, 'n3', '3 Noledger Rd', null]], [`DELETE FROM property_master WHERE id IN ('n1','n2','n3')`], () => {
      const d = run('get_manager_scorecards').data as Row & { managers: Row[] };
      expect(d.noHistoryFor).toEqual(['1 Noledger Rd', '2 Noledger Rd', '3 Noledger Rd']);
      expect(d.managersWithNoHistory).toEqual(['Manager Two']);
      expect(d.managers.map((m) => m.manager)).toEqual(['Manager One']);
      expect(d.managers[0]).toMatchObject({ propertiesWithHistory: 2, noHistoryFor: ['1 Noledger Rd'] });
      expect(d.note).toMatch(/noHistoryFor/);
    });
  });

  const LABELLED = `INSERT INTO pca_reports (report_id, property_key, property_master_id, property_label, report_date, usability_class, immediate_usd, consultant) VALUES (?, 'beta', 'beta', ?, '2026-01', ?, 123456, 'Consultant A')`;
  const CLEAR = [`DELETE FROM pca_components WHERE report_id = 'z1'`, `DELETE FROM pca_reports WHERE report_id = 'z1'`, `DELETE FROM asset_facts WHERE row_seq = 800`, `DELETE FROM capex_quotes WHERE quote_key = 'z1'`];

  it('condition reports are found by address, and a matched property with nothing on file is named', () => {
    const master = `INSERT INTO property_master (id, name, address) VALUES ('annex', 'Beta Annex', '77 Testing Rd')`;
    withOverlay({}, [], () => rows([[master], [`UPDATE property_master SET address = '78 Testing Rd' WHERE id = 'beta'`], [LABELLED, 'z1', '20 Beta Rd', 'current']],
      [...CLEAR, `DELETE FROM property_master WHERE id = 'annex'`, `UPDATE property_master SET address = NULL WHERE id = 'beta'`], () => {
        const d = run('get_property_condition', { property: 'testing rd' });
        expect(d.data).not.toHaveProperty('error'); // word match: "78 Testing Rd" holds it
        expect((run('get_property_condition', { property: '78 testing' }).data as { reports: Row[] }).reports).toHaveLength(1);
        expect((d.data as Row).noConditionReportFor).toEqual(['Beta Annex']);
        expect((run('get_property_condition', { property: '77 testing' }).data as Row).error).toMatch(/No condition records/);
      }));
  });

  it('every condition row carries its own label; one that points at a confidential deal is left out', () => {
    const deal = (over: Row) => { const s = snapshot(); s.deals.push({ ...s.deals[1]!, id: 'k', ...over }); return s; };
    const hidden = deal({ name: 'Project Kestrel', location: '7788 Beta St, Exampleville, OH' });
    const nameOnly = deal({ name: 'Kestrel Yard', location: null });
    const down = snapshot({ dataQuality: [{ entity: 'deals', field: 'pipeline', issue: 'x', rawValue: null, severity: 'error' }] });
    for (const [label, s, shown] of [
      ['7788 Beta St', snapshot(), '7788 Beta St'], ['12 buildings, Beta Rd', snapshot(), '12 buildings, Beta Rd'], ['20 Building A Beta Rd', hidden, '20 Building A Beta Rd'],
      ['20 Beta Rd, Testville', hidden, '20 Beta Rd, Testville'], ['20 Beta Rd', down, expect.stringMatching(/withheld/)],
      ['7788 Beta St', hidden, null], ['Beta St flex', hidden, null], ['20 Beta Rd / 7788 Beta St', hidden, null], ['Kestrel Yard Beta', nameOnly, null],
    ] as const) {
      withOverlay({}, [], () => rows([
        [LABELLED, 'z1', label, 'current'], [COMPONENT, 'z1', 1, 98_765],
        [`INSERT INTO asset_facts (property_key, property_master_id, property_label, row_seq, component, warranty_end_year) VALUES ('beta', 'beta', ?, 800, 'Roof', 2010)`, label],
        [`INSERT INTO capex_quotes (quote_key, title, property_key, property_master_id, property_label, vendor, quoted_usd) VALUES ('z1', 't', 'beta', 'beta', ?, 'Vendor One', 45678)`, label],
      ], CLEAR, () => {
        const d = run('get_property_condition', {}, { snapshot: s }).data as { reports: Row[]; componentsDue: Row[]; warranties: Row[]; quotes: Row[]; coverage: string };
        for (const list of [d.reports, d.componentsDue, d.warranties, d.quotes]) {
          expect(list.filter((y) => String(y.property).startsWith('20 Beta')).map((y) => y.filedAs), label).toEqual(shown === null ? [] : [shown]);
        }
        expect(d.coverage).toMatch(/noConditionReportFor may still have one/);
        if (shown === null) expect(JSON.stringify(run('get_property_condition', { property: 'beta' }, { snapshot: s }).data)).toMatch(/"coverage"/);
      }));
    }
  });

  it('buildings filed under one property are told apart, and asking for one returns only its records', () => {
    const add = `INSERT INTO pca_reports (report_id, property_key, property_master_id, property_label, report_date, usability_class, immediate_usd) VALUES (?, ?, 'beta', ?, '2026-01', 'current', ?)`;
    withOverlay({}, [], () => rows([[add, 'y1', 'alder', 'Alder Row', 100], [add, 'y2', 'birch', 'Birch Row', 200], [add, 'y3', 'beta', 'Beta portfolio', 300]], [`DELETE FROM pca_reports WHERE report_id IN ('y1','y2','y3')`], () => {
      const ask = (property: string) => run('get_property_condition', { property }).data as { reports: Row[]; basis: string };
      expect(ask('beta').reports.map((x) => [x.filedAs, x.immediateUsd]).sort()).toEqual([['Alder Row', 100], ['Beta portfolio', 300], ['Birch Row', 200]]);
      expect(ask('alder').reports.map((x) => x.immediateUsd)).toEqual([100]);
      expect(ask('birch row').reports.map((x) => x.immediateUsd)).toEqual([200]);
      expect(ask('beta').basis).toMatch(/never add/i);
    }));
  });

  it('a label behind the property\'s own number still hides a deal street, however it is spelled', () => {
    for (const [location, label, shown] of [
      ['4410 E 5th Ave, Exampleville, OH', '20 Beta Rd / E 5th Ave', false], ['4410 E 5th Ave, Exampleville, OH', '20 Beta Rd / Fifth Ave', false],
      ["12 O'Brien Ct, Exampleville, OH", "20 Beta Rd & O'Brien Ct", false], ['12 Peñasco Ct, Exampleville, OH', '20 Beta Rd / Peñasco Ct', false],
      ['20 E Beta St, Exampleville, OH', '20 E Beta', false], ['4410 E 5th Ave, Exampleville, OH', '20 Beta Rd, Testville', true], ['4410 Beta Ave, Exampleville, OH', '20 Beta Rd roof', true],
    ] as const) {
      const s = snapshot();
      s.deals.push({ ...s.deals[1]!, id: 'k', name: 'Project Kestrel', location });
      withOverlay({}, [], () => rows([[LABELLED, 'z1', label, 'current']], CLEAR, () => {
        const d = run('get_property_condition', {}, { snapshot: s }).data as { reports: Row[] };
        expect(d.reports.filter((x) => x.property === '20 Beta Rd, Testville').map((x) => x.filedAs), `${location} | ${label}`).toEqual(shown ? [label] : []);
      }));
    }
  });

  it('two buildings sharing a register key each show their newest report, and older ones are counted', () => {
    const add = `INSERT INTO pca_reports (report_id, property_key, property_master_id, property_label, report_date, usability_class, immediate_usd) VALUES (?, 'beta', 'beta', ?, ?, 'current', ?)`;
    const own = '20 Beta Rd, Testville';
    withOverlay({}, [], () => rows([[add, 'y1', own, '2024-01', 100], [add, 'y2', own, '2025-01', 200], [add, 'y3', '7788 Beta St', '2025-06', 300]], [`DELETE FROM pca_reports WHERE report_id IN ('y1','y2','y3')`], () => {
      const ask = (s = snapshot()) => (run('get_property_condition', { property: '20 beta' }, { snapshot: s }).data as { reports: Row[] }).reports;
      expect(ask().map((x) => [x.filedAs, x.reportDate, x.immediateUsd, x.olderReportsOnScreen])).toEqual([['7788 Beta St', '2025-06', 300, undefined], [own, '2025-01', 200, 1]]);
      expect(ask()[1]!).toMatchObject({ newerReportInGroup: { filedAs: '7788 Beta St', reportDate: '2025-06' }, componentsNote: expect.stringMatching(/^Components due are not worked out/) });
      expect(ask()[0]).not.toHaveProperty('newerReportInGroup');
      const s = snapshot();
      s.deals.push({ ...s.deals[1]!, id: 'k', name: 'Project Kestrel', location: '7788 Beta St, Exampleville, OH' });
      expect(ask(s).map((x) => [x.filedAs, x.immediateUsd, x.newerReportInGroup])).toEqual([[own, 200, undefined]]);
      expect(JSON.stringify(ask(s))).not.toMatch(/newer|newest/i); // nor hints that something was withheld
      // the withheld one no longer hides it
      const none = run('get_property_condition', { property: '7788 beta' }, { snapshot: s }).data as Row; // and its label finds nothing
      expect(none.error).toMatch(/^No condition records match/);
      expect(JSON.stringify(none)).not.toContain('7788');
    }));
  });

  it('a report is called newer only when both dates are known and one is later, by the corrected dates', () => {
    const add = `INSERT INTO pca_reports (report_id, property_key, property_master_id, property_label, report_date, usability_class, immediate_usd) VALUES (?, 'beta', 'beta', ?, ?, 'current', ?)`;
    const seen = (a: string | null, b: string | null, overlay: Record<string, unknown> = {}) => {
      let out: unknown;
      withOverlay(overlay, [], () => rows([[add, 'y1', 'Alder Row', a, 1], [add, 'y2', 'Birch Row', b, 2]], [`DELETE FROM pca_reports WHERE report_id IN ('y1','y2')`], () => {
        const d = run('get_property_condition', { property: '20 beta' }).data as { reports: Row[] };
        out = Object.fromEntries(d.reports.map((x) => [x.filedAs, (x.newerReportInGroup as { filedAs: string } | undefined)?.filedAs]));
      }));
      return out;
    };
    const none = { 'Alder Row': undefined, 'Birch Row': undefined };
    for (const [a, b] of [['2025-06', '2025-06'], [null, '2025-06'], ['2025-06', null], [null, null], ['2025', '2025-06'], ['2025-06', '2025-06-20']] as const) expect(seen(a, b), `${a} ${b}`).toEqual(none);
    for (const [a, b] of [['2024-01', '2025-06'], ['2024', '2025-06'], ['2025-06-01', '2025-06-20']] as const) expect(seen(a, b), `${a} ${b}`).toEqual({ ...none, 'Alder Row': 'Birch Row' });
    // y2 is stored as the later one, and corrected to be the earlier
    expect(seen('2024-01', '2025-06', { corrections: [{ propertyKey: 'beta', reportId: 'y2', set: { reportDate: '2021-06' }, reason: 't', provenance: { report: 't', page: null } }] })).toEqual({ ...none, 'Birch Row': 'Alder Row' });
  });

  it('an older report under a respelled label is an older report, not a second building', () => {
    const add = `INSERT INTO pca_reports (report_id, property_key, property_master_id, property_label, report_date, usability_class, immediate_usd) VALUES (?, 'beta', 'beta', ?, ?, 'current', ?)`;
    withOverlay({}, [], () => rows([[add, 'y1', 'Bldg 2, 20 N Beta Road', '2024-02', 900], [add, 'y2', 'Building 2 - 20 North Beta Rd.', '2026-03', 40]], [`DELETE FROM pca_reports WHERE report_id IN ('y1','y2')`], () => {
      const d = run('get_property_condition', { property: '20 beta' }).data as { reports: Row[] };
      expect(d.reports.map((x) => [x.immediateUsd, x.olderReportsOnScreen])).toEqual([[40, 1]]);
    }));
  });

  it('a curated warranty under its own key is found by the label of the building it belongs to, and the other way round', () => {
    const fact = { propertyKey: 'cur-b', propertyLabel: 'Bldg B Alder', component: 'Roof', installFact: null, installYear: 2010, warranty: null, warrantyEndYear: 2025, evidenceTier: null, provenance: 'x', supersedes: 'Roof', supersedesPropertyKey: 'alder' };
    withOverlay({}, [fact], () => rows([[`INSERT INTO pca_reports (report_id, property_key, property_master_id, property_label, report_date, usability_class) VALUES ('z1', 'alder', 'beta', 'Alder Building One', '2026-01', 'current')`]], CLEAR, () => {
      for (const property of ['alder building one', 'bldg b alder']) {
        const d = run('get_property_condition', { property }).data as { reports: Row[]; warranties: Row[] };
        expect([d.reports?.length, d.warranties?.map((w) => w.warrantyEnds)], property).toEqual([1, [2025]]);
      }
    }));
  });

  it('curated warranties that share a building are all found, whatever order the file lists them in', () => {
    const fact = (propertyKey: string, propertyLabel: string, component: string, supersedesPropertyKey: string) =>
      ({ propertyKey, propertyLabel, component, installFact: null, installYear: 2010, warranty: null, warrantyEndYear: 2025, evidenceTier: null, provenance: 'x', supersedes: component, supersedesPropertyKey });
    const facts = [fact('cur-a', 'Alder Wing', 'Roof', 'beta'), fact('cur-c', 'Cedar Wing', 'HVAC', 'beta'), fact('cur-d', 'Dogwood Wing', 'Paving', 'cur-a')];
    for (const order of [[0, 1, 2], [2, 1, 0], [1, 2, 0]]) {
      withOverlay({}, order.map((i) => facts[i]!), () => rows([[LABELLED, 'z1', '20 Beta Rd, Testville', 'current']], CLEAR, () => {
        const d = run('get_property_condition', { property: 'cedar wing' }).data as { warranties: Row[] };
        expect(d.warranties.map((w) => w.component).filter((c) => ['Roof', 'HVAC', 'Paving'].includes(String(c))).sort(), String(order)).toEqual(['HVAC', 'Paving', 'Roof']);
      }));
    }
  });

  it('with no manager on any property the scorecards say so, not that there is no history', () => {
    db.prepare('UPDATE property_master SET property_manager = NULL').run();
    try {
      const d = run('get_manager_scorecards').data as Row & { managers: Row[] };
      expect(d.managers).toEqual([]);
      expect(d.noManagerOnFile).toContain('20 Beta Rd, Testville');
    } finally { db.prepare(`UPDATE property_master SET property_manager = 'Manager One'`).run(); }
  });

  it('asking for a building by one spelling finds its records under the others', () => {
    withOverlay({}, [], () => rows([
      [`INSERT INTO pca_reports (report_id, property_key, property_master_id, property_label, report_date, usability_class) VALUES ('z1', 'alder', 'beta', 'Alder Building One', '2026-01', 'current')`],
      [`INSERT INTO capex_quotes (quote_key, title, property_key, property_master_id, property_label, vendor, quoted_usd) VALUES ('z1', 't', 'alder', 'beta', 'Alder Bldg 1', 'Vendor One', 45678)`],
    ], CLEAR, () => {
      const d = run('get_property_condition', { property: 'alder building one' }).data as { reports: Row[]; quotes: Row[] };
      expect([d.reports.length, d.quotes.map((x) => x.filedAs)]).toEqual([1, ['Alder Bldg 1']]);
    }));
  });

  it('a tax year with no bill yet names the last bill on file', () => {
    rows([[`INSERT INTO property_tax_assessments (property_id, tax_year, jurisdiction, assessed_value, source) VALUES ('alpha', 2026, 'Test County', 600000, 'portal')`]], [`DELETE FROM property_tax_assessments WHERE tax_year = 2026`], () => {
      const d = run('get_property_tax', { property: 'alpha' }).data as { assessments: Row[]; basis: string };
      expect(d.assessments[0]).toMatchObject({ taxYear: 2026, annualTaxBilledUsd: null, lastBill: { taxYear: 2025, billedUsd: 10_000 } });
      expect(d.basis).toMatch(/latest tax year on file/);
    });
    expect((run('get_property_tax', { property: 'alpha' }).data as { assessments: Row[] }).assessments[0]).not.toHaveProperty('lastBill');
  });

  it('a manager name that is only spaces is no manager', () => {
    db.prepare(`UPDATE property_master SET property_manager = ' ' WHERE id = 'beta'`).run();
    try {
      const d = run('get_manager_scorecards').data as Row & { managers: Row[] };
      expect(d.noManagerOnFile).toEqual(['20 Beta Rd, Testville']);
      expect(d.managers.map((m) => m.manager)).toEqual(['Manager One']);
      expect(d.note).not.toMatch(/managed properties/);
    } finally { db.prepare(`UPDATE property_master SET property_manager = 'Manager One' WHERE id = 'beta'`).run(); }
  });

  it('a score whose link leads to no deal is withheld when another record claims the same deal', async () => {
    const page = (id: string, sf: number): unknown[] => [`deal:${id}`, 'notion-pipeline', '410 Sample Rd', null, null, id, sf];
    const seed = twin('seed-1', '410 Sample Rd', { location: '410 Sample Rd, Exampleville, OH' });
    await withScored([page('gone-1', 111)], () => expect(scored(snapshot({ deals: [seed] })).rows.map((c) => c.sf)).toEqual([111]));
    await withScored([page('gone-1', 111), page('gone-2', 222)], () => {
      expect(scored(snapshot({ deals: [seed] })).rows).toEqual([]);
      expect(scored(snapshot({ deals: [{ ...seed, id: 'gone-2' }] })).rows.map((c) => c.sf)).toEqual([222]); // the linked one keeps its score
    });
  });

  it('a record with no link needs the state to agree, however the deal writes it', async () => {
    for (const [over, state, shown] of [
      [{ location: '410 Sample Rd, Exampleville OH' }, 'MD', false], [{ location: '410 Sample Rd, Exampleville OH 43215' }, 'OH', true], [{ location: null }, 'OH', false],
      [{ location: 'Exampleville, OH' }, null, false], [{ location: 'Exampleville, OH' }, 'OH', true], [{ location: '9 Kestrel CT' }, 'CT', false],
    ] as const) {
      await withScored([['hubspot:9', 'hubspot-pipeline', '410 Sample Rd', null, state, null, 111]], () =>
        expect(scored(snapshot({ deals: [twin('seed-1', '410 Sample Rd', over)] })).rows, JSON.stringify([over, state])).toHaveLength(shown ? 1 : 0));
    }
  });

  it('manager scorecards name a property that has history but no manager', () => {
    db.prepare(`UPDATE property_master SET property_manager = NULL WHERE id = 'beta'`).run();
    try {
      const d = run('get_manager_scorecards').data as Row;
      expect(d.noManagerOnFile).toEqual(['20 Beta Rd, Testville']);
      expect(d.note).toMatch(/noManagerOnFile/);
    } finally { db.prepare(`UPDATE property_master SET property_manager = 'Manager One' WHERE id = 'beta'`).run(); }
    expect(run('get_manager_scorecards').data).not.toHaveProperty('noManagerOnFile');
  });

  it('a withheld expense category has the same number in every tool', () => {
    const s = snapshot();
    s.deals.push({ ...s.deals[1]!, id: 'k', name: 'Zephyr Center' });
    const names = ['Zephyr Center paving', 'Zephyr Center roof'];
    const id = (p: string) => (db.prepare(`SELECT id FROM import_batches WHERE property_id = 'alpha' AND period_start = '${p}-01-01' LIMIT 1`).get() as { id: number }).id;
    const add = `INSERT INTO ledger_entries (import_id, property_id, period, raw_account, amount, normalized_category, classification, is_active) VALUES (?, 'alpha', ?, ?, ?, ?, 'opex', 1)`;
    rows([[add, id('2024'), '2024', 'p', 400, names[0]], [add, id('2025'), '2025', 'p', 450, names[0]], [add, id('2024'), '2024', 'r', 100, names[1]], [add, id('2025'), '2025', 'r', 500, names[1]]],
      [`DELETE FROM ledger_entries WHERE normalized_category LIKE 'Zephyr%'`], () => {
        const f = JSON.stringify(run('get_property_financials', { property: 'alpha' }, { snapshot: s }).data);
        const d = JSON.stringify(run('get_noi_drivers', { property: 'alpha' }, { snapshot: s }).data);
        const nth = (text: string, re: RegExp) => re.exec(text)?.[1];
        expect(f + d).not.toContain('Zephyr');
        expect(nth(f, /\((\d)\)":500/)).toBe(nth(d, /\((\d)\)","noiEffectUsd":-400/));
        expect(nth(f, /\((\d)\)":450/)).toBe(nth(d, /\((\d)\)","noiEffectUsd":-50/));
        expect(nth(f, /\((\d)\)":500/)).toBeDefined();
      });
  });

  it('components dropped because the report was stored as stale are explained when a correction revives it', () => {
    const provenance = { sourceFile: 't', sourceDate: '2026-01-01', priceBasis: 'PCA_CONSULTANT_ESTIMATE', status: 'CURRENT' };
    withOverlay({ corrections: [{ propertyKey: 'beta', reportId: 'z1', set: { usabilityClass: 'current' }, reason: 't', provenance }] }, [], () =>
      rows([[LABELLED, 'z1', '20 Beta Rd', 'stale'], [COMPONENT, 'z1', 1, 250_000]], CLEAR, () => {
        const d = condition();
        expect(d.reports[0]).toMatchObject({ status: 'CURRENT', componentsNote: expect.stringMatching(/corrected/) });
        expect(d.componentsDue).toEqual([]);
      }));
  });

  it('the all-property answer says which warranties it does not list', () => {
    const fact = `INSERT INTO asset_facts (property_key, property_master_id, property_label, row_seq, component, warranty_end_year) VALUES ('beta', 'beta', '20 Beta Rd', 800, 'Roof', 2090)`;
    withOverlay({}, [], () => rows([[LABELLED, 'z1', '20 Beta Rd', 'current'], [fact]], CLEAR, () => {
      expect(run('get_property_condition').data).toMatchObject({ warranties: [], warrantiesNotListed: { active: 1, noEndDate: 0 } });
      expect(condition().warranties).toHaveLength(1);
      expect(condition()).not.toHaveProperty('warrantiesNotListed');
    }));
  });

  it('insurance states that its amounts are not scaled to Oxford-share', () => {
    expect((run('get_insurance').data as Row).basis).toMatch(/not scaled to Oxford-share/);
  });
});

const sse = (...frames: object[]): string => frames.map((f) => `event: x\ndata: ${JSON.stringify(f)}\n\n`).join('');
const toolTurn = (name: string, input: object): string => sse(
  { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't1', name } },
  { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
);
const TEXT_TURN = sse(
  { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
);

async function ask(first: string, over: Partial<Parameters<typeof runAgent>[0]> = {}) {
  const bodies: Array<{ system: Array<{ text: string }>; tools: Array<{ name: string }>; messages: unknown }> = [];
  vi.stubGlobal('fetch', vi.fn(async (_u: string, init: { body: string }) => {
    bodies.push(JSON.parse(init.body));
    return new Response(bodies.length === 1 ? first : TEXT_TURN, { status: 200 });
  }));
  const events: AgentEvent[] = [];
  await runAgent({ question: 'q', snapshot: snapshot(), apiKey: 'k', emit: (e) => void events.push(e), ...over });
  return { bodies, events };
}

describe('runAgent with the warehouse toolset', () => {
  it('offers the tools and rules, runs the tool, labels the step, and sends the figure back', async () => {
    const { bodies, events } = await ask(toolTurn('get_noi_drivers', { property: 'alpha' }), { warehouse: warehouseToolset(() => dbPath) });
    expect(bodies[0]!.tools.map((t) => t.name)).toEqual([...TOOL_DEFS, ...WAREHOUSE_TOOL_DEFS].map((t) => t.name));
    expect(bodies[0]!.system[0]!.text).toMatch(/WAREHOUSE:/);
    expect(events).toContainEqual({ type: 'tool', name: 'get_noi_drivers', label: 'breaking down the NOI change' });
    expect(JSON.stringify(bodies[1]!.messages)).toContain('-10000');
    expect(events.at(-1)).toMatchObject({ type: 'done', refs: [{ id: 'alpha' }] });
  });

  it('without it (the mirror), no warehouse tool or rule is sent', async () => {
    const { bodies } = await ask(TEXT_TURN);
    expect(bodies[0]!.tools).toHaveLength(TOOL_DEFS.length);
    expect(bodies[0]!.system[0]!.text).not.toMatch(/WAREHOUSE/);
  });

  it('a warehouse tool sees deals as the live roster claims them, not as the snapshot flags them', async () => {
    const { bodies } = await ask(toolTurn('get_deal_scores', {}), {
      warehouse: warehouseToolset(() => dbPath), confidentialScan: scan, dealClaimed: (d) => d.id === 'pub',
    });
    expect(bodies).toHaveLength(2);
    expect(JSON.stringify(bodies[1]!.messages)).not.toContain('Public Flex');
  });

  it('a throwing roster scan still halts the run after a warehouse tool', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let calls = 0;
    const { bodies, events } = await ask(toolTurn('get_deal_scores', {}), {
      warehouse: warehouseToolset(() => dbPath),
      confidentialScan: () => { if (calls++ === 0) return null; throw new Error('roster unreadable'); },
    });
    expect(bodies).toHaveLength(1);
    expect(events.at(-1)?.type).toBe('error');
    vi.restoreAllMocks();
  });

  it('warehouse tool names do not collide with the spine tools', () => {
    const names = [...TOOL_DEFS, ...WAREHOUSE_TOOL_DEFS].map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('the runtime-agnostic modules never import the server-only toolset', () => {
    for (const f of ['server/ai/agent.ts', 'server/ai/tools.ts', 'functions/api/ai.ts']) {
      expect(readFileSync(resolve(process.cwd(), f), 'utf8'), f).not.toMatch(/from '[^']*(warehouse-tools|warehouse\/db|better-sqlite3)'/);
    }
  });
});
