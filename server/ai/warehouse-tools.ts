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
//  - FAIL CLOSED on deals. See publicDeal.
//  - NO TYPED NOTES, and nothing that is not tied to an owned property or a public deal (Gabriel, 2026-12-24).
//    No matcher can prove that free text, a county parcel or an unmapped policy does not point at a
//    confidential deal, so they are never sent. Short labels (vendor, carrier, system) still are: see cleaner.
//  - NO CoStar rows: the lease-market tables are licensed and deliberately have no tool here.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PortfolioSnapshot } from '../../src/contracts/index';
import { NumericMetricKey, type PeriodMetrics } from '../../src/contracts/warehouse';
import { fmtPct } from '../../src/analytics/format';
import { applyPcaOverlay, reportStatus, byCode, STALE_BEFORE_YEAR, type PcaOverlay } from '../../src/analytics/pca-intelligence';
import type { PolicyEconomics } from '../../src/contracts/insurance-analysis';
import type { PcaLifecycleRow, PcaQuoteRow } from '../../src/contracts/property-condition';
import { buildClockRows, type ClockScheduleRow, type ExtraAssetFact } from '../../src/analytics/asset-clock';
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
import { dealListIncomplete } from '../sources/notion-deals';
import { referenceDate } from '../config';
import { labelKey, stateOf, streetMatcher, type StreetMatcher } from './confidential-street';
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
    description: 'Acquisition engine scores (composite, verdict, tier, reasons) for pipeline deals cleared as public, with a freshness state. County parcel candidates are not included. A score that is not current is a past result, never a live verdict.',
    input_schema: { type: 'object', properties: { query: { type: 'string', description: 'Deal name fragment.' } } },
  },
  {
    name: 'get_property_tax',
    description: 'Property tax assessments, appeals and advisory appeal opportunities.',
    input_schema: { type: 'object', properties: { property: PROPERTY_QUERY } },
  },
  {
    name: 'get_insurance',
    description: 'Insurance policies on owned properties: carrier, premium, insured value, expiry, and premium above the own-book median.',
    input_schema: { type: 'object', properties: { property: PROPERTY_QUERY } },
  },
  {
    name: 'get_property_condition',
    description: 'Property condition: consultant repair and reserve estimates, components coming due, warranties and contractor quote amounts. Notes and open items are not included.',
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

/** A model can send a year as a number; reading that as "omitted" would answer for a different year. */
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');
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

/** What the growth engine does not check: two "ytd" periods can cover different months, and the books can
 *  change basis. */
function growthWarnings(a: PeriodMetrics | undefined, b: PeriodMetrics | undefined): { warningYtd?: string; warningBasis?: string } {
  if (!a || !b) return {};
  return {
    ...(a.grainHint === 'year' && b.grainHint === 'year' ? {} : { warningYtd: 'The two periods are not confirmed full years and may not cover the same months, so this may not be a real change.' }),
    ...(a.basis !== b.basis ? { warningBasis: `Accounting basis changed (${a.basis} to ${b.basis}); part of the change may be timing.` } : {}),
  };
}

/** Everything that qualifies a growth figure. Goes on each one, so no tool states one that another would qualify. */
const growthNotes = (a: PeriodMetrics | undefined, b: PeriodMetrics | undefined): Record<string, unknown> =>
  (a && b ? { ...growthEscrow([a, b]), ...growthWarnings(a, b) } : {});

/** Citations only for properties the snapshot carries: the drawer opens snapshot ids. */
function propertyRefs(snapshot: PortfolioSnapshot, ids: Iterable<string>): EntityRefLite[] {
  const byId = new Map(snapshot.properties.map((p) => [p.id, p.name]));
  return [...new Set(ids)].flatMap((id) => {
    const label = byId.get(id);
    return label === undefined ? [] : [{ type: 'property' as const, id, label }];
  });
}

const OUTAGE_DETAIL = 'Text withheld while the deal pipeline cannot be read.';
/** Same signal the OM-extract guard refuses on (egress-guards.ts). */
const pipelineDown = (ctx: WarehouseToolContext): boolean => dealListIncomplete(ctx.snapshot);

/** Withheld in place when it points at a confidential deal by name, street or live roster.
 *  "label": short typed labels (vendor, carrier, system). Any shared street word or number hides one, and an
 *  incomplete deal list hides them all. "curated": our own vocabulary and engine sentences (manager names,
 *  expense categories, anomaly details), where a lone shared number is chance and an outage blanks nothing. */
function cleaner(ctx: WarehouseToolContext, kind: 'label' | 'curated' = 'label'): (t: string | null) => string | null {
  const conf = confidentialScope(ctx.snapshot);
  const street = streetMatcher(ctx.snapshot);
  const touches = kind === 'label' ? street.address : street.prose;
  const down = kind === 'label' && pipelineDown(ctx);
  return (t) => {
    if (t === null || t === '') return t;
    if (down) return OUTAGE_DETAIL;
    return conf.mentions(t) || touches(t) || ctx.confidentialScan?.(t) ? REDACTED_DETAIL : t;
  };
}

/** Withheld expense categories are numbered over the whole ledger, so a number means one category in every tool. */
function categoryLabels(r: Run): (category: string) => string {
  const clean = cleaner(r.ctx, 'curated');
  const all = (r.db.prepare('SELECT DISTINCT normalized_category AS c FROM ledger_entries').all() as Array<{ c: string }>).map((x) => x.c).sort(byCode);
  const withheld = all.filter((c) => clean(c) !== c);
  return (k) => (clean(k) === k ? k : `${REDACTED_DETAIL} (${withheld.indexOf(k) + 1})`);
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
  const label = categoryLabels(r);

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
        const at = (period: string | null): PeriodMetrics | undefined => series.find((m) => m.period === period);
        return {
          property: nameOf(last),
          periods: shown.map((m) => {
            const g = growth.get(m.period);
            const prev = series[series.indexOf(m) - 1];
            return { ...periodRow(m), ...(g?.comparable ? { growthSince: prev?.period, noiGrowth: fmtPct(g.noiGrowth), revenueGrowth: fmtPct(g.revenueGrowth), expenseGrowth: fmtPct(g.expenseGrowth), ...growthNotes(prev, m) } : {}) };
          }),
          ...(shown.length < series.length ? { truncated: `latest ${shown.length} of ${series.length} periods` } : {}),
          expenseCategoriesCover: `latest ${Math.min(3, shown.length)} periods`,
          expensesByCategoryUsd: Object.fromEntries(
            shown.slice(-3).map((m) => [m.period, Object.fromEntries(Object.entries(m.categories).sort((a, b) => b[1] - a[1] || byCode(a[0], b[0])).map(([k, v]) => [label(k), usd(v)]))]),
          ),
          sinceFirstPeriod: since.comparable
            ? { from: since.anchorPeriod, to: since.latestPeriod, noiGrowth: fmtPct(since.noiGrowth), revenueGrowth: fmtPct(since.revenueGrowth), noiCagr: fmtPct(since.noiCagr), ...growthNotes(at(since.anchorPeriod), at(since.latestPeriod)) }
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
  const label = categoryLabels(r);
  const d = decomposeNoiChange(noiImpactByCategory(a), noiImpactByCategory(b));
  return {
    data: {
      basis: LEDGER_BASIS, property: nameOf(b), from: a.period, to: b.period, grain: b.grainHint,
      noiFromUsd: usd(a.noi), noiToUsd: usd(b.noi), noiChangeUsd: usd(d.totalDelta),
      ...growthWarnings(a, b),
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
  const clean = cleaner(r.ctx, 'curated'); // an anomaly quotes the expense category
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
      note: 'Rules-engine output. capitalAction is advisory, not a decision. Anomalies compare anomalyPeriod with comparedWith, the period before it. Read any warningYtd or warningBasis before calling a change real.',
      ...without(r, sel.ids, series),
      properties: scores.map((s) => ({
        property: s.propertyName ?? s.propertyId, period: s.period, grain: series.get(s.propertyId)?.find((m) => m.period === s.period)?.grainHint ?? 'unknown', health: s.health, healthBand: s.healthBand,
        attention: s.attentionBand, capitalAction: s.capitalAction, noiPerSfQuartile: s.noiPerSfQuartile, reasons: s.reasons, anomalyPeriod: pairs.get(s.propertyId)?.[1].period ?? null, comparedWith: pairs.get(s.propertyId)?.[0].period ?? null,
        ...escrow(series.get(s.propertyId)?.find((m) => m.period === s.period)),
        ...growthNotes(pairs.get(s.propertyId)?.[0], pairs.get(s.propertyId)?.[1]),
        anomalies: anomalies.filter((a) => a.propertyId === s.propertyId).map((a) => ({ severity: a.severity, period: a.period, detail: clean(a.detail) })),
      })),
    },
    refs: propertyRefs(r.ctx.snapshot, scores.map((s) => s.propertyId)),
  };
}

function managerScorecards(r: Run): ToolResult {
  const metrics = propertyPeriodMetrics(r.db);
  const cards = pmScorecards(r.db, metrics);
  const clean = cleaner(r.ctx, 'curated');
  if (metrics.length === 0) return EMPTY_LEDGER;
  const blank = (pm: string | null): boolean => pm === null || pm.trim() === '';
  const managed = r.db.prepare('SELECT id, name, property_manager AS pm FROM property_master ORDER BY name, id').all() as Array<{ id: string; name: string; pm: string | null }>;
  const managerOf = new Map(managed.map((x) => [x.id, x.pm]));
  const series = byProperty(metrics);
  const noHistory = managed.filter((x) => !series.has(x.id));
  const carded = new Set(cards.map((c) => c.propertyManager));
  const uncarded = [...new Set(noHistory.flatMap((x) => (!blank(x.pm) && !carded.has(x.pm!) ? [x.pm!] : [])))].sort(byCode);
  // The rows pmScorecards averages: latest full year (else latest period) for the level, the latest
  // comparable pair for growth. Restated here only to label them.
  const rows = [...series.values()].map((s) => {
    const level = s.filter((m) => m.grainHint === 'year').at(-1) ?? s.at(-1)!;
    const g = growthSeries(s).filter((x) => x.comparable).at(-1);
    return { manager: managerOf.get(level.propertyId) ?? null, name: nameOf(level), level, pair: growthPair(s), noiGrowth: g?.noiGrowth ?? null, expenseGrowth: g?.expenseGrowth ?? null };
  });
  const unmanaged = managed.filter((x) => blank(x.pm)).map((x) => x.name);
  type ManagerRow = (typeof rows)[number];
  const span = (x: ManagerRow): string => (x.pair ? `${x.name}: ${x.pair[0].period} to ${grainOf(x.pair[1])}` : x.name);
  return {
    data: {
      basis: LEDGER_BASIS,
      note: 'Each average covers only the properties listed in its "From" list, over the periods shown, which can differ. notInAverage lists properties with P&L history that are not in one: no rentable SF on file, no two comparable periods, or an earlier figure of zero or less. noHistoryFor lists properties with no P&L history at all, and noManagerOnFile those with no manager on file; both are in no average.',
      ...without(r, null, series),
      ...(unmanaged.length > 0 ? { noManagerOnFile: unmanaged } : {}),
      ...(uncarded.length > 0 ? { managersWithNoHistory: uncarded.map(clean) } : {}),
      managers: cards.filter((c) => !blank(c.propertyManager)).map((c) => {
        const mine = rows.filter((x) => x.manager === c.propertyManager);
        const noPnl = noHistory.filter((x) => x.pm === c.propertyManager).map((x) => x.name);
        const inLevel = mine.filter((x) => x.level.noiPerSf !== null);
        const inNoi = mine.filter((x) => x.noiGrowth !== null);
        const inExpense = mine.filter((x) => x.expenseGrowth !== null);
        const inGrowth = mine.filter((x) => inNoi.includes(x) || inExpense.includes(x));
        const notIn = (used: ManagerRow[]): string[] => mine.filter((x) => !used.includes(x)).map((x) => x.name);
        const left = Object.fromEntries(Object.entries({ noiPerSf: notIn(inLevel), noiGrowth: notIn(inNoi), expenseGrowth: notIn(inExpense) }).filter(([, v]) => v.length > 0));
        const bases = [...new Set(inLevel.map((x) => x.level.basis ?? 'unknown'))].sort();
        const flagged = mine.map((x) => ({ property: x.name, ...(inLevel.includes(x) ? escrow(x.level) : {}), ...(inGrowth.includes(x) ? growthEscrow(x.pair) : {}) })).filter((x) => Object.keys(x).length > 1);
        const growth = inGrowth.map((x) => ({ property: x.name, ...growthWarnings(x.pair?.[0], x.pair?.[1]) })).filter((x) => Object.keys(x).length > 1);
        return {
          manager: clean(c.propertyManager), propertiesWithHistory: c.propertyCount, avgNoiPerSf: psf(c.avgNoiPerSf),
          noiPerSfFrom: inLevel.map((x) => `${x.name}: ${grainOf(x.level)}`),
          avgNoiGrowth: fmtPct(c.avgNoiGrowth), noiGrowthFrom: inNoi.map(span),
          avgExpenseGrowth: fmtPct(c.avgExpenseGrowth), expenseGrowthFrom: inExpense.map(span),
          ...(Object.keys(left).length > 0 ? { notInAverage: left } : {}),
          ...(noPnl.length > 0 ? { noHistoryFor: noPnl } : {}),
          ...(inLevel.some((x) => x.level.grainHint !== 'year') ? { warningGrain: 'The NOI/SF average includes partial-year periods, so it is not a 12-month figure; see noiPerSfFrom.' } : {}),
          ...(bases.length > 1 ? { warningBasis: `The NOI/SF average mixes accounting bases (${bases.join(', ')}).` } : {}),
          ...(growth.length > 0 ? { growthWarnings: growth } : {}),
          ...(flagged.length > 0 ? { escrowCaveats: flagged } : {}),
          ...(c.smallSample ? { caution: 'Small sample; do not rank on this.' } : {}),
        };
      }),
    },
    refs: [],
  };
}

interface CandidateRow { id: string; source: string; state: string | null; address: string | null; county: string | null; market: string | null; rentableSf: number | null; notionDealId: string | null; scoredAt: string | null }

type SnapshotDeal = PortfolioSnapshot['deals'][number];
type RecordKey = Pick<CandidateRow, 'id' | 'address' | 'notionDealId'>;
const isLinked = (c: RecordKey, d: SnapshotDeal): boolean => d.id === c.notionDealId || `deal:${d.id}` === c.id;
/** The record's address is exactly the deal's name or street address. */
const sameText = (c: RecordKey, d: SnapshotDeal): boolean => {
  const key = norm(c.address ?? '');
  return key !== '' && [d.name, d.shortName, /\d/.test(d.location ?? '') ? d.location : null].some((f) => f !== null && norm(f) === key);
};

/**
 * Hard Invariant 3 for acquisition candidates. acq_candidates carries no confidential flag. The pipeline's own policy
 * (notion-deals.ts mergeDeals) is that an unmatched deal is confidential, so a pipeline record is shown only when it
 * exactly matches a deal the live roster leaves public, and only under that deal's own name. A match is still dropped
 * when it also touches a confidential deal by name, id, street word or number: exact to SHOW, loose to HIDE.
 *
 * Whose score it is: the deal the record links to. A deal kept from the seed list has its seed id while the record
 * stores the Notion page id, so that link leads nowhere here; the record then counts only when one deal and no
 * other Notion record fits. A record that never had a link must also agree on the state.
 */
function publicDeal(c: CandidateRow, linkedRecords: readonly RecordKey[], ctx: WarehouseToolContext, conf: ReturnType<typeof confidentialScope>, street: StreetMatcher): SnapshotDeal | null {
  const matches = ctx.snapshot.deals.filter((d) => isLinked(c, d) || sameText(c, d));
  if (norm(c.address ?? '') === '' || matches.length === 0 || matches.some((d) => d.confidential)) return null;
  if ([c.address, c.id, c.market, c.county].some((f) => conf.mentions(f))) return null;
  if (street.address(c.address)) return null;
  if (ctx.confidentialScan?.([c.id, c.address, c.county, c.market])) return null;
  const byId = matches.filter((d) => isLinked(c, d));
  if (byId.length > 0) return byId.length === 1 ? byId[0]! : null;
  if (matches.length > 1) return null;
  const deal = matches[0]!;
  const typed = c.state?.trim().toUpperCase() ?? '';
  const state = /^[A-Z]{2}$/.test(typed) ? typed : null;
  const dealState = stateOf(deal.location) ?? stateOf(deal.name);
  if (c.notionDealId === null) return state !== null && state === dealState ? deal : null;
  if (state !== null && dealState !== null && state !== dealState) return null;
  return linkedRecords.some((o) => o.id !== c.id && (isLinked(o, deal) || sameText(o, deal))) ? null : deal;
}

function dealScores(r: Run): ToolResult {
  if (pipelineDown(r.ctx)) {
    return { data: { error: 'Deal scores are unavailable while the deal pipeline cannot be read.' }, refs: [] };
  }
  const conf = confidentialScope(r.ctx.snapshot);
  const street = streetMatcher(r.ctx.snapshot);
  const q = norm(str(r.input.query));
  // Whatever their status: a passed duplicate still makes it unclear whose score a record holds.
  const linkedRecords = r.db.prepare('SELECT id, address, notion_deal_id AS notionDealId FROM acq_candidates WHERE notion_deal_id IS NOT NULL').all() as RecordKey[];
  const rows = (r.db.prepare(`
    SELECT c.id, c.source, c.state, c.address, c.county, c.market, c.rentable_sf AS rentableSf, c.notion_deal_id AS notionDealId,
           COALESCE(c.current_scored_at, s.scored_at) AS scoredAt
    FROM acq_candidates c JOIN acq_scores s ON s.id = c.current_score_id
    WHERE c.status = 'active' AND s.verdict <> 'KILLED' AND c.source <> 'parcel-screen'
    -- Same order as GET /acq/intel: a flagged deal never outranks a clean PURSUE (audit G4).
    ORDER BY CASE s.verdict WHEN 'PURSUE' THEN 0 WHEN 'WATCH' THEN 1 WHEN 'PASS' THEN 2 WHEN 'FLOOR-FLAGGED' THEN 3 WHEN 'GATE-FLAGGED' THEN 4 ELSE 5 END,
             s.composite DESC, c.created_at DESC, c.id
  `).all() as CandidateRow[])
    .flatMap((c) => { const deal = publicDeal(c, linkedRecords, r.ctx, conf, street); return deal ? [{ c, deal }] : []; })
    .filter(({ deal }) => q === '' || [deal.name, deal.shortName].some((f) => f !== null && norm(f).includes(q)));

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
      coverage: 'Only pipeline deals that match a deal cleared as public. County parcel candidates are never included; the Acquisitions screen has them. This list is never complete.',
      order: 'By stored verdict (PURSUE, WATCH, PASS, then flagged), then composite. Killed deals are left out. record is the source of the score: one deal can have a record from each source, scored separately.',
      freshness: 'Only scoreState "current" is a live verdict. Otherwise report the past result as out of date and say it needs a re-score.',
      candidates: shown.rows.map(({ c, deal }) => {
        const f = classifyLatestScore(r.db, c.id, live);
        const s = f.score;
        const result = s && { composite: s.composite, verdict: s.verdict, tier: s.tier, confidence: s.confidence, reasons: s.reasons.map((t) => (conf.mentions(t) ? REDACTED_DETAIL : t)) };
        return {
          deal: deal.shortName ?? deal.name, record: c.source, sf: c.rentableSf, scoredAt: c.scoredAt, scoreState: f.state,
          ...(f.state === 'current' ? result : { outOfDateBecause: f.staleReasons, pastResult: result }),
        };
      }),
      ...(shown.truncated ? { truncated: shown.truncated } : {}),
    },
    refs: shown.rows.map(({ deal }) => ({ type: 'deal' as const, id: deal.id, label: deal.shortName ?? deal.name })),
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
  // The engine keeps one row per property, its latest tax year, whose bill is often not out yet.
  const lastBill = r.db.prepare(`SELECT tax_year AS taxYear, annual_tax_billed AS billed FROM property_tax_assessments
                                 WHERE property_id = ? AND annual_tax_billed IS NOT NULL ORDER BY tax_year DESC LIMIT 1`);
  const earlierBill = (id: string): Record<string, unknown> => {
    const b = lastBill.get(id) as { taxYear: number; billed: number } | undefined;
    return b ? { lastBill: { taxYear: b.taxYear, billedUsd: usd(b.billed) } } : {};
  };
  return {
    data: {
      basis: 'Assessments and tax bills are 100% of the property. Each row is the latest tax year on file; if that year has no bill yet, lastBill is the most recent bill and its own year. assessedValueUsd is a taxable value: it equals the county\'s market value only when assessmentRatio is 100%. Appeal savings are as entered, basis not recorded. savingsOxfordShareUsd is Oxford-share. Opportunities are advisory. Appeal notes and assessment sources are not included.',
      asOf: rep.asOf,
      ...without(r, sel.ids, new Set(assessments.map((a) => a.propertyId)), 'noAssessmentFor'),
      assessments: assessments.map((a) => ({
        property: name(a.propertyId), taxYear: a.taxYear, jurisdiction: clean(a.jurisdiction), assessedValueUsd: usd(a.assessedValue), assessmentRatio: a.assessmentRatio === null ? 'not on file' : fmtPct(a.assessmentRatio),
        annualTaxBilledUsd: usd(a.annualTaxBilled), millage: a.millageRate, asOf: a.asOf,
        ...(a.annualTaxBilled === null ? earlierBill(a.propertyId) : {}),
      })),
      opportunities: rep.opportunities.filter((o) => inScope(o.propertyId)).map((o) => ({
        property: o.propertyName ?? name(o.propertyId), kind: o.kind, detail: o.detail, savingsOxfordShareUsd: usd(o.savingsOxfordShare),
        ...(o.indeterminate ? { indeterminate: 'An input is missing, so no savings figure can be stated.' } : {}),
      })),
      appeals: rep.appeals.filter((a) => inScope(a.propertyId)).map((a) => ({
        property: name(a.propertyId), taxYear: a.taxYear, status: a.status, filed: a.filedDate,
        estSavingsUsd: usd(a.estSavingsAnnual), realizedSavingsUsd: usd(a.realizedSavingsAnnual),
      })),
      ...(assessments.length === 0 ? { note: 'No assessments are loaded for this request.' } : {}),
    },
    refs: propertyRefs(r.ctx.snapshot, assessments.map((a) => a.propertyId)),
  };
}

// The same text on every call: a notice only when something is left out would disclose that it was.
const INSURANCE_COVERAGE = 'Only policies whose location is matched to an owned property. Any others are left out of this list and the total, so a property under noMatchedPolicyFor may still be insured. The median is given only when every policy it counts is in this list.';
/** Soonest expiry first, then by content: the row id depends on import order. */
const expiryOrder = (a: PolicyEconomics, b: PolicyEconomics): number =>
  (a.daysToExpiry === b.daysToExpiry ? 0 : (a.daysToExpiry ?? Infinity) - (b.daysToExpiry ?? Infinity)) ||
  byText(a.propertyId, b.propertyId) || byText(a.policyType, b.policyType) || byText(a.carrier, b.carrier) ||
  a.premium - b.premium || (a.tiv ?? -1) - (b.tiv ?? -1) || byText(a.policyId, b.policyId);

function insurance(r: Run): ToolResult {
  const raw = str(r.input.property);
  const q = norm(raw);
  const rep = buildInsuranceAnalysis(r.db, today());
  const clean = cleaner(r.ctx);
  const names = new Map(masterRows(r.db).map((p) => [p.id, p.name]));
  // Owned only. A policy whose location key resolves to no property_master row carries just a typed label,
  // which may be a deal's; it is left out before any match, total or error list.
  const book = rep.renewalCalendar.filter((p) => names.has(p.propertyId ?? '')).sort(expiryOrder);
  const nameFor = (p: PolicyEconomics): string => names.get(p.propertyId ?? '')!;
  // With a policy the median counts left out, the median would describe more than is shown.
  const inBook = new Set(book.map((p) => p.policyId));
  const median = rep.benchmark.sufficient
    && rep.renewalCalendar.every((p) => inBook.has(p.policyId) || p.cohort !== 'property-package' || p.ratePer100Tiv === null || p.renewalBucket === 'expired');
  const ids = new Set(masterRows(r.db).filter((p) => [p.id, p.name, p.address].some((f) => q !== '' && named(f, q))).map((p) => p.id));
  const policies = raw === '' ? book : book.filter((p) => ids.has(p.propertyId ?? ''));
  if (raw !== '' && policies.length === 0) {
    return { data: { error: `No policy matched to an owned property fits "${raw}".`, coverage: INSURANCE_COVERAGE, matchedProperties: [...new Set(book.map(nameFor))].sort(byCode) }, refs: [] };
  }
  // The engine reads a blank or negative premium as 0; say "not on file" instead of quoting $0.
  const noPremium = new Set((r.db.prepare('SELECT id FROM property_insurance_policies WHERE premium_annual IS NULL OR premium_annual < 0').all() as Array<{ id: number }>).map((x) => String(x.id)));
  // The register has no status column; the workbook's own row says a policy was cancelled. A replacement can share the
  // line and the dates, so the policy number decides, however it is punctuated; with no number on one side every row of that term must be cancelled.
  const plainNo = (n: string | null | undefined): string => (n ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const inWorkbook = r.ctx.snapshot.insurance ?? [];
  const cancelled = new Set((r.db.prepare('SELECT id, property_id AS k, policy_number AS n, expiration_date AS e FROM property_insurance_policies').all() as Array<{ id: number; k: string; n: string | null; e: string | null }>)
    .filter((x) => {
      const term = inWorkbook.filter((p) => p.id === x.k && (p.expires ?? null) === x.e);
      const n = plainNo(x.n);
      const same = term.filter((p) => n !== '' && plainNo(p.policyNo) === n);
      const rows = same.length > 0 ? same : n === '' || term.every((p) => plainNo(p.policyNo) === '') ? term : [];
      return rows.length > 0 && rows.every((p) => p.status === 'Cancelled');
    }).map((x) => String(x.id)));
  const count = (f: (p: (typeof policies)[number]) => boolean): number => policies.filter(f).length;
  const shown = cap(policies, 40);
  return {
    data: {
      basis: 'Policy register, latest term on file for each policy, which may have expired. A policy the current workbook marks cancelled says renewal "cancelled", whatever its expiry date. Premiums and insured values are the amounts on the policy, not scaled to Oxford-share. The benchmark is the own-book median, not a market rate; premiumVsMedianUsd is positive above it and negative below, and is dispersion, not promised savings.',
      asOf: rep.asOf,
      totalPremiumUsd: usd(policies.reduce((sum, p) => sum + p.premium, 0)),
      totalCovers: { policies: policies.length, cancelled: count((p) => cancelled.has(p.policyId)), expired: count((p) => p.renewalBucket === 'expired'), expiryUnknown: count((p) => p.renewalBucket === 'unknown'), premiumNotOnFile: count((p) => noPremium.has(p.policyId)), insuredValueNotOnFile: count((p) => p.tiv === null) },
      totalNote: 'The total counts any cancelled policies and expired terms, and any premium not on file as zero; see totalCovers.',
      coverage: INSURANCE_COVERAGE,
      ...without(r, raw === '' ? null : ids, new Set(policies.map((p) => p.propertyId ?? '')), 'noMatchedPolicyFor'),
      medianCovers: 'Unexpired property and package policies only; do not hold another policy type against it.',
      medianRatePer100InsuredValue: median ? psf(rep.benchmark.medianRatePer100Tiv) : 'not available',
      byExpiry: shown.rows.map((p) => {
        const blank = noPremium.has(p.policyId);
        return {
          property: nameFor(p), type: clean(p.policyType), carrier: clean(p.carrier), premiumUsd: blank ? 'not on file' : usd(p.premium), insuredValueUsd: usd(p.tiv),
          ratePer100: blank ? null : psf(p.ratePer100Tiv), daysToExpiry: p.daysToExpiry, renewal: cancelled.has(p.policyId) ? 'cancelled' : p.renewalBucket, premiumVsMedianUsd: blank || !median ? null : usd(p.excessPremiumVsMedian),
        };
      }),
      ...(shown.truncated ? { truncated: shown.truncated } : {}),
      ...(policies.length === 0 ? { note: 'No policy on file is matched to an owned property.' } : {}),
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

/** Total orders, so a tie at the row limit never depends on insertion order. */
const byText = (a: string | null, b: string | null): number => byCode(a ?? '', b ?? '');
const quoteOrder = (a: PcaQuoteRow, b: PcaQuoteRow): number => byText(b.docDate, a.docDate) || byText(a.title, b.title) || byText(a.quoteKey, b.quoteKey);
const dueOrder = (a: PcaLifecycleRow, b: PcaLifecycleRow): number =>
  (a.dueYear ?? Infinity) === (b.dueYear ?? Infinity)
    ? (b.totalUsd ?? -1) - (a.totalUsd ?? -1) || byText(a.propertyKey, b.propertyKey) || byText(a.system, b.system) || byText(a.reportId, b.reportId)
    : (a.dueYear ?? Infinity) - (b.dueYear ?? Infinity);

const WARRANTY_RANK: Record<ClockScheduleRow['warrantyStatus'], number> = { expired: 0, 'ends-this-year': 1, expiring: 2, active: 3, unknown: 4 };
const warrantyOrder = (a: ClockScheduleRow, b: ClockScheduleRow): number =>
  WARRANTY_RANK[a.warrantyStatus] - WARRANTY_RANK[b.warrantyStatus] || (a.warrantyEndYear ?? 9999) - (b.warrantyEndYear ?? 9999) ||
  byText(a.propertyKey, b.propertyKey) || byText(a.component, b.component) || (a.installYear ?? 0) - (b.installYear ?? 0);

/** Repeats a pass until it adds nothing, so a chain of curated facts is followed whatever order the file lists it in. */
function untilStable(size: () => number, pass: () => void): void {
  for (let before = -1; before !== size();) {
    before = size();
    pass();
  }
}

/** Strictly later, on the part both dates give: "2025-06" is not later than "2025". False when either is unknown. */
function isLater(a: string | null, b: string | null): boolean {
  if (a === null || b === null || ![a, b].every((d) => /^\d{4}(-\d{2}){0,2}$/.test(d))) return false;
  const n = Math.min(a.length, b.length);
  return a.slice(0, n) > b.slice(0, n);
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
  // The register keeps one current report per key. Buildings filed under one key by their labels each keep their own
  // newest report here, so a report filed under the wrong key never hides the property's own.
  const labelOf = new Map((r.db.prepare('SELECT report_id AS id, property_label AS label FROM pca_reports').all() as Array<{ id: string; label: string }>).map((x) => [x.id, x.label]));
  const reports = register.properties.flatMap((p) => {
    const byLabel = new Map<string, typeof p>();
    for (const b of [p.current, ...p.history]) { // newest first
      const label = labelOf.get(b.reportId) ?? p.propertyLabel;
      const seen = byLabel.get(labelKey(label));
      if (seen) seen.history.push(b);
      else byLabel.set(labelKey(label), { ...p, propertyLabel: label, current: b, history: [] });
    }
    return [...byLabel.values()];
  });
  const newestInKey = new Set(register.properties.map((p) => p.current.reportId));
  const full = applyPcaOverlay({ ...register, properties: reports }, curated.overlay);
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
  untilStable(() => masterOf.size, () => {
    for (const x of curated.extraAssetFacts) {
      const m = masterOf.get(x.supersedesPropertyKey ?? '');
      if (m !== undefined && !masterOf.has(x.propertyKey)) masterOf.set(x.propertyKey, m);
    }
  });
  const nameOfKey = (k: string): string => names.get(masterOf.get(k) ?? '') ?? k;
  // Rows are filed under a property by a word in their label, so another building on a like-named street can land
  // under an owned one. Each row therefore carries its own label, and one that points at a confidential deal is dropped.
  const masters = new Map(masterRows(r.db).map((p) => [p.id, p]));
  const conf = confidentialScope(r.ctx.snapshot);
  const street = streetMatcher(r.ctx.snapshot);
  const isOwn = (key: string, label: string): boolean => {
    const m = masters.get(masterOf.get(key) ?? '');
    return m !== undefined && [m.id, m.name, m.address].some((t) => t !== null && norm(t) === norm(label));
  };
  const fits = (key: string, label: string): boolean => {
    const m = masters.get(masterOf.get(key) ?? '');
    if (!m) return false;
    if (isOwn(key, label)) return true;
    if (conf.mentions(label) || r.ctx.confidentialScan?.(label)) return false;
    return !street.label(label, [m.id, m.name, m.address]);
  };
  const owned = <T extends { propertyKey: string; propertyLabel: string }>(rows: T[]): T[] => rows.filter((x) => fits(x.propertyKey, x.propertyLabel));
  const ownedText = [...masterOf.keys()].flatMap((k) => [k, masterOf.get(k)!, nameOfKey(k)]).map(norm);
  const labels = r.db.prepare(`SELECT property_key AS k, property_label AS label FROM pca_reports
                               UNION SELECT property_key, property_label FROM asset_facts
                               UNION SELECT property_key, property_label FROM capex_quotes`).all() as Array<{ k: string; label: string }>;
  const notOwned = labels
    .filter((x) => !fits(x.k, x.label)).flatMap((x) => (masterOf.has(x.k) ? [norm(x.label)] : [norm(x.k), norm(x.label)])).filter((n) => n !== '' && !ownedText.includes(n));
  const cleanDeal = cleaner(r.ctx);
  // Already checked by fits(), against the property's own words; only an outage still withholds it.
  const filedAs = (x: { propertyKey: string; propertyLabel: string }): string => (pipelineDown(r.ctx) && !isOwn(x.propertyKey, x.propertyLabel) ? OUTAGE_DETAIL : x.propertyLabel);
  const clean = (t: string | null): string | null => (t !== null && notOwned.some((n) => named(t, n)) ? 'Text withheld: it names a building outside the owned list.' : cleanDeal(t));

  const q = norm(str(r.input.property));
  if (str(r.input.property) !== '' && q === '') return { data: { error: 'Name a property.' }, refs: [] };
  // Several buildings can be filed under one property: asked for by its own name, a building answers alone.
  const asked = new Set([...masters.values()].filter((p) => q !== '' && [p.id, p.name, p.address].some((f) => named(f, q))).map((p) => p.id));
  // One building's records can spell its label differently, so a label names its key and the key finds them all.
  const askedKeys = new Set([...labels.map((x) => ({ propertyKey: x.k, propertyLabel: x.label })), ...schedule]
    .filter((x) => q !== '' && fits(x.propertyKey, x.propertyLabel) && (named(x.propertyKey, q) || (!pipelineDown(r.ctx) && named(x.propertyLabel, q)))).map((x) => x.propertyKey));
  // A curated fact can sit under its own key for the same building.
  untilStable(() => askedKeys.size, () => {
    for (const x of curated.extraAssetFacts) {
      const pair = [x.propertyKey, x.supersedesPropertyKey ?? x.propertyKey];
      if (pair.some((k) => askedKeys.has(k))) pair.forEach((k) => askedKeys.add(k));
    }
  });
  const has = (x: { propertyKey: string }): boolean => q === '' || asked.has(masterOf.get(x.propertyKey) ?? '') || askedKeys.has(x.propertyKey);
  const coverage = 'Owned properties only. Open items, quote titles and scopes, and data warnings are written notes and are not included; the Property Condition screen has them. Some records are left out, so a property under noConditionReportFor may still have one on that screen.';
  const props = owned(full.properties).filter(has);
  // Among the reports SHOWN for the key, so a withheld one is never hinted at, and by corrected date.
  const newer = (p: (typeof props)[number]): Record<string, unknown> => {
    const n = props.filter((x) => x.propertyKey === p.propertyKey).reduce((best, x) => (isLater(x.current.reportDate, best.current.reportDate) ? x : best), p);
    return n === p ? {} : { newerReportInGroup: { filedAs: filedAs(n), reportDate: n.current.reportDate } };
  };
  // From the corrected date: the register's own ageYears was computed before the correction.
  const ageOf = (date: string | null): number | null => (date === null ? null : Math.max(0, Number(full.asOf.slice(0, 4)) - Number(date.slice(0, 4))));
  // No forecast from a report that is history, by its corrected status. Nor from one whose year was corrected:
  // the engine counted its due years from the old date, so they are off by the correction. The report says so.
  const yearIn = (date: string | null): string => (date ?? '').slice(0, 4);
  const storedYear = new Map(reports.map((p) => [p.current.reportId, yearIn(p.current.reportDate)]));
  const redated = new Set(full.properties.filter((p) => storedYear.get(p.current.reportId) !== yearIn(p.current.reportDate)).map((p) => p.current.reportId));
  // The engine also drops every component of a report stored as stale, so a correction that revives it leaves none.
  const revived = new Set(reports.filter((p) => reportStatus(p.current) === 'STALE').map((p) => p.current.reportId));
  const staleIds = new Set(full.properties.filter((p) => p.status === 'STALE').map((p) => p.current.reportId));
  const lifecycle = cap(owned(full.lifecycle).sort(dueOrder).filter((l) => has(l) && !staleIds.has(l.reportId) && !redated.has(l.reportId) && l.reportDate !== null && Number(l.reportDate.slice(0, 4)) >= STALE_BEFORE_YEAR));
  const ownedSchedule = owned(schedule).sort(warrantyOrder).filter(has);
  const warranties = cap(ownedSchedule.filter((s) => q !== '' || ['expired', 'ends-this-year', 'expiring'].includes(s.warrantyStatus)));
  const unlisted = (status: ClockScheduleRow['warrantyStatus']): number => ownedSchedule.filter((s) => s.warrantyStatus === status).length;
  const quotes = cap(owned(full.quotes).filter(has).sort(quoteOrder));
  if (q !== '' && props.length + lifecycle.rows.length + warranties.rows.length + quotes.rows.length === 0) {
    return { data: { error: 'No condition records match that property.', coverage, properties: owned(full.properties).map((p) => nameOfKey(p.propertyKey)) }, refs: [] };
  }
  return {
    data: {
      basis: 'Consultant figures are estimates, 100% of the building or buildings in filedAs, the label on the record itself. One property can have separate records for several buildings, and a portfolio report can overlap them, so never add them together. If filedAs is a different address than property, say the record may be filed under the wrong property. If newerReportInGroup is set, that newer report may replace this one. Only quotes marked "executed" are actual contracts. A report with status STALE is history, not a current estimate. State the report date. If dataFlagsOnScreen is set, that report has written warnings about its figures: say so and point to the Property Condition screen.',
      coverage,
      asOf: full.asOf,
      ...without(r, q === '' ? null : asked, new Set(props.map((p) => masterOf.get(p.propertyKey)!)), 'noConditionReportFor'),
      reports: props.map((p) => ({
        property: nameOfKey(p.propertyKey), filedAs: filedAs(p), reportDate: p.current.reportDate, ageYears: ageOf(p.current.reportDate), consultant: clean(p.current.consultant), status: p.status,
        immediateUsd: usd(p.current.immediateUsd), shortTermUsd: usd(p.current.shortTermUsd), reservesUsd: usd(p.current.reservesUninflUsd), reservesInflatedUsd: usd(p.current.reservesInflUsd), reserveTermYears: p.current.termYears,
        ...(p.flags.length > 0 ? { dataFlagsOnScreen: p.flags.length } : {}),
        ...newer(p),
        ...(p.history.length > 0 ? { olderReportsOnScreen: p.history.length } : {}),
        ...(p.status === 'STALE' ? {} : !newestInKey.has(p.current.reportId)
          ? { componentsNote: 'Components due are not worked out for this report. That does not mean nothing is due.' }
          : redated.has(p.current.reportId)
          ? { componentsNote: 'Components due are left out for this report: its date was corrected and their due years were counted from the old one.' }
          : revived.has(p.current.reportId) ? { componentsNote: 'Components due are left out for this report: it was filed as out of date and later corrected, so none were worked out for it. That does not mean nothing is due.' } : {}),
      })),
      componentsDue: lifecycle.rows.map((l) => ({ property: nameOfKey(l.propertyKey), filedAs: filedAs(l), system: clean(l.system), dueYear: l.dueYear, estimateUsd: usd(l.totalUsd) })),
      warranties: warranties.rows.map((w) => ({ property: nameOfKey(w.propertyKey), filedAs: filedAs(w), component: clean(w.component), installed: w.installYear, warrantyEnds: w.warrantyEndYear, status: w.warrantyStatus })),
      ...(q === '' ? { warrantiesNotListed: { active: unlisted('active'), noEndDate: unlisted('unknown') } } : {}),
      quotes: quotes.rows.map((x) => ({
        property: nameOfKey(x.propertyKey), filedAs: filedAs(x), vendor: clean(x.vendor), trade: clean(x.trade), date: x.docDate, evidence: x.evidenceClass,
        quotedUsd: usd(x.quotedUsd), actualUsd: usd(x.actualUsd),
      })),
      ...(() => {
        const t = { componentsDue: lifecycle.truncated, warranties: warranties.truncated, quotes: quotes.truncated };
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
