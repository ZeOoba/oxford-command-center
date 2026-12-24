// server/ai/confidential-street.ts
//
// Does this text point at a confidential deal's PROPERTY? Used only to HIDE rows and withhold text in the
// Ask tools, so every rule leans toward a false match: that hides one unrelated row, while a miss sends a
// confidential address to an outside API.
//
// It deliberately does not parse addresses. Two formatters of one address can differ in the suffix, the
// direction, the highway wording, an ordinal, a unit, a range or an accent, but not in EVERY street word and
// number at once (review 2026-12-24: a number-plus-word key missed 20 such pairs).
import type { PortfolioSnapshot } from '../../src/contracts/index';

const SUFFIX = new Set(('road rd street st avenue ave av drive dr boulevard blvd parkway pkwy lane ln court ct place pl circle cir way terrace ter pike trail trl ' +
  'loop run row square sq alley aly crossing xing plaza plz cove cv path turnpike tpke expressway expy freeway fwy').split(' '));
const ROUTE = new Set('us state county route rt rte sr cr highway hwy interstate'.split(' '));
/** Words that say nothing about WHICH property, unless a suffix follows ("Park Ave", "North St"). */
const GENERIC = new Set([...SUFFIX, ...ROUTE, ...('n s e w ne nw se sw north south east west northeast northwest southeast southwest ' +
  'suite ste unit units bldg bldgs building buildings lot lots parcel parcels portfolio project property properties site industrial flex warehouse ' +
  'center centre business park the and for with near sqft acre acres usa').split(' ')]);
const PLACE_NOUN = new Set([...SUFFIX, 'building', 'buildings', 'bldg', 'property', 'portfolio', 'site', 'parcel', 'warehouse']);
const ORDINALS = 'zeroth first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth thirteenth fourteenth fifteenth sixteenth seventeenth eighteenth nineteenth twentieth'.split(' ');

/** Accent-, case- and punctuation-free tokens; "4410B" and "4410sample" split, "5th" and "fifth" agree. */
function tokens(text: string): string[] {
  const folded = text.normalize('NFKD').replace(/[\p{M}\p{Cf}'’‘`]/gu, '').toLowerCase();
  return (folded.match(/\d+(?:st|nd|rd|th)(?![a-z])|\d+|[a-z]+/g) ?? []).map((t) => {
    if (/^\d+$/.test(t)) return t.replace(/^0+(?=\d)/, '');
    if (/^\d/.test(t)) return `${parseInt(t, 10)}th`;
    const n = ORDINALS.indexOf(t);
    return n > 0 ? `${n}th` : t;
  });
}

interface Keys { words: Set<string>; numbers: Set<string> }

function keys(t: string[]): Keys {
  const words = new Set<string>();
  const numbers = new Set<string>();
  t.forEach((w, i) => {
    if (/^\d+$/.test(w)) {
      if (w.length >= 2) numbers.add(w);
    } else if (SUFFIX.has(t[i + 1] ?? '') && !(ROUTE.has(w) && /^\d/.test(t[i + 2] ?? ''))) {
      words.add(w); // the street's own name, whatever word it is
    } else if (!GENERIC.has(w) && w.length >= 3) {
      words.add(w);
    }
  });
  return { words, numbers };
}

/** The street part of a location: city, state and ZIP would match every property in the same town. */
function streetText(location: string): string {
  return location
    .replace(/\b[a-z]{2}\.?\s+\d{5}(-\d{4})?\s*$/i, '')
    .split(',')
    .filter((part) => { const t = tokens(part); return t.some((w) => /^\d/.test(w)) || t.some((w, i) => i > 0 && SUFFIX.has(w)); })
    .join(' , ');
}

function dealKeys(snapshot: PortfolioSnapshot): Keys[] {
  return snapshot.deals.filter((d) => d.confidential)
    .map((d) => keys(tokens([d.name, d.shortName, d.location === null ? null : streetText(d.location)].filter(Boolean).join(' , '))));
}

const shared = (a: Set<string>, b: Set<string>): number => [...a].filter((x) => b.has(x)).length;

/** For an ADDRESS field: true when it shares any street word, or any number of two or more digits. */
export function addressTouchesConfidential(address: string | null, snapshot: PortfolioSnapshot): boolean {
  if (!address) return false;
  const mine = keys(tokens(address));
  return dealKeys(snapshot).some((d) => shared(mine.words, d.words) > 0 || shared(mine.numbers, d.numbers) > 0);
}

/** For PROSE, where a lone shared number or word is usually chance: a shared number plus a shared word, two
 *  shared numbers ("29000 US 50"), or a shared word used as a place ("Sample Rd", "the Sample building"). */
export function proseTouchesConfidential(text: string | null, snapshot: PortfolioSnapshot): boolean {
  if (!text) return false;
  const t = tokens(text);
  const words = new Set(t);
  const numbers = new Set(t.filter((w) => /^\d{2,}$/.test(w)));
  return dealKeys(snapshot).some((d) => {
    const n = shared(numbers, d.numbers);
    return n >= 2 || (n === 1 && shared(words, d.words) > 0) || t.some((w, i) => d.words.has(w) && PLACE_NOUN.has(t[i + 1] ?? ''));
  });
}
