// Design step 4: TierBoard layout="list" renders one compact ranked row per item (rank, title, a $ bar
// proportional to the largest row, one primary verb) instead of tall cards, so the Overview can
// show a decision list without pushing everything else below the fold.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { TierBoard, type Tier, type TierItem } from '../../src/primitives/TierBoard';

afterEach(cleanup);

const item = (o: Partial<TierItem> & Pick<TierItem, 'id' | 'title'>): TierItem => ({ ...o });
const tier = (items: TierItem[]): Tier => ({ key: 'p', title: 'Priority Actions', tone: 'accent', items });
const rows = () => document.querySelectorAll('[data-action-row]');

describe('TierBoard layout="list"', () => {
  it('renders compact rows, not cards', () => {
    render(<TierBoard layout="list" columns={1} tiers={[tier([item({ id: 'a', title: 'Alpha', rank: 1 }), item({ id: 'b', title: 'Beta', rank: 2 })])]} />);
    expect(rows()).toHaveLength(2);
    expect(document.querySelectorAll('[data-tier-card]')).toHaveLength(0);
  });

  it('keeps the default card layout unchanged', () => {
    render(<TierBoard tiers={[tier([item({ id: 'a', title: 'Alpha' })])]} />);
    expect(document.querySelectorAll('[data-tier-card]')).toHaveLength(1);
    expect(rows()).toHaveLength(0);
  });

  it('shows rank, title and dollars on each row', () => {
    render(<TierBoard layout="list" tiers={[tier([item({ id: 'a', title: 'Renew anchor', rank: 1, impactUsd: 58_000 })])]} />);
    const row = rows()[0] as HTMLElement;
    expect(within(row).getByText('#1')).toBeTruthy();
    expect(within(row).getByText('Renew anchor')).toBeTruthy();
    expect(within(row).getByText('$58K')).toBeTruthy();
  });

  it('sizes each $ bar against the largest row, with a visible minimum', () => {
    render(
      <TierBoard
        layout="list"
        tiers={[tier([item({ id: 'a', title: 'A', impactUsd: 100_000 }), item({ id: 'b', title: 'B', impactUsd: 50_000 }), item({ id: 'c', title: 'C', impactUsd: 100 })])]}
      />,
    );
    const widths = [...document.querySelectorAll<HTMLElement>('[data-impact-bar]')].map((b) => b.style.width);
    expect(widths).toEqual(['100%', '50%', '6%']);
  });

  it('draws no bar and shows an em dash for an unquantified row (never $0)', () => {
    render(<TierBoard layout="list" tiers={[tier([item({ id: 'a', title: 'Lapsed coverage', impactUsd: null, pinned: true }), item({ id: 'b', title: 'B', impactUsd: 10_000 })])]} />);
    const first = rows()[0] as HTMLElement;
    expect(within(first).getByText('—')).toBeTruthy();
    expect(first.querySelector('[data-impact-bar]')).toBeNull();
    expect(first.textContent).not.toContain('$0');
  });

  it('keeps the basis chips and detail on the row', () => {
    render(<TierBoard layout="list" tiers={[tier([item({ id: 'a', title: 'A', chips: ['Workbook basis'], detail: 'Rent 18% under market' })])]} />);
    const row = rows()[0] as HTMLElement;
    expect(within(row).getByText('Workbook basis')).toBeTruthy();
    expect(within(row).getByText('Rent 18% under market')).toBeTruthy();
  });

  it('renders object chips (label, tooltip) on a row, not just string chips', () => {
    render(
      <TierBoard
        layout="list"
        tiers={[tier([item({ id: 'a', title: 'A', chips: ['Ledger basis', { label: '60% confirmed', tone: 'amber', title: 'Screen completion' }] })])]}
      />,
    );
    const row = rows()[0] as HTMLElement;
    expect(within(row).getByText('Ledger basis')).toBeTruthy();
    expect(within(row).getByText('60% confirmed')).toBeTruthy();
    expect(within(row).getByTitle('Screen completion')).toBeTruthy();
    expect(row.textContent).not.toContain('[object Object]');
  });

  it('renders the primary action as the row verb and calls it', () => {
    const onPress = vi.fn();
    render(<TierBoard layout="list" tiers={[tier([item({ id: 'a', title: 'A', action: { label: 'Draft offer', onPress } })])]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Draft offer' }));
    expect(onPress).toHaveBeenCalled();
  });

  it('keeps secondary actions reachable (no action silently dropped)', () => {
    render(
      <TierBoard
        layout="list"
        tiers={[tier([item({ id: 'a', title: 'A', action: { label: 'Draft', onPress: vi.fn() }, actions: [{ label: 'Snooze 7d', onPress: vi.fn() }, { label: 'Mark read', onPress: vi.fn() }] })])]}
      />,
    );
    expect(screen.getByRole('button', { name: 'Draft' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Snooze 7d' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Mark read' })).toBeTruthy();
  });

  it('expands a rolled-up row to its members inline', () => {
    const group = item({
      id: 'g',
      title: '3 leases expiring',
      impactUsd: 30_000,
      members: [item({ id: 'm1', title: 'Lease one' }), item({ id: 'm2', title: 'Lease two' }), item({ id: 'm3', title: 'Lease three' })],
    });
    render(<TierBoard layout="list" tiers={[tier([group])]} />);
    expect(screen.queryByText('Lease one')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show 3' }));
    expect(screen.getByText('Lease one')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Hide 3' }));
    expect(screen.queryByText('Lease one')).toBeNull();
  });

  it('still honours the budget and coverage strip', () => {
    const many = Array.from({ length: 6 }, (_, i) => item({ id: `i${i}`, title: `Row ${i}`, impactUsd: 1000 - i }));
    render(<TierBoard layout="list" budget={3} tiers={[tier(many)]} />);
    expect(rows()).toHaveLength(3);
  });

  it('keeps an already-read (muted) row in rank order, dimmed', () => {
    render(<TierBoard layout="list" tiers={[tier([item({ id: 'a', title: 'Read one', muted: true })])]} />);
    expect((rows()[0] as HTMLElement).style.opacity).toBe('0.55');
  });
});
