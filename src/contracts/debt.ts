import { z } from 'zod';
import { LtvStanding } from './ltv';

export const DebtSignal = z.enum(['refi', 'cash-out', 'hold', 'governor-block', 'no-debt']);
export type DebtSignal = z.infer<typeof DebtSignal>;

export const DebtScoreBand = z.enum(['strong', 'adequate', 'watch', 'critical']);
export type DebtScoreBand = z.infer<typeof DebtScoreBand>;

/**
 * Round 19 (2026-07-27 integrity sweep, H1): how far the warehouse trusts the debt_positions rows
 * a DebtScore was computed from. Previously this was known ONLY inside
 * computePortfolioAggregateLtv, which read the snapshot refusal marker directly; every
 * per-property consumer (scoreDebtPositions, the /scores and /refi-windows routes, capital
 * allocation, and the permanent debt_scores trend writer) read the same distrusted rows with no
 * marker awareness and emitted "Governors clear" off a post-damage remnant.
 *
 *   'trusted'  — the last snapshot write was clean; the numbers mean what they say.
 *   'unknown'  — there is no debt book to judge: debt_positions is empty and no marker stands
 *                (a never-backfilled or freshly-migrated warehouse). Round 19d, on Gabriel's
 *                ruling: 19b forced this state to 'degraded', which contractually asserts rows
 *                were LOST — sending an operator to hunt an incident that never happened, since
 *                readLastSnapshotRefusal returns null. It is still NOT 'trusted': debt-maturity's
 *                ratified H2b doctrine refuses that inference ("the warehouse cannot distinguish
 *                'no debt' from 'no data', so it must not guess"). Consumers must treat it as
 *                non-trusted for every clearance-direction decision, exactly like 'degraded'.
 *                Migration 027's CHECK already reserved this name for the same meaning.
 *   'refused'  — the last write was DECLINED by the shrinkage guard; zero rows changed, so these
 *                ARE the last trusted book. Numbers survive and a measured BREACH still fires,
 *                but the book may be stale, so no clearance-direction action signal is emitted.
 *   'degraded' — rows were lost (a per-loan insert failed after its prior row was superseded, or
 *                loans vanished across writes with no replacement). The survivors are an
 *                INCOMPLETE/post-damage remnant: a verdict computed from them is fabricated in
 *                EITHER direction — missing high-LTV debt deflates the picture into a false
 *                clearance, missing low-LTV debt inflates it into a phantom breach. All
 *                governor-derived figures are withheld.
 *
 * Mirrors, per-property, the precedence computePortfolioAggregateLtv already applies to the
 * portfolio aggregate — same marker, same semantics, no second source of truth.
 */
export const DebtBookTrust = z.enum(['trusted', 'unknown', 'refused', 'degraded']);
export type DebtBookTrust = z.infer<typeof DebtBookTrust>;

export const DebtPosition = z.object({
  id: z.string(),
  propertyId: z.string().nullable(),
  loanName: z.string(),
  // lender: intentionally omitted — stored in DB but never emitted on client-facing surfaces
  originalPrincipal: z.number().nullable(),
  currentBalance: z.number(),
  rate: z.number().nullable(),
  loanType: z.string().nullable(),
  monthlyPmt: z.number().nullable(),
  annualInterest: z.number().nullable(),
  annualPrincipal: z.number().nullable(),
  isDemand: z.boolean(),
  maturityDate: z.string().nullable(),
  monthsToMaturity: z.number().nullable(),
  ltv: z.number().nullable(),
  balloon: z.boolean(),
  snapshotDate: z.string(),
  status: z.enum(['active', 'retired', 'superseded']),
});
export type DebtPosition = z.infer<typeof DebtPosition>;

export const DebtScore = z.object({
  propertyId: z.string(),
  propertyName: z.string(),
  noiBasis: z.string(),
  dscr: z.number().nullable(),
  dscrHeadroom: z.number().nullable(),
  ltv: z.number().nullable(),
  /** vs the 65% per-property ceiling; null whenever ltvStanding is 'unknown'. */
  ltvHeadroom: z.number().nullable(),
  ltvStanding: LtvStanding,
  debtYield: z.number().nullable(),
  signal: DebtSignal,
  signalReason: z.string().nullable(),
  score: z.number().min(0).max(100),
  scoreBand: DebtScoreBand,
  capitalConfigVersion: z.number().int(),
  /**
   * Round 19 (H1): trust level of the rows this score was computed from. REQUIRED, not optional —
   * a required field makes the compiler force every present and future producer to state a trust
   * level, which is exactly the failure mode this closes: the marker existed for five rounds and
   * five of its six consumers simply never asked. Defaults nowhere; see DebtBookTrust.
   */
  bookTrust: DebtBookTrust,
  // Post-refi annualized cash savings as a % of equity: (currentAnnualInterest -
  // refiAnnualInterest) / equity. Null when rate, LTV, or balance is undrivable, or when
  // the property has more than one active loan (single-loan LTV cannot be blended against
  // a multi-loan total balance) — never a guessed/zero value. See capital-allocation.ts
  // C-2 refinance gate.
  refiCashSavingsPct: z.number().nullable(),
});
export type DebtScore = z.infer<typeof DebtScore>;

export const MaturityLadderEntry = z.object({
  propertyId: z.string(),
  propertyName: z.string(),
  loanId: z.string(),
  loanName: z.string(),
  currentBalance: z.number(),
  maturityDate: z.string().nullable(),
  monthsToMaturity: z.number().nullable(),
  bucket: z.enum(['0-12', '13-24', '25-36', '37+']),
  balloon: z.boolean(),
  isDemand: z.boolean(),
  signal: DebtSignal,
});
export type MaturityLadderEntry = z.infer<typeof MaturityLadderEntry>;

/**
 * Round 19d (adversarial refute, HIGH — reproduced): `bookTrust` is on the ENVELOPE, not only on
 * each DebtScore. ScorecardView derived its badge and banner from `scores.find(...)`, so the WORST
 * case — a damaged write that destroyed every active row — produced `scores: []`, neither could
 * fire, and the page rendered "No scored debt positions. Run a debt snapshot…": an affirmative,
 * reassuring instruction about a book the warehouse knows was destroyed. 19b added trust to the
 * two maturity routes that needed it less and missed this one, which is the one the scorecard reads.
 */
export const DebtScoreResponse = z.object({
  scores: z.array(DebtScore),
  bookTrust: DebtBookTrust,
});
export type DebtScoreResponse = z.infer<typeof DebtScoreResponse>;

/**
 * Round 19b (adversarial refute, MEDIUM — reproduced): `bookTrust` is REQUIRED on this response.
 * The ladder queries debt_positions directly, so under a degraded book it served the post-damage
 * remnant as a complete, clean 200 — every destroyed high-LTV loan's governor-block simply absent,
 * every survivor reading 'hold', and nothing anywhere saying a row had been lost. /refi-windows
 * already carried its trust state (via aggregate.lastWriteRefused); these two routes did not.
 */
export const MaturityLadderResponse = z.object({
  ladder: z.array(MaturityLadderEntry),
  bookTrust: DebtBookTrust,
});
export type MaturityLadderResponse = z.infer<typeof MaturityLadderResponse>;

// ── Debt & Maturity module v1 (server/warehouse/debt-maturity.ts) ─────────────────────────
// CONFIDENTIALITY: these surfaces are tighter than MaturityLadderEntry — no balances, no
// rate VALUES, no lender names. rateType is loan STRUCTURE ("Fixed"/"Floating"), not a term.

/** One event on the chronological maturity/rate-reset timeline. */
export const MaturityTimelineEvent = z.object({
  /** demand-callable = a demand note, callable immediately (always sorted first). */
  eventType: z.enum(['maturity', 'rate-reset', 'demand-callable']),
  /** ISO date; null for demand notes and for loans with no determinable maturity date. */
  eventDate: z.string().nullable(),
  /** Months from the reference date, recomputed FRESH (never the stored workbook cell
   *  when a real date exists); null for demand notes / undeterminable. */
  monthsOut: z.number().nullable(),
  loanId: z.string(),
  loanName: z.string(),
  propertyId: z.string().nullable(),
  propertyName: z.string().nullable(),
  balloon: z.boolean(),
  rateType: z.string().nullable(),
});
export type MaturityTimelineEvent = z.infer<typeof MaturityTimelineEvent>;

export const MaturityTimelineResponse = z.object({
  asOf: z.string(),
  events: z.array(MaturityTimelineEvent),
  /** Round 19b — see the MaturityLadderResponse note. Required, not optional. */
  bookTrust: DebtBookTrust,
});
export type MaturityTimelineResponse = z.infer<typeof MaturityTimelineResponse>;

/** Per-property refi-window flags. Boolean-or-null breach flags: null = the input is
 *  unknown — unknown is never clearance, and never a fabricated breach (F1/F2 precedent). */
export const RefiWindowEntry = z.object({
  propertyId: z.string(),
  propertyName: z.string(),
  loanCount: z.number().int().positive(),
  soonestMaturityDate: z.string().nullable(),
  monthsToSoonestMaturity: z.number().nullable(),
  /** A demand note is callable immediately — forces both windows true. */
  hasDemandNote: z.boolean(),
  /** Some loan's maturity could not be determined (flagged, not guessed). */
  hasUnknownMaturity: z.boolean(),
  /**
   * Round 19g (adversarial refute, MEDIUM-HIGH — reproduced): these were plain booleans, computed
   * by buildRefiWindows from its own independent `activeLoans(db)` read — NOT withheld under a
   * distrusted book the way `dscr`/`ltv` already are (those pass through the trust-aware scoring
   * engine). Reproduced: a demand note callable NOW with a typo'd collateral-property cell
   * (property_id NULL) makes the loan invisible to this route entirely, so a property's ONLY
   * measured urgency signal vanishes and `maturityWithin12mo` reads FALSE — the dangerous
   * direction, identical in shape to the balloonMonths finding round 19d already fixed in
   * capital-allocation.ts ("a destroyed near-term balloon silently becomes the survivor's later
   * date, presented as fact"). Nullable so the route can withhold rather than present a remnant
   * computation as settled fact.
   */
  maturityWithin12mo: z.boolean().nullable(),
  maturityWithin24mo: z.boolean().nullable(),
  /** Passthrough from the ratified scoring engine (Spine-B NOI basis; D1 LTV convention). */
  dscr: z.number().nullable(),
  dscrFloorBreach: z.boolean().nullable(),
  ltv: z.number().nullable(),
  /** Informational: above the 40% AGGREGATE ceiling. The per-property block is refiCeilingBreach (ruling 2026-11-13). */
  govLtvCeilingBreach: z.boolean().nullable(),
  /** vs the per-property refi ceiling (ALERT_THRESHOLDS.refiLtvCeilingPerProperty). */
  refiLtvHeadroom: z.number().nullable(),
  refiCeilingBreach: z.boolean().nullable(),
});
export type RefiWindowEntry = z.infer<typeof RefiWindowEntry>;

/** Conservative portfolio-aggregate LTV vs the ratified aggregate governor.
 *  Basis: implied collateral value (balance ÷ per-loan LTV) for single-active-loan
 *  properties with a plausible POSITIVE balance (a zero, negative or implausibly small balance
 *  leaves the loan uncovered; see loan-plausibility.ts); unlevered-property value is NOT in the denominator, so
 *  the basis OVERSTATES true aggregate LTV. Therefore complete coverage AND ≤ ceiling is a
 *  TRUE clearance; anything else is false/null — never a fabricated verdict. */
export const PortfolioAggregateLtv = z.object({
  aggregateLtv: z.number().nullable(),
  basis: z.literal('levered-properties-implied-value'),
  coveredLoanCount: z.number().int().nonnegative(),
  totalLoanCount: z.number().int().nonnegative(),
  coveredBalancePct: z.number().nullable(),
  complete: z.boolean(),
  /** No active debt rows at all. Distinguishes "no debt" from "no data": the warehouse
   *  cannot tell a genuinely unlevered portfolio from one whose rows were wiped by a bad
   *  snapshot, so an empty cohort yields clearedConservatively=null, never a clearance.
   *  Consumers must branch on this before reading the verdict. */
  emptyCohort: z.boolean(),
  /** The LAST debt-snapshot write attempt was REFUSED by the shrinkage guard or DEGRADED by
   *  per-loan insert failures (obs-3, PR #233 residual #2) — the active book may be frozen at a
   *  stale state. While true, a would-be clearance is withheld (clearedConservatively null —
   *  unknown is never clearance) but a would-be BREACH survives as false (a write failure never
   *  clears a standing alarm); the note carries the marker reason either way. Cleared
   *  automatically by the next clean write. */
  lastWriteRefused: z.boolean(),
  clearedConservatively: z.boolean().nullable(),
  note: z.string(),
});
export type PortfolioAggregateLtv = z.infer<typeof PortfolioAggregateLtv>;

/** The RULED 40% aggregate (Gabriel, 2026-12-13): third-party debt over total portfolio value, the reading
 *  that gates refi and cash-out. 'unknown' carries its gap and never clears. */
export const PortfolioAggregateStanding = z.object({
  ltv: z.number().nullable(),
  standing: LtvStanding,
  gap: z.string().nullable(),
});
export type PortfolioAggregateStanding = z.infer<typeof PortfolioAggregateStanding>;

export const RefiWindowsResponse = z.object({
  asOf: z.string(),
  windows: z.array(RefiWindowEntry),
  /** The governor verdict on the 40% aggregate. */
  portfolioAggregate: PortfolioAggregateStanding,
  /** Loan-book coverage check on the older levered-only basis. Not the 40% verdict: see portfolioAggregate. */
  aggregate: PortfolioAggregateLtv,
  /** The governor values the flags were computed against — echoed for auditability. */
  governors: z.object({
    dscrFloor: z.number(),
    ltvCeilingAggregate: z.number(),
    refiLtvCeilingPerProperty: z.number(),
  }),
  /**
   * Round 19g (adversarial refute, MEDIUM-HIGH — reproduced): this response had no trust field at
   * all when first found. `windows[].dscr/ltv/*Breach` are already withheld correctly (they pass
   * through the ratified scoring engine, itself trust-aware since round 19f). The maturity-window
   * fields — `soonestMaturityDate` / `monthsToSoonestMaturity` / `maturityWithin12mo` /
   * `maturityWithin24mo` — are sourced from buildRefiWindows' own independent `activeLoans(db)`
   * read; a destroyed near-term balloon silently became a surviving loan's later date presented as
   * fact, and `maturityWithin12mo` could read false when the true (destroyed) urgency was true —
   * the dangerous direction, same class as the round-19d capital-allocation.ts balloonMonths
   * finding. Those four fields are now nulled at the route (debt-api.ts) under a distrusted book,
   * matching that precedent. `aggregate.note`/`lastWriteRefused` answer a DIFFERENT question (the
   * aggregate LTV computation specifically) and cannot substitute for a machine-readable trust
   * field on this envelope.
   */
  bookTrust: DebtBookTrust,
});
export type RefiWindowsResponse = z.infer<typeof RefiWindowsResponse>;
