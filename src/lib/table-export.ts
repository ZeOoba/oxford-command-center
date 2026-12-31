import { buildXlsx, type XlsxCell, type XlsxSheet } from './xlsx';

/**
 * Turns a table on screen into an Excel sheet. The shown text decides what a cell is; a column's sort
 * value only adds the digits rounding hid, and only when it agrees with what is shown. Sort values also
 * hold rank orders and stand-ins for "missing" (-1, 99999), and those must never reach a spreadsheet.
 */

// ---------- one cell ----------

const UNITS = 'SF|sf|x|×|yrs?|years?|mos?|months?|days?|d|bps?|pts?|/\\s?SF|/\\s?sf|/\\s?yr|/\\s?mo|/\\s?SF/yr';
const NUMBER = new RegExp(`^(▲|▼)?\\s*(\\()?\\s*([+\\-−])?\\s*(\\$)?\\s*([+\\-−])?(\\d{1,3}(?:,\\d{3})+|\\d+)?(\\.\\d+)?\\s*([kKMB])?\\s*(%)?\\s*(\\))?(\\s*(?:${UNITS}))?$`);
const SCALE: Record<string, [factor: number, commas: string]> = { k: [1e3, ','], K: [1e3, ','], M: [1e6, ',,'], B: [1e9, ',,,'] };
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** The number a cell shows, with an Excel format that shows it the same way; null when it is not one. */
function readNumber(text: string, raw: unknown): XlsxCell {
  const m = NUMBER.exec(text);
  if (!m) return null;
  const [, arrow, open, sign1, dollar, sign2, whole, frac, suffix, pct, close, unit] = m;
  if (whole === undefined && frac === undefined) return null;
  if (Boolean(open) !== Boolean(close) || (sign1 && sign2) || (pct && suffix)) return null;
  // An account number, ZIP or suite ("0042"), or more digits than a spreadsheet number holds.
  if (whole && whole.length > 1 && whole.startsWith('0')) return null;
  if ((whole ?? '').replace(/,/g, '').length + (frac ?? '').length > 15) return null;
  // "105B" is a suite, not 105 billion: a scale letter counts only on dollars or a decimal ("1.2M").
  if (suffix && !dollar && !frac) return null;
  const sign = sign1 ?? sign2;
  // A bare arrow carries the direction of a change (ChangeChip). On anything but a percent it is ambiguous.
  if (arrow && !sign && !open && !pct) return null;
  const negative = Boolean(open) || sign === '-' || sign === '−' || (arrow === '▼' && !sign);
  const decimals = (frac ?? '.').length - 1;
  const magnitude = Number(`${(whole ?? '0').replace(/,/g, '')}${frac ?? ''}`);
  const [factor, commas] = suffix ? SCALE[suffix]! : [1, ''];
  const shown = ((negative ? -1 : 1) * magnitude * factor) / (pct ? 100 : 1);
  const step = (10 ** -decimals * factor) / (pct ? 100 : 1);
  const agrees = (v: number) => Math.abs(v - shown) <= step * 0.5000001;

  let value = shown;
  let exact = false;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    // A percent may be stored as a fraction (0.05) or as points (5).
    const found = (pct ? [raw, raw / 100] : [raw]).find(agrees);
    if (found !== undefined) {
      value = found;
      exact = true;
    }
  }
  const digits = decimals > 0 ? `.${'0'.repeat(decimals)}` : '';
  const grouped = whole === undefined || whole.includes(',') || Boolean(dollar) || Boolean(suffix) || Boolean(unit);
  const quoted = (s: string) => `"${s}"`;
  // "$1.2M" with no exact figure behind it keeps reading "$1.2M" in Excel, so its rounding stays visible.
  const scaled = suffix && !exact ? `#,##0${digits}${commas}${quoted(suffix)}` : `${grouped ? '#,##0' : '0'}${suffix ? '' : digits}`;
  const body = `${dollar ? quoted('$') : ''}${scaled}${pct ? '%' : ''}${unit ? quoted(unit) : ''}`;
  // 15 significant digits is all Excel keeps; this drops binary noise such as 1900738.8999999997.
  return { t: 'n', v: value === 0 ? 0 : Number(value.toPrecision(15)), fmt: `${body};-${body}` };
}

function isoDay(y: number, mo: number, d: number): string | null {
  const t = new Date(Date.UTC(y, mo - 1, d));
  return y >= 1901 && t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d ? t.toISOString().slice(0, 10) : null;
}

/** A full date the cell shows. A month alone stays text: a day would be invented. */
function readDate(text: string): string | null {
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (m) return isoDay(+m[1]!, +m[2]!, +m[3]!);
  m = /^([A-Za-z]{3,9})\.? (\d{1,2}), (\d{4})$/.exec(text);
  if (m) return isoDay(+m[3]!, MONTHS.indexOf(m[1]!.slice(0, 3).toLowerCase()) + 1, +m[2]!);
  m = /^(\d{1,2}) ([A-Za-z]{3,9})\.? (\d{4})$/.exec(text);
  if (m) return isoDay(+m[3]!, MONTHS.indexOf(m[2]!.slice(0, 3).toLowerCase()) + 1, +m[1]!);
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
  return m ? isoDay(+m[3]!, +m[1]!, +m[2]!) : null;
}

/** Columns of names that happen to be digits: "12d" or "3x" here is a suite, never 12 or 3. */
const IDENTIFIER = /^(unit|suite|gl|gl code|zip|parcel|.*\bids?)$/i;

/** What a cell exports as, from its text on screen and (when there is one) its sort value. */
export function toCell(shown: string, raw?: unknown, identifier = false): XlsxCell {
  const text = shown.replace(/\s+/g, ' ').trim();
  if (text === '' || /^[—–-]$/.test(text)) return null;
  if (identifier) return { t: 's', v: text };
  const day = readDate(text);
  if (day) return { t: 'd', v: day };
  return readNumber(text, raw) ?? { t: 's', v: text };
}

// ---------- the table ----------

const ICONS: [selector: string, label: string][] = [
  ['svg.lucide-trending-up', 'Up'],
  ['svg.lucide-trending-down', 'Down'],
  ['svg.lucide-minus', 'Flat'],
  ['svg.lucide-check', 'Yes'],
];

/** Visible text, with a space at every element boundary so "Acme" + a "Watch" badge never reads "AcmeWatch". */
function visibleText(node: Node, skip: string): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
  if (!(node instanceof Element) || node.matches(`svg, table, script, style, [hidden], [aria-hidden='true'], .sr-only, ${skip}`)) return ' ';
  if (node instanceof HTMLSelectElement) return node.selectedOptions[0]?.textContent ?? '';
  if (node instanceof HTMLInputElement) return node.type === 'checkbox' ? (node.checked ? 'Yes' : 'No') : node.value;
  if (node instanceof HTMLTextAreaElement) return node.value;
  if (node.tagName === 'BR') return ' ';
  return [...node.childNodes].map((c) => (c instanceof Element ? ` ${visibleText(c, skip)} ` : visibleText(c, skip))).join('');
}
const tidy = (s: string) => s.replace(/\s+/g, ' ').trim();

/** The lock beside a deal is the only sign on screen that it is confidential, so it travels with the name. */
const LOCK = 'svg.lucide-lock';
const CONFIDENTIAL = '(Confidential)';

function cellText(td: Element): string {
  const text = plainText(td);
  return text !== '' && td.querySelector(LOCK) ? `${text} ${CONFIDENTIAL}` : text;
}

function plainText(td: Element): string {
  // A button beside a value ("Acme [Edit]") is a control; a button on its own may be the value, unless it
  // carries a label of its own ("File appeal for ..."), which names an action.
  const own = tidy(visibleText(td, 'button'));
  if (own) return own;
  const withButtons = tidy(visibleText(td, 'button[aria-label]'));
  if (withButtons) return withButtons;
  const icon = ICONS.find(([sel]) => td.querySelector(sel));
  return icon?.[1] ?? tidy(td.querySelector('[aria-label]:not(input, select, textarea, button)')?.getAttribute('aria-label') ?? '');
}

/**
 * A figure followed by a note in its own element: "$275,023" + "▲ 12.6%", "51%" + a status word. Split so
 * the figure can be summed. One run of text never splits, so "3034 Westerville Rd" stays whole.
 */
function figureAndNote(td: Element): [figure: string, note: string] | null {
  const runs: { from: Element; text: string }[] = [];
  const walk = (el: Element) => {
    if (el.matches("svg, table, button, input, select, textarea, [hidden], [aria-hidden='true']")) return;
    for (const c of el.childNodes) {
      if (c instanceof Element) walk(c);
      else if (c.nodeType === Node.TEXT_NODE && c.textContent) {
        const last = runs[runs.length - 1];
        if (last?.from === el) last.text += c.textContent;
        else runs.push({ from: el, text: c.textContent });
      }
    }
  };
  walk(td);
  const [first, ...rest] = runs.filter((x) => tidy(x.text) !== '');
  const note = tidy(rest.map((x) => x.text).join(' '));
  // "12" + "/ 20" or "– 15" is one value drawn in two parts.
  if (!first || note === '' || /^[/–—-]\s*\d/.test(note) || toCell(first.text)?.t !== 'n' || toCell(cellText(td))?.t === 'd') return null;
  // "1,234" + "SF" already reads as a number with its unit.
  return toCell(tidy(`${first.text} ${note}`))?.t === 'n' ? null : [tidy(first.text), note];
}

/** What a cell shows, and the figure in it on its own when a note sits beside it. */
export function readCell(td: Element): { text: string; figure: string } {
  const text = cellText(td);
  return { text, figure: figureAndNote(td)?.[0] ?? text };
}

type Grid = (HTMLTableCellElement | null)[][];
/** Rows laid out on a grid, so a cell that spans columns does not shift the ones after it. */
function grid(rows: HTMLTableRowElement[], repeatAcross: boolean): Grid {
  const out: Grid = rows.map(() => []);
  rows.forEach((tr, r) => {
    let c = 0;
    for (const td of tr.cells) {
      while (out[r]![c] !== undefined) c++;
      for (let i = 0; i < td.rowSpan; i++) {
        for (let j = 0; j < td.colSpan; j++) if (out[r + i]) out[r + i]![c + j] = j === 0 || repeatAcross ? td : null;
      }
      c += td.colSpan;
    }
  });
  return out;
}

export interface TableData {
  header: string[];
  rows: XlsxCell[][];
  footerRows: number;
  /** Full-width heading rows ("0-12 months"): sorting or filtering would tear them from their groups. */
  sectionRows: number;
}

/** `rawAt` gives the sort value behind a body cell, for tables that have one. */
export function readTable(table: HTMLTableElement, rawAt?: (row: number, col: number) => unknown): TableData {
  const shown = (tr: HTMLTableRowElement) => !tr.hidden && tr.getAttribute('aria-hidden') !== 'true' && !tr.hasAttribute('data-filter-row');
  const head = grid([...(table.tHead?.rows ?? [])].filter(shown), true);
  const all = [...table.tBodies].flatMap((b) => [...b.rows]).filter(shown);
  const width = Math.max(0, ...head.map((r) => r.length), ...all.map((tr) => [...tr.cells].reduce((n, td) => n + td.colSpan, 0)));
  // An opened detail panel or an inline form is a row in the markup, not in the data.
  const isPanel = (tr: HTMLTableRowElement) => tr.cells.length === 1 && width > 1 && tr.cells[0]!.querySelector('table, input, select, textarea') !== null;
  const body = all.filter((tr) => !isPanel(tr));
  const foot = [...(table.tFoot?.rows ?? [])].filter(shown);

  const labels = Array.from({ length: width }, (_, c) => {
    const parts = head.map((r) => (r[c] ? cellText(r[c]).replace(/\s*[↑↓]$/, '') : ''));
    return parts.filter((p, i) => p !== '' && p !== parts[i - 1]).join(' / ');
  });
  const bodyGrid = grid(body, false);
  // Columns of controls ("Edit", "Resolve") hold nothing to export.
  const keep = labels.flatMap((label, c) => {
    if (/^actions?$/i.test(label)) return [];
    if (label !== '') return [c];
    const cells = bodyGrid.map((r) => r[c]).filter((td) => td != null);
    return cells.some((td) => tidy(visibleText(td, 'button, a')) !== '') ? [c] : [];
  });
  // A column splits only when figures are the rule in it, not for one odd cell.
  const split = new Set(
    keep.filter((c) => {
      if (IDENTIFIER.test(labels[c]!)) return false;
      const cells = bodyGrid.map((r) => r[c]).filter((td) => td != null && !/^(n\/[ma])?$/i.test(cellText(td))) as HTMLTableCellElement[];
      return cells.some((td) => figureAndNote(td)) && cells.filter((td) => figureAndNote(td) || toCell(cellText(td))?.t !== 's').length * 2 >= cells.length;
    }),
  );
  const rowOf = (cells: Grid[number], raw?: (col: number) => unknown) =>
    keep.flatMap((c): XlsxCell[] => {
      const td = cells[c];
      const parts = td && split.has(c) ? figureAndNote(td) : null;
      const figure = td ? toCell(parts?.[0] ?? cellText(td), raw?.(c), IDENTIFIER.test(labels[c]!)) : null;
      return split.has(c) ? [figure, parts ? { t: 's', v: parts[1] } : null] : [figure];
    });
  return {
    header: keep.flatMap((c) => {
      const label = labels[c] || (c === 0 ? 'Item' : 'Note');
      return split.has(c) ? [label, `${label} (note)`] : [label];
    }),
    rows: [...bodyGrid.map((r, i) => rowOf(r, rawAt && ((c) => rawAt(all.indexOf(body[i]!), c)))), ...grid(foot, false).map((r) => rowOf(r))],
    footerRows: foot.length,
    sectionRows: width > 1 ? body.filter((tr) => tr.cells.length === 1 && tr.cells[0]!.colSpan >= width).length : 0,
  };
}

/** The table's own caption or label, else the nearest heading above it. */
export function tableName(table: HTMLTableElement): string {
  const own = table.getAttribute('aria-label') ?? '';
  if (own) return tidy(own);
  for (let el = table.parentElement; el; el = el.parentElement) {
    const above = [...el.querySelectorAll('h1, h2, h3, h4')].filter((h) => h.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING);
    const name = above.length ? cellText(above[above.length - 1]!) : '';
    if (name) return name;
  }
  return 'Table';
}

const localDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export function exportFilename(name: string, now: Date): string {
  // Kept out of the length limit, so a long deal name can never push the marking off the file.
  const marked = name.includes(CONFIDENTIAL);
  const slug = name.replace(CONFIDENTIAL, '').normalize('NFKD').replace(/[^A-Za-z0-9]+/g, ' ').trim().split(' ').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('').slice(0, 60);
  return `ORA_${slug || 'Table'}${marked ? '_CONFIDENTIAL' : ''}_${localDay(now)}.xlsx`;
}

export function tableWorkbook(name: string, data: TableData, page: string, now: Date, filters = ''): Uint8Array<ArrayBuffer> {
  const s = (v: string): XlsxCell => ({ t: 's', v });
  const about: XlsxSheet = {
    name: 'About',
    header: ['Field', 'Value'],
    rows: [
      [s('Table'), s(name)],
      [s('Page'), s(page)],
      [s('Exported'), s(`${localDay(now)} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`)],
      [s('Rows (with any totals)'), { t: 'n', v: data.rows.length - data.footerRows - data.sectionRows, fmt: '0' }],
      [s('Coverage'), s('The rows on screen when exported, with any filters applied and in the same order.')],
      ...(filters ? [[s('Column filters'), s(filters)]] : []),
      [s('Figures'), s('Unrounded where the table holds the exact figure; otherwise as shown on screen.')],
      [s('Blank cells'), s('No value, or something drawn that has no text (a small bar or icon).')],
    ],
  };
  return buildXlsx([{ name, header: data.header, rows: data.rows, footerRows: data.footerRows, noFilter: data.sectionRows > 0 }, about]);
}

export function downloadTable(table: HTMLTableElement, rawAt?: (row: number, col: number) => unknown, filters = ''): void {
  const now = new Date();
  const name = tableName(table);
  const bytes = tableWorkbook(name, readTable(table, rawAt), window.location.pathname + window.location.search, now, filters);
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = exportFilename(name, now);
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Safari starts the download after this handler returns.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
