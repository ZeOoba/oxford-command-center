// tests/unit/calibration-sell-form.test.tsx
// The hand-grading form and tables for a Sell call: one grading year, $/SF, and the two-year horizon
// whatever was stored when the call was logged. Fixtures only; the POST is intercepted.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { CalibrationModule } from '../../src/modules/calibration/CalibrationModule';
import { CALIBRATION_KEYS } from '../../src/modules/calibration/hooks';
import { LogView } from '../../src/modules/calibration/LogView';
import { PendingView } from '../../src/modules/calibration/PendingView';
import { ResolveDialog } from '../../src/modules/calibration/ResolveDialog';
import { ToastProvider } from '../../src/primitives/Toast';
import type { CalibrationPendingRow, SellReview } from '../../src/contracts/warehouse';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const row = (o: Partial<CalibrationPendingRow>): CalibrationPendingRow => ({
  id: 7, subjectKind: 'property', subjectId: 'p1', verdictKind: 'capital-action', verdictSubkind: '',
  verdictEngine: 'scores', predictedBand: 'disposition-candidate', predictedValue: null, predictedUnit: 'band',
  confidence: 1, direction: 'down', asOfPeriod: '2025', horizonPeriods: 1, inputsVersion: 'iv', emittedBy: 'test',
  emittedAt: '2026-10-14', resolved: false, realizedBand: null, realizedValue: null, outcomePeriod: null,
  hit: null, resolvedBy: null, ...o,
});

async function submit(r: CalibrationPendingRow, value?: string): Promise<Record<string, unknown>> {
  const fetchMock = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response('{}', { status: 500 }));
  vi.stubGlobal('fetch', fetchMock);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ToastProvider><ResolveDialog row={r} onClose={() => {}} /></ToastProvider>
    </QueryClientProvider>,
  );
  const year = screen.getByLabelText(/Outcome period/) as HTMLInputElement;
  if (year.value === '') fireEvent.change(year, { target: { value: '2026' } });
  if (value !== undefined) fireEvent.change(screen.getByLabelText(/Realized (NOI\/SF|value)/), { target: { value } });
  expect(fetchMock).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Record outcome' }));
  await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  return JSON.parse(String(fetchMock.mock.calls[0]![1]!.body)) as Record<string, unknown>;
}

const review = (o: Partial<SellReview>): SellReview => ({
  year: '2027', basis: 'cash', suggestedHit: 0, noiPerSf: 6.5, problems: [],
  peers: [
    { propertyId: 'p2', noiPerSf: 8, noLongerOwned: true },
    { propertyId: 'p1', noiPerSf: 6.5, noLongerOwned: false },
  ],
  ...o,
});

describe('approving a suggested grade', () => {
  it('shows what it rests on, sends nothing until Record outcome, then records it as a hand grade', async () => {
    const body = await submit(row({ sellReview: review({}) }));
    expect(body).toMatchObject({
      hit: 0, realizedValue: 6.5, realizedBand: 'above-bottom-quarter-noi-per-sf', outcomePeriod: '2027',
      realizedUnit: 'usd-per-sf', resolvedBy: 'manual:gabriel',
    });
    expect(screen.getByText(/the Sell was wrong/)).toBeTruthy();
    expect(screen.getByText('p2 (no longer owned)')).toBeTruthy();
    expect(screen.getByText('p1 (this call)')).toBeTruthy();
    expect(screen.getByText(/check that each property was owned/)).toBeTruthy();
  });

  it('with no suggestion, says why and leaves the answer blank', () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ResolveDialog row={row({ sellReview: review({ suggestedHit: null, problems: ['p3: no full-year 2027 books'] }) })} onClose={() => {}} />
      </QueryClientProvider>,
    );
    expect(screen.getByText('No suggested grade')).toBeTruthy();
    expect(screen.getByText('p3: no full-year 2027 books')).toBeTruthy();
    expect((screen.getByLabelText(/Was the verdict right/) as HTMLSelectElement).value).toBe('');
    expect((screen.getByLabelText(/Realized NOI\/SF/) as HTMLInputElement).value).toBe('');
  });

  it('changing the answer changes the label saved with it, unless the label was typed', async () => {
    const answer = (v: string) => fireEvent.change(screen.getByLabelText(/Was the verdict right/), { target: { value: v } });
    const label = () => screen.getByLabelText(/Realized band/) as HTMLInputElement;
    await submit(row({ sellReview: review({}) }));
    answer('1');
    expect(label().value).toBe('bottom-quarter-noi-per-sf');
    answer('');
    expect(label().value).toBe('');
    answer('0');
    expect(label().value).toBe('above-bottom-quarter-noi-per-sf');
    fireEvent.change(label(), { target: { value: 'my own words' } });
    answer('1');
    expect(label().value).toBe('my own words');
  });

  it('the pending list shows the suggestion', () => {
    render(<PendingView rows={[
      row({ id: 1, sellReview: review({ suggestedHit: 1 }) }),
      row({ id: 2, sellReview: review({ suggestedHit: null }) }),
    ]} onResolve={() => {}} />);
    expect(screen.getByText('hit')).toBeTruthy();
    expect(screen.getByText('none')).toBeTruthy();
  });
});

describe('moving from one pending call to another with the form open', () => {
  const right = row({ id: 1, sellReview: review({ suggestedHit: 1, noiPerSf: 1.25 }) });
  const wrong = row({ id: 2, subjectId: 'p2', asOfPeriod: '2026', sellReview: review({ year: '2028', suggestedHit: 0, noiPerSf: 9 }) });
  const none = row({ id: 3, subjectId: 'p3', sellReview: review({ suggestedHit: null, problems: ['p4: no full-year 2027 books'] }) });
  const other = row({ id: 4, subjectId: 'p4', verdictKind: 'health-band', predictedBand: 'good', predictedUnit: 'score-0-100' });

  /** The real page on seeded data. `reply` answers every save. */
  function page(rows: CalibrationPendingRow[], reply: () => Promise<Response>) {
    const saves: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal('fetch', vi.fn((url: unknown, init?: RequestInit) => {
      if (init?.method !== 'POST') return new Promise<Response>(() => {});
      saves.push({ url: String(url), body: JSON.parse(String(init.body)) as Record<string, unknown> });
      return reply();
    }));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(CALIBRATION_KEYS.report, {
      from: null, to: null, kind: null, totalVerdicts: 0, resolvedVerdicts: 0, scoreableVerdicts: 0, overallHitRate: null,
      treatmentAdjustedHitRate: null, treatmentAdjustedScoreable: 0, byKind: [], dataMaturityNote: '',
    });
    qc.setQueryData(['warehouse', 'live-probe'], true); // the Resolve buttons show only on the live server
    qc.setQueryData(CALIBRATION_KEYS.pending, rows);
    qc.setQueryData(CALIBRATION_KEYS.log(null, null, null), []);
    render(
      <MemoryRouter initialEntries={['/?view=pending']}>
        <QueryClientProvider client={qc}><ToastProvider><CalibrationModule /></ToastProvider></QueryClientProvider>
      </MemoryRouter>,
    );
    return { saves, qc };
  }
  const failed = () => Promise.resolve(new Response('{"error":"no"}', { status: 422, headers: { 'content-type': 'application/json' } }));
  const open = (id: number) => fireEvent.click(screen.getByRole('button', { name: `Resolve verdict ${id}` }));
  const record = () => fireEvent.click(screen.getByRole('button', { name: 'Record outcome' }));
  const value = (label: RegExp) => (screen.getByLabelText(label) as HTMLInputElement).value;

  it("records the second call's own grade, not the first one's", async () => {
    const { saves } = page([right, wrong], failed);
    open(1);
    expect(value(/Was the verdict right/)).toBe('1');
    open(2);
    record();
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(saves[0]!.url).toContain('/2/resolve');
    expect(saves[0]!.body).toMatchObject({
      calibrationId: 2, hit: 0, realizedValue: 9, realizedBand: 'above-bottom-quarter-noi-per-sf', outcomePeriod: '2028',
    });
  });

  it('carries nothing onto a call with no suggestion, or one that is not a Sell', () => {
    page([right, none, other], failed);
    for (const [id, year] of [[3, '2027'], [4, '']] as const) {
      open(1);
      open(id);
      expect(value(/Was the verdict right/)).toBe('');
      expect(value(/Realized band/)).toBe('');
      expect(value(/Realized (NOI\/SF|value)/)).toBe('');
      expect(value(/Outcome period/)).toBe(year);
    }
  });

  it('starts again when the figures behind the open call change, and keeps typing when they do not', async () => {
    const { qc } = page([right], failed);
    open(1);
    fireEvent.change(screen.getByLabelText(/Treatment note/), { target: { value: 'left alone' } });
    open(1);
    expect(value(/Treatment note/)).toBe('left alone');
    qc.setQueryData(CALIBRATION_KEYS.pending, [{ ...right, sellReview: review({ suggestedHit: 0, noiPerSf: 7 }) }]);
    await waitFor(() => expect(screen.getByText('miss')).toBeTruthy());
    open(1);
    expect(value(/Was the verdict right/)).toBe('0');
    expect(value(/Realized NOI\/SF/)).toBe('7.00');
  });

  it('will not switch while a grade is being saved', async () => {
    let finish = (_r: Response): void => {};
    const { saves } = page([right, wrong], () => new Promise<Response>((r) => { finish = r; }));
    open(1);
    record();
    await waitFor(() => expect(saves).toHaveLength(1));
    const second = screen.getByRole('button', { name: 'Resolve verdict 2' }) as HTMLButtonElement;
    await waitFor(() => expect(second.disabled).toBe(true));
    finish(await failed());
    expect(await screen.findByText(/The resolution was not saved/)).toBeTruthy();
    expect(second.disabled).toBe(false);
  });
});

describe('grading a Sell by hand', () => {
  it('fills in the second full year and records NOI/SF in dollars per square foot', async () => {
    expect(await submit(row({}), '3.25')).toMatchObject({
      calibrationId: 7, outcomePeriod: '2027', realizedValue: 3.25, realizedUnit: 'usd-per-sf',
    });
    expect(screen.getByText(/graded on 2027/)).toBeTruthy();
  });

  it('other calls keep an open year and their own unit', async () => {
    const other = row({ verdictKind: 'health-band', predictedBand: 'good', predictedUnit: 'score-0-100' });
    expect(await submit(other, '71')).toMatchObject({ outcomePeriod: '2026', realizedUnit: 'score-0-100' });
    expect(screen.queryByText(/A Sell call is graded/)).toBeNull();
  });
});

describe('the tables show the horizon a Sell is judged at', () => {
  const rows = [
    row({ id: 1 }),
    row({ id: 2, verdictKind: 'capital-action-v2', predictedBand: 'sell', horizonPeriods: null }),
    row({ id: 3, predictedBand: 'monitor' }),
    row({ id: 4, verdictKind: 'capital-action-v2', predictedBand: 'hold', horizonPeriods: null }),
  ];
  for (const [name, table] of [
    ['log', <LogView key="l" rows={rows} />],
    ['pending', <PendingView key="p" rows={rows} onResolve={() => {}} />],
  ] as const) {
    it(name, () => {
      render(table);
      expect(screen.getAllByText('2y')).toHaveLength(2);
      expect(screen.getAllByText('1y')).toHaveLength(1);
    });
  }
});
