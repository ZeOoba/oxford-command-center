// tests/unit/warehouse-mapping-overrides.test.ts
//
// Manual mapping rulings: the narrower and the newer one hold, in place, on approve and on the next import, and a
// portfolio-wide ruling never picks an income/expense side for a row whose side is unknown (refute wf_de07ea4f-312).
import ExcelJS from 'exceljs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { addMappingOverride, approveImport } from '../../server/warehouse/actions';
import { openWarehouse, type WarehouseDb } from '../../server/warehouse/db';
import { ingestFile } from '../../server/warehouse/ingest';
import { resolveMapping, seedMappings } from '../../server/warehouse/mapping';
import { propertyPeriodMetrics } from '../../server/warehouse/metrics';
import { seedPropertyMaster } from '../../server/warehouse/property-master';

const RARIG = '1100-rarig-ave-columbus-oh';
const SEED = [
  { account: 'Rent', normalized_category: 'Rental Revenue', classification: 'revenue' },
  { account: 'HVAC Repair', normalized_category: 'Repairs & Maintenance', classification: 'opex' },
  { account: 'Gas', normalized_category: 'Utility Recovery', classification: 'recovery' },
  { account: 'Gas', normalized_category: 'Utilities', classification: 'opex' },
];

type Lines = Array<[account: string, amount: number]>;
interface Statement { income?: Lines; expense?: Lines; other?: Lines }

function warehouse() {
  const dir = mkdtempSync(join(tmpdir(), 'wh-overrides-'));
  const db = openWarehouse(join(dir, 'f.sqlite'));
  seedPropertyMaster(db);
  seedMappings(db, SEED);
  return { db, dir };
}
type W = ReturnType<typeof warehouse>;

/** A 2025 statement for one property. `rent` varies the bytes, so a second drop is a fresh export of the same period. */
async function drop(w: W, s: Statement, rent = 100000) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Sheet1');
  const section = (name: string, lines: Lines) => [[null, name, null, null], ...lines.map(([a, n]) => [null, null, `     ${a}`, n])];
  for (const r of [
    ['Profit & Loss', null, null, null],
    ['Property: 1100 Rarig Ave', null, null, null],
    ['01/01/25 - 12/31/25  (cash basis)', null, null, null],
    ...section('INCOME', [['Rent', rent], ...(s.income ?? [])]),
    ...section('EXPENSE', [['HVAC Repair', 5000], ...(s.expense ?? [])]),
    ...(s.other ? section('OTHER ITEMS', s.other) : []),
  ]) ws.addRow(r);
  const file = join(w.dir, 'P&L 2025 -- 1100 Rarig.xlsx');
  await wb.xlsx.writeFile(file);
  return ingestFile(w.db, file, { rawDir: join(w.dir, 'raw'), importedAt: '2026-12-24T00:00:00Z' });
}
const rule = (db: WarehouseDb, account: string, classification: string, propertyId?: string) =>
  addMappingOverride(db, { account, normalizedCategory: classification, classification, propertyId });
const classes = (db: WarehouseDb, account: string) =>
  (db.prepare('SELECT classification AS c FROM ledger_entries WHERE is_active=1 AND raw_account=? ORDER BY id').all(account) as Array<{ c: string }>).map((r) => r.c);
const noi = (db: WarehouseDb) => propertyPeriodMetrics(db).find((m) => m.propertyId === RARIG && m.period === '2025')?.noi;
const sideIssues = (db: WarehouseDb) =>
  db.prepare("SELECT import_id AS importId, detail FROM data_quality_issues WHERE kind='side-unclear' AND status='open'").all() as Array<{ importId: number; detail: string }>;

const GAS: Statement = { income: [['Gas', 20000]], expense: [['Gas', 30000]] };
const HELD: Statement = { ...GAS, expense: [['Gas', 30000], ['Zorvane', 1000]] }; // Zorvane is unmapped, so ingest holds it

describe('the narrower and the newer ruling hold', () => {
  it('a portfolio-wide override leaves a property ruling alone, in place and on the next import', async () => {
    const w = warehouse();
    await drop(w, {});
    rule(w.db, 'HVAC Repair', 'capex', RARIG);
    expect(rule(w.db, 'HVAC Repair', 'opex').rederived).toBe(0);
    expect(classes(w.db, 'HVAC Repair')).toEqual(['capex']);
    await drop(w, {}, 100001);
    expect(classes(w.db, 'HVAC Repair')).toEqual(['capex']);
  });

  it.each([['portfolio-wide', undefined], ['property', RARIG]])('a corrected %s override still holds after the next import', async (_n, propertyId) => {
    const w = warehouse();
    await drop(w, {});
    rule(w.db, 'HVAC Repair', 'capex', propertyId);
    rule(w.db, 'HVAC Repair', 'ti', propertyId);
    expect(classes(w.db, 'HVAC Repair')).toEqual(['ti']);
    await drop(w, {}, 100001);
    expect(classes(w.db, 'HVAC Repair')).toEqual(['ti']);
  });

  it('control: an account seeded on both sides keeps its seed order when no side is known', () => {
    expect(resolveMapping(warehouse().db, 'Gas').classification).toBe('recovery');
  });
});

const sides = (db: WarehouseDb, account: string) =>
  (db.prepare('SELECT statement_side AS s FROM ledger_entries WHERE raw_account=? ORDER BY id').all(account) as Array<{ s: string | null }>).map((r) => r.s);
/** Make every row look like one imported before migration 043: its side was never stored. */
const forgetSides = (db: WarehouseDb) => db.exec('UPDATE ledger_entries SET statement_side = NULL');

describe('the statement side is stored at import and decides later rulings', () => {
  it('stores income, expense or none from the section, never from the mapping', async () => {
    const w = warehouse();
    rule(w.db, 'Gas', 'excluded');
    await drop(w, { ...GAS, other: [['Gas', 1]] });
    expect(sides(w.db, 'Gas')).toEqual(['income', 'expense', 'none']);
  });

  it('an excluded row keeps its side: a correction reaches only the matching side, on approve and in place', async () => {
    const w = warehouse();
    rule(w.db, 'Gas', 'excluded');
    const held = await drop(w, HELD);
    rule(w.db, 'Zorvane', 'opex');
    rule(w.db, 'Gas', 'opex');
    expect(approveImport(w.db, held.importId!)).toEqual({ ok: true });
    expect(classes(w.db, 'Gas')).toEqual(['excluded', 'opex']);
    expect(noi(w.db)).toBe(64000);
    rule(w.db, 'Gas', 'excluded');
    expect(rule(w.db, 'Gas', 'opex')).toMatchObject({ rederived: 1, sideUnclear: 0 });
    expect(classes(w.db, 'Gas')).toEqual(['excluded', 'opex']);
  });

  // Every order of the same drop and rulings must end the same way: the same NOI, or a refusal.
  const OUTCOME = async (rulings: string[], dropAt: number, s: Statement, account: string) => {
    const w = warehouse();
    let importId = 0;
    for (let i = 0; i <= rulings.length; i++) {
      if (i === dropAt) importId = (await drop(w, s)).importId!;
      if (i < rulings.length) rule(w.db, account, rulings[i]!);
    }
    const status = () => (w.db.prepare('SELECT status FROM import_batches WHERE id=?').get(importId) as { status: string }).status;
    if (status() === 'pending-review') {
      const r = approveImport(w.db, importId);
      if (!r.ok) return `refused: ${r.reason ?? 'unmapped'}`;
    }
    return sideIssues(w.db).length ? 'refused: side-unclear' : noi(w.db); // a committed row left alone is flagged instead
  };
  const NO_SIDE: Statement = { other: [['Zorvane', 20000]] };
  it.each([
    ['opex then other-income, no side', ['opex', 'other-income'], NO_SIDE, 'Zorvane', 115000],
    ['other-income then opex, no side', ['other-income', 'opex'], NO_SIDE, 'Zorvane', 75000],
    ['excluded then other-income, no side', ['excluded', 'other-income'], NO_SIDE, 'Zorvane', 115000],
    ['opex on an account seeded on both sides, no side', ['opex'], { other: [['Gas', 10000]] }, 'Gas', 'refused: side-unclear'],
    ['excluded then opex, both sides', ['excluded', 'opex'], GAS, 'Gas', 65000],
    ['opex then other-income, expense side', ['opex', 'other-income'], { expense: [['Zorvane', 1000]] }, 'Zorvane', 94000],
  ] as Array<[string, string[], Statement, string, number | string]>)('import order does not matter: %s', async (_n, rulings, s, account, expected) => {
    for (let dropAt = 0; dropAt <= rulings.length; dropAt++) expect(await OUTCOME(rulings, dropAt, s, account)).toBe(expected);
  });

  it('a corrected wrong-side ruling does not make an account two-sided', async () => {
    const w = warehouse();
    rule(w.db, 'Zorvane', 'other-income');
    rule(w.db, 'Zorvane', 'opex');
    expect((await drop(w, { other: [['Zorvane', 1000]] })).status).toBe('committed');
    expect(noi(w.db)).toBe(94000);
  });
});

describe('when the side is unknown, a portfolio-wide ruling is held, not guessed', () => {
  it('no side in the section: an account seeded on both sides is held until a property ruling', async () => {
    const w = warehouse();
    await drop(w, { other: [['Gas', 1000]] });
    expect(rule(w.db, 'Gas', 'opex')).toMatchObject({ rederived: 0, sideUnclear: 1 });
    const r = await drop(w, { other: [['Gas', 1000]], expense: [['Quillon', 1]] }, 100001);
    expect(r.status).toBe('pending-review');
    // Quillon is plainly unmapped: it is asked for next, not under the property-only form
    expect(approveImport(w.db, r.importId!)).toMatchObject({ ok: false, reason: 'side-unclear', unmapped: ['Gas'] });
    rule(w.db, 'Gas', 'opex', RARIG);
    expect(approveImport(w.db, r.importId!)).toEqual({ ok: false, unmapped: ['Quillon'] });
    rule(w.db, 'Quillon', 'opex');
    expect(approveImport(w.db, r.importId!)).toEqual({ ok: true });
    expect(noi(w.db)).toBe(94000);
  });

  it('a pending import from before the side was stored: approve refuses, a fresh export resolves each side', async () => {
    const w = warehouse();
    rule(w.db, 'Gas', 'excluded');
    const held = await drop(w, HELD);
    forgetSides(w.db);
    rule(w.db, 'Zorvane', 'opex');
    rule(w.db, 'Gas', 'opex');
    const refusal = approveImport(w.db, held.importId!);
    expect(refusal).toMatchObject({ ok: false, reason: 'side-unclear', unmapped: ['Gas'] });
    expect(JSON.stringify(refusal)).toContain('fresh export');
    expect((await drop(w, HELD, 100000.01)).status).toBe('committed');
    expect(noi(w.db)).toBeCloseTo(64000, 0);
  });

  it('a committed import from before: excluded rows are left and flagged once, and the flag closes when settled', async () => {
    const w = warehouse();
    rule(w.db, 'HVAC Repair', 'excluded');
    const r = await drop(w, {});
    forgetSides(w.db);
    expect(rule(w.db, 'HVAC Repair', 'opex')).toMatchObject({ rederived: 0, sideUnclear: 1 });
    rule(w.db, 'HVAC Repair', 'capex');
    expect(classes(w.db, 'HVAC Repair')).toEqual(['excluded']);
    expect(sideIssues(w.db)).toMatchObject([{ importId: r.importId }]);
    expect(sideIssues(w.db)[0]!.detail).toContain('both income and expense');
    rule(w.db, 'HVAC Repair', 'opex', RARIG);
    expect(sideIssues(w.db)).toEqual([]);
    expect(noi(w.db)).toBe(95000);
  });

  it('an import from before: excluding an account and changing it back works on each side, in place', async () => {
    const w = warehouse();
    await drop(w, GAS);
    forgetSides(w.db);
    rule(w.db, 'Gas', 'excluded');
    expect(rule(w.db, 'Gas', 'opex')).toMatchObject({ rederived: 1, sideUnclear: 0 });
    expect(rule(w.db, 'Gas', 'other-income')).toMatchObject({ rederived: 1, sideUnclear: 0 });
    expect(classes(w.db, 'Gas')).toEqual(['other-income', 'opex']);
    expect(noi(w.db)).toBe(85000);
  });

  it('an import from before: the same holds when the exclusion lands at approve', async () => {
    const w = warehouse();
    const held = await drop(w, HELD);
    forgetSides(w.db);
    rule(w.db, 'Zorvane', 'opex');
    rule(w.db, 'Gas', 'excluded');
    expect(approveImport(w.db, held.importId!)).toEqual({ ok: true });
    expect(rule(w.db, 'Gas', 'opex')).toMatchObject({ rederived: 1, sideUnclear: 0 });
    expect(classes(w.db, 'Gas')).toEqual(['excluded', 'opex']);
  });

  it('an import from before: a property ruling across sides does not change the side the row is known to have', async () => {
    const w = warehouse();
    await drop(w, GAS);
    forgetSides(w.db);
    rule(w.db, 'Gas', 'opex', RARIG);
    expect(sides(w.db, 'Gas')).toEqual(['income', 'expense']);
  });

  it('a row from before that is not excluded keeps the side of its class', async () => {
    const w = warehouse();
    await drop(w, GAS);
    forgetSides(w.db);
    expect(rule(w.db, 'Gas', 'opex')).toMatchObject({ rederived: 1, sideUnclear: 0 });
    expect(classes(w.db, 'Gas')).toEqual(['recovery', 'opex']);
  });
});
