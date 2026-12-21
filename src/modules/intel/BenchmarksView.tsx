// src/modules/intel/BenchmarksView.tsx
//
// Portfolio benchmarks (PFI Phase B.2). For the module's period and a chosen metric, see the
// cohort summary (avg / median / p25 / p75 / n), each property's rank + quartile, a
// proportional BarList of the ranking, and the NOI-by-property matrix (moved here from the
// old 'overview' tab so every period is visible in one place).
//
// The period is the module-level control; a year can be full for one property and year-to-date
// for another, and the server ranks them together, so the strip warns and each ranked figure is
// tagged FY / YTD. The metric selector is local useState and offers ONLY the 12 metric enum keys,
// so the `/benchmarks?period=&metric=` route never 400s (pre-mortem #5/#7). Values format
// per metric ($ / $/SF as USD, ratios as %) and null never reaches `.toFixed` (pre-mortem
// #2). Quartile badges: 1 green / 2 blue / 3 amber / 4 red / null neutral "n/a"; a singleton
// or empty cohort shows an explicit "insufficient peers for quartiles" note. Row click →
// the Property tab via the lifted onOpenProperty. No raw hex — theme tokens only.
import { useMemo, useState } from 'react';
import { Database } from 'lucide-react';
import { fmtNum, fmtUsd } from '@analytics/index';
import { Card, CardHeader } from '@/primitives/Card';
import { Badge, type BadgeTone } from '@/primitives/Badge';
import { Skeleton } from '@/primitives/Skeleton';
import { DataTable, type Column } from '@/primitives/DataTable';
import { BarList, type BarListItem } from '@/charts/BarList';
import { escrowGap } from './escrow-gap';
import { EscrowGapChip } from './EscrowGapChip';
import { isWarehouseUnavailable, groupNoiByProperty, useNoiMatrix, type NoiMatrixCell } from './hooks';
import {
  useMetrics,
  useBenchmarks,
  type NumericMetricKey,
  type PeriodMetrics,
  type PropertyRank,
  type Quartile,
} from './analytics-hooks';
import {
  availableFyPeriods,
  cohortGrains,
  grainTag,
  matrixPeriodLabel,
  metricFormatter,
  mixedBasisNote,
  mixedGrainNote,
  METRIC_KEYS,
  METRIC_LABELS,
} from './benchmarks-intel';

// ---------------------------------------------------------------------------
// Quartile → Badge tone (1 best … 4 worst; null = unrankable cohort).
// ---------------------------------------------------------------------------

const QUARTILE_TONE: Record<1 | 2 | 3 | 4, BadgeTone> = {
  1: 'green',
  2: 'blue',
  3: 'amber',
  4: 'red',
};

interface Props {
  /** Switch to the Property tab focused on this property (lifted selection in IntelModule). */
  onOpenProperty: (propertyId: string) => void;
  /** Module-level selected period (PFI Phase B.3 item 3) — the cohort period for benchmarks.
   *  The period selector is now the module-level control; this view keeps the metric selector. */
  period: string | null;
  /** Display label for the selected period ('FY2025' / '2026 YTD' / '2026 (FY + YTD)'). */
  periodLabel: string | null;
}

export function BenchmarksView({ onOpenProperty, period: effectivePeriod, periodLabel }: Props) {
  const metrics = useMetrics();
  const noi = useNoiMatrix();

  const unavailable = isWarehouseUnavailable(metrics.error) || isWarehouseUnavailable(noi.error);

  // Full-year presence drives the empty state; the period itself comes from the module control.
  const periods = useMemo(() => availableFyPeriods(metrics.data ?? []), [metrics.data]);

  const [metric, setMetric] = useState<NumericMetricKey>('noiPerSf');

  const benchmarks = useBenchmarks(effectivePeriod, metric);

  const nameById = useMemo(() => {
    const m = new Map<string, string>();
    for (const row of metrics.data ?? []) m.set(row.propertyId, row.propertyName ?? row.propertyId);
    return m;
  }, [metrics.data]);

  const grainById = useMemo(
    () => cohortGrains(benchmarks.data?.rankings ?? [], metrics.data ?? [], effectivePeriod),
    [benchmarks.data, metrics.data, effectivePeriod],
  );

  const loading = metrics.isLoading || noi.isLoading;
  if (loading) {
    return (
      <div className="flex flex-col gap-4">
        <Skeleton style={{ height: 64 }} />
        <Skeleton style={{ height: 96 }} />
        <Skeleton style={{ height: 280 }} />
      </div>
    );
  }

  if (unavailable) {
    return (
      <Card>
        <CardHeader title="Benchmarks" trailing={<Badge tone="neutral">offline</Badge>} />
        <div className="flex flex-col items-center gap-2 px-4 py-12 text-center">
          <Database size={28} style={{ color: 'var(--text-tertiary)' }} />
          <div className="text-sm" style={{ color: 'var(--text-secondary)' }}>
            Benchmarks require the live brain server.
          </div>
          <div className="text-2xs" style={{ color: 'var(--text-tertiary)', maxWidth: 420 }}>
            The financial warehouse runs locally alongside the brain server. This deployed mirror is read-only.
          </div>
        </div>
      </Card>
    );
  }

  if (periods.length === 0) {
    return (
      <Card>
        <CardHeader title="Benchmarks" />
        <div className="px-4 py-12 text-center text-sm" style={{ color: 'var(--text-secondary)' }}>
          No full-year financials ingested yet — see the Imports tab to approve a committed import.
        </div>
      </Card>
    );
  }

  const fmt = metricFormatter(metric);
  const rankings = benchmarks.data?.rankings ?? [];
  const summary = benchmarks.data?.byMetric ?? null;
  // Quartiles need a cohort of peers; a singleton (or empty) cohort cannot quartile.
  const singletonCohort = (summary?.n ?? rankings.length) < 2;
  // The module's label covers every property with a row; this strip names only the years it averages.
  const grains = [...grainById.values()];
  const cohortLabel = effectivePeriod !== null && grains.length > 0 ? matrixPeriodLabel(effectivePeriod, grains) : periodLabel;

  return (
    <div className="flex flex-col gap-4">
      <Selectors metric={metric} onMetric={setMetric} />

      <SummaryStrip
        metric={metric}
        periodLabel={cohortLabel}
        summary={summary}
        grainWarning={mixedGrainNote(grains)}
        loading={benchmarks.isLoading}
      />

      <RankingsCard
        rankings={rankings}
        nameById={nameById}
        grainById={grainById}
        fmt={fmt}
        metric={metric}
        singletonCohort={singletonCohort}
        loading={benchmarks.isLoading}
        onOpenProperty={onOpenProperty}
      />

      <NoiMatrixCard matrix={noi.data ?? []} metrics={metrics.data} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Selectors — metric only (the 12 enum keys). The period is the module-level time control
// (PFI Phase B.3 item 3), so it no longer lives here.
// ---------------------------------------------------------------------------

function Selectors({
  metric,
  onMetric,
}: {
  metric: NumericMetricKey;
  onMetric: (m: NumericMetricKey) => void;
}) {
  return (
    <Card>
      <div className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:gap-6">
        <label className="flex items-center gap-2">
          <span className="num text-2xs font-semibold uppercase" style={{ letterSpacing: '0.1em', color: 'var(--text-tertiary)' }}>
            Metric
          </span>
          <select
            value={metric}
            onChange={(e) => onMetric(e.target.value as NumericMetricKey)}
            className="rounded-md px-2.5 py-1 text-xs"
            style={{ background: 'var(--surface-raised)', color: 'var(--text-primary)', border: '1px solid var(--border-strong)' }}
          >
            {METRIC_KEYS.map((k) => (
              <option key={k} value={k}>
                {METRIC_LABELS[k]}
              </option>
            ))}
          </select>
        </label>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Summary strip — cohort avg / median / p25 / p75 / n for the (period, metric).
// ---------------------------------------------------------------------------

function SummaryStrip({
  metric,
  periodLabel,
  summary,
  grainWarning,
  loading,
}: {
  metric: NumericMetricKey;
  periodLabel: string | null;
  summary: { avg: number | null; median: number | null; p25: number | null; p75: number | null; n: number; mixedBasis?: boolean; bases?: string[] } | null;
  /** Set when the cohort's figures do not all cover the same length of time. */
  grainWarning: string | null;
  loading: boolean;
}) {
  const fmt = metricFormatter(metric);
  // Cross-basis warning (PFI Phase 1a): a cohort that mixes cash/accrual/tax (or unknown) basis is
  // not a like-for-like comparison — surface it instead of presenting a clean "portfolio cohort".
  const basisWarning = mixedBasisNote(summary);
  const warnings = [grainWarning, basisWarning].filter((w) => w !== null);
  const items: Array<{ label: string; value: string }> = [
    { label: 'Average', value: fmt(summary?.avg ?? null) },
    { label: 'Median', value: fmt(summary?.median ?? null) },
    { label: 'P25', value: fmt(summary?.p25 ?? null) },
    { label: 'P75', value: fmt(summary?.p75 ?? null) },
    { label: 'Properties (n)', value: summary ? fmtNum(summary.n) : '—' },
  ];
  return (
    <Card>
      <CardHeader
        title={`${METRIC_LABELS[metric]} · ${periodLabel ?? '—'}`}
        trailing={
          warnings.length > 0 ? (
            <div className="flex flex-wrap justify-end gap-1.5">
              {warnings.map((w) => <Badge key={w} tone="red">{w}</Badge>)}
            </div>
          ) : (
            <Badge tone="gold">portfolio cohort</Badge>
          )
        }
      />
      {loading ? (
        <div className="p-4">
          <Skeleton style={{ height: 48 }} />
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-x-6 gap-y-3 px-4 py-3 sm:grid-cols-3 md:grid-cols-5">
          {items.map((it) => (
            <div key={it.label}>
              <div className="num text-2xs font-semibold uppercase" style={{ letterSpacing: '0.1em', color: 'var(--text-tertiary)' }}>
                {it.label}
              </div>
              <div className="num mt-1 text-base font-semibold" style={{ color: 'var(--text-primary)' }}>
                {it.value}
              </div>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Rankings — a sortable table (rank, property, value, quartile) + a BarList visual.
// ---------------------------------------------------------------------------

interface RankRow extends PropertyRank {
  propertyName: string;
  /** 'FY' / 'YTD' / 'length unknown' when the cohort's figures differ in length; null when they agree. */
  tag: string | null;
}

function RankingsCard({
  rankings,
  nameById,
  grainById,
  fmt,
  metric,
  singletonCohort,
  loading,
  onOpenProperty,
}: {
  rankings: PropertyRank[];
  nameById: Map<string, string>;
  grainById: Map<string, string | null>;
  fmt: (n: number | null) => string;
  metric: NumericMetricKey;
  singletonCohort: boolean;
  loading: boolean;
  onOpenProperty: (id: string) => void;
}) {
  const rows: RankRow[] = useMemo(
    () => {
      const mixed = new Set(grainById.values()).size > 1;
      return rankings.map((r) => ({
        ...r,
        propertyName: nameById.get(r.propertyId) ?? r.propertyId,
        tag: mixed ? grainTag(grainById.get(r.propertyId) ?? null) : null,
      }));
    },
    [rankings, nameById, grainById],
  );

  const barItems: BarListItem[] = useMemo(
    () =>
      rows.map((r) => ({
        label: r.propertyName,
        // BarList sizes bars by a non-negative magnitude; rank values can be negative (a
        // loss-making property), so use the absolute value for the bar width.
        value: Math.abs(r.value),
        display: r.tag ? `${fmt(r.value)} ${r.tag}` : fmt(r.value),
        href: () => onOpenProperty(r.propertyId),
      })),
    [rows, fmt, onOpenProperty],
  );

  const columns = useMemo((): Column<RankRow>[] => [
    {
      key: 'rank',
      header: 'Rank',
      align: 'right',
      width: '64px',
      sortValue: (r) => r.rank,
      render: (r) => <span style={{ color: 'var(--text-secondary)' }}>{r.rank}</span>,
    },
    {
      key: 'property',
      header: 'Property',
      align: 'left',
      sortValue: (r) => r.propertyName,
      render: (r) => <span style={{ color: 'var(--text-primary)', fontWeight: 600 }}>{r.propertyName}</span>,
    },
    {
      key: 'value',
      header: METRIC_LABELS[metric],
      align: 'right',
      sortValue: (r) => r.value,
      render: (r) => {
        const figure = <span style={{ color: 'var(--text-primary)' }}>{fmt(r.value)}</span>;
        return r.tag ? <span className="inline-flex flex-col items-end gap-1">{figure}<span className="text-2xs" style={{ color: 'var(--text-tertiary)' }}>{r.tag}</span></span> : figure;
      },
    },
    {
      key: 'quartile',
      header: 'Quartile',
      align: 'left',
      sortValue: (r) => r.quartile ?? null,
      render: (r) => <QuartileBadge quartile={r.quartile} />,
    },
  ], [metric, fmt]);

  return (
    <Card>
      <CardHeader
        title="Rankings"
        trailing={
          // Gate the singleton-cohort note on `!loading`: during a metric-change refetch the
          // previous (healthy) cohort's data is still mounted, so deriving "insufficient
          // peers" mid-flight made the badge flash on a perfectly good cohort. Only flag it
          // once the refetch settles AND the cohort is genuinely singleton/empty.
          !loading && singletonCohort ? (
            <Badge tone="neutral">insufficient peers for quartiles</Badge>
          ) : (
            <Badge tone="gold">{rows.length} properties</Badge>
          )
        }
      />
      {loading ? (
        <div className="p-4">
          <Skeleton style={{ height: 220 }} />
        </div>
      ) : rows.length === 0 ? (
        <div className="px-4 py-10 text-center text-sm" style={{ color: 'var(--text-tertiary)' }}>
          No ranked properties for this period and metric.
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 p-0 lg:grid-cols-[1fr_360px]">
          <DataTable
            columns={columns}
            rows={rows}
            getRowId={(r) => r.propertyId}
            initialSort={{ key: 'rank', dir: 'asc' }}
            onRowClick={(r) => onOpenProperty(r.propertyId)}
            minWidth={480}
          />
          <div className="border-t p-4 lg:border-l lg:border-t-0" style={{ borderColor: 'var(--border-subtle)' }}>
            <div className="num mb-2 text-2xs font-semibold uppercase" style={{ letterSpacing: '0.08em', color: 'var(--text-tertiary)' }}>
              {METRIC_LABELS[metric]} by property
            </div>
            <BarList items={barItems} />
          </div>
        </div>
      )}
    </Card>
  );
}

function QuartileBadge({ quartile }: { quartile: Quartile }) {
  if (quartile === null) return <Badge tone="neutral">n/a</Badge>;
  return <Badge tone={QUARTILE_TONE[quartile]}>Q{quartile}</Badge>;
}

// ---------------------------------------------------------------------------
// NOI-by-property matrix — periods as columns, em-dash for a missing period. A period is a plain year
// even when it is year-to-date, so the grain comes from the metrics row behind each figure (the server
// builds the matrix from those same rows). A year can be full for one property and YTD for another:
// that column says so and tags each figure.
// Moved here from the old 'overview' tab so all periods sit in one place.
// ---------------------------------------------------------------------------

const NO_METRICS: PeriodMetrics[] = [];

export function NoiMatrixCard({ matrix, metrics = NO_METRICS }: { matrix: NoiMatrixCell[]; metrics?: PeriodMetrics[] }) {
  const { periods, rows } = useMemo(() => groupNoiByProperty(matrix), [matrix]);
  const grainsByPeriod = useMemo(() => {
    const out = new Map<string, Map<string, string | null>>();
    for (const c of matrix) {
      const grain = metrics.find((m) => m.propertyId === c.propertyId && m.period === c.period)?.grainHint ?? null;
      out.set(c.period, (out.get(c.period) ?? new Map<string, string | null>()).set(c.propertyId, grain));
    }
    return out;
  }, [matrix, metrics]);
  // Sortable per period on the shared DataTable (review round 2 tier B3, 2026-11-24).
  const noiCols = useMemo((): Column<(typeof rows)[number]>[] => [
    {
      key: 'property',
      header: 'Property',
      render: (r) => <span className="text-sm" style={{ color: 'var(--text-primary)', fontWeight: 600 }}>{r.propertyName}</span>,
      sortValue: (r) => r.propertyName,
    },
    ...periods.map((p): Column<(typeof rows)[number]> => {
      const grains = grainsByPeriod.get(p) ?? new Map<string, string | null>();
      const mixed = new Set(grains.values()).size > 1;
      return {
        key: `p-${p}`,
        header: matrixPeriodLabel(p, [...grains.values()]),
        align: 'right',
        render: (r) => {
          const v = r.byPeriod[p];
          const gap = v === undefined ? null : escrowGap(metrics.filter((m) => m.propertyId === r.propertyId && m.period === p));
          const figure = <span className="num text-xs" style={{ color: v === undefined ? 'var(--text-tertiary)' : 'var(--text-primary)' }}>{v === undefined ? '—' : fmtUsd(v)}</span>;
          const tag = mixed && v !== undefined ? <span className="text-2xs" style={{ color: 'var(--text-tertiary)' }}>{grainTag(grains.get(r.propertyId) ?? null)}</span> : null;
          return gap || tag ? <span className="inline-flex flex-col items-end gap-1">{figure}{tag}{gap && <EscrowGapChip gap={gap} />}</span> : figure;
        },
        sortValue: (r) => r.byPeriod[p] ?? null,
      };
    }),
  ], [periods, metrics, grainsByPeriod]);

  return (
    <Card>
      <CardHeader title="NOI by Property" trailing={<Badge tone="gold">{rows.length} properties</Badge>} />
      {rows.length === 0 ? (
        <div className="px-4 py-10 text-center text-sm" style={{ color: 'var(--text-tertiary)' }}>
          No committed financials yet. Run the warehouse backfill or approve a pending import.
        </div>
      ) : (
        <DataTable columns={noiCols} rows={rows} getRowId={(r) => r.propertyId} minWidth={480} />
      )}
    </Card>
  );
}
