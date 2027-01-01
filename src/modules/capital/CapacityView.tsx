// "Can we close everything in the pipeline?" Cash, less reserves, commitments and the firm floor.
import { useMemo } from 'react';
import { Lock } from 'lucide-react';
import { useMacro, useSnapshot } from '@/data/queries';
import { useSnapshotGate } from '@/shell/SnapshotGate';
import { useUi } from '@/brain/ui-context';
import { fmtDate, fmtPct, fmtUsd, fmtUsdCompact } from '@analytics/index';
import { deployableCapacity, latestTaxBills, type Capacity, type CapacityItem, type CashLine, type DealClaim } from '@/analytics/deployable-capacity';
import { AsOfChip } from '@/primitives/AsOfChip';
import { Badge, type BadgeTone } from '@/primitives/Badge';
import { Card, CardHeader } from '@/primitives/Card';
import { DataTable, type Column } from '@/primitives/DataTable';
import { KpiStat } from '@/primitives/KpiStat';
import { Skeleton } from '@/primitives/Skeleton';
import { useTaxAnalysis } from '../taxes/hooks';

const muted = { color: 'var(--text-tertiary)' } as const;
const money = (n: number | null) => (n === null ? '—' : <span style={{ color: n < 0 ? 'var(--text-neg)' : undefined }}>{fmtUsd(n)}</span>);

const VERDICT: Record<Capacity['verdict'], { tone: BadgeTone; badge: string }> = {
  covered: { tone: 'green', badge: 'Can close all' },
  short: { tone: 'red', badge: 'Cannot close all' },
  unclear: { tone: 'amber', badge: 'Not certain' },
  'no-deals': { tone: 'neutral', badge: 'Nothing committed' },
};

function sentence(c: Capacity): string {
  const n = c.deals.filter((d) => d.hardWeight > 0).length;
  const what = n === 1 ? 'The one committed deal' : `The ${n} committed deals`;
  const gap = fmtUsd(Math.abs(c.deployableHard));
  if (n === 0) {
    const free = c.beforeDeals < 0 ? `Cash is ${gap} below the reserves and the floor.` : `${gap} is above the reserves and the floor.`;
    return `${c.verdict === 'no-deals' ? 'No deal is at LOI or later.' : 'No deal on the list this page has is at LOI or later.'} ${free}`;
  }
  if (c.verdict === 'covered') return `${what} can close all cash, with ${gap} left above the reserves and the floor.`;
  return c.deployableHard < 0 ? `${what} would take cash ${gap} below the reserves and the floor.` : `${what} would leave ${gap} above the reserves and the floor.`;
}

const CLOSES: Record<DealClaim['closes'], { tone: BadgeTone; text: string }> = {
  yes: { tone: 'green', text: 'Yes' }, short: { tone: 'red', text: 'Short' }, unclear: { tone: 'amber', text: 'Not certain' },
};

const DEAL_COLUMNS: Column<DealClaim>[] = [
  {
    key: 'deal', header: 'Deal', sortValue: (d) => d.name,
    render: (d) => <span className="inline-flex items-center gap-1.5" style={{ fontWeight: 600 }}>{d.name}{d.confidential && <Lock size={11} aria-label="Confidential" style={{ color: 'var(--color-accent2)' }} />}</span>,
  },
  { key: 'stage', header: 'Stage', render: (d) => <Badge tone={d.hardWeight > 0 ? 'blue' : 'neutral'}>{d.stage}</Badge>, sortValue: (d) => d.stage },
  { key: 'close', header: 'Target close', render: (d) => (d.targetClose === null ? '—' : fmtDate(d.targetClose)), sortValue: (d) => d.targetClose },
  { key: 'price', header: 'Price', align: 'right', render: (d) => (d.price === null ? 'No price' : fmtUsd(d.price)), sortValue: (d) => d.price },
  { key: 'left', header: 'Cash left after', align: 'right', render: (d) => money(d.leftAfter), sortValue: (d) => d.leftAfter },
  {
    key: 'closes', header: 'Closes?', sortValue: (d) => d.leftAfter,
    render: (d) => <Badge tone={CLOSES[d.closes].tone}>{CLOSES[d.closes].text}</Badge>,
  },
];

const ITEM_COLUMNS: Column<CapacityItem & { kind: string }>[] = [
  { key: 'kind', header: 'Reserve', render: (i) => i.kind, sortValue: (i) => i.kind },
  { key: 'name', header: 'For', render: (i) => <span style={{ fontWeight: 600 }}>{i.name}</span>, sortValue: (i) => i.name },
  { key: 'amount', header: 'Held', align: 'right', render: (i) => fmtUsd(i.amount), sortValue: (i) => i.amount },
  { key: 'note', header: 'How', render: (i) => <span className="text-2xs" style={muted}>{i.note}</span> },
];

const CASH_COLUMNS: Column<CashLine>[] = [
  { key: 'name', header: 'Account', render: (c) => <span style={{ fontWeight: 600 }}>{c.name}</span>, sortValue: (c) => c.name },
  { key: 'balance', header: 'Balance', align: 'right', render: (c) => (c.unreadable ? 'Unreadable' : money(c.balance)), sortValue: (c) => c.balance },
  { key: 'share', header: 'Oxford share', align: 'right', render: (c) => (c.share === null ? '—' : fmtPct(c.share, 0)), sortValue: (c) => c.share },
  { key: 'counted', header: 'Counted', align: 'right', render: (c) => (c.unreadable ? '—' : c.share === null ? 'Not counted' : money(c.counted)), sortValue: (c) => c.counted },
  { key: 'note', header: 'Basis', render: (c) => <span className="text-2xs" style={muted}>{c.note}</span> },
];

/** Cash down to what is deployable, one bar per step, all on one scale. */
function Steps({ c }: { c: Capacity }) {
  const steps: { label: string; amount: number; total?: boolean }[] = [
    { label: "Cash, at Oxford's share", amount: c.sweepable, total: true },
    ...c.reserves.map((r) => ({ label: r.label, amount: 0 - r.amount })),
    { label: 'Firm cash floor', amount: -c.floor },
    { label: 'Committed deals', amount: -c.committedHard },
    { label: 'Deployable', amount: c.deployableHard, total: true },
  ];
  let running = 0;
  const bars = steps.map((s) => {
    const from = s.total ? 0 : running;
    const to = s.total ? s.amount : running + s.amount;
    running = to;
    return { ...s, lo: Math.min(from, to), hi: Math.max(from, to) };
  });
  const lo = Math.min(0, ...bars.map((b) => b.lo));
  const range = Math.max(0, ...bars.map((b) => b.hi)) - lo || 1;
  const pct = (n: number): string => `${(n / range) * 100}%`;
  return (
    <table className="w-full" style={{ borderCollapse: 'collapse' }}>
      <caption className="sr-only">From cash to deployable cash</caption>
      <tbody>
        {bars.map((b) => (
          <tr key={b.label} style={{ borderTop: b.total ? '1px solid var(--border-strong)' : undefined }}>
            <th scope="row" className="py-1.5 pl-4 pr-3 text-left text-xs" style={{ fontWeight: b.total ? 600 : 400, width: '1%', whiteSpace: 'nowrap' }}>{b.label}</th>
            <td className="hidden py-1.5 sm:table-cell" aria-hidden>
              <div className="relative" style={{ height: 14 }}>
                <div className="absolute inset-y-0" style={{ left: pct(-lo), width: 1, background: 'var(--border-strong)' }} />
                <div className="absolute inset-y-0" style={{ left: pct(b.lo - lo), width: pct(b.hi - b.lo), minWidth: b.hi > b.lo ? 2 : 0, borderRadius: 2, background: b.total ? (b.amount < 0 ? 'var(--color-neg)' : 'var(--color-info)') : 'var(--text-tertiary)' }} />
              </div>
            </td>
            <td className="num py-1.5 pl-3 pr-4 text-right text-xs" style={{ fontWeight: b.total ? 600 : 400, width: '1%', whiteSpace: 'nowrap' }}>{b.total ? money(b.amount) : fmtUsd(b.amount)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function CapacityView() {
  const { data } = useSnapshot();
  const gate = useSnapshotGate();
  const ui = useUi();
  const macro = useMacro();
  const tax = useTaxAnalysis();
  const treasury = macro.data?.indicators.find((i) => i.id === 'DGS10')?.value ?? null;
  const liveRate = macro.data?.source === 'live-fred' || macro.data?.source === 'fred';

  const c = useMemo(() => {
    if (!data) return null;
    const d = new Date();
    const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    return deployableCapacity(data.snapshot, {
      treasury10: treasury === null ? null : treasury / 100,
      annualTax: tax.data ? latestTaxBills(tax.data.latestBills) : null,
      today,
    });
  }, [data, tax.data, treasury]);

  if (gate) return gate;
  if (macro.isLoading || tax.isLoading || !c || !data) return <Skeleton style={{ height: 240 }} />;

  const verdict = VERDICT[c.verdict];
  const reserveTotal = c.reserves.reduce((n, r) => n + r.amount, 0);
  const items = c.reserves.flatMap((r) => r.items.map((i) => ({ ...i, kind: r.label })));
  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader title="Can we close everything?" trailing={<Badge tone={verdict.tone}>{verdict.badge}</Badge>} />
        <div className="flex flex-col gap-2 px-4 py-3">
          <p className="text-sm" style={{ fontWeight: 600 }}>{sentence(c)}</p>
          {c.unclear.length > 0 && (
            <div className="text-xs" style={{ color: 'var(--text-warn)' }}>
              {c.verdict === 'short' ? 'Also to fix:' : 'To settle:'}
              <ul className="list-disc pl-5">{c.unclear.map((u) => <li key={u} className="py-0.5">{u}</li>)}</ul>
            </div>
          )}
        </div>
      </Card>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <KpiStat label="Deployable" value={c.deployableHard} format={fmtUsdCompact} sublabel="Every committed deal in full" />
        <KpiStat label="Deployable, weighted" value={c.deployableWeighted} format={fmtUsdCompact} sublabel="LOI and PSA at half" />
        <KpiStat label="Cash counted" value={c.sweepable} format={fmtUsdCompact} sublabel={`${fmtUsdCompact(c.uncountedCash)} left out`} />
        <KpiStat label="Reserves and floor" value={reserveTotal + c.floor} format={fmtUsdCompact} sublabel={`${fmtUsdCompact(c.floor)} is the floor`} />
      </div>

      <Card>
        <CardHeader title="From cash to deployable" trailing={<AsOfChip asOf={data.snapshot.cash.asOf} source="Master Workbook" />} />
        <div className="py-2"><Steps c={c} /></div>
      </Card>

      <Card>
        <CardHeader title="Deals against the cash" trailing={<Badge tone="neutral">all cash, no refinance</Badge>} />
        {c.deals.length === 0 ? (
          <div className="px-4 py-8 text-center text-sm" style={muted}>No open deals.</div>
        ) : (
          <DataTable columns={DEAL_COLUMNS} rows={c.deals} getRowId={(d) => d.id} onRowClick={(d) => ui.openEntity({ type: 'deal', id: d.id })} minWidth={760} />
        )}
        <p className="px-4 py-3 text-2xs" style={muted}>Cash left is what stays above the reserves and the floor. Committed deals (LOI or later) are taken one after another, the firmest first; deals with the same stage and date are in a fixed but arbitrary order. A candidate shows what would be left if it alone were added to them.</p>
      </Card>

      <Card>
        <CardHeader title="What is held back" trailing={<Badge tone="neutral">{fmtUsdCompact(reserveTotal)}</Badge>} />
        <DataTable columns={ITEM_COLUMNS} rows={items} getRowId={(i) => i.id} initialSort={{ key: 'amount', dir: 'desc' }} maxHeight={420} minWidth={820} />
        <p className="px-4 py-3 text-2xs" style={muted}>
          All at Oxford&apos;s share. {c.refiRate !== null && `Refinances are sized at ${fmtPct(c.refiRate, 2)}: the 10-year Treasury${liveRate ? '' : ' (a stored figure, not today’s)'} plus 200 basis points, over 25 years, within 65% of value and 1.25x coverage.`}
        </p>
      </Card>

      <Card>
        <CardHeader title="Which cash is counted" trailing={<Badge tone="neutral">{fmtUsdCompact(c.sweepable)}</Badge>} />
        <DataTable columns={CASH_COLUMNS} rows={c.cash} getRowId={(l) => l.id} minWidth={760} />
        <p className="px-4 py-3 text-2xs" style={muted}>Balances are read as the whole account, then taken at Oxford&apos;s share. An overdraft counts in full. The cash tile on Overview is a different test: it holds the Oxford account alone against the floor.</p>
      </Card>

      <Card>
        <CardHeader title="Not in these figures, or estimated" />
        <ul className="list-disc py-3 pl-8 pr-4 text-xs" style={{ color: 'var(--text-secondary)' }}>{c.gaps.map((g) => <li key={g} className="py-0.5">{g}</li>)}</ul>
      </Card>
    </div>
  );
}
