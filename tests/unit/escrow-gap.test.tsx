// Red Branch warning (Gabriel 2026-12-15): ledger NOI leaves out escrow funding by ruling, so where the
// lender pays the bills the NOI is too high. The engine measures the gap; three screens label it.
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openWarehouse } from '../../server/warehouse/db';
import { propertyPeriodMetrics } from '../../server/warehouse/metrics';
import { seedPropertyMaster } from '../../server/warehouse/property-master';
import { PeriodMetricsSchema, type PeriodMetrics } from '../../src/contracts/warehouse';
import { escrowGap } from '../../src/modules/intel/escrow-gap';
import { NoiMatrixCard } from '../../src/modules/intel/BenchmarksView';

afterEach(cleanup);

const ID = '9050-red-branch-rd-columbia-md';
type Line = [account: string, category: string, classification: string, amount: number];
const RENT: Line = ['Rent', 'Rental Revenue', 'revenue', 100_000];
const TAX_ESCROW: Line = ['Real Estate Tax Escrow', 'Taxes', 'excluded', 12_000];
const INS_ESCROW: Line = ['Insurance Escrow', 'Insurance', 'excluded', 3_000];

function metricsFor(batches: { end: string; grain: string; lines: Line[] }[]): PeriodMetrics {
  const db = openWarehouse(join(mkdtempSync(join(tmpdir(), 'esc-')), 'f.sqlite'));
  try {
    seedPropertyMaster(db);
    batches.forEach((b, i) => {
      const id = db
        .prepare(
          `INSERT INTO import_batches (file_name, file_hash, raw_path, imported_at, property_id, period_start, period_end, period_grain, basis, version, status)
           VALUES (?, ?, 'x', '2026-01-01', ?, '2026-01-01', ?, ?, 'cash', 1, 'committed')`,
        )
        .run(`f${i}`, `h${i}`, ID, b.end, b.grain).lastInsertRowid;
      const ins = db.prepare(
        `INSERT INTO ledger_entries (import_id, property_id, period, raw_account, amount, normalized_category, classification) VALUES (?, ?, '2026', ?, ?, ?, ?)`,
      );
      for (const [account, category, cls, amount] of b.lines) ins.run(id, ID, account, amount, category, cls);
    });
    return propertyPeriodMetrics(db).find((m) => m.propertyId === ID)!;
  } finally {
    db.close();
  }
}
const one = (...lines: Line[]) => metricsFor([{ end: '2026-12-31', grain: 'year', lines }]);

describe('escrowNotInNoi', () => {
  it('reports escrow with no booked bill, and leaves NOI alone', () => {
    const m = one(RENT, TAX_ESCROW, INS_ESCROW);
    expect(m.escrowNotInNoi).toBe(15_000);
    expect(m.noi).toBe(100_000);
    expect(m.opex).toBe(0);
    expect(PeriodMetricsSchema.parse(m).escrowNotInNoi).toBe(15_000); // survives the API contract
  });

  it('is not hidden by a small unrelated policy: only the booked amount comes off', () => {
    expect(one(RENT, TAX_ESCROW, INS_ESCROW, ['Blanket Crime', 'Insurance', 'opex', 250]).escrowNotInNoi).toBe(14_750);
  });

  it('is absent when the real bills are booked, and one kind never offsets the other', () => {
    expect(one(RENT, TAX_ESCROW, ['Real Estate Taxes', 'Taxes', 'opex', 12_500])).not.toHaveProperty('escrowNotInNoi');
    expect(one(RENT, INS_ESCROW, ['Real Estate Taxes', 'Taxes', 'opex', 50_000]).escrowNotInNoi).toBe(3_000);
  });

  it('ignores excluded income taxes, unclassified escrow and net escrow refunds', () => {
    const m = one(RENT, ['Fed', 'Taxes', 'excluded', 7_000], ['Escrow - Other', 'Unmapped', 'excluded', 9_000], ['Insurance Escrow', 'Insurance', 'excluded', -500]);
    expect(m).not.toHaveProperty('escrowNotInNoi');
  });

  it('reads only the batch the NOI comes from', () => {
    const m = metricsFor([
      { end: '2026-06-30', grain: 'ytd', lines: [RENT, ['Real Estate Tax Escrow', 'Taxes', 'excluded', 6_000]] },
      { end: '2026-11-30', grain: 'ytd', lines: [RENT, TAX_ESCROW] },
    ]);
    expect(m.escrowNotInNoi).toBe(12_000);
  });
});

describe('escrowGap', () => {
  const row = (over: Partial<PeriodMetrics>): PeriodMetrics => ({ ...one(RENT), ...over });

  it('is null when no row has a gap', () => {
    expect(escrowGap([])).toBeNull();
    expect(escrowGap([row({})])).toBeNull();
  });

  it('totals the gaps, weights them for Oxford share, and names the properties', () => {
    const rows = [row({ propertyName: 'Alpha', ownershipPct: 0.5, escrowNotInNoi: 150_000 }), row({ propertyName: 'Bravo' })];
    expect(escrowGap(rows)!.text).toBe('~$150K too high: escrow not counted');
    expect(escrowGap(rows)!.title).toContain('Alpha');
    expect(escrowGap(rows)!.title).not.toContain('Bravo');
    expect(escrowGap(rows, { oxfordShare: true })!.text).toBe('~$75K too high: escrow not counted');
  });

  it('marks only the affected cell of the NOI table', () => {
    const matrix = ['2025', '2026'].map((period) => ({ propertyId: ID, propertyName: 'Alpha', period, noi: 100_000 }));
    render(<NoiMatrixCard matrix={matrix} metrics={[row({ period: '2026', escrowNotInNoi: 15_000 }), row({ period: '2025' })]} />);
    const cells = within(screen.getByText('Alpha').closest('tr')!).getAllByRole('cell');
    expect(cells.filter((c) => /too high/.test(c.textContent ?? ''))).toHaveLength(1);
    expect(cells.at(-1)!.textContent).toMatch(/too high/);
  });
});
