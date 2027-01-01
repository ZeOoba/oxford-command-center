// server/workbook/sheets/loans.ts
//
// Master Workbook parser: the Loan Index sheet. Moved verbatim out of
// server/workbook/parse.ts (2026-11-24 split, no behaviour change); parse.ts re-exports its public names.
import type ExcelJS from 'exceljs';
import { skippedRowFlag } from '../../../src/analytics/skipped-rows';
import { slug, type Loan, type DataQualityFlag } from '../../../src/contracts/index';
import { UNREADABLE_BALANCE_ISSUE, UNREADABLE_PAYMENT_ISSUE } from '../../../src/analytics/debt-basis';
import { cv, isoOrNull, num, row, str } from './cells';
import { IMPLAUSIBLE_BALANCE_RULE_TEXT, isImplausibleLoanBalance } from '../../../src/contracts/loan-plausibility';
type Worksheet = ExcelJS.Worksheet;

/**
 * Rows Gabriel has retired in place rather than deleted, so the workbook keeps its own
 * audit trail — e.g. Loan Index r24, `⚠ DUPLICATE OF ROW 22 — DO NOT USE` (2026-08-05).
 *
 * These must not become Loan records: `debt_positions` is keyed `ON CONFLICT(id,
 * snapshot_date)`, so a tombstone would claim a warehouse key on every snapshot and
 * inflate the loan count. Matching is deliberately narrow — the bare word "duplicate" is
 * not a marker, only `DUPLICATE OF <something>` — so a real counterparty name can't be
 * swallowed. OI-093 residual.
 */
export function isTombstonedLoanRow(name: string): boolean {
  // `DUPLICATE OF` is ANCHORED to the start of the cell (after any ⚠ / whitespace / dash), because
  // the marker REPLACES the loan name rather than annotating it. Matching it anywhere, as this did
  // until 2026-08-11, swallowed any live row whose name merely carried the phrase -- e.g. "Fifth
  // Third (consolidated -- duplicate of prior facility retired)". That direction matters: a skipped
  // row's balance leaves aggregate debt, so portfolio LTV reads LOWER than reality and the
  // Hard-Invariant-4 40% ceiling is evaluated against an understated numerator -- the falsely
  // CLEARING direction. (2026-08-11 integrity sweep, L2.)
  //
  // `DO NOT USE` deliberately still matches anywhere, case-insensitively: the workbook uses it as a
  // trailing annotation too ("Old note -- DO NOT USE"), which the tests pin.
  // The marker must be the LEADING CLAUSE, optionally preceded by punctuation/emoji and one of the
  // retirement words a human actually types. Requiring literally no leading word (the first pass's
  // `^\W*`) traded the false positive for a SILENT false negative: "RETIRED — DUPLICATE OF row 9",
  // "(VOID) DUPLICATE OF #7" and "2019 DUPLICATE OF consolidated note" were all caught by the
  // original unanchored regex and all missed by the anchored one. A missed tombstone is ingested as a
  // live loan, so its stale balance double-counts the duplicated facility in aggregate debt and it
  // claims a debt_positions key -- and that direction emits NO flag at all, because the warn below
  // only fires on a match. Caught by the refute pass on this branch.
  const leadIn = String.raw`(?:\W|RETIRED|VOID|OLD|DEFUNCT|SUPERSEDED|CLOSED|\d+)*`;
  return (
    /DO\s+NOT\s+USE/i.test(name) ||
    new RegExp(String.raw`^${leadIn}\s*DUPLICATE\s+OF\s+\S`, 'i').test(name)
  );
}

/** Parse a text balance cell. Only ONE plain number is readable: optional sign, `$` or `USD`, digits
 *  either ungrouped or in proper comma thousands groups, optional decimals. Anything else is null,
 *  never a guess. Digits are never joined across a space: "1,000,000 900,000" is two numbers, and
 *  reading it as 1,000,000,900,000 cleared a book that truly breached. */
const TEXT_BALANCE_RE =
  /^(?:USD ?)?(?:([+-]) ?)?(?:\$ ?(?:([+-]) ?)?)?(\d{1,3}(?:,\d{3})+|\d+)(\.\d*)? ?(?:USD)?$/i;

export function textBalance(raw: string): number | null {
  // Whitespace runs are collapsed first so a huge run of spaces cannot make the match backtrack.
  const m = TEXT_BALANCE_RE.exec(raw.trim().replace(/\s+/g, ' '));
  if (m === null || (m[1] !== undefined && m[2] !== undefined)) return null;
  const n = Number(`${m[1] ?? m[2] ?? ''}${m[3]!.replace(/,/g, '')}${m[4] ?? ''}`);
  return Number.isFinite(n) ? n : null;
}

/** The error text (`#REF!`) of an error cell or of a formula whose result is an error, else null. */
function cellError(v: ExcelJS.CellValue): string | null {
  const holder = typeof v === 'object' && v !== null && 'result' in v ? v.result : v;
  return typeof holder === 'object' && holder !== null && 'error' in holder ? String(holder.error) : null;
}

// ── loans (Loan Index — section-aware) ────────────────────────────────────────
export function parseLoans(ws: Worksheet, flags: DataQualityFlag[]): Loan[] {
  const out: Loan[] = [];
  let section: Loan['direction'] | null = null;
  for (let r = 1; r <= ws.rowCount; r++) {
    const c1 = String(cv(ws.getRow(r).getCell(1).value) ?? '');
    const c2 = str(row(ws, r, 2));
    const banner = `${c1} ${c2 ?? ''}`.toUpperCase();
    if (/WE PAY|IS BORROWER/.test(banner)) { section = 'borrower'; continue; }
    if (/WE RECEIVE|IS LENDER/.test(banner)) { section = 'lender'; continue; }
    if (/INTERNAL LOAN JOURNAL/.test(banner)) { section = 'internal'; continue; }
    if (/PORTFOLIO SNAPSHOT|BALLOON ALERT|HOW TO USE/.test(banner)) { section = null; continue; }
    if (!section) continue;
    const idx = num(row(ws, r, 1));
    const rawName = c2;
    if (idx === null || !rawName) {
      const label = `${c1} ${rawName ?? ''}`.trim();
      const owes = [4, 6].some((c) => (num(row(ws, r, c)) ?? 0) !== 0);
      if (section === 'borrower' && owes && (label !== '' || str(row(ws, r, 3)) !== null) && !/total|average|weighted/i.test(label)) {
        flags.push(skippedRowFlag('loan', r, idx === null ? 'the loan has no number in the first column' : 'the loan has no name'));
      }
      continue;
    }
    const name = rawName.replace(/\s*→\s*$/, '').trim();
    if (isTombstonedLoanRow(name)) {
      // Skipped, but never silently — an invisible skip is indistinguishable from a
      // parser that stopped seeing the row at all.
      flags.push({
        entity: 'loans',
        field: 'name',
        issue: `Loan Index row ${r} is tombstoned in the workbook and was skipped, so it cannot claim a snapshot id or warehouse key`,
        rawValue: name,
        // 'warn', not 'info': skipping a row removes its balance from aggregate debt, which moves a
        // GOVERNOR input (portfolio LTV) in the falsely-clearing direction. An info flag no gate
        // reads is too quiet for that. (2026-08-11 integrity sweep, L2.)
        severity: 'warn',
      });
      continue;
    }
    const id = slug(`${section}-${name}`);
    // A text cell must be a plain number: num() runs parseFloat, so "$6.0M" read as 6 and "6,000k"
    // as 6000 -- a near-zero balance that counted as covered debt (refute follow-on to audit
    // HIGH #6). Anything else is unreadable (null, flagged). Unambiguous whole-dollar spellings
    // ("4,000,000 USD", "$4,000,000.") stay readable: rejecting them dropped real debt to $0.
    const rawBalance = cv(ws.getRow(r).getCell(4).value);
    const balanceCell = typeof rawBalance === 'string' ? textBalance(rawBalance) : num(rawBalance);
    const balance = balanceCell ?? 0;
    // Audit 2026-12-10 HIGH #6: a blank, text or error balance used to become a flagless $0, and
    // a $0 row is invisible in aggregate debt -- the falsely-CLEARING direction for the 40%
    // aggregate-LTV governor. The value stays 0 (debt_positions.current_balance is NOT NULL), but
    // the row is flagged, and computePortfolioAggregateLtv never counts a $0 balance beside a
    // positive LTV as covered. A typed 0 that the row's own LTV or payment contradicts is as
    // unknown as a blank (same rule as properties.ts loanUnknown, refute wf_fe0c7b48-326).
    const ltvCell = num(row(ws, r, 9));
    const pmtCell = num(row(ws, r, 6));
    // Borrower rows only: they alone reach debt_positions and the governor (lender-side and
    // internal rows are excluded by debt-snapshot, and the internal journal's columns differ).
    if (section === 'borrower') {
      const contradicted = balanceCell === 0 && ((ltvCell ?? 0) > 0 || (pmtCell ?? 0) !== 0);
      // HIGH #6 residual: a tiny POSITIVE balance (`6` meaning $6M, `0.01`, a balance keyed in
      // thousands, or one below 24x its own monthly payment) is as unknown as a blank. The value is
      // kept as typed; both governor paths apply the same isImplausibleLoanBalance rule.
      // Tested on the MAGNITUDE: debt-snapshot stores absBalance, so a `-6` cell reaches the
      // governors as 6 and is withheld there -- the flag must point at that same cell (refute C3).
      const implausible = balanceCell !== null && isImplausibleLoanBalance(Math.abs(balanceCell), pmtCell);
      if (balanceCell === null || contradicted || implausible) {
        flags.push({
          entity: 'loans',
          field: 'currentBalance',
          issue:
            balanceCell === null
              ? `Loan Index row ${r} (${name}) has no readable balance (blank, text or error cell, or a formula that returned 0 or was never calculated); it is held at $0 and, for third-party debt, excluded from aggregate-LTV coverage`
              : implausible
                ? `Loan Index row ${r} (${name}) shows an implausibly small balance (${IMPLAUSIBLE_BALANCE_RULE_TEXT}); for third-party debt it is treated as unknown and excluded from aggregate-LTV coverage -- confirm the balance and payment cells`
                : `Loan Index row ${r} (${name}) shows a $0 balance beside a positive LTV or a payment; for third-party debt the balance is treated as unknown and excluded from aggregate-LTV coverage`,
          rawValue:
            typeof rawBalance === 'object' && rawBalance !== null && 'error' in rawBalance
              ? String((rawBalance as { error: unknown }).error)
              : String(rawBalance ?? ''),
          severity: 'warn',
        });
      }
    }
    // An LTV of 0 beside a real balance is a mis-keyed cell: both governor paths treat it as unknown.
    if (section === 'borrower' && balance !== 0 && ltvCell !== null && ltvCell <= 0) {
      flags.push({
        entity: 'loans',
        field: 'ltv',
        issue: `Loan Index row ${r} (${name}) shows an LTV of 0 or less beside a loan balance; for third-party debt the LTV is treated as unknown`,
        rawValue: String(cv(ws.getRow(r).getCell(9).value) ?? ''),
        severity: 'warn',
      });
    }
    // The payment cell now decides whether a balance is believed, and num() runs parseFloat: `38k`
    // reads as 38, which switches the payment rule off. Flag only; the value is left as num() reads
    // it because it also feeds DSCR. Text without a digit (`n/a`, a dash) is a plain "no payment".
    const rawPmt = cv(ws.getRow(r).getCell(6).value);
    const pmtError = cellError(ws.getRow(r).getCell(6).value);
    const pmtMisread = typeof rawPmt === 'string' && /\d/.test(rawPmt) && (pmtCell === null || textBalance(rawPmt) !== pmtCell);
    const pmtProblem =
      pmtError !== null
        ? 'a formula error in its monthly payment (read as no payment), so DSCR and the balance check against the payment cannot be relied on'
        : pmtMisread
          ? `a monthly payment typed as text that is not a plain number (read as ${pmtCell ?? 'no payment'}), so DSCR and the balance check against the payment cannot be relied on`
          : pmtCell !== null && pmtCell < 0
            ? 'a negative monthly payment (counted at its full size in debt service)'
            : null;
    if (section === 'borrower' && pmtProblem !== null) {
      flags.push({
        entity: 'loans',
        field: 'monthlyPmt',
        issue: `Loan Index row ${r} (${name}) has ${pmtProblem} -- retype it as a positive whole-dollar number`,
        rawValue: pmtError ?? String(rawPmt ?? ''),
        severity: 'warn',
      });
    }
    const maturityStr = section === 'internal' ? null : str(row(ws, r, 7));
    const isDemand = (maturityStr ?? '').toLowerCase() === 'demand' || section === 'internal';
    const status = section === 'internal' ? str(row(ws, r, 8)) : str(row(ws, r, 10));
    out.push({
      id,
      name,
      counterparty: str(row(ws, r, 3)),
      direction: section,
      originalPrincipal: null,
      currentBalance: balance,
      absBalance: Math.abs(balance),
      rate: num(row(ws, r, 5)),
      monthlyPmt: num(row(ws, r, 6)),
      annualInterest: null,
      annualPrincipal: null,
      loanType: status,
      status,
      isDemand,
      maturity: isDemand ? null : isoOrNull(row(ws, r, 7), flags, id, 'maturity'),
      monthsToMaturity: section === 'internal' ? null : num(row(ws, r, 8)),
      ltv: num(row(ws, r, 9)),
      lender: section === 'borrower' ? str(row(ws, r, 3)) : null,
      balloon: /balloon/i.test(`${name} ${status ?? ''}`),
      flags:
        section === 'borrower'
          ? [
              ...(balanceCell === null ? [{ entity: 'loans', field: 'currentBalance', issue: UNREADABLE_BALANCE_ISSUE, severity: 'warn' as const }] : []),
              // A negative payment is usable at its full size, so only the other problems mark the loan.
              ...(pmtError !== null || pmtMisread ? [{ entity: 'loans', field: 'monthlyPmt', issue: UNREADABLE_PAYMENT_ISSUE, severity: 'warn' as const }] : []),
            ]
          : [],
      // Col 11 = Property display name (Gabriel adds this column); borrower only.
      // null for lender/internal rows — never misattributed.
      collateralProperty: section === 'borrower' ? (str(row(ws, r, 11)) ?? null) : null,
    });
  }
  return out;
}
