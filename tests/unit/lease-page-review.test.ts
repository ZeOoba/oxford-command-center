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
