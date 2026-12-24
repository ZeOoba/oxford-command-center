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
const DIRECTION = new Set('n s e w ne nw se sw north south east west northeast northwest southeast southwest'.split(' '));
const PLACE_NOUN = new Set([...SUFFIX, 'building', 'buildings', 'bldg', 'property', 'portfolio', 'site', 'parcel', 'warehouse']);
const STATE = ('al ak az ar ca co ct de dc fl ga hi id il in ia ks ky la me md ma mi mn ms mo mt ne nv nh nj nm ny nc nd oh ok or pa ri sc sd tn tx ut vt va wa wv wi wy ' +
  'alabama arizona arkansas california colorado connecticut delaware florida georgia illinois indiana iowa kansas kentucky louisiana maryland massachusetts michigan minnesota ' +
  'mississippi missouri nebraska nevada ohio oklahoma oregon pennsylvania tennessee texas virginia washington wisconsin').split(' ').join('|');
/** ", OH", ", OH 43215", " OH 43215", with an optional county note after it. A bare " NE" is not a state. */
const STATE_TAIL = new RegExp(`(?:,\\s*(?:${STATE})\\.?(?:\\s+\\d{5}(?:-\\d{4})?)?|\\s(?:${STATE})\\.?\\s+\\d{5}(?:-\\d{4})?)\\s*(?:\\([^)]*\\))?\\s*$`, 'i');
const COUNTRY_TAIL = /[,\s]+(?:usa|u\.s\.a\.?|united states(?: of america)?)\s*$/i;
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

/** "Rd", "Rds", "Highway". A route word followed by a number ("US Highway 9") is a route, not a suffix. */
const isSuffix = (t: string[], i: number): boolean => {
  const w = t[i] ?? '';
  return SUFFIX.has(w) || (w.endsWith('s') && SUFFIX.has(w.slice(0, -1))) || ((w === 'highway' || w === 'hwy') && !/^\d/.test(t[i + 1] ?? ''));
};
const isStreet = (part: string): boolean => { const t = tokens(part); return t.some((w) => /^\d/.test(w)) || t.some((_, i) => i > 0 && isSuffix(t, i)); };
const telling = (w: string | undefined): boolean => w !== undefined && w.length >= 3 && !/^\d/.test(w) && !GENERIC.has(w);

interface Keys { words: Set<string>; numbers: Set<string> }

function keys(t: string[]): Keys {
  const words = new Set<string>();
  const numbers = new Set<string>();
  t.forEach((w, i) => {
    if (/^\d+$/.test(w)) {
      if (w.length >= 2) numbers.add(w);
      else if (ROUTE.has(t[i - 1] ?? '') || ROUTE.has(t[i - 2] ?? '')) numbers.add(`route ${w}`); // "US 9", "County Rd 9"
    } else if (isSuffix(t, i + 1) && !(ROUTE.has(w) && /^\d/.test(t[i + 2] ?? ''))) {
      words.add(w); // the street's own name, whatever word it is
    } else if (telling(w)) {
      words.add(w);
    }
    if (telling(w) && telling(t[i + 1])) words.add(w + t[i + 1]!); // "Red Branch" is also written "Redbranch"
  });
  return { words, numbers };
}

/** Direction-free, with every road-class wording alike: "8 N Hwy 35" and "8 US Route 35" both read 8, highway, 35. */
function plain(t: string[]): string[] {
  const out: string[] = [];
  for (const w of t) {
    if (DIRECTION.has(w)) continue;
    const c = ROUTE.has(w) ? 'highway' : w;
    if (out.at(-1) === 'highway' && (c === 'highway' || c === 'road' || c === 'rd')) continue;
    out.push(c);
  }
  return out;
}

interface Line { number: string; rest: string }

/** House number plus street name or route, run together, so an exact address is caught even with a one-digit number. */
function lines(t: string[]): Line[] {
  const p = plain(t);
  return p.flatMap((number, i) => {
    if (!/^\d+$/.test(number)) return [];
    if (p[i + 1] === 'highway' && /^\d+$/.test(p[i + 2] ?? '')) return [{ number, rest: `highway${p[i + 2]}` }];
    let end = i + 1;
    while (telling(p[end])) end++;
    return end > i + 1 ? [{ number, rest: p.slice(i + 1, end).join('') }] : [];
  });
}

function hasLine(t: string[], want: Line[]): boolean {
  if (want.length === 0) return false;
  const p = plain(t);
  return p.some((n, i) => want.some((l) => {
    if (l.number !== n) return false;
    if (/\d$/.test(l.rest)) return `${p[i + 1]}${p[i + 2]}` === l.rest;
    return p.slice(i + 1, i + 9).join('').startsWith(l.rest);
  }));
}

/** A deal name without the locality Notion appends ("Kestrel Center — Exampleville, OH"). People write the
 *  bare name. Kept whole when the tail is itself a street ("Exampleville — 4410 Sample Rd, OH"). */
export function bareDealName(raw: string): string {
  const name = raw.replace(/\s+/g, ' ').trim(); // also keeps the tail patterns linear on padded text
  const m = STATE_TAIL.exec(name);
  if (!m) return name;
  const rest = name.slice(0, m.index);
  const at = Math.max(rest.lastIndexOf(','), ...[...rest.matchAll(/\s[—–-]\s/g)].map((x) => x.index));
  if (at <= 0 || isStreet(rest.slice(at + 1))) return name;
  return rest.slice(0, at).trim() || name;
}

/** The street part of a location: city, state and ZIP would match every property in the same town. */
function streetText(location: string): string {
  const whole = location.replace(/\s+/g, ' ').trim().replace(COUNTRY_TAIL, '');
  const local = whole.replace(STATE_TAIL, '');
  let parts = local.split(',').map((x) => x.trim()).filter(Boolean);
  if (parts.length === 1 && local !== whole) {
    // "4410 Sample Rd Exampleville OH 43215": the town follows the last suffix with no comma.
    const m = /^(.*\d.*[a-z]{3,}.*\s(?:road|rd|street|st|avenue|ave|drive|dr|boulevard|blvd|parkway|pkwy|lane|ln|court|ct|way|pike|highway|hwy))\.?\s+([a-z .'-]+)$/i.exec(parts[0]!);
    if (m && !tokens(m[2]!).some((_, i, t) => isSuffix(t, i))) parts = [m[1]!]; // a second street is not a town
  }
  // With a town after it, the first part is the street even when it has no number or suffix ("Broadway,
  // Exampleville"), unless what follows is only a county.
  const first = parts.length > 1 && !(parts.length === 2 && /\bcounty\b/i.test(parts[1]!));
  return parts.filter((x, i) => (i === 0 && first) || isStreet(x)).join(' , ');
}

const shared = (a: Set<string>, b: Set<string>): number => [...a].filter((x) => b.has(x)).length;

export interface StreetMatcher {
  /** For an ADDRESS field: any shared street word, or any shared number of two or more digits. */
  address: (text: string | null) => boolean;
  /** For PROSE, where a lone shared number or word is usually chance: the exact number and street, a shared
   *  number plus a shared word, two shared numbers ("29000 US 50"), or a shared word used as a place
   *  ("Sample Rd", "the Sample industrial building"). */
  prose: (text: string | null) => boolean;
}

/** Reads the confidential deals once; build one per tool call. */
export function streetMatcher(snapshot: PortfolioSnapshot): StreetMatcher {
  const deals = snapshot.deals.filter((d) => d.confidential).map((d) => {
    const t = tokens([bareDealName(d.name), d.shortName && bareDealName(d.shortName), d.location && streetText(d.location)].filter(Boolean).join(' , '));
    return { ...keys(t), lines: lines(t) };
  });
  return {
    address: (text) => {
      if (!text || deals.length === 0) return false;
      const t = tokens(text);
      const mine = keys(t);
      return deals.some((d) => shared(mine.words, d.words) > 0 || shared(mine.numbers, d.numbers) > 0 || hasLine(t, d.lines));
    },
    prose: (text) => {
      if (!text || deals.length === 0) return false;
      const t = tokens(text);
      const { words, numbers } = keys(t);
      for (const w of t) words.add(w);
      const placed = (i: number): boolean => PLACE_NOUN.has(t[i] ?? '') || (GENERIC.has(t[i] ?? '') && PLACE_NOUN.has(t[i + 1] ?? ''));
      return deals.some((d) => {
        const n = shared(numbers, d.numbers);
        return n >= 2 || (n === 1 && shared(words, d.words) > 0) || hasLine(t, d.lines)
          || t.some((w, i) => (d.words.has(w) && placed(i + 1)) || (d.words.has(w + (t[i + 1] ?? '')) && placed(i + 2)));
      });
    },
  };
}

export const addressTouchesConfidential = (text: string | null, snapshot: PortfolioSnapshot): boolean => streetMatcher(snapshot).address(text);
export const proseTouchesConfidential = (text: string | null, snapshot: PortfolioSnapshot): boolean => streetMatcher(snapshot).prose(text);
