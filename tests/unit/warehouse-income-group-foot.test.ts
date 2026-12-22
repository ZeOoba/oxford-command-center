// tests/unit/warehouse-income-group-foot.test.ts
// Rent Manager can name a GL group like the section it sits in ("5015 INCOME"), so its subtotal "5015 Total INCOME"
// reads as the report's stated income total. The parser corrects ONLY the foot check, and only when the file itself
// proves the row was a group subtotal. Section closing and leafSum (ingest's sign-flip input) must never move: three
// earlier attempts changed them and could flip a whole expense side (refute wf_8046afa1-9c5, wf_91d9d496-678,
// wf_8a49142d-682). All amounts here are synthetic.
import ExcelJS from 'exceljs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { RawStatement } from '../../src/contracts/warehouse';
import { openWarehouse } from '../../server/warehouse/db';
import { ingestFile } from '../../server/warehouse/ingest';
import { seedMappings } from '../../server/warehouse/mapping';
import { seedPropertyMaster } from '../../server/warehouse/property-master';
import { parseQbExcel } from '../../server/warehouse/parse/qb-excel';

type Row = Array<string | number | null>;
const section = (name: string): Row => [null, name];
const group = (name: string): Row => [null, null, `     ${name}`];
const leaf = (name: string, amount: number): Row => [null, null, `          ${name}`, amount];
const fileTotal = (side: string, amount: number): Row => [null, 'TOTAL', side, amount];

async function write(rows: Row[], name = 'sheet.xlsx'): Promise<string> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Sheet1');
  for (const r of [['Profit & Loss'], ['01/01/25 - 12/31/25  (cash basis)'], ...rows]) ws.addRow(r);
  const file = join(mkdtempSync(join(tmpdir(), 'wh-')), name);
  await wb.xlsx.writeFile(file);
  return file;
}
const parse = async (rows: Row[]): Promise<RawStatement> => parseQbExcel(await write(rows));
const sec = (s: RawStatement, name: string) => s.sections.find((x) => x.name === name);

interface Shape { rent?: number; subtotal?: number; lateFee?: number; file?: number | null; header?: string }
/** The real layout: rent group, the "5015 INCOME" group, then more income groups, then TOTAL | INCOME. */
function groupNamedIncome({ rent = 100000, subtotal = 30, lateFee = 500, file = 100530, header = '5015 INCOME' }: Shape = {}): Row[] {
  return [
    section('INCOME'),
    group('5002 RENTAL INCOME'), leaf('5064 Rent', rent), leaf('5002 Total RENTAL INCOME', 100000),
    group(header), leaf('5050 NSF', 30), leaf('5015 Total INCOME', subtotal),
    group('5080 OTHER INCOME'), leaf('5042 Late Fee', lateFee), leaf('5080 Total OTHER INCOME', 500),
    ...(file === null ? [] : [fileTotal('INCOME', file)]),
    section('EXPENSE'), leaf('6285 HVAC Repair', 400), fileTotal('EXPENSE', 400),
  ];
}

describe('income group named like its section', () => {
  it('uses the file total, foots it against every income account, and leaves the sign input alone', async () => {
    const s = await parse(groupNamedIncome());
    expect(s.accounts.map((a) => a.name)).toEqual(['Rent', 'NSF', 'Late Fee', 'HVAC Repair']);
    expect(s.totalIncome).toBe(100530);
    expect(s.sections).toEqual([
      { name: 'INCOME', leafSum: 100030, statedTotal: null }, // leafSum still stops at the coded row, as before
      { name: 'EXPENSE', leafSum: 400, statedTotal: null },
      { name: 'INCOME (file total)', leafSum: 100530, statedTotal: 100530 },
      { name: 'EXPENSE (file total)', leafSum: 400, statedTotal: 400 },
    ]);
  });

  it.each<[string, Shape]>([
    ['an account in an earlier group is wrong', { rent: 90000 }],
    ['an account in a later group is wrong', { lateFee: 5000 }],
    ['the file total is wrong', { file: 120000 }],
    ['the subtotal does not equal its own group', { subtotal: 45 }],
    ['the file states no total', { file: null }],
    ['no group header carries the same code', { header: '5016 INCOME' }],
  ])('changes nothing when %s', async (_why, shape) => {
    const s = await parse(groupNamedIncome(shape));
    const subtotal = shape.subtotal ?? 30;
    expect(s.totalIncome).toBe(subtotal);
    expect(sec(s, 'INCOME')).toEqual({ name: 'INCOME', leafSum: (shape.rent ?? 100000) + 30, statedTotal: subtotal });
    expect(sec(s, 'INCOME (file total)')).toBeUndefined();
  });

  it('corrects every section-named group, not just the one that closed the section', async () => {
    const s = await parse([
      section('INCOME'), leaf('5064 Rent', 1000),
      group('5015 INCOME'), leaf('5050 NSF', 30), leaf('5015 Total INCOME', 30),
      group('5025 INCOME'), leaf('5042 Late Fee', 70), leaf('5025 Total INCOME', 70),
      fileTotal('INCOME', 1100),
    ]);
    expect(s.totalIncome).toBe(1100);
    expect(s.sections).toEqual([
      { name: 'INCOME', leafSum: 1030, statedTotal: null },
      { name: 'INCOME (file total)', leafSum: 1100, statedTotal: 1100 },
    ]);
  });

  // Refute wf_907f6921-520 (medium): both files are correct and clean without the correction, so it must not fire.
  it.each<[string, Row[]]>([
    ['the file total comes before the group', [
      section('INCOME'), fileTotal('INCOME', 0), section('EXPENSE'), leaf('6285 HVAC Repair', 400), fileTotal('EXPENSE', 400),
      section('INCOME'), group('5015 INCOME'), leaf('5064 Rent', 100000), leaf('5015 Total INCOME', 100000), fileTotal('INCOME', 100000),
    ]],
    ['an income account trails the file total', [
      section('INCOME'), group('5015 INCOME'), leaf('5064 Rent', 100000), leaf('5015 Total INCOME', 100000),
      leaf('5042 Late Fee', 500), fileTotal('INCOME', 100500), leaf('5099 Adjustment', -500),
    ]],
  ])('changes nothing when %s', async (_why, rows) => {
    const s = await parse(rows);
    expect(s.totalIncome).toBe(100000);
    expect(s.sections.filter((x) => x.name === 'INCOME').at(-1)).toEqual({ name: 'INCOME', leafSum: 100000, statedTotal: 100000 });
  });

  it('ignores a file total printed before the group even when it ties to every income account', async () => {
    const s = await parse([
      section('INCOME'), leaf('5064 Rent', 1000), fileTotal('INCOME', 1000),
      section('REVENUE'), leaf('5070 Credit', -30), group('5015 INCOME'), leaf('5050 NSF', 30), leaf('5015 Total INCOME', 30),
    ]);
    expect(s.totalIncome).toBe(30);
    expect(sec(s, 'REVENUE')).toEqual({ name: 'REVENUE', leafSum: 0, statedTotal: 30 });
  });
});

describe('layouts that broke the earlier attempts keep their section scope', () => {
  const loan = leaf('7100 Loan Principal', -500000);
  const wrapped = (before: Row[], middle: Row[] = []): Row[] => [
    section('INCOME'), leaf('4000 Rent', 200000),
    section('EXPENSE'), ...before, group('6000 OPERATING EXPENSES'), leaf('6100 Insurance', 12000), ...middle,
    leaf('6200 Taxes', 8000), leaf('6000 Total OPERATING EXPENSES', 20000), loan,
  ];
  it.each<[string, Row[], string, number, number]>([
    ['coded closer with no group header', [
      section('INCOME'), leaf('4000 Rent', 200000), leaf('4999 Total INCOME', 200000),
      section('OPERATING EXPENSES'), leaf('6100 Insurance', 12000), leaf('6999 Total OPERATING EXPENSES', 12000), loan,
    ], 'OPERATING EXPENSES', 12000, 12000],
    ['group that wraps the section', wrapped([]), 'EXPENSE', 20000, 20000],
    ['stray account before the wrapping group', wrapped([leaf('5900 Bank Fees', 50)]), 'EXPENSE', 20050, 20000],
    ['repeated group header', wrapped([], [group('6000 OPERATING EXPENSES')]), 'EXPENSE', 20000, 20000],
  ])('%s', async (_name, rows, name, leafSum, statedTotal) => {
    const s = await parse(rows);
    expect(sec(s, name)).toEqual({ name, leafSum, statedTotal });
    expect(s.totalExpense).toBe(statedTotal);
  });
});

describe('ingest', () => {
  const SEED = [
    { account: 'Rent', code: '5064', normalized_category: 'Rental Revenue', classification: 'revenue' },
    { account: 'NSF', code: '5050', normalized_category: 'Other Income', classification: 'revenue' },
    { account: 'Late Fee', code: '5042', normalized_category: 'Other Income', classification: 'revenue' },
    { account: 'HVAC Repair', code: '6285', normalized_category: 'Repairs & Maintenance', classification: 'opex' },
  ];
  async function run(shape: Shape) {
    const db = openWarehouse(join(mkdtempSync(join(tmpdir(), 'wh-')), 'f.sqlite'));
    seedPropertyMaster(db);
    seedMappings(db, SEED);
    const file = await write(groupNamedIncome(shape), 'P&L 2025 -- 1100 Rarig.xlsx');
    await ingestFile(db, file, { rawDir: join(mkdtempSync(join(tmpdir(), 'wh-')), 'raw'), importedAt: '2026-06-12T00:00:00Z' });
    const ledger = db.prepare('SELECT raw_account AS a, amount AS n FROM ledger_entries ORDER BY id').all() as Array<{ a: string; n: number }>;
    const kinds = (db.prepare("SELECT kind FROM data_quality_issues WHERE kind IN ('foot-mismatch', 'sign-normalized', 'sign-undecidable')").all() as Array<{ kind: string }>).map((k) => k.kind);
    db.close();
    return { ledger: Object.fromEntries(ledger.map((r) => [r.a, r.n])), kinds };
  }

  it('raises no foot mismatch on the correct file and stores every amount unflipped', async () => {
    const r = await run({});
    expect(r.kinds).toEqual([]);
    expect(r.ledger).toEqual({ Rent: 100000, NSF: 30, 'Late Fee': 500, 'HVAC Repair': 400 });
  });

  it('still raises both foot mismatches when an income account is wrong', async () => {
    expect((await run({ lateFee: 5000 })).kinds).toEqual(['foot-mismatch', 'foot-mismatch']);
  });
});
