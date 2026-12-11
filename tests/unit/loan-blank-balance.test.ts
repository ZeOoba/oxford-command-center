// Audit 2026-12-10 HIGH #6 (loan-blank-balance-covered-zero).
//
// A blank / text / error Loan Index balance cell became a flagless $0 (`num(...) ?? 0`), and
// computePortfolioAggregateLtv counted a $0-balance row with a positive LTV as COVERED. Covered at
// $0 it adds nothing to either sum, so coverage reads complete and the aggregate is computed over
// the other loans only: a real 42.7% book reported 35% and cleared the Hard-Invariant-4 40%
// ceiling. #579 closed the same seam on the Property NOI sheet; this is the Loan Index side.
//
// All loans below are synthetic.
import ExcelJS from 'exceljs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseLoans } from '../../server/workbook/sheets/loans';
import type { DataQualityFlag } from '../../src/contracts/index';
import { openWarehouse, type WarehouseDb } from '../../server/warehouse/db';
import { computePortfolioAggregateLtv } from '../../server/warehouse/debt-maturity';
import { loadGovernors } from '../../server/warehouse/governors';

type Cell = string | number | null | { error: string };

function loanIndex(rows: Array<[number, string, Cell, Cell, Cell]>): ExcelJS.Worksheet {
  // [idx, name, balance, monthlyPmt, ltv]
  const ws = new ExcelJS.Workbook().addWorksheet('Loan Index');
  ws.addRow(['WE PAY (Oxford is borrower)']);
  for (const [idx, name, balance, pmt, ltv] of rows) {
    ws.addRow([idx, name, 'Synthetic Bank', balance as never, 0.06, pmt as never, '2030-01-01', 36, ltv as never, 'Active']);
  }
  return ws;
}

function balanceFlags(flags: DataQualityFlag[]): DataQualityFlag[] {
  return flags.filter((f) => f.entity === 'loans' && f.field === 'currentBalance');
}

describe('parseLoans: an unreadable or contradicted balance is flagged, never a silent $0', () => {
  it.each([
    ['blank', null],
    ['text', 'TBD'],
    ['error', { error: '#REF!' }],
    ['unit-suffixed text', '$6.0M'],
    ['thousands-suffixed text', '6,000k'],
  ] as Array<[string, Cell]>)('a %s balance raises a warn flag', (_label, cell) => {
    const flags: DataQualityFlag[] = [];
    const loans = parseLoans(loanIndex([[1, 'Synthetic Loan A', cell, 25_000, 0.5]]), flags);
    expect(loans).toHaveLength(1);
    const f = balanceFlags(flags);
    expect(f).toHaveLength(1);
    expect(f[0]!.severity).toBe('warn');
    expect(f[0]!.entity).toBe('loans');
  });

  it('a typed $0 beside a positive LTV or payment is flagged as contradicted', () => {
    const flags: DataQualityFlag[] = [];
    parseLoans(
      loanIndex([
        [1, 'Synthetic Loan B', 0, null, 0.5],
        [2, 'Synthetic Loan C', 0, 12_000, null],
      ]),
      flags,
    );
    expect(balanceFlags(flags)).toHaveLength(2);
  });

  it('a genuine $0 with no LTV and no payment (paid off / undrawn) raises no flag', () => {
    const flags: DataQualityFlag[] = [];
    parseLoans(loanIndex([[1, 'Synthetic Loan D', 0, null, null]]), flags);
    expect(balanceFlags(flags)).toHaveLength(0);
  });

  it('a plain numeric text balance is read, not flagged', () => {
    const flags: DataQualityFlag[] = [];
    const [loan] = parseLoans(loanIndex([[1, 'Synthetic Loan F', '$4,000,000', 25_000, 0.35]]), flags);
    expect(balanceFlags(flags)).toHaveLength(0);
    expect(loan!.currentBalance).toBe(4_000_000);
  });

  it('a lender-side row with a blank balance raises no flag (it never reaches the governor)', () => {
    const ws = new ExcelJS.Workbook().addWorksheet('Loan Index');
    ws.addRow(['WE RECEIVE (Oxford is lender)']);
    ws.addRow([1, 'Synthetic Note G', 'Synthetic Borrower', null, 0.06, 25_000, '2030-01-01', 36, 0.5, 'Active']);
    const flags: DataQualityFlag[] = [];
    parseLoans(ws, flags);
    expect(balanceFlags(flags)).toHaveLength(0);
  });

  it('a normal balance raises no flag', () => {
    const flags: DataQualityFlag[] = [];
    const [loan] = parseLoans(loanIndex([[1, 'Synthetic Loan E', 4_000_000, 25_000, 0.35]]), flags);
    expect(balanceFlags(flags)).toHaveLength(0);
    expect(loan!.currentBalance).toBe(4_000_000);
  });
});

function freshDb(): WarehouseDb {
  return openWarehouse(join(mkdtempSync(join(tmpdir(), 'occ-loan-blank-')), 'w.db'));
}

function seed(db: WarehouseDb, propertyId: string, id: string, balance: number, ltv: number | null): void {
  db.prepare(
    `INSERT OR IGNORE INTO property_master (id, name, market, rentable_sf, acquisition_date)
     VALUES (?, ?, 'Synthetic', 20000, '2020-01-01')`,
  ).run(propertyId, `Synthetic ${propertyId}`);
  db.prepare(
    `INSERT INTO debt_positions (id, snapshot_date, property_id, loan_name, current_balance, rate, ltv, status)
     VALUES (?, '2026-12-01', ?, ?, ?, 0.06, ?, 'active')`,
  ).run(id, propertyId, id, balance, ltv);
}

describe('computePortfolioAggregateLtv: a $0 balance beside a positive LTV is not covered debt', () => {
  it('a blank balance parsed as $0 can no longer clear a book that truly breaches 40%', () => {
    // Truth: $4.0M @ 35% + $6.0M @ 50% = $10.0M / $23.43M = 42.7%, above the 40% ceiling.
    // The $6.0M loan's balance cell is blank, so the warehouse holds 0 for it.
    const db = freshDb();
    seed(db, 'p1', 'l1', 4_000_000, 0.35);
    seed(db, 'p2', 'l2', 0, 0.5);
    const agg = computePortfolioAggregateLtv(db, loadGovernors(db));
    expect(agg.complete).toBe(false);
    expect(agg.coveredLoanCount).toBe(1);
    expect(agg.clearedConservatively).toBeNull();
  });
});
