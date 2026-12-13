// The Properties CSV must not export an LTV the app withholds: a balance typed as `6` (meaning $6M)
// carries a ~0% formula LTV beside it (audit 2026-12-10 HIGH #6, Properties-sheet path).
import { describe, it, expect, afterEach, vi, beforeAll } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

const { downloadCsv, data } = vi.hoisted(() => {
  const row = (name: string, loanBalance: number, ltv: number, lender: string) => ({ id: name, name, loanBalance, ltv, lender, debtService: 0, flags: [] });
  return {
    downloadCsv: vi.fn(),
    data: {
      snapshot: {
        properties: [
          row('Alpha', 3_500_000, 0.35, 'Fixture Bank'), row('Bravo', 6, 0.0000006, 'Fixture Bank'),
          row('Charlie', -6_000_000, -0.6, 'Fixture Bank'), row('Delta', 6, 0.6, 'Fixture Bank'),
          row('Echo', 6, 0.2, 'Oxford Capital'),
        ],
        leases: [], loans: [],
      },
    },
  };
});
vi.mock('@/lib/export', () => ({ downloadCsv }));
vi.mock('../../src/brain/searchIndex', () => ({ buildEntityItems: () => [] }));
vi.mock('../../src/brain/ui-context', () => ({
  useUi: () => ({ paletteOpen: true, closePalette: vi.fn(), setActiveModule: vi.fn(), openEntity: vi.fn(), openTab: vi.fn() }),
}));
vi.mock('../../src/data/queries', () => ({ useSnapshot: () => ({ data }) }));
vi.mock('../../src/data/brain-context', () => ({ useBrain: () => ({ refresh: vi.fn() }) }));
vi.mock('../../src/shell/tab-badges', () => ({
  useAlertsTabBadge: () => undefined,
  useCriticalDatesTabBadge: () => undefined,
  useTabBadges: (tabs: ReadonlyArray<unknown>) => tabs.map(() => undefined),
  useTabSpecs: (tabs: ReadonlyArray<{ id: string; label: string }>) => tabs.map((t) => ({ id: t.id, label: t.label })),
}));

import { CommandPalette } from '../../src/brain/CommandPalette';

beforeAll(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView ??= () => {};
});
afterEach(cleanup);

describe('CommandPalette properties CSV', () => {
  it('exports no LTV for a disputed balance unless it breaches, and leaves trusted and affiliate rows alone', () => {
    render(<CommandPalette />);
    fireEvent.click(screen.getByText(/Export — Properties/));
    const rows = downloadCsv.mock.calls[0]![1] as { name: string; ltv: number | null }[];
    expect(Object.fromEntries(rows.map((r) => [r.name, r.ltv]))).toEqual({ Alpha: 0.35, Bravo: null, Charlie: null, Delta: 0.6, Echo: 0.2 });
  });
});
