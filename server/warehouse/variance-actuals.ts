// server/warehouse/variance-actuals.ts
//
// Warehouse-backed ACTUALS for the closed-deal variance review (doctrine v4.33; spec
// docs/superpowers/specs/2026-12-17-closed-deal-variance-loop-design.md), plus the frozen
// at-close baseline as the UNDERWRITTEN side. Read-only: every query here is a SELECT.
//
// Output rows follow the back-test workbook's Variance_Review columns. Delta, delta % and the
// ROUTE verdict stay workbook formulas: this module never computes a verdict and never proposes a
// weight, floor or governor change.
//
// Rules carried from the doctrine:
//   - every figure is source-tagged; a missing figure is 'DATA-GAP' with the reason, never estimated
//   - NOI reuses propertyPeriodMetrics (the repo's one NOI definition, 100% basis)
//   - the baseline is read as frozen; the actual side never feeds back into it (no hindsight)
import { VARIANCE_LINES } from '../../src/contracts/deal-baseline';
import type { BaselineRow, VarianceLine } from '../../src/contracts/deal-baseline';
import { baselineTableExists, originalBaseline } from './deal-baseline';
import type { WarehouseDb } from './db';
import { propertyPeriodMetrics, selectCoherentBatch } from './metrics';
import type { PeriodMetrics } from './metrics';
import { addMonths, reviewMarks, selectActualPeriod } from './variance-periods';
import type { ReviewMark } from './variance-periods';

export const DATA_GAP = 'DATA-GAP' as const;
type Gap = typeof DATA_GAP;

/** One closed deal as the extractor is told about it. Close date is explicit and sourced, never read
 *  from property_master.acquisition_date (the back-test Recon found five conflicting close dates). */
export interface DealSpec {
  dealKey: string;
  label: string;
  propertyId: string;
  closeDate: string;
  closeDateSource: string;
}

export interface VarianceRow {
  dealKey: string;
  property: string;
  closeDate: string;
  monthsSinceClose: number;
  reviewMarkMonths: number;
  reviewMark: string;
  line: VarianceLine;
  unit: string;
  underwritten: number | Gap;
  underwrittenSource: string;
  actual: number | Gap;
  actualSource: string;
  note: string;
}

export interface VarianceExtract {
  rows: VarianceRow[];
  notDue: Array<{ dealKey: string; nextMark: ReviewMark | null }>;
}

interface Actual {
  value: number | Gap;
  source: string;
}

const gap = (reason: string): Actual => ({ value: DATA_GAP, source: `${DATA_GAP}: ${reason}` });
const r2 = (n: number) => Math.round(n * 100) / 100;
const usd = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`;

/** Whole months from close to as-of (the largest m with close + m months <= as-of). */
export function monthsSinceClose(closeDate: string, asOf: string): number {
  let m = (Number(asOf.slice(0, 4)) - Number(closeDate.slice(0, 4))) * 12 + (Number(asOf.slice(5, 7)) - Number(closeDate.slice(5, 7)));
  while (m > 0 && addMonths(closeDate, m) > asOf) m -= 1;
  return Math.max(m, 0);
}

// ── capex by system ────────────────────────────────────────────────────────────────────────────
type CapexSystem = 'roof' | 'paving' | 'hvac' | 'doors' | 'electrical';
const CAPEX_SYSTEM_LINE: Record<CapexSystem, VarianceLine> = {
  roof: 'CapEx: roof',
  paving: 'CapEx: paving',
  hvac: 'CapEx: HVAC',
  doors: 'CapEx: doors',
  electrical: 'CapEx: electrical',
};
interface LedgerRow {
  propertyId: string;
  propertyName: string | null;
  period: string;
  rawAccount: string;
  classification: string;
  normalizedCategory: string;
  amount: number;
  rentableSf: number | null;
  ownershipPct: number;
  grainHint: string | null;
  basis: string | null;
  importId: number;
  periodEnd: string | null;
  importedAt: string | null;
  periodStart: string | null;
}

function capexRows(db: WarehouseDb, propertyId: string, period: string): LedgerRow[] {
  const rows = db
    .prepare(
      `SELECT l.property_id AS propertyId, p.name AS propertyName, l.period,
              l.raw_account AS rawAccount, l.classification, l.normalized_category AS normalizedCategory, l.amount,
              p.rentable_sf AS rentableSf, COALESCE(p.ownership_pct, 1) AS ownershipPct,
              b.period_grain AS grainHint, b.basis AS basis, l.import_id AS importId, b.period_end AS periodEnd, b.period_start AS periodStart,
              b.imported_at AS importedAt
       FROM ledger_entries l
       LEFT JOIN property_master p ON p.id = l.property_id
       LEFT JOIN import_batches b ON b.id = l.import_id
       WHERE l.is_active = 1 AND l.property_id = ? AND l.period = ?
       ORDER BY l.id`,
    )
    .all(propertyId, period) as LedgerRow[];
  // Same coherent-batch rule propertyPeriodMetrics uses for NOI, so capex and NOI never read different imports.
  return rows.length === 0 ? [] : (selectCoherentBatch(rows) as LedgerRow[]); // same objects, a subset of `rows`
}

/**
 * A ledger year is usable only when the batch the NOI and capex come from really runs Jan 1 to Dec 31.
 * The import grain comes from the file name, so a "year" batch can be a half year, a mid-year handover,
 * or carry no dates; and when two active batches cover different parts of one year only one is read
 * (selectCoherentBatch), which would present half a year as the whole. Returns the reason it is not
 * a full year, or null.
 */
function yearBatchProblem(db: WarehouseDb, propertyId: string, period: string): string | null {
  const batches = db
    .prepare(
      `SELECT DISTINCT b.id AS id, b.period_start AS s, b.period_end AS e
       FROM ledger_entries l JOIN import_batches b ON b.id = l.import_id
       WHERE l.is_active = 1 AND l.property_id = ? AND l.period = ?`,
    )
    .all(propertyId, period) as Array<{ id: number; s: string | null; e: string | null }>;
  if (batches.length === 0) return null;
  const full = (b: { s: string | null; e: string | null }) => b.s?.slice(0, 10) === `${period}-01-01` && b.e?.slice(0, 10) === `${period}-12-31`;
  const chosenId = capexRows(db, propertyId, period)[0]?.importId;
  const chosen = batches.find((b) => b.id === chosenId);
  if (!chosen || !full(chosen)) {
    return `ledger batch for FY${period} does not run ${period}-01-01 to ${period}-12-31 (start ${chosen?.s?.slice(0, 10) ?? 'missing'}, end ${chosen?.e?.slice(0, 10) ?? 'missing'}): not a full year`;
  }
  // A same-year YTD (or any batch wholly inside the year) coexists with its full year by design, and the
  // coherent-batch rule resolves it in the full year's favour. Only a batch that is undated or reaches
  // outside the year makes the figures ambiguous.
  const inside = (b: { s: string | null; e: string | null }) =>
    b.s !== null && b.e !== null && b.s.slice(0, 10) >= `${period}-01-01` && b.e.slice(0, 10) <= `${period}-12-31`;
  if (batches.some((b) => b.id !== chosen.id && !inside(b))) {
    return `another active import batch for FY${period} is undated or reaches outside the year, so the year's figures are ambiguous`;
  }
  return null;
}

// Ruling 2026-12-18 (Gabriel, after six refute rounds): the ledger carries no system tag on a capex
// row, and an account NAME cannot prove a roof, paving, HVAC, doors or electrical total (every round
// found another phrase that slipped through). So no system line is read from the ledger: each is
// DATA-GAP with the year's total capex in the note. Swap in a PCA-register or account-to-system
// mapping later and the lines return.
function capexActuals(db: WarehouseDb, propertyId: string, period: string): Map<VarianceLine, Actual> {
  const out = new Map<VarianceLine, Actual>();
  const capex = capexRows(db, propertyId, period).filter((r) => r.classification === 'capex');
  if (capex.length === 0) {
    for (const line of Object.values(CAPEX_SYSTEM_LINE)) out.set(line, gap(`no capex rows in the ledger for FY${period}`));
    return out;
  }
  const totalC = capex.reduce((n, r) => n + Math.round(r.amount * 100), 0); // integer cents: row-order independent
  for (const line of Object.values(CAPEX_SYSTEM_LINE)) {
    out.set(
      line,
      gap(`ledger capex rows carry no system tag and account names cannot prove a system total; total FY${period} capex ${usd(totalC / 100)} (${capex.length} rows) is not split by system`),
    );
  }
  return out;
}

// ── tax and insurance ──────────────────────────────────────────────────────────────────────────
function taxActual(db: WarehouseDb, propertyId: string, year: number): Actual {
  const row = db
    .prepare('SELECT annual_tax_billed AS billed, source FROM property_tax_assessments WHERE property_id = ? AND tax_year = ?')
    .get(propertyId, year) as { billed: number | null; source: string } | undefined;
  if (!row) return gap(`no tax bill recorded for tax_year ${year}`);
  if (row.billed === null) return gap(`tax_year ${year} row has no billed amount`);
  return {
    value: r2(row.billed),
    source: `property_tax_assessments tax_year ${year} (${row.source}); tax_year taken as FY, payable-year convention unverified; confirm the row sums every parcel of a multi-parcel property`,
  };
}

// Ruling 2026-12-18 (Gabriel, after ten refute rounds): the insurance register cannot yet prove a
// per-building premium. Rows are keyed by policy LINE, not by building, carry no allocation of a blanket
// or umbrella premium, repeat on every workbook refresh, and every attempt to dedupe them opened a new
// double-count path. So no insurance figure is read from the register: the line is DATA-GAP with the
// count of in-year register rows in the note. A policy-to-building allocation would restore it.
function insuranceActual(db: WarehouseDb, year: number): Actual {
  const n = (
    db
      .prepare(`SELECT COUNT(*) AS n FROM property_insurance_policies WHERE effective_date < ? AND expiration_date > ?`)
      .get(`${year + 1}-01-01`, `${year}-01-01`) as { n: number }
  ).n;
  return gap(
    `the insurance register carries premiums per policy line with no per-building allocation (blanket and umbrella premiums, repeated captures); ${n} register rows touch ${year} across all properties and none is read as this building's premium`,
  );
}

// ── per-deal actuals ───────────────────────────────────────────────────────────────────────────
const TIER2_LINES: ReadonlySet<VarianceLine> = new Set<VarianceLine>([
  'Downtime per rollover',
  'Renewal rate',
  'TI/LC per lease',
  'Credit loss',
  'Market rent achieved at rollover (vs growth input)',
]);

function actualsForDeal(
  db: WarehouseDb,
  metrics: PeriodMetrics[],
  deal: DealSpec,
  mark: ReviewMark,
  asOf: string,
): Map<VarianceLine, Actual> {
  const out = new Map<VarianceLine, Actual>();
  const mine = metrics.filter((m) => m.propertyId === deal.propertyId);
  const sel = selectActualPeriod({
    closeDate: deal.closeDate,
    markDate: mark.date,
    asOf,
    periods: mine.map((m) => ({ period: m.period, grainHint: m.grainHint })),
  });
  if (!sel.ok) {
    for (const line of VARIANCE_LINES) out.set(line, gap(sel.reason));
    return out;
  }
  const year = Number(sel.period);
  const metric = mine.find((m) => m.period === sel.period && m.grainHint === 'year');

  // The import grain comes from the file name only. A batch labelled 'year' whose period end is not
  // 12-31 is a partial year and must never stand in for a full one.
  const partialReason = yearBatchProblem(db, deal.propertyId, sel.period);
  const partialYear = partialReason !== null;

  out.set(
    'Stabilized NOI',
    partialYear
      ? gap(partialReason as string)
      : metric && Object.keys(metric.revenueCategories).length === 0
        ? gap(`FY${sel.period} batch carries no income rows, so NOI is not in hand`)
        : metric && Object.keys(metric.categories).length === 0
        ? gap(`FY${sel.period} batch carries income but no operating-expense rows, so NOI would be gross revenue; not in hand`)
        : metric
        ? {
            value: r2(metric.noi),
            source:
              `warehouse ledger ${sel.label}, 100% basis, ${metric.basis} basis` +
              (metric.escrowNotInNoi
                ? `; WARNING: excludes ${usd(metric.escrowNotInNoi)} of lender-escrowed tax/insurance that never reached the books, so NOI is overstated by that amount against a figure that carries them`
                : ''),
          }
        : gap(`no ledger metrics for FY${sel.period}`),
  );
  out.set('Reassessed property tax (vs State Reassessment Matrix)', taxActual(db, deal.propertyId, year));
  out.set('Insurance', insuranceActual(db, year));
  for (const [line, a] of capexActuals(db, deal.propertyId, sel.period)) {
    out.set(line, partialYear ? gap(partialReason as string) : a);
  }
  for (const line of TIER2_LINES) out.set(line, gap('Tier 2 line, lease_events semantics not yet verified for this line'));
  return out;
}

/**
 * Deals the baseline table knows about, as DealSpecs. A deal is skipped, with the reason, when its
 * frozen lines disagree on close date, span more than one property, or carry no property: those need
 * an explicit --deals entry (one per building) so no one guesses which building a figure belongs to.
 */
export function dealsFromBaseline(db: WarehouseDb): { deals: DealSpec[]; skipped: Array<{ dealKey: string; reason: string }> } {
  if (!baselineTableExists(db)) return { deals: [], skipped: [] };
  const keys = (db.prepare('SELECT DISTINCT deal_key AS k FROM deal_underwriting_baseline ORDER BY deal_key').all() as Array<{ k: string }>).map((r) => r.k);
  const deals: DealSpec[] = [];
  const skipped: Array<{ dealKey: string; reason: string }> = [];
  for (const dealKey of keys) {
    const cur = originalBaseline(db, dealKey);
    const first = cur[0];
    if (!first) continue;
    if (new Set(cur.map((b) => b.closeDate)).size > 1) {
      skipped.push({ dealKey, reason: 'at-close (revision 1) lines disagree on close date; a revision cannot change the compared figure, so pass the deal in --deals with a sourced close date' });
      continue;
    }
    if (cur.some((b) => b.propertyId === null)) {
      skipped.push({ dealKey, reason: 'revision-1 baseline lines carry no property_id; a deal-level figure cannot be compared with one building, so pass a separate --deals entry per building, each with its own distinct dealKey' });
      continue;
    }
    const props = new Set(cur.map((b) => b.propertyId));
    if (props.size > 1) {
      skipped.push({ dealKey, reason: 'baseline spans more than one property; pass a separate --deals entry per building, each with its own distinct dealKey' });
      continue;
    }
    const propertyId = first.propertyId as string;
    const name = (db.prepare('SELECT name FROM property_master WHERE id = ?').get(propertyId) as { name: string } | undefined)?.name;
    deals.push({ dealKey, label: name ?? dealKey, propertyId, closeDate: first.closeDate, closeDateSource: first.closeDateSource });
  }
  return { deals, skipped };
}

// Total dollars per year only. A bare '$' could be a lump-sum reserve and is not accepted.
const DOLLAR_UNITS = new Set(['$/yr', '$/year', 'usd/yr', 'usd/year']);

/**
 * A frozen figure is only comparable with the warehouse actual when it is for the same building and in
 * the same unit. Returns the reason it is not, or null when it is comparable. Without this, a
 * deal-level (portfolio) figure or a $/SF figure sits beside one building's total dollars and the
 * workbook's delta formula produces a plausible, meaningless variance.
 */
function baselineGuard(b: BaselineRow, line: VarianceLine, deal: DealSpec): string | null {
  if (!Number.isFinite(b.underwrittenValue)) return 'baseline underwritten_value is not a finite number';
  if (b.propertyId === null) {
    return 'baseline is a deal-level figure (no property_id), not comparable with one building\'s warehouse actual; freeze it per building';
  }
  if (b.propertyId !== deal.propertyId) {
    return `baseline was frozen for property ${b.propertyId}, but this deal row is for ${deal.propertyId}`;
  }
  if (!TIER2_LINES.has(line) && !DOLLAR_UNITS.has(b.unit.trim().toLowerCase().replace(/\s+/g, ''))) {
    return `baseline unit "${b.unit}" is not comparable with the warehouse actual, which is total $ per year`;
  }
  return null;
}

/** Disclose what sits beside the at-close figure: any later revision (never used as the figure) and a late freeze. */
function revisionDisclosure(b: BaselineRow, deal: DealSpec, db: WarehouseDb): string {
  const parts: string[] = [];
  const later = db
    .prepare(
      'SELECT revision, underwritten_value AS v, revision_reason AS reason FROM deal_underwriting_baseline WHERE deal_key = ? AND line = ? AND revision > 1 ORDER BY revision',
    )
    .all(b.dealKey, b.line) as Array<{ revision: number; v: number; reason: string | null }>;
  for (const r of later) parts.push(`later revision ${r.revision} = ${r.v} (${r.reason ?? 'no reason recorded'}), NOT used: the variance review compares against revision 1`);
  const frozenDay = b.frozenAt.slice(0, 10);
  if (frozenDay > deal.closeDate) parts.push(`frozen ${frozenDay}, after the ${deal.closeDate} close, so not a contemporaneous at-close record`);
  return parts.length ? ` [${parts.join('; ')}]` : '';
}

/**
 * Build Variance_Review-shaped rows for every deal that has crossed a review mark by `asOf`.
 * Deals not yet at 12 months are returned in `notDue` with their next mark and get no rows (the
 * workbook lists only due deals).
 */
export function buildVarianceRows(db: WarehouseDb, deals: readonly DealSpec[], asOf: string): VarianceExtract {
  const metrics = propertyPeriodMetrics(db);
  const hasBaseline = baselineTableExists(db);
  const rows: VarianceRow[] = [];
  const notDue: VarianceExtract['notDue'] = [];

  for (const deal of deals) {
    const marks = reviewMarks(deal.closeDate, asOf);
    if (!marks.latest) {
      notDue.push({ dealKey: deal.dealKey, nextMark: marks.next });
      continue;
    }
    const mark = marks.latest;
    const actuals = actualsForDeal(db, metrics, deal, mark, asOf);
    const baseline = hasBaseline ? new Map(originalBaseline(db, deal.dealKey).map((b) => [b.line, b])) : new Map();
    const conflict = [...baseline.values()].find((b) => b.closeDate !== deal.closeDate);
    const note = conflict ? `close date conflict: deal spec ${deal.closeDate} vs baseline ${conflict.closeDate}; review marks use the deal spec date` : '';
    const since = monthsSinceClose(deal.closeDate, asOf);

    for (const line of VARIANCE_LINES) {
      const a = actuals.get(line) ?? gap('line not produced');
      const raw = baseline.get(line);
      const guard = raw ? baselineGuard(raw, line, deal) : null;
      const b = guard ? undefined : raw;
      rows.push({
        dealKey: deal.dealKey,
        property: deal.label,
        closeDate: deal.closeDate,
        monthsSinceClose: since,
        reviewMarkMonths: mark.months,
        reviewMark: mark.date,
        line,
        unit: b ? b.unit : '(see workbook)', // never label the actual with a rejected baseline's unit
        underwritten: b ? b.underwrittenValue : DATA_GAP,
        underwrittenSource: b
          ? `${b.source}${revisionDisclosure(b, deal, db)}`
          : guard
            ? `${DATA_GAP}: ${guard}${raw ? revisionDisclosure(raw, deal, db) : ''}`
            : hasBaseline
              ? `${DATA_GAP}: no at-close baseline frozen for this line`
              : `${DATA_GAP}: migration 040 not applied to this warehouse`,
        actual: typeof a.value === 'number' && !Number.isFinite(a.value) ? DATA_GAP : a.value,
        actualSource: typeof a.value === 'number' && !Number.isFinite(a.value) ? `${DATA_GAP}: actual is not a finite number (${a.source})` : a.source,
        note,
      });
    }
  }
  return { rows, notDue };
}
