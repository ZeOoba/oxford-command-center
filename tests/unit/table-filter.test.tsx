import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { DataTable, type Column } from '../../src/primitives/DataTable';
import { matches, parseFilter } from '../../src/lib/table-filter';

const hit = (typed: string, shown: string, raw?: unknown) => {
  const f = parseFilter(typed);
  if (f === null || f === 'invalid') return f;
  return matches(f, { text: shown, figure: shown, raw });
};

describe('what a typed filter matches', () => {
  it.each([
    ['late', 'Paid Late', true], ['LATE', 'paid late', true], ['late', 'Current', false],
    ['!late', 'Current', true], ['!late', 'Paid Late', false], ['!late', '—', true],
    ['12', 'Suite 12', true], ['a..b', 'x a..b', true],
    // Whole cell, either way round.
    ['=late', 'Late', true], ['=paid', 'Unpaid', false], ['!=Paid', 'Unpaid', true], ['=read', 'UNREADABLE', false], ['=deal one', 'Deal One (Confidential)', true],
    // Commas and dash styles are how a figure is drawn, not part of what is looked for.
    ['=100 Main St', '100 Oak Ave', false], ['=1500', '1500 Elm St', false], ['=3', '3A', false], ['!=3', '3A', true], ['=2023 Q1', '2023 Q4', false], ['=14', '14 mo', true], ['==late', 'Late', true], [',', 'Late', false],
    ['1500', '$1,500', true], ['=1500', '$1,500', true], ['=5%', '5.0%', true], ['12-24', '12–24', true], ['2026-06', 'Jun 2, 2026', true], ['6/2/2026', 'Jun 2, 2026', true], ['6/3/2026', 'Jun 2, 2026', false],
  ])('text: %s on "%s" is %s', (typed, shown, want) => expect(hit(typed, shown)).toBe(want));

  it.each([
    ['>100', '$101', true], ['>100', '$100', false], ['>=100', '$100', true], ['≤100', '$100', true], ['<0', '($50)', true],
    ['>1,000', '1,250 SF', true], ['>$1.5M', '$1.6M', true], ['>2M', '$3,000,000', true], ['<2m', '$3,000,000', false], ['<500k', '$90,000', true],
    ['>-5', '-3', true], ['10..20', '15', true], ['10..20', '20', true], ['10..20', '21', false], ['!10..20', '21', true], ['!10..20', '15', false],
    ['>5', '6.0%', true], ['>5%', '6.0%', true], ['>5', '4.0%', false], ['>1.2', '1.25x', true], ['>1.5M', '1,600,000 SF', true],
    // Words for a scale or a span of time, and the two ways people write "at least".
    ['>5 million', '$900,000', false], ['>2MM', '$2,500,000', true], ['>2 mil', '$900,000', false], ['>500 thousand', '$900', false], ['1..2MM', '$1,500,000', true], ['0..1M', '$600', true], ['=>5', '6', true],
    ['>2 weeks', '10d', false], ['>1 quarter', '2 mo', false], ['<=30 d', '1 mo', true], ['>=1 yr', '365d', true], ['>2', '3.1 /10k', true],
    // A unit typed once on a range, months against years, "m" over months, and thousands of square feet.
    ['1..2 yr', '8 mo', false], ['1..2 yr', '18 mo', true], ['1..2 weeks', '3d', false], ['50..100 bps', '0.75%', true], ['2..1 yr', '18 mo', true], ['0..1 yr', '8 mo', true], ['$5..10', '$7', true],
    ['>5 yr', '61 mo', true], ['<=5 yr', '61 mo', false], ['>=5 yr', '59 mo', false], ['>=5 yr', '60 mo', true], ['>10 yr', '122 mo', true], ['>1 yr', '370d', true], ['>=1 qtr', '3 mo', true],
    ['<6m', '8 mo', false], ['>6m', '8 mo', true], ['>6m', '$8,000,000', true], ['3..6m', '4 mo', true],
    ['<500,000 SF', '1,200 kSF', false], ['>500,000 SF', '1,200 kSF', true], ['>1M', '1,200 kSF', true], ['>1000', '1,200 kSF', true],
    // Open and reversed ranges, and a scale typed once.
    ['100..', '150', true], ['100..', '50', false], ['..100', '50', true], ['20..10', '15', true], ['1..2M', '$500', false], ['1..2M', '$1,500,000', true], ['3..5%', '4.0%', true],
    // Units.
    ['>1 yr', '8 mo', false], ['>1 yr', '18 mo', true], ['>0.5%', '+75 bps', true], ['>50', '+75 bps', true], ['>1', '+1.2 pp', true],
    // A figure with words after it.
    ['>25', '25.30 mills', true], ['>60', '63th', true], ['>2', '3y', true], ['>2', 'v3', true], ['>80%', '85% (17/20)', true],
  ])('figures: %s on "%s" is %s', (typed, shown, want) => expect(hit(typed, shown)).toBe(want));

  it('a percent at the boundary matches with or without the sign', () => {
    for (let i = 1; i < 200; i++) {
      const p = (i / 10).toFixed(1);
      for (const f of [`>=${p}`, `<=${p}`, `>=${p}%`, `=${p}`, `${p}..${p}`]) expect([f, hit(f, `${p}%`, Number(p) / 100)]).toEqual([f, true]);
      expect(hit(`>${p}`, `${p}%`, Number(p) / 100)).toBe(false);
    }
  });

  it('reads the figure on screen at the boundary and the exact one elsewhere', () => {
    expect(hit('>=5.2', '5.2%', 0.0517)).toBe(true);
    expect(hit('>1.2M', '$1.2M', 1_234_000)).toBe(false);
    expect(hit('>1,210,000', '$1.2M', 1_234_000)).toBe(true);
    // A sort stand-in that disagrees with the screen is ignored.
    expect(hit('>1000', '12', 99999)).toBe(false);
  });

  it('overdue days and "less than" cells take their size from the value behind them, or are left unread', () => {
    expect(hit('<30', '12d over', -12)).toBe(true);
    expect(hit('>0', '12d over', -12)).toBe(false);
    expect(hit('<30', '12d over')).toBeNull();
    expect(hit('<30', '< 1 snapshot', 0.5)).toBe(true);
    expect(hit('<30', '< 1 snapshot')).toBeNull();
  });

  it.each([
    ['>2026-06-01', 'Jun 2, 2026', true], ['>2026', 'Jun 2, 2026', false], ['>=2026', 'Jun 2, 2026', true], ['>2025', 'Jun 2, 2026', true],
    ['<=2026-06', '2026-06-30', true], ['>2026-06', '2026-06-30', false], ['2026-01..2026-06', '2026-06-30', true], ['2025..2026', '2026-12-31', true],
    ['<6/1/2026', '2026-05-31', true], ['>2026-06', 'Dec 30, 2026, 3:10 PM', true], ['>2020', 'Jun 2023', true], ['>2020', '2023-06', true], ['<2020', 'Jun 2023', false], ['>2020', '2023', true],
    ['>2020', '5 Jun 2023 CURRENT', true], ['<2020', '5 Jun 2023 CURRENT', false], ['>2020', 'Jun 2023 CURRENT', true], ['>2020', '2023-06-05T10:00:00.000Z', true], ['>2025', 'Sept 2026', true], ['>2026-05-15', 'Jun 2026', true],
  ])('dates: %s on "%s" is %s', (typed, shown, want) => expect(hit(typed, shown)).toBe(want));

  it('a cell the comparison cannot read is null, never a yes or a no', () => {
    for (const f of ['>0', '<0', '!>0', '0..9', '!0..9']) for (const shown of ['—', 'n/a', 'Vacant', '12 / 20', '2–5', '$5.25–$7.50', '10 to 20 yrs']) expect(hit(f, shown)).toBeNull();
    for (const [f, shown] of [['>5%', '$900'], ['>$5', '6.0%'], ['>5', '2026-05-31'], ['>5 SF', '1.2x'], ['>5k', '8 mo'],['>2026-06-15', 'Jun 2026'], ['>1 yr', '8'], ['>2020', 'Declined 2026'], ['>2020', 'Marketing 2024'], ['>2020', 'Jan 2021 – Dec 2023'], ['>3', '5 Jun 2021 – 7 Jul 2022']] as const) expect([f, hit(f, shown)]).toEqual([f, null]);
  });

  it('a comparison still being typed filters nothing; one that can never match is invalid', () => {
    for (const f of ['', '  ', '!', '>', '>=', '=', '!=', '..']) expect(parseFilter(f)).toBeNull();
    for (const f of ['>abc', '10..abc', '5..2026-01-01', '..abc', '>100 <200', '>100 and <200', '>5 dozen', '500..1M', '1M..2', '1 yr..2']) expect(parseFilter(f)).toBe('invalid');
  });
});

interface Row { id: string; name: string; rent: number | null; status: string }
const make = (n: number): Row[] => Array.from({ length: n }, (_, i) => ({ id: `r${i}`, name: `Tenant ${i}`, rent: i === 3 ? null : i * 1000, status: i % 2 ? 'Late' : 'Current' }));
const cols: Column<Row>[] = [
  { key: 'name', header: 'Name', render: (r) => r.name, sortValue: (r) => r.name },
  { key: 'rent', header: 'Rent', align: 'right', render: (r) => (r.rent === null ? '—' : `$${r.rent.toLocaleString('en-US')}`), sortValue: (r) => r.rent },
  { key: 'status', header: 'Status', render: (r) => <span>{r.status}</span> },
  { key: 'x', header: 'Actions', render: () => <button type="button">Edit</button> },
];
const names = () => [...document.querySelectorAll<HTMLTableRowElement>('tbody tr')].filter((r) => !r.hidden && !r.ariaHidden).map((r) => r.cells[0]!.textContent);
const open = () => fireEvent.click(screen.getByRole('button', { name: 'Filter columns' }));
const type = (label: string, value: string) => fireEvent.change(screen.getByRole('textbox', { name: `Filter ${label}` }), { target: { value } });

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('filters on a table', () => {
  it('short tables have no filter button', () => {
    render(<DataTable columns={cols} rows={make(7)} getRowId={(r) => r.id} />);
    expect(screen.queryByRole('button', { name: 'Filter columns' })).toBeNull();
  });

  it('filters combine, say how many rows show, and clear', () => {
    render(<DataTable columns={cols} rows={make(10)} getRowId={(r) => r.id} />);
    open();
    expect(screen.queryByRole('textbox', { name: 'Filter Actions' })).toBeNull();
    type('Status', 'late');
    expect(names()).toEqual(['Tenant 1', 'Tenant 3', 'Tenant 5', 'Tenant 7', 'Tenant 9']);
    type('Rent', '>=5000');
    expect(names()).toEqual(['Tenant 5', 'Tenant 7', 'Tenant 9']);
    expect(screen.getByRole('status').textContent).toContain('Showing 3 of 10');
    type('Name', 'nobody');
    expect(screen.getByText(/^No rows match these filters/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters and close' }));
    expect(names()).toHaveLength(10);
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('keeps filtering after a sort and when the rows change underneath', () => {
    const { rerender } = render(<DataTable columns={cols} rows={make(10)} getRowId={(r) => r.id} />);
    open();
    type('Rent', '>6000');
    fireEvent.click(screen.getByRole('columnheader', { name: 'Rent' }));
    expect(names()).toEqual(['Tenant 9', 'Tenant 8', 'Tenant 7']);
    rerender(<DataTable columns={cols} rows={make(12).filter((r) => r.id !== 'r8')} getRowId={(r) => r.id} />);
    expect(names()).toEqual(['Tenant 11', 'Tenant 10', 'Tenant 9', 'Tenant 7']);
    // Another table drawn in the same place: a filter on a column it lacks does nothing.
    rerender(<DataTable columns={[cols[0]!, cols[2]!]} rows={make(10)} getRowId={(r) => r.id} />);
    expect(names()).toHaveLength(10);
  });

  it('says how many rows a comparison could not read, and judges rows that share an id apart', () => {
    const rows = make(10).map((r) => (r.id === 'r9' ? { ...r, id: 'r1' } : r));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    render(<DataTable columns={cols} rows={rows} getRowId={(r) => r.id} />);
    open();
    type('Rent', '>=8000');
    expect(names()).toEqual(['Tenant 8', 'Tenant 9']);
    expect(screen.getByRole('status').textContent).toBe('Showing 2 of 10. 1 hidden because the cell has nothing to compare. ');
  });

  it('hands the rows left to a page with its own export', () => {
    const shown: { current: Row[] | null } = { current: null };
    render(<DataTable columns={cols} rows={make(10)} getRowId={(r) => r.id} shownRows={shown} />);
    expect(shown.current).toHaveLength(10);
    open();
    type('Name', '7');
    expect(shown.current?.map((r) => r.name)).toEqual(['Tenant 7']);
  });

  it('finds rows a long table had not drawn', () => {
    render(<DataTable columns={cols} rows={make(300)} getRowId={(r) => r.id} maxHeight={300} />);
    expect(names().length).toBeLessThan(300);
    open();
    type('Name', 'Tenant 29');
    expect(names()).toEqual(['Tenant 29', ...Array.from({ length: 10 }, (_, i) => `Tenant ${290 + i}`)]);
    type('Name', '');
    expect(names().length).toBeLessThan(300);
  });

  it('an unreadable comparison is marked and not applied; Escape empties the box', () => {
    render(<DataTable columns={cols} rows={make(10)} getRowId={(r) => r.id} />);
    open();
    type('Rent', '>abc');
    const box = screen.getByRole('textbox', { name: 'Filter Rent' });
    expect(box.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByRole('status').textContent).toBe('Not applied, no figure or date in it: Rent. ');
    expect(names()).toHaveLength(10);
    fireEvent.keyDown(box, { key: 'Escape' });
    expect((box as HTMLInputElement).value).toBe('');
  });

  it('the Excel button saves only the rows left, with their own exact figures, and names the filters', async () => {
    let saved: Blob | undefined;
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: (b: Blob) => { saved = b; return 'blob:x'; }, revokeObjectURL: () => undefined }));
    const rounded: Column<Row>[] = [cols[0]!, { ...cols[1]!, render: (r) => `$${((r.rent ?? 0) / 1000).toFixed(0)}k`, sortValue: (r) => (r.rent ?? 0) + 7 }];
    render(<DataTable columns={rounded} rows={make(10)} getRowId={(r) => r.id} />);
    open();
    type('Name', '8');
    fireEvent.click(screen.getByRole('button', { name: 'Export table to Excel' }));
    const file = await new Promise<string>((done) => {
      const reader = new FileReader();
      reader.onload = () => done(String(reader.result));
      reader.readAsText(saved!);
    });
    expect(file).toContain('Tenant 8');
    expect(file).toContain('<v>8007</v>');
    expect(file).not.toContain('Tenant 7');
    expect(file).toContain('Name: 8');
  });
});
