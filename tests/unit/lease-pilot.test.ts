// @vitest-environment node
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { appendFileSync, copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { auditTrail } from '../../server/warehouse/audit';
import { UncheckedPages } from '../../server/warehouse/lease-page-text';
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
  pictureName,
  pilotDbPath,
  scanManifest,
  signOffDocument,
  uncoveredFields,
  writeObligations,
} from '../../server/warehouse/lease-pilot';
import { writeDrawnPdf, writeFixturePdf } from '../fixtures/leases/make-fixture';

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

  describe('when a page needs a person to compare it with the original', () => {
    const white = { dict: '/Width 16 /Height 16 /ColorSpace /DeviceGray /BitsPerComponent 8', data: Buffer.alloc(256, 0xff) };
    const scan = { content: 'q 500 0 0 600 50 90 cm /Im0 Do Q', image: white };
    const checked = (name: string, checkedPages?: number[]) => doc(name, { noGuarantyInside: true, checkedPages });

    it('names the pages of every document at once, and registers nothing', async () => {
      writeDrawnPdf(join(dir, 'blank-a.pdf'), [scan]);
      writeDrawnPdf(join(dir, 'blank-b.pdf'), [{ content: ' ' }, scan]);
      const stopped = await scanManifest(db, manifest(checked('blank-a.pdf'), checked('blank-b.pdf'))).catch((e: unknown) => e);
      expect(stopped).toBeInstanceOf(UncheckedPages);
      expect((stopped as UncheckedPages).pages.map((p) => p.page)).toEqual([1, 2]);
      expect(db.prepare('SELECT COUNT(*) FROM documents').pluck().get()).toBe(0);
    });

    it('records the pages the person checked, says so, and lets the extraction draw them', async () => {
      writeDrawnPdf(join(dir, 'blank-a.pdf'), [scan]);
      const warnings = await scanManifest(db, manifest(checked('blank-a.pdf', [1])));
      expect(warnings).toEqual([expect.stringMatching(/pages 1 .*compared with the original/)]);
      const id = db.prepare('SELECT document_id FROM documents').pluck().get() as string;
      expect(auditTrail(db, 'documents', id)).toMatchObject([{ action: 'pages-checked', after: { pages: [1] } }]);
      calls = 0;
      await extractLease(db, 'lease-1', api({ fail: true })).catch(() => undefined);
      expect(calls).toBeGreaterThan(0);
    });

    it('stops using an approval once the manifest no longer gives it', async () => {
      writeDrawnPdf(join(dir, 'blank-a.pdf'), [scan]);
      await scanManifest(db, manifest(checked('blank-a.pdf', [1])));
      await expect(scanManifest(db, manifest(checked('blank-a.pdf')))).rejects.toThrow(UncheckedPages);
      calls = 0;
      await expect(extractLease(db, 'lease-1', api())).rejects.toThrow(UncheckedPages);
      expect(calls).toBe(0);
    });

    it('drops every approval when a scan starts, even if another file cannot be opened', async () => {
      writeDrawnPdf(join(dir, 'blank-a.pdf'), [scan]);
      await scanManifest(db, manifest(checked('blank-a.pdf', [1])));
      await expect(scanManifest(db, manifest(doc('missing.pdf'), checked('blank-a.pdf')))).rejects.toThrow(/ENOENT/);
      calls = 0;
      await expect(extractLease(db, 'lease-1', api())).rejects.toThrow(UncheckedPages);
      expect(calls).toBe(0);
    });

    it('takes no approval from a scan that stopped', async () => {
      writeDrawnPdf(join(dir, 'blank-a.pdf'), [scan]);
      await scanManifest(db, manifest(checked('blank-a.pdf', [1])));
      await expect(scanManifest(db, manifest(checked('blank-a.pdf'), checked('blank-a.pdf', [1])))).rejects.toThrow();
      await expect(extractLease(db, 'lease-1', api())).rejects.toThrow(UncheckedPages);
    });

    it('keeps the pictures of two files with the same name apart', () => {
      const both = manifest(doc('a/Lease.pdf'), doc('b/Lease.pdf'));
      const names = both.documents.map((d) => pictureName(both, d.path, 1));
      expect(names).toEqual(['document 1 - Lease.pdf - page 1.png', 'document 2 - Lease.pdf - page 1.png']);
      const { message } = new UncheckedPages(both.documents.map((d) => ({ path: d.path, page: 1, png: '' })));
      for (const d of both.documents) expect(message).toContain(d.path);
    });

    it('sends nothing for a lease registered before the pages were checked', async () => {
      writeDrawnPdf(join(dir, 'blank-a.pdf'), [scan]);
      await scanManifest(db, manifest(checked('blank-a.pdf', [1])));
      const bare = new Database(':memory:');
      bare.pragma('foreign_keys = ON');
      runMigrations(bare);
      const row = db.prepare('SELECT * FROM documents').get() as Record<string, unknown>;
      const cols = Object.keys(row);
      bare.prepare(`INSERT INTO documents (${cols.join()}) VALUES (${cols.map((c) => `@${c}`).join()})`).run(row);
      calls = 0;
      await expect(extractLease(bare, 'lease-1', api())).rejects.toThrow(UncheckedPages);
      expect(calls).toBe(0);
      bare.close();
    });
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
