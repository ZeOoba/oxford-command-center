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
