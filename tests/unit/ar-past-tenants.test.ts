import { describe, it, expect } from 'vitest';
import { partitionPastTenantRows, leasesNotProvenPaid, type RosterLease } from '../../server/ar/past-tenants';
import type { RentManagerRow } from '../../server/ar/rent-manager-delinquency';

const past = (tenant: string, unit: string | null = '100'): RentManagerRow => ({ tenant, property: '10 Sample Rd', d30: 0, d60: 0, d90: 0, d90plus: 500, pastTenant: true, ...(unit === null ? {} : { unit }) });
const lease = (id: string, tenantName: string, unit: string | null, live: boolean): RosterLease => ({ id, tenantName, company: null, unit, live });
const ROSTER = [lease('live-alpha', 'Alpha Widgets LLC', '102', true), lease('dead-gone', 'Gone Movers Inc', '104', false)];

describe('partitionPastTenantRows', () => {
  it('writes a past balance only through a confirmed mapping to a lease that has ended', () => {
    const p = partitionPastTenantRows([past('Gone Movers Inc')], { 'past::gone movers inc': 'dead-gone' }, ROSTER, []);
    expect(p.write.map((w) => [w.leaseId, w.arrears.d90plus])).toEqual([['dead-gone', 500]]);
  });
  it('never writes a past balance onto a live lease, by exact name or by confirmed mapping', () => {
    const caches: Record<string, string>[] = [{}, { 'past::alpha widgets llc': 'live-alpha' }];
    for (const cache of caches) {
      const p = partitionPastTenantRows([past('Alpha Widgets LLC')], cache, ROSTER, []);
      expect(p.write).toEqual([]);
      expect(p.review).toHaveLength(1);
      expect(p.review[0]!.reason).toMatch(/past tenant/i);
    }
  });
  it('queues a mapping to a lease id nobody knows, and honours a SKIP', () => {
    expect(partitionPastTenantRows([past('Gone Movers Inc')], { 'past::gone movers inc': 'no-such' }, ROSTER, []).review).toHaveLength(1);
    expect(partitionPastTenantRows([past('Gone Movers Inc')], { 'past::gone movers inc': 'SKIP' }, ROSTER, [])).toMatchObject({ write: [], review: [], skipped: 1 });
  });
  it('honours a plain-name ruling only while no current tenant in the report has that name', () => {
    const cache = { 'gone movers inc': 'dead-gone' };
    expect(partitionPastTenantRows([past('Gone Movers Inc')], cache, ROSTER, ['Alpha Widgets LLC']).write).toHaveLength(1);
    const shared = partitionPastTenantRows([past('Gone Movers Inc')], cache, ROSTER, ['GONE MOVERS, INC.']);
    expect(shared.write).toEqual([]);
    expect(shared.review[0]!.reason).toContain('"past::gone movers inc"');
  });
  it('a past ruling wins over a plain-name one', () => {
    expect(partitionPastTenantRows([past('Gone Movers Inc')], { 'gone movers inc': 'dead-gone', 'past::gone movers inc': 'SKIP' }, ROSTER, [])).toMatchObject({ write: [], skipped: 1 });
  });
});

describe('leasesNotProvenPaid', () => {
  const ids = ['live-alpha', 'dead-gone', 'unknown-id'];
  it('a current-tenants report proves nothing about an ended or unknown lease', () => {
    expect([...leasesNotProvenPaid({ audience: 'current', unresolvedPast: [] }, ids, ROSTER)].sort()).toEqual(['dead-gone', 'unknown-id']);
  });
  it('an all-tenants report with every past row settled holds nothing', () => {
    expect(leasesNotProvenPaid({ audience: 'all', unresolvedPast: [] }, ids, ROSTER).size).toBe(0);
  });
  it('an unsettled past row holds the leases it could be: same unit, similar name, or unknown identity', () => {
    const held = (row: RentManagerRow) => [...leasesNotProvenPaid({ audience: 'all', unresolvedPast: [row] }, ids, ROSTER)].sort();
    expect(held(past('Totally Different', '999'))).toEqual(['unknown-id']);
    expect(held(past('Totally Different', '102'))).toEqual(['live-alpha', 'unknown-id']);
    expect(held(past('Alpha Widgets', '999'))).toEqual(['live-alpha', 'unknown-id']);
    expect(held(past('Totally Different', '104-106'))).toEqual(['dead-gone', 'unknown-id']);
  });
  it('reads the suite out of an address-style unit label, and treats a label it cannot read as unknown', () => {
    const roster = [lease('suite-b', 'Alpha Widgets LLC', 'B', true), lease('suite-c', 'Gone Movers Inc', 'C', true)];
    const held = (unit: string) => [...leasesNotProvenPaid({ audience: 'all', unresolvedPast: [past('Totally Different', unit)] }, ['suite-b', 'suite-c'], roster)];
    expect(held('10 Sample Rd #B')).toEqual(['suite-b']);
    expect(held('10 Sample Rd Rear')).toEqual(['suite-b', 'suite-c']);
    expect(held('billboard')).toEqual([]);
  });
  it('a past row with no usable unit could be anyone', () => {
    expect(leasesNotProvenPaid({ audience: 'all', unresolvedPast: [past('Totally Different', null)] }, ids, ROSTER).size).toBe(3);
    expect(leasesNotProvenPaid({ audience: 'all', unresolvedPast: [past('Totally Different', '<Multi>')] }, ids, ROSTER).size).toBe(3);
  });
  it('matches a unit through its "Suite" prefix and inside a range, and does not guess at an unreadable word', () => {
    const held = (rowUnit: string, leaseUnit: string) =>
      leasesNotProvenPaid({ audience: 'all', unresolvedPast: [past('Totally Different', rowUnit)] }, ['x'], [lease('x', 'Zed Holdings LLC', leaseUnit, true)]).size === 1;
    expect([held('B', 'Suite B'), held('102', '101-103'), held('Ste. 102', 'Unit 102'), held('REAR', 'B')]).toEqual([true, true, true, true]);
    expect([held('C', 'Suite B'), held('104', '101-103'), held('billboard', 'B')]).toEqual([false, false, false]);
  });
  it('treats a label naming several suites or a letter range as unknown, and ignores leading zeros', () => {
    const held = (rowUnit: string, leaseUnit: string) =>
      leasesNotProvenPaid({ audience: 'all', unresolvedPast: [past('Totally Different', rowUnit)] }, ['x'], [lease('x', 'Zed Holdings LLC', leaseUnit, true)]).size === 1;
    expect([held('#1 & #2', '1'), held('A-C', 'B'), held('02', '2'), held('H', 'F - J')]).toEqual([true, true, true, true]);
    expect([held('02', '3'), held('A', 'B')]).toEqual([false, false]);
  });
});
