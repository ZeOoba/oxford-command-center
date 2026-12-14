// server/warehouse/debt-scoring.ts
//
// Phase 2 Step 4 — Debt/Refi Scoring Engine
//
// scoreDebtPositions(): pure fn — DSCR/LTV/maturity/debt-yield scoring.
// Ratified decisions:
//   D1 (LTV): debt_positions.ltv (master workbook at snapshot time)
//   D2 (weights): equal-weight 25% each of 4 sub-components
//   D3 (market rate): FRED 5Y Treasury + 200bps spread (passed in, not fetched inline)
// Signal priority: no-debt → governor-block → refi → cash-out → hold
// LTV gate (ruling 2026-11-13, src/analytics/ltv-governor.ts): governor-block, clearance, ltvHeadroom
//   and the LTV score component use the 65% PER-PROPERTY ceiling. refi / cash-out also need the
//   PORTFOLIO aggregate cleared at 40% on the whole-portfolio basis (ruling 2026-12-13); otherwise they
//   read 'hold'. That module combines the loans, sheets and values; nothing here re-derives an LTV.
// Score bands: strong≥75, adequate≥50, watch≥25, critical<25
//
// PENDING: adversarial refute pass before this PR merges (financial-decision code)
import type { WarehouseDb } from './db';
import type { PeriodMetrics } from '../../src/contracts/warehouse';
import { loadGovernors } from './governors';
import type { DebtScore, DebtSignal, DebtScoreBand, DebtBookTrust } from '../../src/contracts/debt';
import { readDebtBookTrust } from './debt-trust';
import { readDebtBook } from './debt-book';
import { clamp } from './clamp';
import { referenceDate } from '../config';
import { MONTH_MS } from './time-constants';
import { ltvVerdicts, SOURCE_TOLERANCE, type LtvReason, type LtvVerdicts } from '../../src/analytics/ltv-governor';
import type { PortfolioSnapshot } from '../../src/contracts/index';
import { RATIFIED_GOVERNORS } from '../../src/contracts/governor-constants';
import { IMPLAUSIBLE_BALANCE_RULE_TEXT } from '../../src/contracts/loan-plausibility';

const DEBT_CONFIG = {
  fredSpreadBps: 200,          // D3: spread over 5-Year Treasury
  maturityNormMonths: 36,      // maturity distance normalizer (36 months = full score)
  debtYieldStrong: 0.12,       // debt yield at which maturity sub-component scores 1.0
  scoreBands: {
    strong: 75,                // score >= 75 → 'strong'
    adequate: 50,              // score >= 50 → 'adequate'
    watch: 25,                 // score >= 25 → 'watch'
    // score < 25 → 'critical'
  },
} as const;

const PER_PROPERTY_LTV_CEILING = RATIFIED_GOVERNORS.perPropertyLtvCeiling;

const BREACH_SOURCE_TEXT: Partial<Record<LtvReason, string>> = {
  'breach-unproven': ' (from a loan whose Loan Index balance is unreadable or $0, or implausibly small; fix that cell and re-run the snapshot)',
  'row-breach': " (the property's own LTV or debt over value on the Property NOI sheet)",
};

/** What to fix, per reason. The collision text names the column MAPPING: the cell is populated, with the wrong column. */
const UNKNOWN_LTV_TEXT: Partial<Record<LtvReason, string>> = {
  collision: "LTV rejected — ltv exactly collides with its own loan's rate (workbook column-drift signature); fix the workbook ltv column mapping, then re-run snapshot",
  implausible: `a loan on this property has an implausibly small balance (${IMPLAUSIBLE_BALANCE_RULE_TEXT}) in the Loan Index; confirm its balance and payment cells and re-run the snapshot`,
  unproven: 'a loan on this property has an unreadable or $0 balance in the Loan Index; fix that cell and re-run the snapshot',
  partial: 'a loan on this property has a blank or 0 LTV in the Loan Index; fix that cell and re-run the snapshot',
  'no-ltv': 'LTV unknown at snapshot time; re-run snapshot after workbook LTV column is populated',
  stacked: 'more than one third-party loan on this property, so its combined LTV is unknown; no single loan is above the per-property ceiling',
  'loans-missing': 'some loans are missing from the loan book or tied to no property, and one could be on this property',
  'sources-differ': 'the Property NOI sheet, the Loan Index and the warehouse loan book do not show the same loans and debt on this property; check them, then re-run the debt snapshot',
  'no-row': 'no single Property NOI row matches this property, so its LTV is not confirmed',
  'row-unconfirmed': 'the Property NOI sheet does not confirm this LTV (blank or disputed value or loan balance)',
  'affiliate-only': 'LTV governor not applicable — only Oxford-affiliate debt on this property (excluded from the LTV basis, ratified 2026-09-26)',
};

/** Map a numeric score to a DebtScoreBand. */
function toBand(score: number): DebtScoreBand {
  if (score >= DEBT_CONFIG.scoreBands.strong) return 'strong';
  if (score >= DEBT_CONFIG.scoreBands.adequate) return 'adequate';
  if (score >= DEBT_CONFIG.scoreBands.watch) return 'watch';
  return 'critical';
}

interface DebtRow {
  id: string;
  property_id: string | null;
  loan_name: string;
  /** INTERNAL ONLY — read solely for isAffiliateDebtPosition (D1 LTV exclusion, ratified
   *  2026-09-26). Never assigned to any DebtScore field: lender names stay server-side. */
  lender: string | null;
  current_balance: number;
  rate: number | null;
  monthly_pmt: number | null;
  annual_interest: number | null;
  annual_principal: number | null;
  is_demand: number;
  maturity_date: string | null;
  months_to_maturity: number | null;
  snapshot_date: string;
  ltv: number | null;
  status: string;
}

/** Fresh months-to-maturity from maturity_date vs the reference date — NEVER the stored
 * months_to_maturity, a workbook-cell snapshot frozen at whenever the workbook was last
 * recalced/saved, which would otherwise drift from the calendar exactly like the bug class this
 * module's callers now avoid elsewhere (see server/config.ts referenceDate). Falls back to the
 * stored value when maturity_date is absent/unparseable, OR when the computed result itself is
 * non-finite (e.g. an unparseable `asOf` — referenceDate()/REPORT_DATE performs no validation) —
 * checking only the intermediate maturityMs would let a NaN asOf silently produce a NaN months
 * value that then poisons minMonthsToMaturity/maturityComp/DebtScore.score.
 *
 * L3 (2026-07-27 round-19-LOWs sweep): the stored months_to_maturity cell is itself a snapshot
 * frozen as of row.snapshot_date, not asOf — the same staleness this function exists to avoid on
 * the happy path. Using it unadjusted in the fallback silently re-ages a stale figure: a 'TBD'
 * maturity with a 7-month-old months_to_maturity=30 read as "30 months out" when the loan is
 * actually ~23 months out by now. The fallback is discounted by the elapsed time between
 * snapshot_date and asOf. A negative result (the stale estimate says the loan should already have
 * matured) is real information and is NOT clamped away — same "never fabricate a comfortable
 * number" posture as the rest of this function.
 *
 * is_demand is checked FIRST and wins regardless of maturity_date: F3 (ratified) requires a
 * demand note to never pass the >24mo cash-out gate because it is callable immediately. The
 * workbook parser enforces maturity=null for every is_demand row, but debt-api.ts's POST
 * /snapshot route performs zero schema validation on its JSON payload, so is_demand=1 with a
 * populated maturity_date is a reachable (if malformed) row — treating "no date" as the sole
 * demand-note signal would let such a row silently clear the cash-out gate.
 *
 * Exported (structural MaturityInputRow param) so debt-maturity.ts and debt-api.ts reuse this
 * ratified fresh-recompute + demand-first + staleness-discounted-fallback logic instead of
 * duplicating the date math. */
export interface MaturityInputRow {
  is_demand: number;
  maturity_date: string | null;
  months_to_maturity: number | null;
  snapshot_date: string;
}
export function effectiveMonthsToMaturity(row: MaturityInputRow, asOf: string): number | null {
  if (row.is_demand) return null;
  const maturityMs = row.maturity_date ? new Date(row.maturity_date).getTime() : NaN;
  const asOfMs = new Date(asOf).getTime();
  const fresh = (maturityMs - asOfMs) / MONTH_MS;
  if (Number.isFinite(fresh)) return fresh;
  if (row.months_to_maturity === null) return null;
  // Clamped to >= 0: snapshot_date is expected to be <= asOf (data is logged for past/present
  // times). A malformed row where it isn't must not invent EXTRA runway — that would let bad
  // data manufacture the exact "comfortable number" this function exists to prevent (e.g. a
  // phantom >24mo reading that clears the cash-out gate). Worst case on malformed input: zero
  // discount, i.e. the stored figure stands as-is, same as a snapshot taken today.
  const elapsedMonths = Math.max(0, (asOfMs - new Date(row.snapshot_date).getTime()) / MONTH_MS);
  const discounted = row.months_to_maturity - elapsedMonths;
  return Number.isFinite(discounted) ? discounted : row.months_to_maturity;
}

/**
 * Score all active debt positions for each property.
 *
 * @param db - Warehouse DB connection
 * @param metrics - All PeriodMetrics (Spine B ledger basis) — used as the NOI source
 * @param marketRateFiveYearTreasury - FRED 5Y Treasury rate as a decimal (e.g. 0.045 = 4.5%);
 *   null when FRED is unavailable — refi signal is suppressed when null
 * @param referenceDateIso - day-count reference (YYYY-MM-DD), defaults to referenceDate() (see
 *   server/config.ts). Anchors the fresh months-to-maturity recompute that drives
 *   minMonthsToMaturity / the cash-out gate / maturityComp.
 */
/**
 * Round 19g (adversarial refute of 19f, HIGH — reproduced): 19f made scoreDebtPositions read
 * readDebtBookTrust ITSELF, closing the CRITICAL per-score-vs-envelope disagreement — but every
 * production caller that ALSO needs the book trust for its own envelope/verdict (GET /scores, GET
 * /refi-windows, buildPortfolioAllocation, buildCapitalAllocationReport) then called
 * readDebtBookTrust(db) A SECOND TIME, in a separate transaction. Reproduced: a healing or
 * damaging write landing between the two calls reopens the identical contradiction one call
 * deeper — `scores[].bookTrust` from the FIRST read disagreeing with the envelope's own
 * `bookTrust` from the SECOND, in the same response. `scores[0]?.bookTrust` is not a fix either:
 * the empty-scores case (total destruction, or an all-unattributed book) is exactly when trust
 * matters most, and is exactly the case that fallback has nothing to read.
 *
 * scoreDebtPositionsWithTrust is the ONE atomic read: marker, both loan counts, and every row this
 * engine scores, in a single transaction, returning the trust value it actually used alongside the
 * scores it computed from it. Every production caller must use THIS function and consume the
 * returned bookTrust directly — never re-read trust afterward. `scoreDebtPositions` below is kept
 * as a thin wrapper purely so the ~80 existing unit tests that call it directly (testing pure
 * scoring math against a fixed DB snapshot, where no concurrent write is possible) do not all need
 * rewriting for a concern that does not apply to them.
 */
export function scoreDebtPositionsWithTrust(
  db: WarehouseDb,
  metrics: PeriodMetrics[],
  marketRateFiveYearTreasury: number | null,
  referenceDateIso: string = referenceDate(),
  // The warehouse stores no property values, so the caller supplies the snapshot. Without one the
  // aggregate is unknown and no refi or cash-out can be offered.
  snapshot: PortfolioSnapshot | null = null,
): { scores: DebtScore[]; bookTrust: DebtBookTrust; ltv: LtvVerdicts } {
  const governors = loadGovernors(db);

  // Round 19 (H1 — 2026-07-27 integrity sweep, HIGH, reproduced end-to-end and found
  // independently by all three refuter lenses): read the snapshot trust marker HERE, inside the
  // engine, rather than expecting each of the five call sites to remember. The marker existed for
  // five rounds with exactly ONE consumer (computePortfolioAggregateLtv) while scoreDebtPositions,
  // GET /scores, GET /refi-windows, buildPortfolioAllocation (×2) and the new permanent
  // debt_scores writer all scored the same distrusted rows blind. Adding the check at the call
  // sites would have fixed the five that exist today and left the sixth — added next month — to
  // repeat the defect. Reading it where the ROWS are read means a consumer cannot forget, because
  // it never has to remember.
  //
  // Read in the same transaction as the row reads (see the single db.transaction below),
  // mirroring the round-10 fix in computePortfolioAggregateLtv: as separate autocommit reads, the
  // documented dev-server + backfill-CLI concurrency can commit a healing write between them and
  // pair pre-heal rows with a freshly cleared marker — the exact class the marker exists to
  // prevent.

  // Precompute: market rate proxy (D3)
  const marketRate =
    marketRateFiveYearTreasury !== null
      ? marketRateFiveYearTreasury + DEBT_CONFIG.fredSpreadBps / 10_000
      : null;

  // Precompute: index PeriodMetrics by propertyId → latest full-year NOI (Spine B)
  // A "latest full-year period" is the most recent period where grainHint === 'year'
  // (not a partial year like "2026-Q1" or a YTD). This matches latestFullYearPeriod()
  // logic in metrics.ts.
  //
  // Basis: m.oxfordNoi (ownership-adjusted), NOT m.noi (100%-basis — see
  // PeriodMetricsSchema's doc comment in src/contracts/warehouse.ts). debt_positions
  // carries only Oxford's own debt on a jointly-owned property, so annualDebtService
  // below is already an Oxford-share figure; pairing it with 100%-basis NOI overstated
  // DSCR/debt yield by ~1/ownershipPct on every fractionally-owned property — in the
  // false-CLEARANCE direction, i.e. it could pass a deal DSCR gating should have failed
  // (Hard Invariant 4). Mirrors capital-allocation.ts's currentSpineBNoi(), which reads
  // oxfordNoi for the identical latest-full-year selection.
  const noiByProperty = new Map<string, number>();
  {
    // Group by propertyId, find latest full-year period, extract oxfordNoi
    const latestPeriodByProperty = new Map<string, string>();
    for (const m of metrics) {
      if (m.grainHint !== 'year') continue;
      const existing = latestPeriodByProperty.get(m.propertyId);
      if (existing === undefined || m.period.localeCompare(existing) > 0) {
        latestPeriodByProperty.set(m.propertyId, m.period);
      }
    }
    for (const m of metrics) {
      if (m.grainHint !== 'year') continue;
      const latestPeriod = latestPeriodByProperty.get(m.propertyId);
      if (latestPeriod !== undefined && m.period === latestPeriod) {
        noiByProperty.set(m.propertyId, m.oxfordNoi);
      }
    }
  }

  // Get all distinct active property_ids from debt_positions
  const selectActiveProperties = db.prepare(
    `SELECT DISTINCT property_id
     FROM debt_positions
     WHERE status = 'active' AND property_id IS NOT NULL`,
  );

  // F5: ORDER BY current_balance DESC, id ASC ensures deterministic LTV tie-break when two
  // loans share the same current_balance. Without ORDER BY, SQLite row order is unspecified.
  // 2026-07-25 hardening: `, snapshot_date DESC` closes a residual non-total-sort gap — debt_
  // positions' PRIMARY KEY is (id, snapshot_date), not id alone, so two ACTIVE rows can share an
  // id at different snapshot_dates (unreachable via writeDebtSnapshot's transactional supersede
  // today, but not prevented by the schema). Without this key, id ASC does not fully order such
  // a pair and the tie falls through to unspecified physical row order — empirically proven
  // insertion-order-sensitive (see the '2026-07-25 hardening' describe block in
  // debt-scoring.test.ts), which could silently flip a property's D1 LTV pick between a clean
  // and a governor-breaching value. snapshot_date DESC prefers the freshest row on a genuine tie,
  // matching the property's PK-declared recency ordering; zero behavior change when ids are
  // unique among active rows (the app's own actual state today).
  const getLoansForProperty = db.prepare<[string]>(
    `SELECT id, property_id, loan_name, lender, current_balance, rate,
            monthly_pmt, annual_interest, annual_principal,
            is_demand, maturity_date, months_to_maturity, snapshot_date, ltv, status
     FROM debt_positions
     WHERE property_id = ? AND status = 'active'
     ORDER BY current_balance DESC, id ASC, snapshot_date DESC`,
  );

  const getPropertyName = db.prepare<[string]>(
    `SELECT name FROM property_master WHERE id = ?`,
  );

  // Round 19 (H1): ONE transaction for the trust marker AND every row this engine scores, so all
  // of them observe a single database snapshot. Reading the marker separately would let a healing
  // (or damaging) write commit in between and pair rows with the wrong trust state.
  //
  // Round 19f (adversarial refute of 19e, CRITICAL — reproduced): this used to read ONLY the raw
  // marker (readLastSnapshotRefusal), while round 19e taught readDebtBookTrust a SECOND way to
  // reach 'degraded' — an unattributed active loan (property_id NULL), with no marker required.
  // That second path was wired into every REPORTING surface (the /scores, /maturity, /timeline
  // envelopes, capital-allocation's book-level trust) but never into WITHHOLDING: this engine kept
  // reading the marker alone, so an unattributed loan sitting alongside an attributed one produced
  // full, un-withheld DSCR/LTV — even a 'refinance'/'cash-out' action — on a score whose own
  // envelope simultaneously reported bookTrust:'degraded'. Reproduced: DSCR 2.00x, signal
  // 'cash-out', action 'refinance', empty rationale, while the response envelope said 'degraded'
  // and the entry's own dataQuality flag said "DSCR/LTV are withheld entirely." One helper for
  // REPORTING trust is not the same guarantee as one gate for WITHHOLDING it — readDebtBookTrust
  // is now the single source for BOTH, closing the gap at its root rather than patching each
  // consumer's display logic separately.
  const { bookTrust, activePropertyIds, loansByProperty, nameByProperty, debtBook } = db.transaction(() => {
    const trust = readDebtBookTrust(db);
    const ids = (selectActiveProperties.all() as Array<{ property_id: string }>).map(
      (r) => r.property_id,
    );
    const loansBy = new Map<string, DebtRow[]>();
    const nameBy = new Map<string, string>();
    for (const id of ids) {
      loansBy.set(id, getLoansForProperty.all(id) as DebtRow[]);
      const nameRow = getPropertyName.get(id) as { name: string } | undefined;
      nameBy.set(id, nameRow?.name ?? id);
    }
    return {
      bookTrust: trust,
      activePropertyIds: ids,
      loansByProperty: loansBy,
      nameByProperty: nameBy,
      // Same instant as the rows: the LTV verdict must not be paired with another write's loans.
      debtBook: readDebtBook(db),
    };
  })();
  const ltv = ltvVerdicts(snapshot, debtBook, governors.ltvCeiling);

  const scores: DebtScore[] = [];
  for (const propertyId of activePropertyIds) {
    const loans = loansByProperty.get(propertyId) ?? [];
    const propertyName = nameByProperty.get(propertyId) ?? propertyId;

    // === no-debt branch (handled at query level — no active loans for propertyId) ===
    // If loans is empty here, the property had its rows deleted between the DISTINCT query and now;
    // treat as no-debt. In practice the DISTINCT query only returns IDs with ≥1 active row.
    if (loans.length === 0) {
      scores.push({
        propertyId,
        propertyName,
        noiBasis: 'spine-b/warehouse-ledger',
        dscr: null,
        dscrHeadroom: null,
        ltv: null,
        ltvHeadroom: null,
        ltvStanding: 'unknown',
        debtYield: null,
        signal: 'no-debt',
        signalReason: 'No active debt positions',
        score: 100,
        scoreBand: 'strong',
        capitalConfigVersion: governors.version,
        refiCashSavingsPct: null,
        bookTrust: 'trusted', // overwritten by applyBookTrust below when the book is distrusted
      });
      continue;
    }

    // === Compute annual debt service ===
    let annualDebtService: number | null = null;
    {
      let sum = 0;
      let hasUnknownLoan = false;
      for (const loan of loans) {
        if (loan.monthly_pmt !== null) {
          // MAGNITUDE (2026-12-12), as conditions.ts does and as balances are stored: summed with its
          // sign, a payment keyed `-30,000` was a credit against the sibling loan's service, and a
          // property at 0.64x scored 8.33x, cash-out.
          sum += Math.abs(loan.monthly_pmt) * 12;
        } else if (loan.annual_interest !== null && loan.annual_principal !== null) {
          // R1: BOTH fields must be known before treating the pair as a real total — a single
          // known field (e.g. principal) standing in for the other via `?? 0` previously let a
          // genuinely unrecorded interest amount silently vanish, understating debt service and
          // therefore inflating DSCR past the governor floor on data that was actually incomplete.
          sum += Math.abs(loan.annual_interest) + Math.abs(loan.annual_principal);
        } else {
          hasUnknownLoan = true;
        }
      }
      // F4: separate "no payment data" from "fields present but sum to 0" — a legitimate zero
      // means fully paid down, not unknown. R1: ANY loan with an unresolvable pair forces the
      // WHOLE property's annualDebtService to unknown (mirrors hasUnknownMaturity below) — a
      // partial sum that silently omits one loan's payment is not a true total, and presenting
      // it as one would fabricate completeness the data doesn't have (Hard Invariant 7).
      annualDebtService = hasUnknownLoan ? null : sum;
    }

    // === Get NOI from PeriodMetrics (Spine B, Oxford-share basis) ===
    // SPINE-B NOI: use warehouse ledger NOI from PeriodMetrics, NOT Spine A Property.noi.
    // These are independent computations with no reconciliation check. Mixing them produces
    // a basis mismatch — see architecture/system-overview.md §2 NOI-spine-split warning.
    // Ownership basis: noiByProperty is already oxfordNoi (see its construction above) to
    // match annualDebtService, which is Oxford's own debt service — never re-derive this
    // from m.noi (100%-basis) without also re-deriving debt service on the same basis.
    const noi = noiByProperty.get(propertyId) ?? null;

    // === Derived values ===
    const dscr =
      noi !== null && annualDebtService !== null && annualDebtService > 0
        ? noi / annualDebtService
        : null;
    const dscrHeadroom = dscr !== null ? dscr - governors.dscrFloor : null;

    // LTV, its 65% standing and the 40% portfolio gate all come from the one module.
    const ltvVerdict = ltv.property(propertyId);
    const propertyLtv = ltvVerdict.ltv;
    const ltvHeadroom = ltvVerdict.headroom;

    const totalBalance = loans.reduce((acc, l) => acc + l.current_balance, 0);
    const debtYield =
      noi !== null && totalBalance > 0 ? noi / totalBalance : null;

    // Weighted-average loan rate by current_balance (skip null-rate loans)
    let avgLoanRate: number | null = null;
    {
      let weightedSum = 0;
      let totalWeight = 0;
      for (const loan of loans) {
        if (loan.rate !== null) {
          weightedSum += loan.rate * loan.current_balance;
          totalWeight += loan.current_balance;
        }
      }
      avgLoanRate = totalWeight > 0 ? weightedSum / totalWeight : null;
    }

    // Min months to maturity (soonest maturity is binding), computed fresh per-loan from
    // maturity_date vs the reference date (effectiveMonthsToMaturity) — NEVER the stale stored
    // column directly.
    // F3: a loan with NO known maturity (neither a fresh maturity_date nor a stored fallback —
    // a true demand note) must NOT be treated as "far away" via ?? 999; it is callable immediately.
    // F3 edge case (CodeRabbit): mixed portfolios (demand note + term loan) must also block
    // cash-out. hasUnknownMaturity tracks whether ANY loan had no determinable maturity; after
    // the loop, if true, minMonthsToMaturity is forced to null so the cash-out gate fails.
    let minMonthsToMaturity: number | null = null;
    let hasUnknownMaturity = false;
    {
      for (const loan of loans) {
        const months = effectiveMonthsToMaturity(loan, referenceDateIso);
        if (months === null) {
          hasUnknownMaturity = true; // demand/unknown — track it
          continue;
        }
        if (minMonthsToMaturity === null || months < minMonthsToMaturity) {
          minMonthsToMaturity = months;
        }
      }
      if (hasUnknownMaturity) minMonthsToMaturity = null;
    }

    // === Signal logic (first match wins) ===
    let signal: DebtSignal;
    let signalReason: string;

    // Known breach on either governor → governor-block (fires even on partial knowledge)
    const isGovernorBlock =
      (dscr !== null && dscr < governors.dscrFloor) || ltvVerdict.standing === 'breach';

    // F1 + F2: action signals (refi, cash-out) require AFFIRMATIVE governor clearance —
    // both governors must be KNOWN and PASSING. Unknown governors are not cleared governors.
    // Rationale: recommending refinancing or cash-out with zero DSCR/LTV knowledge is a
    // capital-allocation error. Unknown → hold, not action.
    const governorsClear =
      dscr !== null && dscr >= governors.dscrFloor && ltvVerdict.standing === 'clear';
    if (isGovernorBlock) {
      signal = 'governor-block';
      if (dscr !== null && dscr < governors.dscrFloor) {
        signalReason = `DSCR ${dscr.toFixed(2)}x below floor ${governors.dscrFloor}x`;
      } else {
        signalReason = `LTV ${((propertyLtv ?? 0) * 100).toFixed(1)}% above ceiling ${(PER_PROPERTY_LTV_CEILING * 100).toFixed(1)}%${BREACH_SOURCE_TEXT[ltvVerdict.reason] ?? ''}`;
      }
    } else if (!governorsClear) {
      // Unknown governor — cannot recommend action signals; fall through to hold.
      signal = 'hold';
      const ltvText = UNKNOWN_LTV_TEXT[ltvVerdict.reason] ?? UNKNOWN_LTV_TEXT['no-ltv']!;
      if (ltvVerdict.standing === 'clear') {
        signalReason = 'Governor check skipped — DSCR unknown (no warehouse NOI for this property)';
      } else if (ltvVerdict.reason === 'affiliate-only') {
        signalReason =
          dscr === null
            ? `${ltvText}; DSCR unknown (no warehouse NOI for this property)`
            : `${ltvText}; DSCR still evaluated`;
      } else {
        signalReason =
          dscr === null
            ? `Governor check skipped — DSCR unknown (no warehouse NOI for this property); ${ltvText}`
            : `Governor check incomplete — ${ltvText}`;
      }
    } else if (
      marketRate !== null &&
      avgLoanRate !== null &&
      avgLoanRate > marketRate + governors.refiTriggerBps / 10_000
    ) {
      // governorsClear is true here (checked above)
      signal = 'refi';
      signalReason = `In-place rate ${(avgLoanRate * 100).toFixed(2)}% exceeds market proxy ${(marketRate * 100).toFixed(2)}% by ${Math.round((avgLoanRate - marketRate) * 10_000)}bps`;
    } else if (
      dscrHeadroom !== null &&
      dscrHeadroom > 0.5 &&
      ltvHeadroom !== null &&
      ltvHeadroom > 0.10 &&
      // F3: demand notes (null maturity) must NOT pass. null ?? 999 was wrong — demand notes
      // are callable immediately. Require an explicitly known maturity > 24 months.
      // Also block if ANY loan has unknown maturity (mixed-loan cases with demand notes).
      minMonthsToMaturity !== null &&
      !hasUnknownMaturity &&
      minMonthsToMaturity > 24
    ) {
      // governorsClear is true here (checked above)
      signal = 'cash-out';
      signalReason = `Headroom: DSCR +${dscrHeadroom.toFixed(2)}x, LTV headroom ${(ltvHeadroom * 100).toFixed(1)}%, ${Math.round(minMonthsToMaturity)}mo to maturity`;
    } else {
      signal = 'hold';
      if (dscr !== null && propertyLtv !== null) {
        signalReason = `Property governors clear; DSCR ${dscr.toFixed(2)}x, LTV ${(propertyLtv * 100).toFixed(1)}%`;
      } else if (dscr !== null) {
        signalReason = `Property governors clear; DSCR ${dscr.toFixed(2)}x`;
      } else if (propertyLtv !== null) {
        signalReason = `Property governors clear; LTV ${(propertyLtv * 100).toFixed(1)}%`;
      } else {
        signalReason = 'Property governors clear; insufficient data for DSCR/LTV assessment';
      }
    }

    // Aggregate gate on the two action signals (the property itself is already clear here).
    const actionBlock = ltvVerdict.actionBlock;
    if (governorsClear && actionBlock !== null) {
      signalReason =
        signal === 'refi' || signal === 'cash-out'
          ? `${signal === 'refi' ? 'Refi' : 'Cash-out'} withheld — ${actionBlock}. Otherwise: ${signalReason}`
          : `${signalReason}; ${actionBlock}`;
      signal = 'hold';
    }

    // === Score sub-components (each [0, 1], null inputs use 0.5 neutral) ===
    const dscrComp =
      dscrHeadroom !== null
        ? clamp(dscrHeadroom / governors.dscrFloor, 0, 1)
        : 0.5;
    const ltvComp = ltvVerdict.scoreCredit;
    const maturityComp =
      minMonthsToMaturity !== null
        ? clamp(minMonthsToMaturity / DEBT_CONFIG.maturityNormMonths, 0, 1)
        : 0.5;
    const debtYieldComp =
      debtYield !== null
        ? clamp(debtYield / DEBT_CONFIG.debtYieldStrong, 0, 1)
        : 0.5;

    const rawScore =
      ((dscrComp + ltvComp + maturityComp + debtYieldComp) / 4) * 100;
    const score = clamp(Math.round(rawScore), 0, 100);
    // R3: dscrComp/ltvComp default to a "neutral" 0.5 when dscr/ltv is unknown (lines above), so
    // a property whose DSCR or LTV governor was never actually verified can still land a high
    // rawScore purely from the other components' neutral fill — reading as 'strong'/'adequate'
    // when `signal` itself is 'hold' precisely because a governor input is unverified. Cap the
    // band (never raise it) so 'strong'/'adequate' require governorsClear; a band that already
    // computed 'watch'/'critical' on its own merits is left alone.
    const rawBand = toBand(score);
    const scoreBand =
      governorsClear || (rawBand !== 'strong' && rawBand !== 'adequate')
        ? rawBand
        : 'watch';

    // C-2: post-refi annualized cash savings as % of equity. Undrivable (any input
    // missing, a leveraged-to-zero/negative-equity property, or >1 active loan) → null,
    // never a guess. value is derived from totalBalance / ltv — but D1's `ltv` is the
    // HIGHEST-BALANCE loan's own LTV (a governor-check figure), not a blended combined-loan
    // LTV. Applying it to totalBalance across multiple loans manufactures a value/equity
    // figure with no real basis (refute-verified defect), so this is restricted to
    // single-loan properties, where the single loan's balance/ltv/rate are mutually
    // consistent by construction.
    // R2: also gated on governorsClear — as ltv approaches 1.0, `value - totalBalance` (equity)
    // approaches zero and the ratio diverges into a triple-digit, no-real-basis "savings" figure;
    // that only happens above the 65% per-property ceiling (equity is still over half the balance
    // there), so requiring governorsClear both bounds the ratio to a sane range AND stops a
    // governor-blocked property from surfacing a headline savings number alongside the block signal.
    // The aggregate gate withholds the number for the same reason.
    let refiCashSavingsPct: number | null = null;
    if (loans.length === 1 && governorsClear && actionBlock === null) {
      const currentAnnualInterest = avgLoanRate !== null ? avgLoanRate * totalBalance : null;
      const refiAnnualInterest = marketRate !== null ? marketRate * totalBalance : null;
      // The balance and the LTV must be the same loan's. Where another source reports a materially
      // different LTV or debt for the property, there is no one equity figure to divide by.
      const ownLtv = loans[0]!.ltv;
      const agrees = ownLtv !== null && ownLtv > 0 && propertyLtv !== null &&
        Math.abs(propertyLtv - ownLtv) <= SOURCE_TOLERANCE * ownLtv &&
        Math.abs(ltvVerdict.debt - totalBalance) <= SOURCE_TOLERANCE * totalBalance;
      const value = agrees ? totalBalance / ownLtv : null;
      const equity = value !== null ? value - totalBalance : null;
      if (
        currentAnnualInterest !== null &&
        refiAnnualInterest !== null &&
        equity !== null &&
        equity > 0
      ) {
        refiCashSavingsPct = (currentAnnualInterest - refiAnnualInterest) / equity;
      }
    }

    scores.push({
      propertyId,
      propertyName,
      noiBasis: 'spine-b/warehouse-ledger',
      dscr,
      dscrHeadroom,
      ltv: propertyLtv,
      ltvHeadroom,
      ltvStanding: ltvVerdict.standing,
      debtYield,
      signal,
      signalReason,
      score,
      scoreBand,
      capitalConfigVersion: governors.version,
      refiCashSavingsPct,
      bookTrust: 'trusted', // overwritten by applyBookTrust below when the book is distrusted
    });
  }

  // Round 19 (H1): every score leaves through this one transform, so no branch above can emit a
  // governor verdict the warehouse itself distrusts.
  return { scores: applyBookTrust(scores, bookTrust), bookTrust, ltv };
}

/**
 * Thin wrapper over scoreDebtPositionsWithTrust for callers (and the existing unit-test suite)
 * that only need the scores, not the book trust. See that function's docblock — production
 * callers that ALSO need trust for their own envelope/verdict must call
 * scoreDebtPositionsWithTrust directly and consume its returned bookTrust, never re-derive it.
 */
export function scoreDebtPositions(
  db: WarehouseDb,
  metrics: PeriodMetrics[],
  marketRateFiveYearTreasury: number | null,
  referenceDateIso: string = referenceDate(),
  snapshot: PortfolioSnapshot | null = null,
): DebtScore[] {
  return scoreDebtPositionsWithTrust(db, metrics, marketRateFiveYearTreasury, referenceDateIso, snapshot)
    .scores;
}

/**
 * Score band FLOOR for a 'degraded' property — applied as a cap, never as a raise.
 *
 * Round 19b (adversarial refute, MEDIUM — reproduced): round 19a assigned this band
 * UNCONDITIONALLY, so a property scoring 12 / band 'critical' (a real DSCR 1.10 + LTV 0.55 double
 * breach) was UPGRADED to 'watch' the moment the book degraded. That is the opposite of
 * withholding: `ScorecardView` computes its red "N critical" badge as
 * `scores.filter(s => s.scoreBand === 'critical').length`, so the badge for a known-breaching
 * property disappeared exactly when the system went blind. It also contradicted this module's own
 * precedent ~120 lines above, which caps the band and never raises it.
 */
const DEGRADED_SCORE_BAND: DebtScoreBand = 'watch';

/**
 * Score ceiling under a 'degraded' book. The underlying number is meaningless once rows are
 * missing, but `score` is a required 0-100 field that feeds ranking, so it is CAPPED rather than
 * invented: a distrusted property can never outrank a verified one, and the companion
 * bookTrust/scoreBand/signalReason fields carry the real "we do not know" signal.
 */
const DEGRADED_SCORE_CAP = 50;

/**
 * Apply the book's derived trust level to a set of freshly computed DebtScores.
 *
 * Precedence mirrors computePortfolioAggregateLtv's, per-property (round 10's ratified split):
 *
 *   'trusted' / 'unknown' — no withholding. 'unknown' is reachable here only in principle (a
 *                book-wide zero-active-row state means no property would have a score to begin
 *                with), kept as a no-op rather than a throw so the function stays total over the
 *                DebtBookTrust type.
 *
 *   'refused'  — the write was DECLINED, so zero rows changed and these ARE the last trusted
 *                book. The measured numbers survive and a measured BREACH still fires — nulling
 *                it would silence a standing Hard-Invariant-4 alarm at exactly the moment the
 *                system is last-known-in-breach AND blind. Only the CLEARANCE-direction action
 *                signals ('refi', 'cash-out') are demoted to 'hold', because acting on a book the
 *                warehouse just declined to update is acting on knowingly stale data.
 *
 *   'degraded' — some portion of the book cannot be reasoned about, either because rows were
 *                LOST (a marker stands) or because an active loan sits UNATTRIBUTED (round 19e:
 *                readDebtBookTrust also returns 'degraded' for property_id IS NULL rows, with no
 *                marker required — the same withholding applies regardless of which condition
 *                triggered it, because both leave the same book incomplete in the same way). The
 *                survivors are an incomplete remnant and every governor-derived figure computed
 *                from them is fabricated in either direction, so dscr / ltv / their headrooms /
 *                debtYield / refiCashSavingsPct are all withheld and the signal collapses to
 *                'hold'. Reproduced (marker case): a property whose true DSCR is 0.71x (a real
 *                governor-block) reported "Governors clear; DSCR 1.67x" once one of its two loans
 *                was destroyed. Reproduced (round 19f, unattributed case): a property with an
 *                unattributed sibling loan reported DSCR 2.00x and action 'refinance' while its
 *                own response envelope said bookTrust:'degraded'.
 *
 * One exception (2026-12-13): an LTV verdict already above the 65% ceiling keeps its 'governor-block'.
 *
 * Otherwise deliberately NOT 'no-debt' and NOT 'governor-block' under 'degraded': 'no-debt' reads as a
 * verified unlevered property (capital allocation treats it as free to lever), and
 * 'governor-block' asserts a breach this data cannot support either. 'hold' is the only existing
 * signal that asserts nothing.
 */
export function applyBookTrust(scores: DebtScore[], trust: DebtBookTrust): DebtScore[] {
  if (trust === 'trusted' || trust === 'unknown') return scores;

  return scores.map((s) => {
    if (trust === 'refused') {
      const demoted = s.signal === 'refi' || s.signal === 'cash-out';
      // Round 19b (adversarial refute, MEDIUM — reproduced): the staleness note was attached to
      // the DEMOTION, not to the trust state. A property already sitting at 'hold' (e.g. governors
      // clear but ltvHeadroom too thin for the cash-out gate) therefore kept asserting
      // "Governors clear; DSCR 1.60x, LTV 35.0%" verbatim and unannotated, off a book the
      // warehouse had just declined to update. signalReason is the human-facing scorecard string
      // and is persisted into debt_scores.signal_reason, so the unannotated claim outlives the
      // incident. Annotate on TRUST, not on demotion.
      const staleNote =
        'the last debt snapshot write was REFUSED, so this book may be stale (figures are the last trusted book)';
      return {
        ...s,
        signal: demoted ? ('hold' as DebtSignal) : s.signal,
        signalReason: `${s.signalReason ?? ''} — ${demoted ? 'action withheld: ' : ''}${staleNote}`.trim(),
        bookTrust: trust,
      };
    }
    // An LTV already above 65% stands: it is a lower bound that no missing loan can undo, and the alerts
    // and /maturity report it from the same verdict. Everything else is withheld.
    const breach = s.ltvStanding === 'breach';
    return {
      ...s,
      dscr: null,
      dscrHeadroom: null,
      ...(breach ? {} : { ltv: null, ltvHeadroom: null, ltvStanding: 'unknown' as const }),
      debtYield: null,
      refiCashSavingsPct: null,
      signal: breach ? ('governor-block' as DebtSignal) : ('hold' as DebtSignal),
      // Round 19f: this text used to name only the marker-loss cause ("see the debt-snapshot
      // refusal marker"), which is wrong for the round-19e unattributed-loan trigger — no marker
      // exists in that case, and a reader sent to look for one would find nothing standing.
      signalReason:
        (breach ? `LTV ${((s.ltv ?? 0) * 100).toFixed(1)}% above ceiling ${(PER_PROPERTY_LTV_CEILING * 100).toFixed(1)}%. ` : '') +
        'Book state not trusted: the debt book is incomplete — either the last snapshot write ' +
        'lost rows (see the debt-snapshot refusal marker), or an active loan could not be ' +
        'attributed to a property. Per-property DSCR/LTV computed from the surviving/incomplete ' +
        `rows would be fabricated in either direction, so no ${breach ? 'other ' : ''}governor verdict is reported.`,
      score: Math.min(s.score, DEGRADED_SCORE_CAP),
      // Cap, never raise (round 19b). 'critical' is a worse band than DEGRADED_SCORE_BAND, so a
      // property already known to be critical keeps that band — withholding a verdict must never
      // improve a property's standing.
      scoreBand: s.scoreBand === 'critical' ? 'critical' : DEGRADED_SCORE_BAND,
      bookTrust: trust,
    };
  });
}

/**
 * Score a property with no active debt — exported for callers that know a property
 * has no loans and want a consistent no-debt DebtScore without a DB query.
 */
export function noDebtScore(
  propertyId: string,
  propertyName: string,
  capitalConfigVersion: number,
  /**
   * Round 19b: REQUIRED, not defaulted. This helper previously hardcoded `bookTrust: 'trusted'`
   * behind a prose warning — the last remaining way to mint a trusted DebtScore without
   * consulting the marker, in a module whose whole H1 rationale is "a consumer cannot forget,
   * because it never has to remember." A prose comment is exactly what failed for five rounds.
   * The parameter has no default so the compiler forces every future call site to answer.
   */
  bookTrust: DebtBookTrust,
): DebtScore {
  return {
    propertyId,
    propertyName,
    noiBasis: 'spine-b/warehouse-ledger',
    dscr: null,
    dscrHeadroom: null,
    ltv: null,
    ltvHeadroom: null,
    ltvStanding: 'unknown',
    debtYield: null,
    signal: 'no-debt',
    signalReason: 'No active debt positions',
    score: 100,
    scoreBand: 'strong',
    capitalConfigVersion,
    refiCashSavingsPct: null,
    // Callers deriving "no debt" from an ABSENCE in scoreDebtPositions' output must pass the
    // book's real trust level here — under a degraded book an absent score means "its loans were
    // destroyed", not "unlevered". Only a caller with independent knowledge that the property has
    // no debt may pass 'trusted'.
    bookTrust,
  };
}
