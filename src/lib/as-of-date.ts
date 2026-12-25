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
  if (v instanceof Date) return inRange(v) ? v : null;
  if (typeof v !== 'string') return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})(T.+Z)?$/.exec(v);
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(v);
  const [y, m, d] = (iso ? [iso[1], iso[2], iso[3]] : us ? [us[3], us[1], us[2]] : []).map(Number);
  if (y === undefined || m === undefined || d === undefined) return null;
  const date = iso?.[4] ? new Date(v) : new Date(Date.UTC(y, m - 1, d));
  return inRange(date) && date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? date : null;
}

/** False for an invalid Date too (its year is NaN). */
function inRange(d: Date): boolean {
  const y = d.getUTCFullYear();
  return y >= 2000 && y <= 2099;
}
