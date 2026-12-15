import { describe, expect, it } from 'vitest';
import type { TenantArrears } from '../../src/contracts/index';
import { planArrearsWrites, type PlanReport } from '../../server/ar/plan-arrears-writes';
import { withPastAccountTag } from '../../server/ar/report-label';
import type { DatedArrearsWrite } from '../../server/ar/resolve-latest';

const ROSTER = [{ id: 'gone', tenantName: 'Gone Movers Inc', company: null, unit: '2006', live: false }];
const PROPS = ['2000 Sample Rd', '2012 Sample Rd'];
interface Rep { day: number; audience: 'all' | 'current'; amount: number; past?: boolean; partial?: boolean; review?: boolean; properties?: string[]; id?: string }
const date = (day: number): Date => new Date(Date.UTC(2026, 9, day));
const label = (r: Rep): string => `Sample Delinquency [${r.audience === 'all' ? 'All' : 'Current'} tenants, f${r.id ?? r.day}.xls] ${date(r.day).toISOString().slice(0, 10)}.xls`;
const report = (r: Rep): PlanReport => ({ sourceFile: label(r), asOfDate: date(r.day), audience: r.audience, partial: r.partial === true, properties: r.properties ?? PROPS, hadUnresolvedRow: r.review === true, unresolvedPast: [], halfOnly: new Set(), currentHalves: new Map(), unwritten: [], skipNamed: new Set() });
const write = (r: Rep): DatedArrearsWrite => ({
  leaseId: 'gone',
  tenant: 'Gone Movers Inc',
  arrears: { d30: r.amount, d60: 0, d90: 0, d90plus: 0, asOfDate: date(r.day), sourceFile: r.past ? withPastAccountTag(label(r)) : label(r) },
});
const plan = (reps: Rep[], persisted: Record<string, TenantArrears> = {}) => planArrearsWrites(reps.map(write), persisted, reps.map(report), ROSTER);
const COMBINED: Rep = { day: 13, audience: 'all', amount: 1000, past: true };
const onFile = { gone: write(COMBINED).arrears };

describe('planArrearsWrites', () => {
  it('replaces a combined balance only with a full, settled all-tenants report', () => {
    const next = (r: Partial<Rep>) => plan([{ day: 20, audience: 'all', amount: 110, ...r }], onFile).toWrite[0]?.arrears.d30;
    expect(next({})).toBe(110);
    expect([next({ partial: true }), next({ review: true }), next({ audience: 'current' }), next({ partial: true, past: true })]).toEqual([undefined, undefined, undefined, undefined]);
  });
  it('lets a re-import of the same report update its own record, even a partial one', () => {
    const r: Rep = { ...COMBINED, partial: true };
    expect(plan([{ ...r, past: false, amount: 100 }], { gone: write(r).arrears }).toWrite[0]?.arrears.d30).toBe(100);
  });
  it('reports of one date that disagree conflict, unless the record is newer', () => {
    const tie: Rep[] = [{ day: 20, audience: 'all', amount: 1, id: 'a' }, { day: 20, audience: 'all', amount: 2, id: 'b' }];
    expect(plan(tie).conflicts).toMatchObject([{ leaseId: 'gone', kind: 'disagree' }]);
    expect(plan(tie, { gone: write({ day: 25, audience: 'all', amount: 9 }).arrears })).toMatchObject({ conflicts: [], toWrite: [] });
  });
  it('equal amounts under different properties are separate accounts; under shared ones they agree', () => {
    const pair = (a: string[], b: string[]): Rep[] => [{ day: 20, audience: 'all', amount: 5, id: 'a', properties: a }, { day: 20, audience: 'all', amount: 5, id: 'b', properties: b }];
    expect(plan(pair(['2000 Sample Rd'], ['2012 Sample Rd']))).toMatchObject({ toWrite: [], conflicts: [{ kind: 'separate-accounts' }] });
    expect(plan(pair(PROPS, ['2012 Sample Rd']))).toMatchObject({ conflicts: [], toWrite: [{ arrears: { d30: 5 } }] });
  });
});
