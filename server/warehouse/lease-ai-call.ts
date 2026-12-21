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
      // No forced tool_choice, temperature or disabled thinking: the 5.6 models reject all three with a 400.
      body: JSON.stringify({
        model: opts.model ?? req.model,
        max_tokens: 32_000, // Sonnet 5.6 always thinks, and thinking counts toward this limit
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
    const answer = body.content?.filter((c) => c.type === 'text').at(-1)?.text;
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
