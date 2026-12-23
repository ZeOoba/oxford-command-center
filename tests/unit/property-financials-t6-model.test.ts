// tests/unit/property-financials-t6-model.test.ts — T6 of
// docs/superpowers/plans/2026-10-05-property-financials-module.md. View-model of the Levers,
// Watchlist and Evaluation views (src/modules/property-financials/model.ts) on the REAL dataset.
// Expected values are recomputed here from the raw dataset, not by calling the function under test.
import { describe, expect, it } from 'vitest';
import { OPEX_CATEGORIES, PF_INSIGHT_TYPES, PF_MONTHLY_ENTITY_IDS, PF_SEVERITIES, type PfInsight, type PfMonthlyProperty } from '@contracts/property-financials';
import { evaluationResults } from '@analytics/property-financials/metrics';
import { EVALUATION_TEST_IDS, THRESHOLDS, ragStatus, type EvaluationTestId, type EvaluationThreshold } from '@analytics/property-financials/thresholds';
import {
  WATCHLIST_ALL,
  WATCHLIST_MOVER_RULES,
  evaluationMatrix,
  filterWatchlist,
  impactTone,
  leverInsights,
  runRateRows,
  scorecardRows,
  topOpexMovers,
  watchlistPropertyOptions,
} from '../../src/modules/property-financials/model';
import { loadDataset } from './property-financials-helpers';

const D = loadDataset();
const SEV = { High: 0, Medium: 1, Low: 2 } as const;
// Literal routing (v07 adds Lease to the levers, Tax and Capital to the cost watchlist).
const LEVER_TYPES = new Set(['Revenue', 'Recovery', 'Lease']);
const COST_TYPES = new Set(['Expense', 'Tax', 'Capital']);

describe('insight routing: every contract insight type has a portfolio view', () => {
  it('each PF_INSIGHT_TYPES value goes to exactly one of Levers / Watchlist', () => {
    for (const t of PF_INSIGHT_TYPES) expect(Number(LEVER_TYPES.has(t)) + Number(COST_TYPES.has(t)), t).toBe(1);
    const mk = (type: PfInsight['type']): PfInsight => ({ ...D.insights[0]!, id: `X-${type.length}`, type, severity: 'Low', property: 'Portfolio' });
    for (const t of PF_INSIGHT_TYPES) {
      const i = mk(t);
      const inLevers = leverInsights([i]).length;
      const inWatch = filterWatchlist([i], { property: WATCHLIST_ALL, severity: WATCHLIST_ALL }).length;
      expect([inLevers, inWatch], t).toEqual(LEVER_TYPES.has(t) ? [1, 0] : [0, 1]);
    }
  });

  it('impactTone: only Expense states impact as a cost (positive = money out); every other type is a signed NOI effect', () => {
    const mk = (type: PfInsight['type'], v: number | null): PfInsight => ({ ...D.insights[0]!, type, annual_impact_usd: v });
    for (const t of PF_INSIGHT_TYPES) {
      expect(impactTone(mk(t, 1000)), t).toBe(t === 'Expense' ? 'neg' : 'pos');
      expect(impactTone(mk(t, -1000)), t).toBe(t === 'Expense' ? 'pos' : 'neg');
      expect(impactTone(mk(t, null)), t).toBe('mut');
    }
  });

  it('impactTone on the dataset: a Capital reserve need (stated negative) reads negative, as in the reference artifact', () => {
    const capital = D.insights.filter((i) => i.type === 'Capital' && i.annual_impact_usd !== null && i.annual_impact_usd !== 0);
    expect(capital.length).toBeGreaterThan(0);
    for (const i of capital) expect(impactTone(i), i.id).toBe(i.annual_impact_usd! < 0 ? 'neg' : 'pos');
    expect(capital.some((i) => i.annual_impact_usd! < 0 && impactTone(i) === 'neg')).toBe(true);
  });
});

describe('Levers: revenue + recovery + lease items', () => {
  it('only Revenue, Recovery and Lease insights, severity then |impact| (unknown impact last in band)', () => {
    const got = leverInsights(D.insights);
    const want = D.insights.filter((i) => LEVER_TYPES.has(i.type));
    expect(new Set(got.map((i) => i.id))).toEqual(new Set(want.map((i) => i.id)));
    for (let k = 1; k < got.length; k++) {
      const a = got[k - 1]!;
      const b = got[k]!;
      expect(SEV[a.severity] <= SEV[b.severity]).toBe(true);
      const abs = (x: number | null) => (x === null ? -1 : Math.abs(x)); // an unknown impact sorts last in its band
      if (a.severity === b.severity) expect(abs(a.annual_impact_usd) >= abs(b.annual_impact_usd)).toBe(true);
    }
  });
});

describe('Levers: base-rent run-rate rows', () => {
  it('one row per PM asset; Q3 values = mean(Jul..Sep) x 12 from the monthly cube; n/m with a reason', () => {
    const rows = runRateRows(D);
    // buildings only: the solar entity has no base rent to run-rate
    expect(rows.map((r) => r.id)).toEqual(PF_MONTHLY_ENTITY_IDS.filter((id) => id !== '1851 South Club Solar'));
    for (const r of rows) {
      const cube = D.monthly[r.id];
      for (const y of [2024, 2025, 2026] as const) {
        const ms = ['07', '08', '09'].map((m) => cube[`${y}-${m}`]?.base_rent);
        const cell = r.q3[y];
        if (ms.some((v) => v === undefined)) {
          expect(cell.value, `${r.id} ${y}`).toBeNull();
          expect(cell.reason).toMatch(new RegExp(`Jul-Sep ${y}`));
        } else {
          expect(cell.value).toBeCloseTo(((ms[0]! + ms[1]! + ms[2]!) / 3) * 12, 6);
        }
      }
      // A zero prior base (the solar entity carries no base rent) is n/m, never a percent.
      if (r.q3[2025].value !== null && r.q3[2026].value !== null && r.q3[2025].value > 0) expect(r.yoy2026.value).toBeCloseTo(r.q3[2026].value! / r.q3[2025].value! - 1, 10);
      else expect(r.yoy2026.reason).toBeTruthy();
    }
    // Livingston has no 2024/2025 Q3 (lease-up): both changes n/m.
    const l = rows.find((r) => r.id === '3883 Livingston')!;
    expect(l.yoy2025.value).toBeNull();
    expect(l.yoy2026.value).toBeNull();
  });
});

describe('Watchlist filters', () => {
  it('property options: All + each cost item property once, in dataset order', () => {
    const want = [WATCHLIST_ALL, ...new Set(D.insights.filter((i) => COST_TYPES.has(i.type)).map((i) => i.property))];
    expect(watchlistPropertyOptions(D.insights)).toEqual(want);
  });

  it('All/All = every cost item (Expense, Tax, Capital), severity then |impact| descending', () => {
    const got = filterWatchlist(D.insights, { property: WATCHLIST_ALL, severity: WATCHLIST_ALL });
    expect(got.length).toBe(D.insights.filter((i) => COST_TYPES.has(i.type)).length);
    expect(got.every((i) => COST_TYPES.has(i.type))).toBe(true);
    for (let k = 1; k < got.length; k++) {
      const a = got[k - 1]!;
      const b = got[k]!;
      const abs = (x: number | null) => (x === null ? -1 : Math.abs(x)); // an unknown impact sorts last in its band
      expect(SEV[a.severity] < SEV[b.severity] || (a.severity === b.severity && abs(a.annual_impact_usd) >= abs(b.annual_impact_usd))).toBe(true);
    }
  });

  it('property and severity filters compose; a combination with nothing returns []', () => {
    for (const sev of PF_SEVERITIES) {
      const got = filterWatchlist(D.insights, { property: 'Portfolio', severity: sev });
      expect(got.map((i) => i.id).sort()).toEqual(D.insights.filter((i) => COST_TYPES.has(i.type) && i.property === 'Portfolio' && i.severity === sev).map((i) => i.id).sort());
    }
    expect(filterWatchlist(D.insights, { property: 'No Such Property', severity: 'High' })).toEqual([]);
  });
});

describe('Watchlist: largest account movers', () => {
  it('opex accounts only, all PM assets, |delta| > $2,500, top 24 by |delta|', () => {
    expect(WATCHLIST_MOVER_RULES).toMatchObject({ minAbsDelta: 2500, limit: 24 });
    const all: Array<{ id: string; delta: number; category: string }> = [];
    // F2: 3883 Livingston's YTD25 is partial (5 of 11 months), so its movers are no YoY and are left out;
    // v07: the transcribed category-level series (Northwood, solar) are left out too.
    const out = new Set(['3883 Livingston', '2203-2207 Northwood', '1851 South Club Solar']);
    for (const id of PF_MONTHLY_ENTITY_IDS) if (!out.has(id)) for (const m of D.account_movers[id].YTD26_vs_YTD25) all.push({ id, delta: m.delta, category: m.category });
    const want = all.filter((x) => Math.abs(x.delta) > 2500 && (OPEX_CATEGORIES as readonly string[]).includes(x.category)).sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta)).slice(0, 24);
    const got = topOpexMovers(D).rows;
    expect(got).toHaveLength(24);
    expect(got.map((g) => [g.entity, g.mover.delta])).toEqual(want.map((w) => [w.id, w.delta]));
    expect(new Set(got.map((g) => g.entity)).size).toBeGreaterThan(1);
  });

  it('the dollar floor and the limit come from the rules object', () => {
    expect(topOpexMovers(D, { ...WATCHLIST_MOVER_RULES, limit: 5 }).rows).toHaveLength(5);
    const big = topOpexMovers(D, { ...WATCHLIST_MOVER_RULES, minAbsDelta: 20_000, limit: 100 }).rows;
    expect(big.every((g) => Math.abs(g.mover.delta) > 20_000)).toBe(true);
  });
});

describe('Evaluation matrix = calc-lib outputs', () => {
  it('one row per building with a monthly series (v07: + Northwood, solar excluded) x eight tests; every cell status === ragStatus(evaluationResults)', () => {
    const m = evaluationMatrix(D);
    expect(m.map((r) => r.id)).toEqual(PF_MONTHLY_ENTITY_IDS.filter((id) => id !== '1851 South Club Solar'));
    // Northwood's transcribed series has no contra-revenue line: n/m with the reason, never a green 0%
    const nw = m.find((r) => r.id === '2203-2207 Northwood')!;
    expect(nw.cells.contraRevenue.status).toBe('n');
    expect(nw.cells.contraRevenue.result.reason).toMatch(/no contra-revenue line/);
    for (const row of m) {
      const res = evaluationResults(D.properties[row.id] as PfMonthlyProperty, D.meta.periods, D.monthly[row.id]);
      for (const t of EVALUATION_TEST_IDS) {
        expect(row.cells[t].result).toEqual(res[t]);
        expect(row.cells[t].status).toBe(ragStatus(t, res[t].value));
      }
    }
  });

  it('a cloned config with a moved boundary changes exactly that column', () => {
    const clone = structuredClone(THRESHOLDS) as Record<EvaluationTestId, EvaluationThreshold>;
    // just above the smallest green margin in this dataset, so the column really moves on any dataset
    const greens = evaluationMatrix(D)
      .map((r) => r.cells.noiMargin.result.value)
      .filter((v): v is number => v !== null && v >= THRESHOLDS.noiMargin.green);
    expect(greens.length).toBeGreaterThan(0);
    clone.noiMargin = { ...clone.noiMargin, green: Math.min(...greens) + 1e-9 };
    const a = evaluationMatrix(D);
    const b = evaluationMatrix(D, clone);
    let moved = 0;
    for (let i = 0; i < a.length; i++) {
      for (const t of EVALUATION_TEST_IDS) {
        const changed = a[i]!.cells[t].status !== b[i]!.cells[t].status;
        if (t !== 'noiMargin') expect(changed).toBe(false);
        else if (changed) moved++;
      }
    }
    expect(moved).toBeGreaterThan(0);
  });
});

describe('Scorecard: the solar entity has no recovery or management-fee line', () => {
  it('no building SF -> recovery and mgmt fee are n/m with a reason, never a measured 0%', () => {
    const rows = scorecardRows(D);
    for (const r of rows) {
      if (r.kind !== 'monthly') continue;
      if (D.sf[r.id as keyof typeof D.sf].sf === null) {
        expect(r.recovery.value, r.id).toBeNull();
        expect(r.mgmtFee.value, r.id).toBeNull();
        expect(r.recovery.reason).toMatch(/no building SF/);
      }
    }
    expect(rows.some((r) => r.id === '1851 South Club Solar' && r.recovery.value === null)).toBe(true);
  });
});
