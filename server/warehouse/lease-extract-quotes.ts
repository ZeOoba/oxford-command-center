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
