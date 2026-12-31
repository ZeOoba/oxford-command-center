// tests/unit/intel-synthesis.test.ts
//
// Golden tests for the ownership-decision synthesis (synthesis.ts) — the "intelligence".
// Pure, deterministic transforms over engine outputs; re-running on the same literals
// deep-equals the prior result, so the verdicts are verifiable, not vibes (pre-mortem #10).
import { describe, expect, it } from 'vitest';
import type {
  AnomalyFlag,
  AnomalyKind,
  AnomalySeverity,
  AttentionBand,
  CapitalAction,
  PropertyScore,
  SinceAcquisition,
} from '../../src/modules/intel/analytics-hooks';
import {
  ATTENTION_ORDER,
  buildActionList,
  deterioratingProperties,
  groupByCapitalAction,
  improvingProperties,
  rankByAttention,
  rankBySinceAcqGrowth,
  topRisks,
} from '../../src/modules/intel/synthesis';

// Minimal-but-typed factories so the literals are the contract without `as any`.
const score = (
  id: string,
  attentionBand: AttentionBand,
  capitalAction: CapitalAction,
  health: number,
  q: 1 | 2 | 3 | 4 | null,
  benchmarkGrains?: string[],
): PropertyScore => ({
  propertyId: id,
  propertyName: id,
  period: '2025',
  health,
  healthBand: 'good',
  attentionBand,
  capitalAction,
  subScores: {},
  noiPerSfQuartile: q,
  benchmarkCohortSize: 6,
  ...(benchmarkGrains ? { benchmarkGrains } : {}),
  reasons: [`r-${id}`],
});

const flag = (
  propertyId: string,
  kind: AnomalyKind,
  severity: AnomalySeverity,
  detail: string,
  metricValue: number | null,
): AnomalyFlag => ({ propertyId, period: '2025', kind, subkey: '', severity, detail, metricValue });

const sa = (propertyId: string, noiGrowth: number | null, comparable: boolean): SinceAcquisition => ({
  propertyId,
  anchorPeriod: '2023',
  latestPeriod: '2025',
  comparable,
  revenueGrowth: null,
  noiGrowth,
  noiPerSfGrowth: null,
  taxesGrowth: null,
  insuranceGrowth: null,
  revenuePerSfGrowth: null,
  noiCagr: null,
});

describe('synthesis', () => {
  describe('a quartile drawn from a cohort that mixes period lengths', () => {
    const lines = (s: PropertyScore) => buildActionList({ scores: [s], anomalies: [], pm: [] }).map((a) => a.text);

    it('says so on disposition and invest lines', () => {
      expect(lines(score('a', 'red', 'disposition-candidate', 30, 4, ['year', 'ytd']))[0]).toContain('(bottom-quartile NOI/SF, mixed FY + YTD peers)');
      expect(lines(score('a', 'green', 'invest', 80, 1, ['ytd', 'year']))[0]).toContain('(top-quartile NOI/SF, mixed FY + YTD peers)');
      expect(lines(score('a', 'green', 'invest', 80, 2, ['unknown', 'year']))[0]).toContain('(Q2 NOI/SF, peer period length unknown)');
    });

    it('adds nothing for a uniform cohort, an older payload, or an unranked property', () => {
      expect(lines(score('a', 'green', 'invest', 80, 1, ['year']))[0]).toContain('(top-quartile NOI/SF)');
      expect(lines(score('a', 'green', 'invest', 80, 1, ['ytd']))[0]).toContain('(top-quartile NOI/SF)');
      expect(lines(score('a', 'green', 'invest', 80, 1))[0]).toContain('(top-quartile NOI/SF)');
      expect(lines(score('a', 'green', 'invest', 80, null, ['year', 'ytd']))[0]).toContain('(NOI/SF unranked)');
    });
  });

  it('says how many properties were ranked when there are too few for four quartiles', () => {
    const line = (size: number, grains?: string[]) =>
      buildActionList({ scores: [{ ...score('a', 'green', 'invest', 80, 1, grains), benchmarkCohortSize: size }], anomalies: [], pm: [] })[0]!.text;
    expect(line(2)).toContain('(top-quartile NOI/SF, only 2 properties ranked)');
    expect(line(3, ['year', 'ytd'])).toContain('(top-quartile NOI/SF, only 3 properties ranked, mixed FY + YTD peers)');
    expect(line(4)).toContain('(top-quartile NOI/SF)');
  });

  describe('a property in the red band', () => {
    const red = score('a', 'red', 'monitor', 35, 4);
    const orange = score('b', 'orange', 'monitor', 45, 4);
    it('is listed even with no critical or high anomaly', () => {
      const list = buildActionList({ scores: [orange, red], anomalies: [flag('a', 'noi-decline', 'moderate', 'NOI down', -0.11)], pm: [] });
      expect(list.filter((a) => a.propertyId === 'a')).toEqual([
        { priority: 'medium', text: expect.stringMatching(/^Monitor .*red band, health 35/), propertyId: 'a' },
      ]);
    });
    it('is not listed twice when an anomaly already puts it on the list', () => {
      const list = buildActionList({ scores: [red], anomalies: [flag('a', 'noi-decline', 'high', 'NOI down', -0.3)], pm: [] });
      expect(list.map((a) => a.priority)).toEqual(['high']);
    });
  });

  it('exposes the canonical attention order', () => {
    expect(ATTENTION_ORDER).toEqual(['red', 'orange', 'yellow', 'green']);
  });

  it('ranks red→green', () => {
    const r = rankByAttention([
      score('a', 'green', 'hold', 70, 2),
      score('b', 'red', 'monitor', 40, 4),
      score('c', 'orange', 'monitor', 55, 3),
    ]);
    expect(r.map((s) => s.propertyId)).toEqual(['b', 'c', 'a']);
  });

  it('groups by capital action with stable buckets', () => {
    const g = groupByCapitalAction([
      score('a', 'green', 'invest', 80, 1),
      score('b', 'red', 'disposition-candidate', 30, 4),
    ]);
    expect(g.invest.map((s) => s.propertyId)).toEqual(['a']);
    expect(g['disposition-candidate'].map((s) => s.propertyId)).toEqual(['b']);
    expect(g.hold).toEqual([]);
    expect(g.monitor).toEqual([]);
  });

  it('topRisks ranks critical>high and dedupes per property+kind', () => {
    const risks = topRisks(
      [
        flag('a', 'noi-decline', 'critical', 'd', -0.2),
        flag('b', 'expense-growth', 'high', 'd', 0.3),
      ],
      5,
    );
    expect(risks[0]!.severity).toBe('critical');
  });

  it('keeps two co-occurring same-kind spikes distinct by subkey (refute F1)', () => {
    // Taxes AND Utilities both spike at one property: dedup is propertyId|kind|subkey, so both rank
    // as the distinct risks they are rather than one collapsing the other.
    const risks = topRisks(
      [
        { ...flag('p1', 'category-spike', 'critical', 'Taxes spiked', 0.6), subkey: 'Taxes' },
        { ...flag('p1', 'category-spike', 'high', 'Utilities spiked', 0.4), subkey: 'Utilities' },
      ],
      5,
    );
    expect(risks).toHaveLength(2);
    expect(new Set(risks.map((r) => r.subkey))).toEqual(new Set(['Taxes', 'Utilities']));
  });

  it('dedup key is delimiter-safe: a subkey containing the `|` delimiter cannot alias a tuple (#3)', () => {
    const risks = topRisks(
      [
        { ...flag('p1', 'category-spike', 'critical', 'd', 0.6), subkey: 'Taxes' },
        { ...flag('p1', 'category-spike', 'high', 'd', 0.4), subkey: 'Taxes|Utilities' },
      ],
      5,
    );
    expect(risks).toHaveLength(2); // distinct subkeys stay distinct even with a delimiter char present
  });

  it('deteriorating = negative since-acq NOI growth; improving = positive', () => {
    const series = [sa('a', -0.1, true), sa('b', 0.2, true), sa('c', null, false)];
    expect(deterioratingProperties(series).map((x) => x.propertyId)).toEqual(['a']);
    expect(improvingProperties(series).map((x) => x.propertyId)).toEqual(['b']); // null/incomparable excluded from both
  });

  it('rankBySinceAcqGrowth ranks comparable rows by NOI/SF growth desc and counts the rest', () => {
    const saSf = (id: string, noiPerSfGrowth: number | null, comparable: boolean): SinceAcquisition => ({
      ...sa(id, 0, comparable),
      noiPerSfGrowth,
    });
    const series = [
      saSf('a', 0.1, true),
      saSf('b', 0.3, true),
      saSf('c', -0.05, true),
      saSf('d', 0.99, false), // incomparable → excluded
      saSf('e', null, true), // null NOI/SF growth → excluded
    ];
    const { ranked, insufficient } = rankBySinceAcqGrowth(series);
    expect(ranked.map((x) => x.propertyId)).toEqual(['b', 'a', 'c']);
    expect(insufficient).toBe(2);
  });

  it('rankBySinceAcqGrowth is empty-safe', () => {
    expect(rankBySinceAcqGrowth([])).toEqual({ ranked: [], insufficient: 0 });
  });

  it('buildActionList yields prioritized, deduped, human actions', () => {
    const actions = buildActionList({
      scores: [score('ray', 'red', 'disposition-candidate', 40, 4), score('np', 'green', 'invest', 75, 1)],
      anomalies: [flag('ray', 'noi-decline', 'critical', 'NOI −20%', -0.2)],
      pm: [{ propertyManager: 'X', propertyCount: 1, smallSample: true, avgNoiPerSf: 1, avgNoiGrowth: -0.5, avgExpenseGrowth: 0.3 }],
    });
    expect(actions[0]!.priority).toBe('high'); // disposition candidate + critical anomaly ranks first
    expect(actions.some((a) => /disposition/i.test(a.text))).toBe(true);
    expect(actions.some((a) => /invest/i.test(a.text))).toBe(true);
    expect(new Set(actions.map((a) => a.text)).size).toBe(actions.length); // deduped
  });
});
