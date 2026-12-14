// server/ar/plan-arrears-writes.ts
//
// Decides which rows of ONE report date become each lease's record (OI-415). apply-reports.ts calls it once
// per date, oldest first, against the records as they then stand.
//
// A record whose label carries the past-account tag is a sum: a current account plus a past one. It is
// replaced only by proof that covers both (provesWholeBalance). Anything less leaves it as it is.
//
// Rows that cannot be reconciled are a conflict: nothing is written at that date and a person decides.

import type { ReportAudience } from './rent-manager-delinquency';
import { reportSeriesKey } from './clear-dropped-leases';
import { hasPastAccountTag, labelAudience, withoutPastAccountTag } from './report-label';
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

type Buckets = Pick<TenantArrears, 'd30' | 'd60' | 'd90' | 'd90plus'>;

/** A row a report ties to a lease but that was not written. The tenant is on the report all the same. */
export interface UnwrittenRow {
  leaseId: string;
  property: string | null;
  past: boolean;
  /** Its charges miss the printed subtotal, so the lease's other rows of that date are only part of the debt. */
  untied: boolean;
}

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
  /** What the current rows alone come to, for a lease whose write also includes a past account. */
  currentHalves: ReadonlyMap<string, Buckets>;
  unwritten: readonly UnwrittenRow[];
  /** Leases an owing SKIP row names: that account is neither written nor settled. */
  skipNamed: ReadonlySet<string>;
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
  /** Leases not written because another of their accounts does not add up. */
  incomplete: string[];
  conflicts: ArrearsConflict[];
  rejectedStale: RejectedStaleWrite[];
  undatedConflict: UndatedConflict[];
  equalDateOverwrite: EqualDateOverwrite[];
}

const total = (a: Buckets): number => a.d30 + a.d60 + a.d90 + a.d90plus;
const labelOf = (a: TenantArrears): string => withoutPastAccountTag(a.sourceFile ?? '');
const propertyKey = (p: string): string => p.trim().toLowerCase();

/** `rows` and `reports` all carry one as-of date (or none). */
export function planArrearsWrites(
  rows: readonly DatedArrearsWrite[],
  records: Readonly<Record<string, TenantArrears>>,
  reports: readonly PlanReport[],
  roster: readonly RosterLease[],
): ArrearsPlan {
  const byLabel = new Map(reports.map((r) => [r.sourceFile, r] as const));
  const reportOf = (row: DatedArrearsWrite): PlanReport | undefined => byLabel.get(labelOf(row.arrears));
  const settled = (r: PlanReport, leaseId: string): boolean =>
    r.audience === 'all' &&
    !r.hadUnresolvedRow &&
    !r.halfOnly.has(leaseId) &&
    !r.skipNamed.has(leaseId) &&
    leasesNotProvenPaid({ audience: 'all', unresolvedPast: r.unresolvedPast }, [leaseId], roster).size === 0;

  /** May `row` replace this combined balance? Only if an all-tenants report of the record's series that
   *  covers the whole series, adds up and leaves nothing unsettled that could be this lease is the row's
   *  own report, or shares its date and is newer than the record. A re-import of the record's own report
   *  covers what the record did, so it need not cover the series. */
  const provesWholeBalance = (row: DatedArrearsWrite, record: TenantArrears): boolean => {
    const own = reportOf(row);
    if (own === undefined || own.audience === undefined) return true; // not a Rent Manager report
    if (labelOf(row.arrears) === labelOf(record)) return settled(own, row.leaseId);
    const series = reportSeriesKey(labelOf(record));
    return reports.some(
      (r) => !r.partial && r.asOfDate !== null && reportSeriesKey(r.sourceFile) === series && settled(r, row.leaseId) && (r === own || r.asOfDate.getTime() > asOfMs(record)),
    );
  };

  /** Two reports that each name their properties and share none. */
  const disjoint = (a: DatedArrearsWrite, b: DatedArrearsWrite): boolean => {
    const [pa, pb] = [reportOf(a)?.properties, reportOf(b)?.properties];
    if (!pa?.length || !pb?.length) return false;
    const names = new Set(pa.map(propertyKey));
    return !pb.some((p) => names.has(propertyKey(p)));
  };

  /** Same-date rows that add up to the debt rather than describe it twice. */
  const separateAccounts = (group: readonly DatedArrearsWrite[]): boolean =>
    group.some((a, i) => group.slice(i + 1).some((b) => total(a.arrears) !== 0 && total(b.arrears) !== 0 && disjoint(a, b)));

  /** A one-property export of a date already on file from another export of the series: it may list another
   *  of the lease's accounts, so a different amount is not a correction. The exception is a record that is
   *  just the current half of this row's sum. */
  const otherPartOfSameDate = (row: DatedArrearsWrite, record: TenantArrears | undefined): boolean => {
    if (record === undefined || reportOf(row)?.partial !== true || asOfMs(row.arrears) !== asOfMs(record)) return false;
    if (labelOf(row.arrears) === labelOf(record) || reportSeriesKey(labelOf(row.arrears)) !== reportSeriesKey(labelOf(record))) return false;
    const half = hasPastAccountTag(row.arrears.sourceFile ?? '') ? reportOf(row)?.currentHalves.get(row.leaseId) : undefined;
    if (half !== undefined && labelAudience(record.sourceFile ?? '') !== 'all' && sameBuckets({ ...record, ...half }, record)) return false;
    return total(record) !== 0 && !sameBuckets(row.arrears, record);
  };

  /** Did another report of this date read in full the account that does not add up in its own? */
  const readElsewhere = (bad: { row: UnwrittenRow; report: PlanReport }, group: readonly DatedArrearsWrite[]): boolean => {
    const { property, past } = bad.row;
    if (property === null) return false;
    return group.some((g) => {
      const r = reportOf(g);
      return r !== undefined && r !== bad.report && (!past || r.audience === 'all') && r.properties?.some((p) => propertyKey(p) === propertyKey(property)) === true;
    });
  };
  const untied = new Map<string, Array<{ row: UnwrittenRow; report: PlanReport }>>();
  for (const report of reports) {
    for (const row of report.unwritten) if (row.untied) untied.set(row.leaseId, [...(untied.get(row.leaseId) ?? []), { row, report }]);
  }

  const plan: ArrearsPlan = { toWrite: [], keptCombined: [], incomplete: [], conflicts: [], rejectedStale: [], undatedConflict: [], equalDateOverwrite: [] };
  const byLease = new Map<string, DatedArrearsWrite[]>();
  for (const row of rows) byLease.set(row.leaseId, [...(byLease.get(row.leaseId) ?? []), row]);

  for (const [leaseId, own] of byLease) {
    const record: TenantArrears | undefined = records[leaseId];
    const at = asOfMs(own[0]!.arrears);
    let group = own;
    // An undated report cannot be called older than the record, so its disagreements count too.
    if (record === undefined || at === -Infinity || at >= asOfMs(record)) {
      if (untied.get(leaseId)?.some((bad) => !readElsewhere(bad, own))) {
        plan.incomplete.push(leaseId);
        continue;
      }
      // Within one date, a combined row is not contradicted by a report that lists only its current half.
      const sums = group.filter((r) => hasPastAccountTag(r.arrears.sourceFile ?? ''));
      group = group.filter((r) => {
        const report = reportOf(r);
        const half = !sums.includes(r) && (report?.audience === 'current' || report?.halfOnly.has(leaseId) === true);
        return !(half && sums.some((s) => !disjoint(s, r)));
      });
      if (record !== undefined && hasPastAccountTag(record.sourceFile ?? '')) {
        const proven = group.filter((r) => provesWholeBalance(r, record));
        if (proven.length < group.length) plan.keptCombined.push(leaseId);
        group = proven;
      }
      if (group.length === 0) continue;
      const separate = separateAccounts(group) || group.some((r) => otherPartOfSameDate(r, record));
      if (separate || resolveLatestArrears(group).ambiguousTies.length > 0) {
        plan.conflicts.push({ leaseId, kind: separate ? 'separate-accounts' : 'disagree', rows: group });
        continue;
      }
    }
    const checked = filterAgainstPersisted(resolveLatestArrears(group).resolved, record === undefined ? {} : { [leaseId]: record });
    plan.toWrite.push(...checked.toWrite);
    plan.rejectedStale.push(...checked.rejectedStale);
    plan.undatedConflict.push(...checked.undatedConflict);
    plan.equalDateOverwrite.push(...checked.equalDateOverwrite);
  }
  return plan;
}
