import type { Lease, Loan, PortfolioSnapshot } from '../contracts/index';
import type { PcaLifecycleRow } from '../contracts/property-condition';
import { isImplausibleLoanBalance } from '../contracts/loan-plausibility';
import { isAffiliateBorrowerLoan, isAffiliateDebtPosition, UNREADABLE_BALANCE_ISSUE } from '@analytics/debt-basis';
import { contractAnnualRent } from '@analytics/lease-rent';
import { isRetiredLoan } from '@analytics/loan-status';
import { collateralRow } from '@analytics/ltv-governor';

// The next 24 months: what expires, matures, renews or wears out, month by month. Read-only; it feeds no
// governor, score or model. Annual rent, a loan balance, a premium and a repair estimate are different kinds
// of number, so nothing here ever adds one kind to another.

/** Full months after the current one, so a date 24 months from today is always inside. */
export const OUTLOOK_MONTHS = 24;
/** A tenant with this much of its property's rent, ending near a loan's maturity, weighs on the refinance. */
export const LARGE_LEASE_SHARE = 0.2;
export const PRESSURE_MONTHS = 6;

export type OutlookKind = 'lease' | 'loan' | 'insurance' | 'capital';

export interface OutlookItem {
  id: string;
  kind: OutlookKind;
  /** YYYY-MM-DD, or YYYY for capital: the reports state a year and no month is assigned. Null: no date. */
  when: string | null;
  property: string;
  name: string;
  /** Contract annual rent, today's loan balance, the premium, or the consultant's estimate. Null: unreadable. */
  amount: number | null;
  /** What is unusual about this item, in words. */
  note: string | null;
  entityId: string | null;
}

export interface MaturingLoan {
  id: string;
  name: string;
  /** Null: the workbook's collateral matches no single property, so its leases cannot be found. */
  property: string | null;
  maturity: string;
  balance: number | null;
  /** Contract annual rent at the property ending within PRESSURE_MONTHS of the maturity, either side. */
  rentEnding: number | null;
  shareOfRent: number | null;
  /** The tenant with the most of that rent, all its suites together, and when its first lease ends. */
  largest: { tenant: string; end: string; share: number } | null;
  /** 'unknown' when a large lease could be missing from the check; `why` says which. */
  pressure: 'yes' | 'no' | 'unknown';
  why: string | null;
}

export interface Outlook {
  /** YYYY-MM: the current month, then OUTLOOK_MONTHS more. */
  months: string[];
  /** The calendar years the window touches. */
  years: number[];
  timeline: OutlookItem[];
  /** Date already passed: holdovers, lapsed policies, matured loans, repairs due in an earlier year. */
  passed: OutlookItem[];
  undated: OutlookItem[];
  /** Contract annual rent still under a dated lease: today, then after each month's expirations. */
  contracted: { month: string | null; rent: number }[];
  loans: MaturingLoan[];
  /** Left out by rule, so the page can say so. */
  affiliate: { count: number; balance: number; unread: number };
  cancelledPolicies: number;
}

/** Same day `n` months on, held to the end of a shorter month. */
export function addMonths(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  const last = new Date(Date.UTC(y, m - 1 + n + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + n, Math.min(d, last))).toISOString().slice(0, 10);
}

const monthEnd = (iso: string): string => addMonths(`${iso.slice(0, 7)}-31`, 0);

type Dated = Lease & { leaseEnd: string };

const tenantOf = (l: Lease): string => l.company ?? l.tenantName;
const sum = (ns: readonly number[]): number => ns.reduce((a, n) => a + n, 0);

/** One tenant's suites count together. */
function largestTenant(leases: readonly Lease[]): { tenant: string; rent: number; leases: Lease[] } | null {
  const by = new Map<string, Lease[]>();
  for (const l of leases) {
    const key = tenantOf(l).trim().toLowerCase();
    by.set(key, [...(by.get(key) ?? []), l]);
  }
  const all = [...by.values()].map((ls) => ({ tenant: tenantOf(ls[0]!), rent: sum(ls.map(contractAnnualRent)), leases: ls }));
  return all.sort((a, b) => b.rent - a.rent)[0] ?? null;
}

/** Null when the balance is not known: a cell the parser could not read, or $0 beside a payment or an LTV. */
const balanceOf = (l: Loan): number | null =>
  l.flags.some((f) => f.issue === UNREADABLE_BALANCE_ISSUE) || (l.absBalance === 0 && ((l.monthlyPmt ?? 0) !== 0 || (l.ltv ?? 0) !== 0)) ? null : l.absBalance;

/** The LTV verdicts' test: a loan with no lender typed is judged by its name. */
export const isAffiliate = (l: Loan): boolean => isAffiliateBorrowerLoan(l) || isAffiliateDebtPosition({ lender: l.lender, loan_name: l.name });

function loanNote(l: Loan): string | null {
  if (balanceOf(l) === null) return 'Balance is blank or $0 in the workbook';
  if (isImplausibleLoanBalance(l.absBalance, l.monthlyPmt)) return 'Balance looks too small; check the workbook';
  return null;
}

/**
 * @param capital Lifecycle lines from each property's current condition report, or null when that data is not
 *   available. The caller leaves out dated reports, by the same rule as the Property Condition page.
 * @param today YYYY-MM-DD.
 */
export function buildOutlook(s: PortfolioSnapshot, capital: readonly PcaLifecycleRow[] | null, today: string): Outlook {
  const firstDay = `${today.slice(0, 7)}-01`;
  const months = Array.from({ length: OUTLOOK_MONTHS + 1 }, (_, i) => addMonths(firstDay, i).slice(0, 7));
  const thisYear = Number(today.slice(0, 4));
  const lastMonth = months[months.length - 1]!;
  const years = [...new Set(months.map((m) => Number(m.slice(0, 4))))];

  const timeline: OutlookItem[] = [];
  const passed: OutlookItem[] = [];
  const undated: OutlookItem[] = [];
  const place = (item: OutlookItem): void => {
    if (item.when === null) undated.push(item);
    else if (item.when.length === 4 ? Number(item.when) < thisYear : item.when < today) passed.push(item);
    else if (item.when.length === 4 ? Number(item.when) <= years[years.length - 1]! : item.when.slice(0, 7) <= lastMonth) timeline.push(item);
  };

  const nameById = new Map(s.properties.map((p) => [p.id, p.name]));
  // A vacant suite's rent is an asking rent and its dates are not a tenancy.
  const leases = s.leases.filter((l) => l.status !== 'Vacant');
  for (const l of leases) {
    place({
      id: `lease-${l.id}`, kind: 'lease', when: l.leaseEnd,
      property: (l.propertyId === null ? undefined : nameById.get(l.propertyId)) ?? l.propertyKey,
      name: l.unit ? `${tenantOf(l)} · ${l.unit}` : tenantOf(l),
      amount: contractAnnualRent(l),
      note: l.leaseStart !== null && l.leaseStart > today ? 'Not started yet' : null,
      entityId: l.id,
    });
  }

  const owed = s.loans.filter((l) => l.direction === 'borrower' && !isRetiredLoan(l));
  const affiliates = owed.filter(isAffiliate);
  const external = owed.filter((l) => !isAffiliate(l));
  for (const l of external) {
    place({
      id: `loan-${l.id}`, kind: 'loan', when: l.isDemand ? null : l.maturity,
      property: collateralRow(l.collateralProperty, s.properties)?.name ?? l.collateralProperty ?? '—',
      name: l.name, amount: balanceOf(l), note: l.isDemand ? 'Payable on demand' : loanNote(l), entityId: l.id,
    });
  }

  const policies = s.insurance.filter((p) => p.status !== 'Cancelled');
  for (const p of policies) {
    place({
      id: `insurance-${p.id}`, kind: 'insurance', when: p.expires, property: p.property,
      name: p.coverage ?? 'Policy', amount: p.premium, note: p.premium === 0 ? 'Premium is $0 or blank in the workbook' : null, entityId: p.id,
    });
  }

  (capital ?? []).forEach((c, i) => {
    place({
      id: `capital-${c.reportId}-${i}`, kind: 'capital', when: c.dueYear === null ? null : String(c.dueYear),
      property: c.propertyLabel, name: c.system, amount: c.totalUsd,
      note: c.totalUsd === null ? 'No cost in the report' : c.dueYear === null && c.rulRaw ? `Report gives ${c.rulRaw} years left` : null,
      entityId: null,
    });
  });

  // A year sorts after its own months: it may fall in any of them.
  const key = (i: OutlookItem): string => (i.when === null ? '' : i.when.length === 4 ? `${i.when}-99` : i.when);
  const order = (a: OutlookItem, b: OutlookItem): number => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : (b.amount ?? 0) - (a.amount ?? 0));
  for (const list of [timeline, passed, undated]) list.sort(order);

  const dated = leases.filter((l): l is Dated => l.leaseEnd !== null && l.leaseEnd >= today);
  const startedBy = (l: Lease, day: string): boolean => l.leaseStart === null || l.leaseStart <= day;
  const contracted = [
    { month: null as string | null, rent: sum(dated.filter((l) => startedBy(l, today)).map(contractAnnualRent)) },
    ...months.map((month) => {
      // The first day after the month, so a lease ending on its last day has gone, as in the timeline.
      const next = addMonths(`${month}-01`, 1);
      return { month, rent: sum(dated.filter((l) => l.leaseEnd >= next && startedBy(l, next)).map(contractAnnualRent)) };
    }),
  ];

  const loans = external.flatMap((l): MaturingLoan[] => {
    if (l.isDemand || l.maturity === null || l.maturity < today || l.maturity.slice(0, 7) > lastMonth) return [];
    const property = collateralRow(l.collateralProperty, s.properties);
    const base = { id: l.id, name: l.name, maturity: l.maturity, balance: balanceOf(l) };
    const unknown = (why: string): MaturingLoan => ({ ...base, property: property?.name ?? null, rentEnding: null, shareOfRent: null, largest: null, pressure: 'unknown', why });
    if (property === null) return [unknown('The loan matches no property')];
    const here = leases.filter((x) => x.propertyId === property.id && startedBy(x, today));
    const total = sum(here.map(contractAnnualRent));
    if (total === 0) return [unknown('No rent on file for the property')];

    const from = addMonths(l.maturity, -PRESSURE_MONTHS);
    const day = addMonths(l.maturity, PRESSURE_MONTHS);
    // Six months after June 30 is the end of December, not the 30th.
    const to = l.maturity === monthEnd(l.maturity) ? monthEnd(day) : day;
    const ending = here.filter((x): x is Dated => x.leaseEnd !== null && x.leaseEnd >= from && x.leaseEnd <= to);
    const rentEnding = sum(ending.map(contractAnnualRent));
    const top = largestTenant(ending);
    const largest = top === null ? null : { tenant: top.tenant, share: top.rent / total, end: top.leases.map((x) => x.leaseEnd!).sort()[0]! };
    const found = { ...base, property: property.name, rentEnding, shareOfRent: rentEnding / total, largest };
    if (largest !== null && largest.share >= LARGE_LEASE_SHARE) return [{ ...found, pressure: 'yes', why: null }];
    // Month to month, so it may or may not still be there at the maturity.
    const loose = largestTenant(here.filter((x) => !ending.some((e) => e.id === x.id) && (x.leaseEnd === null || x.leaseEnd < today)));
    if (loose !== null && loose.rent / total >= LARGE_LEASE_SHARE) return [{ ...found, pressure: 'unknown', why: `${loose.tenant} has no current end date` }];
    if (leases.some((x) => x.propertyId === null)) return [{ ...found, pressure: 'unknown', why: 'Some leases match no property' }];
    return [{ ...found, pressure: 'no', why: null }];
  }).sort((a, b) => (a.maturity < b.maturity ? -1 : a.maturity > b.maturity ? 1 : 0));

  return {
    months, years, timeline, passed, undated, contracted, loans,
    affiliate: { count: affiliates.length, balance: sum(affiliates.map((l) => balanceOf(l) ?? 0)), unread: affiliates.filter((l) => balanceOf(l) === null).length },
    cancelledPolicies: s.insurance.length - policies.length,
  };
}

/** The items of one kind due in a month (YYYY-MM) or, for capital, a year (YYYY). */
export const itemsIn = (items: readonly OutlookItem[], kind: OutlookKind, period: string): OutlookItem[] =>
  items.filter((i) => i.kind === kind && i.when !== null && i.when.slice(0, period.length) === period);

export const totalOf = (items: readonly OutlookItem[]): number => sum(items.map((i) => i.amount ?? 0));
