// Review round 2 tier B3 (2026-11-24): NOI by Property moved onto the shared DataTable. The
// independent review caught a TDZ crash on every non-empty matrix that no test rendered; this one does.
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { NoiMatrixCard } from '../../src/modules/intel/BenchmarksView';
import type { PeriodMetrics } from '../../src/modules/intel/analytics-hooks';

afterEach(cleanup);

// Live shape: a partial year's period is the plain year; only the metrics row's grainHint says 'ytd'.
const MATRIX = [
  { propertyId: 'a', propertyName: 'Alpha Industrial', period: '2025', noi: 120_000 },
  { propertyId: 'a', propertyName: 'Alpha Industrial', period: '2026', noi: 50_000 },
  { propertyId: 'b', propertyName: 'Bravo Flex', period: '2025', noi: 300_000 },
];
const grain = (propertyId: string, period: string, grainHint: string | null) => ({ propertyId, period, grainHint }) as PeriodMetrics;
const METRICS = [grain('a', '2025', 'year'), grain('a', '2026', 'ytd'), grain('b', '2025', 'year')];

describe('NoiMatrixCard', () => {
  it('renders every property and period, FY / YTD headers, and an em-dash for a missing period', () => {
    render(<NoiMatrixCard matrix={MATRIX} metrics={METRICS} />);
    expect(screen.getByText('2 properties')).toBeTruthy();
    expect(screen.getByText('FY2025')).toBeTruthy();
    expect(screen.getByText('2026 YTD')).toBeTruthy();
    expect(screen.queryByText('FY2026')).toBeNull();
    expect(screen.getByText('$120,000')).toBeTruthy();
    expect(screen.getByText('$300,000')).toBeTruthy();
    expect(screen.getByText('$50,000')).toBeTruthy();
    const bravo = screen.getByText('Bravo Flex').closest('tr')!;
    expect(within(bravo).getByText('—')).toBeTruthy();
  });

  const order = () => screen.getAllByRole('row').slice(1).map((r) => (r.textContent ?? '').match(/^(Alpha Industrial|Bravo Flex)/)?.[1]);

  it('sorts by a period column, largest first, without dropping rows', () => {
    render(<NoiMatrixCard matrix={MATRIX} metrics={METRICS} />);
    expect(order()).toEqual(['Alpha Industrial', 'Bravo Flex']); // input order by default
    fireEvent.click(screen.getByText('FY2025'));
    expect(order()).toEqual(['Bravo Flex', 'Alpha Industrial']);
  });

  it('puts a property with no figure for the sorted period last', () => {
    render(<NoiMatrixCard matrix={MATRIX} metrics={METRICS} />);
    fireEvent.click(screen.getByText('2026 YTD'));
    expect(order()).toEqual(['Alpha Industrial', 'Bravo Flex']);
    fireEvent.click(screen.getByText('2026 YTD'));
    expect(order()).toEqual(['Alpha Industrial', 'Bravo Flex']);
  });

  describe('a year that is full for one property and year-to-date for another', () => {
    const BOTH = [...MATRIX, { propertyId: 'b', propertyName: 'Bravo Flex', period: '2026', noi: 310_000 }];
    const cellOf = (name: string) => within(screen.getByText(name).closest('tr')!).getAllByRole('cell').at(-1)!.textContent;

    it('says so in the header and on each figure, whatever the row order', () => {
      const metrics = [...METRICS, grain('b', '2026', 'year')];
      for (const m of [metrics, [...metrics].reverse()]) {
        render(<NoiMatrixCard matrix={BOTH} metrics={m} />);
        expect(screen.getByText('2026 (FY + YTD)')).toBeTruthy();
        expect(cellOf('Alpha Industrial')).toBe('$50,000YTD');
        expect(cellOf('Bravo Flex')).toBe('$310,000FY');
        expect(screen.getByText('FY2025')).toBeTruthy(); // the uniform column keeps its plain label
        cleanup();
      }
    });

    it('never calls a figure of unknown length a full year', () => {
      render(<NoiMatrixCard matrix={BOTH} metrics={[...METRICS, grain('b', '2026', null)]} />);
      expect(screen.getByText('2026')).toBeTruthy();
      expect(cellOf('Alpha Industrial')).toBe('$50,000YTD');
      expect(cellOf('Bravo Flex')).toBe('$310,000length unknown');
    });
  });

  it('shows the bare year when no metrics row gives the grain', () => {
    render(<NoiMatrixCard matrix={MATRIX} />);
    expect(screen.getByText('2025')).toBeTruthy();
    expect(screen.getByText('2026')).toBeTruthy();
    expect(screen.queryByText(/FY|YTD|unknown/)).toBeNull();
  });

  it('keeps the empty-state message when there are no financials', () => {
    render(<NoiMatrixCard matrix={[]} />);
    expect(screen.getByText(/No committed financials yet/)).toBeTruthy();
  });
});
