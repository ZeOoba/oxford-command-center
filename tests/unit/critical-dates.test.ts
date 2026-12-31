import { describe, it, expect } from 'vitest';
import type { PortfolioSnapshot } from '../../src/contracts/index';
import { portfolioCriticalDates, criticalDateKpis, type DatedEvent } from '../../src/brain/critical-dates';
import { ALERT_THRESHOLDS } from '@analytics/index';

const ASOF = '2026-06-04';

// Minimal snapshot — only the fields the aggregator reads. Cast through unknown.
const snap = {
  meta: { asOf: ASOF },
  leases: [
    // expiring in ~50 days
    { id: 'L1', company: 'Acme', tenantName: 'Acme LLC', propertyKey: '100 A', unit: '1', annualRent: 120000, leaseEnd: '2026-07-24', escalationDate: null },
    // overdue holdover (expired 30 days ago) — kept
    { id: 'L2', company: null, tenantName: 'Beta', propertyKey: '200 B', unit: null, annualRent: 60000, leaseEnd: '2026-05-05', escalationDate: null },
    // escalation in ~100 days — kept; expiry far out (800d) — dropped
    { id: 'L3', company: 'Gamma', tenantName: 'Gamma', propertyKey: '300 C', unit: '2', annualRent: 90000, leaseEnd: '2028-08-12', escalationDate: '2026-09-12' },
  ],
  loans: [
    // maturity in ~120 days
    { id: 'LN1', name: 'Rarig note', maturity: '2026-10-02', absBalance: 980000, isDemand: false },
    // demand — no maturity date — dropped
    { id: 'LN2', name: 'Demand', maturity: null, absBalance: 50000, isDemand: true },
  ],
  insurance: [
    // renews in ~40 days
    { id: 'INS1', property: '100 A', coverage: 'Property', expires: '2026-07-14', premium: 12000 },
    // expired 10 days ago — kept (overdue)
    { id: 'INS2', property: '200 B', coverage: 'GL', expires: '2026-05-25', premium: 8000 },
  ],
} as unknown as PortfolioSnapshot;

describe('portfolioCriticalDates', () => {
  it('aggregates all four event types within a 12-month horizon, dropping far/past-only items', () => {
    const events = portfolioCriticalDates(snap, 12);
    const ids = events.map((e) => e.id);
    expect(ids).toContain('lease-expiry-L1');
    expect(ids).toContain('lease-expiry-L2'); // overdue holdover kept
    expect(ids).toContain('escalation-L3');
    expect(ids).not.toContain('lease-expiry-L3'); // 800d out — beyond horizon
    expect(ids).toContain('loan-maturity-LN1');
    expect(ids).not.toContain('loan-maturity-LN2'); // demand loan, no date
    expect(ids).toContain('insurance-renewal-INS1');
    expect(ids).toContain('insurance-renewal-INS2'); // overdue policy kept
  });

  it('says who owes a loan, and leaves out dates nobody has to act on', () => {
    const loan = (id: string, over: object) => ({ id, name: id, maturity: '2026-10-02', absBalance: 1, isDemand: false, status: null, lender: null, counterparty: 'Sample Bank', direction: 'borrower', ...over });
    const lease = (id: string, status: string) => ({ id, status, company: id, tenantName: id, propertyKey: 'A', unit: null, annualRent: 1, leaseEnd: '2026-07-24', escalationDate: '2026-08-01' });
    const policy = (id: string, status: string) => ({ id, status, property: id, coverage: 'GL', expires: '2026-07-14', premium: 1 });
    const events = portfolioCriticalDates({
      meta: { asOf: ASOF },
      leases: [lease('live', 'Active'), lease('empty', 'Vacant')],
      loans: [
        loan('bank', {}), loan('lent', { direction: 'lender' }), loan('intra', { direction: 'internal' }),
        loan('own', { counterparty: 'Oxford Capital' }), loan('paid', { status: 'Paid off' }),
      ],
      insurance: [policy('kept', 'Active'), policy('gone', 'Cancelled')],
    } as unknown as PortfolioSnapshot, 12);
    expect(events.filter((e) => e.type === 'loan-maturity').map((e) => [e.entityId, e.subtitle])).toEqual([
      ['bank', 'loan maturity'],
      ['lent', 'loan maturity · owed to Oxford'],
      ['intra', 'loan maturity · between Oxford entities'],
      ['own', "loan maturity · owed to Oxford's own lending entity"],
    ]);
    expect(events.filter((e) => e.type !== 'loan-maturity').map((e) => e.id)).toEqual(['insurance-renewal-kept', 'lease-expiry-live', 'escalation-live']);
  });

  it('sorts by date ascending and tags a YYYY-MM month key', () => {
    const events = portfolioCriticalDates(snap, 12);
    for (let i = 1; i < events.length; i++) {
      expect(events[i]!.daysToDate).toBeGreaterThanOrEqual(events[i - 1]!.daysToDate);
    }
    const ln = events.find((e) => e.id === 'loan-maturity-LN1');
    expect(ln!.monthKey).toBe('2026-10');
    expect(ln!.type).toBe('loan-maturity');
    expect(ln!.entityType).toBe('loan');
    expect(ln!.entityId).toBe('LN1');
  });

  it('honors a tighter horizon (90 days ≈ 3 months)', () => {
    const events = portfolioCriticalDates(snap, 3);
    const ids = events.map((e) => e.id);
    expect(ids).toContain('lease-expiry-L1'); // 50d in
    expect(ids).not.toContain('escalation-L3'); // ~100d out — beyond 3mo
    expect(ids).not.toContain('loan-maturity-LN1'); // ~120d out — beyond 3mo
  });

  it('computes urgency tiers from daysToDate', () => {
    const events = portfolioCriticalDates(snap, 12);
    expect(events.find((e) => e.id === 'lease-expiry-L1')!.urgency).toBe('critical'); // 50d < 60
    expect(events.find((e) => e.id === 'lease-expiry-L2')!.urgency).toBe('critical'); // overdue < 60
    expect(events.find((e) => e.id === 'escalation-L3')!.urgency).toBe('warning'); // ~100d in [60,180)
  });
});

describe('criticalDateKpis', () => {
  it('counts overdue (<0d) separately, critical (0–59d), warning (60–180d), this-quarter (0–89d), and next-12mo total', () => {
    const events = portfolioCriticalDates(snap, 12);
    const k = criticalDateKpis(events);
    // overdue: L2(-30), INS2(-10) = 2
    expect(k.overdue).toBe(2);
    // critical: L1(50), INS1(40) = 2
    expect(k.critical).toBe(2);
    // warning: esc-L3(~100), loan-LN1(~120) = 2
    expect(k.warning).toBe(2);
    // this-quarter (0–89d upcoming, excl. overdue): L1, INS1 = 2
    expect(k.thisQuarter).toBe(2);
    expect(k.next12mo).toBe(events.length);
  });

  it('overdue events count as overdue, not critical', () => {
    const ev = (daysToDate: number) => ({ daysToDate } as unknown as DatedEvent);
    const k = criticalDateKpis([ev(-752), ev(-5), ev(10), ev(100), ev(300)]);
    expect(k).toEqual({ overdue: 2, critical: 1, warning: 1, thisQuarter: 1, next12mo: 5 });
  });
});

describe('calendar urgency is single-sourced from ALERT_THRESHOLDS', () => {
  it('uses the lease alert cutoffs (60 / 180)', () => {
    expect(ALERT_THRESHOLDS.leaseCriticalDays).toBe(60);
    expect(ALERT_THRESHOLDS.leaseWarningDays).toBe(180);
  });
});
