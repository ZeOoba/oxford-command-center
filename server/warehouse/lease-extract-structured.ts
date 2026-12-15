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
