// src/contracts/ltv.ts
// The shapes src/analytics/ltv-governor.ts reads and returns that cross the server boundary.
import { z } from 'zod';

export const LtvStanding = z.enum(['clear', 'breach', 'unknown']);
export type LtvStanding = z.infer<typeof LtvStanding>;

/** What one source's loans say about one property. Only 'clear' can clear it. */
export const LoanSourceState = z.enum([
  'clear', 'breach', 'breach-unproven', 'collision', 'implausible', 'unproven', 'partial', 'no-ltv', 'stacked', 'affiliate-only', 'none',
]);
export type LoanSourceState = z.infer<typeof LoanSourceState>;

/** One source of loans (the Loan Index or the warehouse book), summarized per property: no rates, payments or lenders. */
export const LoanReading = z.object({
  /** Some loans are lost or tied to no property, so no property's debt is known to be whole. */
  incomplete: z.boolean(),
  /** Loans tied to no property whose own LTV is above the per-property ceiling. */
  unplacedBreaches: z.array(z.object({ id: z.string(), name: z.string(), ltv: z.number() })),
  gaps: z.array(z.string()),
  properties: z.record(z.string(), z.object({ debt: z.number(), ltv: z.number().nullable(), largestLtv: z.number().nullable(), loanIds: z.array(z.string()), state: LoanSourceState })),
});
export type LoanReading = z.infer<typeof LoanReading>;
