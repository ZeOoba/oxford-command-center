// server/warehouse/lease-obligation-dates.ts
//
// Deterministic date math. Never an LLM: a notice deadline is arithmetic, and arithmetic that is
// occasionally wrong is worse than no calendar at all. All dates are ISO YYYY-MM-DD in UTC.
import type { NoticePeriod, RentStep } from './lease-fact-fields';

const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseIso(iso: string): Date {
  if (!ISO_RE.test(iso)) throw new Error(`date must be YYYY-MM-DD, got: ${iso}`);
  const y = Number(iso.slice(0, 4));
  const m = Number(iso.slice(5, 7));
  const d = Number(iso.slice(8, 10));
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1) throw new Error(`invalid calendar date: ${iso}`);
  return dt;
}

function toIso(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function addDays(iso: string, days: number): string {
  const d = parseIso(iso);
  d.setUTCDate(d.getUTCDate() + days);
  return toIso(d);
}

/** Months and years are calendar months, as a lease means them: converting to days can land days late. */
export function noticeDeadline(expiration: string, notice: NoticePeriod): string {
  if (!Number.isInteger(notice.count) || notice.count <= 0) {
    throw new Error(`notice period must be a positive integer, got: ${notice.count}`);
  }
  if (notice.unit === 'days') return addDays(expiration, -notice.count);
  const d = parseIso(expiration);
  const months = notice.unit === 'years' ? notice.count * 12 : notice.count;
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - months + 1, 0)).getUTCDate();
  return toIso(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - months, Math.min(d.getUTCDate(), lastDay))));
}

/** Weekend-only adjustment. Federal holidays are deliberately NOT modelled: a lease's notice
 *  provision rarely tracks them, and a wrong holiday calendar would move a date that matters. */
export function previousBusinessDay(iso: string): string {
  const d = parseIso(iso);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() - 1);
  return toIso(d);
}

export function nextBusinessDay(iso: string): string {
  const d = parseIso(iso);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() + 1);
  return toIso(d);
}

/** One schedule from several, oldest document first. A later document replaces only the dates it covers. */
export function mergeSchedules(schedules: RentStep[][]): RentStep[] {
  return schedules.reduce<RentStep[]>((current, next) => {
    const from = next.map((s) => s.from).sort()[0];
    const to = next.map((s) => s.to).sort().at(-1);
    if (!from || !to) return current;
    const kept = current.flatMap((s) => [
      ...(s.from < from ? [{ ...s, to: s.to < from ? s.to : addDays(from, -1) }] : []),
      ...(s.to > to ? [{ ...s, from: s.from > to ? s.from : addDays(to, 1) }] : []),
    ]);
    return [...kept, ...next].sort((a, b) => a.from.localeCompare(b.from));
  }, []);
}

/** Whether the steps run without a gap up to this date. If not, a rent bump may be missing. */
export function coversThrough(steps: RentStep[], end: string): boolean {
  const last = steps.at(-1);
  return last !== undefined && last.to >= end && steps.every((s, i) => i === 0 || addDays(steps[i - 1]!.to, 1) === s.from);
}

export interface FactRef {
  value: unknown;
  factId: string;
}
export interface BuildInput {
  /** The controlling, verified fact for each field. */
  facts: Record<string, FactRef>;
  /** The steps of the one document that sets the whole rent and term, in date order. Absent when there is none. */
  rentSteps?: { steps: RentStep[]; factId: string };
}
export interface ObligationDraft {
  kind: string;
  responsibleParty: 'landlord' | 'tenant' | 'shared' | 'unknown';
  triggerDate: string;
  dueDate: string;
  recurrence: string | null;
  sourceFactIds: string[];
}

export function buildObligations({ facts, rentSteps }: BuildInput): ObligationDraft[] {
  const out: ObligationDraft[] = [];
  const expiration = facts.expiration_date;
  const notice = facts.renewal_notice;
  if (!expiration) return out;
  const end = String(expiration.value);

  if (notice) {
    out.push({
      kind: 'renewal_notice',
      responsibleParty: 'tenant', // the tenant exercises; the landlord must know the window
      triggerDate: end,
      // Backward off a weekend: a notice delivered late is a notice not given.
      dueDate: previousBusinessDay(noticeDeadline(end, notice.value as NoticePeriod)),
      recurrence: null,
      sourceFactIds: [expiration.factId, notice.factId],
    });
  }

  // Rent bumps come only from dated rent steps. The escalation clause is free text, and "flat",
  // "once, in year five" and "each January 1" cannot be told apart safely by pattern matching.
  rentSteps?.steps.forEach((step, i) => {
    const previous = rentSteps.steps[i - 1];
    if (!previous || previous.annualRent === step.annualRent) return;
    out.push({
      kind: 'escalation',
      responsibleParty: 'landlord', // the landlord must bill it — this is the leakage point
      triggerDate: step.from,
      dueDate: nextBusinessDay(step.from),
      recurrence: null,
      sourceFactIds: [expiration.factId, rentSteps.factId],
    });
  });

  return out;
}
