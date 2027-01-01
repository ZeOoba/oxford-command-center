// Residual of audit 2026-12-10 HIGH #6 (left open by #637): a Loan Index balance typed as a tiny
// POSITIVE number beside a real LTV -- `6` meaning $6M, `0.01`, or `6000` keyed in thousands --
// counted as real covered debt with a near-zero implied value. Covered, it adds almost nothing to
// either sum, so the aggregate is computed over the other loans and can clear the 40% ceiling;
// in debt-scoring it loses the largest-balance pick, so the property LTV comes from a smaller loan.
//
// Plausibility rule (isImplausibleLoanBalance): a positive balance below MIN_PLAUSIBLE_LOAN_BALANCE
// or below 24x the loan's own monthly payment is unknown. Parser flags it; both governor paths withhold.
//
// All loans below are synthetic.
import { UNREADABLE_PAYMENT_ISSUE } from '../../src/analytics/debt-basis';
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
  MIN_PLAUSIBLE_BALANCE_IN_PAYMENTS,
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
    [600_000, 38_000], // $6.0M with a digit missing: 15.8 payments
    [911_999, 38_000], // just under 24 payments
  ])('balance %s with payment %s is implausible', (bal, pmt) => {
    expect(isImplausibleLoanBalance(bal, pmt)).toBe(true);
  });

  it.each([
    [0, null], // zero / negative are the blank-cell rules' concern, not this one
    [-5, null],
    [MIN_PLAUSIBLE_LOAN_BALANCE, null],
    [4_000_000, 25_000],
    [912_000, 38_000], // exactly 24 payments
    [120_000, 5_000],
    [600_000, null], // no payment to compare against: only the floor applies
    [600_000, 0],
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
    ['a digit missing from $6.0M', 600_000, 38_000, 0.55],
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

  it.each([['38k'], ['38.0K'], ['(38,000)']])(
    'a text payment of %s is flagged: it can switch the payment rule off',
    (pmt) => {
      const flags: DataQualityFlag[] = [];
      const [loan] = parseLoans(loanIndex([[1, 'Synthetic Loan P', 600_000, pmt, 0.55]]), flags);
      expect(loan!.flags.map((x) => x.issue)).toEqual([UNREADABLE_PAYMENT_ISSUE]);
      const f = flags.filter((x) => x.entity === 'loans' && x.field === 'monthlyPmt');
      expect(f).toHaveLength(1);
      expect(f[0]!.severity).toBe('warn');
      expect(f[0]!.rawValue).toBe(pmt);
    },
  );

  it.each([[38_000], ['$38,000'], [null], ['n/a'], ['-']])('a payment cell of %s raises no payment flag', (pmt) => {
    const flags: DataQualityFlag[] = [];
    const [loan] = parseLoans(loanIndex([[1, 'Synthetic Loan Q', 4_000_000, pmt, 0.35]]), flags);
    expect(loan!.flags).toEqual([]);
    expect(flags.filter((x) => x.field === 'monthlyPmt')).toHaveLength(0);
  });

  it('a lender-side text payment raises no payment flag', () => {
    const flags: DataQualityFlag[] = [];
    parseLoans(loanIndex([[1, 'Synthetic Note M', 600_000, '38k', 0.55]], 'WE RECEIVE (Oxford is lender)'), flags);
    expect(flags.filter((x) => x.field === 'monthlyPmt')).toHaveLength(0);
  });

  it('an LTV typed as 0 beside a real balance is flagged; a paid-off row with 0 LTV is not', () => {
    const flags: DataQualityFlag[] = [];
    parseLoans(
      loanIndex([
        [1, 'Synthetic Loan R', 6_000_000, 38_000, 0],
        [2, 'Synthetic Loan S', 0, 0, 0],
        [3, 'Synthetic Loan U', 4_000_000, 25_000, 0.35],
      ]),
      flags,
    );
    const f = flags.filter((x) => x.entity === 'loans' && x.field === 'ltv');
    expect(f).toHaveLength(1);
    expect(f[0]!.severity).toBe('warn');
    expect(f[0]!.issue).toContain('Synthetic Loan R');
  });

  it('a $0 balance beside a negative payment is flagged as contradicted, and so is the payment', () => {
    const flags: DataQualityFlag[] = [];
    const [loan] = parseLoans(loanIndex([[1, 'Synthetic Loan N', 0, -30_000, null]]), flags);
    expect(loan!.flags).toEqual([]); // the payment is usable at its full size
    expect(flags.filter((x) => x.field === 'currentBalance')).toHaveLength(1);
    expect(flags.find((x) => x.field === 'monthlyPmt')?.issue).toMatch(/negative/);
  });

  it('a payment cell holding a formula error is flagged', () => {
    const ws = loanIndex([[1, 'Synthetic Loan E', 600_000, null, 0.35]]);
    ws.eachRow((r) => {
      if (r.getCell(2).value === 'Synthetic Loan E') r.getCell(6).value = { error: '#REF!' };
    });
    const flags: DataQualityFlag[] = [];
    expect(parseLoans(ws, flags)[0]!.flags.map((x) => x.issue)).toEqual([UNREADABLE_PAYMENT_ISSUE]);
    const f = flags.filter((x) => x.field === 'monthlyPmt');
    expect(f).toHaveLength(1);
    expect(f[0]!.rawValue).toBe('#REF!');
  });

  it('a negative LTV is flagged; a lender-side row with 0 LTV is not', () => {
    const flags: DataQualityFlag[] = [];
    parseLoans(loanIndex([[1, 'Synthetic Loan V', 6_000_000, 38_000, -0.3]]), flags);
    expect(flags.filter((x) => x.field === 'ltv')).toHaveLength(1);
    const lender: DataQualityFlag[] = [];
    parseLoans(loanIndex([[1, 'Synthetic Loan V', 6_000_000, -38_000, 0]], 'WE RECEIVE (Oxford is lender)'), lender);
    expect(lender.filter((x) => x.field === 'ltv' || x.field === 'monthlyPmt')).toHaveLength(0);
  });

  it('pins the approved numbers: $50,000 floor and 24 payments', () => {
    expect(MIN_PLAUSIBLE_LOAN_BALANCE).toBe(50_000);
    expect(MIN_PLAUSIBLE_BALANCE_IN_PAYMENTS).toBe(24);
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
    ['a digit missing from $6.0M', 600_000, 38_000],
  ])('%s withholds the verdict instead of clearing', (_l, bal, pmt) => {
    const db = freshDb();
    seed(db, 'p1', 'l1', 4_000_000, 0.35, 25_000);
    seed(db, 'p2', 'l2', bal, 0.55, pmt);
    const agg = computePortfolioAggregateLtv(db, loadGovernors(db));
    expect(agg.complete).toBe(false);
    expect(agg.coveredLoanCount).toBe(1);
    expect(agg.clearedConservatively).toBeNull();
  });

  it('keeps the above-ceiling verdict when the tiny-balance loan is above the ceiling too', () => {
    const db = freshDb();
    seed(db, 'p1', 'l1', 4_000_000, 0.5, 25_000);
    seed(db, 'p2', 'l2', 600_000, 0.55, 38_000);
    const agg = computePortfolioAggregateLtv(db, loadGovernors(db));
    expect(agg.complete).toBe(false);
    expect(agg.clearedConservatively).toBe(false);
  });

  it('keeps the above-ceiling verdict when every balance is tiny and every LTV is above the ceiling', () => {
    const db = freshDb();
    seed(db, 'p1', 'l1', 6_000, 0.55, 38);
    seed(db, 'p2', 'l2', 4_000, 0.5, 25);
    const agg = computePortfolioAggregateLtv(db, loadGovernors(db));
    expect(agg.aggregateLtv).toBeNull();
    expect(agg.clearedConservatively).toBe(false);
    expect(agg.note).toMatch(/at least one loan is above the aggregate ceiling/);
  });

  it.each([
    ['all exactly at the ceiling', 6_000, 0.4],
    ['one under the ceiling', 6_000, 0.35],
    ['a $0 balance, which may be paid off', 0, 0.55],
  ])('a book with no usable balance keeps no verdict: %s', (_l, bal, ltv) => {
    const db = freshDb();
    seed(db, 'p1', 'l1', bal, ltv, 38);
    seed(db, 'p2', 'l2', 0, 0.4, 25);
    expect(computePortfolioAggregateLtv(db, loadGovernors(db)).clearedConservatively).toBeNull();
  });

  it('a covered blend exactly at the ceiling plus a tiny-balance loan above it stays a breach', () => {
    const verdict = (coveredLtv: number) => {
      const db = freshDb();
      seed(db, 'p1', 'l1', 4_000_000, coveredLtv, 25_000);
      seed(db, 'p2', 'l2', 6, 0.55, 25_000);
      return computePortfolioAggregateLtv(db, loadGovernors(db)).clearedConservatively;
    };
    expect(verdict(0.4)).toBe(false);
    expect(verdict(0.39)).toBeNull();
  });

  it('a gap loan at exactly 40.0% cannot undo a breach; one just under it can', () => {
    const verdict = (gapLtv: number) => {
      const db = freshDb();
      seed(db, 'p1', 'l1', 4_000_000, 0.5, 25_000);
      seed(db, 'p2', 'l2', 0, gapLtv, 25_000);
      return computePortfolioAggregateLtv(db, loadGovernors(db)).clearedConservatively;
    };
    expect(verdict(0.4)).toBe(false);
    expect(verdict(0.399)).toBeNull();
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
