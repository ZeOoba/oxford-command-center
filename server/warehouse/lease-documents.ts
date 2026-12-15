// server/warehouse/lease-documents.ts
//
// A lease is not one document: it is a chain (lease → amendments → addenda), and the LAST
// instrument to touch a term wins. Chain order is therefore load-bearing, and so is knowing
// whether an instrument was ever executed — an unexecuted draft has already been mistaken for
// operative terms once in this portfolio.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import type { WarehouseDb } from './db';
import { isTextless } from './lease-page-text';

export type DocType = 'lease' | 'amendment' | 'addendum' | 'guaranty' | 'snda' | 'estoppel' | 'coi' | 'om' | 'other';

export interface RegisterInput {
  sha256: string; path: string; docType: DocType; leaseCanonicalId: string | null;
  chainSeq: number | null; executed: 'yes' | 'no' | 'unknown'; pageCount: number | null;
}

export function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** Typed text can show that a document is a draft. It can never show that one was signed: ink is not in the text
 *  layer, and a signed form still carries its typed "____" line. `executed` comes from the reviewed manifest. */
export function hasDraftMarker(text: string): boolean {
  return /\bdraft\b|for discussion only|not for execution/i.test(text);
}

/** The only types whose terms are read. Everything else is registered and never sent out. */
export const READ_TYPES: readonly DocType[] = ['lease', 'amendment', 'addendum'];

/** A guaranty holds personal financial details and must never be sent out, and one can be bound into a lease under
 *  any heading. So any mention stops the scan until a person has looked, and so does a page with no text to check.
 *  Letters only, because a heading is sometimes typed as "G U A R A N T Y". */
export function mayHoldGuaranty(fileName: string, pages: string[]): boolean {
  return [fileName, ...pages].some((s) => /guarant/i.test(s.replace(/[^a-z]/gi, ''))) || pages.some(isTextless);
}

const NO_GUARANTY = /(?:none(?: required)?|n\/a|not applicable)\W*$/i;
const GUARANTY_OF = /^(?:(?:absolute|continuing|unconditional|irrevocable|limited|personal|corporate|full|lease|and)\s+)*guarant(?:y|ee)\s+of\s/i;

/** For text read from an image, after the person said there is none: a title line that names a guaranty.
 *  A lease's own "GUARANTOR: NONE" line is not one, and neither is its "Article XXV Guaranty" heading. */
export function hasGuarantyTitle(text: string): boolean {
  return text.split('\n').some((full) => {
    const whole = full.trim();
    const line = whole.replace(/^(?:exhibit|schedule|addendum|attachment)\s+\W*[a-z0-9]{1,3}(?:[-.]\d+)?(?![a-z0-9])\W*/i, '');
    if (NO_GUARANTY.test(line) || /^(?:article|section)\b/i.test(line)) return false;
    const words = line.split(/\s+/);
    // "Guaranty of Lease dated January 1, 2024" is a title; "Guaranty of even date herewith" is a wrapped sentence.
    const titled = words.length <= 10 && /^[A-Z]/.test(line) && GUARANTY_OF.test(line) && / of [A-Z]/.test(line);
    // A number is part of a title ("Exhibit No. 2 - Guaranty"), unless it numbers a clause ("25. Guaranty", "Paragraph 25 Guaranty").
    const clause = /^\W*(?:\d|paragraph\b|clause\b)/i.test(whole);
    const word = clause
      ? /^(?:\W*[A-Z].*|\W+|of|and|the|for|by|to|in)$/
      : /^(?:\W*[A-Z0-9].*|\W+|\([a-z]+\)\W*|of|and|the|for|by|to|in|lease)$/;
    const titleCase = [whole, line].some((s) => {
      const parts = s.split(/\s+/);
      return parts.length <= 8 && !s.endsWith('.') && parts.every((w) => word.test(w));
    });
    const letters = line.toUpperCase().replace(/[^A-Z]/g, '');
    return titled || ((titleCase || !/[a-z]/.test(line)) && /GUARANT(Y|EE)|BYGUARANTOR/.test(letters));
  });
}

export function registerDocument(db: WarehouseDb, input: RegisterInput): string {
  const existing = db.prepare('SELECT document_id, lease_canonical_id FROM documents WHERE sha256 = ?').get(input.sha256) as
    { document_id: string; lease_canonical_id: string | null } | undefined;
  if (existing) {
    if (existing.lease_canonical_id !== input.leaseCanonicalId) {
      throw new Error(`${basename(input.path)} is already registered to ${existing.lease_canonical_id}`);
    }
    // A corrected manifest must win: a stale executed flag or chain position picks the wrong operative term.
    db.prepare('UPDATE documents SET path = ?, doc_type = ?, chain_seq = ?, executed = ?, contains_pii = ? WHERE document_id = ?')
      .run(input.path, input.docType, input.chainSeq, input.executed, input.docType === 'guaranty' ? 1 : 0, existing.document_id);
    return existing.document_id;
  }

  const documentId = `doc-${input.sha256.slice(0, 16)}`;
  const containsPii = input.docType === 'guaranty' ? 1 : 0;
  db.prepare(
    `INSERT INTO documents (document_id, sha256, path, doc_type, lease_canonical_id, chain_seq,
                            executed, contains_pii, page_count, landed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(documentId, input.sha256, input.path, input.docType, input.leaseCanonicalId, input.chainSeq,
        input.executed, containsPii, input.pageCount, new Date().toISOString());
  return documentId;
}
