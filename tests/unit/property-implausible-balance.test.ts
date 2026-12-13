// tests/unit/property-implausible-balance.test.ts
//
// Audit 2026-12-10 HIGH #6, residual N1 of #638: the Properties-sheet LTV path had no loan-balance
// plausibility rule. A Loan Balance cell of `6` meaning $6M counted as $6 of real debt, so the
// aggregate LTV tile cleared the 40% ceiling, and a stressed scenario recomputed the property's LTV to
// ~0 and dropped the alert Base fires. Same shared rule as the loan paths (isImplausibleLoanBalance),
// failing closed: incomplete / withheld, never cleared. A negative third-party balance fails closed too. Synthetic figures only; no governor constant
// is restated beyond RATIFIED_GOVERNORS.
import { describe, expect, it } from 'vitest';
import { RATIFIED_GOVERNORS, type PortfolioSnapshot, type Property } from '@contracts/index';
import { MIN_PLAUSIBLE_LOAN_BALANCE } from '../../src/contracts/loan-plausibility';
import { GOVERNOR_INPUT_BLANK_FIELD, loanBalanceGapText, ltvIncompleteRows } from '../../src/analytics/governor-inputs';
import { ltvHeadroom } from '../../src/analytics/governor-headroom';
import { applyScenario, portfolioKpis } from '../../src/analytics/engine';
import { investmentLtv, propertyLtvLabel } from '../../src/analytics/debt-basis';
import { evaluateConditions } from '../../src/analytics/conditions';
import { portfolioDebtLine, portfolioLtvSentence } from '../../server/ai/debt-basis-copy';
import { runTool } from '../../server/ai/tools';

const base = {
  index: 1, address: '1 Test Way', city: null, state: null, market: 'Columbus OH', type: 'Flex',
  sf: 10_000, tenantCount: 1, occPct: 1, acqDate: null, estValue100: 0, oxfordOwnPct: 1, oxfordValue: 10_000_000,
  grossIncome: 0, expenses: 0, noi: 900_000, noiScenarioAdj: 900_000, debtService: 0, netCashFlow: 0, capRate: null,
  dscr: null, ltv: null, lender: 'Fixture Bank', valuePerSf: null, rentPerSf: null, equityInvested: 0,
  cashOnCash: null, holdYrs: null, encumbered: true, flags: [],
};
const prop = (o: Partial<Property> & Pick<Property, 'id' | 'name' | 'loanBalance'>): Property => ({ ...base, ...o }) as Property;
const snap = (properties: Property[]): PortfolioSnapshot =>
  ({
    meta: { asOf: '2026-12-12', scenario: 'Base' }, properties, leases: [], loans: [], counterparties: [], insurance: [],
    cash: { totalCash: 0, entities: [] }, governors: RATIFIED_GOVERNORS, dataQuality: [], renewalStages: {},
    collections: [], deals: [], checklist: [], assumptions: [],
  }) as unknown as PortfolioSnapshot;

// True position: ($3.5M + $6.0M) / $20M = 47.5%, above the 40% ceiling. Keyed as `6`: 17.5%.
const good = prop({ id: 'a', name: 'Alpha', loanBalance: 3_500_000, ltv: 0.35 });
const keyedSix = prop({ id: 'b', name: 'Bravo', loanBalance: 6, ltv: 0.6 });

describe('aggregate LTV fails closed on an implausible property loan balance', () => {
  it('withholds the LTV instead of clearing the ceiling on a `6` that means $6M', () => {
    const k = portfolioKpis(snap([good, keyedSix]));
    expect(k.ltv.value).toBeNull();
    expect(ltvHeadroom(k.ltv.value, RATIFIED_GOVERNORS.ltvCeiling).value).toBeNull();
    expect(k.ltvIncomplete).toEqual([{ id: 'b', name: 'Bravo', fields: ['loanBalance'], loanBalanceIssue: 'too-small' }]);
    expect(k.totalDebt.prov.confidence).toBe('derived');
    expect(k.totalDebt.prov.formula).toMatch(/lower bound/);
  });

  it.each([
    ['keyed in thousands', { loanBalance: 6_000 }],
    ['just under the floor', { loanBalance: MIN_PLAUSIBLE_LOAN_BALANCE - 1 }],
    ['typed negative', { loanBalance: -6_000_000 }],
    ['tiny and negative', { loanBalance: -6 }],
    ['below one month of its own debt service', { loanBalance: 60_000, debtService: 840_000 }],
    ['below one month of a sign-flipped debt service', { loanBalance: 60_000, debtService: -840_000 }],
    ['of 22 monthly payments', { loanBalance: 1_100_000, debtService: 600_000 }],
    ['just under 24 monthly payments', { loanBalance: 1_199_999, debtService: 600_000 }],
    ['of 22 monthly payments beside a sign-flipped debt service', { loanBalance: 1_100_000, debtService: -600_000 }],
  ])('flags a balance %s', (_label, o) => {
    expect(ltvIncompleteRows([prop({ id: 'x', name: 'X', ...o })]).map((r) => r.id)).toEqual(['x']);
  });

  it.each([
    ['at the floor', { loanBalance: MIN_PLAUSIBLE_LOAN_BALANCE }],
    ['a free-and-clear $0', { loanBalance: 0, lender: null }],
    // debtService is ANNUAL: $1.3M is 26 monthly payments of $50K (the rule's floor is 24). Read as a
    // monthly payment, $600K would put the floor at $14.4M.
    ['of exactly 24 monthly payments', { loanBalance: 1_200_000, debtService: 600_000 }],
    ['of 26 monthly payments beside an annual debt service', { loanBalance: 1_300_000, debtService: 600_000 }],
    ['an affiliate note, outside the LTV basis', { loanBalance: 6, lender: 'Oxford Capital' }],
    ['a negative affiliate note', { loanBalance: -12_500, lender: 'Oxford Capital' }],
  ])('does not flag a balance %s', (_label, o) => {
    expect(ltvIncompleteRows([prop({ id: 'x', name: 'X', ...o })])).toEqual([]);
  });

  it('withholds the LTV on a sign-flipped full-size balance, which used to SUBTRACT from debt (-12.5%)', () => {
    const k = portfolioKpis(snap([good, prop({ ...keyedSix, loanBalance: -6_000_000 })]));
    expect(k.ltv.value).toBeNull();
    expect(k.ltvIncomplete).toEqual([{ id: 'b', name: 'Bravo', fields: ['loanBalance'], loanBalanceIssue: 'negative' }]);
    expect(portfolioLtvSentence(k)).toMatch(/^Portfolio LTV incomplete \(negative Loan Balance on Bravo\); property loan balances of at least \$3\.50M/);
  });

  it.each([6, 49_000, -6_000_000])('leaves a disputed balance (%d) out of known total debt', (loanBalance) => {
    expect(portfolioKpis(snap([good, prop({ ...keyedSix, loanBalance })])).totalDebt.value).toBe(3_500_000);
  });

  it('leaves a portfolio of plausible balances unchanged', () => {
    expect(portfolioKpis(snap([good, prop({ id: 'b', name: 'Bravo', loanBalance: 6_000_000 })])).ltv.value).toBeCloseTo(0.475, 10);
  });
});

describe('stress scenarios never turn an implausible balance into a ~0 LTV', () => {
  const ltvOf = (p: Property, s: 'Upside' | 'Downside' = 'Downside') => applyScenario(snap([p]), s).properties[0]!.ltv;

  it('keeps the workbook LTV, so Downside still fires the alert Base fires', () => {
    const ids = (s: PortfolioSnapshot) =>
      evaluateConditions(s, { now: Date.parse('2026-12-12') }).filter((c) => c.id.startsWith('ltv')).map((c) => c.id);
    const high = snap([prop({ ...keyedSix, ltv: 0.7 })]);
    expect(ids(high)).toEqual(['ltv-b']);
    expect(ids(applyScenario(high, 'Downside'))).toEqual(['ltv-b']);
    expect(ltvOf(keyedSix, 'Upside')).toBe(0.6);
  });

  it('withholds any workbook LTV that does not already breach, formula result or typed', () => {
    expect(ltvOf(prop({ ...keyedSix, ltv: 0.3 }))).toBeNull();
    expect(ltvOf(prop({ ...keyedSix, ltv: RATIFIED_GOVERNORS.ltvCeiling }))).toBeNull();
    expect(ltvOf(prop({ id: 'b', name: 'Bravo', loanBalance: 6, ltv: 6 / 10_000_000 }))).toBeNull();
    expect(ltvOf(prop({ id: 'b', name: 'Bravo', loanBalance: 6, ltv: 0 }))).toBeNull();
    expect(ltvOf(prop({ id: 'b', name: 'Bravo', loanBalance: -6, ltv: -6 / 10_000_000 }))).toBeNull();
    expect(ltvOf(prop({ id: 'b', name: 'Bravo', loanBalance: 60_000, debtService: 840_000, ltv: 0.006 }))).toBeNull();
  });

  it('measures "already breaches" against the ceiling the snapshot carries, not the fallback', () => {
    const tighter = { ...snap([prop({ ...keyedSix, ltv: 0.38 })]), governors: { ...RATIFIED_GOVERNORS, ltvCeiling: 0.35 } } as unknown as PortfolioSnapshot;
    expect(applyScenario(tighter, 'Downside').properties[0]!.ltv).toBe(0.38);
  });

  it('keeps a breaching workbook LTV on a row keyed entirely in millions, or with a blank value', () => {
    expect(ltvOf(prop({ ...keyedSix, ltv: 0.6, oxfordValue: 10 }))).toBeCloseTo(0.7, 10);
    expect(ltvOf(prop({ ...keyedSix, ltv: 0.6, oxfordValue: 10 }), 'Upside')).toBe(0.6);
    expect(ltvOf(prop({ ...keyedSix, ltv: 0.7, oxfordValue: 0 }))).toBe(0.7);
  });

  it('still recomputes a plausible balance from the shocked value', () => {
    expect(ltvOf(prop({ id: 'b', name: 'Bravo', loanBalance: 6_000_000, ltv: 0.6 }))).toBeCloseTo(0.6 / (0.9 / 1.05), 10);
  });

  it('keeps a breach that appears only under stress: the typed balance alone proves it (refute 2026-12-12)', () => {
    const alerts = (p: Property) =>
      evaluateConditions(applyScenario(snap([p]), 'Downside'), { now: Date.parse('2026-12-12') }).filter((c) => c.id.startsWith('ltv')).map((c) => c.id);
    // Below $50,000 on a small value: 37.5% in Base, 43.75% under Downside.
    const small = prop({ ...keyedSix, loanBalance: 45_000, oxfordValue: 120_000, ltv: 0.375 });
    expect(ltvOf(small)).toBeCloseTo(0.4375, 10);
    expect(alerts(small)).toEqual(['ltv-governor-b']);
    // 60% in Base escalates past the 65% ceiling under Downside (70%).
    const escalates = prop({ ...keyedSix, loanBalance: 45_000, oxfordValue: 75_000, ltv: 0.6 });
    expect(alerts(escalates)).toEqual(['ltv-b']);
  });

  it('treats a negative balance the same way: keeps a breach, withholds anything else', () => {
    const neg = (ltv: number | null) => prop({ ...keyedSix, loanBalance: -6_000_000, ltv });
    expect(ltvOf(neg(0.7))).toBe(0.7);
    expect(ltvOf(neg(0.3))).toBeNull();
    expect(ltvOf(neg(-0.6))).toBeNull();
  });

  it.each([-12_500, 6, 400_000])('leaves the raw LTV of an affiliate note (%d) as it was: outside the LTV basis', (loanBalance) => {
    const note = prop({ ...keyedSix, loanBalance, lender: 'Oxford Capital', ltv: 0.2, oxfordValue: 1_000_000 });
    const shocked = applyScenario(snap([note]), 'Downside').properties[0]!;
    expect(shocked.ltv).toBe(loanBalance > 0 ? loanBalance / shocked.oxfordValue : 0.2);
  });

  it('withholds the scenario aggregate too', () => {
    expect(portfolioKpis(applyScenario(snap([good, keyedSix]), 'Downside'), 'Downside').ltv.value).toBeNull();
  });
});

describe('per-property LTV is withheld on a disputed balance, in Base too', () => {
  const ltvOf = (o: Partial<Property>) => investmentLtv(prop({ ...keyedSix, ...o }));

  it.each([
    ['formula result over a `6`', { loanBalance: 6, ltv: 6 / 10_000_000 }],
    ['formula result over a negative', { loanBalance: -6_000_000, ltv: -0.6 }],
    ['typed LTV that clears, beside a negative', { loanBalance: -6_000_000, ltv: 0.3 }],
  ])('withholds a %s, and says which cell to check', (_label, o) => {
    expect(ltvOf(o)).toBeNull();
    expect(propertyLtvLabel(prop({ ...keyedSix, ...o }))).toBe('— (check Loan Balance)');
    const rows = runTool('get_property', snap([prop({ ...keyedSix, ...o })]), { query: 'Bravo' }).data as { ltv: string }[];
    expect(rows[0]!.ltv).toBe('— (check Loan Balance)');
  });

  it('keeps an LTV already above the ceiling, so its alert still fires', () => {
    expect(ltvOf({ loanBalance: -6_000_000, ltv: 0.7 })).toBe(0.7);
    const s = snap([prop({ ...keyedSix, loanBalance: -6_000_000, ltv: 0.7 })]);
    expect(evaluateConditions(s, { now: Date.parse('2026-12-12') }).map((c) => c.id)).toContain('ltv-b');
  });

  it('alerts on the ceiling the snapshot carries', () => {
    const s = { ...snap([prop({ ...keyedSix, ltv: 0.38 })]), governors: { ...RATIFIED_GOVERNORS, ltvCeiling: 0.35 } } as unknown as PortfolioSnapshot;
    expect(evaluateConditions(s, { now: Date.parse('2026-12-12') }).map((c) => c.id)).toContain('ltv-governor-b');
  });

  it('leaves a plausible row and an affiliate note as they were', () => {
    expect(ltvOf({ loanBalance: 3_000_000, ltv: 0.3 })).toBe(0.3);
    expect(propertyLtvLabel(prop({ ...keyedSix, loanBalance: -12_500, lender: 'Oxford Capital' }))).toBe('affiliate note');
  });
});

describe('disclosure text names the cell without calling a typed figure blank', () => {
  const blank = prop({
    id: 'c', name: 'Charlie', loanBalance: 0,
    flags: [{ entity: 'c', field: GOVERNOR_INPUT_BLANK_FIELD, issue: 'blank', rawValue: 'loanBalance', severity: 'warn' }],
  });

  it('separates blank rows from implausible ones', () => {
    expect(loanBalanceGapText(ltvIncompleteRows([blank]))).toBe('blank Loan Balance on Charlie');
    expect(loanBalanceGapText(ltvIncompleteRows([keyedSix]))).toBe('implausibly small Loan Balance on Bravo');
    expect(loanBalanceGapText(ltvIncompleteRows([keyedSix, blank]))).toBe(
      'blank Loan Balance on Charlie; implausibly small Loan Balance on Bravo',
    );
    const negative = prop({ ...keyedSix, id: 'n', name: 'November', loanBalance: -6_000_000 });
    expect(loanBalanceGapText(ltvIncompleteRows([negative, keyedSix]))).toBe(
      'implausibly small Loan Balance on Bravo; negative Loan Balance on November',
    );
  });

  it('lists a row that is both flagged blank and implausibly small once, as blank', () => {
    expect(ltvIncompleteRows([{ ...blank, loanBalance: 6 }])).toEqual([{ id: 'c', name: 'Charlie', fields: ['loanBalance'] }]);
  });

  it('carries it to the KPI provenance, the AI tools and the AI sentences', () => {
    const s = snap([good, keyedSix]);
    const k = portfolioKpis(s);
    const want = /implausibly small Loan Balance on Bravo/;
    for (const text of [k.ltv.prov.formula, k.totalDebt.prov.formula, portfolioLtvSentence(k), portfolioDebtLine(k)]) {
      expect(text).toMatch(want);
      expect(text).not.toMatch(/blank/);
    }
    const summary = runTool('get_portfolio_summary', s, {}).data as Record<string, unknown>;
    expect(summary['ltv']).toBe('—');
    expect(summary['ltvIncomplete']).toEqual(['Bravo']);
    expect(summary['totalDebt']).toMatch(/^at least /);
  });
});
