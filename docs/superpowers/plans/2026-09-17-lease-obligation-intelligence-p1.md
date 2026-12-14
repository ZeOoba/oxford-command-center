# Lease & Obligation Intelligence P1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Status:** approved 2026-12-13 as a five-lease pilot (OI-412 closed; the build is OI-414). The rest of Columbus waits for the pilot's accuracy numbers.

**Goal:** Turn five Columbus lease chains into dated, page-cited obligations, and measure how often the extraction is wrong without saying so. That number decides whether the rest of Columbus follows.

**Architecture:** A pipeline, not an agent.

1. A person lists the chain in a manifest: which files, in what order, and whether each was signed.
2. Per-page text is extracted locally.
3. Every PDF page image is reviewed for handwriting, signatures, and (on scanned pages) the text itself.
4. Pass A (Sonnet 5.5) reads the field values. Pass B (Opus 5.5) independently finds the verbatim quote behind each one.
5. **We find the page ourselves** by locating that quote in our own page text, so a wrong page is a caught error, not a trusted claim.
6. A fact that fails that check, or sits on a scanned or hand-marked page, is `disputed` and goes to a person.
7. Verified facts feed a pure date engine that writes obligations.

**Why we resolve pages instead of trusting model-reported citations:** a model-reported page number is an assertion; a quote located in our own extracted page text is a verifiable fact. The check is deterministic, costs nothing, and catches the exact failure mode that matters here (a plausible term attributed to the wrong clause). The Anthropic citations feature can be layered on later as a second signal; it is not a substitute for the check.

**What that check cannot do:** it proves a quote is in the text, not that the text is the deal. On a scanned page the text comes from the model, and on any page ink can override the print. Those facts are therefore never trusted without a person.

**Tech Stack:** TypeScript (ESM, Node ≥20), better-sqlite3, vitest, zod, pdf-parse 2.4.5, mammoth ^1.12.0 (all already dependencies), Anthropic Messages API via raw `fetch` (matching `server/warehouse/om-extract.ts`).

## Amended 2026-12-13

The original plan (2026-09-17) was checked by running its own code and tests, and by counting pages in five Columbus lease folders (65 PDFs, 735 pages, read-only, counts only). Six of its 61 tests failed. 293 of the 735 pages (40%) have no text at all: 22 files are fully scanned and 5 are part-scanned.

| What was wrong | What it would have done | Now |
|---|---|---|
| Scanned pages read as blank; handwriting never seen | Missed 40% of pages, and every struck or handwritten term | Task 6 reviews every page image |
| "Executed" was guessed from typed text | A signed lease still has its typed `____` line, so it read as unsigned and was silently skipped | The manifest states it and the page review cross-checks it |
| Notice months converted at 30 days | Put a six-month notice deadline days **too late** | 31 days a month, so the error is always early |
| Newest term chosen by unordered query; a disputed amendment fell back to the old value | Dated the calendar from a superseded term | The last document controls; if its fact is unverified, the field is blocked |
| `scan --dir` assumed one tenant per folder | The folders are flat, so it would have joined every tenant into one lease | One reviewed manifest per lease |
| Re-runs duplicated facts and obligations | Two live answers for one term | Re-runs replace unverified facts and never touch verified ones |
| Written for pdf-parse v1 | Crashed on the first PDF | v2 API, tested |
| `claude-sonnet-5` / `claude-opus-5` hard-coded; forced `tool_choice` | Fails `ai-models.test.ts`; the 5.5 models return a 400 | Defaults live in `server/ai/models.ts`; structured outputs |
| No confidential-roster check before sending text out | Invariant 3 gap | Every text payload is checked first, and an unreadable roster blocks the call |
| No command to verify, correct or reject a fact | Nothing could ever become verified | Task 9 CLI |
| `"none"` escalations still created an escalation date | False rent bumps on the calendar | Skipped |
| Accuracy scored by exact match on free text | Two correct wordings of "3% a year" score as wrong | Free text is graded by a person; a wrong value the pipeline flagged is scored apart from one it did not |

Every code block below was typechecked, linted and tested together before it was pasted here (85 tests, including the repo's own model-id guard), with a stand-in for the API. No real lease has been sent to a model yet.

## Global Constraints

- **Migration 030 is merged** (`documents`, `lease_facts`, `obligations`, `audit_log`, `agent_runs`). It is immutable; this plan needs no migration.
- **Lease PDFs are read-only.** They live under `OneDrive - Oxford Capital Partners/Business/Master Lease Database/`. Never move, rename, or rewrite an original (Invariant 5). The registry stores hash + path only.
- **Guarantor PII never goes to the API.** A document classified `guaranty` is registered with `contains_pii = 1` and is never extracted. Check for a guaranty bound into the same PDF as the lease when choosing the five: such a file cannot be used unless the guaranty is split into a copy outside the lease folder.
- **The roster check reads text, not pictures.** A scanned page cannot be checked before it is sent. The pilot is limited to leases on property ORA already owns, so do not point it at acquisition documents. Closing that gap is in the Deferred list.
- **The pilot never writes the live warehouse.** Set `WAREHOUSE_DB` to a new scratch file; the CLI refuses to run without it, and refuses any file named `finance.sqlite` (tracks overview, constraint 10).
- **This repo is public.** Real lease values stay in `data/lease-pilot/` (gitignored). No real tenant name, rent figure or address in a fixture, test, commit message or PR.
- Every LLM call is wrapped in `withAgentRun` so model, prompt version and cost are recorded, and takes an injectable `fetchImpl` so tests never hit the network.
- Model defaults live only in `server/ai/models.ts` (owned by Intelligence, per `architecture/agent-assignments.md`). Override with `LEASE_EXTRACT_MODEL` / `LEASE_QUOTE_MODEL`.

---

### Task 1: Per-page text and page images

**Files:**
- Create: `server/warehouse/lease-page-text.ts`, `tests/unit/lease-page-text.test.ts`, `tests/fixtures/leases/make-fixture.ts`

**Interfaces:**
- Produces: `extractPageTexts(filePath): Promise<string[]>` (index 0 = page 1) · `renderPdfPages(filePath, pageNumbers): Promise<Map<number, string>>` (base64 PNG) · `isTextless(pageText): boolean` · `normalizeForMatch(s): string`.

- [ ] **Step 1: Create a deterministic fixture generator**

Create `tests/fixtures/leases/make-fixture.ts`:

```ts
/** Generates a synthetic 3-page PDF with known text per page. No real ORA data. */
import { writeFileSync } from 'node:fs';

// Keep lines short: pdf.js drops text that runs past the page edge.
export const FIXTURE_PAGES = [
  'LEASE AGREEMENT\nThis Lease is made as of January 1, 2024 between LANDLORD LLC and EXAMPLE TENANT INC.',
  'Section 4. Term. The Term commences February 1, 2024 and expires January 31, 2029.',
  'Section 9. Renewal Option. Tenant shall have one option to renew for five years, exercisable by written notice\n' +
    'delivered to Landlord not later than one hundred eighty (180) days prior to the\nexpiration of the Term.',
];

/** Minimal single-stream-per-page PDF. Enough for a text extractor to read; not a real-world PDF. */
export function writeFixturePdf(path: string): void {
  const esc = (s: string) => s.replace(/([()\\])/g, '\\$1');
  const objects: string[] = [];
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objects.push(`2 0 obj\n<< /Type /Pages /Kids [${FIXTURE_PAGES.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${FIXTURE_PAGES.length} >>\nendobj\n`);
  objects.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n');
  FIXTURE_PAGES.forEach((text, i) => {
    const pageId = 4 + i * 2;
    const streamId = pageId + 1;
    const lines = text.split('\n').map((l, n) => `BT /F1 11 Tf 40 ${740 - n * 16} Td (${esc(l)}) Tj ET`).join('\n');
    objects.push(`${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${streamId} 0 R /Resources << /Font << /F1 3 0 R >> >> >>\nendobj\n`);
    objects.push(`${streamId} 0 obj\n<< /Length ${lines.length} >>\nstream\n${lines}\nendstream\nendobj\n`);
  });

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (const obj of objects) { offsets.push(pdf.length); pdf += obj; }
  const xrefAt = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) pdf += `${String(off).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  writeFileSync(path, pdf, 'latin1');
}
```

- [ ] **Step 2: Write the failing test**

Create `tests/unit/lease-page-text.test.ts`:

```ts
// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractPageTexts, isTextless, normalizeForMatch, renderPdfPages } from '../../server/warehouse/lease-page-text';
import { writeFixturePdf, FIXTURE_PAGES } from '../fixtures/leases/make-fixture';

let dir: string; let pdfPath: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'ora-lease-')); pdfPath = join(dir, 'lease.pdf'); writeFixturePdf(pdfPath); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

describe('extractPageTexts', () => {
  it('returns one entry per page', async () => {
    expect(await extractPageTexts(pdfPath)).toHaveLength(FIXTURE_PAGES.length);
  });

  it('puts the renewal-notice clause on page 3, not page 1', async () => {
    const pages = await extractPageTexts(pdfPath);
    expect(normalizeForMatch(pages[2]!)).toContain('one hundred eighty');
    expect(normalizeForMatch(pages[0]!)).not.toContain('one hundred eighty');
  });
});

describe('renderPdfPages', () => {
  it('returns a PNG for exactly the pages asked for', async () => {
    const images = await renderPdfPages(pdfPath, [1, 3]);
    expect([...images.keys()]).toEqual([1, 3]);
    expect(Buffer.from(images.get(3)!, 'base64').subarray(1, 4).toString()).toBe('PNG');
  });
});

describe('isTextless', () => {
  it('separates a scanned page from a typed one', () => {
    expect(isTextless('  \n 12 \n')).toBe(true);
    expect(isTextless(FIXTURE_PAGES[1]!)).toBe(false);
  });
});

describe('normalizeForMatch', () => {
  it('collapses whitespace and newlines', () => {
    expect(normalizeForMatch('not  later\nthan   one')).toBe('not later than one');
  });

  it('repairs hyphenation across a line break', () => {
    expect(normalizeForMatch('commence-\nment date')).toBe('commencement date');
  });

  it('folds smart quotes, dashes and ligatures to ASCII', () => {
    expect(normalizeForMatch('“Landlord’s” — oﬃce')).toBe('"landlord\'s" - office');
  });

  it('lowercases so a quote matches regardless of case', () => {
    expect(normalizeForMatch('RENEWAL Option')).toBe('renewal option');
  });
});
```

- [ ] **Step 3: Run to verify it fails**

Run: `npx vitest run tests/unit/lease-page-text.test.ts`
Expected: FAIL — cannot resolve the module.

- [ ] **Step 4: Implement**

Create `server/warehouse/lease-page-text.ts`:

```ts
// server/warehouse/lease-page-text.ts
//
// Per-page text is the ground truth every citation is checked against. Without page-level text
// there is no way to falsify a model's claim about where a clause lives, and an unfalsifiable
// citation is decoration.
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { PDFParse } from 'pdf-parse';

const PAGE_IMAGE_WIDTH = 1568;

/** Canonical form for quote matching: case-folded, ASCII-folded, whitespace-collapsed,
 *  de-hyphenated across line breaks. Applied to BOTH the page text and the model's quote so
 *  cosmetic PDF artifacts never cause a false mismatch. */
export function normalizeForMatch(s: string): string {
  return s
    .replace(/-\s*\n\s*/g, '')                 // hyphenation across a line break
    .replace(/[\u2018\u2019\u201B]/g, "'")     // smart single quotes
    .replace(/[\u201C\u201D]/g, '"')           // smart double quotes
    .replace(/[\u2013\u2014]/g, '-')           // en/em dash
    .replace(/\uFB03/g, 'ffi').replace(/\uFB04/g, 'ffl') // ligatures, longest first
    .replace(/\uFB00/g, 'ff').replace(/\uFB01/g, 'fi').replace(/\uFB02/g, 'fl')
    .replace(/\u00A0/g, ' ')                   // non-breaking space
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export async function extractPageTexts(filePath: string): Promise<string[]> {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.pdf') return extractPdfPages(filePath);
  if (ext === '.docx') return extractDocxPages(filePath);
  throw new Error(`unsupported lease document type: ${ext} (${filePath})`);
}

async function extractPdfPages(filePath: string): Promise<string[]> {
  // pdf-parse v2: getText() returns one {num, text} per page. The copy and destroy() follow server/lib/pdf-text.ts.
  const parser = new PDFParse({ data: new Uint8Array(await readFile(filePath)) });
  try {
    return (await parser.getText()).pages.map((p) => p.text);
  } finally {
    await parser.destroy();
  }
}

/** PNG (base64) of each requested 1-indexed page. Ink exists only here: no text layer carries it. */
export async function renderPdfPages(filePath: string, pageNumbers: number[]): Promise<Map<number, string>> {
  const parser = new PDFParse({ data: new Uint8Array(await readFile(filePath)) });
  try {
    const shot = await parser.getScreenshot({ partial: pageNumbers, desiredWidth: PAGE_IMAGE_WIDTH, imageDataUrl: false });
    return new Map(shot.pages.map((p) => [p.pageNumber, Buffer.from(p.data).toString('base64')]));
  } finally {
    await parser.destroy();
  }
}

/** Under this many non-space characters a page is a scan (or blank), not text we can quote from. */
export function isTextless(pageText: string): boolean {
  return pageText.replace(/\s/g, '').length < 40;
}

async function extractDocxPages(filePath: string): Promise<string[]> {
  const mammoth = await import('mammoth');
  const { value } = await mammoth.extractRawText({ path: filePath });
  // DOCX has no fixed pagination; the whole document is one logical page, and a citation to it
  // is honest about that rather than inventing page numbers.
  return [value];
}
```

- [ ] **Step 5: Run to verify it passes**

Run: `npx vitest run tests/unit/lease-page-text.test.ts`
Expected: PASS, 8 tests.

- [ ] **Step 6: Commit**

```bash
git add server/warehouse/lease-page-text.ts tests/unit/lease-page-text.test.ts tests/fixtures/leases/make-fixture.ts
git commit -m "feat(leases): per-page text and page images"
```

---

### Task 2: Document registry

**Files:**
- Create: `server/warehouse/lease-documents.ts`, `tests/unit/lease-documents.test.ts`

**Interfaces:**
- Produces: `sha256File(path): string` · `hasDraftMarker(text): boolean` · `registerDocument(db, input: RegisterInput): string` (returns `document_id`) · `DocType`.

> Document type, chain order and executed status come from the manifest (Task 9), not from file names or typed text. `hasDraftMarker` only raises a warning against what the manifest says.

- [ ] **Step 1: Write the failing test**

Create `tests/unit/lease-documents.test.ts`:

```ts
// @vitest-environment node
import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../../server/warehouse/migrate';
import { hasDraftMarker, registerDocument } from '../../server/warehouse/lease-documents';

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

describe('hasDraftMarker', () => {
  it('flags a draft, and says nothing about a typed signature block', () => {
    expect(hasDraftMarker('DRAFT - FOR DISCUSSION ONLY')).toBe(true);
    expect(hasDraftMarker('IN WITNESS WHEREOF  By: ______________  Date: __________')).toBe(false);
  });
});

describe('registerDocument', () => {
  it('stores the document and returns a stable id for the same hash', () => {
    const db = makeDb();
    const input = {
      sha256: 'abc123', path: 'C:/leases/Lease.pdf', docType: 'lease' as const,
      leaseCanonicalId: 'lease-1', chainSeq: 0, executed: 'yes' as const, pageCount: 3,
    };
    const id1 = registerDocument(db, input);
    const id2 = registerDocument(db, input);
    expect(id1).toBe(id2);
    expect((db.prepare('SELECT COUNT(*) AS n FROM documents').get() as { n: number }).n).toBe(1);
  });

  it('applies a corrected executed flag and chain position on re-scan', () => {
    const db = makeDb();
    const input = {
      sha256: 'abc123', path: 'C:/leases/Amendment.pdf', docType: 'amendment' as const,
      leaseCanonicalId: 'lease-1', chainSeq: 1, executed: 'yes' as const, pageCount: 3,
    };
    registerDocument(db, input);
    registerDocument(db, { ...input, executed: 'no', chainSeq: 2 });
    expect(db.prepare('SELECT executed, chain_seq FROM documents').get()).toEqual({ executed: 'no', chain_seq: 2 });
    expect(() => registerDocument(db, { ...input, leaseCanonicalId: 'lease-2' })).toThrow(/already registered/);
  });

  it('marks a guaranty as PII-bearing automatically', () => {
    const db = makeDb();
    registerDocument(db, {
      sha256: 'def456', path: 'C:/leases/Guaranty.pdf', docType: 'guaranty',
      leaseCanonicalId: 'lease-1', chainSeq: 2, executed: 'yes', pageCount: 2,
    });
    expect((db.prepare('SELECT contains_pii AS p FROM documents WHERE sha256=?').get('def456') as { p: number }).p).toBe(1);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run tests/unit/lease-documents.test.ts`
Expected: FAIL — cannot resolve the module.

- [ ] **Step 3: Implement**

Create `server/warehouse/lease-documents.ts`:

```ts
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

export function registerDocument(db: WarehouseDb, input: RegisterInput): string {
  const existing = db.prepare('SELECT document_id, lease_canonical_id FROM documents WHERE sha256 = ?').get(input.sha256) as
    { document_id: string; lease_canonical_id: string | null } | undefined;
  if (existing) {
    if (existing.lease_canonical_id !== input.leaseCanonicalId) {
      throw new Error(`${basename(input.path)} is already registered to ${existing.lease_canonical_id}`);
    }
    // A corrected manifest must win: a stale executed flag or chain position picks the wrong operative term.
    db.prepare('UPDATE documents SET path = ?, doc_type = ?, chain_seq = ?, executed = ?, contains_pii = MAX(contains_pii, ?) WHERE document_id = ?')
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
```

- [ ] **Step 4: Run to verify it passes**

Run: `npx vitest run tests/unit/lease-documents.test.ts`
Expected: PASS, 4 tests.

- [ ] **Step 5: Commit**

```bash
git add server/warehouse/lease-documents.ts tests/unit/lease-documents.test.ts
git commit -m "feat(leases): document registry"
```

---

### Task 3: The twelve critical fields

**Files:**
- Create: `server/warehouse/lease-fact-fields.ts`, `tests/unit/lease-fact-fields.test.ts`

**Interfaces:**
- Produces: `LEASE_FIELDS: readonly LeaseFieldSpec[]` · `FIELD_IDS: readonly string[]` · `validateFieldValue(fieldId, value): { ok: true; value } | { ok: false; error }`.

- [ ] **Step 1: Write the failing test**

Create `tests/unit/lease-fact-fields.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { LEASE_FIELDS, FIELD_IDS, validateFieldValue } from '../../server/warehouse/lease-fact-fields';

describe('LEASE_FIELDS', () => {
  it('covers exactly the twelve P1 fields', () => {
    expect(FIELD_IDS).toEqual([
      'commencement_date', 'expiration_date', 'rent_schedule', 'escalations',
      'renewal_options', 'renewal_notice_days', 'termination_rights', 'rofr_rofo',
      'security_deposit', 'guaranty', 'insurance_requirements', 'maintenance_split',
    ]);
  });

  it('marks the economically consequential fields, which drive mandatory human verification', () => {
    const economic = LEASE_FIELDS.filter((f) => f.economic).map((f) => f.id);
    expect(economic).toContain('expiration_date');
    expect(economic).toContain('renewal_notice_days');
    expect(economic).toContain('escalations');
    expect(economic).not.toContain('insurance_requirements');
  });

  it('gives every field a prompt line for the extractor', () => {
    for (const f of LEASE_FIELDS) expect(f.prompt.length).toBeGreaterThan(20);
  });
});

describe('validateFieldValue', () => {
  it('accepts an ISO date for a date field', () => {
    expect(validateFieldValue('expiration_date', '2029-01-31')).toEqual({ ok: true, value: '2029-01-31' });
  });

  it('rejects a US-format date, which is the classic silent corruption', () => {
    const r = validateFieldValue('expiration_date', '01/31/2029');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/YYYY-MM-DD/);
  });

  it('accepts a positive integer for a notice period', () => {
    expect(validateFieldValue('renewal_notice_days', 180)).toEqual({ ok: true, value: 180 });
  });

  it('rejects a negative notice period', () => {
    expect(validateFieldValue('renewal_notice_days', -30).ok).toBe(false);
  });

  it('accepts a rent schedule of dated steps', () => {
    const value = [{ from: '2024-02-01', to: '2025-01-31', annualRent: 96000 }];
    expect(validateFieldValue('rent_schedule', value)).toEqual({ ok: true, value });
  });

  it('rejects a rent schedule step missing its end date', () => {
    expect(validateFieldValue('rent_schedule', [{ from: '2024-02-01', annualRent: 96000 }]).ok).toBe(false);
  });

  it('rejects an unknown field id', () => {
    const r = validateFieldValue('favourite_colour', 'blue');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/unknown field/);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run tests/unit/lease-fact-fields.test.ts`
Expected: FAIL — cannot resolve the module.

- [ ] **Step 3: Implement**

Create `server/warehouse/lease-fact-fields.ts`:

```ts
// server/warehouse/lease-fact-fields.ts — the P1 field set, its validation, and the prompt text
// each field contributes. One definition feeds the extractor, the validator and the UI, so a
// field cannot be extracted in a shape the database will not accept.
import { z } from 'zod';

export type FieldKind = 'date' | 'money' | 'text' | 'duration_days' | 'schedule' | 'enum';

export interface LeaseFieldSpec {
  id: string;
  label: string;
  kind: FieldKind;
  /** Economic fields require human verification before their alerts count as verified. */
  economic: boolean;
  prompt: string;
}

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'dates must be ISO format YYYY-MM-DD');
const rentSchedule = z.array(z.object({
  from: isoDate, to: isoDate, annualRent: z.number().nonnegative(),
})).min(1);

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
  { id: 'renewal_notice_days', label: 'Renewal notice (days)', kind: 'duration_days', economic: true,
    prompt: 'Days of advance written notice required to exercise a renewal option, as an integer. If the notice period is in months, use 31 days per month: 30 would put the deadline too late.' },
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
  renewal_notice_days: z.number().int().positive(),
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
```

- [ ] **Step 4: Run to verify it passes**

Run: `npx vitest run tests/unit/lease-fact-fields.test.ts`
Expected: PASS, 10 tests.

- [ ] **Step 5: Commit**

```bash
git add server/warehouse/lease-fact-fields.ts tests/unit/lease-fact-fields.test.ts
git commit -m "feat(leases): twelve critical fields with validation"
```

---

### Task 4: The guarded model call and both extraction passes

**Files:**
- Create: `server/warehouse/lease-ai-call.ts`, `server/warehouse/lease-extract-structured.ts`, `server/warehouse/lease-extract-quotes.ts`, `tests/unit/lease-extract-structured.test.ts`
- Modify: `server/ai/models.ts`

**Interfaces:**
- Consumes: `LEASE_FIELDS`, `validateFieldValue` (Task 3), `egressRosterMatch` (`server/briefing/roster-match.ts`).
- Produces: `callStructured(req, opts): Promise<AiResult>` · `extractFields(input): Promise<ExtractOutput>` (`values` plus `invalid`, the fields whose value had the wrong shape) · `extractQuotes(input): Promise<QuoteOutput>` · `EXTRACTOR_VERSION` · `leaseExtractModel()`, `leaseQuoteModel()`.

> Raise `EXTRACTOR_VERSION` whenever a prompt, schema or default model changes.

- [ ] **Step 1: Write the failing test**

Create `tests/unit/lease-extract-structured.test.ts`:

```ts
// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { callStructured } from '../../server/warehouse/lease-ai-call';
import { extractFields, EXTRACTOR_VERSION } from '../../server/warehouse/lease-extract-structured';
import { extractQuotes } from '../../server/warehouse/lease-extract-quotes';

let sent: Record<string, unknown> = {};
function fakeFetch(answer: unknown, stop_reason = 'end_turn'): typeof fetch {
  return (async (_url: string, init: RequestInit) => {
    sent = JSON.parse(String(init.body)) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        stop_reason,
        content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify(answer) }],
        usage: { input_tokens: 1200, output_tokens: 300 },
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;
}
const base = {
  pages: ['LEASE AGREEMENT', 'Term expires January 31, 2029.'],
  apiKey: 'test-key',
  confidentialScan: () => null,
};

describe('extractFields', () => {
  it('returns validated values, treating null as not in this document', async () => {
    const answer = { expiration_date: '2029-01-31', renewal_notice_days: 180, rofr_rofo: null };
    expect(await extractFields({ ...base, fetchImpl: fakeFetch(answer) })).toEqual({
      ok: true,
      values: { expiration_date: '2029-01-31', renewal_notice_days: 180 },
      invalid: [],
      usage: { tokensIn: 1200, tokensOut: 300 },
    });
  });

  it('reports a value with the wrong shape instead of repairing or hiding it', async () => {
    const out = await extractFields({ ...base, fetchImpl: fakeFetch({ expiration_date: '01/31/2029' }) });
    expect(out).toMatchObject({ ok: true, values: {}, invalid: ['expiration_date'] });
  });

  it('sends nothing the 5.5 models reject', async () => {
    await extractFields({ ...base, fetchImpl: fakeFetch({}) });
    expect(Object.keys(sent).sort()).toEqual(['max_tokens', 'messages', 'model', 'output_config', 'system']);
  });

  it('pins an extractor version so a regression is attributable', () => {
    expect(EXTRACTOR_VERSION).toMatch(/^lease-extract-v\d+$/);
  });
});

describe('extractQuotes', () => {
  it('keeps only non-empty quotes', async () => {
    const answer = { expiration_date: 'expires January 31, 2029', escalations: ' ', guaranty: null };
    const out = await extractQuotes({ ...base, fetchImpl: fakeFetch(answer) });
    expect(out.ok && out.quotes).toEqual({ expiration_date: 'expires January 31, 2029' });
  });
});

describe('callStructured', () => {
  const req = { model: 'm', system: 's', schema: {}, content: [{ type: 'text' as const, text: 'lease text' }] };
  const never = (async () => {
    throw new Error('must not be called');
  }) as unknown as typeof fetch;

  it('needs an API key', async () => {
    const out = await callStructured(req, { ...base, apiKey: '', fetchImpl: never });
    expect(out).toEqual({ ok: false, error: 'lease extraction requires ANTHROPIC_API_KEY' });
  });

  it('blocks before any network call on a roster hit or an unreadable roster', async () => {
    const hit = await callStructured(req, { ...base, fetchImpl: never, confidentialScan: () => ({ dealLabel: 'x' }) });
    const broken = await callStructured(req, {
      ...base,
      fetchImpl: never,
      confidentialScan: () => {
        throw new Error('no roster');
      },
    });
    expect([hit, broken]).toEqual([
      { ok: false, error: 'blocked: the text names a confidential deal' },
      { ok: false, error: 'blocked: the confidential roster could not be checked' },
    ]);
  });

  it.each(['refusal', 'max_tokens'])('treats a %s stop as an error, not a partial answer', async (stop) => {
    const out = await callStructured(req, { ...base, fetchImpl: fakeFetch({}, stop) });
    expect(out).toEqual({ ok: false, error: `lease extraction stopped early: ${stop}` });
  });

  it('surfaces an API error instead of throwing', async () => {
    const failing = (async () => new Response('rate limited', { status: 429 })) as unknown as typeof fetch;
    const out = await callStructured(req, { ...base, fetchImpl: failing });
    expect(out).toEqual({ ok: false, error: 'lease extraction API error 429' });
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run tests/unit/lease-extract-structured.test.ts`
Expected: FAIL — cannot resolve the module.

- [ ] **Step 3: Add the model defaults**

In `server/ai/models.ts`, after `omExtractModel()`:

```ts
/** Lease extraction (Track 3). Two different models on purpose: pass A reads values, pass B finds the evidence. */
export const LEASE_EXTRACT_DEFAULT = 'claude-sonnet-5-5';
export function leaseExtractModel(): string {
  return process.env.LEASE_EXTRACT_MODEL || LEASE_EXTRACT_DEFAULT;
}

/** LEASE_QUOTE_MODEL overrides the quote pass and the page-image review. */
export function leaseQuoteModel(): string {
  return process.env.LEASE_QUOTE_MODEL || ASSISTANT_MODEL;
}
```

- [ ] **Step 4: Implement the call**

Create `server/warehouse/lease-ai-call.ts`:

```ts
// server/warehouse/lease-ai-call.ts
//
// The one place lease content leaves this machine. Text is checked against the confidential roster
// first (fail closed), the answer is constrained by a JSON schema, and a refused or cut-off answer
// is an error, never a partial result.
import { egressRosterMatch } from '../briefing/roster-match';

export type AiContent =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: 'image/png'; data: string } };

export interface AiCallOptions {
  apiKey?: string;
  fetchImpl?: typeof fetch;
  model?: string;
  /** Throws when the roster is unavailable; that blocks the call. Injectable for tests. */
  confidentialScan?: (text: string) => unknown;
}

export interface Usage { tokensIn: number; tokensOut: number }
export type AiResult = { ok: true; data: unknown; usage: Usage } | { ok: false; error: string };

export async function callStructured(
  req: { model: string; system: string; content: AiContent[]; schema: object },
  opts: AiCallOptions,
): Promise<AiResult> {
  const apiKey = opts.apiKey ?? process.env.ANTHROPIC_API_KEY ?? '';
  if (!apiKey) return { ok: false, error: 'lease extraction requires ANTHROPIC_API_KEY' };

  const text = req.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
  try {
    if ((opts.confidentialScan ?? egressRosterMatch)(text)) {
      return { ok: false, error: 'blocked: the text names a confidential deal' };
    }
  } catch {
    return { ok: false, error: 'blocked: the confidential roster could not be checked' };
  }

  try {
    const res = await (opts.fetchImpl ?? fetch)('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: AbortSignal.timeout(300_000),
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      // No forced tool_choice, temperature or disabled thinking: the 5.5 models reject all three with a 400.
      body: JSON.stringify({
        model: opts.model ?? req.model,
        max_tokens: 16_000,
        system: req.system,
        messages: [{ role: 'user', content: req.content }],
        output_config: { effort: 'high', format: { type: 'json_schema', schema: req.schema } },
      }),
    });
    if (!res.ok) return { ok: false, error: `lease extraction API error ${res.status}` };
    const body = (await res.json()) as {
      stop_reason?: string;
      content?: Array<{ type: string; text?: string }>;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    if (body.stop_reason !== 'end_turn') {
      return { ok: false, error: `lease extraction stopped early: ${body.stop_reason ?? 'unknown'}` };
    }
    const answer = body.content?.find((c) => c.type === 'text')?.text;
    if (!answer) return { ok: false, error: 'lease extraction returned no answer' };
    return {
      ok: true,
      data: JSON.parse(answer) as unknown,
      usage: { tokensIn: body.usage?.input_tokens ?? 0, tokensOut: body.usage?.output_tokens ?? 0 },
    };
  } catch (err) {
    return { ok: false, error: `lease extraction request failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}
```

- [ ] **Step 5: Implement Pass A**

Create `server/warehouse/lease-extract-structured.ts`:

```ts
// server/warehouse/lease-extract-structured.ts
//
// Pass A: what the document says. Pass B (lease-extract-quotes) independently supplies the evidence;
// this pass never reports a page.
import { leaseExtractModel } from '../ai/models';
import { callStructured, type AiCallOptions, type Usage } from './lease-ai-call';
import { LEASE_FIELDS, validateFieldValue, type FieldKind } from './lease-fact-fields';

export const EXTRACTOR_VERSION = 'lease-extract-v1';

export type ExtractInput = AiCallOptions & { pages: string[] };
export type ExtractOutput =
  | { ok: true; values: Record<string, unknown>; invalid: string[]; usage: Usage }
  | { ok: false; error: string };

const SYSTEM = [
  'You are abstracting one document from a commercial industrial lease file for the landlord.',
  'Use ONLY the text supplied. Never infer a term that is not written.',
  'Report a field only when this document sets or changes it. If it only recites a term from an earlier document, return null.',
  'If a field is not present, return null for it. Do not guess.',
  'Do not extract personal financial details of any guarantor.',
].join(' ');

const JSON_TYPE: Record<FieldKind, object> = {
  date: { type: 'string' }, text: { type: 'string' }, enum: { type: 'string' },
  money: { type: 'number' }, duration_days: { type: 'integer' },
  schedule: {
    type: 'array',
    items: {
      type: 'object',
      properties: { from: { type: 'string' }, to: { type: 'string' }, annualRent: { type: 'number' } },
      required: ['from', 'to', 'annualRent'],
      additionalProperties: false,
    },
  },
};

/** Every field is required and nullable: see buildOmExtractSchema for why optional keys fail. */
function schema(): object {
  return {
    type: 'object',
    properties: Object.fromEntries(LEASE_FIELDS.map((f) => [f.id, {
      anyOf: [JSON_TYPE[f.kind], { type: 'null' }],
      description: f.kind === 'date' ? `${f.prompt} Format YYYY-MM-DD.` : f.prompt,
    }])),
    required: LEASE_FIELDS.map((f) => f.id),
    additionalProperties: false,
  };
}

export async function extractFields(input: ExtractInput): Promise<ExtractOutput> {
  const numbered = input.pages.map((p, i) => `--- PAGE ${i + 1} ---\n${p}`).join('\n\n');
  const res = await callStructured({
    model: leaseExtractModel(), system: SYSTEM, schema: schema(),
    content: [{ type: 'text', text: `Document text:\n\n${numbered}` }],
  }, input);
  if (!res.ok) return res;

  const values: Record<string, unknown> = {};
  const invalid: string[] = [];
  for (const [fieldId, raw] of Object.entries(res.data as Record<string, unknown>)) {
    if (raw === null || raw === undefined) continue; // explicit "not in this document"
    const check = validateFieldValue(fieldId, raw);
    // Not coerced and not hidden: a bad shape is reported, so the field still reaches the human queue.
    if (check.ok) values[fieldId] = check.value;
    else invalid.push(fieldId);
  }
  return { ok: true, values, invalid, usage: res.usage };
}
```

- [ ] **Step 6: Implement Pass B**

Create `server/warehouse/lease-extract-quotes.ts`:

```ts
// server/warehouse/lease-extract-quotes.ts
//
// Pass B: the evidence. Deliberately a SEPARATE call from Pass A, on a different model, with no
// sight of Pass A's values. A single call asked for both would just rationalize its own answer.
import { leaseQuoteModel } from '../ai/models';
import { callStructured, type AiCallOptions, type Usage } from './lease-ai-call';
import { LEASE_FIELDS } from './lease-fact-fields';

export type QuoteOutput =
  | { ok: true; quotes: Record<string, string>; usage: Usage }
  | { ok: false; error: string };

const SYSTEM = [
  'You locate evidence in one document from a commercial lease file.',
  'For each field this document sets or changes, return the SHORTEST VERBATIM span that establishes it.',
  'Copy the text EXACTLY as written, including punctuation. Never paraphrase, never summarize, never join text from two places.',
  'If the document does not address a field, or only recites it from an earlier document, return null.',
].join(' ');

export async function extractQuotes(input: AiCallOptions & { pages: string[] }): Promise<QuoteOutput> {
  const numbered = input.pages.map((p, i) => `--- PAGE ${i + 1} ---\n${p}`).join('\n\n');
  const res = await callStructured({
    model: leaseQuoteModel(),
    system: SYSTEM,
    schema: {
      type: 'object',
      properties: Object.fromEntries(LEASE_FIELDS.map((f) => [f.id, {
        anyOf: [{ type: 'string' }, { type: 'null' }], description: `Verbatim span establishing: ${f.prompt}`,
      }])),
      required: LEASE_FIELDS.map((f) => f.id),
      additionalProperties: false,
    },
    content: [{ type: 'text', text: `Document text:\n\n${numbered}` }],
  }, input);
  if (!res.ok) return res;

  const quotes: Record<string, string> = {};
  for (const [fieldId, raw] of Object.entries(res.data as Record<string, unknown>)) {
    if (typeof raw === 'string' && raw.trim().length > 0) quotes[fieldId] = raw;
  }
  return { ok: true, quotes, usage: res.usage };
}
```

- [ ] **Step 7: Run to verify it passes**

Run: `npx vitest run tests/unit/lease-extract-structured.test.ts tests/unit/ai-models.test.ts`
Expected: PASS; 10 tests in the first file.

- [ ] **Step 8: Commit**

```bash
git add server/ai/models.ts server/warehouse/lease-ai-call.ts server/warehouse/lease-extract-structured.ts server/warehouse/lease-extract-quotes.ts tests/unit/lease-extract-structured.test.ts
git commit -m "feat(leases): guarded model call and the two extraction passes"
```

---

### Task 5: Deterministic page resolution

**Files:**
- Create: `server/warehouse/lease-quote-verify.ts`, `tests/unit/lease-quote-verify.test.ts`

**Interfaces:**
- Consumes: `normalizeForMatch` (Task 1).
- Produces: `resolveQuotePage(quote, pages): { page: number; quoteOnPage: boolean }` — page is 1-indexed, `0` with `quoteOnPage: false` when the quote appears nowhere.

- [ ] **Step 1: Write the failing test**

Create `tests/unit/lease-quote-verify.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { resolveQuotePage } from '../../server/warehouse/lease-quote-verify';

const PAGES = [
  'LEASE AGREEMENT between LANDLORD LLC and EXAMPLE TENANT INC.',
  'Section 4. Term. The Term commences February 1, 2024 and expires January 31, 2029.',
  'Section 9. Renewal Option. Tenant shall deliver written notice not later than one hundred eighty (180) days prior to expiration.',
];

describe('resolveQuotePage', () => {
  it('finds the page a verbatim quote came from', () => {
    expect(resolveQuotePage('expires January 31, 2029', PAGES)).toEqual({ page: 2, quoteOnPage: true });
  });

  it('matches across cosmetic differences in whitespace and case', () => {
    expect(resolveQuotePage('NOT LATER  THAN\nONE HUNDRED EIGHTY', PAGES)).toEqual({ page: 3, quoteOnPage: true });
  });

  it('matches across smart quotes and dashes', () => {
    const pages = ['The “Commencement Date” — as defined herein'];
    expect(resolveQuotePage('The "Commencement Date" - as defined herein', pages)).toEqual({ page: 1, quoteOnPage: true });
  });

  it('matches a quote hyphenated across a line break in the source', () => {
    const pages = ['the commence-\nment date is fixed'];
    expect(resolveQuotePage('the commencement date is fixed', pages)).toEqual({ page: 1, quoteOnPage: true });
  });

  it('reports not-found for a quote that appears nowhere — the hallucination signal', () => {
    expect(resolveQuotePage('Tenant shall pay a termination fee of $50,000', PAGES))
      .toEqual({ page: 0, quoteOnPage: false });
  });

  it('returns the first page when a quote appears on several', () => {
    const pages = ['common boilerplate clause', 'common boilerplate clause'];
    expect(resolveQuotePage('common boilerplate clause', pages)).toEqual({ page: 1, quoteOnPage: true });
  });

  it('rejects an empty or whitespace-only quote', () => {
    expect(resolveQuotePage('   ', PAGES)).toEqual({ page: 0, quoteOnPage: false });
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run tests/unit/lease-quote-verify.test.ts`
Expected: FAIL — cannot resolve the module.

- [ ] **Step 3: Implement**

Create `server/warehouse/lease-quote-verify.ts`:

```ts
// server/warehouse/lease-quote-verify.ts
//
// The falsification step. A model-reported page number is an assertion; a quote located in our
// own page text is a fact. Every lease_facts row carries the result, and a quote that matches no
// page (quote_on_page = 0) sends the fact straight to the human queue as disputed.
import { normalizeForMatch } from './lease-page-text';

export interface QuoteLocation { page: number; quoteOnPage: boolean }

export function resolveQuotePage(quote: string, pages: string[]): QuoteLocation {
  const needle = normalizeForMatch(quote);
  if (needle.length === 0) return { page: 0, quoteOnPage: false };
  const i = pages.findIndex((p) => normalizeForMatch(p).includes(needle));
  return i >= 0 ? { page: i + 1, quoteOnPage: true } : { page: 0, quoteOnPage: false };
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `npx vitest run tests/unit/lease-quote-verify.test.ts`
Expected: PASS, 7 tests.

- [ ] **Step 5: Commit**

```bash
git add server/warehouse/lease-quote-verify.ts tests/unit/lease-quote-verify.test.ts
git commit -m "feat(leases): resolve the page of a quote in our own text"
```

---

### Task 6: Page review — scans, handwriting, signatures

**Files:**
- Create: `server/warehouse/lease-page-review.ts`, `tests/unit/lease-page-review.test.ts`

**Interfaces:**
- Consumes: `callStructured` (Task 4), `isTextless` (Task 1).
- Produces: `reviewPages(input): Promise<ReviewOutput>` · `mergeReview(textPages, reviews): ReviewedPages` where `ReviewedPages = { pages: string[]; needsHuman: number[]; signatures: 'signed' | 'incomplete' | 'none' }`.

> Every page is reviewed, not only the textless ones: a scan with a hidden OCR layer looks like typed text and still carries ink. A page the model skips fails the document.

- [ ] **Step 1: Write the failing test**

Create `tests/unit/lease-page-review.test.ts`:

```ts
// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { mergeReview, reviewPages, type PageReview } from '../../server/warehouse/lease-page-review';

const TYPED = 'Section 4. Term. The Term commences February 1, 2024 and expires January 31, 2029.';
const review = (page: number, over: Partial<PageReview> = {}): PageReview => ({
  page,
  transcription: null,
  legible: true,
  marks: [],
  signature: 'none',
  ...over,
});
const struckDate = {
  kind: 'handwritten_change' as const,
  typedText: 'January 31, 2029',
  handwrittenText: '2027',
  initials: 2,
};

function run(pages: string[], answers: PageReview[][]) {
  let call = 0;
  const fetchImpl = (async () =>
    new Response(
      JSON.stringify({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: JSON.stringify({ pages: answers[call++] }) }],
        usage: { input_tokens: 10, output_tokens: 1 },
      }),
      { status: 200 },
    )) as unknown as typeof fetch;
  return reviewPages({
    pages,
    apiKey: 'k',
    fetchImpl,
    confidentialScan: () => null,
    render: async (numbers) => new Map(numbers.map((n) => [n, 'cG5n'])),
  });
}

describe('reviewPages', () => {
  it('looks at every page, typed ones included, five at a time', async () => {
    const out = await run(Array<string>(7).fill(TYPED), [
      [1, 2, 3, 4, 5].map((n) => review(n)),
      [6, 7].map((n) => review(n)),
    ]);
    expect(out.ok && out.reviews.map((r) => r.page)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(out.ok && out.usage).toEqual({ tokensIn: 20, tokensOut: 2 });
  });

  it('fails when the model skips a page', async () => {
    const out = await run([TYPED, TYPED], [[review(1)]]);
    expect(out).toEqual({ ok: false, error: 'page review did not cover pages 1, 2' });
  });

  it('fails when a scanned page comes back without a transcription', async () => {
    const out = await run([''], [[review(1)]]);
    expect(out).toEqual({ ok: false, error: 'page review left a scanned page untranscribed (pages 1)' });
  });
});

describe('mergeReview', () => {
  it('uses the transcription for a scanned page and sends it to a human', () => {
    const out = mergeReview([TYPED, ''], [review(1), review(2, { transcription: 'Rent is $1.' })]);
    expect(out).toEqual({ pages: [TYPED, 'Rent is $1.'], needsHuman: [2], signatures: 'none' });
  });

  it('sends a typed page with a handwritten change to a human', () => {
    const out = mergeReview([TYPED], [review(1, { marks: [struckDate] })]);
    expect(out.needsHuman).toEqual([1]);
    expect(out.pages[0]).toContain('"January 31, 2029" changed by hand to "2027"'); // so extraction sees it too
  });

  it('sends an illegible or unreviewed page to a human', () => {
    expect(mergeReview([TYPED, TYPED], [review(1, { legible: false })]).needsHuman).toEqual([1, 2]);
  });

  it('reads signatures across pages', () => {
    const signed = review(1, { signature: 'signed' });
    expect(mergeReview([TYPED], [signed]).signatures).toBe('signed');
    expect(mergeReview([TYPED, TYPED], [signed, review(2, { signature: 'blank' })]).signatures).toBe('incomplete');
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run tests/unit/lease-page-review.test.ts`
Expected: FAIL — cannot resolve the module.

- [ ] **Step 3: Implement**

Create `server/warehouse/lease-page-review.ts`:

```ts
// server/warehouse/lease-page-review.ts
//
// On a scanned lease the text is evidence of the form, not of the bargain: struck dates, handwritten
// rents and signatures exist only in the page image. EVERY page of EVERY PDF is looked at, not only
// the textless ones, because a scan with a hidden OCR layer looks like typed text and still carries ink.
import { z } from 'zod';
import { leaseQuoteModel } from '../ai/models';
import { callStructured, type AiCallOptions, type AiContent, type Usage } from './lease-ai-call';
import { isTextless } from './lease-page-text';

const Mark = z.object({
  kind: z.enum(['strikethrough', 'handwritten_change', 'filled_blank', 'other']),
  typedText: z.string(),
  handwrittenText: z.string(),
  initials: z.number().int(),
});
const PageReview = z.object({
  page: z.number().int(),
  transcription: z.string().nullable(),
  legible: z.boolean(),
  marks: z.array(Mark),
  signature: z.enum(['none', 'signed', 'blank', 'partial']),
});
export type PageReview = z.infer<typeof PageReview>;

const PAGE_PROPS = {
  page: { type: 'integer' },
  transcription: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  legible: { type: 'boolean' },
  marks: {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['strikethrough', 'handwritten_change', 'filled_blank', 'other'] },
        typedText: { type: 'string' }, handwrittenText: { type: 'string' }, initials: { type: 'integer' },
      },
      required: ['kind', 'typedText', 'handwrittenText', 'initials'],
      additionalProperties: false,
    },
  },
  signature: { type: 'string', enum: ['none', 'signed', 'blank', 'partial'] },
};
const SCHEMA = {
  type: 'object',
  properties: {
    pages: {
      type: 'array',
      items: { type: 'object', properties: PAGE_PROPS, required: Object.keys(PAGE_PROPS), additionalProperties: false },
    },
  },
  required: ['pages'],
  additionalProperties: false,
};

const SYSTEM = [
  'You inspect page images from a commercial lease file. Return one entry for every page shown.',
  'marks: every handwritten or hand-drawn change: struck text, text written over or beside typed text, blanks filled by hand. Give the typed text it affects, the handwritten text, and how many sets of initials are beside it. Signatures are not marks.',
  'signature: signed when every signature line on the page is signed in ink or electronically, partial when only some are, blank when none are, none when the page has no signature line.',
  'transcription: only for pages listed as needing one, the full text exactly as printed, with struck text left out and handwritten replacements in place. Otherwise null.',
  'legible: false if any word that could be a date, amount or term cannot be read with certainty.',
  'Never transcribe a social security number, date of birth, bank account number or personal financial figure; write [REDACTED].',
].join(' ');

const PAGES_PER_CALL = 5;

export type ReviewOutput =
  | { ok: true; reviews: PageReview[]; usage: Usage }
  | { ok: false; error: string };

export async function reviewPages(
  input: AiCallOptions & { pages: string[]; render: (pageNumbers: number[]) => Promise<Map<number, string>> },
): Promise<ReviewOutput> {
  const reviews: PageReview[] = [];
  const usage: Usage = { tokensIn: 0, tokensOut: 0 };
  for (let start = 1; start <= input.pages.length; start += PAGES_PER_CALL) {
    const numbers = input.pages.map((_, i) => i + 1).slice(start - 1, start - 1 + PAGES_PER_CALL);
    const images = await input.render(numbers);
    const content: AiContent[] = [];
    for (const n of numbers) {
      const data = images.get(n);
      if (!data) return { ok: false, error: `page ${n} could not be rendered` };
      content.push({ type: 'text', text: `PAGE ${n}` }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data } });
    }
    const need = numbers.filter((n) => isTextless(input.pages[n - 1] ?? ''));
    content.push({ type: 'text', text: `Pages needing a transcription: ${need.join(', ') || 'none'}` });

    const res = await callStructured({ model: leaseQuoteModel(), system: SYSTEM, schema: SCHEMA, content }, input);
    if (!res.ok) return res;
    const parsed = z.object({ pages: z.array(PageReview) }).safeParse(res.data);
    if (!parsed.success) return { ok: false, error: 'page review returned an unexpected shape' };
    const got = parsed.data.pages;
    // A skipped page is an unreviewed page. Fail instead of treating it as clean.
    if (got.map((p) => p.page).sort((a, b) => a - b).join() !== numbers.join()) {
      return { ok: false, error: `page review did not cover pages ${numbers.join(', ')}` };
    }
    if (need.some((n) => got.find((p) => p.page === n)?.transcription === null)) {
      return { ok: false, error: `page review left a scanned page untranscribed (pages ${need.join(', ')})` };
    }
    reviews.push(...got);
    usage.tokensIn += res.usage.tokensIn;
    usage.tokensOut += res.usage.tokensOut;
  }
  return { ok: true, reviews, usage };
}

export interface ReviewedPages {
  pages: string[];
  /** 1-indexed pages whose facts a human must check: read from an image, hand-marked, or not fully legible. */
  needsHuman: number[];
  signatures: 'signed' | 'incomplete' | 'none';
}

export function mergeReview(textPages: string[], reviews: PageReview[]): ReviewedPages {
  const byPage = new Map(reviews.map((r) => [r.page, r]));
  const states = reviews.map((r) => r.signature);
  return {
    pages: textPages.map((t, i) => {
      const r = byPage.get(i + 1);
      if (isTextless(t)) return r?.transcription ?? '';
      // The text layer never holds ink, so the extraction passes would miss a struck date without this note.
      const notes = (r?.marks ?? []).map((m) => `[HAND-MARKED: "${m.typedText}" changed by hand to "${m.handwrittenText}"]`);
      return [t, ...notes].join('\n');
    }),
    needsHuman: textPages.flatMap((t, i) => {
      const r = byPage.get(i + 1);
      return !r || isTextless(t) || r.marks.length > 0 || !r.legible ? [i + 1] : [];
    }),
    signatures: states.some((s) => s === 'blank' || s === 'partial') ? 'incomplete' : states.includes('signed') ? 'signed' : 'none',
  };
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `npx vitest run tests/unit/lease-page-review.test.ts`
Expected: PASS, 7 tests.

- [ ] **Step 5: Commit**

```bash
git add server/warehouse/lease-page-review.ts tests/unit/lease-page-review.test.ts
git commit -m "feat(leases): review every page image for ink and signatures"
```

---

### Task 7: Persist facts — status rules and the dispute path

**Files:**
- Create: `server/warehouse/lease-facts-persist.ts`, `tests/unit/lease-facts-persist.test.ts`

**Interfaces:**
- Consumes: `resolveQuotePage` (Task 5), `appendAudit`, the `documents` and `lease_facts` tables.
- Produces: `persistFacts(db, input: PersistInput): PersistResult` · `verifyFact(db, factId, actor): void` · `correctFact(db, factId, newValue, actor): string` · `rejectFact(db, factId, actor): void`.

**Status rules (the whole point of the task):**
- value present, and its quote is on a typed page with no hand marks → `extracted`, `quote_on_page = 1`
- value or quote missing, wrong shape, quote found nowhere, or quote on a scanned, hand-marked or illegible page → `disputed`, and `quote_on_page = 0` unless the quote is on a clean typed page
- a fact becomes `verified` only through `verifyFact` or `correctFact` (a person), and never with an empty value
- a re-run replaces unverified facts for the same document and field, and leaves verified ones alone

- [ ] **Step 1: Write the failing test**

Create `tests/unit/lease-facts-persist.test.ts`:

```ts
// @vitest-environment node
import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../../server/warehouse/migrate';
import { persistFacts, verifyFact, correctFact, rejectFact } from '../../server/warehouse/lease-facts-persist';
import { auditTrail } from '../../server/warehouse/audit';

const PAGES = ['LEASE AGREEMENT', 'The Term expires January 31, 2029.'];

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  db.prepare(`INSERT INTO documents (document_id, sha256, path, doc_type, landed_at)
              VALUES ('doc-1','h1','C:/x.pdf','lease','2026-09-17T00:00:00Z')`).run();
  return db;
}

const base = {
  leaseCanonicalId: 'lease-1', documentId: 'doc-1', pages: PAGES,
  needsHuman: [] as number[], runId: 'run-1', extractorVersion: 'lease-extract-v1',
};

describe('persistFacts', () => {
  it('writes a verifiable fact as extracted with its resolved page', () => {
    const db = makeDb();
    const result = persistFacts(db, {
      ...base,
      values: { expiration_date: '2029-01-31' },
      quotes: { expiration_date: 'The Term expires January 31, 2029.' },
    });
    expect(result).toEqual({ written: 1, disputed: [] });
    const row = db.prepare('SELECT page, quote_on_page, status, confidence FROM lease_facts').get() as
      { page: number; quote_on_page: number; status: string; confidence: number };
    expect(row).toMatchObject({ page: 2, quote_on_page: 1, status: 'extracted' });
    expect(row.confidence).toBeGreaterThan(0.8);
  });

  it('disputes a fact whose quote appears on no page', () => {
    const db = makeDb();
    const result = persistFacts(db, {
      ...base,
      values: { expiration_date: '2031-12-31' },
      quotes: { expiration_date: 'The Term expires December 31, 2031.' },
    });
    expect(result.disputed).toEqual(['expiration_date']);
    const row = db.prepare('SELECT status, page, quote_on_page FROM lease_facts').get() as
      { status: string; page: number; quote_on_page: number };
    expect(row).toMatchObject({ status: 'disputed', page: 0, quote_on_page: 0 });
  });

  it('disputes a value that arrived with no quote at all', () => {
    const db = makeDb();
    const result = persistFacts(db, { ...base, values: { escalations: '3% annually' }, quotes: {} });
    expect(result.disputed).toEqual(['escalations']);
  });

  it('disputes a quote that arrived with no value', () => {
    const db = makeDb();
    const result = persistFacts(db, { ...base, values: {}, quotes: { escalations: 'increase by three percent' } });
    expect(result.disputed).toEqual(['escalations']);
  });
});

describe('scanned and hand-marked pages', () => {
  const fact = { values: { expiration_date: '2029-01-31' }, quotes: { expiration_date: 'The Term expires January 31, 2029.' } };

  it('sends a fact on such a page to a human even when value and quote agree', () => {
    const db = makeDb();
    expect(persistFacts(db, { ...base, ...fact, needsHuman: [2] }).disputed).toEqual(['expiration_date']);
    expect(db.prepare('SELECT status, page, quote_on_page FROM lease_facts').get())
      .toEqual({ status: 'disputed', page: 2, quote_on_page: 0 });
  });

  it('disputes a field whose value had the wrong shape instead of losing it', () => {
    const db = makeDb();
    expect(persistFacts(db, { ...base, values: {}, quotes: {}, invalid: ['expiration_date'] }).disputed).toEqual(['expiration_date']);
  });
});

describe('re-running extraction', () => {
  const fact = { values: { expiration_date: '2029-01-31' }, quotes: { expiration_date: 'The Term expires January 31, 2029.' } };
  const live = (db: Database.Database) => db.prepare("SELECT status FROM lease_facts WHERE status <> 'superseded'").all();

  it('replaces unverified facts and leaves one live row', () => {
    const db = makeDb();
    persistFacts(db, { ...base, ...fact });
    persistFacts(db, { ...base, ...fact });
    expect(live(db)).toEqual([{ status: 'extracted' }]);
  });

  it('never overrides a human', () => {
    const db = makeDb();
    persistFacts(db, { ...base, ...fact });
    verifyFact(db, (db.prepare('SELECT fact_id FROM lease_facts').get() as { fact_id: string }).fact_id, 'gabriel');
    expect(persistFacts(db, { ...base, ...fact }).written).toBe(0);
    expect(live(db)).toEqual([{ status: 'verified' }]);
  });
});

describe('verifyFact / correctFact / rejectFact', () => {
  it('marks a fact verified and records who did it', () => {
    const db = makeDb();
    persistFacts(db, { ...base, values: { expiration_date: '2029-01-31' }, quotes: { expiration_date: 'The Term expires January 31, 2029.' } });
    const factId = (db.prepare('SELECT fact_id FROM lease_facts').get() as { fact_id: string }).fact_id;

    verifyFact(db, factId, 'gabriel');

    const row = db.prepare('SELECT status, verified_by FROM lease_facts WHERE fact_id = ?').get(factId) as
      { status: string; verified_by: string };
    expect(row).toEqual({ status: 'verified', verified_by: 'gabriel' });
    expect(auditTrail(db, 'lease_facts', factId).map((e) => e.action)).toEqual(['verify']);
  });

  it('refuses to verify a fact with no value, and can reject it', () => {
    const db = makeDb();
    persistFacts(db, { ...base, values: {}, quotes: { escalations: 'increase by three percent' } });
    const id = (db.prepare('SELECT fact_id FROM lease_facts').get() as { fact_id: string }).fact_id;
    expect(() => verifyFact(db, id, 'gabriel')).toThrow(/no value/);
    rejectFact(db, id, 'gabriel');
    expect(auditTrail(db, 'lease_facts', id).map((e) => e.action)).toEqual(['reject']);
  });

  it('supersedes rather than overwrites when a human corrects a value', () => {
    const db = makeDb();
    persistFacts(db, { ...base, values: { expiration_date: '2029-01-31' }, quotes: { expiration_date: 'The Term expires January 31, 2029.' } });
    const original = (db.prepare('SELECT fact_id FROM lease_facts').get() as { fact_id: string }).fact_id;

    const replacement = correctFact(db, original, '2029-02-28', 'gabriel');

    const old = db.prepare('SELECT status, superseded_by FROM lease_facts WHERE fact_id = ?').get(original) as
      { status: string; superseded_by: string };
    expect(old).toEqual({ status: 'superseded', superseded_by: replacement });
    const fresh = db.prepare('SELECT value_json, status, verified_by FROM lease_facts WHERE fact_id = ?').get(replacement) as
      { value_json: string; status: string; verified_by: string };
    expect(fresh).toEqual({ value_json: '"2029-02-28"', status: 'verified', verified_by: 'gabriel' });
    expect(auditTrail(db, 'lease_facts', original).map((e) => e.action)).toEqual(['correct']);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run tests/unit/lease-facts-persist.test.ts`
Expected: FAIL — cannot resolve the module.

- [ ] **Step 3: Implement**

Create `server/warehouse/lease-facts-persist.ts`:

```ts
// server/warehouse/lease-facts-persist.ts
//
// Where the two passes meet. A fact is only "extracted" when a value and a page-verified quote
// agree on a page we could read as typed text with no hand marks; anything else is "disputed" and
// goes to a human. quote_on_page = 1 therefore means checked against real typed text, never against
// a model's own transcription of a scan. Corrections supersede rather than overwrite, so the original
// extraction stays auditable forever.
import { randomUUID } from 'node:crypto';
import type { WarehouseDb } from './db';
import { resolveQuotePage } from './lease-quote-verify';
import { appendAudit } from './audit';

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

export interface PersistResult { written: number; disputed: string[] }

const CONFIDENCE_VERIFIABLE = 0.9;
const CONFIDENCE_UNSUPPORTED = 0.3;

export function persistFacts(db: WarehouseDb, input: PersistInput): PersistResult {
  const fieldIds = new Set([...Object.keys(input.values), ...Object.keys(input.quotes), ...(input.invalid ?? [])]);
  const disputed: string[] = [];
  let written = 0;

  const insert = db.prepare(
    `INSERT INTO lease_facts (fact_id, lease_canonical_id, field, value_json, document_id, page, quote,
                              quote_on_page, confidence, extractor_version, run_id, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const prior = db.prepare(
    `SELECT fact_id, status FROM lease_facts
      WHERE document_id = ? AND field = ? AND status IN ('extracted','disputed','verified')`,
  );
  const supersede = db.prepare("UPDATE lease_facts SET status = 'superseded', superseded_by = ? WHERE fact_id = ?");

  const tx = db.transaction(() => {
    for (const field of fieldIds) {
      const earlier = prior.all(input.documentId, field) as Array<{ fact_id: string; status: string }>;
      if (earlier.some((e) => e.status === 'verified')) continue; // a re-run never overrides a human
      const hasValue = field in input.values;
      const quote = input.quotes[field] ?? '';
      const located = quote ? resolveQuotePage(quote, input.pages) : { page: 0, quoteOnPage: false };
      const machineChecked = located.quoteOnPage && !input.needsHuman.includes(located.page);
      const supported = hasValue && machineChecked;
      const factId = `fact-${randomUUID()}`;
      if (!supported) disputed.push(field);

      insert.run(
        factId, input.leaseCanonicalId, field,
        JSON.stringify(hasValue ? input.values[field] : null),
        input.documentId, located.page, quote, machineChecked ? 1 : 0,
        supported ? CONFIDENCE_VERIFIABLE : CONFIDENCE_UNSUPPORTED,
        input.extractorVersion, input.runId,
        supported ? 'extracted' : 'disputed',
      );
      for (const e of earlier) supersede.run(factId, e.fact_id);
      written += 1;
    }
  });
  tx();

  return { written, disputed };
}

export function verifyFact(db: WarehouseDb, factId: string, actor: string): void {
  const before = db.prepare('SELECT status, value_json FROM lease_facts WHERE fact_id = ?').get(factId) as
    { status: string; value_json: string } | undefined;
  if (!before) throw new Error(`no such fact: ${factId}`);
  if (before.value_json === 'null') throw new Error(`${factId} has no value: correct it or reject it`);

  db.prepare("UPDATE lease_facts SET status = 'verified', verified_by = ?, verified_at = ? WHERE fact_id = ?")
    .run(actor, new Date().toISOString(), factId);

  appendAudit(db, {
    at: new Date().toISOString(), actor, action: 'verify', entity: 'lease_facts', entityId: factId,
    before, after: { status: 'verified' },
  });
}

/** For a fact that should not exist, such as an amendment that only recites the original term. */
export function rejectFact(db: WarehouseDb, factId: string, actor: string): void {
  const before = db.prepare('SELECT status, value_json FROM lease_facts WHERE fact_id = ?').get(factId);
  if (!before) throw new Error(`no such fact: ${factId}`);
  db.transaction(() => {
    db.prepare("UPDATE lease_facts SET status = 'superseded' WHERE fact_id = ?").run(factId);
    appendAudit(db, { at: new Date().toISOString(), actor, action: 'reject', entity: 'lease_facts', entityId: factId, before, after: { status: 'superseded' } });
  })();
}

/** Returns the new fact_id. The original row is preserved and marked superseded. */
export function correctFact(db: WarehouseDb, factId: string, newValue: unknown, actor: string): string {
  const original = db.prepare(
    `SELECT lease_canonical_id, field, value_json, document_id, page, quote, quote_on_page, extractor_version, run_id
       FROM lease_facts WHERE fact_id = ?`,
  ).get(factId) as {
    lease_canonical_id: string; field: string; value_json: string; document_id: string;
    page: number; quote: string; quote_on_page: number; extractor_version: string; run_id: string;
  } | undefined;
  if (!original) throw new Error(`no such fact: ${factId}`);

  const replacementId = `fact-${randomUUID()}`;
  const now = new Date().toISOString();

  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO lease_facts (fact_id, lease_canonical_id, field, value_json, document_id, page, quote,
                                quote_on_page, confidence, extractor_version, run_id, status, verified_by, verified_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1.0, ?, ?, 'verified', ?, ?)`,
    ).run(replacementId, original.lease_canonical_id, original.field, JSON.stringify(newValue),
          original.document_id, original.page, original.quote, original.quote_on_page,
          original.extractor_version, original.run_id, actor, now);

    db.prepare("UPDATE lease_facts SET status = 'superseded', superseded_by = ? WHERE fact_id = ?")
      .run(replacementId, factId);

    appendAudit(db, {
      at: now, actor, action: 'correct', entity: 'lease_facts', entityId: factId,
      before: { value: JSON.parse(original.value_json) }, after: { value: newValue, factId: replacementId },
    });
  });
  tx();

  return replacementId;
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `npx vitest run tests/unit/lease-facts-persist.test.ts`
Expected: PASS, 11 tests.

- [ ] **Step 5: Commit**

```bash
git add server/warehouse/lease-facts-persist.ts tests/unit/lease-facts-persist.test.ts
git commit -m "feat(leases): persist facts with dispute, verify, correct and reject"
```

---

### Task 8: Obligation date engine

**Files:**
- Create: `server/warehouse/lease-obligation-dates.ts`, `tests/unit/lease-obligation-dates.test.ts`

**Interfaces:**
- Produces: `noticeDeadline(expiration, noticeDays): string` · `escalationDates(commencement, expiration): string[]` · `previousBusinessDay(iso): string` · `nextBusinessDay(iso): string` · `buildObligations(input: BuildInput): ObligationDraft[]`.

> Pure functions only — no database, no clock. Every date is an ISO `YYYY-MM-DD` string in UTC; never a local `Date` rendered to string, which silently shifts a day across time zones.

- [ ] **Step 1: Write the failing test**

Create `tests/unit/lease-obligation-dates.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import {
  noticeDeadline, escalationDates, previousBusinessDay, buildObligations,
} from '../../server/warehouse/lease-obligation-dates';

describe('noticeDeadline', () => {
  it('subtracts the notice period from expiration', () => {
    expect(noticeDeadline('2029-01-31', 180)).toBe('2028-08-04');
  });

  it('handles a leap day correctly', () => {
    expect(noticeDeadline('2028-03-01', 1)).toBe('2028-02-29');
  });

  it('crosses a year boundary', () => {
    expect(noticeDeadline('2027-01-15', 30)).toBe('2026-12-16');
  });

  it('rejects a non-positive notice period', () => {
    expect(() => noticeDeadline('2029-01-31', 0)).toThrow(/positive/);
  });

  it('rejects a malformed date rather than producing Invalid Date', () => {
    expect(() => noticeDeadline('01/31/2029', 180)).toThrow(/YYYY-MM-DD/);
  });
});

describe('previousBusinessDay', () => {
  it('moves a Saturday back to Friday', () => {
    expect(previousBusinessDay('2026-09-19')).toBe('2026-09-18');
  });

  it('moves a Sunday back to Friday', () => {
    expect(previousBusinessDay('2026-09-20')).toBe('2026-09-18');
  });

  it('leaves a weekday alone', () => {
    expect(previousBusinessDay('2026-09-17')).toBe('2026-09-17');
  });
});

describe('escalationDates', () => {
  it('returns each anniversary of commencement strictly inside the term', () => {
    expect(escalationDates('2024-02-01', '2029-01-31')).toEqual([
      '2025-02-01', '2026-02-01', '2027-02-01', '2028-02-01',
    ]);
  });

  it('clamps a Feb 29 commencement to Feb 28 in non-leap years', () => {
    expect(escalationDates('2024-02-29', '2027-02-28')).toEqual(['2025-02-28', '2026-02-28']);
  });

  it('returns nothing for a term under one year', () => {
    expect(escalationDates('2026-01-01', '2026-06-30')).toEqual([]);
  });
});

describe('buildObligations', () => {
  it('emits a renewal-notice obligation dated by the notice period, adjusted off a weekend', () => {
    const obligations = buildObligations({
      leaseCanonicalId: 'lease-1',
      facts: {
        expiration_date: { value: '2029-01-31', factId: 'f-exp' },
        renewal_notice_days: { value: 180, factId: 'f-notice' },
      },
    });
    const notice = obligations.find((o) => o.kind === 'renewal_notice');
    expect(notice).toEqual({
      kind: 'renewal_notice', responsibleParty: 'tenant', triggerDate: '2029-01-31',
      dueDate: '2028-08-04', recurrence: null, sourceFactIds: ['f-exp', 'f-notice'],
    });
  });

  it('emits an escalation obligation carrying its recurrence', () => {
    const obligations = buildObligations({
      leaseCanonicalId: 'lease-1',
      facts: {
        commencement_date: { value: '2024-02-01', factId: 'f-com' },
        expiration_date: { value: '2027-01-31', factId: 'f-exp' },
        escalations: { value: '3% on each anniversary', factId: 'f-esc' },
      },
    });
    const escalation = obligations.find((o) => o.kind === 'escalation');
    expect(escalation?.dueDate).toBe('2025-02-03'); // 2025-02-01 is a Saturday
    expect(escalation?.recurrence).toBe('annual');
    expect(escalation?.responsibleParty).toBe('landlord');
  });

  it('emits no escalation when the lease says there is none', () => {
    const obligations = buildObligations({
      leaseCanonicalId: 'lease-1',
      facts: {
        commencement_date: { value: '2024-02-01', factId: 'f-com' },
        expiration_date: { value: '2027-01-31', factId: 'f-exp' },
        escalations: { value: 'None', factId: 'f-esc' },
      },
    });
    expect(obligations).toEqual([]);
  });

  it('emits nothing when the required facts are absent, rather than guessing', () => {
    expect(buildObligations({ leaseCanonicalId: 'lease-1', facts: {} })).toEqual([]);
  });

  it('skips the renewal obligation when the notice period is missing', () => {
    const obligations = buildObligations({
      leaseCanonicalId: 'lease-1',
      facts: { expiration_date: { value: '2029-01-31', factId: 'f-exp' } },
    });
    expect(obligations.find((o) => o.kind === 'renewal_notice')).toBeUndefined();
  });
});
```

> An escalation due date moves **forward** to the next business day (the landlord acts on or after the anniversary), while a notice deadline moves **backward** (acting late is fatal). The tests pin both directions.

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run tests/unit/lease-obligation-dates.test.ts`
Expected: FAIL — cannot resolve the module.

- [ ] **Step 3: Implement**

Create `server/warehouse/lease-obligation-dates.ts`:

```ts
// server/warehouse/lease-obligation-dates.ts
//
// Deterministic date math. Never an LLM: a notice deadline is arithmetic, and arithmetic that is
// occasionally wrong is worse than no calendar at all. All dates are ISO YYYY-MM-DD in UTC.
const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseIso(iso: string): Date {
  if (!ISO_RE.test(iso)) throw new Error(`date must be YYYY-MM-DD, got: ${iso}`);
  const y = Number(iso.slice(0, 4));
  const m = Number(iso.slice(5, 7));
  const d = Number(iso.slice(8, 10));
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1) throw new Error(`invalid calendar date: ${iso}`);
  return dt;
}

function toIso(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function noticeDeadline(expiration: string, noticeDays: number): string {
  if (!Number.isInteger(noticeDays) || noticeDays <= 0) {
    throw new Error(`notice period must be a positive integer number of days, got: ${noticeDays}`);
  }
  const d = parseIso(expiration);
  d.setUTCDate(d.getUTCDate() - noticeDays);
  return toIso(d);
}

/** Weekend-only adjustment. Federal holidays are deliberately NOT modelled: a lease's notice
 *  provision rarely tracks them, and a wrong holiday calendar would move a date that matters. */
export function previousBusinessDay(iso: string): string {
  const d = parseIso(iso);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() - 1);
  return toIso(d);
}

export function nextBusinessDay(iso: string): string {
  const d = parseIso(iso);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() + 1);
  return toIso(d);
}

export function escalationDates(commencement: string, expiration: string): string[] {
  const start = parseIso(commencement);
  const end = parseIso(expiration);
  const out: string[] = [];
  for (let year = 1; ; year += 1) {
    const targetYear = start.getUTCFullYear() + year;
    const month = start.getUTCMonth();
    // Clamp Feb 29 (and any month-end overflow) to the last valid day of that month.
    const lastDayOfMonth = new Date(Date.UTC(targetYear, month + 1, 0)).getUTCDate();
    const day = Math.min(start.getUTCDate(), lastDayOfMonth);
    const anniversary = new Date(Date.UTC(targetYear, month, day));
    if (anniversary.getTime() >= end.getTime()) break;
    out.push(toIso(anniversary));
  }
  return out;
}

export interface FactRef { value: unknown; factId: string }
export interface BuildInput { leaseCanonicalId: string; facts: Record<string, FactRef> }
export interface ObligationDraft {
  kind: string;
  responsibleParty: 'landlord' | 'tenant' | 'shared' | 'unknown';
  triggerDate: string | null;
  dueDate: string | null;
  recurrence: string | null;
  sourceFactIds: string[];
}

export function buildObligations(input: BuildInput): ObligationDraft[] {
  const out: ObligationDraft[] = [];
  const expiration = input.facts.expiration_date;
  const noticeDays = input.facts.renewal_notice_days;
  const commencement = input.facts.commencement_date;
  const escalations = input.facts.escalations;

  if (expiration && typeof expiration.value === 'string' && noticeDays && typeof noticeDays.value === 'number') {
    out.push({
      kind: 'renewal_notice',
      responsibleParty: 'tenant', // the tenant exercises; the landlord must know the window
      triggerDate: expiration.value,
      // Backward off a weekend: a notice delivered late is a notice not given.
      dueDate: previousBusinessDay(noticeDeadline(expiration.value, noticeDays.value)),
      recurrence: null,
      sourceFactIds: [expiration.factId, noticeDays.factId],
    });
  }

  // 'none' is a valid extracted answer, and it must not become a rent bump on the calendar.
  const escalates = typeof escalations?.value === 'string' && !/^(none|no\b)/i.test(escalations.value.trim());
  if (escalations && escalates && commencement && expiration
      && typeof commencement.value === 'string' && typeof expiration.value === 'string') {
    const first = escalationDates(commencement.value, expiration.value)[0];
    if (first) {
      out.push({
        kind: 'escalation',
        responsibleParty: 'landlord', // the landlord must bill it — this is the leakage point
        triggerDate: first,
        dueDate: nextBusinessDay(first),
        recurrence: 'annual',
        sourceFactIds: [commencement.factId, expiration.factId, escalations.factId],
      });
    }
  }

  return out;
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `npx vitest run tests/unit/lease-obligation-dates.test.ts`
Expected: PASS, 16 tests.

- [ ] **Step 5: Commit**

```bash
git add server/warehouse/lease-obligation-dates.ts tests/unit/lease-obligation-dates.test.ts
git commit -m "feat(leases): deterministic obligation dates"
```

---

### Task 9: The pilot pipeline and its CLI

**Files:**
- Create: `server/warehouse/lease-pilot.ts`, `scripts/lease-pilot.ts`, `tests/unit/lease-pilot.test.ts`
- Modify: `package.json` (script `leases`)

**Interfaces:**
- Consumes: every module from Tasks 1–8, `withAgentRun` + `recordUsage`.
- Produces: `Manifest` · `pilotDbPath` · `scanManifest` · `extractLease` · `liveFacts` · `operativeFacts` · `writeObligations` · `gradeLease`, and one command, `npm run leases -- <scan|extract|grade|queue|verify|correct|reject|obligations>`.

- [ ] **Step 1: Write the failing test**

Create `tests/unit/lease-pilot.test.ts`:

```ts
// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { runMigrations } from '../../server/warehouse/migrate';
import { verifyFact } from '../../server/warehouse/lease-facts-persist';
import {
  Manifest,
  extractLease,
  gradeLease,
  liveFacts,
  operativeFacts,
  pilotDbPath,
  scanManifest,
  writeObligations,
} from '../../server/warehouse/lease-pilot';
import { writeFixturePdf } from '../fixtures/leases/make-fixture';

let dir: string;
let pdf: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'ora-pilot-'));
  pdf = join(dir, 'lease.pdf');
  writeFixturePdf(pdf);
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}
const row = (field: string, value: unknown, status: string, chainSeq: number) => ({
  factId: `${field}-${chainSeq}`,
  field,
  valueJson: JSON.stringify(value),
  status,
  chainSeq,
});

/** Answers by which request it is: the page review carries images, the quote pass asks for spans. */
function fakeApi(signature: string): typeof fetch {
  return (async (_url: string, init: RequestInit) => {
    const body = String(init.body);
    let answer: unknown = { expiration_date: '2029-01-31', renewal_notice_days: 180 };
    if (body.includes('"type":"image"')) {
      const page = (n: number) => ({
        page: n,
        transcription: null,
        legible: true,
        marks: [],
        signature: n === 3 ? signature : 'none',
      });
      answer = { pages: [1, 2, 3].map(page) };
    } else if (body.includes('Verbatim span')) {
      answer = { expiration_date: 'expires January 31, 2029', renewal_notice_days: 'one hundred eighty (180) days' };
    }
    const reply = { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(answer) }], usage: {} };
    return new Response(JSON.stringify(reply), { status: 200 });
  }) as unknown as typeof fetch;
}

describe('pilotDbPath', () => {
  it('refuses an unset path and the live warehouse', () => {
    expect(() => pilotDbPath(undefined)).toThrow(/scratch file/);
    expect(() => pilotDbPath('C:/anywhere/data/warehouse/Finance.sqlite')).toThrow(/live warehouse/);
    expect(pilotDbPath('data/pilot.sqlite')).toBe('data/pilot.sqlite');
  });
});

describe('Manifest', () => {
  it('requires someone to state whether each document was signed', () => {
    const unsigned = { leaseCanonicalId: 'l', documents: [{ path: 'a.pdf', docType: 'lease' }] };
    expect(Manifest.safeParse(unsigned).success).toBe(false);
  });
});

describe('scan, extract, verify, obligations', () => {
  const manifest = (): Manifest => ({
    leaseCanonicalId: 'lease-1',
    documents: [{ path: pdf, docType: 'lease', executed: 'yes' }],
  });
  const opts = (signature: string) => ({ apiKey: 'k', confidentialScan: () => null, fetchImpl: fakeApi(signature) });

  it('writes a notice deadline only after a human verifies both facts, once however often it runs', async () => {
    const db = makeDb();
    expect(await scanManifest(db, manifest())).toEqual([]);
    const [report] = await extractLease(db, 'lease-1', opts('signed'));
    expect(report).toMatchObject({ disputed: [], signatures: 'signed' });

    expect(writeObligations(db, 'lease-1')).toEqual({ written: 0, blocked: ['expiration_date', 'renewal_notice_days'] });
    for (const f of liveFacts(db, 'lease-1')) verifyFact(db, f.factId, 'gabriel');
    writeObligations(db, 'lease-1');
    expect(writeObligations(db, 'lease-1')).toEqual({ written: 1, blocked: [] });
    expect(db.prepare('SELECT kind, due_date FROM obligations').all()).toEqual([
      { kind: 'renewal_notice', due_date: '2028-08-04' },
    ]);
  });

  it('refuses a manifest that drops a document scanned earlier', async () => {
    const db = makeDb();
    await scanManifest(db, manifest());
    const other = join(dir, 'other.pdf');
    writeFileSync(other, Buffer.concat([readFileSync(pdf), Buffer.from('\n')]));
    const swapped: Manifest = { ...manifest(), documents: [{ path: other, docType: 'lease', executed: 'yes' }] };
    await expect(scanManifest(db, swapped)).rejects.toThrow(/no longer lists/);
  });

  it('stops when the manifest says executed but no page is signed', async () => {
    const db = makeDb();
    await scanManifest(db, manifest());
    await expect(extractLease(db, 'lease-1', opts('none'))).rejects.toThrow(/no signed page/);
    expect(liveFacts(db, 'lease-1')).toEqual([]);
  });
});

describe('operativeFacts', () => {
  const original = row('expiration_date', '2029-01-31', 'verified', 0);

  it('lets the amendment control', () => {
    const out = operativeFacts([row('expiration_date', '2031-01-31', 'verified', 1), original]);
    expect(out.facts.expiration_date?.value).toBe('2031-01-31');
  });

  it('blocks the field when the amendment is unverified instead of using the old date', () => {
    const out = operativeFacts([original, row('expiration_date', '2031-01-31', 'disputed', 1)]);
    expect(out).toMatchObject({ facts: {}, blocked: ['expiration_date'] });
  });
});

describe('gradeLease', () => {
  it('separates a wrong value the pipeline flagged from one it did not', () => {
    const expected = {
      expiration_date: '2027-05-31',
      commencement_date: '2024-02-01',
      renewal_notice_days: 180,
      security_deposit: 5000,
      escalations: '3% a year',
      rofr_rofo: null,
      termination_rights: null,
    };
    const rows = [
      row('expiration_date', '2030-05-31', 'extracted', 0),
      row('commencement_date', '2024-01-01', 'disputed', 0),
      row('renewal_notice_days', 180, 'extracted', 0),
      row('escalations', '3% annually', 'extracted', 0),
      row('rofr_rofo', 'Tenant has a ROFR', 'extracted', 0),
    ];
    expect(gradeLease(expected, rows)).toEqual({
      expiration_date: 'wrong_unflagged',
      commencement_date: 'wrong_flagged',
      renewal_notice_days: 'correct',
      security_deposit: 'missing',
      escalations: 'grade_by_hand',
      rofr_rofo: 'false_positive',
      termination_rights: 'correct',
    });
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run tests/unit/lease-pilot.test.ts`
Expected: FAIL — cannot resolve the module.

- [ ] **Step 3: Implement the pipeline**

Create `server/warehouse/lease-pilot.ts`:

```ts
// server/warehouse/lease-pilot.ts
//
// The pilot pipeline over one lease chain. A reviewed manifest names the chain: the lease folders are
// flat, holding every tenant's files side by side, so "scan this folder" would join them into one lease.
import { randomUUID } from 'node:crypto';
import { basename, extname } from 'node:path';
import { z } from 'zod';
import { leaseExtractModel, leaseQuoteModel } from '../ai/models';
import type { WarehouseDb } from './db';
import { recordUsage, withAgentRun } from './agent-runs';
import type { AiCallOptions } from './lease-ai-call';
import { hasDraftMarker, registerDocument, sha256File } from './lease-documents';
import { extractQuotes } from './lease-extract-quotes';
import { EXTRACTOR_VERSION, extractFields } from './lease-extract-structured';
import { persistFacts } from './lease-facts-persist';
import { buildObligations, type FactRef } from './lease-obligation-dates';
import { mergeReview, reviewPages, type PageReview } from './lease-page-review';
import { extractPageTexts, renderPdfPages } from './lease-page-text';

export const Manifest = z.object({
  leaseCanonicalId: z.string().min(1),
  /** Oldest first. The last executed document to set a term controls it. */
  documents: z
    .array(
      z.object({
        path: z.string().min(1),
        docType: z.enum(['lease', 'amendment', 'addendum', 'guaranty', 'snda', 'estoppel', 'coi', 'om', 'other']),
        /** What the person who looked at the signature page saw. No default: leaving it out is an error. */
        executed: z.enum(['yes', 'no']),
      }),
    )
    .min(1),
});
export type Manifest = z.infer<typeof Manifest>;

/** Until this branch merges, the pilot may only write to a scratch file (tracks overview, constraint 10).
 *  Checked by name, not path: the live file sits in the main checkout, and this may run from a worktree. */
export function pilotDbPath(env: string | undefined): string {
  if (!env) throw new Error('set WAREHOUSE_DB to a scratch file: the pilot never writes to the live warehouse');
  if (basename(env).toLowerCase() === 'finance.sqlite') throw new Error('WAREHOUSE_DB points at the live warehouse');
  return env;
}

export async function scanManifest(db: WarehouseDb, manifest: Manifest): Promise<string[]> {
  const warnings: string[] = [];
  for (const [seq, doc] of manifest.documents.entries()) {
    const pages = await extractPageTexts(doc.path);
    const name = basename(doc.path);
    if (doc.executed === 'yes' && hasDraftMarker(pages.join('\n'))) {
      warnings.push(`${name}: marked executed, but its text says draft`);
    }
    if (doc.executed === 'yes' && extname(doc.path).toLowerCase() === '.docx') {
      warnings.push(`${name}: a Word file cannot show a signature; use the signed PDF`);
    }
    registerDocument(db, {
      sha256: sha256File(doc.path),
      path: doc.path,
      docType: doc.docType,
      leaseCanonicalId: manifest.leaseCanonicalId,
      chainSeq: seq,
      executed: doc.executed,
      pageCount: pages.length,
    });
  }
  const registered = db
    .prepare('SELECT COUNT(*) AS n FROM documents WHERE lease_canonical_id = ?')
    .get(manifest.leaseCanonicalId) as { n: number };
  if (registered.n !== manifest.documents.length) {
    throw new Error('this lease has documents registered that the manifest no longer lists: start from a fresh scratch file');
  }
  return warnings;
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
): Promise<DocumentReport[]> {
  const docs = db
    .prepare(
      `SELECT document_id, path, sha256 FROM documents
        WHERE lease_canonical_id = ? AND contains_pii = 0 AND executed = 'yes'
          AND doc_type IN ('lease','amendment','addendum') ORDER BY chain_seq`,
    )
    .all(leaseId) as Array<{ document_id: string; path: string; sha256: string }>;
  if (docs.length === 0) throw new Error(`no executed lease documents registered for ${leaseId}`);

  const reports: DocumentReport[] = [];
  for (const doc of docs) {
    const name = basename(doc.path);
    if (sha256File(doc.path) !== doc.sha256) throw new Error(`${name} changed since it was scanned: scan again`);
    const text = await extractPageTexts(doc.path);
    const meta = {
      pipeline: 'lease-extract',
      model: `${leaseExtractModel()}+${leaseQuoteModel()}`,
      promptVersion: EXTRACTOR_VERSION,
      inputSha256: doc.sha256,
    };
    await withAgentRun(db, meta, async (runId) => {
      const isPdf = extname(doc.path).toLowerCase() === '.pdf';
      const review = isPdf
        ? await reviewPages({ ...opts, pages: text, render: (n) => renderPdfPages(doc.path, n) })
        : { ok: true as const, reviews: [], usage: { tokensIn: 0, tokensOut: 0 } };
      if (!review.ok) throw new Error(review.error);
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
        documentId: doc.document_id,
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
  }
  return reports;
}

export interface FactRow {
  factId: string;
  field: string;
  valueJson: string;
  status: string;
  chainSeq: number;
}

export function liveFacts(db: WarehouseDb, leaseId: string): FactRow[] {
  return db
    .prepare(
      `SELECT f.fact_id AS factId, f.field, f.value_json AS valueJson, f.status, d.chain_seq AS chainSeq
         FROM lease_facts f JOIN documents d ON d.document_id = f.document_id
        WHERE f.lease_canonical_id = ? AND f.status <> 'superseded' AND d.executed = 'yes'
        ORDER BY d.chain_seq, f.field`,
    )
    .all(leaseId) as FactRow[];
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
  return {
    latest,
    facts: Object.fromEntries(
      latest
        .filter((r) => r.status === 'verified')
        .map((r) => [r.field, { value: JSON.parse(r.valueJson) as unknown, factId: r.factId }]),
    ),
    blocked: latest.filter((r) => r.status !== 'verified').map((r) => r.field),
  };
}

/** Rebuilds the lease's open obligations from verified facts only. Safe to run again. */
export function writeObligations(db: WarehouseDb, leaseId: string): { written: number; blocked: string[] } {
  const { facts, blocked } = operativeFacts(liveFacts(db, leaseId));
  const drafts = buildObligations({ leaseCanonicalId: leaseId, facts });
  db.transaction(() => {
    db.prepare("DELETE FROM obligations WHERE lease_canonical_id = ? AND status = 'open'").run(leaseId);
    const insert = db.prepare(
      `INSERT INTO obligations (obligation_id, lease_canonical_id, kind, responsible_party, trigger_date,
                                due_date, recurrence, source_fact_ids)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const d of drafts) {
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
  })();
  return { written: drafts.length, blocked };
}

/** Free-text fields are graded by a person: two correct wordings of "3% a year" never compare equal. */
const EXACT_FIELDS = new Set([
  'commencement_date',
  'expiration_date',
  'rent_schedule',
  'renewal_notice_days',
  'security_deposit',
]);

export type Grade = 'correct' | 'wrong_flagged' | 'wrong_unflagged' | 'missing' | 'false_positive' | 'grade_by_hand';

/** Grades the pipeline BEFORE any human verification. wrong_unflagged and false_positive are the ones
 *  that matter: the pipeline was wrong and did not say so. expected null = the lease has no such term. */
export function gradeLease(expected: Record<string, unknown>, rows: FactRow[]): Record<string, Grade> {
  const latest = new Map(operativeFacts(rows).latest.map((r) => [r.field, r]));
  return Object.fromEntries(
    Object.entries(expected).map(([field, want]): [string, Grade] => {
      const row = latest.get(field);
      if (want === null) return [field, !row || row.status === 'disputed' ? 'correct' : 'false_positive'];
      if (!row) return [field, 'missing'];
      if (!EXACT_FIELDS.has(field)) return [field, 'grade_by_hand'];
      if (JSON.stringify(JSON.parse(row.valueJson)) === JSON.stringify(want)) return [field, 'correct'];
      return [field, row.status === 'disputed' ? 'wrong_flagged' : 'wrong_unflagged'];
    }),
  );
}
```

- [ ] **Step 4: Implement the CLI**

Create `scripts/lease-pilot.ts`:

```ts
/**
 * Track 3 pilot CLI. Lease files are read-only inputs (Invariant 5); WAREHOUSE_DB must be a scratch file.
 *
 *   npm run leases -- scan        --manifest <file>      register one reviewed lease chain
 *   npm run leases -- extract     --lease <id>           page review + both passes; needs ANTHROPIC_API_KEY
 *   npm run leases -- grade       --gold <file>          score against the hand-read gold set, BEFORE verifying
 *   npm run leases -- queue       --lease <id>           facts waiting for a human
 *   npm run leases -- verify      --fact <id> --actor <name>
 *   npm run leases -- correct     --fact <id> --actor <name> --value '<json>'
 *   npm run leases -- reject      --fact <id> --actor <name>
 *   npm run leases -- obligations --lease <id>           dates, from verified facts only
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadEnvFile } from '../server/load-env';
import { openWarehouse } from '../server/warehouse/db';
import { validateFieldValue } from '../server/warehouse/lease-fact-fields';
import { correctFact, rejectFact, verifyFact } from '../server/warehouse/lease-facts-persist';
import {
  Manifest,
  extractLease,
  gradeLease,
  liveFacts,
  pilotDbPath,
  scanManifest,
  writeObligations,
} from '../server/warehouse/lease-pilot';

function need(name: string): string {
  const i = process.argv.indexOf(`--${name}`);
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  if (!v) throw new Error(`missing --${name}`);
  return v;
}
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));

loadEnvFile();
const db = openWarehouse(pilotDbPath(process.env.WAREHOUSE_DB));
try {
  const command = process.argv[2];
  if (command === 'scan') {
    const manifest = Manifest.parse(readJson(need('manifest')));
    for (const w of await scanManifest(db, manifest)) console.warn(`CHECK  ${w}`);
    console.log(`${manifest.documents.length} document(s) registered for ${manifest.leaseCanonicalId}`);
  } else if (command === 'extract') {
    const lease = need('lease');
    const reports = await extractLease(db, lease);
    mkdirSync(join('data', 'lease-pilot'), { recursive: true }); // /data/ is gitignored: this holds real lease terms
    writeFileSync(join('data', 'lease-pilot', `${lease}.review.json`), JSON.stringify(reports, null, 2));
    for (const r of reports) {
      const marks = r.reviews.reduce((n, p) => n + p.marks.length, 0);
      console.log(r.path);
      console.log(`  signatures: ${r.signatures}  hand marks: ${marks}  needs a human: ${r.disputed.join(', ') || 'nothing'}`);
    }
  } else if (command === 'grade') {
    const gold = readJson(need('gold')) as {
      leases: Array<{ leaseCanonicalId: string; expected: Record<string, unknown> }>;
    };
    for (const lease of gold.leases) {
      const rows = liveFacts(db, lease.leaseCanonicalId);
      console.log(lease.leaseCanonicalId);
      for (const [field, grade] of Object.entries(gradeLease(lease.expected, rows))) {
        console.log(`  ${field.padEnd(24)} ${grade}`);
        if (grade === 'correct') continue;
        console.log(`    expected ${JSON.stringify(lease.expected[field])}`);
        console.log(`    got      ${rows.filter((r) => r.field === field).at(-1)?.valueJson ?? 'nothing'}`);
      }
    }
  } else if (command === 'queue') {
    console.table(
      db
        .prepare(
          `SELECT f.fact_id, f.field, f.value_json, f.page, f.quote, f.status, d.path FROM lease_facts f
             JOIN documents d ON d.document_id = f.document_id
            WHERE f.lease_canonical_id = ? AND f.status IN ('disputed','extracted') ORDER BY d.chain_seq, f.page`,
        )
        .all(need('lease')),
    );
  } else if (command === 'verify') {
    verifyFact(db, need('fact'), need('actor'));
  } else if (command === 'reject') {
    rejectFact(db, need('fact'), need('actor'));
  } else if (command === 'correct') {
    const fact = need('fact');
    const row = db.prepare('SELECT field FROM lease_facts WHERE fact_id = ?').get(fact) as
      | { field: string }
      | undefined;
    if (!row) throw new Error(`no such fact: ${fact}`);
    const check = validateFieldValue(row.field, JSON.parse(need('value')));
    if (!check.ok) throw new Error(check.error);
    console.log(correctFact(db, fact, check.value, need('actor')));
  } else if (command === 'obligations') {
    const { written, blocked } = writeObligations(db, need('lease'));
    console.log(`${written} obligation(s) written${blocked.length ? `; not verified yet: ${blocked.join(', ')}` : ''}`);
  } else {
    throw new Error('usage: npm run leases -- scan|extract|grade|queue|verify|correct|reject|obligations');
  }
} finally {
  db.close();
}
```

In `package.json`, after `"warehouse:import-pca"`:

```json
    "leases": "tsx scripts/lease-pilot.ts",
```

- [ ] **Step 5: Run to verify it passes**

Run: `npx vitest run tests/unit/lease-pilot.test.ts`
Expected: PASS, 8 tests.

- [ ] **Step 6: Run the full gate and commit**

```bash
npm run gate
git add server/warehouse/lease-pilot.ts scripts/lease-pilot.ts tests/unit/lease-pilot.test.ts package.json
git commit -m "feat(leases): five-lease pilot pipeline and CLI"
```

- [ ] **Step 7: Adversarial review**

This code decides legal deadlines and writes shared tables, so it needs an adversarial refute pass (Opus 5.5 or better) before any real lease is run and again before merge.

---

### Task 10: Run the pilot

**Files:**
- Create (gitignored, never committed): `data/lease-pilot/<lease>.manifest.json`, `data/lease-pilot/gold-set.json`

- [ ] **Step 1: Choose five chains**

On property ORA owns, covering what the folders actually contain: at least two fully scanned, one part-scanned or hand-marked, one with two or more amendments, and one clean typed lease.

- [ ] **Step 2: Write one manifest per lease**

Documents oldest first. Open each signature page and record what is there. Leave a document's `executed` out and the scan fails, on purpose.

```json
{
  "leaseCanonicalId": "example-lease-1",
  "documents": [
    { "path": "C:/path/to/Lease.pdf", "docType": "lease", "executed": "yes" },
    { "path": "C:/path/to/First Amendment.pdf", "docType": "amendment", "executed": "yes" },
    { "path": "C:/path/to/Second Amendment DRAFT.pdf", "docType": "amendment", "executed": "no" }
  ]
}
```

- [ ] **Step 3: Gabriel reads the five leases and fills the gold set (about 2 hours)**

**Before seeing any pipeline output**, or the answers will drift toward it. Record the operative value after all amendments. `null` means the lease has no such term. Use the Task 3 shapes (ISO dates, annual rent, 31 days per notice month). Note each hand mark that changes a term, for Step 5.

```json
{
  "leases": [
    {
      "leaseCanonicalId": "example-lease-1",
      "expected": {
        "commencement_date": "2024-02-01",
        "expiration_date": "2029-01-31",
        "rent_schedule": [{ "from": "2024-02-01", "to": "2029-01-31", "annualRent": 12000 }],
        "escalations": null,
        "renewal_options": "one five-year option at market rent",
        "renewal_notice_days": 180,
        "termination_rights": null,
        "rofr_rofo": null,
        "security_deposit": 1000,
        "guaranty": null,
        "insurance_requirements": "CGL $1M/$2M, landlord additional insured",
        "maintenance_split": "landlord roof and structure, tenant HVAC"
      }
    }
  ]
}
```

- [ ] **Step 4: Scan and extract**

```bash
export WAREHOUSE_DB=data/lease-pilot/pilot.sqlite
npm run leases -- scan --manifest data/lease-pilot/example-lease-1.manifest.json
npm run leases -- extract --lease example-lease-1
```

Resolve every `CHECK` line before extracting. If extraction stops with "no signed page was found", look at the document before touching the manifest: either the manifest or the review is wrong, and both matter. Read the reported signature state too: `incomplete` means at least one signature line is blank.

- [ ] **Step 5: Grade before anyone verifies a fact**

```bash
npm run leases -- grade --gold data/lease-pilot/gold-set.json
```

Verifying or correcting a fact first would grade the person, not the pipeline. Grade the `grade_by_hand` rows side by side, as correct, wrong and flagged, or wrong and not flagged. Then compare each hand mark and signature in `data/lease-pilot/<lease>.review.json` with the Step 3 notes.

**The bar (approved by Gabriel 2026-12-13):**
- no `wrong_unflagged`, `missing` or `false_positive` result on an economic field
- every hand mark that changes a term was reported
- every document's signed or unsigned status was right

Also report the share of facts sent to a person. A pipeline that flags everything passes the bar and saves no time. Five leases can show that the method fails; they cannot prove it is safe, so human verification of economic fields stays after the pilot.

- [ ] **Step 6: Verify, then write the obligations**

```bash
npm run leases -- queue --lease example-lease-1
npm run leases -- verify --fact <fact-id> --actor gabriel
npm run leases -- obligations --lease example-lease-1
```

Use `correct` for a wrong value and `reject` for a fact that should not exist. Check every notice deadline against the lease by hand.

- [ ] **Step 7: Report and decide**

Put per-field counts in the PR, with no tenant names or lease values, and the token cost from `agent_runs`. Gabriel then decides whether the rest of Columbus goes ahead.

---

## Deferred (explicitly not in this plan)

| Item | Why deferred |
|---|---|
| The rest of Columbus, then the portfolio (~140 tenants) | Waits for the pilot's accuracy numbers. |
| Writing to the live warehouse | After this branch merges. `pilotDbPath` is removed then, deliberately. |
| Building manifests from file names | Worth it only for a full rollout; the folders are flat and the names are inconsistent. |
| Local OCR of scanned pages before they are sent | `scripts/ocr-scanned-pdfs.py` (Tesseract, offline) already does this for the document index. It would let the roster check cover scans, and give a second reading to compare with the model's transcription. Required before any acquisition document is run. |
| Review-queue UI + `/api/warehouse/lease-obligations` routes | The CLI covers the pilot; UI is worth building once the dispute rate is known. |
| Alert wiring into `conditions.ts` and the daily brief | Needs verified facts to exist first; alerting on unverified extraction trains people to ignore alerts. |
| Replacing the fixed 90-day notice window in `src/analytics/engine.ts` | Needs verified notice periods for every lease the engine covers. |
| Billed-vs-lease escalation audit against PM rent rolls | The measurable-ROI deliverable; needs the portfolio extracted, not just the pilot. |
| Anthropic citations feature as a second signal | The deterministic quote check is the primary guarantee; citations add cost and a second failure mode. |

## Pilot completion criteria

1. Five lease chains registered from manifests a person reviewed.
2. The gold set was finished before extraction ran, and grading was run before any fact was verified.
3. Results recorded against the approved bar, per field, with the share of facts sent to a person and the cost.
4. Obligations written from verified facts only, and every notice deadline checked by hand.
5. `npm run gate` green, and the adversarial review has no open findings.
6. Gabriel's decision on the rest of Columbus recorded in OI-414.
