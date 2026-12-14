// Synthetic Rent Manager "Delinquency (Detail)" grids (invented tenants and amounts only). Layout
// mirrors the portal's .xls export: 17 columns, one title/as-of/header block and one "Report Summary"
// per printed page, a "*" after a past tenant's name.
import type { XlsCell } from '../../server/ar/xls-read';

export const COLS = 17;
const day = (iso: string): Date => new Date(`${iso}T00:00:00.000Z`);
export const row = (cells: { [col: number]: XlsCell | undefined }): XlsCell[] => Array.from({ length: COLS }, (_, i) => cells[i] ?? null);

export interface SynTenant {
  name: string;
  unit: string | null;
  past?: boolean;
  /** A null date prints a blank Date cell. */
  charges: Array<{ date: string | null; rent?: number; other?: number }>;
}
export interface SynPage {
  property: string;
  tenants: SynTenant[];
  /** Override the printed "Total Delinquent for Property" (default: the true sum); null omits the row. */
  printedTotal?: number | null;
}

const sum = (t: SynTenant, k: 'rent' | 'other'): number => t.charges.reduce((s, c) => s + (c[k] ?? 0), 0);

function headerBlock(second: string, asOfLine: string, withLegend: boolean): XlsCell[][] {
  return [
    row({ 1: 'Delinquency (Detail)' }),
    row({ 1: second }),
    row({ 1: asOfLine }),
    ...(withLegend ? [row({ 1: '* indicates a past tenant' })] : []),
    row({ 2: 'Tenant Name', 3: 'Acc', 5: 'Unit', 7: 'Unit Type', 10: 'Rent Amount', 11: 'Other Amount', 12: 'Charge', 15: 'Date', 16: 'Per Day Late' }),
  ];
}

function propertyBody(p: SynPage): XlsCell[][] {
  const out: XlsCell[][] = [row({ 0: p.property })];
  for (const t of p.tenants) {
    t.charges.forEach((c, i) =>
      out.push(
        row({
          ...(i === 0 ? { 2: t.past ? `${t.name}   *` : t.name, 3: '10001', 5: t.unit, 7: 'Comm' } : {}),
          10: c.rent ?? null,
          11: c.other ?? null,
          12: c.rent !== undefined ? 'Rent Charge' : 'Late Charge',
          15: c.date === null ? null : day(c.date),
          16: 0,
        }),
      ),
    );
    out.push(row({ 10: sum(t, 'rent'), 11: sum(t, 'other'), 16: 0 }));
  }
  if (p.printedTotal !== null) {
    const total = p.printedTotal ?? p.tenants.reduce((s, t) => s + sum(t, 'rent') + sum(t, 'other'), 0);
    out.push(row({ 0: 'Total Delinquent for Property:', 4: total, 8: 'Total Per Day Late Fees for Property:', 14: 0 }));
  }
  return out;
}

const summary = (n: number): XlsCell[][] => [row({ 0: 'Report Summary' }), row({}), row({ 0: 'Detail', 9: 'Value' }), row({ 0: 'Tenants:', 9: String(n) }), row({})];

/** "All tenants": one page per property, each with its own header block and Report Summary. */
export function allTenantsGrid(mmddyy: string, pages: SynPage[]): XlsCell[][] {
  return pages.flatMap((p) => [...headerBlock(`Property: ${p.property}`, `All tenants as of ${mmddyy}`, true), ...propertyBody(p), ...summary(p.tenants.length)]);
}

/** "Current tenants" / "All Properties": one header block, every property inside it, one summary. */
export function currentTenantsGrid(mmddyy: string, pages: SynPage[]): XlsCell[][] {
  return [
    ...headerBlock('All Properties', `Current tenants as of ${mmddyy}`, false),
    ...pages.flatMap(propertyBody),
    ...summary(pages.reduce((n, p) => n + p.tenants.length, 0)),
  ];
}

export const SEPICH_PROPERTIES = ['2000 Zettler Rd', '2012 Zettler Rd', '2800 Banwick Rd', '384 Old Morrison Rd', '4595 E 5th Ave'] as const;
