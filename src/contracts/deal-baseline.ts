// src/contracts/deal-baseline.ts
// Contract for the at-close underwriting baseline (closed-deal variance review, doctrine v4.33).
// Single source for the line vocabulary: these are the exact Variance_Review column-F labels in
// BackTestDataset_Portfolio_<MMDDYYYY>.xlsx, so extractor output pastes in without translation.
import { z } from 'zod';

export const VARIANCE_LINES = [
  'Stabilized NOI',
  'Reassessed property tax (vs State Reassessment Matrix)',
  'Insurance',
  'CapEx: roof',
  'CapEx: paving',
  'CapEx: HVAC',
  'CapEx: doors',
  'CapEx: electrical',
  'Downtime per rollover',
  'Renewal rate',
  'TI/LC per lease',
  'Credit loss',
  'Market rent achieved at rollover (vs growth input)',
] as const;

export const VarianceLineSchema = z.enum(VARIANCE_LINES);
export type VarianceLine = z.infer<typeof VarianceLineSchema>;

/** A real calendar date in YYYY-MM-DD form (rejects 2025-02-30, which Date() would roll to March). */
export function isRealIsoDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

const nonBlank = (what: string) =>
  z.string().refine((s) => s.trim().length > 0, { message: `${what} must not be blank` });

export const BaselineInputSchema = z.object({
  dealKey: nonBlank('dealKey'),
  propertyId: z.string().nullable(),
  line: VarianceLineSchema,
  underwrittenValue: z.number().finite(),
  unit: nonBlank('unit'),
  closeDate: z.string().refine(isRealIsoDate, { message: 'close date must be a real YYYY-MM-DD date' }),
  closeDateSource: nonBlank('closeDateSource'),
  source: nonBlank('source'),
  frozenBy: nonBlank('frozenBy'),
});
export type BaselineInput = z.infer<typeof BaselineInputSchema>;

export interface BaselineRow extends BaselineInput {
  id: number;
  revision: number;
  revisionReason: string | null;
  frozenAt: string;
}
