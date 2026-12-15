// server/ar/rm-report-series.ts
//
// Identity of a Rent Manager "Delinquency (Detail)" export, taken from inside the file (OI-415).
//
// The portal names every download "Delinquency_<timestamp>.xls", for any property and either audience.
// A persisted arrears record keeps only `sourceFile`, and clear-dropped-leases.ts derives the report
// series from it. Keyed on the raw name, each download is its own series, so a paid-off tenant would
// never clear; keyed on the bare word "Delinquency", two properties' exports would share a series and
// clear each other. So the importer stamps a LABEL instead, built from the property set, audience and
// as-of date the file itself prints:
//
//   "Sepich Portfolio Delinquency [All tenants, Delinquency_202610131852502490.xls] 2026-10-13.xls"
//
// reportSeriesKey ignores the bracket and the date; labelAudience reads the bracket back.

import { basename, extname } from 'node:path';
import { reportSeriesKey } from './clear-dropped-leases';
import { hasReportDate } from './report-label';
import type { RentManagerParseResult, RentManagerRow, ReportAudience } from './rent-manager-delinquency';

/** Property headers as the reports print them → the series name of the hand-named .xlsx exports already
 *  on file (verified against the 2026-08-21 files). An export of only some of a
 *  series' properties still belongs to it, but cannot clear anyone (coversOnlyPartOfSeries). Same rule as BUCKETED_PROPERTY_HEADERS: add an entry only after
 *  reading a real file's headers, never by fuzzy match. */
const KNOWN_SERIES: ReadonlyArray<{ properties: readonly string[]; series: string }> = [
  { properties: ['2000 Zettler Rd', '2012 Zettler Rd', '2800 Banwick Rd', '384 Old Morrison Rd', '4595 E 5th Ave'], series: 'Sepich Portfolio Delinquency' },
  { properties: ['1100 Rarig Ave'], series: '1100 Rarig Delinquency' },
  { properties: ['3034 Westerville Rd'], series: '3034 Westerville Delinquency' },
  { properties: ['3540 E 5th Ave'], series: '3540 E 5th Delinquency' },
  { properties: ['350 Highway Center'], series: '9620 State 350 Delinquency' },
];

const setKey = (properties: readonly string[]): string => [...new Set(properties.map((p) => p.trim().toLowerCase()))].sort().join(' + ');
const SERIES_BY_PROPERTIES = new Map(KNOWN_SERIES.map((k) => [setKey(k.properties), k.series] as const));

/** A name the portal chose, which says nothing about the content. */
const PORTAL_NAME_RE = /^delinquency[\s_-]*\d{12,}/i;

/** Must the series come from the file's properties? Yes for a portal name and for a name that does not end in
 *  a report date (a browser's "(1)" copy). A dated name a person gave the file is taken at its word, provided
 *  it agrees with what the file holds (nameMismatch). */
function seriesFromContent(fileName: string): boolean {
  return /\.xls$/i.test(fileName) || PORTAL_NAME_RE.test(fileName) || !hasReportDate(fileName);
}

/** Why a dated, hand-named export cannot be read as the series its name says, or null when it can. It may
 *  not cover a known series' properties under another series' name, nor mix a known series with anything
 *  else (a misspelt header, another building). Read at its name it would start or join the wrong series; read
 *  by its contents, balances stamped with its name would never be cleared or updated again, and a doubt raised
 *  on one part would not hold the rest. Either way a wrong balance could follow, so the file is refused. */
export function nameMismatch(fileName: string, properties: readonly string[]): string | null {
  if (seriesFromContent(fileName)) return null;
  const known = [...new Set(properties.map((p) => parentSeries([p])))];
  if (known.every((k) => k === null)) return null;
  const named = reportSeriesKey(fileName);
  if (known.length === 1 && known[0]!.toLowerCase() === named) return null;
  const listed = properties.map((p) => `${p} (${parentSeries([p]) ?? 'no known series'})`).join(', ');
  return `the file's name does not match what it covers: '${named}' holds ${listed}. Drop the export with the name the portal gave it (Delinquency_<timestamp>.xls), or name it for the one series it covers`;
}

/** The known series whose property set contains all of these, or null. */
function parentSeries(properties: readonly string[]): string | null {
  if (properties.length === 0) return null;
  const has = new Set(properties.map((p) => p.trim().toLowerCase()));
  return KNOWN_SERIES.find((k) => [...has].every((p) => k.properties.some((q) => q.toLowerCase() === p)))?.series ?? null;
}

/** True for an export listing only some of its known series' properties: the rest may have been left out of
 *  the export, or have nobody delinquent, and the file cannot say which. A dated file named for its series is
 *  taken at its name. */
export function coversOnlyPartOfSeries(fileName: string, properties: readonly string[]): boolean {
  return seriesFromContent(fileName) && parentSeries(properties) !== null && !SERIES_BY_PROPERTIES.has(setKey(properties));
}

/** One report per series for a portal export that spans several: each known series' properties together, and
 *  every other property on its own. A file a person named is never split (nameMismatch). Null when a row
 *  names no property. */
export function splitBySeries(fileName: string, parsed: RentManagerParseResult): RentManagerParseResult[] | null {
  const norm = (p: string): string => p.trim().toLowerCase();
  const groupOf = (p: string): string => parentSeries([p]) ?? norm(p);
  const groups = [...new Set(parsed.properties.map(groupOf))];
  if (groups.length < 2 || !seriesFromContent(fileName)) return [parsed];
  if (parsed.rows.some((r) => r.property === null)) return null;
  return groups.map((g) => {
    // A totals mismatch that names no property could be any of them, so it counts against all.
    const mine = <T extends { property: string | null }>(xs: readonly T[]): T[] => xs.filter((x) => x.property === null || groupOf(x.property) === g);
    return {
      ...parsed,
      properties: parsed.properties.filter((p) => groupOf(p) === g),
      rows: mine(parsed.rows),
      subtotalMismatches: mine(parsed.subtotalMismatches),
      propertyTotalMismatches: mine(parsed.propertyTotalMismatches),
    };
  });
}

export function provenanceLabel(fileName: string, report: { audience: ReportAudience; asOfDate: Date; properties: readonly string[] }): string {
  const ext = extname(fileName);
  const who = report.audience === 'all' ? 'All tenants' : 'Current tenants';
  if (report.properties.length > 0 && seriesFromContent(fileName)) {
    const series = parentSeries(report.properties) ?? `Rent Manager Delinquency ${setKey(report.properties)}`;
    return `${series} [${who}, ${fileName.replace(/[[\]]/g, '')}] ${report.asOfDate.toISOString().slice(0, 10)}${ext}`;
  }
  // A hand-named .xlsx keeps its name; only an all-tenants one needs its audience recorded.
  if (report.audience === 'current') return fileName;
  const noExt = fileName.slice(0, fileName.length - ext.length);
  const m = noExt.match(/^(.*?)([\s_-]+(?:\d{1,2}\.\d{1,2}\.\d{4}|\d{4}-\d{2}-\d{2}))$/);
  return m ? `${m[1]} [${who}]${m[2]}${ext}` : `${noExt} [${who}]${ext}`;
}

export interface RmReport {
  file: string;
  /** Key in planRentManagerReports' result when one file yields several reports. Default: `file`. */
  id?: string;
  sha256: string;
  label: string;
  audience: ReportAudience;
  asOfDate: Date;
  rows: readonly RentManagerRow[];
  /** True when the file does not tie to its own printed totals, or covers only part of its series: it may
   *  not replace another report. */
  suspect?: boolean;
}

const rowKey = (r: RentManagerRow): string =>
  JSON.stringify([r.property, r.unit ?? null, r.tenant, ...[r.d30, r.d60, r.d90, r.d90plus].map((n) => Math.round(n * 100))]);

const idOf = (r: RmReport): string => r.id ?? r.file;

/** Reports that add nothing to this sweep, with the reason (id → reason). Everything else is imported, older
 *  reports of a series included: the newer one may be unable to settle a lease the older one states. */
export function planRentManagerReports(reports: readonly RmReport[]): Map<string, string> {
  const redundant = new Map<string, string>();
  const bySha = new Map<string, string>();
  // Keep the copy named for its series: a "(1)" browser copy of an unknown property would start another one.
  const rank = (r: RmReport): string => `${hasReportDate(basename(r.file)) ? 0 : 1}${r.file}`;
  for (const r of [...reports].sort((a, b) => (rank(a) < rank(b) ? -1 : rank(a) > rank(b) ? 1 : 0))) {
    const first = bySha.get(r.sha256);
    if (first === undefined) bySha.set(r.sha256, r.file);
    else redundant.set(idOf(r), `identical to ${basename(first)}`);
  }
  const distinct = reports.filter((r) => !redundant.has(idOf(r)));
  for (const r of distinct) {
    for (const all of distinct) {
      if (all === r || all.audience !== 'all' || all.suspect || reportSeriesKey(all.label) !== reportSeriesKey(r.label)) continue;
      // Same date: the current-tenants list must repeat the all-tenants list's current rows exactly. Any
      // difference is a real disagreement, so both are imported and the conflict is held for a person.
      if (
        r.audience === 'current' &&
        all.asOfDate.getTime() === r.asOfDate.getTime() &&
        r.rows.map(rowKey).sort().join('\n') === all.rows.filter((x) => !x.pastTenant).map(rowKey).sort().join('\n')
      ) {
        redundant.set(idOf(r), `same date and same current tenants as the all-tenants export ${basename(all.file)}`);
        break;
      }
    }
  }
  return redundant;
}
