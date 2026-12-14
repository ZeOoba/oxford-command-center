// server/warehouse/lease-grade.ts
//
// Grades the pipeline against a hand-read gold set, BEFORE any human verification. The grades that
// matter are the unflagged ones: the pipeline was wrong and did not say so. Anything that would make
// the score look better than it is (a partial gold set, a lease that was never extracted, facts a
// person already fixed) is an error, not a grade.
import type { WarehouseDb } from './db';
import { FIELD_IDS, validateFieldValue, type RentStep } from './lease-fact-fields';
import { mergeSchedules } from './lease-obligation-dates';
import { documentStates, liveFacts, operativeFacts, type FactRow } from './lease-pilot';

/** Free-text fields are graded by a person: two correct wordings of "3% a year" never compare equal. */
const EXACT_FIELDS = new Set([
  'commencement_date',
  'expiration_date',
  'rent_schedule',
  'renewal_notice',
  'security_deposit',
]);

export type Verdict = 'correct' | 'wrong' | 'missing' | 'invented' | 'grade_by_hand';
export interface Grade {
  verdict: Verdict;
  /** The pipeline sent this field to a person. Only an unflagged error breaks the pass mark. 'check': it flagged what one
   *  document says, but another that could control recorded nothing here. If that one sets the term, the miss was silent. */
  flagged: boolean | 'check';
  got: unknown;
}

function canonical(field: string, value: unknown, source: string): string {
  const check = validateFieldValue(field, value);
  if (!check.ok) throw new Error(`${source} ${field}: ${check.error}`);
  return JSON.stringify(check.value);
}

/** expected null = the lease has no such term. documentIds: the whole chain, oldest first, silent documents included. */
export function gradeFacts(
  expected: Record<string, unknown>,
  rows: FactRow[],
  documentIds: string[],
): Record<string, Grade> {
  if ([...Object.keys(expected)].sort().join() !== [...FIELD_IDS].sort().join()) {
    throw new Error(`the gold set must answer exactly these fields: ${FIELD_IDS.join(', ')}`);
  }
  const latest = new Map(operativeFacts(rows).latest.map((r) => [r.field, r]));
  // A later document that moves the term cuts the older rent steps to it, as the person writing the gold set would.
  const movedAfter = (field: string, r: FactRow) => (latest.get(field)?.chainSeq ?? -1) > r.chainSeq && expected[field];
  const inForce = (steps: RentStep[], r: FactRow): RentStep[] => {
    const start = movedAfter('commencement_date', r) ? String(expected.commencement_date) : '';
    const end = movedAfter('expiration_date', r) ? String(expected.expiration_date) : '9999-12-31';
    return steps
      .filter((s) => s.to >= start && s.from <= end)
      .map((s) => ({ ...s, from: s.from < start ? start : s.from, to: s.to > end ? end : s.to }));
  };
  return Object.fromEntries(
    FIELD_IDS.map((field): [string, Grade] => {
      const want = expected[field] ?? null;
      const row = latest.get(field);
      const used = field === 'rent_schedule' ? rows.filter((r) => r.field === field) : row ? [row] : [];
      const values = used.map((r) => JSON.parse(r.valueJson) as unknown);
      const merged =
        field === 'rent_schedule' ? mergeSchedules(used.map((r, i) => inForce((values[i] ?? []) as RentStep[], r))) : [];
      const got = field === 'rent_schedule' ? (merged.length > 0 ? merged : null) : (values.at(-1) ?? null);
      // With several schedules in the chain, one flagged row must not excuse an unflagged error in another.
      const allDisputed = used.length > 0 && used.every((r) => r.status === 'disputed');
      // Rent is merged across the whole chain, so there a silent document anywhere can be the cause.
      const from = field === 'rent_schedule' ? -1 : documentIds.indexOf(used[0]?.documentId ?? '');
      const otherIsSilent = documentIds.slice(from + 1).some((id) => !used.some((r) => r.documentId === id));
      const flagged = allDisputed && otherIsSilent ? 'check' : allDisputed;
      const grade = (verdict: Verdict): [string, Grade] => [
        field,
        { verdict, flagged: verdict === 'correct' ? allDisputed : flagged, got },
      ];

      if (want === null) return grade(got === null ? 'correct' : 'invented');
      const wantJson = canonical(field, want, 'gold set');
      if (got === null) return grade('missing');
      if (!EXACT_FIELDS.has(field)) return grade('grade_by_hand');
      return grade(canonical(field, got, 'extracted') === wantJson ? 'correct' : 'wrong');
    }),
  );
}

export function gradeLease(db: WarehouseDb, leaseId: string, expected: Record<string, unknown>): Record<string, Grade> {
  const docs = documentStates(db, leaseId);
  if (docs.length === 0 || docs.some((d) => !d.runId)) {
    throw new Error(`${leaseId}: extract every document before grading`);
  }
  const touched = db
    .prepare(
      `SELECT 1 FROM lease_facts f WHERE f.lease_canonical_id = ?
        AND (f.verified_by IS NOT NULL
          OR EXISTS (SELECT 1 FROM audit_log a WHERE a.entity = 'lease_facts' AND a.entity_id = f.fact_id))`,
    )
    .get(leaseId);
  if (touched) throw new Error(`${leaseId}: a person already changed these facts, so this would grade the person`);
  return gradeFacts(expected, liveFacts(db, leaseId), docs.map((d) => d.documentId));
}
