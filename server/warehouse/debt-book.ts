// server/warehouse/debt-book.ts
//
// The warehouse loan book as src/analytics/ltv-governor.ts reads it: per-property debt, highest LTV and
// state, plus whatever makes the total unknown. The one mapping from debt_positions rows to that shape.
import type { WarehouseDb } from './db';
import { readDebtBookTrust } from './debt-trust';
import { readUnreadableBalanceIds } from './debt-snapshot';
import { isAffiliateDebtPosition } from '../../src/analytics/debt-basis';
import { readLoans, type LoanFact, type LoanReading } from '../../src/analytics/ltv-governor';

const TRUST_GAP = {
  trusted: null,
  unknown: 'the warehouse loan book is empty',
  refused: 'the last warehouse loan snapshot was refused',
  degraded: 'the warehouse loan book is incomplete',
} as const;

export interface BookRow {
  id: string;
  property_id: string | null;
  loan_name: string;
  lender: string | null;
  current_balance: number;
  rate: number | null;
  monthly_pmt: number | null;
  ltv: number | null;
}

/** A debt_positions row as the module reads it. */
export const bookFact = (r: BookRow, unreadable: ReadonlySet<string>): LoanFact => ({
  id: r.id,
  name: r.loan_name,
  propertyId: r.property_id,
  affiliate: isAffiliateDebtPosition(r),
  balance: r.current_balance,
  unreadable: unreadable.has(r.id) && r.current_balance <= 0,
  ltv: r.ltv,
  rate: r.rate,
  monthlyPmt: r.monthly_pmt,
});

/** One transaction, so the rows, the trust marker and the unreadable-balance marks are one instant. */
export function readDebtBook(db: WarehouseDb): LoanReading {
  return db.transaction(() => {
    const unreadable = readUnreadableBalanceIds(db);
    const trust = readDebtBookTrust(db);
    const rows = db
      .prepare(
        `SELECT id, property_id, loan_name, lender, current_balance, rate, monthly_pmt, ltv
         FROM debt_positions WHERE status = 'active' ORDER BY id ASC, snapshot_date DESC`,
      )
      .all() as BookRow[];
    return readLoans(
      'warehouse loan book',
      rows.map((r) => bookFact(r, unreadable)),
      TRUST_GAP[trust],
      trust === 'degraded',
    );
  })();
}

let lastReadFailure: string | null = null;

/** For the payload: a book that cannot be read is a gap, never an absent book. Logged once per cause. */
export function debtBookForPayload(open: () => WarehouseDb): LoanReading {
  try {
    const book = readDebtBook(open());
    lastReadFailure = null;
    return book;
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    if (why !== lastReadFailure) console.warn(`[debt-book] unreadable, so refi and cash-out are withheld: ${why}`);
    lastReadFailure = why;
    return { incomplete: true, unplacedBreaches: [], gaps: ['the warehouse loan book could not be read'], properties: {} };
  }
}
