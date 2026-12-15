import { describe, expect, it } from 'vitest';
import type { TenantArrears } from '../../src/contracts/index';
import type { AllTenantsEvidence } from '../../server/ar/all-tenants-evidence';
import { applyReports, reviewsSuperseded, type ParsedReport } from '../../server/ar/apply-reports';
import { withPastAccountTag } from '../../server/ar/report-label';
import type { ImportMemory } from '../../server/ar/import-memory';

const ROSTER = [{ id: 'gone', tenantName: 'Gone Movers Inc', company: null, unit: '2006', live: false }];
const PROPS = ['2000 Sample Rd', '2012 Sample Rd'];
const OTHER = ['10 Other Rd'];
interface Rep {
  day: number | null;
  audience: 'all' | 'current';
  /** Left out: the report does not list the lease. */
  amount?: number;
  id?: string;
  past?: boolean;
  partial?: boolean;
  review?: boolean;
  untied?: boolean;
  skip?: boolean;
  skipPast?: boolean;
  unresolved?: boolean;
  /** A second series, of other properties. */
  other?: boolean;
}
const date = (day: number | null): Date | null => (day === null ? null : new Date(Date.UTC(2026, 9, day)));
const money = (d30: number) => ({ d30, d60: 0, d90: 0, d90plus: 0 });
const row = (d30: number) => ({ tenant: 'Gone Movers Inc', property: PROPS[0]!, unit: '2006', ...money(d30) });
const report = (r: Rep): ParsedReport => {
  const asOfDate = date(r.day);
  const sourceFile = `${r.other ? 'Other' : 'Sample'} Delinquency [${r.audience === 'all' ? 'All' : 'Current'} tenants, f${r.id ?? r.day}.xls]${asOfDate ? ` ${asOfDate.toISOString().slice(0, 10)}` : ''}.xls`;
  return {
    sourceFile,
    asOfDate,
    audience: r.audience,
    partial: r.partial === true,
    properties: r.other ? OTHER : PROPS,
    hadUnresolvedRow: r.review === true,
    rows: r.amount === undefined || r.untied ? [] : [{ leaseId: 'gone', tenant: 'Gone Movers Inc', arrears: { ...money(r.amount), asOfDate, sourceFile: r.past ? withPastAccountTag(sourceFile) : sourceFile } }],
    unwritten: r.untied ? [{ leaseId: 'gone', property: (r.other ? OTHER : PROPS)[0]!, past: false, untied: true }] : [],
    unresolvedPast: r.unresolved ? [row(50)] : [],
    halfOnly: new Set(r.unresolved && r.amount !== undefined ? ['gone'] : []),
    currentHalves: new Map(),
    skipped: r.skip ? [row(60)] : [],
    skippedPast: r.skipPast ? [row(70)] : [],
    full: r.partial !== true,
    currentTenants: [],
  };
};
type State = Record<string, TenantArrears>;
const sweep = (reps: Rep[], start: State = {}, evidence: AllTenantsEvidence[] = [], memory?: ImportMemory) => applyReports(start, evidence, reps.map(report), ROSTER, {}, memory);
const after = (reps: Rep[], start: State = {}): TenantArrears | undefined => ({ ...start, ...sweep(reps, start).changed })['gone'];
const onFile: State = { gone: report({ day: 11, audience: 'all', amount: 1000, past: true }).rows[0]!.arrears };

describe('applyReports', () => {
  it('keeps the last report that could be applied when a newer one cannot', () => {
    const r = sweep([{ day: 20, audience: 'all', amount: 1010, past: true }, { day: 27, audience: 'current', amount: 120 }], onFile);
    expect([r.changed['gone']?.d30, r.keptCombined]).toEqual([1010, ['gone']]);
  });
  it('a conflict is settled by a later report', () => {
    const tie: Rep[] = [{ day: 20, audience: 'all', amount: 1, id: 'a' }, { day: 20, audience: 'all', amount: 2, id: 'b' }];
    expect(sweep(tie).conflicts).toMatchObject([{ kind: 'disagree' }]);
    expect(sweep([...tie, { day: 21, audience: 'all', amount: 3 }])).toMatchObject({ conflicts: [], changed: { gone: { d30: 3 } } });
  });
  it('finding 9: undated reports that disagree are a conflict even beside a dated record', () => {
    const tie: Rep[] = [{ day: null, audience: 'all', amount: 1, id: 'a' }, { day: null, audience: 'all', amount: 2, id: 'b' }];
    expect(sweep(tie, { gone: { ...money(9), asOfDate: date(5), sourceFile: 'x 10.5.2026.xlsx' } }).conflicts).toMatchObject([{ leaseId: 'gone', kind: 'disagree' }]);
  });
  it('a newer full all-tenants report, and only that, makes an older review list pointless', () => {
    const old = report({ day: 12, audience: 'all' });
    const beside = (r: Partial<Rep>): boolean => reviewsSuperseded([old, report({ day: 13, audience: 'all', ...r })]).has(old.sourceFile);
    expect([beside({}), beside({ partial: true }), beside({ audience: 'current' }), beside({ day: 12, id: 'b' })]).toEqual([true, false, false, false]);
  });

  it('one sweep ends where one sweep per date would, in any file order, unless a later report of the sweep has an unwritten row for a lease cleared earlier in it', () => {
    let seed = 7;
    const rnd = (n: number): number => (seed = (seed * 48271) % 2147483647) % n;
    const key = (a: TenantArrears | undefined): string => JSON.stringify(a ?? null, (_k, v: unknown) => (v instanceof Date ? v.toISOString() : v));
    let same = 0;
    let kept = 0;
    for (let i = 0; i < 6000; i++) {
      const start: State = rnd(2) === 0 ? onFile : {};
      const reps: Rep[] = Array.from({ length: 1 + rnd(5) }, (_, n) => {
        const audience = rnd(2) === 0 ? ('all' as const) : ('current' as const);
        const all = audience === 'all';
        return {
          day: 12 + rnd(5), audience, id: `r${n}`, ...(rnd(3) === 0 ? {} : { amount: 100 * rnd(4) }),
          past: all && rnd(2) === 0, partial: rnd(3) === 0, review: rnd(5) === 0, untied: rnd(6) === 0,
          skip: rnd(6) === 0, skipPast: all && rnd(6) === 0, unresolved: all && rnd(6) === 0, other: rnd(4) === 0,
        };
      });
      let state = start;
      let evidence: AllTenantsEvidence[] = [];
      let memory: ImportMemory | undefined;
      let clearedAt: number | null = null;
      let beforeClear: TenantArrears | undefined;
      let undone = false;
      for (const day of [12, 13, 14, 15, 16]) {
        const now = reps.filter((r) => r.day === day);
        if (now.length === 0) continue;
        const r = sweep(now, state, evidence, memory);
        const lists = now.some((n) => n.amount !== undefined || n.untied || n.skip || n.skipPast);
        if (clearedAt !== null && lists && !r.written.includes('gone') && !r.cleared.includes('gone')) undone = true;
        if (r.cleared.includes('gone')) {
          if (clearedAt === null) beforeClear = state['gone'];
          clearedAt = day;
        }
        else if (r.written.includes('gone')) clearedAt = null;
        state = { ...state, ...r.changed };
        evidence = r.evidence;
        memory = r.memory;
      }
      const once = after(reps, start);
      expect(key(after([...reps].reverse(), start)), JSON.stringify(reps)).toBe(key(once));
      if (key(once) === key(state['gone'])) same++;
      else {
        kept++;
        // The exception: a later row undid the clear, so the sweep ends on the balance from before it.
        expect([undone, key(once)], JSON.stringify(reps)).toEqual([true, key(beforeClear)]);
      }
    }
    expect([same > 5000, kept > 0]).toEqual([true, true]);
  });
});
