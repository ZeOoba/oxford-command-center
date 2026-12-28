// tests/unit/ai-agent-confidential-egress.test.ts
//
// OI-225 — Hard Invariant 3 on the Anthropic-API egress path.
//
// `get_deals` and `search_entities` already drop `confidential:true` rows. `get_alerts`
// (-> evaluateConditions) and `get_relationships` did not, and `runAgent` appended tool results
// verbatim into the outbound `messages` with no pre-send scan — unlike comps.ts, om-extract.ts and
// narrative.ts, which all fail closed on this same egress. These tests pin both layers:
//
//   layer 1 (primary, runtime-agnostic): drop confidential rows at the TOOL boundary, keyed on the
//           `confidential` FLAG. Works on the Cloudflare mirror, which bakes WITH confidential data.
//   layer 2 (defense-in-depth, server-only): an INJECTED term scan over every tool result before it
//           enters `messages`. Injected, not imported — agent.ts is runtime-agnostic and
//           server/briefing/confidential.ts pulls in node:fs / node:os.
//
// The filter belongs in tools.ts, NOT conditions.ts: the dashboard and the briefing legitimately
// show Gabriel his own confidential alerts. It is the AI egress that must not carry them.
import { describe, it, expect, vi } from 'vitest';
import type { PortfolioSnapshot } from '../../src/contracts/index';
import { confidentialScope, runTool } from '../../server/ai/tools';
import { CANON_PROPERTIES } from '../../server/warehouse/property-master';
import { OWNED_OFF_WORKBOOK } from '../../server/warehouse/insurance-property-map';
import { runAgent, CONFIDENTIALITY_GUARD_UNAVAILABLE_MESSAGE, type AgentEvent } from '../../server/ai/agent';

/** A deal name that must never reach the API, plus the shortName the alert titles actually use. */
const SECRET_NAME = 'Zephyr Logistics Center — Walker, MI';
const SECRET_SHORT = 'Zephyr';

/** `get_alerts` evaluates against the RUN date, not the snapshot date, so the LOI/PSA deadline
 *  window has to be anchored to now or the alert never fires and the test passes vacuously. */
function daysFromNow(n: number): string {
  const d = new Date(Date.now() + n * 86_400_000);
  return d.toISOString().slice(0, 10);
}

function makeSnap(): PortfolioSnapshot {
  const snap = {
    meta: { schemaVersion: '1.0.0', asOf: '2026-06-01', generatedAt: new Date().toISOString(), source: 't', scenario: 'Base' },
    assumptions: { activeScenario: 'Base', revenueFactor: 1, vacancyFactor: 1, exitCapFactor: 1, thresholds: { balloonAlertMonths: 18, concentrationYellow: 0.25, concentrationRed: 0.5 }, asOf: '2026-06-01' },
    properties: [
      { id: 'p1', index: 1, name: '29000 Information Lane, Easton MD', address: '29000 Information Lane', city: null, state: null, market: 'Mid-Atlantic', type: 'Flex', sf: 48000, tenantCount: 1, occPct: 1, acqDate: null, estValue100: 0, oxfordOwnPct: 1, oxfordValue: 7310000, grossIncome: 0, expenses: 0, noi: 511000, noiScenarioAdj: 511000, debtService: 0, netCashFlow: 0, capRate: 0.07, dscr: 2.45, lender: 'Firm 03', loanBalance: 2770000, ltv: 0.38, valuePerSf: null, rentPerSf: null, equityInvested: 1000000, cashOnCash: null, holdYrs: null, encumbered: true, flags: [] },
    ],
    leases: [],
    loans: [],
    cash: { asOf: '2026-06-01', totalCash: 1, activeEntities: 1, largestEntity: 'FVC', concentrationTopPct: 0.5, cagr: null, entities: [], history: [] },
    insurance: [],
    deals: [
      {
        id: 'd-conf', name: SECRET_NAME, shortName: SECRET_SHORT, confidential: true,
        stage: 'LOI/PSA', market: 'Midwest', sf: 60000, estPrice: 5_000_000, capRate: 0.08, irr: 0.15,
        targetCloseDate: daysFromNow(5), nextAction: 'Wire earnest money to escrow', flags: [],
      },
      {
        id: 'd-pub', name: 'Public Deal — Columbus, OH', shortName: 'Public Deal', confidential: false,
        stage: 'LOI/PSA', market: 'Columbus', sf: 30000, estPrice: 2_000_000, capRate: 0.09, irr: 0.14,
        // Free-text residue: a human cross-referenced the confidential deal from a PUBLIC deal's
        // next-action. Dropping rows by id alone leaks this. bake-mirror hit the identical case
        // (its "free-text residue sweep (refute finding, high)").
        targetCloseDate: daysFromNow(6), nextAction: `Compare pricing against ${SECRET_SHORT} before signing`, flags: [],
      },
    ],
    tasks: [],
    counterparties: [
      // Linked ONLY to the confidential deal: an orphaned counsel name + market identifies the deal.
      { id: 'cp-only', name: 'Hale & Marsh LLP', kind: 'counsel', firm: 'Hale & Marsh', role: 'Buyer counsel', email: 'partner@halemarsh.example', phone: null, market: 'Midwest', notes: null, source: 'memory', links: { properties: [], loans: [], deals: ['d-conf'], insurance: [] } },
      // Linked to the confidential deal AND a property: survives, because it is not orphaned BY the
      // redaction — the property link stands on its own.
      { id: 'cp-mixed', name: 'Firm 03', kind: 'lender', firm: 'Firm 03', role: 'Lender', email: null, phone: null, market: 'Mid-Atlantic', notes: null, source: 'workbook', links: { properties: ['p1'], loans: [], deals: ['d-conf'], insurance: [] } },
      // Untouched by any confidential link.
      { id: 'cp-clean', name: 'Kegler Brown', kind: 'counsel', firm: 'Kegler Brown', role: 'Counsel', email: null, phone: null, market: 'Columbus', notes: null, source: 'memory', links: { properties: [], loans: [], deals: ['d-pub'], insurance: [] } },
    ],
    renewalStages: {}, tenantNotes: {}, dealComps: {}, noiBudgets: {}, quickbooks: null, dataQuality: [],
  };
  return snap as unknown as PortfolioSnapshot;
}

/** Everything the tool hands the model: payload AND citation refs. A ref label leaks a name just as
 *  effectively as the payload does — refs are rendered as chips and echoed back in the answer. */
function egressText(r: { data: unknown; refs: unknown }): string {
  return JSON.stringify(r);
}

/** A PUBLIC loan whose own name coincidentally contains the confidential deal's shortName as a
 *  substring ("Zephyr Point..." vs. shortName "Zephyr") — NOT the confidential deal (its
 *  `entityId` never equals d-conf's id). Kept OUT of the shared `makeSnap()` fixture deliberately:
 *  post-fix, this loan's real name legitimately reaches the egress (see the title-collision test
 *  below), which would make every OTHER test's blanket `not.toContain(SECRET_SHORT)` assertion
 *  fail for the wrong reason. Balloon <180d on a `borrower` loan -> CRITICAL. */
function collisionLoan() {
  return { id: 'l-collide', name: `${SECRET_SHORT} Point Distribution Loan`, counterparty: 'Third-Party Borrower', direction: 'borrower', originalPrincipal: null, currentBalance: 1500000, absBalance: 1500000, rate: 0.07, monthlyPmt: 9000, annualInterest: null, annualPrincipal: null, loanType: 'Balloon', status: 'Balloon', isDemand: false, maturity: daysFromNow(60), monthsToMaturity: 2, ltv: 0.5, lender: 'Firm 03', balloon: true, flags: [] };
}

describe('OI-225 layer 1 — tool boundary drops confidential rows', () => {
  it('get_alerts does not emit the confidential deal name or shortName', () => {
    const out = egressText(runTool('get_alerts', makeSnap(), {}));
    expect(out).not.toContain(SECRET_NAME);
    expect(out).not.toContain(SECRET_SHORT);
  });

  it('get_alerts still emits the non-confidential deal alert (the filter is not a blanket mute)', () => {
    const out = egressText(runTool('get_alerts', makeSnap(), {}));
    expect(out).toContain('Public Deal');
  });

  it('get_alerts redacts (not drops) the residue in a PUBLIC row and keeps the row itself', () => {
    // Distinct from the id-based drop test above: this pins the REDACTION mechanism specifically,
    // not just the absence of the term — a bug that dropped the whole row instead of scrubbing it
    // would pass the "not.toContain" checks too and this is the test that would have caught it.
    const data = runTool('get_alerts', makeSnap(), {}).data as { alerts: Array<{ title: string; detail: string }> };
    const pub = data.alerts.find((a) => a.title.includes('Public Deal'));
    expect(pub).toBeDefined();
    expect(pub!.detail).toMatch(/^Target close .*Typed notes are not sent/);
  });

  it('get_alerts leaves a title-only coincidental collision COMPLETELY UNTOUCHED (2nd refute pass)', () => {
    // The "Easton" class of bug started as a full-row DROP (denial of signal), was "fixed" to a
    // REDACT-IN-PLACE that still blanked a provably-clean detail (2nd refute pass, Finding 1) and
    // was itself no real protection (Finding 2: the identical public loan name is already reachable
    // unfiltered via get_loans in the same conversation — redacting it here only manufactured a
    // "something withheld" tell for zero confidentiality benefit). Correct final behavior: a title
    // match alone does NOT redact anything — the row is real data about a real, unrelated loan.
    const snap = makeSnap();
    (snap as unknown as { loans: unknown[] }).loans = [collisionLoan()];
    const data = runTool('get_alerts', snap, {}).data as {
      critical: number;
      alerts: Array<{ severity: string; category: string; title: string; detail: string }>;
    };
    expect(data.critical).toBeGreaterThanOrEqual(1);
    const collision = data.alerts.find((a) => a.category === 'debt' && a.severity === 'critical');
    expect(collision).toBeDefined();
    // Real title, real detail — nothing redacted. This IS the intentional "leak" of SECRET_SHORT:
    // it is the public loan's own name, not the confidential deal, and full disclosure by design.
    expect(collision!.title).toBe('Balloon due — Zephyr Point Distribution Loan');
    expect(collision!.detail).toContain('$1,500,000 balance');
    // The one thing that must still never appear: the confidential deal's FULL name/address. A
    // shared common word (its shortName) legitimately can; the identifying string may not.
    expect(egressText({ data, refs: [] })).not.toContain(SECRET_NAME);
  });

  it('get_alerts still redacts genuine detail residue when a DIFFERENT row also has a title collision present', () => {
    // Regression guard for Finding 1: a title-only hit on one row must not suppress the (correct,
    // independent) detail redaction on another row in the same result set.
    const snap = makeSnap();
    (snap as unknown as { loans: unknown[] }).loans = [collisionLoan()];
    const data = runTool('get_alerts', snap, {}).data as { alerts: Array<{ title: string; detail: string }> };
    const pub = data.alerts.find((a) => a.title.includes('Public Deal'));
    expect(pub!.detail).toMatch(/^Target close .*Typed notes are not sent/);
  });

  it('any other alert detail that names a confidential deal is withheld in place', () => {
    const snap = makeSnap();
    snap.dataQuality = [{ severity: 'error', entity: 'reconciliation', field: SECRET_NAME, message: 'Off by 5' }] as never;
    const { alerts } = runTool('get_alerts', snap, {}).data as { alerts: Array<{ detail: string }> };
    expect(JSON.stringify(alerts)).not.toContain(SECRET_NAME);
    expect(alerts.map((x) => x.detail)).toContain('Detail withheld — references a confidential deal.');
  });

  it('get_relationships drops a counterparty orphaned by the redaction', () => {
    const out = egressText(runTool('get_relationships', makeSnap(), {}));
    expect(out).not.toContain('Hale & Marsh');
    expect(out).not.toContain('partner@halemarsh.example');
  });

  it('get_relationships keeps counterparties with links that survive the redaction', () => {
    const out = egressText(runTool('get_relationships', makeSnap(), {}));
    expect(out).toContain('Firm 03');
    expect(out).toContain('Kegler Brown');
  });

  it('get_alerts leaks nothing even when the confidential deal is the ONLY deal', () => {
    const snap = makeSnap();
    (snap as unknown as { deals: unknown[] }).deals = [(snap as unknown as { deals: unknown[] }).deals[0]];
    const out = egressText(runTool('get_alerts', snap, {}));
    expect(out).not.toContain(SECRET_NAME);
    expect(out).not.toContain(SECRET_SHORT);
  });

  // Gabriel, 2026-12-24: typed notes are not sent at all. Every review found another shorthand no matcher caught.
  it.each(['Hold until Sample closes at $4.2M', 'Same seller as 4410 E 5th Ave', 'Schedule the property tour for next week.', `Compare pricing against ${SECRET_SHORT} before signing`])(
    'a next action never leaves, whatever it says: %s', (nextAction) => {
      const snap = makeSnap();
      const pub = snap.deals.find((d) => !d.confidential)!;
      for (const deals of [[{ ...pub, nextAction }], [{ ...pub, nextAction }, ...snap.deals.filter((d) => d.confidential)]]) {
        snap.deals = deals; // with and without a confidential deal on file: the same words come back
        const rows = runTool('get_deals', snap, {}).data as Array<{ name: string; nextAction: string }>;
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ name: 'Public Deal — Columbus, OH', nextAction: expect.stringMatching(/^On file\. Typed notes are not sent/) });
        const alerts = runTool('get_alerts', snap, {}).data as { alerts: Array<{ title: string; detail: string }> };
        expect(alerts.alerts.find((x) => x.title.includes('Public Deal'))!.detail).toMatch(/^Target close .*\(\d+d\)\. .*Typed notes are not sent/);
        expect(JSON.stringify([rows, alerts])).not.toContain(nextAction);
      }
      snap.deals = [{ ...pub, nextAction: null }];
      expect((runTool('get_deals', snap, {}).data as Array<{ nextAction: string | null }>)[0]!.nextAction).toBeNull();
      expect(JSON.stringify(runTool('get_alerts', snap, {}).data)).toContain('Confirm next step.');
    });

  it.each([
    ['4410 E 5th Ave — Exampleville, OH', null, 'Same seller as 4410 E 5th Ave'],
    ['Project Kestrel', '4410 Sample Rd, Exampleville, OH', 'Lender on 4410 Sample Rd'],
    ['Route 50 Flex — Exampleville, OH', null, 'Route 50 Flex counsel'],
    ['GE Building — Exampleville, OH', null, 'GE Building counsel'],
    ['GE — Exampleville, OH', null, 'Counsel on the GE deal'],
  ])('a contact whose record points at %s (%s) is left out, in any field that is sent', (name, location, text) => {
    const snap = makeSnap();
    const sec = snap.deals.find((d) => d.confidential)!;
    snap.deals = [{ ...sec, name, shortName: null, location, nextAction: null }];
    const base = { id: 'cp-x', name: 'Pat Example', kind: 'counsel', firm: null, role: null, email: null, market: null, notes: null, links: { properties: ['p1'], loans: [], deals: [], insurance: [] } };
    for (const field of ['firm', 'role', 'email', 'market', 'notes']) {
      snap.counterparties = [{ ...base, [field]: text }] as never;
      expect(runTool('get_relationships', snap, {}).data, field).toEqual([]);
      expect(runTool('search_entities', snap, { query: 'pat' }).data, field).toEqual([]);
    }
    snap.counterparties = [{ ...base, role: 'General counsel', email: 'pat@example.com', market: 'Ge neva' }] as never;
    expect(runTool('get_relationships', snap, {}).data).toHaveLength(1);
  });

  it('search_entities does not return the counterparty orphaned by the redaction (refute finding, HIGH)', () => {
    // get_relationships already drops 'Hale & Marsh LLP'; search_entities must apply the identical
    // rule — a bug that filtered only get_relationships was still reachable via search.
    const r = runTool('search_entities', makeSnap(), { query: 'hale' });
    expect(egressText(r)).not.toContain('Hale & Marsh');
  });

  it('search_entities does not return a counterparty whose own free text names the confidential deal', () => {
    const snap = makeSnap();
    (snap as unknown as { counterparties: Array<Record<string, unknown>> }).counterparties.push({
      id: 'cp-seller', name: `${SECRET_SHORT} Logistics LLC`, kind: 'principal', firm: null, role: 'Seller principal',
      email: null, phone: null, market: 'Midwest', notes: null, source: 'memory',
      links: { properties: ['p1'], loans: [], deals: [], insurance: [] }, // property-linked: not orphaned
    });
    const r = runTool('search_entities', snap, { query: 'logistics' });
    expect(egressText(r)).not.toContain(SECRET_SHORT);
  });

  it('search_entities still returns a counterparty that survives the redaction', () => {
    const r = runTool('search_entities', makeSnap(), { query: 'firm 03' });
    expect(egressText(r)).toContain('Firm 03');
  });
});

/** One SSE frame set: the model calls `get_leases`, then (if it gets there) answers. */
function sse(...frames: object[]): string {
  return frames.map((f) => `event: x\ndata: ${JSON.stringify(f)}\n\n`).join('');
}
const TURN_TOOL = sse(
  { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'get_alerts' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
  { type: 'message_stop' },
);
const TURN_TEXT = sse(
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
  { type: 'message_stop' },
);

describe('OI-225 layer 2 — injected pre-send scan on the agent egress', () => {
  it('halts the turn loop and emits an error when a tool result trips the scan', async () => {
    const bodies: string[] = [];
    const fetchMock = vi.fn(async (_url: string, init: { body: string }) => {
      bodies.push(init.body);
      return new Response(bodies.length === 1 ? TURN_TOOL : TURN_TEXT, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const events: AgentEvent[] = [];
    await runAgent({
      question: 'any deadlines?', snapshot: makeSnap(), apiKey: 'test-key',
      emit: (e) => void events.push(e),
      // Stand-in for server/briefing/confidential.ts's scanForConfidential. Trips on TOOL results only
      // (the question/history input scan passes {question, history}), so this pins the tool-result path.
      confidentialScan: (v) => (v && typeof v === 'object' && 'question' in v ? null : { dealLabel: 'Confidential Deal' }),
    });
    vi.unstubAllGlobals();

    // The leaked result must never be sent: exactly ONE request (the one that asked for the tool).
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const err = events.find((e): e is Extract<AgentEvent, { type: 'error' }> => e.type === 'error');
    expect(err).toBeDefined();
    // Never widen the leak: report the label, never the matched term or the payload.
    expect(err!.message).toContain('Confidential Deal');
    expect(err!.message).not.toContain(SECRET_NAME);
    expect(events.some((e) => e.type === 'done')).toBe(false);
  });

  it('surfaces the gate-unavailable refusal from a throwing tool-result scan (not the generic retry text)', async () => {
    const fetchMock = vi.fn(async () => new Response(TURN_TOOL, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    vi.stubGlobal('fetch', fetchMock);
    const events: AgentEvent[] = [];
    await runAgent({
      question: 'any deadlines?', snapshot: makeSnap(), apiKey: 'test-key',
      emit: (e) => void events.push(e),
      // server/index.ts's injected scan rethrows exactly this message when the roster is unreadable.
      confidentialScan: (v) => {
        if (v && typeof v === 'object' && 'question' in v) return null;
        throw new Error(CONFIDENTIALITY_GUARD_UNAVAILABLE_MESSAGE);
      },
    });
    vi.unstubAllGlobals();
    expect(fetchMock).toHaveBeenCalledTimes(1); // fails closed: nothing further is sent
    const err = events.find((e): e is Extract<AgentEvent, { type: 'error' }> => e.type === 'error');
    expect(err!.message).toBe(CONFIDENTIALITY_GUARD_UNAVAILABLE_MESSAGE);
  });

  it('refuses BEFORE any request when the user question or history trips the scan (input egress)', async () => {
    const fetchMock = vi.fn(async () => new Response(TURN_TEXT, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    vi.stubGlobal('fetch', fetchMock);
    const seen: unknown[] = [];
    const events: AgentEvent[] = [];
    await runAgent({
      question: 'summarize SyntheticDeal Plaza', snapshot: makeSnap(), apiKey: 'test-key',
      history: [{ role: 'user', text: 'earlier turn' }, { role: 'assistant', text: 'SyntheticDeal answer' }],
      emit: (e) => void events.push(e),
      confidentialScan: (v) => { seen.push(v); return { dealLabel: 'Synthetic Deal' }; },
    });
    vi.unstubAllGlobals();
    expect(fetchMock).not.toHaveBeenCalled();
    // The scan saw BOTH the question and every history turn.
    expect(JSON.stringify(seen[0])).toContain('SyntheticDeal Plaza');
    expect(JSON.stringify(seen[0])).toContain('SyntheticDeal answer');
    const err = events.find((e): e is Extract<AgentEvent, { type: 'error' }> => e.type === 'error');
    expect(err!.message).toContain('Synthetic Deal');
    expect(err!.message).not.toContain('SyntheticDeal Plaza');
    expect(events.some((e) => e.type === 'done')).toBe(false);
  });

  it('fails CLOSED before any request when the input scan throws (roster unavailable)', async () => {
    const fetchMock = vi.fn(async () => new Response(TURN_TEXT, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    vi.stubGlobal('fetch', fetchMock);
    const events: AgentEvent[] = [];
    await runAgent({
      question: 'any deadlines?', snapshot: makeSnap(), apiKey: 'test-key',
      emit: (e) => void events.push(e),
      confidentialScan: () => { throw new Error('roster missing at C:/secret/path'); },
    });
    vi.unstubAllGlobals();
    expect(fetchMock).not.toHaveBeenCalled();
    const err = events.find((e): e is Extract<AgentEvent, { type: 'error' }> => e.type === 'error');
    expect(err).toBeDefined();
    expect(err!.message).not.toContain('C:/secret/path');
  });

  it('is a no-op when the scan finds nothing — the loop completes normally', async () => {
    const bodies: string[] = [];
    const fetchMock = vi.fn(async (_url: string, init: { body: string }) => {
      bodies.push(init.body);
      return new Response(bodies.length === 1 ? TURN_TOOL : TURN_TEXT, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const events: AgentEvent[] = [];
    await runAgent({
      question: 'any deadlines?', snapshot: makeSnap(), apiKey: 'test-key',
      emit: (e) => void events.push(e),
      confidentialScan: () => null,
    });
    vi.unstubAllGlobals();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(bodies[1]).toContain('tool_result');
    expect(events.at(-1)).toMatchObject({ type: 'done' });
  });

  it('runs unchanged with NO scan injected — the mirror surface keeps working on layer 1 alone', async () => {
    const bodies: string[] = [];
    const fetchMock = vi.fn(async (_url: string, init: { body: string }) => {
      bodies.push(init.body);
      return new Response(bodies.length === 1 ? TURN_TOOL : TURN_TEXT, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const events: AgentEvent[] = [];
    await runAgent({ question: 'any deadlines?', snapshot: makeSnap(), apiKey: 'test-key', emit: (e) => void events.push(e) });
    vi.unstubAllGlobals();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(events.at(-1)).toMatchObject({ type: 'done' });
    // Layer 1 must hold on its own here — this is exactly the mirror's configuration.
    expect(bodies[1]).not.toContain(SECRET_NAME);
    expect(bodies[1]).not.toContain(SECRET_SHORT);
  });
});

describe('everyday names of a deal titled "Name — City, ST"', () => {
  const kestrel = (): PortfolioSnapshot => {
    const s = makeSnap();
    s.deals = [{ ...s.deals.find((d) => d.confidential)!, name: 'Kestrel Ridge — Exampleville, OH', shortName: null }];
    return s;
  };
  const go = async (snapshot: PortfolioSnapshot, question: string, more: Partial<Parameters<typeof runAgent>[0]> = {}, first = TURN_TEXT, times = 1) => {
    const bodies: string[] = [];
    const events: AgentEvent[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
      bodies.push(init.body);
      return new Response(bodies.length <= times ? first : TURN_TEXT, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }));
    try { await runAgent({ question, snapshot, apiKey: 'test-key', emit: (e) => void events.push(e), ...more }); } finally { vi.unstubAllGlobals(); }
    return { bodies, events };
  };

  // No scan injected: this is the mirror, where this check is the only one that knows the everyday name.
  it('a question or an earlier message that uses one is refused before any request', async () => {
    for (const r of [await go(kestrel(), 'What is the status of Kestrel Ridge?'), await go(kestrel(), 'And the price?', { history: [{ role: 'user', text: 'Tell me about kestrel ridge' }] })]) {
      expect(r.bodies).toHaveLength(0);
      const err = r.events.find((e): e is Extract<AgentEvent, { type: 'error' }> => e.type === 'error');
      expect(err!.message).toMatch(/^Refusing to send/);
      expect(err!.message).not.toMatch(/kestrel/i);
    }
  });

  const passages = async (snapshot: PortfolioSnapshot, text: string) =>
    (await go(snapshot, 'purchase terms?', { docSearch: async () => [{ doc: 'Deals/X.pdf', snippet: text }, { doc: 'Leases/A.pdf', snippet: 'Rent is due' }] }, TURN_TOOL.replace('get_alerts', 'search_documents'))).bodies;

  it.each([
    ['4410 Sample Rd — Exampleville, OH', null, 'What is the price for 4410 Sample Road?'],
    ['4410 Sample Rd — Exampleville, OH', null, 'What is the price for 4410 Sample?'],
    ['4410 Sample Rd — Exampleville, OH', null, 'Where is the Sample Road deal?'],
    ['Project Kestrel', '4410 E Sample Rd, Exampleville, OH', 'Is 4410 sample st flooded?'],
    ['Project Kestrel', '8 5th Ave, Exampleville, OH', 'Roof at 8 Fifth Avenue?'],
    ['Project Kestrel', '935 Mt Sample Rd, Exampleville, OH', 'NOI at 935 Mt Sample?'],
    ['Project Kestrel', '935 Court St, Exampleville, OH', 'NOI at 935 Court?'],
    ['Southwest Business Park — Exampleville, OH', null, 'Price of Southwest Business Park?'],
    ['Kestrel Ridge — Exampleville, OH', null, 'Summarize https://x.example/Deals/Kestrel%20Ridge/OM.pdf'],
    ['Kestrel Ridge — Exampleville, OH', null, 'Summarize https://x.example/Deals/Kestrel%2520Ridge/OM.pdf'],
    ['Kestrel Ridge — Exampleville, OH', null, 'Summarize LOI_KestrelRidgeOffer.pdf'],
    ['Kestrel Ridge — Exampleville, OH', null, 'Notes on Kes-\ntrel Ridge'],
    ['4410 Sample Rd — Exampleville, OH', null, 'Summarize https://x.example/4410%20Sample%20Road/OM.pdf'],
    ['4410 Sample Rd — Exampleville, OH', null, 'Summarize PSA_4410SampleRd_Final.pdf'],
  ])('a deal titled %s at %s: "%s" is refused as a question and left out as a passage', async (name, location, text) => {
    const s = kestrel();
    s.deals = [{ ...s.deals[0]!, name, location }];
    expect((await go(s, text)).bodies).toHaveLength(0);
    const sent = await passages(s, text);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatch(/Rent is due/);
    expect(sent[1]).not.toMatch(/Deals\/X\.pdf/);
  });

  // Refute wf_7fcea018-53e: a looser reading for questions took "Drive's" and "Does ... Drive" for the verb and sent these.
  it.each(['Drive', 'Court', 'Way', 'Place', 'Circle', 'Loop', 'Run', 'Row', 'Path', 'Square', 'Road', 'Highway', 'Hwy'])('a deal on Sample %s: no way of asking about the street sends a request', async (type) => {
    const s = kestrel();
    s.deals = [{ ...s.deals[0]!, name: 'Project Kestrel', location: `4410 Sample ${type}, Exampleville, OH` }];
    const st = `Sample ${type}`;
    for (const q of [`What is ${st}'s cap rate at a $6.2M price?`, `What is ${st}\u2019s cap rate?`, `What would ${st} do to our LTV?`, `Does ${st} have a tenant?`, `Did ${st} close?`, `Should ${st} close in Q1?`, `Can ${st} be financed?`, `the ${st} deal`]) {
      expect((await go(s, q)).bodies, q).toHaveLength(0);
      expect((await go(s, 'And the DSCR?', { history: [{ role: 'user', text: q }, { role: 'assistant', text: `${st}'s price is $6.2M.` }] })).bodies, q).toHaveLength(0);
    }
    s.properties = [{ ...s.properties[0]!, name: `9 Dunlin ${type}, Exampleville` }];
    for (const q of [`Does Dunlin ${type} have a tenant?`, `What is Dunlin ${type}'s NOI?`]) expect((await go(s, q)).bodies, q).toHaveLength(1);
  });

  // Refute wf_be269120-803: "Delaware 100" was read only as a route, and a route only with its house number.
  it.each([['75 Delaware Ave', '75 Delaware'], ['4410 Michigan Ave', '4410 Michigan'], ['4410 Washington St', '4410 Washington']])('a deal at %s is refused whatever number follows the street', async (location, at) => {
    const s = kestrel();
    s.deals = [{ ...s.deals[0]!, name: 'Project Kestrel', location: `${location}, Exampleville, OH` }];
    for (const q of [`Is ${at} 100% leased?`, `${at} 12-month NOI`, `What is the ${at} 5-year hold IRR?`, `${at} 7.5% cap price`, `What is ${at} NOI?`]) {
      expect((await go(s, q)).bodies, q).toHaveLength(0);
      expect((await passages(s, q))[1], q).not.toMatch(/Deals\/X\.pdf/);
    }
  });

  it.each(['4410 US Highway 50', '4410 State Route 50', '4410 OH-50', '4410 County Road 50', 'US 50'])('a deal at %s is refused by its road alone', async (location) => {
    const s = kestrel();
    s.deals = [{ ...s.deals[0]!, name: 'Project Kestrel', location: `${location}, Exampleville, OH` }];
    for (const r of ['State Route 50', 'SR 50', 'SR-50', 'Rt. 50', 'Route 50', 'US-50', 'U.S. 50', 'Hwy 50', 'the Highway 50', 'OH-50']) {
      for (const q of [`the ${r} deal`, `What is ${r}'s cap rate at $6.2M?`, `Does ${r} have a tenant?`]) expect((await go(s, q)).bodies, q).toHaveLength(0);
    }
    expect((await passages(s, 'The Route 50 property closes in May'))[1]).not.toMatch(/Deals\/X\.pdf/);
    for (const q of ['the Route 5 deal', 'the Route 500 deal', 'Who are our 50 largest tenants?', 'route planning for 50 trucks']) expect((await go(s, q)).bodies, q).toHaveLength(1);
    s.properties = [{ ...s.properties[0]!, name: '9 US Highway 50, Exampleville' }]; // an owned property on the same road
    for (const q of ['the Route 50 building', 'NOI at 9 US 50?']) expect((await go(s, q)).bodies, q).toHaveLength(1);
    if (/^\d/.test(location)) expect((await go(s, 'NOI at 4410 Route 50?')).bodies).toHaveLength(0);
  });

  it('the house number alone stops the question, the history and a passage, and a price in an earlier answer does not', async () => {
    const s = kestrel();
    s.deals = [{ ...s.deals[0]!, name: 'Project Kestrel', location: '4410 M-37, Exampleville, MI' }];
    expect((await go(s, 'NOI at 4410 M-37?')).bodies).toHaveLength(0);
    expect((await go(s, 'And the price?', { history: [{ role: 'user', text: 'What about the 4410 deal?' }] })).bodies).toHaveLength(0);
    expect((await passages(s, 'Purchase of 4410 S.R. 99'))[1]).not.toMatch(/Deals\/X\.pdf/);
    for (const q of ['Summarize OM_M-37_v2.pdf', 'the SR\u201337 deal']) expect((await go(s, q)).bodies, q).toHaveLength(0);
    expect((await go(s, 'And last year?', { history: [{ role: 'assistant', text: 'Rent was $4,410 on 4,410 SF; 4410 SF is leased.' }] })).bodies).toHaveLength(1);
    s.counterparties = [{ ...s.counterparties[0]!, name: 'Pat Doe', role: 'Broker, M-37 deal', links: { ...s.counterparties[0]!.links, deals: [] } }];
    expect(JSON.stringify(runTool('get_relationships', s, {}).data)).not.toContain('Pat Doe');
  });

  it('a house number on a street named with an ordinary word is the address, however it is asked', async () => {
    const s = kestrel();
    for (const [location, qs] of [
      ['75 Commerce Dr', ['What are 75 Commerce taxes?', 'Are 75 Commerce leases NNN?', 'Have 75 Commerce tenants renewed?']], ['12 Main St', ['our 12 Main bid', 'our 12 Main underwriting', 'those 12 Main numbers']],
      ['2025 Market St', ['2025 Market NOI at a 7 cap']],
    ] as const) {
      s.deals = [{ ...s.deals[0]!, name: 'Project Kestrel', location: `${location}, Exampleville, OH` }];
      for (const q of qs) expect((await go(s, q)).bodies, q).toHaveLength(0);
    }
  });

  it('a question and a document are read the same way', async () => {
    const s = kestrel();
    for (const [location, text] of [['4410 Sample Dr', "Sample Drive's asking price"], ['5 Main St', 'our 5 main tenants'], ['4410 Industrial Pkwy', 'Industrial Drive rents'], ['4410 Industrial Pkwy', 'industrial square footage']] as const) {
      s.deals = [{ ...s.deals[0]!, name: 'Project Kestrel', location: `${location}, Exampleville, OH` }];
      expect((await go(s, text)).bodies.length === 0, text).toBe(!(await passages(s, text))[1]!.includes('Deals/X.pdf'));
    }
  });

  it('an address or street that an owned property or public deal shares is not refused, nor are bare numbers and words', async () => {
    const s = kestrel();
    s.deals = [{ ...s.deals[0]!, name: '4410 Sample Rd — Exampleville, OH' }, { ...s.deals[0]!, id: 'd-p', confidential: false, name: '77 Birch Ln — Exampleville, OH' }];
    s.properties = [{ ...s.properties[0]!, name: '9 Sample Rd, Exampleville' }];
    for (const q of ['NOI at 9 Sample Rd?', 'Which Sample Rd leases expire?', 'Is 77 Birch Ln closing?', 'Any 4410 SF units?', 'Give me a sample of the leases']) expect((await go(s, q)).bodies, q).toHaveLength(1);
    expect((await go(s, 'NOI at 4410 Sample Road?')).bodies).toHaveLength(0); // the exact address still is
  });

  it('a question, a passage and a loan name are all read strictly', async () => {
    const s = kestrel();
    s.deals = [{ ...s.deals[0]!, location: '5 Main St, Exampleville, OH' }];
    expect((await go(s, 'Who are our 5 main tenants?')).bodies).toHaveLength(0);
    expect((await passages(s, 'our 5 main tenants'))[1]).not.toMatch(/Deals\/X\.pdf/);
    s.loans = [{ ...collisionLoan(), name: 'Our 5 Main tenants loan' }] as never;
    expect(egressText(runTool('get_loans', s, {}))).toMatch(/Name withheld/);
  });

  it('a passage already sent is read strictly again when its deal turns confidential', async () => {
    const s = kestrel();
    s.deals = [{ ...s.deals[0]!, confidential: false, location: '5 Main St, Exampleville, OH' }];
    let reads = 0; // the claim lands during the second search, after the first passage went out
    const { bodies, events } = await go(s, 'purchase terms?', { dealClaimed: () => reads > 1, docSearch: async () => (reads++ === 0 ? [{ doc: 'Deals/X.pdf', snippet: 'our 5 main tenants' }] : []) }, TURN_TOOL.replace('get_alerts', 'search_documents'), 2);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toMatch(/our 5 main tenants/);
    expect(events.at(-1)).toMatchObject({ type: 'error' });
  });

  it('a deal that turns confidential mid-run stops the run before its name is sent again', async () => {
    const s = kestrel();
    s.deals = [{ ...s.deals[0]!, confidential: false }];
    let claimed = false;
    const { bodies, events } = await go(s, 'How is Kestrel Ridge?', { dealClaimed: () => claimed, docSearch: async () => { claimed = true; return []; } }, TURN_TOOL.replace('get_alerts', 'search_documents'));
    expect(bodies).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: 'error' });
  });

  it('while the deal list can be incomplete, documents and contacts are unavailable: a missing deal cannot be checked', async () => {
    for (const down of [{ meta: { fallback: true } }, { dataQuality: [{ severity: 'error', entity: 'deals', field: 'pipeline', issue: 'x' }] }]) {
      const s = makeSnap();
      s.deals = [];
      const snap = { ...s, ...down, meta: { ...s.meta, ...(down.meta ?? {}) } } as PortfolioSnapshot;
      expect(runTool('get_relationships', snap, {})).toMatchObject({ data: { error: expect.stringMatching(/deal pipeline cannot be read/) }, refs: [] });
      expect(JSON.stringify(runTool('search_entities', snap, { query: 'firm 03' }).data)).not.toContain('counterparty');
      const sent = await passages(snap, 'Kestrel Ridge closes');
      expect(sent[1]).toMatch(/deal pipeline cannot be read/);
      expect(sent[1]).not.toMatch(/Kestrel|Rent is due/);
    }
  });

  describe('get_alerts and insurance', () => {
    const policy = (id: string, property: string, over: Record<string, unknown> = {}) =>
      ({ id, property, entity: null, coverage: 'Package', effective: null, expires: null, policyNo: null, carrier: 'Carrier 01', premium: 1000, daysToExpiry: null, status: 'Expired', notes: null, flags: [], tiv: null, deductible: null, coverageLimit: null, ...over });
    const alerts = (insurance: unknown[], over: Record<string, unknown> = {}) => {
      const s = makeSnap();
      s.properties = [{ ...s.properties[0]!, id: '29000-information-lane-easton-md' }];
      return runTool('get_alerts', { ...s, insurance, ...over } as unknown as PortfolioSnapshot, {});
    };
    type Alerts = { count: number; coverage: string; alerts: Array<{ category: string; title: string; detail: string }> };
    const titles = (r: ReturnType<typeof alerts>) => (r.data as Alerts).alerts.filter((a) => a.category === 'insurance').map((a) => a.title);
    const DOWN = { dataQuality: [{ severity: 'error', entity: 'deals', field: 'pipeline', issue: 'x' }] };

    it('a policy that is not matched to an owned property leaves no title, ref or count, in an outage too', () => {
      const unmatched = [policy('ins-sample-pckg', '4410 Sample Rd'), policy('ins-etcpoa-pckg', 'Road association'), policy('x9', 'Kestrel Yard')];
      for (const over of [{}, { deals: [] }, DOWN]) {
        const none = alerts([], over);
        expect(alerts(unmatched, over)).toEqual(none);
        expect((none.data as Alerts).coverage).toMatch(/matched to an owned property/); // said on every call
      }
    });

    it('a matched policy is titled with the owned property name, never the typed cell', () => {
      const want = ['Policy expired — 29000 Information Lane, Easton MD · Package'];
      expect(titles(alerts([policy('ins-29000info-pckg', 'Info Ln, bundled with Sample')]))).toEqual(want);
      expect(titles(alerts([policy('row-7', '29000 Information Lane - Easton, MD')]))).toEqual(want); // by exact name when the key says nothing
      expect(titles(alerts([policy('row-7', '29000 Information')]))).toEqual([]);
      for (const cell of ['29000 Information Lane, Easton MD 21601', '29000 Information Lane, Easton MD 21601-0001 (Bldg + land)', '29000 Information Lane, Easton MD (Sample)']) {
        expect(titles(alerts([policy('row-7', cell)])), cell).toEqual(want);
      }
      expect(titles(alerts([policy('row-7', '29000 Information Lane, Easton MD 21601 and Sample')]))).toEqual([]);
    });

    it('a policy on another building, or on a location known not to be owned, is not put under an owned name', () => {
      const p = makeSnap().properties[0]!;
      const properties = [{ ...p, id: 'a', name: '9 Owned Way, Testville (Bldg A)' }, { ...p, id: 'b', name: '20 Beta Rd, Testville OH' }];
      const cells = [policy('row-7', '9 Owned Way, Testville (Bldg B)'), policy('ins-etcpoa-p', '20 Beta Rd, Testville OH (ETC POA)'), policy('ins-etcpoa-q', '20 Beta Rd, Testville OH')];
      expect(titles(alerts(cells, { properties }))).toEqual([]);
      expect(titles(alerts([policy('row-7', '9 Owned Way, Testville (Bldg A)')], { properties }))).toHaveLength(1);
    });

    it('a cell that fits two owned names once shortened matches neither', () => {
      const p = makeSnap().properties[0]!;
      const properties = [{ ...p, id: 'a', name: '9 Owned Way, Testville (Bldg A)' }, { ...p, id: 'b', name: '9 Owned Way, Testville (Bldg B)' }];
      expect(titles(alerts([policy('row-7', '9 Owned Way, Testville')], { properties }))).toEqual([]);
      expect(titles(alerts([policy('row-7', '9 Owned Way, Testville (Bldg B)')], { properties }))).toEqual(['Policy expired — 9 Owned Way, Testville (Bldg B) · Package']);
    });

    it('an owned interest that has no workbook property row keeps its alerts, under its property-master name', () => {
      const solar = CANON_PROPERTIES.find((x) => x.id === '1851-s-club-solar')!;
      expect(solar.ownershipStatus).toBe('active');
      expect(titles(alerts([policy('ins-1851southclub-flt', 'typed', { status: 'Cancelled' })]))).toEqual([`Policy cancelled — ${solar.name} · Package`]);
      for (const [id, name] of OWNED_OFF_WORKBOOK) expect(CANON_PROPERTIES.find((x) => x.id === id)).toMatchObject({ name, ownershipStatus: 'active' });
    });

    it('every call names the owned properties with no matched policy, and never a withheld one', () => {
      const missing = (r: ReturnType<typeof alerts>) => (r.data as { noMatchedPolicyFor: string[] }).noMatchedPolicyFor;
      const solar = [...OWNED_OFF_WORKBOOK.values()];
      expect(missing(alerts([]))).toEqual(['29000 Information Lane, Easton MD', ...solar]);
      expect(missing(alerts([policy('x9', 'Kestrel Yard')]))).toEqual(['29000 Information Lane, Easton MD', ...solar]);
      expect(missing(alerts([policy('ins-29000info-pckg', 'x', { status: 'Current' }), policy('ins-1851southclub-flt', 'x')]))).toEqual([]);
      expect((alerts([]).data as Alerts).coverage).toMatch(/may still have a lapsed policy/);
    });

    it('typed coverage and carrier are dropped when they point at a deal, and in an outage', () => {
      const typed = policy('ins-29000info-pckg', 'x', { coverage: `Rider for ${SECRET_SHORT}`, carrier: `${SECRET_SHORT} Mutual` });
      const r = alerts([typed]);
      expect(JSON.stringify(r)).not.toContain(SECRET_SHORT);
      expect(titles(r)).toEqual(['Policy expired — 29000 Information Lane, Easton MD · Coverage']);
      expect(JSON.stringify(alerts([typed], { ...DOWN, deals: [] }))).not.toContain(SECRET_SHORT);
    });
  });

  it('get_loans sends a loan status from a fixed list, never the typed cell', () => {
    const s = kestrel();
    const UNCLEAR = 'unclear, may have ended; the Debt screen shows it as typed';
    const ACTIVE_MORE = 'active; more is typed on the Debt screen';
    const SEVERAL = 'more than one term typed; the Debt screen shows it as typed';
    const statuses: Array<[string | null, string | null]> = [
      ['Interest Only; payoff when Kestrel Ridge closes', 'interest only; more is typed on the Debt screen'], ['Balloon - see Sample deal', 'balloon; more is typed on the Debt screen'],
      ['Amortizing - in default', 'amortizing; more is typed on the Debt screen'], ['Active - in default', ACTIVE_MORE], ['Interest Only Loan', 'interest only'], ['Interest Only (IO)', 'interest only'], ['Active Loan', 'active'], ['Amortizing (current)', 'amortizing'], ['Amortizing', 'amortizing'], ['IO', 'interest only'], ['Int Only', 'interest only'],
      ['Refinanced with Sample proceeds', 'ended (paid off, refinanced or similar)'], ['Waiting on Sample', 'other; the Debt screen shows it as typed'], ['Closed-End', 'closed end'], [null, null],
      ['Int Only - Paid Off 2025', 'ended (paid off, refinanced or similar)'], ['Balloon paid off', UNCLEAR], ['Bridge (repaid)', UNCLEAR], ['Active - refinanced 2025', UNCLEAR],
      ['IO expired 2025; amortizing', SEVERAL], ['Amortizing, balloon 2027', SEVERAL], ['Active, interest only', ACTIVE_MORE], ['Active - no balloon', ACTIVE_MORE], ['Active - IO period expired', ACTIVE_MORE], ['Balloon Due Feb-27', 'balloon; more is typed on the Debt screen'], ['Active', 'active'], [' ', null],
    ];
    s.loans = statuses.map(([status], i) => ({ ...collisionLoan(), id: `l${i}`, name: `Loan ${i}`, status })) as never;
    const d = runTool('get_loans', s, {}).data as { loans: Array<{ status: string | null }> };
    expect(d.loans.map((l) => l.status)).toEqual(statuses.map(([, want]) => want));
  });

  it.each([
    ['Kestrel Ridge acquisition loan', true], ['4410 Sample Rd bridge', true], ['4410 Sample LLC', true], ['Loan on 29000 Information Lane, Easton MD', false], ['Kestrel Point Distribution Loan', false],
  ])('a loan and a bank account named "%s": withheld is %s, and the amounts stay', (name, withheld) => {
    const s = kestrel();
    s.deals = [{ ...s.deals[0]!, name: 'Kestrel Ridge — Exampleville, OH', shortName: 'Kestrel', location: '4410 Sample Rd, Exampleville, OH' }];
    s.loans = [{ ...collisionLoan(), name, counterparty: name }] as never;
    s.cash = { ...s.cash, largestEntity: name, entities: [{ id: 'e1', entity: name, currentBalance: 1_234_567, pctOfPortfolio: 0.9, trend: null }] } as never;
    s.dataQuality = [{ severity: 'warning', entity: 'debt', field: 'debt.basis.loan.l1', issue: `${name}: $1 on the loan schedule is counted` }] as never;
    for (const tool of ['get_loans', 'get_cash_position', 'get_alerts', 'get_portfolio_summary', 'search_entities']) {
      const r = runTool(tool, s, { query: name.toLowerCase() });
      if (withheld) expect(egressText(r), tool).not.toContain(name);
      else expect(egressText(r), tool).toContain(name);
    }
    for (const tool of ['get_loans', 'get_portfolio_summary']) expect((runTool(tool, s, {}).data as { debtBasisFlags: string[] }).debtBasisFlags, tool).toHaveLength(1);
    expect(runTool('get_alerts', s, {}).refs.filter((r) => r.type === 'loan').length > 0).toBe(!withheld);
    for (const tool of ['get_loans', 'get_cash_position']) expect(runTool(tool, s, {}).refs, tool).toHaveLength(withheld ? 0 : 1);
    expect(egressText(runTool('get_loans', s, {}))).toContain('$1.50M');
    expect(egressText(runTool('get_cash_position', s, {}))).toMatch(/\$1\.23M/);
  });

  it('get_alerts says when its list is cut, counts every kind, and lists one kind in full', () => {
    const s = makeSnap();
    s.properties = [{ ...s.properties[0]!, id: '29000-information-lane-easton-md' }];
    s.loans = Array.from({ length: 16 }, (_, i) => ({ ...collisionLoan(), id: `l${i}`, name: `Loan ${i}` })) as never;
    s.insurance = Array.from({ length: 18 }, (_, i) => ({ id: `ins-29000info-p${i}`, property: 'x', coverage: `Line ${i}`, carrier: null, premium: 1, expires: null, daysToExpiry: null, status: 'Expired', flags: [] })) as never;
    type A = { count: number; countByCategory: Record<string, number>; truncated?: string; alerts: Array<{ category: string }> };
    const all = runTool('get_alerts', s, {}).data as A;
    expect(all.alerts).toHaveLength(15);
    expect(all.truncated).toMatch(new RegExp(`^showing 15 of ${all.count}`));
    expect(all.countByCategory.insurance).toBe(18);
    expect(Object.values(all.countByCategory).reduce((a, b) => a + b, 0)).toBe(all.count);
    const ins = runTool('get_alerts', s, { category: 'insurance' }).data as A;
    expect(ins.alerts).toHaveLength(18);
    expect(ins.alerts.every((a) => a.category === 'insurance')).toBe(true);
    expect(ins.truncated).toBeUndefined();
    expect(runTool('get_alerts', s, { category: 'nonsense' }).data).toEqual(all);
  });

  it('property, contact and search lists say when they are cut', () => {
    const s = makeSnap();
    s.properties = Array.from({ length: 25 }, (_, i) => ({ ...s.properties[0]!, id: `p${i}`, name: `${i} Owned Way` }));
    s.counterparties = Array.from({ length: 25 }, (_, i) => ({ ...s.counterparties[2]!, id: `c${i}`, name: `Contact ${i}` }));
    for (const [tool, input, note] of [['get_property', { query: 'owned' }, 'showing 8 of 25'], ['get_relationships', {}, 'showing 20 of 25'], ['search_entities', { query: 'owned' }, 'showing 20 of 25']] as const) {
      expect(JSON.stringify((runTool(tool, s, input).data as unknown[]).at(-1)), tool).toContain(note);
    }
    expect(JSON.stringify(runTool('get_property', s, { query: '24 owned' }).data)).not.toContain('showing');
  });

  it('get_leases gives the whole count when its list is cut', () => {
    const s = makeSnap();
    s.leases = Array.from({ length: 30 }, (_, i) => ({ id: `t${i}`, tenantName: `Tenant ${i}`, company: null, propertyKey: 'p1', unit: '1', sf: 1, annualRent: 1, monthlyRent: 1, status: 'Active', leaseEnd: null, monthsToExpiry: null, flags: [] })) as never;
    expect(runTool('get_leases', s, {}).data).toMatchObject({ count: 30, truncated: 'showing 25 of 30' });
    expect(runTool('get_leases', s, { limit: 30 }).data).not.toHaveProperty('truncated');
  });

  it('a town as short name does not hide the contacts in that town', () => {
    const s = kestrel();
    s.deals = [{ ...s.deals[0]!, name: 'Kestrel Ash — Easton, MD', shortName: 'Easton' }];
    const c = { ...s.counterparties[0]!, links: { properties: ['p1'], loans: [], deals: [], insurance: [] } };
    s.counterparties = [{ ...c, id: 'a', name: 'A', market: 'Easton, MD' }, { ...c, id: 'b', name: 'B', email: 'x@eastonbank.test' }, { ...c, id: 'c', name: 'C', market: 'Kestrel Ash' }, { ...c, id: 'e', name: 'E', email: 'leasing@kestrelash.test' }, { ...c, id: 'd', name: 'D', role: 'Counsel on Easton' }];
    expect((runTool('get_relationships', s, {}).data as Array<{ name: string }>).map((x) => x.name)).toEqual(['A', 'B']);
  });

  // Gabriel, 2026-12-24: a name shortened from the title hides rows and details, and never refuses anything.
  it.each([
    ['Kestrel Commerce Center', 'Kestrel'], ['Kestrel Ridge Center — Exampleville, OH', 'Kestrel Ridge'], ['Kestrel Ridge Portfolio', 'Kestrel Ridge'], ['Kestrel Phase II', 'Kestrel'],
  ])('a deal titled %s: "%s" hides rows but refuses no question, history or passage', async (name, short) => {
    const s = kestrel();
    s.deals = [{ ...s.deals[0]!, name }];
    const conf = confidentialScope(s);
    for (const t of [`Waiting on the ${short} LOI`, `${short.replace(' ', '')}LOI.pdf`]) {
      expect(conf.mentions(t), t).toBe(true);
      expect(conf.noteMentions(t), t).toBe(true);
      expect(conf.namedIn(t), t).toBe(false);
    }
    expect((await go(s, `How is ${short} doing?`)).bodies).toHaveLength(1);
    expect((await go(s, 'And the price?', { history: [{ role: 'user', text: `Tell me about ${short}` }] })).bodies).toHaveLength(1);
    expect((await passages(s, `${short} closes`))[1]).toMatch(/Deals\/X\.pdf/);
    s.counterparties = [{ ...s.counterparties[0]!, name: 'Firm A', notes: `Broker on ${short}`, links: { ...s.counterparties[0]!.links, deals: [] } }];
    expect(JSON.stringify(runTool('get_relationships', s, {}).data)).not.toContain('Firm A');
    expect((await go(s, `How is ${name} doing?`)).bodies).toHaveLength(0); // the whole title still is refused
  });

  it.each([['Kestrel Center, Cleveland MSA', 'Kestrel Center'], ['Cleveland MSA — Kestrel', 'Kestrel'], ['Kestrel Center — Cleveland MSA', 'Kestrel Center']])(
    'a title with its market in it, %s: a question naming %s is refused, one about the market is not', async (name, said) => {
      const s = kestrel();
      s.deals = [{ ...s.deals[0]!, name, market: 'Cleveland MSA' }];
      expect((await go(s, `What is the price of ${said}?`)).bodies).toHaveLength(0);
      expect((await go(s, 'How is the Cleveland MSA market?')).bodies).toHaveLength(1);
      expect(confidentialScope(s).mentions('Cleveland MSA vacancy')).toBe(false);
      expect(confidentialScope(s).mentions(`Waiting on ${said}`)).toBe(true);
    });

  it('a town, or a name an owned property already carries, is not refused', async () => {
    expect((await go(kestrel(), 'What do we own in Exampleville?')).bodies).toHaveLength(1);
    const s = kestrel();
    s.properties = [{ ...s.properties[0]!, name: '9 Kestrel Ridge, Exampleville' }];
    expect((await go(s, 'What is the NOI at 9 Kestrel Ridge, Exampleville?')).bodies).toHaveLength(1);
  });

  it('a document passage that uses one is left out, and the run goes on', async () => {
    const { bodies, events } = await go(kestrel(), 'purchase terms?', {
      docSearch: async () => [
        { doc: 'Deals/Kestrel Ridge/PSA.pdf', snippet: 'Buyer shall purchase' }, { doc: 'Deals/X/PSA.pdf', snippet: 'Kestrel Ridge closes' },
        { doc: 'Deals/Y.pdf', snippet: 'z', alsoIn: ['Kestrel_Ridge/Y.pdf'] }, { doc: 'Leases/A.pdf', snippet: 'Rent is due' },
      ],
    }, TURN_TOOL.replace('get_alerts', 'search_documents'));
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).not.toMatch(/Kestrel/);
    expect(bodies[1]).toMatch(/Rent is due/);
    expect(events.at(-1)).toMatchObject({ type: 'done' });
  });
});

describe('confidentialScope.mentions — the free-text residue sweep survives invisible-character obfuscation', () => {
  // refute wf_d43de08e-49f on PR #461: the sweep used a bare lowercase substring match, so a name
  // typed with a zero-width space (or NBSP for the space) walked past it. Synthetic names only.
  const ZWSP = String.fromCodePoint(0x200b);
  const NBSP = String.fromCodePoint(0xa0);
  it.each([
    ['a zero-width space inside the short name', `Compare pricing against Zeph${ZWSP}yr before signing`],
    ['a fullwidth spelling', `Compare pricing against ${[...SECRET_SHORT].map((c) => String.fromCodePoint(c.charCodeAt(0) + 0xfee0)).join('')} before signing`],
    ['an NBSP-spaced mention of a multi-word name', `Compare pricing against Zephyr${NBSP}Logistics before signing`],
  ])('it still finds %s', (_label, text) => {
    expect(confidentialScope(makeSnap()).mentions(text)).toBe(true);
    expect(confidentialScope(makeSnap()).mentions('Schedule the property tour')).toBe(false);
  });
});
