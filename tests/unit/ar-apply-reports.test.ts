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

  describe('round 6', () => {
    // Separate sweeps, each carrying the memory and evidence of the one before.
    const chain = (batches: Rep[][], start: State): TenantArrears | undefined => {
      let state = start;
      let evidence: AllTenantsEvidence[] = [];
      let memory: ImportMemory | undefined;
      for (const b of batches) {
        const r = sweep(b, state, evidence, memory);
        state = { ...state, ...r.changed };
        evidence = r.evidence;
        memory = r.memory;
      }
      return state['gone'];
    };
    const at11 = (audience: 'all' | 'current'): State => ({ gone: report({ day: 11, audience, amount: 500, id: 'old' }).rows[0]!.arrears });

    it('an ended lease is not cleared by a later sweep that holds no report of its series', () => {
      const s1: Rep = { day: 12, audience: 'current', id: 'c12' };
      const s2: Rep = { day: 14, audience: 'current', id: 'o14', other: true };
      expect(after([s1, s2], at11('current'))?.d30).toBe(500);
      expect(chain([[s1], [s2]], at11('current'))?.d30).toBe(500);
    });

    it('of two same-date files that disagree, the second never replaces the first, higher or lower', () => {
      const a: Rep = { day: 20, audience: 'all', id: 'a', amount: 100 };
      const b: Rep = { day: 20, audience: 'all', id: 'b', amount: 200 };
      // Together they write nothing. Apart, the first was undisputed when it arrived and stays, flagged; nothing is
      // restored from before the date (Gabriel, 2026-12-14: hold, don't combine).
      const ends = [after([a, b], at11('all')), chain([[a], [b]], at11('all')), chain([[b], [a]], at11('all'))].map((x) => x?.d30);
      expect(ends).toEqual([500, 100, 200]);
      const second = sweep([b], { gone: report(a).rows[0]!.arrears });
      expect([second.changed['gone'], second.conflicts.map((c) => [c.leaseId, c.onFile])]).toEqual([undefined, [['gone', true]]]);
    });

    // Scoped review wf_4046eb9f-5e2: a review row or an owing SKIP row holds across sweeps, as in one sweep.
    it.each([
      ['a review row', { review: true }],
      ['an owing SKIP row naming the lease', { skip: true }],
    ] as Array<[string, Partial<Rep>]>)('%s on one file holds the lease when a clean file of that date arrives in a later sweep', (_name, mark) => {
      const start = at11('all');
      const a: Rep = { day: 20, audience: 'all', id: 'a', ...mark };
      const c: Rep = { day: 20, audience: 'all', id: 'c' };
      expect([after([a, c], start)?.d30, chain([[a], [c]], start)?.d30]).toEqual([500, 500]);
      // A newer whole report of the series settles it.
      expect(chain([[a], [c], [{ day: 25, audience: 'all', id: 'n' }]], start)?.d30).toBe(0);
    });

    // Scoped review wf_22abe9a0-fd5: a hold lapses only on a newer report that could have proved the lease paid.
    it('a newer current-tenants report does not lapse a review-row hold on a lease an all-tenants report stamped', () => {
      const x: Rep = { day: 20, audience: 'current', id: 'x', review: true };
      const z: Rep = { day: 25, audience: 'current', id: 'z' };
      const w: Rep = { day: 20, audience: 'all', id: 'w' };
      expect([after([x, z, w], at11('all'))?.d30, chain([[x, z], [w]], at11('all'))?.d30]).toEqual([500, 500]);
    });

    // Scoped review wf_feccfa9f-a59: one holding rule inside a sweep and between sweeps.
    it('within one sweep, a newer current-tenants report does not lift an all-tenants report\'s owing SKIP hold', () => {
      const a: Rep = { day: 20, audience: 'all', id: 'a', skip: true };
      const z: Rep = { day: 25, audience: 'current', id: 'z' };
      expect([after([a, z], at11('all'))?.d30, chain([[a], [z]], at11('all'))?.d30]).toEqual([500, 500]);
    });

    it('an undated owing SKIP row holds the lease against a dated clear, as an undated review row does', () => {
      const u: Rep = { day: null, audience: 'all', id: 'u', skip: true };
      const c: Rep = { day: 20, audience: 'all', id: 'c' };
      expect([after([u, c], at11('all'))?.d30, after([{ ...u, skip: false, review: true }, c], at11('all'))?.d30]).toEqual([500, 500]);
    });

    it('an undated report with a review row or an owing SKIP row is named to stay in the inbox', () => {
      const held = sweep([{ day: null, audience: 'all', id: 'u', review: true }, { day: null, audience: 'all', id: 's', other: true, skip: true }, { day: null, audience: 'all', id: 'c' }]);
      expect(held.undatedHolds).toEqual(['Other Delinquency [All tenants, fs.xls].xls', 'Sample Delinquency [All tenants, fu.xls].xls']);
    });

    it('an owing SKIP row of another series holds the lease against a same-date clear in a later sweep', () => {
      const q: Rep = { day: 14, audience: 'current', id: 'q', other: true, skip: true };
      const p: Rep = { day: 14, audience: 'all', id: 'p' };
      expect([after([q, p], at11('all'))?.d30, chain([[q], [p]], at11('all'))?.d30]).toEqual([500, 500]);
    });

    it('re-importing the file that raised a same-date doubt does not lower the balance', () => {
      const a: Rep = { day: 20, audience: 'all', id: 'a', amount: 300 };
      const b: Rep = { day: 20, audience: 'all', id: 'b', amount: 100 };
      expect(chain([[a], [b], [b]], at11('all'))?.d30).toBe(300);
    });

    it('a corrected re-export of one doubting file does not unfreeze a lease another same-date file still doubts', () => {
      const au: Rep = { day: 20, audience: 'all', id: 'a', untied: true };
      const bu: Rep = { day: 20, audience: 'all', id: 'b', untied: true };
      const afix: Rep = { day: 20, audience: 'all', id: 'a', amount: 50 };
      expect([chain([[au, bu], [afix]], at11('all'))?.d30, chain([[bu, au], [afix]], at11('all'))?.d30]).toEqual([500, 500]);
    });
  });

  it('one sweep ends where one sweep per date would, in any file order, unless a later row of the sweep undid a clear, or the separate sweeps hold a higher balance', () => {
    let seed = 7;
    const rnd = (n: number): number => (seed = (seed * 48271) % 2147483647) % n;
    const key = (a: TenantArrears | undefined): string => JSON.stringify(a ?? null, (_k, v: unknown) => (v instanceof Date ? v.toISOString() : v));
    let same = 0;
    let kept = 0;
    let held = 0;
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
      // A date's reports sometimes arrive in two sweeps: first the ones that hold or list the lease, then a clean
      // report that does neither (wf_4046eb9f-5e2: a hold must outlast its own sweep). The reverse order, a later
      // same-date file disputing what an earlier sweep wrote or cleared, flags the lease but keeps what was
      // written: the declared cost of "hold, don't combine".
      const batches: Rep[][] = [];
      for (const day of [12, 13, 14, 15, 16]) {
        const now = reps.filter((r) => r.day === day);
        if (now.length === 0) continue;
        const clean = now.filter((n) => n.amount === undefined && !n.review && !n.skip && !n.skipPast && !n.untied && !n.unresolved);
        const last = clean[clean.length - 1];
        if (now.length > 1 && last !== undefined && rnd(2) === 0) batches.push(now.filter((n) => n !== last), [last]);
        else batches.push(now);
      }
      for (const now of batches) {
        const day = now[0]!.day;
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
      const owed = (a: TenantArrears | undefined): number => (a ? a.d30 + a.d60 + a.d90 + a.d90plus : 0);
      if (key(once) === key(state['gone'])) same++;
      else if (undone) {
        kept++;
        // The exception: a later row undid the clear, so the sweep ends on the balance from before it.
        expect(key(once), JSON.stringify(reps)).toBe(key(beforeClear));
      } else {
        // Separate sweeps combine nothing but doubts and listings, so they may hold a balance one sweep settles;
        // they never end lower (a different stamp on the same amount included).
        held++;
        expect(owed(state['gone']), JSON.stringify(reps)).toBeGreaterThanOrEqual(owed(once));
      }
    }
    expect([same > 5900, kept > 0, held < 40]).toEqual([true, true, true]);
  });
});
