import type { Loan, PortfolioSnapshot } from '../contracts/index';
import { ALERT_THRESHOLDS } from '@analytics/index';
import { contractAnnualRent } from '@analytics/lease-rent';
import { isRetiredLoan } from '@analytics/loan-status';
import { isAffiliate } from './outlook';
import { DAY_MS } from '@/lib/time-constants';
const daysBetween = (isoTarget: string, isoFrom: string): number =>
  Math.round((new Date(isoTarget).getTime() - new Date(isoFrom).getTime()) / DAY_MS);

export type CalendarEventType = 'lease-expiry' | 'escalation' | 'loan-maturity' | 'insurance-renewal';
export type CalendarUrgency = 'critical' | 'warning' | 'normal';
export type CalendarEntityType = 'lease' | 'loan' | 'insurance';

export interface DatedEvent {
  id: string;
  type: CalendarEventType;
  entityType: CalendarEntityType;
  entityId: string;
  title: string; // primary label (tenant / loan / property)
  subtitle: string; // secondary context (property·unit / balance / coverage)
  date: string; // ISO YYYY-MM-DD
  daysToDate: number; // signed — negative is overdue
  monthKey: string; // YYYY-MM, for grouping
  urgency: CalendarUrgency;
  amount: number | null; // rent / balance / premium, for display
}

/** Critical < leaseCriticalDays (incl. overdue), Warning < leaseWarningDays, else normal. Single-sourced. */
function urgencyOf(daysToDate: number): CalendarUrgency {
  if (daysToDate < ALERT_THRESHOLDS.leaseCriticalDays) return 'critical';
  if (daysToDate < ALERT_THRESHOLDS.leaseWarningDays) return 'warning';
  return 'normal';
}

/** Who owes whom, so money coming in is never read as a payoff to fund. */
function loanSubtitle(l: Loan): string {
  if (l.direction === 'lender') return 'loan maturity · owed to Oxford';
  if (l.direction === 'internal') return 'loan maturity · between Oxford entities';
  return isAffiliate(l) ? "loan maturity · owed to Oxford's own lending entity" : 'loan maturity';
}

/**
 * The portfolio-wide actionable date calendar over a forward horizon (default 12 months).
 * Folds lease expirations + escalations, loan maturities, and insurance renewals into one
 * date-sorted stream. Overdue items (expired leases/policies — i.e. open obligations) are kept;
 * future events beyond the horizon and past-only escalations are dropped. Dates nobody has to act on
 * are left out: vacant suites, paid-off loans and cancelled policies (the Outlook's rules).
 *
 * @param referenceDate Optional day-count reference (YYYY-MM-DD). Every daysToDate here is a
 *   "N from now" figure, so the Calendar surface passes the run date; defaults to `s.meta.asOf`
 *   (the workbook data date) for backward compatibility.
 */
export function portfolioCriticalDates(
  s: PortfolioSnapshot,
  horizonMonths = 12,
  referenceDate?: string,
): DatedEvent[] {
  const asOf = referenceDate ?? s.meta.asOf;
  const horizonDays = Math.round(horizonMonths * 30.4375);
  const within = (days: number) => days <= horizonDays;
  const out: DatedEvent[] = [];

  for (const l of s.leases) {
    if (l.status === 'Vacant') continue;
    const tenant = l.company ?? l.tenantName;
    const where = `${l.propertyKey}${l.unit ? ` · ${l.unit}` : ''}`;
    if (l.leaseEnd) {
      const d = daysBetween(l.leaseEnd, asOf);
      if (within(d)) {
        out.push({
          id: `lease-expiry-${l.id}`, type: 'lease-expiry', entityType: 'lease', entityId: l.id,
          title: tenant, subtitle: where, date: l.leaseEnd, daysToDate: d,
          monthKey: l.leaseEnd.slice(0, 7), urgency: urgencyOf(d), amount: contractAnnualRent(l),
        });
      }
    }
    if (l.escalationDate) {
      const d = daysBetween(l.escalationDate, asOf);
      if (d >= 0 && within(d)) {
        out.push({
          id: `escalation-${l.id}`, type: 'escalation', entityType: 'lease', entityId: l.id,
          title: tenant, subtitle: `${where} · escalation`, date: l.escalationDate, daysToDate: d,
          monthKey: l.escalationDate.slice(0, 7), urgency: urgencyOf(d), amount: contractAnnualRent(l),
        });
      }
    }
  }

  for (const ln of s.loans) {
    if (ln.isDemand || !ln.maturity || isRetiredLoan(ln)) continue;
    const d = daysBetween(ln.maturity, asOf);
    if (within(d)) {
      out.push({
        id: `loan-maturity-${ln.id}`, type: 'loan-maturity', entityType: 'loan', entityId: ln.id,
        title: ln.name, subtitle: loanSubtitle(ln), date: ln.maturity, daysToDate: d,
        monthKey: ln.maturity.slice(0, 7), urgency: urgencyOf(d), amount: ln.absBalance,
      });
    }
  }

  for (const p of s.insurance) {
    if (!p.expires || p.status === 'Cancelled') continue;
    const d = daysBetween(p.expires, asOf);
    if (within(d)) {
      out.push({
        id: `insurance-renewal-${p.id}`, type: 'insurance-renewal', entityType: 'insurance', entityId: p.id,
        title: p.property, subtitle: p.coverage ?? 'coverage', date: p.expires, daysToDate: d,
        monthKey: p.expires.slice(0, 7), urgency: urgencyOf(d), amount: p.premium,
      });
    }
  }

  return out.sort((a, b) => a.daysToDate - b.daysToDate);
}

export interface CriticalDateKpis {
  overdue: number; // date already passed (holdover / lapsed renewals, expired policies)
  critical: number; // 0–59d upcoming
  warning: number; // 60–179d upcoming
  thisQuarter: number; // 0–89d upcoming
  next12mo: number; // total in the horizon (incl. overdue)
}

export function criticalDateKpis(events: DatedEvent[]): CriticalDateKpis {
  let overdue = 0;
  let critical = 0;
  let warning = 0;
  let thisQuarter = 0;
  for (const e of events) {
    if (e.daysToDate < 0) { overdue += 1; continue; }
    if (e.daysToDate < ALERT_THRESHOLDS.leaseCriticalDays) critical += 1;
    else if (e.daysToDate < ALERT_THRESHOLDS.leaseWarningDays) warning += 1;
    if (e.daysToDate < 90) thisQuarter += 1;
  }
  return { overdue, critical, warning, thisQuarter, next12mo: events.length };
}
