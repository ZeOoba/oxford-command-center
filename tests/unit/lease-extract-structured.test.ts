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

  it('sends nothing the 5.6 models reject, with room for thinking', async () => {
    await extractFields({ ...base, fetchImpl: fakeFetch({}) });
    expect(Object.keys(sent).sort()).toEqual(['max_tokens', 'messages', 'model', 'output_config', 'system']);
    expect(sent.max_tokens).toBeGreaterThanOrEqual(32_000);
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

  it('reads the answer from the last text block', async () => {
    const f = (async () => new Response(JSON.stringify({
      stop_reason: 'end_turn',
      content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: 'Reading the lease.' }, { type: 'text', text: '{"a":1}' }],
    }), { status: 200 })) as unknown as typeof fetch;
    expect(await callStructured(req, { ...base, fetchImpl: f })).toMatchObject({ ok: true, data: { a: 1 } });
  });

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
