// src/modules/calibration/PendingView.tsx
//
// The pending-resolution queue (§3.2): verdicts whose evaluation horizon is DUE (a strictly-later
// same-grain period exists) but which carry no blessed outcome yet — the analyst-review surface.
// Each row offers "Resolve", which opens the confirm-before-write ResolveDialog. Empty [] is the
// NORMAL state until a horizon elapses — shown as an explicit, non-alarming empty state.
import { Card, CardHeader } from '@/primitives/Card';
import { Badge } from '@/primitives/Badge';
import { Button } from '@/primitives/Button';
import { DataTable, type Column } from '@/primitives/DataTable';
import type { CalibrationPendingRow } from './hooks';
import { effectiveHorizon, fmtHit, fmtHorizon, hitTone, kindTone } from './format';

export function PendingView({
  rows, onResolve, canResolve = true, saving = false,
}: { rows: CalibrationPendingRow[]; onResolve: (row: CalibrationPendingRow) => void; canResolve?: boolean; saving?: boolean }) {
  // The "Resolve" write has no edge home; on the baked mirror (canResolve=false) the column is
  // dropped and the queue is read-only. Manual resolution stays a workstation-only action (Phase 1b).
  const cols: Column<CalibrationPendingRow>[] = [
    { key: 'subjectId', header: 'Subject', render: (r) => <span className="num text-2xs" style={{ color: 'var(--text-secondary)' }}>{r.subjectId}</span>, sortValue: (r) => r.subjectId },
    { key: 'verdictKind', header: 'Kind', render: (r) => <Badge tone={kindTone(r.verdictKind)}>{r.verdictKind}{r.verdictSubkind ? `/${r.verdictSubkind}` : ''}</Badge>, sortValue: (r) => r.verdictKind },
    { key: 'predictedBand', header: 'Predicted', render: (r) => r.predictedBand ?? (r.predictedValue !== null ? r.predictedValue.toFixed(0) : '—'), sortValue: (r) => r.predictedBand ?? '' },
    { key: 'asOfPeriod', header: 'As-of', align: 'right', render: (r) => <span className="num">{r.asOfPeriod}</span>, sortValue: (r) => r.asOfPeriod },
    { key: 'horizonPeriods', header: 'Horizon', align: 'right', render: (r) => <span className="num">{fmtHorizon(r)}</span>, sortValue: (r) => effectiveHorizon(r) ?? -1 },
    { key: 'suggested', header: 'Suggested', render: (r) => (r.sellReview
      ? <Badge tone={hitTone(r.sellReview.suggestedHit, r.sellReview.suggestedHit !== null)}>{r.sellReview.suggestedHit === null ? 'none' : fmtHit(r.sellReview.suggestedHit)}</Badge>
      : '—'), sortValue: (r) => r.sellReview?.suggestedHit ?? -1 },
    ...(canResolve
      ? ([{
          key: 'resolve', header: '', align: 'right',
          render: (r) => (
            <Button size="sm" variant="subtle" onPress={() => onResolve(r)} isDisabled={saving} aria-label={`Resolve verdict ${r.id}`}>Resolve</Button>
          ),
        }] as Column<CalibrationPendingRow>[])
      : []),
  ];

  return (
    <Card>
      <CardHeader
        title="Pending Resolution"
        trailing={
          <div className="flex items-center gap-1.5">
            {!canResolve && <Badge tone="neutral">read-only</Badge>}
            <Badge tone={rows.length === 0 ? 'green' : 'amber'}>{rows.length} due</Badge>
          </div>
        }
      />
      {!canResolve && rows.length > 0 && (
        <div className="px-4 pt-2 text-2xs" style={{ color: 'var(--text-tertiary)' }}>
          Resolving a verdict is a workstation-only action — open the command center on the local machine to record an outcome.
        </div>
      )}
      {rows.length === 0 ? (
        <div className="px-4 py-10 text-center text-sm" style={{ color: 'var(--text-tertiary)' }}>
          Nothing due for resolution. A verdict appears here once a later same-grain period covers its evaluation horizon. A Sell call appears two full years on, with a suggested grade for you to approve.
        </div>
      ) : (
        <DataTable rows={rows} columns={cols} initialSort={{ key: 'asOfPeriod', dir: 'asc' }} getRowId={(r) => String(r.id)} />
      )}
    </Card>
  );
}
