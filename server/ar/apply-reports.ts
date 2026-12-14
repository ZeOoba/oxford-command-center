// server/ar/apply-reports.ts
//
// Applies a sweep's reports to the arrears records, one report date at a time, oldest first (OI-415). Each
// date runs the whole cycle against what the earlier dates left: plan the writes, update the all-tenants
// evidence, clear the leases that dropped off. One sweep over several dates therefore ends where one sweep
// per date would. Deciding up front that an older report was superseded lost balances whenever the newer
// report could not settle a lease.
//
// One exception, made at the end: a clear is undone when a later report of the same sweep still names the
// lease but could not write it. Separate sweeps would have zeroed it before that report arrived.

import { mergeEvidence, type AllTenantsEvidence } from './all-tenants-evidence';
import { applyWritesAndClears, reportSeriesKey, type SweepReportInfo } from './clear-dropped-leases';
import { cacheKey } from './mapping-cache';
import { leasesNotProvenPaid, partitionPastTenantRows, type RosterLease, type UnresolvedPastRow } from './past-tenants';
import { planArrearsWrites, type ArrearsConflict, type PlanReport } from './plan-arrears-writes';
import type { RentManagerRow, ReportAudience } from './rent-manager-delinquency';
import type { DatedArrearsWrite, EqualDateOverwrite, RejectedStaleWrite, UndatedConflict } from './resolve-latest';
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
  conflicts: ArrearsConflict[];
  superseded: string[];
  rejectedStale: RejectedStaleWrite[];
  undatedConflict: UndatedConflict[];
  equalDateOverwrite: EqualDateOverwrite[];
}

const dateMs = (d: Date | null): number => (d === null || Number.isNaN(d.getTime()) ? -Infinity : d.getTime());

export function applyReports(
  persisted: Readonly<Record<string, TenantArrears>>,
  priorEvidence: readonly AllTenantsEvidence[],
  reports: readonly ParsedReport[],
  roster: readonly RosterLease[],
  cacheEntries: Readonly<Record<string, string>>,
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
  const written = new Set<string>();
  const cleared = new Map<string, { at: number; before: TenantArrears }>();
  const held = new Set<string>();
  const skipHeld = new Set<string>();
  const keptCombined = new Set<string>();
  const incomplete = new Set<string>();
  const conflicts = new Map<string, ArrearsConflict>();
  const rejectedStale = new Map<string, RejectedStaleWrite>();
  const undatedConflict = new Map<string, UndatedConflict>();
  const equalDateOverwrite: EqualDateOverwrite[] = [];
  /** A date that writes or clears a lease settles whatever an earlier one left open. */
  const settle = (id: string): void => {
    for (const open of [held, skipHeld, keptCombined, incomplete, conflicts, rejectedStale, undatedConflict]) open.delete(id);
  };

  for (const at of [...new Set(views.map((v) => v.ms))].sort((a, b) => a - b)) {
    const now = views.filter((v) => v.ms === at);
    const earlier = views.filter((v) => v.ms < at);
    const plan = planArrearsWrites(now.flatMap((v) => v.report.rows), state, now.map((v) => v.plan), roster);

    evidence = mergeEvidence(evidence, now.flatMap((v) => evidenceOf(v.report)));
    // Past tenants that earlier all-tenants exports left unsettled still hold (all-tenants-evidence.ts),
    // judged against today's rulings. `partial` marks them as unable to clear anyone.
    const sources = new Set(now.map((v) => v.report.sourceFile));
    const earlierHolds = evidence
      .filter((e) => !sources.has(e.sourceFile))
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

    const before: Record<string, TenantArrears> = { ...state };
    for (const w of plan.toWrite) before[w.leaseId] = w.arrears;
    const step = applyWritesAndClears(
      state,
      [...now.map((v) => v.info), ...earlierHolds],
      plan.toWrite,
      [...earlier, ...now].flatMap((v) => v.listed),
      earlier.map((v) => v.info),
    );
    Object.assign(state, step.newArrears);

    for (const w of plan.toWrite) {
      settle(w.leaseId);
      cleared.delete(w.leaseId);
      written.add(w.leaseId);
    }
    for (const id of step.clearedLeaseIds) {
      settle(id);
      written.delete(id);
      cleared.set(id, { at, before: cleared.get(id)?.before ?? before[id]! });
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

  for (const [id, { at, before }] of [...cleared]) {
    const later = views.filter((v) => v.ms > at);
    const series = reportSeriesKey(before.sourceFile ?? '');
    const bySkip = later.some((v) => v.skips.has(id));
    const byPast = later.some((v) => v.report.audience === 'all' && reportSeriesKey(v.report.sourceFile) === series && v.info.holdLeaseIds?.has(id));
    if (!bySkip && !byPast && !later.some((v) => v.listed.some((l) => l.leaseId === id))) continue;
    cleared.delete(id);
    state[id] = before;
    if (before !== persisted[id]) written.add(id);
    if (bySkip) skipHeld.add(id);
    else if (byPast) held.add(id);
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
    conflicts: [...conflicts.values()],
    superseded: [...reportCount].filter(([, n]) => n > 1).map(([id]) => id),
    rejectedStale: [...rejectedStale.values()],
    undatedConflict: [...undatedConflict.values()],
    equalDateOverwrite,
  };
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
