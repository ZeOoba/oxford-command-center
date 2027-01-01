// tests/unit/capacity-workbook-blanks.test.ts
//
// Blanks every cell of every data row in a small workbook, one at a time, and reads it with the real sheet readers.
// A blank cell can make a reader skip the whole row, which a test on ready-made rows cannot see. With $1 to spare, or
// $1 short, no blank may turn "Can close all" into a certain "Cannot close all", or the reverse. Names are synthetic.
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import type { DataQualityFlag, PortfolioSnapshot } from '../../src/contracts/index';
import { deployableCapacity } from '../../src/analytics/deployable-capacity';
import { parseCash } from '../../server/workbook/sheets/cash';
import { parseInsurance } from '../../server/workbook/sheets/insurance';
import { parseLeases } from '../../server/workbook/sheets/leases';
import { parseLoans } from '../../server/workbook/sheets/loans';
import { parseProperties } from '../../server/workbook/sheets/properties';

const TODAY = '2027-01-15';
const day = (iso: string): Date => new Date(`${iso}T12:00:00Z`);
const A = '100 Alpha Rd, Sample OH';
const B = '200 Beta St, Sample OH';
type Cell = ExcelJS.CellValue;
type Sheets = Record<string, Cell[][]>;

const property = (i: number, name: string, loan: number, service: number): Cell[] => [
  i, name, 'Industrial', 8000, 2, name === A ? 0.625 : 1, day('2020-01-01'), 6_250_000, 0.8, 5_000_000, 440_000, 40_000, 400_000, 400_000, service, 100_000, 0.08, 400_000 / service, 'Sample Bank', loan, loan / 5_000_000,
];
const tenancy = (at: string, tenant: string, unit: string, sf: number, rent: number, start: string, end: string, status = 'Active'): Cell[] => [
  at, tenant, unit, tenant, sf, rent, (rent * 12) / sf, day(start), day(end), null, null, status, null, { formula: 'F2*(12-R2)', result: rent * 12 } as Cell,
];
const policy = (id: string, at: string, coverage: string, expires: string, premium: number): Cell[] => [id, at, 'Sample LLC', coverage, day('2026-01-01'), day(expires), 'X1', 'Carrier', premium, 30, 'Current'];

/** Rows above `first` are headings and are never blanked. */
const SHEETS: Record<string, { first: number; rows: Cell[][] }> = {
  properties: { first: 1, rows: [property(1, A, 3_500_000, 252_000), property(2, B, 500_000, 36_000)] },
  leases: {
    first: 2,
    rows: [
      ['Property', 'Tenant Name', 'Unit', 'Company', 'Sq Ft', 'Monthly Rent', 'Rent / SF', 'Lease Start', 'Lease End', 'Escalation Date', 'Escalation %', 'Status', 'Notice to Vacate', 'Annual Rent', 'Esc. Exception', 'Occupancy Class', 'Lease Type', 'Abated Months'],
      tenancy(A, 'Tenant One', 'A', 2000, 2000, '2017-07-01', '2027-06-30'),
      tenancy(A, 'Tenant One', 'B', 3000, 3000, '2017-07-01', '2027-06-30'),
      tenancy(B, 'Tenant Two', 'A', 4000, 4000, '2017-07-01', '2026-12-31', 'Expired'),
      tenancy(B, 'Tenant Three', 'B', 4000, 4000, '2022-07-01', '2032-06-30'),
    ],
  },
  loans: {
    first: 3,
    rows: [
      ['WE PAY (Oxford is borrower)'], ['#', 'Loan', 'Lender', 'Balance', 'Rate', 'Monthly Pmt', 'Maturity', 'Months', 'LTV', 'Status', 'Property'],
      [1, 'Due loan', 'Sample Bank', 3_000_000, 0.06, 18_000, day('2027-06-01'), 5, 0.6, 'Active', A],
      [2, 'Staying loan', 'Sample Bank', 500_000, 0.06, 3000, day('2035-01-01'), 96, 0.1, 'Active', A],
      [3, 'Beta loan', 'Sample Bank', 500_000, 0.06, 3000, day('2035-01-01'), 96, 0.1, 'Active', B],
    ],
  },
  cash: { first: 3, rows: [['As of January 10, 2027'], ['Entity / LLC', 'Current'], ['Oxford', 8_000_000], ['100 Alpha', 50_000], ['200 Beta', -50_000], ['Total Portfolio', 8_000_000]] },
  insurance: { first: 1, rows: [policy('INS-1', A, 'Property', '2027-03-01', 9000), policy('INS-2', A, 'Property', '2027-12-01', 9000), policy('INS-3', A, 'GL', '2027-01-10', 9000), policy('INS-4', A, 'GL', '2027-12-01', 9000), policy('INS-5', B, 'Property', '2027-03-01', 36_000)] },
};
const original = (): Sheets => Object.fromEntries(Object.entries(SHEETS).map(([k, v]) => [k, v.rows.map((r) => [...r])]));

function read(sheets: Sheets, price: number) {
  const ws = (k: string) => {
    const w = new ExcelJS.Workbook().addWorksheet(k);
    for (const r of sheets[k]!) w.addRow(r);
    return w;
  };
  const dataQuality: DataQualityFlag[] = [];
  const { properties } = parseProperties(ws('properties'), dataQuality);
  const { leases } = parseLeases(ws('leases'), properties, dataQuality, TODAY);
  const snapshot = {
    properties, leases, loans: parseLoans(ws('loans'), dataQuality), cash: parseCash(ws('cash'), dataQuality, TODAY), insurance: parseInsurance(ws('insurance'), dataQuality),
    deals: [{ id: 'd', name: 'Deal', shortName: null, stage: 'Closing', estPrice: price, targetCloseDate: null, confidential: false }], dataQuality,
  } as unknown as PortfolioSnapshot;
  return deployableCapacity(snapshot, { treasury10: 0.045, annualTax: new Map(properties.map((p) => [p.id, 20_000])), today: TODAY });
}

const room = read(original(), 0.01).deployableHard + 0.01;
const CELLS = Object.entries(SHEETS).flatMap(([sheet, { first, rows }]) =>
  rows.flatMap((r, i) => (i + 1 < first || r[0] === 'Total Portfolio' ? [] : r.flatMap((v, c) => (v === null ? [] : [{ sheet, row: i + 1, col: c + 1 }])))));

describe('a blank workbook cell never turns one certain answer into the other', () => {
  it('starts from two certain answers', () => {
    const [spare, tight] = [read(original(), room - 1), read(original(), room + 1)];
    expect([spare.verdict, spare.unclear, tight.verdict]).toEqual(['covered', [], 'short']);
    expect(CELLS.length).toBeGreaterThan(150);
  });

  it.each(CELLS)('$sheet row $row, column $col', ({ sheet, row, col }) => {
    const s = original();
    const r = s[sheet]![row - 1]!;
    r[col - 1] = null;
    // Annual Rent is a formula on Monthly Rent, so it has no result once that is blank.
    if (sheet === 'leases' && col === 6) r[13] = { formula: 'F2*(12-R2)' } as Cell;
    expect(read(s, room + 1).verdict).not.toBe('covered');
    expect(read(s, room - 1).verdict).not.toBe('short');
  });

  it('also holds for a property name Excel turned into a date', () => {
    const s = original();
    s.leases![1]![0] = day('2027-02-01');
    expect(read(s, room + 1).verdict).toBe('unclear');
  });
});

describe('two cells that disagree, or a column that is gone', () => {
  it('a cash sheet with no date, or an old one', () => {
    for (const line of [null, 'As of October 10, 2026', 'As of January 10, 2028']) {
      const s = original();
      s.cash![0]![0] = line;
      expect([read(s, room - 1).verdict, read(s, room + 1).verdict]).toEqual(['unclear', 'unclear']);
    }
  });

  it('a dropped zero in Monthly Rent, with Annual Rent typed in', () => {
    const s = original();
    const r = s.leases![1]!;
    r[5] = 200;
    r[13] = 24_000;
    expect(read(s, room + 1).verdict).not.toBe('covered');
  });

  it.each([3, 4, 5, 6, 7, 8, 9, 12])('rent-roll column %i deleted', (col) => {
    const s = original();
    for (const r of s.leases!) r.splice(col - 1, 1);
    expect(read(s, room + 1).verdict).not.toBe('covered');
    expect(read(s, room - 1).verdict).not.toBe('short');
  });

  it('a property whose tenants are not on the rent roll', () => {
    const s = original();
    s.leases = s.leases!.filter((r) => r[0] !== A);
    expect(read(s, room + 1).verdict).not.toBe('covered');
  });
});
