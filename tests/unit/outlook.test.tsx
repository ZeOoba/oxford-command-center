import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { LARGE_LEASE_SHARE, addMonths, buildOutlook, itemsIn, totalOf } from '../../src/brain/outlook';
import { UNREADABLE_BALANCE_ISSUE } from '../../src/analytics/debt-basis';
import { SNAPSHOT_KEY } from '../../src/data/queries';
import { PROPERTY_CONDITION_KEYS } from '../../src/modules/property-condition/hooks';
import { OutlookModule } from '../../src/modules/outlook/OutlookModule';
import type { PortfolioSnapshot } from '../../src/contracts/index';
import type { PcaLifecycleRow } from '../../src/contracts/property-condition';

const TODAY = '2026-12-31';
const lease = (id: string, leaseEnd: string | null, monthlyRent: number, over: object = {}) => ({
  id, tenantName: `Tenant ${id}`, company: null, unit: null, propertyKey: 'A St', propertyId: 'a', sf: 1000, monthlyRent, annualRent: monthlyRent * 12,
  leaseStart: '2020-01-01', leaseEnd, escalationDate: null, status: 'Active', monthsToExpiry: null, flags: [], ...over,
});
const loan = (id: string, maturity: string | null, absBalance: number, over: object = {}) => ({
  id, name: `Loan ${id}`, counterparty: 'First Bank', lender: 'First Bank', direction: 'borrower', currentBalance: absBalance, absBalance, monthlyPmt: 5000,
  isDemand: false, maturity, status: 'Amortizing', balloon: false, collateralProperty: 'A Street', flags: [], ...over,
});
const policy = (id: string, expires: string | null, premium: number, status = 'Current') => ({ id, property: 'A Street', coverage: 'Property', expires, premium, status, flags: [] });
const work = (system: string, dueYear: number | null, totalUsd: number | null, over: object = {}): PcaLifecycleRow => ({
  propertyKey: 'a', propertyLabel: 'A Street', reportId: 'R1', reportDate: '2025-05', system, eul: 20, age: 18, rulRaw: null, dueYear, totalUsd, timing: null, basis: 'estimate', ...over,
});
const snap = (p: { leases?: object[]; loans?: object[]; insurance?: object[] }) =>
  ({ meta: { asOf: '2026-12-01' }, properties: [{ id: 'a', name: 'A Street' }, { id: 'b', name: 'B Street' }], leases: [], loans: [], insurance: [], ...p }) as unknown as PortfolioSnapshot;
const names = (xs: { name: string }[]) => xs.map((x) => x.name);

describe('buildOutlook', () => {
  it('covers this month and 24 full months after it, and holds a day to a shorter month', () => {
    const o = buildOutlook(snap({}), [], TODAY);
    expect([o.months.length, o.months[0], o.months[24]]).toEqual([25, '2026-12', '2028-12']);
    expect(o.years).toEqual([2026, 2027, 2028]);
    expect([addMonths('2026-08-31', 6), addMonths('2028-08-31', -6), addMonths('2026-12-31', 1)]).toEqual(['2027-02-28', '2028-02-29', '2027-01-31']);
  });

  it('puts each lease in its month, and past or missing dates outside the timeline', () => {
    const o = buildOutlook(snap({ leases: [
      lease('today', '2026-12-31', 1000), lease('yesterday', '2026-12-30', 1000), lease('last', '2028-12-31', 2000), lease('beyond', '2029-01-01', 1000),
      lease('none', null, 500), lease('empty', '2027-03-31', 900, { status: 'Vacant' }),
    ] }), [], TODAY);
    expect(names(itemsIn(o.timeline, 'lease', '2026-12'))).toEqual(['Tenant today']);
    expect(totalOf(itemsIn(o.timeline, 'lease', '2028-12'))).toBe(24000);
    expect(names(o.timeline)).toEqual(['Tenant today', 'Tenant last']);
    expect(names(o.passed)).toEqual(['Tenant yesterday']);
    expect(names(o.undated)).toEqual(['Tenant none']);
  });

  it('uses contract rent, not the first year net of free months', () => {
    const o = buildOutlook(snap({ leases: [lease('free', '2027-06-30', 1000, { annualRent: 9000 })] }), [], TODAY);
    expect(o.timeline[0]!.amount).toBe(12000);
  });

  it('the rent line starts at today and falls by exactly what the timeline shows expiring', () => {
    const o = buildOutlook(snap({ leases: [
      lease('a', '2027-01-31', 1000), lease('b', '2027-06-15', 2000), lease('c', '2035-01-01', 3000), lease('old', '2026-06-30', 700), lease('none', null, 800),
    ] }), [], TODAY);
    expect(o.contracted).toHaveLength(26);
    expect(o.contracted[0]).toEqual({ month: null, rent: 72000 });
    o.months.forEach((m, i) => expect(o.contracted[i]!.rent - o.contracted[i + 1]!.rent).toBe(totalOf(itemsIn(o.timeline, 'lease', m))));
    expect(o.contracted[25]!.rent).toBe(36000);
  });

  it('a signed lease adds its rent once it starts', () => {
    const o = buildOutlook(snap({ leases: [lease('next', '2032-01-31', 1000, { leaseStart: '2027-03-01' })] }), [], TODAY);
    const at = (m: string) => o.contracted.find((c) => c.month === m)!.rent;
    expect([o.contracted[0]!.rent, at('2027-01'), at('2027-02'), at('2027-03')]).toEqual([0, 0, 12000, 12000]);
  });

  it('counts only what Oxford owes to outside lenders', () => {
    const o = buildOutlook(snap({ loans: [
      loan('bank', '2027-05-01', 900000), loan('ours', '2027-05-01', 400000, { lender: 'Oxford Capital' }), loan('lent', '2027-05-01', 300000, { direction: 'lender' }),
      loan('inside', '2027-05-01', 200000, { direction: 'internal' }), loan('paid', '2027-05-01', 100000, { status: 'Paid Off' }),
    ] }), [], TODAY);
    expect(names(o.timeline)).toEqual(['Loan bank']);
    expect(names(o.loans)).toEqual(['Loan bank']);
    expect(o.affiliate).toEqual({ count: 1, balance: 400000, unread: 0 });
  });

  it('demand loans, loans with no date and matured loans stay visible outside the timeline', () => {
    const o = buildOutlook(snap({ loans: [loan('demand', '2027-05-01', 500000, { isDemand: true }), loan('none', null, 500000), loan('old', '2026-11-01', 500000)] }), [], TODAY);
    expect(o.timeline).toEqual([]);
    expect(o.undated.map((i) => i.note).sort()).toEqual([null, 'Payable on demand'].sort());
    expect(names(o.passed)).toEqual(['Loan old']);
    expect(o.loans).toEqual([]);
  });

  it('a balance that cannot be read is unknown, not zero, and an implausible one is flagged', () => {
    const o = buildOutlook(snap({ loans: [
      loan('bad', '2027-05-01', 0, { flags: [{ entity: 'loans', field: 'currentBalance', issue: UNREADABLE_BALANCE_ISSUE, severity: 'warn' }] }), loan('tiny', '2027-06-01', 40),
    ] }), [], TODAY);
    expect(o.timeline.map((i) => i.amount)).toEqual([null, 40]);
    expect(o.timeline.map((i) => i.note)).toEqual(['Balance is blank or $0 in the workbook', 'Balance looks too small; check the workbook']);
    expect(o.loans[0]!.balance).toBeNull();
  });

  it('a $0 balance beside a payment is unknown, and a loan with no lender typed is judged by its name', () => {
    const o = buildOutlook(snap({ loans: [loan('zero', '2027-05-01', 0), loan('n', '2027-05-01', 0, { lender: null, counterparty: null, name: 'Note from Oxford Capital' })] }), [], TODAY);
    expect(o.timeline.map((i) => [i.name, i.amount])).toEqual([['Loan zero', null]]);
    expect(o.affiliate).toEqual({ count: 1, balance: 0, unread: 1 });
  });

  it('leaves out cancelled policies and counts them', () => {
    const o = buildOutlook(snap({ insurance: [policy('p1', '2027-02-01', 100), policy('p2', '2027-02-01', 200, 'Cancelled'), policy('p3', '2026-02-01', 300, 'Expired')] }), [], TODAY);
    expect([totalOf(o.timeline), totalOf(o.passed), o.cancelledPolicies]).toEqual([100, 300, 1]);
    expect(buildOutlook(snap({ insurance: [policy('p4', '2027-02-01', 0)] }), [], TODAY).timeline[0]!.note).toMatch(/^Premium is \$0 or blank/);
  });

  it('keeps building work at its year, whatever the month', () => {
    const o = buildOutlook(snap({}), [work('Roof', 2026, 10), work('Paving', 2028, 20), work('HVAC', 2029, 30), work('Doors', 2025, 40), work('Windows', null, 50, { rulRaw: '1-2' }), work('Paint', 2027, null)], TODAY);
    expect(names(o.timeline)).toEqual(['Roof', 'Paint', 'Paving']);
    expect(o.timeline.map((i) => i.when)).toEqual(['2026', '2027', '2028']);
    expect(names(o.passed)).toEqual(['Doors']);
    expect(o.undated.map((i) => i.note)).toEqual(['Report gives 1-2 years left']);
  });

  describe('pressure points', () => {
    const near = (leases: object[], over: object = {}) => buildOutlook(snap({ leases, loans: [loan('x', '2027-08-31', 900000, over)] }), [], TODAY).loans[0]!;

    it('takes leases up to six months either side, at the same property only', () => {
      const l = near([lease('in1', '2027-02-28', 1000), lease('in2', '2028-02-29', 1000), lease('out1', '2027-02-27', 1000), lease('out2', '2028-03-01', 1000), lease('other', '2027-08-31', 9000, { propertyId: 'b' })]);
      expect([l.rentEnding, l.shareOfRent, l.pressure]).toEqual([24000, 0.5, 'yes']);
    });

    it('needs one large lease, not several small ones', () => {
      const small = Array.from({ length: 6 }, (_, i) => lease(`s${i}`, '2027-08-01', 100));
      expect(near([...small, lease('rest', '2032-01-01', 400)])).toMatchObject({ rentEnding: 7200, shareOfRent: 0.6, pressure: 'no' });
      expect(near([lease('edge', '2027-08-01', 200), lease('rest', '2032-01-01', 800)])).toMatchObject({ pressure: 'yes', largest: { share: LARGE_LEASE_SHARE } });
    });

    it('adds up one tenant across its suites', () => {
      const suite = (id: string, end: string) => lease(id, end, 150, { company: 'Acme' });
      expect(near([suite('s1', '2027-09-30'), suite('s2', '2027-08-01'), lease('rest', '2032-01-01', 700)])).toMatchObject({ pressure: 'yes', largest: { tenant: 'Acme', end: '2027-08-01', share: 0.3 } });
    });

    it('reads six months from a month end as a month end', () => {
      const at = (maturity: string, end: string) => near([lease('only', end, 1000)], { maturity }).pressure;
      expect([at('2027-06-30', '2027-12-31'), at('2027-02-28', '2027-08-31'), at('2027-06-29', '2027-12-31')]).toEqual(['yes', 'yes', 'no']);
    });

    it('says unknown, not none, when a large lease could be missing', () => {
      expect(near([])).toMatchObject({ pressure: 'unknown', why: 'No rent on file for the property' });
      const rest = lease('rest', '2032-01-01', 500);
      expect(near([lease('open', null, 500), rest])).toMatchObject({ pressure: 'unknown', why: 'Tenant open has no current end date' });
      expect(near([lease('held', '2026-01-31', 500), rest])).toMatchObject({ pressure: 'unknown', why: 'Tenant held has no current end date' });
      expect(near([rest, lease('lost', '2027-08-31', 500, { propertyId: null })])).toMatchObject({ pressure: 'unknown', why: 'Some leases match no property' });
      expect(near([lease('open', null, 50), lease('rest', '2032-01-01', 950)])).toMatchObject({ pressure: 'no', why: null });
    });

    it('finds a lease that ends after the 24 months, and says when the property is unknown', () => {
      const late = buildOutlook(snap({ leases: [lease('after', '2029-03-01', 1000)], loans: [loan('y', '2028-11-15', 900000)] }), [], TODAY).loans[0]!;
      expect(late.pressure).toBe('yes');
      expect(near([lease('in', '2027-08-01', 1000)], { collateralProperty: 'Nowhere' })).toMatchObject({ property: null, rentEnding: null, pressure: 'unknown', why: 'The loan matches no property' });
    });
  });
});

describe('Outlook page', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`${TODAY}T12:00:00`));
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('prefers-reduced-motion'), media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const show = (loaded: boolean) => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
    qc.setQueryData(SNAPSHOT_KEY, { snapshot: snap({ leases: [lease('a', '2027-03-31', 10000), lease('old', '2026-06-30', 1000)], loans: [loan('x', '2027-05-01', 2000000)] }), state: { status: 'ready' } });
    qc.setQueryData(PROPERTY_CONDITION_KEYS.report, { asOf: TODAY, loaded, properties: [], schedule: [], calibration: [], quotes: [], priceBook: [], openItems: [], totals: {}, lifecycle: [work('Roof', 2027, 55000), work('Dated', 2027, 99000, { reportDate: '2019' })] });
    render(<QueryClientProvider client={qc}><OutlookModule /></QueryClientProvider>);
    return within(screen.getByRole('region', { name: /timeline/ }));
  };

  it('shows each kind in its own row, building work by year, and dated reports left out', () => {
    const t = show(true);
    expect(within(t.getByRole('row', { name: /^Rent expiring/ })).getByText('$120K')).toBeTruthy();
    expect(within(t.getByRole('row', { name: /^Loans maturing/ })).getByText('$2.00M')).toBeTruthy();
    const roof = within(t.getByRole('row', { name: /^Building work/ })).getByText('$55K') as HTMLTableCellElement;
    expect(roof.colSpan).toBe(12);
    expect(screen.getByText('Pressure point')).toBeTruthy();
    expect(screen.getByText(/Not counted: \$12K a year/)).toBeTruthy();
  });

  it('says building work is missing instead of showing zero', () => {
    const t = show(false);
    expect(t.getByText(/no property condition reports have been imported/)).toBeTruthy();
    expect(screen.queryByText('$55K')).toBeNull();
  });
});
