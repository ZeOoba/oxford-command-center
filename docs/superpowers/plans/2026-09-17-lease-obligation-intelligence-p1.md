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
7. A person verifies the facts, adds any term the pipeline missed, and signs off each document.
8. Once every signed document in the chain is signed off, a pure date engine writes the obligations.

**Why we resolve pages instead of trusting model-reported citations:** a model-reported page number is an assertion; a quote located in our own extracted page text is a verifiable fact. The check is deterministic, costs nothing, and catches the exact failure mode that matters here (a plausible term attributed to the wrong clause). The Anthropic citations feature can be layered on later as a second signal; it is not a substitute for the check.

**What that check cannot do:** it proves a quote is in the text and states the value, not that the text is the deal, and it says nothing about a term both passes missed. An amendment that yields no facts looks the same as one that changes nothing, which is why a person signs off every document before any date is written. On a scanned page the text comes from the model, and on any page ink can override the print. Those facts are therefore never trusted without a person.

**Tech Stack:** TypeScript (ESM, Node ≥20), better-sqlite3, vitest, zod, pdf-parse 2.4.5, mammoth ^1.12.0 (all already dependencies), Anthropic Messages API via raw `fetch` (matching `server/warehouse/om-extract.ts`).

## Amended 2026-12-13

The original plan (2026-09-17) was checked by running its own code and tests, and by counting pages in five Columbus lease folders (65 PDFs, 735 pages, read-only, counts only). Six of its 61 tests failed. 293 of the 735 pages (40%) have no text at all: 22 files are fully scanned and 5 are part-scanned.

| What was wrong | What it would have done | Now |
|---|---|---|
| Scanned pages read as blank; handwriting never seen | Missed 40% of pages, and every struck or handwritten term | Task 6 reviews every page image |
| "Executed" was guessed from typed text | A signed lease still has its typed `____` line, so it read as unsigned and was silently skipped | The manifest states it and the page review cross-checks it |
| Notice months converted at 30 days | Put a six-month notice deadline days **too late** | The notice keeps the lease's own unit, and the code counts calendar months |
| Newest term chosen by unordered query; a disputed amendment fell back to the old value | Dated the calendar from a superseded term | The last document controls; if its fact is unverified, the field is blocked |
| `scan --dir` assumed one tenant per folder | The folders are flat, so it would have joined every tenant into one lease | One reviewed manifest per lease |
| Re-runs duplicated facts and obligations | Two live answers for one term | Re-runs replace unverified facts and never touch verified ones |
| Written for pdf-parse v1 | Crashed on the first PDF | v2 API, tested |
| `claude-sonnet-5` / `claude-opus-5` hard-coded; forced `tool_choice` | Fails `ai-models.test.ts`; the 5.5 models return a 400 | Defaults live in `server/ai/models.ts`; structured outputs |
| No confidential-roster check before sending text out | Invariant 3 gap | Every text payload is checked first, and an unreadable roster blocks the call |
| No command to verify, correct or reject a fact | Nothing could ever become verified | Task 9 CLI |
| Rent bumps dated from the free-text escalation clause | False rent bumps on the calendar for "none" and for bumps that do not fall on the anniversary | Rent bumps come only from verified, dated rent steps |
| Accuracy scored by exact match on free text | Two correct wordings of "3% a year" score as wrong | Free text is graded by a person; a wrong value the pipeline flagged is scored apart from one it did not |

Every code block below is the code on this branch: typechecked, linted and tested together (297 tests in the nine lease test files), with a stand-in for the API. No real lease has been sent to a model yet.

### Second pass: the adversarial review

An independent review recommended blocking the first build, and then a second version. The required workflow then found more. These were the main findings, all now fixed and tested:

| What was wrong | Now |
|---|---|
| A signed amendment that was never extracted, failed, or yielded nothing was ignored, and the old date was written with no warning | No date is written until every signed document is extracted and signed off; `add` records a missed term |
| A scanned page carrying only an e-signature or page stamp counted as typed; an empty transcription was accepted | Higher threshold, the review compares the image with the stored text, and an unread page fails the document |
| Page images left before the whole document's text was checked against the confidential roster | The whole document is checked first |
| The first page holding a quote won, even when the clause was struck on another page | Every matching page counts, and a struck or rewritten term sends the whole document to a person |
| The value was never compared with its quote | Dates, amounts, periods and rent steps must appear in the quote |
| Replaced or rejected facts could be verified; rejected values came back on a re-run; a field that disappeared kept its old fact | Refused, remembered, and disputed |
| Old dates stayed on the calendar after a fact changed | Any change drops the lease's open obligations until they are rebuilt |
| `finance.sqlite ` (trailing space or dot) got past the live-warehouse guard | Only a `.sqlite` file inside `data/lease-pilot/` is accepted |
| Guaranty protection relied on the manifest label alone | Any mention, or any scanned page, stops the scan until a person has looked; a guaranty title found while reading a scan stops the document |
| An amendment that changed rent or a renewal option in words left the old dates on the calendar, and some dates were missing with no warning | Those dates are held back and the reason is printed |
| Combining rent tables across amendments wrote false bumps or hid missing ones, in a new way each round | It is no longer attempted: bumps are written only when one document sets the whole rent and term, and are worked out by hand otherwise |
| An amendment's notice on a fixed date could not be entered, and rejecting it brought the old period back, months late | `--value null` records a term that cannot be entered; after that, or after a rejection, its dates are held back |
| A moved commencement, or rent steps running past the expiration, left the notice dated from the old expiration | Every date is held back until the expiration is settled |
| A fact added after the sign-off by a late extraction could produce dates unverified | Any unverified fact holds back every date |
| Signed documents of types the pipeline does not read were skipped silently | `obligations` lists them |
| Grading could flatter the pipeline | It needs all twelve fields and a fully extracted lease no person has touched |

## Global Constraints

- **Migration 030 is merged** (`documents`, `lease_facts`, `obligations`, `audit_log`, `agent_runs`). It is immutable; this plan needs no migration.
- **Lease PDFs are read-only.** They live under `OneDrive - Oxford Capital Partners/Business/Master Lease Database/`. Never move, rename, or rewrite an original (Invariant 5). The registry stores hash + path only.
- **Guarantor PII never goes to the API.** A document classified `guaranty` is registered with `contains_pii = 1` and is never extracted. The scan stops on any signed lease document that mentions a guaranty or has scanned pages. Look at every page, then set `noGuarantyInside` in the manifest. This is the person's check: the tool cannot see a guaranty in a scan before that page is sent for review. Check for a guaranty bound into the same PDF as the lease when choosing the five: such a file cannot be used unless the guaranty is split into a copy outside the lease folder.
- **The roster check reads text, not pictures.** A scanned page cannot be checked before it is sent. The pilot is limited to leases on property ORA already owns, so do not point it at acquisition documents. Closing that gap is in the Deferred list.
- **The pilot never writes the live warehouse.** Set `WAREHOUSE_DB` to a `.sqlite` file inside `data/lease-pilot/`; the CLI refuses any other path (tracks overview, constraint 10).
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
const BODY = [
  'The parties agree to the terms below. Headings are for convenience only.',
  'No waiver is effective unless it is in writing. This page is synthetic text',
  'that exists to give the page the length of an ordinary typed lease page.',
  'Nothing in this paragraph sets a date, an amount or a period of time.',
].join('\n');

export const FIXTURE_PAGES = [
  'LEASE AGREEMENT\nThis Lease is made as of January 1, 2024 between LANDLORD LLC and EXAMPLE TENANT INC.',
  'Section 4. Term. The Term commences February 1, 2024 and expires January 31, 2029.',
  'Section 9. Renewal Option. Tenant shall have one option to renew for five years, exercisable by written notice\n' +
    'delivered to Landlord not later than one hundred eighty (180) days prior to the\nexpiration of the Term.',
].map((clause) => `${clause}\n${BODY}`);

/** Minimal single-stream-per-page PDF. Enough for a text extractor to read; not a real-world PDF. */
export function writeFixturePdf(path: string, pages: string[] = FIXTURE_PAGES): void {
  const esc = (s: string) => s.replace(/([()\\])/g, '\\$1');
  const objects: string[] = [];
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objects.push(`2 0 obj\n<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${pages.length} >>\nendobj\n`);
  objects.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n');
  pages.forEach((text, i) => {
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
    expect(isTextless('DocuSign Envelope ID: 1A2B3C4D-1111-2222-3333-444455556666')).toBe(true); // a stamp is not the page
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

/** Too little text to be the whole page. Set well above an e-signature or Bates stamp, which is often the only
 *  text on a scanned page; a short typed page is then read from its image too, which costs little. */
export function isTextless(pageText: string): boolean {
  return pageText.replace(/\s/g, '').length < 200;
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
- Produces: `sha256File(path): string` · `hasDraftMarker(text): boolean` · `mayHoldGuaranty(fileName, pages): boolean` · `hasGuarantyTitle(text): boolean` · `READ_TYPES` · `registerDocument(db, input: RegisterInput): string` (returns `document_id`) · `DocType`.

> Document type, chain order and executed status come from the manifest (Task 9), not from file names or typed text. `hasDraftMarker` only raises a warning against what the manifest says.

- [ ] **Step 1: Write the failing test**

Create `tests/unit/lease-documents.test.ts`:

```ts
// @vitest-environment node
import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../../server/warehouse/migrate';
import { hasDraftMarker, hasGuarantyTitle, mayHoldGuaranty, registerDocument } from '../../server/warehouse/lease-documents';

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

const TYPED = 'An ordinary typed page of the lease, with nothing on it that needs a second look. '.repeat(4);

describe('mayHoldGuaranty', () => {
  it.each([
    ['Personal Guaranty.pdf', TYPED],
    ['Lease.pdf', `${TYPED}\nEXHIBIT D \u2014 GUARANTY`],
    ['Lease.pdf', `${TYPED}\nG U A R A N T Y`],
    ['Lease.pdf', `${TYPED}\nTenant shall cause Guarantor to sign`],
    ['Lease.pdf', 'Bates 0001'], // a scan: nothing to check, so a person has to
  ])('stops %s until a person has looked', (name, page) => expect(mayHoldGuaranty(name, [TYPED, page])).toBe(true));

  it('lets through a typed lease that never mentions one', () => {
    expect(mayHoldGuaranty('Lease.pdf', [TYPED])).toBe(false);
  });
});

describe('hasGuarantyTitle', () => {
  it.each(['GUARANTY OF LEASE AGREEMENT', 'UNCONDITIONAL GUARANTY OF PAYMENT AND PERFORMANCE', 'JOINDER BY GUARANTOR', 'GUARANTY.',
    'Guaranty of Lease', 'Personal Guaranty', 'Exhibit C - Guaranty of Payment and Performance',
    'Exhibit 3 - Guaranty of Lease', 'Exhibit C-1 - Guaranty of Lease',
    'EXHIBIT C-GUARANTY OF LEASE', 'Exhibit C\u2013Guaranty of Lease', 'EXHIBIT "C"-GUARANTY', 'EXHIBIT GUARANTY OF LEASE', 'ADDENDUM GUARANTY', 'Guaranty of Lease dated January 1, 2024', 'Unconditional Guaranty in Favor of Landlord',
    'Exhibit No. 2 - Guaranty of Lease', 'Appendix 2 - Guaranty of Lease', 'Rider 2 Guaranty of Lease', 'Exhibit 10(a) Guaranty',
    'Exhibit C.1.2 Guaranty of Lease', 'Schedule 2.1(a) Guaranty', 'Guaranty Agreement 2024', 'Guaranty, Page 1',
    'Appendix (b) Guaranty', 'Appendix (b): Guaranty', 'Exhibit No. 2 - Guaranty of lease', 'PARAGRAPH 3 GUARANTY OF LEASE'])(
    'recognizes "%s"',
    (title) => expect(hasGuarantyTitle(`page text\n${title}\nmore`)).toBe(true),
  );
  it.each(['Tenant shall cause the GUARANTY to be signed', 'GUARANTOR: NONE', 'GUARANTOR:', 'GUARANTY: NONE',
    'Guaranty: None', 'Guaranty: N/A', 'GUARANTY: N/A', 'Guaranty: Not Applicable', 'Guaranty: None Required',
    'Article XXV Guaranty', 'Guaranty.', '25. Guaranty', '25.1 Guaranty', 'Section 25 Guaranty', 'Paragraph 25 Guaranty', 'Clause 25 - Guaranty', 'Guaranty of even date herewith', 'The Guaranty shall survive'])('ignores "%s"', (line) =>
    expect(hasGuarantyTitle(line)).toBe(false),
  );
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
    registerDocument(db, {
      sha256: 'ghi789', path: 'C:/leases/Amendment.pdf', docType: 'guaranty',
      leaseCanonicalId: 'lease-1', chainSeq: 3, executed: 'yes', pageCount: 2,
    });
    registerDocument(db, {
      sha256: 'ghi789', path: 'C:/leases/Amendment.pdf', docType: 'amendment',
      leaseCanonicalId: 'lease-1', chainSeq: 3, executed: 'yes', pageCount: 2,
    });
    // A document first mistyped as a guaranty must not stay excluded after the type is corrected.
    expect(db.prepare('SELECT contains_pii AS p FROM documents WHERE sha256=?').get('ghi789')).toEqual({ p: 0 });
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
```

- [ ] **Step 4: Run to verify it passes**

Run: `npx vitest run tests/unit/lease-documents.test.ts`
Expected: PASS, 40 tests.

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
- Produces: `LEASE_FIELDS: readonly LeaseFieldSpec[]` · `FIELD_IDS: readonly string[]` · `validateFieldValue(fieldId, value): { ok: true; value } | { ok: false; error }` · types `RentStep`, `NoticePeriod`.

- [ ] **Step 1: Write the failing test**

Create `tests/unit/lease-fact-fields.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { LEASE_FIELDS, FIELD_IDS, validateFieldValue } from '../../server/warehouse/lease-fact-fields';

describe('LEASE_FIELDS', () => {
  it('covers exactly the twelve P1 fields', () => {
    expect(FIELD_IDS).toEqual([
      'commencement_date', 'expiration_date', 'rent_schedule', 'escalations',
      'renewal_options', 'renewal_notice', 'termination_rights', 'rofr_rofo',
      'security_deposit', 'guaranty', 'insurance_requirements', 'maintenance_split',
    ]);
  });

  it('marks the economically consequential fields, which drive mandatory human verification', () => {
    const economic = LEASE_FIELDS.filter((f) => f.economic).map((f) => f.id);
    expect(economic).toContain('expiration_date');
    expect(economic).toContain('renewal_notice');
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

  it('keeps a notice period in its own unit, and rejects a bare number', () => {
    const value = { count: 6, unit: 'months' };
    expect(validateFieldValue('renewal_notice', value)).toEqual({ ok: true, value });
    expect(validateFieldValue('renewal_notice', 180).ok).toBe(false);
    expect(validateFieldValue('renewal_notice', { count: -30, unit: 'days' }).ok).toBe(false);
  });

  it('rejects a date that is not on the calendar', () => {
    expect(validateFieldValue('expiration_date', '2029-02-31').ok).toBe(false);
  });

  it('rejects rent steps that overlap or run backwards', () => {
    const step = (from: string, to: string) => ({ from, to, annualRent: 1 });
    expect(validateFieldValue('rent_schedule', [step('2024-01-01', '2025-06-30'), step('2025-01-01', '2025-12-31')]).ok).toBe(false);
    expect(validateFieldValue('rent_schedule', [step('2025-01-01', '2024-01-01')]).ok).toBe(false);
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
```

- [ ] **Step 4: Run to verify it passes**

Run: `npx vitest run tests/unit/lease-fact-fields.test.ts`
Expected: PASS, 11 tests.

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
- Produces: `callStructured(req, opts): Promise<AiResult>` · `rosterBlock(text, opts): string | null` · `extractFields(input): Promise<ExtractOutput>` (`values` plus `invalid`, the fields whose value had the wrong shape) · `extractQuotes(input): Promise<QuoteOutput>` · `EXTRACTOR_VERSION` · `leaseExtractModel()`, `leaseQuoteModel()`.

> Raise `EXTRACTOR_VERSION` whenever a prompt, schema or default model changes.

- [ ] **Step 1: Write the failing test**

Create `tests/unit/lease-extract-structured.test.ts`:

```ts
// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { egressRosterMatch } from '../../server/briefing/roster-match';
import { callStructured } from '../../server/warehouse/lease-ai-call';
import { extractFields, EXTRACTOR_VERSION } from '../../server/warehouse/lease-extract-structured';
import { extractQuotes } from '../../server/warehouse/lease-extract-quotes';

vi.mock('../../server/briefing/roster-match', () => ({ egressRosterMatch: vi.fn() }));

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
    const answer = { expiration_date: '2029-01-31', renewal_notice: { count: 6, unit: 'months' }, rofr_rofo: null };
    expect(await extractFields({ ...base, fetchImpl: fakeFetch(answer) })).toEqual({
      ok: true,
      values: { expiration_date: '2029-01-31', renewal_notice: { count: 6, unit: 'months' } },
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

  it('checks the real roster by default, over every text block', async () => {
    const roster = vi.mocked(egressRosterMatch).mockReturnValueOnce({ dealLabel: 'x' } as ReturnType<typeof egressRosterMatch>);
    const content = [{ type: 'text' as const, text: 'first' }, { type: 'text' as const, text: 'second' }];
    const out = await callStructured({ ...req, content }, { apiKey: 'k', fetchImpl: never });
    expect(out).toEqual({ ok: false, error: 'blocked: the text names a confidential deal' });
    expect(roster).toHaveBeenCalledWith('first\nsecond');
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

/** Why this text may not be sent, or null. An unreadable roster blocks. */
export function rosterBlock(text: string, opts: AiCallOptions): string | null {
  try {
    return (opts.confidentialScan ?? egressRosterMatch)(text) ? 'blocked: the text names a confidential deal' : null;
  } catch {
    return 'blocked: the confidential roster could not be checked';
  }
}

export async function callStructured(
  req: { model: string; system: string; content: AiContent[]; schema: object },
  opts: AiCallOptions,
): Promise<AiResult> {
  const apiKey = opts.apiKey ?? process.env.ANTHROPIC_API_KEY ?? '';
  if (!apiKey) return { ok: false, error: 'lease extraction requires ANTHROPIC_API_KEY' };

  const blocked = rosterBlock(req.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n'), opts);
  if (blocked) return { ok: false, error: blocked };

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
  money: { type: 'number' },
  duration: {
    type: 'object',
    properties: { count: { type: 'integer' }, unit: { type: 'string', enum: ['days', 'months', 'years'] } },
    required: ['count', 'unit'],
    additionalProperties: false,
  },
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
Expected: PASS; 11 tests in the first file.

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
- Consumes: `normalizeForMatch` (Task 1), `FieldKind` (Task 3).
- Produces: `findQuotePages(quote, pages): number[]` (every 1-indexed page holding the quote) · `quoteSupports(kind, value, quote): boolean` (the quote states this value; free text is not compared).

- [ ] **Step 1: Write the failing test**

Create `tests/unit/lease-quote-verify.test.ts`:

```ts
// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { findQuotePages, quoteSupports } from '../../server/warehouse/lease-quote-verify';

const PAGES = [
  'LEASE AGREEMENT between LANDLORD LLC and EXAMPLE TENANT INC.',
  'Section 4. Term. The Term commences February 1, 2024 and expires January 31, 2029.',
  'Section 9. Renewal Option. Tenant shall deliver written notice not later than one hundred eighty (180) days prior to expiration.',
];

describe('findQuotePages', () => {
  it('finds the page a verbatim quote came from', () => {
    expect(findQuotePages('expires January 31, 2029', PAGES)).toEqual([2]);
  });

  it('matches across whitespace, case, smart quotes, dashes and line-break hyphens', () => {
    expect(findQuotePages('NOT LATER  THAN\nONE HUNDRED EIGHTY', PAGES)).toEqual([3]);
    expect(findQuotePages('The "Commencement Date" - as defined', ['The “Commencement Date” — as defined herein'])).toEqual([1]);
    expect(findQuotePages('the commencement date is fixed', ['the commence-\nment date is fixed'])).toEqual([1]);
  });

  it('reports nothing for a quote that appears nowhere — the hallucination signal', () => {
    expect(findQuotePages('Tenant shall pay a termination fee of $50,000', PAGES)).toEqual([]);
    expect(findQuotePages('   ', PAGES)).toEqual([]);
  });

  it('returns every page the quote is on, because one of them may be struck by hand', () => {
    expect(findQuotePages('common clause', ['common clause', 'other', 'common clause'])).toEqual([1, 3]);
  });
});

describe('quoteSupports', () => {
  it.each([
    ['expires January 31, 2029'],
    ['ending on the 31st day of January, 2029'],
    ['Expiration Date: 1/31/2029'],
    ['Expiration Date: 01-31-29'],
    ['expires Jan. 31, 2029'],
  ])('reads the date in "%s"', (quote) => {
    expect(quoteSupports('date', '2029-01-31', quote)).toBe(true);
    expect(quoteSupports('date', '2034-01-31', quote)).toBe(false);
  });

  it('rejects a quote with two dates, or none', () => {
    expect(quoteSupports('date', '2029-01-31', 'commences February 1, 2024 and expires January 31, 2029')).toBe(false);
    expect(quoteSupports('date', '2029-01-31', 'the last day of the sixtieth month')).toBe(false);
  });

  it.each([
    [{ count: 180, unit: 'days' }, 'one hundred eighty (180) days', true],
    [{ count: 6, unit: 'months' }, 'at least six (6) months prior', true],
    [{ count: 6, unit: 'months' }, 'at least six months prior', true],
    [{ count: 1, unit: 'years' }, 'one year prior', true],
    [{ count: 180, unit: 'days' }, 'at least six (6) months prior', false], // a conversion, not the lease's words
    [{ count: 90, unit: 'days' }, 'one hundred ninety days prior', false],
    [{ count: 1, unit: 'years' }, 'at least one (1) year and six months prior', false],
    [{ count: 12, unit: 'months' }, 'not less than six (6) nor more than twelve (12) months prior', false],
    [{ count: 6, unit: 'months' }, 'no earlier than twelve months and no later than six months prior', false],
    [{ count: 12, unit: 'months' }, 'nine to twelve months prior', false],
    [{ count: 270, unit: 'days' }, '180 to 270 days', false],
    [{ count: 270, unit: 'days' }, '180-270 days', false],
    [{ count: 5, unit: 'days' }, 'forty five days prior', false],
    [{ count: 10, unit: 'days' }, 'ten (10) business days prior', false],
    [{ count: 6, unit: 'months' }, 'not more than 12 months nor less than 6 months', false],
    [{ count: 12, unit: 'months' }, 'not less than 6, nor over 12 months', false],
    [{ count: 12, unit: 'months' }, 'minimum of 6 and maximum of 12 months', false],
    [{ count: 12, unit: 'months' }, '9 through 12 months', false],
    [{ count: 270, unit: 'days' }, 'not less than 180 nor greater than 270 days', false],
    [{ count: 6, unit: 'months' }, 'not sooner than six (6) months prior', false],
    [{ count: 12, unit: 'months' }, 'up to twelve (12) months prior', false],
    [{ count: 180, unit: 'days' }, 'within 180 days prior to expiration', false],
    [{ count: 6, unit: 'months' }, 'during the six months before expiration', false],
    [{ count: 2, unit: 'years' }, '2 1/2 years', false],
    [{ count: 5, unit: 'years' }, '1.5 years', false],
    [{ count: 60, unit: 'days' }, 'one hundred, sixty days', false],
    [{ count: 6, unit: 'months' }, 'a year and six months prior', false],
    [{ count: 12, unit: 'months' }, 'six (12) months prior', false], // the words and the figure disagree
    [{ count: 2, unit: 'years' }, 'two and one-half (2) years', false],
    [{ count: 6, unit: 'months' }, 'six and one-half (6) months', false],
    [{ count: 5, unit: 'days' }, 'fourty-five days prior', false],
    [{ count: 5, unit: 'days' }, 'ninty five days prior', false],
    [{ count: 12, unit: 'months' }, 'nine-twelve (12) months prior', false],
    [{ count: 120, unit: 'days' }, 'one hundred eighty (120) days prior', false],
    [{ count: 15, unit: 'days' }, 'forty-five (15) days prior', false],
    [{ count: 12, unit: 'months' }, 'not before twelve (12) months prior', false],
    [{ count: 5, unit: 'years' }, '.5 years', false],
    [{ count: 2, unit: 'years' }, 'two and a quarter (2) years', false],
    [{ count: 2, unit: 'years' }, 'two and a third (2) years', false],
    [{ count: 2, unit: 'years' }, 'two and \u00bd (2) years', false],
    [{ count: 5, unit: 'days' }, 'fourty-five (5) days prior', false],
    [{ count: 80, unit: 'days' }, 'l80 days prior', false],
    [{ count: 12, unit: 'months' }, 'beginning 12 months prior', false],
    [{ count: 12, unit: 'months' }, 'not prior to 12 months before expiration', false],
    [{ count: 12, unit: 'months' }, 'at the earliest twelve months prior', false],
    [{ count: 12, unit: 'months' }, 'not more then 12 months prior', false],
    [{ count: 120, unit: 'days' }, 'one hundred twenty (120) days prior', true],
    [{ count: 90, unit: 'days' }, 'not later than ninety (90) days prior to the expiration of the Term', true],
    [{ count: 180, unit: 'days' }, 'one hundred and eighty (180) calendar days prior', true],
    [{ count: 25, unit: 'days' }, 'twenty-five (25) days prior', true],
  ])('%o against "%s" is %s', (value, quote, expected) => {
    expect(quoteSupports('duration', value, quote)).toBe(expected);
  });

  it('matches money, and rejects a quote that does not state it', () => {
    expect(quoteSupports('money', 1000, 'a security deposit of $1,000.00')).toBe(true);
    expect(quoteSupports('money', 99999, 'term')).toBe(false);
    expect(quoteSupports('money', 1000, '$1,000.00 of the $2,000.00')).toBe(false);
  });

  it('needs every rent step in the quote, as an annual or a monthly figure', () => {
    const step = (annualRent: number) => ({ from: '2024-01-01', to: '2024-12-31', annualRent });
    expect(quoteSupports('schedule', [step(12000), step(12360)], '$1,000.00 per month, then $12,360.00 per year')).toBe(true);
    expect(quoteSupports('schedule', [step(60000)], 'Annual Rent Monthly Rent $60,000.00 $5,000.00')).toBe(true);
    expect(quoteSupports('schedule', [step(60000)], 'monthly installments of $5,000.00')).toBe(true);
    expect(quoteSupports('schedule', [step(5000)], '$5,000.00 per month')).toBe(false);
    expect(quoteSupports('schedule', [step(720000)], '$60,000.00 per year')).toBe(false);
    const three = '$60,000 per year; $61,800 per year; $63,654 per year';
    expect(quoteSupports('schedule', [step(60000), step(61800), step(63654)], three)).toBe(true);
    expect(quoteSupports('schedule', [step(60000), step(63654)], three)).toBe(false); // a dropped step
    expect(quoteSupports('schedule', [step(60000)], '$60,000.00 per year ($5.00 per square foot)')).toBe(true);
    const unclear = 'annual rent of $60,000.00 ($5,000.00 per month) for the first year and $61,800.00 for the second year';
    expect(quoteSupports('schedule', [step(60000)], unclear)).toBe(false);
    const firstYear = 'Monthly rent: $5,000.00 during the first year of the Term';
    expect(quoteSupports('schedule', [step(5000)], firstYear)).toBe(false);
    expect(quoteSupports('schedule', [step(5000)], '$5,000/mo. during the first year')).toBe(false);
    expect(quoteSupports('schedule', [step(60000)], '$5,000/mo. during the first year')).toBe(true);
    const perFoot = '$.50 per square foot per year, being $5,000 per month';
    expect(quoteSupports('schedule', [step(60000)], perFoot)).toBe(true);
    expect(quoteSupports('schedule', [step(5000)], perFoot)).toBe(false);
    expect(quoteSupports('schedule', [step(5000)], 'Rent: $5,000.00')).toBe(false); // a month or a year?
    expect(quoteSupports('schedule', [step(12000), step(13000)], '$1,000.00 per month')).toBe(false);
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
// own page text is a fact. Two checks, both deterministic: the quote is on a page, and the quote
// actually states the value. Failing either sends the fact to the human queue as disputed.
import type { FieldKind } from './lease-fact-fields';
import { normalizeForMatch } from './lease-page-text';

/** Every 1-indexed page holding the quote. All of them matter: the same words can be clean on one page and struck on another. */
export function findQuotePages(quote: string, pages: string[]): number[] {
  const needle = normalizeForMatch(quote);
  if (needle.length === 0) return [];
  return pages.flatMap((p, i) => (normalizeForMatch(p).includes(needle) ? [i + 1] : []));
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH_RE = '(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?';

function datesIn(text: string): Set<string> {
  const found = new Set<string>();
  const add = (y: string, m: number, d: string) =>
    found.add(`${y.length === 2 ? `20${y}` : y}-${String(m).padStart(2, '0')}-${d.padStart(2, '0')}`);
  for (const m of text.matchAll(new RegExp(`\\b${MONTH_RE} (\\d{1,2})(?:st|nd|rd|th)?,? (\\d{4})\\b`, 'g'))) {
    add(m[3]!, MONTHS.indexOf(m[1]!) + 1, m[2]!);
  }
  for (const m of text.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)? (?:day of )?${MONTH_RE},? (\\d{4})\\b`, 'g'))) {
    add(m[3]!, MONTHS.indexOf(m[2]!) + 1, m[1]!);
  }
  for (const m of text.matchAll(/\b(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})\b/g)) add(m[3]!, Number(m[1]), m[2]!);
  return found;
}

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  eighteen: 18, thirty: 30, sixty: 60, ninety: 90,
};

const NUMBER = `(?:\\d+|${Object.keys(NUMBER_WORDS).join('|')})`;
/** "nine to twelve months", "180-270 days". */
const RANGE_RE = new RegExp(`\\b${NUMBER} ?(?:to|or|and|-) ?${NUMBER}\\b`);

const WORD_VALUES: Record<string, number> = {
  ...NUMBER_WORDS, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, nineteen: 19,
  twenty: 20, forty: 40, fifty: 50, seventy: 70, eighty: 80, hundred: 100, half: NaN,
};
const ANY_WORD = `(?:${Object.keys(WORD_VALUES).join('|')})`;
const NUMBER_RUN_RE = new RegExp(`\\b${ANY_WORD}(?:(?: and |[ -])${ANY_WORD})*\\b|\\d+`, 'g');

const MISSPELLED_TENS_RE = /\b(?!(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)\b)[a-z]+ty[ -](?:one|two|three|four|five|six|seven|eight|nine)\b/;

/** "one hundred and eighty" is 180. NaN for words that are not one whole number, such as "six and one-half". */
function runValue(run: string): number {
  if (/\d/.test(run)) return Number(run);
  return run.split(/ and |[ -]/).reduce((total, word) => {
    const v = WORD_VALUES[word]!;
    if (word === 'hundred') return total >= 1 && total <= 9 ? total * 100 : NaN;
    const fits = total % 100 === 0 || (total % 10 === 0 && v < 10);
    return fits ? total + v : NaN;
  }, 0);
}

/** One end of a window, a fraction, or two numbers that differ: the quote does not state one plain period. */
function isUnclearPeriod(text: string): boolean {
  if (/(?:sooner|longer|greater) than|more then|within|during|up to|at most|maximum|exceed|in excess/.test(text)) return true;
  if (/commencing|beginning|earliest|n(?:o|ot|or) (?:before|over|prior to)\b/.test(text)) return true;
  if (/[.,/]\d|\ban? (?:day|month|year)\b|quarter|third|[\u00bc-\u00be\u2150-\u215e]/.test(text)) return true;
  // "l80 days" is a misread 180, and "fourty-five (5)" a misspelled 45.
  if (/[a-z]\d/.test(text) || MISSPELLED_TENS_RE.test(text)) return true;
  const values = new Set((text.match(NUMBER_RUN_RE) ?? []).map(runValue));
  return values.size > 1 || values.has(NaN);
}

function durationsIn(text: string): Set<string> {
  if (isUnclearPeriod(text)) return new Set();
  // A window has two ends, and a "(6)" with no unit beside it is a period this cannot read. Either way, a person decides.
  if (/more than|earlier than|between|\(\d+\)(?! (?:calendar )?(?:day|month|year))/.test(text) || RANGE_RE.test(text)) return new Set();
  const unit = '(?:calendar )?(day|month|year)s?\\b';
  const digits = [...text.matchAll(new RegExp(`(\\d+)\\)? ${unit}`, 'g'))].map((m) => `${m[1]} ${m[2]}s`);
  const words = Object.keys(NUMBER_WORDS).join('|');
  // "one hundred ninety" must not read as ninety, nor "forty five" as five.
  const re = new RegExp(`(?<!hundred |hundred and |ty |-)\\b(${words}) ${unit}`, 'g');
  return new Set([...digits, ...[...text.matchAll(re)].map((m) => `${NUMBER_WORDS[m[1]!]} ${m[2]}s`)]);
}

/** Each dollar amount with the words that follow it, up to the next one. */
function amountsIn(text: string): Array<{ amount: number; after: string }> {
  return [...text.matchAll(/\$ ?(\d[\d,]*(?:\.\d+)?|\.\d+)([^$]*)/g)].map((m) => ({
    amount: Number(m[1]!.replace(/,/g, '')),
    after: m[2]!,
  }));
}

const UNIT = 'month|mo\\b|year|yr|annu';
const PER_FOOT = /^\)? ?(?:\/ ?|per |a )?(?:rentable )?(?:sq|[pr]?sf\b)/;
const unitOf = (word: string) => (word.startsWith('mo') ? 'month' : 'year');

/** The yearly rents a quote states. "$5,000" alone could be a month or a year, so it needs its unit, or its pair:
 *  a table showing both $60,000 and $5,000 settles which is which. When the quote speaks of both months and years,
 *  only a unit directly after the amount counts: "$5,000 during the first year" may well be a monthly rent. */
function annualRentsIn(text: string): number[] {
  const amounts = amountsIn(text).filter(({ after }) => !PER_FOOT.test(after));
  const all = new Set((text.match(new RegExp(`\\b(?:${UNIT})`, 'g')) ?? []).map(unitOf));
  const only = all.size === 1 ? [...all][0] : undefined;
  return amounts.flatMap(({ amount, after }) => {
    if (amounts.some((b) => Math.abs(b.amount * 12 - amount) < 0.07)) return [amount];
    if (amounts.some((b) => Math.abs(amount * 12 - b.amount) < 0.07)) return [];
    const word = new RegExp(`^\\)? ?(?:/ ?|per |a |each |every )?(?:calendar )?(${UNIT})`).exec(after)?.[1];
    const unit = word ? unitOf(word) : only;
    // An amount with no readable unit matches nothing, so the schedule goes to a person.
    return unit === undefined ? [NaN] : [unit === 'month' ? amount * 12 : amount];
  });
}

/**
 * Whether the quote states this value. A quote holding two different dates, amounts or periods proves
 * neither, so it fails. Free-text fields are not compared: only a person can judge those.
 */
export function quoteSupports(kind: FieldKind, value: unknown, quote: string): boolean {
  const text = normalizeForMatch(quote);
  if (kind === 'date') {
    const dates = datesIn(text);
    return dates.size === 1 && dates.has(String(value));
  }
  if (kind === 'duration') {
    const { count, unit } = value as { count: number; unit: string };
    const durations = durationsIn(text);
    return durations.size === 1 && durations.has(`${count} ${unit}`);
  }
  if (kind === 'money') {
    const amounts = new Set(amountsIn(text).map((a) => a.amount));
    return amounts.size === 1 && amounts.has(value as number);
  }
  if (kind === 'schedule') {
    // Both ways: a rent the quote states but the steps leave out is a dropped rent bump.
    const annual = annualRentsIn(text);
    const steps = (value as Array<{ annualRent: number }>).map((s) => s.annualRent);
    const allIn = (some: number[], others: number[]) => some.every((a) => others.some((b) => Math.abs(a - b) < 0.07));
    return allIn(steps, annual) && allIn(annual, steps);
  }
  return true;
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `npx vitest run tests/unit/lease-quote-verify.test.ts`
Expected: PASS, 27 tests.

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
- Consumes: `callStructured` and `rosterBlock` (Task 4), `isTextless` (Task 1).
- Produces: `reviewPages(input): Promise<ReviewOutput>` · `mergeReview(textPages, reviews): ReviewedPages` where `ReviewedPages = { pages: string[]; needsHuman: number[]; signatures: 'signed' | 'incomplete' | 'none' }`.

> Every page is reviewed, not only the textless ones: a scan with a hidden OCR layer looks like typed text and still carries ink. A page the model skips or leaves unread fails the document. A struck or rewritten term, or an illegible page, sends every page of that document to a person.

- [ ] **Step 1: Write the failing test**

Create `tests/unit/lease-page-review.test.ts`:

```ts
// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { mergeReview, reviewPages, type PageReview } from '../../server/warehouse/lease-page-review';

const TYPED = `Section 4. Term. The Term commences February 1, 2024 and expires January 31, 2029. ${'Ordinary typed lease text. '.repeat(10)}`;
const STAMP = 'DocuSign Envelope ID: 1A2B3C4D-1111-2222-3333-444455556666';
const review = (page: number, over: Partial<PageReview> = {}): PageReview => ({
  page,
  textLayerComplete: true,
  blank: false,
  transcription: null,
  legible: true,
  marks: [],
  signature: 'none',
  ...over,
});
const mark = (kind: PageReview['marks'][number]['kind']) => ({
  kind,
  typedText: 'January 31, 2029',
  handwrittenText: '2027',
  initials: 2,
});

let calls = 0;
function run(pages: string[], answers: PageReview[][], confidentialScan: (t: string) => unknown = () => null) {
  calls = 0;
  const fetchImpl = (async () =>
    new Response(
      JSON.stringify({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: JSON.stringify({ pages: answers[calls++] }) }],
        usage: { input_tokens: 10, output_tokens: 1 },
      }),
      { status: 200 },
    )) as unknown as typeof fetch;
  return reviewPages({
    pages,
    apiKey: 'k',
    fetchImpl,
    confidentialScan,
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

  it('checks the whole document against the roster before the first image leaves', async () => {
    const pages = [...Array<string>(6).fill(TYPED), 'SECRET DEAL'];
    const out = await run(pages, [], (t) => t.includes('SECRET DEAL'));
    expect(out).toEqual({ ok: false, error: 'blocked: the text names a confidential deal' });
    expect(calls).toBe(0);
  });

  it('stops after the batch whose transcription names a confidential deal', async () => {
    const first = [1, 2, 3, 4, 5].map((n) => review(n, { transcription: n === 2 ? 'SECRET DEAL' : 'text' }));
    const out = await run(Array<string>(10).fill(''), [first], (t) => t.includes('SECRET DEAL'));
    expect(out).toEqual({ ok: false, error: 'blocked: the text names a confidential deal' });
    expect(calls).toBe(1);
  });

  it('stops after the batch whose handwriting names a confidential deal', async () => {
    const marks = [{ ...mark('filled_blank'), handwrittenText: 'SECRET DEAL' }];
    const first = [1, 2, 3, 4, 5].map((n) => review(n, n === 1 ? { marks } : {}));
    const out = await run(Array<string>(10).fill(TYPED), [first], (t) => t.includes('SECRET DEAL'));
    expect(out).toEqual({ ok: false, error: 'blocked: the text names a confidential deal' });
    expect(calls).toBe(1);
  });

  it('stops after the batch that holds a guaranty', async () => {
    const first = [1, 2, 3, 4, 5].map((n) => review(n, { transcription: n === 3 ? 'GUARANTY OF LEASE\nThe undersigned' : 'text' }));
    const out = await run(Array<string>(10).fill(''), [first]);
    expect(out).toMatchObject({ ok: false, error: expect.stringMatching(/page 3 looks like a guaranty/) as unknown });
    expect(calls).toBe(1);
  });

  it('stops after the batch whose handwriting names a guaranty', async () => {
    const marks = [{ ...mark('filled_blank'), handwrittenText: 'GUARANTY OF LEASE' }];
    const first = [1, 2, 3, 4, 5].map((n) => review(n, { transcription: 'text', ...(n === 5 ? { marks } : {}) }));
    const out = await run(Array<string>(10).fill(''), [first]);
    expect(out).toMatchObject({ ok: false, error: expect.stringMatching(/page 5 looks like a guaranty/) as unknown });
    expect(calls).toBe(1);
  });

  it.each([
    ['listed out of order', [2, 1, 3, 4, 5], 1, 1],
    ['with a hand mark between them', [1, 2, 3, 4, 5], 1, 1],
    ['across two batches', [1, 2, 3, 4, 5], 5, 2],
  ])('finds a confidential name split over two pages, %s', async (_name, order, split, expectedCalls) => {
    const page = (n: number) =>
      review(n, {
        transcription: n === split ? 'regarding the SECRET' : n === split + 1 ? 'DEAL terms' : 'text',
        marks: n === split ? [mark('filled_blank')] : [],
      });
    const answers = [order.map(page), [6, 7, 8, 9, 10].map(page), [11].map(page)];
    const out = await run(Array<string>(11).fill(''), answers, (t) => /SECRET\s+DEAL/.test(t));
    expect(out).toEqual({ ok: false, error: 'blocked: the text names a confidential deal' });
    expect(calls).toBe(expectedCalls);
  });

  it('finds a confidential name split between a scanned page and a typed one', async () => {
    const first = [1, 2, 3, 4, 5].map((n) => review(n, { transcription: n === 1 ? 'regarding the SECRET' : n === 2 ? null : 'text' }));
    const out = await run(['', `DEAL terms. ${TYPED}`, '', '', '', ''], [first], (t) => /SECRET\s+DEAL/.test(t));
    expect(out).toEqual({ ok: false, error: 'blocked: the text names a confidential deal' });
  });

  it.each([
    ['a page and its own hand mark', { transcription: 'regarding the SECRET', marks: [{ ...mark('filled_blank'), typedText: 'DEAL' }] }, {}, {}],
    ['a hand mark and the next page', { transcription: 'text', marks: [{ ...mark('filled_blank'), handwrittenText: 'SECRET' }] }, { transcription: 'DEAL terms' }, {}],
    ['two pages with a blank page between', { transcription: 'regarding the SECRET' }, { blank: true }, { transcription: 'DEAL terms' }],
  ])('finds a confidential name split between %s', async (_name, one, two, three) => {
    const overs = [one, two, three];
    const first = [1, 2, 3, 4, 5].map((n) => review(n, { transcription: 'text', ...overs[n - 1] }));
    if ('blank' in two) first[1] = review(2, two);
    const out = await run(['', STAMP, '', '', '', ''], [first], (t) => /SECRET\s+DEAL/.test(t));
    expect(out).toEqual({ ok: false, error: 'blocked: the text names a confidential deal' });
    expect(calls).toBe(1);
  });

  it.each([
    ['handwriting on page 5 and page 6', { handwrittenText: 'SECRET' }, 'text', [], 'DEAL terms'],
    ['page 5 and handwriting on page 6', null, 'the SECRET', [{ ...mark('filled_blank'), typedText: 'DEAL' }], 'text'],
  ])('finds a confidential name split between %s', async (_name, over, fifth, sixthMarks, sixth) => {
    const first = [1, 2, 3, 4, 5].map((n) =>
      review(n, n === 5 ? { transcription: fifth, marks: over ? [{ ...mark('filled_blank'), ...over }] : [] } : { transcription: 'text' }));
    const second = [6, 7, 8, 9, 10].map((n) => review(n, n === 6 ? { transcription: sixth, marks: sixthMarks } : { transcription: 'text' }));
    const out = await run(Array<string>(11).fill(''), [first, second], (t) => /SECRET\s+DEAL/.test(t));
    expect(out).toEqual({ ok: false, error: 'blocked: the text names a confidential deal' });
    expect(calls).toBe(2);
  });

  it('finds a confidential name split around a blank page covered in stamps', async () => {
    const first = [1, 2, 3, 4, 5].map((n) =>
      review(n, n === 2 ? { blank: true } : { transcription: n > 3 ? 'text' : null }));
    const out = await run([`${TYPED} the SECRET`, STAMP.repeat(6), `DEAL terms. ${TYPED}`, '', '', ''], [first], (t) => /SECRET\s+DEAL/.test(t));
    expect(out).toEqual({ ok: false, error: 'blocked: the text names a confidential deal' });
  });

  it('reads a typed page the review wrongly calls blank', async () => {
    const first = [1, 2, 3, 4, 5].map((n) => review(n, n === 1 ? { blank: true } : { transcription: n === 2 ? 'DEAL terms' : 'text' }));
    const out = await run([`${TYPED} the SECRET`, '', '', '', '', ''], [first], (t) => /SECRET\s+DEAL/.test(t));
    expect(out).toEqual({ ok: false, error: 'blocked: the text names a confidential deal' });
  });

  it('reads a typed page itself when its transcription comes back empty', async () => {
    const first = [1, 2, 3, 4, 5].map((n) => review(n, { transcription: n === 1 ? '' : n === 2 ? 'DEAL terms' : 'text' }));
    const out = await run([`${TYPED} the SECRET`, '', '', '', '', ''], [first], (t) => /SECRET\s+DEAL/.test(t));
    expect(out).toEqual({ ok: false, error: 'blocked: the text names a confidential deal' });
  });

  it('fails when the model skips a page', async () => {
    expect(await run([TYPED, TYPED], [[review(1)]])).toEqual({ ok: false, error: 'page review did not cover pages 1, 2' });
  });

  it.each([
    ['a scanned page', '', review(1)],
    ['a scanned page read as empty', '', review(1, { transcription: ' ' })],
    ['a scan that carries only a stamp', STAMP, review(1)],
    ['a page whose text layer is incomplete', TYPED, review(1, { textLayerComplete: false })],
  ])('fails when %s comes back untranscribed', async (_name, page, answer) => {
    expect(await run([page], [[answer]])).toEqual({ ok: false, error: 'page review left pages untranscribed: 1' });
  });

  it('accepts a page the review says is blank', async () => {
    expect((await run([''], [[review(1, { blank: true })]])).ok).toBe(true);
  });
});

describe('mergeReview', () => {
  it.each([
    ['a scan', '', {}],
    ['a stamped scan', STAMP, {}],
    ['an incomplete text layer', TYPED, { textLayerComplete: false }],
  ])('uses the transcription for %s and sends that page to a human', (_name, page, over) => {
    const out = mergeReview([TYPED, page], [review(1), review(2, { ...over, transcription: 'Rent is $1.' })]);
    expect(out).toEqual({ pages: [TYPED, 'Rent is $1.'], needsHuman: [2], signatures: 'none' });
  });

  it('keeps a hand-filled blank to its own page', () => {
    expect(mergeReview([TYPED, TYPED], [review(1), review(2, { marks: [mark('filled_blank')] })]).needsHuman).toEqual([2]);
  });

  it('keeps the known text of a short page the review calls blank', () => {
    const out = mergeReview(['The Term is extended to January 31, 2034.'], [review(1, { blank: true })]);
    expect(out).toMatchObject({ pages: ['The Term is extended to January 31, 2034.'], needsHuman: [1] });
  });

  it.each(['handwritten_change', 'strikethrough', 'other'] as const)('distrusts the whole document after a %s', (kind) => {
    const out = mergeReview([TYPED, TYPED], [review(1), review(2, { marks: [mark(kind)] })]);
    expect(out.needsHuman).toEqual([1, 2]);
    expect(out.pages[1]).toContain('"January 31, 2029" changed by hand to "2027"'); // so extraction sees it too
  });

  it('distrusts the whole document when a page is illegible or was not reviewed', () => {
    expect(mergeReview([TYPED, TYPED], [review(1), review(2, { legible: false })]).needsHuman).toEqual([1, 2]);
    expect(mergeReview([TYPED, TYPED], [review(1)]).needsHuman).toEqual([1, 2]);
  });

  it('reads signatures across pages', () => {
    const signed = review(1, { signature: 'signed' });
    expect(mergeReview([TYPED], [signed]).signatures).toBe('signed');
    expect(mergeReview([TYPED, TYPED], [signed, review(2, { signature: 'blank' })]).signatures).toBe('incomplete');
  });

  it('keeps the typed text of a Word file, for a human', () => {
    expect(mergeReview(['short'], [])).toEqual({ pages: ['short'], needsHuman: [1], signatures: 'none' });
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
import { callStructured, rosterBlock, type AiCallOptions, type AiContent, type Usage } from './lease-ai-call';
import { hasGuarantyTitle } from './lease-documents';
import { isTextless } from './lease-page-text';

const Mark = z.object({
  kind: z.enum(['strikethrough', 'handwritten_change', 'filled_blank', 'other']),
  typedText: z.string(),
  handwrittenText: z.string(),
  initials: z.number().int(),
});
const PageReview = z.object({
  page: z.number().int(),
  textLayerComplete: z.boolean(),
  blank: z.boolean(),
  transcription: z.string().nullable(),
  legible: z.boolean(),
  marks: z.array(Mark),
  signature: z.enum(['none', 'signed', 'blank', 'partial']),
});
export type PageReview = z.infer<typeof PageReview>;

const PAGE_PROPS = {
  page: { type: 'integer' },
  textLayerComplete: { type: 'boolean' },
  blank: { type: 'boolean' },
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
  'You inspect page images from a commercial lease file. Each image comes with the text layer stored in the file. Return one entry for every page shown.',
  'textLayerComplete: false if the image shows any printed lease text that the text layer lacks or garbles. A stamp or an e-signature line alone is not the page text.',
  'blank: true only if the page has no lease text at all.',
  'marks: every handwritten or hand-drawn change: struck text, text written over or beside typed text, blanks filled by hand. Give the typed text it affects, the handwritten text, and how many sets of initials are beside it. Signatures are not marks.',
  'signature: signed when every signature line on the page is signed in ink or electronically, partial when only some are, blank when none are, none when the page has no signature line.',
  'transcription: for pages listed as needing one, and for any page whose text layer is not complete, the full text exactly as printed, with struck text left out and handwritten replacements in place. Otherwise null.',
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
  // The whole document is checked before the first image leaves, not five pages at a time.
  const blocked = rosterBlock(input.pages.join('\n'), input);
  if (blocked) return { ok: false, error: blocked };

  const reviews: PageReview[] = [];
  const usage: Usage = { tokensIn: 0, tokensOut: 0 };
  for (let start = 1; start <= input.pages.length; start += PAGES_PER_CALL) {
    const numbers = input.pages.map((_, i) => i + 1).slice(start - 1, start - 1 + PAGES_PER_CALL);
    const images = await input.render(numbers);
    const content: AiContent[] = [];
    for (const n of numbers) {
      const data = images.get(n);
      if (!data) return { ok: false, error: `page ${n} could not be rendered` };
      content.push(
        { type: 'text', text: `PAGE ${n}\nTEXT LAYER:\n${input.pages[n - 1] ?? ''}` },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data } },
      );
    }
    const need = numbers.filter((n) => isTextless(input.pages[n - 1] ?? ''));
    content.push({ type: 'text', text: `Pages needing a transcription: ${need.join(', ') || 'none'}` });

    const res = await callStructured({ model: leaseQuoteModel(), system: SYSTEM, schema: SCHEMA, content }, input);
    if (!res.ok) return res;
    const parsed = z.object({ pages: z.array(PageReview) }).safeParse(res.data);
    if (!parsed.success) return { ok: false, error: 'page review returned an unexpected shape' };
    const got = parsed.data.pages.sort((a, b) => a.page - b.page);
    // A skipped page is an unreviewed page. Fail instead of treating it as clean.
    if (got.map((p) => p.page).join() !== numbers.join()) {
      return { ok: false, error: `page review did not cover pages ${numbers.join(', ')}` };
    }
    const unread = got.filter(
      (p) => (need.includes(p.page) || !p.textLayerComplete) && !p.blank && !p.transcription?.trim(),
    );
    if (unread.length > 0) {
      return { ok: false, error: `page review left pages untranscribed: ${unread.map((p) => p.page).join(', ')}` };
    }
    // A scan's words are first known here. Stop before the next images leave.
    // A name can run from one page onto the next, or into a hand mark, so every page so far is read again in four ways.
    reviews.push(...got);
    const pages = reviews.map((p) => {
      const typed = input.pages[p.page - 1] ?? '';
      const usesText = !isTextless(typed) && (p.textLayerComplete || p.blank);
      return {
        blank: p.blank,
        seen: p.transcription ?? '',
        printed: usesText ? typed : p.blank ? '' : (p.transcription ?? ''),
        marks: p.marks.flatMap((m) => [m.typedText, m.handwrittenText]),
      };
    });
    const named = [
      pages.flatMap((p) => [p.seen, ...p.marks]),
      pages.map((p) => p.printed),
      pages.map((p) => (p.blank ? '' : p.printed)), // a page of stamps must not come between the two halves
      pages.flatMap((p) => [...p.marks, p.printed]),
    ].reduce<string | null>((hit, texts) => hit ?? rosterBlock(texts.join('\n'), input), null);
    if (named) return { ok: false, error: named };
    // The person said there is no guaranty inside, but on a scan only now can that be checked.
    const guaranty = got.find((p) => [p.transcription ?? '', ...p.marks.map((m) => m.handwrittenText)].some(hasGuarantyTitle));
    if (guaranty) return { ok: false, error: `page ${guaranty.page} looks like a guaranty. Split it out and scan again` };
    usage.tokensIn += res.usage.tokensIn;
    usage.tokensOut += res.usage.tokensOut;
  }
  return { ok: true, reviews, usage };
}

export interface ReviewedPages {
  pages: string[];
  /** 1-indexed pages whose facts a human must check: read from an image or hand-marked. When any page was
   *  altered by hand, could not be read in full, or was not reviewed, that is every page: the change can
   *  override a clause that is perfectly clean elsewhere. */
  needsHuman: number[];
  signatures: 'signed' | 'incomplete' | 'none';
}

export function mergeReview(textPages: string[], reviews: PageReview[]): ReviewedPages {
  const byPage = new Map(reviews.map((r) => [r.page, r]));
  const fromImage = (text: string, r: PageReview | undefined) => isTextless(text) || r?.textLayerComplete === false;
  const distrustAll = textPages.some((_, i) => {
    const r = byPage.get(i + 1);
    return !r || !r.legible || r.marks.some((m) => m.kind !== 'filled_blank');
  });
  const states = reviews.map((r) => r.signature);
  return {
    pages: textPages.map((t, i) => {
      const r = byPage.get(i + 1);
      // With no review (a Word file) the typed text is all there is.
      if (r && fromImage(t, r)) return r.transcription?.trim() ? r.transcription : t;
      // The text layer never holds ink, so the extraction passes would miss a struck date without this note.
      const notes = (r?.marks ?? []).map((m) => `[HAND-MARKED: "${m.typedText}" changed by hand to "${m.handwrittenText}"]`);
      return [t, ...notes].join('\n');
    }),
    needsHuman: textPages.flatMap((t, i) => {
      const r = byPage.get(i + 1);
      return distrustAll || fromImage(t, r) || (r?.marks.length ?? 0) > 0 ? [i + 1] : [];
    }),
    signatures: states.some((s) => s === 'blank' || s === 'partial') ? 'incomplete' : states.includes('signed') ? 'signed' : 'none',
  };
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `npx vitest run tests/unit/lease-page-review.test.ts`
Expected: PASS, 22 tests.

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
- Consumes: `findQuotePages` and `quoteSupports` (Task 5), `appendAudit`, the `documents` and `lease_facts` tables.
- Produces: `persistFacts(db, input: PersistInput): PersistResult` · `verifyFact(db, factId, actor): void` · `correctFact(db, factId, newValue, actor): string` · `rejectFact(db, factId, actor): void` · `addFact(db, input): string` · `clearOpenObligations(db, leaseId): void`.

**Status rules (the whole point of the task):**
- value present, its quote states it, and every page holding that quote is typed and clean → `extracted`, `quote_on_page = 1`
- anything else → `disputed`, including a field an earlier run found and this one did not
- a fact becomes `verified` only through `verifyFact`, `correctFact` or `addFact` (a person), and never with an empty value
- a re-run replaces unverified facts for the same document and field, leaves verified ones alone, and does not bring back a value a person rejected
- a replaced or rejected fact can never be verified or corrected, and any change drops the lease's open obligations

- [ ] **Step 1: Write the failing test**

Create `tests/unit/lease-facts-persist.test.ts`:

```ts
// @vitest-environment node
import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../../server/warehouse/migrate';
import { addFact, correctFact, persistFacts, rejectFact, verifyFact } from '../../server/warehouse/lease-facts-persist';
import { auditTrail } from '../../server/warehouse/audit';

const PAGES = ['LEASE AGREEMENT', 'The Term expires January 31, 2029.'];
const QUOTE = 'The Term expires January 31, 2029.';

let db: Database.Database;
beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  db.prepare(
    `INSERT INTO documents (document_id, sha256, path, doc_type, lease_canonical_id, landed_at)
     VALUES ('doc-1','h1','C:/x.pdf','lease','lease-1','2026-09-17T00:00:00Z')`,
  ).run();
});

const base = {
  leaseCanonicalId: 'lease-1',
  documentId: 'doc-1',
  pages: PAGES,
  needsHuman: [] as number[],
  runId: 'run-1',
  extractorVersion: 'lease-extract-v1',
};
const expires = { values: { expiration_date: '2029-01-31' }, quotes: { expiration_date: QUOTE } };

const live = () =>
  db.prepare("SELECT value_json AS v, status, page, quote_on_page AS q FROM lease_facts WHERE status <> 'superseded'").all();
const liveId = () =>
  (db.prepare("SELECT fact_id AS id FROM lease_facts WHERE status <> 'superseded'").get() as { id: string }).id;
const openObligations = () => db.prepare("SELECT COUNT(*) AS n FROM obligations WHERE status = 'open'").get();
const addObligation = () =>
  db.prepare(
    `INSERT INTO obligations (obligation_id, lease_canonical_id, kind, responsible_party, source_fact_ids)
     VALUES ('o1','lease-1','renewal_notice','tenant','[]')`,
  ).run();

describe('persistFacts', () => {
  it('writes a verifiable fact as extracted with its resolved page', () => {
    expect(persistFacts(db, { ...base, ...expires })).toEqual({ written: 1, disputed: [] });
    expect(live()).toEqual([{ v: '"2029-01-31"', status: 'extracted', page: 2, q: 1 }]);
  });

  it.each([
    ['a quote found on no page', { values: { expiration_date: '2031-12-31' }, quotes: { expiration_date: 'The Term expires December 31, 2031.' } }],
    ['a quote that states a different value', { values: { expiration_date: '2034-01-31' }, quotes: { expiration_date: QUOTE } }],
    ['a value with no quote', { values: { expiration_date: '2029-01-31' }, quotes: {} }],
    ['a quote with no value', { values: {}, quotes: { expiration_date: QUOTE } }],
    ['a value with the wrong shape', { values: {}, quotes: {}, invalid: ['expiration_date'] }],
    ['a quote on a page that needs a human', { ...expires, needsHuman: [2] }],
  ])('disputes %s', (_name, over) => {
    expect(persistFacts(db, { ...base, ...over }).disputed).toEqual(['expiration_date']);
    expect(live()).toMatchObject([{ status: 'disputed' }]);
  });

  it('disputes a quote that is clean on one page but marked on another', () => {
    persistFacts(db, { ...base, ...expires, pages: [QUOTE, QUOTE], needsHuman: [2] });
    expect(live()).toMatchObject([{ status: 'disputed', page: 2, q: 0 }]);
  });
});

describe('re-running extraction', () => {
  it('replaces unverified facts and leaves one live row', () => {
    persistFacts(db, { ...base, ...expires });
    persistFacts(db, { ...base, ...expires });
    expect(live()).toMatchObject([{ status: 'extracted' }]);
  });

  it('never overrides a verified or corrected fact', () => {
    persistFacts(db, { ...base, ...expires });
    correctFact(db, liveId(), '2027-01-31', 'gabriel');
    expect(persistFacts(db, { ...base, ...expires }).written).toBe(0);
    expect(live()).toMatchObject([{ v: '"2027-01-31"', status: 'verified' }]);
  });

  it('does not bring back a value a person rejected, but does raise a new one', () => {
    persistFacts(db, { ...base, ...expires });
    rejectFact(db, liveId(), 'gabriel');
    persistFacts(db, { ...base, ...expires });
    expect(live()).toEqual([]);
    persistFacts(db, { ...base, values: { expiration_date: '2031-01-31' }, quotes: {} });
    expect(live()).toMatchObject([{ v: '"2031-01-31"', status: 'disputed' }]);
  });

  it('disputes a field that a later run no longer finds', () => {
    persistFacts(db, { ...base, ...expires });
    persistFacts(db, { ...base, values: {}, quotes: {} });
    expect(live()).toMatchObject([{ v: 'null', status: 'disputed' }]);
  });
});

describe('a term whose partner an amendment changes', () => {
  const DELETED = 'Section 9 (Renewal Option) is deleted in its entirety.';
  const notice = { count: 270, unit: 'days' };
  const amendment = { ...base, documentId: 'doc-2', pages: ['FIRST AMENDMENT', DELETED] };
  const deletes = { values: { renewal_options: 'deleted; none remains' }, quotes: { renewal_options: DELETED } };
  const ofAmendment = () =>
    db
      .prepare("SELECT field, value_json AS v, status, page, quote FROM lease_facts WHERE document_id = 'doc-2' AND status <> 'superseded' ORDER BY field")
      .all();
  const idOf = (field: string) =>
    db.prepare("SELECT fact_id FROM lease_facts WHERE document_id = 'doc-2' AND field = ? AND status <> 'superseded'").pluck().get(field) as string;

  beforeEach(() => {
    db.prepare("UPDATE documents SET executed = 'yes', chain_seq = 0").run();
    db.prepare(
      `INSERT INTO documents (document_id, sha256, path, doc_type, lease_canonical_id, landed_at, executed, chain_seq)
       VALUES ('doc-2','h2','C:/a.pdf','amendment','lease-1','2026-09-17T00:00:00Z','yes',1)`,
    ).run();
  });

  it('sends the notice period to a person when the option changes, with the words that changed it', () => {
    persistFacts(db, { ...base, values: { renewal_notice: notice }, quotes: {} });
    expect(persistFacts(db, { ...amendment, ...deletes }).disputed).toContain('renewal_notice');
    expect(ofAmendment()).toContainEqual({ field: 'renewal_notice', v: 'null', status: 'disputed', page: 2, quote: DELETED });
  });

  it('sends the escalation to a person when the rent steps change', () => {
    persistFacts(db, { ...base, values: { escalations: '3% a year' }, quotes: {} });
    const rent_schedule = [{ from: '2030-03-01', to: '2031-02-28', annualRent: 42000 }];
    expect(persistFacts(db, { ...amendment, values: { rent_schedule }, quotes: {} }).disputed).toContain('escalations');
  });

  it.each([
    ['no earlier document has a notice period', {}, deletes],
    ['the amendment does not touch the option', { renewal_notice: notice }, { values: { security_deposit: 1 }, quotes: {} }],
  ])('adds nothing when %s', (_name, values, change) => {
    persistFacts(db, { ...base, values, quotes: {} });
    persistFacts(db, { ...amendment, ...change });
    expect(ofAmendment()).toHaveLength(1);
  });

  it('keeps the notice period the amendment states itself', () => {
    persistFacts(db, { ...base, values: { renewal_notice: notice }, quotes: {} });
    persistFacts(db, { ...amendment, ...deletes, values: { ...deletes.values, renewal_notice: { count: 6, unit: 'months' } } });
    expect(ofAmendment()).toContainEqual(expect.objectContaining({ field: 'renewal_notice', v: '{"count":6,"unit":"months"}' }));
  });

  it('does not ask again once a person has answered or rejected it', () => {
    persistFacts(db, { ...base, values: { renewal_notice: notice }, quotes: {} });
    persistFacts(db, { ...amendment, ...deletes });
    correctFact(db, idOf('renewal_notice'), null, 'gabriel');
    persistFacts(db, { ...amendment, ...deletes });
    expect(ofAmendment()).toContainEqual(expect.objectContaining({ field: 'renewal_notice', v: 'null', status: 'verified' }));
    rejectFact(db, idOf('renewal_notice'), 'gabriel');
    persistFacts(db, { ...amendment, ...deletes });
    expect(ofAmendment()).toHaveLength(1);
  });
});

describe('decisions by a person', () => {
  it('marks a fact verified and records who did it', () => {
    persistFacts(db, { ...base, ...expires });
    const id = liveId();
    verifyFact(db, id, 'gabriel');
    expect(db.prepare('SELECT status, verified_by FROM lease_facts').get()).toEqual({ status: 'verified', verified_by: 'gabriel' });
    expect(auditTrail(db, 'lease_facts', id).map((e) => e.action)).toEqual(['verify']);
  });

  it('refuses to verify a fact with no value', () => {
    persistFacts(db, { ...base, values: {}, quotes: { expiration_date: QUOTE } });
    expect(() => verifyFact(db, liveId(), 'gabriel')).toThrow(/no value/);
  });

  it('supersedes rather than overwrites when a person corrects a value', () => {
    persistFacts(db, { ...base, ...expires });
    const original = liveId();
    const replacement = correctFact(db, original, '2029-02-28', 'gabriel');
    expect(db.prepare('SELECT status, superseded_by FROM lease_facts WHERE fact_id = ?').get(original)).toEqual({
      status: 'superseded',
      superseded_by: replacement,
    });
    expect(auditTrail(db, 'lease_facts', original).map((e) => e.action)).toEqual(['correct']);
    expect(() => correctFact(db, replacement, '02/28/2029', 'gabriel')).toThrow(/YYYY-MM-DD/);
  });

  it('refuses an id that was already replaced or rejected', () => {
    persistFacts(db, { ...base, ...expires });
    const original = liveId();
    const replacement = correctFact(db, original, '2027-01-31', 'gabriel');
    expect(() => verifyFact(db, original, 'gabriel')).toThrow(/replaced or rejected/);
    expect(() => correctFact(db, original, '2028-01-31', 'gabriel')).toThrow(/replaced or rejected/);
    rejectFact(db, replacement, 'gabriel');
    expect(live()).toEqual([]);
    expect(() => verifyFact(db, replacement, 'gabriel')).toThrow(/replaced or rejected/);
  });

  it('adds a term the extraction missed, once', () => {
    const input = { documentId: 'doc-1', field: 'expiration_date', value: '2031-01-31', page: 2, actor: 'gabriel' };
    const id = addFact(db, input);
    expect(live()).toEqual([{ v: '"2031-01-31"', status: 'verified', page: 2, q: 0 }]);
    expect(auditTrail(db, 'lease_facts', id).map((e) => e.action)).toEqual(['add']);
    expect(() => addFact(db, input)).toThrow(/already has expiration_date/);
  });

  it('drops open obligations whenever a fact changes', () => {
    const changes: Array<() => void> = [
      () => persistFacts(db, { ...base, ...expires }),
      () => verifyFact(db, liveId(), 'gabriel'),
      () => correctFact(db, liveId(), '2027-01-31', 'gabriel'),
      () => rejectFact(db, liveId(), 'gabriel'),
      () => addFact(db, { documentId: 'doc-1', field: 'guaranty', value: 'none', page: 1, actor: 'gabriel' }),
    ];
    for (const change of changes) {
      addObligation();
      change();
      expect(openObligations()).toEqual({ n: 0 });
    }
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
```

- [ ] **Step 4: Run to verify it passes**

Run: `npx vitest run tests/unit/lease-facts-persist.test.ts`
Expected: PASS, 24 tests.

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
- Consumes: types `RentStep`, `NoticePeriod` (Task 3).
- Produces: `noticeDeadline(expiration, notice): string` · `mergeSchedules(schedules): RentStep[]` · `coversThrough(steps, end): boolean` · `previousBusinessDay(iso): string` · `nextBusinessDay(iso): string` · `buildObligations(input: BuildInput): ObligationDraft[]`.

> Pure functions only — no database, no clock. Every date is an ISO `YYYY-MM-DD` string in UTC; never a local `Date` rendered to string, which silently shifts a day across time zones.

- [ ] **Step 1: Write the failing test**

Create `tests/unit/lease-obligation-dates.test.ts`:

```ts
// @vitest-environment node
import { describe, it, expect } from 'vitest';
import {
  buildObligations,
  coversThrough,
  mergeSchedules,
  nextBusinessDay,
  noticeDeadline,
  previousBusinessDay,
} from '../../server/warehouse/lease-obligation-dates';

const days = (count: number) => ({ count, unit: 'days' as const });
const months = (count: number) => ({ count, unit: 'months' as const });
const step = (from: string, to: string, annualRent: number) => ({ from, to, annualRent });

describe('noticeDeadline', () => {
  it.each([
    ['2029-01-31', days(180), '2028-08-04'],
    ['2028-03-01', days(1), '2028-02-29'],
    ['2027-01-15', days(30), '2026-12-16'],
    ['2029-01-31', months(6), '2028-07-31'], // 180 days would be four days late
    ['2028-08-31', months(6), '2028-02-29'],
    ['2027-08-31', months(6), '2027-02-28'],
    ['2028-12-31', { count: 1, unit: 'years' as const }, '2027-12-31'], // 365 days would be a day late
    ['2028-02-29', { count: 1, unit: 'years' as const }, '2027-02-28'],
  ])('%s less %o is %s', (expiration, notice, expected) => {
    expect(noticeDeadline(expiration, notice)).toBe(expected);
  });

  it('rejects a non-positive period and a malformed date', () => {
    expect(() => noticeDeadline('2029-01-31', days(0))).toThrow(/positive/);
    expect(() => noticeDeadline('01/31/2029', days(180))).toThrow(/YYYY-MM-DD/);
  });
});

describe('business days', () => {
  it('moves a weekend back for a notice and forward for a bill', () => {
    expect(previousBusinessDay('2026-09-19')).toBe('2026-09-18');
    expect(previousBusinessDay('2026-09-20')).toBe('2026-09-18');
    expect(nextBusinessDay('2026-09-19')).toBe('2026-09-21');
    expect(previousBusinessDay('2026-09-17')).toBe('2026-09-17');
  });
});

describe('mergeSchedules', () => {
  const original = [step('2024-02-01', '2026-01-31', 100), step('2026-02-01', '2029-01-31', 110)];

  it('appends an extension without losing the earlier steps', () => {
    const extension = [step('2029-02-01', '2031-01-31', 120)];
    expect(mergeSchedules([original, extension])).toEqual([...original, ...extension]);
  });

  it('replaces only the dates an amendment covers, and resumes the old rent after', () => {
    expect(mergeSchedules([original, [step('2027-01-01', '2027-06-30', 50)]])).toEqual([
      original[0],
      step('2026-02-01', '2026-12-31', 110),
      step('2027-01-01', '2027-06-30', 50),
      step('2027-07-01', '2029-01-31', 110),
    ]);
  });
});

describe('coversThrough', () => {
  const steps = [step('2024-02-01', '2026-01-31', 100), step('2026-02-01', '2029-01-31', 110)];
  it('needs the steps to reach the end date without a gap', () => {
    expect(coversThrough(steps, '2029-01-31')).toBe(true);
    expect(coversThrough(steps, '2034-01-31')).toBe(false);
    expect(coversThrough([steps[0]!, step('2026-03-01', '2029-01-31', 110)], '2029-01-31')).toBe(false);
    expect(coversThrough([], '2029-01-31')).toBe(false);
  });
});

describe('buildObligations', () => {
  const expiration = { value: '2029-01-31', factId: 'f-exp' };

  it('puts a weekend notice deadline on the Friday before', () => {
    // 179 days before 2029-01-31 is Saturday 2028-08-05.
    const facts = { expiration_date: expiration, renewal_notice: { value: days(179), factId: 'f-notice' } };
    expect(buildObligations({ facts })).toEqual([
      {
        kind: 'renewal_notice',
        responsibleParty: 'tenant',
        triggerDate: '2029-01-31',
        dueDate: '2028-08-04',
        recurrence: null,
        sourceFactIds: ['f-exp', 'f-notice'],
      },
    ]);
  });

  it('takes rent bumps from dated steps: one each, none where rent is flat', () => {
    const steps = [
      step('2024-02-01', '2025-01-31', 100),
      step('2025-02-01', '2026-01-31', 110), // a Saturday, billed on the Monday
      step('2026-02-01', '2027-01-31', 110),
    ];
    const out = buildObligations({ facts: { expiration_date: expiration }, rentSteps: { steps, factId: 'f-rent' } });
    expect(out.map((o) => [o.kind, o.triggerDate, o.dueDate, o.sourceFactIds])).toEqual([
      ['escalation', '2025-02-01', '2025-02-03', ['f-exp', 'f-rent']],
    ]);
  });

  it('never turns the free-text escalation clause into a date', () => {
    const facts = {
      commencement_date: { value: '2024-02-01', factId: 'f-com' },
      expiration_date: expiration,
      escalations: { value: '3% each anniversary', factId: 'f-esc' },
    };
    expect(buildObligations({ facts })).toEqual([]);
  });

  it('emits nothing when the required facts are absent, rather than guessing', () => {
    expect(buildObligations({ facts: {} })).toEqual([]);
    expect(buildObligations({ facts: { renewal_notice: { value: days(180), factId: 'f' } } })).toEqual([]);
  });
});
```

> An escalation due date moves **forward** to the next business day (the landlord bills on or after the step date), while a notice deadline moves **backward** (acting late is fatal). The tests pin both directions.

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
import type { NoticePeriod, RentStep } from './lease-fact-fields';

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

function addDays(iso: string, days: number): string {
  const d = parseIso(iso);
  d.setUTCDate(d.getUTCDate() + days);
  return toIso(d);
}

/** Months and years are calendar months, as a lease means them: converting to days can land days late. */
export function noticeDeadline(expiration: string, notice: NoticePeriod): string {
  if (!Number.isInteger(notice.count) || notice.count <= 0) {
    throw new Error(`notice period must be a positive integer, got: ${notice.count}`);
  }
  if (notice.unit === 'days') return addDays(expiration, -notice.count);
  const d = parseIso(expiration);
  const months = notice.unit === 'years' ? notice.count * 12 : notice.count;
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - months + 1, 0)).getUTCDate();
  return toIso(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - months, Math.min(d.getUTCDate(), lastDay))));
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

/** One schedule from several, oldest document first. A later document replaces only the dates it covers. */
export function mergeSchedules(schedules: RentStep[][]): RentStep[] {
  return schedules.reduce<RentStep[]>((current, next) => {
    const from = next.map((s) => s.from).sort()[0];
    const to = next.map((s) => s.to).sort().at(-1);
    if (!from || !to) return current;
    const kept = current.flatMap((s) => [
      ...(s.from < from ? [{ ...s, to: s.to < from ? s.to : addDays(from, -1) }] : []),
      ...(s.to > to ? [{ ...s, from: s.from > to ? s.from : addDays(to, 1) }] : []),
    ]);
    return [...kept, ...next].sort((a, b) => a.from.localeCompare(b.from));
  }, []);
}

/** Whether the steps run without a gap up to this date. If not, a rent bump may be missing. */
export function coversThrough(steps: RentStep[], end: string): boolean {
  const last = steps.at(-1);
  return last !== undefined && last.to >= end && steps.every((s, i) => i === 0 || addDays(steps[i - 1]!.to, 1) === s.from);
}

export interface FactRef {
  value: unknown;
  factId: string;
}
export interface BuildInput {
  /** The controlling, verified fact for each field. */
  facts: Record<string, FactRef>;
  /** The steps of the one document that sets the whole rent and term, in date order. Absent when there is none. */
  rentSteps?: { steps: RentStep[]; factId: string };
}
export interface ObligationDraft {
  kind: string;
  responsibleParty: 'landlord' | 'tenant' | 'shared' | 'unknown';
  triggerDate: string;
  dueDate: string;
  recurrence: string | null;
  sourceFactIds: string[];
}

export function buildObligations({ facts, rentSteps }: BuildInput): ObligationDraft[] {
  const out: ObligationDraft[] = [];
  const expiration = facts.expiration_date;
  const notice = facts.renewal_notice;
  if (!expiration) return out;
  const end = String(expiration.value);

  if (notice) {
    out.push({
      kind: 'renewal_notice',
      responsibleParty: 'tenant', // the tenant exercises; the landlord must know the window
      triggerDate: end,
      // Backward off a weekend: a notice delivered late is a notice not given.
      dueDate: previousBusinessDay(noticeDeadline(end, notice.value as NoticePeriod)),
      recurrence: null,
      sourceFactIds: [expiration.factId, notice.factId],
    });
  }

  // Rent bumps come only from dated rent steps. The escalation clause is free text, and "flat",
  // "once, in year five" and "each January 1" cannot be told apart safely by pattern matching.
  rentSteps?.steps.forEach((step, i) => {
    const previous = rentSteps.steps[i - 1];
    if (!previous || previous.annualRent === step.annualRent) return;
    out.push({
      kind: 'escalation',
      responsibleParty: 'landlord', // the landlord must bill it — this is the leakage point
      triggerDate: step.from,
      dueDate: nextBusinessDay(step.from),
      recurrence: null,
      sourceFactIds: [expiration.factId, rentSteps.factId],
    });
  });

  return out;
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `npx vitest run tests/unit/lease-obligation-dates.test.ts`
Expected: PASS, 17 tests.

- [ ] **Step 5: Commit**

```bash
git add server/warehouse/lease-obligation-dates.ts tests/unit/lease-obligation-dates.test.ts
git commit -m "feat(leases): deterministic obligation dates"
```

---

### Task 9: The pilot pipeline and its CLI

**Files:**
- Create: `server/warehouse/lease-pilot.ts`, `server/warehouse/lease-grade.ts`, `scripts/lease-pilot.ts`, `tests/unit/lease-pilot.test.ts`
- Modify: `package.json` (script `leases`), `tests/unit/warehouse-open-sites.test.ts`, `tests/unit/warehouse-writers-guard.test.ts`

**Interfaces:**
- Consumes: every module from Tasks 1–8, `withAgentRun` + `recordUsage`.
- Produces: `Manifest` · `pilotDbPath` · `scanManifest` · `extractLease` · `liveFacts` · `operativeFacts` · `documentStates` · `uncoveredFields` · `signOffDocument` · `writeObligations` · `gradeFacts` · `gradeLease`, and one command, `npm run leases -- <scan|extract|grade|queue|verify|correct|reject|add|documents|signoff|obligations>`.

- [ ] **Step 1: Write the failing test**

Create `tests/unit/lease-pilot.test.ts`:

```ts
// @vitest-environment node
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { appendFileSync, copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { runMigrations } from '../../server/warehouse/migrate';
import { addFact, correctFact, persistFacts, rejectFact, verifyFact } from '../../server/warehouse/lease-facts-persist';
import { FIELD_IDS } from '../../server/warehouse/lease-fact-fields';
import { gradeFacts, gradeLease } from '../../server/warehouse/lease-grade';
import {
  Manifest,
  documentStates,
  extractLease,
  liveFacts,
  operativeFacts,
  pilotDbPath,
  scanManifest,
  signOffDocument,
  uncoveredFields,
  writeObligations,
} from '../../server/warehouse/lease-pilot';
import { writeFixturePdf } from '../fixtures/leases/make-fixture';

const dir = mkdtempSync(join(tmpdir(), 'ora-pilot-'));
let db: Database.Database;
beforeAll(() => {
  writeFixturePdf(join(dir, 'lease.pdf'));
  // Same pages, different bytes, so each is its own document.
  for (const name of ['first-amendment.pdf', 'draft-amendment.pdf', 'other.pdf', 'changed.pdf']) copy(name);
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
});

function copy(name: string): void {
  copyFileSync(join(dir, 'lease.pdf'), join(dir, name));
  appendFileSync(join(dir, name), `% ${name}\n`);
}
type Doc = Manifest['documents'][number];
const doc = (name: string, over: Partial<Doc> = {}): Doc => ({
  path: join(dir, name),
  docType: 'lease',
  executed: 'yes',
  ...over,
});
const LEASE = doc('lease.pdf');
const AMENDMENT = doc('first-amendment.pdf', { docType: 'amendment' });
const manifest = (...documents: Doc[]): Manifest => ({ leaseCanonicalId: 'lease-1', documents });

let calls = 0;
interface Answers {
  signature?: string;
  page2?: object;
  values?: object;
  quotes?: object;
  fail?: boolean;
  page3?: object;
}
const FOUND = {
  values: {
    expiration_date: '2029-01-31',
    renewal_notice: { count: 180, unit: 'days' },
    renewal_options: 'one five-year option',
    commencement_date: '2024-02-01',
    rent_schedule: [{ from: '2024-02-01', to: '2029-01-31', annualRent: 12000 }],
  },
  quotes: {
    expiration_date: 'expires January 31, 2029',
    renewal_notice: 'one hundred eighty (180) days',
    renewal_options: 'one hundred eighty (180) days',
  },
};
/** Answers by which request it is: the page review carries images, the quote pass asks for spans. */
function api(answers: Answers = {}) {
  const { signature = 'signed', page2 = {}, page3 = {}, values = FOUND.values, quotes = FOUND.quotes, fail = false } = answers;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    calls += 1;
    if (fail) return new Response('overloaded', { status: 529 });
    const body = String(init.body);
    const page = (n: number) => ({
      page: n,
      textLayerComplete: true,
      blank: false,
      transcription: null,
      legible: true,
      marks: [],
      signature: n === 3 ? signature : 'none',
      ...(n === 2 ? page2 : {}),
      ...(n === 3 ? page3 : {}),
    });
    const answer = body.includes('"type":"image"')
      ? { pages: [1, 2, 3].map(page) }
      : body.includes('Verbatim span')
        ? quotes
        : values;
    const reply = { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(answer) }], usage: {} };
    return new Response(JSON.stringify(reply), { status: 200 });
  }) as unknown as typeof fetch;
  return { apiKey: 'k', confidentialScan: () => null, fetchImpl };
}

/** What a person does after reading: verify every fact, then sign off each extracted document. */
function approveAll(): void {
  for (const f of liveFacts(db, 'lease-1')) if (f.status !== 'verified') verifyFact(db, f.factId, 'gabriel');
  for (const d of documentStates(db, 'lease-1')) if (d.runId) signOffDocument(db, 'lease-1', d.documentId, 'gabriel');
}
const dueDates = () => db.prepare("SELECT due_date AS d FROM obligations WHERE status = 'open'").pluck().all();

describe('pilotDbPath', () => {
  it('allows only a .sqlite file inside data/lease-pilot', () => {
    expect(pilotDbPath('data/lease-pilot/pilot.sqlite', dir)).toBe(resolve(dir, 'data/lease-pilot/pilot.sqlite'));
    for (const bad of [
      undefined,
      '',
      'data/warehouse/finance.sqlite',
      'data/warehouse/finance.sqlite ',
      'data/warehouse/finance.sqlite.',
      'data/lease-pilot/../warehouse/finance.sqlite',
      'data/lease-pilot/pilot.sqlite.',
      'data/lease-pilot',
      'Z:/elsewhere/pilot.sqlite',
    ]) {
      expect(() => pilotDbPath(bad, dir), String(bad)).toThrow(/inside data\/lease-pilot/);
    }
  });
});

describe('scanManifest', () => {
  it('requires someone to state whether each document was signed', () => {
    expect(Manifest.safeParse({ leaseCanonicalId: 'l', documents: [{ path: 'a.pdf', docType: 'lease' }] }).success).toBe(false);
  });

  it('refuses a manifest that drops a document, and changes nothing', async () => {
    await scanManifest(db, manifest(LEASE));
    await expect(scanManifest(db, manifest(doc('other.pdf')))).rejects.toThrow(/no longer lists/);
    expect(db.prepare('SELECT COUNT(*) AS n FROM documents').get()).toEqual({ n: 1 });
  });

  it('refuses a lease id that could name a file elsewhere', () => {
    expect(Manifest.safeParse({ ...manifest(LEASE), leaseCanonicalId: '../warehouse/x' }).success).toBe(false);
  });

  it('refuses the same file listed twice', async () => {
    await expect(scanManifest(db, manifest(LEASE, LEASE))).rejects.toThrow(/twice/);
  });

  it('refuses a file that looks like a guaranty unless a person says none is inside', async () => {
    copy('Personal Guaranty.pdf');
    const guaranty = doc('Personal Guaranty.pdf', { docType: 'addendum' });
    await expect(scanManifest(db, manifest(LEASE, guaranty))).rejects.toThrow(/guaranty/);
    expect(await scanManifest(db, manifest(LEASE, { ...guaranty, noGuarantyInside: true }))).toEqual([]);
  });

  it('warns about a signed draft and a signed document whose terms are not read', async () => {
    const warnings = await scanManifest(db, manifest(LEASE, doc('other.pdf', { docType: 'other' })));
    expect(warnings).toEqual([expect.stringContaining('its terms are not read')]);
    const draft = join(dir, 'draft.pdf');
    writeFixturePdf(draft, ['DRAFT - FOR DISCUSSION ONLY']);
    expect(await scanManifest(db, { ...manifest(doc('draft.pdf', { noGuarantyInside: true })), leaseCanonicalId: 'lease-2' })).toEqual([
      expect.stringContaining('its text says draft'),
    ]);
  });
});

describe('extractLease', () => {
  it('sends only signed lease documents, never a guaranty or an unsigned draft', async () => {
    await scanManifest(
      db,
      manifest(LEASE, doc('draft-amendment.pdf', { docType: 'amendment', executed: 'no' }), doc('other.pdf', { docType: 'guaranty' })),
    );
    calls = 0;
    const reports = await extractLease(db, 'lease-1', api());
    expect(reports.map((r) => r.path)).toEqual([LEASE.path]);
    expect(calls).toBe(3);
  });

  it('stops when the manifest says executed but no page is signed', async () => {
    await scanManifest(db, manifest(LEASE));
    await expect(extractLease(db, 'lease-1', api({ signature: 'none' }))).rejects.toThrow(/no signed page/);
    expect(liveFacts(db, 'lease-1')).toEqual([]);
  });

  it('reports a finished document even when a later one fails', async () => {
    await scanManifest(db, manifest(LEASE, doc('other.pdf', { docType: 'amendment' })));
    const [first, second] = [api({ signature: 'partial' }), api({ signature: 'none' })];
    let sent = 0;
    const fetchImpl: typeof fetch = (...args) => (++sent <= 3 ? first : second).fetchImpl(...args);
    const seen: string[] = [];
    await expect(extractLease(db, 'lease-1', { ...first, fetchImpl }, (r) => seen.push(r.signatures))).rejects.toThrow(/no signed page/);
    expect(seen).toEqual(['incomplete']);
  });

  it('stops before extraction when a scanned page turns out to be a guaranty', async () => {
    await scanManifest(db, manifest(LEASE));
    calls = 0;
    const page3 = { textLayerComplete: false, transcription: 'GUARANTY OF LEASE AGREEMENT\nThe undersigned' };
    await expect(extractLease(db, 'lease-1', api({ page3 }))).rejects.toThrow(/page 3 looks like a guaranty/);
    expect(calls).toBe(1);
  });

  it('stops when the file changed after it was scanned', async () => {
    await scanManifest(db, manifest(doc('changed.pdf')));
    appendFileSync(join(dir, 'changed.pdf'), '% edited\n');
    await expect(extractLease(db, 'lease-1', api())).rejects.toThrow(/changed since/);
  });

  it('passes the page review and the bad shapes through to the dispute rules', async () => {
    await scanManifest(db, manifest(LEASE));
    const page2 = { marks: [{ kind: 'strikethrough', typedText: 'x', handwrittenText: '', initials: 0 }] };
    const values = { ...FOUND.values, commencement_date: '02/01/2024' };
    const [report] = await extractLease(db, 'lease-1', api({ page2, values }));
    expect(report?.disputed.sort()).toEqual(['commencement_date', 'expiration_date', 'renewal_notice', 'renewal_options', 'rent_schedule']);
  });
});

describe('writeObligations', () => {
  it('writes nothing until a person verifies the facts and signs the document off, then is safe to repeat', async () => {
    await scanManifest(db, manifest(LEASE));
    await extractLease(db, 'lease-1', api());
    const { documentId } = documentStates(db, 'lease-1')[0]!;
    expect(() => signOffDocument(db, 'lease-1', documentId, 'gabriel')).toThrow(/verify, correct or reject first/);
    for (const f of liveFacts(db, 'lease-1')) verifyFact(db, f.factId, 'gabriel');
    expect(writeObligations(db, 'lease-1')).toEqual({ written: 0, blocked: ['lease.pdf (not signed off)'], notRead: [] });

    expect(uncoveredFields(db, 'lease-1', documentId)).toHaveLength(7);
    signOffDocument(db, 'lease-1', documentId, 'gabriel');
    writeObligations(db, 'lease-1');
    expect(writeObligations(db, 'lease-1')).toEqual({ written: 1, blocked: [], notRead: [] });
    expect(dueDates()).toEqual(['2028-08-04']);
  });

  it('holds back, and withdraws, every date when an amendment was added but not read', async () => {
    await scanManifest(db, manifest(LEASE));
    await extractLease(db, 'lease-1', api());
    approveAll();
    writeObligations(db, 'lease-1');
    expect(dueDates()).toHaveLength(1);

    await scanManifest(db, manifest(LEASE, AMENDMENT));
    expect(dueDates()).toEqual([]);
    expect(writeObligations(db, 'lease-1')).toMatchObject({ written: 0, blocked: ['first-amendment.pdf (not extracted)'] });
  });

  it('holds back every date when the amendment failed to extract', async () => {
    await scanManifest(db, manifest(LEASE));
    await extractLease(db, 'lease-1', api());
    approveAll();
    await scanManifest(db, manifest(LEASE, AMENDMENT));
    await expect(extractLease(db, 'lease-1', api({ fail: true }))).rejects.toThrow(/529/);
    expect(writeObligations(db, 'lease-1').blocked).toEqual(['first-amendment.pdf (not extracted)']);
  });

  it('makes a person read an amendment the models found nothing in, and takes the term they add', async () => {
    await scanManifest(db, manifest(LEASE));
    await extractLease(db, 'lease-1', api());
    await scanManifest(db, manifest(LEASE, AMENDMENT));
    // Verified facts on the lease survive this re-run; the amendment yields nothing.
    for (const f of liveFacts(db, 'lease-1')) verifyFact(db, f.factId, 'gabriel');
    await extractLease(db, 'lease-1', api({ values: {}, quotes: {} }));
    const [lease, amendment] = documentStates(db, 'lease-1');
    signOffDocument(db, 'lease-1', lease!.documentId, 'gabriel');
    expect(writeObligations(db, 'lease-1')).toMatchObject({ written: 0, blocked: ['first-amendment.pdf (not signed off)'] });

    const value = '2031-01-31';
    addFact(db, { documentId: amendment!.documentId, field: 'expiration_date', value, page: 1, actor: 'gabriel' });
    signOffDocument(db, 'lease-1', amendment!.documentId, 'gabriel');
    writeObligations(db, 'lease-1');
    expect(dueDates()).toEqual(['2030-08-02']); // 180 days before 2031-01-31 is Sunday 2030-08-04
  });

  it('needs a new sign-off after a new extraction', async () => {
    await scanManifest(db, manifest(LEASE));
    await extractLease(db, 'lease-1', api());
    approveAll();
    await extractLease(db, 'lease-1', api());
    expect(writeObligations(db, 'lease-1').blocked).toEqual(['lease.pdf (not signed off)']);
  });

  it('needs a new sign-off after a fact is changed', async () => {
    await scanManifest(db, manifest(LEASE));
    await extractLease(db, 'lease-1', api());
    approveAll();
    correctFact(db, liveFacts(db, 'lease-1').find((f) => f.field === 'expiration_date')!.factId, '2030-01-31', 'gabriel');
    expect(writeObligations(db, 'lease-1').blocked).toEqual(['lease.pdf (not signed off)']);
  });

  it('drops a date when its fact is corrected, and ignores terms from a document later marked unsigned', async () => {
    await scanManifest(db, manifest(LEASE, AMENDMENT));
    await extractLease(db, 'lease-1', api());
    approveAll();
    writeObligations(db, 'lease-1');
    const fromAmendment = liveFacts(db, 'lease-1').find((f) => f.chainSeq === 1 && f.field === 'expiration_date')!;
    correctFact(db, fromAmendment.factId, '2035-01-31', 'gabriel');
    expect(dueDates()).toEqual([]);

    await scanManifest(db, manifest(LEASE, { ...AMENDMENT, executed: 'no' }));
    writeObligations(db, 'lease-1');
    expect(dueDates()).toEqual(['2028-08-04']);
  });

  it('does not reopen an obligation that was waived', async () => {
    await scanManifest(db, manifest(LEASE));
    await extractLease(db, 'lease-1', api());
    approveAll();
    writeObligations(db, 'lease-1');
    db.prepare("UPDATE obligations SET status = 'waived'").run();
    expect(writeObligations(db, 'lease-1').written).toBe(0);
  });

  it('names the signed documents it did not read', async () => {
    await scanManifest(db, manifest(LEASE, doc('other.pdf', { docType: 'estoppel' })));
    await extractLease(db, 'lease-1', api());
    approveAll();
    expect(writeObligations(db, 'lease-1')).toEqual({ written: 1, blocked: [], notRead: ['other.pdf (estoppel)'] });
  });
});

describe('dates that must be held back', () => {
  type Terms = Record<string, unknown>;
  const step = (from: string, to: string, annualRent: number) => ({ from, to, annualRent });
  const STEPS = [step('2024-02-01', '2026-01-31', 100), step('2026-02-01', '2029-01-31', 110)];
  const FLAT = [step('2024-02-01', '2029-01-31', 100)];
  const TERM = { commencement_date: '2024-02-01', expiration_date: '2029-01-31', rent_schedule: FLAT };
  const BASE = { ...TERM, renewal_options: 'one option', renewal_notice: { count: 180, unit: 'days' } };

  const CHAIN = [LEASE, AMENDMENT, doc('other.pdf', { docType: 'amendment' })];

  /** A chain, oldest document first, with exactly these verified terms. */
  async function decide(...documents: Terms[]) {
    await scanManifest(db, manifest(...CHAIN.slice(0, documents.length)));
    await extractLease(db, 'lease-1', api({ values: {}, quotes: {} }));
    documentStates(db, 'lease-1').forEach(({ documentId }, i) => {
      for (const [field, value] of Object.entries(documents[i] ?? {})) {
        if (value !== undefined) addFact(db, { documentId, field, value, page: 1, actor: 'gabriel' });
      }
    });
    approveAll();
    const { blocked } = writeObligations(db, 'lease-1');
    const dates = db.prepare("SELECT kind || ' ' || trigger_date FROM obligations ORDER BY trigger_date, kind").pluck().all();
    return { dates, blocked };
  }

  const EXTENSION = { expiration_date: '2031-01-31', rent_schedule: [step('2029-02-01', '2031-01-31', 130)] };
  const NOTICE = ['renewal_notice 2029-01-31'];
  const JUNE = '4% every June 1 from June 1, 2025, replacing all prior increases';

  it.each<[string, Terms[], string[]]>([
    ['a complete lease', [{ ...BASE, rent_schedule: STEPS, escalations: 'steps' }], ['escalation 2026-02-01', ...NOTICE]],
    ['a flat lease', [BASE], NOTICE],
    ['an option restated with a new period', [{ ...BASE, rent_schedule: STEPS }, { renewal_options: 'two options', renewal_notice: { count: 6, unit: 'months' } }], ['escalation 2026-02-01', ...NOTICE]],
  ])('writes the dates of %s', async (_name, documents, dates) => {
    expect(await decide(...documents)).toEqual({ dates, blocked: [] });
  });

  it.each<[string, Terms[], string]>([
    ['there is no expiration date', [{ ...BASE, expiration_date: undefined }], 'no expiration date'],
    ['an amendment changes the expiration in a form that cannot be entered', [BASE, { expiration_date: null }], 'could not be entered'],
    ['an amendment changes the rent in a form that cannot be entered', [BASE, { rent_schedule: null }], 'may extend the term'],
    ['a later document moves the commencement only', [{ ...BASE, rent_schedule: STEPS }, { commencement_date: '2024-06-01' }], 'but not the expiration'],
    ['it moves the commencement and restates the steps, but not the expiration', [{ ...BASE, rent_schedule: STEPS }, { commencement_date: '2023-11-01', rent_schedule: [step('2023-11-01', '2025-10-31', 100), step('2025-11-01', '2028-10-31', 110)] }], 'but not the expiration'],
    ['an amendment has steps past the expiration', [{ ...BASE, rent_schedule: STEPS }, { rent_schedule: EXTENSION.rent_schedule }], 'run past the recorded expiration'],
    ['the lease itself has steps past its expiration', [{ ...BASE, rent_schedule: [step('2024-02-01', '2030-01-31', 100)] }], 'run past the recorded expiration'],
  ])('holds back every date when %s', async (_name, documents, reason) => {
    expect(await decide(...documents)).toEqual({ dates: [], blocked: [expect.stringContaining(reason)] });
  });

  const BY_HAND = 'more than one document sets the rent';
  const STEPPED = { ...BASE, rent_schedule: STEPS };
  const MOVED = { commencement_date: '2025-06-01', expiration_date: '2030-05-31' };
  it.each<[string, Terms[], string[], string]>([
    ['an amendment changes the escalation in words', [STEPPED, { escalations: JUNE }], NOTICE, BY_HAND],
    ['an amendment changes one year of rent', [STEPPED, { rent_schedule: [step('2025-01-01', '2025-05-31', 105)] }], NOTICE, BY_HAND],
    ['an extension has its own steps', [{ ...STEPPED, escalations: 'steps' }, EXTENSION], ['renewal_notice 2031-01-31'], BY_HAND],
    ['an extension has no rent steps', [STEPPED, { expiration_date: '2034-01-31' }], ['renewal_notice 2034-01-31'], BY_HAND],
    ['an extension follows a flat lease with an escalation', [{ ...BASE, escalations: '3% each January 1' }, EXTENSION], ['renewal_notice 2031-01-31'], BY_HAND],
    ['an extension follows a change to the escalation', [BASE, { escalations: JUNE }, EXTENSION], ['renewal_notice 2031-01-31'], BY_HAND],
    ['an amendment moves the term and restates all the rent', [STEPPED, { ...MOVED, rent_schedule: [step('2025-06-01', '2027-05-31', 105), step('2027-06-01', '2030-05-31', 115)] }], ['renewal_notice 2030-05-31'], BY_HAND],
    ['an amendment cuts the term short of the only bump', [{ ...STEPPED, escalations: '3% a year' }, { expiration_date: '2025-12-31' }], ['renewal_notice 2025-12-31'], BY_HAND],
    ['the steps start before commencement', [{ ...STEPPED, commencement_date: '2024-06-01' }], NOTICE, 'do not start on the commencement'],
    ['the steps stop before expiration', [{ ...BASE, rent_schedule: [STEPS[0]] }], NOTICE, 'do not run through'],
    ['the lease states its rent in a form that cannot be entered', [{ ...BASE, rent_schedule: null }], NOTICE, 'could not be entered'],
    ['an amendment states the notice as a fixed date', [BASE, { renewal_notice: null }], [], 'could not be entered'],
    ['a flat rent comes with an escalation', [{ ...BASE, escalations: '3% on each anniversary' }], NOTICE, 'never change'],
    ['the steps start after commencement', [{ ...BASE, rent_schedule: [STEPS[1]] }], NOTICE, 'do not start on the commencement'],
    ['there are no rent steps at all', [{ ...BASE, rent_schedule: undefined }], NOTICE, 'no dated rent steps'],
    ['there is no commencement date', [{ ...BASE, commencement_date: undefined }], NOTICE, 'no commencement date'],
    ['an option has no notice period', [{ ...TERM, renewal_options: 'one option' }], [], 'no notice period recorded'],
    ['a notice period has no option', [{ ...TERM, renewal_notice: BASE.renewal_notice }], [], 'no option recorded'],
    ['neither is recorded', [TERM], [], 'confirm there is none'],
    ['an amendment deletes the option', [BASE, { renewal_options: 'all options deleted' }], [], 'later document changes the option'],
  ])('holds back the date in doubt when %s', async (_name, documents, dates, reason) => {
    expect(await decide(...documents)).toEqual({ dates, blocked: [expect.stringContaining(reason)] });
  });

  it.each([
    ['expiration_date', '2031-01-31', [], 'all dates (an expiration date was rejected'],
    ['renewal_notice', { count: 6, unit: 'months' }, ['escalation 2026-02-01'], 'renewal notice (an option or notice period was rejected'],
    ['renewal_options', 'option deleted', ['escalation 2026-02-01'], 'renewal notice (an option or notice period was rejected'],
    ['commencement_date', '2024-06-01', [], 'all dates (a later document moves the commencement'],
    ['rent_schedule', EXTENSION.rent_schedule, [], 'all dates (a later rent table was rejected'],
    ['escalations', JUNE, NOTICE, 'rent bumps (more than one document'],
  ])('does not bring the older term back when a person rejects an amendment\'s %s', async (field, value, dates, reason) => {
    await decide(STEPPED, { [field]: value });
    rejectFact(db, liveFacts(db, 'lease-1').find((f) => f.chainSeq === 1)!.factId, 'gabriel');
    approveAll();
    const { blocked } = writeObligations(db, 'lease-1');
    expect(blocked).toEqual([expect.stringContaining(reason)]);
    expect(db.prepare("SELECT kind || ' ' || trigger_date FROM obligations ORDER BY trigger_date").pluck().all()).toEqual(dates);
  });

  it('says so when a person rejects the only escalation on a flat lease', async () => {
    await decide({ ...BASE, escalations: '3%' });
    rejectFact(db, liveFacts(db, 'lease-1').find((f) => f.field === 'escalations')!.factId, 'gabriel');
    approveAll();
    expect(writeObligations(db, 'lease-1').blocked).toEqual([expect.stringContaining('or was rejected, but the rent steps never change')]);
  });

  it('holds back every date when a late extraction adds an unverified fact after the sign-off', async () => {
    expect((await decide(BASE)).dates).toEqual(NOTICE);
    const { documentId, runId } = documentStates(db, 'lease-1')[0]!;
    persistFacts(db, {
      leaseCanonicalId: 'lease-1', documentId, pages: ['x'], values: { escalations: '3%' }, quotes: {},
      needsHuman: [], runId: runId!, extractorVersion: 'v',
    });
    expect(writeObligations(db, 'lease-1')).toEqual({ written: 0, blocked: ['all dates (escalations is not verified)'], notRead: [] });
  });
});

const row = (field: string, value: unknown, status: string, chainSeq = 0) => ({
  factId: `${field}-${chainSeq}`,
  documentId: `doc-${chainSeq}`,
  field,
  valueJson: JSON.stringify(value),
  status,
  chainSeq,
});

describe('operativeFacts', () => {
  const original = row('expiration_date', '2029-01-31', 'verified');

  it('lets the amendment control', () => {
    const out = operativeFacts([row('expiration_date', '2031-01-31', 'verified', 1), original]);
    expect(out.facts.expiration_date?.value).toBe('2031-01-31');
  });

  it('blocks the field when the amendment is unverified instead of using the old date', () => {
    const out = operativeFacts([original, row('expiration_date', '2031-01-31', 'disputed', 1)]);
    expect(out).toMatchObject({ facts: {}, blocked: ['expiration_date'] });
  });
});

describe('grading', () => {
  const grade = (expected: Record<string, unknown>, rows: ReturnType<typeof row>[], documentIds = rows.map((r) => r.documentId)) =>
    gradeFacts(expected, rows, documentIds);
  const gold = (over: object = {}): Record<string, unknown> => ({ ...Object.fromEntries(FIELD_IDS.map((f) => [f, null])), ...over });

  it('separates a wrong value the pipeline flagged from one it did not', () => {
    const grades = grade(
      gold({ expiration_date: '2027-05-31', commencement_date: '2024-02-01', security_deposit: 5000, escalations: '3% a year', guaranty: 'yes' }),
      [
        row('expiration_date', '2030-05-31', 'extracted'),
        row('commencement_date', '2024-01-01', 'disputed'),
        row('escalations', '3% annually', 'extracted'),
        row('guaranty', null, 'disputed'),
        row('rofr_rofo', 'Tenant has a ROFR', 'extracted'),
      ],
    );
    expect(Object.fromEntries(Object.entries(grades).map(([f, g]) => [f, `${g.verdict}${g.flagged ? ' flagged' : ''}`]))).toMatchObject({
      expiration_date: 'wrong',
      commencement_date: 'wrong flagged',
      security_deposit: 'missing',
      escalations: 'grade_by_hand',
      guaranty: 'missing flagged',
      rofr_rofo: 'invented',
      termination_rights: 'correct',
    });
  });

  it('compares the rent in force after amendments, whatever the key order', () => {
    const a = { from: '2024-02-01', to: '2029-01-31', annualRent: 100 };
    const b = { from: '2029-02-01', to: '2031-01-31', annualRent: 120 };
    const reordered = [a, b].map(({ from, to, annualRent }) => ({ annualRent, to, from }));
    const rows = [row('rent_schedule', [a], 'extracted'), row('rent_schedule', [b], 'extracted', 1)];
    expect(grade(gold({ rent_schedule: reordered }), rows).rent_schedule?.verdict).toBe('correct');
  });

  it('does not let a flagged amendment excuse an unflagged wrong schedule', () => {
    const wrong = { from: '2024-02-01', to: '2029-01-31', annualRent: 1 };
    const right = { from: '2029-02-01', to: '2031-01-31', annualRent: 120 };
    const rows = [row('rent_schedule', [wrong], 'extracted'), row('rent_schedule', [right], 'disputed', 1)];
    const expected = gold({ rent_schedule: [{ ...wrong, annualRent: 100 }, right] });
    expect(grade(expected, rows).rent_schedule).toMatchObject({ verdict: 'wrong', flagged: false });
  });

  it('cuts older rent steps to a term a later document moved', () => {
    const old = { from: '2024-02-01', to: '2029-01-31', annualRent: 100 };
    const restated = { from: '2024-06-01', to: '2029-05-31', annualRent: 105 };
    const moved = { commencement_date: '2024-06-01', expiration_date: '2029-05-31' };
    const rows = [
      row('rent_schedule', [old], 'extracted'),
      row('commencement_date', moved.commencement_date, 'extracted', 1),
      row('rent_schedule', [restated], 'extracted', 1),
    ];
    expect(grade(gold({ ...moved, rent_schedule: [restated] }), rows).rent_schedule?.verdict).toBe('correct');
    // Steps outside the term in the document that sets it are still an error.
    const early = [row('commencement_date', '2024-06-01', 'extracted'), row('rent_schedule', [old], 'extracted')];
    expect(grade(gold({ ...moved, rent_schedule: [restated] }), early).rent_schedule?.verdict).toBe('wrong');
  });

  it('grades the rent of a renewal amendment as missing when only its dates were read', () => {
    const rows = [
      row('rent_schedule', [{ from: '2024-02-01', to: '2029-01-31', annualRent: 100 }], 'extracted'),
      row('commencement_date', '2029-02-01', 'extracted', 1),
      row('expiration_date', '2034-01-31', 'extracted', 1),
    ];
    const moved = { commencement_date: '2029-02-01', expiration_date: '2034-01-31' };
    const rent = [{ from: '2029-02-01', to: '2034-01-31', annualRent: 120 }];
    expect(grade(gold({ ...moved, rent_schedule: rent }), rows).rent_schedule).toMatchObject({ verdict: 'missing', flagged: false });
    expect(grade(gold(moved), rows).rent_schedule?.verdict).toBe('correct');
  });

  it('does not count an error as flagged when a later document that recorded nothing may be the cause', () => {
    const chain = ['doc-0', 'doc-1'];
    const want = gold({ expiration_date: '2031-01-31', rent_schedule: [{ from: '2024-02-01', to: '2031-01-31', annualRent: 100 }] });
    const lease = [
      row('expiration_date', '2029-01-31', 'disputed'),
      row('rent_schedule', [{ from: '2024-02-01', to: '2029-01-31', annualRent: 100 }], 'disputed'),
    ];
    const silent = grade(want, lease, chain);
    expect([silent.expiration_date?.flagged, silent.rent_schedule?.flagged]).toEqual(['check', 'check']);
    expect(grade(want, lease, ['doc-0']).expiration_date?.flagged).toBe(true);
    // The extension's rent was flagged; the lease's own was missed without a word.
    const extension = row('rent_schedule', [{ from: '2029-02-01', to: '2031-01-31', annualRent: 100 }], 'disputed', 1);
    expect(grade(want, [extension], chain).rent_schedule).toMatchObject({ verdict: 'wrong', flagged: 'check' });
    const read = [...lease, row('expiration_date', '2030-01-31', 'disputed', 1)];
    expect(grade(want, read, chain).expiration_date).toMatchObject({ verdict: 'wrong', flagged: true });
  });

  it('grades a zero deposit as a value, not as nothing', () => {
    const rows = [row('security_deposit', 0, 'extracted')];
    expect(grade(gold(), rows).security_deposit).toMatchObject({ verdict: 'invented', flagged: false });
    expect(grade(gold({ security_deposit: 0 }), rows).security_deposit?.verdict).toBe('correct');
  });

  it('reports an invented schedule even when a later document has none', () => {
    const rows = [row('rent_schedule', [{ from: '2024-02-01', to: '2029-01-31', annualRent: 9 }], 'extracted'), row('rent_schedule', null, 'disputed', 1)];
    expect(grade(gold(), rows).rent_schedule).toMatchObject({ verdict: 'invented', flagged: false });
  });

  it('flags the notice period and escalation an amendment leaves behind, and dates come back only if a person restates them', async () => {
    await scanManifest(db, manifest(LEASE));
    await extractLease(db, 'lease-1', api({ values: { ...FOUND.values, escalations: '3% a year' } }));
    for (const f of liveFacts(db, 'lease-1')) verifyFact(db, f.factId, 'gabriel');
    await scanManifest(db, manifest(LEASE, AMENDMENT));
    const values = {
      renewal_options: 'deleted; none remains',
      expiration_date: '2031-01-31',
      rent_schedule: [{ from: '2029-02-01', to: '2031-01-31', annualRent: 13000 }],
    };
    const reports = await extractLease(db, 'lease-1', api({ values, quotes: {} }));
    expect(reports.at(-1)!.disputed).toEqual(expect.arrayContaining(['renewal_notice', 'escalations']));
    const ids = documentStates(db, 'lease-1').map((d) => d.documentId);
    const graded = gradeFacts(gold({ escalations: 'fixed steps' }), liveFacts(db, 'lease-1'), ids);
    expect(graded.renewal_notice).toMatchObject({ flagged: true });
    expect(graded.escalations).toMatchObject({ flagged: true });

    const asked = () => liveFacts(db, 'lease-1').find((f) => f.chainSeq === 1 && f.field === 'renewal_notice')!.factId;
    correctFact(db, liveFacts(db, 'lease-1').find((f) => f.chainSeq === 1 && f.field === 'escalations')!.factId, 'fixed steps', 'gabriel');
    correctFact(db, asked(), null, 'gabriel');
    approveAll();
    expect(writeObligations(db, 'lease-1')).toMatchObject({ written: 0 });
    correctFact(db, asked(), { count: 180, unit: 'days' }, 'gabriel');
    approveAll();
    expect(writeObligations(db, 'lease-1')).toMatchObject({ written: 1 });
    expect(dueDates()).toEqual(['2030-08-02']);
  });

  it('refuses a gold set with a missing or misspelled field, or a bad value', () => {
    expect(() => grade({ expiration_date: null }, [])).toThrow(/exactly these fields/);
    expect(() => grade(gold({ expiration_dat: null }), [])).toThrow(/exactly these fields/);
    expect(() => grade(gold({ expiration_date: '1/31/2029' }), [])).toThrow(/YYYY-MM-DD/);
  });

  it('refuses a lease that was not fully extracted, or that a person already touched', async () => {
    expect(() => gradeLease(db, 'lease-typo', gold())).toThrow(/extract every document/);
    await scanManifest(db, manifest(LEASE));
    expect(() => gradeLease(db, 'lease-1', gold())).toThrow(/extract every document/);
    await extractLease(db, 'lease-1', api());
    expect(gradeLease(db, 'lease-1', gold({ expiration_date: '2029-01-31' })).expiration_date?.verdict).toBe('correct');
    verifyFact(db, liveFacts(db, 'lease-1')[0]!.factId, 'gabriel');
    expect(() => gradeLease(db, 'lease-1', gold())).toThrow(/grade the person/);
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
import { appendAudit } from './audit';
import type { AiCallOptions } from './lease-ai-call';
import { READ_TYPES, hasDraftMarker, mayHoldGuaranty, registerDocument, sha256File } from './lease-documents';
import { extractQuotes } from './lease-extract-quotes';
import { EXTRACTOR_VERSION, extractFields } from './lease-extract-structured';
import { FIELD_IDS, type RentStep } from './lease-fact-fields';
import { clearOpenObligations, persistFacts } from './lease-facts-persist';
import { buildObligations, coversThrough, mergeSchedules, type FactRef } from './lease-obligation-dates';
import { mergeReview, reviewPages, type PageReview } from './lease-page-review';
import { extractPageTexts, renderPdfPages } from './lease-page-text';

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

export async function scanManifest(db: WarehouseDb, manifest: Manifest): Promise<string[]> {
  const warnings: string[] = [];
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
    read.push({ ...doc, sha256: sha256File(doc.path), pageCount: pages.length });
  }

  const hashes = new Set(read.map((d) => d.sha256));
  if (hashes.size !== read.length) throw new Error('the manifest lists the same file twice');
  const registered = db
    .prepare('SELECT sha256 FROM documents WHERE lease_canonical_id = ?')
    .all(manifest.leaseCanonicalId) as Array<{ sha256: string }>;
  if (registered.some((r) => !hashes.has(r.sha256))) {
    throw new Error('this lease has documents registered that the manifest no longer lists: start from a fresh scratch file');
  }

  db.transaction(() => {
    read.forEach((doc, chainSeq) =>
      registerDocument(db, { ...doc, leaseCanonicalId: manifest.leaseCanonicalId, chainSeq }),
    );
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
    const meta = {
      pipeline: PIPELINE,
      model: `${leaseExtractModel()}+${leaseQuoteModel()}`,
      promptVersion: EXTRACTOR_VERSION,
      inputSha256: doc.sha256,
    };
    await withAgentRun(db, meta, async (runId) => {
      const isPdf = extname(doc.path).toLowerCase() === '.pdf';
      const review = isPdf
        ? await reviewPages({ ...opts, pages: text, render: (n) => renderPdfPages(doc.path, n) })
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
```

Create `server/warehouse/lease-grade.ts`:

```ts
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
```

- [ ] **Step 4: Implement the CLI**

Create `scripts/lease-pilot.ts`:

```ts
/**
 * Track 3 pilot CLI. Lease files are read-only inputs (Invariant 5); WAREHOUSE_DB must be a file in data/lease-pilot/.
 *
 *   npm run leases -- scan        --manifest <file>      register one reviewed lease chain
 *   npm run leases -- extract     --lease <id>           page review + both passes; needs ANTHROPIC_API_KEY
 *   npm run leases -- grade       --gold <file>          score against the hand-read gold set, BEFORE verifying
 *   npm run leases -- queue       --lease <id>           facts waiting for a human
 *   npm run leases -- verify      --fact <id> --actor <name>
 *   npm run leases -- correct     --fact <id> --actor <name> --value '<json>'
 *                                  --value null: the document ends this term, or changes it in a form that cannot be entered
 *   npm run leases -- reject      --fact <id> --actor <name>
 *   npm run leases -- add         --document <id> --field <field> --value '<json>' --page <n> --actor <name>
 *                                  --value null: as for correct
 *   npm run leases -- documents   --lease <id>           which documents are extracted and signed off
 *   npm run leases -- signoff     --lease <id> --document <id> --actor <name> [--confirm yes]
 *   npm run leases -- obligations --lease <id>           dates, once every document is signed off
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { renameSyncWithRetry } from '../server/lib/rename-retry';
import { loadEnvFile } from '../server/load-env';
import { openWarehouse } from '../server/warehouse/db';
import { addFact, correctFact, rejectFact, verifyFact } from '../server/warehouse/lease-facts-persist';
import { gradeLease } from '../server/warehouse/lease-grade';
import {
  Manifest,
  documentStates,
  extractLease,
  pilotDbPath,
  scanManifest,
  signOffDocument,
  uncoveredFields,
  writeObligations,
  type DocumentReport,
} from '../server/warehouse/lease-pilot';

function need(name: string): string {
  const i = process.argv.indexOf(`--${name}`);
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  if (!v) throw new Error(`missing --${name}`);
  return v;
}
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));

loadEnvFile();
mkdirSync(join('data', 'lease-pilot'), { recursive: true }); // /data/ is gitignored: this holds real lease terms
const db = openWarehouse(pilotDbPath(process.env.WAREHOUSE_DB));
try {
  const command = process.argv[2];
  if (command === 'scan') {
    const manifest = Manifest.parse(readJson(need('manifest')));
    for (const w of await scanManifest(db, manifest)) console.warn(`CHECK  ${w}`);
    console.log(`${manifest.documents.length} document(s) registered for ${manifest.leaseCanonicalId}`);
  } else if (command === 'extract') {
    const lease = need('lease');
    const file = join('data', 'lease-pilot', `${lease}.review.json`);
    // Read first, so a damaged file stops the run before any paid call. Documents no longer registered are dropped.
    const registered = new Set(documentStates(db, lease).map((d) => d.path));
    let reports = existsSync(file) ? (readJson(file) as DocumentReport[]).filter((o) => registered.has(o.path)) : [];
    await extractLease(db, lease, {}, (r) => {
      // Keep the other documents' reports: this run may stop before it reaches them.
      reports = [...reports.filter((o) => o.path !== r.path), r];
      writeFileSync(`${file}.tmp`, JSON.stringify(reports, null, 2));
      renameSyncWithRetry(`${file}.tmp`, file);
      const marks = r.reviews.reduce((n, p) => n + p.marks.length, 0);
      console.log(r.path);
      console.log(`  signatures: ${r.signatures}  hand marks: ${marks}  needs a human: ${r.disputed.join(', ') || 'nothing'}`);
    });
  } else if (command === 'grade') {
    const gold = readJson(need('gold')) as {
      leases: Array<{ leaseCanonicalId: string; expected: Record<string, unknown> }>;
    };
    for (const lease of gold.leases) {
      const runs = Math.max(0, ...documentStates(db, lease.leaseCanonicalId).map((d) => d.runs));
      console.log(`${lease.leaseCanonicalId}${runs > 1 ? `  CHECK: graded after ${runs} extractions, not the first` : ''}`);
      for (const [field, g] of Object.entries(gradeLease(db, lease.leaseCanonicalId, lease.expected))) {
        console.log(`  ${field.padEnd(24)} ${g.verdict.padEnd(14)} ${{ true: 'flagged', false: 'NOT flagged', check: 'CHECK' }[`${g.flagged}`]}`);
        if (g.verdict === 'correct') continue;
        if (g.flagged === 'check') console.log('    another document recorded nothing here: if it sets or changes this term, count this as NOT flagged');
        console.log(`    expected ${JSON.stringify(lease.expected[field])}`);
        console.log(`    got      ${JSON.stringify(g.got)}`);
      }
    }
  } else if (command === 'queue') {
    console.table(
      db
        .prepare(
          `SELECT f.fact_id, d.document_id, f.field, f.value_json, f.page, f.quote, f.status, d.path FROM lease_facts f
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
    console.log(correctFact(db, need('fact'), JSON.parse(need('value')), need('actor')));
  } else if (command === 'add') {
    const page = Number(need('page'));
    const value = JSON.parse(need('value')) as unknown;
    console.log(addFact(db, { documentId: need('document'), field: need('field'), value, page, actor: need('actor') }));
  } else if (command === 'documents') {
    console.table(documentStates(db, need('lease')));
  } else if (command === 'signoff') {
    const [lease, document, actor] = [need('lease'), need('document'), need('actor')];
    console.log(`Nothing recorded from this document for: ${uncoveredFields(db, lease, document).join(', ') || 'no field'}`);
    if (process.argv.includes('--confirm') && need('confirm') === 'yes') {
      signOffDocument(db, lease, document, actor);
      console.log('signed off');
    } else {
      console.log('If the document does set or change one of these, use "add" (--value null if it ends the term or cannot be entered). If not, repeat with --confirm yes.');
    }
  } else if (command === 'obligations') {
    const { written, blocked, notRead } = writeObligations(db, need('lease'));
    console.log(`${written} obligation(s) written`);
    for (const b of blocked) console.log(`  HELD BACK  ${b}`);
    for (const d of notRead) console.log(`  NOT READ   ${d}: if it changes the lease, fix its type in the manifest`);
  } else {
    throw new Error('usage: npm run leases -- scan|extract|grade|queue|verify|correct|reject|add|documents|signoff|obligations');
  }
} finally {
  db.close();
}
```

In `package.json`, after `"warehouse:import-pca"`:

```json
    "leases": "tsx scripts/lease-pilot.ts",
```

Two repo guards list every script that opens a warehouse for writing. Add `scripts/lease-pilot.ts` to `ALLOWED_MIGRATING_OPENS` in `warehouse-open-sites.test.ts` and to `ALLOWED` in `warehouse-writers-guard.test.ts`, with the reason: it opens only a scratch file inside `data/lease-pilot/`.

- [ ] **Step 5: Run to verify it passes**

Run: `npx vitest run tests/unit/lease-pilot.test.ts tests/unit/warehouse-open-sites.test.ts tests/unit/warehouse-writers-guard.test.ts`
Expected: PASS; in the first file, 73 tests.

- [ ] **Step 6: Run the full gate and commit**

```bash
npm run gate
git add server/warehouse/lease-pilot.ts server/warehouse/lease-grade.ts scripts/lease-pilot.ts tests/unit/lease-pilot.test.ts tests/unit/warehouse-open-sites.test.ts tests/unit/warehouse-writers-guard.test.ts package.json
git commit -m "feat(leases): five-lease pilot pipeline and CLI"
```

- [ ] **Step 7: Adversarial review**

This code decides legal deadlines and writes shared tables, so it needs an adversarial refute pass (Opus 5.5 or better) before any real lease is run and again before merge. Status 2026-12-14: an independent reviewer passed the code on its fourth round, then three runs of the required `refute-financial-change` workflow (`wf_fb759fba-94d`, `wf_edea800c-bc7`, `wf_74d0ce82-377`) found more ways to write a wrong date or miss one silently, most of them in rent bumps on amended leases. Automatic bumps were then narrowed to leases where one document sets the whole rent and term, and the rest was fixed and tested. The third run found nothing above medium severity; its six findings were fixed afterwards and checked by a separate reviewer, not by the workflow. Do not run a real lease until that workflow has passed on the fixed code.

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
    { "path": "C:/path/to/Lease.pdf", "docType": "lease", "executed": "yes", "noGuarantyInside": true },
    { "path": "C:/path/to/First Amendment.pdf", "docType": "amendment", "executed": "yes" },
    { "path": "C:/path/to/Second Amendment DRAFT.pdf", "docType": "amendment", "executed": "no" }
  ]
}
```

- [ ] **Step 3: Gabriel reads the five leases and fills the gold set (about 2 hours)**

**Before seeing any pipeline output**, or the answers will drift toward it. Record the operative value after all amendments. `null` means the lease has no such term. Use the Task 3 shapes (ISO dates, annual rent, the notice in the lease's own unit). All twelve fields must be there, `null` included, or grading refuses. `rent_schedule` is the rent in force after every amendment, cut to the current commencement and expiration. Note each hand mark that changes a term, for Step 5.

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
        "renewal_notice": { "count": 180, "unit": "days" },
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

Run one made-up lease through `extract` first. The live API request has only been tested against a stand-in.

```bash
export WAREHOUSE_DB=data/lease-pilot/pilot.sqlite
npm run leases -- scan --manifest data/lease-pilot/example-lease-1.manifest.json
npm run leases -- extract --lease example-lease-1
```

If the scan stops and names pages to check, part of those pages may be missing. It saves a picture of each in `data/lease-pilot/pages-to-check/`. Compare each picture with the original. If nothing is missing, add `"checkedPages": [1, 2]` to that document in the manifest and scan again. Starting a scan drops the lease's earlier approvals; only a scan that finishes records them.

Resolve every `CHECK` line before extracting. If extraction stops with "no signed page was found", look at the document before touching the manifest: either the manifest or the review is wrong, and both matter. Read the reported signature state too: `incomplete` means at least one signature line is blank.

- [ ] **Step 5: Grade before anyone verifies a fact**

```bash
npm run leases -- grade --gold data/lease-pilot/gold-set.json
```

Verifying or correcting a fact first would grade the person, not the pipeline. Extract each lease once: grading a second run gives the pipeline another try, and the tool says so. Grade the `grade_by_hand` rows side by side, as correct or wrong. The tool already says whether each was flagged. Then compare each hand mark and signature in `data/lease-pilot/<lease>.review.json` with the Step 3 notes.

**The bar (approved by Gabriel 2026-12-13):**
- no `wrong`, `missing` or `invented` result marked `NOT flagged` on an economic field. This is the approved rule under new column names: it was `wrong_unflagged`, `missing` or `false_positive`. A result marked `CHECK` counts as `NOT flagged` unless a person confirms that the silent document does not set or change that term
- every hand mark that changes a term was reported
- every document's signed or unsigned status was right

Also report the share of facts sent to a person. A pipeline that flags everything passes the bar and saves no time. Five leases can show that the method fails; they cannot prove it is safe, so human verification of economic fields stays after the pilot.

- [ ] **Step 6: Verify, sign off, then write the obligations**

```bash
npm run leases -- queue --lease example-lease-1
npm run leases -- verify --fact <fact-id> --actor gabriel
npm run leases -- documents --lease example-lease-1
npm run leases -- signoff --lease example-lease-1 --document <document-id> --actor gabriel
npm run leases -- obligations --lease example-lease-1
```

Use `correct` for a wrong value, `reject` for a fact that should not exist, and `add` for a term the pipeline missed. If a document changes a term in a form that cannot be entered, such as a notice due on a fixed date, use `correct` or `add` with `--value null`. If an amendment only repeats a term, check that the term is still the current one. If it is, verify it, because rejecting it holds that term's dates back. If another document changed the term in between, `correct` it to the current value: the last document controls, so verifying the old value would bring it back with no warning. `signoff` lists the fields with nothing recorded from that document. Check the document for each one, then repeat with `--confirm yes`. `obligations` writes nothing until every signed document is signed off, and prints a `HELD BACK` line for each date it could not support: work those out by hand. When a later document changes the option or the rent steps but does not mention the notice period or the escalation an older document set, the pipeline sends that term to you with no value, quoting the words that made the change. If the term ended, `correct` it with `--value null`. If it still stands, `correct` it to its current value. If you entered the change yourself with `add`, `add` the notice period or escalation to that document too. Three things the code cannot judge, so check them by hand for every lease:

- each notice deadline against the lease, including that the renewal option still exists after any extension, and that it does not fall on a holiday (only weekends are adjusted)
- each rent bump against the wording of the escalation clause, including bumps that are not listed. When an amendment touches the rent, the escalation or the term, the tool writes no bumps at all: work out every one by hand
- that every document marked unsigned in the manifest really is unsigned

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
4. Obligations written from verified facts only, after every signed document was signed off, and every notice deadline and rent bump checked by hand.
5. `npm run gate` green, and the adversarial review has no open findings.
6. Gabriel's decision on the rest of Columbus recorded in OI-414.
