// server/warehouse/lease-quote-verify.ts
//
// The falsification step. A model-reported page number is an assertion; a quote located in our
// own page text is a fact. Two checks, both deterministic: the quote is on a page, and the quote
// actually states the value. Failing either sends the fact to the human queue as disputed.
import type { FieldKind } from './lease-fact-fields';
import { normalizeForMatch } from './lease-page-text';

/** Every 1-indexed page holding the quote. All of them matter: the same words can be clean on one page and struck on another. */
export function findQuotePages(quote: string, pages: string[]): number[] {
  const needle = normalizeForMatch(quote);
  if (needle.length === 0) return [];
  return pages.flatMap((p, i) => (normalizeForMatch(p).includes(needle) ? [i + 1] : []));
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH_RE = '(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?';

function datesIn(text: string): Set<string> {
  const found = new Set<string>();
  const add = (y: string, m: number, d: string) =>
    found.add(`${y.length === 2 ? `20${y}` : y}-${String(m).padStart(2, '0')}-${d.padStart(2, '0')}`);
  for (const m of text.matchAll(new RegExp(`\\b${MONTH_RE} (\\d{1,2})(?:st|nd|rd|th)?,? (\\d{4})\\b`, 'g'))) {
    add(m[3]!, MONTHS.indexOf(m[1]!) + 1, m[2]!);
  }
  for (const m of text.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)? (?:day of )?${MONTH_RE},? (\\d{4})\\b`, 'g'))) {
    add(m[3]!, MONTHS.indexOf(m[2]!) + 1, m[1]!);
  }
  for (const m of text.matchAll(/\b(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})\b/g)) add(m[3]!, Number(m[1]), m[2]!);
  return found;
}

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  eighteen: 18, thirty: 30, sixty: 60, ninety: 90,
};

const NUMBER = `(?:\\d+|${Object.keys(NUMBER_WORDS).join('|')})`;
/** "nine to twelve months", "180-270 days". */
const RANGE_RE = new RegExp(`\\b${NUMBER} ?(?:to|or|and|-) ?${NUMBER}\\b`);

const WORD_VALUES: Record<string, number> = {
  ...NUMBER_WORDS, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, nineteen: 19,
  twenty: 20, forty: 40, fifty: 50, seventy: 70, eighty: 80, hundred: 100, half: NaN,
};
const ANY_WORD = `(?:${Object.keys(WORD_VALUES).join('|')})`;
const NUMBER_RUN_RE = new RegExp(`\\b${ANY_WORD}(?:(?: and |[ -])${ANY_WORD})*\\b|\\d+`, 'g');

const MISSPELLED_TENS_RE = /\b(?!(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)\b)[a-z]+ty[ -](?:one|two|three|four|five|six|seven|eight|nine)\b/;

/** "one hundred and eighty" is 180. NaN for words that are not one whole number, such as "six and one-half". */
function runValue(run: string): number {
  if (/\d/.test(run)) return Number(run);
  return run.split(/ and |[ -]/).reduce((total, word) => {
    const v = WORD_VALUES[word]!;
    if (word === 'hundred') return total >= 1 && total <= 9 ? total * 100 : NaN;
    const fits = total % 100 === 0 || (total % 10 === 0 && v < 10);
    return fits ? total + v : NaN;
  }, 0);
}

/** One end of a window, a fraction, or two numbers that differ: the quote does not state one plain period. */
function isUnclearPeriod(text: string): boolean {
  if (/(?:sooner|longer|greater) than|more then|within|during|up to|at most|maximum|exceed|in excess/.test(text)) return true;
  if (/commencing|beginning|earliest|n(?:o|ot|or) (?:before|over|prior to)\b/.test(text)) return true;
  if (/[.,/]\d|\ban? (?:day|month|year)\b|quarter|third|[\u00bc-\u00be\u2150-\u215e]/.test(text)) return true;
  // "l80 days" is a misread 180, and "fourty-five (5)" a misspelled 45.
  if (/[a-z]\d/.test(text) || MISSPELLED_TENS_RE.test(text)) return true;
  const values = new Set((text.match(NUMBER_RUN_RE) ?? []).map(runValue));
  return values.size > 1 || values.has(NaN);
}

function durationsIn(text: string): Set<string> {
  if (isUnclearPeriod(text)) return new Set();
  // A window has two ends, and a "(6)" with no unit beside it is a period this cannot read. Either way, a person decides.
  if (/more than|earlier than|between|\(\d+\)(?! (?:calendar )?(?:day|month|year))/.test(text) || RANGE_RE.test(text)) return new Set();
  const unit = '(?:calendar )?(day|month|year)s?\\b';
  const digits = [...text.matchAll(new RegExp(`(\\d+)\\)? ${unit}`, 'g'))].map((m) => `${m[1]} ${m[2]}s`);
  const words = Object.keys(NUMBER_WORDS).join('|');
  // "one hundred ninety" must not read as ninety, nor "forty five" as five.
  const re = new RegExp(`(?<!hundred |hundred and |ty |-)\\b(${words}) ${unit}`, 'g');
  return new Set([...digits, ...[...text.matchAll(re)].map((m) => `${NUMBER_WORDS[m[1]!]} ${m[2]}s`)]);
}

/** Each dollar amount with the words that follow it, up to the next one. */
function amountsIn(text: string): Array<{ amount: number; after: string }> {
  return [...text.matchAll(/\$ ?(\d[\d,]*(?:\.\d+)?|\.\d+)([^$]*)/g)].map((m) => ({
    amount: Number(m[1]!.replace(/,/g, '')),
    after: m[2]!,
  }));
}

const UNIT = 'month|mo\\b|year|yr|annu';
const PER_FOOT = /^\)? ?(?:\/ ?|per |a )?(?:rentable )?(?:sq|[pr]?sf\b)/;
const unitOf = (word: string) => (word.startsWith('mo') ? 'month' : 'year');

/** The yearly rents a quote states. "$5,000" alone could be a month or a year, so it needs its unit, or its pair:
 *  a table showing both $60,000 and $5,000 settles which is which. When the quote speaks of both months and years,
 *  only a unit directly after the amount counts: "$5,000 during the first year" may well be a monthly rent. */
function annualRentsIn(text: string): number[] {
  const amounts = amountsIn(text).filter(({ after }) => !PER_FOOT.test(after));
  const all = new Set((text.match(new RegExp(`\\b(?:${UNIT})`, 'g')) ?? []).map(unitOf));
  const only = all.size === 1 ? [...all][0] : undefined;
  return amounts.flatMap(({ amount, after }) => {
    if (amounts.some((b) => Math.abs(b.amount * 12 - amount) < 0.07)) return [amount];
    if (amounts.some((b) => Math.abs(amount * 12 - b.amount) < 0.07)) return [];
    const word = new RegExp(`^\\)? ?(?:/ ?|per |a |each |every )?(?:calendar )?(${UNIT})`).exec(after)?.[1];
    const unit = word ? unitOf(word) : only;
    // An amount with no readable unit matches nothing, so the schedule goes to a person.
    return unit === undefined ? [NaN] : [unit === 'month' ? amount * 12 : amount];
  });
}

/**
 * Whether the quote states this value. A quote holding two different dates, amounts or periods proves
 * neither, so it fails. Free-text fields are not compared: only a person can judge those.
 */
export function quoteSupports(kind: FieldKind, value: unknown, quote: string): boolean {
  const text = normalizeForMatch(quote);
  if (kind === 'date') {
    const dates = datesIn(text);
    return dates.size === 1 && dates.has(String(value));
  }
  if (kind === 'duration') {
    const { count, unit } = value as { count: number; unit: string };
    const durations = durationsIn(text);
    return durations.size === 1 && durations.has(`${count} ${unit}`);
  }
  if (kind === 'money') {
    const amounts = new Set(amountsIn(text).map((a) => a.amount));
    return amounts.size === 1 && amounts.has(value as number);
  }
  if (kind === 'schedule') {
    // Both ways: a rent the quote states but the steps leave out is a dropped rent bump.
    const annual = annualRentsIn(text);
    const steps = (value as Array<{ annualRent: number }>).map((s) => s.annualRent);
    const allIn = (some: number[], others: number[]) => some.every((a) => others.some((b) => Math.abs(a - b) < 0.07));
    return allIn(steps, annual) && allIn(annual, steps);
  }
  return true;
}
