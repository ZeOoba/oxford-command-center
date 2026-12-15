import { describe, expect, it } from 'vitest';
import { applyWritesAndClears, type SweepReportInfo } from '../../server/ar/clear-dropped-leases';
import { partitionArRows } from '../../server/ar/partition-confidence';
import { partitionPastTenantRows, type RosterLease } from '../../server/ar/past-tenants';
import { leasesNamedBySkips, type SkippedRow } from '../../server/ar/skipped-rows';
import type { TenantArrears } from '../../src/contracts/index';

const lease = (id: string, tenantName: string, unit: string | null, live = true, company: string | null = null): RosterLease => ({ id, tenantName, company, unit, live });
const ROSTER = [lease('beta', 'Beta Gadgets Inc', '2004'), lease('gone', 'Gone Movers Inc', '2006', false), lease('corp', 'J. Sample', '2010', true, 'Sample Tooling LLC')];
const row = (tenant: string, over: Partial<SkippedRow> = {}): SkippedRow => ({ tenant, d30: 100, d60: 0, d90: 0, d90plus: 0, ...over });
const named = (rows: SkippedRow[], cache: Record<string, string> = {}, ids = ['beta', 'gone', 'corp']): string[] => [...leasesNamedBySkips(rows, ids, ROSTER, cache).keys()].sort();

describe('leasesNamedBySkips', () => {
  it('matches the tenant or the company name, and returns the rows behind each hold', () => {
    expect(named([row('Beta Gadgets')])).toEqual(['beta']);
    expect(named([row('Sample Tooling')])).toEqual(['corp']);
    expect(named([row('(Past) Example Haulage, Inc.')])).toEqual([]);
    expect(named([])).toEqual([]);
    const r = row('Beta Gadgets');
    expect(leasesNamedBySkips([r, row('Nobody Here')], ['beta'], ROSTER, {}).get('beta')).toEqual([r]);
  });
  it('matches a name the mapping cache points at the lease, past keys included', () => {
    expect(named([row('Old Trade Name')], { 'old trade name co': 'beta' })).toEqual(['beta']);
    expect(named([row('Old Trade Name', { pastTenant: true })], { 'past::old trade name': 'gone' })).toEqual(['gone']);
  });
  it('matches on the id when the roster no longer has the lease', () => {
    expect(named([row('Vanished Printing LLC')], {}, ['12-sample-rd-b2-vanished-printing-llc'])).toHaveLength(1);
  });
  it('ignores a row that owes nothing on net, unless its charges were misread', () => {
    expect(named([row('Beta Gadgets Inc', { d30: -100, d90plus: 100 }), row('Beta Gadgets Inc', { d30: -5 })])).toEqual([]);
    expect(named([row('Beta Gadgets Inc', { d30: 0, untied: true })])).toEqual(['beta']);
  });
  it('one shared word is not a match', () => {
    expect(named([row('Delta Gadgets')])).toEqual([]);
    expect(named([row('Gadgets LLC')])).toEqual([]);
    expect(named([row('Delta Gadgets', { unit: '2050' })])).toEqual([]);
  });
  it('a current row at the suite of a live lease holds it whatever the name; a past row or an ended lease does not match on suite', () => {
    const roster = ROSTER.map((l) => ({ ...l, id: `sample-${l.id}` }));
    const at = (unit: string, over: Partial<SkippedRow> = {}): string[] => [...leasesNamedBySkips([row('BGI Trading', { unit, property: '2000 Sample Rd', ...over })], roster.map((l) => l.id), roster, {}).keys()];
    expect(at('2004')).toEqual(['sample-beta']);
    expect([at('2004', { pastTenant: true }), at('2006'), at('<Multi>')]).toEqual([[], [], []]);
    const ids = ['4595-e-5th-ave', '3540-e-5th-ave'].map((id) => lease(id, 'Plain Name Co', 'A'));
    expect([...leasesNamedBySkips([row('BGI Trading', { unit: 'A', property: '4595 E 5th Ave' })], ids.map((l) => l.id), ids, {}).keys()]).toEqual(['4595-e-5th-ave']);
    // The same suite label in another building, or in one the report does not name, is someone else's.
    expect([at('2004', { property: '10 Other Ave' }), at('2004', { property: null }), at('2004', { property: '2000 N Street' })]).toEqual([[], [], []]);
  });
  it('a past account in another suite counts for an ended lease, never for a live one', () => {
    expect(named([row('Beta Gadgets Inc', { unit: '2099', pastTenant: true })])).toEqual([]);
    expect(named([row('Beta Gadgets Inc', { unit: '2004', pastTenant: true })])).toEqual(['beta']);
    expect(named([row('Gone Movers Inc', { unit: '2099', pastTenant: true })])).toEqual(['gone']);
  });
  it('reads a "(Past)" prefix as a past account', () => {
    expect(named([row('(Past) Beta Gadgets Inc', { unit: '2099' })])).toEqual([]);
    expect(named([row('(Past) BGI Trading', { unit: '2004' })])).toEqual([]);
    expect(named([row('(Past) Gone Movers Inc', { unit: '2099' })])).toEqual(['gone']);
  });
});

describe('skippedRows', () => {
  it('both partitions keep the rows a SKIP dropped', () => {
    const r = { tenant: 'Beta Gadgets Inc', property: null, d30: 1, d60: 0, d90: 0, d90plus: 0 };
    expect(partitionArRows([r], [], { 'beta gadgets inc': 'SKIP' })).toMatchObject({ skipped: 1, skippedRows: [r] });
    const p = { ...r, pastTenant: true as const, unit: '2004' };
    expect(partitionPastTenantRows([p], { 'past::beta gadgets inc': 'SKIP' }, ROSTER, [])).toMatchObject({ skipped: 1, skippedRows: [p] });
  });
});

describe('applyWritesAndClears: leases a SKIP row names', () => {
  const rec = (d30: number, day: string, sourceFile: string) => ({ d30, d60: 0, d90: 0, d90plus: 0, asOfDate: `${day}T00:00:00.000Z`, sourceFile }) as unknown as TenantArrears;
  const file = (day: string, name = 'Park Delinquency') => `${name} ${day}.xlsx`;
  const report = (day: string | null, over: Partial<SweepReportInfo> = {}): SweepReportInfo => ({
    sourceFile: file(day ?? 'undated'),
    asOfDate: day === null ? null : new Date(`${day}T00:00:00.000Z`),
    hadUnresolvedRow: false,
    ...over,
  });
  const skip = { skippedLeaseIds: new Set(['beta']) };
  const persisted = { alpha: rec(40, '2026-08-21', file('2026-08-21')), beta: rec(700, '2026-08-21', file('2026-08-21')) };
  const run = (...reports: SweepReportInfo[]) => {
    const { clearedLeaseIds, skipHeldLeaseIds, heldLeaseIds } = applyWritesAndClears(persisted, reports, [], []);
    return { cleared: clearedLeaseIds, skipHeld: skipHeldLeaseIds, held: heldLeaseIds };
  };

  it('holds that lease only', () => {
    expect(run(report('2026-10-13', skip))).toEqual({ cleared: ['alpha'], skipHeld: ['beta'], held: [] });
  });
  it('a same-date sibling without the row does not overrule it, nor does an older report', () => {
    expect(run(report('2026-10-13', skip), report('2026-10-13', { audience: 'all' })).skipHeld).toEqual(['beta']);
    expect(run(report('2026-09-15', { audience: 'all' }), report('2026-10-13', { ...skip, audience: 'current' })).skipHeld).toEqual(['beta']);
  });
  it('a strictly newer report without the row clears it', () => {
    expect(run(report('2026-10-13', skip), report('2026-11-13')).cleared).toEqual(['alpha', 'beta']);
  });
  it('a hold found through another series that lists the lease on the same date is a SKIP hold too', () => {
    const other = file('2026-08-21', 'Annex Delinquency');
    const rows = [{ leaseId: 'beta', arrears: rec(700, '2026-08-21', other) }];
    const out = applyWritesAndClears({ beta: persisted.beta }, [report('2026-10-13'), report('2026-10-13', { ...skip, sourceFile: file('2026-10-13', 'Annex Delinquency') })], [], rows);
    expect([out.clearedLeaseIds, out.skipHeldLeaseIds, out.heldLeaseIds]).toEqual([[], ['beta'], []]);
  });
  it('a partial report still counts as naming the tenant', () => {
    expect(run(report('2026-10-13'), report('2026-10-13', { ...skip, partial: true })).skipHeld).toEqual(['beta']);
  });
  it('an undated report holds it, as an undated review row does; one of another series does, until a newer report', () => {
    // Gabriel 2026-12-14 (wf_feccfa9f-a59): an undated owing SKIP row holds against every date.
    expect(run(report('2026-10-13'), report(null, skip))).toMatchObject({ cleared: ['alpha'], skipHeld: ['beta'] });
    expect(run(report('2026-10-13'), report('2026-10-13', { ...skip, sourceFile: file('2026-10-13', 'Other Delinquency') })).skipHeld).toEqual(['beta']);
    expect(run(report('2026-10-20'), report('2026-10-13', { ...skip, sourceFile: file('2026-10-13', 'Other Delinquency') })).cleared).toEqual(['alpha', 'beta']);
  });
});
