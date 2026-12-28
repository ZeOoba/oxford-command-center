// server/ar/rent-manager-delinquency.ts
//
// Parser for the REAL Rent Manager "Delinquency (Detail)" export format ORA actually receives —
// an .xlsx workbook (NOT a PDF), one file per property or per portfolio, landing in
// `OneDrive - Oxford Capital Partners\Business\A.R. Reports\`. Confirmed against 5 of 8 live files
// there 2026-07-22 (1100 Rarig, 3034 Westerville, 3540 E 5th, 9620 State 350, Sepich Portfolio); the
// remaining 3 files are two OTHER distinct formats (a Yardi-style bucketed export and a 2-bucket
// "Northwood" variant) deliberately deferred to a follow-up — see the 2026-07-22 turn that
// discovered this mismatch. This is exactly the 'rent-manager-delinquency' format server/ar/ar-aging.ts
// already detects (from PDF-extracted text) and explicitly REFUSES to parse, citing: "Rent Manager
// 'Delinquency (Detail)' carries no aging buckets — arrears must be computed from per-charge dates (a
// separate increment)." This module is that increment, built for the real .xlsx shape, not a PDF.
//
// REPORT SHAPE (verified against 5 real files, 2026-07-22):
//   B1: "Delinquency (Detail)"
//   B2: "Property: {name}"  OR  "All Properties" (a portfolio-wide file, e.g. Sepich Portfolio)
//   B3: "Current tenants as of {MM/DD/YY}"  <- the file's own as-of date; MORE RELIABLE than a
//       filename-derived date (server/ar/ar-aging.ts's extractAsOfDateFromFilename), since it is
//       printed by the report itself rather than inferred from whatever the exporter named the file.
//   row with 'Tenant Name' in it: column headers (C=Tenant Name, D=Acct, F=Unit, H=Unit Type,
//       K=Rent Amount, L=Other Amount, M=Charge, P=Date, Q=Per Day Late)
//   Then repeating: a PROPERTY-HEADER row (col A only, e.g. "2000 Zettler Rd") -> one or more TENANT
//   BLOCKS -> a "Total Delinquent for Property:" row -> next property-header (or, for a
//   single-property file, straight to a "Report Summary" section that must be ignored entirely).
//
//   A TENANT BLOCK is: a first row carrying identity (Tenant Name/Acct/Unit/Unit Type) PLUS that
//   tenant's first charge (Charge type + Date + an amount in EITHER the Rent Amount OR Other Amount
//   column — never both), zero or more pure continuation charge rows (same amount/Charge/Date shape,
//   no identity columns), and a closing SUBTOTAL row (Rent Amount total + Other Amount total, NO
//   Charge/Date). Critically: **none of these rows carry an aging bucket** — every charge is a flat
//   dollar amount on a Date. This module computes (asOfDate - chargeDate) in days per charge and buckets
//   that charge's dollar amount into d30/d60/d90/d90plus, summing across a tenant's whole block. The
//   file's own subtotal row (Rent total + Other total) is used ONLY as a cross-check against the
//   summed buckets — never as the source of truth for the split, since the file doesn't state one.
//
// MULTI-PAGE "All tenants" EXPORTS (2026-10-13 .xls files, OI-415): the same report run for ALL tenants
// prints one page per property, and EVERY page repeats the title / "Property:" / "All tenants as of" /
// legend / column-header rows and ends in its own "Report Summary". So a Report Summary ends a page, not
// the file. A trailing "*" on a name marks a PAST tenant (pastTenant), which the caller must not treat
// like a current one: see past-tenants.ts.

import type ExcelJS from 'exceljs';
import type { ArAgingRow } from './ar-aging';
import { netCredits } from './net-credits';
import { futureDay, parseAsOfDate } from '../../src/lib/as-of-date';

/** One physical row's relevant columns, extracted from the worksheet — decoupled from ExcelJS so the
 *  actual parsing/bucketing logic below is pure and unit-testable with plain array fixtures. */
export interface RmDetailCell {
  /** Column A — populated ONLY on a property-header row (e.g. "2000 Zettler Rd") or a
   *  "Total Delinquent for Property:" / "Report Summary" marker row. */
  colA: string | null;
  tenantName: string | null; // column C
  rentAmount: number | null; // column K
  otherAmount: number | null; // column L
  charge: string | null; // column M
  date: Date | null; // column P
  unit?: string | null; // column F
  /** The amount printed on a "Total Delinquent for Property:" row; null/absent on every other row. */
  propertyTotal?: number | null;
}

/** Who the report was run for, from its own "All/Current tenants as of" line. An absent name on an
 *  'all' report means a zero balance; on a 'current' report it can also mean the tenant moved out owing. */
export type ReportAudience = 'all' | 'current';

/** One tenant block. `unit` and `pastTenant` are set only when the report carries them. `untied` marks a
 *  block whose signed charges miss its printed subtotal, or with an amount that has no date or charge name:
 *  its buckets are too low or wrong, so it must not be written. */
export interface RentManagerRow extends ArAgingRow {
  unit?: string;
  pastTenant?: true;
  untied?: true;
}

export interface PropertyTotalMismatch {
  property: string | null;
  computedTotal: number;
  /** Null when the property's rows end without a printed total (a truncated or changed layout). */
  reportedTotal: number | null;
}

export interface SubtotalMismatch {
  tenant: string;
  property: string | null;
  computedTotal: number;
  reportedTotal: number;
}

export interface RentManagerParseResult {
  rows: RentManagerRow[];
  /** Never null on a well-formed file, but a caller MUST check this — see the module doc above:
   *  without it, no per-charge age can be computed at all. */
  asOfDate: Date | null;
  /** Set when asOfDate could not be determined, or the sheet has no recognizable tenant blocks at
   *  all — never a silent empty result, matching server/ar/ar-aging.ts's ParseArResult contract. */
  unsupportedReason?: string;
  /** Per-tenant cross-check failures: the sum of this module's own computed buckets disagreed with
   *  the file's own printed subtotal for that tenant. Non-fatal (the computed buckets are still used
   *  — they are the only source with dates to bucket by), but surfaced so a human can investigate a
   *  parsing gap rather than trust a silently-wrong number. */
  subtotalMismatches: SubtotalMismatch[];
  /** Per-property cross-check of the signed charges against the printed "Total Delinquent for Property". Any entry means rows
   *  were missed or cut off, so the file cannot prove that an absent tenant paid. */
  propertyTotalMismatches: PropertyTotalMismatch[];
  /** Null only when parseRentManagerRows was called directly, without a worksheet to read it from. */
  audience: ReportAudience | null;
  /** Every property the file covers, in file order, including one with nobody delinquent. */
  properties: string[];
}

/** Round to the nearest cent. Real defect (2026-09-06 adversarial review, MEDIUM): a plain running
 *  float sum of per-charge amounts is sensitive to the ORDER those charges happen to be enumerated
 *  in the worksheet (classic float non-associativity — e.g. the same three charges summed
 *  234.56+400+100.30 vs 100.30+400+234.56 land on 734.8599999999999 vs 734.86).
 *  resolve-latest.ts's sameBuckets compares bucket vectors with `===`, so that last-ulp drift made
 *  an unchanged re-import of the same report look like two DIFFERENT totals and stranded the write
 *  behind a false ambiguousTies conflict. Round every bucket to the cent as soon as it's finalized —
 *  the same convention this module's own subtotal cross-check already applies (see `flush` below). */
function toCents(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Whole days between two dates, ignoring time-of-day (both inputs are already midnight-normalized
 *  Dates from ExcelJS date cells). Positive = date is BEFORE reference (i.e. how many days past due). */
function daysBefore(reference: Date, date: Date): number {
  const MS_PER_DAY = 24 * 60 * 60 * 1000;
  return Math.round((reference.getTime() - date.getTime()) / MS_PER_DAY);
}

/** Bucket semantics match ar-aging.ts's documented contract (d30=1-30, d60=31-60, d90=61-90,
 *  d90plus=90+), with the observed real-report convention of an inclusive "0-30" first bucket — a
 *  charge dated ON or shortly AFTER the as-of date (age <= 0, e.g. a same-day rent charge) is
 *  "current, not yet 30 days old", not omitted or negative-bucketed. */
type BucketKey = 'd30' | 'd60' | 'd90' | 'd90plus';
function bucketForAge(ageDays: number): BucketKey {
  if (ageDays <= 30) return 'd30';
  if (ageDays <= 60) return 'd60';
  if (ageDays <= 90) return 'd90';
  return 'd90plus';
}

/** Extract the as-of date from row 3's text, e.g. "Current tenants as of 07/15/26". Returns null
 *  (never throws) when the phrase is absent, malformed, or not a date parseAsOfDate accepts (13/45/26, or
 *  a mistyped year such as 2206, which would outrank every genuine report after it). */
export function parseAsOfDateFromText(text: string | null | undefined): Date | null {
  return parseAsOfDate(asOfDay(text));
}

/** The M/D/YYYY an as-of line states, whether or not a report can have that date. */
function asOfDay(text: string | null | undefined): string | null {
  const m = text?.match(/as of\s+(\d{1,2})\/(\d{1,2})\/(\d{2,4})/i);
  return m ? `${m[1]}/${m[2]}/${m[3]!.length === 2 ? `20${m[3]}` : m[3]}` : null;
}

/** The first future day (YYYY-MM-DD) a "... tenants as of" line states on any page, or null. Read apart from the
 *  parse, so a file that cannot be used for another reason as well is still known to be dated ahead. Only the line
 *  itself counts: a tenant or property name can hold a future date too (refute wf_d7631d20-68b). */
export function futureAsOfDay(ws: ExcelJS.Worksheet, now?: number): string | null {
  for (let r = 1; r <= (ws.rowCount || 0); r++) {
    for (let c = 1; c <= 5; c++) {
      const text = cellString(ws.getCell(r, c).value);
      const day = /^\s*(?:\S+\s+)?tenants\s+as of\b/i.test(text ?? '') ? futureDay(asOfDay(text), now) : null;
      if (day !== null) return day;
    }
  }
  return null;
}

/** The audience named on the as-of line, or null when it is neither "All tenants" nor "Current tenants". */
export function parseAudienceFromText(text: string | null | undefined): ReportAudience | null {
  const m = text?.match(/^\s*(all|current)\s+tenants\s+as of\b/i);
  return m ? (m[1]!.toLowerCase() as ReportAudience) : null;
}

const PAST_MARK_RE = /\s*\*\s*$/;

/** A refused parse: no rows, and the reason. */
function unsupported(unsupportedReason: string, asOfDate: Date | null = null): RentManagerParseResult {
  return { rows: [], asOfDate, unsupportedReason, subtotalMismatches: [], propertyTotalMismatches: [], audience: null, properties: [] };
}

const TOTAL_FOR_PROPERTY_RE = /^total delinquent for property/i;
const REPORT_SUMMARY_RE = /^report summary/i;

/**
 * Pure parse of an already-extracted row array (see the module doc above for the exact state
 * machine). No I/O — the ExcelJS worksheet walk lives in parseRentManagerWorksheet below.
 */
export function parseRentManagerRows(cells: readonly RmDetailCell[], asOfDate: Date | null): RentManagerParseResult {
  if (asOfDate === null) {
    return unsupported('Could not determine the report\'s "Current tenants as of" / "All tenants as of" date — cannot compute per-charge aging without it.');
  }

  const rows: RentManagerRow[] = [];
  const propertyTotalMismatches: PropertyTotalMismatch[] = [];
  const properties: string[] = [];
  const subtotalMismatches: SubtotalMismatch[] = [];
  let curProperty: string | null = null;
  let curTenant: string | null = null;
  let curTenantProperty: string | null = null;
  let curUnit: string | null = null;
  let curPast = false;
  let propertyStart = 0; // index into `rows` of the open property's first tenant
  let acc: Record<BucketKey, number> = { d30: 0, d60: 0, d90: 0, d90plus: 0 };

  // Signed sums, credits included, parallel to `rows`: the printed property total is net of credits while
  // a bucket is never negative, so comparing the buckets would report missing rows for every credit.
  const netTotals: number[] = [];
  let curNet = 0;
  let curIncomplete = false;

  function resetAcc(): void {
    curNet = 0;
    curIncomplete = false;
    acc = { d30: 0, d60: 0, d90: 0, d90plus: 0 };
  }

  /** Emit the currently-open tenant block as one ArAgingRow. No-op if no tenant is open. Called on
   *  every block boundary (subtotal row, next tenant, next property, end of sheet) so a tenant block
   *  missing its subtotal row (malformed export) still isn't silently dropped. */
  function flush(reportedTotal: number | null): void {
    if (curTenant === null) return;
    if (reportedTotal !== null) {
      // Signed: the printed subtotal is net of credits.
      const computedTotal = toCents(acc.d30 + acc.d60 + acc.d90 + acc.d90plus);
      // Float-safe: real exports carry cents, so compare to the nearest cent.
      if (Math.round((computedTotal - reportedTotal) * 100) !== 0) {
        subtotalMismatches.push({ tenant: curTenant, property: curTenantProperty, computedTotal, reportedTotal });
      }
    }
    const untied = curIncomplete || (reportedTotal !== null && Math.round((curNet - reportedTotal) * 100) !== 0);
    const [d90plus, d90, d60, d30] = netCredits([acc.d90plus, acc.d90, acc.d60, acc.d30]) as [number, number, number, number];
    rows.push({
      tenant: curTenant,
      property: curTenantProperty,
      d30,
      d60,
      d90,
      d90plus,
      ...(curUnit === null ? {} : { unit: curUnit }),
      ...(curPast ? { pastTenant: true as const } : {}),
      ...(untied ? { untied: true as const } : {}),
    });
    netTotals.push(curNet);
    curTenant = null;
    resetAcc();
  }

  /** Compare the open property's rows with its printed total. `undefined` = the caller's cells carry no
   *  totals at all (a plain-array caller), so there is nothing to compare. */
  function closeProperty(reportedTotal: number | null | undefined): void {
    const open = netTotals.slice(propertyStart);
    propertyStart = rows.length;
    if (reportedTotal === undefined || (open.length === 0 && reportedTotal === null)) return;
    const computedTotal = toCents(open.reduce((s, n) => s + n, 0));
    if (reportedTotal === null || Math.round((computedTotal - reportedTotal) * 100) !== 0) {
      propertyTotalMismatches.push({ property: curProperty, computedTotal, reportedTotal });
    }
  }
  const carriesTotals = cells.some((c) => c.propertyTotal !== undefined);
  const noTotal = carriesTotals ? null : undefined;

  for (const cell of cells) {
    if (REPORT_SUMMARY_RE.test(cell.colA ?? '')) {
      flush(null); // defensive — should already be closed by a subtotal row
      break; // portfolio-wide grand-total section; nothing after this is per-tenant data
    }
    if (TOTAL_FOR_PROPERTY_RE.test(cell.colA ?? '')) {
      flush(null); // defensive
      closeProperty(carriesTotals ? (cell.propertyTotal ?? null) : undefined);
      continue;
    }
    if (cell.colA !== null && cell.tenantName === null && cell.charge === null && cell.date === null && cell.rentAmount === null && cell.otherAmount === null) {
      // Property-group-header row (e.g. "2000 Zettler Rd") — only col A populated.
      flush(null); // defensive — close any block left open by a malformed prior section
      closeProperty(noTotal); // rows since the last printed total never got one
      curProperty = cell.colA;
      properties.push(cell.colA);
      continue;
    }
    if (cell.tenantName !== null) {
      // Starts (or restarts) a tenant block. Flush whatever was open first.
      flush(null); // defensive; a well-formed file always closed the prior block via its subtotal row
      // The "*" is the report's past-tenant marker, never part of the name.
      curPast = PAST_MARK_RE.test(cell.tenantName);
      curTenant = cell.tenantName.replace(PAST_MARK_RE, '');
      curUnit = cell.unit ?? null;
      curTenantProperty = curProperty;
      // Fall through: this row also carries the tenant's FIRST charge (real files combine both).
    }
    if (cell.charge !== null && cell.date !== null) {
      const raw = cell.rentAmount ?? cell.otherAmount ?? 0;
      const amount = Number.isFinite(raw) ? raw : 0; // one bad cell must not wipe its bucket
      curNet += amount;
      const age = daysBefore(asOfDate, cell.date);
      acc[bucketForAge(age)] += amount;
      continue;
    }
    if (cell.charge === null && cell.date === null && (cell.rentAmount !== null || cell.otherAmount !== null)) {
      // Subtotal row closing the currently-open tenant block.
      const reportedTotal = (cell.rentAmount ?? 0) + (cell.otherAmount ?? 0);
      flush(reportedTotal);
      continue;
    }
    // An amount with a charge but no date (or the reverse) cannot be aged; anything else is a stray blank row.
    if ((cell.rentAmount ?? 0) !== 0 || (cell.otherAmount ?? 0) !== 0) curIncomplete = true;
  }
  flush(null); // defensive end-of-sheet close, in case the last block had no subtotal row

  closeProperty(noTotal);

  return { rows, asOfDate, subtotalMismatches, propertyTotalMismatches, audience: null, properties };
}

// ─── ExcelJS adapter (thin — the actual parsing logic above is pure and takes no ExcelJS type) ────

function cellString(v: ExcelJS.CellValue): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v.trim() || null;
  if (typeof v === 'number') return String(v);
  if (v instanceof Date) return null; // a date cell has no string reading relevant here
  if (typeof v === 'object' && 'richText' in v) return v.richText.map((t) => t.text).join('').trim() || null;
  if (typeof v === 'object' && 'text' in v) return String((v as { text: unknown }).text).trim() || null;
  if (typeof v === 'object' && 'result' in v) return cellString((v as { result: ExcelJS.CellValue }).result);
  return null;
}

function cellNumber(v: ExcelJS.CellValue): number | null {
  if (typeof v === 'number') return v;
  if (typeof v === 'string') {
    const n = Number(v.replace(/[$,]/g, ''));
    return Number.isFinite(n) ? n : null;
  }
  if (typeof v === 'object' && v !== null && 'result' in v) return cellNumber((v as { result: ExcelJS.CellValue }).result);
  return null;
}

function cellDate(v: ExcelJS.CellValue): Date | null {
  if (v instanceof Date) return v;
  if (typeof v === 'object' && v !== null && 'result' in v) return cellDate((v as { result: ExcelJS.CellValue }).result);
  return null;
}

const TITLE = 'Delinquency (Detail)';

/** Detects the real report's title cell ('Delinquency (Detail)') anywhere in the first 3 rows —
 *  ORA's exports place it at B1, but this tolerates a shifted column without over-fitting to one
 *  exact coordinate. Returns false (never throws) for any other/unrecognized workbook. */
export function detectRentManagerDelinquencyDetail(ws: ExcelJS.Worksheet): boolean {
  for (let r = 1; r <= 3; r++) {
    for (let c = 1; c <= 5; c++) {
      if (cellString(ws.getCell(r, c).value) === TITLE) return true;
    }
  }
  return false;
}

interface ColumnMap {
  /** -1 when the sheet has no Unit column: the unit is an extra signal, never required. */
  unit: number;
  tenantName: number;
  rentAmount: number;
  otherAmount: number;
  charge: number;
  date: number;
}

/** Locates the header row (containing 'Tenant Name') and each named column's index within it,
 *  rather than hardcoding fixed column letters — cheap insurance against a future export-config
 *  change shifting a column, since (unlike the PDF-text-based Yardi/AppFolio parsers) an Excel file
 *  gives real cell coordinates to search. Returns null (never partial/guessed) if the header row or
 *  any required column isn't found within a reasonable scan window. */
function detectColumns(ws: ExcelJS.Worksheet, firstRow: number, lastRow: number): { headerRow: number; columns: ColumnMap } | null {
  const maxScanRow = Math.min(lastRow, firstRow + 9);
  for (let r = firstRow; r <= maxScanRow; r++) {
    let unit = -1;
    let tenantName = -1;
    let rentAmount = -1;
    let otherAmount = -1;
    let charge = -1;
    let date = -1;
    for (let c = 1; c <= 25; c++) {
      const label = cellString(ws.getCell(r, c).value);
      if (label === 'Tenant Name') tenantName = c;
      else if (label === 'Rent Amount') rentAmount = c;
      else if (label === 'Other Amount') otherAmount = c;
      else if (label === 'Charge') charge = c;
      else if (label === 'Date') date = c;
      else if (label === 'Unit') unit = c;
    }
    if (tenantName > 0 && rentAmount > 0 && otherAmount > 0 && charge > 0 && date > 0) {
      return { headerRow: r, columns: { unit, tenantName, rentAmount, otherAmount, charge, date } };
    }
  }
  return null;
}

/** First row of each printed page: every row carrying the report title. A sheet whose title is not found
 *  is read as one page starting at row 1. */
function pageStarts(ws: ExcelJS.Worksheet): number[] {
  const starts: number[] = [];
  for (let r = 1; r <= (ws.rowCount || 0); r++) {
    for (let c = 1; c <= 5; c++) {
      if (cellString(ws.getCell(r, c).value) === TITLE) {
        starts.push(r);
        break; // a merged title repeats across columns
      }
    }
  }
  return starts.length > 0 ? starts : [1];
}

/** Parse one printed page (rows firstRow..lastRow). */
function parsePage(ws: ExcelJS.Worksheet, firstRow: number, lastRow: number): RentManagerParseResult {
  const cols = detectColumns(ws, firstRow, lastRow);
  if (cols === null) {
    return unsupported('Could not find the expected column headers (Tenant Name / Rent Amount / Other Amount / Charge / Date) — sheet layout may have changed.');
  }
  // The "All/Current tenants as of MM/DD/YY" and "Property: {name}" lines sit somewhere above the header
  // row — scan every cell in that span rather than assuming one fixed coordinate.
  let asOfDate: Date | null = null;
  let audience: ReportAudience | null = null;
  let titleProperty: string | null = null;
  for (let r = firstRow; r < cols.headerRow; r++) {
    for (let c = 1; c <= 5; c++) {
      const text = cellString(ws.getCell(r, c).value);
      titleProperty ??= text?.match(/^property:\s*(.+)$/i)?.[1]?.trim() ?? null;
      const found = parseAsOfDateFromText(text);
      if (found !== null && asOfDate === null) {
        asOfDate = found;
        audience = parseAudienceFromText(text);
      }
    }
  }
  if (asOfDate !== null && audience === null) {
    return unsupported('The as-of line names neither "All tenants" nor "Current tenants" — cannot tell whom the report covers.', asOfDate);
  }

  const cells: RmDetailCell[] = [];
  for (let r = cols.headerRow + 1; r <= lastRow; r++) {
    const row = ws.getRow(r);
    const colA = cellString(row.getCell(1).value);
    let tenantName = cellString(row.getCell(cols.columns.tenantName).value);
    // Merged-cell artifact (verified against the real 1100 Rarig file, 2026-07-22): a label row
    // (property header, "Total Delinquent for Property:", "Report Summary", the summary detail
    // lines) merges its text across columns A through at least the tenant-name column, so ExcelJS's
    // per-cell `.value` echoes the SAME string into every merged column — not a real, distinct
    // tenant name. A genuine tenant detail row never populates column A at all, so this cannot
    // false-positive on real data: nullify tenantName whenever it exactly matches colA.
    if (colA !== null && tenantName === colA) tenantName = null;
    let propertyTotal: number | null = null;
    if (TOTAL_FOR_PROPERTY_RE.test(colA ?? '')) {
      // The printed total is the first number on the row; the late-fee total sits further right.
      for (let c = 2; c <= 25 && propertyTotal === null; c++) {
        const v = row.getCell(c).value;
        if (typeof v === 'number') propertyTotal = v;
      }
    }
    cells.push({
      colA,
      tenantName,
      rentAmount: cellNumber(row.getCell(cols.columns.rentAmount).value),
      otherAmount: cellNumber(row.getCell(cols.columns.otherAmount).value),
      charge: cellString(row.getCell(cols.columns.charge).value),
      date: cellDate(row.getCell(cols.columns.date).value),
      unit: cols.columns.unit > 0 ? cellString(row.getCell(cols.columns.unit).value) : null,
      propertyTotal,
    });
  }
  const page = parseRentManagerRows(cells, asOfDate);
  // A page for a property with nobody delinquent may print only its "Property:" title line.
  const properties = titleProperty !== null && !page.properties.includes(titleProperty) ? [titleProperty, ...page.properties] : page.properties;
  // Rows on such a page carry no property header of their own either.
  const named = <T extends { property: string | null }>(xs: T[]): T[] => xs.map((x) => ({ ...x, property: x.property ?? titleProperty }));
  return {
    ...page,
    audience,
    properties,
    rows: named(page.rows),
    subtotalMismatches: named(page.subtotalMismatches),
    propertyTotalMismatches: named(page.propertyTotalMismatches),
  };
}

/**
 * Read a live ExcelJS worksheet holding a Rent Manager "Delinquency (Detail)" export and parse it
 * into rows with computed aging buckets, one page per title row (see the module doc). Only the adapter
 * functions below the divider touch ExcelJS — everything else (parseRentManagerRows,
 * parseAsOfDateFromText) is pure and unit-tested with plain-array fixtures.
 */
export function parseRentManagerWorksheet(ws: ExcelJS.Worksheet): RentManagerParseResult {
  const starts = pageStarts(ws);
  const pages = starts.map((first, i) => parsePage(ws, first, (starts[i + 1] ?? (ws.rowCount || 0) + 1) - 1));
  const first = pages[0]!;
  for (const [i, p] of pages.entries()) {
    if (p.unsupportedReason) return pages.length === 1 ? p : unsupported(`page ${i + 1} of ${pages.length}: ${p.unsupportedReason}`, p.asOfDate);
    if (p.asOfDate?.getTime() !== first.asOfDate?.getTime() || p.audience !== first.audience) {
      return unsupported(`page ${i + 1} of ${pages.length} has a different as-of date or audience than page 1 — not one report.`);
    }
  }
  return {
    rows: pages.flatMap((p) => p.rows),
    asOfDate: first.asOfDate,
    audience: first.audience,
    properties: [...new Set(pages.flatMap((p) => p.properties))],
    subtotalMismatches: pages.flatMap((p) => p.subtotalMismatches),
    propertyTotalMismatches: pages.flatMap((p) => p.propertyTotalMismatches),
  };
}
