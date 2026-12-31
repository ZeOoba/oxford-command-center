import { useDeferredValue, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ChevronUp, ChevronDown, ListFilter } from 'lucide-react';
import { cn } from '@/lib/cn';
import { downloadTable, readCell } from '@/lib/table-export';
import { matches, parseFilter, type ColumnFilter } from '@/lib/table-filter';
import { Button } from './Button';
import { TableExport } from './TableExport';

export interface Column<T> {
  key: string;
  header: string;
  align?: 'left' | 'right';
  width?: string;
  render: (row: T) => ReactNode;
  sortValue?: (row: T) => number | string | null;
}

interface Props<T> {
  columns: Column<T>[];
  rows: T[];
  getRowId: (row: T) => string;
  onRowClick?: (row: T) => void;
  initialSort?: { key: string; dir: 'asc' | 'desc' };
  maxHeight?: number;
  /** Min table width (px) so dense tables scroll horizontally instead of crushing on small screens. */
  minWidth?: number;
  /** Excel button above the table (default on; hidden when there are no rows). */
  exportable?: boolean;
  /** Names the table for screen readers and its Excel file; otherwise the heading above it does. */
  label?: string;
  /** Filled with the rows the column filters leave, for a page with an export or total of its own. */
  shownRows?: { current: T[] | null };
}

const VIRTUALIZE_THRESHOLD = 80;
/** Shorter tables are read at a glance; a filter button would only be clutter. */
const FILTER_THRESHOLD = 8;
const NONE = { hidden: new Set<number>() as ReadonlySet<number>, unread: 0 };

export function DataTable<T>({ columns, rows, getRowId, onRowClick, initialSort, maxHeight, minWidth = 640, exportable = true, label, shownRows }: Props<T>) {
  const [sort, setSort] = useState<{ key: string; dir: 'asc' | 'desc' } | null>(initialSort ?? null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const sorted = useMemo(() => {
    if (!sort) return rows;
    const col = columns.find((c) => c.key === sort.key);
    if (!col?.sortValue) return rows;
    const dir = sort.dir === 'asc' ? 1 : -1;
    const get = col.sortValue;
    return [...rows].sort((a, b) => {
      const av = get(a);
      const bv = get(b);
      if (av === null || av === undefined) return 1;
      if (bv === null || bv === undefined) return -1;
      if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
      return String(av).localeCompare(String(bv)) * dir;
    });
  }, [rows, sort, columns]);

  const toggle = (key: string) => {
    const col = columns.find((c) => c.key === key);
    if (!col?.sortValue) return;
    setSort((s) => (s && s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'desc' }));
  };

  const [filtersOpen, setFiltersOpen] = useState(false);
  const [typed, setTyped] = useState<Record<string, string>>({});
  // Deferred, so typing stays quick over a long table.
  const settled = useDeferredValue(typed);
  const active = useMemo(
    () =>
      columns.flatMap((c, i): { index: number; filter: ColumnFilter; label: string }[] => {
        const text = settled[c.key] ?? '';
        const filter = parseFilter(text);
        return filter && filter !== 'invalid' ? [{ index: i, filter, label: `${c.header}: ${text.trim()}` }] : [];
      }),
    [columns, settled],
  );
  // Kept by position, so two rows that share an id are judged apart.
  const [filtered, setFiltered] = useState(NONE);
  const filterable = (c: Column<T>) => c.header !== '' && !/^actions?$/i.test(c.header);
  const unreadable = columns.filter((c) => parseFilter(typed[c.key] ?? '') === 'invalid');
  const closeFilters = () => {
    setTyped({});
    setFiltersOpen(false);
  };

  const [renderAll, setRenderAll] = useState(false);
  // Filters read the cells themselves, so every row has to be in the page while one is on.
  const virtualize = !renderAll && active.length === 0 && maxHeight != null && sorted.length > VIRTUALIZE_THRESHOLD;
  const virtualizer = useVirtualizer({
    count: sorted.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 44,
    overscan: 14,
  });
  const vItems = virtualizer.getVirtualItems();
  const padTop = virtualize && vItems.length ? vItems[0]!.start : 0;
  const padBottom = virtualize && vItems.length ? virtualizer.getTotalSize() - vItems[vItems.length - 1]!.end : 0;

  // Runs after every render: what a cell shows can change without the rows changing. It sets state only when
  // the outcome differs, and before the browser paints, so no unfiltered row flashes up.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- every render on purpose; the comparison below stops the chain
  useLayoutEffect(() => {
    let next = NONE;
    const body = scrollRef.current?.querySelector('tbody');
    if (active.length > 0 && body) {
      const hidden = new Set<number>();
      let unread = 0;
      sorted.forEach((row, r) => {
        const results = active.map(({ index, filter }) => {
          const td = body.rows[r]?.cells[index];
          return td ? matches(filter, { ...readCell(td), raw: columns[index]?.sortValue?.(row) }) : false;
        });
        if (results.some((x) => x !== true)) hidden.add(r);
        if (results.includes(null) && !results.includes(false)) unread++;
      });
      next = { hidden, unread };
    }
    if (next.unread !== filtered.unread || next.hidden.size !== filtered.hidden.size || [...next.hidden].some((r) => !filtered.hidden.has(r))) setFiltered(next);
    if (shownRows) shownRows.current = next.hidden.size === 0 ? sorted : sorted.filter((_, r) => !next.hidden.has(r));
  });
  const visible = filtered.hidden.size === 0 ? sorted : sorted.filter((_, r) => !filtered.hidden.has(r));

  const ariaSort = (key: string): 'ascending' | 'descending' | 'none' =>
    sort?.key === key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none';

  const exportRows = () => {
    // A long table keeps only the rows in view in the page: draw them all for the moment of the export.
    flushSync(() => setRenderAll(true));
    try {
      const table = scrollRef.current?.querySelector('table');
      if (table) downloadTable(table, (r, c) => (visible[r] === undefined ? undefined : columns[c]?.sortValue?.(visible[r])), active.map((a) => a.label).join('; '));
    } finally {
      setRenderAll(false);
    }
  };

  const renderRow = (row: T, vIndex?: number, at?: number) => (
    <tr
      key={getRowId(row)}
      data-index={vIndex}
      hidden={(at !== undefined && filtered.hidden.has(at)) || undefined}
      ref={vIndex !== undefined ? virtualizer.measureElement : undefined}
      onClick={() => onRowClick?.(row)}
      // Review round 3: clickable rows were mouse-only. Focusable + Enter/Space, but only when the key
      // lands on the row itself, so a button or select inside a cell keeps its own keys.
      tabIndex={onRowClick ? 0 : undefined}
      onKeyDown={
        onRowClick
          ? (e) => {
              if (e.target !== e.currentTarget) return;
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onRowClick(row);
              }
            }
          : undefined
      }
      className={cn('transition-colors', onRowClick && 'cursor-pointer focus-visible:outline focus-visible:outline-2')}
      style={{ borderBottom: '1px solid var(--border-subtle)' }}
    >
      {columns.map((c) => (
        <td key={c.key} className={cn('px-3 py-2 align-middle whitespace-nowrap', c.align === 'right' ? 'num text-right' : 'text-left')} style={{ color: 'var(--text-primary)' }}>
          {c.render(row)}
        </td>
      ))}
    </tr>
  );

  return (
    <div className="relative">
      {exportable && (rows.length > 0 || filtersOpen) && (
        <TableExport onExport={exportRows}>
          {filtersOpen && (
            <span className="mr-auto text-2xs" style={{ color: 'var(--text-tertiary)' }}>
              <span role="status">{active.length > 0 && `Showing ${visible.length} of ${rows.length}. ${filtered.unread > 0 ? `${filtered.unread} hidden because the cell has nothing to compare. ` : ''}`}{unreadable.length > 0 && `Not applied, no figure or date in it: ${unreadable.map((c) => c.header).join(', ')}. `}</span>
              Type part of a word, =Paid (exact), !=Paid (not), &gt;100, 10..20 or &gt;2026-06
            </span>
          )}
          {(filtersOpen || rows.length >= FILTER_THRESHOLD) && (
            <Button size="sm" variant="ghost" onPress={filtersOpen ? closeFilters : () => setFiltersOpen(true)} aria-label={filtersOpen ? 'Clear filters and close' : 'Filter columns'}>
              <ListFilter size={12} /> {filtersOpen ? 'Clear filters' : 'Filter'}
            </Button>
          )}
        </TableExport>
      )}
      <div ref={scrollRef} className="overflow-auto" style={{ maxHeight }}>
        <table aria-label={label} className="ora-table w-full border-collapse" style={{ minWidth }}>
          <thead className="sticky top-0 z-10" style={{ background: 'var(--surface-raised)' }}>
            <tr>
              {columns.map((c) => (
                <th
                  key={c.key}
                  aria-sort={c.sortValue ? ariaSort(c.key) : undefined}
                  tabIndex={c.sortValue ? 0 : undefined}
                  onClick={() => toggle(c.key)}
                  onKeyDown={(e) => {
                    if (c.sortValue && (e.key === 'Enter' || e.key === ' ')) {
                      e.preventDefault();
                      toggle(c.key);
                    }
                  }}
                  className={cn(
                    'num px-3 py-2.5 text-2xs font-semibold uppercase whitespace-nowrap select-none',
                    c.sortValue && 'cursor-pointer',
                    c.align === 'right' ? 'text-right' : 'text-left',
                  )}
                  style={{ letterSpacing: '0.08em', color: 'var(--text-tertiary)', borderBottom: '1px solid var(--border-strong)', width: c.width }}
                >
                  <span className={cn('inline-flex items-center gap-1', c.align === 'right' && 'flex-row-reverse')}>
                    {c.header}
                    {sort?.key === c.key && (sort.dir === 'asc' ? <ChevronUp size={11} /> : <ChevronDown size={11} />)}
                  </span>
                </th>
              ))}
            </tr>
            {filtersOpen && (
              <tr data-filter-row>
                {columns.map((c) => {
                  const invalid = unreadable.includes(c);
                  return (
                    <td key={c.key} className="px-2 py-2" style={{ borderBottom: '1px solid var(--border-strong)' }}>
                      {filterable(c) && (
                        <input
                          type="text"
                          aria-label={`Filter ${c.header}`}
                          aria-invalid={invalid || undefined}
                          value={typed[c.key] ?? ''}
                          onChange={(e) => setTyped((t) => ({ ...t, [c.key]: e.target.value }))}
                          onKeyDown={(e) => {
                            // Escape empties the box; an empty box lets it through to close a drawer.
                            if (e.key !== 'Escape' || !typed[c.key]) return;
                            e.stopPropagation();
                            setTyped((t) => ({ ...t, [c.key]: '' }));
                          }}
                          className={cn('num h-6 w-full rounded-[var(--radius-sm)] px-1.5 text-2xs font-normal', c.align === 'right' && 'text-right')}
                          style={{ minWidth: 56, background: 'var(--surface-overlay)', color: 'var(--text-primary)', border: `1px solid ${invalid ? 'var(--color-neg)' : 'var(--border-subtle)'}` }}
                        />
                      )}
                    </td>
                  );
                })}
              </tr>
            )}
          </thead>
          <tbody>
            {virtualize ? (
              <>
                {padTop > 0 && (
                  <tr aria-hidden>
                    <td colSpan={columns.length} style={{ height: padTop, padding: 0, border: 'none' }} />
                  </tr>
                )}
                {vItems.map((vi) => renderRow(sorted[vi.index]!, vi.index))}
                {padBottom > 0 && (
                  <tr aria-hidden>
                    <td colSpan={columns.length} style={{ height: padBottom, padding: 0, border: 'none' }} />
                  </tr>
                )}
              </>
            ) : (
              sorted.map((row, r) => renderRow(row, undefined, r))
            )}
          </tbody>
        </table>
        {visible.length === 0 && (
          <div className="px-4 py-10 text-center text-sm" style={{ color: 'var(--text-tertiary)' }}>
            {sorted.length === 0 ? 'No records.' : 'No rows match these filters. A range is typed 10..20.'}
          </div>
        )}
      </div>
      <div
        aria-hidden
        className="pointer-events-none absolute inset-y-0 right-0 w-6 lg:hidden"
        style={{ background: 'linear-gradient(to right, transparent, var(--surface-raised))' }}
      />
    </div>
  );
}
