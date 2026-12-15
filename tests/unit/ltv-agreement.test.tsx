// @vitest-environment node
//
// One snapshot and one loan book, every screen that judges LTV: /scores, /refi-windows, /maturity, capital
// allocation, the debt_scores CLI, the alerts, and the loan drawer must report the same standing for each
// property and the same portfolio aggregate (design ruling 2026-12-13). Each property clears everything
// except the case under test, so "offers a refinance" isolates the LTV verdict. Every figure is made up.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as configModule from '../../server/config';
import type * as metricsModule from '../../server/warehouse/metrics';
import type * as queriesModule from '../../src/data/queries';

const h = vi.hoisted(() => ({ snapshotPath: '', drawer: null as unknown, loanId: '', scenario: 'Base' }));
const treasury = { asOf: '2026-06-01', source: 'fred', indicators: [{ id: 'DGS5', value: 4 }] };

vi.mock('../../server/config', async (original) => {
  const real = await original<typeof configModule>();
  return { ...real, get SNAPSHOT_PATH() { return h.snapshotPath; } };
});
vi.mock('../../server/macro/fred', () => ({ fetchFredMacro: async () => treasury }));
vi.mock('../../server/macro/getMacro', () => ({ getMacro: async () => treasury }));
vi.mock('../../server/warehouse/metrics', async (original) => ({
  ...(await original<typeof metricsModule>()),
  propertyPeriodMetrics: () => ['p1', 'p2', '1851-s-club-solar'].map((propertyId) => ({
    propertyId, propertyName: propertyId, period: '2025', grainHint: 'year', basis: 'cash', rentableSf: 10_000, ownershipPct: 1,
    revenue: 900_000, opex: 0, noi: 900_000, oxfordNoi: 900_000, noiMargin: null, expenseRatio: null, capex: 0, ti: 0, leasing: 0,
    categories: {}, revenueCategories: {}, revenuePerSf: null, noiPerSf: 90, expensePerSf: null, taxesPerSf: null, insurancePerSf: null, repairsPerSf: null,
  })),
}));
vi.mock('@/data/queries', async (original) => ({ ...(await original<typeof queriesModule>()), useSnapshot: () => ({ data: { snapshot: h.drawer } }) }));
vi.mock('@/data/brain-context', () => ({ useBrain: () => ({ state: null }) }));
vi.mock('@/primitives/toast-context', () => ({ useToast: () => ({ toast: () => undefined }) }));
vi.mock('@tanstack/react-query', async (original) => ({ ...(await original<object>()), useQueryClient: () => ({}) }));
vi.mock('../../src/brain/ui-context', () => ({ useUi: () => ({ scenario: h.scenario, selected: { type: 'loan', id: h.loanId }, closeEntity: () => undefined, openEntity: () => undefined }) }));

import { EntityDrawer } from '../../src/brain/EntityDrawer';

import { main as scoresCli } from '../../scripts/debt-scores-snapshot';
import { loadCapitalConfig } from '../../server/warehouse/capital-config';
import { buildPortfolioAllocation } from '../../server/warehouse/capital-allocation';
import { openWarehouse, type WarehouseDb } from '../../server/warehouse/db';
import { debtApi } from '../../server/warehouse/debt-api';
import { debtBookForPayload } from '../../server/warehouse/debt-book';
import { readDebtBookTrust } from '../../server/warehouse/debt-trust';
import { writeDebtSnapshot } from '../../server/warehouse/debt-snapshot';
import { applyScenario, buildAnalytics, evaluateConditions, fmtPct } from '../../src/analytics/index';
import { isRetiredLoan } from '../../src/analytics/loan-status';
import { collateralRow, ltvVerdicts } from '../../src/analytics/ltv-governor';
import { PortfolioSnapshot, SnapshotMeta, type Loan, type Property } from '../../src/contracts/index';
import { ASOF, loan, prop, snapshotOf } from '../support/ltv';

type Standing = 'offered' | 'withheld' | 'breach';
interface Case {
  loans?: Loan[];
  rows?: Property[];
  /** Loans in the warehouse book, when it differs from the Loan Index. */
  book?: Loan[];
  patch?: (s: PortfolioSnapshot) => PortfolioSnapshot;
  db?: (db: WarehouseDb) => void;
  /** Prop A's id in the workbook and in the warehouse, when they differ. */
  aliased?: { sheet: string; warehouse: string };
  p1: Standing;
  p2: Standing;
  portfolio: 'clear' | 'breach' | 'unknown';
}

const L1 = loan({ id: 'l1', name: 'Loan One', ltv: 0.3 });
const L2 = loan({ id: 'l2', name: 'Loan Two', ltv: 0.3, collateralProperty: 'Prop B' });
const A = (balance = 1_000_000, value = 4_000_000, o: Partial<Property> = {}) => prop(balance, value, { id: 'p1', name: 'Prop A', ...o });
const B = (balance = 1_000_000, value = 6_000_000, o: Partial<Property> = {}) => prop(balance, value, { id: 'p2', name: 'Prop B', ...o });
const second = (o: Partial<Loan>) => loan({ id: 'l3', name: 'Loan Three', ltv: 0.3, absBalance: 900_000, currentBalance: 900_000, ...o });
const ALIAS = { sheet: '1851-s-club-solar-25-roof-project', warehouse: '1851-s-club-solar' };
const EXACT = [101_108.66, 134_662.06, 414_229.28];

const CASES: Record<string, Case> = {
  'clean': { p1: 'offered', p2: 'offered', portfolio: 'clear' },
  'stacked 45% + 45%': { loans: [{ ...L1, ltv: 0.45 }, second({ ltv: 0.45 }), L2], rows: [A(1_900_000), B()], p1: 'withheld', p2: 'offered', portfolio: 'clear' },
  'a smaller loan at 80%': { loans: [L1, second({ ltv: 0.8 }), L2], rows: [A(1_900_000), B()], p1: 'breach', p2: 'offered', portfolio: 'clear' },
  'loan above 65%': { loans: [{ ...L1, ltv: 0.7 }, L2], p1: 'breach', p2: 'offered', portfolio: 'clear' },
  'loan at exactly 65%': { loans: [{ ...L1, ltv: 0.65 }, L2], p1: 'offered', p2: 'offered', portfolio: 'clear' },
  'the sheet LTV cell above 65%': { rows: [A(1_000_000, 4_000_000, { ltv: 0.75 }), B()], p1: 'breach', p2: 'offered', portfolio: 'clear' },
  'sheet debt over value above 65%': { rows: [A(1_000_000, 1_333_333), B()], p1: 'breach', p2: 'offered', portfolio: 'clear' },
  'only the loan sources put debt over value above 65%': { loans: [{ ...L1, absBalance: 3_000_000, currentBalance: 3_000_000 }, L2], rows: [A(1_000_000, 4_000_000), B(1_000_000, 20_000_000)], p1: 'withheld', p2: 'offered', portfolio: 'clear' },
  'loan LTV blank': { loans: [{ ...L1, ltv: null }, L2], p1: 'withheld', p2: 'offered', portfolio: 'clear' },
  'loan LTV equal to its rate': { loans: [{ ...L1, ltv: 0.09 }, L2], p1: 'withheld', p2: 'withheld', portfolio: 'unknown' },
  'loan balance implausibly small': { loans: [{ ...L1, absBalance: 6, currentBalance: 6 }, L2], p1: 'withheld', p2: 'withheld', portfolio: 'unknown' },
  'loan balance blank': { loans: [{ ...L1, absBalance: 0, currentBalance: 0 }, L2], p1: 'withheld', p2: 'withheld', portfolio: 'unknown' },
  'sheet balance implausibly small': { rows: [A(6), B()], p1: 'withheld', p2: 'withheld', portfolio: 'unknown' },
  'property value blank': { rows: [A(1_000_000, 0), B()], p1: 'withheld', p2: 'withheld', portfolio: 'unknown' },
  'a loan on no known property': { loans: [L1, L2, second({ collateralProperty: 'Nowhere' })], p1: 'withheld', p2: 'withheld', portfolio: 'unknown' },
  'portfolio above 40%': { rows: [A(1_000_000, 2_000_000), B(1_000_000, 2_000_000)], p1: 'withheld', p2: 'withheld', portfolio: 'breach' },
  'only adding each source\'s highest debt puts the portfolio above 40%': {
    loans: [L1, { ...L2, absBalance: 3_500_000, currentBalance: 3_500_000 }], rows: [A(1_500_000, 4_000_000), B(1_000_000, 6_000_000)], p1: 'withheld', p2: 'withheld', portfolio: 'unknown',
  },
  'a loan only the warehouse book holds': { loans: [L1, L2], book: [L1, L2, second({ ltv: 0.3 })], rows: [A(1_900_000), B()], p1: 'withheld', p2: 'offered', portfolio: 'clear' },
  'a breaching loan only the warehouse book holds': { loans: [L1, L2], book: [L1, L2, second({ ltv: 0.8 })], rows: [A(1_900_000), B()], p1: 'breach', p2: 'offered', portfolio: 'clear' },
  'the two sources list different loans': { loans: [L1, L2], book: [second({}), L2], p1: 'withheld', p2: 'withheld', portfolio: 'unknown' },
  'the workbook could not be read': { patch: (s) => ({ ...s, meta: { ...s.meta, fallback: true } }), p1: 'withheld', p2: 'withheld', portfolio: 'unknown' },
  'a property sheet row is missing': { rows: [A()], p1: 'withheld', p2: 'withheld', portfolio: 'unknown' },
  'an affiliate note beside the loan': { loans: [L1, second({ lender: 'Oxford Capital', ltv: 0.9 }), L2], p1: 'offered', p2: 'offered', portfolio: 'clear' },
  'an affiliate note with a blank lender, named for the affiliate': { loans: [L1, second({ name: 'Note from Oxford Capital', lender: null, counterparty: null, ltv: 0.8 }), L2], p1: 'offered', p2: 'offered', portfolio: 'clear' },
  'a closed loan row left as zeros': { loans: [L1, second({ ltv: 0, rate: 0, absBalance: 0, currentBalance: 0, monthlyPmt: 0 }), L2], p1: 'offered', p2: 'offered', portfolio: 'clear' },
  'a stale book still holding the bigger loan a refinance replaced': {
    loans: [L1, L2], book: [second({ absBalance: 3_800_000, currentBalance: 3_800_000 }), L2], rows: [A(1_000_000, 6_000_000), B(1_000_000, 6_000_000)], p1: 'withheld', p2: 'withheld', portfolio: 'unknown',
  },
  'one loan split across two sheet rows': {
    loans: [{ ...L1, absBalance: 6_000_000, currentBalance: 6_000_000 }], rows: [A(3_000_000, 9_000_000), B(3_000_000, 9_000_000)], p1: 'withheld', p2: 'withheld', portfolio: 'unknown',
  },
  'the sheet carries a loan on another property': {
    loans: [{ ...L1, absBalance: 5_000_000, currentBalance: 5_000_000, ltv: 0.35 }], rows: [A(0, 10_000_000), B(5_000_000, 10_000_000)], p1: 'withheld', p2: 'withheld', portfolio: 'unknown',
  },
  'the sheet carries a loan on another property, of too little value to hold it': {
    loans: [{ ...L1, absBalance: 5_000_000, currentBalance: 5_000_000, ltv: 0.35 }], rows: [A(0, 4_000_000), B(5_000_000, 30_000_000)], p1: 'withheld', p2: 'offered', portfolio: 'clear',
  },
  'one loan split across three sheet rows, beside sheet-only debt': {
    loans: [{ ...L1, absBalance: 9_000_000, currentBalance: 9_000_000, ltv: 0.45 }],
    rows: [A(4_000_000, 8_000_000), B(3_000_000, 6_000_000), prop(2_000_000, 6_000_000, { id: 'c', name: 'Prop C' }), prop(1_000_000, 10_000_000, { id: 'd', name: 'Prop D' })], p1: 'withheld', p2: 'withheld', portfolio: 'unknown',
  },
  'one loan split onto a row with its own loan': {
    loans: [{ ...L1, absBalance: 6_000_000, currentBalance: 6_000_000 }, L2], rows: [A(3_500_000, 8_000_000), B(3_500_000, 9_000_000)], p1: 'withheld', p2: 'withheld', portfolio: 'breach',
  },
  'a stale book whose old loan would breach at the current value': {
    loans: [{ ...L1, ltv: 0.2 }, L2], book: [second({ absBalance: 4_000_000, currentBalance: 4_000_000, ltv: 0.6 }), L2], rows: [A(1_000_000, 5_000_000), B(1_000_000, 20_000_000)], p1: 'withheld', p2: 'withheld', portfolio: 'unknown',
  },
  'a breach beside a loan on no known property': { loans: [{ ...L1, ltv: 0.8 }, L2, second({ collateralProperty: 'Nowhere' })], p1: 'breach', p2: 'withheld', portfolio: 'unknown' },
  'the last loan snapshot was refused': { db: (db) => { writeDebtSnapshot(db, [], '2026-06-02'); }, p1: 'withheld', p2: 'withheld', portfolio: 'unknown' },
  'a breach when the last loan snapshot was refused': { loans: [{ ...L1, ltv: 0.8 }, L2], db: (db) => { writeDebtSnapshot(db, [], '2026-06-02'); }, p1: 'breach', p2: 'withheld', portfolio: 'unknown' },
  'the database sets a lower portfolio ceiling': { db: (db) => { db.prepare('UPDATE capital_config SET ltv_ceiling = 0.15').run(); }, p1: 'withheld', p2: 'withheld', portfolio: 'breach' },
  'a paid-off loan whose balance was never cleared': { loans: [L1, second({ status: 'Paid Off', ltv: 0.8 }), L2], p1: 'offered', p2: 'offered', portfolio: 'clear' },
  'a paid-off loan at $0 with its old LTV': { loans: [L1, second({ status: 'Paid in full', ltv: 0.8, absBalance: 0, currentBalance: 0 }), L2], p1: 'offered', p2: 'offered', portfolio: 'clear' },
  'a refinanced loan beside its replacement': { loans: [{ ...L1, status: 'Refinanced 2026' }, second({ absBalance: 1_000_000, currentBalance: 1_000_000 }), L2], p1: 'offered', p2: 'offered', portfolio: 'clear' },
  'a live loan whose note mentions a payoff': { loans: [{ ...L1, status: 'Amortizing; swap terminated', ltv: 0.8 }, L2], p1: 'breach', p2: 'offered', portfolio: 'clear' },
  'a property the workbook and the warehouse name differently': { aliased: ALIAS, rows: [A(1_000_000, 4_000_000, { id: ALIAS.sheet }), B()], p1: 'offered', p2: 'offered', portfolio: 'clear' },
  'a book-only breach on a property named differently': {
    aliased: ALIAS, loans: [L1, L2], book: [L1, L2, second({ ltv: 0.8 })], rows: [A(1_900_000, 4_000_000, { id: ALIAS.sheet }), B()], p1: 'breach', p2: 'offered', portfolio: 'clear',
  },
  'debt only the property sheet shows': { loans: [L2], p1: 'withheld', p2: 'offered', portfolio: 'clear' },
  'a breach only the property sheet shows': { loans: [L2], rows: [A(3_000_000, 4_000_000), B(1_000_000, 20_000_000)], p1: 'breach', p2: 'offered', portfolio: 'clear' },
  'two loans sharing one id, which the book refuses': {
    loans: [{ ...L1, ltv: 0.8 }, { ...L1, ltv: 0.8 }, L2], rows: [A(2_000_000, 4_000_000), B(1_000_000, 20_000_000)], p1: 'breach', p2: 'withheld', portfolio: 'unknown',
  },
  'one loan typed twice, which is not twice the debt': {
    loans: [{ ...L1, ltv: 0.4 }, { ...L1, ltv: 0.4 }, L2], book: [{ ...L1, ltv: 0.4 }, L2], rows: [A(1_000_000, 2_500_000), B(1_000_000, 4_000_000)], p1: 'withheld', p2: 'withheld', portfolio: 'unknown',
  },
  'the two sources put one loan on different properties, in a lightly levered portfolio': { loans: [L1, L2], book: [{ ...L1, collateralProperty: 'Prop B' }, L2], rows: [A(1_000_000, 20_000_000), B(1_000_000, 20_000_000)], p1: 'withheld', p2: 'withheld', portfolio: 'unknown' },
  'the two sources put one loan on different properties': { loans: [L1, L2], book: [{ ...L1, collateralProperty: 'Prop B' }, L2], rows: [A(1_000_000, 2_500_000), B(1_000_000, 2_500_000)], p1: 'withheld', p2: 'withheld', portfolio: 'unknown' },
  'above 40% on known debt alone, beside a loan on no known property': {
    loans: [L1, L2, second({ collateralProperty: 'Nowhere' })], rows: [A(1_000_000, 2_000_000), B(1_000_000, 2_000_000)], p1: 'withheld', p2: 'withheld', portfolio: 'breach',
  },
  'a residence with a large mortgage': {
    loans: [L1, L2, second({ absBalance: 9_000_000, currentBalance: 9_000_000, monthlyPmt: 50_000, collateralProperty: 'Home' })],
    rows: [A(), B(), prop(9_000_000, 10_000_000, { id: 'home', name: 'Home', type: 'Residence' })], p1: 'offered', p2: 'offered', portfolio: 'clear',
  },
  ...Object.fromEntries([[0, 1, 2], [0, 2, 1], [2, 1, 0]].map((order) => [`exactly 65% summed in order ${order.join('')}`, {
    loans: [...order.map((i) => loan({ id: `e${i}`, name: `Loan E${i}`, absBalance: EXACT[i]!, currentBalance: EXACT[i]!, monthlyPmt: 1_000, ltv: 0.3 })), L2],
    rows: [A(650_000, 1_000_000), B(1_000_000, 20_000_000)], p1: 'withheld', p2: 'offered', portfolio: 'clear',
  } satisfies Case])),
};

/** Every screen's verdict, as the standing a reader would take from it. */
async function screens(db: WarehouseDb, dbPath: string, s: PortfolioSnapshot) {
  const api = debtApi(() => db, async () => s);
  const get = async (path: string) => {
    const res = await api.request(path);
    expect(res.status, path).toBe(200);
    return res.json() as Promise<Record<string, never>>;
  };
  const fromSignal = (signal: string): Standing => (signal === 'governor-block' ? 'breach' : signal === 'refi' ? 'offered' : 'withheld');
  const { scores } = (await get('/scores')) as unknown as { scores: { propertyId: string; signal: string; ltvStanding: string }[] };
  const refi = (await get('/refi-windows')) as unknown as { windows: { propertyId: string; refiCeilingBreach: boolean | null; refiLtvHeadroom: number | null }[]; portfolioAggregate: { standing: string } };
  const { ladder } = (await get('/maturity')) as unknown as { ladder: { propertyId: string; signal: string }[] };
  const { verdicts } = await buildPortfolioAllocation(db, ASOF, undefined, s);
  writeFileSync(h.snapshotPath, JSON.stringify({ ...s, debtBook: undefined, meta: { ...s.meta, generatedAt: new Date().toISOString() } }));
  // The CLI refuses to record any score while an active loan is attributed to no property.
  const degraded = readDebtBookTrust(db) === 'degraded';
  expect(await scoresCli(['--db', dbPath, '--snapshot-date', ASOF])).toBe(degraded ? 1 : 0);
  const stored = db.prepare('SELECT property_id AS propertyId, signal FROM debt_scores').all() as { propertyId: string; signal: string }[];
  // What the browser holds: the snapshot with the governors and loan book the server attached.
  const payload = { ...s, governors: loadCapitalConfig(db), debtBook: debtBookForPayload(() => db) };
  const alerts = evaluateConditions(payload, { now: Date.parse(ASOF) });

  const portfolio = refi.portfolioAggregate.standing;

  const of = (id: string, sheetId = id) => {
    const signal = (rows: { propertyId: string; signal: string }[]) => fromSignal(rows.find((r) => r.propertyId === id)?.signal ?? 'missing');
    const window = refi.windows.find((w) => w.propertyId === id);
    const breached = alerts.some((a) => a.id === `ltv-${sheetId}`);
    const own = s.loans.filter((l) => !isRetiredLoan(l) && !`${l.lender} ${l.name}`.includes('Oxford Capital') && collateralRow(l.collateralProperty, s.properties)?.id === sheetId && l.absBalance > 0);
    const offers = own.map((l) => alerts.find((a) => a.id === `refi-spread-${l.id}`)?.action?.kind === 'open-refi');
    const drawers = own.map((l) => {
      h.drawer = payload;
      h.loanId = l.id;
      const html = renderToStaticMarkup(<EntityDrawer />);
      expect(html).toContain(l.name);
      return html.includes('Not cleared') ? (html.includes('above the per-property ceiling') ? 'breach' : 'withheld') : 'offered';
    });
    return {
      scores: signal(scores),
      scoresStanding: scores.find((r) => r.propertyId === id)?.ltvStanding,
      refiWindows: window?.refiCeilingBreach,
      headroomShown: window ? window.refiLtvHeadroom !== null : null,
      maturity: ladder.some((r) => r.propertyId === id && r.signal === 'governor-block'),
      allocation: fromSignal(verdicts.find((v) => v.propertyId === id)?.inputs.debtSignal ?? 'missing'),
      cli: degraded ? null : signal(stored),
      alerts: breached ? 'breach' : own.length === 0 ? null : offers.every(Boolean) ? 'offered' : offers.some(Boolean) ? 'mixed' : 'withheld',
      drawers: [...new Set(drawers)],
    };
  };
  return { of, portfolio, payload, alerts, verdicts };
}

function seeded(c: Case) {
  const dir = mkdtempSync(join(tmpdir(), 'ltv-agree-'));
  h.snapshotPath = join(dir, 'portfolio.json');
  const dbPath = join(dir, 'test.sqlite');
  const db = openWarehouse(dbPath);
  for (const id of ['p1', 'p2', 'home', ...(c.aliased ? [c.aliased.warehouse] : [])]) db.prepare(`INSERT INTO property_master (id, name, market, financial_mode, rentable_sf) VALUES (?, ?, 'Test', 'pnl', 10000)`).run(id, id);
  const loans = c.loans ?? [L1, L2];
  const snapshot = (c.patch ?? ((x) => x))({ ...snapshotOf(loans, c.rows ?? [A(), B()]), debtBook: null });
  const names = new Map([['Prop A', c.aliased?.warehouse ?? 'p1'], ['Prop B', 'p2'], ['Home', 'home']]);
  const booked = c.book ?? loans;
  writeDebtSnapshot(db, booked, ASOF, new Map(booked.flatMap((l) => { const id = names.get(l.collateralProperty ?? ''); return id ? [[l.id, id] as const] : []; })));
  c.db?.(db);
  return { db, dbPath, snapshot };
}

describe('every screen reports the same LTV standing', () => {
  beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => undefined); });

  it.each(Object.entries(CASES))('%s', async (_name, c) => {
    const { db, dbPath, snapshot } = seeded(c);
    const { of, portfolio, payload } = await screens(db, dbPath, snapshot);
    const verdicts = ltvVerdicts(payload);
    expect(verdicts.portfolio.standing).toBe(c.portfolio);
    expect(portfolio).toBe(c.portfolio);
    for (const [id, expected, sheetId] of [[c.aliased?.warehouse ?? 'p1', c.p1, c.aliased?.sheet ?? 'p1'], ['p2', c.p2, 'p2']] as const) {
      const r = of(id, sheetId);
      expect(verdicts.property(sheetId), id).toEqual(verdicts.property(id));
      const standing = verdicts.property(id).standing;
      expect(standing === 'breach', id).toBe(expected === 'breach');
      for (const d of r.drawers) expect(d, `${id} drawer`).toBe(expected);
      // With no loan in the book there is no scorecard, maturity or refinance row, only the alerts and the drawer.
      const booked = r.headroomShown !== null;
      const others = { ...(booked ? { scores: r.scores, allocation: r.allocation, ...(r.cli === null ? {} : { cli: r.cli }) } : {}), ...(r.alerts === null ? {} : { alerts: r.alerts }) };
      expect(others, id).toEqual(Object.fromEntries(Object.keys(others).map((k) => [k, expected])));
      if (!booked) continue;
      expect(r.scoresStanding, id).toBe(standing);
      expect(r.maturity, `${id} maturity`).toBe(expected === 'breach');
      expect(r.refiWindows, `${id} refi window`).toBe(standing === 'unknown' ? null : standing === 'breach');
      expect(r.headroomShown, `${id} headroom`).toBe(standing !== 'unknown');
    }
  });

  it('the 40% information alert quotes the LTV the scorecard shows, not a lower sheet cell', async () => {
    const { db, snapshot } = seeded({ loans: [{ ...L1, ltv: 0.6 }, L2], rows: [A(1_000_000, 4_000_000, { ltv: 0.25 }), B()], p1: 'offered', p2: 'offered', portfolio: 'clear' });
    const alerts = evaluateConditions({ ...snapshot, debtBook: debtBookForPayload(() => db) }, { now: Date.parse(ASOF) });
    expect(alerts.find((a) => a.id === 'ltv-governor-p1')?.metric).toBe(fmtPct(0.6));
    expect(alerts.some((a) => a.id === 'ltv-governor-p2')).toBe(false);
  });

  it('a breach the property sheet cannot show still raises an alert', async () => {
    const alertIds = (c: Pick<Case, 'loans' | 'book' | 'rows'>) => {
      const { db, snapshot } = seeded({ ...c, p1: 'breach', p2: 'withheld', portfolio: 'unknown' });
      return evaluateConditions({ ...snapshot, debtBook: debtBookForPayload(() => db) }, { now: Date.parse(ASOF) }).map((a) => a.id).filter((id) => /^ltv-(?!governor)/.test(id));
    };
    expect(alertIds({ loans: [L1, L2, second({ collateralProperty: 'Nowhere', ltv: 0.8 })] })).toEqual(['ltv-loan-l3']);
    expect(alertIds({ loans: [L2], book: [{ ...L1, ltv: 0.8 }, L2], rows: [B()] })).toEqual(['ltv-p1']);
    // The other source, or another row, places the same loan at a lower LTV.
    const lost = second({ collateralProperty: 'Nowhere', ltv: 0.8 });
    expect(alertIds({ loans: [L1, L2, lost], book: [L1, L2, second({ ltv: 0.3 })] })).toEqual(['ltv-loan-l3']);
    expect(alertIds({ loans: [L1, L2, lost, second({ ltv: 0.3 })] })).toEqual(['ltv-loan-l3']);
    // Already shown on the property, at the same LTV.
    expect(alertIds({ loans: [L1, L2, lost], book: [L1, L2, second({ ltv: 0.8 })] })).toEqual(['ltv-p1']);
  });

  it('without the loan book nothing clears, and the alert does not say the 65% test passed', () => {
    const s = { ...snapshotOf([{ ...L1, ltv: 0.5 }, L2], [A(1_000_000, 2_000_000), B()]), debtBook: null };
    expect(ltvVerdicts(s).property('p1')).toMatchObject({ standing: 'unknown', reason: 'loans-missing', headroom: null });
    expect(evaluateConditions(s, { now: Date.parse(ASOF) }).find((i) => i.id === 'ltv-governor-p1')?.detail).toContain('not confirmed');
    expect(ltvVerdicts({ ...s, loans: [{ ...L1, ltv: 0.7 }, L2] }).property('p1').standing).toBe('breach');
  });

  it('loans summing to exactly 40% of value raise no above-40% alert, in any row order', () => {
    const three = [100_040.4, 200_020.2, 300_151.5].map((b, i) => loan({ id: `n${i}`, name: `N${i}`, absBalance: b, currentBalance: b, ltv: 0.15, rate: 0.05, monthlyPmt: 900 }));
    const debts = [[0, 1, 2], [0, 2, 1], [2, 1, 0]].map((order) => {
      const s = snapshotOf([...order.map((i) => three[i]!), L2], [A(600_212.1, 1_500_530.25), B(1_000_000, 20_000_000)]);
      expect(evaluateConditions(s, { now: Date.parse(ASOF) }).filter((i) => i.id === 'ltv-governor-p1')).toEqual([]);
      return ltvVerdicts(s).property('p1').debt;
    });
    expect(new Set(debts).size).toBe(1);
  });

  it('the maturity ladder blocks a loan the book cannot place when its property is in breach', async () => {
    const { db, snapshot } = seeded({ loans: [L1, L2], rows: [A(3_000_000, 4_000_000), B(1_000_000, 20_000_000)], p1: 'breach', p2: 'withheld', portfolio: 'unknown' });
    db.prepare("UPDATE debt_positions SET property_id = NULL WHERE id = 'l1'").run();
    // A refinanced row can share its replacement's id; neither order may hide the breach.
    const retired = { ...L1, status: 'Refinanced 2026' };
    for (const loans of [[L1, L2], [L1, retired, L2], [retired, L1, L2]]) {
      const res = await debtApi(() => db, async () => ({ ...snapshot, loans })).request('/maturity');
      const { ladder } = (await res.json()) as { ladder: { propertyId: string; signal: string }[] };
      expect(ladder.map((r) => [r.propertyId, r.signal]).sort()).toEqual([['p2', 'hold'], ['unknown', 'governor-block']]);
    }
  });

  it('the loan drawer withholds what the alert withholds under a scenario, and offers nothing the workbook withholds', () => {
    const at = (value: number) => snapshotOf([L1, L2], [A(1_900_000, value), B(1_900_000, value)]);
    const offered = (s: PortfolioSnapshot, scenario: 'Base' | 'Upside' | 'Downside') => {
      Object.assign(h, { scenario, drawer: s, loanId: 'l1' });
      const alert = buildAnalytics(s, scenario, ASOF).insights.find((i) => i.id === 'refi-spread-l1');
      return [alert?.action !== undefined, !renderToStaticMarkup(<EntityDrawer />).includes('Not cleared')];
    };
    try {
      expect([offered(at(5_000_000), 'Base'), offered(at(5_000_000), 'Downside')]).toEqual([[true, true], [false, false]]);
      // 40.9% in the workbook; the scenario's values alone would bring it under 40%.
      expect(ltvVerdicts(applyScenario(at(4_650_000), 'Upside')).portfolio.standing).toBe('clear');
      expect(offered(at(4_650_000), 'Upside')).toEqual([false, false]);
    } finally {
      h.scenario = 'Base';
    }
  });

  it('the drawer shows the live loan when a refinanced row shares its id', () => {
    const retired = { ...L1, status: 'Refinanced 2026' };
    for (const loans of [[L1, retired, L2], [retired, L1, L2]]) {
      Object.assign(h, { drawer: snapshotOf(loans, [A(), B()]), loanId: 'l1' });
      expect(renderToStaticMarkup(<EntityDrawer />)).not.toContain('marked paid off or refinanced');
    }
  });

  it('the payload contract keeps the two fields that withhold a clearance', () => {
    const s = snapshotOf([L1], [A()]);
    expect(SnapshotMeta.parse({ ...s.meta, fallback: true }).fallback).toBe(true);
    expect(PortfolioSnapshot.shape.debtBook.parse(s.debtBook)).toEqual(s.debtBook);
  });

  it('two unplaced loans sharing an id alert at the higher LTV in either row order', () => {
    const pair = [second({ name: 'Note 1', collateralProperty: null, ltv: 0.7 }), second({ name: 'Note-1', collateralProperty: null, ltv: 0.9 })];
    for (const order of [pair, [...pair].reverse()]) {
      expect(ltvVerdicts(snapshotOf([L1, ...order], [A(), B()])).unlistedBreaches).toEqual([{ kind: 'loan', id: 'l3', name: 'Note-1', ltv: 0.9 }]);
    }
  });

  it('two rows for one property still show a breach either one measures, and never clear', () => {
    const at = (ltv: number) => ltvVerdicts(snapshotOf([L2], [A(3_000_000 * ltv, 3_000_000, { id: ALIAS.sheet }), A(300_000, 3_000_000, { id: ALIAS.warehouse }), B()])).property(ALIAS.warehouse);
    expect(at(0.75)).toMatchObject({ standing: 'breach', ltv: 0.75 });
    expect(at(0.3).standing).toBe('unknown');
  });

  it('a loan that may be on another property is not measured against this one', () => {
    const s = snapshotOf([loan({ id: 'x', ltv: 0.3, absBalance: 3_000_000 })], [A(0, 10_000_000), B(0, 4_000_000)]);
    // The book puts the same loan on Prop B, where debt over value would read 75%.
    const v = ltvVerdicts(s, { incomplete: false, unplacedBreaches: [], gaps: [], properties: { p2: { debt: 3_000_000, ltv: 0.3, largestLtv: 0.3, loanIds: ['x'], state: 'clear' } } });
    expect([v.property('p1').reason, v.property('p2').reason, v.portfolio.standing]).toEqual(['sources-differ', 'sources-differ', 'unknown']);
  });

  it('the 40% information alert claims the 65% test only when it is cleared', async () => {
    const detail = (loans: Loan[]) => {
      const { db, snapshot } = seeded({ loans, rows: [A(1_900_000), B()], p1: 'offered', p2: 'offered', portfolio: 'clear' });
      return evaluateConditions({ ...snapshot, debtBook: debtBookForPayload(() => db) }, { now: Date.parse(ASOF) }).find((a) => a.id === 'ltv-governor-p1')?.detail;
    };
    expect(detail([{ ...L1, ltv: 0.5 }, L2])).toMatch(/is within the 65\.0% per-property ceiling/);
    expect(detail([{ ...L1, ltv: 0.5 }, second({ ltv: 0.5 }), L2])).toMatch(/65\.0% per-property test is not confirmed: .*combined LTV is unknown/);
  });

  it('a scenario never offers a refinance the workbook withholds', () => {
    const { db, snapshot } = seeded({ rows: [A(1_000_000, 2_450_000), B(1_000_000, 2_450_000)], p1: 'withheld', p2: 'withheld', portfolio: 'breach' });
    const payload = { ...snapshot, debtBook: debtBookForPayload(() => db), assumptions: { ...snapshot.assumptions, exitCapFactor: 1 } };
    const offers = (scenario: 'Base' | 'Upside') => buildAnalytics(payload, scenario, ASOF).insights.filter((i) => i.id.startsWith('refi-spread-') && i.action !== undefined).length;
    const cleared = { ...payload, properties: payload.properties.map((p) => ({ ...p, oxfordValue: 4_000_000 })) };
    expect(buildAnalytics(cleared, 'Upside', ASOF).insights.filter((i) => i.id.startsWith('refi-spread-') && i.action !== undefined)).toHaveLength(2);
    expect([offers('Base'), offers('Upside')]).toEqual([0, 0]);
  });

  it('a paid-off loan is not debt, and its own drawer offers nothing', () => {
    const retired = second({ status: 'Paid Off', ltv: 0.8 });
    const { db, snapshot } = seeded({ loans: [L1, retired, L2], p1: 'offered', p2: 'offered', portfolio: 'clear' });
    const v = ltvVerdicts({ ...snapshot, debtBook: debtBookForPayload(() => db) });
    expect(v.property('p1')).toMatchObject({ standing: 'clear', debt: 1_000_000 });
    expect(v.loan(retired).actionBlock).toMatch(/paid off or refinanced/);
  });

  it('the exact-65% cases really overflow the ceiling in some order', () => {
    expect([[0, 1, 2], [0, 2, 1], [2, 1, 0]].some((o) => o.reduce((acc, i) => acc + EXACT[i]!, 0) / 1_000_000 > 0.65)).toBe(true);
  });
});
