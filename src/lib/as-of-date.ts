// src/lib/as-of-date.ts
//
// The one reading of a balance's as-of date, shared by the report parsers, the request body, the overlay loader
// and the overlay check, so they cannot disagree. The date decides whether an older report may replace a balance.

/**
 * The date a value states, or null when it states none: YYYY-MM-DD (alone or with a UTC time ending in Z) or
 * M/D/YYYY, a real calendar day in 2000-2099. A day alone is midnight UTC in both forms. `Date` alone is too
 * forgiving: it reads 2026-02-31 as March 3 and '45000' as the year 45000, and M/D/YYYY or a time without a
 * zone in local time.
 */
export function parseAsOfDate(v: unknown): Date | null {
  const d = calendarDay(v);
  return d !== null && inRange(d) ? d : null;
}

/** The same reading, for any four-digit year. */
function calendarDay(v: unknown): Date | null {
  if (v instanceof Date) return v;
  if (typeof v !== 'string') return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})(T.+Z)?$/.exec(v);
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(v);
  const [y, m, d] = (iso ? [iso[1], iso[2], iso[3]] : us ? [us[3], us[1], us[2]] : []).map(Number);
  if (y === undefined || m === undefined || d === undefined) return null;
  const date = iso?.[4] ? new Date(v) : new Date(Date.UTC(y, m - 1, d));
  return date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? date : null;
}

/** Whether a date's UTC day, whatever its time, has yet to begin anywhere on Earth; the first time zone is UTC+14.
 *  A report dated ahead would outrank every genuine report until that day came. */
export function isFutureDay(d: Date, now: number = Date.now()): boolean {
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - 14 * 3_600_000 > now;
}

/** The future day a value states (YYYY-MM-DD), or null. Years after 2099 count: a mistyped 2206 is a day ahead too. */
export function futureDay(v: unknown, now?: number): string | null {
  const d = calendarDay(v);
  return d !== null && isFutureDay(d, now) ? d.toISOString().slice(0, 10) : null;
}

/** Whether a value is a date a report can have: one parseAsOfDate reads, and not in the future. */
export function isReportDate(v: unknown, now?: number): boolean {
  const d = parseAsOfDate(v);
  return d !== null && !isFutureDay(d, now);
}

/** False for an invalid Date too (its year is NaN). */
function inRange(d: Date): boolean {
  const y = d.getUTCFullYear();
  return y >= 2000 && y <= 2099;
}
