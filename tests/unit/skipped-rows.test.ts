// tests/unit/skipped-rows.test.ts
//
// Which lines a sheet reader reports as left out: real rows missing a key cell, never headings, subtotals or notes.
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import type { DataQualityFlag } from '../../src/contracts/index';
import { parseCash } from '../../server/workbook/sheets/cash';
import { parseInsurance } from '../../server/workbook/sheets/insurance';
import { parseLeases } from '../../server/workbook/sheets/leases';
import { parseLoans } from '../../server/workbook/sheets/loans';
import { parseProperties } from '../../server/workbook/sheets/properties';

type Ws = ExcelJS.Worksheet;
const D = new Date('2027-06-30T12:00:00Z');
const skipped = (read: (ws: Ws, flags: DataQualityFlag[]) => unknown, rows: ExcelJS.CellValue[][]): string[] => {
  const ws = new ExcelJS.Workbook().addWorksheet('x');
  for (const r of rows) ws.addRow(r);
  const flags: DataQualityFlag[] = [];
  read(ws, flags);
  return flags.filter((f) => f.field === 'rowSkipped').map((f) => f.entity);
};
const HEAD = ['Property', 'Tenant Name', 'Unit', 'Company', 'Sq Ft', 'Monthly Rent', 'Rent / SF', 'Lease Start', 'Lease End', 'Escalation Date', 'Escalation %', 'Status', 'Notice to Vacate', 'Annual Rent'];

describe('rows a reader leaves out', () => {
  it('rent roll', () => {
    const rows = [
      HEAD,
      [null, 'No Property Co', 'A', null, 1000, 500, null, null, D, null, null, 'Active'],
      ['100 Alpha', null, 'A', null, 1000, null, null, null, D, null, null, 'Active'],
      ['100 Alpha'], ['100 Alpha', null, null, null, 9000], ['Subtotal Alpha', null, null, null, 9000, 4000], // heading, area line, subtotal
      ['100 Alpha', null, 'B', null, 1000, 700, null, null, null, null, null, 'Vacant'],
      [null, 'Note: see lease file'],
      [null, 'Total Sample Fitness', 'C', null, 1000, 500, null, null, D, null, null, 'Active'], // a tenant, not a total
    ];
    expect(skipped((ws, f) => parseLeases(ws, [], f, '2027-01-15'), rows)).toEqual(['rent-roll-row-2', 'rent-roll-row-3', 'rent-roll-row-9']);
  });

  it('Loan Index', () => {
    const rows = [
      ['WE PAY (Oxford is borrower)'], ['#', 'Loan', 'Lender', 'Balance', 'Rate', 'Payment'],
      [null, 'No Number Loan', 'Sample Bank', 900_000, 0.06, 5000], [2, null, 'Sample Bank', 900_000, 0.06, 5000],
      [null, null, 'Total Sample Bank', 900_000, 0.06, 5000],
      [null, 'TOTAL', null, 1_800_000, null, 10_000], [null, null, null, 1_800_000], [null, 'Weighted average rate', null, null, 0.06, 5000],
      ['WE RECEIVE (Oxford is lender)'], [null, 'No Number Note', 'X', 5, 0.06, 5],
    ];
    expect(skipped(parseLoans, rows)).toEqual(['loan-row-3', 'loan-row-4', 'loan-row-5']);
  });

  it('cash sheet: a nameless balance and the accounts under it', () => {
    const head = ['Entity / LLC', 'Current'];
    const read = (ws: Ws, f: DataQualityFlag[]) => parseCash(ws, f, '2027-01-15');
    expect(skipped(read, [head, ['Oxford', 5], [null, -4], ['Other LLC', -2], ['Total Portfolio', -1]])).toEqual(['cash-row-3', 'cash-row-4']);
    expect(skipped(read, [head, ['Oxford', 5], [], ['Other LLC', '-$500,000'], ['Total Portfolio', -1]])).toEqual(['cash-row-4']);
    expect(skipped(read, [head, ['Oxford', 5], [], ['Total Portfolio', 5], [], ['Date', 'Oxford'], [D, 5]])).toEqual([]);
    expect(skipped(read, [head, ['Oxford', 5], [], ['Date', 'Oxford'], [D, 5]])).toEqual([]);
  });

  it('insurance: a row with no row number, whatever its date or coverage', () => {
    const at = (coverage: string | null, expires: ExcelJS.CellValue): ExcelJS.CellValue[] => [null, '100 Alpha', 'X', coverage, null, expires, '1', 'C', 900];
    expect(skipped(parseInsurance, [at('GL', '3/1/2027'), at('GL', null), at(null, D), at(null, null)])).toEqual([1, 2, 3, 4].map((n) => `insurance-row-${n}`));
  });

  it('insurance and properties', () => {
    expect(skipped(parseInsurance, [['RowID', 'Property', 'Entity', 'Coverage', 'Effective', 'Expires', 'No', 'Carrier', 'Premium'], [null, '100 Alpha', 'X', 'GL', D, D, '1', 'C', 900], [null, 'Total', null, null, null, null, null, null, 900]])).toEqual(['insurance-row-2']);
    expect(skipped(parseProperties, [['#', 'Property', 'Type', 'SF'], [null, '100 Alpha Rd', 'Flex', 5000], [2, null, 'Flex', 5000], [null, 'Portfolio Subtotal', 'Flex', 5000], [null, 'Industrial']])).toEqual(['property-row-2', 'property-row-3']);
  });
});
