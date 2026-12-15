// server/warehouse/lease-pilot.ts
//
// The pilot pipeline over one lease chain. A reviewed manifest names the chain: the lease folders are
// flat, holding every tenant's files side by side, so "scan this folder" would join them into one lease.
//
// The failure this file exists to prevent is a date computed from a superseded term. A model can miss
// an amendment's change and leave nothing behind to notice, so no date is written until every signed
// document was extracted AND a person signed it off, including the fields it does not change.
import { randomUUID } from 'node:crypto';
import { basename, extname, relative, resolve, isAbsolute } from 'node:path';
import { z } from 'zod';
import { leaseExtractModel, leaseQuoteModel } from '../ai/models';
import type { WarehouseDb } from './db';
import { recordUsage, withAgentRun } from './agent-runs';
import { appendAudit, auditTrail } from './audit';
import type { AiCallOptions } from './lease-ai-call';
import { READ_TYPES, hasDraftMarker, mayHoldGuaranty, registerDocument, sha256File } from './lease-documents';
import { extractQuotes } from './lease-extract-quotes';
import { EXTRACTOR_VERSION, extractFields } from './lease-extract-structured';
import { FIELD_IDS, type RentStep } from './lease-fact-fields';
import { clearOpenObligations, persistFacts } from './lease-facts-persist';
import { buildObligations, coversThrough, mergeSchedules, type FactRef } from './lease-obligation-dates';
import { mergeReview, reviewPages, type PageReview } from './lease-page-review';
import { UncheckedPages, extractPageTexts, renderPdfPages, type UncheckedPage } from './lease-page-text';

const PIPELINE = 'lease-extract';

export const Manifest = z.object({
  /** Also used as a file name. */
  leaseCanonicalId: z.string().regex(/^[\w-]+$/, 'use letters, digits, - and _ only'),
  /** Oldest first. The last executed document to set a term controls it. */
  documents: z
    .array(
      z.object({
        path: z.string().min(1),
        docType: z.enum(['lease', 'amendment', 'addendum', 'guaranty', 'snda', 'estoppel', 'coi', 'om', 'other']),
        /** What the person who looked at the signature page saw. No default: leaving it out is an error. */
        executed: z.enum(['yes', 'no']),
        /** Set only after looking at every page: the file does not contain a guaranty. */
        noGuarantyInside: z.literal(true).optional(),
        /** Pages a person compared with the original after a scan asked for it: nothing is missing from the picture. */
        checkedPages: z.array(z.number().int().positive()).optional(),
      }),
    )
    .min(1),
});
export type Manifest = z.infer<typeof Manifest>;

/** Until this branch merges, the pilot may only write inside data/lease-pilot/ (tracks overview, constraint 10).
 *  An allowed folder, not a forbidden name: Windows opens "finance.sqlite " and "finance.sqlite." as the live file. */
export function pilotDbPath(env: string | undefined, cwd = process.cwd()): string {
  const path = resolve(cwd, (env ?? '').trim());
  const inside = relative(resolve(cwd, 'data', 'lease-pilot'), path);
  if (!env || inside === '' || inside.startsWith('..') || isAbsolute(inside) || !path.endsWith('.sqlite')) {
    throw new Error('set WAREHOUSE_DB to a .sqlite file inside data/lease-pilot/: the pilot never writes the live warehouse');
  }
  return path;
}

/** Pages the person who wrote the manifest said they compared with the original. */
function checkedPages(db: WarehouseDb, documentId: string): number[] {
  const last = auditTrail(db, 'documents', documentId).filter((a) => a.action === 'pages-checked').at(-1);
  return (last?.after as { pages: number[] } | undefined)?.pages ?? [];
}

function recordCheckedPages(db: WarehouseDb, documentId: string, pages: number[] = []): void {
  if (pages.join() === checkedPages(db, documentId).join()) return;
  appendAudit(db, {
    at: new Date().toISOString(),
    actor: 'manifest',
    action: 'pages-checked',
    entity: 'documents',
    entityId: documentId,
    after: { pages },
  });
}

/** Two documents in different folders can share a file name, so the picture carries the document's place in the manifest. */
export function pictureName(manifest: Manifest, path: string, page: number): string {
  return `document ${manifest.documents.findIndex((d) => d.path === path) + 1} - ${basename(path)} - page ${page}.png`;
}

export async function scanManifest(db: WarehouseDb, manifest: Manifest): Promise<string[]> {
  // Before any file is opened: every approval ends here, and only a scan that finishes records them again. A scan that
  // stops must not leave an approval the person has taken back.
  const known = db.prepare('SELECT document_id FROM documents WHERE lease_canonical_id = ?').pluck().all(manifest.leaseCanonicalId);
  for (const id of known as string[]) recordCheckedPages(db, id, []);

  const warnings: string[] = [];
  const unchecked: UncheckedPage[] = [];
  const read: Array<Manifest['documents'][number] & { sha256: string; pageCount: number }> = [];
  for (const doc of manifest.documents) {
    const name = basename(doc.path);
    const pages = await extractPageTexts(doc.path);
    const isRead = READ_TYPES.includes(doc.docType);
    if (isRead && doc.executed === 'yes' && !doc.noGuarantyInside && mayHoldGuaranty(name, pages)) {
      throw new Error(
        `${name}: mentions a guaranty or has scanned pages. A guaranty must never be sent out. Look at every page, then set noGuarantyInside or leave the file out`,
      );
    }
    if (doc.executed === 'yes' && hasDraftMarker(pages.join('\n'))) {
      warnings.push(`${name}: marked executed, but its text says draft`);
    }
    if (doc.executed === 'yes' && extname(doc.path).toLowerCase() === '.docx') {
      warnings.push(`${name}: a Word file cannot show a signature; use the signed PDF`);
    }
    if (doc.executed === 'yes' && !isRead) {
      warnings.push(`${name}: typed "${doc.docType}", so its terms are not read; if it changes the lease, call it an amendment`);
    }
    if (isRead && doc.executed === 'yes' && extname(doc.path).toLowerCase() === '.pdf') {
      // Drawn here as well as before sending, so the person hears about every page before any paid call.
      await renderPdfPages(doc.path, pages.map((_, i) => i + 1), doc.checkedPages).catch((e: unknown) => {
        if (!(e instanceof UncheckedPages)) throw new Error(`${name}: ${e instanceof Error ? e.message : String(e)}`);
        unchecked.push(...e.pages);
      });
    }
    if (doc.checkedPages?.length) {
      warnings.push(`${name}: pages ${doc.checkedPages.join(', ')} are taken as compared with the original`);
    }
    read.push({ ...doc, sha256: sha256File(doc.path), pageCount: pages.length });
  }

  if (unchecked.length > 0) throw new UncheckedPages(unchecked);

  const hashes = new Set(read.map((d) => d.sha256));
  if (hashes.size !== read.length) throw new Error('the manifest lists the same file twice');
  const registered = db
    .prepare('SELECT sha256 FROM documents WHERE lease_canonical_id = ?')
    .all(manifest.leaseCanonicalId) as Array<{ sha256: string }>;
  if (registered.some((r) => !hashes.has(r.sha256))) {
    throw new Error('this lease has documents registered that the manifest no longer lists: start from a fresh scratch file');
  }

  db.transaction(() => {
    read.forEach((doc, chainSeq) => {
      const documentId = registerDocument(db, { ...doc, leaseCanonicalId: manifest.leaseCanonicalId, chainSeq });
      recordCheckedPages(db, documentId, doc.checkedPages);
    });
    clearOpenObligations(db, manifest.leaseCanonicalId);
  })();
  return warnings;
}

export interface DocumentState {
  documentId: string;
  path: string;
  sha256: string;
  /** The last successful extraction, or null. */
  runId: string | null;
  /** A person signed off on that extraction. A later extraction, or a later change to its facts, needs a new one. */
  signedOff: boolean;
  /** Successful extractions so far. More than one before grading means the score had another try. */
  runs: number;
}

/** The signed documents whose terms count, oldest first. */
export function documentStates(db: WarehouseDb, leaseId: string): DocumentState[] {
  const docs = db
    .prepare(
      `SELECT document_id AS documentId, path, sha256,
              (SELECT run_id FROM agent_runs r
                WHERE r.pipeline = ? AND r.input_sha256 = d.sha256 AND r.status = 'ok'
                ORDER BY r.rowid DESC LIMIT 1) AS runId,
              (SELECT COUNT(*) FROM agent_runs r
                WHERE r.pipeline = ? AND r.input_sha256 = d.sha256 AND r.status = 'ok') AS runs
         FROM documents d
        WHERE lease_canonical_id = ? AND contains_pii = 0 AND executed = 'yes'
          AND doc_type IN ('lease','amendment','addendum') ORDER BY chain_seq`,
    )
    .all(PIPELINE, PIPELINE, leaseId) as Array<Omit<DocumentState, 'signedOff'>>;
  const lastSignOff = db.prepare(
    `SELECT seq, json_extract(after_json, '$.runId') AS runId FROM audit_log
      WHERE entity = 'documents' AND action = 'signoff' AND entity_id = ? ORDER BY seq DESC LIMIT 1`,
  );
  const changedSince = db.prepare(
    `SELECT 1 FROM audit_log a JOIN lease_facts f ON f.fact_id = a.entity_id
      WHERE a.entity = 'lease_facts' AND f.document_id = ? AND a.seq > ?`,
  );
  return docs.map((d) => {
    const last = lastSignOff.get(d.documentId) as { seq: number; runId: string } | undefined;
    const signedOff = last !== undefined && last.runId === d.runId && !changedSince.get(d.documentId, last.seq);
    return { ...d, signedOff };
  });
}

export interface DocumentReport {
  path: string;
  disputed: string[];
  signatures: string;
  reviews: PageReview[];
}

export async function extractLease(
  db: WarehouseDb,
  leaseId: string,
  opts: AiCallOptions = {},
  /** Called as each document finishes, so its signature warning is not lost if a later document fails. */
  onReport: (report: DocumentReport) => void = () => {},
): Promise<DocumentReport[]> {
  const docs = documentStates(db, leaseId);
  if (docs.length === 0) throw new Error(`no executed lease documents registered for ${leaseId}`);

  const reports: DocumentReport[] = [];
  for (const doc of docs) {
    const name = basename(doc.path);
    if (sha256File(doc.path) !== doc.sha256) throw new Error(`${name} changed since it was scanned: scan again`);
    const text = await extractPageTexts(doc.path);
    const checked = checkedPages(db, doc.documentId);
    const meta = {
      pipeline: PIPELINE,
      model: `${leaseExtractModel()}+${leaseQuoteModel()}`,
      promptVersion: EXTRACTOR_VERSION,
      inputSha256: doc.sha256,
    };
    await withAgentRun(db, meta, async (runId) => {
      const isPdf = extname(doc.path).toLowerCase() === '.pdf';
      const review = isPdf
        ? await reviewPages({ ...opts, pages: text, render: (n) => renderPdfPages(doc.path, n, checked) })
        : { ok: true as const, reviews: [], usage: { tokensIn: 0, tokensOut: 0 } };
      if (!review.ok) throw new Error(`${name}: ${review.error}`);
      // A Word file has no page images, so mergeReview marks its only page for a human.
      const merged = mergeReview(text, review.reviews);
      if (isPdf && merged.signatures === 'none') {
        throw new Error(`${name}: the manifest says executed, but no signed page was found`);
      }

      const a = await extractFields({ ...opts, pages: merged.pages });
      if (!a.ok) throw new Error(a.error);
      const b = await extractQuotes({ ...opts, pages: merged.pages });
      if (!b.ok) throw new Error(b.error);
      recordUsage(db, runId, {
        tokensIn: review.usage.tokensIn + a.usage.tokensIn + b.usage.tokensIn,
        tokensOut: review.usage.tokensOut + a.usage.tokensOut + b.usage.tokensOut,
      });
      const { disputed } = persistFacts(db, {
        leaseCanonicalId: leaseId,
        documentId: doc.documentId,
        pages: merged.pages,
        values: a.values,
        quotes: b.quotes,
        invalid: a.invalid,
        needsHuman: merged.needsHuman,
        runId,
        extractorVersion: EXTRACTOR_VERSION,
      });
      reports.push({ path: doc.path, disputed, signatures: merged.signatures, reviews: review.reviews });
    });
    onReport(reports.at(-1)!);
  }
  return reports;
}

export interface FactRow {
  factId: string;
  documentId: string;
  field: string;
  valueJson: string;
  status: string;
  chainSeq: number;
}

export function liveFacts(db: WarehouseDb, leaseId: string): FactRow[] {
  return db
    .prepare(
      `SELECT f.fact_id AS factId, f.document_id AS documentId, f.field, f.value_json AS valueJson, f.status,
              d.chain_seq AS chainSeq
         FROM lease_facts f JOIN documents d ON d.document_id = f.document_id
        WHERE f.lease_canonical_id = ? AND f.status <> 'superseded' AND d.executed = 'yes'
          AND d.doc_type IN ('lease','amendment','addendum')
        ORDER BY d.chain_seq, f.field`,
    )
    .all(leaseId) as FactRow[];
}

/** Terms a person rejected with nothing put in their place, so an older document's term would control again. */
function rejectedTerms(db: WarehouseDb, leaseId: string): Array<{ field: string; chainSeq: number }> {
  return db
    .prepare(
      `SELECT DISTINCT f.field, d.chain_seq AS chainSeq
         FROM lease_facts f JOIN documents d ON d.document_id = f.document_id
        WHERE f.lease_canonical_id = ? AND f.status = 'superseded' AND f.superseded_by IS NULL AND d.executed = 'yes'
          AND d.doc_type IN ('lease','amendment','addendum')
          AND NOT EXISTS (SELECT 1 FROM lease_facts l
                           WHERE l.document_id = f.document_id AND l.field = f.field AND l.status <> 'superseded')`,
    )
    .all(leaseId) as Array<{ field: string; chainSeq: number }>;
}

/** Fields this document says nothing about, as far as the pipeline and the person have recorded. */
export function uncoveredFields(db: WarehouseDb, leaseId: string, documentId: string): string[] {
  const covered = new Set(liveFacts(db, leaseId).filter((f) => f.documentId === documentId).map((f) => f.field));
  return FIELD_IDS.filter((f) => !covered.has(f));
}

/** The person read this document: its facts are right, and it says nothing about the uncovered fields. */
export function signOffDocument(db: WarehouseDb, leaseId: string, documentId: string, actor: string): void {
  const doc = documentStates(db, leaseId).find((d) => d.documentId === documentId);
  if (!doc) throw new Error(`not a signed lease document of ${leaseId}: ${documentId}`);
  if (!doc.runId) throw new Error(`${basename(doc.path)} has not been extracted`);
  const open = liveFacts(db, leaseId).filter((f) => f.documentId === documentId && f.status !== 'verified');
  if (open.length > 0) throw new Error(`verify, correct or reject first: ${open.map((f) => f.field).join(', ')}`);
  appendAudit(db, {
    at: new Date().toISOString(),
    actor,
    action: 'signoff',
    entity: 'documents',
    entityId: documentId,
    after: { runId: doc.runId, saysNothingAbout: uncoveredFields(db, leaseId, documentId) },
  });
}

/** The last document to touch a field controls it. If that fact is not verified the field is blocked:
 *  falling back to the older verified value would silently ignore an amendment. */
export function operativeFacts(rows: FactRow[]): {
  latest: FactRow[];
  facts: Record<string, FactRef>;
  blocked: string[];
} {
  const byField = new Map<string, FactRow>();
  for (const r of [...rows].sort((a, b) => a.chainSeq - b.chainSeq)) byField.set(r.field, r);
  const latest = [...byField.values()];
  const ref = (r: FactRow): FactRef => ({ value: JSON.parse(r.valueJson) as unknown, factId: r.factId });
  return {
    latest,
    facts: Object.fromEntries(latest.filter((r) => r.status === 'verified').map((r) => [r.field, ref(r)])),
    blocked: latest.filter((r) => r.status !== 'verified').map((r) => r.field),
  };
}

/** Executed documents whose terms nobody's extraction read. A mislabelled amendment would be among them. */
function executedButNotRead(db: WarehouseDb, leaseId: string): string[] {
  const docs = db
    .prepare("SELECT path, doc_type AS docType FROM documents WHERE lease_canonical_id = ? AND executed = 'yes' ORDER BY chain_seq")
    .all(leaseId) as Array<{ path: string; docType: (typeof READ_TYPES)[number] }>;
  return docs.filter((d) => !READ_TYPES.includes(d.docType)).map((d) => `${basename(d.path)} (${d.docType})`);
}

/** Any of these in an amendment can move a rent bump. */
const RENT_AND_TERM = ['commencement_date', 'expiration_date', 'rent_schedule', 'escalations'];

/** Why one document's rent steps cannot be trusted to show every rent bump, or null. An escalation of "none" is held
 *  back too when rent is flat: telling it from a real one means reading free text, and an unneeded look costs less
 *  than a missed bump. */
function findRentProblem(steps: RentStep[], start: string, end: string, escalates: boolean): string | null {
  const first = steps[0];
  if (!first) return 'no dated rent steps recorded';
  if (first.from !== start) return 'the rent steps do not start on the commencement date';
  if (!coversThrough(steps, end)) return 'the rent steps do not run through the expiration date';
  if (escalates && steps.every((s) => s.annualRent === first.annualRent)) {
    return 'an escalation is recorded, or was rejected, but the rent steps never change';
  }
  return null;
}

export interface ObligationResult {
  written: number;
  /** What was held back, and why. A missing date is only safe if someone is told it is missing. */
  blocked: string[];
  notRead: string[];
}

/** Rebuilds the lease's open obligations. Writes none at all while any document is unread. Safe to run again. */
export function writeObligations(db: WarehouseDb, leaseId: string): ObligationResult {
  return db.transaction(() => {
    clearOpenObligations(db, leaseId);
    const docs = documentStates(db, leaseId);
    if (docs.length === 0) throw new Error(`no executed lease documents registered for ${leaseId}`);
    const notRead = executedButNotRead(db, leaseId);
    const unread = docs.filter((d) => !d.signedOff);
    if (unread.length > 0) {
      const reason = (d: DocumentState) => (d.runId ? 'not signed off' : 'not extracted');
      return { written: 0, blocked: unread.map((d) => `${basename(d.path)} (${reason(d)})`), notRead };
    }

    const rows = liveFacts(db, leaseId);
    const { facts, latest } = operativeFacts(rows);
    // Signing off needs every fact verified. An interrupted or overlapping extraction can still add one afterwards.
    const unverified = rows.filter((r) => r.status !== 'verified');
    if (unverified.length > 0) {
      return { written: 0, blocked: unverified.map((r) => `all dates (${r.field} is not verified)`), notRead };
    }

    const rejected = rejectedTerms(db, leaseId);
    const setBy = (field: string) => latest.find((r) => r.field === field)?.chainSeq ?? -1;
    const touchedBy = (field: string) =>
      Math.max(setBy(field), ...rejected.filter((r) => r.field === field).map((r) => r.chainSeq));
    /** A document changes this term in a form nobody could enter, or a person rejected what a later one says. */
    const unclear = (field: string) =>
      facts[field] !== undefined && (facts[field].value === null || touchedBy(field) > setBy(field));
    const UNCLEAR = 'was rejected, ended or could not be entered. If the older term still stands, correct or add it on that document';

    const schedules = rows
      .filter((r) => r.field === 'rent_schedule')
      .map((r) => ({ ...r, steps: mergeSchedules([(JSON.parse(r.valueJson) ?? []) as RentStep[]]) }));
    const rentNotEntered = [...rows.filter((r) => r.valueJson === 'null'), ...rejected].filter((r) => r.field === 'rent_schedule');
    const { commencement_date: startFact, expiration_date: endFact, renewal_options: option, renewal_notice: notice } = facts;
    const end = String(endFact?.value);

    // The expiration drives every date, so doubt about it holds back all of them.
    const termProblem = !endFact
      ? 'no expiration date recorded'
      : unclear('expiration_date')
        ? `an expiration date ${UNCLEAR}`
        : touchedBy('commencement_date') > setBy('expiration_date')
          ? 'a later document moves the commencement but not the expiration: if the expiration stands, add it to that document'
          : rentNotEntered.some((r) => r.chainSeq > setBy('expiration_date'))
            ? 'a later rent table was rejected or could not be entered, and it may extend the term: add the expiration to that document'
            : schedules.some((s) => s.chainSeq >= setBy('expiration_date') && s.steps.some((step) => step.to > end))
              ? 'the rent steps run past the recorded expiration: an extension may be missing'
              : null;
    if (termProblem) return { written: 0, blocked: [`all dates (${termProblem})`], notRead };

    const blocked: string[] = [];
    const usable = { ...facts };
    const noticeProblem =
      !option && !notice
        ? 'no renewal option recorded in any document: confirm there is none'
        : !notice
          ? 'there is an option but no notice period recorded: work it out by hand'
          : !option
            ? 'a notice period but no option recorded'
            : unclear('renewal_notice') || unclear('renewal_options')
              ? `an option or notice period ${UNCLEAR}`
              : // The later document may have deleted or reset the option. If the period stands, add it to that document.
                setBy('renewal_options') > setBy('renewal_notice')
                ? 'a later document changes the option but not the notice period'
                : null;
    if (noticeProblem) {
      blocked.push(`renewal notice (${noticeProblem})`);
      delete usable.renewal_notice;
    }

    // Combining rent tables across documents produced wrong or missing bumps in every version reviewed, so it is not
    // attempted: bumps are written only when one document sets the whole rent and term.
    const rentDocuments = new Set([...rows, ...rejected].filter((r) => RENT_AND_TERM.includes(r.field)).map((r) => r.chainSeq));
    const schedule = schedules[0];
    const rentProblem =
      rentDocuments.size > 1
        ? 'more than one document sets the rent, the escalation or the term: work the bumps out by hand'
        : !startFact
          ? 'no commencement date recorded to check the rent steps against'
          : RENT_AND_TERM.some(unclear)
            ? `a rent or term ${UNCLEAR}`
            : findRentProblem(schedule?.steps ?? [], String(startFact.value), end, touchedBy('escalations') >= 0);
    if (rentProblem) blocked.push(`rent bumps (${rentProblem})`);

    const drafts = buildObligations({ facts: usable, rentSteps: rentProblem ? undefined : schedule });
    // A satisfied or waived obligation for the same dates is done; do not reopen it.
    const closed = db.prepare(
      'SELECT 1 FROM obligations WHERE lease_canonical_id = ? AND kind = ? AND trigger_date = ? AND due_date = ?',
    );
    const insert = db.prepare(
      `INSERT INTO obligations (obligation_id, lease_canonical_id, kind, responsible_party, trigger_date,
                                due_date, recurrence, source_fact_ids)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const open = drafts.filter((d) => !closed.get(leaseId, d.kind, d.triggerDate, d.dueDate));
    for (const d of open) {
      insert.run(
        `obl-${randomUUID()}`,
        leaseId,
        d.kind,
        d.responsibleParty,
        d.triggerDate,
        d.dueDate,
        d.recurrence,
        JSON.stringify(d.sourceFactIds),
      );
    }
    return { written: open.length, blocked, notRead };
  })();
}
