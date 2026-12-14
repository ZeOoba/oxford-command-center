import type { PortfolioSnapshot, MacroSnapshot, ArBalance, Loan } from '@contracts/index';
import { GOVERNOR_FALLBACK, RATIFIED_GOVERNORS } from '@contracts/index';
import { fmtUsd, fmtUsdCompact, fmtPct, fmtMonths, fmtDate } from './format';
import type { Insight, InsightSeverity } from './types';
import { tenantScorecards, pctNoiReadsPositive } from '@/brain/tenants';
import { coerceNonNegMoney } from '@/lib/money';
import { renewalSignals, marketRentGaps, bucketExpiry } from './lease-forecast';
import { contractAnnualRent } from './lease-rent';
import { investmentLtv } from './debt-basis';
import { aboveCeiling, ltvVerdicts } from './ltv-governor';
import { DAY_MS } from '@/lib/time-constants';
import { addMonths, MAX_PLAUSIBLE_ESCALATION_PCT, type MonthKey } from './portfolio-trends';
import { isInvestmentProperty } from './property-basis';
import { hasBlankGovernorInput } from './governor-inputs';
import { varianceVsTrailing, type PropertyExpenseSeries } from './expense-trends';
const HOUR_MS = 3_600_000;
const daysBetween = (isoTarget: string, isoFrom: string): number =>
  Math.round((new Date(isoTarget).getTime() - new Date(isoFrom).getTime()) / DAY_MS);

/** Single source of truth for every alert threshold. Change a number once, here. */
export const ALERT_THRESHOLDS = {
  balloonCriticalDays: 180,
  balloonWarningDays: 365,
  /** Per-property DSCR below which the alert is CRITICAL (lender-remedy territory). NOT the
   *  1.25x capital governor — that rides the snapshot payload (s.governors). */
  dscrCriticalFloor: 1.1,
  // dscrWatch / ltvGovernor intentionally ABSENT (I10): the ratified DSCR/LTV governor boundaries
  // ride the snapshot payload (s.governors, warehouse-fresh) — GOVERNOR_FALLBACK covers legacy
  // payloads. Only genuinely alert-specific, non-governor thresholds live here — and they carry
  // alert-specific NAMES so they can never be mistaken for GovernorSet.dscrFloor / .ltvCeiling
  // (renamed 2026-09-26; values unchanged).
  /** Per-property refinance LTV ceiling (65%) — CLAUDE.md §Identity governors; distinct from the
   *  40% AGGREGATE ceiling that is the capital governor. Derived from RATIFIED_GOVERNORS since 2026-11-12 (PR-C),
   *  the one home of the literal that the acquisition DSCR floor also reads; value unchanged. */
  refiLtvCeilingPerProperty: RATIFIED_GOVERNORS.perPropertyLtvCeiling,
  leaseCriticalDays: 60,
  leaseWarningDays: 180,
  insuranceRenewWarnDays: 30,
  // Property Condition (Phase 3, server/warehouse/property-condition-conditions.ts). Year-grain: the
  // register states warranty END YEARS, never dates, so these windows are whole years.
  /** Warn when a stated warranty end year is this many years (or fewer) ahead of the reference year. */
  pcaWarrantyWarnYears: 2,
  /** A warranty whose stated end year is at most this many years BEHIND the reference year still alerts as just-lapsed; older lapses are history. */
  pcaWarrantyLapsedYears: 1,
  /** A property's most recent PCA this many CALENDAR years old (as-of year minus report year; or more) AND carrying immediate repairs is rolled into one 'dated PCA' info insight. */
  pcaDatedReportYears: 5,
  cashConcentrationWarn: 0.3,
  tenantNoiConcentrationInfo: 0.15,
  // Collections (audit Fix #2; refute F2): any dollars genuinely 60+ days past due (d90 + d90plus)
  // → critical; otherwise a ≤60-day balance (d30 + d60) at/above this floor → warning. Small
  // short-dated balances are normal and suppressed.
  arrearsMaterialUsd: 5000,
  arStalenessMaxDays: 35,
  workbookStaleHours: 48,
  loiDeadlineWarnDays: 14,
  // Phase 2 slice 1 / M3 — refi-spread signal.
  // estimatedMarketRate: fallback 6.5% proxy for 5-year fixed industrial used when the live
  //   DGS5 snapshot is unavailable. The live path threads cachedMarketRate via EvaluateOpts
  //   (server call sites extract DGS5 from getMacro() and add industrialLenderSpread).
  //   The refi alert NEVER drops silently — this fallback is always active when no live rate is supplied.
  estimatedMarketRate: 0.065,
  // industrialLenderSpread: credit spread above DGS5 (5-Year Treasury) for a 5-year fixed
  //   industrial loan. 2.0% (200 bps) is the ORA canonical assumption — converts the raw DGS5
  //   rate to an all-in effective borrowing rate. Used by extractDgs5MarketRate() in the server
  //   macro layer.
  //   Rationale: DGS5 ≈ 4.0–4.5% + 200 bps spread ≈ 6.0–6.5%, consistent with the
  //   estimatedMarketRate fallback (6.5%). Distinct from CAPITAL_CONFIG.refiTriggerBps (150 bps),
  //   which is the minimum excess-over-market that triggers a refi recommendation — not the spread.
  //   This constant is subject to ORA market-assumption review, NOT the hard-invariant gate in
  //   capital-config.ts (DSCR/LTV). Any change here requires a comment explaining the market basis.
  industrialLenderSpread: 0.020,
  // refiSpreadBps: minimum excess above estimatedMarketRate that triggers the refi-spread signal.
  // 0.005 = 50 bps. A loan must exceed estimatedMarketRate + refiSpreadBps to fire.
  refiSpreadBps: 0.005,
  // Phase 3 — Lease forecast signal thresholds.
  // expiryNoSignalDays: ≤90d expiry with no renewal stage advance triggers L-1.
  expiryNoSignalDays: 90,
  // marketRentGapWarnPct: current ≥10% below market triggers L-4 under-market signal.
  marketRentGapWarnPct: 0.10,
  // lapsedHoldoverGraceDays: leaseEnd past with no Executed stage triggers L-2.
  lapsedHoldoverGraceDays: 0,
  // velocitySlowDays: median time-to-lease above this threshold → slowLeasing flag [RATIFIED 60].
  velocitySlowDays: 60,
  // Portfolio Trends health alerts (Wave 3B) — alert-specific, NOT governors.
  /** Vacancy-rising: latest recorded vacancy must be >= this many percentage POINTS above two months earlier. */
  vacancyRiseMinPts: 2.0,
  /** Rent-down MoM: recorded in-place rent falling >= this fraction month over month (3%). */
  rentDropWarnPct: 0.03,
  /** Opex-spike: latest month opex >= this fraction above its own trailing-12 mean (25%). */
  opexSpikeWarnPct: 0.25,
} as const;

/** One recorded month-end snapshot per property (subset of the Wave 2 TrendsHistoryPoint). */
export interface MonthSnapshotInput {
  propertyId: string;
  month: string;
  leasedSf: number;
  totalSf: number;
  inPlaceRent: number;
}

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthLabel = (m: MonthKey): string => `${MONTH_NAMES[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
/** "Oct–Dec 2026" within a year; "Nov 2026–Jan 2027" across years. */
function monthSpan(from: MonthKey, to: MonthKey): string {
  return from.slice(0, 4) === to.slice(0, 4)
    ? `${monthLabel(from).slice(0, 3)}–${monthLabel(to)}`
    : `${monthLabel(from)}–${monthLabel(to)}`;
}
/** Floating-point slack for inclusive threshold comparisons. */
const EPS = 1e-9;

/**
 * Extract the effective market rate for the refi-spread signal from a MacroSnapshot.
 *
 * Base: DGS5 (5-Year Treasury) — the canonical benchmark for a 5-year fixed industrial loan.
 * Formula: DGS5 (as decimal) + ALERT_THRESHOLDS.industrialLenderSpread (200 bps)
 *   e.g. DGS5 = 4.18% → 0.0418 + 0.020 = 0.0618
 *
 * Benchmark rationale: the debt-api.ts refi-score path also uses DGS5 as its 5Y benchmark
 * (server/warehouse/debt-api.ts); using the same benchmark here keeps the two refi signals
 * coherent. The +200 bps lender spread converts the raw treasury rate to an all-in borrowing
 * cost — the debt-api path intentionally omits this spread (it treats DGS5 as the threshold
 * directly for scorecard purposes); the conditions.ts signal includes it to model the actual
 * borrowing rate ORA would face.
 *
 * Returns null when the DGS5 indicator is absent, null, or non-finite — the caller falls
 * back to ALERT_THRESHOLDS.estimatedMarketRate (0.065). Never throws.
 *
 * IMPORTANT: This function is a pure data extraction helper — it does NOT fetch anything.
 * The macro snapshot must already be in memory (e.g., from getMacro() on the server).
 * Call sites: server/brief/run.ts. NEVER import/call from client-side Spine-A code directly
 * — the snapshot must be passed, not fetched. (M3)
 */
export function extractDgs5MarketRate(macro: MacroSnapshot): number | null {
  const dgs5 = macro.indicators.find((ind) => ind.id === 'DGS5');
  if (!dgs5 || dgs5.value === null || !Number.isFinite(dgs5.value)) return null;
  // DGS5 value is in percent (e.g., 4.18 for 4.18%). Convert to decimal + add lender spread.
  const rate = dgs5.value / 100 + ALERT_THRESHOLDS.industrialLenderSpread;
  return Number.isFinite(rate) ? rate : null;
}

/**
 * Derive the annual debt service from the available Loan fields.
 *
 * Priority (first non-null, finite path wins):
 *   1. monthlyPmt * 12       — most direct; represents actual cash outflow.
 *   2. (annualInterest ?? 0) + (annualPrincipal ?? 0)
 *                            — sum of interest + scheduled principal; used when monthlyPmt is
 *                              absent but component fields are populated (e.g. IO loans that
 *                              report annualInterest only with annualPrincipal = 0).
 *   3. absBalance * rate     — rate-fallback for amortizing/balloon loans where payment fields
 *                              are missing. Uses absBalance (magnitude), NEVER the signed
 *                              currentBalance, to avoid producing a negative debt service for
 *                              lender-side rows. Produces interest-only estimate; principal is
 *                              ignored (conservative: understates service slightly for amortizing).
 *   4. null                  — no derivation possible.
 *
 * Every numeric input is coerced through Number.isFinite — a NaN or Infinity from a partially-
 * populated overlay record is treated as unavailable rather than silently propagating.
 */
function annualDebtService(l: {
  monthlyPmt: number | null;
  annualInterest: number | null;
  annualPrincipal: number | null;
  rate: number | null;
  absBalance: number;
}): number | null {
  // MAGNITUDE, NOT SIGNED FLOW (hardened 2026-07-16). Every path returns an absolute
  // annual dollar figure. Path 3 already guarded this by construction (it uses absBalance,
  // documented as existing "to avoid producing a negative debt service for lender-side
  // rows") — but Path 1 short-circuits before Path 3 is ever reached, so that guard never
  // applied to a row with a populated monthlyPmt.
  //
  // The workbook signs lender-side payments negative (mirroring currentBalance, "negative
  // for lender (capital deployed)"). Live proof: Note Party 02 carries a negative
  // monthlyPmt, which Path 1 turned into a negative impactAnnualUsd — a negative dollar
  // figure on a ranking field. The sign is not even internally consistent among lender
  // rows (Note Party 03 carries a positive payment), so trusting it
  // is unsound in both directions.
  //
  // Borrower rows are unaffected: all five in the live snapshot carry positive monthlyPmt,
  // so Math.abs() is an identity for them. This is a magnitude for ranking/impact display;
  // flow direction is conveyed by the insight's category and copy, never by this number's sign.
  //
  // Path 1: monthly payment
  if (l.monthlyPmt !== null && Number.isFinite(l.monthlyPmt)) {
    return Math.abs(l.monthlyPmt * 12);
  }
  // Path 2: annual interest + principal components
  const hasInterest = l.annualInterest !== null && Number.isFinite(l.annualInterest);
  const hasPrincipal = l.annualPrincipal !== null && Number.isFinite(l.annualPrincipal);
  if (hasInterest || hasPrincipal) {
    return Math.abs(
      (hasInterest ? (l.annualInterest as number) : 0) +
        (hasPrincipal ? (l.annualPrincipal as number) : 0),
    );
  }
  // Path 3: rate fallback — interest-only estimate using absBalance (magnitude)
  if (
    l.rate !== null &&
    Number.isFinite(l.rate) &&
    Number.isFinite(l.absBalance) &&
    l.absBalance > 0
  ) {
    return l.absBalance * l.rate;
  }
  return null;
}

export interface EvaluateOpts {
  /** The unshocked snapshot when `s` carries a scenario: a refinance must clear on both. */
  workbook?: PortfolioSnapshot;
  /** Wall-clock now (ms) for the workbook-stale check. Defaults to Date.now(); injected in tests. */
  now?: number;
  /** dealId → stage at last brief. Supplied only by the email brief to emit stage-move alerts. */
  priorStages?: Record<string, string>;
  /**
   * Effective market rate to use for the refi-spread signal (DGS10 + lender spread, expressed as a
   * decimal, e.g. 0.060 for 6.00%). Sourced from the server-side macro snapshot (getMacro()) and
   * threaded in by the server call site — never fetched live from within evaluateConditions.
   *
   * When absent, non-finite, or null: falls back to ALERT_THRESHOLDS.estimatedMarketRate (0.065).
   * The refi alert NEVER drops silently — the fallback is always used when the live rate is
   * unavailable. Provenance is surfaced in the insight detail string.
   *
   * CONSTRAINT: evaluateConditions MUST NOT call fetchFredMacro() or perform any live HTTP.
   * This field is the only acceptable mechanism for injecting a live rate. (M3)
   */
  cachedMarketRate?: number;
  /**
   * Day-count reference date (YYYY-MM-DD) for every "expires/matures in Nd" computation.
   * The email brief passes its RUN date so alert day-counts track today (frozen-dateline
   * defect, 2026-07: meta.asOf pinned every count at the workbook data date). Defaults to
   * `s.meta.asOf` for backward compatibility with UI/tool callers.
   */
  referenceDate?: string;
  /**
   * Wave 2 recorded month-end series (vacancy-rising and rent-down alerts). Recorded months only —
   * never reconstructed. Absent = those rules do not run. Both rules need consecutive recorded
   * months and stay silent otherwise.
   */
  monthSnapshots?: ReadonlyArray<MonthSnapshotInput>;
  /** Per-property monthly opex series (opex-spike alert). Absent = the rule does not run. */
  expenseSeries?: ReadonlyArray<PropertyExpenseSeries>;
}

/**
 * The single canonical alert engine. Pure. Replaces generateInsights + extendedInsights.
 * Date math uses opts.referenceDate when supplied (the brief's run date), else the snapshot's
 * asOf (stable across a refresh); only the workbook-stale check uses wall-clock now.
 */
export function evaluateConditions(s: PortfolioSnapshot, opts: EvaluateOpts = {}): Insight[] {
  const T = ALERT_THRESHOLDS;
  // Governor boundaries come from the payload (server/bake attach the ratified capital_config
  // set) so a governor change moves the alert boundary with no code edit here (I10).
  const gov = s.governors ?? GOVERNOR_FALLBACK;
  const asOf = opts.referenceDate ?? s.meta.asOf;
  const now = opts.now ?? Date.now();
  const out: Insight[] = [];

  // M3: Resolve the effective market rate for the refi-spread signal.
  // Priority: cachedMarketRate (threaded from server macro layer, no live HTTP) → fallback 0.065.
  // A non-finite or missing value from the snapshot falls back gracefully; the refi alert never
  // drops silently. Provenance is surfaced in the detail string so the reader knows the source.
  const effectiveMarketRate =
    opts.cachedMarketRate !== undefined &&
    opts.cachedMarketRate !== null &&
    Number.isFinite(opts.cachedMarketRate)
      ? opts.cachedMarketRate
      : T.estimatedMarketRate;
  const marketRateProvenance = effectiveMarketRate !== T.estimatedMarketRate ? 'live' : 'fallback';

  // ── Debt ──────────────────────────────────────────────────────────────────
  // The same per-property and portfolio verdicts /scores and the loan drawer read.
  const ltvs = ltvVerdicts(s, undefined, undefined, opts.workbook ?? null);
  // A scenario may withhold a refinance the workbook clears, never the reverse.
  const base = opts.workbook !== undefined && opts.workbook !== s ? ltvVerdicts(opts.workbook) : ltvs;
  const blockOn = (l: Loan): string | null => base.loan(l).actionBlock ?? ltvs.loan(l).actionBlock;
  for (const l of s.loans) {
    if (l.balloon && l.maturity) {
      const days = daysBetween(l.maturity, asOf);
      if (days <= T.balloonWarningDays) {
        // Phase 2 slice 1 — balloon impactAnnualUsd derivation.
        //
        // impactAnnualUsd = annualDebtService(l) × min(monthsRemaining / 12, 1.0)
        //
        // monthsRemaining: days / 30, days already computed above from `asOf` (the live reference
        //   date, see conditions.ts module docstring) — NOT l.monthsToMaturity, a workbook column
        //   frozen at the data-month date (frozen-dateline defect, 2026-07: severity here already
        //   used `days`, but the impact dollar figure and detail string still preferred the stale
        //   column, silently mixing bases and overstating/understating impact by however far the
        //   run date has drifted from the workbook date). Clamp to ≥ 0 — a past-due/overdue
        //   balloon has monthsRemaining = 0, producing a factor of 0. We never let a negative
        //   factor reduce impact below zero, because a past-due balloon is strictly MORE urgent,
        //   not less — the displayed impact would be misleading if negative. Factor is then
        //   clamped at 1.0 (ceiling): a balloon 24+ months out carries a full-year service load.
        //
        // provenance:
        //   'derived'  — impact was computed from Loan fields (not a directly-stored dollar).
        //   'absent'   — annualDebtService returned null; no derivation possible.
        const ds = annualDebtService(l);
        let impactAnnualUsd: number | null = null;
        let provenance: Insight['provenance'] = 'absent';
        const monthsRemaining = Math.max(0, days / 30);
        if (ds !== null) {
          const factor = Math.min(monthsRemaining / 12, 1.0);
          impactAnnualUsd = ds * factor;
          provenance = 'derived';
        }

        // Direction awareness (2026-07-16). `direction` splits three ways — see
        // contracts/loan.ts: "Borrower = Oxford pays; Lender = Oxford receives; Internal =
        // intercompany accrual", with currentBalance signed negative for lender (capital
        // deployed). A maturing `lender` note is an ASSET arriving, not a liability coming
        // due; "Prepare refinance or payoff" inverts the fact, and `category: 'debt'` files
        // a receivable under debt. Live defect: Note Party 02 (a 9% lender note,
        // balloon 2027-02-20, direction 'lender') shipped in the 2026-07-16 Daily Brief
        // telling the reader to refinance money owed TO Oxford.
        //
        // Split follows the refi-spread precedent below (~line 259), which already restricts
        // ORA-obligation alerts to `borrower`: borrower keeps the debt/refi alert unchanged;
        // lender gets a collections alert; internal (intercompany) fires neither, matching
        // refi-spread's exclusion — it is neither an external obligation nor a collectible.
        if (l.direction === 'borrower') {
          // The balloon is an obligation, so the alert always fires; it only says when a refinance is not cleared.
          const refiBlock = blockOn(l);
          out.push({
            id: `balloon-${l.id}`,
            severity: days < T.balloonCriticalDays ? 'critical' : 'warning',
            category: 'debt',
            title: `Balloon due — ${l.name}`,
            detail: `${fmtUsd(l.absBalance)} balance, balloon ${fmtDate(l.maturity)} (${fmtMonths(monthsRemaining)}). Prepare refinance or payoff.${refiBlock === null ? '' : ` Refinance not cleared: ${refiBlock}.`}`,
            metric: fmtUsd(l.absBalance),
            entityType: 'loan',
            entityId: l.id,
            action: { label: 'Open refi workspace', kind: 'open-refi' },
            impactAnnualUsd,
            spine: 'B',
            provenance,
          });
        } else if (l.direction === 'lender') {
          // Category stays 'debt', deliberately — NOT 'collections'. In this codebase
          // CATEGORY_TO_FAMILY maps collections → 'TE', documented as "AR aging/arrears
          // reflect a tenant's payment behavior", and money.ts enforces non-negativity on
          // collections dollars. A note borrower is not a tenant, and this row is not tenant
          // AR. 'debt' → 'CF' ("capital-structure decisions … are capital actions") is the
          // correct family: a maturing note is a capital-flow event regardless of which side
          // Oxford sits on. What makes this a distinct alert is the id, title, copy and
          // action — not the category bucket.
          //
          // Severity is CAPPED AT 'warning' — a lender note never goes critical. The
          // balloonCriticalDays=180 window is calibrated to REFINANCING lead time; confirming
          // a borrower's repayment needs nothing like six months. Reusing that ladder would
          // flip Note Party 02 to critical on 2026-08-24, and brief/run.ts sends an
          // individual outbound email per new critical id — i.e. a CRITICAL-branded alert
          // about money arriving. Inbound capital is not an emergency.
          out.push({
            id: `note-maturity-${l.id}`,
            severity: 'warning',
            category: 'debt',
            title: `Note maturing — ${l.name}`,
            detail: `${fmtUsd(l.absBalance)} receivable, matures ${fmtDate(l.maturity)} (${fmtMonths(monthsRemaining)}). Oxford is the lender — confirm the borrower's repayment or extension terms.`,
            metric: fmtUsd(l.absBalance),
            entityType: 'loan',
            entityId: l.id,
            action: { label: 'Review note', kind: 'review' },
            impactAnnualUsd,
            spine: 'B',
            provenance,
          });
        }
      }
    }

    // Phase 2 slice 1 — refi-spread-opportunity signal.
    //
    // Fires when a borrower-direction loan's in-place rate exceeds the hardcoded market-rate
    // proxy by more than refiSpreadBps. Only 'borrower' loans qualify — Oxford pays interest on
    // those; a 'lender' or 'internal' loan has no refinanceable obligation on our side.
    //
    // impactAnnualUsd = (l.rate - estimatedMarketRate) × l.absBalance
    //   — the annualized interest savings if the loan were refinanced at the market proxy today.
    //   Uses absBalance (magnitude), never the signed currentBalance.
    //   Guard: absBalance must be > 0 (a zero-balance loan has no savings).
    //
    // provenance: 'derived' — computed from Loan.rate × Loan.absBalance; not a stored dollar.
    //
    // LTV gate (ruling 2026-11-13): when the property is above 65%, the portfolio aggregate is above
    // 40%, or either is unknown, the rate fact still shows but the refinance action and its savings
    // figure are withheld.
    if (
      l.direction === 'borrower' &&
      l.rate !== null &&
      Number.isFinite(l.rate) &&
      Number.isFinite(l.absBalance) &&
      l.absBalance > 0 &&
      l.rate > effectiveMarketRate + T.refiSpreadBps
    ) {
      const rateDelta = l.rate - effectiveMarketRate;
      const marketRatePct = (effectiveMarketRate * 100).toFixed(2) + '%';
      const marketRateLabel = marketRateProvenance === 'live'
        ? `market ${marketRatePct} (FRED)`
        : `estimated market ${marketRatePct}`;
      const blocked = blockOn(l);
      out.push({
        id: `refi-spread-${l.id}`,
        severity: 'info',
        category: 'debt',
        title: `Refi spread — ${l.name}`,
        detail: `In-place rate ${(l.rate * 100).toFixed(2)}% vs ${marketRateLabel} — ${(rateDelta * 100).toFixed(2)}% spread on ${fmtUsd(l.absBalance)} balance. ${blocked === null ? `Estimated annual savings: ${fmtUsd(rateDelta * l.absBalance)}` : `Refinance action withheld: ${blocked}`}.`,
        entityType: 'loan',
        entityId: l.id,
        ...(blocked === null ? { action: { label: 'Open refi workspace', kind: 'open-refi' as const } } : {}),
        impactAnnualUsd: blocked === null ? rateDelta * l.absBalance : null,
        spine: 'B',
        provenance: 'derived',
      });
    }
  }

  for (const p of s.properties) {
    if (p.dscr !== null && p.dscr < T.dscrCriticalFloor) {
      out.push({
        id: `dscr-floor-${p.id}`, severity: 'critical', category: 'debt',
        title: `DSCR below floor — ${p.name}`,
        detail: `Debt-service coverage is ${p.dscr.toFixed(2)}x (below ${T.dscrCriticalFloor.toFixed(2)}x floor). Lender-remedy risk — act now.`,
        metric: `${p.dscr.toFixed(2)}x`, entityType: 'property', entityId: p.id,
        impactAnnualUsd: null, spine: 'B', provenance: 'absent',
      });
    } else if (p.dscr !== null && p.dscr < gov.dscrFloor) {
      out.push({
        id: `dscr-${p.id}`, severity: 'warning', category: 'debt',
        title: `DSCR below ${gov.dscrFloor.toFixed(2)} — ${p.name}`,
        detail: `Debt-service coverage is ${p.dscr.toFixed(2)}x (covenant watch). Review the loan.`,
        metric: `${p.dscr.toFixed(2)}x`, entityType: 'property', entityId: p.id,
        impactAnnualUsd: null, spine: 'B', provenance: 'absent',
      });
    }
    // Ratified 2026-09-24: per-property LTV is on the investment basis — a property whose only
    // debt is an Oxford-affiliate note (src/analytics/debt-basis.ts) has no third-party LTV, so
    // neither the 65% ceiling nor the 40% governor-deviation signal applies. Governor constants are
    // unchanged; ids unchanged.
    const verdict = ltvs.property(p.id);
    const ltv = verdict.ltv ?? (verdict.standing === 'unknown' ? investmentLtv(p, gov.ltvCeiling) : null);
    if (ltv !== null && verdict.standing === 'breach') {
      out.push({
        id: `ltv-${p.id}`, severity: 'warning', category: 'debt',
        title: `LTV above 65% — ${p.name}`,
        detail: `Loan-to-value is ${fmtPct(ltv)} (above the ${fmtPct(T.refiLtvCeilingPerProperty)} ceiling).`,
        metric: fmtPct(ltv), entityType: 'property', entityId: p.id,
        impactAnnualUsd: null, spine: 'B', provenance: 'absent',
      });
    } else if (ltv !== null && aboveCeiling(ltv, gov.ltvCeiling)) {
      // B3 Option B: above the ratified LTV governor but within the operational ceiling —
      // an info-level signal so a governor deviation is visible without warning-noise on every levered property.
      out.push({
        id: `ltv-governor-${p.id}`, severity: 'info', category: 'debt',
        title: `Property LTV above aggregate governor — ${p.name}`,
        detail: `Loan-to-value is ${fmtPct(ltv)}. The ${fmtPct(gov.ltvCeiling)} governor applies to the portfolio aggregate; ${verdict.standing === 'clear' ? `this property is within the ${fmtPct(T.refiLtvCeilingPerProperty)} per-property ceiling` : `the ${fmtPct(T.refiLtvCeilingPerProperty)} per-property test is not confirmed: ${verdict.actionBlock ?? 'unknown'}`}. Informational.`,
        metric: fmtPct(ltv), entityType: 'property', entityId: p.id,
        impactAnnualUsd: null, spine: 'B', provenance: 'absent',
      });
    }
  }

  // A breach with no Property NOI row to show it on: the loop above never reaches it.
  for (const b of ltvs.unlistedBreaches) {
    out.push({
      id: b.kind === 'loan' ? `ltv-loan-${b.id}` : `ltv-${b.id}`, severity: 'warning', category: 'debt',
      title: `LTV above 65% — ${b.name}`,
      detail: `Loan-to-value is ${fmtPct(b.ltv)} (above the ${fmtPct(T.refiLtvCeilingPerProperty)} ceiling), and ${b.kind === 'loan' ? 'the loan is tied to no single property' : 'the property has no Property NOI row'}.`,
      metric: fmtPct(b.ltv), ...(b.kind === 'loan' && s.loans.some((l) => l.id === b.id) ? { entityType: 'loan' as const, entityId: b.id } : {}),
      impactAnnualUsd: null, spine: 'B', provenance: 'absent',
    });
  }

  // ── Leases ────────────────────────────────────────────────────────────────
  for (const l of s.leases) {
    if (l.status === 'Expired') {
      out.push({
        id: `expired-${l.id}`, severity: 'warning', category: 'lease',
        title: `Lease expired — ${l.company ?? l.tenantName}`,
        detail: `${l.propertyKey} ${l.unit ?? ''} · ${fmtUsdCompact(contractAnnualRent(l))}/yr holding over. Resolve renewal or vacate.`,
        metric: fmtUsdCompact(contractAnnualRent(l)), entityType: 'lease', entityId: l.id,
        action: { label: 'Draft renewal', kind: 'draft-renewal' },
        impactAnnualUsd: contractAnnualRent(l), spine: 'A', provenance: 'real',
      });
    } else if (l.leaseEnd) {
      const days = daysBetween(l.leaseEnd, asOf);
      const stage = s.renewalStages[l.id];
      const renewalUnderway = stage !== undefined && stage !== 'Expiring';
      if (days >= 0 && days <= T.leaseWarningDays && !renewalUnderway) {
        out.push({
          id: `expiring-${l.id}`,
          severity: days < T.leaseCriticalDays ? 'critical' : 'warning',
          category: 'lease',
          title: `Lease expiring — ${l.company ?? l.tenantName}`,
          detail: `${l.propertyKey} ${l.unit ?? ''} expires ${fmtDate(l.leaseEnd)} (${days}d). ${fmtUsdCompact(contractAnnualRent(l))}/yr at risk.`,
          metric: `${days}d`, entityType: 'lease', entityId: l.id,
          action: { label: 'Draft renewal', kind: 'draft-renewal' },
          impactAnnualUsd: contractAnnualRent(l), spine: 'A', provenance: 'real',
        });
      }
    }
    if (l.escalationDate && daysBetween(l.escalationDate, asOf) < 0) {
      // Missed-escalation dollars (RM 5.1; Gabriel 2026-11-23): the annual rent ONE contractual bump
      // adds = current contract rent x escalationPct (decimal, as leaseRent() compounds it). It is the
      // amount at stake IF the bump was not billed; the rent roll cannot show whether it was. A stale
      // date can hide several compounding bumps, so the copy says "per missed bump", not "up to".
      // Priced only when it is an honest figure (refute wf_774968c9-439): a live, billing tenancy
      // (Active / Expiring Soon; not Vacant asking rent, not an Expired lease whose lapsed row already
      // carries the full rent), positive rent, and a plausible decimal pct (0 < pct <= 0.25; a
      // percent-form "3" from a text cell would read as 300%). Otherwise unquantified (null), never $0.
      // Ruled EXEMPT from the $5K signal floor: each row is a contract right, however small.
      const pct = l.escalationPct;
      const base = contractAnnualRent(l);
      // Live by status AND by date (refute wf_0983ca4b-b20): a row still marked Active whose term has
      // ended is the lapsed case the L-2 alert owns, and a bump dated after the term never fell due.
      const termOpen = !l.leaseEnd || daysBetween(l.leaseEnd, asOf) >= 0;
      const bumpInTerm = !l.leaseEnd || daysBetween(l.leaseEnd, l.escalationDate) >= 0;
      const live = (l.status === 'Active' || l.status === 'Expiring Soon') && termOpen && bumpInTerm;
      const pctKnown = pct !== null && Number.isFinite(pct) && pct > 0;
      const pctPlausible = pctKnown && pct <= MAX_PLAUSIBLE_ESCALATION_PCT;
      const raw = live && base > 0 && pctPlausible ? base * pct : null;
      const bumpUsd = raw !== null && Math.round(raw) >= 1 ? raw : null; // never "about $0/yr".
      out.push({
        id: `escalation-${l.id}`, severity: 'warning', category: 'lease',
        title: `Escalation date passed — ${l.company ?? l.tenantName}`,
        detail:
          `${l.propertyKey} ${l.unit ?? ''} escalation was due ${fmtDate(l.escalationDate)}. ` +
          (bumpUsd !== null
            ? `Confirm the bump was applied: about ${fmtUsd(bumpUsd)}/yr per missed bump.`
            : live && pctKnown && !pctPlausible
              ? `Confirm the bump was applied. Escalation % (${fmtPct(pct)}) looks mis-entered, so it is not priced.`
              : 'Confirm the bump was applied.'),
        entityType: 'lease', entityId: l.id,
        impactAnnualUsd: bumpUsd, spine: 'A', provenance: bumpUsd !== null ? 'real' : 'absent',
      });
    }
  }

  // ── Phase 3 Lease Forecast Signals (L-1..L-5) ─────────────────────────────
  // These conditions extend the existing lease block. They consume renewalSignals() and
  // marketRentGaps() from the lease-forecast analytics engine (pure functions; no re-implementation).
  // All Insights: category:'lease', Spine A, provenance as noted.
  //
  // Dedup design:
  //   L-1 and L-2 are mutually exclusive (L-1 = future ≤90d; L-2 = past without Executed).
  //   L-3 co-fires with L-2 on the same holdover lease — they carry different messages (L-2=warning,
  //   L-3=info) and distinct IDs.
  //   L-4 fires only when a market rent is present in overlay (no fabrication).
  //   L-5 fires once per triggering bucket (not per-lease).
  {
    const arrears = s.tenantArrears ?? {};
    const marketRents = (s as PortfolioSnapshot & { marketRents?: Record<string, number> }).marketRents ?? {};
    const signals = renewalSignals(s.leases, asOf, s.renewalStages, arrears);
    const gaps = marketRentGaps(s.leases, marketRents);
    const asOfMs = new Date(asOf).getTime();

    // Build a total annual rent denominator for the L-5 concentration check
    // Contract basis on BOTH sides of the L-5 ratio (numerator below is the bucket's contract rent).
    const totalAnnualRent = s.leases.reduce((sum, l) => sum + contractAnnualRent(l), 0);

    for (const signal of signals) {
      const leaseEndMs = signal.leaseEnd ? new Date(signal.leaseEnd).getTime() : null;
      const leaseEndInPast = leaseEndMs !== null && leaseEndMs < asOfMs;
      const daysToExpiry = leaseEndMs !== null && !leaseEndInPast
        ? Math.round((leaseEndMs - asOfMs) / DAY_MS)
        : null;

      // L-1: Expiring ≤90d with no renewal signal (future expiry only)
      // Trigger: 0 ≤ daysToExpiry ≤ expiryNoSignalDays AND renewalStage ∈ {null, 'Expiring'}
      // Dedup: mutually exclusive with L-2 (L-2 = past expiry)
      if (
        daysToExpiry !== null &&
        daysToExpiry >= 0 &&
        daysToExpiry <= T.expiryNoSignalDays &&
        (signal.renewalStage === null || signal.renewalStage === 'Expiring')
      ) {
        out.push({
          id: `lease-expiry-${signal.leaseId}`,
          severity: 'critical',
          category: 'lease',
          title: `Expiring, no renewal signal — ${signal.tenantName}`,
          detail: `${signal.propertyKey}${signal.sf > 0 ? ` · ${signal.sf.toLocaleString()} SF` : ''} · expires in ${daysToExpiry}d · ${fmtUsdCompact(signal.annualRent)}/yr at risk. No renewal stage has advanced.`,
          metric: `${daysToExpiry}d`,
          entityType: 'lease',
          entityId: signal.leaseId,
          action: { label: 'Draft renewal', kind: 'draft-renewal' },
          impactAnnualUsd: signal.annualRent,
          spine: 'A',
          provenance: 'real',
        });
      }

      // L-2: Renewal lapsed / holdover (leaseEnd in past AND stage ≠ Executed)
      // Trigger: leaseEnd in past AND renewalStage ≠ 'Executed'
      if (leaseEndInPast && signal.renewalStage !== 'Executed') {
        out.push({
          id: `lease-lapsed-${signal.leaseId}`,
          severity: 'warning',
          category: 'lease',
          title: `Renewal lapsed / holdover — ${signal.tenantName}`,
          detail: `${signal.propertyKey} · lease end passed ${signal.leaseEnd ? fmtDate(signal.leaseEnd) : 'unknown'} with no executed renewal. ${fmtUsdCompact(signal.annualRent)}/yr on holdover.`,
          entityType: 'lease',
          entityId: signal.leaseId,
          action: { label: 'Draft renewal', kind: 'draft-renewal' },
          impactAnnualUsd: signal.annualRent,
          spine: 'A',
          provenance: 'real',
        });
      }

      // L-3: Month-to-month exposure (holdover, no fixed end)
      // Trigger: monthToMonth === true (leaseEnd in past AND status ≠ Expired — computed in renewalSignals)
      if (signal.monthToMonth) {
        out.push({
          id: `lease-mtm-${signal.leaseId}`,
          severity: 'info',
          category: 'lease',
          title: `Month-to-month exposure — ${signal.tenantName}`,
          detail: `${signal.propertyKey} · operating on holdover/MTM, no fixed lease end. ${fmtUsdCompact(signal.annualRent)}/yr is unprotected revenue.`,
          entityType: 'lease',
          entityId: signal.leaseId,
          impactAnnualUsd: signal.annualRent,
          spine: 'A',
          provenance: 'derived',
        });
      }
    }

    // L-4: Under-market lease (gap ≥ marketRentGapWarnPct AND market rent present)
    for (const gap of gaps) {
      if (
        gap.underMarket &&
        gap.gapPsf !== null &&
        gap.marketRentPsf !== null &&
        gap.gapAnnualUsd !== null &&
        gap.provenance !== 'absent'
      ) {
        // gapPct = gapPsf / marketRentPsf (positive = market above in-place)
        const gapPct = gap.gapPsf / gap.marketRentPsf;
        if (gapPct >= T.marketRentGapWarnPct) {
          out.push({
            id: `lease-undermarket-${gap.leaseId}`,
            severity: 'info',
            category: 'lease',
            title: `Under-market lease — ${gap.tenantName}`,
            detail: `${gap.propertyKey} · in-place ${gap.currentRentPsf !== null ? `$${gap.currentRentPsf.toFixed(2)}` : 'N/A'}/SF vs market $${gap.marketRentPsf.toFixed(2)}/SF — ${fmtPct(gapPct)} below market. Upside: ${fmtUsdCompact(gap.gapAnnualUsd)}/yr.`,
            entityType: 'lease',
            entityId: gap.leaseId,
            action: { label: 'Review', kind: 'review' },
            impactAnnualUsd: gap.gapAnnualUsd, // positive = upside
            spine: 'A',
            provenance: 'derived',
          });
        }
      }
    }

    // L-5: Concentrated rollover (one expiry bucket ≥ tenantNoiConcentrationInfo of total annual rent)
    // Checked buckets: '0-6m' and '6-12m' only (per spec §4)
    if (totalAnnualRent > 0) {
      const CONCENTRATION_BUCKETS = ['0-6m', '6-12m'] as const;
      for (const bucket of CONCENTRATION_BUCKETS) {
        // Sum annual rent for leases in this bucket using bucketExpiry
        const bucketRent = s.leases
          .filter((l) => bucketExpiry(l.monthsToExpiry, l.leaseEnd, asOf) === bucket)
          .reduce((sum, l) => sum + contractAnnualRent(l), 0);
        const bucketPct = bucketRent / totalAnnualRent;
        if (bucketPct >= T.tenantNoiConcentrationInfo) {
          out.push({
            id: `rollover-concentration-${bucket}`,
            severity: 'warning',
            category: 'lease',
            title: `Concentrated rollover — ${bucket} bucket`,
            detail: `${fmtPct(bucketPct)} of total annual rent (${fmtUsdCompact(bucketRent)}) expires in the ${bucket} window — above the ${fmtPct(T.tenantNoiConcentrationInfo)} concentration threshold.`,
            action: { label: 'Review', kind: 'review' },
            impactAnnualUsd: bucketRent,
            spine: 'A',
            provenance: 'derived',
          });
        }
      }
    }
  }

  // Expiry-family dedup (2026-09-23 review + refute wf_6cf7d109-520): ONE expiry insight per lease.
  // The legacy lease block (`expiring-<id>`, `expired-<id>`) and the Phase 3 L-x producers
  // (`lease-expiry-<id>` = L-1, `lease-lapsed-<id>` = L-2) each carry impactAnnualUsd = contract annual rent
  // for the same lease, so wherever both fire totalsBySpine() summed that rent twice. The pairs:
  //   • `expiring-`  + `lease-expiry-`  — 0–90d out, no advanced renewal stage
  //   • `expired-`   + `lease-lapsed-`  — status 'Expired' holdover, leaseEnd past, stage ≠ Executed
  //   • `expired-`   + `lease-expiry-`  — status 'Expired' but a FUTURE leaseEnd (data contradiction)
  //   • `expiring-`  + `lease-lapsed-`  — day-0 sliver when referenceDate carries a time-of-day
  // Rule: if any L-x expiry-family insight exists for a lease, drop that lease's legacy twin(s). The
  // L-x one carries the richer renewal-signal message, and it is present by construction, so no lease
  // ever loses its only signal; where no L-x fires (91–180d; Expired + Executed) the legacy one stands.
  // Keyed on entityId, so this relies on lease ids being unique — parse.ts disambiguateLeaseIds()
  // guarantees that for every parser-produced snapshot.
  {
    const LX_PREFIXES = ['lease-expiry-', 'lease-lapsed-'];
    const LEGACY_PREFIXES = ['expiring-', 'expired-'];
    const lxLeases = new Set(
      out.filter((i) => LX_PREFIXES.some((p) => i.id.startsWith(p))).map((i) => i.entityId),
    );
    for (let i = out.length - 1; i >= 0; i--) {
      const ins = out[i]!;
      if (LEGACY_PREFIXES.some((p) => ins.id.startsWith(p)) && lxLeases.has(ins.entityId)) out.splice(i, 1);
    }
  }

  // ── Collections / AR aging (audit Fix #2) ───────────────────────────────────
  // Overlay-sourced per-lease arrears (snapshot.tenantArrears, keyed by Lease.id). 60+ days past
  // due is a critical collection signal; a material balance under 60 days is a warning to monitor.
  // Defensive on BOTH the record's presence AND each bucket's value: tenantArrears is overlay-
  // sourced and is NOT re-parsed through Zod after the overlay merge (overlay.ts loads it with a
  // bare cast; applyOverlay spreads it raw — the documented QB-export / manual-entry path), so a
  // hand-edited or partial record can arrive with missing/non-numeric buckets. Trusting the field
  // types would make `undefined + number` → NaN, and every tier guard (`<= 0`, `> 0`, `>= floor`)
  // is false for NaN, silently SUPPRESSING a real delinquency — the worst direction for a
  // collections monitor. num() enforces the .default(0) intent for any non-finite bucket.
  //
  // Staleness gate — PER RECORD, for the lease that record belongs to (2026-09-22). A tenantArrears
  // record whose asOfDate is null or older than arStalenessMaxDays is not evaluated: its buckets
  // would produce a misleading severity signal, so THAT lease's alert is withheld for this run and
  // the record is counted in one aggregate info-level `ar-stale` notice below. Every other lease's
  // record is judged on its own asOfDate and evaluates exactly as if the stale one did not exist.
  //
  // This used to be all-or-nothing: one stale record set a single boolean that short-circuited the
  // whole per-lease loop, blinding the entire portfolio's collections alerting. Under the widened
  // dead-lease guard (PR #357) a zero-rent-but-Active lease carrying a real balance can no longer
  // auto-refresh on re-feed, so its record WILL age past the threshold — and under the old gate that
  // one legitimately-parked record would have suppressed every unrelated, fresh, currently-accruing
  // 60+ critical in the book. Blast radius of a stale record is now exactly one lease.
  //
  // Freshness metadata (only Track-B-imported records carry the asOfDate field at all):
  //   undefined = pre-Track-B / manually-entered record = no freshness metadata = evaluate normally.
  //   null      = Track-B ran, couldn't derive a date     = stale.
  //   Date      = Track-B record; age > arStalenessMaxDays = stale (unparseable date = stale).
  // When no records exist at all, nothing fires (absence ≠ staleness).
  const arrears = s.tenantArrears ?? {};
  // Staleness helpers are module-level exports (arAgeDays / isArStale, below the function) so
  // renewalSignals() in lease-forecast.ts judges the same record by the same definition.
  // Each bucket goes through the SHARED coerceNonNegMoney (src/lib/money) — the exact same coercer
  // the overlay load boundary uses (parseArrears/coerceBudgets) — so the load path and this rule
  // agree on one coercion, ending the prior string/number asymmetry. A non-finite/missing bucket → 0
  // (no NaN-drop of a real balance), and a NEGATIVE bucket (an AR credit/prepayment) → 0 so it cannot
  // net DOWN the displayed total or drive `total <= 0` and suppress a genuine over-60 critical
  // (refute F3/edges). over60 is therefore always ≥ 0, so `total <= 0` skips only an all-zero record.
  const num = coerceNonNegMoney;
  // AR-only (former-tenant) leases (server/ar/ar-only-leases.ts): a tenant who vacated but still owes
  // rent has no roster lease, so its tenantArrears key is not on s.leases. Its identity reaches this
  // pure function only through s.arBalances, whose join falls back to the registry. Those rows are
  // evaluated AFTER the roster, in arBalances order (a total order), under the same per-record gate.
  // Roster wins: an id on s.leases is never taken from arBalances. Buckets always come from the
  // tenantArrears record (the same record the roster path reads); arBalances supplies identity only,
  // and an arBalances row with no tenantArrears record raises nothing. A record in neither place stays
  // an unattributable orphan, exactly as before. A legacy payload with no arBalances behaves as before.
  // Assumes arBalances was derived from this same s.leases (applyOverlay does so for every caller); a
  // caller that filtered s.leases afterwards would see its dropped roster tenants labeled former tenants.
  const rosterIds = new Set(s.leases.map((l) => l.id));
  const arOnlyById = new Map<string, ArBalance>();
  for (const b of s.arBalances ?? []) {
    if (!rosterIds.has(b.leaseId) && !arOnlyById.has(b.leaseId)) arOnlyById.set(b.leaseId, b);
  }
  type ArSubject = { id: string; who: string; where: string; formerTenant: boolean };
  const where = (x: { propertyKey: string; unit: string | null }): string => `${x.propertyKey}${x.unit ? ` ${x.unit}` : ''}`;
  const arSubjects: ArSubject[] = [
    ...s.leases.map((l) => ({ id: l.id, who: l.company ?? l.tenantName, where: where(l), formerTenant: false })),
    ...[...arOnlyById.values()].map((b) => ({ id: b.leaseId, who: b.company ?? b.tenantName, where: where(b), formerTenant: true })),
  ];
  for (const l of arSubjects) {
    const ar = arrears[l.id];
    if (!ar) continue;
    // Per-lease staleness: withhold THIS lease's alert only. Nothing here touches any other lease.
    if (isArStale(ar, now)) continue;
    // Aging buckets (src/contracts/quickbooks.ts): d30=1–30, d60=31–60, d90=61–90, d90plus=90+.
    // CRITICAL fires ONLY on dollars genuinely 60+ days past due (d90 + d90plus). The d30/d60 dollars
    // are ≤60 days late — routine collections follow-up — and fold into the under-60 material WARNING
    // tier. (refute F2: do NOT escalate a 31–60-day-late tenant to the critical 60+ tier.)
    const over60 = num(ar.d90) + num(ar.d90plus);
    const under60 = num(ar.d30) + num(ar.d60);
    const total = under60 + over60;
    if (total <= 0) continue;
    const { who } = l;
    const place = l.formerTenant ? `${l.where} (former tenant, vacated)` : l.where;
    const subject = l.formerTenant ? 'Former tenant' : 'Tenant';
    if (over60 > 0) {
      out.push({
        id: `arrears-${l.id}`, severity: 'critical', category: 'collections',
        title: `${subject} 60+ days past due — ${who}`,
        detail: `${place} · ${fmtUsd(over60)} is 60+ days past due (${fmtUsd(total)} total outstanding). Pursue collection.`,
        metric: fmtUsd(total), entityType: 'lease', entityId: l.id,
        impactAnnualUsd: total, spine: 'A', provenance: 'real',
      });
    } else if (total >= T.arrearsMaterialUsd) {
      out.push({
        id: `arrears-${l.id}`, severity: 'warning', category: 'collections',
        title: `Receivable outstanding — ${who}${l.formerTenant ? ' (former tenant)' : ''}`,
        detail: `${place} · ${fmtUsd(total)} past due (under 60 days). Monitor for payment.`,
        metric: fmtUsd(total), entityType: 'lease', entityId: l.id,
        impactAnnualUsd: total, spine: 'A', provenance: 'real',
      });
    }
  }
  // Aggregate stale-AR notice — ONE portfolio-level data insight (same shape as `workbook-stale`),
  // counted over every stamped record (including any orphan record with no matching lease, which is
  // still a stale import worth refreshing) and naming the leases whose monitoring is degraded. It
  // reports; it never suppresses — the per-lease `continue` above is the only gate.
  const stampedEntries = Object.entries(arrears).filter(([, r]) => 'asOfDate' in r);
  const staleEntries = stampedEntries.filter(([, r]) => isArStale(r, now));
  if (staleEntries.length > 0) {
    const staleAges = staleEntries.map(([, r]) => arAgeDays(r, now));
    const finiteDays = staleAges.filter((d): d is number => d !== null);
    const worstAge = finiteDays.length > 0 ? Math.max(...finiteDays) : null;
    // Same identity resolution as the loop above: roster first, then the AR-only arBalances fallback.
    const subjectById = new Map(arSubjects.map((x) => [x.id, x]));
    // Named in id order (plain comparison), so which records survive the MAX_NAMED cut does not depend
    // on tenantArrears key insertion order, which differs by writer.
    const byId = ([a]: [string, unknown], [b]: [string, unknown]): number => (a < b ? -1 : a > b ? 1 : 0);
    const affected = [...staleEntries].sort(byId).map(([id]) => {
      const x = subjectById.get(id);
      if (!x) return `unmatched record ${id}`;
      return `${x.who} (${x.where}${x.formerTenant ? ', former tenant' : ''})`;
    });
    const MAX_NAMED = 6;
    const named = affected.slice(0, MAX_NAMED).join(', ')
      + (affected.length > MAX_NAMED ? `, +${affected.length - MAX_NAMED} more` : '');
    const n = staleEntries.length;
    const m = stampedEntries.length;
    const worst = staleAges.some((d) => d === null)
      ? `${staleAges.filter((d) => d === null).length} with no import on record${worstAge !== null ? `, oldest import ${worstAge} days ago` : ''}`
      : `oldest import ${worstAge} days ago`;
    out.push({
      id: 'ar-stale', severity: 'info', category: 'data',
      title: `AR data stale for ${n} of ${m} ${m === 1 ? 'record' : 'records'} — collections monitoring degraded for ${n === 1 ? 'that lease' : 'those leases'} only`,
      detail: `AR data: ${n} of ${m} imported AR records are stale (${worst}) — collections monitoring is withheld for ${named}; every other lease is still evaluated on its own fresh record. Refresh the QB AR export to restore.`,
      metric: `${n}/${m}`,
      impactAnnualUsd: null, spine: 'B', provenance: 'absent',
    });
  }

  // ── Revenue concentration (tenant > 15% of portfolio NOI) ───────────────────
  const scorecards = tenantScorecards(s, asOf);
  // A blank workbook NOI leaves the screen incomplete: its tenants read 0% and so can never cross the
  // threshold. Say so once, naming them, instead of passing them silently (refute wf_325f62d5-344).
  const blankNoiIds = new Set(s.properties.filter((p) => isInvestmentProperty(p) && hasBlankGovernorInput(p, 'noi')).map((p) => p.id));
  if (blankNoiIds.size > 0 && scorecards.length > 0) {
    const gap = scorecards[0]!.pctNoiIncomplete;
    const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
    const onBlank = (l: { propertyId: string | null }): boolean => l.propertyId !== null && blankNoiIds.has(l.propertyId);
    const touched = scorecards.filter((t) => t.leases.some(onBlank));
    // Split on the share the screen tests, as displayed, not on lease structure: a tenant whose share
    // reads 0.0% or below (every other lease on the residence, a known $0 or negative NOI row, no
    // other lease, or a portfolio basis that clamps every share to 0) cannot be flagged on the known rows.
    // Keyed to the displayed figure, so the label always agrees with the % shown; tenantScorecards sums
    // by value, so neither the share nor the label depends on lease row order (refute wf_7b3fb3d6-d93,
    // wf_70b387e9-d2c, wf_73fe7a17-a86, wf_90ccebf7-bea; follow-up to #583).
    const unscreened = touched.filter((t) => !pctNoiReadsPositive(t)).map((t) => t.name).sort(byName);
    const partly = touched.filter((t) => pctNoiReadsPositive(t)).map((t) => t.name).sort(byName);
    out.push({
      // Outside the per-tenant `concentration-${slug}` namespace, so no tenant name can collide with it.
      id: 'concentration::incomplete', severity: 'info', category: 'concentration',
      title: 'Tenant concentration screen incomplete',
      detail:
        `Blank NOI on ${gap.join(', ')} is left out of the basis, so every tenant's share of portfolio NOI is incomplete.` +
        (unscreened.length > 0 ? ` Not screened (share outside the blank-NOI rows reads 0.0% or below, so the screen cannot flag it on the known rows): ${unscreened.join(', ')}.` : '') +
        (partly.length > 0 ? ` Partly screened (share excludes the blank-NOI rows): ${partly.join(', ')}.` : ''),
      metric: `${gap.length} blank NOI row${gap.length === 1 ? '' : 's'}`,
      impactAnnualUsd: null, spine: 'A', provenance: 'absent',
    });
  }
  for (const t of scorecards) {
    if (t.pctNoi > T.tenantNoiConcentrationInfo) {
      out.push({
        id: `concentration-${t.id}`, severity: 'info', category: 'concentration',
        title: `Tenant concentration — ${t.name}`,
        // A blank NOI in the basis makes every share incomplete (follow-up to audit 2026-11-12 HIGH #2).
        detail:
          `${t.name} is ${fmtPct(t.pctNoi)} of portfolio NOI across ${t.properties.length} ${t.properties.length === 1 ? 'property' : 'properties'}.` +
          (t.pctNoiIncomplete.length > 0 ? ` Share is incomplete: blank NOI on ${t.pctNoiIncomplete.join(', ')} is left out of the basis.` : ''),
        metric: t.pctNoiIncomplete.length > 0 ? `${fmtPct(t.pctNoi)} (incomplete)` : fmtPct(t.pctNoi),
        impactAnnualUsd: null, spine: 'A', provenance: 'absent',
      });
    }
  }

  // ── Insurance ───────────────────────────────────────────────────────────────
  // Each critical insight below becomes its OWN email, subject-lined `CRITICAL: ${title}`
  // (server/brief/render.ts). These are per-POLICY insights, and a property routinely carries
  // several policies (Package + Business Crime Liability is the standard ORA pair), so a title
  // naming only the property makes two genuinely different lapsed policies arrive as what look
  // like duplicate emails — the 2026-06-21 incident, where four properties each produced two
  // "Policy expired — <property>" alerts one second apart. They were never duplicates (the
  // send-log `bytes=` differed on every pair); the subject just couldn't tell them apart.
  // Ruling (Gabriel, 2026-08-11): keep one alert per policy — two lapsed policies are two
  // things to fix — and carry the coverage in the title so they are distinguishable at a glance.
  for (const p of s.insurance) {
    if (p.status === 'Expired' || p.status === 'Cancelled') {
      out.push({
        id: `ins-lapsed-${p.id}`, severity: 'critical', category: 'insurance',
        title: `Policy ${p.status.toLowerCase()} — ${p.property} · ${p.coverage ?? 'Coverage'}`,
        detail: `${p.coverage ?? 'Coverage'} · ${p.carrier ?? ''}. Confirm replacement coverage is bound.`,
        metric: fmtUsdCompact(p.premium), entityType: 'insurance', entityId: p.id,
        action: { label: 'Review policy', kind: 'review' },
        impactAnnualUsd: null, spine: 'B', provenance: 'absent',
      });
    } else if (p.expires !== null) {
      // Day-count from the policy's OWN expiry against the reference date — NOT the workbook's
      // raw daysToExpiry column (parse.ts:446), which is frozen at the workbook data date and
      // would render a stale positive "Nd" for an already-expired policy (frozen-dateline defect,
      // 2026-07: e.g. "renews Jun 20 (19d)" for a policy that lapsed 21 days ago) and could
      // contradict the warehouse ins-expiry-* insight (refDate-based) in the same brief.
      const days = daysBetween(p.expires, asOf);
      if (days < 0) {
        // F3: the ONLY other lapsed path (above) requires the workbook's own status column to
        // already read Expired/Cancelled — a manually-maintained field that can lag well behind
        // the actual expiry date. Without this branch, a policy that lapsed between the workbook
        // data date and the run date produced NO alert anywhere (the warehouse ins-expiry-*
        // condition also deliberately excludes days < 0 — that's Spine-A's job). Surface the
        // discrepancy explicitly rather than silently trusting the stale status text.
        out.push({
          id: `ins-lapsed-live-${p.id}`, severity: 'critical', category: 'insurance',
          title: `Policy lapsed — ${p.property} · ${p.coverage ?? 'Coverage'}`,
          detail: `${p.coverage ?? 'Coverage'} expired ${fmtDate(p.expires)} (${-days}d ago) — workbook status still reads "${p.status}". Confirm replacement coverage is bound.`,
          metric: fmtUsdCompact(p.premium), entityType: 'insurance', entityId: p.id,
          action: { label: 'Review policy', kind: 'review' },
          impactAnnualUsd: null, spine: 'B', provenance: 'derived',
        });
      } else if (days < T.insuranceRenewWarnDays) {
        out.push({
          id: `ins-${p.id}`, severity: 'warning', category: 'insurance',
          title: `Insurance renewing soon — ${p.property}`,
          detail: `${p.coverage ?? 'Coverage'} renews ${fmtDate(p.expires)} (${days}d).`,
          entityType: 'insurance', entityId: p.id,
          action: { label: 'Review policy', kind: 'review' },
          impactAnnualUsd: null, spine: 'B', provenance: 'absent',
        });
      }
    } else if (p.daysToExpiry !== null && p.daysToExpiry >= 0 && p.daysToExpiry < T.insuranceRenewWarnDays) {
      // F6 (adversarial refute-financial-change finding): expires and daysToExpiry are
      // independently-parsed workbook columns (parse.ts col 6 vs col 10) — a row can carry a
      // populated daysToExpiry with a blank/unparseable Expires cell, which the `p.expires !==
      // null` branch above cannot compute a live day-count from. Without this fallback, such a
      // row silently produced NO alert at all, even though the pre-F3 code warned on it. No live
      // date to check against, so this stays on the workbook's own (frozen) count — say so.
      out.push({
        id: `ins-${p.id}`, severity: 'warning', category: 'insurance',
        title: `Insurance renewing soon — ${p.property} · ${p.coverage ?? 'Coverage'}`,
        detail: `${p.coverage ?? 'Coverage'} renews in ${p.daysToExpiry}d (workbook estimate — no expiry date on file).`,
        entityType: 'insurance', entityId: p.id,
        action: { label: 'Review policy', kind: 'review' },
        impactAnnualUsd: null, spine: 'B', provenance: 'absent',
      });
    }
  }

  // ── Cash concentration ──────────────────────────────────────────────────────
  if (s.cash.concentrationTopPct !== null && s.cash.concentrationTopPct > T.cashConcentrationWarn) {
    out.push({
      id: 'cash-concentration', severity: 'warning', category: 'concentration',
      title: `Cash concentration — ${s.cash.largestEntity}`,
      detail: `${fmtPct(s.cash.concentrationTopPct)} of total cash sits in one entity (above the ${fmtPct(T.cashConcentrationWarn)} ceiling).`,
      metric: fmtPct(s.cash.concentrationTopPct), entityType: 'cashEntity',
      impactAnnualUsd: null, spine: 'A', provenance: 'absent',
    });
  }

  // ── Data quality ────────────────────────────────────────────────────────────
  const reconFlags = s.dataQuality.filter((f) => f.entity === 'reconciliation');
  if (reconFlags.length > 0) {
    out.push({
      id: 'reconcile-fail', severity: 'critical', category: 'data',
      title: 'Reconciliation failure',
      // The detail must not assert a CAUSE. This condition fires for every entity==='reconciliation'
      // flag, and checkSnapshot emits several that have nothing to do with workbook totals — e.g.
      // duplicate property ids and near-duplicate deal names. Hardcoding "derived totals do not
      // match the workbook" sent operators to audit the workbook for a deal-naming collision
      // (caught in review 2026-08-04). Name the breached fields and let the reconciler's own message
      // carry the cause.
      detail: `${reconFlags.length} invariant ${reconFlags.length === 1 ? 'breach' : 'breaches'} (${reconFlags.map((f) => f.field).join(', ')}). Run \`npm run reconcile:snapshot\` for the per-flag detail.`,
      metric: String(reconFlags.length),
      impactAnnualUsd: null, spine: 'B', provenance: 'absent',
    });
  }
  const ageHrs = (now - new Date(s.meta.generatedAt).getTime()) / HOUR_MS;
  if (ageHrs > T.workbookStaleHours) {
    out.push({
      id: 'workbook-stale', severity: 'info', category: 'data',
      title: 'Workbook data is stale',
      detail: `Last parsed ${fmtDate(s.meta.generatedAt)} — ${Math.round(ageHrs)}h ago (over the ${T.workbookStaleHours}h limit). Refresh the source.`,
      metric: `${Math.round(ageHrs)}h`,
      impactAnnualUsd: null, spine: 'B', provenance: 'absent',
    });
  }

  // ── Deals ────────────────────────────────────────────────────────────────────
  for (const d of s.deals) {
    if (d.stage === 'LOI/PSA' && d.targetCloseDate) {
      const days = daysBetween(d.targetCloseDate, asOf);
      if (days >= 0 && days <= T.loiDeadlineWarnDays) {
        out.push({
          id: `loi-${d.id}`, severity: 'warning', category: 'deal',
          title: `LOI/PSA deadline — ${d.shortName ?? d.name}`,
          detail: `Target close ${fmtDate(d.targetCloseDate)} (${days}d). ${d.nextAction ?? 'Confirm next step.'}`,
          metric: `${days}d`, entityType: 'deal', entityId: d.id,
          impactAnnualUsd: null, spine: 'B', provenance: 'absent',
        });
      }
    }
  }
  const prior = opts.priorStages;
  if (prior && Object.keys(prior).length > 0) {
    for (const d of s.deals) {
      const from = prior[d.id];
      if (from !== undefined && from !== d.stage) {
        out.push({
          id: `move-${d.id}`, severity: 'info', category: 'deal',
          title: `Deal advanced — ${d.shortName ?? d.name}`,
          detail: `${from} → ${d.stage}. ${d.nextAction ?? ''}`.trim(),
          entityType: 'deal', entityId: d.id,
          impactAnnualUsd: null, spine: 'B', provenance: 'absent',
        });
      }
    }
  }

  // ── Portfolio Trends health alerts (Wave 3B) ────────────────────────────────
  // Run only when their opts field is supplied. Health signals, not risk-$: impactAnnualUsd is
  // null so no revenue-at-risk / risk total moves. Ids are stable per (rule, property, month) and
  // embed the month, so a persisting condition re-fires under a NEW id each month (alert-state/ack
  // keying to be confirmed when callers are wired).
  // Recency guard: a property's latest month must be the reference month or the one before it
  // (month-end data lands after the month closes); a stale or forward-dated feed emits nothing.
  const refMonth: MonthKey = asOf.slice(0, 7);
  const recent = (m: MonthKey): boolean => m === refMonth || m === addMonths(refMonth, -1);
  // Residence / non-investment rows never alert (ids absent from s.properties are NOT skipped).
  const nonInvestmentIds = new Set(s.properties.filter((p) => !isInvestmentProperty(p)).map((p) => p.id));
  const nameOf = (id: string): string => s.properties.find((p) => p.id === id)?.name ?? id;
  if (opts.monthSnapshots && opts.monthSnapshots.length > 0) {
    const byProp = new Map<string, Map<MonthKey, MonthSnapshotInput>>();
    for (const r of opts.monthSnapshots) {
      let m = byProp.get(r.propertyId);
      if (!m) byProp.set(r.propertyId, (m = new Map()));
      m.set(r.month, r);
    }
    for (const [propertyId, months] of byProp) {
      if (nonInvestmentIds.has(propertyId)) continue;
      const latest = [...months.keys()].sort().pop()!;
      if (!recent(latest)) continue;
      const m1 = addMonths(latest, -1);
      const m2 = addMonths(latest, -2);
      const r0 = months.get(latest)!;
      const r1 = months.get(m1);
      const r2 = months.get(m2);

      // Vacancy rising: three consecutive recorded months, strictly rising, >= floor points.
      if (r1 && r2) {
        // Same definition as the Trends tab (modules/portfolio/trends-history.ts): leasedSf is a raw
        // active-lease SF sum and can exceed totalSf, so vacant SF clamps at 0.
        const vacancyOf = (r: MonthSnapshotInput): number =>
          r.totalSf > 0 ? Math.max(0, r.totalSf - r.leasedSf) / r.totalSf : 0;
        const v0 = vacancyOf(r0);
        const v1 = vacancyOf(r1);
        const v2 = vacancyOf(r2);
        if (v1 > v2 && v0 > v1 && (v0 - v2) * 100 >= T.vacancyRiseMinPts - EPS) {
          out.push({
            id: `vacancy-rising-${propertyId}-${latest}`, severity: 'warning', category: 'occupancy',
            title: `Vacancy rising — ${nameOf(propertyId)}`,
            detail: `Vacancy ${fmtPct(v2)} → ${fmtPct(v1)} → ${fmtPct(v0)} (${monthSpan(m2, latest)}, recorded, lease-SF basis)`,
            metric: fmtPct(v0), entityType: 'property', entityId: propertyId,
            impactAnnualUsd: null, spine: 'A', provenance: 'derived',
          });
        }
      }

      // Rent down MoM: both months recorded and consecutive, prior rent > 0.
      if (r1 && r1.inPlaceRent > 0) {
        const drop = (r1.inPlaceRent - r0.inPlaceRent) / r1.inPlaceRent;
        if (drop >= T.rentDropWarnPct - EPS) {
          out.push({
            id: `rent-drop-${propertyId}-${latest}`, severity: 'warning', category: 'occupancy',
            title: `In-place rent down — ${nameOf(propertyId)}`,
            detail: `In-place rent ${fmtUsd(r1.inPlaceRent)} → ${fmtUsd(r0.inPlaceRent)} (-${(drop * 100).toFixed(1)}%), ${monthSpan(m1, latest)}, recorded`,
            metric: `-${(drop * 100).toFixed(1)}%`, entityType: 'property', entityId: propertyId,
            impactAnnualUsd: null, spine: 'A', provenance: 'derived',
          });
        }
      }
    }
  }
  if (opts.expenseSeries) {
    for (const series of opts.expenseSeries) {
      if (series.months.length === 0 || nonInvestmentIds.has(series.propertyId)) continue;
      const latest = series.months.reduce((mx, r) => (r.month > mx ? r.month : mx), series.months[0]!.month);
      // varianceVsTrailing returns null without a full 12-month window; deltaPct is null on a
      // zero baseline. A negative (credit) baseline yields a negative deltaPct for a positive
      // latest month → also silent unless the ratio genuinely clears the floor.
      if (!recent(latest)) continue;
      const v = varianceVsTrailing(series.months, latest);
      if (!v || v.deltaPct === null || v.baseline <= 0) continue;
      if (v.deltaPct >= T.opexSpikeWarnPct - EPS) {
        out.push({
          id: `opex-spike-${series.propertyId}-${latest}`, severity: 'warning', category: 'anomaly',
          title: `Opex spike — ${nameOf(series.propertyId)}`,
          detail: `Opex ${fmtUsd(v.amount)} in ${monthLabel(latest)} vs trailing-12 average ${fmtUsd(v.baseline)} (+${(v.deltaPct * 100).toFixed(1)}%), ${series.basis} basis`,
          metric: `+${(v.deltaPct * 100).toFixed(1)}%`, entityType: 'property', entityId: series.propertyId,
          impactAnnualUsd: null, spine: 'B', provenance: 'derived',
        });
      }
    }
  }

  const rank: Record<InsightSeverity, number> = { critical: 0, warning: 1, info: 2 };
  return out.sort((a, b) => {
    const sevDiff = rank[a.severity] - rank[b.severity];
    if (sevDiff !== 0) return sevDiff;
    // Secondary key: impactAnnualUsd DESC, nulls last.
    const aAmt = a.impactAnnualUsd;
    const bAmt = b.impactAnnualUsd;
    if (aAmt !== null && bAmt !== null) {
      const amtDiff = bAmt - aAmt;
      if (amtDiff !== 0) return amtDiff;
      // fall through to the id tie-break below on an exact-amount tie (e.g. two past-due
      // balloons, both clamped to impact 0) — do NOT `return amtDiff` (0) here, or the
      // tie-break below never runs.
    } else if (aAmt !== null) {
      return -1; // a has dollar, b is null → a first
    } else if (bAmt !== null) {
      return 1;  // b has dollar, a is null → b first
    }
    // Tertiary key: id ASC. A tie on severity + impactAnnualUsd (e.g. two past-due balloons,
    // both clamped to impact 0 by the F2 fix) otherwise falls back to s.loans/s.leases/etc.
    // iteration order — deterministic given a fixed array, but not stable against a future
    // caller that reorders/merges input differently. Matches the id-based tie-breaker already
    // used in capital-allocation.ts and insurance-conditions.ts.
    return a.id.localeCompare(b.id);
  });
}


// ── AR record staleness (shared by the collections gate above and renewalSignals()) ───────
// One definition, two consumers. Only Track-B-imported tenantArrears records carry the asOfDate
// field at all: undefined (field absent) = legacy/manual record with no freshness metadata =
// never stale; null = Track-B ran and could not derive a date = stale; a Date = stale once its
// age as of `now` exceeds ALERT_THRESHOLDS.arStalenessMaxDays (unparseable date = stale).
/** Age in whole days of a stamped record as of `now` (epoch ms); null = no usable date. */
export function arAgeDays(r: { asOfDate?: Date | null }, now: number): number | null {
  const asOfMs = r.asOfDate ? new Date(r.asOfDate).getTime() : null;
  if (asOfMs === null || !Number.isFinite(asOfMs)) return null;
  return Math.floor((now - asOfMs) / DAY_MS);
}
/** True when a stamped record is too old (or undated) to grade a lease on. Unstamped → false. */
export function isArStale(r: { asOfDate?: Date | null }, now: number): boolean {
  if (!('asOfDate' in r)) return false;
  const age = arAgeDays(r, now);
  return age === null || age > ALERT_THRESHOLDS.arStalenessMaxDays;
}

/**
 * Additive metadata enrichment pass — fills `impactAnnualUsd`, `spine`, and `provenance`
 * on an insight that was constructed with placeholder defaults. Pure: returns a new object,
 * never mutates the input.
 *
 * Called at the consumption layer (useAlertView, brief pipeline) after evaluateConditions()
 * so the core engine stays snapshot-pure.
 *
 * Spine assignment:
 *   A (revenue-critical): lease, collections, occupancy, concentration
 *   B (compliance/cost):  debt, insurance, deal, data, anomaly
 *
 * Impact:
 *   collections → total outstanding arrears (real; from entityId → tenantArrears)
 *   lease       → contract annual rent (contractAnnualRent) of the matched lease (real)
 *   all others  → null / absent (no derivation attempted — avoids speculative dollar fabrication)
 */
export function fillImpact(insight: Insight, snapshot: PortfolioSnapshot): Insight {
  const SPINE_A_CATEGORIES: ReadonlySet<Insight['category']> = new Set([
    'lease', 'collections', 'occupancy', 'concentration',
  ]);

  const spine: Insight['spine'] = SPINE_A_CATEGORIES.has(insight.category) ? 'A' : 'B';

  // For categories where we already have a real dollar amount on the insight, pass it through.
  // For categories where we can look it up, do so. Otherwise null + absent.
  let impactAnnualUsd: number | null = insight.impactAnnualUsd;
  let provenance: Insight['provenance'] = insight.provenance;

  if (impactAnnualUsd === null && insight.entityId) {
    if (insight.category === 'collections') {
      const ar = snapshot.tenantArrears?.[insight.entityId];
      if (ar) {
        const total =
          coerceNonNegMoney(ar.d30) +
          coerceNonNegMoney(ar.d60) +
          coerceNonNegMoney(ar.d90) +
          coerceNonNegMoney(ar.d90plus);
        if (total > 0) {
          impactAnnualUsd = total;
          provenance = 'real';
        }
      }
    } else if (insight.category === 'lease' && !insight.id.startsWith('escalation-')) {
      // Escalation rows are excluded: evaluateConditions leaves one unpriced ON PURPOSE (Vacant,
      // Expired, implausible pct, ...); back-filling the full contract rent would price it at 100% of
      // rent instead of the bump (refute wf_0983ca4b-b20, 2026-11-24).
      const lease = snapshot.leases.find((l) => l.id === insight.entityId);
      if (lease && contractAnnualRent(lease) > 0) {
        impactAnnualUsd = contractAnnualRent(lease);
        provenance = 'real';
      }
    }
  }

  return { ...insight, spine, impactAnnualUsd, provenance };
}
