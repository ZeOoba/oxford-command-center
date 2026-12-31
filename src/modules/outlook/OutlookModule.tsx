// "What comes due, and when?" The next 24 months of lease expirations, loan maturities, insurance renewals and
// building work on one timeline. Read-only: it feeds no governor, score or model. Kinds are never added together.
import { useMemo } from 'react';
import { useSnapshot } from '@/data/queries';
import { useSnapshotGate } from '@/shell/SnapshotGate';
import { useUi } from '@/brain/ui-context';
import { applyPcaOverlay } from '@/analytics/pca-intelligence';
import { fmtDate, fmtPct, fmtUsd, fmtUsdCompact } from '@analytics/index';
import { AreaChart } from '@/charts/AreaChart';
import { AsOfChip } from '@/primitives/AsOfChip';
import { Badge, type BadgeTone } from '@/primitives/Badge';
import { Card, CardHeader } from '@/primitives/Card';
import { DataTable, type Column } from '@/primitives/DataTable';
import { KpiStat } from '@/primitives/KpiStat';
import { PCA_OVERLAY } from '../property-condition/pca-overlay';
import { liveLifecycle, usePropertyCondition } from '../property-condition/hooks';
import {
  LARGE_LEASE_SHARE, PRESSURE_MONTHS, buildOutlook, itemsIn, totalOf,
  type MaturingLoan, type Outlook, type OutlookItem, type OutlookKind,
} from '@/brain/outlook';

const KIND: Record<OutlookKind, { label: string; row: string; basis: string; tone: BadgeTone }> = {
  lease: { label: 'Lease ends', row: 'Rent expiring', basis: 'annual rent', tone: 'blue' },
  loan: { label: 'Loan matures', row: 'Loans maturing', basis: 'balance today', tone: 'amber' },
  insurance: { label: 'Insurance renews', row: 'Insurance renewing', basis: 'premium', tone: 'green' },
  capital: { label: 'Building work', row: 'Building work', basis: 'report estimate', tone: 'purple' },
};
const MONTHLY: OutlookKind[] = ['lease', 'loan', 'insurance'];
const muted = { color: 'var(--text-tertiary)' } as const;

const monthName = (key: string, long = false): string =>
  new Date(`${key}-01T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', ...(long && { year: 'numeric' }), timeZone: 'UTC' });
const shortMonth = (key: string): string => `${monthName(key)} ’${key.slice(2, 4)}`;
const count = (n: number, one: string): string => `${n} ${n === 1 ? one : one.endsWith('y') ? `${one.slice(0, -1)}ies` : `${one}s`}`;
const unreadable = (items: readonly OutlookItem[]): string => {
  const n = items.filter((i) => i.amount === null).length;
  return n > 0 ? ` · ${n} without an amount` : '';
};

/** One shade per cell, by its share of the row's largest: amounts of different kinds are never compared. */
function AmountCell({ items, max, span, period }: { items: OutlookItem[]; max: number; span?: number; period: string }) {
  const total = totalOf(items);
  const share = max > 0 ? total / max : 0;
  const known = items.some((i) => i.amount !== null);
  const names = items.slice(0, 6).map((i) => `${i.name}, ${i.property}: ${i.amount === null ? 'no amount' : fmtUsd(i.amount)}`);
  if (items.length > 6) names.push(`and ${items.length - 6} more`);
  return (
    <td
      colSpan={span}
      title={items.length > 0 ? `${period}\n${names.join('\n')}` : undefined}
      className="num px-0 py-2 text-center text-2xs"
      style={{
        borderLeft: '1px solid var(--border-subtle)', color: 'var(--text-primary)',
        background: total > 0 ? `color-mix(in oklab, var(--accent) ${Math.round(8 + share * 34)}%, transparent)` : undefined,
      }}
    >
      {items.length === 0 ? '' : known ? fmtUsdCompact(total) : '?'}
    </td>
  );
}

const RowName = ({ kind }: { kind: OutlookKind }) => (
  <>{KIND[kind].row} <span className="block" style={{ ...muted, fontWeight: 400 }}>{KIND[kind].basis}</span></>
);

function Timeline({ o, capital }: { o: Outlook; capital: string | null }) {
  const spans = o.years.map((y) => ({ year: String(y), months: o.months.filter((m) => m.startsWith(String(y))).length }));
  const label = 'sticky left-0 z-10 px-3 py-1.5 text-left text-2xs whitespace-nowrap';
  const labelStyle = { background: 'var(--surface-raised)', fontWeight: 600 } as const;
  return (
    <div className="overflow-x-auto" tabIndex={0} role="region" aria-label="24-month timeline, scrolls sideways">
      <table style={{ minWidth: 1130, width: '100%', borderCollapse: 'collapse', tableLayout: 'fixed' }}>
        <colgroup><col style={{ width: 124 }} /><col span={o.months.length} /></colgroup>
        <thead>
          <tr>
            <th className={label} style={labelStyle}><span className="sr-only">Kind</span></th>
            {spans.map((s) => (
              <th key={s.year} colSpan={s.months} className="num px-1 py-1.5 text-center text-2xs" style={{ ...muted, borderLeft: '1px solid var(--border-strong)' }}>{s.year}</th>
            ))}
          </tr>
          <tr style={{ borderBottom: '1px solid var(--border-strong)' }}>
            <th className={label} style={labelStyle}><span className="sr-only">Month</span></th>
            {o.months.map((m) => (
              <th key={m} className="num px-1 py-1.5 text-center text-2xs" style={{ ...muted, borderLeft: '1px solid var(--border-subtle)', fontWeight: 500 }}>
                <span aria-hidden>{monthName(m)}</span><span className="sr-only">{monthName(m, true)}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {MONTHLY.map((kind) => {
            const cells = o.months.map((m) => itemsIn(o.timeline, kind, m));
            const max = Math.max(...cells.map(totalOf));
            return (
              <tr key={kind} style={{ borderBottom: '1px solid var(--border-subtle)' }}>
                <th scope="row" className={label} style={labelStyle}><RowName kind={kind} /></th>
                {cells.map((items, i) => <AmountCell key={o.months[i]} items={items} max={max} period={monthName(o.months[i]!, true)} />)}
              </tr>
            );
          })}
          <tr>
            <th scope="row" className={label} style={labelStyle}><RowName kind="capital" /></th>
            {capital !== null ? (
              <td colSpan={o.months.length} className="px-3 py-2 text-2xs" style={muted}>{capital}</td>
            ) : (
              spans.map((s) => (
                <AmountCell key={s.year} span={s.months} items={itemsIn(o.timeline, 'capital', s.year)} period={`All of ${s.year}`}
                  max={Math.max(...spans.map((x) => totalOf(itemsIn(o.timeline, 'capital', x.year))))} />
              ))
            )}
          </tr>
        </tbody>
      </table>
    </div>
  );
}

const itemColumns = (whenHeader: string): Column<OutlookItem>[] => [
  { key: 'when', header: whenHeader, render: (i) => <span className="num text-xs">{i.when === null ? '—' : i.when.length === 4 ? i.when : fmtDate(i.when)}</span>, sortValue: (i) => (i.when?.length === 4 ? `${i.when}-99` : i.when) },
  { key: 'kind', header: 'Type', render: (i) => <Badge tone={KIND[i.kind].tone}>{KIND[i.kind].label}</Badge>, sortValue: (i) => KIND[i.kind].label },
  { key: 'property', header: 'Property', render: (i) => <span className="text-xs">{i.property}</span>, sortValue: (i) => i.property },
  { key: 'name', header: 'Item', render: (i) => <span className="text-xs" style={{ fontWeight: 600 }}>{i.name}</span>, sortValue: (i) => i.name },
  { key: 'amount', header: 'Amount', align: 'right', render: (i) => <span className="num text-xs">{i.amount === null ? '—' : fmtUsd(i.amount)}</span>, sortValue: (i) => i.amount },
  { key: 'basis', header: 'Amount is', render: (i) => <span className="text-2xs" style={muted}>{KIND[i.kind].basis}</span>, sortValue: (i) => KIND[i.kind].basis },
  { key: 'note', header: 'Note', render: (i) => <span className="text-2xs" style={muted}>{i.note ?? ''}</span>, sortValue: (i) => i.note },
];
const TIMELINE_COLUMNS = itemColumns('When');
const OUTSIDE_COLUMNS = itemColumns('Date');

const LOAN_COLUMNS: Column<MaturingLoan>[] = [
  { key: 'property', header: 'Property', render: (l) => <span className="text-xs">{l.property ?? '—'}</span>, sortValue: (l) => l.property },
  { key: 'loan', header: 'Loan', render: (l) => <span className="text-xs" style={{ fontWeight: 600 }}>{l.name}</span>, sortValue: (l) => l.name },
  { key: 'maturity', header: 'Matures', render: (l) => <span className="num text-xs">{fmtDate(l.maturity)}</span>, sortValue: (l) => l.maturity },
  { key: 'balance', header: 'Balance today', align: 'right', render: (l) => <span className="num text-xs">{l.balance === null ? '—' : fmtUsd(l.balance)}</span>, sortValue: (l) => l.balance },
  { key: 'rent', header: 'Rent nearby', align: 'right', render: (l) => <span className="num text-xs">{l.rentEnding === null ? '—' : fmtUsd(l.rentEnding)}</span>, sortValue: (l) => l.rentEnding },
  { key: 'share', header: 'Share of rent', align: 'right', render: (l) => <span className="num text-xs">{l.shareOfRent === null ? '—' : fmtPct(l.shareOfRent, 0)}</span>, sortValue: (l) => l.shareOfRent },
  { key: 'largest', header: 'Largest tenant nearby', render: (l) => <span className="text-xs">{l.largest === null ? '—' : `${l.largest.tenant}, ${fmtDate(l.largest.end)} (${fmtPct(l.largest.share, 0)})`}</span>, sortValue: (l) => l.largest?.share ?? null },
  { key: 'pressure', header: 'Pressure', render: (l) => (l.pressure === 'yes' ? <Badge tone="amber">Pressure point</Badge> : <span className="text-2xs" style={muted}>{l.pressure === 'no' ? 'None' : `Unknown: ${l.why}`}</span>), sortValue: (l) => ({ yes: 2, unknown: 1, no: 0 })[l.pressure] },
];

export function OutlookModule() {
  const { data } = useSnapshot();
  const gate = useSnapshotGate();
  const ui = useUi();
  const condition = usePropertyCondition();
  const report = condition.data;
  const today = new Date().toLocaleDateString('en-CA'); // local YYYY-MM-DD

  const o = useMemo(() => {
    if (!data) return null;
    const adjusted = report?.loaded ? applyPcaOverlay(report, PCA_OVERLAY) : null;
    const nearTerm = adjusted === null ? 0 : adjusted.totals.immediateUsd + adjusted.totals.shortTermUsd;
    return { ...buildOutlook(data.snapshot, report && adjusted ? liveLifecycle(report, adjusted) : null, today), nearTerm };
  }, [data, report, today]);

  if (gate) return gate;
  if (!data || !o) return null;

  const capital = condition.isLoading ? 'Loading property condition reports.'
    : !report ? 'Not shown: property condition reports need the live data server.'
      : !report.loaded ? 'Not shown: no property condition reports have been imported.' : null;
  // The rest of this month belongs to the first year.
  const year = (n: 0 | 1): string[] => (n === 0 ? o.months.slice(0, 13) : o.months.slice(13));
  const half = (kind: OutlookKind, n: 0 | 1): OutlookItem[] => year(n).flatMap((m) => itemsIn(o.timeline, kind, m));
  const span = (n: 0 | 1): string => `${shortMonth(year(n)[0]!)} – ${shortMonth(year(n).at(-1)!)}`;
  const tile = (kind: 'lease' | 'loan', n: 0 | 1) => {
    const items = half(kind, n);
    return (
      <KpiStat label={`${kind === 'lease' ? 'Rent expiring' : 'Loans maturing'}, ${n === 0 ? 'first' : 'second'} 12 months`} value={totalOf(items)} format={fmtUsdCompact}
        accentColor={kind === 'lease' ? 'var(--color-info)' : 'var(--color-warn)'} sublabel={`${count(items.length, kind)} · ${span(n)}${unreadable(items)}`} />
    );
  };
  const work = o.timeline.filter((i) => i.kind === 'capital');
  const outside = [...o.passed, ...o.undated];
  const open = (i: OutlookItem): void => {
    if (i.entityId !== null && i.kind !== 'capital') ui.openEntity({ type: i.kind, id: i.entityId });
  };
  const first = o.contracted[0]!.rent;
  const last = o.contracted[o.contracted.length - 1]!.rent;
  const uncounted = totalOf(outside.filter((i) => i.kind === 'lease'));

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        {tile('lease', 0)}
        {tile('lease', 1)}
        {tile('loan', 0)}
        {tile('loan', 1)}
        <KpiStat label={`Building work, ${o.years[0]}–${o.years[o.years.length - 1]}`} value={capital === null ? totalOf(work) : null} format={(n) => (n === null ? '—' : fmtUsdCompact(n))}
          accentColor="var(--color-accent2)" sublabel={capital === null ? `Report estimates, whole years${unreadable(work)}` : 'Not available'} />
      </div>

      <Card>
        <CardHeader title="Next 24 months" trailing={<AsOfChip asOf={data.snapshot.meta.asOf} source="Master Workbook" />} />
        <Timeline o={o} capital={capital} />
        <p className="px-4 py-3 text-2xs" style={muted}>
          Each row is a different kind of amount, so rows are not added together; a stronger shade is a larger amount within its own row. Loan
          balances are today&apos;s, before any paydown.
          {capital === null && ' Condition reports give a year, not a month, so building work is shown for the whole year. It is a consultant estimate, not an approved budget.'}
          {capital === null && o.nearTerm > 0 && ` The reports also total ${fmtUsdCompact(o.nearTerm)} of immediate and short-term repairs. They are not in this row because they may repeat its items; see Property Condition.`}
          {o.affiliate.count > 0 && ` Left out: ${count(o.affiliate.count, 'loan')} owed to Oxford's own lending entity (${fmtUsdCompact(o.affiliate.balance)}${o.affiliate.unread > 0 ? `, ${o.affiliate.unread} with no balance on file` : ''}).`}
          {o.cancelledPolicies > 0 && ` Left out: ${count(o.cancelledPolicies, 'cancelled policy')}.`}
          {' '}Calendar also lists money Oxford lent, internal and paid-off loans, so its loan dates will not match.
        </p>
      </Card>

      <Card>
        <CardHeader title="Rent under contract if nobody renews" trailing={<Badge tone="neutral">floor, not a forecast</Badge>} />
        <div className="px-3 pt-3">
          {/* Mid-month: the chart reads a date in local time, and the 1st would show as the month before. */}
          <AreaChart
            data={o.contracted.map((c) => ({ date: c.month === null ? today : `${c.month}-15`, value: c.rent }))}
            color="var(--color-info)" valueFormat={fmtUsdCompact} height={210} fromZero
            ariaLabel={`Annual rent under contract if nobody renews: ${fmtUsdCompact(first)} today, ${fmtUsdCompact(last)} after ${monthName(o.months[o.months.length - 1]!, true)}`}
          />
        </div>
        <p className="px-4 pb-3 pt-1 text-2xs" style={muted}>
          {fmtUsdCompact(first)} a year today, {fmtUsdCompact(last)} after {monthName(o.months[o.months.length - 1]!, true)}. Contract rent at today&apos;s rate: no renewals or
          rent steps, and no new leases beyond those already signed.{uncounted > 0 && ` Not counted: ${fmtUsdCompact(uncounted)} a year from leases past their end date or without one.`}
        </p>
      </Card>

      <Card>
        <CardHeader title="Loans maturing, and the leases around them" trailing={<Badge tone={o.loans.some((l) => l.pressure === 'yes') ? 'amber' : 'neutral'}>{count(o.loans.filter((l) => l.pressure === 'yes').length, 'pressure point')}</Badge>} />
        {o.loans.length === 0 ? (
          <div className="px-4 py-8 text-center text-sm" style={muted}>No outside loan matures in the next 24 months.</div>
        ) : (
          <DataTable columns={LOAN_COLUMNS} rows={o.loans} getRowId={(l) => l.id} onRowClick={(l) => ui.openEntity({ type: 'loan', id: l.id })} minWidth={980} />
        )}
        <p className="px-4 py-3 text-2xs" style={muted}>
          Nearby means within {PRESSURE_MONTHS} months of the maturity, before or after. A pressure point is a loan where one tenant&apos;s nearby leases are at least {fmtPct(LARGE_LEASE_SHARE, 0)} of
          the property&apos;s rent.
        </p>
      </Card>

      <Card>
        <CardHeader title="Everything on the timeline" trailing={<Badge tone="neutral">{count(o.timeline.length, 'item')}</Badge>} />
        <DataTable columns={TIMELINE_COLUMNS} rows={o.timeline} getRowId={(i) => i.id} onRowClick={open} maxHeight={520} minWidth={980} />
      </Card>

      {outside.length > 0 && (
        <Card>
          <CardHeader title="Past its date, or no date" trailing={<Badge tone="amber">{count(outside.length, 'item')}</Badge>} />
          <p className="px-4 py-3 text-2xs" style={muted}>Not in any figure above. Leases here may still be paying month to month, and a policy may already have been replaced.</p>
          <DataTable columns={OUTSIDE_COLUMNS} rows={outside} getRowId={(i) => i.id} onRowClick={open} maxHeight={420} minWidth={980} />
        </Card>
      )}
    </div>
  );
}
