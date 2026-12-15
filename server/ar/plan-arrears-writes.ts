// server/ar/plan-arrears-writes.ts
//
// Decides which rows of ONE report date become each lease's record (OI-415). apply-reports.ts calls it once
// per date, oldest first, against the records as they then stand.
//
// A record whose label carries the past-account tag is a sum: a current account plus a past one. It is
// replaced only by proof that covers both (provesWholeBalance). Anything less leaves it as it is.
//
// Rows that cannot be reconciled are a conflict: nothing is written at that date and a person decides. A
// lease one of whose accounts does not add up is frozen at that date (import-memory.ts): no report of the
// date writes it, whatever another says. A newer report settles it.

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
 *  properties, so each may hold only part of the debt, whether or not the amounts match. `onFile`: the other
 *  side is the record on file, imported earlier from another report of the same date. */
export interface ArrearsConflict {
  leaseId: string;
  kind: 'disagree' | 'separate-accounts';
  rows: DatedArrearsWrite[];
  onFile?: true;
}

export interface ArrearsPlan {
  toWrite: DatedArrearsWrite[];
  /** Leases with a row refused because it would replace a combined balance with part of it. */
  keptCombined: string[];
  /** Leases not written because one of their accounts on a report of the date does not add up, or the
   *  date is frozen for them. */
  incomplete: string[];
  /** Leases to freeze at this date: one of their accounts does not add up, or a report contradicts the
   *  record on file of the same date. */
  doubted: Array<{ leaseId: string; sourceFile: string }>;
  conflicts: ArrearsConflict[];
  rejectedStale: RejectedStaleWrite[];
  undatedConflict: UndatedConflict[];
  equalDateOverwrite: EqualDateOverwrite[];
}

const ZERO: Buckets = { d30: 0, d60: 0, d90: 0, d90plus: 0 };
const total = (a: Buckets): number => a.d30 + a.d60 + a.d90 + a.d90plus;
const labelOf = (a: TenantArrears): string => withoutPastAccountTag(a.sourceFile ?? '');
const propertyKey = (p: string): string => p.trim().toLowerCase();

/** `rows` and `reports` all carry one as-of date (or none). */
export function planArrearsWrites(
  rows: readonly DatedArrearsWrite[],
  records: Readonly<Record<string, TenantArrears>>,
  reports: readonly PlanReport[],
  roster: readonly RosterLease[],
  /** Leases already frozen at this date. */
  frozen: ReadonlySet<string> = new Set(),
  /** For a combined record of this date: what its current account came to (import-memory.ts). */
  recordHalves: ReadonlyMap<string, Buckets> = new Map(),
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

  /** A row of the date already on file, from another report, that this row may not replace: a lower or
   *  differently spread amount (the reports disagree), any amount from a report of part of a series or of
   *  another series (it may be another of the lease's accounts). A higher amount from a full report of the
   *  record's series, or from a report that names no properties, replaces it. So does the sum whose current
   *  half the record is. A $0 record is no balance to protect. */
  const contradictsRecord = (row: DatedArrearsWrite, record: TenantArrears | undefined): boolean => {
    if (record === undefined || asOfMs(row.arrears) === -Infinity || asOfMs(row.arrears) !== asOfMs(record)) return false;
    if (labelOf(row.arrears) === labelOf(record) || total(record) === 0 || sameBuckets(row.arrears, record)) return false;
    const report = reportOf(row);
    const half = hasPastAccountTag(row.arrears.sourceFile ?? '') ? report?.currentHalves.get(row.leaseId) : undefined;
    if (half !== undefined && labelAudience(record.sourceFile ?? '') !== 'all' && sameBuckets({ ...record, ...half }, record)) return false;
    // Not the combined record's current half (dropped before this is asked), so it says something else.
    if (hasPastAccountTag(record.sourceFile ?? '') && !hasPastAccountTag(row.arrears.sourceFile ?? '')) return true;
    const rm = report?.audience !== undefined;
    const sameSeries = reportSeriesKey(labelOf(row.arrears)) === reportSeriesKey(labelOf(record));
    return !(total(row.arrears) > total(record) && (!rm || (sameSeries && report.partial !== true)));
  };

  /** Within one date a combined row explains a current-only row only if that row is exactly its current half. */
  const explainedBy = (row: DatedArrearsWrite, sum: DatedArrearsWrite): boolean => {
    const half = reportOf(sum)?.currentHalves.get(row.leaseId) ?? ZERO;
    return !disjoint(sum, row) && sameBuckets({ ...row.arrears, ...half }, row.arrears);
  };
  /** The same, for a combined record of this date imported earlier. */
  const explainedByRecord = (row: DatedArrearsWrite, record: TenantArrears | undefined): boolean => {
    if (record === undefined || !hasPastAccountTag(record.sourceFile ?? '') || hasPastAccountTag(row.arrears.sourceFile ?? '')) return false;
    const half = recordHalves.get(row.leaseId);
    return half !== undefined && asOfMs(row.arrears) === asOfMs(record) && sameBuckets({ ...row.arrears, ...half }, row.arrears);
  };
  const untied = new Map<string, string>(); // lease → a report whose account of it does not add up
  for (const report of reports) for (const row of report.unwritten) if (row.untied) untied.set(row.leaseId, report.sourceFile);

  const plan: ArrearsPlan = { toWrite: [], keptCombined: [], incomplete: [], doubted: [], conflicts: [], rejectedStale: [], undatedConflict: [], equalDateOverwrite: [] };
  const byLease = new Map<string, DatedArrearsWrite[]>();
  for (const row of rows) byLease.set(row.leaseId, [...(byLease.get(row.leaseId) ?? []), row]);

  const day = reports[0]?.asOfDate;
  for (const [leaseId, sourceFile] of untied) {
    if (day != null && !Number.isNaN(day.getTime())) plan.doubted.push({ leaseId, sourceFile });
    if (!byLease.has(leaseId)) plan.incomplete.push(leaseId);
  }
  for (const [leaseId, own] of byLease) {
    const record: TenantArrears | undefined = records[leaseId];
    const at = asOfMs(own[0]!.arrears);
    let group = own;
    // An undated report cannot be called older than the record, so its disagreements count too.
    if (record === undefined || at === -Infinity || at >= asOfMs(record)) {
      if (untied.has(leaseId) || (frozen.has(leaseId) && at !== -Infinity)) {
        plan.incomplete.push(leaseId);
        continue;
      }
      // Within one date, a combined row is not contradicted by a report that lists only its current half.
      const sums = group.filter((r) => hasPastAccountTag(r.arrears.sourceFile ?? ''));
      group = group.filter((r) => !(!sums.includes(r) && sums.some((s) => explainedBy(r, s))) && !explainedByRecord(r, record));
      if (group.length === 0) continue;
      const separate = separateAccounts(group);
      if (separate || resolveLatestArrears(group).ambiguousTies.length > 0) {
        plan.conflicts.push({ leaseId, kind: separate ? 'separate-accounts' : 'disagree', rows: group });
        continue;
      }
      const against = group.find((r) => contradictsRecord(r, record));
      if (against !== undefined) {
        const onFile = { leaseId, tenant: against.tenant, arrears: record! };
        const kind = reportOf(against)?.partial === true || reportSeriesKey(labelOf(against.arrears)) !== reportSeriesKey(labelOf(record!)) ? 'separate-accounts' : 'disagree';
        plan.conflicts.push({ leaseId, kind, rows: [...group, onFile], onFile: true });
        plan.doubted.push({ leaseId, sourceFile: labelOf(against.arrears) });
        continue;
      }
      if (record !== undefined && hasPastAccountTag(record.sourceFile ?? '')) {
        const proven = group.filter((r) => provesWholeBalance(r, record));
        if (proven.length < group.length) plan.keptCombined.push(leaseId);
        group = proven;
      }
      if (group.length === 0) continue;
    }
    const checked = filterAgainstPersisted(resolveLatestArrears(group).resolved, record === undefined ? {} : { [leaseId]: record });
    plan.toWrite.push(...checked.toWrite);
    plan.rejectedStale.push(...checked.rejectedStale);
    plan.undatedConflict.push(...checked.undatedConflict);
    plan.equalDateOverwrite.push(...checked.equalDateOverwrite);
  }
  return plan;
}
