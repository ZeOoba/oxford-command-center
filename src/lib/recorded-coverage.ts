// src/lib/recorded-coverage.ts
//
// Display-time verdicts for the recorded county sales shown beside a deal's comps. DISPLAY-ONLY and pure: nothing
// here feeds scoring, capital allocation or the cap-rate scatter.
//
// A cached CompSet stores the RAW coverage facts (county, status, run date, the monitor's notes). STALE,
// future-dated and the 18-month window are derived HERE, with `today` injected, every time the set is rendered,
// so a cache entry ages instead of freezing the verdict it had on the day it was fetched.
import type { CompSet, RecordedCoverage, SaleComp } from '../contracts/comps';

/** A coverage row older than this reads as a stale feed (the monitor runs weekly). */
export const COVERAGE_STALE_DAYS = 14;
/** Recorded comps older than this are not surfaced for a deal. */
export const RECORDED_WINDOW_MONTHS = 18;

const isoDay = (s: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
export const daysBetween = (a: string, b: string): number => Math.floor((Date.parse(b) - Date.parse(a)) / 86_400_000);

/** `iso` minus `months`, clamped to month end (Aug 31 minus 18 months is Feb 28, not Mar 3). */
export function monthsBack(iso: string, months: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d.toISOString().slice(0, 10);
}

/**
 * The verdict to SHOW for one stored coverage fact, as of `today` (YYYY-MM-DD).
 *  - A run date later than today is never trusted: WARN (ERROR stays ERROR).
 *  - A stored OK older than COVERAGE_STALE_DAYS reads STALE; any older row says how long ago it ran.
 *  - Anything else keeps its stored status.
 * Entries with no run date (NOT MONITORED, the server's own "could not read the warehouse" note) and legacy cached
 * entries whose verdict was already derived at fetch time (no `notes` key, status other than OK) are returned as stored.
 * A legacy OK carries a run date and no notes, so it ages like a new entry.
 */
export function displayCoverage(c: RecordedCoverage, today: string): RecordedCoverage {
  if (c.runDate === null || !isoDay(c.runDate) || !isoDay(today)) return c;
  if (c.notes === undefined && c.status !== 'OK') return c;
  const base = c.notes?.trim() ?? '';
  const future = c.runDate > today;
  if (future) {
    return { ...c, status: c.status === 'ERROR' ? 'ERROR' : 'WARN', note: `Coverage run date ${c.runDate} is later than today; the verdict is not trusted.${base ? ` ${base}` : ''}` };
  }
  const age = daysBetween(c.runDate, today);
  if (age > COVERAGE_STALE_DAYS) {
    // The age is disclosed for every status; only an OK changes its badge to STALE (a stale WARN/ERROR is already a warning).
    return { ...c, status: c.status === 'OK' ? 'STALE' : c.status, note: `Coverage last ran ${c.runDate} (${age} days ago); recorded comps may be missing recent sales.${base ? ` ${base}` : ''}` };
  }
  return { ...c, note: c.status === 'OK' ? 'Coverage OK.' : base || `Coverage ${c.status}.` };
}

/** A recorded comp is shown only with a real price and a sale date inside [today - 18 months, today]. Web comps are untouched. */
export function isRecordedCompShown(c: Pick<SaleComp, 'basis' | 'price' | 'date'>, today: string): boolean {
  if (c.basis !== 'recorded') return true;
  if (c.price === null || c.price <= 0 || c.date === null || !isoDay(c.date) || !isoDay(today)) return false;
  return c.date >= monthsBack(today, RECORDED_WINDOW_MONTHS) && c.date <= today;
}

/** The comp set as it should render today: coverage verdicts re-derived, aged-out recorded comps dropped. */
export function forDisplay(set: CompSet, today: string): CompSet {
  const saleComps = set.saleComps.filter((c) => isRecordedCompShown(c, today));
  // A county feed that no longer has a visible recorded comp stops counting as a source (feed names come from mergeRecordedComps).
  const FEED = 'County recorded sale: ';
  const feedOf = (source: string): string => `${FEED}${source.slice(FEED.length).replace(/ [([].*$/, '')}`;
  const liveFeeds = new Set(saleComps.filter((c) => c.basis === 'recorded').map((c) => feedOf(c.source)));
  const sources = set.sources.filter((x) => !x.startsWith(FEED) || liveFeeds.has(x));
  return {
    ...set,
    saleComps,
    recordedCoverage: set.recordedCoverage.map((c) => displayCoverage(c, today)),
    sources,
  };
}
