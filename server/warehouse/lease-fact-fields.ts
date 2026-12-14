// server/warehouse/lease-fact-fields.ts — the P1 field set, its validation, and the prompt text
// each field contributes. One definition feeds the extractor, the validator and the UI, so a
// field cannot be extracted in a shape the database will not accept.
import { z } from 'zod';

export type FieldKind = 'date' | 'money' | 'text' | 'duration' | 'schedule' | 'enum';

export interface LeaseFieldSpec {
  id: string;
  label: string;
  kind: FieldKind;
  /** Economic fields require human verification before their alerts count as verified. */
  economic: boolean;
  prompt: string;
}

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'dates must be ISO format YYYY-MM-DD')
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
  }, 'not a real calendar date');
const rentStep = z.object({ from: isoDate, to: isoDate, annualRent: z.number().nonnegative() });
export type RentStep = z.infer<typeof rentStep>;
const rentSchedule = z
  .array(rentStep)
  .min(1)
  .refine(
    (steps) => steps.every((s, i) => s.from <= s.to && (i === 0 || (steps[i - 1]?.to ?? '') < s.from)),
    'rent steps must be in date order and must not overlap',
  );
/** Kept in the lease's own unit. "Six months" is not 180 days, and the difference lands on the late side. */
const noticePeriod = z.object({ count: z.number().int().positive(), unit: z.enum(['days', 'months', 'years']) });
export type NoticePeriod = z.infer<typeof noticePeriod>;

export const LEASE_FIELDS: readonly LeaseFieldSpec[] = [
  { id: 'commencement_date', label: 'Commencement date', kind: 'date', economic: true,
    prompt: 'The date the Term commences (not the execution date, not the delivery date).' },
  { id: 'expiration_date', label: 'Expiration date', kind: 'date', economic: true,
    prompt: 'The date the Term expires, as this document states it.' },
  { id: 'rent_schedule', label: 'Rent schedule', kind: 'schedule', economic: true,
    prompt: 'Every base-rent step as {from, to, annualRent}. Annualize monthly figures.' },
  { id: 'escalations', label: 'Escalations', kind: 'text', economic: true,
    prompt: 'The escalation mechanism: fixed percentage, fixed dollar, CPI, or none. Include the anniversary it applies on.' },
  { id: 'renewal_options', label: 'Renewal options', kind: 'text', economic: true,
    prompt: 'Number of renewal options, length of each, and how renewal rent is set (fixed, market, formula).' },
  { id: 'renewal_notice', label: 'Renewal notice', kind: 'duration', economic: true,
    prompt: 'Advance written notice required to exercise a renewal option, as {count, unit}, in the unit the lease uses. Never convert. If there is a window, give its last day: the shortest notice allowed. If it is stated another way (business days, a fixed date), return null.' },
  { id: 'termination_rights', label: 'Termination rights', kind: 'text', economic: true,
    prompt: 'Any early-termination right of either party, its window, its fee, and its notice period.' },
  { id: 'rofr_rofo', label: 'ROFR / ROFO', kind: 'text', economic: true,
    prompt: 'Any right of first refusal or first offer on the premises or the building, including response deadlines. These bind a sale or refinancing.' },
  { id: 'security_deposit', label: 'Security deposit', kind: 'money', economic: true,
    prompt: 'Cash security deposit amount, plus any letter of credit and burn-down schedule.' },
  { id: 'guaranty', label: 'Guaranty', kind: 'text', economic: true,
    prompt: 'Whether a guaranty exists, who the guarantor is, and whether it is full, limited or burn-off. Do not extract personal financial details.' },
  { id: 'insurance_requirements', label: 'Insurance requirements', kind: 'text', economic: false,
    prompt: 'Required coverage types and limits, and whether the landlord must be an additional insured.' },
  { id: 'maintenance_split', label: 'Maintenance split', kind: 'text', economic: false,
    prompt: 'Who maintains and who replaces roof, structure, and HVAC. State each of the three separately.' },
] as const;

export const FIELD_IDS: readonly string[] = LEASE_FIELDS.map((f) => f.id);

const SCHEMAS: Record<string, z.ZodType> = {
  commencement_date: isoDate,
  expiration_date: isoDate,
  rent_schedule: rentSchedule,
  escalations: z.string().min(1),
  renewal_options: z.string().min(1),
  renewal_notice: noticePeriod,
  termination_rights: z.string().min(1),
  rofr_rofo: z.string().min(1),
  security_deposit: z.number().nonnegative(),
  guaranty: z.string().min(1),
  insurance_requirements: z.string().min(1),
  maintenance_split: z.string().min(1),
};

export function validateFieldValue(
  fieldId: string, value: unknown,
): { ok: true; value: unknown } | { ok: false; error: string } {
  const schema = SCHEMAS[fieldId];
  if (!schema) return { ok: false, error: `unknown field: ${fieldId}` };
  const parsed = schema.safeParse(value);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : { ok: false, error: parsed.error.issues.map((i) => i.message).join('; ') };
}
