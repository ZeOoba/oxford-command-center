// Can Oxford close everything in its pipeline, all cash? The policy ratified 2026-09-18
// (docs/superpowers/plans/2026-09-18-capital-deployable-capacity.md):
//
//   deployable = cash at Oxford's share − property reserves − committed deals − the firm cash floor
//
// Everything comes from the workbook snapshot, at Oxford's share. Tax bills are the one warehouse input: the
// caller passes them. What the data cannot answer is reported in `gaps`, never filled in silently, and where a
// reading is uncertain the engine takes the one that leaves less to deploy.
import type { CashEntity, Deal, Loan, PortfolioSnapshot, Property } from '../contracts/index';
import type { TaxAnalysisReport } from '../contracts/tax';
import { LIQUIDITY_POLICY } from '../contracts/liquidity-policy';
import { RATIFIED_GOVERNORS } from '../contracts/governor-constants';
import { UNREADABLE_BALANCE_ISSUE, UNREADABLE_PAYMENT_ISSUE, investmentLoanBalance, isBalanceUnreadable, isAffiliateBorrowerLoan, isAffiliateDebtPosition, namesAffiliateLender } from './debt-basis';
import { dealListIncomplete } from './deal-list';
import { FIRM_CASH_ENTITY } from './governor-headroom';
import { hasBlankGovernorInput } from './governor-inputs';
import { contractAnnualRent } from './lease-rent';
import { isRetiredLoan } from './loan-status';
import { SOURCE_TOLERANCE, collateralRow } from './ltv-governor';
import { isImplausibleLoanBalance } from '../contracts/loan-plausibility';
import { slug } from '../contracts/common';
import { canonicalPropertyId } from './property-aliases';
import { ENDED_NO_RENT_FIELD, skippedRows } from './skipped-rows';
import { hasBlankOwnership, isInvestmentProperty, landlordCostsNotSourced } from './property-basis';

/** Refinance terms: 10-year Treasury + 200 bps (ORA Constants, D26), 25-year amortization, as acq-governor-proxy. */
export const REFI_SPREAD = 0.02;
export const REFI_YEARS = 25;
/** First term for the commission when a lease has no start date. An assumption, not policy. */
export const DEFAULT_TERM_YEARS = 5;
/** Past this age the cash sheet no longer settles the answer (Gabriel, 2027-01-01). It is updated about monthly. */
export const CASH_MAX_AGE_DAYS = 45;
/** A closed deal whose only date is its target is taken as paid once that is this long before the cash sheet. */
const SETTLED_DAYS = 180;

export interface CapacityItem {
  id: string;
  name: string;
  amount: number;
  note: string;
}

export interface CashLine {
  id: string;
  name: string;
  balance: number;
  /** Oxford's share, or null when the account matches no property and so is not counted. */
  share: number | null;
  counted: number;
  /** The balance cell is blank or unreadable, so the 0 is not a balance. */
  unreadable: boolean;
  note: string;
}

export interface ReserveLine {
  key: 'operating' | 'debt-service' | 'rollover' | 'maturity';
  label: string;
  amount: number;
  items: CapacityItem[];
}

export interface DealClaim {
  id: string;
  name: string;
  stage: Deal['stage'];
  confidential: boolean;
  targetClose: string | null;
  price: number | null;
  /** 1 for a committed deal, 0 for a candidate. */
  hardWeight: number;
  weight: number;
  /** Committed deal: cash left after it and every one above it, all closing in full. Candidate: cash left if
   *  it alone were added to the committed deals. Null when a price is missing. */
  leftAfter: number | null;
  /** The same test as the verdict, for this deal. */
  closes: 'yes' | 'short' | 'unclear';
}

export interface Capacity {
  cash: CashLine[];
  sweepable: number;
  /** Positive balances left out because no property matches. */
  uncountedCash: number;
  reserves: ReserveLine[];
  floor: number;
  /** Before any deal: what is left after reserves and the floor. */
  beforeDeals: number;
  deals: DealClaim[];
  committedHard: number;
  committedWeighted: number;
  deployableHard: number;
  deployableWeighted: number;
  /** covered: every committed deal closes. short: they do not, even with the cash left out. unclear: missing data
   *  could change the answer. no-deals: nothing is committed, and nothing is missing. */
  verdict: 'covered' | 'short' | 'unclear' | 'no-deals';
  /** Why the verdict is unclear. */
  unclear: string[];
  /** Everything else left out or estimated. */
  gaps: string[];
  /** The refinance rate used, or null when no Treasury rate was available. */
  refiRate: number | null;
}

export interface CapacityInputs {
  /** 10-year Treasury as a decimal, or null. */
  treasury10: number | null;
  /** Latest annual tax bill per property id, whole-property basis, or null when not available. */
  annualTax: ReadonlyMap<string, number> | null;
  /** YYYY-MM-DD */
  today: string;
}

const POLICY = LIQUIDITY_POLICY;
/** Smallest first, so the order of the rows never changes the last digit. */
const sum = (ns: readonly number[]): number => [...ns].sort((a, b) => a - b).reduce((a, n) => a + n, 0);
const finite = (n: number | null | undefined): n is number => typeof n === 'number' && Number.isFinite(n);
/** Whole cents, so the order of a sum never decides a verdict. `+ 0` turns -0 into 0. */
const cents = (n: number): number => Math.round(n * 100) / 100 + 0;
const total = (items: readonly CapacityItem[]): number => sum(items.map((i) => i.amount));

/** Same day `n` months on, held to the end of a shorter month. */
function addMonths(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  const last = new Date(Date.UTC(y, m + n, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + n, Math.min(d, last))).toISOString().slice(0, 10);
}

/** Leased area the rent roll may fall short of Property NOI by before a tenant is taken as missing. */
const AREA_TOLERANCE = 0.05;
const daysBetween = (from: string, to: string): number => (Date.parse(to) - Date.parse(from)) / 86_400_000;

/** Yearly payment per $1 borrowed on a fully amortizing loan. */
export function debtConstant(rate: number, years: number = REFI_YEARS): number {
  if (rate === 0) return 1 / years;
  const r = rate / 12;
  return (12 * r) / (1 - (1 + r) ** (-years * 12));
}

// ── Matching a typed account or policy name to a property ────────────────────

const STREET_WORDS = new Set(['road', 'rd', 'street', 'st', 'avenue', 'ave', 'lane', 'ln', 'drive', 'dr', 'court', 'ct', 'north', 'south', 'east', 'west', 'highway', 'hwy', 'route', 'unit', 'suite']);
const words = (s: string): string[] => s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 2 && !/^\d+$/.test(w) && !STREET_WORDS.has(w));
/** The Sepich portfolio's other name: one property row, no street number. */
const SEPICH = { id: 'sepich-portfolio-columbus-oh-8-props', names: /fairground village|sepich|\bfvc\b/i };

/** The one property whose street number and street word are both in the name, or null. */
export function propertyNamed(name: string, properties: readonly Property[]): Property | null {
  const only = (hits: readonly Property[]): Property | null => (hits.length === 1 ? hits[0]! : null);
  if (SEPICH.names.test(name)) return only(properties.filter((p) => canonicalPropertyId(p.id) === SEPICH.id));
  const numbers = (name.match(/\d+/g) ?? []).map(Number);
  const nameWords = new Set(words(name));
  return only(properties.filter((p) => {
    const m = /^(\d+)(?:\s*-\s*(\d+))?/.exec(p.name.trim());
    if (!m) return false;
    const lo = Number(m[1]);
    const hi = m[2] === undefined ? lo : Number(m[2]);
    return numbers.some((n) => n >= lo && n <= hi) && words(p.name.split(',')[0]!).some((w) => nameWords.has(w));
  }));
}

// ── Cash ─────────────────────────────────────────────────────────────────────

const isFirmAccount = (e: CashEntity): boolean => e.id === FIRM_CASH_ENTITY.id || e.entity.trim() === FIRM_CASH_ENTITY.name;

function cashLine(e: CashEntity, properties: readonly Property[], firmAccounts: number): CashLine {
  const line = (share: number | null, counted: number, note: string): CashLine => ({ id: e.id, name: e.entity, balance: e.currentBalance, share, counted, unreadable: isBalanceUnreadable(e), note });
  // An overdraft has to be covered by someone, so it counts even when the account cannot be placed.
  if (e.currentBalance < 0) return line(1, e.currentBalance, 'Overdrawn: counted in full');
  if (isFirmAccount(e)) {
    return firmAccounts === 1 ? line(1, e.currentBalance, "The firm's own account") : line(null, 0, 'More than one "Oxford" account, so not counted');
  }
  const p = propertyNamed(e.entity, properties);
  if (p === null) return line(null, 0, 'Matches no property, so not counted');
  if (hasBlankOwnership(p)) return line(null, 0, `No ownership share on file for ${p.name}, so not counted`);
  return line(p.oxfordOwnPct, e.currentBalance * p.oxfordOwnPct, p.name);
}

// ── Loans ────────────────────────────────────────────────────────────────────

const isAffiliate = (l: Loan): boolean => isAffiliateBorrowerLoan(l) || isAffiliateDebtPosition({ lender: l.lender, loan_name: l.name });
const payment = (l: Loan): number => (finite(l.monthlyPmt) ? Math.abs(l.monthlyPmt) : finite(l.annualInterest) ? (Math.abs(l.annualInterest) + Math.abs(l.annualPrincipal ?? 0)) / 12 : 0);
/** No payment on file, or one that cannot be read. A typed $0 on a bank loan that still has a balance is read as missing; on an affiliate note it can be true. */
const paymentUnknown = (l: Loan): boolean => l.flags.some((f) => f.issue === UNREADABLE_PAYMENT_ISSUE) || (finite(l.monthlyPmt) || finite(l.annualInterest) ? payment(l) === 0 && l.absBalance !== 0 && !isAffiliate(l) : true);
const balanceUnknown = (l: Loan): boolean =>
  l.flags.some((f) => f.issue === UNREADABLE_BALANCE_ISSUE) || (l.absBalance === 0 && (payment(l) !== 0 || (l.ltv ?? 0) !== 0)) || (l.absBalance !== 0 && isImplausibleLoanBalance(l.absBalance, l.monthlyPmt));

/** The latest yearly bill per property, or null when the server did not send bills. */
export function latestTaxBills(bills: TaxAnalysisReport['latestBills']): Map<string, number> | null {
  if (bills === undefined) return null;
  const sorted = [...bills].sort((a, b) => a.taxYear - b.taxYear || a.annualTaxBilled - b.annualTaxBilled);
  return new Map(sorted.map((x) => [canonicalPropertyId(x.propertyId), x.annualTaxBilled]));
}

// ── The engine ───────────────────────────────────────────────────────────────

const COMMITTED: Partial<Record<Deal['stage'], number>> = { Closing: 1, 'Due Diligence': 1, 'LOI/PSA': POLICY.loiWeight };
const STAGE_ORDER: Deal['stage'][] = ['Closing', 'Due Diligence', 'LOI/PSA', 'Candidate'];

export function deployableCapacity(s: PortfolioSnapshot, { treasury10, annualTax, today }: CapacityInputs): Capacity {
  const properties = s.properties.filter(isInvestmentProperty);
  // Live snapshots no longer carry a residence; an older one might, and its costs are not the firm's.
  const homes = s.properties.filter((p) => !isInvestmentProperty(p));
  const atHome = (name: string): boolean => propertyNamed(name, homes) !== null;
  const unclear: string[] = [];
  const gaps: string[] = [];
  // Missing data that could free up cash. While there is any, a shortfall is not certain.
  let upside = false;
  const mayHelp = (why: string): void => { upside = true; unclear.push(why); };
  const list = (names: readonly string[]): string => [...new Set(names)].sort().join(', ');
  for (const p of properties) if (hasBlankOwnership(p)) mayHelp(`No ownership share on file for ${p.name}, so its costs are held in full`);
  // A blank share is read as the whole property: more is held back, never less.
  const shareOf = (p: Property | null): number => (p === null || hasBlankOwnership(p) ? 1 : p.oxfordOwnPct);

  // Cash
  const firm = s.cash.entities.filter(isFirmAccount);
  const cash = s.cash.entities.filter((e) => !atHome(e.entity)).map((e) => cashLine(e, properties, firm.length)).sort((a, b) => b.counted - a.counted || b.balance - a.balance || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

  // A purchase the cash sheet may not show yet. Nothing is subtracted for it: the answer is not certain until the
  // dates on file say the cash is newer. Leaving its price in only flatters the cash, so a shortfall still stands.
  const asOf = s.cash.asOf;
  const age = daysBetween(asOf, today);
  const recent = (date: string): boolean => date >= asOf || daysBetween(date, asOf) <= SETTLED_DAYS;
  const bought = new Set<Property>();
  const assumedPaid: string[] = [];
  const unplaced: { name: string; price: number }[] = [];
  for (const d of s.deals) {
    if (d.stage !== 'Closed' && !((COMMITTED[d.stage] ?? 0) > 0)) continue;
    const name = `${d.shortName ?? d.name}${d.confidential ? ' (Confidential)' : ''}`;
    const p = propertyNamed(d.name, properties) ?? (d.location ? propertyNamed(d.location, properties) : null);
    const acquired = p?.acqDate ?? null;
    if (d.stage !== 'Closed') {
      if (p === null) unplaced.push({ name, price: finite(d.estPrice) ? Math.max(0, d.estPrice) : 0 });
      else if (acquired === null) {
        bought.add(p);
        mayHelp(`${name} may already be bought: ${p.name} is in the workbook with no purchase date`);
      } else if (acquired > asOf) bought.add(p);
      // Already in the workbook and older than the cash: its price would be taken twice.
      else if (recent(acquired)) mayHelp(`${name} may already be bought: ${p.name} has a purchase date of ${acquired}`);
      continue;
    }
    if (p !== null) bought.add(p);
    const target = d.targetCloseDate;
    // The workbook's purchase date settles it unless the deal's own date says otherwise. A target date alone may have slipped.
    const settled = acquired !== null ? acquired < asOf && (target === null || target < asOf) : target !== null && !recent(target);
    if (!settled) unclear.push(`${name} is closed, and its price may still be in the cash: ${acquired === null && target === null ? 'no closing date on file' : `closing date ${[...new Set([acquired, target])].filter((x) => x !== null).join(' or ')}, cash as of ${asOf}`}`);
    else if (target === null) assumedPaid.push(name);
  }
  if (assumedPaid.length > 0) gaps.push(`Closed deals taken as paid by the purchase date of the property they match: ${list(assumedPaid)}.`);
  const unnamed: string[] = [];
  for (const p of properties) {
    if (bought.has(p)) continue;
    if (!p.acqDate) unclear.push(`${p.name} has no purchase date, so its price may still be in the cash`);
    else if (p.acqDate >= asOf) unclear.push(`${p.name} was bought on or after the cash date, and no closed deal shows its price`);
    else if (recent(p.acqDate) && unplaced.length > 0) unnamed.push(p.name);
  }
  // A deal with a project name may be one of these, already paid: its price would be taken twice.
  if (unnamed.length > 0) gaps.push(`Bought in the last ${SETTLED_DAYS} days with no closed deal: ${list(unnamed)}. If one is an open deal that matches no property (${list(unplaced.map((x) => x.name))}), its price is taken twice.`);
  if (!(age >= 0 && age <= CASH_MAX_AGE_DAYS)) mayHelp(age < 0 ? 'The cash sheet is dated in the future' : Number.isFinite(age) ? `The cash sheet is ${Math.floor(age)} days old` : 'The cash sheet has no date');
  const latestCash = s.cash.history?.at(-1)?.date;
  const cashFlag = (field: string): boolean => s.dataQuality?.some((f) => f.field === field && latestCash !== undefined && f.issue.includes(latestCash)) ?? false;
  if (cashFlag('cash.history.date') || s.dataQuality?.some((f) => f.entity === 'cash' && f.field === 'asOf')) mayHelp('The date of the cash sheet is missing or does not match its history');
  if (cashFlag('cash.history.estimated') || cashFlag('cash.history.total')) mayHelp('The latest cash balances look estimated or repeated');
  const sweepable = sum(cash.map((c) => c.counted));
  const uncountedCash = sum(cash.filter((c) => c.share === null).map((c) => c.balance));
  if (firm.length === 0) mayHelp('The firm\'s own "Oxford" account is not in the cash sheet');
  else if (firm.length > 1) mayHelp('The cash sheet has more than one "Oxford" account');
  else if (firm[0]!.currentBalance === 0) mayHelp('The "Oxford" account shows $0, which may be a blank cell');
  for (const e of s.cash.entities) if (!atHome(e.entity) && isBalanceUnreadable(e)) mayHelp(`The balance of the "${e.entity}" account is blank or unreadable`);
  gaps.push('The cash sheet does not say which money is lender escrow, so any escrow in these accounts is counted as if it were free.');

  const names = new Map<string, number>();
  const nameKey = (p: Property): string => canonicalPropertyId(slug(p.name)); // as the readers key a row
  for (const p of properties) names.set(nameKey(p), (names.get(nameKey(p)) ?? 0) + 1);
  for (const p of properties) if ((names.get(nameKey(p)) ?? 0) > 1) mayHelp(`${p.name} is on more than one row of Property NOI`);

  // Operating reserve: months of expenses, plus the next insurance premium and tax installment. A property with
  // one of these missing holds nothing for it, so `missing` adds up what it could come to, at the highest rate per SF
  // any other property shows. That never enters the reserve; it decides whether the answer can be certain. The same
  // goes for every other amount below that is missing, or that two sheets disagree on, and has an upper limit.
  const operating: CapacityItem[] = [];
  // Added in whole cents, so the order of the rows never decides a verdict.
  let missing = 0;
  const mayCost = (n: number): void => { missing = cents(missing + cents(n)); };
  // The other way round: what is held only because a detail is blank, so a shortfall it causes is not certain.
  let held = 0;
  const mayFree = (n: number): void => { held = cents(held + cents(n)); };
  if (unnamed.length > 0) mayFree(sum(unplaced.map((x) => x.price)));
  const atHighestRate = (rows: readonly { p: Property; amount: number }[], without: readonly Property[], what: string): void => {
    if (without.length === 0) return;
    const area = (p: Property): number => p.sf * shareOf(p);
    const rates = rows.filter((x) => area(x.p) > 0).map((x) => x.amount / area(x.p));
    if (rates.length === 0 || rows.some((x) => !(x.p.sf > 0)) || without.some((p) => !(p.sf > 0))) unclear.push(`${what} missing for: ${list(without.map((p) => p.name))}`);
    else mayCost(sum(without.map(area)) * Math.max(...rates));
  };

  const opex = properties.filter((p) => p.expenses !== 0).map((p) => ({ p, amount: (Math.abs(p.expenses) / 12) * POLICY.operatingReserveMonths }));
  for (const { p, amount } of opex) operating.push({ id: `opex-${p.id}`, name: p.name, amount, note: `${POLICY.operatingReserveMonths} months of expenses` });
  const noExpenses = properties.filter((p) => p.expenses === 0);
  atHighestRate(opex, noExpenses, 'Expenses are');
  if (noExpenses.length > 0) gaps.push(`No expenses in the workbook, so no months of expenses are held for: ${list(noExpenses.map((p) => p.name))}.`);

  if (annualTax === null) unclear.push('Tax bills could not be read, so no tax installment is held');
  else {
    const billOf = (p: Property): number => annualTax.get(canonicalPropertyId(p.id)) ?? 0;
    const taxes = properties.filter((p) => billOf(p) > 0).map((p) => ({ p, amount: (billOf(p) / 2) * shareOf(p) }));
    for (const { p, amount } of taxes) operating.push({ id: `tax-${p.id}`, name: p.name, amount, note: 'Next tax installment, taken as half the latest yearly bill' });
    const untaxed = properties.filter((p) => !(billOf(p) > 0));
    atHighestRate(taxes, untaxed, 'Tax bills are');
    if (untaxed.length > 0) gaps.push(`No tax bill on file, so no tax installment is held for: ${list(untaxed.map((p) => p.name))}.`);
  }

  // A policy past its date, or with none, is renewed or about to be, so its premium is held unless it is past and a
  // later policy for the same property and coverage is on file. A blank coverage cannot be told apart, so the premium
  // stays held and a shortfall it causes is not certain.
  const policies = s.insurance.filter((x) => x.status !== 'Cancelled' && !atHome(x.property));
  const same = (a: string | null, b: string | null): boolean => (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase();
  const later = (x: (typeof policies)[number]): typeof policies => {
    const past = x.expires;
    return past === null || past >= today ? [] : policies.filter((y) => same(y.property, x.property) && y.expires !== null && y.expires > past);
  };
  const replaced = (x: (typeof policies)[number]): boolean => x.coverage !== null && later(x).some((y) => y.coverage !== null && same(y.coverage, x.coverage));
  const current = policies.filter((x) => !replaced(x));
  const unpriced: string[] = [];
  const premiums = new Map<Property, number>();
  for (const policy of current) {
    if (policy.expires !== null && policy.expires > addMonths(today, 12)) continue;
    if (policy.premium === 0) {
      // The workbook marks a policy the tenant carries in its name, and there $0 is right.
      if (!/tenant[- ]insured/i.test(`${policy.property} ${policy.coverage ?? ''} ${policy.notes ?? ''}`)) unpriced.push(policy.property);
    }
    else {
      const when = policy.expires === null ? 'no renewal date on file, so held now' : policy.expires < today ? `renewal date ${policy.expires} has passed` : 'at the next renewal';
      const p = propertyNamed(policy.property, properties);
      const amount = Math.abs(policy.premium) * shareOf(p);
      if (p !== null) premiums.set(p, (premiums.get(p) ?? 0) + amount);
      if (p === null || policy.expires === null || later(policy).some((y) => y.coverage === null || policy.coverage === null)) mayFree(amount);
      operating.push({ id: `ins-${policy.id}`, name: policy.property, amount, note: `${policy.coverage ?? 'Insurance'} premium, ${when}` });
    }
  }
  const insured = new Set(policies.map((x) => propertyNamed(x.property, properties)?.id));
  const uninsured = properties.filter((p) => !insured.has(p.id));
  atHighestRate([...premiums].map(([p, amount]) => ({ p, amount })), uninsured, 'Insurance policies are');
  if (uninsured.length > 0) gaps.push(`No insurance policy on file, so no premium is held for: ${list(uninsured.map((p) => p.name))}.`);
  if (unpriced.length > 0) unclear.push(`No insurance premium on file for: ${list(unpriced)}`);

  // Loans still owed. The Loan Index holds balances and payments at Oxford's share. Affiliate notes are left out
  // of balances and maturities, but their payments are real cash out of the property (debt-basis, 2026-09-27).
  const owed = s.loans.filter((l) => l.direction === 'borrower' && !isRetiredLoan(l) && collateralRow(l.collateralProperty, homes) === null);
  const placed = owed.map((loan) => {
    const row = collateralRow(loan.collateralProperty, properties);
    return { loan, property: row };
  });
  const outside = placed.filter((x) => !isAffiliate(x.loan));
  for (const p of properties) {
    const mine = placed.filter((x) => x.property?.id === p.id).map((x) => x.loan);
    // One loan's blank payment is covered by the property's own debt service; with more, it cannot be told apart.
    if (!(mine.length === 1 && p.debtService !== 0)) {
      for (const l of mine) if (paymentUnknown(l)) unclear.push(`The payment on ${l.name} is blank or unreadable`);
    }
    // Debt the property row shows and the Loan Index does not has no maturity to test.
    if (namesAffiliateLender(p.lender)) continue;
    const listed = sum(outside.filter((x) => x.property?.id === p.id).map((x) => x.loan.absBalance));
    const none = !outside.some((x) => x.property?.id === p.id);
    const onRow = Math.abs(investmentLoanBalance(p));
    // A loan that matches no property may be this one, its payments held twice: then the figure can also improve.
    // The row may also be the stale one (a loan paid off): its payments are held, and would be freed.
    const say = placed.some((x) => x.property === null) ? mayHelp : (why: string) => { unclear.push(why); mayFree((Math.abs(p.debtService) / 12) * POLICY.debtServiceReserveMonths); };
    if (none && (onRow > 0 || p.debtService !== 0 || hasBlankGovernorInput(p, 'loanBalance'))) say(`${p.name} has a loan that is not in the Loan Index, so its maturity is unknown`);
    else if (!none && onRow > listed * (1 + SOURCE_TOLERANCE)) say(`${p.name} shows more debt than its loans in the Loan Index`);
  }

  // Debt-service reserve: the larger of the property row and its loans' payments.
  const debtService: CapacityItem[] = [];
  const months = POLICY.debtServiceReserveMonths;
  for (const p of properties) {
    const fromLoans = sum(placed.filter((x) => x.property?.id === p.id).map((x) => payment(x.loan)));
    const monthly = Math.max(Math.abs(p.debtService) / 12, fromLoans);
    if (monthly > 0) debtService.push({ id: `ds-${p.id}`, name: p.name, amount: monthly * months, note: `${months} months of principal and interest` });
    else if (hasBlankGovernorInput(p, 'debtService')) unclear.push(`The loan payment on ${p.name} is blank`);
  }
  for (const { loan, property } of placed) {
    if (property !== null) continue;
    if (payment(loan) > 0) debtService.push({ id: `ds-loan-${loan.id}`, name: loan.name, amount: payment(loan) * months, note: `${months} months of principal and interest; the loan matches no property` });
    if (paymentUnknown(loan)) unclear.push(`The payment on ${loan.name} is blank or unreadable`);
    mayFree(payment(loan) * months); // may already be in a property's own debt service
  }
  // With no lender named, a loan is read as a bank loan; an affiliate note would need no refinance.
  mayFree(sum(outside.filter((x) => x.loan.lender === null).map((x) => x.loan.absBalance)));

  // Rollover reserve.
  const horizon = addMonths(today, POLICY.rolloverHorizonMonths);
  const leaves = 1 - POLICY.renewalProbabilityDefault;
  const live = s.leases.filter((l) => l.status !== 'Vacant' && !homes.some((p) => p.id === l.propertyId));
  const termOf = (l: (typeof live)[number]): number | null =>
    l.leaseStart !== null && l.leaseEnd !== null && l.leaseStart < l.leaseEnd ? Math.max(1, Math.round((Date.parse(l.leaseEnd) - Date.parse(l.leaseStart)) / (365.25 * 86_400_000))) : null;
  const longest = Math.max(DEFAULT_TERM_YEARS, ...live.map((l) => termOf(l) ?? 0));
  const noArea = new Map<Property, number>();
  const unsized: string[] = [];
  const mismatched: string[] = [];
  const rollover = live
    .filter((l) => l.leaseEnd === null || l.leaseEnd <= horizon)
    .map((l): CapacityItem => {
      const rent = contractAnnualRent(l);
      const term = termOf(l);
      const years = term ?? DEFAULT_TERM_YEARS;
      const cost = (rent / 12) * POLICY.downtimeMonths + l.sf * POLICY.tenantImprovementPerSfDefault + rent * years * POLICY.leasingCommissionPctDefault;
      const property = properties.find((p) => p.id === l.propertyId) ?? null;
      // Two rents that do not match: abatement explains a lower yearly figure, never a lower monthly one.
      const higher = Math.max(l.annualRent, l.monthlyRent * 12);
      if (rent > 0 && higher > rent + 1) {
        mayCost(leaves * (higher - rent) * (POLICY.downtimeMonths / 12 + years * POLICY.leasingCommissionPctDefault) * shareOf(property));
        mismatched.push(l.company ?? l.tenantName);
      }
      // No dates: the term may be as long as the longest on the roll. No area: at most the whole property.
      if (term === null) mayCost(leaves * rent * (longest - years) * POLICY.leasingCommissionPctDefault * shareOf(property));
      if (!(l.sf > 0)) {
        unsized.push(l.company ?? l.tenantName);
        if (property !== null && property.sf > 0) noArea.set(property, leaves * property.sf * POLICY.tenantImprovementPerSfDefault * shareOf(property));
        else unclear.push(`No square footage on file for ${l.company ?? l.tenantName}, so no improvements are held`);
      }
      const amount = leaves * cost * shareOf(property);
      if (l.leaseEnd === null || property === null) mayFree(amount);
      else if (term === null) mayFree(leaves * rent * (years - 1) * POLICY.leasingCommissionPctDefault * shareOf(property));
      return {
        id: `roll-${l.id}`,
        name: `${l.company ?? l.tenantName} · ${property?.name ?? l.propertyKey}`,
        amount,
        note: `${l.leaseEnd === null ? 'No end date, so held as if it ends now' : `${l.leaseEnd < today ? 'Ended' : 'Ends'} ${l.leaseEnd}`}; new term taken as ${years} year${years === 1 ? '' : 's'}`,
      };
    });
  mayCost(sum([...noArea.values()]));
  if (unsized.length > 0) gaps.push(`No square footage in the rent roll, so no improvements are held for: ${list(unsized)}.`);
  if (mismatched.length > 0) gaps.push(`Monthly and annual rent do not match, and the lower one is used, for: ${list(mismatched)}.`);
  // $0 is usual on a lease that has ended (the suite is empty). It may still have paid its last monthly rent, or with
  // none on file as much per SF as the highest on the roll.
  const noRent = live.filter((l) => (l.leaseEnd === null || l.leaseEnd <= horizon) && contractAnnualRent(l) === 0);
  const ended = noRent.filter((l) => l.status === 'Expired');
  const unrented = noRent.filter((l) => l.status !== 'Expired');
  const topRent = Math.max(0, ...live.filter((l) => l.sf > 0).map((l) => Math.max(contractAnnualRent(l), l.monthlyRent * 12) / l.sf));
  const rentCost = (yearly: number): number => leaves * yearly * (POLICY.downtimeMonths / 12 + longest * POLICY.leasingCommissionPctDefault);
  // Tenants the roll does not show: fewer rows than tenants, or less area than is leased (a second suite or an ended
  // lease can make up the count; one still paying rent does hold its area). The rest could all roll: the area not covered, or as many suites as its largest.
  const offRoll: string[] = [];
  for (const p of properties) {
    // One row per suite: a renewal beside the current lease is the same tenant in the same space.
    const its = [...new Map(live.filter((l) => l.propertyId === p.id).map((l) => [`${l.tenantName.trim().toLowerCase()}|${l.unit ?? ''}|${l.sf}`, l])).values()];
    const occupied = p.tenantCount > 0 || p.occPct > 0 || p.grossIncome > 0;
    if (!occupied) continue;
    const leased = p.sf * (p.occPct > 0 ? p.occPct : 1);
    const open = Math.max(0, leased - sum(its.filter((l) => l.status !== 'Expired' || contractAnnualRent(l) > 0).map((l) => l.sf)));
    const absent = Math.max(1, p.tenantCount) - its.length;
    if (!(absent > 0) && !(open > leased * AREA_TOLERANCE)) {
      mayCost((leaves * open * POLICY.tenantImprovementPerSfDefault + rentCost(topRent * open)) * shareOf(p));
      continue;
    }
    offRoll.push(p.name);
    const largest = Math.max(0, ...its.map((l) => l.sf)) || p.sf;
    const area = Math.max(open, absent > 0 ? Math.min(p.sf, absent * largest) : 0);
    if (!(p.sf > 0) || topRent === 0) unclear.push(`${p.name} has tenants that are not on the rent roll`);
    else mayCost((leaves * area * POLICY.tenantImprovementPerSfDefault + rentCost(topRent * area)) * shareOf(p));
  }
  if (offRoll.length > 0) gaps.push(`The rent roll shows fewer leases, or less leased area, than Property NOI, so nothing is held for the rest: ${list(offRoll)}.`);
  for (const l of ended) {
    const yearly = l.monthlyRent > 0 ? l.monthlyRent * 12 : topRent * l.sf;
    if (yearly > 0) mayCost(rentCost(yearly) * shareOf(properties.find((p) => p.id === l.propertyId) ?? null));
    else unclear.push(`No rent or area on file for ${l.company ?? l.tenantName}`);
  }
  if (ended.length > 0) gaps.push(`Ended leases with no rent on file, so only improvements are held for: ${list(ended.map((l) => l.company ?? l.tenantName))}.`);
  for (const f of s.dataQuality?.filter((x) => x.field === ENDED_NO_RENT_FIELD) ?? []) {
    const sf = Number(f.rawValue);
    if (!(sf > 0) || topRent === 0) unclear.push('Ended leases with no rent are left out of the rent roll');
    else mayCost(leaves * sf * POLICY.tenantImprovementPerSfDefault + rentCost(topRent * sf));
    gaps.push(`Ended leases with both rent cells blank are left out, so nothing is held for them: ${Math.round(sf).toLocaleString('en-US')} SF.`);
  }
  if (unrented.length > 0) unclear.push(`No rent on file, so only improvements are held for: ${list(unrented.map((l) => l.company ?? l.tenantName))}`);
  gaps.push(`Tenant improvements ($${POLICY.tenantImprovementPerSfDefault.toFixed(2)}/SF) and commissions (${POLICY.leasingCommissionPctDefault * 100}%) are placeholders, and every tenant is given the same ${Math.round(POLICY.renewalProbabilityDefault * 100)}% chance of renewing.`);

  // Maturity set-aside: what a refinance would leave unpaid.
  const refiRate = finite(treasury10) && treasury10 > 0 ? treasury10 + REFI_SPREAD : null;
  const matures = addMonths(today, POLICY.maturityHorizonMonths);
  const isDue = (l: Loan): boolean => l.isDemand || (l.maturity !== null && l.maturity <= matures);
  const maturity: CapacityItem[] = [];
  for (const { loan: l } of outside) {
    if (!l.isDemand && l.maturity === null) unclear.push(`${l.name} has no maturity date`);
    if (balanceUnknown(l)) {
      unclear.push(`The balance on ${l.name} is blank or implausible`);
      mayFree(payment(l) * months); // the payment may be the cell that is wrong
    }
  }
  for (const { loan, property } of outside) {
    if (property !== null || !isDue(loan)) continue;
    maturity.push({ id: `mat-loan-${loan.id}`, name: loan.name, amount: loan.absBalance, note: 'Matches no property, so no refinance is assumed' });
    mayHelp(`${loan.name} matches no property, so no refinance is assumed`);
  }
  // Debt that may also lean on a refinanced property: a loan that matches none, or payments the property row shows
  // and its loans do not. Each could cut the proceeds by at most its balance, or what its payments would support.
  let used = 0;
  const heavier: string[] = [];
  let leaning = 0;
  const supports = (monthly: number): number => (refiRate === null ? 0 : (monthly * 12) / debtConstant(refiRate));
  const strays = placed.filter((x) => x.property === null && (isAffiliate(x.loan) || !isDue(x.loan))).map((x) => x.loan);
  for (const p of properties) {
    const mine = placed.filter((x) => x.property?.id === p.id).map((x) => x.loan);
    const due = mine.filter((l) => isDue(l) && !isAffiliate(l));
    if (due.length === 0) continue;
    const staying = mine.filter((l) => !due.includes(l));
    const balance = sum(due.map((l) => l.absBalance));
    const byValue = p.oxfordValue > 0 ? p.oxfordValue * RATIFIED_GOVERNORS.perPropertyLtvCeiling - sum(staying.filter((l) => !isAffiliate(l)).map((l) => l.absBalance)) : 0;
    const noi = hasBlankGovernorInput(p, 'noi') ? 0 : p.noi;
    const byIncome = refiRate === null ? 0 : (noi / RATIFIED_GOVERNORS.dscrFloor - sum(staying.map(payment)) * 12) / debtConstant(refiRate);
    const proceeds = Math.max(0, Math.min(byValue, byIncome));
    used += Math.min(balance, proceeds);
    const extra = mine.length === 1 && paymentUnknown(mine[0]!) ? 0 : Math.max(0, Math.abs(p.debtService) / 12 - sum(mine.map(payment)));
    leaning += Math.min(balance, proceeds, supports(extra));
    if (extra > 1 && proceeds > 0) heavier.push(p.name);
    if (!namesAffiliateLender(p.lender)) mayCost(Math.max(0, Math.abs(investmentLoanBalance(p)) - sum(mine.filter((l) => !isAffiliate(l)).map((l) => l.absBalance))));
    if (refiRate === null) mayHelp(`No Treasury rate, so no refinance is assumed for ${p.name}`);
    else if (!(p.oxfordValue > 0) || hasBlankGovernorInput(p, 'noi')) mayHelp(`${p.name} has no value or NOI, so no refinance is assumed`);
    else if (landlordCostsNotSourced(p) && proceeds > 0) unclear.push(`The refinance of ${p.name} is sized on an NOI that leaves out the landlord's costs`);
    const setAside = Math.max(0, balance - proceeds);
    // A loan that stays cuts the proceeds by its payment. If it is due too, or its payment is wrong, it may not.
    if (staying.some((l) => !isAffiliate(l) && (l.maturity === null || balanceUnknown(l)))) mayFree(setAside);
    maturity.push({ id: `mat-${p.id}`, name: p.name, amount: setAside, note: `${list(due.map((l) => l.name))}: owes ${usd(balance)}, a refinance supports ${usd(proceeds)}` });
  }

  if (heavier.length > 0) gaps.push(`Loan payments in Property NOI are higher than in the Loan Index, so a refinance may raise less, for: ${list(heavier)}.`);
  if (used > 0 && strays.length > 0) gaps.push(`A refinance may raise less than shown, because these loans match no property: ${list(strays.map((l) => l.name))}.`);
  mayCost(Math.min(used, leaning + sum(strays.map((l) => Math.max(isAffiliate(l) ? 0 : l.absBalance, supports(payment(l)))))));

  const byAmount = (items: CapacityItem[]): CapacityItem[] => items.sort((a, b) => b.amount - a.amount || a.id.localeCompare(b.id));
  const reserves: ReserveLine[] = [
    { key: 'operating' as const, label: 'Operating reserve', items: operating },
    { key: 'debt-service' as const, label: 'Debt-service reserve', items: debtService },
    { key: 'rollover' as const, label: 'Rollover reserve', items: rollover },
    { key: 'maturity' as const, label: 'Maturity set-aside', items: maturity },
  ].map((r) => ({ ...r, items: byAmount(r.items), amount: total(r.items) }));

  const beforeDeals = cents(sweepable - sum(reserves.map((r) => r.amount)) - POLICY.firmCashFloorUsd);

  if (s.dataQuality?.some((f) => f.entity === 'rent-roll' && (f.field === 'rentRollLayout' || f.field === 'annualRentHeader'))) mayHelp('The rent-roll columns do not match their headings, so rents and dates may be misread');
  if (s.dataQuality?.some((f) => f.severity !== 'info' && (f.field === 'annualDebtService' || f.field === 'scheduleRange'))) gaps.push('Some loan payments do not match their amortization schedules in the workbook; the Loan Index payment is used.');
  const leftOut = skippedRows(s.dataQuality);
  if (leftOut !== null) {
    (skippedRows(s.dataQuality, ['property', 'loan', 'cash']) === null ? (why: string) => unclear.push(why) : mayHelp)(`Rows left out because a cell is blank or unreadable: ${leftOut}`);
    // A lease or policy left out adds to what is held, unless it replaces one that is: then it frees at most that.
    if (skippedRows(s.dataQuality, ['rent-roll']) !== null) mayFree(total(rollover));
    if (skippedRows(s.dataQuality, ['insurance']) !== null) mayFree(total(operating.filter((i) => i.id.startsWith('ins-'))));
  }
  // The workbook's own totals, and the other checks the server runs on what it read.
  const broken = (s.dataQuality ?? []).filter((f) => f.entity === 'reconciliation' && f.severity === 'error').map((f) => f.field);
  if (broken.length > 0) mayHelp(`The workbook does not add up (${list(broken)})`);
  if (dealListIncomplete(s)) mayHelp('The live deal list could not be read, so deals may be missing or out of date');
  if (s.dataQuality?.some((f) => f.entity === 'deals' && f.field === 'name')) unclear.push('A deal in Notion has no name, so it is left out');
  if (s.dataQuality?.some((f) => f.entity === 'deals' && f.severity === 'error' && (f.field === 'deals.name' || f.field === 'notionDealId'))) mayHelp('Two deals may be the same one, or one may show old figures');
  if (s.dataQuality?.some((f) => f.entity === 'deals' && f.field === 'stage')) unclear.push('A deal has a blank or unknown stage, so it is shown as a candidate');
  if (s.dataQuality?.some((f) => f.entity === 'deals' && f.field === 'redacted')) unclear.push('Confidential deals are left out of this copy');
  // What is missing so far bears on every deal; a missing price bears only on the deals after it.
  const knownSoFar = unclear.length === 0;
  const closes = (left: number | null): DealClaim['closes'] =>
    left === null ? 'unclear' : left >= 0 ? (knownSoFar && cents(left - missing) >= 0 ? 'yes' : 'unclear') : upside || cents(left + uncountedCash + held) >= 0 ? 'unclear' : 'short';

  // Deals, the firmest and soonest first.
  const priceOf = (d: Deal): number | null => (finite(d.estPrice) && d.estPrice > 0 ? d.estPrice : null);
  let left: number | null = beforeDeals;
  const deals = s.deals
    .filter((d) => STAGE_ORDER.includes(d.stage))
    .sort((a, b) => STAGE_ORDER.indexOf(a.stage) - STAGE_ORDER.indexOf(b.stage) || (a.targetCloseDate ?? '9999').localeCompare(b.targetCloseDate ?? '9999') || a.id.localeCompare(b.id))
    .map((d): DealClaim => {
      const price = priceOf(d);
      const weight = COMMITTED[d.stage] ?? 0;
      const leftAfter: number | null = left === null || price === null ? null : cents(left - price);
      if (weight > 0) left = leftAfter;
      return { id: d.id, name: d.shortName ?? d.name, stage: d.stage, confidential: d.confidential, targetClose: d.targetCloseDate, price, hardWeight: weight > 0 ? 1 : 0, weight, leftAfter, closes: closes(leftAfter) };
    });
  const committed = deals.filter((d) => d.hardWeight > 0);
  const committedHard = sum(committed.map((d) => d.price ?? 0));
  const committedWeighted = sum(committed.map((d) => (d.price ?? 0) * d.weight));
  const noPrice = committed.filter((d) => d.price === null);
  if (noPrice.length > 0) unclear.push(`${noPrice.length} committed deal${noPrice.length === 1 ? ' has' : 's have'} no price`);
  if (committed.length > 0) gaps.push('Deals are counted at price alone: closing costs and first-day repairs are not on file, so they need more than this.');
  if (committed.some((d) => d.stage === 'LOI/PSA')) gaps.push(`LOI and PSA are one stage here, so a signed PSA is weighted at ${POLICY.loiWeight * 100}% like an LOI in the weighted figure.`);
  gaps.push('Deposits already paid and approved but unspent capital work are not on file, so neither is counted.');

  const deployableHard = cents(beforeDeals - committedHard);
  if (deployableHard >= 0 && cents(deployableHard - missing) < 0) unclear.push('The amounts that are missing or do not match could use up what is left');
  // More cash may exist in the accounts left out. Missing prices, payments and balances can only make it worse.
  const couldCover = upside || cents(deployableHard + uncountedCash + held) >= 0;
  const verdict: Capacity['verdict'] =
    committed.length > 0 && deployableHard < 0 && !couldCover ? 'short'
    : unclear.length > 0 || (committed.length > 0 && deployableHard < 0) ? 'unclear'
    : committed.length > 0 ? 'covered' : 'no-deals';
  if (committed.length > 0 && deployableHard < 0 && cents(deployableHard + uncountedCash + held) >= 0) {
    unclear.push(cents(deployableHard + uncountedCash) >= 0 ? 'The accounts left out hold enough to change the answer' : 'Money held for deals, loans, leases or policies with a detail that is blank or does not match could be enough to change the answer');
  }

  return {
    cash, sweepable, uncountedCash, reserves, floor: POLICY.firmCashFloorUsd, beforeDeals, deals,
    committedHard, committedWeighted, deployableHard, deployableWeighted: cents(beforeDeals - committedWeighted),
    verdict, unclear: [...new Set(unclear)].sort(), gaps, refiRate,
  };
}

const usd = (n: number): string => `$${Math.round(n).toLocaleString('en-US')}`;
