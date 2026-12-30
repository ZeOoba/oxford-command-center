// server/warehouse/sell-call-grading.ts
// How a Sell call is graded (rulings 2026-12-29): it was right if the property's NOI/SF is still in the
// bottom quarter of its peers two full years later, and a person approves every grade.
//
// This file only SUGGESTS a grade and shows what it rests on. The books cannot prove the comparison is
// fair: there is no sale date on file, and a file's Jan 1 to Dec 31 dates may come from its name. So
// nothing here is ever written as an outcome; that happens only when a person records it
// (calibration.ts resolveManualOutcome).
//
// Peers and the quarter are the ones the score engine uses to make the call: same accounting basis,
// operating real estate, rankProperties' cutoffs.
import type { SellReview } from '../../src/contracts/warehouse';
import type { WarehouseDb } from './db';
import { rankProperties } from './benchmarks';
import { fullCalendarYears, isOperatingRealEstate } from './metrics';
import type { PeriodMetrics } from './metrics';

/** Fewer ranked properties than this and "bottom quarter" says nothing.
 *  Same threshold as the small-cohort flag (benchmarks.ts smallSample, calibration.ts SMALL_COHORT_N). */
const MIN_PEER_GROUP = 3;

/** isSellCall as SQL over a calibration_verdict alias. Always 0 or 1, never NULL. */
export function sellCallSql(alias: string): string {
  return `(${alias}.subject_kind = 'property' AND ${alias}.verdict_kind || ':' || COALESCE(${alias}.predicted_band, '')`
    + ` IN ('capital-action-v2:sell', 'capital-action:disposition-candidate'))`;
}

/** A building that could belong to a peer group (property_master; the solar royalty is not a building). */
interface Building {
  id: string;
  active: boolean;
  /** Expected to have a P&L. False for lease-run properties, which keep none. */
  keepsBooks: boolean;
  acquired: string | null;
  /** What is on file as the purchase date, when it is not a YYYY-MM-DD date. */
  unreadableDate: string | null;
}

const FULL_DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?=$|[T ])/;

/** Everything a Sell is reviewed on, read once per call. */
export interface SellBooks {
  buildings: Building[];
  metrics: PeriodMetrics[];
  /** The metrics whose books are dated Jan 1 to Dec 31. */
  fullYear: PeriodMetrics[];
}

export function loadSellBooks(db: WarehouseDb, metrics: PeriodMetrics[]): SellBooks {
  const rows = db.prepare(`
    SELECT id, ownership_status AS status, financial_mode AS mode, acquisition_date AS acquired
    FROM property_master WHERE LOWER(COALESCE(asset_class, '')) <> 'solar' ORDER BY id
  `).all() as Array<{ id: string; status: string; mode: string; acquired: string | null }>;
  const full = fullCalendarYears(db);
  return {
    buildings: rows.map((r) => {
      const raw = r.acquired?.trim() || null;
      const acquired = raw === null ? null : FULL_DATE.exec(raw)?.[0] ?? null;
      return {
        id: r.id, active: r.status === 'active', keepsBooks: r.mode === 'pnl', acquired,
        unreadableDate: acquired === null ? raw : null,
      };
    }),
    metrics,
    fullYear: metrics.filter((m) => full.has(`${m.propertyId}|${m.period}`)),
  };
}

const yearOf = (m: PeriodMetrics): number => Number(m.period.slice(0, 4));

/** Bought after the year began, so it has no full year to compare, whatever its file says. */
const joinedAfter = (b: Building | undefined, year: number): boolean =>
  b !== undefined && b.acquired !== null && b.acquired > `${year}-01-01`;

const dateProblem = (b: Building): string => `${b.id}: purchase date "${b.unreadableDate}" is not a full date`;

/** Why another building leaves the comparison for `year` incomplete, or null. */
function gapReason(b: Building, books: SellBooks, basis: string, year: number): string | null {
  if (joinedAfter(b, year)) return null;
  const full = books.fullYear.find((m) => m.propertyId === b.id && m.period === String(year));
  if (full) {
    if (full.basis === 'unknown') return `${b.id}: its ${year} books do not say cash or accrual`;
    if (full.basis !== basis) return null;
    if (!isOperatingRealEstate(full)) return `${b.id}: no square footage on file`;
    return b.unreadableDate === null ? null : dateProblem(b);
  }
  const years = books.metrics.filter((m) => m.propertyId === b.id).map(yearOf);
  if (b.active && b.keepsBooks && b.unreadableDate !== null) return dateProblem(b);
  const expected = b.active && b.keepsBooks
    // No purchase date on file and its first books are later: it joined later.
    ? b.acquired !== null || years.length === 0 || years.some((y) => y <= year)
    // Sold, or no longer keeping books: expected if it reported into the year.
    : years.includes(year) || books.fullYear.some((m) => m.propertyId === b.id && yearOf(m) === year - 1);
  if (!expected) return null;
  return `${b.id}: no full-year ${year} books${b.active ? '' : ' (no longer owned)'}`
    + (b.acquired === null && years.length === 0 ? ', and no purchase date on file' : '');
}

/**
 * The review of one Sell on the full-year books for `year`, or null while books are still to come: its
 * own or a peer's are missing and no property has full-year books for a later year yet. A review with
 * `problems` carries no suggestion.
 */
export function reviewSellCall(books: SellBooks, propertyId: string, year: number): SellReview | null {
  const inYear = books.fullYear.filter((m) => m.period === String(year));
  const own = inYear.find((m) => m.propertyId === propertyId);
  const building = new Map(books.buildings.map((b) => [b.id, b]));
  const self = building.get(propertyId);

  const gaps = own && own.basis !== 'unknown'
    ? books.buildings.flatMap((b) => (b.id === propertyId ? [] : gapReason(b, books, own.basis, year) ?? []))
    : [];
  if ((!own || gaps.length > 0) && !books.fullYear.some((m) => yearOf(m) > year)) return null;

  const problems: string[] = [];
  if (!own) problems.push(`${propertyId}: no full-year ${year} books`);
  if (own?.basis === 'unknown') problems.push(`${propertyId}: its ${year} books do not say cash or accrual`);
  if (own && !isOperatingRealEstate(own)) problems.push(`${propertyId}: no square footage on file`);
  if (self && !self.active) problems.push(`${propertyId}: no longer owned, so its ${year} books may cover part of the year`);
  if (joinedAfter(self, year)) problems.push(`${propertyId}: bought ${self!.acquired}, after ${year} began`);
  if (self && self.unreadableDate !== null) problems.push(dateProblem(self));
  problems.push(...gaps);

  // Whole cents over whole hundredths of a square foot: float noise in the sum is gone, and equal ratios
  // of whole numbers divide to the same float, so an exact tie stays a tie whatever the building sizes.
  const comparable = own === undefined || own.basis === 'unknown' ? [] : inYear
    .filter((m) => m.basis === own.basis && isOperatingRealEstate(m)
      && (m.propertyId === propertyId || !joinedAfter(building.get(m.propertyId), year)))
    .map((m) => ({ ...m, noiPerSf: Math.round(m.noi * 100) / Math.round(m.rentableSf! * 100) }));
  const ranking = rankProperties(comparable, String(year), 'noiPerSf');
  if (own && own.basis !== 'unknown' && ranking.length < MIN_PEER_GROUP) {
    problems.push(`only ${ranking.length} comparable properties on ${own.basis} books`);
  }
  const mine = ranking.find((r) => r.propertyId === propertyId);
  return {
    year: String(year),
    basis: own?.basis ?? null,
    suggestedHit: problems.length > 0 || !mine || mine.quartile === null ? null : mine.quartile === 4 ? 1 : 0,
    noiPerSf: mine?.value ?? null,
    peers: ranking.map((r) => ({
      propertyId: r.propertyId, noiPerSf: r.value, noLongerOwned: building.get(r.propertyId)?.active === false,
    })),
    problems,
  };
}
