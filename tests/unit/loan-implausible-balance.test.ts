// Residual of audit 2026-12-10 HIGH #6 (left open by #637): a Loan Index balance typed as a tiny
// POSITIVE number beside a real LTV -- `6` meaning $6M, `0.01`, or `6000` keyed in thousands --
// counted as real covered debt with a near-zero implied value. Covered, it adds almost nothing to
// either sum, so the aggregate is computed over the other loans and can clear the 40% ceiling;
// in debt-scoring it loses the largest-balance pick, so the property LTV comes from a smaller loan.
//
// Plausibility rule (isImplausibleLoanBalance): a positive balance below MIN_PLAUSIBLE_LOAN_BALANCE
// or below the loan's own monthly payment is unknown. Parser flags it; both governor paths withhold.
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
import {
  MIN_PLAUSIBLE_LOAN_BALANCE,
  isImplausibleLoanBalance,
} from '../../src/contracts/loan-plausibility';

type Cell = string | number | null;

function loanIndex(rows: Array<[number, string, Cell, Cell, Cell]>, header = 'WE PAY (Oxford is borrower)'): ExcelJS.Worksheet {
  // [idx, name, balance, monthlyPmt, ltv]
  const ws = new ExcelJS.Workbook().addWorksheet('Loan Index');
  ws.addRow([header]);
  for (const [idx, name, balance, pmt, ltv] of rows) {
    ws.addRow([idx, name, 'Synthetic Bank', balance as never, 0.06, pmt as never, '2030-01-01', 36, ltv as never, 'Active']);
  }
  return ws;
}

function balanceFlags(flags: DataQualityFlag[]): DataQualityFlag[] {
  return flags.filter((f) => f.entity === 'loans' && f.field === 'currentBalance');
}

describe('isImplausibleLoanBalance', () => {
  it.each([
    [6, 30_000],
    [0.01, null],
    [6_000, 30],
    [MIN_PLAUSIBLE_LOAN_BALANCE - 1, null],
    [120_000, 150_000],
    [120_000, -150_000], // sign-flipped payment cell still compared on magnitude
  ])('balance %s with payment %s is implausible', (bal, pmt) => {
    expect(isImplausibleLoanBalance(bal, pmt)).toBe(true);
  });

  it.each([
    [0, null], // zero / negative are the blank-cell rules' concern, not this one
    [-5, null],
    [MIN_PLAUSIBLE_LOAN_BALANCE, null],
    [4_000_000, 25_000],
    [120_000, 120_000],
  ])('balance %s with payment %s is not flagged by this rule', (bal, pmt) => {
    expect(isImplausibleLoanBalance(bal, pmt)).toBe(false);
  });
});

describe('parseLoans: an implausibly small positive balance is flagged', () => {
  it.each([
    ['$6 meaning $6M', 6, 30_000, 0.55],
    ['a cent beside a real LTV', 0.01, null, 0.55],
    ['thousands-keyed balance and payment', 6_000, 30, 0.55],
    ['balance below its own monthly payment', 120_000, 150_000, 0.55],
    // debt-snapshot stores the magnitude, so a negative tiny cell reaches the governor as 6
    ['negative tiny balance (stored as its magnitude)', -6, 30_000, 0.55],
  ] as Array<[string, Cell, Cell, Cell]>)('%s raises a warn flag and keeps the value', (_l, bal, pmt, ltv) => {
    const flags: DataQualityFlag[] = [];
    const [loan] = parseLoans(loanIndex([[1, 'Synthetic Loan T', bal, pmt, ltv]]), flags);
    const f = balanceFlags(flags);
    expect(f).toHaveLength(1);
    expect(f[0]!.severity).toBe('warn');
    expect(f[0]!.issue).toMatch(/implausib/i);
    expect(loan!.currentBalance).toBe(bal);
  });

  it('a normal balance is not flagged', () => {
    const flags: DataQualityFlag[] = [];
    parseLoans(loanIndex([[1, 'Synthetic Loan N', 4_000_000, 25_000, 0.35]]), flags);
    expect(balanceFlags(flags)).toHaveLength(0);
  });

  it('a lender-side tiny balance is not flagged (it never reaches the governor)', () => {
    const flags: DataQualityFlag[] = [];
    parseLoans(loanIndex([[1, 'Synthetic Note L', 6, 30_000, 0.55]], 'WE RECEIVE (Oxford is lender)'), flags);
    expect(balanceFlags(flags)).toHaveLength(0);
  });
});

function freshDb(): WarehouseDb {
  return openWarehouse(join(mkdtempSync(join(tmpdir(), 'occ-loan-tiny-')), 'w.db'));
}

function seed(db: WarehouseDb, propertyId: string, id: string, balance: number, ltv: number | null, pmt: number | null = null): void {
  db.prepare(
    `INSERT OR IGNORE INTO property_master (id, name, market, rentable_sf, acquisition_date)
     VALUES (?, ?, 'Synthetic', 20000, '2020-01-01')`,
  ).run(propertyId, `Synthetic ${propertyId}`);
  db.prepare(
    `INSERT INTO debt_positions (id, snapshot_date, property_id, loan_name, current_balance, rate, ltv, monthly_pmt, status)
     VALUES (?, '2026-12-01', ?, ?, ?, 0.06, ?, ?, 'active')`,
  ).run(id, propertyId, id, balance, ltv, pmt);
}

describe('computePortfolioAggregateLtv: an implausibly small balance is not covered debt', () => {
  // Truth in each case: $4.0M @ 35% + $6.0M @ 55% = $10.0M / $22.34M = 44.8%, above 40%.
  it.each([
    ['$6 meaning $6M', 6, 30_000],
    ['$0.01', 0.01, null],
    ['thousands-keyed', 6_000, 30],
    ['below its own monthly payment', 120_000, 150_000],
    ['below a sign-flipped monthly payment', 120_000, -150_000],
  ])('%s withholds the verdict instead of clearing', (_l, bal, pmt) => {
    const db = freshDb();
    seed(db, 'p1', 'l1', 4_000_000, 0.35, 25_000);
    seed(db, 'p2', 'l2', bal, 0.55, pmt);
    const agg = computePortfolioAggregateLtv(db, loadGovernors(db));
    expect(agg.complete).toBe(false);
    expect(agg.coveredLoanCount).toBe(1);
    expect(agg.clearedConservatively).toBeNull();
  });

  it('a book of plausible balances still clears (no over-withholding)', () => {
    const db = freshDb();
    seed(db, 'p1', 'l1', 4_000_000, 0.35, 25_000);
    seed(db, 'p2', 'l2', 1_000_000, 0.30, 6_000);
    const agg = computePortfolioAggregateLtv(db, loadGovernors(db));
    expect(agg.complete).toBe(true);
    expect(agg.clearedConservatively).toBe(true);
  });
});
