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
import type { DataQualityFlag, Loan } from '../../src/contracts/index';
import { openWarehouse, type WarehouseDb } from '../../server/warehouse/db';
import { computePortfolioAggregateLtv } from '../../server/warehouse/debt-maturity';
import { loadGovernors } from '../../server/warehouse/governors';
import { readUnreadableBalanceIds, writeDebtSnapshot } from '../../server/warehouse/debt-snapshot';
import { scoreDebtPositions } from '../../server/warehouse/debt-scoring';
import type { PeriodMetrics } from '../../src/contracts/warehouse';

type Cell = string | number | null | { error: string } | { formula: string; result?: number | { error: string } };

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

  it.each([
    ['4,000,000 USD', 4_000_000],
    ['USD 4,000,000', 4_000_000],
    ['$-4,000,000', -4_000_000],
    ['4,000,000  USD', 4_000_000],
    ['$4,000,000.', 4_000_000],
    ['+4000000', 4_000_000],
    ['$4,000,000.50', 4_000_000.5],
    [' $ 4,000,000 ', 4_000_000],
    ['-$4,000,000', -4_000_000],
    ['USD $4000000', 4_000_000],
  ])('an unambiguous text balance %s is read in full, not dropped to $0', (cell, expected) => {
    const flags: DataQualityFlag[] = [];
    const [loan] = parseLoans(loanIndex([[1, 'Synthetic Loan H', cell, 25_000, 0.35]]), flags);
    expect(loan!.currentBalance).toBe(expected);
    expect(balanceFlags(flags)).toHaveLength(0);
    expect(loan!.flags).toEqual([]);
  });

  it.each(['4,000,000 EUR', '4.000.000', '(4,000,000)', '4e6', '40%', 'USD', '4,000,000 TBD',
    '1,000,000 $900,000', '1,000,000\n900,000', '1,000,000 2026', '6,0', '4,000,00', '$1$2', '4000,000', '4 000 000', '+-4'])(
    'an ambiguous text balance %s stays unreadable',
    (cell) => {
      const flags: DataQualityFlag[] = [];
      const [loan] = parseLoans(loanIndex([[1, 'Synthetic Loan I', cell, 25_000, 0.35]]), flags);
      expect(loan!.currentBalance).toBe(0);
      expect(balanceFlags(flags)).toHaveLength(1);
    },
  );

  it.each([['400 digits', '9'.repeat(400)], ['a huge run of spaces', `USD${' '.repeat(3_000)}x`], ['two signs', '-$-4,000,000']])(
    '%s is unreadable, and is rejected quickly',
    (_l, raw) => {
      const started = performance.now();
      const flags: DataQualityFlag[] = [];
      const [loan] = parseLoans(loanIndex([[1, 'Synthetic Loan X', raw, 0, null]]), flags);
      expect(loan!.currentBalance).toBe(0);
      expect(flags.filter((f) => f.field === 'currentBalance')).toHaveLength(1);
      expect(performance.now() - started).toBeLessThan(2_000);
    },
  );

  it('a formula error flags the error text, never [object Object]', () => {
    const flags: DataQualityFlag[] = [];
    parseLoans(loanIndex([[1, 'Synthetic Loan J', { formula: 'X1', result: { error: '#REF!' } }, 25_000, 0.35]]), flags);
    expect(balanceFlags(flags)[0]!.rawValue).toBe('#REF!');
  });

  it('marks the loan record itself, without its name, only when the cell is unreadable', () => {
    const loans = parseLoans(loanIndex([[1, 'Synthetic Loan K', null, 0, null], [2, 'Synthetic Loan L', 0, 0, null]]), []);
    expect(loans[0]!.flags).toHaveLength(1);
    expect(JSON.stringify(loans[0]!.flags)).not.toContain('Synthetic');
    expect(loans[1]!.flags).toEqual([]);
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

function seed(db: WarehouseDb, propertyId: string, id: string, balance: number, ltv: number | null, rate = 0.06, lender: string | null = null): void {
  db.prepare(
    `INSERT OR IGNORE INTO property_master (id, name, market, rentable_sf, acquisition_date)
     VALUES (?, ?, 'Synthetic', 20000, '2020-01-01')`,
  ).run(propertyId, `Synthetic ${propertyId}`);
  db.prepare(
    `INSERT INTO debt_positions (id, snapshot_date, property_id, loan_name, current_balance, rate, ltv, lender, status)
     VALUES (?, '2026-12-01', ?, ?, ?, ?, ?, ?, 'active')`,
  ).run(id, propertyId, id, balance, rate, ltv, lender);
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

  it('keeps the above-ceiling verdict in a mixed book whose covered blend already breaches', () => {
    // Covered: $4.0M @ 55% + $1.0M @ 30% = 47.1%. A third loan at 50% cannot lower that to 40%.
    const db = freshDb();
    seed(db, 'p1', 'l1', 4_000_000, 0.55);
    seed(db, 'p2', 'l2', 1_000_000, 0.3);
    seed(db, 'p3', 'l3', 0, 0.5);
    const agg = computePortfolioAggregateLtv(db, loadGovernors(db));
    expect(agg.complete).toBe(false);
    expect(agg.clearedConservatively).toBe(false);
  });

  it('withholds the verdict when the covered blend is under the ceiling, even if the gap loan is above it', () => {
    const db = freshDb();
    seed(db, 'p1', 'l1', 1_000_000, 0.55);
    seed(db, 'p2', 'l2', 4_000_000, 0.3);
    seed(db, 'p3', 'l3', 0, 0.5);
    expect(computePortfolioAggregateLtv(db, loadGovernors(db)).clearedConservatively).toBeNull();
  });

  it('two numbers in one balance cell never clear the book', () => {
    const loans = parseLoans(
      loanIndex([[1, 'Synthetic A', 4_000_000, 25_000, 0.55], [2, 'Synthetic B', '1,000,000\n900,000', 9_000, 0.3]]),
      [],
    );
    const db = freshDb();
    loans.forEach((l, i) => seed(db, `p${i}`, l.id, l.absBalance, l.ltv ?? null));
    expect(computePortfolioAggregateLtv(db, loadGovernors(db)).clearedConservatively).not.toBe(true);
  });

  it('keeps the above-ceiling verdict when every loan LTV is above the ceiling (round 3)', () => {
    // No positive balance for l2 can bring a 55% / 50% book under 40%.
    const db = freshDb();
    seed(db, 'p1', 'l1', 4_000_000, 0.55);
    seed(db, 'p2', 'l2', 0, 0.5);
    const agg = computePortfolioAggregateLtv(db, loadGovernors(db));
    expect(agg.complete).toBe(false);
    expect(agg.clearedConservatively).toBe(false);
    expect(agg.note).toMatch(/no missing balance can bring/);
  });

  it.each([
    ['just below the ceiling', 0, 0.399],
    ['below the ceiling', 0, 0.3],
    ['with no LTV', 0, null],
    ['with a negative balance', -2_000_000, 0.9],
  ] as Array<[string, number, number | null]>)('withholds the verdict when the other loan is %s', (_l, balance, ltv) => {
    const db = freshDb();
    seed(db, 'p1', 'l1', 4_000_000, 0.55);
    seed(db, 'p2', 'l2', balance, ltv);
    expect(computePortfolioAggregateLtv(db, loadGovernors(db)).clearedConservatively).toBeNull();
  });

  it('withholds the verdict when an above-ceiling LTV equals its own rate (column drift)', () => {
    const db = freshDb();
    seed(db, 'p1', 'l1', 4_000_000, 0.55);
    seed(db, 'p2', 'l2', 0, 0.55, 0.55);
    expect(computePortfolioAggregateLtv(db, loadGovernors(db)).clearedConservatively).toBeNull();
  });

  it('withholds the verdict when a colliding AFFILIATE row shows the LTV column drifted', () => {
    const db = freshDb();
    seed(db, 'p1', 'l1', 4_000_000, 0.55);
    seed(db, 'p2', 'l2', 0, 0.5);
    seed(db, 'p3', 'aff', 1_000_000, 0.55, 0.55, 'Lender 05 / Oxford Capital');
    expect(computePortfolioAggregateLtv(db, loadGovernors(db)).clearedConservatively).toBeNull();
  });

  it('withholds the verdict when an above-ceiling book includes a multi-loan property', () => {
    const db = freshDb();
    seed(db, 'p1', 'l1', 4_000_000, 0.55);
    seed(db, 'p2', 'l2', 1_000_000, 0.5);
    seed(db, 'p2', 'l3', 1_000_000, 0.5);
    expect(computePortfolioAggregateLtv(db, loadGovernors(db)).clearedConservatively).toBeNull();
  });
});

describe('an unreadable balance survives the warehouse round trip', () => {
  const metrics = [
    { propertyId: 'p1', propertyName: 'Synthetic p1', period: '2025', grainHint: 'year', basis: 'cash', rentableSf: 10_000, ownershipPct: 1, revenue: 400_000, opex: 0, noi: 400_000, oxfordNoi: 400_000 },
  ] as unknown as PeriodMetrics[];
  const market = 0.045;

  function snapshot(db: WarehouseDb, balance: Cell, date: string, pmt: Cell = 0): Loan[] {
    db.prepare(
      `INSERT OR IGNORE INTO property_master (id, name, market, rentable_sf, acquisition_date)
       VALUES ('p1', 'Synthetic p1', 'Synthetic', 20000, '2020-01-01')`,
    ).run();
    const loans = parseLoans(
      loanIndex([[1, 'Synthetic Known', 1_000_000, 2_000, 0.3], [2, 'Synthetic Blank', balance, pmt, null]]),
      [],
    );
    const result = writeDebtSnapshot(db, loans, date, new Map(loans.map((l) => [l.id, 'p1'])));
    expect(result.written).toBe(2);
    return loans;
  }
  const score = (db: WarehouseDb) => scoreDebtPositions(db, metrics, market, '2026-06-01').find((s) => s.propertyId === 'p1')!;

  it.each([['blank', null], ['suffixed text', '$6.0M']] as Array<[string, Cell]>)(
    'a %s balance beside a typed $0 payment and no LTV withholds the property LTV',
    (_l, cell) => {
      const db = freshDb();
      snapshot(db, cell, '2026-06-01');
      const s = score(db);
      expect(s.ltv).toBeNull();
      expect(s.signal).toBe('hold');
      expect(s.dscr).not.toBeNull(); // the DSCR check keeps its measured value
    },
  );

  it('a typed $0 with the same empty cells (paid off) still reads the property LTV', () => {
    const db = freshDb();
    snapshot(db, 0, '2026-06-01');
    expect(score(db).ltv).toBeCloseTo(0.3, 10);
  });

  it('fixing the cell clears the mark on the next snapshot', () => {
    const db = freshDb();
    snapshot(db, null, '2026-06-01');
    expect(readUnreadableBalanceIds(db).size).toBe(1);
    snapshot(db, 0, '2026-06-02');
    expect(readUnreadableBalanceIds(db).size).toBe(0);
    expect(score(db).ltv).toBeCloseTo(0.3, 10);
  });

  it('a refused snapshot leaves the mark with the rows it describes', () => {
    const db = freshDb();
    snapshot(db, null, '2026-06-01');
    expect(writeDebtSnapshot(db, [], '2026-06-02').written).toBe(0);
    expect(readUnreadableBalanceIds(db).size).toBe(1);
  });

  it('a loan this snapshot could not rewrite (id collision) keeps its earlier mark', () => {
    const db = freshDb();
    const loans = snapshot(db, null, '2026-06-01');
    const fixed = { ...loans[1]!, flags: [] };
    const result = writeDebtSnapshot(db, [loans[0]!, fixed, { ...fixed }], '2026-06-02', new Map(loans.map((l) => [l.id, 'p1'])));
    expect(result.written).toBe(1);
    expect(readUnreadableBalanceIds(db)).toEqual(new Set([fixed.id]));
  });

  it.each(['{}', '[1]', 'not json'])('a malformed mark %s throws, and the next snapshot repairs it', (value) => {
    const db = freshDb();
    const loans = snapshot(db, null, '2026-06-01');
    db.prepare("UPDATE warehouse_meta SET value = ? WHERE key = 'debt_unreadable_balance_ids'").run(value);
    expect(() => readUnreadableBalanceIds(db)).toThrow(/malformed/);
    // Loan 2 is not rewritten (id collision), so its state stays unknown and it is marked.
    const copy = { ...loans[1]!, flags: [] };
    writeDebtSnapshot(db, [loans[0]!, copy, { ...copy }], '2026-06-02', new Map(loans.map((l) => [l.id, 'p1'])));
    expect(readUnreadableBalanceIds(db)).toEqual(new Set([copy.id]));
    snapshot(db, 0, '2026-06-03');
    expect(readUnreadableBalanceIds(db).size).toBe(0);
  });
});
