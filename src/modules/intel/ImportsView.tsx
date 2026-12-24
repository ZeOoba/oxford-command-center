// src/modules/intel/ImportsView.tsx
//
// The import audit trail + review queue. A DataTable of every import (status Badge) →
// row click opens an inline detail panel: the classified ledger rows, any DQ issues, and
// (for a pending-review batch) Approve / Reject. Approve can come back 409 with the list
// of still-unmapped accounts — we surface a per-account "Add mapping" inline form that
// posts a manual override (useAddMapping) and then retries the approve automatically.
import { useState, useMemo } from 'react';
import { fmtUsd, fmtDate } from '@analytics/index';
import { Card, CardHeader } from '@/primitives/Card';
import { Badge } from '@/primitives/Badge';
import { Button } from '@/primitives/Button';
import { DataTable, type Column } from '@/primitives/DataTable';
import {
  useImportDetail,
  useImportAction,
  useAddMapping,
  useResolveIssue,
  type ImportSummary,
  type LedgerRowView,
  type AddMappingResult,
  type ApproveResult,
  type SimpleResult,
} from './hooks';
import { NORMALIZED_CATEGORIES, CLASSIFICATIONS, statusTone, severityTone } from './constants';
import { SIGN_VERIFY_BLOCKED_REASON, signVerifyBlocker } from './approve-blockers';
import type { Classification } from '@contracts/warehouse';
import { ActionError } from '@/primitives/ActionError';

export function ImportsView({ imports }: { imports: ImportSummary[] }) {
  const [selectedId, setSelectedId] = useState<number | null>(null);

  const cols = useMemo((): Column<ImportSummary>[] => [
    {
      key: 'fileName',
      header: 'File',
      render: (r) => <span style={{ fontWeight: 600 }}>{r.fileName}</span>,
      sortValue: (r) => r.fileName,
    },
    { key: 'propertyName', header: 'Property', render: (r) => r.propertyName ?? dash(r.propertyId), sortValue: (r) => r.propertyName ?? '' },
    { key: 'period', header: 'Period', render: (r) => r.period ?? '—', sortValue: (r) => r.periodStart ?? '' },
    { key: 'version', header: 'Ver', align: 'right', render: (r) => `v${r.version}`, sortValue: (r) => r.version },
    { key: 'status', header: 'Status', render: (r) => <Badge tone={statusTone(r.status)}>{r.status}</Badge>, sortValue: (r) => r.status },
    { key: 'importedAt', header: 'Imported', align: 'right', render: (r) => fmtDate(r.importedAt), sortValue: (r) => r.importedAt },
  ], []);

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader title="Import Audit Trail" trailing={<Badge tone="gold">{imports.length} imports</Badge>} />
        <DataTable
          columns={cols}
          rows={imports}
          getRowId={(r) => String(r.id)}
          onRowClick={(r) => setSelectedId((id) => (id === r.id ? null : r.id))}
          initialSort={{ key: 'importedAt', dir: 'desc' }}
        />
      </Card>
      {selectedId !== null && <ImportDetailPanel id={selectedId} imports={imports} onClose={() => setSelectedId(null)} />}
    </div>
  );
}

function ImportDetailPanel({ id, imports, onClose }: { id: number; imports: ImportSummary[]; onClose: () => void }) {
  const detail = useImportDetail(id);
  const action = useImportAction();
  const resolveIssue = useResolveIssue();
  const [unmapped, setUnmapped] = useState<string[] | null>(null);
  const [sideUnclear, setSideUnclear] = useState(false);
  const [notApplied, setNotApplied] = useState(0); // imports a mapping added here could not be applied to
  // A server refusal (r.error) is already plain words and is the headline; a thrown error gets a
  // plain headline with its raw text under Details (review round 2, 2026-11-24).
  const [actionError, setActionError] = useState<{ failed: string; error?: unknown } | null>(null);

  if (detail.isLoading) {
    return (
      <Card>
        <div className="px-4 py-8 text-center text-2xs" style={{ color: 'var(--text-tertiary)' }}>Loading import detail…</div>
      </Card>
    );
  }
  if (!detail.data) {
    return (
      <Card>
        <div className="px-4 py-8 text-center text-2xs" style={{ color: 'var(--text-tertiary)' }}>Import not found.</div>
      </Card>
    );
  }

  const d = detail.data;
  const isPending = d.status === 'pending-review';
  // A refusal approveImport returns before its sign gate (newer-version-committed, property-unresolved), mirrored from
  // the imports list this view holds: verifying the sign cannot unlock Approve there. property-mismatch is not knowable
  // here (the import-detail payload carries no ledger property), so the server still refuses it on Approve.
  const signBlocker = signVerifyBlocker(d, imports);

  const runApprove = () => {
    setActionError(null);
    action.mutate(
      { id, action: 'approve' },
      {
        onSuccess: (res) => {
          const r = res as ApproveResult;
          if (r.ok) {
            setUnmapped(null);
          } else {
            setUnmapped(r.unmapped);
            setSideUnclear(r.reason === 'side-unclear');
            if (r.error) setActionError({ failed: r.error });
          }
        },
        onError: (e) => setActionError({ failed: 'The import was not approved.', error: e }),
      },
    );
  };

  const runReject = () => {
    setActionError(null);
    action.mutate(
      { id, action: 'reject' },
      {
        onSuccess: (res) => {
          const r = res as SimpleResult;
          if (!r.ok) setActionError({ failed: r.error ?? 'The import was not rejected.' });
        },
        onError: (e) => setActionError({ failed: 'The import was not rejected.', error: e }),
      },
    );
  };

  return (
    <Card>
      <CardHeader
        title={`${d.fileName} — ${d.status}`}
        trailing={
          <div className="flex items-center gap-2">
            <Badge tone="neutral">{d.basis}</Badge>
            <Badge tone="neutral">{d.sourceSystem}</Badge>
            <Button size="sm" variant="ghost" onPress={onClose} aria-label="Close detail">Close</Button>
          </div>
        }
      />
      <div className="flex flex-col gap-4 p-4">
        {/* Ledger rows */}
        <LedgerTable rows={d.rows} />

        {/* DQ issues for this import */}
        {d.issues.length > 0 && (
          <div>
            <SectionLabel>Data-quality issues</SectionLabel>
            <div className="flex flex-col gap-1">
              {d.issues.map((i) => (
                <div key={i.id} className="flex items-center gap-2 py-1" style={{ borderBottom: '1px solid var(--border-subtle)' }}>
                  <Badge tone={severityTone(i.severity)}>{i.severity}</Badge>
                  <span className="num text-2xs uppercase" style={{ letterSpacing: '0.06em', color: 'var(--text-tertiary)' }}>{i.kind}</span>
                  <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>{i.detail}</span>
                  {/* Approve is refused while a sign-undecidable issue is open: the reviewer verifies the flagged
                      side's sign against the source statement, then marks it verified (reject if the sign is wrong). */}
                  {i.kind === 'sign-undecidable' && i.status === 'open' && isPending && (
                    <>
                      <Button
                        size="sm"
                        variant="subtle"
                        onPress={() => {
                          setActionError(null); // drop the stale approve refusal once the reviewer acts on it
                          resolveIssue.mutate(i.id, {
                            onSuccess: (r) => { if (!r.ok) setActionError({ failed: r.error ?? 'Not verified.' }); },
                            onError: (e) => setActionError({ failed: 'Not verified.', error: e }),
                          });
                        }}
                        isDisabled={resolveIssue.isPending || signBlocker !== null}
                      >
                        Mark sign verified
                      </Button>
                      {signBlocker !== null && (
                        <span className="text-2xs" style={{ color: 'var(--text-tertiary)' }}>
                          {SIGN_VERIFY_BLOCKED_REASON[signBlocker]}
                        </span>
                      )}
                    </>
                  )}
                  {i.kind === 'sign-undecidable' && i.status === 'resolved' && <Badge tone="neutral">sign verified</Badge>}
                </div>
              ))}
            </div>
          </div>
        )}

        {notApplied > 0 && <NotAppliedNotice imports={notApplied} />}

        {/* Review actions */}
        {isPending && (
          <div className="flex flex-col gap-3">
            <div className="flex items-center gap-2">
              <Button variant="primary" size="sm" onPress={runApprove} isDisabled={action.isPending}>Approve</Button>
              <Button variant="subtle" size="sm" onPress={runReject} isDisabled={action.isPending}>Reject</Button>
              {action.isPending && <span className="text-2xs" style={{ color: 'var(--text-tertiary)' }}>Working…</span>}
            </div>
            {actionError && <ActionError error={actionError.error} failed={actionError.failed} />}
            {unmapped && unmapped.length > 0 && (
              <UnmappedResolver
                key={action.submittedAt} // a repeated refusal asks again, even for an account mapped on the last try
                accounts={unmapped}
                propertyId={d.propertyId}
                propertyOnly={sideUnclear}
                onNotApplied={(n) => setNotApplied((prev) => Math.max(prev, n))}
                onAllMapped={runApprove}
              />
            )}
          </div>
        )}
      </div>
    </Card>
  );
}

// Sortable list on the shared DataTable (review round 2 tier B3, 2026-11-24); was a hand-rolled table.
// Rows carry no id; the index keeps duplicate account lines distinct, as before.
type LedgerRowWithKey = LedgerRowView & { key: string };

const ledgerCols: Column<LedgerRowWithKey>[] = [
  { key: 'account', header: 'Account', render: (r) => <span className="text-xs" style={{ color: 'var(--text-primary)' }}>{r.rawAccount}</span>, sortValue: (r) => r.rawAccount },
  { key: 'gl', header: 'GL', render: (r) => <span className="num text-2xs" style={{ color: 'var(--text-tertiary)' }}>{r.glCode ?? '—'}</span>, sortValue: (r) => r.glCode },
  { key: 'category', header: 'Category', render: (r) => <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>{r.normalizedCategory}</span>, sortValue: (r) => r.normalizedCategory },
  { key: 'class', header: 'Class', render: (r) => <Badge tone="neutral">{r.classification}</Badge>, sortValue: (r) => r.classification },
  { key: 'amount', header: 'Amount', align: 'right', render: (r) => <span className="num text-xs" style={{ color: 'var(--text-primary)' }}>{fmtUsd(r.amount)}</span>, sortValue: (r) => r.amount },
  { key: 'active', header: '', render: (r) => (!r.isActive ? <Badge tone="neutral">inactive</Badge> : null) },
];

function LedgerTable({ rows }: { rows: LedgerRowView[] }) {
  const keyed = rows.map((r, idx) => ({ ...r, key: `${r.rawAccount}-${idx}` }));
  return (
    <div>
      <SectionLabel>Ledger rows</SectionLabel>
      <DataTable columns={ledgerCols} rows={keyed} getRowId={(r) => r.key} minWidth={560} />
    </div>
  );
}

/** Per-account "Add mapping" forms shown when approve returns a 409 unmapped list.
 *  Once every listed account has been mapped, calls back to retry the approve. */
function UnmappedResolver({ accounts, propertyId, propertyOnly, onNotApplied, onAllMapped }: { accounts: string[]; propertyId: string | null; /** a side-unclear refusal: a global mapping would only be refused again */ propertyOnly: boolean; onNotApplied: (imports: number) => void; onAllMapped: () => void }) {
  const [resolved, setResolved] = useState<Set<string>>(new Set());
  const remaining = accounts.filter((a) => !resolved.has(a));

  const markResolved = (account: string, res: AddMappingResult) => {
    if (res.sideUnclear > 0) onNotApplied(res.sideUnclear);
    setResolved((prev) => {
      const next = new Set(prev);
      next.add(account);
      if (accounts.every((a) => next.has(a))) onAllMapped();
      return next;
    });
  };

  return (
    <div className="rounded-[var(--radius-sm)] p-3" style={{ background: 'var(--color-warn-soft)', border: '1px solid color-mix(in oklab, var(--color-warn) 40%, transparent)' }}>
      <div className="mb-2 flex items-center gap-2">
        <Badge tone="amber">approval blocked</Badge>
        <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>
          {remaining.length} {propertyOnly ? 'account' : 'unmapped account'}{remaining.length === 1 ? '' : 's'} — add a mapping for each{propertyOnly ? ', for this property only' : ''}, then approval retries automatically.
        </span>
      </div>
      <div className="flex flex-col gap-2">
        {accounts.map((account) => (
          <AddMappingRow key={account} account={account} propertyId={propertyId} propertyOnly={propertyOnly} done={resolved.has(account)} onResolved={(res) => markResolved(account, res)} />
        ))}
      </div>
    </div>
  );
}

function AddMappingRow({ account, propertyId, propertyOnly, done, onResolved }: { account: string; propertyId: string | null; propertyOnly: boolean; done: boolean; onResolved: (res: AddMappingResult) => void }) {
  const addMapping = useAddMapping();
  const [category, setCategory] = useState<string>('Repairs & Maintenance');
  const [classification, setClassification] = useState<Classification>('opex');
  const [scoped, setScoped] = useState(propertyOnly);

  if (done) {
    return (
      <div className="flex items-center gap-2 py-1">
        <Badge tone="green" dot>mapped</Badge>
        <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>{account}</span>
      </div>
    );
  }

  const submit = () => {
    addMapping.mutate(
      { account, normalizedCategory: category, classification, ...(scoped && propertyId ? { propertyId } : {}) },
      { onSuccess: onResolved },
    );
  };

  return (
    <div className="flex flex-wrap items-center gap-2 py-1">
      <span className="text-xs font-semibold" style={{ color: 'var(--text-primary)', minWidth: 160 }}>{account}</span>
      <CategorySelect value={category} onChange={setCategory} />
      <ClassificationSelect value={classification} onChange={setClassification} />
      {propertyId && (
        <label className="flex items-center gap-1 text-2xs" style={{ color: 'var(--text-tertiary)' }}>
          <input type="checkbox" checked={scoped} disabled={propertyOnly} onChange={(e) => setScoped(e.target.checked)} />
          this property only
        </label>
      )}
      <Button size="sm" variant="subtle" onPress={submit} isDisabled={addMapping.isPending}>Add mapping</Button>
      {addMapping.isError && <span className="text-2xs" style={{ color: 'var(--text-neg)' }}>failed</span>}
    </div>
  );
}

/** Shown after a portfolio-wide mapping that some committed imports could not take (AddMappingResult.sideUnclear). */
export function NotAppliedNotice({ imports }: { imports: number }) {
  return (
    <span className="text-2xs" style={{ color: 'var(--color-warn)' }}>
      Not applied in {imports} import{imports === 1 ? '' : 's'}: the rows do not show whether they are income or expense. See the
      side-unclear issues on those imports.
    </span>
  );
}

const selectStyle = {
  background: 'color-mix(in oklab, var(--surface-overlay) 60%, transparent)',
  color: 'var(--text-primary)',
  border: '1px solid var(--border-subtle)',
} as const;

export function CategorySelect({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} aria-label="Normalized category"
      className="h-7 rounded-[var(--radius-sm)] px-2 text-xs outline-none" style={selectStyle}>
      {NORMALIZED_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
    </select>
  );
}

export function ClassificationSelect({ value, onChange }: { value: Classification; onChange: (v: Classification) => void }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value as Classification)} aria-label="Classification"
      className="h-7 rounded-[var(--radius-sm)] px-2 text-xs outline-none" style={selectStyle}>
      {CLASSIFICATIONS.map((c) => <option key={c} value={c}>{c}</option>)}
    </select>
  );
}

export function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <div className="mb-2 text-2xs font-semibold uppercase" style={{ letterSpacing: '0.08em', color: 'var(--text-tertiary)' }}>{children}</div>
  );
}

function dash(text: string | null) {
  return text ?? '—';
}
