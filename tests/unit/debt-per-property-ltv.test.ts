// @vitest-environment node
//
// Per-property debt signals gate on the 65% per-property ceiling, and action signals (refi, cash-out)
// also need the portfolio aggregate LTV shown at or below 40% (Gabriel ruling 2026-11-13, audit #10
// Option 1) on the whole-portfolio basis (ruling 2026-12-13). Every
// figure is made up. tests/unit/ltv-agreement.test.ts checks that every screen reports the same verdict.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openWarehouse, type WarehouseDb } from '../../server/warehouse/db';
import { scoreDebtPositions } from '../../server/warehouse/debt-scoring';
import { debtApi } from '../../server/warehouse/debt-api';
import { buildRefiWindows } from '../../server/warehouse/debt-maturity';
import { readSnapshot } from '../../scripts/debt-scores-snapshot';
import { RATIFIED_GOVERNORS } from '../../src/contracts/governor-constants';
import { collateralRow, ltvVerdicts } from '../../src/analytics/ltv-governor';
import { evaluateConditions, portfolioKpis } from '../../src/analytics/index';
import type { Loan, PortfolioSnapshot, Property } from '../../src/contracts/index';
import { ASOF, clearPortfolio, loan, prop, snapshotOf } from '../support/ltv';
import type { PeriodMetrics } from '../../src/contracts/warehouse';

function freshDb(ids: string[] = ['prop-a', 'prop-b']): WarehouseDb {
  const db = openWarehouse(join(mkdtempSync(join(tmpdir(), 'debt-ltv65-')), 'test.sqlite'));
  for (const id of ids) {
    db.prepare(
      `INSERT OR IGNORE INTO property_master (id, name, market, financial_mode, rentable_sf, acquisition_date, ownership_pct, ownership_status)
       VALUES (?, ?, 'Test', 'pnl', 10000, '2025-06-01', 1, 'active')`,
    ).run(id, id);
  }
  return db;
}

interface LoanRow { id: string; property: string | null; ltv: number | null; balance?: number; rate?: number; pmt?: number; lender?: string; months?: number }
function addLoan(db: WarehouseDb, l: LoanRow): void {
  db.prepare(
    `INSERT INTO debt_positions (id, snapshot_date, property_id, loan_name, lender, current_balance, rate, monthly_pmt, is_demand, months_to_maturity, ltv, balloon, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, 'active')`,
  ).run(l.id, ASOF, l.property, l.id, l.lender ?? 'Test Bank', l.balance ?? 1_000_000, l.rate ?? 0.05, l.pmt ?? 5_000, l.months ?? 60, l.ltv);
}

function metrics(propertyId: string, noi: number, period = '2025'): PeriodMetrics {
  return {
    propertyId, propertyName: null, period, grainHint: 'year', basis: 'cash', rentableSf: 10_000, ownershipPct: 1,
    revenue: noi, opex: 0, noi, noiMargin: null, expenseRatio: null, capex: 0, ti: 0, leasing: 0, categories: {},
    revenueCategories: {}, revenuePerSf: null, noiPerSf: null, expensePerSf: null, taxesPerSf: null,
    insurancePerSf: null, repairsPerSf: null, oxfordNoi: noi,
  } as PeriodMetrics;
}

/** prop-a and prop-b listed and nearly unlevered on the sheet, in a portfolio at `ltv`. */
const reading = (ltv: number): PortfolioSnapshot => clearPortfolio(['prop-a', 'prop-b'], ltv);
const PORTFOLIO_CLEAR = reading(0.2);

/** prop-a at `ltv` beside a loan on prop-b, in a portfolio whose aggregate clears unless told otherwise. */
function scoreA(ltv: number | null, opts: { otherLtv?: number | null; otherBalance?: number; rate?: number; treasury?: number | null; portfolio?: PortfolioSnapshot } = {}) {
  const db = freshDb();
  addLoan(db, { id: 'a', property: 'prop-a', ltv, ...(opts.rate !== undefined ? { rate: opts.rate } : {}) });
  addLoan(db, { id: 'b', property: 'prop-b', ltv: opts.otherLtv !== undefined ? opts.otherLtv : 0.2, balance: opts.otherBalance ?? 9_000_000 });
  return scoreDebtPositions(db, [metrics('prop-a', 240_000), metrics('prop-b', 240_000)], opts.treasury ?? null, ASOF, opts.portfolio ?? PORTFOLIO_CLEAR).find((s) => s.propertyId === 'prop-a')!;
}

describe('the governor boundaries', () => {
  const CEIL = RATIFIED_GOVERNORS.perPropertyLtvCeiling;
  const at = (ltv: number | null) => ltvVerdicts(snapshotOf([loan({ ltv })], [prop(1_000_000, 100_000_000)])).property('p1').standing;
  it('per property: above 65% breaches, at 65% clears, unknown is neither', () => {
    expect([at(CEIL + 1e-6), at(CEIL + 1e-10), at(CEIL), at(0.5)]).toEqual(['breach', 'breach', 'clear', 'clear']);
    for (const v of [null, NaN, Infinity, 0, -0.3]) expect(at(v)).toBe('unknown');
  });
  it('an action passes only when both the property and the portfolio are clear', () => {
    const blocks = (ltv: number | null, value: number) => ltvVerdicts(snapshotOf([loan({ ltv })], [prop(1_000_000, value)])).property('p1').actionBlock;
    expect(blocks(0.3, 4_000_000)).toBeNull();
    expect(blocks(0.3, 2_000_000)).toMatch(/portfolio aggregate LTV is above its ceiling \(50\.0% vs 40\.0%/);
    expect(blocks(0.3, 0)).toMatch(/LTV is unknown/);
    expect(blocks(0.7, 4_000_000)).toMatch(/above the per-property ceiling/);
    expect(blocks(null, 4_000_000)).toMatch(/property LTV is unknown/);
  });
});

describe('debt-scoring — 65% per-property ceiling', () => {
  it('a property between 40% and 65% is no longer governor-blocked', () => {
    const s = scoreA(0.5);
    expect(s.signal).toBe('cash-out');
    expect(s.ltvHeadroom).toBeCloseTo(0.15, 10);
  });
  it('exactly 65% is not a block; above it is, and the reason names 65%', () => {
    expect(scoreA(0.65).signal).toBe('hold');
    const s = scoreA(0.66);
    expect(s.signal).toBe('governor-block');
    expect(s.signalReason).toContain('above ceiling 65.0%');
  });
  it('cash-out needs 10 points of headroom to the 65% ceiling', () => {
    expect(scoreA(0.54).signal).toBe('cash-out');
    expect(scoreA(0.56).signal).toBe('hold');
  });
  it('an unknown property LTV still holds', () => {
    expect(scoreA(null).signal).toBe('hold');
  });
});

describe('debt-scoring — aggregate LTV gate on action signals', () => {
  const OVER = reading(0.41);
  it('cash-out and refi are withheld while the aggregate is above 40%', () => {
    const cash = scoreA(0.3, { portfolio: OVER });
    expect(cash.signal).toBe('hold');
    expect(cash.signalReason).toMatch(/cash-out withheld.*portfolio aggregate LTV/i);
    expect(cash.signalReason).toContain('41.0% vs 40.0%');
    const refi = scoreA(0.3, { portfolio: OVER, rate: 0.1, treasury: 0.04 });
    expect(refi.signal).toBe('hold');
    expect(refi.signalReason).toMatch(/refi withheld.*portfolio aggregate LTV/i);
    expect(refi.refiCashSavingsPct).toBeNull();
  });
  it('the same property acts once the aggregate clears', () => {
    expect(scoreA(0.3, { rate: 0.1, treasury: 0.04 }).signal).toBe('refi');
    expect(scoreA(0.3).signal).toBe('cash-out');
  });
  it('an implausible balance elsewhere withholds the action; a blank LTV elsewhere does not, as no LTV is in the sum', () => {
    expect(scoreA(0.3, { otherLtv: null }).signal).toBe('cash-out');
    expect(scoreA(0.3, { otherBalance: 6 }).signal).toBe('hold');
    // Both loans at 50%: the levered-only test reads a breach here, but the 6 balance is still unknown.
    const s = scoreA(0.5, { otherLtv: 0.5, otherBalance: 6 });
    expect(s.signal).toBe('hold');
    expect(s.signalReason).toMatch(/blank or implausible balance in the warehouse loan book on b/);
  });
  it('levered properties above 40% among themselves do not withhold when the whole portfolio is below', () => {
    expect(scoreA(0.3, { otherLtv: 0.6 }).signal).toBe('cash-out');
  });
  it('no snapshot, or a snapshot with a gap, withholds and names the gap', () => {
    const db = freshDb(['prop-a']);
    addLoan(db, { id: 'a', property: 'prop-a', ltv: 0.3 });
    const bare = scoreDebtPositions(db, [metrics('prop-a', 240_000)], null, ASOF)[0]!;
    expect(bare.signal).toBe('hold');
    expect(bare.signalReason).toMatch(/no portfolio snapshot is loaded/);
    const gap = scoreA(0.3, { portfolio: snapshotOf([], [prop(1_000_000, 1e12, { id: 'prop-a' }), prop(9_000_000, 1e12, { id: 'prop-b' }), prop(0, 0, { id: 'z', name: 'Prop Z' })]) });
    expect(gap.signal).toBe('hold');
    expect(gap.signalReason).toMatch(/aggregate LTV is unknown \(blank or \$0 value on Prop Z\)/);
  });
  it('debt in the warehouse that the snapshot does not show withholds, without claiming a breach', () => {
    // The sheet shows 1M on 20M of value; the warehouse holds 10M.
    const s = scoreA(0.3, { portfolio: snapshotOf([], [prop(1_000_000, 4_000_000, { id: 'prop-a' }), prop(0, 16_000_000, { id: 'prop-b', name: 'Prop B' })]) });
    expect(s.signal).toBe('hold');
    expect(s.signalReason).toMatch(/aggregate LTV is unknown \(the loan sources show more debt than the Property NOI sheet on Prop B, enough to put the portfolio above its ceiling\)/);
  });
  it('a plain hold names only the property governors, and the aggregate when it is not clear', () => {
    expect(scoreA(0.6).signalReason).toMatch(/^Property governors clear; [^;]*$/);
    expect(scoreA(0.6, { portfolio: OVER }).signalReason).toMatch(/^Property governors clear; .*; portfolio aggregate LTV is above its ceiling/);
  });
  it('an aggregate above 40% never turns a clean property into a governor-block', () => {
    expect(scoreA(0.3, { portfolio: OVER }).signal).not.toBe('governor-block');
  });
  it('a block above 65% still fires whatever the aggregate says', () => {
    expect(scoreA(0.7, { otherLtv: null }).signal).toBe('governor-block');
  });
});

describe('GET /maturity — per-loan hint uses the same ceiling', () => {
  it.each([[0.5, 'hold'], [0.65, 'hold'], [0.66, 'governor-block'], [null, 'hold']])('ltv %s → %s', async (ltv, expected) => {
    const db = freshDb();
    addLoan(db, { id: 'a', property: 'prop-a', ltv });
    const body = (await (await debtApi(() => db).request('/maturity')).json()) as { ladder: { signal: string }[] };
    expect(body.ladder[0]?.signal).toBe(expected);
  });
});

describe('debt-scoring — stacked third-party loans never clear on one loan\'s LTV', () => {
  const stacked = (x: number, y: number, o: Partial<LoanRow> = {}) => {
    const db = freshDb(['prop-a']);
    addLoan(db, { id: 'a1', property: 'prop-a', ltv: x });
    addLoan(db, { id: 'a2', property: 'prop-a', ltv: y, balance: 900_000, ...o });
    return scoreDebtPositions(db, [metrics('prop-a', 900_000)], null, ASOF, PORTFOLIO_CLEAR)[0]!;
  };
  it.each([[0.45, 0.45], [0.6, 0.6], [0.1, 0.1]])('%s + %s holds with no LTV headroom or strong band', (x, y) => {
    const s = stacked(x, y);
    expect(s.signal).toBe('hold');
    expect(s.signalReason).toMatch(/combined LTV is unknown/);
    expect(s.ltvHeadroom).toBeNull();
    expect(s.refiCashSavingsPct).toBeNull();
    expect(['strong', 'adequate']).not.toContain(s.scoreBand);
  });
  it('never scores above one loan of the same total debt and LTV', () => {
    for (const ltv of [0.1, 0.45, 0.6, 0.65]) {
      const one = freshDb(['prop-a']);
      addLoan(one, { id: 'a1', property: 'prop-a', ltv, balance: 1_900_000, pmt: 10_000, months: 3 });
      const single = scoreDebtPositions(one, [metrics('prop-a', 160_000)], null, ASOF, PORTFOLIO_CLEAR)[0]!;
      const two = freshDb(['prop-a']);
      addLoan(two, { id: 'a1', property: 'prop-a', ltv, months: 3 });
      addLoan(two, { id: 'a2', property: 'prop-a', ltv, balance: 900_000, months: 3 });
      const pair = scoreDebtPositions(two, [metrics('prop-a', 160_000)], null, ASOF, PORTFOLIO_CLEAR)[0]!;
      expect(pair.dscr).toBeCloseTo(single.dscr!, 10);
      expect(pair.score, `${ltv}`).toBeLessThanOrEqual(single.score);
    }
  });
  it.each([[0.6, true], [0.1, null]])('/refi-windows shows no headroom and no all-clear at %s + the same', (ltv, over40) => {
    const db = freshDb(['prop-a']);
    addLoan(db, { id: 'a1', property: 'prop-a', ltv });
    addLoan(db, { id: 'a2', property: 'prop-a', ltv });
    const scores = scoreDebtPositions(db, [metrics('prop-a', 900_000)], null, ASOF, PORTFOLIO_CLEAR);
    expect(buildRefiWindows(db, scores, ASOF)[0]).toMatchObject({ refiLtvHeadroom: null, refiCeilingBreach: null, govLtvCeilingBreach: over40 });
  });
  it('loans with no LTV that exactly match the largest one read the same in any order', () => {
    const blanks = [377_256.54, 320_119.71, 346_511.15]; // 1,043,887.40 to the cent, a hair less in one float order
    const reasons = [[0, 1, 2], [0, 2, 1], [2, 1, 0]].map((order) => {
      const s = snapshotOf([loan({ id: 'big', ltv: 0.3, absBalance: 1_043_887.4 }), ...order.map((i) => loan({ id: `b${i}`, ltv: null, absBalance: blanks[i]!, monthlyPmt: 1_000 }))], [prop(2_087_774.8, 9_000_000)]);
      return ltvVerdicts(s).property('p1').reason;
    });
    expect(reasons).toEqual(['partial', 'partial', 'partial']);
  });
  it('a paid-off or affiliate second loan does not count as stacked', () => {
    expect(stacked(0.3, 0.3, { lender: 'Oxford Capital' }).signal).toBe('cash-out');
    const paidOff = stacked(0.3, 0.3, { balance: 0, pmt: 0, ltv: null });
    expect(paidOff.signalReason).not.toMatch(/combined LTV/);
    expect(paidOff.ltvHeadroom).toBeCloseTo(0.35, 10);
  });
});

describe('debt-scoring — the Property NOI row counts, as it does in the alerts', () => {
  const scored = (p: Property, ltv = 0.5) => {
    const l = loan({ ltv, collateralProperty: p.name });
    const { s, row } = refiSpread([l], [p, prop(0, 20_000_000, { id: 'p2', name: 'Prop B', lender: null })]);
    const db = freshDb(['p1']);
    addLoan(db, { id: l.id, property: 'p1', ltv, balance: l.absBalance, rate: 0.09 });
    return { score: scoreDebtPositions(db, [metrics('p1', 900_000)], 0.04, ASOF, s)[0]!, alert: row };
  };
  it.each([
    ['debt over value', prop(1_000_000, 1_333_333, {})],
    ['its LTV cell', prop(1_000_000, 4_000_000, { ltv: 0.75 })],
  ])('a row above 65% by %s blocks a loan that reads 50%', (_n, p) => {
    const { score, alert } = scored(p);
    expect(score.signal).toBe('governor-block');
    expect(score.ltvHeadroom).toBeCloseTo(-0.1, 5);
    expect(score.refiCashSavingsPct).toBeNull();
    expect(score.signalReason).toMatch(/75\.0% above ceiling 65\.0% \(the property's own/);
    expect(alert?.action).toBeUndefined();
  });
  it('a row between the loan and the ceiling sets the headroom', () => {
    const { score, alert } = scored(prop(1_000_000, 4_000_000, { ltv: 0.6 }));
    expect(score.ltv).toBe(0.6);
    expect(score.signal).toBe('refi');
    expect(alert?.action?.kind).toBe('open-refi');
  });
  it('a lower row never lowers the loan\'s own LTV', () => {
    expect(scored(prop(1_000_000, 4_000_000)).score.ltv).toBe(0.5);
  });
  it('a property the workbook does not list, or lists as an affiliate note, gets no action', () => {
    const { s } = refiSpread([loan({})], [prop(1_000_000, 4_000_000)]);
    const db = freshDb(['other']);
    addLoan(db, { id: 'x', property: 'other', ltv: 0.3, balance: 100_000, pmt: 500 });
    const r = scoreDebtPositions(db, [metrics('other', 900_000)], null, ASOF, s)[0]!;
    expect(r.signal).toBe('hold');
    expect(r.signalReason).toMatch(/no single Property NOI row matches/);
    expect(ltvVerdicts(snapshotOf([loan({})], [prop(1_000_000, 4_000_000, { lender: 'Oxford Capital' })])).property('p1').standing).toBe('unknown');
  });
});

describe('debt-scoring — a smaller loan above 65% blocks the property', () => {
  it.each([[0.45], [0.3], [0.55]])('largest loan at %s, smaller loan at 0.80', (big) => {
    const db = freshDb(['prop-a', 'prop-b']);
    addLoan(db, { id: 'a1', property: 'prop-a', ltv: big, balance: 1_000_000 });
    addLoan(db, { id: 'a2', property: 'prop-a', ltv: 0.8, balance: 900_000 });
    addLoan(db, { id: 'b', property: 'prop-b', ltv: 0.2, balance: 9_000_000 });
    const s = scoreDebtPositions(db, [metrics('prop-a', 900_000)], null, ASOF).find((x) => x.propertyId === 'prop-a')!;
    expect(s.signal).toBe('governor-block');
    expect(s.ltv).toBe(0.8);
  });
  it('equal balances block whichever loan id sorts first', () => {
    for (const [x, y] of [[0.3, 0.7], [0.7, 0.3]] as const) {
      const db = freshDb(['prop-a']);
      addLoan(db, { id: 'a', property: 'prop-a', ltv: x });
      addLoan(db, { id: 'b', property: 'prop-a', ltv: y });
      expect(scoreDebtPositions(db, [metrics('prop-a', 900_000)], null, ASOF)[0]!.signal).toBe('governor-block');
    }
  });
});

// ── conditions.ts ────────────────────────────────────────────────────────────
const standing = (l: Loan, loans: Loan[], properties: Property[]) => ltvVerdicts(snapshotOf(loans, properties)).loan(l).standing;
function refiSpread(loans: Loan[], properties: Property[]) {
  const s = snapshotOf(loans, properties);
  return { row: evaluateConditions(s, { now: Date.parse(ASOF) }).find((i) => i.id === `refi-spread-${loans[0]!.id}`), s };
}

describe('conditions — the refi-spread action uses the same gate', () => {
  it('offers the refinance at 50% LTV with a 25% aggregate', () => {
    const { row, s } = refiSpread([loan({})], [prop(1_000_000, 4_000_000)]);
    expect(portfolioKpis(s).ltv.value).toBe(0.25);
    expect(row?.action?.kind).toBe('open-refi');
    expect(row?.impactAnnualUsd).toBeGreaterThan(0);
  });
  it.each([
    ['aggregate above 40%', loan({}), prop(1_000_000, 2_000_000)],
    ['aggregate unknown (no value)', loan({}), prop(1_000_000, 0)],
    ['aggregate unknown (implausible balance)', loan({}), prop(6, 4_000_000)],
    ['loan above 65%', loan({ ltv: 0.7 }), prop(1_000_000, 4_000_000)],
    ['loan LTV unknown', loan({ ltv: null }), prop(1_000_000, 4_000_000)],
    ['loan LTV is its own rate (column drift)', loan({ ltv: 0.09 }), prop(1_000_000, 4_000_000)],
    ['implausible loan balance', loan({ absBalance: 6 }), prop(1_000_000, 4_000_000)],
  ])('withholds the action but keeps the row: %s', (_name, l, p) => {
    const { row } = refiSpread([l], [p]);
    expect(row).toBeDefined();
    expect(row?.action).toBeUndefined();
    expect(row?.impactAnnualUsd).toBeNull();
    expect(row?.detail).toMatch(/refinance action withheld/i);
  });
  it('a sibling loan above 65% on the same collateral blocks the property', () => {
    const { row } = refiSpread([loan({}), loan({ id: 'n2', ltv: 0.8 })], [prop(1_000_000, 4_000_000)]);
    expect(row?.action).toBeUndefined();
    const respelled = refiSpread([loan({}), loan({ id: 'n2', ltv: 0.8, collateralProperty: ' PROP  a ' })], [prop(1_000_000, 4_000_000)]);
    expect(respelled.row?.action).toBeUndefined();
    const other = refiSpread([loan({}), loan({ id: 'n2', ltv: 0.8, collateralProperty: 'Prop B' })], [prop(1_000_000, 4_000_000), prop(0, 1_000_000, { id: 'p2', name: 'Prop B' })]);
    expect(other.row?.action?.kind).toBe('open-refi');
  });
  it('an affiliate note has no LTV standing; a paid-off sibling does not withhold', () => {
    const affiliate = loan({ lender: 'Oxford Capital' });
    const row = [prop(1_000_000, 4_000_000)];
    expect(standing(affiliate, [affiliate], row)).toBe('unknown');
    const a = loan({});
    expect(standing(a, [a, loan({ id: 'n2', absBalance: 0, currentBalance: 0, monthlyPmt: null, ltv: null })], row)).toBe('clear');
  });
  it('the property row\'s own LTV above 65% blocks a loan that reads 50%', () => {
    const { row } = refiSpread([loan({})], [prop(1_000_000, 4_000_000, { ltv: 0.8 })]);
    expect(row?.action).toBeUndefined();
    expect(row?.detail).toMatch(/above the per-property ceiling/);
  });
  it('stacked loans never clear, by the rule /scores uses, but still breach on the row', () => {
    const stacked = [loan({ ltv: 0.45 }), loan({ id: 'n2', ltv: 0.45 })];
    const at = (ltv: number | null, value = 9_000_000) => standing(stacked[0]!, stacked, [prop(2_000_000, value, { ltv })]);
    expect([at(0.9), at(null, 0), at(0, 0), at(0.6)]).toEqual(['breach', 'unknown', 'unknown', 'unknown']);
  });
  it('the row\'s own balance over value counts when its LTV cell is blank or stale-low', () => {
    const l = loan({});
    const at = (ltv: number | null, balance: number) => standing(l, [l], [prop(balance, 4_000_000, { ltv })]);
    expect([at(null, 3_000_000), at(0.2, 3_000_000), at(null, 1_000_000)]).toEqual(['breach', 'breach', 'clear']);
  });
  it('loans stacked past the row\'s stale balance are unknown: only the sheet\'s own debt over value breaches', () => {
    const stacked = [loan({ ltv: 0.45 }), loan({ id: 'n2', ltv: 0.45 })];
    expect(standing(stacked[0]!, stacked, [prop(1_000_000, 2_500_000, { ltv: 0.4 })])).toBe('unknown');
    expect(standing(stacked[0]!, stacked, [prop(2_000_000, 2_500_000)])).toBe('breach');
  });
  it('a loan source showing materially more debt than the sheet cannot clear the property', () => {
    const at = (absBalance: number) => standing(loan({ absBalance, ltv: 0.3 }), [loan({ absBalance, ltv: 0.3 })], [prop(1_000_000, 4_000_000)]);
    expect([at(1_000_000), at(1_050_000), at(1_060_000), at(900_000)]).toEqual(['clear', 'clear', 'unknown', 'clear']);
    // Within the tolerance, but over 65% on the larger figure.
    const near = loan({ absBalance: 660_000, ltv: 0.6 });
    expect(standing(near, [near], [prop(640_000, 1_000_000)])).toBe('unknown');
    // Headroom is measured on the larger figure.
    const s = snapshotOf([loan({ absBalance: 560_000, ltv: 0.5 })], [prop(540_000, 1_000_000)]);
    expect(ltvVerdicts(s).property('p1')).toMatchObject({ standing: 'clear', ltv: 0.56 });
  });
  it('a collateral cell that matches two names by slug is ambiguous in either row order', () => {
    const rows = [prop(0, 1, { id: 'prop-a-1', name: 'Prop-A' }), prop(0, 1, { id: 'prop-a-1-2', name: 'Prop, A' })];
    expect(collateralRow('Prop_A', rows)).toBeNull();
    expect(collateralRow('Prop_A', [...rows].reverse())).toBeNull();
    expect(collateralRow('Prop_A', [rows[1]!])).toBe(rows[1]);
  });
  it('a property at exactly 65% reads the same in any loan order', () => {
    const ls = [101_108.66, 134_662.06, 414_229.28].map((absBalance, i) => loan({ id: `l${i}`, absBalance, ltv: 0.3, monthlyPmt: 1_000 }));
    const orders = [[0, 1, 2], [0, 2, 1], [1, 2, 0], [2, 1, 0]];
    // The fixture must really overflow the ceiling in at least one order, or it proves nothing.
    expect(orders.some((o) => o.reduce((acc, i) => acc + ls[i]!.absBalance, 0) / 1_000_000 > 0.65)).toBe(true);
    for (const order of orders) {
      expect(standing(ls[0]!, order.map((i) => ls[i]!), [prop(650_000, 1_000_000, { ltv: 0.65 })])).not.toBe('breach');
    }
  });
  it('a blank, unmatched or ambiguous collateral cell is unknown, never clear', () => {
    const rows = [prop(1_000_000, 4_000_000)];
    for (const collateralProperty of [null, '  ', 'Nowhere']) {
      const l = loan({ collateralProperty });
      expect(standing(l, [l], rows)).toBe('unknown');
    }
    const l = loan({});
    expect(standing(l, [l], [...rows, prop(0, 1, { id: 'p2' })])).toBe('unknown');
  });
  it('a disputed property balance withholds a clearing row LTV but keeps a breaching one', () => {
    const l = loan({});
    const at = (ltv: number) => standing(l, [l], [prop(6, 4_000_000, { ltv })]);
    expect([at(0.3), at(0.5), at(0.8)]).toEqual(['unknown', 'unknown', 'breach']);
  });
  it('a book at exactly 40% reads the same in any row order', () => {
    const balances = [2_397_815.91, 1_834_596.37, 138_245.79, 1_320_261.77];
    const rows = balances.map((b, i) => prop(b, i === 0 ? 14_227_296.6 : 1, { id: `p${i}`, name: i === 0 ? 'Prop A' : `Other ${i}` }));
    for (const order of [[0, 1, 3, 2], [1, 3, 0, 2], [0, 1, 2, 3]]) {
      expect(refiSpread([loan({})], order.map((i) => rows[i]!)).row?.action?.kind).toBe('open-refi');
    }
  });
});

// ── Whole-portfolio aggregate (ruling 2026-12-13) ────────────────────────────
describe('the portfolio verdict — third-party debt over total portfolio value, failing closed', () => {
  const snap = snapshotOf;
  const portfolio = (s: PortfolioSnapshot | null | undefined) => ltvVerdicts(s).portfolio;
  const free = prop(0, 6_000_000, { id: 'p2', name: 'Prop B', lender: null });
  const rows = [prop(1_000_000, 4_000_000), free];

  it('equals the Overview aggregate and counts unlevered value', () => {
    const s = snap([loan({})], rows);
    expect(portfolio(s)).toEqual({ ltv: 0.1, standing: 'clear', gap: null, ceiling: 0.4 });
    expect(portfolio(s).ltv).toBe(portfolioKpis(s).ltv.value);
  });
  it('a missing value on ANY investment property is unknown, even an unlevered one', () => {
    for (const oxfordValue of [0, -1, NaN]) {
      const r = portfolio(snap([loan({})], [rows[0]!, { ...free, oxfordValue }]));
      expect(r).toMatchObject({ ltv: null, standing: 'unknown', gap: expect.stringMatching(/value on Prop B/) });
    }
  });
  it('a blank or implausible balance on either sheet is unknown', () => {
    expect(portfolio(snap([loan({})], [prop(6, 4_000_000), free])).ltv).toBeNull();
    expect(portfolio(snap([loan({ absBalance: 6 })], rows)).ltv).toBeNull();
    expect(portfolio(snap([loan({ absBalance: 0 })], rows)).ltv).toBeNull();
  });
  it('debt only the Loan Index shows can make the portfolio unknown, never a breach', () => {
    const missingFromProperties = [prop(0, 4_000_000, { lender: null }), free];
    expect(portfolio(snap([loan({ absBalance: 5_000_000 })], missingFromProperties))).toMatchObject({ standing: 'unknown', ltv: null, gap: expect.stringMatching(/show more debt than the Property NOI sheet/) });
    expect(portfolio(snap([], rows)).ltv).toBe(0.1);
  });
  it('tests the higher source per property, so gaps on different sheets cannot clear', () => {
    const three = [prop(3_000_000, 8_000_000), prop(3_000_000, 6_000_000, { id: 'p2', name: 'Prop B' }), prop(0, 6_000_000, { id: 'p3', name: 'Prop C', lender: null })];
    const index = [loan({ absBalance: 3_000_000 }), loan({ id: 'n3', absBalance: 3_000_000, collateralProperty: 'Prop C' })];
    expect(portfolio(snap(index, three)).standing).toBe('unknown');
    expect(portfolio(snap(index.slice(0, 1), three))).toMatchObject({ standing: 'clear', ltv: 0.3 });
  });
  it('a loan on no single property is a gap, not debt-free', () => {
    const r = portfolio(snap([loan({ collateralProperty: 'Nowhere' })], rows));
    expect(r).toMatchObject({ ltv: null, gap: expect.stringMatching(/no single property matches the Loan Index collateral of Loan One/) });
  });
  it('a gap names every bad loan, in name order', () => {
    const bad = [loan({ id: 'y', name: 'Loan Y', absBalance: 7 }), loan({ id: 'x', name: 'Loan X', absBalance: 6 })];
    for (const ls of [bad, [...bad].reverse()]) expect(portfolio(snap(ls, rows)).gap).toMatch(/Loan X, Loan Y/);
  });
  it('a fallback snapshot clears nothing but still breaches', () => {
    const s = snap([loan({})], rows);
    expect(portfolio(s).ltv).toBe(0.1);
    const stale = { ...s, meta: { ...s.meta, fallback: true } };
    expect(portfolio(stale)).toMatchObject({ ltv: null, gap: expect.stringMatching(/may be out of date/) });
    expect(ltvVerdicts({ ...stale, loans: [loan({ ltv: 0.8 })] }).property('p1').standing).toBe('breach');
  });
  it('a snapshot without the warehouse loan book sees breaches and clears nothing', () => {
    const s = { ...snap([loan({})], rows), debtBook: null };
    expect(portfolio(s)).toMatchObject({ standing: 'unknown', gap: expect.stringMatching(/loan book was not read/) });
    expect(ltvVerdicts(s).property('p1').actionBlock).toMatch(/was not read/);
    expect(ltvVerdicts({ ...s, loans: [loan({ ltv: 0.8 })] }).property('p1').standing).toBe('breach');
  });
  it('affiliate notes, receivables and paid-off loans add no debt', () => {
    const others = [
      loan({ id: 'n2', lender: 'Oxford Capital', absBalance: 9_000_000 }),
      loan({ id: 'n3', direction: 'lender', absBalance: 9_000_000 }),
      loan({ id: 'n4', absBalance: 0, monthlyPmt: null, ltv: null }),
    ];
    expect(portfolio(snap([loan({}), ...others], rows)).ltv).toBe(0.1);
  });
  it('known debt above 40% is a breach beside a gap, but a disputed balance is not known debt', () => {
    const at = (debt: number, o: Partial<Property>) => portfolio(snap([], [prop(debt, 2_000_000, o), prop(0, 10_000, { id: 'p2', name: 'Prop B', lender: null, loanBalance: 0 })]));
    const book = { incomplete: false, unplacedBreaches: [], gaps: ['something is missing'], properties: {} };
    expect(ltvVerdicts(snap([], [prop(900_000, 2_000_000)]), book).portfolio).toMatchObject({ standing: 'breach', ltv: 0.45 });
    // $900K against $50K a month is under two years of payments: a mis-keyed cell.
    expect(at(900_000, { debtService: 600_000 })).toMatchObject({ standing: 'unknown', ltv: null });
    // The same cell on a property whose loan the book puts elsewhere.
    const elsewhere = { ...book, gaps: [], properties: { p2: { debt: 900_000, ltv: 0.3, largestLtv: 0.3, loanIds: ['n1'], state: 'clear' as const } } };
    const s = snap([loan({ absBalance: 900_000, ltv: 0.3 })], [prop(900_000, 2_000_000, { debtService: 600_000 }), prop(0, 60_000, { id: 'p2', name: 'Prop B', lender: null })]);
    expect(ltvVerdicts(s, elsewhere).portfolio).toMatchObject({ standing: 'unknown', ltv: null });
  });
  it('a scenario cannot lift a mis-keyed value over the line and make a breach of it', () => {
    const at = (value: number) => snap([], [prop(6, value), prop(3_000_000, 6_000_000, { id: 'p2', name: 'Prop B' })]);
    expect(ltvVerdicts(at(60_000)).portfolio.standing).toBe('breach');
    expect(ltvVerdicts(at(60_000), undefined, undefined, at(45_000)).portfolio.standing).toBe('unknown');
  });
  it('no snapshot and an empty portfolio are unknown', () => {
    for (const s of [null, undefined, snap([], [])]) expect(portfolio(s).ltv).toBeNull();
  });
  it('the scoring script treats a missing, unreadable or stale snapshot as unknown', () => {
    const dir = mkdtempSync(join(tmpdir(), 'debt-ltv65-snap-'));
    expect(readSnapshot(join(dir, 'none.json'))).toBeNull();
    writeFileSync(join(dir, 'bad.json'), '{');
    expect(readSnapshot(join(dir, 'bad.json'))).toBeNull();
    const at = (generatedAt: string) => {
      const s = snap([loan({})], rows);
      writeFileSync(join(dir, 's.json'), JSON.stringify({ ...s, meta: { ...s.meta, generatedAt } }));
      return ltvVerdicts(readSnapshot(join(dir, 's.json')), { incomplete: false, unplacedBreaches: [], gaps: [], properties: {} }).portfolio;
    };
    expect(at('2026-01-01T00:00:00.000Z').gap).toMatch(/out of date/);
    expect(at(new Date().toISOString()).ltv).toBe(0.1);
  });
});

describe('conditions — the balloon alert says when a refinance is not cleared', () => {
  const balloon = (o: Partial<Loan>, p: Property) => {
    const { s } = refiSpread([loan({ balloon: true, maturity: '2026-09-01', monthsToMaturity: 3, ...o })], [p]);
    return evaluateConditions(s, { now: Date.parse(ASOF) }).find((i) => i.id === 'balloon-n1')!;
  };
  it('keeps its severity and action, and adds the reason only when blocked', () => {
    const ok = balloon({}, prop(1_000_000, 4_000_000));
    const over = balloon({ ltv: 0.7 }, prop(1_000_000, 4_000_000));
    expect(ok.detail).not.toMatch(/not cleared/);
    expect(over.detail).toMatch(/Refinance not cleared: property LTV is above the per-property ceiling\./);
    expect([over.severity, over.action?.kind]).toEqual([ok.severity, ok.action?.kind]);
    expect(ok.severity).toBe('critical');
    expect(balloon({}, prop(1_000_000, 2_000_000)).detail).toMatch(/portfolio aggregate LTV is above/);
  });
});
