import { toCell } from './table-export';

/**
 * What a person types over a table column, matched against what the cell shows. Plain text finds cells that
 * contain it, "=" the whole cell; ">", "<", ">=", "<=" and "a..b" compare figures or dates; a leading "!"
 * turns any of them around. A comparison never guesses: a cell it cannot read is reported as unreadable, so
 * the table can say how many rows it left out for that reason.
 */

// ---------- reading a figure or a date ----------

type Family = 'usd' | 'pct' | 'time' | 'area' | 'x' | 'mill' | '';
/**
 * `v` is the exact figure and `shown` the rounded one on screen, both in the unit on screen. `scale` is the
 * K, M or B that was typed after it.
 */
interface Figure { kind: 'number'; v: number; shown: number; family: Family; unit: string; whole: boolean; scale?: string }
/** As much of a date as is known: "2026", "2026-06" or "2026-06-01". */
interface Day { kind: 'date'; v: string; whole: boolean }
/** `whole`: the text holds nothing but the figure and its unit, or the date and its time. */
type Value = Figure | Day;

const TIME: Record<string, number> = { d: 1, day: 1, wk: 7, week: 7, mo: 30.4375, month: 30.4375, qtr: 91.3125, quarter: 91.3125, y: 365.25, yr: 365.25, year: 365.25 };
const AREA: Record<string, number> = { sf: 1, ksf: 1e3, msf: 1e6 };
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const UNIT = /^(?:d|days?|wks?|weeks?|mos?|months?|qtrs?|quarters?|y|yrs?|years?|bps?|pp|pts?|x|×|mills?|[km]sf|(?:\/\s?)?(?:sf|yr|mo)(?:\/(?:yr|mo))?)?$/i;
const tidy = (s: string) => s.replace(/\s+/g, ' ').trim();
const plainDashes = (s: string) => s.replace(/[‐‑‒–—−]/g, '-');

const DAY = /^(\d{4}-\d{2}(?:-\d{2})?|\d{1,2}\/\d{1,2}\/\d{4}|\d{1,2} [A-Za-z]{3,9}\.? \d{4}|[A-Za-z]{3,9}\.? \d{1,2}, \d{4}|[A-Za-z]{3,9}\.? \d{4})(?![\d/-])(.*)$/;
const CLOCK = /^(?:,|T|at)?\s*\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?\s*(?:[AP]M|Z)?$/i;

/** The date a cell or a filter opens with: "Dec 30, 2026, 3:10 PM" is its day, "Jun 2023" its month. */
function readDay(text: string): Day | null {
  const m = DAY.exec(text);
  if (!m) return null;
  const head = m[1]!;
  const rest = m[2]!.trim();
  // "Jan 2021 – Dec 2023" is two dates.
  if (/^(?:[–—-]|to\b)/i.test(rest)) return null;
  const whole = rest === '' || CLOCK.test(rest);
  const word = /[A-Za-z]+/.exec(head)?.[0].toLowerCase();
  const month = word === undefined ? 0 : MONTHS.findIndex((x) => x === word || x.slice(0, 3) === word || (word === 'sept' && x === 'september')) + 1;
  // "Marketing 2024" names no month.
  if (word !== undefined && month === 0) return null;
  const day = toCell(head);
  if (day?.t === 'd') return { kind: 'date', v: day.v, whole };
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(head)) return { kind: 'date', v: head, whole };
  return /^[A-Za-z]+\.? \d{4}$/.test(head) ? { kind: 'date', v: `${head.slice(-4)}-${String(month).padStart(2, '0')}`, whole } : null;
}

const LEADING = /^(?:v\s?)?((?:[▲▼]\s*)?\(?\s*[+−-]?\s*\$?\s*[+−-]?(?:\d[\d,]*)?(?:\.\d+)?\s*(?:[kKMB](?![A-Za-z]))?\s*%?\s*\)?)\s*(.*)$/;
/** A second figure after the first: "12 / 20", "$5.25–$7.50", "10 to 20". Not "3.1 /10k", which is a rate. */
const SECOND = /^(?:\d|[/:]\s*\d(?!\d*k\b)|(?:[–—-]|to\b)\s*[$+−-]?\s*[\d.])/i;

/** The figure a cell or a filter opens with, and its unit. */
function readFigure(text: string, raw?: unknown): Figure | null {
  if (DAY.test(text)) return null;
  // "< 1 snapshot": too small to show. Only the value behind it says how small.
  const under = /^<\s*([\d.]+)/.exec(text);
  if (under) {
    return typeof raw === 'number' && raw >= 0 && raw < Number(under[1]) ? { kind: 'number', v: raw, shown: raw, family: '', unit: '', whole: false } : null;
  }
  const m = LEADING.exec(text);
  if (!m || !/\d/.test(m[1]!) || SECOND.test(m[2]!)) return null;
  const head = m[1]!.trim();
  const rest = m[2]!;
  const exact = toCell(head, raw);
  const rounded = toCell(head);
  if (exact?.t !== 'n' || rounded?.t !== 'n') return null;
  const whole = UNIT.test(rest);
  const word = (/^[A-Za-z]+/.exec(rest)?.[0] ?? '').toLowerCase();
  const unit = word.length > 2 ? word.replace(/s$/, '') : word;
  let { v } = exact;
  let shown = rounded.v;
  if (head.includes('%')) {
    // Percents are compared in points, the way they are read and typed. This also drops binary noise.
    const points = (x: number) => Number((x * 100).toPrecision(12));
    return { kind: 'number', v: points(v), shown: points(shown), family: 'pct', unit: '%', whole };
  }
  // "12d over" is 12 days past: the words carry the sign, and only the value behind them confirms it.
  if (/\b(over|overdue|ago|late|past)\b/i.test(rest)) {
    if (typeof raw !== 'number' || Math.abs(Math.abs(raw) - Math.abs(shown)) > 0.5) return null;
    v = raw;
    shown = Math.sign(raw) * Math.abs(shown);
  }
  const figure = { kind: 'number' as const, v, shown, whole };
  if (unit === 'bp') return { ...figure, family: 'pct', unit: 'bp' };
  if (unit === 'pp' || unit === 'pt') return { ...figure, family: 'pct', unit: '%' };
  if (unit in TIME) return { ...figure, family: 'time', unit };
  if (head.includes('$')) return { ...figure, family: 'usd', unit: '' };
  if (unit in AREA) return { ...figure, family: 'area', unit };
  if (unit === 'x' || rest === '×') return { ...figure, family: 'x', unit };
  return { ...figure, family: unit === 'mill' ? 'mill' : '', unit };
}

const toBase = (n: number, f: Figure) => n * (f.unit === 'bp' ? 0.01 : f.family === 'time' ? TIME[f.unit]! : f.family === 'area' ? AREA[f.unit]! : 1);
/** A day count against months or years has no exact answer; months, quarters and years do. */
const inDays = (f: Figure) => /^(d|day|wk|week)$/.test(f.unit);

// ---------- what was typed ----------

interface TextTest<Op> { op: Op; text: string; bound: Value | null }
type Test = TextTest<'contains'> | TextTest<'='> | { op: '>' | '>=' | '<' | '<='; bound: Value } | { op: '..'; from: Value; to: Value };
export type ColumnFilter = Test & { not: boolean };

const SCALED = /^([+−-]?)(\$?)([\d.,]+)\s*(k|thousand|m|mm|mil|million|b|bn|billion)$/i;

function readBound(typed: string): Value | null {
  const text = tidy(typed);
  // "2M" is two million here: the letters were typed after a comparison, so it is no suite number.
  const scaled = SCALED.exec(text);
  const letter = scaled?.[4]!.charAt(0).toUpperCase().replace('T', 'K');
  const bound = readDay(text) ?? readFigure(scaled ? `${scaled[1]}$${scaled[3]}${letter}` : text);
  // "100 and <200", "5 dozen": the extra words change the meaning, so the filter is refused, not trimmed.
  if (!bound?.whole) return null;
  // The "$" was only added to read the letter, so "2M" may be square feet too.
  return scaled && bound.kind === 'number' ? { ...bound, family: scaled[2] ? 'usd' : '', scale: scaled[4]!.toLowerCase() } : bound;
}

const isYear = (x: Value) => x.kind === 'number' && x.family === '' && Number.isInteger(x.v) && x.v >= 1900 && x.v <= 2200;
const yearAsDay = (x: Value): Value => (isYear(x) ? { kind: 'date', v: String(x.v), whole: true } : x);

function readRange(a: string, b: string): { from: Value; to: Value } | null {
  let from = readBound(a);
  let to = readBound(b);
  if (!from || !to) return null;
  if (from.kind === 'number' && to.kind === 'number') {
    // A unit typed once is meant for both ends: "1..2M", "3..5%", "1..2 yr".
    const bareFigure = /^[+−-]?\$?[\d.,]+$/;
    const unit = /^[+−-]?\$?[\d.,]+\s*([%A-Za-z×/].*)$/.exec(b)?.[1];
    if (unit !== undefined && bareFigure.test(a) && from.v !== 0) {
      const like = readBound(`${a} ${unit}`);
      // "500..1M" could mean 500 or 500K, so it is refused.
      if (like?.kind !== 'number' || (like.scale !== undefined && like.v > to.v)) return null;
      from = like;
    } else if (unit === undefined && !bareFigure.test(a) && to.v !== 0) {
      // "1M..2" could end at 2 or 2M.
      return null;
    }
  }
  if (from.kind !== to.kind) {
    from = yearAsDay(from);
    to = yearAsDay(to);
    if (from.kind !== to.kind) return null;
  }
  const swapped = from.kind === 'date' && to.kind === 'date' ? from.v > to.v : from.kind === 'number' && to.kind === 'number' && toBase(from.v, from) > toBase(to.v, to);
  return swapped ? { from: to, to: from } : { from, to };
}

const SIGN = { '>': '>', '>=': '>=', '=>': '>=', '≥': '>=', '<': '<', '<=': '<=', '=<': '<=', '≤': '<=', '=': '=', '==': '=' } as const;

/** null: nothing to apply yet (empty, or a comparison still being typed). 'invalid': it cannot be read. */
export function parseFilter(typed: string): ColumnFilter | null | 'invalid' {
  let text = tidy(typed);
  const not = text.startsWith('!');
  if (not) text = tidy(text.slice(1));
  if (text === '') return null;
  const range = /^(.*?)\.\.(.*)$/.exec(text);
  if (range) {
    const a = tidy(range[1]!);
    const b = tidy(range[2]!);
    if (a === '' && b === '') return null;
    // An open end: "100.." is 100 or more.
    if (a === '' || b === '') {
      const bound = readBound(a || b);
      if (bound) return { op: a === '' ? '<=' : '>=', bound, not };
      if (a === '') return 'invalid';
    } else if (readBound(a)) {
      const ends = readRange(a, b);
      return ends ? { op: '..', ...ends, not } : 'invalid';
    }
  }
  const cmp = /^(>=|<=|=>|=<|==|>|<|≥|≤|=)(.*)$/.exec(text);
  const sign = cmp ? SIGN[cmp[1] as keyof typeof SIGN] : null;
  const rest = cmp ? tidy(cmp[2]!) : text;
  if (rest === '') return null;
  if (sign === null || sign === '=') return { op: sign ?? 'contains', text: plainDashes(rest.toLowerCase()), bound: readBound(rest), not };
  const bound = readBound(rest);
  return bound ? { op: sign, bound, not } : 'invalid';
}

// ---------- the two together ----------

/** One cell: its text on screen, the figure it opens with when a note follows it, and its sort value. */
export interface FilterCell {
  text: string;
  figure: string;
  raw?: unknown;
}

/** Below 0, 0 or above 0 as the cell is before, at or after the bound; null when they cannot be compared. */
function compare(cell: Value | null, typed: Value): number | null {
  if (!cell) return null;
  let bound = typed;
  if (cell.kind === 'number' && typed.kind === 'number' && typed.scale !== undefined && typed.family === '') {
    // "< 6m" over a column of months is six months, not six million.
    if (cell.family === 'time') {
      if (typed.scale !== 'm') return null;
      bound = { ...typed, v: typed.v / 1e6, family: 'time', unit: 'mo' };
    }
    // "> 1M" over "1,200 kSF" is square feet.
    if (cell.family === 'area') bound = { ...typed, family: 'area', unit: 'sf' };
  }
  if (cell.kind === 'date' || bound.kind === 'date') {
    const [a, b] = [yearAsDay(cell), yearAsDay(bound)];
    if (a.kind !== 'date' || b.kind !== 'date') return null;
    // "> 2026" starts in 2027 and "<= 2026-06" runs to the end of June: compare as far as was typed.
    const n = Math.min(a.v.length, b.v.length);
    const order = a.v.slice(0, n).localeCompare(b.v.slice(0, n));
    // "Jun 2026" may be before or after June 15.
    return order === 0 && a.v.length < b.v.length ? null : order;
  }
  // A bare number is read in the column's own unit. A typed unit must be one the cell can be turned into: a
  // bare "8" may be months or years, so "> 1 yr" cannot judge it.
  const bare = bound.family === '';
  if (!bare && cell.family !== bound.family && (cell.family !== '' || bound.family === 'pct' || bound.family === 'time')) return null;
  const convert = !bare && cell.family === bound.family;
  const at = (n: number) => (convert ? toBase(n, cell) : n);
  const target = convert ? toBase(bound.v, bound) : bound.v;
  // "30d" and "1 mo" are the same, and so are "365d" and "1 yr"; "59 mo" and "5 yr" are not.
  const slack = convert && cell.family === 'time' && inDays(cell) !== inDays(bound) ? 1 : 1e-9 * Math.max(1, Math.abs(target));
  const same = (n: number) => Math.abs(n - target) <= slack;
  // "5.2%" is 5.2 to the person reading it, whatever digits are behind it.
  return same(at(cell.shown)) || same(at(cell.v)) ? 0 : at(cell.v) - target;
}

/** null: the comparison cannot read this cell. */
export function matches(filter: ColumnFilter, cell: FilterCell): boolean | null {
  const value = readDay(cell.text) ?? readFigure(cell.figure, cell.raw);
  let hit: boolean | null;
  if (filter.op === 'contains') {
    const text = plainDashes(cell.text.toLowerCase());
    const digits = /^\$?[\d.,]*\d[\d.,]*$/.test(filter.text);
    hit =
      text.includes(filter.text) ||
      (digits && text.replace(/,/g, '').includes(filter.text.replace(/,/g, ''))) ||
      // "6/2/2026" finds "Jun 2, 2026".
      (filter.bound?.kind === 'date' && compare(value, filter.bound) === 0);
  } else if (filter.op === '=') {
    const text = plainDashes(cell.text.toLowerCase());
    // "=100" is not "100 Oak Ave", and "=3" is not suite "3A".
    const comparable = value !== null && (value.whole || (value.kind === 'number' && value.family === 'pct'));
    hit = text === filter.text || text.replace(/ \(confidential\)$/, '') === filter.text || (filter.bound !== null && comparable && compare(value, filter.bound) === 0);
  } else if (filter.op === '..') {
    const a = compare(value, filter.from);
    const b = compare(value, filter.to);
    hit = a === null || b === null ? null : a >= 0 && b <= 0;
  } else {
    const c = compare(value, filter.bound);
    hit = c === null ? null : filter.op === '>' ? c > 0 : filter.op === '>=' ? c >= 0 : filter.op === '<' ? c < 0 : c <= 0;
  }
  return hit === null ? null : hit !== filter.not;
}
