import { describe, it, expect } from 'vitest';
import { sheetsToWorkbook, type XlsCell } from '../../server/ar/xls-read';
import { parseRentManagerWorksheet, detectRentManagerDelinquencyDetail } from '../../server/ar/rent-manager-delinquency';
import { allTenantsGrid, currentTenantsGrid, type SynPage } from './helpers-rm-export';

const sheet = (rows: XlsCell[][]) => sheetsToWorkbook([{ name: 'Sheet1', rows }]).worksheets[0]!;
const PAGES: SynPage[] = [
  { property: '10 Sample Rd', tenants: [
    { name: 'Old Tenant Co', unit: '100', past: true, charges: [{ date: '2023-01-11', other: 360 }] },
    { name: 'Alpha Widgets LLC', unit: '102', charges: [{ date: '2026-10-01', rent: 1000 }, { date: '2026-08-20', other: 50.25 }] },
  ] },
  { property: '20 Sample Rd', tenants: [{ name: 'Beta Gadgets Inc', unit: '200', charges: [{ date: '2026-09-01', rent: 700 }] }] },
];

describe('Rent Manager "All tenants" export (one page and one Report Summary per property)', () => {
  it('reads every page, not just the rows before the first Report Summary', () => {
    const ws = sheet(allTenantsGrid('10/13/26', PAGES));
    expect(detectRentManagerDelinquencyDetail(ws)).toBe(true);
    const r = parseRentManagerWorksheet(ws);
    expect(r.unsupportedReason).toBeUndefined();
    expect(r.rows.map((x) => [x.property, x.tenant, x.unit, x.pastTenant ?? false])).toEqual([
      ['10 Sample Rd', 'Old Tenant Co', '100', true],
      ['10 Sample Rd', 'Alpha Widgets LLC', '102', false],
      ['20 Sample Rd', 'Beta Gadgets Inc', '200', false],
    ]);
    expect(r.rows[1]).toMatchObject({ d30: 1000, d60: 50.25, d90: 0, d90plus: 0 });
    expect(r.rows[0]).toMatchObject({ d90plus: 360 });
  });
  it('reports as-of date, audience and property coverage from inside the file', () => {
    const all = parseRentManagerWorksheet(sheet(allTenantsGrid('10/13/26', PAGES)));
    expect(all.asOfDate).toEqual(new Date('2026-10-13T00:00:00.000Z'));
    expect(all.audience).toBe('all');
    expect(all.properties).toEqual(['10 Sample Rd', '20 Sample Rd']);
    const cur = parseRentManagerWorksheet(sheet(currentTenantsGrid('10/13/26', PAGES)));
    expect(cur.audience).toBe('current');
    expect(cur.properties).toEqual(['10 Sample Rd', '20 Sample Rd']);
  });
  it('counts a page whose property has nobody delinquent as covered', () => {
    const grid = allTenantsGrid('10/13/26', [PAGES[0]!, { property: '30 Sample Rd', tenants: [] }]);
    expect(parseRentManagerWorksheet(sheet(grid)).properties).toEqual(['10 Sample Rd', '30 Sample Rd']);
  });
  it('refuses a file whose pages disagree on the as-of date or the audience', () => {
    const dates = [...allTenantsGrid('10/13/26', [PAGES[0]!]), ...allTenantsGrid('09/15/26', [PAGES[1]!])];
    expect(parseRentManagerWorksheet(sheet(dates))).toMatchObject({ rows: [], unsupportedReason: expect.stringMatching(/page/i) });
    const audiences = [...allTenantsGrid('10/13/26', [PAGES[0]!]), ...currentTenantsGrid('10/13/26', [PAGES[1]!])];
    expect(parseRentManagerWorksheet(sheet(audiences)).unsupportedReason).toMatch(/page/i);
  });
  it('refuses an audience it does not know: a "Past tenants" list would read as current tenants', () => {
    const grid = allTenantsGrid('10/13/26', PAGES).map((r) => r.map((c) => (typeof c === 'string' ? c.replace('All tenants as of', 'Past tenants as of') : c)));
    expect(parseRentManagerWorksheet(sheet(grid))).toMatchObject({ rows: [], unsupportedReason: expect.stringMatching(/tenants/i) });
  });
  it('ties each property to its printed total, and flags a page that is off or cut short', () => {
    expect(parseRentManagerWorksheet(sheet(allTenantsGrid('10/13/26', PAGES))).propertyTotalMismatches).toEqual([]);
    const off = allTenantsGrid('10/13/26', [PAGES[0]!, { ...PAGES[1]!, printedTotal: 900 }]);
    expect(parseRentManagerWorksheet(sheet(off)).propertyTotalMismatches).toEqual([{ property: '20 Sample Rd', computedTotal: 700, reportedTotal: 900 }]);
    const cut = allTenantsGrid('10/13/26', [{ ...PAGES[1]!, printedTotal: null }]);
    expect(parseRentManagerWorksheet(sheet(cut)).propertyTotalMismatches).toEqual([{ property: '20 Sample Rd', computedTotal: 700, reportedTotal: null }]);
  });
});
