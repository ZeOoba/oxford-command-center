import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import type { DealStage, RenewalStage } from '../../src/contracts/index';
import { AcquisitionInput } from '../../src/contracts/acquisition';
import type { brain as BrainSingleton } from '../../server/brain';
import type * as ReconcileRuntimeModule from '../../server/reconcile-runtime';
import type * as RenameRetryModule from '../../server/lib/rename-retry';
import type * as RealDataStatusModule from '../../server/real-data-status';

/**
 * Orchestration tests for the live Brain (server/brain.ts) — the in-memory single source of
 * truth for Spine A. All collaborators (workbook parse, overlay merge, runtime reconcile,
 * QuickBooks, tenant scorecards, file watcher) are mocked so we can assert the orchestration
 * itself: refresh state machine, reconcile-flag merging, snapshot persistence, fallback
 * recovery, and the write-back guards.
 */

// Shared, mutable test state — hoisted above the vi.mock factories so they can read it.
const h = vi.hoisted(() => {
  const tmp = (process.env.TMPDIR || '/tmp').replace(/\/$/, '');
  return {
    snapshotPath: `${tmp}/oxford-brain-test-${process.pid}/portfolio.json`,
    parseError: null as Error | null,
    reconcileFlags: [] as unknown[],
    /** The overlay applyOverlay last received — lets us assert write-backs mutate it. */
    lastOverlay: null as Record<string, unknown> | null,
    tenantIds: [] as string[],
    base: null as Record<string, unknown> | null,
    /** DealsLoad.degraded as parseWorkbook now reports it (2026-08-11 sweep H1). */
    dealsDegraded: null as { reason: string; detail: string } | null,
    /** Overlay precondition result Brain.persist sees; null => healthy (2026-09-06 refute). */
    overlayRefusal: null as { refuse: true; reason: string } | null,
    overlayPath: '/tmp/test-overlay.json',
    /** What syntheticDataFlags() reports (refute 2026-11-11 F3: rederive must keep these). */
    syntheticFlags: [] as unknown[],
  };
});

function makeBase(): Record<string, unknown> {
  return {
    deals: [{ id: 'd1' }],
    leases: [{ id: 'l1' }],
    properties: [{ id: 'p1' }],
    dataQuality: [],
  };
}

function makeBaseWithLeaseIds(ids: string[]): Record<string, unknown> {
  return { ...makeBase(), leases: ids.map((id) => ({ id })) };
}

vi.mock('../../server/config', () => ({
  workbookPath: () => '/nonexistent/oxford-test-workbook.xlsx',
  SNAPSHOT_PATH: h.snapshotPath,
  serverPort: () => 8911,
  WORKBOOK_AS_OF: '2026-06-01',
  // setTenantNote passes the run date to tenantScorecards (OI-023) — ids-only usage, any date works.
  referenceDate: () => '2026-07-22',
}));

vi.mock('../../server/workbook/parse', () => ({
  parseWorkbook: vi.fn(async () => {
    if (h.parseError) throw h.parseError;
    return { snapshot: h.base, flags: [], dealsDegraded: h.dealsDegraded };
  }),
}));

vi.mock('../../server/overlay', () => ({
  loadOverlay: vi.fn(() => ({
    dealStages: {}, tasks: [], renewalStages: {}, tenantNotes: {},
    dealComps: {}, noiBudgets: {}, tenantArrears: {}, acquisitionInputs: {}, leaseRunAssumptions: {},
  })),
  saveOverlay: vi.fn(),
  readOverlay: vi.fn(async () => ({
    dealStages: {}, tasks: [], renewalStages: {}, tenantNotes: {},
    dealComps: {}, noiBudgets: {}, tenantArrears: {}, acquisitionInputs: {}, leaseRunAssumptions: {},
  })),
  // Write-backs are queued read-modify-writes now (item 1.5, covered for real in
  // brain-overlay-sync.test.ts); here the "disk" is an empty overlay and the mutation result is
  // what Brain adopts.
  mutateOverlay: vi.fn(async (mutate: (o: Record<string, unknown>) => Record<string, unknown>) => mutate({
    dealStages: {}, tasks: [], renewalStages: {}, tenantNotes: {},
    dealComps: {}, noiBudgets: {}, tenantArrears: {}, acquisitionInputs: {}, leaseRunAssumptions: {}, marketRents: {},
  })),
  applyOverlay: vi.fn((s: Record<string, unknown>, o: Record<string, unknown>) => {
    h.lastOverlay = o;
    return { ...s };
  }),
  // Brain.persist gates the mirror write on the overlay precondition (2026-09-06). Mocked HEALTHY
  // by default so the existing gate tests below still exercise their own subject; h.overlayRefusal
  // drives the refusal path in its own test. A partial mock factory silently yields `undefined` for
  // any export it omits, which is what made 21 tests here fail the moment brain.ts imported these.
  overlayPath: vi.fn(() => h.overlayPath),
  evaluateOverlayPrecondition: vi.fn(() => h.overlayRefusal ?? { refuse: false }),
}));

// Only checkSnapshot is stubbed; hasReconciliationError keeps its REAL implementation via
// importOriginal, so these tests exercise the actual severity/entity predicate the publication gate
// depends on rather than a copy of it that could drift.
vi.mock('../../server/reconcile-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof ReconcileRuntimeModule>()),
  checkSnapshot: vi.fn(() => h.reconcileFlags),
}));

vi.mock('../../server/real-data-status', async (importOriginal) => ({
  ...(await importOriginal<typeof RealDataStatusModule>()),
  syntheticDataFlags: vi.fn(() => h.syntheticFlags),
}));

vi.mock('../../server/sources/quickbooks', () => ({
  resolveQuickbooks: vi.fn(() => ({ quickbooks: null, preservedFrom: null })),
}));

vi.mock('../../src/brain/tenants', () => ({
  tenantScorecards: vi.fn(() => h.tenantIds.map((id) => ({ id }))),
}));

vi.mock('chokidar', () => ({
  watch: vi.fn(() => ({ on: vi.fn() })),
}));

// Pass-through spy: persist() must publish the mirror through the transient-lock rename retry
// (the retry behaviour itself is covered in alerts-store.test.ts).
vi.mock('../../server/lib/rename-retry', async (importOriginal) => {
  const actual = await importOriginal<typeof RenameRetryModule>();
  return { ...actual, renameSyncWithRetry: vi.fn(actual.renameSyncWithRetry) };
});

let brain: typeof BrainSingleton;

beforeEach(async () => {
  h.parseError = null;
  h.reconcileFlags = [];
  h.tenantIds = [];
  h.lastOverlay = null;
  h.base = makeBase();
  h.dealsDegraded = null;
  h.overlayRefusal = null;
  h.syntheticFlags = [];
  rmSync(h.snapshotPath, { force: true });
  vi.clearAllMocks();
  vi.resetModules();
  ({ brain } = await import('../../server/brain'));
});

afterAll(() => {
  rmSync(h.snapshotPath, { force: true });
});

/**
 * 2026-08-11 integrity sweep, H1 (found independently by 2 of 3 refuter lenses).
 *
 * PR #265 closed the seed-placeholder wipe for both CLI writers, but Brain.persist — the THIRD
 * writer of portfolio.json — gated only on hasDealsPipelineFailure(), which matches error-severity
 * flags. `not-configured` (no NOTION_TOKEN) deliberately raises NO flag so a dev server isn't
 * permanently "dirty", and requireLiveDealsSource (which does treat a missing token as the same
 * wipe as a failed fetch) has zero server-side callers. So a token-less live server deterministically
 * rewrote the git-tracked, unattended-auto-committed mirror with the ~6-deal seed set on every
 * refresh — the exact 2026-08-09 signature, reachable in normal use via a worktree env-drop.
 */
describe('Brain.persist — deals-degradation mirror guard', () => {
  it('declines the mirror write when the deals source is not configured, but keeps serving', async () => {
    h.dealsDegraded = { reason: 'not-configured', detail: 'NOTION_TOKEN is not set' };

    const state = await brain.refresh();

    // Serving is unchanged — the UI staying up matters more than the deals section being live.
    expect(state.status).toBe('fresh');
    expect(brain.getSnapshot()).not.toBeNull();
    // The shared mirror must NOT carry seed placeholders.
    expect(existsSync(h.snapshotPath)).toBe(false);
  });

  it('leaves a pre-existing good mirror byte-intact rather than overwriting it with seed', async () => {
    mkdirSync(dirname(h.snapshotPath), { recursive: true });
    const lastGood = JSON.stringify({ deals: [{ id: 'live-1' }, { id: 'live-2' }] });
    writeFileSync(h.snapshotPath, lastGood);
    h.dealsDegraded = { reason: 'not-configured', detail: 'NOTION_TOKEN is not set' };

    await brain.refresh();

    expect(readFileSync(h.snapshotPath, 'utf8')).toBe(lastGood);
  });

  it('also declines on the rederive write-back path, not just refresh', async () => {
    h.dealsDegraded = { reason: 'not-configured', detail: 'NOTION_TOKEN is not set' };
    await brain.refresh();
    expect(existsSync(h.snapshotPath)).toBe(false);

    // A UI write-back calls rederive() → persist() without re-parsing, so the degradation must be
    // remembered on the instance rather than re-derived from the parse result each time.
    await brain.setDealStage('d1', 'Diligence' as DealStage);

    expect(existsSync(h.snapshotPath)).toBe(false);
  });

  it('still writes the mirror when the deals source is healthy (control)', async () => {
    h.dealsDegraded = null;

    await brain.refresh();

    expect(existsSync(h.snapshotPath)).toBe(true);
  });

  /**
   * REFUTE 2026-09-06 (PR #311, 2 of 5 lenses independently). Brain is the FIFTH writer of the
   * git-tracked, auto-committed, auto-pushed portfolio.json, and the overlay precondition added to
   * the four CLI writers had not reached it. loadOverlay() fails OPEN to EMPTY_OVERLAY on a missing,
   * truncated or schema-invalid overlay, and rederive() merges that into the mirror on EVERY UI
   * write-back without re-parsing — so a server started against a bad overlay published
   * tenantArrears/arBalances/renewalStages/dealComps as EMPTY. Same policy as the deals and M365
   * gates above: decline the SHARED mirror, keep serving from memory.
   */
  it('declines the mirror when the overlay precondition refuses', async () => {
    h.overlayRefusal = { refuse: true, reason: 'overlay.json not found — refusing to proceed.' };

    await brain.refresh();
    expect(existsSync(h.snapshotPath)).toBe(false);

    // rederive() persists without re-parsing, so the gate must hold on every write-back too.
    await brain.setDealStage('d1', 'Diligence' as DealStage);
    expect(existsSync(h.snapshotPath)).toBe(false);
  });

  it('serves in memory even while declining the mirror on an overlay refusal', async () => {
    h.overlayRefusal = { refuse: true, reason: 'overlay.json not found — refusing to proceed.' };

    const state = await brain.refresh();

    // Availability over purity: the refusal must not take the live server down, only the shared
    // file. BrainState carries no snapshot field, so adoption is asserted via source/lastError.
    expect(state.source).toBe('workbook'); // adopted the live parse, not a fallback
    expect(state.lastError).toBeNull();
    expect(existsSync(h.snapshotPath)).toBe(false);
  });

  /**
   * REFUTE-PASS REGRESSION (LOW, found by 2 lenses). The first fix assigned this.dealsDegraded
   * immediately after parseWorkbook — BEFORE the anomaly-floor gate can throw and before
   * this.base/this.snapshot adopt the parse. On a floor refusal the previous CLEAN snapshot is
   * retained, but the field then described the REJECTED parse, so every later UI write-back declined
   * to mirror a snapshot whose deals were genuinely live, logging "this snapshot's
   * deals/counterparties are seed placeholders" — false for the snapshot actually being written.
   * The field must always describe the parse that was adopted.
   */
  it('does not let a refused parse’s degradation block mirroring of the clean adopted snapshot', async () => {
    h.base = makeBaseWithLeaseIds(['l1', 'l2', 'l3', 'l4']);
    await brain.refresh();
    expect(existsSync(h.snapshotPath)).toBe(true);
    rmSync(h.snapshotPath, { force: true });

    // This parse both degrades AND trips the anomaly floor, so it is never adopted.
    h.dealsDegraded = { reason: 'fetch-failed', detail: 'fetch failed' };
    h.base = makeBaseWithLeaseIds(['l1']);
    const state = await brain.refresh('file-change');
    expect(state.source).toBe('snapshot-fallback');

    // The retained snapshot's deals are live, so a write-back must still mirror it.
    await brain.setDealStage('d1', 'Diligence' as DealStage);

    expect(existsSync(h.snapshotPath)).toBe(true);
  });
});

/**
 * CATCH-UP SWEEP H2 (HIGH, 2 of 3 lenses) + M1 (MEDIUM, 2 lenses).
 *
 * H2: PR #252 wired checkSnapshot into "BOTH portfolio.json writers" — but there are FOUR
 * publication paths, and Brain.persist is the third. So the error-severity inconsistencies the CLI
 * writers refuse (workbook rent/NOI/value mismatches, duplicate property ids, near-duplicate deal
 * rows) were still published to the shared, git-tracked, auto-committed mirror by every live-server
 * refresh. brain.ts's own comment conceded it "runs neither evaluateReconciliationGate nor
 * requireLiveDealsSource".
 *
 * M1: rederive() rebuilt from base+overlay WITHOUT re-running checkSnapshot, then persisted — so
 * after any UI write-back the rewritten mirror carried the same breached numbers with the
 * reconciliation flags ABSENT, which erases conditions.ts's 'reconcile-fail' critical condition.
 * Breach intact, alarm gone. That also means H2's gate cannot fire on this path unless M1 is fixed
 * with it — they are one change, not two.
 */
describe('Brain.persist — H2/M1: reconciliation gate on the third writer', () => {
  const reconErr = { entity: 'reconciliation', field: 'cash.totalCash', issue: 'total ≠ Σ entities', severity: 'error' };
  const reconWarn = { entity: 'reconciliation', field: 'leases.annualRent', issue: 'Σ annual ≠ Σ(monthly×12)', severity: 'warn' };

  it('declines the mirror write when reconciliation reports an error, but keeps serving', async () => {
    h.reconcileFlags = [reconErr];

    const state = await brain.refresh();

    expect(state.status).toBe('fresh');
    expect(brain.getSnapshot()).not.toBeNull();
    expect(existsSync(h.snapshotPath)).toBe(false);
  });

  it('still writes when reconciliation reports only warnings (availability over purity)', async () => {
    h.reconcileFlags = [reconWarn];

    await brain.refresh();

    expect(existsSync(h.snapshotPath)).toBe(true);
  });

  it('leaves a pre-existing good mirror intact rather than overwriting it with a breached snapshot', async () => {
    mkdirSync(dirname(h.snapshotPath), { recursive: true });
    const lastGood = JSON.stringify({ deals: [{ id: 'good' }] });
    writeFileSync(h.snapshotPath, lastGood);
    h.reconcileFlags = [reconErr];

    await brain.refresh();

    expect(readFileSync(h.snapshotPath, 'utf8')).toBe(lastGood);
  });

  it('M1: rederive re-runs reconciliation, so a write-back cannot launder the flags away', async () => {
    // Healthy first refresh: mirror written.
    h.reconcileFlags = [];
    await brain.refresh();
    expect(existsSync(h.snapshotPath)).toBe(true);
    rmSync(h.snapshotPath, { force: true });

    // The snapshot becomes internally inconsistent. A UI write-back must NOT republish it flagless.
    h.reconcileFlags = [reconErr];
    await brain.setDealStage('d1', 'Diligence' as DealStage);

    expect(existsSync(h.snapshotPath)).toBe(false);
  });

  it('F3: rederive keeps the synthetic-data error flags ON the served snapshot after a write-back', async () => {
    const synthetic = { entity: 'data-source', field: 'data/snapshots/portfolio.json', issue: 'synthetic stand-in data', severity: 'error' };
    h.syntheticFlags = [synthetic];
    await brain.refresh();
    expect(brain.getSnapshot()!.dataQuality).toContainEqual(synthetic);

    await brain.setDealStage('d1', 'Diligence' as DealStage);

    expect(brain.getSnapshot()!.dataQuality).toContainEqual(synthetic);
  });

  it('M1: rederive keeps reconciliation flags ON the served snapshot', async () => {
    h.reconcileFlags = [reconWarn];
    await brain.refresh();

    await brain.setDealStage('d1', 'Diligence' as DealStage);

    const served = brain.getSnapshot()!;
    expect(served.dataQuality.some((f) => f.entity === 'reconciliation')).toBe(true);
  });
});

describe('Brain.refresh', () => {
  it('parses the workbook, reaches the fresh state, and persists the mirror', async () => {
    const events: Array<{ reason: string }> = [];
    brain.on('snapshot', (e) => events.push(e as { reason: string }));

    const state = await brain.refresh();

    expect(state.status).toBe('fresh');
    expect(state.source).toBe('workbook');
    expect(state.lastError).toBeNull();
    expect(state.flagCount).toBe(0);
    expect(brain.getSnapshot()).not.toBeNull();
    // Snapshot mirror was written and is valid JSON carrying the parsed data.
    expect(existsSync(h.snapshotPath)).toBe(true);
    const persisted = JSON.parse(readFileSync(h.snapshotPath, 'utf8')) as { deals: unknown[] };
    expect(persisted.deals).toHaveLength(1);
    expect(events).toHaveLength(1);
    expect(events[0]!.reason).toBe('manual');
  });

  it('merges runtime reconcile flags into the snapshot and the flag count', async () => {
    h.reconcileFlags = [{ code: 'NOI_MISMATCH', message: 'x' }];
    await brain.refresh();
    expect(brain.getState().flagCount).toBe(1);
    expect(brain.getSnapshot()!.dataQuality).toHaveLength(1);
  });

  it('threads the refresh reason through to subscribers', async () => {
    const reasons: string[] = [];
    brain.on('snapshot', (e) => reasons.push((e as { reason: string }).reason));
    await brain.refresh('startup');
    expect(reasons).toEqual(['startup']);
  });

  it('enters the error state when parsing fails and there is no fallback', async () => {
    h.parseError = new Error('workbook locked');
    const reasons: string[] = [];
    brain.on('snapshot', (e) => reasons.push((e as { reason: string }).reason));

    const state = await brain.refresh();

    expect(state.status).toBe('error');
    expect(state.source).toBe('none');
    expect(state.lastError).toBe('workbook locked');
    expect(brain.getSnapshot()).toBeNull();
    expect(reasons).toEqual(['manual:fallback']);
  });

  it('recovers the last good snapshot when a later parse fails', async () => {
    await brain.refresh(); // seed a good snapshot
    h.parseError = new Error('transient read error');

    const state = await brain.refresh('file-change');

    expect(state.status).toBe('fresh');
    expect(state.source).toBe('snapshot-fallback');
    expect(state.lastError).toBe('transient read error');
    expect(brain.getSnapshot()).not.toBeNull();
  });
});

describe('Brain.refresh — anomaly floor', () => {
  it('refuses to adopt a 0-lease parse and keeps serving the last good in-memory snapshot', async () => {
    await brain.refresh(); // seed: leases=[l1]
    h.base = makeBaseWithLeaseIds([]);

    const state = await brain.refresh('file-change');

    expect(state.status).toBe('fresh');
    expect(state.source).toBe('snapshot-fallback');
    expect(state.lastError).toContain('0-lease');
    expect(brain.getSnapshot()!.leases).toHaveLength(1);
    // The disk mirror from the good refresh is untouched -- the bad parse never reached persist().
    const persisted = JSON.parse(readFileSync(h.snapshotPath, 'utf8')) as { leases: unknown[] };
    expect(persisted.leases).toHaveLength(1);
  });

  it('refuses to adopt a parse that removes more than 25% of the previous lease set', async () => {
    h.base = makeBaseWithLeaseIds(['l1', 'l2', 'l3', 'l4']);
    await brain.refresh();
    h.base = makeBaseWithLeaseIds(['l1']); // 3 of 4 removed = 75%

    const state = await brain.refresh('file-change');

    expect(state.status).toBe('fresh');
    expect(state.source).toBe('snapshot-fallback');
    expect(state.lastError).toContain('removed');
    expect(brain.getSnapshot()!.leases).toHaveLength(4);
  });

  it('adopts a parse at exactly the 25% removed boundary (not > 25%)', async () => {
    h.base = makeBaseWithLeaseIds(['l1', 'l2', 'l3', 'l4']);
    await brain.refresh();
    h.base = makeBaseWithLeaseIds(['l1', 'l2', 'l3']); // 1 of 4 = 25%, not >25%

    const state = await brain.refresh('file-change');

    expect(state.status).toBe('fresh');
    expect(state.source).toBe('workbook');
    expect(brain.getSnapshot()!.leases).toHaveLength(3);
  });

  it('adopts a normal parse where leases were only added', async () => {
    h.base = makeBaseWithLeaseIds(['l1']);
    await brain.refresh();
    h.base = makeBaseWithLeaseIds(['l1', 'l2']);

    const state = await brain.refresh('file-change');

    expect(state.status).toBe('fresh');
    expect(state.source).toBe('workbook');
    expect(brain.getSnapshot()!.leases).toHaveLength(2);
  });

  it('falls back to the on-disk mirror as the baseline on the very first refresh since startup', async () => {
    // Simulate a prior server session's good snapshot on disk; THIS brain instance has never
    // refreshed yet, so this.snapshot is still null and refresh() must fall back to disk.
    mkdirSync(dirname(h.snapshotPath), { recursive: true });
    writeFileSync(
      h.snapshotPath,
      JSON.stringify({ leases: Array.from({ length: 10 }, (_, i) => ({ id: `prior-${i}` })) }),
    );
    h.base = makeBaseWithLeaseIds([]); // this process's first-ever parse comes back empty

    const state = await brain.refresh();

    // No in-memory fallback exists either (this.snapshot was never set), and the disk file isn't
    // a valid PortfolioSnapshot (loadFallback() rejects it) -- genuinely nothing safe to serve.
    expect(state.status).toBe('error');
    expect(state.lastError).toContain('0-lease');
    expect(state.lastError).toContain('10');
  });

  it('logs (does not refuse) when the on-disk baseline is corrupt on the first refresh', async () => {
    mkdirSync(dirname(h.snapshotPath), { recursive: true });
    writeFileSync(h.snapshotPath, '{ not valid json at all');
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const state = await brain.refresh();

    // A corrupt stale mirror must not block adopting a good fresh parse into memory.
    expect(state.status).toBe('fresh');
    expect(state.source).toBe('workbook');
    expect(errSpy).toHaveBeenCalled();
    expect(String(errSpy.mock.calls[0]![0])).toContain('corrupt');
    errSpy.mockRestore();
  });
});

describe('Brain.persist', () => {
  it('publishes the mirror through the transient-lock rename retry', async () => {
    const { renameSyncWithRetry } = await import('../../server/lib/rename-retry');
    await brain.refresh();
    expect(vi.mocked(renameSyncWithRetry)).toHaveBeenCalledWith(expect.stringContaining('.tmp-'), h.snapshotPath);
  });

  it('writes the mirror atomically -- no leftover tmp file after a successful refresh', async () => {
    await brain.refresh();
    const dir = dirname(h.snapshotPath);
    const leftovers = readdirSync(dir).filter((f) => f.includes('.tmp-'));
    expect(leftovers).toEqual([]);
    expect(existsSync(h.snapshotPath)).toBe(true);
  });

  it('logs (does not throw or corrupt the refresh outcome) when the mirror write fails', async () => {
    rmSync(h.snapshotPath, { force: true, recursive: true });
    mkdirSync(h.snapshotPath, { recursive: true }); // SNAPSHOT_PATH itself is now a directory
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    let state: Awaited<ReturnType<typeof brain.refresh>> | undefined;
    try {
      state = await brain.refresh();
    } finally {
      // Cleanup runs even if the assertions below throw, so the directory never leaks into the
      // next test's beforeEach -- but restoring/asserting on the spy happens AFTER, below.
      rmSync(h.snapshotPath, { force: true, recursive: true });
    }

    expect(state!.status).toBe('fresh');
    expect(state!.source).toBe('workbook');
    expect(errSpy).toHaveBeenCalled();
    expect(String(errSpy.mock.calls[0]![0])).toContain(basename(h.snapshotPath));
    errSpy.mockRestore();
  });
});

describe('Brain write-backs', () => {
  beforeEach(async () => {
    await brain.refresh(); // establish a base to write against
  });

  it('setDealStage rejects an unknown deal and accepts a known one', async () => {
    expect(await brain.setDealStage('nope', 'Closing' as DealStage)).toBe(false);

    const events: Array<{ reason: string }> = [];
    brain.on('snapshot', (e) => events.push(e as { reason: string }));
    expect(await brain.setDealStage('d1', 'Closing' as DealStage)).toBe(true);
    expect(events.at(-1)!.reason).toBe('action:deal-stage');
    expect((h.lastOverlay!.dealStages as Record<string, string>).d1).toBe('Closing');
  });

  it('setRenewalStage guards on an unknown lease', async () => {
    expect(await brain.setRenewalStage('zzz', 'In Negotiation' as RenewalStage)).toBe(false);
    expect(await brain.setRenewalStage('l1', 'In Negotiation' as RenewalStage)).toBe(true);
    expect((h.lastOverlay!.renewalStages as Record<string, string>).l1).toBe('In Negotiation');
  });

  it('setNoiBudget guards on an unknown property', async () => {
    expect(await brain.setNoiBudget('zzz', 250000)).toBe(false);
    expect(await brain.setNoiBudget('p1', 250000)).toBe(true);
    expect((h.lastOverlay!.noiBudgets as Record<string, number>).p1).toBe(250000);
  });

  it('setTenantArrears guards on an unknown lease and persists for a known one', async () => {
    const ar = { d30: 0, d60: 4000, d90: 0, d90plus: 0 };
    expect(await brain.setTenantArrears('zzz', ar)).toBe(false);
    const events: Array<{ reason: string }> = [];
    brain.on('snapshot', (e) => events.push(e as { reason: string }));
    expect(await brain.setTenantArrears('l1', ar)).toBe(true);
    expect(events.at(-1)!.reason).toBe('action:tenant-arrears');
    expect((h.lastOverlay!.tenantArrears as Record<string, unknown>).l1).toEqual(ar);
  });

  // AR-only (former-tenant) leases (server/ar/ar-only-leases.ts): the interactive importer POSTs a
  // confirmed AR-only mapping to this write-back, which used to accept roster ids only (404), while the
  // importer still saved the cache entry. An AR-only id is accepted; a registry id the roster carries
  // again writes to the roster lease as before; an unknown id is still refused.
  it('setTenantArrears accepts an AR-only lease id from the registry', async () => {
    const ar = { d30: 0, d60: 0, d90: 0, d90plus: 75 };
    const dir = mkdtempSync(join(tmpdir(), 'brain-ar-only-'));
    const reg = join(dir, 'ar-only-leases.local.json');
    writeFileSync(reg, JSON.stringify({ leases: [{ id: 'former-1', tenantName: 'Former', company: null, unit: '9', propertyKey: 'P', propertyId: null, note: 'vacated; liable' }] }));
    const prev = process.env.AR_ONLY_LEASES;
    process.env.AR_ONLY_LEASES = reg;
    try {
      expect(await brain.setTenantArrears('former-1', ar)).toBe(true);
      expect((h.lastOverlay!.tenantArrears as Record<string, unknown>)['former-1']).toEqual(ar);
      expect(await brain.setTenantArrears('zzz', ar)).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.AR_ONLY_LEASES;
      else process.env.AR_ONLY_LEASES = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Review round 3: the forecast reads marketRents[lease.id] before marketRents[propertyKey], but the
  // writer refused lease ids (and the route turned that into a 503 "not reachable").
  it('setMarketRent accepts a property key or a lease id, and names an unknown key', async () => {
    h.base = { ...makeBase(), leases: [{ id: 'l1', propertyKey: '1 Main St' }] };
    await brain.refresh();
    expect(await brain.setMarketRent('zzz', 12)).toBe('unknown-key');
    expect(await brain.setMarketRent('l1', 12.5)).toBe('saved');
    expect((h.lastOverlay!.marketRents as Record<string, number>).l1).toBe(12.5);
    expect(await brain.setMarketRent('1 Main St', 11)).toBe('saved');
    expect((h.lastOverlay!.marketRents as Record<string, number>)['1 Main St']).toBe(11);
    // 0 clears the override (the overlay contract's "absent").
    expect(await brain.setMarketRent('1 Main St', 0)).toBe('saved');
    expect((h.lastOverlay!.marketRents as Record<string, number>)['1 Main St']).toBeUndefined();
  });

  it('setMarketRent can still CLEAR a saved key that no longer matches a live lease (orphan after turnover)', async () => {
    // The tenant at p1 turned over: the live lease is 'p1-newco', but the overlay on disk still holds
    // a rent saved against the old lease id 'p1-acme' (now an orphan).
    h.base = { ...makeBase(), leases: [{ id: 'l1' }, { id: 'p1-newco', propertyKey: '1 Main St' }] };
    await brain.refresh();
    expect(await brain.setMarketRent('p1-acme', 13)).toBe('unknown-key'); // a positive write must name a live key
    // The clear is judged against the overlay ON DISK (the queued read-modify-write), which holds the orphan.
    const { mutateOverlay, loadOverlay } = await import('../../server/overlay');
    const disk = {
      dealStages: {}, tasks: [], renewalStages: {}, tenantNotes: {}, dealComps: {}, noiBudgets: {},
      tenantArrears: {}, acquisitionInputs: {}, leaseRunAssumptions: {}, marketRents: { 'p1-acme': 12, '1 Main St': 11 },
    };
    vi.mocked(loadOverlay).mockReturnValueOnce(disk as never);
    vi.mocked(mutateOverlay).mockImplementationOnce((async (mutate: (o: Record<string, unknown>) => Record<string, unknown>) =>
      mutate({
        dealStages: {}, tasks: [], renewalStages: {}, tenantNotes: {}, dealComps: {}, noiBudgets: {},
        tenantArrears: {}, acquisitionInputs: {}, leaseRunAssumptions: {}, marketRents: { 'p1-acme': 12, '1 Main St': 11 },
      })) as never);
    expect(await brain.setMarketRent('p1-acme', 0)).toBe('saved'); // but the orphan is clearable
    expect(h.lastOverlay!.marketRents).toEqual({ '1 Main St': 11 });
    // A clear of a key that is on disk nowhere answers unknown-key WITHOUT publishing a no-op overlay.
    vi.mocked(mutateOverlay).mockClear();
    expect(await brain.setMarketRent('never-saved', 0)).toBe('unknown-key');
    expect(mutateOverlay).not.toHaveBeenCalled();
  });

  it('setTenantNote sets, then clears, a note for a known tenant', async () => {
    h.tenantIds = ['t1'];
    expect(await brain.setTenantNote('unknown', 'hi')).toBe(false);
    expect(await brain.setTenantNote('t1', '  remodel pending  ')).toBe(true);
    expect((h.lastOverlay!.tenantNotes as Record<string, string>).t1).toBe('remodel pending');
    // Empty note removes the key.
    expect(await brain.setTenantNote('t1', '   ')).toBe(true);
    expect((h.lastOverlay!.tenantNotes as Record<string, string>).t1).toBeUndefined();
  });

  it('setAcquisitionInput rejects an unknown deal and persists for a known one', async () => {
    const input = AcquisitionInput.parse({ dealId: 'd1', clusterTier: 'entry', stabilizedYoc: 0.09 });
    expect(await brain.setAcquisitionInput('nope', input)).toBe(false);

    const events: Array<{ reason: string }> = [];
    brain.on('snapshot', (e) => events.push(e as { reason: string }));
    expect(await brain.setAcquisitionInput('d1', input)).toBe(true);
    expect(events.at(-1)!.reason).toBe('action:acquisition-input');
    const stored = (h.lastOverlay!.acquisitionInputs as Record<string, AcquisitionInput>).d1;
    expect(stored).toBeDefined();
    expect(stored!.clusterTier).toBe('entry');
    expect(stored!.stabilizedYoc).toBeCloseTo(0.09, 9);
  });

  it('addTask prepends a user task and re-derives', async () => {
    const events: Array<{ reason: string }> = [];
    brain.on('snapshot', (e) => events.push(e as { reason: string }));
    await brain.addTask({
      id: 't-1', label: 'Call lender', section: 'Manual', role: null, type: 'Manual',
      dueDay: null, notes: null, status: 'pending', monthlyPmt: null,
    });
    expect(events.at(-1)!.reason).toBe('action:add-task');
    expect((h.lastOverlay!.tasks as unknown[])).toHaveLength(1);
  });
});

describe('Brain.startWatching', () => {
  it('records an error (and does not throw) when the workbook is absent', () => {
    expect(() => brain.startWatching()).not.toThrow();
    expect(brain.getState().lastError).toContain('Workbook not found');
  });
});
