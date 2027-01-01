// server/warehouse/capital-allocation.ts
//
// Phase 5 — Capital Allocation Engine
//
// buildPortfolioAllocation(): pure async fn — loads PropertyScore + DebtScore for every
// active property, maps each to an AllocationVerdict (hold/sell/refi/improve/hold),
// loads acq pipeline candidates, and returns PortfolioAllocation.
// active property, maps each to a per-asset AllocationVerdict (hold/sell/refi/improve→hold),
// loads acq pipeline candidates, appends at most one portfolio-level buy verdict (C-3), and
// returns PortfolioAllocation.
//
// Per-asset verdict priority (first match wins):
//   sell       → capitalAction === 'disposition-candidate' (scores.ts gives none before the property's
//                first full calendar year of ownership, ruling 2026-12-30)
//   refinance  → debtSignal in ('refi' | 'cash-out') AND a drivable refiCashSavingsPct (C-2)
//   improve    → capitalAction === 'invest' AND capexIrr proxy clears hurdle (see
//                capexIrrEstimate() below — a PROXY, no real capex-cost data source exists)
//   hold       → default (monitor, governor-block, no-debt, or invest/improve gate not cleared)
//   improve→hold → capitalAction === 'invest'  (capexIrr estimate deferred to Phase 4 v2)
//   hold       → default (monitor, governor-block, no-debt)
//
// buy (C-3): portfolio-level, not per-asset — emitted only when the acq pipeline has a
// T1/T2 candidate clearing the composite floor whose persisted, governor-surviving score passed
// the RATIFIED ruleset's basis floor (§3.5; audit 2026-10-13 G1/G2); never on an empty buyable list.
//
// PortfolioAllocation.advisoryOnly = true until the hurdle rate is ratified (Phase 5 default). A single
// verdict is ALSO advisoryOnly when it rests on an unratified constant (UNRATIFIED_VERDICT_CONSTANTS:
// BUY composite floor, capex proxy), even with the hurdle ratified (ruling 2026-11-13, audit #7/#12).
// forecastInputs absent → horizonPeriods=0, confidence01 capped at 0.65.
//
// ── expectedReturnPct (Phase 5 v2, C-4) ──────────────────────────────────────────
// Unlevered 10-year hold IRR, assumptions directed by Gabriel Goldberg in-session
// 2026-07-07 (informal — NOT a ratified capital_config governor; revisit if this
// needs formal governance like dscrFloor/ltvCeiling):
//   holdYears=10, noiGrowthPct=3%/yr, exitCapRate=7.5% (see PROJECTION_ASSUMPTIONS below).
// Deliberate cross-source pairing, NOT a Spine A/B NOI comparison (CLAUDE.md's basis-
// discipline rule bars aggregating/comparing NOI computed independently by both spines —
// it says nothing about value, which Spine B never computes at all):
//   entry value  → Spine A property.oxfordValue (the only value figure in the system)
//   NOI stream   → Spine B oxfordNoi, latest full-year period (same selection scores.ts
//                  uses, so this stays consistent with the property's own health score)
// Missing snapshot/oxfordValue/Spine-B NOI → expectedReturnPct stays null (fail-open),
// same as the rest of this engine's data-quality posture.
//
// Known follow-up (adversarial refute, 2026-07-07, low severity, unconfirmed on live data):
// entryValue (oxfordValue) is scaled by the workbook's oxfordOwnPct; currentNoi (oxfordNoi)
// is scaled by property_master.ownership_pct (metrics.ts). These are two independently
// maintained ownership fractions for the same property — if they ever diverge for a JV/
// fractional-ownership asset, the IRR's going-in yield would be computed on mismatched
// bases. Not fixed here (would need to verify property_master seed fidelity against the
// workbook, out of scope for this change) — flagging for anyone touching JV ownership data.

import { getMacro } from '../macro/getMacro';
import { getMacroMarketBenchmarks } from '../macro/market-benchmarks';
import { referenceDate } from '../config';
import { getRegionalMacro } from '../macro/regional-macro';
import { propertyPeriodMetrics, latestFullYearPeriod } from './metrics';
import { scoreProperties } from './scores';
import { scoreDebtPositionsWithTrust, effectiveMonthsToMaturity } from './debt-scoring';
import { isDistrusted } from './debt-trust';
import { clamp } from './clamp';
import { loadCapitalConfig } from './capital-config';
import { loadGovernors } from './governors';
import { loadRatifiedRct, loadRatifiedRuleset } from './acquisition';
import { classifyPersistedScore, CURRENT_SCORE_WITH_INPUTS_SQL, liveScoringRegime } from './acq-score-freshness';
import type { LiveScoringRegime, PersistedScoreRow } from './acq-score-freshness';
import { GOVERNOR_OPEN_ITEM_PREFIX, governorFingerprint } from './acq-governor-proxy';
import { renewalSignals, bucketExpiry } from '../../src/analytics/lease-forecast';
import { contractAnnualRent } from '../../src/analytics/lease-rent';
import { hasBlankGovernorInput } from '../../src/analytics/governor-inputs';
import { isInvestmentProperty } from '../../src/analytics/property-basis';
import { classifyCapRateBand, benchmarkKey } from '../../src/contracts/market-intelligence';
import type { CapRateBenchmark, MarketBenchmarkSet } from '../../src/contracts/market-intelligence';
import type { WarehouseDb } from './db';
import type { HealthBand, PeriodMetrics } from '../../src/contracts/warehouse';
import type { DebtScore, DebtBookTrust, DebtScoreBand } from '../../src/contracts/debt';

/**
 * debtUrgency assigned to a property whose debt cannot be evaluated because the book is
 * distrusted. Equal to the contribution a KNOWN DSCR breach makes, i.e. unknown debt is ranked as
 * if it were breaching. Round 19b: the alternative (0, the round-19a behaviour) let a nulled dscr
 * read as "no breach" and DEMOTED a known-breaching property in the ranked capital list.
 */
const UNKNOWN_DEBT_URGENCY = 30;

// Round 19g: the deriveBookTrust helper that lived here (a second, separate readDebtBookTrust
// call) is deleted. Both buildPortfolioAllocation and buildCapitalAllocationReport now consume
// the bookTrust returned by scoreDebtPositionsWithTrust's own atomic read instead — see that
// function's docblock in debt-scoring.ts for why a second call reopened a CRITICAL race. The
// documented GET /ic-memo residual (two separate builder calls, each its own atomic read, still
// not atomic WITH EACH OTHER) is unchanged by this — narrower now that each builder's OWN read is
// internally consistent, but still open; would require passing one shared read into both.
import type {
  AllocationVerdict,
  PortfolioAllocation,
  RiskBand,
  AllocationAction,
} from '../../src/contracts/capital';
import type { Confidence, DataQualityFlag } from '../../src/contracts/common';
import type { PortfolioSnapshot } from '../../src/contracts/index';
import type {
  CapitalAllocationReport,
  CapitalAllocationEntry,
  MacroContext,
} from '../../src/contracts/capital-allocation';
import type { RegionalMacroSnapshot } from '../../src/contracts/regional-macro';

// ── Helpers ───────────────────────────────────────────────────────────────────

function healthBandToRisk(band: HealthBand): RiskBand {
  const map: Record<HealthBand, RiskBand> = {
    excellent: 'low',
    good: 'moderate',
    watch: 'elevated',
    concern: 'high',
  };
  return map[band];
}

function debtScoreBandToRisk(band: DebtScoreBand): RiskBand {
  const map: Record<DebtScoreBand, RiskBand> = {
    strong: 'low',
    adequate: 'moderate',
    watch: 'elevated',
    critical: 'high',
  };
  return map[band];
}

const RISK_BAND_SEVERITY: Record<RiskBand, number> = { low: 0, moderate: 1, elevated: 2, high: 3 };

/**
 * Round 8 fresh-sweep (adversarial refute, HIGH — reproduced): the `hold` branches below used to
 * derive riskBand from operating health alone, ignoring debtScoreBand entirely. A property with a
 * real, measured 0.71x DSCR breach (signal 'governor-block', scoreBand 'critical') falls into
 * action='hold' (governor-block doesn't match sell/refinance/improve) and rendered riskBand 'low'
 * whenever the property's operating health looked fine — a green "low risk" badge sitting directly
 * on top of an active Hard-Invariant-4 breach. Combining with debtScoreBandToRisk also closes the
 * companion book-trust gap: under a distrusted book, debtScoreBand is either the applyBookTrust-
 * capped value (which preserves 'critical', floors to 'watch' otherwise) or 'watch' via debtUnknown
 * — so an untrusted book can no longer read safer than 'elevated' purely because health looks good.
 * Never take the LESS severe of the two signals — that would let a real debt-side breach be masked
 * by good operating health, the same false-clearance direction this whole class of defect is about.
 */
function combinedRiskBand(healthBased: RiskBand, debtBand: DebtScoreBand): RiskBand {
  const debtBased = debtScoreBandToRisk(debtBand);
  return RISK_BAND_SEVERITY[debtBased] >= RISK_BAND_SEVERITY[healthBased] ? debtBased : healthBased;
}

function confidenceTierFrom(c01: number): Confidence {
  return c01 >= 0.8 ? 'confirmed' : c01 >= 0.5 ? 'estimated' : 'derived';
}

// ── C-3: portfolio-level buy verdict (spec §3.5) ─────────────────────────────
//
// A buy verdict is NOT tied to an owned property, so it cannot honestly populate
// AllocationVerdict.inputs (healthBand/attentionBand/capitalAction/debtSignal/
// debtScoreBand are all required enums designed for scored, owned properties).
// Per Gabriel's decision (2026-07-07): use documented neutral placeholders rather
// than extend the schema, with an explicit reasons[] note that these fields are
// not applicable to a pipeline acquisition candidate.
const BUY_COMPOSITE_FLOOR = 70;
/**
 * Ratification state of the constants a verdict can rest on that are NOT in the ratified ruleset,
 * capital_config or RATIFIED_GOVERNORS (audit 2026-11-12 #7/#12). Gabriel ruling 2026-11-13
 * (Option 1): a verdict resting on an unratified constant ships advisoryOnly=true, with a reason
 * naming the constant, until that constant is ratified. Ratifying one is a Gabriel decision. When
 * it happens, flip its state here (and record who ratified it and when); never change the value
 * here without that ruling (Invariant 4).
 */
export const UNRATIFIED_VERDICT_CONSTANTS = {
  /** BUY_COMPOSITE_FLOOR (70): spec 2026-06-21-phase-5 proposed default, never ratified. */
  buyCompositeFloor: 'proposed',
  /** ASSUMED_CAPEX_PSF ($10/SF) behind the capexIrr proxy that gates 'improve'. */
  assumedCapexPsf: 'proposed',
  /** PROJECTION_ASSUMPTIONS (hold/growth/exit cap) behind expectedReturnPct / returnAboveHurdle. */
  projectionAssumptions: 'proposed',
} as const satisfies Record<string, 'ratified' | 'proposed'>;
/** PortfolioAllocation.dataQuality field disclosing that pipeline BUY eligibility rests on the
 *  unratified composite floor. Read by ic-memo.ts and src/modules/capital/CapitalModule.tsx. */
export const BUY_FLOOR_ADVISORY_FIELD = 'buyCompositeFloor';
const isUnratified = (k: keyof typeof UNRATIFIED_VERDICT_CONSTANTS): boolean =>
  (UNRATIFIED_VERDICT_CONSTANTS[k] as string) !== 'ratified';
// The basis-discount floor is NOT a constant here (audit 2026-10-13 G2): the former unratified
// BASIS_DISCOUNT_FLOOR = 0.05 [RATIFY] is removed. The RATIFIED ruleset's vintage-ramped basis floor
// (floors.basisDiscountMin{Pre,Post}Millennium = 0.65 / 0.60) is what governs; a candidate is only
// BUY-eligible when that floor was evaluated and passed (loadPipelineCandidates). Because every
// ratified vintage floor exceeds 0.05, removing the constant changes no outcome for a computable
// basis; the only behaviour change is that an indeterminate (null) basis is no longer buyable.

/** Disclosure for BUY candidates withheld because their score predates the current governor regime. */
function staleGovernorFlag(entity: string, ids: readonly string[]): DataQualityFlag {
  const SHOWN = 10;
  const named = ids.slice(0, SHOWN).join(', ');
  const more = ids.length > SHOWN ? ` (+${ids.length - SHOWN} more)` : '';
  return {
    entity,
    field: 'governorRegime',
    issue:
      `${ids.length} active candidate(s) were scored under an older governor regime ` +
      `(capital_config version / DSCR-floor refi terms) and are withheld from BUY until re-scored: ${named}${more}.`,
    severity: 'warn',
  };
}

function buildBuyVerdict(
  candidate: PortfolioAllocation['pipeline'][number],
  asOf: string,
  hurdleRatePct: number,
  advisoryOnly: boolean,
  forecastInputs: { periods: number } | undefined,
): AllocationVerdict {
  // PHASE 5 v2 DEFERRAL (C-4): expectedReturnFor('buy', ...) is not yet wired —
  // stays null on this verdict, same convention as every other action in v1/v2.
  const expectedReturnPct: number | null = null;
  const returnAboveHurdle = expectedReturnPct !== null ? expectedReturnPct >= hurdleRatePct : null;

  let confidence01 = 0.8;
  if (forecastInputs === undefined) confidence01 = Math.min(confidence01, 0.65);
  confidence01 = Math.max(0.1, confidence01);

  // A null basisDiscountPct can no longer reach a buy verdict (audit 2026-10-13 G2: indeterminate
  // basis is BUY-ineligible), so the former null-basis ambiguity warning is unreachable and removed.
  // Refute round 2 T2: a WATCH capped for an unconfirmed Stage-0 gate input or unresolved
  // DD-critical items stays buyable — ratified by Gabriel 2026-10-17 (#483, option 1: keep permanently) — and its open items are disclosed.
  const openItems = candidate.openItems ?? [];
  const dataQuality: AllocationVerdict['dataQuality'] = openItems.map((issue) => ({
    entity: candidate.candidateId,
    field: 'openItems',
    issue: `BUY with open item: ${issue}`,
    severity: 'warn' as const,
  }));

  // Ruling 2026-11-13: BUY clears only on BUY_COMPOSITE_FLOOR, which is unratified -> advisory.
  const buyFloorUnratified = isUnratified('buyCompositeFloor');
  const buyAdvisory = advisoryOnly || buyFloorUnratified;

  return {
    propertyId: `pipeline:${candidate.candidateId}`,
    propertyName: candidate.address,
    period: asOf,
    action: 'buy',
    expectedReturnPct,
    returnAboveHurdle,
    riskBand: candidate.tier === 'T1' ? 'moderate' : 'elevated',
    timelineMonths: 6, // spec TIMELINE table: buy = 6 (pipeline-dependent placeholder)
    horizonPeriods: forecastInputs?.periods ?? 0,
    confidence01,
    confidenceTier: confidenceTierFrom(confidence01),
    advisoryOnly: buyAdvisory,
    reasons: [
      `Portfolio buy signal: pipeline candidate ${candidate.candidateId} (tier ${candidate.tier ?? 'unknown'}, composite ${candidate.composite ?? 'unknown'})`,
      'inputs fields (healthBand/attentionBand/capitalAction/debtSignal/debtScoreBand/dscr/ltv/noiPerSf) are not applicable to a pipeline acquisition candidate — neutral placeholder values, not measured data',
      ...(openItems.length > 0 ? [`BUY with open items: ${openItems.join('; ')}`] : []),
      ...(advisoryOnly ? ['advisoryOnly: hurdle rate ratification pending'] : []),
      ...(buyFloorUnratified
        ? [`advisoryOnly: BUY composite floor ${BUY_COMPOSITE_FLOOR} is unratified (proposed default, not in the ratified ruleset)`]
        : []),
    ],
    inputs: {
      healthBand: 'good',
      attentionBand: 'green',
      capitalAction: 'hold',
      debtSignal: 'no-debt',
      debtScoreBand: 'strong',
      dscr: null,
      dscrHeadroom: null,
      ltv: null,
      noiPerSf: null,
      forecastPresent: forecastInputs !== undefined,
      // A pipeline acquisition candidate is not owned, so no debt book describes it — 'unknown',
      // not 'trusted'. Consistent with the placeholder disclosure in reasons[] above: these
      // inputs are neutral placeholders, and claiming a trusted debt book would be a measured
      // claim about data that does not exist.
      bookTrust: 'unknown',
    },
    dataQuality,
  };
}

// ── Unlevered return projection (Phase 5 v2, C-4) ────────────────────────────
//
// Informal assumptions (Gabriel Goldberg, in-session 2026-07-07) — not a ratified
// capital_config governor. Revisit via the formal ratification path (like dscrFloor/
// ltvCeiling) if this ever needs to be treated as a hard invariant.
export const PROJECTION_ASSUMPTIONS = {
  holdYears: 10,
  noiGrowthPct: 0.03,
  exitCapRate: 0.075,
} as const;

/**
 * Solve for the internal rate of return of a cash-flow series via bisection.
 * cashFlows[0] is the initial outflow (must be negative); cashFlows[t] for t>=1
 * are inflows at year t. The projected series here has exactly one sign change
 * (one negative outflow followed by strictly positive inflows), so NPV(r) is
 * monotonically decreasing over r ∈ (-1, ∞) and bisection always finds the single
 * root when one exists. Returns null (never throws) if no root is bracketed —
 * financial code must fail-open, not crash the allocation route.
 */
function solveUnleveredIrr(cashFlows: number[]): number | null {
  const npv = (r: number): number => cashFlows.reduce((sum, cf, t) => sum + cf / (1 + r) ** t, 0);

  const lo = -0.999;
  const hi = 10; // 1000% ceiling — far beyond any sane real-estate return
  let fLo = npv(lo);
  const fHi = npv(hi);
  if (!Number.isFinite(fLo) || !Number.isFinite(fHi) || fLo * fHi > 0) return null;

  let loBound = lo;
  let hiBound = hi;
  for (let i = 0; i < 100; i++) {
    const mid = (loBound + hiBound) / 2;
    const fMid = npv(mid);
    if (!Number.isFinite(fMid)) return null;
    if (fLo * fMid <= 0) {
      hiBound = mid;
    } else {
      loBound = mid;
      fLo = fMid;
    }
  }
  return (loBound + hiBound) / 2;
}

/**
 * Project the unlevered IRR of holding a property for PROJECTION_ASSUMPTIONS.holdYears,
 * growing currentNoi at noiGrowthPct/yr, then selling at the end of the hold by
 * capitalizing the FORWARD (year holdYears+1) NOI at exitCapRate — the income stream
 * the next buyer is actually purchasing, per standard direct-cap terminal-value
 * convention.
 *
 * entryValue and currentNoi must both be positive finite numbers (a non-positive or
 * missing value makes the projection undefined) — returns null otherwise, never NaN.
 * Exported (underscore convention) for direct unit testing of the cash-flow math.
 */
export function _projectUnleveredReturn(entryValue: number, currentNoi: number): number | null {
  if (!Number.isFinite(entryValue) || entryValue <= 0) return null;
  if (!Number.isFinite(currentNoi) || currentNoi <= 0) return null;

  const { holdYears, noiGrowthPct, exitCapRate } = PROJECTION_ASSUMPTIONS;
  const cashFlows: number[] = [-entryValue];
  for (let year = 1; year <= holdYears; year++) {
    const noiThisYear = currentNoi * (1 + noiGrowthPct) ** year;
    if (year < holdYears) {
      cashFlows.push(noiThisYear);
    } else {
      const forwardNoi = currentNoi * (1 + noiGrowthPct) ** (holdYears + 1);
      const terminalValue = forwardNoi / exitCapRate;
      cashFlows.push(noiThisYear + terminalValue);
    }
  }

  const irr = solveUnleveredIrr(cashFlows);
  return irr !== null && Number.isFinite(irr) ? irr : null;
}

/**
 * Pick a genuine ANNUAL Spine-B NOI level for a property: the latest FULL-YEAR
 * period, full stop. Unlike scores.ts's levelRow selection — which safely falls
 * back to the latest raw (possibly sub-annual) period because it only ever
 * consumes that value as a ratio/percentile within a same-grain cohort — this
 * feeds an absolute-level unlevered IRR. A YTD or single-month oxfordNoi fed in
 * unannualized would understate income by the periods-per-year factor (~12x for
 * a single month) and fabricate a wrong, typically deeply negative return.
 * Adversarial refute (2026-07-07) confirmed this exact defect in an earlier
 * revision that fell back to sorted[sorted.length-1] here. Returns null — never
 * a sub-annual fallback — when the property has no full-year period yet, so
 * expectedReturnPct correctly stays null (+ dataQuality flag) instead of a
 * fabricated number for newly onboarded, YTD-only properties.
 */
function currentSpineBNoi(seriesForProperty: PeriodMetrics[] | undefined): number | null {
  if (!seriesForProperty || seriesForProperty.length === 0) return null;
  const fyPeriod = latestFullYearPeriod(seriesForProperty);
  if (fyPeriod === null) return null;
  const levelRow = seriesForProperty.find((m) => m.period === fyPeriod);
  return levelRow ? levelRow.oxfordNoi : null;
}

/**
 * Same latest-FULL-YEAR selection as currentSpineBNoi, but for noiPerSf — used by the
 * improve/capexIrr proxy below. Never falls back to a sub-annual period (see
 * currentSpineBNoi's comment for why: a YTD noiPerSf is not a real annual level).
 */
function currentNoiPerSf(seriesForProperty: PeriodMetrics[] | undefined): number | null {
  if (!seriesForProperty || seriesForProperty.length === 0) return null;
  const fyPeriod = latestFullYearPeriod(seriesForProperty);
  if (fyPeriod === null) return null;
  const levelRow = seriesForProperty.find((m) => m.period === fyPeriod);
  return levelRow ? levelRow.noiPerSf : null;
}

/** Same latest-FULL-YEAR selection, returning that row's basis (cash/accrual/tax/unknown). */
function currentBasis(seriesForProperty: PeriodMetrics[] | undefined): string | null {
  if (!seriesForProperty || seriesForProperty.length === 0) return null;
  const fyPeriod = latestFullYearPeriod(seriesForProperty);
  if (fyPeriod === null) return null;
  const levelRow = seriesForProperty.find((m) => m.period === fyPeriod);
  return levelRow ? levelRow.basis : null;
}

// ── capexIrr proxy (improve action gate) ─────────────────────────────────────────
//
// A real capex-cost data source does not exist yet (deferred per the Phase 5 v2 handoff —
// src/brain/replacement-cost.ts is scoped to ACQUISITION deals, wrong shape for capex on
// an already-owned property). Per Gabriel's explicit decision (2026-07-07): use a proxy
// rather than leave 'improve' permanently degraded to 'hold'.
//
// Proxy: assume ASSUMED_CAPEX_PSF of capex spend fully closes the gap between a property's
// own noiPerSf and its same-basis peers' median noiPerSf, then check whether the IMPLIED
// yield on that assumed spend clears the hurdle. This gates ONLY whether 'improve' fires —
// the verdict's expectedReturnPct continues to reuse the general C-4 unlevered-return figure
// (entry value / NOI stream), not a separate capex-specific return number (Gabriel's
// decision, 2026-07-07: simpler and consistent with C-4's unified design).
//
// LOAD-BEARING MODELING ASSUMPTION (adversarial refute, 2026-07-07): treating gap/PSF as an
// annual yield comparable to hurdleRatePct is only dimensionally meaningful if the assumed
// spend closes the ENTIRE noiPerSf gap INSTANTLY and the resulting NOI increment recurs
// UNCHANGED every year thereafter — i.e. no lease-up/stabilization ramp, no decay. This is a
// materially more optimistic assumption than _projectUnleveredReturn's real multi-year IRR
// bisection (which models a growth curve), and is not itself a measured or ratified figure.
//
// [RATIFY] $10/SF — a conservative light-industrial/flex value-add renovation assumption
// (roof, parking, minor TI), well below the full replacement-cost basis ratified for
// acquisitions (the local-only RCT, docs/ops/rct-runtime-config.md). Not a
// ratified capital_config governor — revisit if this needs formal governance like
// dscrFloor/ltvCeiling.
const ASSUMED_CAPEX_PSF = 10;

/**
 * Same-basis peer median of noiPerSf for ONE property, computed fresh per property (G3
 * cross-basis discipline — mirrors scores.ts's rankProperties/population partitioning:
 * cash vs. accrual vs. tax NOI/SF are not like-for-like, so pooling across basis would
 * silently reintroduce the exact cross-basis comparison scores.ts was hardened against).
 * 'unknown' basis (the period header didn't parse — could be cash/accrual/tax under the
 * hood) is never pooled with anything, including other 'unknown' properties — it has no
 * peer group and therefore no median. Null-safe: fewer than 3 same-basis peers with a
 * drivable noiPerSf → null, and 'improve' can never fire for that property (spec's
 * thin-cohort guard, now applied within the correct basis cohort).
 */
function computeSameBasisNoiPerSfMedian(
  metricsByProperty: Map<string, PeriodMetrics[]>,
  myPropertyId: string,
  myBasis: string | null,
): number | null {
  const values: number[] = [];
  for (const [propertyId, series] of metricsByProperty) {
    if (myBasis === null || myBasis === 'unknown') {
      if (propertyId !== myPropertyId) continue;
    } else if (currentBasis(series) !== myBasis) {
      continue;
    }
    const noiPerSf = currentNoiPerSf(series);
    if (noiPerSf !== null) values.push(noiPerSf);
  }
  if (values.length < 3) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

/**
 * capexIrrEstimate: null (undrivable) unless the property's own noiPerSf, its same-basis
 * peer median, and a positive gap are all known. Never returns a guessed number when an
 * input is missing — same "undrivable → null" convention as refiCashSavingsPct (C-2).
 */
function capexIrrEstimate(
  noiPerSf: number | null,
  sameBasisNoiPerSfMedian: number | null,
): number | null {
  if (noiPerSf === null || sameBasisNoiPerSfMedian === null) return null;
  if (noiPerSf >= sameBasisNoiPerSfMedian) return null;
  const gap = sameBasisNoiPerSfMedian - noiPerSf;
  return gap / ASSUMED_CAPEX_PSF;
}

// ── Verdict builder for one property ─────────────────────────────────────────

import type { PropertyScore } from '../../src/contracts/warehouse';

function buildVerdict(
  ps: PropertyScore,
  ds: DebtScore | null,
  hurdleRatePct: number,
  advisoryOnly: boolean,
  forecastInputs: { periods: number } | undefined,
  expectedReturnPct: number | null,
  capexIrr: number | null,
  bookTrust: DebtBookTrust,
): AllocationVerdict {
  // Round 19 (H1 — 2026-07-27 integrity sweep, HIGH): an ABSENT DebtScore means "this property
  // has no active debt_positions rows". Under a trusted book that is a verified unlevered
  // property, and 'no-debt'/'adequate' is right. Under a DISTRUSTED book it may instead mean the
  // property's loans were DESTROYED by the damaged write — and the old unconditional defaults
  // then allocated a leveraged, possibly governor-breaching property as UNLEVERED, erasing its
  // governor-block and unblocking further capital deployment into it. Reproduced: a property
  // carrying $9M at 0.55 LTV whose sole loan row was lost to a failed insert surfaced with
  // debtSignal 'no-debt' and band 'adequate'.
  //
  // "No score row" and "verified no debt" are different claims and must not share a default.
  const debtUnknown = ds === null && isDistrusted(bookTrust);
  const debtSignal = ds?.signal ?? (debtUnknown ? 'hold' : 'no-debt');
  const debtScoreBand = ds?.scoreBand ?? (debtUnknown ? 'watch' : 'adequate');
  const dscr = ds?.dscr ?? null;
  const dscrHeadroom = ds?.dscrHeadroom ?? null;
  const ltv = ds?.ltv ?? null;

  // Horizon periods
  const horizonPeriods = forecastInputs?.periods ?? 0;

  // Confidence: base 0.6 when both PropertyScore + DebtScore present; boost capped at 0.65/0.85
  // Round 19d correction (adversarial refute, MEDIUM — reproduced): 19b gated the low confidence
  // on `ds === null`, so a SURVIVING score under a degraded book — one applyBookTrust had already
  // emptied of dscr/ltv/debtYield/headrooms — kept baseConf 0.6, while a property with merely no
  // score row got 0.3. Confidence was HIGHEST exactly where the data had been deliberately
  // withheld (0.61 vs 0.31, reproduced). ic-memo.ts sorts verdicts by confidence01 DESC and
  // headlines the top one, so the memo's lead recommendation was drawn from the withheld-figures
  // property. Trust caps confidence regardless of whether a score object exists.
  const baseConf =
    bookTrust === 'degraded' ? 0.3 : ds !== null ? 0.6 : debtUnknown ? 0.3 : 0.45;
  const subBoost = Math.min(0.05, Object.keys(ps.subScores).length * 0.01);
  const rawConf = baseConf + subBoost;
  const confCap = forecastInputs !== undefined ? 0.85 : 0.65;
  const confidence01 = Math.min(rawConf, confCap);
  const confidenceTier = confidenceTierFrom(confidence01);

  // Action priority (first match wins)
  let action: AllocationAction;
  let riskBand: RiskBand;
  // expectedReturnPct is computed once, upstream, from Spine A entry value + Spine B
  // NOI (see PROJECTION_ASSUMPTIONS / _projectUnleveredReturn) — applies uniformly
  // regardless of which action wins below; it is an input signal, not an action-
  // specific quantity.
  let timelineMonths = 0;
  const reasons: string[] = [...ps.reasons];
  // True when the capexIrr proxy (unratified ASSUMED_CAPEX_PSF) decided the action: improve, or the
  // hold it fell back to because the proxy did not clear the hurdle (refute wf_c69b93c5-c15).
  let proxyDecided = false;

  // C-2: refinance additionally requires a drivable post-refi cash-savings computation
  // (spec §3.2 rule 2 — refiCashSavingsPct(d) !== null). Undrivable savings falls through
  // to the next rule (improve/hold) rather than emitting refinance on signal alone.
  const refiSignalPresent = debtSignal === 'refi' || debtSignal === 'cash-out';
  const refiEligible =
    refiSignalPresent && ds?.refiCashSavingsPct !== null && ds?.refiCashSavingsPct !== undefined;
  if (refiSignalPresent && !refiEligible) {
    reasons.push(
      'Refinance deferred: post-refi cash-savings undrivable (rate, LTV, or balance data insufficient)',
    );
  }

  if (ps.capitalAction === 'disposition-candidate' && ps.healthBand === 'concern') {
    // 1. sell — financial-safety: require BOTH the disposition-candidate capitalAction
    //    AND an independent healthBand==='concern' confirmation at the verdict layer.
    //    Guards against a future scores.ts relaxation emitting disposition-candidate
    //    on a non-distressed property (latent false-positive sell risk).
    action = 'sell';
    riskBand = 'high';
    timelineMonths = 9; // see I-2 (spec TIMELINE)
    reasons.push('Capital action: disposition-candidate + healthBand: concern');
  } else if (refiEligible) {
    // 2. refinance (governor-block signal falls to hold per priority 4; it cannot match here)
    action = 'refinance';
    riskBand =
      debtScoreBand === 'strong' ? 'low' : debtScoreBand === 'adequate' ? 'moderate' : 'elevated';
    timelineMonths = 4; // see I-2 (spec TIMELINE)
    reasons.push(`Debt signal: ${debtSignal}`);
    // PHASE 5 v2 DEFERRAL (C-4): expectedReturnPct for refinance (= refiCashSavingsPct)
    // is wired up separately — this rule only gates action selection.
  } else if (ps.capitalAction === 'invest' && capexIrr !== null && capexIrr > hurdleRatePct) {
    // 3. improve — capexIrrEstimate is a PROXY (see capexIrrEstimate() above), not a real
    // capex-cost data source. Gates ONLY the action; expectedReturnPct still reuses the
    // general C-4 unlevered-return figure passed in above (Gabriel's decision, 2026-07-07).
    action = 'improve';
    proxyDecided = true;
    riskBand = healthBandToRisk(ps.healthBand);
    timelineMonths = 12; // spec TIMELINE table: improve = 12 (mid of 6-18)
    reasons.push(
      `Capital action: invest; capexIrr proxy ${(capexIrr * 100).toFixed(1)}% clears hurdle`,
    );
  } else if (ps.capitalAction === 'invest') {
    // 3-neg. invest signal present but capexIrr proxy undrivable or doesn't clear hurdle →
    // degrades to hold (matches Phase 5 v1's original fail-safe default).
    action = 'hold';
    proxyDecided = capexIrr !== null; // an undrivable proxy decided nothing: hold on missing data
    riskBand = combinedRiskBand(healthBandToRisk(ps.healthBand), debtScoreBand);
    timelineMonths = 0;
    reasons.push(
      capexIrr === null
        ? 'improve deferred: capexIrr proxy undrivable (noiPerSf or portfolio median unavailable)'
        : `improve deferred: capexIrr proxy ${(capexIrr * 100).toFixed(1)}% does not clear hurdle`,
    );
  } else {
    // 4. hold (default — handles monitor, governor-block, no-debt)
    // timelineMonths=0: Phase 5 defers a concrete hold timeline (Phase 5 v2 will set 12 months)
    action = 'hold';
    riskBand = combinedRiskBand(healthBandToRisk(ps.healthBand), debtScoreBand);
    timelineMonths = 0;
  }

  const returnAboveHurdle = expectedReturnPct !== null ? expectedReturnPct >= hurdleRatePct : null;

  // Deferred-state flags added to reasons for transparency
  if (!forecastInputs) {
    reasons.push('Forecast inputs absent: confidence01 capped at 0.65, horizonPeriods=0');
  }
  if (advisoryOnly) {
    reasons.push('advisoryOnly: hurdle rate ratification pending');
  }
  // Ruling 2026-11-13: 'improve' (and the hold it degrades to) is selected by the capexIrr proxy,
  // which rests on the unratified ASSUMED_CAPEX_PSF -> advisory until that constant is ratified.
  const improveProxyUnratified = proxyDecided && isUnratified('assumedCapexPsf');
  if (improveProxyUnratified) {
    reasons.push(`advisoryOnly: ${action} rests on the capex proxy ($${ASSUMED_CAPEX_PSF}/SF), which is unratified`);
  }

  // noiPerSf: not directly available from PropertyScore in this engine layer
  const noiPerSf: number | null = null;

  const dataQuality: AllocationVerdict['dataQuality'] = [];
  // Round 19d: disclose an untrusted debt book structurally, not only through a nulled number.
  // AllocationVerdict.dataQuality exists precisely for this and was unused here, so the IC memo
  // rendered a distrusted book as an ordinary one.
  if (isDistrusted(bookTrust)) {
    dataQuality.push({
      entity: ps.propertyId,
      field: 'debtBook',
      issue:
        bookTrust === 'unknown'
          ? 'No debt book loaded (debt_positions is empty and no snapshot has been written) — ' +
            'this property is NOT verified unlevered; its debt is simply unknown.'
          : bookTrust === 'refused'
            ? 'The last debt snapshot write was REFUSED by the shrinkage guard — DSCR/LTV below ' +
              'are the last TRUSTED book and may be out of date; clearance-direction actions are withheld.'
            : 'The debt book is DEGRADED — the last snapshot write lost rows, so per-property ' +
              'DSCR and unproven LTVs are withheld; figures computed from the survivors would be wrong ' +
              'in either direction. A measured LTV above the per-property ceiling still blocks.',
      severity: bookTrust === 'degraded' ? 'error' : 'warn',
    });
    reasons.push(
      bookTrust === 'unknown'
        ? 'Debt book not loaded — debt position unknown, not verified absent'
        : 'Debt book not trusted — governor figures withheld or stale',
    );
  }
  if (expectedReturnPct === null) {
    dataQuality.push({
      entity: ps.propertyId,
      field: 'expectedReturnPct',
      issue:
        'Unlevered return projection unavailable — missing Spine A oxfordValue, ' +
        'missing/non-positive Spine B NOI, or no PortfolioSnapshot was supplied to buildPortfolioAllocation.',
      severity: 'info',
    });
  }
  if (returnAboveHurdle !== null && isUnratified('projectionAssumptions')) {
    // Ruling 2026-11-13: returnAboveHurdle compares the ratified hurdle against a projection built
    // on unratified PROJECTION_ASSUMPTIONS, so it is disclosed as advisory on the field. It selects no
    // action on its own, so it does not change the verdict's advisoryOnly.
    dataQuality.push({
      entity: ps.propertyId,
      field: 'returnAboveHurdle',
      issue:
        'returnAboveHurdle is advisory: expectedReturnPct is projected from PROJECTION_ASSUMPTIONS ' +
        `(hold ${PROJECTION_ASSUMPTIONS.holdYears}y, NOI growth ${+(PROJECTION_ASSUMPTIONS.noiGrowthPct * 100).toFixed(2)}%/yr, ` +
        `exit cap ${+(PROJECTION_ASSUMPTIONS.exitCapRate * 100).toFixed(2)}%), which are not ratified.`,
      severity: 'info',
    });
  }
  if (capexIrr !== null) {
    // capexIrr is a PROXY (see capexIrrEstimate() above), not a real capex-cost data source —
    // disclose it structurally whether or not it cleared the hurdle, matching the precedent
    // set by expectedReturnPct (above) and C-3's basisDiscountPct DataQualityFlag.
    dataQuality.push({
      entity: ps.propertyId,
      field: 'capexIrr',
      issue:
        `capexIrr is a proxy assuming a $${ASSUMED_CAPEX_PSF}/SF capex spend instantly ` +
        'and permanently closes the noiPerSf gap to same-basis peers — not a measured capex-cost ' +
        'estimate. See capexIrrEstimate() in capital-allocation.ts for the load-bearing assumption.',
      severity: 'info',
    });
  }

  return {
    propertyId: ps.propertyId,
    propertyName: ps.propertyName,
    period: ps.period,
    action,
    expectedReturnPct,
    returnAboveHurdle,
    riskBand,
    timelineMonths,
    horizonPeriods,
    confidence01,
    confidenceTier,
    advisoryOnly: advisoryOnly || improveProxyUnratified,
    reasons,
    inputs: {
      healthBand: ps.healthBand,
      attentionBand: ps.attentionBand,
      capitalAction: ps.capitalAction,
      debtSignal,
      debtScoreBand,
      dscr,
      dscrHeadroom,
      ltv,
      noiPerSf,
      forecastPresent: forecastInputs !== undefined,
      bookTrust,
    },
    dataQuality,
  };
}

// ── Pipeline candidates ───────────────────────────────────────────────────────

interface AcqCandRow {
  id: string;
  address: string | null;
  market: string | null;
  status: string;
}

interface AcqScoreRow {
  candidate_id: string;
  composite: number;
  tier: string;
  verdict: string | null;
  advisory_only: number | null;
  governor_dscr_cleared: number | null;
  governor_ltv_cleared: number | null;
  score_json: string | null;
}

import { ClusterTier, AcquisitionScore, Tier, Verdict } from '../../src/contracts/acquisition';

/** Parse a persisted score_json through the AcquisitionScore contract; null on malformed/foreign JSON. */
function parseAcquisitionScore(json: string | null): AcquisitionScore | null {
  if (json === null) return null;
  try {
    const parsed = AcquisitionScore.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * The engine's cap reasons for a score (refute round 2 T2). acquisition.ts emits them as ONE
 * deterministic reason string — "Capped T1 → T2: a; b." when the cap demoted a T1, or "Notes: a; b."
 * when the deal was already T2 — built from its fixed capReasons list (DD-critical unresolved,
 * floor indeterminate, incomplete ruleset, unconfirmed Stage-0 gate input, Q3 guard). Returned as
 * the individual items, without the trailing period.
 */
/** Display wording for engine cap reasons that read wrong on a BUY verdict (refute round 3 V3).
 *  Keyed on the EXACT engine string (acquisition.ts is not edited); unknown reasons pass through.
 *  Exported for the X3 pin test: an engine wording change that orphans a key fails CI. */
export const OPEN_ITEM_DISPLAY: Readonly<Record<string, string>> = {
  'a Stage-0 gate input is unconfirmed — cannot clear the kill screen':
    'Stage-0 gate input unconfirmed — confirm before LOI',
};

function capReasonsOf(score: AcquisitionScore | null): string[] {
  if (score === null) return [];
  const items: string[] = [];
  for (const r of score.reasons) {
    const m = /^(?:Capped T1 → T2|Notes): (.*?)\.?$/.exec(r);
    if (m && m[1]) {
      items.push(...m[1]
        .split('; ')
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
        .map((s) => OPEN_ITEM_DISPLAY[s] ?? s));
      break; // the engine emits at most one cap/notes line
    }
  }
  // Governor disclosures (acq-governor-proxy GOVERNOR_OPEN_ITEM_PREFIX), e.g. an indeterminate DSCR floor: a deal held
  // out of BUY for a missing exit cap or UST always shows why (refute wf_0a80ea57-515).
  for (const r of score.reasons) {
    if (r.startsWith(GOVERNOR_OPEN_ITEM_PREFIX)) items.push(r.slice(GOVERNOR_OPEN_ITEM_PREFIX.length));
  }
  return items;
}

/** A persisted verdict/tier validated against the contract enums (Ruling 5 flag labels included; legacy KILLED kept
 *  for rows persisted before 2026-11-20). An unknown string reads as null — never cast. */
function verdictOf(v: string | null): Verdict | null {
  const r = Verdict.safeParse(v);
  return r.success ? r.data : null;
}
function tierOf(t: string | null): Tier | null {
  const r = Tier.safeParse(t);
  return r.success ? r.data : null;
}

function finiteOrNull(v: number | null | undefined): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** DSCR governor: BUY requires it EVALUATED and cleared — exactly 1 (refute H1). NULL means the
 *  DSCR floor could not be evaluated (exit cap or 10-yr UST unknown or out of range): the engine never
 *  demotes such a deal, while the same deal with a known cap that misses the floor is FLOOR-FLAGGED (Ruling 5; an
 *  already-flagged deal keeps its label), so admitting NULL would reward missing data. 0 = failed; any other
 *  value is out of the column's domain — all fail closed. */
function dscrFlagAdmitsBuy(flag: number | null): boolean {
  return flag === 1;
}

/** LTV governor: 1 or NULL. NULL is admitted ONLY here because the screen-time LTV proxy is
 *  indeterminate BY CONSTRUCTION for a pipeline candidate (no loan amount — acq-governor-proxy.ts),
 *  so requiring 1 would block every candidate. 0 or any out-of-domain value fails closed. */
function ltvFlagAdmitsBuy(flag: number | null): boolean {
  return flag === null || flag === 1;
}

/**
 * A candidate is BUY-eligible only if its PERSISTED verdict survived the acquisition governors
 * (audit 2026-10-13 G1). Tier alone is not trusted: rows persisted before the tier/verdict alignment
 * fix carry tier T1/T2 next to a governor-demoted PASS verdict (including the fail-closed
 * invalid-governor path). Requires ALL of:
 *   - verdict IN ('PURSUE','WATCH')
 *   - governor_dscr_cleared exactly 1 (NULL = not evaluated ⇒ not buyable; refute H1)
 *   - governor_ltv_cleared 1 or NULL (NULL by construction at screen time; 0 or unknown ⇒ not buyable)
 *   - advisory_only = 0 (an advisory score is never a capital-allocation verdict; NULL/unknown ⇒ not buyable)
 * There is NO per-deal LTV term here: a pipeline candidate has no loan amount (see acq-governor-proxy.ts).
 */
function isBuyEligible(row: AcqScoreRow | undefined): boolean {
  if (!row) return false;
  if (row.verdict !== 'PURSUE' && row.verdict !== 'WATCH') return false;
  if (row.advisory_only !== 0) return false;
  return dscrFlagAdmitsBuy(row.governor_dscr_cleared) && ltvFlagAdmitsBuy(row.governor_ltv_cleared);
}

/**
 * True when the latest score's governor verdict was derived under the CURRENT governor regime.
 * acq-engine stamps `governorRegime` (governorFingerprint: capital_config version + values + DSCR-floor
 * refi terms) into score_json. A missing, malformed, or different stamp is STALE — fail-closed: the
 * persisted governor_*_cleared flags describe a regime that is no longer in force (or, for legacy
 * rows scored before the stamp existed, an unknown one), so the row cannot support a BUY until
 * re-scored. Regime-based on purpose (not value-based): a values-identical reversion still re-scores
 * under its own inputs_version (see governorFingerprint).
 */
function isCurrentGovernorRegime(row: AcqScoreRow, currentRegime: string): boolean {
  if (!row.score_json) return false;
  try {
    const parsed = JSON.parse(row.score_json) as { governorRegime?: unknown };
    return parsed.governorRegime === currentRegime;
  } catch {
    return false;
  }
}

function loadPipelineCandidates(db: WarehouseDb): {
  pipeline: PortfolioAllocation['pipeline'];
  buyIneligible: ReadonlySet<string>;
  buyGate: NonNullable<PortfolioAllocation['buyGate']>;
  staleGovernorIds: readonly string[];
} {
  const currentRegime = governorFingerprint(loadGovernors(db));
  const candidates = db
    .prepare(`SELECT id, address, market, status FROM acq_candidates WHERE status = 'active'`)
    .all() as AcqCandRow[];

  // Live scoring regime (audit 2026-10-13 G3). A score is BUY-eligible only if it was persisted under
  // the live ruleset version, live RCT version and live governor regime. If the ratified config cannot
  // be loaded, freshness is unverifiable and EVERY candidate is BUY-ineligible (fail closed).
  let live: LiveScoringRegime | null = null;
  try {
    live = liveScoringRegime(db, loadRatifiedRuleset(), loadRatifiedRct());
  } catch (e) {
    console.warn(`[capital-allocation] live acquisition regime unavailable — no BUY verdict: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Hoist prepared statement outside the map loop (Fix A-2). Joined to the input snapshot so the
  // regime check (ruleset / RCT / governor-fingerprinted inputs_version) can run per row.
  const latestScoreStmt = db.prepare(
    // ONE definition of the current score (#464 pointer acq_candidates.current_score_id), shared with
    // classifyLatestScore and the re-score sweep; /acq/intel, brain-report and logAcqOutcome join the
    // same pointer. The BUY gate therefore decides on exactly the row every other surface serves.
    CURRENT_SCORE_WITH_INPUTS_SQL,
  );

  const buyIneligible = new Set<string>();
  let staleScores = 0;
  let unparseableScores = 0;
  const staleGovernorIds: string[] = [];
  const pipeline = candidates.map((c) => {
    // Use acq_scores (Phase 4 table) — current score = acq_candidates.current_score_id (history-independent, #464)
    const scoreRow = latestScoreStmt.get(c.id) as (AcqScoreRow & PersistedScoreRow) | undefined;
    // Scoring-regime freshness (audit G3) — since the #463 merge this ALSO requires the exact live
    // governorRegime stamp (acq-score-freshness classifyPersistedScore), so 'current' here, on
    // /acq/intel and in the re-score sweep all mean the same thing.
    const freshness = classifyPersistedScore(scoreRow, live);

    // Validate tier against known values before casting (Fix A-1)
    const tierRaw = scoreRow?.tier ?? null;
    const tier: Tier | null = tierOf(tierRaw);

    // score_json is the authoritative AcquisitionScore (007 migration). Parse it with the contract
    // schema (audit 2026-10-13 G2) — never by poking at keys the type does not have. The basis
    // discount and the 10-yr unlevered IRR are the `actual` of its floors[] entries ('basis' / 'irr').
    // Ruleset 2.0.0: the 'irr' floor is UNLEVERED (SKILL.md v4.45); levered IRR is reported only and never gates BUY.
    const score = parseAcquisitionScore(scoreRow?.score_json ?? null);
    const basisFloor = score?.floors.find((f) => f.id === 'basis') ?? null;
    const irrFloor = score?.floors.find((f) => f.id === 'irr') ?? null;
    const yieldFloor = score?.floors.find((f) => f.id === 'yield') ?? null;
    const basisDiscountPct = finiteOrNull(basisFloor?.actual);
    const unleveredIrr10yr = finiteOrNull(irrFloor?.actual);

    // #463 governor-regime stamp — kept as its OWN BUY condition (Option A, strictest wins): a
    // latest score whose score_json.governorRegime is missing, malformed or differs from the CURRENT
    // regime is BUY-ineligible until re-scored. (classifyPersistedScore applies the same stamp rule,
    // so freshness.state is also 'stale' here; this check does not depend on that.)
    const eligibleOnItsFace = isBuyEligible(scoreRow);
    const regimeStale = scoreRow !== undefined && !isCurrentGovernorRegime(scoreRow, currentRegime);
    if (regimeStale) buyIneligible.add(c.id);

    // Stale disclosures (Option A merge; merge review C7). Two predicates, one nested in the other,
    // evaluated on the same row in the same pass, so the two disclosures cannot disagree:
    //   wouldContend (branch, refute round 2 T3 — the buyGate COUNT and note): the row would
    //     otherwise be T1/T2 PURSUE/WATCH. Deliberately broad: a stale WATCH at composite 60-69.9,
    //     a null basis or an advisory row may come back buyable after a re-score, so it must never be
    //     held out of BUY silently (refute H2/T3).
    //   Both also admit a governor-demoted PASS whatever its tier (governorDemotedPass, below).
    //   wouldCompeteForBuy (#463's dataQuality governorRegime flag, as main defines it, with the
    //     RATIFIED basis floor (G2) in place of the removed 5% constant): T1/T2 (or a governor-demoted
    //     PASS), composite ≥ the floor,
    //     persisted verdict eligible on its face OR a governor-demoted PASS (belongs to the superseded
    //     regime), and not already failing the basis floor. An unparseable blob cannot show its basis,
    //     so it is not excluded on that ground.
    // buyGate counts on (wouldContend || wouldCompeteForBuy), the flag on wouldCompeteForBuy alone, so
    // every candidate the flag names is also counted in buyGate (staleScores, or unparseableScores when
    // its blob does not parse — classifyPersistedScore keeps that state).
    // A governor-DEMOTED PASS (squash review C2). Since G1, applyGovernorProxyToScore moves tier to
    // PASS together with the demoted verdict, so the engine's own demotions no longer carry T1/T2;
    // they are recognised by the reason it appends ("Governor demotion: …"). Legacy pre-G1 rows
    // (tier T1/T2 next to a PASS) are still covered by the tier path below. A NATIVELY scored PASS
    // has no such reason and stays excluded — a re-score under looser governors cannot promote it.
    // Reason-based rather than "governor flag = 0": a native PASS can also carry a failed DSCR flag
    // (the proxy runs on every scored deal), and counting it would be disclosure noise.
    // Ruling 5 (2026-11-20): a genuine DSCR miss now relabels FLOOR-FLAGGED with the same reason; counted the same way
    // (it belongs to the governor regime that produced it). An engine FLOOR-FLAGGED has no such reason and is excluded.
    const governorDemotedPass =
      (scoreRow?.verdict === 'PASS' || scoreRow?.verdict === 'FLOOR-FLAGGED') &&
      (score?.reasons.some((r) => r.startsWith('Governor demotion:')) ?? false);
    const wouldContend =
      ((scoreRow?.verdict === 'PURSUE' || scoreRow?.verdict === 'WATCH') &&
        (scoreRow.tier === 'T1' || scoreRow.tier === 'T2')) ||
      governorDemotedPass;
    const wouldCompeteForBuy =
      scoreRow !== undefined &&
      (tier === 'T1' || tier === 'T2' || governorDemotedPass) &&
      scoreRow.composite >= BUY_COMPOSITE_FLOOR &&
      (eligibleOnItsFace || governorDemotedPass || scoreRow.verdict === 'PASS') &&
      (score === null || (basisFloor?.passed === true && basisDiscountPct !== null));
    if (wouldContend || wouldCompeteForBuy) {
      if (freshness.state === 'stale') staleScores++;
      else if (freshness.state === 'unparseable') unparseableScores++;
      else if (regimeStale) staleScores++; // defensive: the two stamp checks agree by construction
    }
    if (wouldCompeteForBuy && regimeStale) staleGovernorIds.push(c.id);

    // BUY additionally requires a parseable score whose RATIFIED basis floor (the vintage-ramped
    // discount floor in config/acquisition-ruleset.v1.json) was actually evaluated and passed. An
    // unparseable/foreign blob or an INDETERMINATE basis (null discount) is NOT buyable — the more
    // conservative of the two options (the engine already routes indeterminate basis to WATCH, and
    // WATCH is otherwise BUY-eligible, so routing to WATCH would have changed nothing).
    if (
      !isBuyEligible(scoreRow) ||
      freshness.state !== 'current' ||
      score === null ||
      basisFloor?.passed !== true ||
      basisDiscountPct === null ||
      // Yield floor must be EVALUATED and passed too (refute H1): an unknown stabilized YoC caps at
      // WATCH in the engine but must never reach BUY.
      yieldFloor?.passed !== true ||
      finiteOrNull(yieldFloor.actual) === null ||
      // Same rule for the IRR floor (refute round 2 T1; 10-yr unlevered since ruleset 2.0.0): an
      // unknown IRR caps at WATCH in the engine while a known failing IRR is FLOOR-FLAGGED, so null must not reach BUY.
      irrFloor?.passed !== true ||
      unleveredIrr10yr === null
    ) {
      buyIneligible.add(c.id);
    }

    return {
      candidateId: c.id,
      address: c.address,
      // market: validate the raw DB string against ClusterTier — a non-conforming
      // value must NOT crash GET /allocate. safeParse → null on miss.
      market:
        c.market !== null && ClusterTier.safeParse(c.market).success
          ? (c.market as PortfolioAllocation['pipeline'][number]['market'])
          : null,
      composite: scoreRow?.composite ?? null,
      tier,
      unleveredIrr10yr,
      basisDiscountPct,
      verdict: verdictOf(scoreRow?.verdict ?? null),
      // Display only (never read by the BUY gate below): a governor-demoted PASS, by the same rule as
      // governorDemotedPass (engine "Governor demotion:" reason) plus the legacy pre-G1 shape (tier
      // T1/T2 beside a PASS). Pipeline items carry no reasons, so the Capital Buy Pipeline and the IC
      // memo read this flag (src/analytics/acq-governor-demotion.ts).
      governorDemoted:
        governorDemotedPass || (scoreRow?.verdict === 'PASS' && (tier === 'T1' || tier === 'T2')),
      openItems: capReasonsOf(score),
      // Final eligibility (refute H3): every BUY-gate condition, incl. tier + composite floor. The
      // portfolio buy verdict is chosen ONLY from buyEligible items.
      buyEligible:
        !buyIneligible.has(c.id) &&
        (tier === 'T1' || tier === 'T2') &&
        scoreRow !== undefined &&
        scoreRow.composite >= BUY_COMPOSITE_FLOOR,
    };
  });
  const excluded = staleScores + unparseableScores;
  // Wording (refute round 2 T3): never "BUY suppressed" — a BUY may still be emitted from the
  // current rows. Names the EXISTING per-candidate re-score route (no sweep route in this wave).
  const suppressedNote =
    live === null
      ? 'Live acquisition scoring regime unavailable (ratified ruleset/RCT could not be loaded) — no candidate can pass the BUY gate'
      : excluded > 0
        ? `${excluded} stale/unparseable score${excluded === 1 ? '' : 's'} excluded from the BUY gate ` +
          `(${staleScores} stale, ${unparseableScores} unparseable) — a re-score is required: ` +
          'POST /api/warehouse/acq/score/:candidateId'
        : null;
  return {
    pipeline,
    buyIneligible,
    buyGate: { staleScores, unparseableScores, regimeUnavailable: live === null, suppressedNote },
    staleGovernorIds,
  };
}

// ── Public API ────────────────────────────────────────────────────────────────

/** Drops period metrics for snapshot properties that are not investment assets (the residence). */
function investmentMetrics(metrics: PeriodMetrics[], snapshot?: PortfolioSnapshot): PeriodMetrics[] {
  const excluded = new Set(
    (snapshot?.properties ?? []).filter((p) => !isInvestmentProperty(p)).map((p) => p.id),
  );
  return excluded.size === 0 ? metrics : metrics.filter((m) => !excluded.has(m.propertyId));
}

export async function buildPortfolioAllocation(
  db: WarehouseDb,
  asOf: string,
  forecastInputs?: { periods: number },
  snapshot?: PortfolioSnapshot,
): Promise<PortfolioAllocation> {
  // Load capital config — fail-closed: cold DB → proposed → advisoryOnly=true
  const config = loadCapitalConfig(db);
  const advisoryOnly = config.hurdleRateRatification === 'proposed';
  const hurdleRatePct = config.hurdleRatePct;

  // Load macro — non-fatal. getMacro() falls back to the seeded June-2026 snapshot when FRED is
  // unreachable or unkeyed, so DGS5 is NOT null on a FRED outage: the refi signal then runs on the
  // seeded rate, and nothing on that signal says so (macro.source is not carried into it; open
  // follow-up). Only a throw from getMacro itself yields null here.
  // (Corrected 2026-11-23: the comment used to claim a FRED outage suppressed the refi signal.)
  const macro = await getMacro().catch(() => null);
  const dgs5Raw = macro?.indicators.find((i) => i.id === 'DGS5')?.value ?? null;
  // FRED reports as percentage (e.g. 4.18 = 4.18%); scoring engine expects decimal (0.0418)
  const dgs5 = dgs5Raw !== null ? dgs5Raw / 100 : null;

  // Spine B: period metrics → property scores + debt scores
  // Non-investment ids (the residence, ratified 2026-09-23) are dropped from the metrics BEFORE any
  // scoring, so they are neither a verdict subject nor a peer in the same-basis median / quartile
  // cohorts. Same predicate as buildCapitalAllocationReport; without a snapshot there is no type
  // information, so nothing is excluded (property-master also omits the residence).
  const metrics = investmentMetrics(propertyPeriodMetrics(db), snapshot);
  const propertyScores = scoreProperties(db, metrics);
  // Round 19g: consume the trust the engine itself read, inside its own atomic transaction —
  // never re-derive it with a second, separate call (that reopened the exact CRITICAL
  // per-score-vs-envelope disagreement round 19f fixed, one call deeper).
  const { scores: debtScores, bookTrust: allocationBookTrust } = scoreDebtPositionsWithTrust(
    db,
    metrics,
    dgs5,
    asOf,
    snapshot,
  );

  // Index DebtScore by propertyId
  const debtByProperty = new Map<string, DebtScore>();
  for (const ds of debtScores) {
    debtByProperty.set(ds.propertyId, ds);
  }

  // expectedReturnPct inputs (C-4): Spine A entry value (only when a snapshot was
  // supplied — callers without one keep the pre-v2 null behavior) + Spine B NOI series.
  const oxfordValueByProperty = new Map<string, number>(
    (snapshot?.properties ?? []).map((p) => [p.id, p.oxfordValue]),
  );
  const metricsByProperty = new Map<string, PeriodMetrics[]>();
  for (const m of metrics) {
    const arr = metricsByProperty.get(m.propertyId) ?? [];
    arr.push(m);
    metricsByProperty.set(m.propertyId, arr);
  }

  // Build verdicts for all investment properties with a Spine B score.
  const verdicts: AllocationVerdict[] = propertyScores.map((ps) => {
    const entryValue = oxfordValueByProperty.get(ps.propertyId) ?? null;
    const currentNoi = currentSpineBNoi(metricsByProperty.get(ps.propertyId));
    const expectedReturnPct =
      entryValue !== null && currentNoi !== null
        ? _projectUnleveredReturn(entryValue, currentNoi)
        : null;
    // improve/capexIrr proxy gate: same-basis peer median (G3 discipline — see
    // computeSameBasisNoiPerSfMedian), recomputed per property against its own basis cohort.
    const propertySeries = metricsByProperty.get(ps.propertyId);
    const noiPerSf = currentNoiPerSf(propertySeries);
    const sameBasisMedian = computeSameBasisNoiPerSfMedian(
      metricsByProperty,
      ps.propertyId,
      currentBasis(propertySeries),
    );
    const capexIrr = capexIrrEstimate(noiPerSf, sameBasisMedian);

    return buildVerdict(
      ps,
      debtByProperty.get(ps.propertyId) ?? null,
      hurdleRatePct,
      advisoryOnly,
      forecastInputs,
      expectedReturnPct,
      capexIrr,
      allocationBookTrust,
    );
  });

  // Pipeline candidates (active status only)
  const { pipeline, buyIneligible, buyGate, staleGovernorIds } = loadPipelineCandidates(db);

  // C-3: portfolio-level buy verdict (spec §3.5) — emitted ONLY when a T1/T2 candidate clears
  // the composite floor AND loadPipelineCandidates found it eligible: governor-surviving
  // PURSUE/WATCH verdict, non-advisory, parseable AcquisitionScore whose ratified basis floor was
  // evaluated and passed (audit 2026-10-13 G1/G2), current under the live scoring regime AND
  // carrying the live governorRegime stamp (#463). NEVER emit buy on an empty buyable list
  // (refute lens #4, spec test A-4-neg).
  const buyable = pipeline.filter((c) => c.buyEligible === true && !buyIneligible.has(c.candidateId));
  // #463 portfolio-level disclosure. staleGovernorIds is already restricted (in loadPipelineCandidates,
  // by the same predicate that drives buyGate.staleScores) to stale candidates that would otherwise
  // have competed for BUY — listing every stale PASS-tier row would be noise.
  const allocationDataQuality: PortfolioAllocation['dataQuality'] = [];
  if (staleGovernorIds.length > 0) {
    allocationDataQuality.push(staleGovernorFlag('portfolio', staleGovernorIds));
  }
  // Ruling 2026-11-13 (refute wf_62322d75-6f9): every pipeline buyEligible label, in either direction,
  // is decided in part by the unratified BUY_COMPOSITE_FLOOR. Disclose it once at portfolio level;
  // the IC memo and the Capital Capacity tab qualify each label from this flag.
  if (pipeline.length > 0 && isUnratified('buyCompositeFloor')) {
    allocationDataQuality.push({
      entity: 'portfolio',
      field: BUY_FLOOR_ADVISORY_FIELD,
      issue:
        `BUY eligibility rests on the composite floor ${BUY_COMPOSITE_FLOOR}, which is unratified ` +
        '(proposed default, not in the ratified ruleset): every Eligible / Not eligible label is advisory.',
      severity: 'info',
    });
  }
  if (buyable.length > 0) {
    // Selection order (refute round 3 V2) — NOT composite alone, which let a capped WATCH with open
    // DD-critical items outrank a clean PURSUE: verdict (PURSUE before WATCH), then candidates with
    // no open items, then composite DESC, then candidateId (deterministic). Eligibility unchanged.
    const verdictRank = (v: string | null | undefined): number => (v === 'PURSUE' ? 0 : v === 'WATCH' ? 1 : 2);
    const top = [...buyable].sort((a, b) => {
      const byVerdict = verdictRank(a.verdict) - verdictRank(b.verdict);
      if (byVerdict !== 0) return byVerdict;
      const byOpen = ((a.openItems?.length ?? 0) > 0 ? 1 : 0) - ((b.openItems?.length ?? 0) > 0 ? 1 : 0);
      if (byOpen !== 0) return byOpen;
      const byComposite = (b.composite ?? 0) - (a.composite ?? 0);
      return byComposite !== 0 ? byComposite : a.candidateId.localeCompare(b.candidateId);
    })[0]!;
    verdicts.push(buildBuyVerdict(top, asOf, hurdleRatePct, advisoryOnly, forecastInputs));
  }

  // Action counts — tally across all emitted verdicts (buy included as of C-3).
  const actionCounts: Record<AllocationAction, number> = {
    buy: 0,
    hold: 0,
    sell: 0,
    refinance: 0,
    improve: 0,
  };
  for (const v of verdicts) actionCounts[v.action]++;

  return {
    asOf,
    hurdleRatePct,
    advisoryOnly,
    verdicts,
    actionCounts,
    pipeline,
    buyGate,
    dataQuality: allocationDataQuality,
  };
}

// ── Capital Allocation Report synthesis (IC Memo + Capital Allocation UI) ────────────────
//
// buildCapitalAllocationReport(): pure synthesis — reads from existing engines/spines,
// never duplicates their math, never writes to DB or overlay.
//
// Data sources (read-only):
//   Spine A: PortfolioSnapshot (brain.getSnapshot()) → property NOI, SF, leases
//   scores.ts: scoreProperties() → per-property health, attentionBand, capitalAction
//   debt-scoring.ts: scoreDebtPositions() → per-property debtScore, DSCR
//   DB (debt_positions): soonest balloon months_to_maturity per property (not on DebtScore)
//   src/analytics/lease-forecast.ts: renewalSignals(), bucketExpiry() → leasing signals
//   server/macro/getMacro.ts: FRED macro context (fail-open)
//
// Priority score formula (financial-decision code — adversarial refute ran on PR #121):
//   priorityScore = clamp(
//     (100 - healthScore) * 0.35
//     + attentionScore    * 0.30
//     + leasingRisk       * 0.20
//     + debtUrgency       * 0.15,
//     0, 100
//   )
//   Null health/attention → 50 (neutral, not 0 — avoids penalizing data-poor properties)
//   leasingRisk capped at 50 when noi=0 (vacant property guard)
//   debtUrgency=0 when no debt (balloonMonths === null)
//
// NOI basis: ALL NOI/SF figures are tagged noiBasis:'spine-a' (workbook ownership layer).
// NEVER mix with Spine-B warehouse ledger NOI — they are independent computations.

// ── Debt reason impacts (exported for unit testing — prefixed _ by convention) ──────────────
//
// Separating this logic into a pure function serves two purposes:
//   1. Testability: tests can assert impact values directly without a full DB fixture.
//   2. Single source of truth: both the reasons[] builder in buildCapitalAllocationReport
//      and any future callers use the same attribution logic.
//
// ATTRIBUTION RULE (M5 fix):
//   - Balloon reason  → impact uses balloonOnlyUrgency (EXCLUDES the DSCR 30-pt component)
//   - DSCR reason     → impact = 30 * 0.15 (sole carrier of the DSCR contribution)
//   - Composite score → unchanged: raw formula still uses full debtUrgency * 0.15
//
// This ensures the 30-pt DSCR penalty appears in exactly ONE reason when both fire.

export interface DebtReasonImpactInput {
  hasDebt: boolean;
  effectiveBalloonMonths: number | null;
  dscr: number | null;
  dscrFloor: number;
}

export interface ReasonImpact {
  text: string;
  impact: number;
}

/**
 * Build the debt-related reason/impact pairs for a single property.
 *
 * Balloon reason impact uses the balloon-timing-only component of debtUrgency,
 * explicitly excluding the DSCR 30-pt sub-component.  The DSCR reason carries
 * that contribution independently so it is counted exactly once.
 *
 * The composite `raw` score formula (debtUrgency * 0.15) is NOT changed here —
 * this function is narrative-attribution only.
 */
export function _buildDebtReasonImpacts(input: DebtReasonImpactInput): ReasonImpact[] {
  const { hasDebt, effectiveBalloonMonths, dscr, dscrFloor } = input;
  if (!hasDebt) return [];

  const reasons: ReasonImpact[] = [];
  const DEBT_WEIGHT = 0.15;
  const dscrFires = dscr !== null && dscr < dscrFloor;

  if (effectiveBalloonMonths !== null && effectiveBalloonMonths < 24) {
    // Balloon-timing-only urgency: compute based solely on months to maturity,
    // excluding the DSCR 30-pt penalty component.  The formula balloonComponent = 100 - (months/12)*10
    // is clamped independently to [0, 100].  The DSCR penalty fires separately below.
    const balloonComponent = Math.max(0, 100 - (effectiveBalloonMonths / 12) * 10);
    const balloonOnlyUrgency = clamp(balloonComponent, 0, 100);
    reasons.push({
      text: `Balloon maturity in ${Math.round(effectiveBalloonMonths)} months`,
      impact: balloonOnlyUrgency * DEBT_WEIGHT,
    });
  }

  if (dscrFires) {
    reasons.push({
      text: `DSCR at ${dscr!.toFixed(2)} (below ${dscrFloor.toFixed(2)}x governor)`,
      impact: 30 * DEBT_WEIGHT,
    });
  }

  // Note on overflow: when balloonComponent + 30 > 100, the composite debtUrgency
  // clamps to 100 (score contribution = 15), but the sum of reason impacts equals
  // (balloonOnlyUrgency + 30) * 0.15 > 15 (e.g. balloonMonths=18 → 85*0.15+4.5=17.25).
  // This over-display is intentional: it correctly shows BOTH the timing and DSCR
  // contributions without conflating them, even though the combined score caps at 100.
  // The excess is cosmetic (rationale text only) — priorityScore is unaffected.

  return reasons;
}

function attentionBandScore(band: string | null | undefined): number {
  if (band === 'red') return 100;
  if (band === 'orange') return 66;
  if (band === 'yellow') return 33;
  return 0;
}

interface BalloonRow {
  id: string;
  property_id: string;
  maturity_date: string | null;
  months_to_maturity: number | null;
  is_demand: number;
  snapshot_date: string;
}

/**
 * `asOf` anchors a fresh per-ROW recompute from maturity_date — NEVER the stored
 * months_to_maturity, a workbook-cell snapshot frozen at whenever the workbook was last
 * recalced/saved into the warehouse, which feeds debtUrgency (15% of priorityScore) and would
 * otherwise silently drift from the workbook-save date exactly like the frozen-dateline bug class
 * (#206/#207) eliminates elsewhere. Falls back to the stored value only for a row with no
 * maturity_date — and that fallback itself now goes through `effectiveMonthsToMaturity`
 * (debt-scoring.ts), which discounts the stored figure by the elapsed time since the row's own
 * `snapshot_date` rather than returning it unadjusted (adversarial review of PR #244, 2026-07-27:
 * this function had an independent, PRE-FIX copy of that date math with no snapshot_date in its
 * query at all — a stale stored months_to_maturity read as current, understating debtUrgency).
 *
 * Fetches every qualifying row (no SQL aggregate) and computes each row's effective months in JS
 * BEFORE taking the per-property minimum — a naive fix that only freshened the recomputed VALUE
 * while still letting SQL's MIN(months_to_maturity) pick the row FIRST, on the stale column,
 * would (a) choose the WRONG loan whenever the stale cells mis-ordered relative to true maturity
 * dates, (b) be order-dependent on ties in the stale integer column, and (c) still exclude a
 * maturity_date-only row via a months_to_maturity-gated WHERE clause. Ties in the fresh minimum
 * break on the earliest maturity_date, then loan id, for a fully deterministic result.
 *
 * `balloon=1` does NOT imply `is_demand=0` — the workbook parser derives them from independent
 * signals (an internal-note maturity string vs. a name/status regex), and the unvalidated
 * POST /api/warehouse/debt/snapshot ingest writes both flags verbatim. A demand note treats
 * `months=0` (callable now — maximum debt-urgency signal for a capital-attention score), matching
 * scoreDebtPositions' own is_demand-first check but with the opposite polarity: that function
 * needs "unknown maturity" to defensively BLOCK a cash-out gate, while this one needs "urgent"
 * to correctly RAISE debtUrgency. Adversarial review (2026-07-12) demonstrated the un-guarded
 * gap live: a reachable is_demand=1+balloon=1+maturity_date row got 41.7 months of phantom
 * runway here while scoreDebtPositions correctly treated the same loan as unknown-maturity.
 */
function getBalloonMonthsByProperty(db: WarehouseDb, asOf: string = referenceDate()): Map<string, number | null> {
  const rows = db
    .prepare(
      `SELECT id, property_id, maturity_date, months_to_maturity, is_demand, snapshot_date
       FROM debt_positions
       WHERE status = 'active'
         AND balloon = 1
         AND property_id IS NOT NULL
         AND (months_to_maturity IS NOT NULL OR maturity_date IS NOT NULL)`,
    )
    .all() as BalloonRow[];

  const best = new Map<string, { months: number; tieKey: string }>();

  for (const row of rows) {
    if (row.property_id === null) continue;
    let months: number | null;
    if (row.is_demand) {
      months = 0;
    } else {
      // Delegates to the ratified effectiveMonthsToMaturity (debt-scoring.ts): fresh recompute
      // from maturity_date when parseable, else the stored months_to_maturity discounted by
      // elapsed time since snapshot_date (never the raw stale figure) — same fallback path
      // scoreDebtPositions/debt-maturity.ts already share, closing this function's own
      // duplicated pre-fix copy of that date math.
      months = effectiveMonthsToMaturity(row, asOf);
    }
    if (months === null || !Number.isFinite(months)) continue;
    const tieKey = `${row.maturity_date ?? ''}|${row.id}`;
    const existing = best.get(row.property_id);
    if (!existing || months < existing.months || (months === existing.months && tieKey < existing.tieKey)) {
      best.set(row.property_id, { months, tieKey });
    }
  }

  const result = new Map<string, number | null>();
  for (const [propertyId, b] of best) result.set(propertyId, b.months);
  return result;
}

/**
 * Build the Capital Allocation Report by synthesizing all existing intelligence streams.
 * Used by GET /capital-allocation, POST /capital-allocation/sync-notion, and
 * GET /capital-allocation/ic-memo.
 *
 * Restored from PR #121 (f951b40) — squash-merge artifact left this missing from main.
 *
 * @param db - Warehouse DB connection (Spine B — used ONLY for scores + debt queries)
 * @param snapshot - Current Spine A portfolio snapshot (source for NOI, SF, leases)
 * @returns CapitalAllocationReport sorted DESC by priorityScore
 */
export async function buildCapitalAllocationReport(
  db: WarehouseDb,
  snapshot: PortfolioSnapshot,
  referenceDateIso: string = referenceDate(),
): Promise<CapitalAllocationReport> {
  const asOf = snapshot.meta.asOf; // data-snapshot LABEL (report envelope, period stamps)
  // Day-count / relative reference for lease-expiry surfaces (renewalSignals, bucketExpiry) =
  // the RUN date, NOT the frozen workbook data date (portfolio-wide run-date basis, 2026-07-12).
  // Callers composing a multi-part response (e.g. /ic-memo, which also calls
  // buildPortfolioAllocation) should pass their own already-captured referenceDate() through
  // here so both halves share one instant — otherwise a request straddling UTC midnight could
  // see the two halves disagree by a day.
  const refDate = referenceDateIso;

  const [macroRes, benchRes, regionalRes] = await Promise.allSettled([
    getMacro(),
    getMacroMarketBenchmarks(),
    getRegionalMacro(),
  ]);

  let macro: MacroContext;
  if (macroRes.status === 'fulfilled') {
    const live = macroRes.value;
    const dgs10 = live.indicators.find((ind) => ind.id === 'DGS10');
    const cpi = live.indicators.find((ind) => ind.id === 'CPIAUCSL');
    macro = {
      tenYearRate: dgs10?.value ?? null,
      cpi: cpi?.value ?? null,
      // fetchFredMacro() stamps a live fetch 'live-fred'; it used to fall through to 'mock' here, so
      // a live rate was labelled as the seeded snapshot (2026-11-23 review). 'seed'/'mock' stay 'mock'.
      source: live.source === 'fred' || live.source === 'live-fred' ? 'fred' : 'mock',
      asOf: live.asOf ?? null,
    };
  } else {
    macro = { tenYearRate: null, cpi: null, source: 'mock', asOf: null };
  }

  const benchmarkSet: MarketBenchmarkSet =
    benchRes.status === 'fulfilled'
      ? benchRes.value
      : { available: false, source: 'unavailable', asOf: null, benchmarks: [] };
  const benchmarkByKey = new Map<string, CapRateBenchmark>();
  for (const b of benchmarkSet.benchmarks) {
    benchmarkByKey.set(benchmarkKey(b.market, b.propertyType), b);
  }

  const regionalMacro: RegionalMacroSnapshot | null =
    regionalRes.status === 'fulfilled' ? regionalRes.value : null;

  // Load ratified financial governors from DB (falls back to compile-time constants if DB is empty).
  // Called ONCE here so every site in this function reads the same DB-sourced value.
  const governors = loadGovernors(db);
  const dscrFloor = governors.dscrFloor;

  const metrics = investmentMetrics(propertyPeriodMetrics(db), snapshot);
  const scores = scoreProperties(db, metrics);
  const scoreByPropertyId = new Map(scores.map((s) => [s.propertyId, s]));

  // Round 19g: consume the trust the engine itself read — see the buildPortfolioAllocation note
  // above for why a second, separate readDebtBookTrust/deriveBookTrust call is unsafe here.
  const { scores: debtScores, bookTrust: reportBookTrust } = scoreDebtPositionsWithTrust(
    db,
    metrics,
    null,
    refDate,
    snapshot,
  );
  const debtByPropertyId = new Map(debtScores.map((d) => [d.propertyId, d]));

  const balloonMonthsByProperty = getBalloonMonthsByProperty(db, refDate);

  const arrears = snapshot.tenantArrears ?? {};
  const renewalStages = snapshot.renewalStages ?? {};
  const signals = renewalSignals(snapshot.leases, refDate, renewalStages, arrears);

  const signalsByProperty = new Map<string, typeof signals>();
  for (const sig of signals) {
    if (sig.propertyId === null) continue;
    const arr = signalsByProperty.get(sig.propertyId) ?? [];
    arr.push(sig);
    signalsByProperty.set(sig.propertyId, arr);
  }

  // Build an Oxford-share scale factor per property. Lease.annualRent is 100%-basis; property.noi
  // (Spine A) is Oxford-share. Without scaling, leasingRisk = nearTermExpiryRent / noi is inflated
  // by 1/ownershipPct for fractional properties (e.g., 2× for Red Branch 50%, 4× for Solar 25%).
  // Fallback to 1 when a lease's propertyId is not in the snapshot (unknown property = full basis).
  const ownershipPctByProperty = new Map<string, number>(
    snapshot.properties.map((p) => [p.id, p.oxfordOwnPct]),
  );
  const nearTermExpiryRentByProperty = new Map<string, number>();
  for (const lease of snapshot.leases) {
    if (lease.propertyId === null) continue;
    const bucket = bucketExpiry(lease.monthsToExpiry, lease.leaseEnd, refDate);
    // Gabriel-ratified 2026-07-12 (adversarial-review follow-up to PR #206): a lease that lapsed
    // IN THE GAP between the workbook's data date and the live run date — i.e. it was still
    // current as of the workbook snapshot (leaseEnd >= asOf) but has since expired relative to
    // today, whether the tenant held over or cleanly vacated — keeps contributing to the
    // dollar-weighted near-term-expiry term, same as '0-6m'/'6-12m' (status-agnostic, matching
    // those buckets' own treatment — this is exposed/at-risk rent, not a holdover-only signal).
    // Without this, a property whose material tenant JUST lapsed silently lost its dollar-weighted
    // leasingRisk contribution and fell back to only the flat atRiskLikelihoodCount*10 signal,
    // LOWERING priorityScore for exactly the property that arguably deserves more capital
    // attention. A lease that was ALREADY expired as of the workbook's own data date (leaseEnd <
    // asOf) is unaffected — that's genuinely stale data, not a lapse created by this PR's run-date
    // basis, and stays excluded as it always has.
    const freshlyLapsed =
      bucket === 'expired' && lease.leaseEnd !== null &&
      new Date(lease.leaseEnd).getTime() >= new Date(asOf).getTime();
    if (bucket === '0-6m' || bucket === '6-12m' || freshlyLapsed) {
      const existing = nearTermExpiryRentByProperty.get(lease.propertyId) ?? 0;
      const ownershipPct = ownershipPctByProperty.get(lease.propertyId) ?? 1;
      nearTermExpiryRentByProperty.set(
        lease.propertyId,
        existing + contractAnnualRent(lease) * ownershipPct,
      );
    }
  }

  const atRiskCountByProperty = new Map<string, number>();
  for (const sig of signals) {
    if (sig.propertyId === null) continue;
    if (sig.likelihood === 'at-risk' || sig.likelihood === 'lapsing') {
      const existing = atRiskCountByProperty.get(sig.propertyId) ?? 0;
      atRiskCountByProperty.set(sig.propertyId, existing + 1);
    }
  }

  const entries: CapitalAllocationEntry[] = [];

  // Ratified 2026-09-23 (Gabriel): the residence is "other holdings", not an investment property, so
  // it gets no capital verdict, no row in the cap-rate table and no Notion Property Register writeback,
  // and its NOI/count never reach the portfolio totals below. One shared predicate
  // (src/analytics/property-basis.ts) keeps this in step with the rest of the engine.
  const investmentProperties = snapshot.properties.filter(isInvestmentProperty);

  for (const property of investmentProperties) {
    const propScore = scoreByPropertyId.get(property.id);
    const debtScore = debtByPropertyId.get(property.id);
    const balloonMonths = balloonMonthsByProperty.get(property.id) ?? null;

    // Audit 2026-11-12 HIGH #2 (refute wf_406ad3ef-7de): a blank workbook NOI is UNKNOWN, never $0.
    // Scoring it as 0 sent leasing risk to the vacant-property branch and printed a 0.0% cap rate.
    const noiUnknown = hasBlankGovernorInput(property, 'noi');
    const noi = property.noi;
    const sf = property.sf;
    const noiPerSf = !noiUnknown && sf > 0 && noi != null && noi !== 0 ? noi / sf : null;

    const healthScore = propScore?.health ?? null;
    const attentionBand = propScore?.attentionBand ?? null;
    const attentionScore = attentionBand === null ? 50 : attentionBandScore(attentionBand);
    const capitalAction = propScore?.capitalAction ?? 'hold';

    const nearTermExpiryRent = nearTermExpiryRentByProperty.get(property.id) ?? 0;
    const atRiskLikelihoodCount = atRiskCountByProperty.get(property.id) ?? 0;

    // ── ROUND 19b (adversarial refute of 19a, HIGH — found by all three lenses, reproduced) ──
    // Round 19a threaded book trust into buildPortfolioAllocation's buildVerdict and left the
    // IDENTICAL unconditional default here, 700 lines below in the same file — the surface that
    // feeds GET /capital-allocation, GET /capital-allocation/ic-memo, the insights engine, and
    // POST /capital-allocation/sync-notion, which WRITES capitalAction and priorityScore into the
    // Notion Property Register. A false clearance here leaves the warehouse entirely.
    //
    // Two reproduced failure modes, both from `hasDebt = debtScore !== undefined && ...`:
    //   E1  a property whose loan rows were DESTROYED produces no DebtScore, so hasDebt=false and
    //       the entry is byte-identical to a genuinely unlevered one (dscr, debtScore,
    //       balloonMonths all null, debtUrgency 0, empty rationale).
    //   E2  a SURVIVING property with a real 1.10x DSCR breach has its dscr nulled by
    //       applyBookTrust, so debtUrgency silently loses its `dscr < dscrFloor ? 30 : 0` term,
    //       the "DSCR at 1.10 (below 1.25x governor)" rationale line disappears, and
    //       priorityScore DROPS 37 -> 32.5 — demoting the property that most needs attention in
    //       the ranked list written back to Notion.
    //
    // Three states, not two: "no score row under a trusted book" (verified unlevered) is a
    // different claim from "no score row under a degraded book" (loans possibly destroyed).
    // ROUND 19d correction (adversarial refute, HIGH — reproduced): 19b required
    // `reportBookTrust === 'degraded'` for BOTH conjuncts, so under a standing 'refused' marker
    // this surface got NO unknown-debt treatment at all — and a warehouse WITH a refusal marker
    // therefore reported LESS conservatively (priorityScore 32.5, empty rationale) than the same
    // warehouse with NO marker (37, explicit warning). Adding evidence that something went wrong
    // silenced the warning. It also put the two engines in this file in contradiction:
    // buildVerdict used `!== 'trusted'`, this used `=== 'degraded'`, and the IC memo renders both.
    //   • ABSENCE of a score is unknown under ANY non-trusted book (matching buildVerdict).
    //   • WITHHELD figures on a present score is the 'degraded' case specifically.
    const distrusted = isDistrusted(reportBookTrust);
    const debtUnknown =
      (debtScore === undefined && distrusted) ||
      (reportBookTrust === 'degraded' && debtScore !== undefined && debtScore.dscr === null);
    const hasDebt = debtScore !== undefined && debtScore.signal !== 'no-debt';
    const debtScoreValue = hasDebt && !debtUnknown ? debtScore!.score : null;
    const dscr = hasDebt ? debtScore!.dscr : null;
    // Round 19d: balloonMonths was published from the distrusted book while dscr/debtScore were
    // withheld — getBalloonMonthsByProperty reads debt_positions directly, so it reports only the
    // SURVIVING loans and a destroyed near-term balloon silently becomes the survivor's later
    // date, presented as fact. Withhold it on the same condition as the other figures.
    const effectiveBalloonMonths = hasDebt && !debtUnknown ? balloonMonths : null;

    const healthVal = healthScore ?? 50;

    // Unknown NOI with rent expiring inside 12 months is scored as fully exposed (the same "unknown is
    // scored as if at risk" doctrine as unknown debt below), never as the vacant-property cap.
    const leasingRisk = noiUnknown
      ? nearTermExpiryRent > 0 ? 100 : Math.min(100, atRiskLikelihoodCount * 10)
      : noi > 0
        ? Math.min(100, (nearTermExpiryRent / noi) * 100 + atRiskLikelihoodCount * 10)
        : Math.min(50, atRiskLikelihoodCount * 10);

    // Round 19b: a distrusted book must never let a property DROP in the ranking. With dscr
    // nulled, the `dscr < dscrFloor ? 30 : 0` term silently evaluates to 0 — reading "no breach"
    // when the truth is "we cannot tell", which reproduced as a known-breaching property sinking
    // 37 -> 32.5. Unknown debt is scored as if it were breaching, matching this codebase's own
    // ratified "unknown is never far away" posture for unknown maturities.
    // ROUND 19d correction (adversarial refute, HIGH — reproduced): 19b REPLACED the whole
    // expression with the flat constant, which is the opposite of what its own comment claimed.
    //
    // ROUND 19e correction (adversarial refute of 19d, MEDIUM-HIGH — reproduced): the 19d "floor"
    // was itself dead. `Math.max(UNKNOWN_DEBT_URGENCY, measuredUrgency)` can only ever return the
    // constant, because `measuredUrgency` was computed from `effectiveBalloonMonths`/`dscr` — the
    // SAME variables 19d had just withheld to null whenever `debtUnknown` is true. A distrusted
    // property with a genuine 3-month survivor balloon and one with none scored IDENTICALLY (37),
    // and a real 1.10x-DSCR breach still dropped 47.5 -> 37 on becoming distrusted — the exact
    // regression 19d's own comment claims to have closed.
    //
    // Fix: the urgency FORMULA reads the RAW measured balloon term (before withholding), never the
    // display-facing `effectiveBalloonMonths`. This is safe because the withholding boundary this
    // module protects is DISPLAY — presenting a number as fact off distrusted rows (round 19b/19d's
    // own "balloonMonths leaking from a degraded book" finding) — not INTERNAL use as one input to
    // a floor that can only ever push urgency UP, never mint a clearance. `entry.balloonMonths`,
    // `entry.dscr`, and `debtScoreValue` all remain withheld exactly as before; only the number fed
    // into this clamp changes. dscr itself is unrecoverable here — under 'degraded' applyBookTrust
    // already nulled it one layer up in debt-scoring.ts (round 19f closed the gap where an
    // unattributed-loan-triggered 'degraded' bypassed that withholding entirely — see debt-scoring
    // .ts's applyBookTrust) — so the floor's only exploitable signal is the balloon term, which
    // getBalloonMonthsByProperty reads independently of that gate.
    const rawBalloonMonths = hasDebt ? balloonMonths : null;
    const balloonComponent =
      rawBalloonMonths === null ? 0 : Math.max(0, 100 - (rawBalloonMonths / 12) * 10);
    const measuredUrgency = !hasDebt
      ? 0
      : clamp(balloonComponent + (dscr !== null && dscr < dscrFloor ? 30 : 0), 0, 100);
    // ROUND 19f correction (adversarial refute of 19e, MEDIUM — reproduced): `Math.max(30,
    // measuredUrgency)` means "at least 30," not the doctrine this module states two paragraphs up
    // — "unknown debt is scored AS IF IT WERE BREACHING." A real breach scores
    // `balloonComponent + 30`; the old floor only matched that when balloonComponent happened to be
    // 0 or the clamp was already saturated. For any balloon between 0 and ~120 months the
    // distrusted property landed UP TO 30 URGENCY POINTS (4.5 PRIORITY POINTS) SAFER than the
    // identical measured breach — withholding a verdict improved the property's standing, exactly
    // the failure direction this whole mechanism exists to prevent. dscr's OWN 30-point breach
    // contribution is a known constant regardless of whether the dscr value itself is recoverable,
    // so "as if breaching" means adding it unconditionally, not flooring the sum against it.
    const debtUrgency = debtUnknown
      ? clamp(balloonComponent + UNKNOWN_DEBT_URGENCY, 0, 100)
      : measuredUrgency;

    const raw =
      (100 - healthVal) * 0.35 + attentionScore * 0.3 + leasingRisk * 0.2 + debtUrgency * 0.15;
    const priorityScore = Math.max(0, Math.min(100, raw));

    // ── Rationale builder — debt reasons via single-attribution helper (C1+I1) ──
    // _buildDebtReasonImpacts is the SOLE source of balloon and DSCR reasons.
    // It receives dscrFloor from loadGovernors() so reason text interpolates the
    // live governor value rather than a hardcoded 1.25 literal (C1).
    // The old inline balloon/DSCR blocks that lived here have been removed (I1) —
    // they duplicated what _buildDebtReasonImpacts already emits.
    // Round 19d: the trust line is PREPENDED to the measured reasons rather than replacing them.
    // 19b replaced the whole seed, so a known balloon's reason line disappeared along with the
    // figures — losing information the operator still has (the balloon date is measured on
    // surviving rows) instead of merely qualifying it.
    const reasons: Array<{ text: string; impact: number }> = [
      ...(debtUnknown
        ? [
            {
              text: 'Debt book not trusted — DSCR and unproven LTVs withheld; this property may carry undisclosed debt',
              impact: UNKNOWN_DEBT_URGENCY * 0.15,
            },
          ]
        : []),
      ..._buildDebtReasonImpacts({ hasDebt, effectiveBalloonMonths, dscr, dscrFloor }),
    ];

    if (noiUnknown) {
      reasons.push({
        text: nearTermExpiryRent > 0
          ? 'NOI blank in workbook — leasing risk scored conservatively'
          : 'NOI blank in workbook — cap rate and NOI/SF withheld',
        impact: leasingRisk * 0.2 + 1,
      });
    } else if (nearTermExpiryRent > 0 && noi > 0 && nearTermExpiryRent / noi > 0.2) {
      reasons.push({
        text: `${Math.round((nearTermExpiryRent / noi) * 100)}% of NOI expiring ≤12 months`,
        impact: leasingRisk * 0.2,
      });
    }
    if (atRiskLikelihoodCount > 0) {
      reasons.push({
        text: `${atRiskLikelihoodCount} at-risk/lapsing renewal signal${atRiskLikelihoodCount > 1 ? 's' : ''}`,
        impact: atRiskLikelihoodCount * 10 * 0.2,
      });
    }
    if (healthScore !== null && healthScore < 50) {
      reasons.push({
        text: `Health score ${Math.round(healthScore)}/100`,
        impact: (100 - healthVal) * 0.35,
      });
    }
    if (attentionBand !== null && (attentionBand === 'orange' || attentionBand === 'red')) {
      reasons.push({
        text: `Attention band: ${attentionBand}`,
        impact: attentionScore * 0.3,
      });
    }

    reasons.sort((a, b) => b.impact - a.impact);
    const rationale = reasons.slice(0, 3).map((r) => r.text);

    let impliedCapRate: number | null = null;
    let capRateGap: number | null = null;
    let capRatePercentile: CapitalAllocationEntry['capRatePercentile'] = null;
    const propValue = property.oxfordValue;
    if (!noiUnknown && Number.isFinite(propValue) && propValue > 0 && Number.isFinite(noi)) {
      const implied = noi / propValue;
      impliedCapRate = implied;
      const bench = benchmarkByKey.get(benchmarkKey(property.market, property.type));
      if (bench && implied > 0) {
        capRateGap = implied - bench.capRateP50;
        capRatePercentile = classifyCapRateBand(implied, bench);
      }
    }

    entries.push({
      propertyId: property.id,
      propertyName: property.name ?? null,
      market: property.market ?? null,
      sf,
      capitalAction,
      priorityScore,
      healthScore,
      attentionScore: attentionBand !== null ? attentionScore : null,
      nearTermExpiryRent,
      atRiskLikelihoodCount,
      debtScore: debtScoreValue,
      balloonMonths: effectiveBalloonMonths,
      dscr,
      rationale,
      noi,
      noiPerSf,
      noiBasis: 'spine-a',
      leasingRisk,
      impliedCapRate,
      capRateGap,
      capRatePercentile,
    });
  }

  entries.sort(
    (a, b) => b.priorityScore - a.priorityScore || a.propertyId.localeCompare(b.propertyId),
  );

  const investCount = entries.filter((e) => e.capitalAction === 'invest').length;
  const holdCount = entries.filter((e) => e.capitalAction === 'hold').length;
  const monitorCount = entries.filter((e) => e.capitalAction === 'monitor').length;
  const dispositionCount = entries.filter(
    (e) => e.capitalAction === 'disposition-candidate',
  ).length;
  const portfolioNoi = investmentProperties.reduce((sum, p) => sum + (p.noi ?? 0), 0);
  // Rows whose blank NOI leaves portfolioNoi incomplete, no bound direction (audit 2026-11-12 HIGH #2).
  const portfolioNoiIncomplete = investmentProperties
    .filter((p) => hasBlankGovernorInput(p, 'noi'))
    .sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)) // id order, like every other incomplete-row list
    .map((p) => p.name);

  return {
    asOf,
    propertyCount: investmentProperties.length,
    entries,
    portfolioNoi,
    ...(portfolioNoiIncomplete.length > 0 ? { portfolioNoiIncomplete } : {}),
    portfolioNoBasis: 'spine-a',
    investCount,
    holdCount,
    monitorCount,
    dispositionCount,
    macro,
    marketBenchmarks: {
      available: benchmarkSet.available,
      source: benchmarkSet.source,
      asOf: benchmarkSet.asOf,
    },
    regionalMacro,
  };
}
