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
