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
const report = (r: Rep): PlanReport => ({ sourceFile: label(r), asOfDate: date(r.day), audience: r.audience, partial: r.partial === true, properties: r.properties ?? PROPS, hadUnresolvedRow: r.review === true, unresolvedPast: [], halfOnly: new Set() });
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
  it('falls back to the older report when the newest row is refused', () => {
    const p = plan([{ day: 20, audience: 'all', amount: 1010, past: true }, { day: 27, audience: 'current', amount: 120 }], onFile);
    expect([p.toWrite[0]?.arrears.d30, p.keptCombined]).toEqual([1010, ['gone']]);
  });
  it('a conflict is settled by a later report, and one older than the record is moot', () => {
    const tie: Rep[] = [{ day: 20, audience: 'all', amount: 1, id: 'a' }, { day: 20, audience: 'all', amount: 2, id: 'b' }];
    expect(plan(tie).conflicts).toMatchObject([{ leaseId: 'gone', kind: 'disagree' }]);
    expect(plan([...tie, { day: 21, audience: 'all', amount: 3 }])).toMatchObject({ conflicts: [], toWrite: [{ arrears: { d30: 3 } }] });
    expect(plan(tie, { gone: write({ day: 25, audience: 'all', amount: 9 }).arrears })).toMatchObject({ conflicts: [], toWrite: [] });
  });
  it('equal amounts under different properties are separate accounts; under shared ones they agree', () => {
    const pair = (a: string[], b: string[]): Rep[] => [{ day: 20, audience: 'all', amount: 5, id: 'a', properties: a }, { day: 20, audience: 'all', amount: 5, id: 'b', properties: b }];
    expect(plan(pair(['2000 Sample Rd'], ['2012 Sample Rd']))).toMatchObject({ toWrite: [], conflicts: [{ kind: 'separate-accounts' }] });
    expect(plan(pair(PROPS, ['2012 Sample Rd']))).toMatchObject({ conflicts: [], toWrite: [{ arrears: { d30: 5 } }] });
  });

  it('one sweep ends where one sweep per date would, in any file order', () => {
    let seed = 7;
    const rnd = (n: number): number => (seed = (seed * 48271) % 2147483647) % n;
    const key = (a: TenantArrears | undefined): string => JSON.stringify(a ?? null);
    for (let i = 0; i < 3000; i++) {
      const start: Record<string, TenantArrears> = rnd(2) === 0 ? onFile : {};
      const reps: Rep[] = Array.from({ length: 1 + rnd(5) }, (_, n) => {
        const audience = rnd(2) === 0 ? ('all' as const) : ('current' as const);
        return { day: 12 + rnd(5), audience, amount: 100 * rnd(4), id: `r${n}`, past: audience === 'all' && rnd(2) === 0, partial: rnd(3) === 0, review: rnd(4) === 0 };
      });
      let state = start;
      for (const day of [12, 13, 14, 15, 16]) {
        const now = reps.filter((r) => r.day === day);
        const p = planArrearsWrites(now.map(write), state, reps.filter((r) => r.day <= day).map(report), ROSTER);
        if (p.toWrite[0]) state = { gone: p.toWrite[0].arrears };
      }
      const once = plan(reps, start).toWrite[0]?.arrears ?? start['gone'];
      const flipped = plan([...reps].reverse(), start).toWrite[0]?.arrears ?? start['gone'];
      expect([key(once), key(flipped)], JSON.stringify(reps)).toEqual([key(state['gone']), key(state['gone'])]);
    }
  });
});
