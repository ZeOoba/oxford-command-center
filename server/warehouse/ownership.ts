// server/warehouse/ownership.ts
// How long a property has been owned, as far as property_master can say. Shared by the score engine (no
// Sell call before the first full calendar year, ruling 2026-12-30), by Sell grading and by the automatic
// grader, so all three read a purchase date the same way.

const FULL_DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?=$|[T ])/;

export interface PurchaseDate {
  /** YYYY-MM-DD, or null when none is on file or it cannot be read. */
  date: string | null;
  /** What is on file, when it is not a YYYY-MM-DD date. */
  unreadable: string | null;
}

export function readPurchaseDate(raw: string | null | undefined): PurchaseDate {
  const text = raw?.trim() || null;
  const date = text === null ? null : FULL_DATE.exec(text)?.[0] ?? null;
  return { date, unreadable: date === null ? text : null };
}

/** The first calendar year owned from January 1. */
export function firstFullYear(date: string): number {
  const year = Number(date.slice(0, 4));
  return date.slice(4) === '-01-01' ? year : year + 1;
}

/** Why the file does not show `year` as a full year of ownership, or null when it does.
 *  - 'not-shown': bought during or after it. Without a readable purchase date, no books from an earlier year.
 *  - 'part-year-books': the first full year, on books that do not run January to December. Without a
 *    readable purchase date any year may be that first one, so one full year of books up to `year` is needed.
 *  A property owned since an earlier full year is not asked about its books. `isFull` answers for this
 *  property's years, by the dates of the imported file (fullCalendarYears). */
export function ownershipGap(
  purchased: string | null | undefined, year: number, bookYears: number[], isFull: (year: number) => boolean,
): 'not-shown' | 'part-year-books' | null {
  const { date } = readPurchaseDate(purchased);
  if (date !== null) {
    const first = firstFullYear(date);
    if (first > year) return 'not-shown';
    return first === year && !isFull(year) ? 'part-year-books' : null;
  }
  if (!bookYears.some((y) => y < year)) return 'not-shown';
  return bookYears.some((y) => y <= year && isFull(y)) ? null : 'part-year-books';
}
