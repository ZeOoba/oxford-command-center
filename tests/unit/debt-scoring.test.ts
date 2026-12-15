// @vitest-environment node
//
// tests/unit/debt-scoring.test.ts
//
// Phase 2 Step 4 — Debt/Refi scoring engine.
// All 10 required test cases per spec.
//
// Uses in-memory SQLite (tmpdir) with full migrations — never touches the live warehouse.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openWarehouse } from '../../server/warehouse/db';
import type { WarehouseDb } from '../../server/warehouse/db';
import { scoreDebtPositions, noDebtScore } from '../../server/warehouse/debt-scoring';
import { CAPITAL_CONFIG } from '../../server/warehouse/capital-config';
import { RATIFIED_GOVERNORS } from '../../src/contracts/governor-constants';
import { clearPortfolio } from '../support/ltv';
import type { PeriodMetrics } from '../../src/contracts/warehouse';

// --- helpers ---

function freshDb(): WarehouseDb {
  const dir = mkdtempSync(join(tmpdir(), 'debt-scoring-test-'));
  const db = openWarehouse(join(dir, 'test.sqlite'));
  // Seed property_master with two test properties so property name lookup works
  db.prepare(`
    INSERT OR IGNORE INTO property_master
      (id, name, market, financial_mode, rentable_sf, acquisition_date,
       ownership_pct, ownership_status)
    VALUES (?, ?, 'Test Market', 'pnl', 10000, '2020-01-01', 1, 'active')
  `).run('prop-a', 'Test Property A');
  db.prepare(`
    INSERT OR IGNORE INTO property_master
      (id, name, market, financial_mode, rentable_sf, acquisition_date,
       ownership_pct, ownership_status)
    VALUES (?, ?, 'Test Market', 'pnl', 10000, '2020-01-01', 1, 'active')
  `).run('prop-b', 'Test Property B');
  return db;
}

/** Insert a minimal active debt_positions row. */
function insertLoan(
  db: WarehouseDb,
  overrides: {
    id?: string;
    property_id?: string;
    current_balance?: number;
    rate?: number | null;
    monthly_pmt?: number | null;
    annual_interest?: number | null;
    annual_principal?: number | null;
    is_demand?: number;
    maturity_date?: string | null;
    months_to_maturity?: number | null;
    ltv?: number | null;
    status?: string;
    snapshot_date?: string;
    lender?: string;
  } = {},
): void {
  const row = {
    id: overrides.id ?? 'loan-001',
    snapshot_date: overrides.snapshot_date ?? '2026-06-01',
    property_id: overrides.property_id ?? 'prop-a',
    loan_name: 'Test Mortgage',
    lender: overrides.lender ?? 'Test Bank',
    original_principal: 1_000_000,
    current_balance: overrides.current_balance ?? 800_000,
    rate: overrides.rate !== undefined ? overrides.rate : 0.065,
    loan_type: 'Amortizing',
    monthly_pmt: overrides.monthly_pmt !== undefined ? overrides.monthly_pmt : 5_500,
    annual_interest: overrides.annual_interest !== undefined ? overrides.annual_interest : null,
    annual_principal: overrides.annual_principal !== undefined ? overrides.annual_principal : null,
    is_demand: overrides.is_demand ?? 0,
    // Defaults to null (not a fixed date) — scoreDebtPositions now prefers a fresh recompute from
    // maturity_date over the stored months_to_maturity whenever maturity_date is present, so a
    // fixture that wants to control months_to_maturity directly (nearly every test below) must
    // leave maturity_date unset to exercise the fallback path. Tests exercising the fresh path
    // explicitly pass maturity_date.
    maturity_date: overrides.maturity_date !== undefined ? overrides.maturity_date : null,
    months_to_maturity: overrides.months_to_maturity !== undefined ? overrides.months_to_maturity : 42,
    ltv: overrides.ltv !== undefined ? overrides.ltv : 0.30,
    balloon: 0,
    status: overrides.status ?? 'active',
  };
  db.prepare(`
    INSERT INTO debt_positions
      (id, snapshot_date, property_id, loan_name, lender, original_principal, current_balance,
       rate, loan_type, monthly_pmt, annual_interest, annual_principal,
       is_demand, maturity_date, months_to_maturity, ltv, balloon, status)
    VALUES
      (@id, @snapshot_date, @property_id, @loan_name, @lender, @original_principal, @current_balance,
       @rate, @loan_type, @monthly_pmt, @annual_interest, @annual_principal,
       @is_demand, @maturity_date, @months_to_maturity, @ltv, @balloon, @status)
  `).run(row);
}

/**
 * Minimal PeriodMetrics fixture. Only fields needed by the scorer are required;
 * numeric summary fields default to 0 for test fixture simplicity.
 */
function makePeriodMetrics(overrides: Partial<PeriodMetrics> & { propertyId: string; noi: number }): PeriodMetrics {
  return {
    propertyId: overrides.propertyId,
    propertyName: overrides.propertyName ?? null,
    period: overrides.period ?? '2025',
    grainHint: overrides.grainHint ?? 'year',
    basis: overrides.basis ?? 'cash',
    rentableSf: overrides.rentableSf ?? 10_000,
    ownershipPct: overrides.ownershipPct ?? 1,
    revenue: overrides.revenue ?? overrides.noi,
    opex: overrides.opex ?? 0,
    noi: overrides.noi,
    noiMargin: overrides.noiMargin ?? null,
    expenseRatio: overrides.expenseRatio ?? null,
    capex: overrides.capex ?? 0,
    ti: overrides.ti ?? 0,
    leasing: overrides.leasing ?? 0,
    categories: overrides.categories ?? {},
    revenueCategories: overrides.revenueCategories ?? {},
    revenuePerSf: overrides.revenuePerSf ?? null,
    noiPerSf: overrides.noiPerSf ?? null,
    expensePerSf: overrides.expensePerSf ?? null,
    taxesPerSf: overrides.taxesPerSf ?? null,
    insurancePerSf: overrides.insurancePerSf ?? null,
    repairsPerSf: overrides.repairsPerSf ?? null,
    oxfordNoi: overrides.oxfordNoi ?? overrides.noi,
  };
}

/** The test property in a portfolio well under its 40% ceiling, so action signals are reachable. */
const PORTFOLIO_CLEAR = clearPortfolio(['prop-a']);

// Governors from compile-time constants (what freshDb() will return on an empty capital_config)
const GOV = CAPITAL_CONFIG; // dscrFloor=1.25, ltvCeiling=0.40, refiTriggerBps=150

// A market rate (5Y Treasury) that will NOT trigger refi by default
// (loan rate 6.5%, market rate 4.5% + 2% spread = 6.5%, + 1.5% trigger = 8% threshold)
// So 6.5% loan rate vs 6.5% market proxy → refi suppressed (not strictly above)
const MARKET_5Y = 0.045; // 4.5% → marketRate = 4.5% + 2.0% = 6.5%

// --- Test cases ---

describe('TC1 — no-debt signal: property with no debt_positions rows → signal=no-debt, score=100', () => {
  it('returns no-debt for a property absent from debt_positions', () => {
    const db = freshDb();
    // Insert loan for prop-b ONLY; prop-a has no loans
    insertLoan(db, { property_id: 'prop-b', id: 'loan-b1' });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 120_000 })];
    // prop-a has no loans, so it won't appear in results (DISTINCT query only returns
    // properties with active loans). The no-debt score for prop-a can be triggered by
    // the caller; scoreDebtPositions only processes IDs with active rows.
    // Verify: only prop-b is returned, with signal=hold or similar
    const results = scoreDebtPositions(db, metrics, MARKET_5Y);
    const propB = results.find((r) => r.propertyId === 'prop-b');
    expect(propB).toBeDefined();
    // prop-a has no loans and should not appear
    const propA = results.find((r) => r.propertyId === 'prop-a');
    expect(propA).toBeUndefined();
  });

  it('noDebtScore helper: returns score=100, signal=no-debt, scoreBand=strong', () => {
    // Use the exported noDebtScore helper for the no-debt case
    // Round 19b: bookTrust is a required argument — the caller must state what it knows about the
    // book rather than inheriting a hardcoded 'trusted'.
    const s = noDebtScore('prop-z', 'Zero Debt Property', 1, 'trusted');
    expect(s.signal).toBe('no-debt');
    expect(s.score).toBe(100);
    expect(s.scoreBand).toBe('strong');
    expect(s.dscr).toBeNull();
    expect(s.ltv).toBeNull();
    expect(s.refiCashSavingsPct).toBeNull();
  });
});

describe('TC2 — governor-block on DSCR: dscr < dscrFloor → signal=governor-block', () => {
  it('fires governor-block when DSCR falls below 1.25', () => {
    const db = freshDb();
    // annual debt service = 5500 * 12 = 66000; noi = 60000 → dscr = 60000/66000 ≈ 0.91
    insertLoan(db, { monthly_pmt: 5_500, ltv: 0.30 });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 60_000 })];
    const results = scoreDebtPositions(db, metrics, MARKET_5Y);
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    expect(s).toBeDefined();
    expect(s.signal).toBe('governor-block');
    expect(s.dscr).not.toBeNull();
    expect(s.dscr!).toBeLessThan(GOV.dscrFloor);
    expect(s.signalReason).toContain('DSCR');
    expect(s.signalReason).toContain('floor');
  });
});

describe('TC3 — governor-block on LTV: ltv > perPropertyLtvCeiling → signal=governor-block (takes priority over refi)', () => {
  it('fires governor-block when LTV exceeds the 65% per-property ceiling, even if refi would otherwise trigger', () => {
    const db = freshDb();
    // Rate 10% >> market proxy 6.5%; would normally trigger refi — but LTV=0.75 > 0.65 → governor-block
    // NOI = 200_000, monthly_pmt = 1000 → dscr >> floor (DSCR governor clear)
    insertLoan(db, { rate: 0.10, ltv: 0.75, monthly_pmt: 1_000 });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 200_000 })];
    // Market rate that would trigger refi: 6.5% proxy, refiTrigger=150bps → threshold=8%
    // rate=10% > 8% would trigger refi, but LTV governor takes priority
    const results = scoreDebtPositions(db, metrics, MARKET_5Y);
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    expect(s.signal).toBe('governor-block');
    expect(s.ltv).toBeGreaterThan(RATIFIED_GOVERNORS.perPropertyLtvCeiling);
    expect(s.signalReason).toContain('LTV');
  });
});

describe('TC4 — refi signal: rate above market + spread + refiTriggerBps, governors clear → signal=refi', () => {
  it('fires refi when in-place rate clearly exceeds market proxy threshold', () => {
    const db = freshDb();
    // Market proxy = 4.5% + 2.0% = 6.5%; refiTrigger = 150bps = 1.5%; threshold = 8.0%
    // Loan rate = 9.0% > 8.0% → refi
    // NOI = 200_000, monthly_pmt = 3_000 → dscr = 200_000 / 36_000 ≈ 5.56 (clear)
    // LTV = 0.30 < 0.65 (clear)
    insertLoan(db, { rate: 0.09, ltv: 0.30, monthly_pmt: 3_000 });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 200_000 })];
    const results = scoreDebtPositions(db, metrics, 0.045, undefined, PORTFOLIO_CLEAR);
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    expect(s.signal).toBe('refi');
    expect(s.signalReason).toContain('market proxy');
  });
});

describe('C-2 TC4b — refiCashSavingsPct: post-refi annual cash savings as % of equity', () => {
  it('computes a drivable value when rate, LTV, and balance are all known (refi signal)', () => {
    const db = freshDb();
    // Market proxy = 4.5% + 2.0% = 6.5%; loan rate = 9.0% > 8.0% threshold → refi
    // currentAnnualInterest = 0.09 * 1_000_000 = 90_000
    // refiAnnualInterest   = 0.065 * 1_000_000 = 65_000 → savings = 25_000
    // value = balance / ltv = 1_000_000 / 0.30 = 3_333_333.33; equity = value - balance = 2_333_333.33
    // refiCashSavingsPct = 25_000 / 2_333_333.33 ≈ 0.0107143
    insertLoan(db, { rate: 0.09, ltv: 0.30, current_balance: 1_000_000, monthly_pmt: 3_000 });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 200_000 })];
    const results = scoreDebtPositions(db, metrics, MARKET_5Y, undefined, PORTFOLIO_CLEAR);
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    expect(s.signal).toBe('refi');
    expect(s.refiCashSavingsPct).not.toBeNull();
    expect(s.refiCashSavingsPct!).toBeCloseTo(0.0107143, 5);
  });

  it('returns null when the property sheet shows a materially larger debt than the scored loan', () => {
    const db = freshDb();
    // The fixture's sheet row owes 1,000,000: 800,000 / 0.30 would divide one debt by the other's LTV.
    insertLoan(db, { rate: 0.09, ltv: 0.30, current_balance: 800_000, monthly_pmt: 3_000 });
    const s = scoreDebtPositions(db, [makePeriodMetrics({ propertyId: 'prop-a', noi: 200_000 })], MARKET_5Y, undefined, PORTFOLIO_CLEAR)[0]!;
    expect(s.signal).toBe('refi');
    expect(s.refiCashSavingsPct).toBeNull();
  });

  it('returns null when the loan rate is unknown, even though cash-out signal fires', () => {
    const db = freshDb();
    // rate=null → avgLoanRate null → currentAnnualInterest undrivable → refiCashSavingsPct null,
    // even though DSCR/LTV/maturity headroom all clear the cash-out signal thresholds.
    insertLoan(db, { rate: null, ltv: 0.25, monthly_pmt: 2_000, months_to_maturity: 30 });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 120_000 })];
    // Pinned to the fixture's snapshot_date: the stored 30 months is discounted by the time elapsed
    // since the snapshot, so on the wall clock it fell to the 24-month cash-out gate on 2026-12-01.
    const results = scoreDebtPositions(db, metrics, MARKET_5Y, '2026-06-01', PORTFOLIO_CLEAR);
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    expect(s.signal).toBe('cash-out');
    expect(s.refiCashSavingsPct).toBeNull();
  });

  it('returns null for a multi-loan property (single-loan LTV cannot be blended against total balance)', () => {
    const db = freshDb();
    // Loan A is the highest-balance loan, so D1 reports ltv=0.30 (loan A's own ltv) — but that
    // ltv describes loan A's basis alone, not the combined position. Applying it to totalBalance
    // (both loans summed) would manufacture a value/equity figure with no real basis. refiCashSavingsPct
    // must stay undrivable (null) for any property with more than one active loan.
    insertLoan(db, { id: 'loan-a', rate: 0.09, ltv: 0.30, current_balance: 600_000, monthly_pmt: 3_000 });
    insertLoan(db, { id: 'loan-b', rate: 0.09, ltv: 0.05, current_balance: 200_000, monthly_pmt: 1_000 });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 200_000 })];
    const results = scoreDebtPositions(db, metrics, MARKET_5Y);
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    expect(s.refiCashSavingsPct).toBeNull();
  });
});

describe('TC5 — refi suppressed when FRED unavailable', () => {
  it('does not fire refi when marketRateFiveYearTreasury is null', () => {
    const db = freshDb();
    // Same setup as TC4 — rate=9% >> threshold — but marketRate=null → refi suppressed
    insertLoan(db, { rate: 0.09, ltv: 0.30, monthly_pmt: 3_000 });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 200_000 })];
    const results = scoreDebtPositions(db, metrics, null);
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    expect(s.signal).not.toBe('refi');
    // Should fall through to cash-out or hold based on headroom
  });
});

describe('TC6 — hold default: governors clear, rate not above threshold → signal=hold', () => {
  it('returns hold when all governors are satisfied and no special action triggered', () => {
    const db = freshDb();
    // rate=6.5%, market proxy=6.5%, threshold=8.0% → rate NOT > threshold → no refi
    // NOI=120_000, monthly_pmt=5_000 → annual DS=60_000, dscr=2.0 → dscrHeadroom=0.75 > 0.5
    // LTV=0.60 → ltvHeadroom = 0.65 - 0.60 = 0.05, which is NOT > 0.10 → no cash-out
    insertLoan(db, { rate: 0.065, ltv: 0.60, monthly_pmt: 5_000, months_to_maturity: 42 });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 120_000 })];
    const results = scoreDebtPositions(db, metrics, MARKET_5Y);
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    expect(s.signal).toBe('hold');
    expect(s.dscr).not.toBeNull();
  });
});

describe('TC7 — score clamps to [0, 100]: extreme inputs never produce out-of-range score', () => {
  it('score never exceeds 100 even with extremely favorable inputs', () => {
    const db = freshDb();
    // Extremely favorable: very low balance, huge NOI, decades to maturity
    insertLoan(db, {
      monthly_pmt: 100,   // DS = 1200/yr
      ltv: 0.01,          // almost zero LTV
      months_to_maturity: 9999,  // far future
      current_balance: 10_000,
    });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 5_000_000 })];
    const results = scoreDebtPositions(db, metrics, null);
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    expect(s.score).toBeGreaterThanOrEqual(0);
    expect(s.score).toBeLessThanOrEqual(100);
  });

  it('score never goes below 0 even with catastrophically bad inputs', () => {
    const db = freshDb();
    // Catastrophic: huge DS, zero NOI, extremely high LTV, imminent maturity
    insertLoan(db, {
      monthly_pmt: 999_999,
      ltv: 0.99,
      months_to_maturity: 0,
      current_balance: 999_999_999,
    });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 1 })];
    const results = scoreDebtPositions(db, metrics, null);
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    expect(s.score).toBeGreaterThanOrEqual(0);
    expect(s.score).toBeLessThanOrEqual(100);
  });
});

describe('TC8 — score determinism: identical inputs produce identical output', () => {
  it('returns the same scores when called twice with identical inputs', () => {
    const db = freshDb();
    insertLoan(db, { rate: 0.065, ltv: 0.30, monthly_pmt: 5_500 });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 120_000 })];
    const r1 = scoreDebtPositions(db, metrics, MARKET_5Y);
    const r2 = scoreDebtPositions(db, metrics, MARKET_5Y);
    expect(r1).toEqual(r2);
  });
});

describe('TC9 — multiple loans for one property: debt service summed; LTV from highest-balance loan', () => {
  it('sums annual debt service across all active loans for a property', () => {
    const db = freshDb();
    // Two loans: monthly_pmt 3000 and 2000 → total DS = 60_000/yr
    insertLoan(db, {
      id: 'loan-p1',
      property_id: 'prop-a',
      monthly_pmt: 3_000,
      current_balance: 500_000,
      ltv: 0.30,
    });
    insertLoan(db, {
      id: 'loan-p2',
      property_id: 'prop-a',
      monthly_pmt: 2_000,
      current_balance: 300_000,   // lower balance → LTV from loan-p1
      ltv: 0.35,
    });
    // NOI=90_000, DS=60_000 → DSCR = 1.5 (above floor)
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 90_000 })];
    const results = scoreDebtPositions(db, metrics, MARKET_5Y);
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    expect(s).toBeDefined();
    expect(s.dscr).toBeCloseTo(90_000 / 60_000, 5); // 1.5
    // LTV should come from loan-p1 (higher balance 500_000)
    expect(s.ltv).toBeCloseTo(0.30, 5);
  });

  it('uses LTV from the loan with the highest current_balance', () => {
    const db = freshDb();
    insertLoan(db, {
      id: 'loan-big',
      property_id: 'prop-a',
      current_balance: 800_000,
      ltv: 0.32,
      monthly_pmt: 4_000,
    });
    insertLoan(db, {
      id: 'loan-small',
      property_id: 'prop-a',
      current_balance: 100_000,
      ltv: 0.38,
      monthly_pmt: 700,
    });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 300_000 })];
    const results = scoreDebtPositions(db, metrics, null);
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    // LTV from loan-big (higher balance) = 0.32
    expect(s.ltv).toBeCloseTo(0.32, 5);
  });
});

describe('TC10 — NOI spine-B invariant: warehouse NOI used, not Spine A', () => {
  it('uses the noi from PeriodMetrics (Spine B), not any Spine A value', () => {
    const db = freshDb();
    // Set up a loan with monthly_pmt=5_000 → DS=60_000
    insertLoan(db, { monthly_pmt: 5_000, ltv: 0.30 });

    // Spine B NOI = 120_000 → DSCR = 2.0 (above floor)
    // If Spine A NOI were used (hypothetically 50_000), DSCR = 0.83 → governor-block
    // We verify that with spineB NOI=120_000, signal is NOT governor-block
    const spineB_noi = 120_000;
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: spineB_noi })];

    const results = scoreDebtPositions(db, metrics, null);
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    expect(s).toBeDefined();

    // Confirm the DSCR reflects Spine B NOI
    expect(s.dscr).toBeCloseTo(spineB_noi / (5_000 * 12), 4); // 2.0
    expect(s.signal).not.toBe('governor-block');

    // noiBasis must identify the Spine B source
    expect(s.noiBasis).toBe('spine-b/warehouse-ledger');

    // If the same noi were passed as 50_000 (Spine A hypothetical), DSCR would be 0.83 → governor-block
    // Passing 50_000 as Spine B confirms this is data-driven, not hardcoded:
    const metricsLowNoi = [makePeriodMetrics({ propertyId: 'prop-a', noi: 50_000 })];
    const resultsLow = scoreDebtPositions(db, metricsLowNoi, null);
    const sLow = resultsLow.find((r) => r.propertyId === 'prop-a')!;
    expect(sLow.dscr).toBeCloseTo(50_000 / (5_000 * 12), 4); // 0.833
    expect(sLow.signal).toBe('governor-block');
  });

  it('uses the LATEST full-year period (grainHint=year) for NOI, not partial-year data', () => {
    const db = freshDb();
    insertLoan(db, { monthly_pmt: 5_000, ltv: 0.30 });

    // Two full-year periods and one YTD — scorer must use 2025 (latest full-year)
    const metrics: PeriodMetrics[] = [
      makePeriodMetrics({ propertyId: 'prop-a', noi: 80_000, period: '2024', grainHint: 'year' }),
      makePeriodMetrics({ propertyId: 'prop-a', noi: 120_000, period: '2025', grainHint: 'year' }),
      makePeriodMetrics({ propertyId: 'prop-a', noi: 40_000, period: '2026-Q1', grainHint: 'ytd' }),
    ];

    const results = scoreDebtPositions(db, metrics, null);
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    // If YTD or 2024 were used instead of 2025: 40_000/60_000=0.67 or 80_000/60_000=1.33 (<1.25)
    // Only 120_000/60_000=2.0 produces a non-governor-block result for this NOI
    expect(s.dscr).toBeCloseTo(120_000 / 60_000, 4); // 2.0 → 2025 period used
    expect(s.signal).not.toBe('governor-block');
  });
});

describe('score band thresholds', () => {
  it('assigns correct score bands', () => {
    // We check the band mapping via extreme scenarios that produce known bands
    const db = freshDb();

    // strong: very low DS, long maturity, low LTV, high NOI → score near 100
    insertLoan(db, {
      id: 'loan-strong',
      property_id: 'prop-a',
      monthly_pmt: 100,
      ltv: 0.01,
      months_to_maturity: 480,
      // Was 5_000: below MIN_PLAUSIBLE_LOAN_BALANCE, now withheld as a mis-keyed cell (HIGH #6
      // residual). The band mapping under test does not depend on the balance.
      current_balance: 500_000,
    });
    const metricsStrong = [makePeriodMetrics({ propertyId: 'prop-a', noi: 500_000 })];
    const rStrong = scoreDebtPositions(db, metricsStrong, null);
    expect(rStrong[0]!.scoreBand).toBe('strong');
    expect(rStrong[0]!.score).toBeGreaterThanOrEqual(75);
  });
});

describe('cash-out signal', () => {
  it('fires cash-out when DSCR headroom > 0.5, LTV headroom > 0.10, and maturity > 24 months', () => {
    const db = freshDb();
    // DSCR = 200_000 / (2_000 * 12) = 200_000 / 24_000 ≈ 8.33 → headroom = 8.33 - 1.25 = 7.08 > 0.5 ✓
    // LTV = 0.20 → ltvHeadroom = 0.65 - 0.20 = 0.45 > 0.10 ✓
    // months_to_maturity = 36 > 24 ✓
    // Rate = 5.5%; market proxy = 6.5%; threshold = 8.0% → rate NOT > 8% → no refi
    insertLoan(db, {
      rate: 0.055,
      ltv: 0.20,
      monthly_pmt: 2_000,
      months_to_maturity: 36,
    });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 200_000 })];
    const results = scoreDebtPositions(db, metrics, MARKET_5Y, '2026-06-01', PORTFOLIO_CLEAR); // pinned to snapshot_date (else 36mo decays past the gate ~2027-06)
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    expect(s.signal).toBe('cash-out');
  });

  // Regression: the cash-out maturity gate must derive minMonthsToMaturity from a fresh
  // maturity_date recompute, NEVER the stored months_to_maturity — a workbook-cell snapshot
  // frozen at whenever the workbook was last recalced/saved, which only ever grows staler with
  // time (true remaining term always shrinks). A stale-preferring implementation would let a
  // cell that understates the term relative to the true maturity date wrongly BLOCK the gate.
  it('derives the >24mo maturity gate from a fresh maturity_date, not a divergent stale months_to_maturity cell', () => {
    const db = freshDb();
    const asOf = '2026-07-12';
    // Stale cell says 10 months (would FAIL the >24 gate if consulted directly) but the true
    // maturity_date (~30 months out from asOf) clears it comfortably.
    insertLoan(db, {
      rate: 0.055, ltv: 0.20, monthly_pmt: 2_000,
      months_to_maturity: 10,
      maturity_date: '2029-01-12',
    });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 200_000 })];
    const results = scoreDebtPositions(db, metrics, MARKET_5Y, asOf, PORTFOLIO_CLEAR);
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    // If the stale cell (10) had been consulted, minMonthsToMaturity would fail the >24mo gate
    // and signal would be 'hold', not 'cash-out'.
    expect(s.signal).toBe('cash-out');
    expect(s.signalReason).toMatch(/\d+mo to maturity/);
  });
});

// ============================================================================
// Adversarial regression tests — F1–F5 from 2026-06-21 refute pass
// ============================================================================

describe('F1 regression — refi blocked when DSCR unknown (no warehouse NOI)', () => {
  it('returns hold (NOT refi) when NOI is absent from PeriodMetrics', () => {
    const db = freshDb();
    // Loan rate 9% >> market threshold (4.5% + 2% + 1.5% = 8%); normally refi would fire.
    // LTV = 0.30 (known and clear). But NO PeriodMetrics for prop-a → noi=null → dscr=null.
    // F1 fix: governorsClear requires dscr !== null → hold, never refi.
    insertLoan(db, {
      rate: 0.09,
      ltv: 0.30,
      monthly_pmt: 3_000,
      months_to_maturity: 42,
    });
    // Pass metrics for a DIFFERENT property — prop-a has no NOI data
    const metrics = [makePeriodMetrics({ propertyId: 'prop-b', noi: 200_000 })];
    const results = scoreDebtPositions(db, metrics, 0.045);
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    expect(s).toBeDefined();
    expect(s.signal).toBe('hold');
    expect(s.signal).not.toBe('refi');
    expect(s.dscr).toBeNull();
    expect(s.signalReason).toMatch(/DSCR unknown/i);
  });
});

describe('F2 regression — refi blocked when LTV unknown (null in debt_positions)', () => {
  it('returns hold (NOT refi) when ltv is null on all active loan rows', () => {
    const db = freshDb();
    // Good NOI, high loan rate → refi would fire if governors were both clear.
    // But ltv=null on the loan row → governorsClear=false → hold.
    insertLoan(db, {
      rate: 0.09,
      ltv: null,           // LTV unknown at snapshot time
      monthly_pmt: 3_000,
      months_to_maturity: 42,
    });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 200_000 })];
    const results = scoreDebtPositions(db, metrics, 0.045);
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    expect(s).toBeDefined();
    expect(s.signal).toBe('hold');
    expect(s.signal).not.toBe('refi');
    expect(s.ltv).toBeNull();
    expect(s.signalReason).toMatch(/LTV unknown/i);
  });
});

describe('F3 regression — cash-out blocked on demand notes (null months_to_maturity)', () => {
  it('returns hold (NOT cash-out) when loan has null months_to_maturity', () => {
    const db = freshDb();
    // DSCR and LTV clear, DSCR headroom >> 0.5, LTV headroom >> 0.10.
    // Rate 5.5% < market threshold 8% → no refi.
    // BUT months_to_maturity=null (demand note) → cash-out maturity gate fails.
    // F3 fix: null maturity is NOT treated as "far away" — cash-out must NOT fire.
    insertLoan(db, {
      rate: 0.055,
      ltv: 0.20,
      monthly_pmt: 2_000,
      months_to_maturity: null,   // demand note — callable immediately
    });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 200_000 })];
    const results = scoreDebtPositions(db, metrics, MARKET_5Y);
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    expect(s).toBeDefined();
    expect(s.signal).not.toBe('cash-out');
    expect(s.signal).toBe('hold');
  });

  it('F3 edge case — mixed portfolio: demand note + 60-month term loan still blocks cash-out', () => {
    const db = freshDb();
    // Loan A: demand note (months_to_maturity=null) — callable immediately.
    // Loan B: 60-month term loan with governors clear (good DSCR + LTV headroom).
    // Prior bug: the loop skipped Loan A (continue), then set minMonthsToMaturity=60,
    // causing the cash-out gate (>24mo) to pass — incorrectly recommending cash-out
    // even though a demand note is in the portfolio.
    // Fix: hasUnknownMaturity=true → minMonthsToMaturity forced to null → gate fails.
    insertLoan(db, {
      id: 'loan-demand',
      property_id: 'prop-a',
      rate: 0.055,
      ltv: 0.20,
      monthly_pmt: 1_000,
      months_to_maturity: null,   // demand note — callable immediately
      current_balance: 200_000,
    });
    insertLoan(db, {
      id: 'loan-term',
      property_id: 'prop-a',
      rate: 0.055,
      ltv: 0.20,
      monthly_pmt: 1_000,
      months_to_maturity: 60,     // 60-month term — would pass the >24mo gate alone
      current_balance: 600_000,
    });
    // DSCR = 200_000 / (2_000 * 12) ≈ 8.33 → headroom >> 0.5 ✓
    // LTV = 0.20 (highest-balance loan, loan-term) → headroom = 0.20 > 0.10 ✓
    // Rate 5.5% < threshold 8% → no refi
    // With the bug: minMonthsToMaturity=60, signal='cash-out' (WRONG)
    // With the fix: hasUnknownMaturity=true → minMonthsToMaturity=null → gate fails → signal≠cash-out
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 200_000 })];
    const results = scoreDebtPositions(db, metrics, MARKET_5Y);
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    expect(s).toBeDefined();
    expect(s.signal).not.toBe('cash-out');
  });

  // Regression: a demand note is callable immediately regardless of any maturity_date it happens
  // to carry — is_demand must be the authoritative signal, not "maturity_date is absent." The
  // workbook parser always writes maturity=null for a demand note, but POST /api/warehouse/debt/
  // snapshot performs no schema validation, so is_demand=1 with a populated maturity_date is a
  // reachable malformed row. Before this fix, effectiveMonthsToMaturity would have computed a
  // real fresh months value from that maturity_date and let it clear the >24mo cash-out gate —
  // recommending refinancing against a note the lender can call tomorrow.
  it('a demand note with a populated maturity_date still blocks cash-out (is_demand wins over maturity_date)', () => {
    const db = freshDb();
    insertLoan(db, {
      rate: 0.055, ltv: 0.20, monthly_pmt: 2_000,
      is_demand: 1,
      maturity_date: '2030-01-01', // malformed/reachable-only-via-unvalidated-API row
      months_to_maturity: null,
    });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 200_000 })];
    const results = scoreDebtPositions(db, metrics, MARKET_5Y, '2026-07-12');
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    expect(s).toBeDefined();
    expect(s.signal).not.toBe('cash-out');
  });
});

describe('regression — an unparseable reference date falls back to the stored value instead of poisoning the score with NaN', () => {
  it('produces a finite in-range score when referenceDateIso cannot be parsed', () => {
    const db = freshDb();
    // referenceDate()/REPORT_DATE performs no validation, so an unparseable value is reachable.
    // effectiveMonthsToMaturity must fall back to the stored months_to_maturity (42, this
    // fixture's default) rather than letting (maturityMs - NaN)/MONTH_MS = NaN through.
    insertLoan(db, { rate: 0.055, ltv: 0.20, monthly_pmt: 2_000, maturity_date: '2029-01-12' });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 200_000 })];
    const results = scoreDebtPositions(db, metrics, MARKET_5Y, 'not-a-date');
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    expect(s).toBeDefined();
    expect(Number.isFinite(s.score)).toBe(true);
    expect(s.score).toBeGreaterThanOrEqual(0);
    expect(s.score).toBeLessThanOrEqual(100);
  });
});

describe('F4 regression — annualDebtService=null when all payment fields are null (no crash)', () => {
  it('produces hold signal and null DSCR without crashing when all payment fields are null', () => {
    const db = freshDb();
    // All payment fields null: monthly_pmt=null, annual_interest=null, annual_principal=null
    // F4 fix: anyNonNull=false → annualDebtService=null → dscr=null → governorsClear=false → hold
    insertLoan(db, {
      monthly_pmt: null,
      annual_interest: null,
      annual_principal: null,
      ltv: 0.30,
      months_to_maturity: 42,
    });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 120_000 })];
    let results: ReturnType<typeof scoreDebtPositions>;
    expect(() => {
      results = scoreDebtPositions(db, metrics, MARKET_5Y);
    }).not.toThrow();
    const s = results!.find((r) => r.propertyId === 'prop-a')!;
    expect(s).toBeDefined();
    expect(s.dscr).toBeNull();
    expect(s.signal).toBe('hold');
    // Score must still be in-range (not NaN/Infinity)
    expect(s.score).toBeGreaterThanOrEqual(0);
    expect(s.score).toBeLessThanOrEqual(100);
  });
});

// ============================================================================
// Refute-pass fixes — 2026-07-21 adversarial review (3 independent reviewers)
// ============================================================================

describe('R1 regression — a partial-null debt-service pair must not be zero-filled', () => {
  it('treats a loan with annual_principal known but annual_interest null as UNKNOWN debt service, not principal-only', () => {
    const db = freshDb();
    // Buggy behavior: annual_interest ?? 0 lets a $50k known principal stand in for the WHOLE
    // debt service, silently dropping a genuinely unrecorded ~$30k of interest. NOI=62,500 over
    // a (wrongly) zero-filled $50,000 DS gives dscr=1.25 (exactly clears the 1.25 floor); the
    // true DS (~$80,000, if interest were known) would give dscr=0.78 (governor-block).
    // Fix: this loan's contribution must be UNKNOWN (not $50,000), so annualDebtService (and
    // therefore dscr) must be null — never a value computed from a silently-zeroed field.
    insertLoan(db, {
      monthly_pmt: null,
      annual_interest: null,
      annual_principal: 50_000,
      ltv: 0.30,
      months_to_maturity: 42,
    });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 62_500 })];
    const results = scoreDebtPositions(db, metrics, MARKET_5Y);
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    expect(s).toBeDefined();
    expect(s.dscr).toBeNull();
    expect(s.signal).toBe('hold');
    expect(s.signalReason).toMatch(/DSCR unknown/i);
  });

  it('still sums debt service correctly when a loan reports BOTH annual_interest and annual_principal', () => {
    const db = freshDb();
    // Both fields present (even if principal is legitimately 0, e.g. interest-only) — a fully
    // known pair must still be summed, not treated as unknown.
    insertLoan(db, {
      monthly_pmt: null,
      annual_interest: 48_000,
      annual_principal: 0,
      ltv: 0.30,
      months_to_maturity: 42,
    });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 96_000 })];
    const results = scoreDebtPositions(db, metrics, MARKET_5Y);
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    expect(s.dscr).toBeCloseTo(96_000 / 48_000, 5); // 2.0 — not null
  });

  it('forces the WHOLE property annualDebtService to unknown when ANY loan among several has a partial-null pair', () => {
    const db = freshDb();
    insertLoan(db, {
      id: 'loan-known', property_id: 'prop-a', monthly_pmt: 2_000, current_balance: 300_000, ltv: 0.20,
    });
    insertLoan(db, {
      id: 'loan-partial', property_id: 'prop-a', monthly_pmt: null,
      annual_interest: null, annual_principal: 10_000, current_balance: 100_000, ltv: 0.10,
    });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 200_000 })];
    const results = scoreDebtPositions(db, metrics, MARKET_5Y);
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    expect(s.dscr).toBeNull();
  });
});

describe('R2 regression — refiCashSavingsPct must be gated on governors being clear', () => {
  it('returns null (not an unbounded/huge value) for a single loan in LTV governor-block', () => {
    const db = freshDb();
    // Extreme LTV near 1.0 on a single loan drives the old formula's implied equity toward
    // zero, producing a triple-digit "savings %" with no real basis — and it fired even though
    // the property is already governor-blocked, which reads as upside on a property the engine
    // itself says shouldn't be touched.
    insertLoan(db, { rate: 0.10, ltv: 0.97, monthly_pmt: 1_000, current_balance: 970_000 });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 200_000 })];
    const results = scoreDebtPositions(db, metrics, MARKET_5Y);
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    expect(s.signal).toBe('governor-block');
    expect(s.refiCashSavingsPct).toBeNull();
  });

  it('still computes a drivable value for a single loan when governors ARE clear (no regression on TC4b)', () => {
    const db = freshDb();
    insertLoan(db, { rate: 0.09, ltv: 0.30, current_balance: 1_000_000, monthly_pmt: 3_000 });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 200_000 })];
    const results = scoreDebtPositions(db, metrics, MARKET_5Y, undefined, PORTFOLIO_CLEAR);
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    expect(s.signal).toBe('refi');
    expect(s.refiCashSavingsPct).not.toBeNull();
    expect(s.refiCashSavingsPct!).toBeCloseTo(0.0107143, 5);
  });
});

describe('R3 regression — scoreBand must not read strong/adequate when a governor input is unverified', () => {
  it('caps scoreBand at watch when LTV is unknown, even though DSCR/maturity/yield all look excellent', () => {
    const db = freshDb();
    // dscr ~16.7x (excellent), long maturity, healthy yield — but ltv=null (unverified).
    // Old behavior: ltvComp defaults to a "neutral" 0.5, producing rawScore ~87.5 -> 'strong',
    // even though the LTV governor was never actually confirmed clear (signal='hold').
    insertLoan(db, {
      rate: 0.055, ltv: null, monthly_pmt: 1_000, months_to_maturity: 60, current_balance: 200_000,
    });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 200_000 })];
    const results = scoreDebtPositions(db, metrics, MARKET_5Y);
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    expect(s.signal).toBe('hold');
    expect(s.signalReason).toMatch(/LTV unknown/i);
    expect(s.scoreBand).not.toBe('strong');
    expect(s.scoreBand).not.toBe('adequate');
  });

  it('does not downgrade a genuinely critical score when governors are unknown (never upgrades a bad score)', () => {
    const db = freshDb();
    // DSCR unknown (no NOI) AND everything else weak — score should stay whatever toBand()
    // computes, never get pulled UP toward watch from critical.
    insertLoan(db, {
      rate: 0.10, ltv: null, monthly_pmt: 50_000, months_to_maturity: 3, current_balance: 900_000,
    });
    const metrics: PeriodMetrics[] = []; // no NOI data at all -> dscr null too
    const results = scoreDebtPositions(db, metrics, MARKET_5Y);
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    expect(s.signal).toBe('hold');
    // A property with essentially no verified inputs must not read as 'strong' or 'adequate'.
    expect(s.scoreBand).not.toBe('strong');
    expect(s.scoreBand).not.toBe('adequate');
  });

  it('does NOT cap scoreBand when governors ARE clear (no regression on the existing "strong" band test)', () => {
    const db = freshDb();
    insertLoan(db, {
      id: 'loan-strong', property_id: 'prop-a', monthly_pmt: 100, ltv: 0.01,
      months_to_maturity: 480, current_balance: 500_000, // was 5_000 (implausible since HIGH #6 residual)
    });
    const metricsStrong = [makePeriodMetrics({ propertyId: 'prop-a', noi: 500_000 })];
    const r = scoreDebtPositions(db, metricsStrong, null);
    expect(r[0]!.scoreBand).toBe('strong');
  });
});

describe('F5 regression — negative NOI correctly triggers governor-block (not a crash)', () => {
  it('fires governor-block when NOI is negative (DSCR < dscrFloor)', () => {
    const db = freshDb();
    // NOI = -50_000, DS = 5_500 * 12 = 66_000 → DSCR = -0.76 < 1.25 → governor-block
    insertLoan(db, { monthly_pmt: 5_500, ltv: 0.30 });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: -50_000 })];
    const results = scoreDebtPositions(db, metrics, MARKET_5Y);
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    expect(s).toBeDefined();
    expect(s.signal).toBe('governor-block');
    expect(s.dscr).not.toBeNull();
    expect(s.dscr!).toBeLessThan(0);
    expect(s.signalReason).toContain('DSCR');
    expect(s.signalReason).toContain('floor');
    expect(s.score).toBeGreaterThanOrEqual(0);
    expect(s.score).toBeLessThanOrEqual(100);
  });
});

// ============================================================================
// Round-7 follow-up — ltv/rate column-drift collision defense (per-property)
// ============================================================================
// Mirrors tests/unit/debt-maturity.test.ts's "low-LTV rate-collision defense (round 7)"
// describe block. Same defect class, this module's consumer: D1 picks the raw
// debt_positions.ltv column off the max-balance loan, so a workbook column drift that makes
// ltv read the loan's own interest-rate cell yields per-property "governors clear" signals
// (cash-out/refi) that feed capital-allocation.ts. A colliding ltv is never trusted — it is
// treated as unknown and flows into the existing null-ltv handling (hold, no fabricated
// clearance).

describe('scoreDebtPositions — ltv/rate collision defense (round 7 follow-up)', () => {
  it('a drifted ltv (=== its own rate) never fabricates per-property governor clearance', () => {
    const db = freshDb();
    // Cash-out-shaped fixture EXCEPT the ltv column drifted to the loan's own 6.5% rate cell:
    // DSCR = 200_000 / 24_000 ≈ 8.33 (headroom 7.08 > 0.5 ✓), months_to_maturity 36 > 24 ✓,
    // and the drifted 0.065 reads as ltvHeadroom 0.335 > 0.10 ✓ — unguarded, this scores
    // signal='cash-out' on a governor that was never actually verified.
    insertLoan(db, { rate: 0.065, ltv: 0.065, monthly_pmt: 2_000, months_to_maturity: 36 });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 200_000 })];
    const s = scoreDebtPositions(db, metrics, MARKET_5Y, '2026-06-01').find((r) => r.propertyId === 'prop-a')!;
    // (Pinned to snapshot_date so maturity stays > 24: only the collision guard can produce 'hold'.)
    // The colliding ltv is never trusted as data — unknown governor → hold, not action.
    expect(s.ltv).toBeNull();
    expect(s.ltvHeadroom).toBeNull();
    expect(s.signal).toBe('hold');
    // Refute finding (round 2): the reason must name the COLLISION, not claim the ltv cell is
    // unpopulated — the cell IS populated (with a drifted value); telling the operator to
    // populate it sends them on an impossible errand.
    expect(s.signalReason).toMatch(/collides|column-drift/i);
    // R3 band cap: a property whose LTV governor was never verified can't read strong/adequate.
    expect(['watch', 'critical']).toContain(s.scoreBand);
  });

  it('a collision on ANY loan poisons the whole property ltv — a clean minority loan cannot clear governors', () => {
    const db = freshDb();
    // Refute finding (round 2, confirmed by probe): per-loan fall-through let 75% of the
    // property's balance carry a DETECTED-corrupt ltv while the minority loan's clean 0.30
    // cleared governors and emitted cash-out at band 'strong'. A same-row collision is evidence
    // the ltv COLUMN drifted for this snapshot, so sibling rows' values are not thereby
    // trustworthy — mirror R1's (annualDebtService) and F3's (hasUnknownMaturity) any-loan-
    // poisons semantics and the aggregate's complete=false stance on the identical evidence.
    insertLoan(db, { id: 'loan-a', current_balance: 600_000, rate: 0.065, ltv: 0.065, monthly_pmt: 3_000 }); // drifted
    insertLoan(db, { id: 'loan-b', current_balance: 200_000, rate: 0.06, ltv: 0.30, monthly_pmt: 1_000 });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 200_000 })];
    const s = scoreDebtPositions(db, metrics, MARKET_5Y).find((r) => r.propertyId === 'prop-a')!;
    expect(s.ltv).toBeNull();
    expect(s.signal).toBe('hold');
    expect(s.signalReason).toMatch(/collides|column-drift/i);
    expect(['watch', 'critical']).toContain(s.scoreBand);
  });

  it('a sibling collision never suppresses a breach measured on a clean loan (poisoning is one-directional)', () => {
    const db = freshDb();
    // Refute round 2: the dominant CLEAN loan genuinely breaches (ltv 0.75 > 0.65 ceiling); the
    // minority loan's collision must not demote that breach alarm to hold — isGovernorBlock
    // 'fires even on partial knowledge', and a breach surfaced from suspect-adjacent data is the
    // conservative direction. Only CLEARANCE is forbidden from a poisoned snapshot.
    insertLoan(db, { id: 'loan-a', current_balance: 600_000, rate: 0.065, ltv: 0.75, monthly_pmt: 3_000 }); // clean, breaching
    insertLoan(db, { id: 'loan-b', current_balance: 100_000, rate: 0.06, ltv: 0.06, monthly_pmt: 500 });   // collided
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 200_000 })];
    const s = scoreDebtPositions(db, metrics, MARKET_5Y).find((r) => r.propertyId === 'prop-a')!;
    expect(s.signal).toBe('governor-block');
    expect(s.signalReason).toMatch(/above ceiling/);
    // Full parity with pre-change breach reporting: the clean breaching value is reported, and
    // its negative headroom keeps ltvComp at 0 (no +12.5 score inflation for a breach).
    expect(s.ltv).toBe(0.75);
    expect(s.ltvHeadroom).toBeLessThan(0);
  });

  it('a poisoned pick exactly at the ceiling is nulled to hold (keep predicate = exact complement of governorsClear)', () => {
    const db = freshDb();
    // Guards the complement invariant (refute round 3): at ltv == the per-property ceiling (0.65) a poisoned
    // pick must be NULLED — an unpoisoned 0.65 clears, but clearance can never come from a
    // poisoned snapshot, and if the keep predicate ever drifts from isGovernorBlock's LTV
    // clause (e.g. an epsilon "harmonization"), a kept-but-not-blocked gap opens here first.
    insertLoan(db, { id: 'loan-a', current_balance: 600_000, rate: 0.065, ltv: 0.65, monthly_pmt: 3_000 }); // clean, exactly at ceiling
    insertLoan(db, { id: 'loan-b', current_balance: 100_000, rate: 0.06, ltv: 0.06, monthly_pmt: 500 });   // collided
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 200_000 })];
    const s = scoreDebtPositions(db, metrics, MARKET_5Y).find((r) => r.propertyId === 'prop-a')!;
    expect(s.ltv).toBeNull();
    expect(s.signal).toBe('hold');
    expect(s.signalReason).toMatch(/collides/);
  });

  it("a collided row's rate never fabricates a refi signal (the signature cannot say WHICH column drifted)", () => {
    const db = freshDb();
    // Refute finding (round 2, confirmed by probe): rate=ltv=0.35 on the dominant loan is just
    // as likely rate-read-the-ltv-cell drift; trusting it in avgLoanRate produced signal='refi'
    // citing a bogus 27.75% in-place rate. Collision → !governorsClear → hold blocks every
    // action signal (refi requires affirmative clearance), so the corrupt rate can never drive
    // an action regardless of which column actually drifted.
    insertLoan(db, { id: 'loan-a', current_balance: 600_000, rate: 0.35, ltv: 0.35, monthly_pmt: 3_000 }); // collided
    insertLoan(db, { id: 'loan-b', current_balance: 200_000, rate: 0.06, ltv: 0.20, monthly_pmt: 1_000 });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 200_000 })];
    const s = scoreDebtPositions(db, metrics, MARKET_5Y).find((r) => r.propertyId === 'prop-a')!;
    expect(s.signal).toBe('hold');
    expect(s.ltv).toBeNull();
  });

  it('does NOT exclude an ltv merely in the same ballpark as its rate but not equal', () => {
    const db = freshDb();
    // A genuine near-payoff loan: ltv 0.07, rate 0.055 — both small decimals, but NOT the same
    // value. Coincidental proximity must never be enough to discard real data.
    insertLoan(db, { rate: 0.055, ltv: 0.07, monthly_pmt: 2_000 });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 200_000 })];
    const s = scoreDebtPositions(db, metrics, MARKET_5Y).find((r) => r.propertyId === 'prop-a')!;
    expect(s.ltv).toBe(0.07);
  });

  it('a null rate never excludes a loan (no data to collide with)', () => {
    const db = freshDb();
    insertLoan(db, { rate: null, ltv: 0.065, monthly_pmt: 2_000 });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 200_000 })];
    const s = scoreDebtPositions(db, metrics, MARKET_5Y).find((r) => r.propertyId === 'prop-a')!;
    expect(s.ltv).toBe(0.065);
  });

  it('exact equality at breach magnitude is excluded too → hold, never a governor-block computed from suspect data', () => {
    // Mirrors round 7's documented narrow false-positive: exact equality is exact equality — the
    // value is suspect in EITHER direction, so a colliding 0.75 (above the 0.65 ceiling if
    // trusted) produces the conservative unknown→hold, not a breach verdict built on a value
    // that is never trusted as data.
    const db = freshDb();
    insertLoan(db, { rate: 0.75, ltv: 0.75, monthly_pmt: 2_000 });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 200_000 })];
    const s = scoreDebtPositions(db, metrics, MARKET_5Y).find((r) => r.propertyId === 'prop-a')!;
    expect(s.ltv).toBeNull();
    expect(s.signal).toBe('hold');
  });
});

describe('2026-07-25 hardening — getLoansForProperty ORDER BY is total under duplicate active ids', () => {
  // debt_positions' PRIMARY KEY is (id, snapshot_date), not id alone — so two active rows CAN
  // legitimately share an id at different snapshot_dates (unreachable via the app's own
  // writeDebtSnapshot transactional supersede today, but not prevented by the schema). D1's
  // getLoansForProperty query sorted `ORDER BY current_balance DESC, id ASC` — with equal
  // balances and identical ids, both tie-break keys are exhausted and SQLite falls back to
  // physical row order, which tracks INSERTION order, not any property of the data. Constructed
  // directly via raw SQL insert (this duplicate-id state cannot arise through insertLoan() alone
  // in a normal test flow — the point is to prove the query itself, not a realistic caller).
  function insertDup(
    db: WarehouseDb,
    snapshotDate: string,
    ltv: number,
  ): void {
    db.prepare(`
      INSERT INTO debt_positions
        (id, snapshot_date, property_id, loan_name, current_balance, rate,
         monthly_pmt, is_demand, maturity_date, months_to_maturity, ltv, status)
      VALUES
        ('dup-loan', ?, 'prop-a', 'Duplicate-Id Loan', 800000, 0.065,
         1000, 0, NULL, 42, ?, 'active')
    `).run(snapshotDate, ltv);
  }

  it('picks the later-snapshot_date row for D1 regardless of insertion order (earlier-then-later)', () => {
    const db = freshDb();
    // Clean row (ltv clears the 0.65 ceiling) inserted FIRST, breaching row inserted SECOND.
    insertDup(db, '2026-01-01', 0.30);
    insertDup(db, '2026-02-01', 0.75);
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 200_000 })];
    const s = scoreDebtPositions(db, metrics, MARKET_5Y).find((r) => r.propertyId === 'prop-a')!;
    expect(s.ltv).toBe(0.75);
    expect(s.signal).toBe('governor-block');
  });

  it('picks the same later-snapshot_date row when insertion order is reversed (later-then-earlier)', () => {
    const db = freshDb();
    // Same two rows, opposite insertion order — the query result, and therefore the score,
    // must be identical to the case above. Pre-fix this flips ltv to 0.30 and signal to
    // something other than governor-block, because the sort has no total order to fall back on.
    insertDup(db, '2026-02-01', 0.75);
    insertDup(db, '2026-01-01', 0.30);
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 200_000 })];
    const s = scoreDebtPositions(db, metrics, MARKET_5Y).find((r) => r.propertyId === 'prop-a')!;
    expect(s.ltv).toBe(0.75);
    expect(s.signal).toBe('governor-block');
  });
});

describe('cc-audit-army finding dscr-100pct-noi-over-oxford-share-debt-service — DSCR/debt yield must use oxfordNoi (ownership-adjusted), not the 100%-basis noi', () => {
  // debt_positions carries only Oxford's OWN debt on a jointly-owned property, so
  // annualDebtService is already an Oxford-share figure. Pairing it with 100%-basis noi (the
  // pre-fix behavior) overstated DSCR/debt yield by ~1/ownershipPct — here, 2x on a 50%-owned
  // property — in the false-CLEARANCE direction: a real governor breach would read as clean.
  it('computes DSCR/debtYield from oxfordNoi at 50% ownership, not the 100%-basis noi', () => {
    const db = freshDb();
    // Oxford's own debt service on its 50% share: monthly_pmt=5_000 → annual DS=60_000.
    insertLoan(db, { monthly_pmt: 5_000, ltv: 0.30, current_balance: 500_000 });

    // 100%-basis noi=240_000, Oxford's 50% share oxfordNoi=120_000.
    // Pre-fix (noi): dscr = 240_000 / 60_000 = 4.0x (governor clear).
    // Post-fix (oxfordNoi): dscr = 120_000 / 60_000 = 2.0x — still clear here, but on the
    // correct, ownership-adjusted basis (the assertion below pins the VALUE, not just clearance,
    // so a regression back to the 100%-basis noi fails even though both happen to clear 1.25x).
    const metrics = [
      makePeriodMetrics({ propertyId: 'prop-a', noi: 240_000, oxfordNoi: 120_000, ownershipPct: 0.5 }),
    ];
    const results = scoreDebtPositions(db, metrics, MARKET_5Y);
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    expect(s).toBeDefined();

    const annualDebtService = 5_000 * 12;
    expect(s.dscr).toBeCloseTo(120_000 / annualDebtService, 6); // 2.0x — oxfordNoi basis
    expect(s.dscr).not.toBeCloseTo(240_000 / annualDebtService, 6); // NOT 4.0x — the 100%-basis noi

    const totalBalance = 500_000;
    expect(s.debtYield).toBeCloseTo(120_000 / totalBalance, 6);
    expect(s.debtYield).not.toBeCloseTo(240_000 / totalBalance, 6);
  });

  it('a real governor breach on the ownership-adjusted basis fires governor-block, where the 100%-basis noi would have falsely cleared it', () => {
    const db = freshDb();
    // Oxford's own debt service: monthly_pmt=10_000 → annual DS=120_000.
    insertLoan(db, { monthly_pmt: 10_000, ltv: 0.30 });

    // 100%-basis noi=300_000 → pre-fix dscr = 300_000/120_000 = 2.5x (falsely clears 1.25x floor).
    // Oxford's 50% share oxfordNoi=150_000 → correct dscr = 150_000/120_000 = 1.25x exactly the
    // floor; drop it slightly below to assert a clean breach rather than a boundary tie.
    const metrics = [
      makePeriodMetrics({ propertyId: 'prop-a', noi: 300_000, oxfordNoi: 140_000, ownershipPct: 0.5 }),
    ];
    const results = scoreDebtPositions(db, metrics, MARKET_5Y);
    const s = results.find((r) => r.propertyId === 'prop-a')!;
    expect(s.dscr).toBeCloseTo(140_000 / 120_000, 6); // ≈1.167x — below the 1.25x floor
    expect(s.signal).toBe('governor-block');
    expect(s.signalReason).toContain('DSCR');
  });
});

// Audit 2026-12-10 HIGH #6 (refute follow-on): a loan held at $0 beside a positive LTV is a blank
// Loan Index balance. It lost the largest-balance pick, so the property LTV came from a smaller
// loan: $1.0M @ 0.30 + blank-celled @ 0.55 scored ltv 0.30 and cash-out. Round 3: when the blank-celled
// loan's own LTV is above the ceiling the property blocks; otherwise it holds. Synthetic loans.
describe('HIGH #6 — a $0 balance beside a positive LTV withholds the property LTV', () => {
  it('nulls the LTV (no clearance, no cash-out) when another loan on the property has an unknown balance', () => {
    const db = freshDb();
    insertLoan(db, { id: 'loan-known', property_id: 'prop-a', current_balance: 1_000_000, ltv: 0.30, rate: 0.055, monthly_pmt: 2_000, months_to_maturity: 36 });
    insertLoan(db, { id: 'loan-blank', property_id: 'prop-a', current_balance: 0, ltv: 0.35, rate: 0.055, monthly_pmt: 3_000, months_to_maturity: 36 });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 400_000 })];
    const s = scoreDebtPositions(db, metrics, MARKET_5Y, '2026-06-01').find((r) => r.propertyId === 'prop-a')!;
    expect(s.ltv).toBeNull();
    expect(s.signal).not.toBe('cash-out');
    expect(s.signal).not.toBe('refi');
  });

  it('pins the positive-LTV arm alone: payment 0, so only the LTV contradicts the $0', () => {
    const db = freshDb();
    insertLoan(db, { id: 'loan-known', property_id: 'prop-a', current_balance: 1_000_000, ltv: 0.30, monthly_pmt: 2_000 });
    insertLoan(db, { id: 'loan-blank', property_id: 'prop-a', current_balance: 0, ltv: 0.35, monthly_pmt: 0 });
    const s = scoreDebtPositions(db, [makePeriodMetrics({ propertyId: 'prop-a', noi: 400_000 })], MARKET_5Y, '2026-06-01')[0]!;
    expect(s.ltv).toBeNull();
    expect(s.signal).toBe('hold');
  });

  it('an unknown-balance loan whose own LTV breaches keeps the block (round 3)', () => {
    const db = freshDb();
    insertLoan(db, { id: 'loan-known', property_id: 'prop-a', current_balance: 1_000_000, ltv: 0.30, monthly_pmt: 2_000 });
    insertLoan(db, { id: 'loan-blank-low', property_id: 'prop-a', current_balance: 0, ltv: 0.70, monthly_pmt: 0 });
    insertLoan(db, { id: 'loan-blank-high', property_id: 'prop-a', current_balance: 0, ltv: 0.80, monthly_pmt: 0 });
    insertLoan(db, { id: 'loan-blank-mid', property_id: 'prop-a', current_balance: 0, ltv: 0.75, monthly_pmt: 0 });
    const s = scoreDebtPositions(db, [makePeriodMetrics({ propertyId: 'prop-a', noi: 400_000 })], MARKET_5Y, '2026-06-01')[0]!;
    expect(s.ltv).toBeCloseTo(0.80, 10);
    expect(s.signal).toBe('governor-block');
    expect(s.signalReason).toMatch(/balance is unreadable or \$0/);
  });

  it('neither a rate-colliding nor an affiliate unknown-balance loan can mint a breach', () => {
    const db = freshDb();
    insertLoan(db, { id: 'loan-known', property_id: 'prop-a', current_balance: 1_000_000, ltv: 0.30 });
    insertLoan(db, { id: 'loan-collide', property_id: 'prop-a', current_balance: 0, ltv: 0.75, rate: 0.75 });
    insertLoan(db, { id: 'loan-aff', property_id: 'prop-a', current_balance: 0, ltv: 0.8, lender: 'Lender 05 / Oxford Capital' });
    const s = scoreDebtPositions(db, [makePeriodMetrics({ propertyId: 'prop-a', noi: 400_000 })], MARKET_5Y, '2026-06-01')[0]!;
    expect(s.ltv).toBeNull();
    expect(s.signal).toBe('hold');
  });

  it('a blank-LTV loan exactly as large as the picked one withholds the LTV (tie)', () => {
    const db = freshDb();
    insertLoan(db, { id: 'loan-a', property_id: 'prop-a', current_balance: 1_000_000, ltv: 0.30 });
    insertLoan(db, { id: 'loan-b', property_id: 'prop-a', current_balance: 1_000_000, ltv: null });
    const s = scoreDebtPositions(db, [makePeriodMetrics({ propertyId: 'prop-a', noi: 400_000 })], MARKET_5Y)[0]!;
    expect(s.ltv).toBeNull();
  });

  it('a larger affiliate note with a blank LTV does not withhold the third-party LTV', () => {
    const db = freshDb();
    insertLoan(db, { id: 'loan-known', property_id: 'prop-a', current_balance: 1_000_000, ltv: 0.30 });
    insertLoan(db, { id: 'loan-aff', property_id: 'prop-a', current_balance: 6_000_000, ltv: null, lender: 'Lender 05 / Oxford Capital' });
    const s = scoreDebtPositions(db, [makePeriodMetrics({ propertyId: 'prop-a', noi: 2_000_000 })], MARKET_5Y)[0]!;
    expect(s.ltv).toBeCloseTo(0.30, 10);
  });

  it('keeps an LTV that already breaches the ceiling (one-directional, like the rate-collision rule)', () => {
    const db = freshDb();
    insertLoan(db, { id: 'loan-known', property_id: 'prop-a', current_balance: 1_000_000, ltv: 0.75 });
    insertLoan(db, { id: 'loan-blank', property_id: 'prop-a', current_balance: 0, ltv: 0.3 });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 400_000 })];
    const s = scoreDebtPositions(db, metrics, MARKET_5Y).find((r) => r.propertyId === 'prop-a')!;
    expect(s.ltv).toBeCloseTo(0.75, 10);
    expect(s.signal).toBe('governor-block');
  });

  it('a $0 loan with a payment but no LTV withholds the LTV (round 2)', () => {
    const db = freshDb();
    insertLoan(db, { id: 'loan-known', property_id: 'prop-a', current_balance: 1_000_000, ltv: 0.30, rate: 0.055, monthly_pmt: 2_000, months_to_maturity: 36 });
    insertLoan(db, { id: 'loan-blank', property_id: 'prop-a', current_balance: 0, ltv: null, rate: 0.055, monthly_pmt: 30_000, months_to_maturity: 36 });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 2_000_000 })];
    const s = scoreDebtPositions(db, metrics, MARKET_5Y, '2026-06-01').find((r) => r.propertyId === 'prop-a')!;
    expect(s.ltv).toBeNull();
    expect(s.signal).not.toBe('cash-out');
    expect(s.signalReason).toMatch(/unreadable or \$0 balance/);
  });

  it('a larger loan with a blank LTV withholds the LTV picked from a smaller loan (round 2)', () => {
    const db = freshDb();
    insertLoan(db, { id: 'loan-small', property_id: 'prop-a', current_balance: 1_000_000, ltv: 0.30, rate: 0.055, monthly_pmt: 2_000, months_to_maturity: 36 });
    insertLoan(db, { id: 'loan-big', property_id: 'prop-a', current_balance: 6_000_000, ltv: null, rate: 0.055, monthly_pmt: 30_000, months_to_maturity: 36 });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 2_000_000 })];
    const s = scoreDebtPositions(db, metrics, MARKET_5Y, '2026-06-01').find((r) => r.propertyId === 'prop-a')!;
    expect(s.ltv).toBeNull();
    expect(s.signal).not.toBe('cash-out');
  });

  it('a smaller loan with a blank LTV does not withhold the larger loan LTV', () => {
    const db = freshDb();
    insertLoan(db, { id: 'loan-big', property_id: 'prop-a', current_balance: 6_000_000, ltv: 0.30 });
    insertLoan(db, { id: 'loan-small', property_id: 'prop-a', current_balance: 500_000, ltv: null });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 2_000_000 })];
    const s = scoreDebtPositions(db, metrics, MARKET_5Y).find((r) => r.propertyId === 'prop-a')!;
    expect(s.ltv).toBeCloseTo(0.30, 10);
  });

  it('an affiliate note at $0 beside a positive LTV does not withhold the third-party LTV', () => {
    const db = freshDb();
    insertLoan(db, { id: 'loan-known', property_id: 'prop-a', current_balance: 1_000_000, ltv: 0.30 });
    insertLoan(db, { id: 'loan-aff', property_id: 'prop-a', current_balance: 0, ltv: 0.75, lender: 'Lender 05 / Oxford Capital' });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 400_000 })];
    const s = scoreDebtPositions(db, metrics, MARKET_5Y).find((r) => r.propertyId === 'prop-a')!;
    expect(s.ltv).toBeCloseTo(0.30, 10);
  });

  it('a $0 loan with no LTV (paid off) does not withhold the property LTV', () => {
    const db = freshDb();
    insertLoan(db, { id: 'loan-known', property_id: 'prop-a', current_balance: 1_000_000, ltv: 0.30 });
    insertLoan(db, { id: 'loan-paid', property_id: 'prop-a', current_balance: 0, ltv: null, monthly_pmt: null });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 400_000 })];
    const s = scoreDebtPositions(db, metrics, MARKET_5Y).find((r) => r.propertyId === 'prop-a')!;
    expect(s.ltv).toBeCloseTo(0.30, 10);
  });
});

// Residual of audit 2026-12-10 HIGH #6 (after #637): a tiny POSITIVE balance beside a real LTV
// (`6` meaning $6M, `0.01`, or a balance below its own monthly payment) lost the largest-balance
// pick, so the property LTV came from a smaller loan and cleared. Synthetic loans.
describe('HIGH #6 residual — an implausibly small balance withholds the property LTV', () => {
  it.each([
    ['$6 meaning $6M', 6, 30_000],
    ['$0.01', 0.01, 1_000], // a payment so DSCR is known and the LTV hold itself is exercised
    ['below its own monthly payment', 120_000, 150_000],
    ['a digit missing from $6.0M', 600_000, 38_000],
  ])('%s: withholds a clearance, and still blocks on its own above-ceiling LTV', (_l, bal, pmt) => {
    const scoreWithTinyLoanAt = (tinyLtv: number) => {
      const db = freshDb();
      insertLoan(db, { id: 'loan-known', property_id: 'prop-a', current_balance: 1_000_000, ltv: 0.30, rate: 0.055, monthly_pmt: 2_000, months_to_maturity: 36 });
      insertLoan(db, { id: 'loan-tiny', property_id: 'prop-a', current_balance: bal, ltv: tinyLtv, rate: 0.055, monthly_pmt: pmt, months_to_maturity: 36 });
      const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 5_000_000 })]; // DSCR clears
      return scoreDebtPositions(db, metrics, MARKET_5Y, '2026-06-01').find((r) => r.propertyId === 'prop-a')!;
    };
    const held = scoreWithTinyLoanAt(0.35);
    expect(held.ltv).toBeNull();
    expect(held.signal).toBe('hold');
    expect(held.signalReason).toMatch(/implausibl/);
    const blocked = scoreWithTinyLoanAt(0.75);
    expect(blocked.ltv).toBeCloseTo(0.75, 10);
    expect(blocked.signal).toBe('governor-block');
    expect(blocked.signalReason).toMatch(/implausibly small/);
  });

  it('a sole loan with an implausible balance nulls its own clearing LTV', () => {
    const db = freshDb();
    insertLoan(db, { id: 'loan-tiny', property_id: 'prop-a', current_balance: 6, ltv: 0.30, rate: 0.055, monthly_pmt: 30_000, months_to_maturity: 36 });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 2_000_000 })];
    const s = scoreDebtPositions(db, metrics, MARKET_5Y, '2026-06-01').find((r) => r.propertyId === 'prop-a')!;
    expect(s.ltv).toBeNull();
    expect(s.signal).not.toBe('cash-out');
  });

  it('keeps an LTV that already breaches the ceiling (one-directional)', () => {
    const db = freshDb();
    insertLoan(db, { id: 'loan-known', property_id: 'prop-a', current_balance: 1_000_000, ltv: 0.75 });
    insertLoan(db, { id: 'loan-tiny', property_id: 'prop-a', current_balance: 6, ltv: 0.30, monthly_pmt: 30_000 });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 400_000 })];
    const s = scoreDebtPositions(db, metrics, MARKET_5Y).find((r) => r.propertyId === 'prop-a')!;
    expect(s.ltv).toBeCloseTo(0.75, 10);
    expect(s.signal).toBe('governor-block');
  });

  it('an affiliate note with a tiny balance does not withhold the third-party LTV', () => {
    const db = freshDb();
    insertLoan(db, { id: 'loan-known', property_id: 'prop-a', current_balance: 1_000_000, ltv: 0.30 });
    insertLoan(db, { id: 'loan-aff', property_id: 'prop-a', current_balance: 6, ltv: 0.75, lender: 'Lender 05 / Oxford Capital' });
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 400_000 })];
    const s = scoreDebtPositions(db, metrics, MARKET_5Y).find((r) => r.propertyId === 'prop-a')!;
    expect(s.ltv).toBeCloseTo(0.30, 10);
  });
});

describe('HIGH #6 residual — hold reason names the balance cell when DSCR is also unknown (refute N3)', () => {
  it('a tiny-balance property with no NOI says implausibly small balance, not "LTV unknown"', () => {
    const db = freshDb();
    insertLoan(db, { id: 'loan-known', property_id: 'prop-a', current_balance: 1_000_000, ltv: 0.30 });
    insertLoan(db, { id: 'loan-tiny', property_id: 'prop-a', current_balance: 6, ltv: 0.35, monthly_pmt: 30_000 });
    const s = scoreDebtPositions(db, [], MARKET_5Y).find((r) => r.propertyId === 'prop-a')!;
    expect(s.ltv).toBeNull();
    expect(s.signalReason).toMatch(/DSCR unknown/);
    expect(s.signalReason).toMatch(/implausibly small balance/);
  });
});

// Two gaps older than #637 / #638, closed on Gabriel's instruction (2026-12-12). Synthetic loans.
describe('an LTV typed as 0, or several blank LTVs together, cannot clear a property', () => {
  const clearing = { id: 'loan-known', property_id: 'prop-a', current_balance: 1_000_000, ltv: 0.30, rate: 0.055, monthly_pmt: 2_000, months_to_maturity: 36 };
  const score = (loans: Array<Parameters<typeof insertLoan>[1]>) => {
    const db = freshDb();
    for (const l of loans) insertLoan(db, l);
    const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 2_000_000 })]; // DSCR clears
    return scoreDebtPositions(db, metrics, MARKET_5Y, '2026-06-01').find((r) => r.propertyId === 'prop-a')!;
  };

  it.each([[0], [-0.55]])('a larger loan with its LTV typed as %s is unknown, not a clearing LTV', (ltv) => {
    const s = score([clearing, { ...clearing, id: 'loan-big', current_balance: 6_000_000, ltv, monthly_pmt: 38_000 }]);
    expect(s.ltv).toBeNull();
    expect(s.signal).toBe('hold');
  });

  it('a $0 balance beside a negative payment is as unknown as beside a positive one', () => {
    const s = score([{ ...clearing, monthly_pmt: 35_000 }, { ...clearing, id: 'loan-zero', current_balance: 0, ltv: null, monthly_pmt: -30_000 }]);
    expect(s.ltv).toBeNull();
    expect(s.signal).toBe('hold');
  });

  it('a sign-flipped payment counts at its full size, never as a credit against the sibling loan', () => {
    const dscrOf = (a: object, b: object) => {
      const db = freshDb();
      insertLoan(db, { ...clearing, current_balance: 5_000_000, monthly_pmt: 35_000, ...a });
      insertLoan(db, { ...clearing, id: 'loan-2', current_balance: 4_000_000, monthly_pmt: 30_000, ...b });
      const metrics = [makePeriodMetrics({ propertyId: 'prop-a', noi: 500_000 })];
      return scoreDebtPositions(db, metrics, MARKET_5Y, '2026-06-01').find((r) => r.propertyId === 'prop-a')!;
    };
    const typedRight = dscrOf({}, {});
    expect(typedRight.signal).toBe('governor-block'); // 500,000 / 780,000 = 0.64x
    const flipped = dscrOf({}, { monthly_pmt: -30_000 });
    expect(flipped.dscr).toBeCloseTo(typedRight.dscr!, 10);
    expect(flipped.signal).toBe('governor-block');
    // Same rule for the interest + principal fallback when no payment is recorded.
    const pair = dscrOf({}, { monthly_pmt: null, annual_interest: -260_000, annual_principal: 100_000 });
    expect(pair.dscr).toBeCloseTo(500_000 / 780_000, 10);
    expect(pair.signal).toBe('governor-block');
    const principalFlipped = dscrOf({}, { monthly_pmt: null, annual_interest: 260_000, annual_principal: -100_000 });
    expect(principalFlipped.dscr).toBeCloseTo(500_000 / 780_000, 10);
  });

  it('a sole tiny-balance loan above the ceiling blocks and names the balance cell', () => {
    const s = score([{ ...clearing, current_balance: 6, ltv: 0.75 }]);
    expect(s.signal).toBe('governor-block');
    expect(s.signalReason).toMatch(/implausibly small; fix that cell/);
  });

  it('an unreadable balance on a property with no NOI names the balance cell', () => {
    const db = freshDb();
    insertLoan(db, { ...clearing, id: 'loan-zero', current_balance: 0, ltv: 0.35 });
    const s = scoreDebtPositions(db, [], MARKET_5Y, '2026-06-01').find((r) => r.propertyId === 'prop-a')!;
    expect(s.signalReason).toMatch(/DSCR unknown.*unreadable or \$0 balance/);
  });

  it('a sole loan with its LTV typed as 0 holds', () => {
    const s = score([{ ...clearing, current_balance: 6_000_000, ltv: 0, monthly_pmt: 38_000 }]);
    expect(s.ltv).toBeNull();
    expect(s.signal).toBe('hold');
  });

  it('a 0 LTV on a larger loan does not hide a breach on the loan with a real LTV', () => {
    const s = score([{ ...clearing, ltv: 0.75 }, { ...clearing, id: 'loan-big', current_balance: 6_000_000, ltv: 0, monthly_pmt: 38_000 }]);
    expect(s.ltv).toBeCloseTo(0.75, 10);
    expect(s.signal).toBe('governor-block');
  });

  it('two blank-LTV loans that together outweigh the picked loan withhold the LTV', () => {
    const blank = { ...clearing, current_balance: 900_000, ltv: null };
    const s = score([clearing, { ...blank, id: 'loan-u1' }, { ...blank, id: 'loan-u2' }]);
    expect(s.ltv).toBeNull();
    expect(s.signal).toBe('hold');
    expect(s.signalReason).toMatch(/blank or 0 LTV/);
  });

  it('two blank-LTV loans that together stay below the picked loan do not withhold it', () => {
    const blank = { ...clearing, current_balance: 900_000, ltv: null };
    const s = score([{ ...clearing, current_balance: 2_000_000 }, { ...blank, id: 'loan-u1' }, { ...blank, id: 'loan-u2' }]);
    expect(s.ltv).toBeCloseTo(0.30, 10);
  });
});
