// Edit history shapes shared by the Brain Server route (server/warehouse/edit-history-api.ts) and the
// Data › Quality › Edit history view. The kinds are the overlay sections an in-app edit can change.

export const EDIT_KINDS = [
  'dealStages',
  'tasks',
  'renewalStages',
  'tenantNotes',
  'dealComps',
  'acquisitionInputs',
  'noiBudgets',
  'tenantArrears',
  'leaseRunAssumptions',
  'marketRents',
] as const;
export type EditKind = (typeof EDIT_KINDS)[number];

export const EDIT_KIND_LABELS: Record<EditKind, string> = {
  dealStages: 'Deal stage',
  tasks: 'Task',
  renewalStages: 'Renewal stage',
  tenantNotes: 'Tenant note',
  dealComps: 'Deal comps',
  acquisitionInputs: 'Underwriting input',
  noiBudgets: 'NOI budget',
  tenantArrears: 'Arrears',
  leaseRunAssumptions: 'Lease-run assumption',
  marketRents: 'Market rent',
};

/** The actor recorded when the server had no verified sign-in (Cloudflare Access off). */
export const UNSIGNED_ACTOR = 'not signed in';

export type EditValue = string | number | boolean | null;

/** One changed field. `field` is '' when the entry is a single value (a rent, a stage, a note).
 *  A null side means nothing was saved there. */
export interface EditChange {
  field: string;
  before: EditValue;
  after: EditValue;
  /** For a list: each side's items, one line of text per item. */
  items?: { before: string[]; after: string[] };
}

export interface EditHistoryRow {
  seq: number;
  at: string;
  actor: string;
  action: string;
  kind: EditKind;
  entityId: string;
  changes: EditChange[];
}

export interface EditHistoryResponse {
  edits: EditHistoryRow[];
  /** All recorded edits of the requested kind, of which `edits` holds the newest. */
  total: number;
  /** Edits saved but not yet written to the log. */
  waiting: number;
}

interface Leaf {
  shown: EditValue;
  list?: unknown[];
}

function flatten(v: unknown, path: string, out: Map<string, Leaf>): void {
  if (v === undefined || v === null) return;
  if (Array.isArray(v)) {
    if (v.length > 0) out.set(path, { shown: `${v.length} item${v.length === 1 ? '' : 's'}`, list: v });
  } else if (typeof v === 'object') {
    for (const [k, inner] of Object.entries(v)) flatten(inner, path ? `${path}.${k}` : k, out);
  } else {
    out.set(path, { shown: v as EditValue });
  }
}

/** A list item as one line: its filled-in fields, in the order they were saved, nested values in full. */
function itemLine(v: unknown): string {
  const text = (x: unknown) => (typeof x === 'object' ? JSON.stringify(x) : String(x));
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return text(v);
  return Object.entries(v)
    .filter(([, x]) => x !== null)
    .map(([k, x]) => `${k}: ${text(x)}`)
    .join(', ');
}

/** The fields that differ between two saved values. A list is shown by its length, with its items. */
export function changedFields(before: unknown, after: unknown): EditChange[] {
  const b = new Map<string, Leaf>();
  const a = new Map<string, Leaf>();
  flatten(before, '', b);
  flatten(after, '', a);
  const out: EditChange[] = [];
  for (const field of new Set([...b.keys(), ...a.keys()])) {
    const from = b.get(field);
    const to = a.get(field);
    const change: EditChange = { field, before: from?.shown ?? null, after: to?.shown ?? null };
    if (from?.list || to?.list) {
      if (JSON.stringify(from?.list) === JSON.stringify(to?.list)) continue;
      out.push({ ...change, items: { before: (from?.list ?? []).map(itemLine), after: (to?.list ?? []).map(itemLine) } });
    } else if (change.before !== change.after) out.push(change);
  }
  return out;
}
