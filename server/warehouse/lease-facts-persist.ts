// server/warehouse/lease-facts-persist.ts
//
// Where the two passes meet. A fact is only "extracted" when its quote states the value and sits only
// on typed pages with nothing for a person to check; anything else is "disputed" and goes to a human.
// quote_on_page = 1 therefore means checked against real typed text, never against a model's own
// transcription of a scan.
//
// One live row per document and field. Corrections supersede rather than overwrite, so the original
// extraction stays auditable forever. A superseded row with no superseded_by was rejected by a person.
// Every change drops the lease's open obligations, so a date can never outlive the fact behind it.
import { randomUUID } from 'node:crypto';
import type { WarehouseDb } from './db';
import { appendAudit } from './audit';
import { LEASE_FIELDS, validateFieldValue } from './lease-fact-fields';
import { findQuotePages, quoteSupports } from './lease-quote-verify';

export interface PersistInput {
  leaseCanonicalId: string;
  documentId: string;
  pages: string[];
  values: Record<string, unknown>;
  quotes: Record<string, string>;
  /** Fields whose extracted value had the wrong shape (extractFields.invalid). */
  invalid?: string[];
  /** Pages a human must check (mergeReview.needsHuman). */
  needsHuman: number[];
  runId: string;
  extractorVersion: string;
}

export interface PersistResult {
  written: number;
  disputed: string[];
}

/** A change to the first term usually ends or resets the second, and neither pass reports a term the document never
 *  names. "Section 9 (Renewal Option) is deleted" also ends the notice period in Section 9.
 *  One way only: a blank rent table holds back every date, and a changed escalation already holds back the bumps.
 *  A change a person enters with addFact asks nothing here; writeObligations still holds its dates back. */
const PARTNER_TERMS: ReadonlyArray<readonly [changed: string, partner: string]> = [
  ['renewal_options', 'renewal_notice'],
  ['rent_schedule', 'escalations'],
];

const CONFIDENCE_VERIFIABLE = 0.9;
const CONFIDENCE_UNSUPPORTED = 0.3;

export function clearOpenObligations(db: WarehouseDb, leaseId: string): void {
  db.prepare("DELETE FROM obligations WHERE lease_canonical_id = ? AND status = 'open'").run(leaseId);
}

interface Row {
  fact_id: string;
  field: string;
  value_json: string;
  status: string;
  superseded_by: string | null;
}

export function persistFacts(db: WarehouseDb, input: PersistInput): PersistResult {
  const disputed: string[] = [];
  let written = 0;

  const insert = db.prepare(
    `INSERT INTO lease_facts (fact_id, lease_canonical_id, field, value_json, document_id, page, quote,
                              quote_on_page, confidence, extractor_version, run_id, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const supersede = db.prepare("UPDATE lease_facts SET status = 'superseded', superseded_by = ? WHERE fact_id = ?");
  const setEarlier = db.prepare(
    `SELECT 1 FROM lease_facts f JOIN documents older ON older.document_id = f.document_id
       JOIN documents this ON this.document_id = ?
      WHERE f.lease_canonical_id = ? AND f.field = ? AND f.status <> 'superseded'
        AND older.executed = 'yes' AND older.chain_seq < this.chain_seq`,
  );

  db.transaction(() => {
    const prior = db
      .prepare('SELECT fact_id, field, value_json, status, superseded_by FROM lease_facts WHERE document_id = ?')
      .all(input.documentId) as Row[];
    const live = prior.filter((r) => r.status !== 'superseded');
    const rejected = prior.filter((r) => r.status === 'superseded' && r.superseded_by === null);
    // A field an earlier run found and this one did not is a disagreement, so it is kept for a person.
    const fieldIds = new Set([
      ...Object.keys(input.values),
      ...Object.keys(input.quotes),
      ...(input.invalid ?? []),
      ...live.map((r) => r.field),
    ]);
    // An older document's term would stay in force unseen, so a person is asked, shown the words that changed its partner.
    const evidence = { ...input.quotes };
    for (const [changed, partner] of PARTNER_TERMS) {
      if (!fieldIds.has(changed) || !setEarlier.get(input.documentId, input.leaseCanonicalId, partner)) continue;
      fieldIds.add(partner);
      if (!(partner in input.values)) evidence[partner] ??= input.quotes[changed] ?? '';
    }

    for (const field of fieldIds) {
      const earlier = live.filter((r) => r.field === field);
      if (earlier.some((r) => r.status === 'verified')) continue; // a re-run never overrides a human
      const valueJson = JSON.stringify(field in input.values ? input.values[field] : null);
      if (rejected.some((r) => r.field === field && r.value_json === valueJson)) continue;

      const kind = LEASE_FIELDS.find((f) => f.id === field)?.kind;
      const quote = evidence[field] ?? '';
      const onPages = findQuotePages(quote, input.pages);
      const unsafePage = onPages.find((p) => input.needsHuman.includes(p));
      const machineChecked = onPages.length > 0 && unsafePage === undefined;
      const supported =
        machineChecked && valueJson !== 'null' && kind !== undefined && quoteSupports(kind, input.values[field], quote);
      const factId = `fact-${randomUUID()}`;
      if (!supported) disputed.push(field);

      insert.run(
        factId,
        input.leaseCanonicalId,
        field,
        valueJson,
        input.documentId,
        unsafePage ?? onPages[0] ?? 0,
        quote,
        machineChecked ? 1 : 0,
        supported ? CONFIDENCE_VERIFIABLE : CONFIDENCE_UNSUPPORTED,
        input.extractorVersion,
        input.runId,
        supported ? 'extracted' : 'disputed',
      );
      for (const r of earlier) supersede.run(factId, r.fact_id);
      written += 1;
    }
    clearOpenObligations(db, input.leaseCanonicalId);
  })();

  return { written, disputed };
}

interface FactRecord {
  lease_canonical_id: string;
  field: string;
  value_json: string;
  document_id: string;
  page: number;
  quote: string;
  quote_on_page: number;
  extractor_version: string;
  run_id: string;
  status: string;
}

/** An id from an old listing must not bring a replaced or rejected fact back to life. */
function liveFact(db: WarehouseDb, factId: string): FactRecord {
  const row = db.prepare('SELECT * FROM lease_facts WHERE fact_id = ?').get(factId) as FactRecord | undefined;
  if (!row) throw new Error(`no such fact: ${factId}`);
  if (row.status === 'superseded') throw new Error(`${factId} was replaced or rejected: list the queue again`);
  return row;
}

/** From a person, null means: this document ends the term, or changes it in a form that cannot be entered, such as a
 *  notice due on a fixed date. It still controls the field, so the older term cannot come back, and its dates are held back. */
function checkedValue(field: string, value: unknown): string {
  if (value === null && LEASE_FIELDS.some((f) => f.id === field)) return 'null';
  const check = validateFieldValue(field, value);
  if (!check.ok) throw new Error(check.error);
  return JSON.stringify(check.value);
}

export function verifyFact(db: WarehouseDb, factId: string, actor: string): void {
  db.transaction(() => {
    const fact = liveFact(db, factId);
    if (fact.value_json === 'null') throw new Error(`${factId} has no value: correct it or reject it`);
    const at = new Date().toISOString();
    db.prepare("UPDATE lease_facts SET status = 'verified', verified_by = ?, verified_at = ? WHERE fact_id = ?").run(
      actor,
      at,
      factId,
    );
    clearOpenObligations(db, fact.lease_canonical_id);
    appendAudit(db, {
      at,
      actor,
      action: 'verify',
      entity: 'lease_facts',
      entityId: factId,
      before: { status: fact.status, value: JSON.parse(fact.value_json) as unknown },
      after: { status: 'verified' },
    });
  })();
}

/** For a fact that should not exist. If an older document sets the same term, its dates are held back afterwards:
 *  rejecting what an amendment says must never quietly bring the older term back. */
export function rejectFact(db: WarehouseDb, factId: string, actor: string): void {
  db.transaction(() => {
    const fact = liveFact(db, factId);
    db.prepare("UPDATE lease_facts SET status = 'superseded' WHERE fact_id = ?").run(factId);
    clearOpenObligations(db, fact.lease_canonical_id);
    appendAudit(db, {
      at: new Date().toISOString(),
      actor,
      action: 'reject',
      entity: 'lease_facts',
      entityId: factId,
      before: { status: fact.status, value: JSON.parse(fact.value_json) as unknown },
      after: { status: 'superseded' },
    });
  })();
}

const INSERT_VERIFIED = `INSERT INTO lease_facts (fact_id, lease_canonical_id, field, value_json, document_id, page, quote,
    quote_on_page, confidence, extractor_version, run_id, status, verified_by, verified_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1.0, ?, ?, 'verified', ?, ?)`;

/** Returns the new fact_id. The original row is preserved and marked superseded. */
export function correctFact(db: WarehouseDb, factId: string, newValue: unknown, actor: string): string {
  const replacementId = `fact-${randomUUID()}`;
  db.transaction(() => {
    const fact = liveFact(db, factId);
    const valueJson = checkedValue(fact.field, newValue);
    const at = new Date().toISOString();
    db.prepare(INSERT_VERIFIED).run(
      replacementId,
      fact.lease_canonical_id,
      fact.field,
      valueJson,
      fact.document_id,
      fact.page,
      fact.quote,
      fact.quote_on_page,
      fact.extractor_version,
      fact.run_id,
      actor,
      at,
    );
    db.prepare("UPDATE lease_facts SET status = 'superseded', superseded_by = ? WHERE fact_id = ?").run(
      replacementId,
      factId,
    );
    clearOpenObligations(db, fact.lease_canonical_id);
    appendAudit(db, {
      at,
      actor,
      action: 'correct',
      entity: 'lease_facts',
      entityId: factId,
      before: { value: JSON.parse(fact.value_json) as unknown },
      after: { value: newValue, factId: replacementId },
    });
  })();
  return replacementId;
}

/** A term the extraction missed, entered by the person who read it on the page. */
export function addFact(
  db: WarehouseDb,
  input: { documentId: string; field: string; value: unknown; page: number; actor: string },
): string {
  const factId = `fact-${randomUUID()}`;
  db.transaction(() => {
    const doc = db.prepare('SELECT lease_canonical_id AS leaseId FROM documents WHERE document_id = ?').get(
      input.documentId,
    ) as { leaseId: string } | undefined;
    if (!doc) throw new Error(`no such document: ${input.documentId}`);
    const existing = db
      .prepare("SELECT fact_id FROM lease_facts WHERE document_id = ? AND field = ? AND status <> 'superseded'")
      .get(input.documentId, input.field) as { fact_id: string } | undefined;
    if (existing) throw new Error(`this document already has ${input.field}: correct ${existing.fact_id}`);
    const valueJson = checkedValue(input.field, input.value);
    const at = new Date().toISOString();
    db.prepare(INSERT_VERIFIED).run(
      factId, doc.leaseId, input.field, valueJson, input.documentId, input.page, '', 0, 'human', 'human', input.actor, at,
    );
    clearOpenObligations(db, doc.leaseId);
    appendAudit(db, {
      at,
      actor: input.actor,
      action: 'add',
      entity: 'lease_facts',
      entityId: factId,
      after: { field: input.field, value: input.value, page: input.page },
    });
  })();
  return factId;
}
