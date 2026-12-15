// server/ar/apply-reports.ts
//
// Applies a sweep's reports to the arrears records, one report date at a time, oldest first (OI-415). Each
// date runs the whole cycle against what the earlier dates left: plan the writes, update the all-tenants
// evidence, clear the leases that dropped off. One sweep over several dates therefore ends where one sweep
// per date would. Deciding up front that an older report was superseded lost balances whenever the newer
// report could not settle a lease.
//
// When reports of one date disagree about a lease, or one of its accounts does not add up, the lease keeps
// the balance it had before that date and is flagged; no report of that date may then write or clear it
// (import-memory.ts keeps this between sweeps). A newer report settles it.
//
// One exception to "one sweep ends where separate sweeps would": a clear is undone when a later report of the
// same sweep has a row tied to the lease that could not be written, a SKIP row naming it included. Separate sweeps would have zeroed it
// before that report arrived.

import { mergeEvidence, type AllTenantsEvidence } from './all-tenants-evidence';
import { EMPTY_MEMORY, pruneMemory, stillWritten, type ImportMemory, type RememberedProof } from './import-memory';
import { hasPastAccountTag } from './report-label';
import { applyWritesAndClears, reportSeriesKey, type SweepReportInfo } from './clear-dropped-leases';
import { cacheKey } from './mapping-cache';
import { leasesNotProvenPaid, partitionPastTenantRows, type RosterLease, type UnresolvedPastRow } from './past-tenants';
import { planArrearsWrites, type ArrearsConflict, type PlanReport } from './plan-arrears-writes';
import type { RentManagerRow, ReportAudience } from './rent-manager-delinquency';
import { asOfMs as asOfMsOf, type DatedArrearsWrite, type EqualDateOverwrite, type RejectedStaleWrite, type UndatedConflict } from './resolve-latest';
import { leasesNamedBySkips, rowOwes, type SkippedRow } from './skipped-rows';
import type { TenantArrears } from '../../src/contracts/index';

/** Everything one report says, whatever became of each row. */
export interface ParsedReport extends Omit<PlanReport, 'skipNamed'> {
  /** Attributed rows. */
  rows: readonly DatedArrearsWrite[];
  /** Rows a cached SKIP dropped: current tenants' and past accounts'. */
  skipped: readonly SkippedRow[];
  skippedPast: readonly RentManagerRow[];
  /** Covers its whole series and matches its printed totals. */
  full: boolean;
  /** Current tenants of the whole file, every series of it. */
  currentTenants: readonly string[];
}

export interface SweepOutcome {
  /** Records that differ from the ones on file. */
  changed: Record<string, TenantArrears>;
  evidence: AllTenantsEvidence[];
  memory: ImportMemory;
  written: string[];
  cleared: string[];
  held: string[];
  /** Leases kept because a SKIP row names them, with those rows. */
  skipHeld: Map<string, SkippedRow[]>;
  /** Leases cleared although another series' older report has an owing SKIP row naming them. */
  clearedDespiteSkip: Map<string, SkippedRow[]>;
  /** Owing SKIP rows that named no lease, for the series that cleared someone. */
  unmatchedSkips: SkippedRow[];
  keptCombined: string[];
  incomplete: string[];
  /** Leases given back a higher balance they had before a report of the date lowered it. */
  restored: string[];
  conflicts: ArrearsConflict[];
  superseded: string[];
  rejectedStale: RejectedStaleWrite[];
  undatedConflict: UndatedConflict[];
  equalDateOverwrite: EqualDateOverwrite[];
}

const dateMs = (d: Date | null): number => (d === null || Number.isNaN(d.getTime()) ? -Infinity : d.getTime());
const total = (a: TenantArrears): number => a.d30 + a.d60 + a.d90 + a.d90plus;
const iso = (ms: number): string => new Date(ms).toISOString();

export function applyReports(
  persisted: Readonly<Record<string, TenantArrears>>,
  priorEvidence: readonly AllTenantsEvidence[],
  reports: readonly ParsedReport[],
  roster: readonly RosterLease[],
  cacheEntries: Readonly<Record<string, string>>,
  priorMemory: ImportMemory = EMPTY_MEMORY,
): SweepOutcome {
  const ids = [...new Set([...Object.keys(persisted), ...reports.flatMap((r) => r.rows.map((w) => w.leaseId)), ...roster.map((l) => l.id)])];
  const named = <R extends SkippedRow>(rows: readonly R[]): Map<string, R[]> => leasesNamedBySkips(rows, ids, roster, cacheEntries);
  const holds = (audience: ReportAudience, unresolvedPast: readonly UnresolvedPastRow[], skippedPast: ReadonlyMap<string, unknown>): Set<string> =>
    new Set([...leasesNotProvenPaid({ audience, unresolvedPast }, ids, roster), ...skippedPast.keys()]);

  const views = reports.map((report) => {
    const past = named(report.skippedPast);
    const skips = new Map<string, SkippedRow[]>(named(report.skipped));
    for (const [id, rows] of past) skips.set(id, [...(skips.get(id) ?? []), ...rows]);
    const { sourceFile, asOfDate, audience, partial, hadUnresolvedRow } = report;
    const info: SweepReportInfo = {
      sourceFile,
      asOfDate,
      hadUnresolvedRow,
      skippedLeaseIds: new Set(skips.keys()),
      ...(audience === undefined ? {} : { audience, partial, holdLeaseIds: holds(audience, report.unresolvedPast, past) }),
    };
    // Every lease the report ties a row to, written or not: none of them is absent from it.
    const listed = [...new Set([...report.rows, ...report.unwritten].map((r) => r.leaseId))].map((leaseId) => ({
      leaseId,
      arrears: { d30: 0, d60: 0, d90: 0, d90plus: 0, asOfDate, sourceFile } satisfies TenantArrears,
    }));
    return { report, ms: dateMs(asOfDate), info, skips, listed, plan: { ...report, skipNamed: new Set(skips.keys()) } };
  });

  const state: Record<string, TenantArrears> = { ...persisted };
  let evidence = [...priorEvidence];
  // A report of this sweep re-imported replaces what memory says about it.
  const sources = new Set(reports.map((r) => r.sourceFile));
  const doubts = priorMemory.doubts.filter((d) => !sources.has(d.sourceFile));
  const listings = priorMemory.listings.filter((d) => !sources.has(d.sourceFile));
  const priorProofs = priorMemory.proofs.filter((p) => !sources.has(p.sourceFile));
  const remembered: SweepReportInfo[] = priorProofs.map((p) => ({
    sourceFile: p.sourceFile,
    asOfDate: new Date(p.asOfDate),
    hadUnresolvedRow: p.hadUnresolvedRow,
    skippedLeaseIds: new Set(p.skippedLeaseIds),
    ...(p.audience === undefined ? {} : { audience: p.audience, partial: p.partial, holdLeaseIds: new Set(p.holdLeaseIds) }),
  }));
  const replaced = { ...priorMemory.replaced };
  const halves = { ...priorMemory.halves };
  const written = new Set<string>();
  const cleared = new Map<string, { at: number; before: TenantArrears }>();
  const held = new Set<string>();
  const skipHeld = new Set<string>();
  const keptCombined = new Set<string>();
  const incomplete = new Set<string>();
  const restored = new Set<string>();
  const conflicts = new Map<string, ArrearsConflict>();
  const rejectedStale = new Map<string, RejectedStaleWrite>();
  const undatedConflict = new Map<string, UndatedConflict>();
  const equalDateOverwrite: EqualDateOverwrite[] = [];
  /** A date that writes or clears a lease settles whatever an earlier one left open. */
  const settle = (id: string): void => {
    for (const open of [held, skipHeld, keptCombined, incomplete, restored, conflicts, rejectedStale, undatedConflict]) open.delete(id);
  };
  /** Change a lease's record, remembering what it had before this date first changed it. */
  const put = (id: string, next: TenantArrears, at: number): void => {
    const prior = replaced[id];
    const keep = prior !== undefined && Date.parse(prior.asOfDate) === at && stillWritten(state[id], prior.after);
    if (at !== -Infinity) replaced[id] = { asOfDate: iso(at), before: keep ? prior.before : (state[id] ?? null), after: next };
    state[id] = next;
  };
  /** A doubt as a row that lists the lease: nothing short of a newer report of its series may clear it. */
  const asListing = (d: { leaseId: string; asOfDate: string; sourceFile: string }) => ({
    leaseId: d.leaseId,
    arrears: { d30: 0, d60: 0, d90: 0, d90plus: 0, asOfDate: new Date(d.asOfDate), sourceFile: d.sourceFile } satisfies TenantArrears,
  });

  for (const at of [...new Set(views.map((v) => v.ms))].sort((a, b) => a - b)) {
    const now = views.filter((v) => v.ms === at);
    const earlier = views.filter((v) => v.ms < at);
    const frozen = new Set(doubts.filter((d) => Date.parse(d.asOfDate) === at).map((d) => d.leaseId));
    const recordHalves = new Map(
      Object.entries(halves)
        .filter(([id, h]) => state[id]?.sourceFile === h.sourceFile && asOfMsOf(state[id]!) === Date.parse(h.asOfDate))
        .map(([id, h]) => [id, h.half] as const),
    );
    const plan = planArrearsWrites(now.flatMap((v) => v.report.rows), state, now.map((v) => v.plan), roster, frozen, recordHalves);

    evidence = mergeEvidence(evidence, now.flatMap((v) => evidenceOf(v.report)));
    // Past tenants that earlier all-tenants exports left unsettled still hold (all-tenants-evidence.ts),
    // judged against today's rulings. `partial` marks them as unable to clear anyone.
    const seen = new Set([...earlier, ...now].map((v) => v.report.sourceFile));
    const earlierHolds = evidence
      .filter((e) => !seen.has(e.sourceFile))
      .map((e): SweepReportInfo => {
        const judged = partitionPastTenantRows(e.unresolvedPast, cacheEntries, roster, e.currentNamesakes);
        const past = named(judged.skippedRows);
        return {
          sourceFile: e.sourceFile,
          asOfDate: new Date(e.asOfDate),
          hadUnresolvedRow: false,
          audience: 'all',
          partial: true,
          skippedLeaseIds: new Set(past.keys()),
          holdLeaseIds: holds('all', judged.unresolved, past),
        };
      });

    // A lease this date cannot settle keeps the balance it had before the date, if that was higher.
    for (const { leaseId, sourceFile } of plan.doubted) {
      if (!doubts.some((d) => d.leaseId === leaseId && Date.parse(d.asOfDate) === at)) doubts.push({ leaseId, asOfDate: iso(at), sourceFile });
    }
    for (const id of new Set([...frozen, ...plan.doubted.map((d) => d.leaseId)])) {
      const prior = replaced[id];
      const record = state[id];
      if (prior === undefined || record === undefined || Date.parse(prior.asOfDate) !== at || !stillWritten(record, prior.after)) continue;
      if (prior.before === null || total(prior.before) <= total(record)) continue;
      state[id] = prior.before;
      delete replaced[id];
      restored.add(id);
      written.delete(id);
      cleared.delete(id);
      if (prior.before !== persisted[id]) written.add(id);
    }

    // A row tied to a lease that this date could not write (a SKIP row naming it included) undoes a clear an
    // earlier date of the sweep made.
    const writtenNow = new Set(plan.toWrite.map((w) => w.leaseId));
    const tiedNow = now.flatMap((v) => [...v.listed.map((l) => l.leaseId), ...(v.info.skippedLeaseIds ?? [])]);
    for (const id of new Set([...tiedNow, ...frozen])) {
      const clear = cleared.get(id);
      if (clear === undefined || writtenNow.has(id) || clear.at >= at) continue;
      state[id] = clear.before;
      cleared.delete(id);
      // The SKIP row stays evidence, like a tied row: a newer report of its own series must answer it.
      for (const v of now) {
        if (v.info.skippedLeaseIds?.has(id) && at !== -Infinity) listings.push({ leaseId: id, asOfDate: iso(at), sourceFile: v.report.sourceFile });
      }
      if (clear.before !== persisted[id]) written.add(id);
    }

    const before: Record<string, TenantArrears> = { ...state };
    for (const w of plan.toWrite) before[w.leaseId] = w.arrears;
    const step = applyWritesAndClears(
      state,
      [...remembered, ...[...earlier, ...now].map((v) => v.info), ...earlierHolds],
      plan.toWrite,
      [...[...earlier, ...now].flatMap((v) => v.listed), ...doubts.map(asListing), ...listings.map(asListing)],
    );
    const clearedNow = new Set(step.clearedLeaseIds);
    for (const w of plan.toWrite.filter((x) => !clearedNow.has(x.leaseId))) {
      put(w.leaseId, w.arrears, at);
      if (hasPastAccountTag(w.arrears.sourceFile ?? '')) {
        const report = now.find((v) => v.report.rows.includes(w))?.report;
        halves[w.leaseId] = { asOfDate: iso(at), sourceFile: w.arrears.sourceFile!, half: report?.currentHalves.get(w.leaseId) ?? { d30: 0, d60: 0, d90: 0, d90plus: 0 } };
      }
      settle(w.leaseId);
      cleared.delete(w.leaseId);
      written.add(w.leaseId);
    }
    for (const id of step.clearedLeaseIds) {
      const was = before[id]!;
      put(id, step.newArrears[id]!, asOfMsOf(step.newArrears[id]!));
      settle(id);
      written.delete(id);
      cleared.set(id, { at, before: cleared.get(id)?.before ?? was });
    }
    // Rows of this date tied to a lease that it did not write stay evidence against clearing it.
    const changedNow = new Set([...plan.toWrite.map((w) => w.leaseId), ...step.clearedLeaseIds]);
    for (const v of now) {
      for (const l of v.listed) if (at !== -Infinity && !changedNow.has(l.leaseId)) listings.push({ leaseId: l.leaseId, asOfDate: iso(at), sourceFile: v.report.sourceFile });
    }
    for (const id of step.heldLeaseIds) held.add(id);
    for (const id of step.skipHeldLeaseIds) skipHeld.add(id);
    for (const id of plan.keptCombined) keptCombined.add(id);
    for (const id of plan.incomplete) incomplete.add(id);
    for (const c of plan.conflicts) conflicts.set(c.leaseId, c);
    for (const r of plan.rejectedStale) if (!written.has(r.leaseId)) rejectedStale.set(r.leaseId, r);
    for (const r of plan.undatedConflict) undatedConflict.set(r.leaseId, r);
    equalDateOverwrite.push(...plan.equalDateOverwrite);
  }

  const seriesOf = (id: string): string => reportSeriesKey(state[id]!.sourceFile ?? '');
  const clearedSeries = new Set([...cleared.keys()].map(seriesOf));
  const clearedDespiteSkip = new Map<string, SkippedRow[]>();
  for (const id of cleared.keys()) {
    const rows = views.filter((v) => reportSeriesKey(v.report.sourceFile) !== seriesOf(id)).flatMap((v) => v.skips.get(id) ?? []);
    if (rows.length > 0) clearedDespiteSkip.set(id, rows);
  }
  const reportCount = new Map<string, number>();
  for (const v of views) for (const id of new Set(v.report.rows.map((r) => r.leaseId))) reportCount.set(id, (reportCount.get(id) ?? 0) + 1);

  return {
    changed: Object.fromEntries(Object.entries(state).filter(([id, a]) => a !== persisted[id])),
    evidence,
    memory: pruneMemory({ doubts, listings, proofs: newestProofs([...priorProofs, ...views.filter((v) => v.ms !== -Infinity).map((v) => toProof(v.info))]), replaced, halves }, state),
    written: [...written],
    cleared: [...cleared.keys()],
    held: [...held].filter((id) => !skipHeld.has(id)),
    skipHeld: new Map([...skipHeld].map((id) => [id, views.flatMap((v) => v.skips.get(id) ?? [])])),
    clearedDespiteSkip,
    unmatchedSkips: views
      .filter((v) => clearedSeries.has(reportSeriesKey(v.report.sourceFile)))
      .flatMap((v) => {
        const matched = new Set([...v.skips.values()].flat());
        return v.report.skipped.filter((row) => rowOwes(row) && !matched.has(row));
      }),
    keptCombined: [...keptCombined],
    incomplete: [...incomplete],
    restored: [...restored],
    conflicts: [...conflicts.values()],
    superseded: [...reportCount].filter(([, n]) => n > 1).map(([id]) => id),
    rejectedStale: [...rejectedStale.values()],
    undatedConflict: [...undatedConflict.values()],
    equalDateOverwrite,
  };
}

function toProof(info: SweepReportInfo): RememberedProof {
  return {
    sourceFile: info.sourceFile,
    asOfDate: info.asOfDate!.toISOString(),
    ...(info.audience === undefined ? {} : { audience: info.audience }),
    partial: info.partial === true,
    hadUnresolvedRow: info.hadUnresolvedRow,
    // Past-tenant holds are not kept: the all-tenants evidence carries them between sweeps and checks them
    // against the rulings made since.
    holdLeaseIds: [],
    skippedLeaseIds: [...(info.skippedLeaseIds ?? [])].sort(),
  };
}

/** Per series, audience and coverage, the reports at the newest date: what can still prove a tenant absent, or
 *  hold one. */
function newestProofs(proofs: readonly RememberedProof[]): RememberedProof[] {
  const group = (p: RememberedProof): string => `${reportSeriesKey(p.sourceFile)}|${p.audience ?? ''}|${p.partial}`;
  const newest = new Map<string, number>();
  for (const p of proofs) newest.set(group(p), Math.max(newest.get(group(p)) ?? -Infinity, Date.parse(p.asOfDate)));
  const bySource = new Map(proofs.filter((p) => Date.parse(p.asOfDate) === newest.get(group(p))).map((p) => [p.sourceFile, p] as const));
  return [...bySource.values()].sort((a, b) => (a.sourceFile < b.sourceFile ? -1 : 1));
}

/** What a report leaves for later sweeps to remember: all-tenants exports only. */
function evidenceOf(report: ParsedReport): AllTenantsEvidence[] {
  if (report.audience !== 'all' || report.asOfDate === null) return [];
  const unresolvedPast = [...report.unresolvedPast.map(({ ruledLeaseId: _ruled, ...row }) => row), ...report.skippedPast];
  const names = new Set(unresolvedPast.map((r) => cacheKey(r.tenant)));
  return [
    {
      sourceFile: report.sourceFile,
      asOfDate: report.asOfDate.toISOString(),
      full: report.full,
      unresolvedPast,
      currentNamesakes: [...new Set(report.currentTenants.filter((t) => names.has(cacheKey(t))))],
    },
  ];
}

/** Reports whose review rows need not be queued, because a newer full all-tenants export of the series lists
 *  everyone who still owes, matched or not. Their balances are imported all the same. */
export function reviewsSuperseded(reports: readonly ParsedReport[]): Set<string> {
  const newer = (n: ParsedReport, r: ParsedReport): boolean =>
    n.audience === 'all' && n.full && dateMs(n.asOfDate) > dateMs(r.asOfDate) && reportSeriesKey(n.sourceFile) === reportSeriesKey(r.sourceFile);
  return new Set(reports.filter((r) => reports.some((n) => newer(n, r))).map((r) => r.sourceFile));
}
