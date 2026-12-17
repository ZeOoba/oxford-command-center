// server/warehouse/variance-periods.ts
//
// Pure date and period logic for the closed-deal variance extractor (doctrine v4.33; spec
// docs/superpowers/specs/2026-12-17-closed-deal-variance-loop-design.md, "Review marks" and
// "Period alignment"). No I/O.
//
// The ledger holds full calendar years (grain 'year') plus a YTD period, not trailing-12-month
// series. The doctrine wants "the 12 months ending at the review mark", which the ledger cannot
// give. selectActualPeriod therefore picks a full POST-close calendar year near the mark, reports
// the offset in months, and refuses rather than prorate, annualize a YTD, or stretch past 6 months.
import { isRealIsoDate } from '../../src/contracts/deal-baseline';

/** The doctrine's review marks, in months after close. */
export const REVIEW_MARK_MONTHS = [12, 24, 36] as const;
/** Furthest a full year's end may sit from the review mark before the comparison is refused. */
export const MAX_OFFSET_MONTHS = 6;

const DAYS_PER_MONTH = 30.4375;

export interface ReviewMark {
  months: (typeof REVIEW_MARK_MONTHS)[number];
  date: string;
}

function assertIso(s: string, what: string): [number, number, number] {
  if (!isRealIsoDate(s)) throw new Error(`${what} must be a real YYYY-MM-DD date, got "${s}"`);
  return [Number(s.slice(0, 4)), Number(s.slice(5, 7)), Number(s.slice(8, 10))];
}

function pad(n: number, w = 2): string {
  return String(n).padStart(w, '0');
}

/** Add whole months to an ISO date. The day clamps to the target month's last day, never rolls over. */
export function addMonths(iso: string, months: number): string {
  const [y, m, d] = assertIso(iso, 'date');
  const idx = y * 12 + (m - 1) + months;
  const ty = Math.floor(idx / 12);
  const tm = (idx % 12 + 12) % 12; // 0-based
  const lastDay = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
  return `${pad(ty, 4)}-${pad(tm + 1)}-${pad(Math.min(d, lastDay))}`;
}

export interface ReviewMarks {
  crossed: ReviewMark[];
  /** The latest mark on or before the as-of date; null before the first mark. */
  latest: ReviewMark | null;
  /** The first mark after the as-of date; null once the 36-month mark is crossed. */
  next: ReviewMark | null;
}

/** 12/24/36-month marks after close, split by an as-of date. A mark is crossed ON its anniversary. */
export function reviewMarks(closeDate: string, asOf: string): ReviewMarks {
  assertIso(closeDate, 'close date');
  assertIso(asOf, 'as-of date');
  const marks: ReviewMark[] = REVIEW_MARK_MONTHS.map((months) => ({ months, date: addMonths(closeDate, months) }));
  const crossed = marks.filter((m) => m.date <= asOf);
  const next = marks.find((m) => m.date > asOf) ?? null;
  return { crossed, latest: crossed.at(-1) ?? null, next };
}

export interface LedgerPeriodRef {
  period: string;
  grainHint: string | null;
}

export type PeriodSelection =
  | { ok: true; period: string; offsetMonths: number; label: string }
  | { ok: false; reason: string };

function daysBetween(fromIso: string, toIso: string): number {
  const [fy, fm, fd] = assertIso(fromIso, 'date');
  const [ty, tm, td] = assertIso(toIso, 'date');
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86_400_000);
}

function offsetLabel(period: string, offset: number): string {
  const signed = offset < 0 ? `${offset}` : offset > 0 ? `+${offset}` : '0';
  return `FY${period} (offset ${signed} mo from mark)`;
}

/**
 * Choose the ledger year to stand in for "the 12 months ending at the review mark".
 * Eligible: grain 'year', a four-digit period, starting on/after the close date (a pre-close or
 * partial first year is not post-close actuals) and ended by the as-of date. Nearest year end to the
 * mark wins; an exact tie goes to the earlier year so row order never changes the answer.
 */
export function selectActualPeriod(args: {
  closeDate: string;
  markDate: string;
  asOf: string;
  periods: readonly LedgerPeriodRef[];
}): PeriodSelection {
  const { closeDate, markDate, asOf, periods } = args;
  assertIso(closeDate, 'close date');
  assertIso(markDate, 'mark date');
  assertIso(asOf, 'as-of date');

  const eligible = periods
    .filter((p) => p.grainHint === 'year' && /^\d{4}$/.test(p.period))
    .filter((p) => `${p.period}-01-01` >= closeDate && `${p.period}-12-31` <= asOf)
    .map((p) => {
      const days = daysBetween(markDate, `${p.period}-12-31`);
      return { period: p.period, days, offsetMonths: Math.round(days / DAYS_PER_MONTH) };
    })
    // Rank and cut off on raw days, not rounded months: rounding let 6.47 months pass as "-6" and
    // turned a 183-vs-182-day gap into a tie.
    .sort((a, b) => Math.abs(a.days) - Math.abs(b.days) || a.period.localeCompare(b.period));

  const best = eligible[0];
  if (!best) {
    return { ok: false, reason: 'no full post-close year in the ledger (a year must start on/after close and end by the as-of date)' };
  }
  if (Math.abs(best.days) > MAX_OFFSET_MONTHS * DAYS_PER_MONTH) {
    return {
      ok: false,
      reason: `nearest full year FY${best.period} is more than ${MAX_OFFSET_MONTHS} months from the review mark (offset ${best.offsetMonths} mo)`,
    };
  }
  // Re-assert: a deliberate 0 is "0", never "-0".
  const offset = best.offsetMonths === 0 ? 0 : best.offsetMonths;
  return { ok: true, period: best.period, offsetMonths: offset, label: offsetLabel(best.period, offset) };
}
