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
 *   - below MIN_PLAUSIBLE_BALANCE_IN_PAYMENTS times the loan's own monthly payment. This catches a
 *     balance understated about tenfold ($600,000 typed for $6.0M beside a $38,000 payment).
 * Zero and negative balances are NOT this rule's concern: #637's blank-cell rule and the H1
 * negative-balance guard own them.
 *
 * Consumers (all fail closed): parseLoans flags the cell (warn); computePortfolioAggregateLtv
 * leaves the loan uncovered (incomplete ⇒ never a clearance); scoreDebtPositionsWithTrust nulls the
 * property LTV unless a loan's own LTV, the tiny loan's included, is above the ceiling, which still
 * blocks (an unknown balance withholds a clearance, never an alarm). Not a governor constant: it never moves the LTV/DSCR thresholds, it only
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

/**
 * Smallest balance accepted, as a multiple of the loan's own monthly payment (24x, approved by
 * Gabriel 2026-12-12). A 25-year loan at 6% starts near 155 payments and an interest-only loan at
 * 6% is 200, so either understated tenfold lands at 15-20 and is caught. Fail-closed cost: a
 * fully amortizing loan is withheld for roughly its last two years, and while it is, the aggregate
 * cannot clear, and reports a breach only when no possible balance could undo it.
 *
 * Still passes (not caught by this rule):
 *   - a dropped LEADING digit that leaves a large number ($2.9M typed as $900,000 is 48 payments);
 *   - a tenfold understatement of a loan above 240 payments (interest-only below 5%);
 *   - a loan with no payment in the sheet, which gets only the dollar floor;
 *   - a payment typed as text such as `38k`, which num() reads as 38, or a payment cell holding a
 *     formula error, read as none. parseLoans flags both cells.
 */
export const MIN_PLAUSIBLE_BALANCE_IN_PAYMENTS = 24;

/** The rule in words, shared by the parser flag and the debt-scoring hold reasons. */
export const IMPLAUSIBLE_BALANCE_RULE_TEXT = `below $${MIN_PLAUSIBLE_LOAN_BALANCE.toLocaleString('en-US')} or below ${MIN_PLAUSIBLE_BALANCE_IN_PAYMENTS} times its own monthly payment`;

/** True when a POSITIVE balance is too small to be a real loan balance. 0 / negative ⇒ false. */
export function isImplausibleLoanBalance(balance: number, monthlyPmt: number | null): boolean {
  if (!(balance > 0)) return false;
  if (balance < MIN_PLAUSIBLE_LOAN_BALANCE) return true;
  // On the MAGNITUDE (refute re-review): balances reach the governors as absBalance, so a
  // sign-flipped payment cell must not switch the payment rule off.
  const pmt = monthlyPmt === null ? NaN : Math.abs(monthlyPmt);
  return pmt > 0 && balance < pmt * MIN_PLAUSIBLE_BALANCE_IN_PAYMENTS;
}
