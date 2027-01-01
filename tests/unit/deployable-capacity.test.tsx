import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { PortfolioSnapshot } from '../../src/contracts/index';
import { DEFAULT_TERM_YEARS, debtConstant, deployableCapacity, latestTaxBills, propertyNamed, type CapacityInputs } from '../../src/analytics/deployable-capacity';
import { GOVERNOR_INPUT_BLANK_FIELD } from '../../src/analytics/governor-inputs';
import { UNREADABLE_BALANCE_ISSUE, UNREADABLE_PAYMENT_ISSUE } from '../../src/analytics/debt-basis';
import { LANDLORD_COSTS_NOT_SOURCED_FIELD } from '../../src/analytics/property-basis';
import { refiDebtConstant, REFI_AMORT_YEARS, REFI_UST_SPREAD } from '../../server/warehouse/acq-governor-proxy';
import { REFI_SPREAD, REFI_YEARS } from '../../src/analytics/deployable-capacity';
import { checkCashInvariants } from '../../server/reconcile-runtime';
import { CapacityView } from '../../src/modules/capital/CapacityView';

const TODAY = '2027-01-15';
type Row = Record<string, unknown>;
/** On file, but too small to move a figure: a property with no expenses or tax bill at all is uncertain. */
const TRACE = 1e-6;
const prop = (over: Row = {}): Row => ({ id: '100-alpha-rd', name: '100 Alpha Rd, Sample OH', type: 'Flex', acqDate: '2020-01-01', oxfordOwnPct: 1, oxfordValue: 1_000_000, sf: 1000, expenses: TRACE, noi: 0, debtService: 0, flags: [], ...over });
const cash = (entity: string, currentBalance: number): Row => ({ id: entity.toLowerCase().replace(/\W+/g, '-'), entity, currentBalance, flags: [] });
const loan = (over: Row = {}): Row => ({ id: 'l1', name: 'Loan one', direction: 'borrower', status: null, lender: 'Sample Bank', counterparty: null, absBalance: 0, monthlyPmt: 0, annualInterest: null, annualPrincipal: null, isDemand: false, maturity: '2035-01-01', ltv: null, flags: [], collateralProperty: '100 Alpha Rd, Sample OH', ...over });
const lease = (over: Row = {}): Row => ({ id: 't1', propertyKey: '100 Alpha', propertyId: '100-alpha-rd', tenantName: 'Tenant One LLC', company: 'Tenant One', unit: null, sf: 1000, monthlyRent: 1000, annualRent: 12_000, status: 'Active', leaseStart: '2024-07-01', leaseEnd: '2027-06-30', ...over });
const deal = (over: Row = {}): Row => ({ id: 'd1', name: 'Deal one', shortName: null, stage: 'Closing', estPrice: 1_000_000, targetCloseDate: null, confidential: false, ...over });
const policyRow = (over: Row = {}): Row => ({ id: 'p0', property: '100 Alpha Rd', coverage: 'GL', status: 'Current', expires: '2027-03-01', premium: TRACE, notes: null, ...over });
const snap = (over: Row = {}): PortfolioSnapshot => ({ properties: [prop()], leases: [], loans: [], insurance: [policyRow()], deals: [], cash: { asOf: TODAY, entities: [cash('Oxford', 2_000_000)] }, ...over }) as unknown as PortfolioSnapshot;
const run = (over: Row = {}, inputs: Partial<CapacityInputs> = {}) => deployableCapacity(snap(over), { treasury10: 0.045, annualTax: new Map([['100-alpha-rd', TRACE]]), today: TODAY, ...inputs });
const held = (c: ReturnType<typeof run>, key: string) => c.reserves.find((r) => r.key === key)!;

describe('cash', () => {
  it("counts the firm's account in full, a matched account at Oxford's share, and leaves the rest out", () => {
    const c = run({ properties: [prop({ oxfordOwnPct: 0.5 })], cash: { asOf: TODAY, entities: [cash('Oxford', 100), cash('100 Alpha Road (50%)', 80), cash('Mystery LLC', 70)] } });
    expect(c.cash.map((l) => [l.name, l.share, l.counted])).toEqual([['Oxford', 1, 100], ['100 Alpha Road (50%)', 0.5, 40], ['Mystery LLC', null, 0]]);
    expect([c.sweepable, c.uncountedCash]).toEqual([140, 70]);
  });

  it('counts an overdraft in full, matched or not, and leaves out an account whose share is blank', () => {
    const blank = [{ entity: 'x', field: 'oxfordOwnPctBlank', issue: 'x', severity: 'warn' }];
    const c = run({ properties: [prop({ flags: blank })], cash: { asOf: TODAY, entities: [cash('Oxford', 100), cash('Mystery LLC', -30), cash('100 Alpha', 50)] } });
    expect([c.sweepable, c.uncountedCash]).toEqual([70, 50]);
  });

  it('needs both the street number and the street word, and exactly one property', () => {
    const ps = [prop(), prop({ id: 'b', name: '200-210 Beta St, Sample OH' }), prop({ id: 'sepich-portfolio-columbus-oh-8-props', name: 'Sepich Portfolio, Columbus OH (8 props)' })] as never;
    const id = (name: string) => propertyNamed(name, ps)?.id ?? null;
    expect([id('100 Alpha'), id('205 Beta'), id('Fairground Village Center')]).toEqual(['100-alpha-rd', 'b', 'sepich-portfolio-columbus-oh-8-props']);
    expect([id('101 Alpha'), id('100 Beta'), id('Alpha Holdings'), id('100 Road')]).toEqual([null, null, null, null]);
    expect(propertyNamed('100 Alpha', [prop(), prop({ id: 'twin' })] as never)).toBeNull();
  });

  it('leaves a residence out of everything', () => {
    const home = prop({ id: 'home', name: '900 Home Ln, Sample OH', type: 'Residence', expenses: 9000, debtService: 9000 });
    const at = '900 Home Ln, Sample OH';
    const c = run({
      properties: [prop(), home], cash: { asOf: TODAY, entities: [cash('Oxford', 100), cash('900 Home Ln', -50)] },
      loans: [loan({ collateralProperty: at, absBalance: 5, monthlyPmt: 5 })], leases: [lease({ propertyId: 'home' })],
      insurance: [{ id: 'p', property: at, coverage: 'GL', status: 'Active', expires: '2027-03-01', premium: 1000 }],
    });
    expect([c.sweepable, ...c.reserves.map((r) => Math.round(r.amount))]).toEqual([100, 0, 0, 0, 0]);
  });

  it('never gives a certain answer without the firm account', () => {
    const c = run({ cash: { asOf: TODAY, entities: [cash('100 Alpha', 10)] }, deals: [deal()] });
    expect(c.verdict).toBe('unclear');
  });
});

describe('reserves', () => {
  it('operating: three months of expenses, half the yearly tax and the next premium, at Oxford\'s share', () => {
    const policy = (over: Row): Row => ({ id: 'p', property: '100 Alpha Rd', coverage: 'GL', status: 'Active', expires: '2027-03-01', premium: 1000, ...over });
    const c = run(
      { properties: [prop({ expenses: 12_000, oxfordOwnPct: 0.5 })], insurance: [policy({}), policy({ id: 'c', status: 'Cancelled' }), policy({ id: 'old', expires: '2026-12-31' })] },
      { annualTax: new Map([['100-alpha-rd', 8000]]) },
    );
    // Expenses are already Oxford's share; the tax bill and the premium are for the whole property.
    expect(held(c, 'operating').items.map((i) => i.amount)).toEqual([3000, 2000, 500]);
    expect(c.unclear).toEqual([]);
  });

  it('debt service: six months at the larger of the property row and its loans, and unplaced loans too', () => {
    const c = run({ properties: [prop({ debtService: 6000 })], loans: [loan({ monthlyPmt: 700, absBalance: 200_000 }), loan({ id: 'l2', collateralProperty: null, monthlyPmt: 100, absBalance: 200_000 })] });
    expect(held(c, 'debt-service').items.map((i) => i.amount)).toEqual([4200, 600]);
    expect(run({ properties: [prop({ debtService: 12_000 })], loans: [loan({ monthlyPmt: 700, absBalance: 200_000 })] }).reserves[1]!.amount).toBe(6000);
    expect(held(run(), 'debt-service').amount).toBe(0);
  });

  it('rollover: 35% of six months of rent, $3 a foot and 6% of the first term', () => {
    const c = run({ leases: [lease()] });
    expect(held(c, 'rollover').amount).toBeCloseTo(0.35 * (6000 + 3000 + 12_000 * 3 * 0.06), 6);
    const at = (over: Row) => held(run({ leases: [lease(over)] }), 'rollover').amount;
    expect(at({ leaseEnd: '2028-01-15' })).toBeGreaterThan(0);
    expect(at({ leaseEnd: '2028-01-16' })).toBe(0);
    expect(at({ leaseEnd: '2026-12-31' })).toBeGreaterThan(0); // month to month
    expect(at({ status: 'Vacant' })).toBe(0);
    expect(at({ leaseStart: null })).toBeCloseTo(0.35 * (6000 + 3000 + 12_000 * DEFAULT_TERM_YEARS * 0.06), 6);
    expect(held(run({ properties: [prop({ oxfordOwnPct: 0.5 })], leases: [lease()] }), 'rollover').amount).toBeCloseTo(held(c, 'rollover').amount / 2, 6);
  });

  it('maturity: only what a refinance at the lesser of 65% of value and 1.25x coverage leaves unpaid', () => {
    const due = (noi: number, balance: number, over: Row = {}, inputs = {}) =>
      held(run({ properties: [prop({ noi })], loans: [loan({ absBalance: balance, monthlyPmt: 1000, maturity: '2028-06-01', ...over })] }, inputs), 'maturity').amount;
    expect(due(1_000_000, 700_000)).toBeCloseTo(50_000, 6); // value binds: 650,000
    const byIncome = 40_000 / 1.25 / debtConstant(0.065);
    expect(due(40_000, 700_000)).toBeCloseTo(700_000 - byIncome, 6);
    expect(due(1_000_000, 600_000)).toBe(0); // a surplus never adds cash
    expect(due(1_000_000, 700_000, { maturity: '2029-01-16' })).toBe(0);
    expect(due(1_000_000, 700_000, { maturity: null, isDemand: true })).toBeCloseTo(50_000, 6);
    expect(due(1_000_000, 700_000, { lender: 'Oxford Capital' })).toBe(0); // affiliate
    expect(due(1_000_000, 700_000, { status: 'Paid off' })).toBe(0);
    expect(due(1_000_000, 700_000, {}, { treasury10: null })).toBe(700_000);
    expect(due(1_000_000, 700_000, { collateralProperty: 'Somewhere else' })).toBe(700_000);
  });

  it('a loan that stays in place uses up room for the refinance', () => {
    const c = run({ properties: [prop({ noi: 1_000_000 })], loans: [loan({ absBalance: 400_000, monthlyPmt: 1000, maturity: '2028-01-01' }), loan({ id: 'l2', name: 'Loan two', absBalance: 300_000, monthlyPmt: 1000 })] });
    expect(held(c, 'maturity').amount).toBeCloseTo(50_000, 6);
  });

  it('sizes a refinance on the same terms as the acquisition governor', () => {
    expect([REFI_SPREAD, REFI_YEARS]).toEqual([REFI_UST_SPREAD, REFI_AMORT_YEARS]);
    for (const r of [0, 0.03, 0.065, 0.09]) expect(debtConstant(r)).toBeCloseTo(refiDebtConstant(r), 12);
  });

  it('takes the latest bill per property, and null when the server sends none', () => {
    const bill = (propertyId: string, taxYear: number, annualTaxBilled: number) => ({ propertyId, taxYear, annualTaxBilled });
    expect([...latestTaxBills([bill('x', 2026, 7), bill('y', 2025, 3), bill('x', 2025, 9)])!]).toEqual([['y', 3], ['x', 7]]);
    expect(latestTaxBills(undefined)).toBeNull();
  });

  it('a renewed policy replaces the old one; a missing premium makes the answer unclear', () => {
    const policy = (over: Row): Row => ({ id: 'p', property: '100 Alpha Rd', coverage: 'GL', status: 'Current', expires: '2027-03-01', premium: 1000, ...over });
    const at = (...insurance: Row[]) => run({ deals: [deal({ estPrice: 5 })], insurance });
    const premiums = (c: ReturnType<typeof run>) => held(c, 'operating').items.filter((i) => i.id.startsWith('ins-')).map((i) => i.amount);
    expect(premiums(at(policy({ expires: '2027-01-14' })))).toEqual([1000]);
    expect(premiums(at(policy({ expires: null })))).toEqual([1000]);
    expect(premiums(at(policy({ expires: '2027-01-14' }), policy({ id: 'new', expires: '2027-12-01', premium: 1100 })))).toEqual([1100]);
    expect(premiums(at(policy({ expires: '2027-01-14' }), policy({ id: 'other', coverage: 'Property', expires: '2027-12-01' })))).toEqual([1000, 1000]);
    expect([at(policy({})).verdict, at(policy({ premium: 0 })).verdict, at(policy({ premium: 0, property: '100 Alpha Rd (tenant-insured)' })).verdict]).toEqual(['covered', 'unclear', 'covered']);
    expect(at().verdict).toBe('unclear'); // nothing to size the premium on
    expect(at().gaps).toContain('No insurance policy on file, so no premium is held for: 100 Alpha Rd, Sample OH.');
    expect(at(policy({})).gaps.join()).not.toContain('No insurance policy');
  });

  it('is not certain while a purchase may still be in the cash, and a shortfall without it stands', () => {
    const asOf = '2027-01-05';
    const at = (over: Row, closed: Row | null, estPrice = 5) => run({
      deals: [deal({ estPrice }), ...(closed ? [deal({ id: 'x', name: 'Gone', stage: 'Closed', estPrice: 400_000, location: null, ...closed })] : [])],
      cash: { asOf, entities: [cash('Oxford', 2_000_000)] }, ...over,
    });
    const verdict = (...a: Parameters<typeof at>) => at(...a).verdict;
    // No property on file: only a target date well before the cash date settles it.
    expect(['2027-01-10', asOf, '2026-12-20', null].map((targetCloseDate) => verdict({}, { targetCloseDate }))).toEqual(Array(4).fill('unclear'));
    expect(verdict({}, { targetCloseDate: '2026-01-10' })).toBe('covered');
    expect(verdict({}, { targetCloseDate: '2027-01-10' }, 600_000)).toBe('short');
    expect(at({}, { targetCloseDate: '2027-01-10', confidential: true }).unclear[0]).toBe('Gone (Confidential) is closed, and its price may still be in the cash: closing date 2027-01-10, cash as of 2027-01-05');
    // On the workbook: both dates have to be before the cash date, so a wrong year or a second lot does not settle it.
    const owned = (acqDate: string | null) => ({ properties: [prop({ acqDate })] });
    const named = (targetCloseDate: string | null) => ({ name: '100 Alpha Rd Lot 2', targetCloseDate });
    expect([verdict(owned('2026-12-20'), named('2026-12-15')), verdict(owned('2026-12-20'), named(null))]).toEqual(['covered', 'covered']);
    expect(at(owned('2020-01-01'), named(null)).gaps.join()).toContain('taken as paid');
    expect([['2026-01-08', '2027-01-10'], ['2027-01-08', '2026-12-15'], [asOf, null], [null, null]].map(([a, d]) => verdict(owned(a!), named(d!)))).toEqual(Array(4).fill('unclear'));
    expect(verdict(owned('2020-01-01'), { location: '100 Alpha Rd', targetCloseDate: '2027-01-10' })).toBe('unclear');
    // No closed deal at all.
    expect(['2027-01-06', asOf, null, '2027-01-04'].map((d) => verdict(owned(d), null))).toEqual(['unclear', 'unclear', 'unclear', 'covered']);
  });

  it('does not take a price twice when Notion still shows a bought deal as open', () => {
    const at = (acqDate: string | null, estPrice: number) => run({ properties: [prop({ acqDate })], deals: [deal({ name: '100 Alpha Rd', estPrice })], cash: { asOf: '2027-01-05', entities: [cash('Oxford', 2_000_000)] } });
    expect([at('2026-12-20', 1_000_000).verdict, at('2026-12-20', 5).verdict]).toEqual(['unclear', 'unclear']);
    expect([at('2027-01-08', 1_000_000).verdict, at('2027-01-08', 5).verdict]).toEqual(['short', 'covered']); // after the cash date: taken once
    expect(at('2020-01-01', 1_000_000).verdict).toBe('short'); // a second purchase at an address long owned
    expect([at(null, 1_000_000).verdict, at(null, 5).verdict]).toEqual(['unclear', 'unclear']);
    // Under a project name nothing ties the deal to the property, so only a shortfall its price explains is in doubt.
    const project = (acqDate: string, estPrice: number) => run({ properties: [prop({ acqDate })], deals: [deal({ name: 'Project Sample', estPrice })], cash: { asOf: '2027-01-05', entities: [cash('Oxford', 2_000_000)] } });
    expect([project('2026-12-20', 1_000_000).verdict, project('2026-12-20', 5).verdict, project('2020-01-01', 1_000_000).verdict]).toEqual(['unclear', 'covered', 'short']);
    expect(project('2026-12-20', 1_000_000).gaps.join()).toContain('Project Sample');
  });

  it('is not certain when the latest cash row looks estimated', () => {
    const history = [{ date: '2026-12-15', total: 3, balances: { Oxford: 1, A: 1, B: 1 } }, { date: TODAY, total: 2_015_000, balances: { Oxford: 2_000_000, A: 5000, B: 10_000 } }];
    const flags = checkCashInvariants(snap({ cash: { asOf: TODAY, totalCash: 2_000_000, entities: [cash('Oxford', 2_000_000)], history } }));
    expect(flags.some((f) => f.field === 'cash.history.estimated')).toBe(true);
    const at = (rows: typeof history) => run({ deals: [deal({ estPrice: 5 })], cash: { asOf: TODAY, entities: [cash('Oxford', 2_000_000)], history: rows }, dataQuality: flags.filter((f) => f.field === 'cash.history.estimated') });
    expect([at(history).verdict, at([...history, { ...history[1]!, date: '2027-01-16' }]).verdict]).toEqual(['unclear', 'covered']);
  });

  it('is not certain once the cash sheet is more than 45 days old, or its date is in doubt', () => {
    const at = (asOf: string, estPrice: number, dataQuality: Row[] = []) => run({ deals: [deal({ estPrice })], cash: { asOf, entities: [cash('Oxford', 2_000_000)] }, dataQuality }).verdict;
    expect([at('2026-12-01', 5), at('2026-12-01', 9_000_000)]).toEqual(['covered', 'short']); // 45 days
    expect([at('2026-11-30', 5), at('2026-11-30', 9_000_000), at('', 5), at('2027-01-16', 5), at('2028-01-10', 9_000_000)]).toEqual(Array(5).fill('unclear'));
    expect(at(TODAY, 5, [{ entity: 'cash', field: 'asOf', issue: 'x', severity: 'warn' }])).toBe('unclear');
  });

  it('allows for tenants the rent roll does not show', () => {
    const p = { properties: [prop({ acqDate: '2020-01-01', tenantCount: 2, occPct: 1, sf: 50_000 })] };
    const at = (estPrice: number, leases: Row[], props = p) => run({ ...props, leases, deals: [deal({ estPrice })] });
    const one = lease({ leaseEnd: '2035-01-01' });
    expect([at(499_000, [one]).verdict, at(5, [one]).verdict]).toEqual(['unclear', 'covered']);
    expect(at(5, [one]).gaps.some((g) => g.startsWith('The rent roll shows fewer leases'))).toBe(true);
    expect(at(5, []).verdict).toBe('unclear'); // no rent anywhere to size it with
    // The count can be made up by a second suite or an ended lease, and the area by a roll that is larger than the property says.
    const big = lease({ leaseEnd: '2035-01-01', sf: 25_000 });
    expect([at(499_000, [big, { ...big, id: 't2', unit: 'B' }]).verdict, at(499_000, [one, { ...one, id: 't2', unit: 'B' }]).verdict, at(480_000, [big, lease({ status: 'Expired', leaseEnd: '2023-01-01' })]).verdict]).toEqual(['covered', 'unclear', 'unclear']);
    expect(at(499_000, [{ ...big, sf: 60_000 }]).verdict).toBe('unclear');
    expect(at(499_000, [big, { ...big, id: 't2', leaseStart: '2035-01-02', leaseEnd: '2040-01-01' }]).verdict).toBe('unclear'); // the same suite, renewed
    // A small difference in area only matters when that little is left. No count and no occupancy, but income, is not vacant.
    const near = [big, { ...big, id: 't2', unit: 'B', sf: 24_000 }];
    expect([at(499_999, near).verdict, at(400_000, near).verdict, at(400_000, near).gaps.some((g) => g.startsWith('The rent roll shows'))]).toEqual(['unclear', 'covered', false]);
    const blank = (grossIncome: number) => at(499_000, [], { properties: [prop({ tenantCount: 0, occPct: 0, grossIncome })] } as never).verdict;
    expect([blank(600_000), blank(0)]).toEqual(['unclear', 'covered']);
  });

  it('allows for the higher of two rents that do not match', () => {
    const at = (over: Row, estPrice = 480_000) => run({ leases: [lease({ sf: 1000, ...over })], deals: [deal({ estPrice })] });
    expect([at({ monthlyRent: 1000, annualRent: 12_000 }).verdict, at({ monthlyRent: 1000, annualRent: 120_000 }).verdict]).toEqual(['covered', 'unclear']);
    expect(at({ monthlyRent: 1000, annualRent: 6000 }).verdict).toBe('covered'); // abated
    expect(at({ status: 'Expired', leaseEnd: '2026-12-31', monthlyRent: 10_000, annualRent: 20_000 }).verdict).toBe('unclear'); // abated, then ended
  });

  it('is not certain while the rent-roll columns are misread or a property is listed twice', () => {
    const at = (estPrice: number, over: Row) => run({ deals: [deal({ estPrice })], ...over }).verdict;
    for (const field of ['rentRollLayout', 'annualRentHeader']) {
      const over = { dataQuality: [{ entity: 'rent-roll', field, issue: 'x', severity: 'warn' }] };
      expect([at(5, over), at(9_000_000, over)]).toEqual(['unclear', 'unclear']);
    }
    const twice = { properties: [prop(), prop({ id: '100-alpha-rd-2', name: '100 Alpha Rd., Sample OH' })] };
    expect([at(5, twice), at(9_000_000, twice)]).toEqual(['unclear', 'unclear']);
  });

  it('a blank coverage never counts as a replacement, and what it holds is not certain', () => {
    const at = (estPrice: number, first: string | null, second: string | null) => run({
      deals: [deal({ estPrice })], insurance: [policyRow({ coverage: first, expires: '2027-01-10', premium: 60_000 }), policyRow({ id: 'p1', coverage: second, expires: '2027-12-01', premium: 9000 })],
    });
    expect([at(470_000, 'Property', 'GL').verdict, at(470_000, null, null).verdict, at(470_000, 'GL', 'GL').verdict]).toEqual(['short', 'unclear', 'covered']);
    expect([at(460_000, 'GL', null).verdict, at(460_000, null, 'GL').verdict]).toEqual(['unclear', 'unclear']);
  });

  it('missing expenses or tax bills matter only when they could use up what is left', () => {
    const at = (estPrice: number, over: Row = {}, annualTax = new Map([['100-alpha-rd', TRACE], ['b', TRACE]])) =>
      run({ deals: [deal({ estPrice })], properties: [prop({ expenses: 40_000 }), prop({ id: 'b', name: '200 Beta St, Sample OH', expenses: 0, ...over })] }, { annualTax });
    // 500,000 less 10,000 held; the other property could need up to the same 10,000 at the same rate per SF.
    expect([at(480_000).verdict, at(480_001).verdict, at(480_001).deals[0]!.closes]).toEqual(['covered', 'unclear', 'unclear']);
    expect(at(480_000).gaps.some((g) => g.includes('200 Beta St'))).toBe(true);
    expect(at(5, { sf: 0 }).verdict).toBe('unclear');
    expect(run({ deals: [deal({ estPrice: 5 })], properties: [prop({ expenses: 0 })] }).verdict).toBe('unclear');
    const bill = new Map([['100-alpha-rd', 20_000]]); // half is 10,000
    expect([at(460_000, {}, bill).verdict, at(460_001, {}, bill).verdict]).toEqual(['covered', 'unclear']);
  });

  it('holds an undated lease as if it ends now, and says when a rent is missing', () => {
    expect(held(run({ leases: [lease({ leaseEnd: null })] }), 'rollover').amount).toBeCloseTo(0.35 * (6000 + 3000 + 12_000 * DEFAULT_TERM_YEARS * 0.06), 6);
    const c = run({ deals: [deal({ estPrice: 5 })], leases: [lease({ monthlyRent: 0, annualRent: 0 })] });
    expect([held(c, 'rollover').amount, c.verdict]).toEqual([0.35 * 3000, 'unclear']);
    expect(run({ deals: [deal({ estPrice: 5 })], leases: [lease({ monthlyRent: 0, annualRent: 0, leaseEnd: '2030-01-01' })] }).verdict).toBe('covered');
  });
});

describe('deals and the answer', () => {
  const DEALS = [deal({ id: 'c', stage: 'Candidate', estPrice: 50_000 }), deal({ id: 'loi', stage: 'LOI/PSA', estPrice: 200_000 }), deal({ id: 'dead', stage: 'Dead' }), deal({ id: 'cl', stage: 'Closing', estPrice: 100_000 })];

  it('counts committed deals in full, weights an LOI at half, and tests a candidate on its own', () => {
    const c = run({ deals: DEALS }); // 2.0M less the 1.5M floor
    expect(c.beforeDeals).toBe(500_000);
    expect(c.deals.map((d) => [d.id, d.leftAfter])).toEqual([['cl', 400_000], ['loi', 200_000], ['c', 150_000]]);
    expect([c.deployableHard, c.deployableWeighted, c.verdict]).toEqual([200_000, 300_000, 'covered']);
  });

  it('exactly zero left still closes', () => {
    expect(run({ deals: [deal({ estPrice: 500_000 })] })).toMatchObject({ deployableHard: 0, verdict: 'covered' });
  });

  it('says short only when the cash left out could not close the gap', () => {
    const over = (extra: number) => run({ deals: [deal({ estPrice: 600_000 })], cash: { asOf: TODAY, entities: [cash('Oxford', 2_000_000), cash('Mystery LLC', extra)] } }).verdict;
    expect([over(99_999), over(100_000)]).toEqual(['short', 'unclear']);
  });

  it('a committed deal with no price makes the answer unclear; a candidate without one does not', () => {
    const c = run({ deals: [deal({ estPrice: null }), deal({ id: 'd2', stage: 'LOI/PSA', estPrice: 5 })] });
    expect([c.verdict, c.deals.map((d) => d.leftAfter)]).toEqual(['unclear', [null, null]]);
    expect(run({ deals: [deal({ estPrice: 5 }), deal({ id: 'c', stage: 'Candidate', estPrice: null })] }).verdict).toBe('covered');
  });

  it('a missing payment, balance, maturity or value makes the answer unclear', () => {
    const verdict = (l: Row, p: Row = {}) => run({ deals: [deal({ estPrice: 5 })], properties: [prop(p)], loans: [loan({ absBalance: 200_000, monthlyPmt: 100, ...l })] }).verdict;
    expect([verdict({}), verdict({ monthlyPmt: null }), verdict({ absBalance: 0 }), verdict({ maturity: null }), verdict({ maturity: '2027-06-01' }, { oxfordValue: 0 })]).toEqual(['covered', 'unclear', 'unclear', 'unclear', 'unclear']);
  });

  const COVERED = { deals: [deal({ estPrice: 5 })] };

  it('debt on the property row that the Loan Index lacks makes the answer unclear', () => {
    const verdict = (p: Row, loans: Row[] = []) => run({ ...COVERED, properties: [prop({ lender: 'Sample Bank', ...p })], loans }).verdict;
    const blank = [{ entity: 'x', field: 'governorInputBlank', issue: 'x', severity: 'warn', rawValue: 'loanBalance' }];
    expect([verdict({}), verdict({ loanBalance: 90_000 }), verdict({ debtService: 600 }), verdict({ flags: blank })]).toEqual(['covered', 'unclear', 'unclear', 'unclear']);
    const listed = (absBalance: number) => verdict({ loanBalance: 100_000 }, [loan({ absBalance, monthlyPmt: 100 })]);
    expect([listed(100_000), listed(96_000), listed(90_000)]).toEqual(['covered', 'covered', 'unclear']);
    expect(verdict({ lender: 'Oxford Capital', loanBalance: 90_000, debtService: 600 })).toBe('covered');
  });

  it('an unreadable payment is not trusted, even beside a blank property debt service', () => {
    const flags = [{ entity: 'loans', field: 'monthlyPmt', issue: UNREADABLE_PAYMENT_ISSUE, severity: 'warn' }];
    const at = (over: Row) => run({ ...COVERED, loans: [loan({ absBalance: 90_000, monthlyPmt: 38, ...over })] }).verdict;
    expect([at({}), at({ flags })]).toEqual(['covered', 'unclear']);
  });

  it('a loan that may be counted twice never gives a certain shortfall', () => {
    const c = run({ deals: [deal({ estPrice: 420_000 })], properties: [prop({ lender: 'Sample Bank', loanBalance: 600_000, debtService: 120_000 })], loans: [loan({ absBalance: 600_000, monthlyPmt: 10_000, collateralProperty: null })] });
    expect([c.deployableHard < 0, c.verdict]).toEqual([true, 'unclear']);
  });

  it('says so when a refinance is sized on an NOI without the landlord costs', () => {
    const at = (flags: Row[]) => run({ ...COVERED, properties: [prop({ noi: 70_000, flags })], loans: [loan({ absBalance: 600_000, monthlyPmt: 1000, maturity: '2027-06-01' })] }).verdict;
    expect([at([]), at([{ entity: 'x', field: LANDLORD_COSTS_NOT_SOURCED_FIELD, issue: 'x', severity: 'warn' }])]).toEqual(['covered', 'unclear']);
  });

  it('a blank payment is not hidden by another loan on the same property', () => {
    const two = (over: Row, p: Row = {}) => run({ ...COVERED, properties: [prop(p)], loans: [loan({ absBalance: 90_000, monthlyPmt: 100 }), loan({ id: 'l2', name: 'Loan two', absBalance: 90_000, ...over })] });
    expect([two({ monthlyPmt: 100 }).verdict, two({ monthlyPmt: null }).verdict, two({ monthlyPmt: null }, { debtService: 9000 }).verdict]).toEqual(['covered', 'unclear', 'unclear']);
    expect(two({ monthlyPmt: null }).unclear).toEqual(['The payment on Loan two is blank or unreadable']);
  });

  it('holds the payments on an affiliate note, but not its balance', () => {
    const c = run({ ...COVERED, loans: [loan({ lender: 'Oxford Capital', absBalance: 700_000, monthlyPmt: 100, maturity: '2027-06-01' })] });
    expect(c.reserves.map((r) => Math.round(r.amount))).toEqual([0, 600, 0, 0]);
    expect(c.verdict).toBe('covered');
  });

  it('is never certain while deals, stages or tax bills could not be read', () => {
    const flag = (field: string, severity: string) => ({ dataQuality: [{ entity: 'deals', field, issue: 'x', severity }] });
    for (const over of [flag('pipeline', 'error'), flag('stage', 'warn'), flag('redacted', 'info'), { meta: { fallback: true } }]) {
      const c = run({ ...COVERED, ...over });
      expect([c.verdict, c.deals[0]!.closes]).toEqual(['unclear', 'unclear']);
      expect(run(over).verdict).toBe('unclear'); // not "nothing committed"
    }
    expect(run(COVERED, { annualTax: null }).verdict).toBe('unclear');
  });

  it('a due loan with no property, or no Treasury rate, is not a certain shortfall', () => {
    const loans = [loan({ absBalance: 1_000_000, monthlyPmt: 1000, maturity: '2028-01-01', collateralProperty: null })];
    const c = run({ ...COVERED, loans });
    expect([c.deployableHard < 0, c.verdict, c.deals[0]!.closes]).toEqual([true, 'unclear', 'unclear']);
  });

  it('counts neither of two "Oxford" accounts, and does not trust one that shows $0', () => {
    const at = (entities: Row[]) => run({ ...COVERED, cash: { asOf: TODAY, entities } });
    const two = at([cash('Oxford', 2_000_000), { ...cash('Oxford', 2_000_000), id: 'oxford-2' }]);
    expect([two.sweepable, two.uncountedCash, two.verdict]).toEqual([0, 4_000_000, 'unclear']);
    expect(at([cash('Oxford', 0)]).verdict).toBe('unclear');
  });

  it('an exact tie closes whatever order the loans are in', () => {
    const balances = [301973.39, 229782.19, 338030.74, 101692.5];
    const at = (bs: number[]) => run({
      properties: [prop({ noi: 1_000_000 })], cash: { asOf: TODAY, entities: [cash('Oxford', 4_000_000)] }, deals: [deal({ estPrice: 2_154_521.18 })],
      loans: bs.map((absBalance, i) => loan({ id: `l${i}`, name: `Loan ${absBalance}`, absBalance, monthlyPmt: 1000, maturity: '2027-05-01' })),
    });
    for (const bs of [balances, [...balances].reverse()]) expect(at(bs)).toMatchObject({ deployableHard: 0, verdict: 'covered' });
  });

  it('gives each deal the same test as the verdict; a missing price only clouds what follows it', () => {
    const c = run({ deals: [deal({ id: 'a', estPrice: 5 }), deal({ id: 'b', stage: 'LOI/PSA', estPrice: null }), deal({ id: 'c', stage: 'Candidate', estPrice: 5 })] });
    expect(c.deals.map((d) => d.closes)).toEqual(['yes', 'unclear', 'unclear']);
    expect(run({ deals: [deal({ estPrice: 600_000 })] }).deals[0]!.closes).toBe('short');
  });

  it('has no answer to give when nothing is committed', () => {
    expect(run({ deals: [DEALS[0]!] }).verdict).toBe('no-deals');
  });

  it('does not depend on row order', () => {
    const over = { deals: DEALS, properties: [prop(), prop({ id: 'b', name: '200 Beta St, Sample OH', expenses: 10 })], leases: [lease(), lease({ id: 't2' })], loans: [loan({ monthlyPmt: 5, absBalance: 90_000 }), loan({ id: 'l2', monthlyPmt: 5, absBalance: 90_000, maturity: '2027-02-01' })] };
    const flipped = Object.fromEntries(Object.entries(over).map(([k, v]) => [k, [...v].reverse()]));
    expect(run(flipped)).toEqual(run(over));
  });
});

describe('the Capacity view', () => {
  afterEach(cleanup);

  it('shows the answer, what is held back, and which cash was left out', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const yesterday = new Date(Date.now() - 86_400_000).toLocaleDateString('en-CA'); // the page uses the real date
    qc.setQueryData(['snapshot'], { snapshot: snap({ deals: [deal({ estPrice: 600_000, confidential: true })], cash: { asOf: yesterday, entities: [cash('Oxford', 2_000_000), cash('Mystery LLC', 5)] } }), quality: {} });
    qc.setQueryData(['macro'], { asOf: TODAY, source: 'seed', indicators: [{ id: 'DGS10', label: '', value: 4.5, unit: '%', change: null }], tenYearHistory: [] });
    qc.setQueryData(['warehouse', 'tax', 'analysis'], { assessments: [], latestBills: [{ propertyId: '100-alpha-rd', taxYear: 2026, annualTaxBilled: TRACE }] });
    render(<MemoryRouter><QueryClientProvider client={qc}><CapacityView /></QueryClientProvider></MemoryRouter>);
    expect(await screen.findByText('Cannot close all')).toBeTruthy();
    expect(screen.getByText('The one committed deal would take cash $100,000 below the reserves and the floor.')).toBeTruthy();
    expect(screen.getByText('Not counted')).toBeTruthy();
    expect(screen.getByLabelText('Confidential')).toBeTruthy();
    expect(screen.getByText(/Refinances are sized at 6\.50%: the 10-year Treasury \(a stored figure/)).toBeTruthy();
  });

  it('asks for what to settle only while the answer is open', async () => {
    const yesterday = new Date(Date.now() - 86_400_000).toLocaleDateString('en-CA');
    for (const [estPrice, badge, heading] of [[1, 'Not certain', 'To settle:'], [9_000_000, 'Cannot close all', 'Also to fix:']] as const) {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
      qc.setQueryData(['snapshot'], { snapshot: snap({ deals: [deal({ estPrice })], cash: { asOf: yesterday, entities: [cash('Oxford', 2_000_000)] }, dataQuality: [{ entity: 'rent-roll-row-7', field: 'rowSkipped', issue: 'x', severity: 'warn' }] }), quality: {} });
      qc.setQueryData(['macro'], { asOf: TODAY, source: 'seed', indicators: [{ id: 'DGS10', label: '', value: 4.5, unit: '%', change: null }], tenYearHistory: [] });
      qc.setQueryData(['warehouse', 'tax', 'analysis'], { assessments: [], latestBills: [{ propertyId: '100-alpha-rd', taxYear: 2026, annualTaxBilled: TRACE }] });
      render(<MemoryRouter><QueryClientProvider client={qc}><CapacityView /></QueryClientProvider></MemoryRouter>);
      expect((await screen.findAllByText(badge)).length).toBeGreaterThan(0);
      expect(screen.getByText(heading)).toBeTruthy();
      cleanup();
    }
  });
});

describe('rows the workbook reader leaves out', () => {
  it('makes the answer unclear when an occupied rent-roll row has no rent', () => {
    const at = (entity: string) => run({ deals: [deal({ estPrice: 5 })], dataQuality: [{ entity, field: 'annualRent', issue: 'x', severity: 'warn' }] }).verdict;
    expect([at('rent-roll-row-7'), at('rent-roll')]).toEqual(['unclear', 'covered']);
  });

  it('names the sheets, and takes a failed workbook check or a doubtful deal as not certain either way', () => {
    const at = (estPrice: number, ...dataQuality: Row[]) => run({ deals: [deal({ estPrice })], dataQuality });
    const f = (entity: string, field: string, severity = 'error'): Row => ({ entity, field, issue: 'x', severity });
    const c = at(5, f('cash-row-4', 'rowSkipped', 'warn'), f('loan-row-9', 'rowSkipped', 'warn'), f('loan-row-10', 'rowSkipped', 'warn'));
    expect(c.unclear).toEqual(['Rows left out because a cell is blank or unreadable: 2 in the Loan Index, 1 in the cash sheet']);
    for (const flag of [f('reconciliation', 'leases.annualRent'), f('deals', 'deals.name'), f('deals', 'notionDealId'), f('deals', 'pipeline'), f('cash-row-4', 'rowSkipped', 'warn')]) {
      expect([at(5, flag).verdict, at(9_000_000, flag).verdict]).toEqual(['unclear', 'unclear']);
    }
    expect([at(5, f('deals', 'name', 'warn')).verdict, at(9_000_000, f('deals', 'name', 'warn')).verdict]).toEqual(['unclear', 'short']);
    expect([at(5, f('reconciliation', 'leases.annualRent', 'warn')).verdict, at(5, f('deals', 'notionDealId', 'warn')).verdict]).toEqual(['covered', 'covered']);
  });

  it('a lease or policy left out never frees more than is held for leases or policies', () => {
    const at = (sheet: string, estPrice: number) => run({
      deals: [deal({ estPrice })], leases: [lease()], insurance: [policyRow({ premium: 20_000 })],
      dataQuality: [{ entity: `${sheet}-row-7`, field: 'rowSkipped', issue: 'x', severity: 'warn' }],
    });
    const base = at('rent-roll', 1);
    const free = base.beforeDeals; // what the deals may cost before cash runs short
    const leases = Math.ceil(held(base, 'rollover').amount);
    const verdicts = (sheet: string, limit: number) => [free - 1, free + limit - 2, free + limit + 2].map((price) => at(sheet, price).verdict);
    expect(leases).toBeGreaterThan(1000);
    expect(verdicts('rent-roll', leases)).toEqual(['unclear', 'unclear', 'short']);
    expect(verdicts('insurance', 20_000)).toEqual(['unclear', 'unclear', 'short']);
    for (const sheet of ['property', 'loan', 'cash']) expect(at(sheet, free + 9_000_000).verdict).toBe('unclear');
    const both = run({ deals: [deal({ estPrice: 9_000_000 })], dataQuality: ['rent-roll-row-7', 'cash-row-4'].map((entity) => ({ entity, field: 'rowSkipped', issue: 'x', severity: 'warn' })) });
    expect(both.verdict).toBe('unclear');
  });

  it('never says short because of a loan detail that, once fixed, would close the gap', () => {
    const at = (estPrice: number, loans: Row[], p: Row = {}) => run({ deals: [deal({ estPrice })], properties: [prop(p)], loans });
    // A payment typed ten times too high makes the balance look wrong and is held for six months.
    const typed = (monthlyPmt: number, price = 400_000) => at(price, [loan({ absBalance: 1_000_000, monthlyPmt })]).verdict;
    expect([typed(60_000), typed(6000), typed(60_000, 9_000_000)]).toEqual(['unclear', 'covered', 'short']);
    // The loan is paid off and the property row still shows its payments.
    const stale = (debtService: number, price = 400_000) => at(price, [], { debtService, lender: 'Sample Bank' }).verdict;
    expect([stale(400_000), stale(0), stale(400_000, 9_000_000)]).toEqual(['unclear', 'covered', 'short']);
    // A second loan with no maturity: if it is due too, its payment no longer cuts the refinance of the first.
    const two = (maturity: string | null, price: number) => at(price, [
      loan({ absBalance: 1_000_000, monthlyPmt: 7000, maturity: '2027-12-01' }), loan({ id: 'l2', name: 'Loan two', absBalance: 200_000, monthlyPmt: 6000, maturity }),
    ], { noi: 150_000, oxfordValue: 5_000_000 });
    const price = two('2027-12-01', 1).beforeDeals;
    expect(two(null, 1).beforeDeals).toBeLessThan(price - 1000);
    expect([two(null, price).verdict, two('2027-12-01', price).verdict, two(null, 9_000_000).verdict]).toEqual(['unclear', 'covered', 'short']);
  });

  it('bounds ended leases the rent roll leaves out by area', () => {
    const at = (rawValue: string, leases: Row[]) => run({ deals: [deal({ estPrice: 5 })], leases, dataQuality: [{ entity: 'rent-roll', field: 'endedNoRent', issue: 'x', rawValue, severity: 'info' }] });
    const onRoll = [lease({ leaseEnd: '2035-01-01' })]; // $12/SF
    expect([at('1000', onRoll).verdict, at('100000', onRoll).verdict, at('1000', []).verdict]).toEqual(['covered', 'unclear', 'unclear']);
    expect(at('1000', onRoll).gaps.some((g) => g.includes('1,000 SF'))).toBe(true);
  });

  it('gives the same answer in any row order, even on half a cent', () => {
    const ins = [27225.25, 1370.47, 15022.19, 29563.21, 25495.45, 14562.86].map((premium, i) => policyRow({ id: `p${i}`, coverage: `C${i}`, expires: null, premium }));
    const at = (order: number[]) => run({ properties: [prop({ oxfordOwnPct: 0.5, expenses: 12 })], insurance: order.map((i) => ins[i]!), deals: [deal({ estPrice: 1000 })], cash: { asOf: TODAY, entities: [cash('Oxford', 1_501_004)] } }, { annualTax: new Map([['100-alpha-rd', 4]]) }).verdict;
    expect(at([0, 2, 1, 4, 3, 5])).toBe(at([1, 0, 5, 2, 4, 3]));
    const pmts = [7229.15, 15065.27, 15743.46, 3765.01].map((monthlyPmt, i) => loan({ id: `l${i}`, monthlyPmt, absBalance: 900_000 }));
    const by = (loans: Row[]) => run({ properties: [prop({ expenses: 12_000.02 })], loans, deals: [deal()], cash: { asOf: TODAY, entities: [cash('Oxford', 2_753_817.34)] } });
    expect(by(pmts).deployableHard).toBe(by([...pmts].reverse()).deployableHard);
  });
});

describe('two sheets that disagree', () => {
  const due = { id: 'due', name: 'Due loan', maturity: '2027-06-01' };
  const big = { oxfordValue: 10_000_000, noi: 425_000 };

  it('a loan that matches no property may lean on another one being refinanced', () => {
    const at = (estPrice: number, collateralProperty: string | null) => run({
      deals: [deal({ estPrice })], properties: [prop({ noi: 150_000, loanBalance: 600_000, debtService: 36_000 })],
      loans: [loan({ ...due, absBalance: 600_000, monthlyPmt: 3000 }), loan({ id: 'b', name: 'Loan B', absBalance: 500_000, monthlyPmt: 2500, collateralProperty })],
    });
    expect([at(100_000, '100 Alpha Rd, Sample OH').verdict, at(100_000, null).verdict]).toEqual(['short', 'unclear']);
    expect(at(100_000, null).gaps.some((g) => g.includes('Loan B'))).toBe(true);
  });

  it('payments the property row shows beyond its loans may cut a refinance', () => {
    const at = (debtService: number) => run({
      deals: [deal({ estPrice: 5 })], cash: { asOf: TODAY, entities: [cash('Oxford', 3_000_000)] },
      properties: [prop({ ...big, noi: 329_000, loanBalance: 3_500_000, debtService })],
      loans: [loan({ ...due, absBalance: 2_500_000, monthlyPmt: 10_000 }), loan({ id: 'b', absBalance: 1_000_000, monthlyPmt: 5000 })],
    });
    expect([at(180_000).verdict, at(300_000).verdict]).toEqual(['covered', 'unclear']);
  });

  it('a balance a little above the Loan Index counts when the loan is due', () => {
    const at = (loanBalance: number) => run({
      deals: [deal({ estPrice: 400_000 })], cash: { asOf: TODAY, entities: [cash('Oxford', 3_000_000)] },
      properties: [prop({ ...big, loanBalance, debtService: 360_000 })], loans: [loan({ ...due, absBalance: 5_000_000, monthlyPmt: 30_000 })],
    });
    expect([at(5_000_000).verdict, at(5_240_000).verdict]).toEqual(['covered', 'unclear']);
  });

  it('a 0% share, or the same portfolio listed twice, does not switch a check off', () => {
    const c = run({ deals: [deal({ estPrice: 5 })], properties: [prop({ oxfordOwnPct: 0 }), prop({ id: 'b', name: '200 Beta St, Sample OH', sf: 1_000_000 })] }, { annualTax: new Map([['100-alpha-rd', 5000]]) });
    expect(c.verdict).toBe('unclear');
    const twice = [prop({ id: 'sepich-portfolio-columbus-oh-8-props' }), prop({ id: 'fvc-fairground-village-center-sepich-portfolio-8-props' })] as never;
    expect(propertyNamed('Fairground Village', twice)).toBeNull();
  });

  it('an ended lease with $0 rent is listed, and its last rent bounds what it could need', () => {
    const at = (estPrice: number) => run({ deals: [deal({ estPrice })], leases: [lease({ status: 'Expired', leaseEnd: '2026-12-31', annualRent: 0 })] });
    const room = 500_000 - 0.35 * 3000;
    const limit = 0.35 * 1000 * (6 + 12 * 5 * 0.06);
    expect([at(room - limit - 1).verdict, at(room - limit + 1).verdict]).toEqual(['covered', 'unclear']);
    expect(at(5).gaps.join()).toContain('Tenant One');
  });
});

// Blanks every field the engine reads, one at a time, in the form the readers store a blank. With $1 to spare, or $1
// short, any blank that moves the figure would flip the answer, so none may turn one certain answer into the other.
describe('a blank field never turns one certain answer into the other', () => {
  const flag = (field: string, issue = 'x', rawValue?: string) => ({ entity: 'x', field, issue, severity: 'warn', rawValue });
  const govBlank = (field: string): Row => ({ [field]: 0, flags: [flag(GOVERNOR_INPUT_BLANK_FIELD, 'x', field)] });
  const B = '200 Beta St, Sample OH';
  const base = (price: number): Record<string, Row[]> => ({
    properties: [
      prop({ acqDate: '2020-01-01', tenantCount: 1, occPct: 0.5, oxfordOwnPct: 0.8, sf: 10_000, expenses: 40_000, noi: 400_000, oxfordValue: 5_000_000, lender: 'Sample Bank', loanBalance: 3_500_000, debtService: 264_000 }),
      prop({ id: 'b', name: B, acqDate: '2020-01-01', tenantCount: 1, occPct: 0.4, oxfordOwnPct: 0.8, sf: 10_000, expenses: 40_000, noi: 400_000, oxfordValue: 5_000_000, lender: 'Sample Bank', loanBalance: 500_000, debtService: 36_000 }),
    ],
    cash: [cash('Oxford', 8_000_000), cash('100 Alpha', 50_000), cash('200 Beta', -50_000)],
    loans: [
      loan({ id: 'due', name: 'Due', absBalance: 3_000_000, monthlyPmt: 18_000, maturity: '2027-06-01' }),
      loan({ id: 'stays', name: 'Stays', absBalance: 500_000, monthlyPmt: 3000 }),
      loan({ id: 'aff', name: 'Note', lender: 'Oxford Capital', absBalance: 200_000, monthlyPmt: 1000 }),
      loan({ id: 'b', name: 'Beta loan', absBalance: 500_000, monthlyPmt: 3000, collateralProperty: B }),
    ],
    leases: [
      lease({ sf: 4000, leaseStart: '2017-07-01' }), lease({ id: 't2', company: 'Tenant Two', propertyId: 'b', sf: 4000, leaseStart: '2017-07-01' }),
      lease({ id: 't3', company: 'Tenant Three', leaseEnd: '2032-06-30', leaseStart: '2022-07-01' }),
    ],
    insurance: [policyRow({ premium: 9000 }), policyRow({ id: 'p1', property: B, premium: 9000 })],
    deals: [deal({ estPrice: price }), deal({ id: 'd2', stage: 'Due Diligence', estPrice: 1000, targetCloseDate: '2027-03-01' }), deal({ id: 'd3', stage: 'LOI/PSA', estPrice: 1000 }), deal({ id: 'd4', stage: 'Candidate', estPrice: 1000 }), deal({ id: 'd5', name: 'Bought', location: '100 Alpha Rd', stage: 'Closed', estPrice: 1000 })],
  });
  /** What each reader stores for a blank cell. Identity fields a row cannot exist without are listed in `NEVER_BLANK`. */
  const BLANK: Record<string, Record<string, Row>> = {
    properties: {
      oxfordOwnPct: { oxfordOwnPct: 0.5, flags: [flag('oxfordOwnPctBlank')] }, sf: { sf: 0 }, expenses: { expenses: 0 }, oxfordValue: { oxfordValue: 0 }, lender: { lender: null },
      acqDate: { acqDate: null }, tenantCount: { tenantCount: 0 }, occPct: { occPct: 0 },
      noi: govBlank('noi'), debtService: govBlank('debtService'), loanBalance: govBlank('loanBalance'),
    },
    cash: { currentBalance: { currentBalance: 0, flags: [flag('currentBalance', UNREADABLE_BALANCE_ISSUE)] } },
    loans: {
      absBalance: { absBalance: 0, flags: [flag('currentBalance', UNREADABLE_BALANCE_ISSUE)] }, monthlyPmt: { monthlyPmt: null }, annualInterest: { annualInterest: null }, annualPrincipal: { annualPrincipal: null },
      maturity: { maturity: null }, isDemand: { isDemand: false }, status: { status: null }, lender: { lender: null }, counterparty: { counterparty: null }, ltv: { ltv: null }, collateralProperty: { collateralProperty: null },
    },
    leases: {
      sf: { sf: 0 }, monthlyRent: { monthlyRent: 0 }, annualRent: { annualRent: 12_000 }, status: { status: 'Unknown' }, leaseStart: { leaseStart: null }, leaseEnd: { leaseEnd: null },
      propertyId: { propertyId: null }, company: { company: null }, unit: { unit: null }, propertyKey: { propertyKey: '' },
    },
    insurance: { property: { property: '—' }, coverage: { coverage: null }, status: { status: 'Unknown' }, expires: { expires: null }, premium: { premium: 0 }, notes: { notes: null } },
    deals: { estPrice: { estPrice: null }, targetCloseDate: { targetCloseDate: null }, shortName: { shortName: null }, location: { location: null }, stage: { stage: 'Candidate' } },
  };
  const NEVER_BLANK = new Set(['id', 'name', 'type', 'flags', 'entity', 'direction', 'tenantName', 'confidential']);

  const answer = (t: Record<string, Row[]>, dataQuality: Row[] = []) => run(
    { ...t, cash: { asOf: TODAY, entities: t.cash }, dataQuality }, { annualTax: new Map([['100-alpha-rd', 20_000], ['b', 20_000]]) },
  );
  const room = answer(base(0.01)).deployableHard + 0.01;
  const [spare, tight] = [room - 1, room + 1];
  const SWAPS = Object.entries(BLANK).flatMap(([table, fields]) => Object.entries(fields).flatMap(([field, blank]) => base(1)[table]!.map((_, i) => ({ table, field, i, blank }))));

  it('starts from two certain answers', () => {
    expect([answer(base(spare)).verdict, answer(base(tight)).verdict]).toEqual(['covered', 'short']);
    expect(answer(base(spare)).unclear).toEqual([]);
  });

  it.each(SWAPS)('$table $field, row $i', ({ table, field, i, blank }) => {
    const at = (price: number) => {
      const t = base(price);
      t[table] = t[table]!.map((r, k) => (k === i ? { ...r, ...blank } : r));
      return answer(t, field === 'stage' ? [flag('stage')].map((f) => ({ ...f, entity: 'deals' })) : []);
    };
    for (const [price, wrong] of [[tight, ['covered', 'no-deals']], [spare, ['short']]] as const) {
      expect(wrong).not.toContain(at(price).verdict);
    }
  });

  it('covers every field the engine reads', () => {
    const read = new Map<string, Set<string>>();
    const spy = (table: string, rows: Row[]) => rows.map((r) => new Proxy(r, { get: (o, k) => { if (typeof k === 'string') read.set(table, (read.get(table) ?? new Set()).add(k)); return Reflect.get(o, k); } }));
    const t = base(1);
    answer(Object.fromEntries(Object.entries(t).map(([table, rows]) => [table, spy(table, rows)])));
    for (const [table, fields] of read) expect([table, [...fields].filter((f) => !NEVER_BLANK.has(f) && !(f in BLANK[table]!))]).toEqual([table, []]);
  });
});
