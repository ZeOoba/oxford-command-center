// server/warehouse/variance-csv.ts
//
// CSV rendering for the closed-deal variance extract. Columns A-K follow the back-test workbook's
// Variance_Review header so a person (or a supervised session) can paste them in; the last column is
// the extractor's own note and is NOT a workbook column. Pure: no I/O.
import type { VarianceRow } from './variance-actuals';

export const CSV_HEADER = [
  'Deal ID',
  'Property',
  'Close date',
  'Months since close at as-of',
  'Review mark (latest crossed)',
  'Line',
  'Unit',
  'Underwritten',
  'Underwritten source',
  'Actual',
  'Actual source',
  'Extractor note (not a workbook column)',
] as const;

/**
 * One CSV cell. Numbers pass through raw. Text starting with = + - @ (or a tab/CR) is prefixed with an
 * apostrophe so a spreadsheet shows it as text instead of running it as a formula — sources can carry
 * user-supplied document locators. Text with a comma, quote or newline is quoted.
 */
function cell(v: string | number): string {
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'DATA-GAP';
  let s = v;
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function varianceRowsToCsv(rows: readonly VarianceRow[]): string {
  const lines: string[] = [CSV_HEADER.map(cell).join(',')];
  for (const r of rows) {
    lines.push(
      [
        r.dealKey,
        r.property,
        r.closeDate,
        r.monthsSinceClose,
        `${r.reviewMarkMonths}-month mark, ${r.reviewMark}`,
        r.line,
        r.unit,
        r.underwritten,
        r.underwrittenSource,
        r.actual,
        r.actualSource,
        r.note,
      ]
        .map(cell)
        .join(','),
    );
  }
  return `${lines.join('\n')}\n`;
}
