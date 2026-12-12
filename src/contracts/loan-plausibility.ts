/**
 * Loan-balance plausibility (residual of audit 2026-12-10 HIGH #6, after #637).
 *
 * #637 made a blank / text / error / contradicted-$0 Loan Index balance unknown. A balance typed
 * as a tiny POSITIVE number beside a real LTV was still read as real debt: `6` meaning $6M,
 * `0.01`, or `6000` keyed in thousands. Its implied value (balance / ltv) is near zero, so as
 * covered debt it adds almost nothing to the aggregate-LTV sums (the aggregate is then computed
 * over the other loans and can clear the 40% ceiling), and in debt-scoring it loses the
 * largest-balance pick, so the property LTV comes from a smaller loan.
 *
 * Rule: a positive balance is IMPLAUSIBLE (treated as unknown) when it is
 *   - below MIN_PLAUSIBLE_LOAN_BALANCE, or
 *   - below the loan's own monthly payment (a balance smaller than one installment is a mis-keyed
 *     cell, or a loan in its final month, whose LTV is immaterial either way).
 * Zero and negative balances are NOT this rule's concern: #637's blank-cell rule and the H1
 * negative-balance guard own them.
 *
 * Consumers (all fail closed): parseLoans flags the cell (warn); computePortfolioAggregateLtv
 * leaves the loan uncovered (incomplete ⇒ no verdict); scoreDebtPositionsWithTrust nulls the
 * property LTV unless the pick already breaches the ceiling (one-directional, as for the
 * rate-collision rule). Not a governor constant: it never moves the LTV/DSCR thresholds, it only
 * decides whether a balance is trustworthy enough to be measured against them.
 */

/**
 * Smallest balance accepted as a real third-party loan. ORA's buy-box is sub-$15M per deal, so a
 * whole-dollar balance keyed in thousands is below this for every plausible loan, and a genuine
 * third-party mortgage on an owned property below it is near payoff, where withholding the
 * verdict until the cell is confirmed costs nothing material. Fail-closed cost: a real
 * sub-$50K third-party loan withholds the aggregate verdict and its property's LTV clearance.
 */
export const MIN_PLAUSIBLE_LOAN_BALANCE = 50_000;

/** True when a POSITIVE balance is too small to be a real loan balance. 0 / negative ⇒ false. */
export function isImplausibleLoanBalance(balance: number, monthlyPmt: number | null): boolean {
  if (!(balance > 0)) return false;
  if (balance < MIN_PLAUSIBLE_LOAN_BALANCE) return true;
  // On the MAGNITUDE (refute re-review): balances reach the governors as absBalance, so a
  // sign-flipped payment cell must not switch the payment rule off.
  const pmt = monthlyPmt === null ? NaN : Math.abs(monthlyPmt);
  return pmt > 0 && balance < pmt;
}
