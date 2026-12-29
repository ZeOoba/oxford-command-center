// src/modules/data/EditHistoryView.tsx
//
// Data › Quality › Edit history: every in-app edit, newest first (who, when, old value, new value).
// Read-only. The log itself cannot be edited or deleted (audit_log triggers, migration 030).
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { PortfolioSnapshot } from '@contracts/index';
import { slug } from '@contracts/common';
import { useSnapshot } from '@/data/queries';
import {
  EDIT_KINDS,
  EDIT_KIND_LABELS,
  UNSIGNED_ACTOR,
  type EditChange,
  type EditHistoryResponse,
  type EditHistoryRow,
  type EditKind,
} from '@/lib/edit-history';
import { Card, CardHeader } from '@/primitives/Card';
import { DataTable, type Column } from '@/primitives/DataTable';
import { EmptyState } from '@/primitives/EmptyState';
import { QueryError } from '@/primitives/QueryError';
import { Skeleton } from '@/primitives/Skeleton';
import { fetchJson } from '../intel/hooks';
import { fieldLabel, showValue } from './edit-history-format';

const ACTION_LABELS: Record<string, string> = { add: 'Added', change: 'Changed', clear: 'Cleared' };
const MAX_SHOWN = 8;

/** The name behind a saved key. An item no longer in the snapshot keeps its key, never a guess. */
function itemName(s: PortfolioSnapshot | undefined, row: EditHistoryRow): string {
  const id = row.entityId;
  if (row.kind === 'tasks') {
    const label = row.changes.find((c) => c.field === 'label');
    return String(label?.after ?? label?.before ?? id);
  }
  const lease = s?.leases.find((l) => l.id === id);
  if (lease) return `${lease.tenantName} · ${lease.propertyKey}`;
  return (
    s?.deals.find((d) => d.id === id)?.name ??
    s?.properties.find((p) => p.id === id)?.name ??
    s?.leases.find((l) => slug(l.tenantName) === id)?.tenantName ??
    id
  );
}

function Items({ title, lines }: { title: string; lines: string[] }) {
  return (
    <div className="mt-1">
      <div style={{ color: 'var(--text-tertiary)' }}>{title}</div>
      {lines.length === 0 ? <div>none</div> : <ul>{lines.map((line, i) => <li key={i}>{line}</li>)}</ul>}
    </div>
  );
}

function Change({ kind, c }: { kind: EditKind; c: EditChange }) {
  return (
    <li className="whitespace-normal break-words">
      {c.field && <span style={{ color: 'var(--text-tertiary)' }}>{fieldLabel(c.field)}: </span>}
      <span style={{ color: 'var(--text-secondary)' }}>{showValue(kind, c.field, c.before)}</span>
      {' → '}
      <span>{showValue(kind, c.field, c.after)}</span>
      {c.items && (
        <details className="text-2xs" style={{ color: 'var(--text-secondary)' }}>
          <summary className="cursor-pointer">Show items</summary>
          <Items title="Before" lines={c.items.before} />
          <Items title="After" lines={c.items.after} />
        </details>
      )}
    </li>
  );
}

export function EditHistoryView() {
  const [kind, setKind] = useState<EditKind | ''>('');
  const { data: snap } = useSnapshot();
  const q = useQuery({
    queryKey: ['warehouse', 'edit-history', kind],
    queryFn: () => fetchJson<EditHistoryResponse>(`/api/warehouse/edit-history${kind ? `?kind=${kind}` : ''}`),
    refetchOnMount: 'always',
  });

  const columns = useMemo<Column<EditHistoryRow>[]>(
    () => [
      { key: 'at', header: 'When', render: (r) => new Date(r.at).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }), sortValue: (r) => r.at },
      { key: 'actor', header: 'Who', render: (r) => (r.actor === UNSIGNED_ACTOR ? 'Not signed in' : r.actor), sortValue: (r) => r.actor },
      { key: 'kind', header: 'What', render: (r) => `${EDIT_KIND_LABELS[r.kind]} · ${ACTION_LABELS[r.action] ?? r.action}`, sortValue: (r) => EDIT_KIND_LABELS[r.kind] },
      { key: 'item', header: 'Item', render: (r) => itemName(snap?.snapshot, r), sortValue: (r) => itemName(snap?.snapshot, r) },
      {
        key: 'change',
        header: 'Before → after',
        width: '40%',
        render: (r) => (
          <ul className="flex flex-col gap-0.5">
            {r.changes.length === 0 && <li style={{ color: 'var(--text-tertiary)' }}>Only blank fields changed</li>}
            {r.changes.slice(0, MAX_SHOWN).map((c) => <Change key={c.field} kind={r.kind} c={c} />)}
            {r.changes.length > MAX_SHOWN && (
              <li>
                <details>
                  <summary className="cursor-pointer">{r.changes.length - MAX_SHOWN} more fields</summary>
                  <ul>{r.changes.slice(MAX_SHOWN).map((c) => <Change key={c.field} kind={r.kind} c={c} />)}</ul>
                </details>
              </li>
            )}
          </ul>
        ),
      },
    ],
    [snap?.snapshot],
  );

  return (
    <Card>
      <CardHeader
        title="Edit history"
        trailing={
          <select
            value={kind}
            onChange={(e) => setKind(e.target.value as EditKind | '')}
            aria-label="Kind of edit"
            className="h-8 rounded-[var(--radius-sm)] px-2 text-2xs"
            style={{ background: 'var(--surface-raised)', color: 'var(--text-primary)', border: '1px solid var(--border-subtle)' }}
          >
            <option value="">All edits</option>
            {EDIT_KINDS.map((k) => <option key={k} value={k}>{EDIT_KIND_LABELS[k]}</option>)}
          </select>
        }
      />
      {q.isError ? (
        <QueryError error={q.error} what="the edit history" onRetry={() => void q.refetch()} />
      ) : !q.data ? (
        <Skeleton style={{ height: 220 }} />
      ) : (
        <>
          {q.data.waiting > 0 && (
            <div role="alert" className="px-4 py-2 text-xs" style={{ color: 'var(--color-warn)' }}>
              {q.data.waiting} saved edit{q.data.waiting === 1 ? ' is' : 's are'} not in this list yet: the warehouse was busy or an entry could not be read. The edit{q.data.waiting === 1 ? '' : 's'} did save.
            </div>
          )}
          {q.data.edits.length === 0 ? (
            <EmptyState title="No edits recorded">Edits made before this feature was turned on are not here.</EmptyState>
          ) : (
            <DataTable columns={columns} rows={q.data.edits} getRowId={(r) => String(r.seq)} initialSort={{ key: 'at', dir: 'desc' }} minWidth={820} maxHeight={640} />
          )}
          <p className="px-4 py-3 text-2xs" style={{ color: 'var(--text-tertiary)' }}>
            {q.data.total > q.data.edits.length && `Showing the newest ${q.data.edits.length} of ${q.data.total}. `}
            “None” before a first edit means nothing was saved in the app; the workbook value applied. Arrears loaded by the scheduled import, alert read and snooze marks, and changes on the warehouse screens (mappings, debt, tax appeals, onboarding) are not recorded here. An edit saved in the instant the server stops can be missing.
          </p>
        </>
      )}
    </Card>
  );
}
