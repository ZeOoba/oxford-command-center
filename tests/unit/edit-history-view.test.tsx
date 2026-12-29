import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('../../src/data/queries', () => ({
  useSnapshot: () => ({
    data: { snapshot: { leases: [{ id: 'l1', tenantName: 'Sample Tenant', propertyKey: '1 Sample Drive' }], deals: [], properties: [{ id: 'p1', name: 'Sample Property' }] } },
  }),
}));
import { EditHistoryView } from '../../src/modules/data/EditHistoryView';
import { showValue } from '../../src/modules/data/edit-history-format';
import { FIELD_GROUPS } from '../../src/modules/acquisitions/acquisition-score';

const row = (over: object) => ({ seq: 1, at: '2026-12-28T15:00:00Z', actor: 'not signed in', action: 'change', kind: 'noiBudgets', entityId: 'p1', changes: [{ field: '', before: 100000, after: 120000 }], ...over });
function show(body: object, status = 200) {
  const f = vi.fn(async (_url: string) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
  vi.stubGlobal('fetch', f);
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><EditHistoryView /></QueryClientProvider>);
  return f;
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('EditHistoryView', () => {
  it('shows who, what, the item name and both values', async () => {
    show({ total: 2, waiting: 0, edits: [row({}), row({ seq: 2, actor: 'one@example.test', kind: 'tenantArrears', entityId: 'l1', changes: [{ field: 'd90plus', before: null, after: 50 }] })] });
    expect(await screen.findByText('Sample Property')).toBeTruthy();
    expect(screen.getByText('Not signed in')).toBeTruthy();
    expect(screen.getByText('$100,000')).toBeTruthy();
    expect(screen.getByText('$120,000')).toBeTruthy();
    expect(screen.getByText('one@example.test')).toBeTruthy();
    expect(screen.getByText('Sample Tenant · 1 Sample Drive')).toBeTruthy();
    expect(screen.getByText(/90\+ days/)).toBeTruthy();
  });

  it('says so when entries are waiting or the list is cut', async () => {
    show({ total: 900, waiting: 2, edits: [row({})] });
    expect((await screen.findByRole('alert')).textContent).toContain('2 saved edits are not in this list yet');
    expect(screen.getByText(/newest 1 of 900/)).toBeTruthy();
  });

  it('asks the server for one kind', async () => {
    const f = show({ total: 0, waiting: 0, edits: [] });
    await screen.findByText('No edits recorded');
    fireEvent.change(screen.getByLabelText('Kind of edit'), { target: { value: 'marketRents' } });
    await waitFor(() => expect(f).toHaveBeenLastCalledWith('/api/warehouse/edit-history?kind=marketRents'));
  });

  it('shows a failure, not an empty history', async () => {
    show({ error: 'internal error' }, 500);
    expect(await screen.findByText(/Couldn.t load the edit history/)).toBeTruthy();
    expect(screen.queryByText('No edits recorded')).toBeNull();
  });

  it('never shows a real change as the same value twice, and gives each number its unit', () => {
    expect(showValue('tenantArrears', 'd30', 100.1)).toBe('$100.10');
    expect(showValue('tenantArrears', 'd30', 100.4)).toBe('$100.40');
    expect(showValue('marketRents', '', 5.251)).toBe('$5.251/SF');
    expect(showValue('marketRents', '', 5.5)).toBe('$5.50/SF');
    expect(showValue('leaseRunAssumptions', 'managementFeePct', 0.035)).toBe('3.5%');
    expect(showValue('acquisitionInputs', 'yearBuilt', 1998)).toBe('1998');
    // Every field the acquisitions form edits as a percent reads as one here.
    const pct = FIELD_GROUPS.flatMap((g) => g.fields).filter((f) => f.kind === 'pct').map((f) => f.key);
    expect(pct.length).toBeGreaterThan(5);
    for (const key of pct) expect(showValue('acquisitionInputs', key, 0.0725), key).toBe('7.25%');
  });

  it('says what is not recorded, never shows an empty change, and opens a list to its items', async () => {
    const comps = row({ seq: 2, kind: 'dealComps', entityId: 'd1', changes: [{ field: 'saleComps', before: '1 item', after: '1 item', items: { before: ['price: 1'], after: ['price: 2'] } }] });
    show({ total: 2, waiting: 0, edits: [row({ changes: [] }), comps] });
    expect(await screen.findByText('Only blank fields changed')).toBeTruthy();
    expect(screen.getByText('price: 1')).toBeTruthy();
    expect(screen.getByText('price: 2')).toBeTruthy();
    expect(screen.getByText(/scheduled import.*warehouse screens.*are not recorded here/)).toBeTruthy();
    expect(screen.getByText(/in the instant the server stops can be missing/)).toBeTruthy();
  });
});
