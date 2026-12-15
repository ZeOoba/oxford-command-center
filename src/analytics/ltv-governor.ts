// src/analytics/ltv-governor.ts
//
// The ONE place loan-to-value is judged against a governor. /scores, /maturity, /refi-windows, capital
// allocation, the debt_scores CLI, the alerts and the loan drawer read
// ltvVerdicts(); none of them combines loans, sheets and values itself.
//
// Rulings (Gabriel): a property is blocked above the 65% PER-PROPERTY ceiling, not the 40% aggregate, and
// a refi or cash-out also needs the PORTFOLIO at or below 40% (2026-11-13); the 40% is third-party debt
// over the value of the whole portfolio, the Overview's basis (2026-12-13). Both ceilings are inclusive.
// 'unknown' is neither a breach nor a clearance: it raises no alarm and lets no action through.
//
// Three sources describe the same debt and can disagree: the Loan Index (snapshot.loans), the Property
// NOI row, and the warehouse loan book (snapshot.debtBook, a LoanReading the server attaches). Nothing
// here guesses which source is right:
//   breach  = one cell or one sheet row shows it: a loan's own LTV, the row's LTV, or the sheet's own debt
//             over value (for the portfolio, the sheet's total debt over total value, the Overview's basis);
//   clear   = every source is inside the ceiling, even taking the highest debt any of them shows;
//   unknown = anything between. Debt only a loan source shows can withhold an action, never raise an alarm.
// A Loan Index row marked paid off or refinanced is not debt, and
// workbook property ids are translated to warehouse ids before the sources are joined.
import { GOVERNOR_FALLBACK, type PortfolioSnapshot } from '../contracts/index';
import { RATIFIED_GOVERNORS } from '../contracts/governor-constants';
import { slug } from '../contracts/common';
import type { Loan } from '../contracts/loan';
import type { LoanReading, LoanSourceState, LtvStanding } from '../contracts/ltv';
import type { Property } from '../contracts/property';
import { isImplausibleLoanBalance, MIN_PLAUSIBLE_LOAN_BALANCE } from '../contracts/loan-plausibility';
import { investmentLoanBalance, isAffiliateBorrowerLoan, isAffiliateDebtPosition, isAffiliateNoteProperty, loanBalanceIssue, UNREADABLE_BALANCE_ISSUE } from './debt-basis';
import { hasBlankGovernorInput, loanBalanceGapText, ltvIncompleteRows } from './governor-inputs';
import { isRetiredLoan } from './loan-status';
import { canonicalPropertyId } from './property-aliases';
import { isInvestmentProperty } from './property-basis';

export type { LoanReading, LtvStanding } from '../contracts/ltv';

const CEILING = RATIFIED_GOVERNORS.perPropertyLtvCeiling;

/** An ltv this close to its own loan's rate was read from the rate cell (workbook column drift). */
export const RATE_LTV_COLLISION_EPSILON = 1e-9;

/** Float noise allowed where a ratio is SUMMED (the aggregate, and a property's debt over value), so adding
 *  the same rows in another order cannot flip one at exactly its ceiling. A stored LTV cell is tested strictly. */
export const GOVERNOR_LTV_EPSILON = 1e-9;

function standingOf(ltv: number | null, ceiling: number): LtvStanding {
  // 0 or negative is an unfilled or mis-signed cell, never evidence of no leverage.
  if (ltv === null || !Number.isFinite(ltv) || ltv <= 0) return 'unknown';
  return ltv > ceiling ? 'breach' : 'clear';
}

const known = (x: number | null | undefined): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0;
const highest = (...xs: (number | null | undefined)[]): number | null => {
  const k = xs.filter(known);
  return k.length > 0 ? Math.max(...k) : null;
};

/** debt / value, or null without both; a sum within float noise of 65% reads as exactly 65%. */
function debtToValue(debt: number, value: number | null): number | null {
  if (!known(value) || !known(debt)) return null;
  const ratio = debt / value;
  return Math.abs(ratio - CEILING) <= GOVERNOR_LTV_EPSILON ? CEILING : ratio;
}

// ── One source's loans ───────────────────────────────────────────────────────

/** A loan as either source records it. */
export interface LoanFact {
  readonly id: string;
  readonly name: string;
  readonly propertyId: string | null;
  readonly affiliate: boolean;
  readonly balance: number;
  /** The balance cell could not be parsed, so a stored 0 is not a paid-off loan. */
  readonly unreadable: boolean;
  readonly ltv: number | null;
  readonly rate: number | null;
  readonly monthlyPmt: number | null;
}

const isPaidOff = (l: LoanFact): boolean => l.balance === 0 && !l.unreadable && !l.monthlyPmt && !known(l.ltv);
const isImplausible = (l: LoanFact): boolean => isImplausibleLoanBalance(l.balance, l.monthlyPmt);
const isUnproven = (l: LoanFact): boolean => !(l.balance > 0) || l.unreadable || isImplausible(l);
/** Two zeros are unfilled cells, not a drifted column. */
const isCollided = (l: LoanFact): boolean => known(l.ltv) && l.rate !== null && Math.abs(l.ltv - l.rate) < RATE_LTV_COLLISION_EPSILON;
/** Rows sharing an id may be one loan typed twice, so they count once, at the larger balance: too little
 *  to raise an alarm on. readLoans reports them as a gap, so nothing clears on the smaller figure either. */
const sum = (ls: readonly LoanFact[]): number => {
  const byId = new Map<string, number>();
  for (const l of ls) byId.set(l.id, Math.max(byId.get(l.id) ?? 0, l.balance, 0));
  return [...byId.values()].sort((a, b) => a - b).reduce((acc, b) => acc + b, 0);
};
const cents = (x: number): number => Math.round(x * 100);
const names = (xs: readonly { readonly name: string }[]): string => [...new Set(xs.map((x) => x.name))].sort().join(', ');

function readProperty(loans: readonly LoanFact[]): LoanReading['properties'][string] {
  const live = loans.filter((l) => !l.affiliate && !isPaidOff(l));
  const readable = live.filter((l) => known(l.ltv) && !isCollided(l));
  const ltv = highest(...readable.map((l) => l.ltv));
  const debt = sum(live);
  // Convention D1: the reported LTV is the largest loan's, the higher LTV on a tie.
  const largest = [...readable].sort((a, b) => b.balance - a.balance || b.ltv! - a.ltv!)[0];
  const state = ((): LoanSourceState => {
    // A measured breach stands whatever else is unknown: a bad cell withholds a clearance, never an alarm.
    if (standingOf(ltv, CEILING) === 'breach') {
      return readable.some((l) => l.ltv === ltv && !isUnproven(l)) ? 'breach' : 'breach-unproven';
    }
    // Any row, affiliate included: one drifted cell is evidence against the whole LTV column.
    if (loans.some(isCollided)) return 'collision';
    if (live.length === 0) return loans.some((l) => l.affiliate) ? 'affiliate-only' : 'none';
    if (live.some((l) => isUnproven(l) && isImplausible(l))) return 'implausible';
    if (live.some(isUnproven)) return 'unproven';
    if (live.length === 1 && largest === undefined) return 'no-ltv';
    // Loans with no LTV that together outweigh the largest one with an LTV leave nothing to report.
    if (largest === undefined || cents(sum(live.filter((l) => !readable.includes(l)))) >= cents(largest.balance)) return 'partial';
    // No single loan's LTV is the property's: 45% + 45% is not a 45% property.
    return live.length > 1 ? 'stacked' : 'clear';
  })();
  return { debt, ltv, largestLtv: largest?.ltv ?? null, loanIds: live.map((l) => l.id).sort(), state };
}

/** One entry per loan id, the highest LTV, in an order no row order can change. */
function worstPerLoan<T extends { readonly id: string; readonly name: string; readonly ltv: number }>(ls: readonly T[]): T[] {
  const ordered = [...ls].sort((a, b) => a.id.localeCompare(b.id) || b.ltv - a.ltv || a.name.localeCompare(b.name));
  return ordered.filter((l, i) => ordered[i - 1]?.id !== l.id);
}

/** Summarize one source's loans per property, with whatever makes its total debt unknown. `rowsMissing`:
 *  the source is known to have lost or never placed some of its loans. */
export function readLoans(source: string, loans: readonly LoanFact[], extraGap: string | null = null, rowsMissing = false): LoanReading {
  const byProperty = new Map<string, LoanFact[]>();
  for (const l of loans) if (l.propertyId !== null) byProperty.set(l.propertyId, [...(byProperty.get(l.propertyId) ?? []), l]);
  const live = loans.filter((l) => !l.affiliate && !isPaidOff(l));
  const unproven = live.filter(isUnproven);
  const unplaced = live.filter((l) => l.propertyId === null);
  const collided = loans.filter(isCollided);
  const repeated = live.filter((l) => live.some((o) => o !== l && o.id === l.id));
  return {
    incomplete: rowsMissing || unplaced.length > 0,
    unplacedBreaches: worstPerLoan(unplaced.filter(breachesAlone).map((l) => ({ id: l.id, name: l.name, ltv: l.ltv! }))),
    gaps: [
      ...(extraGap === null ? [] : [extraGap]),
      ...(unproven.length > 0 ? [`blank or implausible balance in the ${source} on ${names(unproven)}`] : []),
      ...(unplaced.length > 0 ? [`no single property matches the ${source} collateral of ${names(unplaced)}`] : []),
      ...(repeated.length > 0 ? [`more than one ${source} row for ${names(repeated)}`] : []),
      ...(collided.length > 0 ? [`an LTV in the ${source} equals its own loan's rate on ${names(collided)}`] : []),
    ],
    properties: Object.fromEntries([...byProperty].sort(([a], [b]) => (a < b ? -1 : 1)).map(([id, ls]) => [id, readProperty(ls)])),
  };
}

/** Above a ceiling by more than float noise, for an LTV that may be a sum. */
export const aboveCeiling = (ltv: number, ceiling: number): boolean => ltv > ceiling + GOVERNOR_LTV_EPSILON;

/** For a loan no property can be attached to: it still breaches on its own LTV. */
export const breachesAlone = (l: LoanFact): boolean => standingOf(readProperty([l]).ltv, CEILING) === 'breach';

const nameKey = (name: string): string => name.trim().replace(/\s+/g, ' ').toLowerCase();

/** The one property row a hand-typed collateral cell names: case and spacing ignored, then the slug of
 *  the NAME (ids carry a worksheet-order suffix when two names slug alike). Null when blank, unmatched
 *  or matching two rows. */
export function collateralRow(collateral: string | null | undefined, properties: readonly Property[]): Property | null {
  if (!collateral?.trim()) return null;
  const named = properties.filter((p) => nameKey(p.name) === nameKey(collateral));
  const key = (name: string): string => canonicalPropertyId(slug(name));
  const matches = named.length > 0 ? named : properties.filter((p) => key(p.name) === key(collateral));
  return matches.length === 1 ? matches[0]! : null;
}

const collateralId = (l: Loan, properties: readonly Property[]): string | null => {
  const row = collateralRow(l.collateralProperty, properties);
  return row === null ? null : canonicalPropertyId(row.id);
};

const indexFact = (l: Loan, properties: readonly Property[]): LoanFact => ({
  id: l.id,
  name: l.name,
  propertyId: collateralId(l, properties),
  // The book's test too: it falls back to the loan's name when the lender is blank.
  affiliate: isAffiliateBorrowerLoan(l) || isAffiliateDebtPosition({ lender: l.lender, loan_name: l.name }),
  balance: l.absBalance,
  unreadable: l.flags?.some((f) => f.issue === UNREADABLE_BALANCE_ISSUE) === true,
  ltv: l.ltv,
  rate: l.rate,
  monthlyPmt: l.monthlyPmt,
});

// ── The verdicts ─────────────────────────────────────────────────────────────

/** Why a property LTV is what it is. The first seven unknowns come from a loan source. */
export type LtvReason =
  | Exclude<LoanSourceState, 'none'>
  | 'row-breach' | 'sources-differ' | 'loans-missing' | 'no-row' | 'row-unconfirmed' | 'no-debt' | 'retired';

export interface PropertyLtvVerdict {
  readonly standing: LtvStanding;
  /** The LTV to show: the breaching one, else the highest of each source's largest loan (convention D1) and
   *  the Property NOI row. Null when a cell behind it cannot be trusted; a floor where `standing` is unknown. */
  readonly ltv: number | null;
  readonly reason: LtvReason;
  /** Points left to 65%; negative on a breach, null when unknown. */
  readonly headroom: number | null;
  /** Third-party debt: the highest of the three sources, so it can exceed the debt a breach was measured on. */
  readonly debt: number;
  /** Score credit for LTV, 0 to 1: from the headroom when known; otherwise neutral, but never more than a
   *  single loan at the highest LTV on record would earn. */
  readonly scoreCredit: number;
  /** Why a refi or cash-out may not be offered (the property AND the portfolio tests), or null. */
  readonly actionBlock: string | null;
}

export interface PortfolioLtvVerdict {
  readonly standing: LtvStanding;
  /** Null when unknown. Beside a gap it is a floor: the known debt alone is already above the ceiling. */
  readonly ltv: number | null;
  /** Everything missing or disputed, or null. */
  readonly gap: string | null;
  /** The portfolio governor it was tested against. */
  readonly ceiling: number;
}

export interface LtvVerdicts {
  readonly portfolio: PortfolioLtvVerdict;
  readonly property: (id: string) => PropertyLtvVerdict;
  /** A Loan Index loan's property verdict; unknown when the loan is on no single property or is an affiliate's. */
  readonly loan: (l: Loan) => PropertyLtvVerdict;
  /** Breaches with no Property NOI row to show them on: a property missing from the sheet, or a loan tied
   *  to no property. */
  readonly unlistedBreaches: readonly { readonly kind: 'property' | 'loan'; readonly id: string; readonly name: string; readonly ltv: number }[];
}

const UNKNOWN_TEXT: Partial<Record<LtvReason, string>> = {
  'sources-differ': 'the property sheet, the Loan Index and the warehouse loan book do not place the same loans on it',
  'loans-missing': 'the warehouse loan book is incomplete or was not read, or a loan is tied to no property, so one could be missing from it',
  stacked: 'more than one third-party loan, so the combined LTV is unknown',
  collision: "an LTV cell equals its own loan's rate",
  implausible: 'an implausibly small loan balance',
  unproven: 'an unreadable or $0 loan balance',
  partial: 'a loan on it has no LTV',
  'no-ltv': 'its loan has no LTV',
  'affiliate-only': 'only Oxford-affiliate debt',
  'no-row': 'no single Property NOI row matches it',
  'row-unconfirmed': 'the Property NOI sheet does not confirm it',
};

const NOT_READ: LoanReading = { incomplete: true, unplacedBreaches: [], gaps: ['the warehouse loan book was not read'], properties: {} };
const NO_LOANS: LoanReading['properties'][string] = { debt: 0, ltv: null, largestLtv: null, loanIds: [], state: 'none' };
const REFUSING: readonly LoanSourceState[] = ['collision', 'implausible', 'unproven', 'partial', 'no-ltv', 'stacked'];

/** Unknowns whose LTV rests on a cell that cannot be trusted, so no figure is reported. */
const UNUSABLE: ReadonlySet<LtvReason> = new Set(['collision', 'implausible', 'unproven', 'partial', 'no-ltv', 'affiliate-only']);

const creditAt = (ltv: number): number => Math.max(0, Math.min(1, (CEILING - ltv) / CEILING));

/** Each source lists a loan the other lacks, so neither one's debt is the whole. */
const disagree = (a: readonly string[], b: readonly string[]): boolean => a.some((x) => !b.includes(x)) && b.some((x) => !a.includes(x));

/** Two sources' figures for the same debt may differ by this much (balances are typed at different dates). */
export const SOURCE_TOLERANCE = 0.05;

/** Loans the two sources place on different properties. Their balance is on one of the two, not both. */
function movedLoans(readings: readonly LoanReading[]): ReadonlySet<string> {
  const at = new Map<string, string>();
  const moved = new Set<string>();
  for (const r of readings) {
    for (const [id, p] of Object.entries(r.properties)) {
      for (const l of p.loanIds) {
        if (at.has(l) && at.get(l) !== id) moved.add(l);
        at.set(l, id);
      }
    }
  }
  return moved;
}

type Combined = Omit<PropertyLtvVerdict, 'actionBlock' | 'headroom'>;

/** `row` undefined: there is no snapshot, so no sheet to check (the portfolio is then unknown anyway). */
function combine(sources: readonly LoanReading['properties'][string][], row: Property | null | undefined, loansMissing: boolean, moved = false): Combined {
  const third = row ? !isAffiliateNoteProperty(row) : false;
  const sheetDebt = row && third ? investmentLoanBalance(row) : 0;
  const debt = Math.max(0, ...sources.map((s) => s.debt), sheetDebt);
  const rowLtv = row ? highest(third ? row.ltv : null, debtToValue(sheetDebt, row.oxfordValue)) : null;
  // The same test on the highest debt any source shows: it can withhold a clearance, not make a breach.
  const fullLtv = row && third ? debtToValue(debt, row.oxfordValue) : null;
  const loanLtv = highest(...sources.map((s) => s.ltv));
  const ltv = highest(loanLtv, rowLtv);
  const of = (standing: LtvStanding, reason: LtvReason): Combined => ({
    standing,
    reason,
    debt,
    ltv: standing === 'breach' ? ltv : UNUSABLE.has(reason) ? null : highest(...sources.map((s) => s.largestLtv), rowLtv),
    scoreCredit: ltv === null ? 0.5 : standing === 'unknown' ? Math.min(0.5, creditAt(ltv)) : creditAt(ltv),
  });

  if (standingOf(ltv, CEILING) === 'breach') {
    if (standingOf(loanLtv, CEILING) !== 'breach') return of('breach', 'row-breach');
    return of('breach', sources.some((s) => s.state === 'breach') ? 'breach' : 'breach-unproven');
  }
  const refusal = REFUSING.find((r) => sources.some((s) => s.state === r));
  if (refusal !== undefined) return of('unknown', refusal as LtvReason);
  if (moved || sources.some((a) => sources.some((b) => disagree(a.loanIds, b.loanIds)))) return of('unknown', 'sources-differ');
  if (!sources.some((s) => s.state === 'clear')) {
    if (sources.some((s) => s.state === 'affiliate-only')) return of('unknown', 'affiliate-only');
    if (debt === 0) return of('unknown', 'no-debt');
  }
  if (row === null) return of('unknown', 'no-row');
  if (row && (!third || hasBlankGovernorInput(row, 'loanBalance') || loanBalanceIssue(row) !== null || rowLtv === null)) {
    return of('unknown', 'row-unconfirmed');
  }
  if (row && (debt > sheetDebt * (1 + SOURCE_TOLERANCE) || standingOf(fullLtv, CEILING) === 'breach')) return of('unknown', 'sources-differ');
  if (loansMissing) return of('unknown', 'loans-missing');
  const clear = of(standingOf(ltv, CEILING), 'clear');
  return { ...clear, ltv: highest(clear.ltv, fullLtv), scoreCredit: creditAt(highest(ltv, fullLtv)!) };
}

function portfolioVerdict(s: PortfolioSnapshot | null, readings: readonly LoanReading[], debtOf: (p: Property) => number, isMoved: (p: Property) => boolean, ceiling: number, workbook: PortfolioSnapshot | null): PortfolioLtvVerdict {
  const gaps: string[] = [];
  // Every gap but a missing value can only add debt, so the sheet's readable debt over a known value is a floor.
  let bounded = false;
  const badBalance = new Set<string>();
  const unknown = (gap: string | null): PortfolioLtvVerdict => ({ standing: 'unknown', ltv: null, gap, ceiling });
  const held = s?.properties?.filter(isInvestmentProperty) ?? [];
  if (!s?.properties || !s.loans) gaps.push('no portfolio snapshot is loaded');
  else if (held.length === 0) gaps.push('the snapshot has no investment properties');
  else {
    if (s.meta?.fallback) gaps.push('the portfolio snapshot may be out of date');
    const unvalued = held.filter((p) => !known(p.oxfordValue));
    if (unvalued.length > 0) gaps.push(`blank or $0 value on ${names(unvalued)}`);
    const disputed = ltvIncompleteRows(held);
    if (disputed.length > 0) gaps.push(loanBalanceGapText(disputed));
    for (const r of disputed) badBalance.add(r.id);
    // A row with a mis-keyed balance may be keyed in thousands or millions throughout, its value included.
    // Tested on the workbook value: a scenario must not lift a mis-keyed value over the line.
    const typedValue = new Map((workbook ?? s).properties.map((p) => [p.id, p.oxfordValue]));
    const misKeyed = new Set(disputed.filter((r) => r.loanBalanceIssue !== undefined).map((r) => r.id));
    bounded = unvalued.length === 0 && held.every((p) => !misKeyed.has(p.id) || (typedValue.get(p.id) ?? 0) >= MIN_PLAUSIBLE_LOAN_BALANCE);
    const rowIds = s.properties.map((p) => canonicalPropertyId(p.id));
    const ids = new Set(rowIds);
    const doubled = s.properties.filter((_, i) => rowIds.indexOf(rowIds[i]!) !== rowIds.lastIndexOf(rowIds[i]!));
    if (doubled.length > 0) {
      gaps.push(`more than one Property NOI row for ${names(doubled)}`);
      bounded = false; // the same loan would count once per row
    }
    const absent = readings.flatMap((r) => Object.entries(r.properties)).filter(([id, p]) => p.debt > 0 && !ids.has(id)).map(([id]) => ({ name: id }));
    if (absent.length > 0) gaps.push(`no Property NOI row for ${names(absent)}`);
    const idsOn = (r: LoanReading, p: Property): readonly string[] => r.properties[canonicalPropertyId(p.id)]?.loanIds ?? [];
    // A loan one source puts on the residence is a disputed total too.
    const split = s.properties.filter((p) => isMoved(p) || (isInvestmentProperty(p) && readings.some((a) => readings.some((b) => disagree(idsOn(a, p), idsOn(b, p))))));
    if (split.length > 0) gaps.push(`the property sheet, the Loan Index and the warehouse loan book do not place the same loans on ${names(split)}`);
  }
  for (const r of readings) gaps.push(...r.gaps);
  if (!bounded) return unknown(gaps.join('; ') || null);
  const value = held.reduce((acc, p) => acc + p.oxfordValue, 0);
  const total = (debt: (p: Property) => number): number => held.map(debt).sort((a, b) => a - b).reduce((acc, d) => acc + d, 0) / value;
  const breaches = (ltv: number): boolean => standingOf(ltv, ceiling + GOVERNOR_LTV_EPSILON) === 'breach';
  const sheetDebt = (p: Property): number => (badBalance.has(p.id) ? 0 : investmentLoanBalance(p));
  const ltv = total(sheetDebt);
  if (!breaches(ltv) && breaches(total(debtOf))) {
    gaps.push(`the loan sources show more debt than the Property NOI sheet on ${names(held.filter((p) => debtOf(p) > sheetDebt(p)))}, enough to put the portfolio above its ceiling`);
  }
  const gap = gaps.length > 0 ? gaps.join('; ') : null;
  // A measured breach stands whatever else is unknown, as it does for a property.
  if (breaches(ltv)) return { standing: 'breach', ltv, gap, ceiling };
  if (gap !== null) return unknown(gap);
  // A complete sheet that owes nothing is under any ceiling; every zero here is a checked one.
  return { standing: 'clear', ltv, gap, ceiling };
}

/**
 * Every LTV standing for one snapshot. `debtBook` is the warehouse loan book: passed by a caller with the
 * database open, or attached to the payload by the server. A caller with neither has checked only one of
 * the two loan sources, so it still sees breaches but clears nothing. `ceiling` is the portfolio governor.
 * `workbook` is the unshocked snapshot when `s` carries a scenario.
 */
export function ltvVerdicts(
  s: PortfolioSnapshot | null | undefined,
  debtBook: LoanReading | null = s?.debtBook ?? null,
  ceiling: number = (s?.governors ?? GOVERNOR_FALLBACK).ltvCeiling,
  workbook: PortfolioSnapshot | null = null,
): LtvVerdicts {
  const snapshot = s?.properties && s.loans ? s : null;
  const properties = snapshot?.properties ?? [];
  const borrowed = (snapshot?.loans ?? []).filter((l) => l.direction === 'borrower' && !isRetiredLoan(l));
  const facts = borrowed.map((l) => indexFact(l, properties));
  const index = readLoans('Loan Index', facts);
  const readings = [index, debtBook ?? NOT_READ];
  const rowsById = new Map<string, Property[]>();
  for (const p of properties) rowsById.set(canonicalPropertyId(p.id), [...(rowsById.get(canonicalPropertyId(p.id)) ?? []), p]);
  const moved = movedLoans(readings);
  const isMoved = (id: string): boolean => readings.some((r) => r.properties[id]?.loanIds.some((l) => moved.has(l)) === true);
  const incomplete = readings.some((r) => r.incomplete);

  const combineId = (id: string): Combined => {
    const rows = rowsById.get(id) ?? [];
    // Two rows with one id describe neither, so the property has no single row. One that is above the
    // ceiling on its own cells is still a measured breach.
    const own = rows.length > 1 ? rows.map((p) => combine([NO_LOANS], p, false)).filter((c) => c.standing === 'breach').sort((a, b) => b.ltv! - a.ltv! || b.debt - a.debt)[0] : undefined;
    return own ?? combine(readings.map((r) => r.properties[id] ?? NO_LOANS), snapshot === null ? undefined : rows.length === 1 ? rows[0] : null, incomplete, isMoved(id));
  };
  const portfolio = portfolioVerdict(snapshot, readings, (p) => combineId(canonicalPropertyId(p.id)).debt, (p) => isMoved(canonicalPropertyId(p.id)), ceiling, workbook);
  const aggregateBlock =
    portfolio.standing === 'clear'
      ? null
      : portfolio.standing === 'breach'
        ? `portfolio aggregate LTV is above its ceiling (${portfolio.gap === null ? '' : 'at least '}${((portfolio.ltv ?? 0) * 100).toFixed(1)}% vs ${(ceiling * 100).toFixed(1)}%, third-party debt over total portfolio value)`
        : `portfolio aggregate LTV is unknown (${portfolio.gap})`;
  const finish = (c: Combined): PropertyLtvVerdict => ({
    ...c,
    headroom: c.standing === 'unknown' || c.ltv === null ? null : CEILING - c.ltv,
    actionBlock:
      c.standing === 'breach'
        ? 'property LTV is above the per-property ceiling'
        : c.reason === 'retired'
        ? 'this loan is marked paid off or refinanced'
        : c.standing === 'unknown'
          ? `property LTV is unknown${UNKNOWN_TEXT[c.reason] ? ` (${UNKNOWN_TEXT[c.reason]})` : ''}`
          : aggregateBlock,
  });
  const property = (id: string): PropertyLtvVerdict => finish(combineId(canonicalPropertyId(id)));
  const sourced = [...new Set(readings.flatMap((r) => Object.keys(r.properties)))].sort();
  // A breach on a loan one source cannot place already shows if the property it is on elsewhere breaches.
  const shown = (l: { readonly id: string; readonly ltv: number }): boolean =>
    sourced.some((id) => readings.some((r) => r.properties[id]?.loanIds.includes(l.id)) && property(id).standing === 'breach' && property(id).ltv! >= l.ltv);
  return {
    portfolio,
    property,
    unlistedBreaches: [
      ...sourced.filter((id) => !rowsById.has(id)).map((id) => ({ id, v: property(id) })).filter(({ v }) => v.standing === 'breach').map(({ id, v }) => ({ kind: 'property' as const, id, name: id, ltv: v.ltv! })),
      ...worstPerLoan(readings.flatMap((r) => r.unplacedBreaches).filter((l) => !shown(l))).map((l) => ({ kind: 'loan' as const, ...l })),
    ],
    loan: (l) => {
      const fact = indexFact(l, properties);
      if (l.direction === 'borrower' && isRetiredLoan(l)) return finish({ standing: 'unknown', ltv: null, reason: 'retired', debt: 0, scoreCredit: 0.5 });
      if (l.direction !== 'borrower' || fact.affiliate) return finish({ standing: 'unknown', ltv: null, reason: 'affiliate-only', debt: 0, scoreCredit: 0.5 });
      // On no single property the loan stands alone: it can still breach, never clear.
      return fact.propertyId !== null ? property(fact.propertyId) : finish(combine([readProperty([fact])], null, true));
    },
  };
}
