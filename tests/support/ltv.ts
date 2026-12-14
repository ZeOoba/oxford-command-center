// Snapshot fixtures for the LTV governor tests. Every figure is made up.
import type { Loan, PortfolioSnapshot, Property } from '../../src/contracts/index';

export const ASOF = '2026-06-01';

export const loan = (o: Partial<Loan>): Loan => ({
  id: 'n1', name: 'Loan One', counterparty: null, direction: 'borrower', originalPrincipal: null, currentBalance: 1_000_000,
  absBalance: 1_000_000, rate: 0.09, monthlyPmt: 8_000, annualInterest: null, annualPrincipal: null, loanType: null, status: null,
  isDemand: false, maturity: null, monthsToMaturity: null, ltv: 0.5, lender: 'Test Bank', balloon: false, flags: [], collateralProperty: 'Prop A', ...o,
});

export const prop = (loanBalance: number, oxfordValue: number, o: Partial<Property> = {}): Property => ({
  id: 'p1', index: 1, name: 'Prop A', address: '1 Main', city: null, state: null, market: 'Columbus OH', type: 'Flex', sf: 1000,
  tenantCount: 1, occPct: 1, acqDate: null, estValue100: 0, oxfordOwnPct: 1, oxfordValue, grossIncome: 0, expenses: 0, noi: 0,
  noiScenarioAdj: 0, debtService: 0, netCashFlow: 0, capRate: null, dscr: null, lender: 'Test Bank', loanBalance, ltv: null,
  valuePerSf: null, rentPerSf: null, equityInvested: 0, cashOnCash: null, holdYrs: null, encumbered: false, flags: [], ...o,
});

/** A snapshot whose warehouse loan book was read and adds nothing. */
export function snapshotOf(loans: Loan[], properties: Property[]): PortfolioSnapshot {
  return {
    meta: { schemaVersion: '1.0.0', asOf: ASOF, generatedAt: `${ASOF}T00:00:00.000Z`, source: 't', scenario: 'Base' },
    assumptions: { activeScenario: 'Base', revenueFactor: 1, vacancyFactor: 1, exitCapFactor: 1, thresholds: { balloonAlertMonths: 18, concentrationYellow: 0.25, concentrationRed: 0.5 }, asOf: ASOF },
    properties, leases: [], loans, deals: [], insurance: [], tasks: [], counterparties: [], renewalStages: {}, tenantNotes: {},
    dealComps: {}, noiBudgets: {}, quickbooks: null, dataQuality: [], debtBook: { incomplete: false, unplacedBreaches: [], gaps: [], properties: {} },
    cash: { asOf: ASOF, totalCash: 0, activeEntities: 0, largestEntity: null, concentrationTopPct: null, cagr: null, entities: [], history: [] },
  } as unknown as PortfolioSnapshot;
}

/** `ids` listed and nearly unlevered, beside one large property that sets the portfolio at `ltv`. */
export function clearPortfolio(ids: string[], ltv = 0.2): PortfolioSnapshot {
  const big = 1e13;
  return snapshotOf([], [
    ...ids.map((id) => prop(1_000_000, 1e9, { id, name: id })),
    prop(ltv * big, big, { id: 'big', name: 'Big' }),
  ]);
}
