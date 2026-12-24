// server/ai/warehouse-tools.ts
//
// Ask over the warehouse: read-only agent tools on Spine B (P&L ledger history, benchmarks, property
// scores, manager scorecards) and the warehouse registers (tax, insurance, property condition,
// acquisition scores). SERVER-ONLY: imports better-sqlite3 engines, so server/ai/agent.ts must never
// import it. server/index.ts injects the toolset into runAgent (same shape as docSearch); on the
// Cloudflare mirror it is absent and the tools are not offered to the model at all.
//
// Rules this file keeps:
//  - NO MATH. Every figure comes from the same engine the screen uses; this file selects and labels.
//  - READ-ONLY CONNECTION per call. buildInsuranceAnalysis writes data-quality flags as a (fail-open)
//    side effect; a question to the assistant must never write, so the handle itself refuses.
//  - SYNCHRONOUS. runAgent computes these from the live-roster-tightened snapshot with no await before
//    the next request (see its two-phase loop).
//  - BASIS ON EVERY RESULT. Ledger figures are 100%-basis; snapshot figures are Oxford-share.
//  - FAIL CLOSED on deals. See visibleCandidate.
//  - NO CoStar rows: the lease-market tables are licensed and deliberately have no tool here.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PortfolioSnapshot } from '../../src/contracts/index';
import { NumericMetricKey, type PeriodMetrics } from '../../src/contracts/warehouse';
import { fmtPct } from '../../src/analytics/format';
import { applyPcaOverlay, STALE_BEFORE_YEAR, type PcaOverlay } from '../../src/analytics/pca-intelligence';
import { buildClockRows, type ExtraAssetFact } from '../../src/analytics/asset-clock';
import { openWarehouseReadOnly, type WarehouseDb } from '../warehouse/db';
import { propertyPeriodMetrics } from '../warehouse/metrics';
import { growthSeries, sinceAcquisition } from '../warehouse/growth';
import { decomposeNoiChange, noiImpactByCategory } from '../warehouse/drivers';
import { benchmarkMetric, pmScorecards, rankProperties } from '../warehouse/benchmarks';
import { scoreProperties } from '../warehouse/scores';
import { detectAnomalies } from '../warehouse/anomalies';
import { buildTaxAnalysis } from '../warehouse/tax-analysis';
import { buildInsuranceAnalysis } from '../warehouse/insurance-analysis';
import { buildPropertyConditionReport } from '../warehouse/property-condition';
import { loadRatifiedRct, loadRatifiedRuleset } from '../warehouse/acquisition';
import { classifyLatestScore, liveScoringRegime, type LiveScoringRegime } from '../warehouse/acq-score-freshness';
import { hasDealsPipelineFailure } from '../sources/notion-deals';
import { referenceDate } from '../config';
import { streetMatcher, type StreetMatcher } from './confidential-street';
import { confidentialScope, REDACTED_DETAIL, type EntityRefLite, type ToolResult, type WarehouseToolContext, type WarehouseToolset } from './tools';

const LEDGER_BASIS =
  'Property P&L ledger (warehouse), 100% of the property, not Oxford-share. Do not add to or compare with snapshot NOI, which is Oxford-share. ' +
  'Capex, tenant improvements and leasing costs are not in NOI. grain "ytd" is a partial year; two ytd periods can cover different months.';

const PROPERTY_QUERY = { type: 'string', description: 'Property name, address or id fragment, e.g. "rarig". Omit for all properties.' };
const YEAR = { type: 'string', description: 'Four-digit year, e.g. "2025".' };

export const WAREHOUSE_TOOL_DEFS: WarehouseToolset['defs'] = [
  {
    name: 'get_property_financials',
    description: 'Historical P&L from the warehouse ledger: revenue, opex, NOI, margins, per-SF figures, growth, by period. With a property: its full history with expense categories. Without: the latest full year for every property. 100%-basis.',
    input_schema: { type: 'object', properties: { property: PROPERTY_QUERY } },
  },
  {
    name: 'get_noi_drivers',
    description: 'Why a property\'s NOI changed between two years: the change by revenue and expense category, largest first. Defaults to the two latest full years.',
    input_schema: { type: 'object', properties: { property: PROPERTY_QUERY, from: YEAR, to: YEAR }, required: ['property'] },
  },
  {
    name: 'get_property_benchmarks',
    description: 'Rank the owned properties against each other on one metric for one year, with median and quartiles. This is the own-portfolio cohort, not a market benchmark.',
    input_schema: { type: 'object', properties: { metric: { type: 'string', enum: [...NumericMetricKey.options] }, period: YEAR }, required: ['metric'] },
  },
  {
    name: 'get_property_health',
    description: 'Rules-engine health score, attention band, advisory capital action, the reasons, and P&L anomalies for owned properties.',
    input_schema: { type: 'object', properties: { property: PROPERTY_QUERY } },
  },
  {
    name: 'get_manager_scorecards',
    description: 'Property manager comparison: average NOI per SF, NOI growth and expense growth across the properties each one manages.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'get_deal_scores',
    description: 'Acquisition engine scores (composite, verdict, tier, reasons) for candidates, with a freshness state. A score that is not current is a past result, never a live verdict.',
    input_schema: { type: 'object', properties: { query: { type: 'string', description: 'Address or county fragment.' } } },
  },
  {
    name: 'get_property_tax',
    description: 'Property tax assessments, appeals and advisory appeal opportunities.',
    input_schema: { type: 'object', properties: { property: PROPERTY_QUERY } },
  },
  {
    name: 'get_insurance',
    description: 'Insurance policies: carrier, premium, insured value, expiry, and premium above the own-book median.',
    input_schema: { type: 'object', properties: { property: PROPERTY_QUERY } },
  },
  {
    name: 'get_property_condition',
    description: 'Property condition: consultant repair and reserve estimates, components coming due, warranties, contractor quotes, open items.',
    input_schema: { type: 'object', properties: { property: PROPERTY_QUERY } },
  },
];

const LABELS: Record<string, string> = {
  get_property_financials: 'reading P&L history',
  get_noi_drivers: 'breaking down the NOI change',
  get_property_benchmarks: 'benchmarking properties',
  get_property_health: 'reading property scores',
  get_manager_scorecards: 'comparing managers',
  get_deal_scores: 'reading deal scores',
  get_property_tax: 'reading tax assessments',
  get_insurance: 'reading insurance policies',
  get_property_condition: 'reading property condition',
};

const MAX_PERIODS = 12;
const MAX_ROWS = 25;

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
/** Lowercase words only, so "E. 5th Ave" and "e 5th ave" match. */
const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
/** `q` starts at a word: "10 alpha" matches "10 Alpha Rd", never "110 Alpha Rd". Both sides normalized. */
const named = (field: string | null, q: string): boolean => ` ${norm(field ?? '')}`.includes(` ${q}`);
const usd = (n: number | null | undefined): number | null => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n) : null);
const psf = (n: number | null | undefined): number | null => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 100) / 100 : null);
const cap = <T>(rows: T[], n = MAX_ROWS): { rows: T[]; truncated?: string } =>
  rows.length > n ? { rows: rows.slice(0, n), truncated: `showing ${n} of ${rows.length}` } : { rows };

interface Run {
  db: WarehouseDb;
  input: Record<string, unknown>;
  ctx: WarehouseToolContext;
}
interface MasterRow { id: string; name: string; address: string | null }

const masterRows = (db: WarehouseDb): MasterRow[] =>
  db.prepare('SELECT id, name, address FROM property_master ORDER BY name, id').all() as MasterRow[];

/** Ids of the properties `query` names, or an error result. null = no query, i.e. every property. */
function selectProperties(r: Run): { ids: Set<string> | null } | { error: ToolResult } {
  const raw = str(r.input.property);
  if (!raw) return { ids: null };
  const q = norm(raw);
  const all = masterRows(r.db);
  const hit = q === '' ? [] : all.filter((p) => [p.id, p.name, p.address].some((f) => named(f, q)));
  if (hit.length === 0) {
    return { error: { data: { error: `No warehouse property matches "${raw}".`, properties: all.map((p) => p.name) }, refs: [] } };
  }
  return { ids: new Set(hit.map((p) => p.id)) };
}

/** Matched properties with nothing on file, so a partial answer says it is partial. */
function without(r: Run, ids: Set<string> | null, have: { has(id: string): boolean }, key = 'noHistoryFor'): Record<string, unknown> {
  const missing = masterRows(r.db).filter((p) => (!ids || ids.has(p.id)) && !have.has(p.id)).map((p) => p.name);
  return missing.length > 0 ? { [key]: missing } : {};
}

const ESCROW_CAVEAT = 'Tax or insurance paid from lender escrow is not booked as an expense, so NOI reads high by about this much.';
/** `share` scales the gap to match an Oxford-share NOI (same rule as src/modules/intel/escrow-gap.ts). */
const escrow = (m: PeriodMetrics | undefined, share = 1): Record<string, unknown> =>
  (m?.escrowNotInNoi ? { noiOverstatedByAboutUsd: usd(m.escrowNotInNoi * share), noiCaveat: ESCROW_CAVEAT } : {});
const grainOf = (m: PeriodMetrics): string => `${m.period} (${m.grainHint ?? 'unknown'})`;

/** The two rows behind the latest comparable growth figure: what the score and scorecard engines compare. */
function growthPair(series: PeriodMetrics[]): [PeriodMetrics, PeriodMetrics] | null {
  const at = growthSeries(series).filter((g) => g.comparable).at(-1)?.period;
  const i = series.findIndex((m) => m.period === at);
  return i > 0 ? [series[i - 1]!, series[i]!] : null;
}

/** Set when either side of a growth comparison has unbooked escrow bills, so the change may be bookkeeping. */
function growthEscrow(pair: [PeriodMetrics, PeriodMetrics] | null): Record<string, unknown> {
  if (!pair || !pair.some((m) => m.escrowNotInNoi)) return {};
  return {
    growthCaveat: 'Tax or insurance was paid from lender escrow and not booked in at least one of the compared periods, so the change in NOI or expenses may be a booking change, not performance.',
    notBookedUsd: Object.fromEntries(pair.map((m) => [m.period, usd(m.escrowNotInNoi ?? 0)])),
  };
}

/** Citations only for properties the snapshot carries: the drawer opens snapshot ids. */
function propertyRefs(snapshot: PortfolioSnapshot, ids: Iterable<string>): EntityRefLite[] {
  const byId = new Map(snapshot.properties.map((p) => [p.id, p.name]));
  return [...new Set(ids)].flatMap((id) => {
    const label = byId.get(id);
    return label === undefined ? [] : [{ type: 'property' as const, id, label }];
  });
}

const OUTAGE_DETAIL = 'Text withheld while the deal pipeline cannot be read.';
/** In a Notion outage Brain serves the seed-only deal list, so a Notion-only confidential deal is not
 *  there to check against (same signal the OM-extract guard refuses on, egress-guards.ts). After a failed
 *  workbook read (meta.fallback) Brain serves the last deal list it had, which can miss a newer deal. */
const pipelineDown = (ctx: WarehouseToolContext): boolean =>
  ctx.snapshot.meta.fallback === true || hasDealsPipelineFailure(ctx.snapshot.dataQuality ?? []);

/** Human-typed text: withheld in place when it points at a confidential deal by name, street or live
 *  roster, and always while the deal list is incomplete. Curated vocabulary (manager names, expense
 *  categories) passes down = false: still checked, but an outage does not blank it. */
function cleaner(ctx: WarehouseToolContext, down = pipelineDown(ctx)): (t: string | null) => string | null {
  const conf = confidentialScope(ctx.snapshot);
  const street = streetMatcher(ctx.snapshot);
  return (t) => {
    if (t === null || t === '') return t;
    if (down) return OUTAGE_DETAIL;
    return conf.mentions(t) || street.prose(t) || ctx.confidentialScan?.(t) ? REDACTED_DETAIL : t;
  };
}

/** A withheld expense category keeps one number for the whole answer, so amounts stay apart and years line up. */
function categoryLabels(clean: (t: string | null) => string | null): (category: string) => string {
  const seen = new Map<string, string>();
  let withheld = 0;
  return (k) => {
    const label = seen.get(k) ?? (clean(k) === k ? k : `${REDACTED_DETAIL} (${++withheld})`);
    seen.set(k, label);
    return label;
  };
}

const lastImport = (db: WarehouseDb): string | null =>
  (db.prepare(`SELECT MAX(imported_at) AS at FROM import_batches WHERE status = 'committed'`).get() as { at: string | null }).at;

function byProperty(metrics: PeriodMetrics[]): Map<string, PeriodMetrics[]> {
  const out = new Map<string, PeriodMetrics[]>();
  for (const m of metrics) out.set(m.propertyId, [...(out.get(m.propertyId) ?? []), m]);
  for (const g of out.values()) g.sort((a, b) => a.period.localeCompare(b.period));
  return out;
}

const nameOf = (m: PeriodMetrics): string => m.propertyName ?? m.propertyId;

function periodRow(m: PeriodMetrics): Record<string, unknown> {
  return {
    period: m.period, grain: m.grainHint ?? 'unknown', accounting: m.basis,
    revenueUsd: usd(m.revenue), opexUsd: usd(m.opex), noiUsd: usd(m.noi),
    noiMargin: fmtPct(m.noiMargin), expenseRatio: fmtPct(m.expenseRatio),
    noiPerSf: psf(m.noiPerSf), revenuePerSf: psf(m.revenuePerSf), expensePerSf: psf(m.expensePerSf),
    ...(m.capex ? { capexUsd: usd(m.capex) } : {}),
    ...(m.ti ? { tenantImprovementsUsd: usd(m.ti) } : {}),
    ...(m.leasing ? { leasingCostsUsd: usd(m.leasing) } : {}),
    ...escrow(m),
  };
}

const EMPTY_LEDGER: ToolResult = { data: { error: 'The warehouse holds no P&L history for this request.', basis: LEDGER_BASIS }, refs: [] };

function propertyFinancials(r: Run): ToolResult {
  const sel = selectProperties(r);
  if ('error' in sel) return sel.error;
  const groups = byProperty(propertyPeriodMetrics(r.db).filter((m) => !sel.ids || sel.ids.has(m.propertyId)));
  if (groups.size === 0) return EMPTY_LEDGER;
  const head = { basis: LEDGER_BASIS, lastImportedAt: lastImport(r.db), ...without(r, sel.ids, groups) };
  const refs = propertyRefs(r.ctx.snapshot, groups.keys());
  const label = categoryLabels(cleaner(r.ctx, false));

  if (!sel.ids) {
    const rows = [...groups.values()].map((series) => {
      const full = series.filter((m) => m.grainHint === 'year').at(-1);
      const shown = full ?? series.at(-1)!;
      return { property: nameOf(shown), ...periodRow(shown), ...(full ? {} : { note: 'No full year on file; latest partial period shown.' }) };
    });
    return { data: { ...head, note: 'Periods can differ by property; do not total them as one year.', properties: rows }, refs };
  }

  return {
    data: {
      ...head,
      properties: [...groups.values()].map((series) => {
        const growth = new Map(growthSeries(series).map((g) => [g.period, g]));
        const since = sinceAcquisition(series);
        const shown = series.slice(-MAX_PERIODS);
        const last = shown.at(-1)!;
        return {
          property: nameOf(last),
          periods: shown.map((m) => {
            const g = growth.get(m.period);
            return { ...periodRow(m), ...(g?.comparable ? { growthSince: series[series.indexOf(m) - 1]?.period, noiGrowth: fmtPct(g.noiGrowth), revenueGrowth: fmtPct(g.revenueGrowth), expenseGrowth: fmtPct(g.expenseGrowth) } : {}) };
          }),
          ...(shown.length < series.length ? { truncated: `latest ${shown.length} of ${series.length} periods` } : {}),
          expenseCategoriesCover: `latest ${Math.min(3, shown.length)} periods`,
          expensesByCategoryUsd: Object.fromEntries(
            shown.slice(-3).map((m) => [m.period, Object.fromEntries(Object.entries(m.categories).sort((a, b) => b[1] - a[1]).map(([k, v]) => [label(k), usd(v)]))]),
          ),
          sinceFirstPeriod: since.comparable
            ? { from: since.anchorPeriod, to: since.latestPeriod, noiGrowth: fmtPct(since.noiGrowth), revenueGrowth: fmtPct(since.revenueGrowth), noiCagr: fmtPct(since.noiCagr) }
            : null,
        };
      }),
    },
    refs,
  };
}

function noiDrivers(r: Run): ToolResult {
  const sel = selectProperties(r);
  if ('error' in sel) return sel.error;
  if (!sel.ids) return { data: { error: 'Name a property.' }, refs: [] };
  // Checked on what the words matched, not on what has a ledger, or the one with data answers for the other.
  if (sel.ids.size > 1) {
    return { data: { error: 'More than one property matches; ask for one.', properties: masterRows(r.db).filter((p) => sel.ids!.has(p.id)).map((p) => p.name) }, refs: [] };
  }
  const groups = byProperty(propertyPeriodMetrics(r.db).filter((m) => sel.ids!.has(m.propertyId)));
  if (groups.size === 0) return EMPTY_LEDGER;
  const series = [...groups.values()][0]!;
  const available = series.map((m) => ({ period: m.period, grain: m.grainHint ?? 'unknown' }));
  const full = series.filter((m) => m.grainHint === 'year');
  const to = str(r.input.to) || full.at(-1)?.period;
  const from = str(r.input.from) || full.filter((m) => to !== undefined && m.period < to).at(-1)?.period;
  const a = series.find((m) => m.period === from);
  const b = series.find((m) => m.period === to);
  if (!a || !b || a.period >= b.period) return { data: { error: 'Two different periods, earlier first, are needed.', available }, refs: [] };
  // A 12-month year against a partial one is not a change in performance; the engine does not check.
  if (a.grainHint === null || a.grainHint !== b.grainHint) {
    return { data: { error: `${a.period} (${a.grainHint ?? 'unknown'}) and ${b.period} (${b.grainHint ?? 'unknown'}) cover different lengths and cannot be compared.`, available }, refs: [] };
  }
  const label = categoryLabels(cleaner(r.ctx, false));
  const d = decomposeNoiChange(noiImpactByCategory(a), noiImpactByCategory(b));
  return {
    data: {
      basis: LEDGER_BASIS, property: nameOf(b), from: a.period, to: b.period, grain: b.grainHint,
      noiFromUsd: usd(a.noi), noiToUsd: usd(b.noi), noiChangeUsd: usd(d.totalDelta),
      ...(a.basis !== b.basis ? { warning: `Accounting basis changed (${a.basis} to ${b.basis}); part of the change may be timing.` } : {}),
      ...(b.grainHint === 'ytd' ? { warningYtd: 'Both periods are year-to-date and may not cover the same months.' } : {}),
      ...(a.escrowNotInNoi || b.escrowNotInNoi
        ? { warningEscrow: `${ESCROW_CAVEAT} A tax or insurance change here can be a booking change, not a saving.`, notBookedUsd: { [a.period]: usd(a.escrowNotInNoi ?? 0), [b.period]: usd(b.escrowNotInNoi ?? 0) } }
        : {}),
      sign: 'Positive raised NOI; negative lowered it.',
      ...(() => { const c = cap(d.drivers, 12); return { drivers: c.rows.map((x) => ({ category: label(x.category), noiEffectUsd: usd(x.delta), shareOfChange: x.contributionPct === null ? null : fmtPct(x.contributionPct) })), ...(c.truncated ? { truncated: c.truncated } : {}) }; })(),
    },
    refs: propertyRefs(r.ctx.snapshot, [b.propertyId]),
  };
}

function propertyBenchmarks(r: Run): ToolResult {
  const metric = NumericMetricKey.safeParse(r.input.metric);
  if (!metric.success) return { data: { error: 'Unknown metric.', metrics: NumericMetricKey.options }, refs: [] };
  const metrics = propertyPeriodMetrics(r.db);
  const periods = [...new Set(metrics.map((m) => m.period))].sort();
  // Default to the latest year with a full-year cohort, not the latest period: that one is usually partial.
  const period = str(r.input.period) || [...new Set(metrics.filter((m) => m.grainHint === 'year').map((m) => m.period))].sort().at(-1) || periods.at(-1);
  if (period === undefined || !periods.includes(period)) return { data: { error: 'No P&L history for that period.', available: periods }, refs: [] };
  const b = benchmarkMetric(metrics, period, metric.data);
  const ranks = rankProperties(metrics, period, metric.data);
  const names = new Map(metrics.map((m) => [m.propertyId, nameOf(m)]));
  const rowOf = new Map(metrics.filter((m) => m.period === period).map((m) => [m.propertyId, m]));
  const ranked = new Set(ranks.map((x) => x.propertyId));
  const notRanked = [...rowOf.values()].filter((m) => !ranked.has(m.propertyId)).map((m) => ({
    property: nameOf(m),
    reason: !m.rentableSf ? 'no rentable SF on file, so not comparable' : m.escrowNotInNoi ? 'no booked figure for this metric; tax or insurance is paid from lender escrow' : 'no figure for this metric',
  }));
  // Escrow raises NOI figures and lowers cost figures. The gap is not split by kind, so a cost row says "may".
  const caveat = (m: PeriodMetrics | undefined): Record<string, unknown> => {
    if (['noi', 'oxfordNoi', 'noiMargin', 'noiPerSf'].includes(metric.data)) return escrow(m, metric.data === 'oxfordNoi' ? m?.ownershipPct : 1);
    if (!m?.escrowNotInNoi || !['opex', 'expenseRatio', 'expensePerSf', 'taxesPerSf', 'insurancePerSf'].includes(metric.data)) return {};
    return { costCaveat: `About $${usd(m.escrowNotInNoi)!.toLocaleString('en-US')} of tax or insurance is paid from lender escrow and not booked, so this figure may read low.` };
  };
  const grains = [...new Set(ranks.map((x) => x.grainHint ?? 'unknown'))].sort();
  const ratio = metric.data === 'noiMargin' || metric.data === 'expenseRatio';
  const perSf = metric.data.endsWith('PerSf');
  const show = (v: number | null): string | number | null => (ratio ? fmtPct(v) : perSf ? psf(v) : usd(v));
  const lowerIsBetter = ['opex', 'expenseRatio', 'expensePerSf', 'taxesPerSf', 'insurancePerSf', 'repairsPerSf'].includes(metric.data);
  return {
    data: {
      basis: metric.data === 'oxfordNoi' ? LEDGER_BASIS.replace('100% of the property, not Oxford-share. Do not add to or compare with snapshot NOI, which is Oxford-share.', 'scaled to Oxford-share. Still a different source and period from snapshot NOI; do not add or compare them.') : LEDGER_BASIS,
      cohort: 'Owned properties with P&L for this period and a rentable SF; not a market benchmark.',
      ...(notRanked.length > 0 ? { notRanked, notRankedNote: 'Highest or lowest here is not across everything owned.' } : {}),
      ...without(r, null, rowOf, 'noDataForThisPeriod'),
      metric: metric.data, period, n: b.n, median: show(b.median), p25: show(b.p25), p75: show(b.p75),
      rankOrder: `Rank 1 is the highest value${lowerIsBetter ? ', which for this cost metric is the worst' : ''}.`,
      ...(grains.length > 1 ? { warningGrain: `Mixed period lengths (${grains.join(', ')}); the ranking is not like for like.` } : {}),
      ...(b.mixedBasis ? { warningBasis: `Mixed accounting bases (${b.bases.join(', ')}).` } : {}),
      ranking: ranks.map((x) => ({ rank: x.rank, property: names.get(x.propertyId) ?? x.propertyId, value: show(x.value), grain: x.grainHint ?? 'unknown', ...caveat(rowOf.get(x.propertyId)) })),
    },
    refs: propertyRefs(r.ctx.snapshot, ranks.map((x) => x.propertyId)),
  };
}

function propertyHealth(r: Run): ToolResult {
  const sel = selectProperties(r);
  if ('error' in sel) return sel.error;
  const metrics = propertyPeriodMetrics(r.db);
  const inScope = (id: string): boolean => !sel.ids || sel.ids.has(id);
  const clean = cleaner(r.ctx, false); // an anomaly quotes the expense category
  // Score over the FULL cohort, then filter: quartiles are relative to every property.
  const scores = scoreProperties(r.db, metrics).filter((s) => inScope(s.propertyId));
  if (scores.length === 0) return EMPTY_LEDGER;
  // Same period scoreProperties counts anomalies for: the latest COMPARABLE one. A trailing ytd has none.
  const series = byProperty(metrics);
  const pairs = new Map([...series].map(([id, s]) => [id, growthPair(s)]));
  const anomalies = detectAnomalies(metrics).filter((a) => pairs.get(a.propertyId)?.[1].period === a.period);
  return {
    data: {
      basis: LEDGER_BASIS,
      note: 'Rules-engine output. capitalAction is advisory, not a decision. Anomalies compare anomalyPeriod with the period before it of the same length.',
      ...without(r, sel.ids, series),
      properties: scores.map((s) => ({
        property: s.propertyName ?? s.propertyId, period: s.period, health: s.health, healthBand: s.healthBand,
        attention: s.attentionBand, capitalAction: s.capitalAction, noiPerSfQuartile: s.noiPerSfQuartile, reasons: s.reasons, anomalyPeriod: pairs.get(s.propertyId)?.[1].period ?? null, comparedWith: pairs.get(s.propertyId)?.[0].period ?? null,
        ...escrow(series.get(s.propertyId)?.find((m) => m.period === s.period)),
        ...growthEscrow(pairs.get(s.propertyId) ?? null),
        anomalies: anomalies.filter((a) => a.propertyId === s.propertyId).map((a) => ({ severity: a.severity, period: a.period, detail: clean(a.detail) })),
      })),
    },
    refs: propertyRefs(r.ctx.snapshot, scores.map((s) => s.propertyId)),
  };
}

function managerScorecards(r: Run): ToolResult {
  const metrics = propertyPeriodMetrics(r.db);
  const cards = pmScorecards(r.db, metrics);
  const clean = cleaner(r.ctx, false);
  if (cards.length === 0) return EMPTY_LEDGER;
  const managerOf = new Map((r.db.prepare('SELECT id, property_manager AS pm FROM property_master').all() as Array<{ id: string; pm: string | null }>).map((x) => [x.id, x.pm]));
  // The rows pmScorecards averages: latest full year (else latest period) for the level, the latest
  // comparable pair for growth. Restated here only to label them.
  const rows = [...byProperty(metrics).values()].map((s) => {
    const level = s.filter((m) => m.grainHint === 'year').at(-1) ?? s.at(-1)!;
    return { manager: managerOf.get(level.propertyId) ?? null, level, pair: growthPair(s) };
  });
  return {
    data: {
      basis: LEDGER_BASIS,
      note: 'Each average blends the property periods listed under it, which can differ.',
      managers: cards.map((c) => {
        const mine = rows.filter((x) => x.manager === c.propertyManager);
        const flagged = mine.map((x) => ({ property: nameOf(x.level), ...escrow(x.level), ...growthEscrow(x.pair) })).filter((x) => Object.keys(x).length > 1);
        return {
          manager: clean(c.propertyManager), properties: c.propertyCount, avgNoiPerSf: psf(c.avgNoiPerSf),
          noiPerSfFrom: mine.map((x) => `${nameOf(x.level)}: ${grainOf(x.level)}`),
          avgNoiGrowth: fmtPct(c.avgNoiGrowth), avgExpenseGrowth: fmtPct(c.avgExpenseGrowth),
          growthFrom: mine.flatMap((x) => (x.pair ? [`${nameOf(x.level)}: ${x.pair[0].period} to ${grainOf(x.pair[1])}`] : [])),
          ...(new Set(mine.map((x) => x.level.grainHint)).size > 1 ? { warningGrain: 'The NOI/SF average mixes full-year and partial-year periods.' } : {}),
          ...(flagged.length > 0 ? { escrowCaveats: flagged } : {}),
          ...(c.smallSample ? { caution: 'Small sample; do not rank on this.' } : {}),
        };
      }),
    },
    refs: [],
  };
}

interface CandidateRow { id: string; source: string; address: string | null; county: string | null; state: string | null; market: string | null; rentableSf: number | null; notionDealId: string | null; scoredAt: string | null }

/**
 * Hard Invariant 3 for acquisition candidates. acq_candidates carries no confidential flag, and there
 * is no reliable id join: a seed-matched Deal keeps its seed id while the candidate stores the Notion
 * page id. The pipeline's own policy (notion-deals.ts mergeDeals) is that an unmatched deal is
 * confidential, so a pipeline or manual candidate is visible only when it exactly matches a deal the
 * live roster leaves public. County parcel-screen rows are not deals, so they need no match. Any
 * candidate that touches a confidential deal (by name, id, or any shared street word or number, whatever
 * its source: confidential-street.ts), or that the roster claims, is dropped without a trace. Matching is exact to SHOW and loose to
 * HIDE. Known limit: a parcel row for a confidential deal that has only a code name and no address on
 * file can be caught by the roster scan alone.
 */
function visibleCandidate(c: CandidateRow, ctx: WarehouseToolContext, conf: ReturnType<typeof confidentialScope>, street: StreetMatcher): { ok: boolean; dealId?: string } {
  const key = norm(c.address ?? '');
  const matches = ctx.snapshot.deals.filter(
    (d) => d.id === c.notionDealId || `deal:${d.id}` === c.id || (key !== '' && [d.name, d.shortName, /\d/.test(d.location ?? '') ? d.location : null].some((f) => f !== null && norm(f) === key)),
  );
  if (matches.some((d) => d.confidential)) return { ok: false };
  if ([c.address, c.id, c.market, c.county].some((f) => conf.mentions(f))) return { ok: false };
  if (street.address(c.address)) return { ok: false };
  if (ctx.confidentialScan?.([c.id, c.address, c.county, c.market])) return { ok: false };
  if (c.source !== 'parcel-screen' && matches.length === 0) return { ok: false };
  return { ok: true, dealId: matches[0]?.id };
}

function dealScores(r: Run): ToolResult {
  if (pipelineDown(r.ctx)) {
    return { data: { error: 'Deal scores are unavailable while the deal pipeline cannot be read.' }, refs: [] };
  }
  const conf = confidentialScope(r.ctx.snapshot);
  const street = streetMatcher(r.ctx.snapshot);
  const clean = cleaner(r.ctx);
  const q = norm(str(r.input.query));
  const rows = (r.db.prepare(`
    SELECT c.id, c.source, c.address, c.county, c.state, c.market, c.rentable_sf AS rentableSf, c.notion_deal_id AS notionDealId,
           COALESCE(c.current_scored_at, s.scored_at) AS scoredAt
    FROM acq_candidates c JOIN acq_scores s ON s.id = c.current_score_id
    WHERE c.status = 'active' AND s.verdict <> 'KILLED'
    -- Same order as GET /acq/intel: a flagged deal never outranks a clean PURSUE (audit G4).
    ORDER BY CASE s.verdict WHEN 'PURSUE' THEN 0 WHEN 'WATCH' THEN 1 WHEN 'PASS' THEN 2 WHEN 'FLOOR-FLAGGED' THEN 3 WHEN 'GATE-FLAGGED' THEN 4 ELSE 5 END,
             s.composite DESC, c.created_at DESC, c.id
  `).all() as CandidateRow[])
    .map((c) => ({ c, v: visibleCandidate(c, r.ctx, conf, street) }))
    .filter(({ c, v }) => v.ok && (q === '' || [c.address, c.county].some((f) => f !== null && norm(f).includes(q))));

  // Unloadable config or governors ⇒ null ⇒ every row reads stale, as on /acq/intel. Never "current".
  let live: LiveScoringRegime | null = null;
  try {
    live = liveScoringRegime(r.db, loadRatifiedRuleset(), loadRatifiedRct());
  } catch (e) {
    console.warn(`[ask-warehouse] live scoring regime unavailable, deal scores flagged stale: ${e instanceof Error ? e.message : String(e)}`);
  }
  const shown = cap(rows);
  return {
    data: {
      basis: 'Acquisition engine, active scored candidates.',
      // Constant text on every call: a conditional notice would itself disclose that something is withheld.
      coverage: 'Pipeline deals appear only when they match a deal cleared as public. Some county parcels are left out too. This list is never complete.',
      order: 'By stored verdict (PURSUE, WATCH, PASS, then flagged), then composite. Killed deals are left out.',
      freshness: 'Only scoreState "current" is a live verdict. Otherwise report the past result as out of date and say it needs a re-score.',
      candidates: shown.rows.map(({ c }) => {
        const f = classifyLatestScore(r.db, c.id, live);
        const s = f.score;
        const result = s && { composite: s.composite, verdict: s.verdict, tier: s.tier, confidence: s.confidence, reasons: s.reasons.map(clean) };
        return {
          address: c.address, county: c.county, state: c.state, market: c.market, sf: c.rentableSf, scoredAt: c.scoredAt, scoreState: f.state,
          ...(f.state === 'current' ? result : { outOfDateBecause: f.staleReasons, pastResult: result }),
        };
      }),
      ...(shown.truncated ? { truncated: shown.truncated } : {}),
    },
    refs: shown.rows.flatMap(({ v }) => {
      const d = r.ctx.snapshot.deals.find((x) => x.id === v.dealId);
      return d ? [{ type: 'deal' as const, id: d.id, label: d.shortName ?? d.name }] : [];
    }),
  };
}

const today = (): string => referenceDate();

function propertyTax(r: Run): ToolResult {
  const sel = selectProperties(r);
  if ('error' in sel) return sel.error;
  const inScope = (id: string): boolean => !sel.ids || sel.ids.has(id);
  const clean = cleaner(r.ctx);
  // Same indicated-value map GET /tax/analysis builds from the snapshot.
  const values = new Map(r.ctx.snapshot.properties.map((p) => [p.id, { fullAssetValue: p.estValue100, oxfordOwnPct: p.oxfordOwnPct }]));
  const rep = buildTaxAnalysis(r.db, today(), values);
  const names = new Map(masterRows(r.db).map((p) => [p.id, p.name]));
  const name = (id: string): string => names.get(id) ?? id;
  const assessments = rep.assessments.filter((a) => inScope(a.propertyId));
  return {
    data: {
      basis: 'Assessments and tax bills are 100% of the property. assessedValueUsd is a taxable value: it equals the county\'s market value only when assessmentRatio is 100%. Appeal savings are as entered, basis not recorded. savingsOxfordShareUsd is Oxford-share. Opportunities are advisory.',
      asOf: rep.asOf,
      ...without(r, sel.ids, new Set(assessments.map((a) => a.propertyId)), 'noAssessmentFor'),
      assessments: assessments.map((a) => ({
        property: name(a.propertyId), taxYear: a.taxYear, jurisdiction: clean(a.jurisdiction), assessedValueUsd: usd(a.assessedValue), assessmentRatio: a.assessmentRatio === null ? 'not on file' : fmtPct(a.assessmentRatio),
        annualTaxBilledUsd: usd(a.annualTaxBilled), millage: a.millageRate, source: clean(a.source), asOf: a.asOf,
      })),
      opportunities: rep.opportunities.filter((o) => inScope(o.propertyId)).map((o) => ({
        property: o.propertyName ?? name(o.propertyId), kind: o.kind, detail: o.detail, savingsOxfordShareUsd: usd(o.savingsOxfordShare),
        ...(o.indeterminate ? { indeterminate: 'An input is missing, so no savings figure can be stated.' } : {}),
      })),
      appeals: rep.appeals.filter((a) => inScope(a.propertyId)).map((a) => ({
        property: name(a.propertyId), taxYear: a.taxYear, status: a.status, filed: a.filedDate,
        estSavingsUsd: usd(a.estSavingsAnnual), realizedSavingsUsd: usd(a.realizedSavingsAnnual), notes: clean(a.notes),
      })),
      ...(assessments.length === 0 ? { note: 'No assessments are loaded for this request.' } : {}),
    },
    refs: propertyRefs(r.ctx.snapshot, assessments.map((a) => a.propertyId)),
  };
}

function insurance(r: Run): ToolResult {
  const raw = str(r.input.property);
  const q = norm(raw);
  const rep = buildInsuranceAnalysis(r.db, today());
  const clean = cleaner(r.ctx);
  const masters = new Set(masterRows(r.db).map((p) => p.id));
  // A policy with no property_master row carries only a typed label (the engine falls back to the raw key
  // for propertyId, so it is never null). If that label points at a confidential
  // deal the whole policy goes, before any match, total or error list. The label is an address or a key
  // built from one ("ins-4410samplerd-prop"), so it gets the address rule as well as the prose rule.
  const street = streetMatcher(r.ctx.snapshot);
  const cleared = (t: string | null): boolean => clean(t) === t && !street.address(t);
  const book = rep.renewalCalendar.filter((p) => masters.has(p.propertyId ?? '') || (cleared(p.property) && cleared(p.propertyId)));
  // With a policy the median counts left out, the median would describe more than is shown.
  const inBook = new Set(book.map((p) => p.policyId));
  const median = rep.benchmark.sufficient
    && rep.renewalCalendar.every((p) => inBook.has(p.policyId) || p.cohort !== 'property-package' || p.ratePer100Tiv === null || p.renewalBucket === 'expired');
  // Some policies are keyed to a label with no property_master row, so match the policy's own label too.
  const ids = new Set(masterRows(r.db).filter((p) => [p.id, p.name, p.address].some((f) => q !== '' && named(f, q))).map((p) => p.id));
  const policies = raw === '' ? book : book.filter((p) => (p.propertyId !== null && ids.has(p.propertyId)) || (q !== '' && named(p.property, q)));
  if (raw !== '' && policies.length === 0) {
    return { data: { error: `No policy on file matches "${raw}".`, insured: [...new Set(book.map((p) => p.property))].sort() }, refs: [] };
  }
  // The engine reads a blank or negative premium as 0; say "not on file" instead of quoting $0.
  const noPremium = new Set((r.db.prepare('SELECT id FROM property_insurance_policies WHERE premium_annual IS NULL OR premium_annual < 0').all() as Array<{ id: number }>).map((x) => String(x.id)));
  const count = (f: (p: (typeof policies)[number]) => boolean): number => policies.filter(f).length;
  const shown = cap(policies, 40);
  return {
    data: {
      basis: 'Policy register, latest term on file for each policy, which may have expired. The benchmark is the own-book median, not a market rate; premiumVsMedianUsd is positive above it and negative below, and is dispersion, not promised savings.',
      asOf: rep.asOf,
      totalPremiumUsd: usd(policies.reduce((sum, p) => sum + p.premium, 0)),
      totalCovers: { policies: policies.length, expired: count((p) => p.renewalBucket === 'expired'), expiryUnknown: count((p) => p.renewalBucket === 'unknown'), premiumNotOnFile: count((p) => noPremium.has(p.policyId)), insuredValueNotOnFile: count((p) => p.tiv === null) },
      totalNote: 'The total counts any expired terms, and any premium not on file as zero; see totalCovers.',
      coverage: 'Policies on file that can be tied to an owned property or a cleared label. Not a statement that nothing else is insured.',
      ...without(r, raw === '' ? null : ids, new Set(policies.map((p) => p.propertyId ?? '')), 'noPolicyFor'),
      medianCovers: 'Unexpired property and package policies only; do not hold another policy type against it.',
      medianRatePer100InsuredValue: median ? psf(rep.benchmark.medianRatePer100Tiv) : 'not available',
      byExpiry: shown.rows.map((p) => {
        const blank = noPremium.has(p.policyId);
        return {
          property: p.property, type: clean(p.policyType), carrier: clean(p.carrier), premiumUsd: blank ? 'not on file' : usd(p.premium), insuredValueUsd: usd(p.tiv),
          ratePer100: blank ? null : psf(p.ratePer100Tiv), daysToExpiry: p.daysToExpiry, renewal: p.renewalBucket, premiumVsMedianUsd: blank || !median ? null : usd(p.excessPremiumVsMedian),
        };
      }),
      ...(shown.truncated ? { truncated: shown.truncated } : {}),
      ...(policies.length === 0 ? { note: 'No policies are loaded.' } : {}),
    },
    refs: propertyRefs(r.ctx.snapshot, policies.flatMap((p) => (p.propertyId === null ? [] : [p.propertyId]))),
  };
}

/** The curated corrections the Property Condition screen applies. Read at call time, not imported: a
 *  missing operator file must fail this one tool, not the server's start. Throws when unusable. */
function pcaCurated(): { overlay: PcaOverlay; extraAssetFacts: ExtraAssetFact[] } {
  const t = JSON.parse(readFileSync(join(process.cwd(), 'config', 'local', 'pca-overlay.json'), 'utf8')) as { overlay?: PcaOverlay; extraAssetFacts?: ExtraAssetFact[] };
  if (!Array.isArray(t.overlay?.corrections) || !t.overlay.flags || !Array.isArray(t.extraAssetFacts)) throw new Error('pca-overlay.json is not usable');
  return { overlay: t.overlay, extraAssetFacts: t.extraAssetFacts };
}

function propertyCondition(r: Run): ToolResult {
  const register = buildPropertyConditionReport(r.db, today());
  if (!register.loaded) return { data: { error: 'No property condition reports are loaded in the warehouse.' }, refs: [] };
  let curated: ReturnType<typeof pcaCurated>;
  try {
    curated = pcaCurated();
  } catch (e) {
    console.error('[ask-warehouse] property condition corrections unavailable:', e);
    return { data: { error: 'Property condition figures are unavailable: the curated corrections to the register could not be read.' }, refs: [] };
  }
  const full = applyPcaOverlay(register, curated.overlay);
  // Same merge as the screen: curated asset facts replace the register rows they supersede.
  const schedule = buildClockRows(full.schedule, curated.extraAssetFacts, today());
  const names = new Map(masterRows(r.db).map((p) => [p.id, p.name]));
  // OWNED ONLY. The register also holds buildings with no property_master row, some of them diligence
  // targets with no deal flag to check. They are removed before any filter, count or error list.
  const masterOf = new Map(
    (r.db.prepare(`SELECT property_key AS k, property_master_id AS m FROM pca_reports WHERE property_master_id IS NOT NULL
                   UNION SELECT property_key, property_master_id FROM asset_facts WHERE property_master_id IS NOT NULL
                   UNION SELECT property_key, property_master_id FROM capex_quotes WHERE property_master_id IS NOT NULL`).all() as Array<{ k: string; m: string }>)
      .filter((x) => names.has(x.m)).map((x) => [x.k, x.m]),
  );
  // A curated fact can use its own key for a building the register files under another.
  for (const x of curated.extraAssetFacts) {
    const m = masterOf.get(x.supersedesPropertyKey ?? '');
    if (m !== undefined && !masterOf.has(x.propertyKey)) masterOf.set(x.propertyKey, m);
  }
  const nameOfKey = (k: string): string => names.get(masterOf.get(k) ?? '') ?? k;
  const owned = <T extends { propertyKey: string }>(rows: T[]): T[] => rows.filter((x) => masterOf.has(x.propertyKey));
  const textOf = (keys: string[]): string[] => keys.flatMap((k) => [k, masterOf.get(k)!, nameOfKey(k)]).map(norm);
  const ownedText = textOf([...masterOf.keys()]);
  const notOwned = (r.db.prepare(`SELECT property_key AS k, property_label AS label FROM pca_reports
                                  UNION SELECT property_key, property_label FROM asset_facts
                                  UNION SELECT property_key, property_label FROM capex_quotes`).all() as Array<{ k: string; label: string }>)
    .filter((x) => !masterOf.has(x.k)).flatMap((x) => [norm(x.k), norm(x.label)]).filter((n) => n !== '' && !ownedText.includes(n));
  const cleanDeal = cleaner(r.ctx);
  const street = streetMatcher(r.ctx.snapshot);
  const clean = (t: string | null): string | null => (t !== null && notOwned.some((n) => named(t, n)) ? 'Text withheld: it names a building outside the owned list.' : cleanDeal(t));

  const q = norm(str(r.input.property));
  if (str(r.input.property) !== '' && q === '') return { data: { error: 'Name a property.' }, refs: [] };
  const has = (x: { propertyKey: string }): boolean => q === '' || [x.propertyKey, masterOf.get(x.propertyKey) ?? '', nameOfKey(x.propertyKey)].some((f) => named(f, q));
  const props = owned(full.properties).filter(has);
  // As on screen: no forecast from a report that is history, by its register date or its corrected status.
  const staleIds = new Set(full.properties.filter((p) => p.status === 'STALE').map((p) => p.current.reportId));
  const lifecycle = cap(owned(full.lifecycle).filter((l) => has(l) && !staleIds.has(l.reportId) && l.reportDate !== null && Number(l.reportDate.slice(0, 4)) >= STALE_BEFORE_YEAR));
  const warranties = cap(owned(schedule).filter((s) => has(s) && (q !== '' || ['expired', 'ends-this-year', 'expiring'].includes(s.warrantyStatus))));
  const quotes = cap(owned(full.quotes).filter(has));
  // Open items carry only free text for the property: keep one when that text names an owned property.
  const overlaps = (t: string, names_: string[]): boolean => names_.some((o) => named(o, t) || named(t, o));
  const asked = textOf([...masterOf.keys()].filter((k) => has({ propertyKey: k })));
  const open = cap(full.openItems.filter((i) => {
    const t = norm(i.propertyText ?? '');
    return t !== '' && clean(i.propertyText) === i.propertyText && (ownedText.includes(t) || !street.address(i.propertyText)) && overlaps(t, ownedText) && (q === '' || named(t, q) || overlaps(t, asked));
  }));
  if (q !== '' && props.length + lifecycle.rows.length + warranties.rows.length + quotes.rows.length + open.rows.length === 0) {
    return { data: { error: 'No condition records match that property.', properties: owned(full.properties).map((p) => nameOfKey(p.propertyKey)) }, refs: [] };
  }
  return {
    data: {
      basis: 'Consultant figures are estimates, 100% of the property. Only quotes marked "executed" are actual contracts. A report with status STALE is history, not a current estimate. State the report date and any dataFlags.',
      coverage: 'Owned properties only. Open items are matched by the property named in their text, so the list may be incomplete.',
      asOf: full.asOf,
      ...without(r, q === '' ? null : new Set([...masterOf].filter(([k]) => has({ propertyKey: k })).map(([, m]) => m)), new Set(props.map((p) => masterOf.get(p.propertyKey)!)), 'noConditionReportFor'),
      reports: props.map((p) => ({
        property: nameOfKey(p.propertyKey), reportDate: p.current.reportDate, ageYears: p.ageYears, consultant: clean(p.current.consultant), status: p.status,
        immediateUsd: usd(p.current.immediateUsd), shortTermUsd: usd(p.current.shortTermUsd), reservesUsd: usd(p.current.reservesUninflUsd), reservesInflatedUsd: usd(p.current.reservesInflUsd), reserveTermYears: p.current.termYears,
        dataFlags: p.flags.map(clean),
      })),
      componentsDue: lifecycle.rows.map((l) => ({ property: nameOfKey(l.propertyKey), system: clean(l.system), dueYear: l.dueYear, estimateUsd: usd(l.totalUsd) })),
      warranties: warranties.rows.map((w) => ({ property: nameOfKey(w.propertyKey), component: clean(w.component), installed: w.installYear, warrantyEnds: w.warrantyEndYear, status: w.warrantyStatus })),
      quotes: quotes.rows.map((x) => ({
        property: nameOfKey(x.propertyKey), title: clean(x.title), vendor: clean(x.vendor), trade: clean(x.trade), date: x.docDate, evidence: x.evidenceClass,
        quotedUsd: usd(x.quotedUsd), actualUsd: usd(x.actualUsd), scope: clean(x.scopeSummary),
      })),
      openItems: open.rows.map((i) => ({ severity: i.severity, property: i.propertyText, issue: clean(i.issue), action: clean(i.actionNeeded) })),
      ...(() => {
        const t = { componentsDue: lifecycle.truncated, warranties: warranties.truncated, quotes: quotes.truncated, openItems: open.truncated };
        return Object.values(t).some(Boolean) ? { truncated: t } : {};
      })(),
    },
    refs: propertyRefs(r.ctx.snapshot, props.map((p) => masterOf.get(p.propertyKey)!)),
  };
}

const EXEC: Record<string, (r: Run) => ToolResult> = {
  get_property_financials: propertyFinancials,
  get_noi_drivers: noiDrivers,
  get_property_benchmarks: propertyBenchmarks,
  get_property_health: propertyHealth,
  get_manager_scorecards: managerScorecards,
  get_deal_scores: dealScores,
  get_property_tax: propertyTax,
  get_insurance: insurance,
  get_property_condition: propertyCondition,
};

/** The toolset server/index.ts injects into runAgent. `dbPath` is read per call, so a missing or
 *  not-yet-created warehouse is a plain "unavailable" answer and never creates or migrates a file. */
export function warehouseToolset(dbPath: () => string): WarehouseToolset {
  return {
    defs: WAREHOUSE_TOOL_DEFS,
    labels: LABELS,
    run: (name, input, ctx) => {
      const exec = Object.hasOwn(EXEC, name) ? EXEC[name] : undefined;
      if (!exec) return { data: { error: `Unknown tool: ${name}` }, refs: [] };
      let db: WarehouseDb;
      try {
        db = openWarehouseReadOnly(dbPath());
      } catch (e) {
        console.error('[ask-warehouse] warehouse unavailable:', e);
        return { data: { error: 'The financial warehouse is not available right now.' }, refs: [] };
      }
      try {
        return exec({ db, input, ctx });
      } catch (e) {
        // Raw text can carry paths and SQL: log it, never send it. A throwing roster scan also lands
        // here; runAgent scans this result next and that scan throws again, so the run still halts.
        console.error(`[ask-warehouse] ${name} failed:`, e);
        return { data: { error: 'That warehouse lookup failed. Say the figure could not be read; do not estimate it.' }, refs: [] };
      } finally {
        db.close();
      }
    },
  };
}
