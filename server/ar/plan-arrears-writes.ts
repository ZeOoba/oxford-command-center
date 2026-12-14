// server/ar/plan-arrears-writes.ts
//
// Decides which of a sweep's rows become each lease's record (OI-415).
//
// Each lease is worked through in report-date order against the record on file, so one sweep over several
// reports ends where separate sweeps in date order would. Picking the newest row first and testing only
// that one against the record let a refused newest row hide an older row that should have been written.
//
// A record whose label carries the past-account tag is a sum: a current account plus a past one. It is
// replaced only by proof that covers both (provesWholeBalance). Anything less leaves it as it is.
//
// Rows that cannot be reconciled are a conflict: nothing is written at that date and a person decides.

import type { ReportAudience } from './rent-manager-delinquency';
import { reportSeriesKey } from './clear-dropped-leases';
import { hasPastAccountTag, withoutPastAccountTag } from './report-label';
import { leasesNotProvenPaid, type RosterLease, type UnresolvedPastRow } from './past-tenants';
import {
  asOfMs,
  filterAgainstPersisted,
  resolveLatestArrears,
  sameBuckets,
  type DatedArrearsWrite,
  type EqualDateOverwrite,
  type RejectedStaleWrite,
  type UndatedConflict,
} from './resolve-latest';
import type { TenantArrears } from '../../src/contracts/index';

export interface PlanReport {
  sourceFile: string;
  asOfDate: Date | null;
  /** Rent Manager reports only, as are `partial` and `properties`. */
  audience?: ReportAudience;
  partial?: boolean;
  properties?: readonly string[];
  hadUnresolvedRow: boolean;
  unresolvedPast: readonly UnresolvedPastRow[];
  /** Leases this report's current rows write while a past account that may be theirs is unsettled. */
  halfOnly: ReadonlySet<string>;
}

/** 'disagree': reports for one date give different balances. 'separate-accounts': they cover different
 *  properties, so each may hold only part of the debt, whether or not the amounts match. */
export interface ArrearsConflict {
  leaseId: string;
  kind: 'disagree' | 'separate-accounts';
  rows: DatedArrearsWrite[];
}

export interface ArrearsPlan {
  toWrite: DatedArrearsWrite[];
  /** Leases with a row refused because it would replace a combined balance with part of it. */
  keptCombined: string[];
  conflicts: ArrearsConflict[];
  superseded: string[];
  rejectedStale: RejectedStaleWrite[];
  undatedConflict: UndatedConflict[];
  equalDateOverwrite: EqualDateOverwrite[];
}

const total = (a: TenantArrears): number => a.d30 + a.d60 + a.d90 + a.d90plus;
const labelOf = (a: TenantArrears): string => withoutPastAccountTag(a.sourceFile ?? '');

export function planArrearsWrites(
  rows: readonly DatedArrearsWrite[],
  persisted: Readonly<Record<string, TenantArrears>>,
  reports: readonly PlanReport[],
  roster: readonly RosterLease[],
): ArrearsPlan {
  const byLabel = new Map(reports.map((r) => [r.sourceFile, r] as const));
  const reportOf = (row: DatedArrearsWrite): PlanReport | undefined => byLabel.get(labelOf(row.arrears));
  const settled = (r: PlanReport, leaseId: string): boolean =>
    r.audience === 'all' && !r.hadUnresolvedRow && !r.halfOnly.has(leaseId) && leasesNotProvenPaid({ audience: 'all', unresolvedPast: r.unresolvedPast }, [leaseId], roster).size === 0;

  /** May `row` replace this combined balance? Only if an all-tenants report of the record's series that
   *  covers the whole series, adds up and leaves nothing unsettled that could be this lease is the row's
   *  own report, or dates from between the record and the row. A re-import of the record's own report
   *  covers what the record did, so it need not cover the series. */
  const provesWholeBalance = (row: DatedArrearsWrite, record: TenantArrears): boolean => {
    const own = reportOf(row);
    if (own === undefined || own.audience === undefined) return true; // not a Rent Manager report
    if (labelOf(row.arrears) === labelOf(record)) return settled(own, row.leaseId);
    const series = reportSeriesKey(labelOf(record));
    return reports.some((r) => {
      if (r.partial || r.asOfDate === null || reportSeriesKey(r.sourceFile) !== series || !settled(r, row.leaseId)) return false;
      const at = r.asOfDate.getTime();
      return r === own || (at > asOfMs(record) && at <= asOfMs(row.arrears));
    });
  };

  /** Same-date rows that add up to the debt rather than describe it twice. */
  const separateAccounts = (group: readonly DatedArrearsWrite[]): boolean =>
    group.some((a, i) =>
      group.slice(i + 1).some((b) => {
        const [pa, pb] = [reportOf(a)?.properties, reportOf(b)?.properties];
        if (!pa?.length || !pb?.length || total(a.arrears) === 0 || total(b.arrears) === 0) return false;
        const names = new Set(pa.map((p) => p.trim().toLowerCase()));
        return !pb.some((p) => names.has(p.trim().toLowerCase()));
      }),
    );

  /** A one-property export of a date already on file from another export of the series: it may list another
   *  of the lease's accounts, so a different amount is not a correction. */
  const otherPartOfSameDate = (row: DatedArrearsWrite, record: TenantArrears | undefined): boolean =>
    record !== undefined &&
    reportOf(row)?.partial === true &&
    asOfMs(row.arrears) === asOfMs(record) &&
    labelOf(row.arrears) !== labelOf(record) &&
    reportSeriesKey(labelOf(row.arrears)) === reportSeriesKey(labelOf(record)) &&
    total(record) !== 0 &&
    !sameBuckets(row.arrears, record);

  const plan: ArrearsPlan = { toWrite: [], keptCombined: [], conflicts: [], superseded: [], rejectedStale: [], undatedConflict: [], equalDateOverwrite: [] };
  const byLease = new Map<string, DatedArrearsWrite[]>();
  for (const row of rows) byLease.set(row.leaseId, [...(byLease.get(row.leaseId) ?? []), row]);

  for (const [leaseId, own] of byLease) {
    if (own.length > 1) plan.superseded.push(leaseId);
    let record: TenantArrears | undefined = persisted[leaseId];
    let written: DatedArrearsWrite | undefined;
    let conflict: ArrearsConflict | undefined;
    let last: ReturnType<typeof filterAgainstPersisted> | undefined;
    let keptCombined = false;
    for (const at of [...new Set(own.map((r) => asOfMs(r.arrears)))].sort((a, b) => a - b)) {
      let group = own.filter((r) => asOfMs(r.arrears) === at);
      if (record === undefined || at >= asOfMs(record)) {
        // Within one date, a combined row is not contradicted by a report that lists only its current half.
        if (group.some((r) => hasPastAccountTag(r.arrears.sourceFile ?? ''))) {
          const half = (r: DatedArrearsWrite): boolean => {
            const report = reportOf(r);
            return !hasPastAccountTag(r.arrears.sourceFile ?? '') && (report?.audience === 'current' || report?.halfOnly.has(leaseId) === true);
          };
          keptCombined ||= group.some(half);
          group = group.filter((r) => !half(r));
        }
        const combined = record !== undefined && hasPastAccountTag(record.sourceFile ?? '') ? record : undefined;
        if (combined !== undefined) {
          const proven = group.filter((r) => provesWholeBalance(r, combined));
          keptCombined ||= proven.length < group.length;
          group = proven;
        }
        if (group.length === 0) continue;
        const separate = separateAccounts(group) || group.some((r) => otherPartOfSameDate(r, record));
        if (separate || resolveLatestArrears(group).ambiguousTies.length > 0) {
          conflict = { leaseId, kind: separate ? 'separate-accounts' : 'disagree', rows: group };
          continue;
        }
      }
      last = filterAgainstPersisted(resolveLatestArrears(group).resolved, record === undefined ? {} : { [leaseId]: record });
      if (last.toWrite.length > 0) {
        written = last.toWrite[0]!;
        record = written.arrears;
        conflict = undefined; // a later report settles an earlier conflict
      }
    }
    if (written !== undefined) plan.toWrite.push(written);
    if (keptCombined) plan.keptCombined.push(leaseId);
    if (conflict !== undefined) plan.conflicts.push(conflict);
    if (last !== undefined) {
      if (written === undefined) {
        plan.rejectedStale.push(...last.rejectedStale);
        plan.undatedConflict.push(...last.undatedConflict);
      }
      plan.equalDateOverwrite.push(...last.equalDateOverwrite);
    }
  }
  return plan;
}
