// @vitest-environment node
//
// Every caller that can show a refi or cash-out signal must hand scoring the whole-portfolio LTV from
// the snapshot it has (ruling 2026-12-13). Metrics are stubbed so the property clears its own governors
// and the aggregate alone decides. Every figure is made up.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type * as metricsModule from '../../server/warehouse/metrics';

vi.mock('../../server/warehouse/metrics', async (original) => ({
  ...(await original<typeof metricsModule>()),
  propertyPeriodMetrics: () => [{ propertyId: 'prop-a', period: '2025', grainHint: 'year', basis: 'cash', noi: 240_000, oxfordNoi: 240_000 }],
}));
vi.mock('../../server/macro/fred', () => ({ fetchFredMacro: vi.fn().mockRejectedValue(new Error('no network in test')) }));

import { openWarehouse } from '../../server/warehouse/db';
import { debtApi } from '../../server/warehouse/debt-api';
import type { PortfolioSnapshot } from '../../src/contracts/index';

const snapshot = (oxfordValue: number) =>
  ({ properties: [{ id: 'prop-a', name: 'Prop A', type: 'Flex', lender: 'Test Bank', loanBalance: 1_000_000, oxfordValue, ltv: 0.3, flags: [] }], loans: [] }) as unknown as PortfolioSnapshot;

function seededDb() {
  const db = openWarehouse(join(mkdtempSync(join(tmpdir(), 'debt-ltv-routes-')), 'test.sqlite'));
  db.prepare(`INSERT INTO property_master (id, name, market, financial_mode, rentable_sf) VALUES ('prop-a', 'Prop A', 'Test', 'pnl', 10000)`).run();
  db.prepare(
    `INSERT INTO debt_positions (id, snapshot_date, property_id, loan_name, lender, current_balance, rate, monthly_pmt, is_demand, maturity_date, ltv, balloon, status)
     VALUES ('a', '2026-06-01', 'prop-a', 'a', 'Test Bank', 1000000, 0.05, 5000, 0, '2099-01-01', 0.3, 0, 'active')`,
  ).run();
  return db;
}

async function scoresSignal(getSnapshot: () => Promise<PortfolioSnapshot | null>): Promise<string> {
  const db = seededDb();
  const res = await debtApi(() => db, getSnapshot).request('/scores');
  expect(res.status).toBe(200);
  return ((await res.json()) as { scores: { signal: string }[] }).scores[0]!.signal;
}

describe('GET /refi-windows — publishes the ruled 40% aggregate', () => {
  const aggregate = async (getSnapshot: () => Promise<PortfolioSnapshot | null>) => {
    const db = seededDb();
    const res = await debtApi(() => db, getSnapshot).request('/refi-windows');
    expect(res.status).toBe(200);
    return ((await res.json()) as { portfolioAggregate: unknown }).portfolioAggregate;
  };
  it('reads the whole portfolio, and is unknown without a snapshot', async () => {
    expect(await aggregate(async () => snapshot(4_000_000))).toEqual({ ltv: 0.25, standing: 'clear', gap: null });
    expect(await aggregate(async () => snapshot(2_000_000))).toEqual({ ltv: 0.5, standing: 'breach', gap: null });
    expect(await aggregate(async () => null)).toMatchObject({ ltv: null, standing: 'unknown', gap: 'no portfolio snapshot is loaded' });
  });
  it('a fallback snapshot withholds the action on the live routes', async () => {
    const s = snapshot(4_000_000);
    expect(await scoresSignal(async () => ({ ...s, meta: { ...s.meta, fallback: true } }))).toBe('hold');
  });
});

describe('GET /scores — the aggregate comes from the live snapshot', () => {
  it('acts below 40%, withholds above it', async () => {
    expect(await scoresSignal(async () => snapshot(4_000_000))).toBe('cash-out');
    expect(await scoresSignal(async () => snapshot(2_000_000))).toBe('hold');
  });
  it('withholds, and still answers, with no snapshot or a failed read', async () => {
    expect(await scoresSignal(async () => null)).toBe('hold');
    expect(await scoresSignal(async () => { throw new Error('no workbook'); })).toBe('hold');
  });
});
