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

type Deal = PortfolioSnapshot['deals'][number];

const SUFFIX = new Set(('road rd street st avenue ave av drive dr boulevard blvd parkway pkwy lane ln court ct place pl circle cir way terrace ter pike trail trl ' +
  'loop run row square sq alley aly crossing xing plaza plz cove cv path turnpike tpke expressway expy freeway fwy').split(' '));
const ROUTE = new Set('us state county route rt rte sr cr highway hwy interstate'.split(' '));
/** Words that say nothing about WHICH property, unless a suffix follows ("Park Ave", "North St"). */
const GENERIC = new Set([...SUFFIX, ...ROUTE, ...('n s e w ne nw se sw north south east west northeast northwest southeast southwest ' +
  'suite ste unit units bldg bldgs building buildings lot lots parcel parcels portfolio project property properties site industrial flex warehouse ' +
  'center centre business park the and for with near sqft acre acres usa tbd').split(' ')]);
const DIRECTION = new Set('n s e w ne nw se sw north south east west northeast northwest southeast southwest'.split(' '));
const PLACE_NOUN = new Set([...SUFFIX, 'building', 'buildings', 'bldg', 'property', 'portfolio', 'site', 'parcel', 'warehouse', 'center', 'centre', 'commons', 'park']);
const STATE = 'alabama arizona arkansas california colorado connecticut delaware florida georgia illinois indiana iowa kansas kentucky louisiana maryland massachusetts michigan minnesota ' +
  'mississippi missouri nebraska nevada ohio oklahoma oregon pennsylvania tennessee texas virginia washington wisconsin';
const ST = 'AL|AK|AZ|AR|CA|CO|CT|DC|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY';
const STATE_NAMES = new Set(STATE.split(' '));
/** "OH", "OH 43215", and the same at the end of "Exampleville OH 43215". Upper case only, so "Co." is a company. */
const STATE_PART = new RegExp(`^(?:${ST})\\.?(?: \\d{5}(?:-\\d{4})?)?$`);
const STATE_END = new RegExp(` (?:(?:${ST})\\.? \\d{5}(?:-\\d{4})?|(?!CT|NE)(?:${ST})\\.?)$`);
/** Words that do not say which deal, in a deal's NAME. */
const COMMON_NAME = new Set(('holdings llc lp inc corp company partners group realty capital fund phase deal new old office land retail storage logistics distribution ' +
  'multifamily multi tenant single acquisition opportunity off market light class value add shallow bay').split(' '));
/** Notes after a name ("Kestrel (Vacant)"); part of a name only with a place word ("Solar Center"). */
const QUALIFIER = new Set(('vacant leased leasing listing listed package hold solar nnn net sale leaseback auction update revised cbre jll colliers').split(' '));
/** A part holding one of these names a property, not a town. */
const PROPERTY_NOUN = new Set('center centre commons portfolio industrial flex warehouse plaza building buildings business crossing logistics distribution storage'.split(' '));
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
const telling = (w: string | undefined): boolean => w !== undefined && w.length >= 3 && !/^\d/.test(w) && !GENERIC.has(w);

/** A word that can be a street's own name: "Sample", "5th". */
const streetName = (w: string | undefined): boolean => telling(w) || /^\d+th$/.test(w ?? '');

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
    } else if (streetName(w)) {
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
    while (streetName(p[end])) end++;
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

/** The parts people separate with commas, dashes, bars, brackets and semicolons. */
const partsOf = (text: string): string[] =>
  text.split(/\s[-–—/]\s|[–—,;|()\n:]/).map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean);
const phrase = (part: string): string => tokens(part).join(' ');
const isState = (part: string | undefined): boolean => part !== undefined && (STATE_PART.test(part) || STATE_NAMES.has(phrase(part).replace(/ \d{5}( \d{4})?$/, '')));
const isCounty = (part: string): boolean => !/\d/.test(part) && /\b(?:county|township|twp|parish)\.?$/i.test(part);
/** Could this part be a town? Not when it has a number, a street suffix or a property noun. */
const townLike = (part: string): boolean => {
  const t = tokens(part);
  return t.length > 0 && !t.some((w, i) => /^\d/.test(w) || PROPERTY_NOUN.has(w) || (i > 0 && isSuffix(t, i)));
};
const numberedStreet = (part: string | undefined): boolean => lines(tokens(part ?? '')).length > 0;

/** The parts written where a town goes: just before a state. */
function townsAt(address: string): string[] {
  const parts = partsOf(address).filter((x, i) => i === 0 || !isCounty(x));
  return parts.flatMap((x, i) => {
    const bare = x.replace(STATE_END, '');
    return !(i > 0 && isState(x)) && townLike(bare) && (bare !== x || isState(parts[i + 1])) ? [phrase(bare)] : [];
  });
}
const marketTown = (d: Deal): string | undefined => {
  const market = d.market ? partsOf(d.market)[0]?.replace(STATE_END, '').replace(/ MSA$/i, '') : undefined;
  return market && townLike(market) ? phrase(market) : undefined;
};

/**
 * Towns the snapshot confirms: the part before the state in an owned property's name or a public deal's
 * address, and market fields. Deal titles teach nothing, public ones included, because one public building
 * ("4410 Sample Rd — Kestrel Park") would make its confidential sibling's name a town. Nor does a confidential
 * deal's address ("4410 Sample Rd (Kestrel)"). Every looser rule tried lost some deal's name (2026-12-24 reviews).
 */
export function knownTowns(snapshot: PortfolioSnapshot): Set<string> {
  const addresses = [...(snapshot.properties ?? []).map((p) => p.name), ...snapshot.deals.filter((d) => !d.confidential).map((d) => d.location ?? '')];
  return new Set([...addresses.flatMap(townsAt), ...snapshot.deals.flatMap((d) => marketTown(d) ?? [])]);
}

/** The confirmed towns THIS deal uses as a town: before a state in its title or address, or its market. A deal
 *  called "Cambridge — Newtown, OH" keeps "Cambridge" though another property is in Cambridge. */
function townsOf(d: Deal, towns: ReadonlySet<string>): Set<string> {
  return new Set([...townsAt(d.name), ...townsAt(d.location ?? ''), marketTown(d) ?? ''].filter((t) => towns.has(t)));
}

/** A deal's name or address without its state, county and town; anything unconfirmed stays, and hides. */
function ownParts(text: string, towns: ReadonlySet<string>): string[] {
  const all = partsOf(text);
  const parts = all.filter((x, i) => i === 0 || !(isState(x) || isCounty(x))).map((x) => x.replace(STATE_END, ''));
  const kept = parts.filter((x) => !towns.has(phrase(x)));
  return kept.length === 0 && all.length === 1 && parts[0] === all[0] ? parts : kept; // the whole title is one word
}

/** Words people drop from the end of a deal's name: "Kestrel" for "Kestrel Commerce Center Phase II". */
const DESCRIPTOR = new Set([...PROPERTY_NOUN, ...COMMON_NAME, ...QUALIFIER, ...DIRECTION, ...('a b i ii iii iv v park parks yard commerce corporate office complex campus property properties site ' +
  'assemblage package bldg trade tech technology research shopping self cold outdoor small ios condo condos warehouses ctr pk mfg manufacturing hq headquarters').split(' ')]);
/** What is left of "Two Building Portfolio" or "Ohio Flex" is no name. */
const PLAIN = new Set([...STATE_NAMES, ...ROUTE, ...('one two three four five six seven eight nine ten main full medical data truck central midwest regional local private core infill ' +
  'seller broker port fort').split(' ')]);
function bareName(name: string, isTown: (x: string) => boolean, state: boolean): string {
  const text = name.replace(/^(?:the|project)\s+/i, '').replace(STATE_END, '');
  const comma = text.indexOf(',');
  const words = (comma > 0 && isTown(text.slice(0, comma)) ? text.slice(comma + 1) : text).split(/[\s,]+/).filter(Boolean); // "Dublin, Kestrel Park"
  const count = words.length;
  const trim = (): void => {
    while (words.length > 1 && tokens(words.at(-1)!).every((w) => DESCRIPTOR.has(w) || /^\d{1,3}$/.test(w))) words.pop();
  };
  trim();
  // "Kestrel Portfolio Columbus OH": a town at the end goes only after a state or a descriptor.
  for (const n of [3, 2, 1]) {
    const before = tokens(words.at(-n - 1) ?? '').at(-1);
    if (words.length > n && isTown(words.slice(-n).join(' ')) && (state || (before && DESCRIPTOR.has(before)))) { words.splice(-n); break; }
  }
  trim();
  // "4410 Kestrel Commerce Center", but "4410 Sample Rd Portfolio" keeps its number.
  if (words.length > 1 && words.length < count && /^\d{2,}$/.test(words[0]!) && !SUFFIX.has(tokens(words.at(-1)!).at(-1) ?? '')) words.shift();
  return tokens(words.join(' ')).every((w) => DESCRIPTOR.has(w) || PLAIN.has(w) || /^\d/.test(w)) ? '' : words.join(' ');
}

const ALIAS = /^(?:f\/?k\/?a|a\/?k\/?a|d\/?b\/?a|formerly)\.?\s+/i;

/**
 * What people call the deal when they do not type its whole title: "Kestrel Center" for "Kestrel Center —
 * Exampleville, OH", "Kestrel" for "Project Kestrel". Used as mention terms, so a part that is only common
 * words ("Industrial") or only the deal's town is left out: it would withhold unrelated text.
 */
export function shortDealNames(d: Deal, confirmed: ReadonlySet<string>): string[] {
  const distinct = (x: string): boolean => {
    const t = tokens(x);
    return t.some((w) => telling(w) && !COMMON_NAME.has(w) && !QUALIFIER.has(w)) || (t.some((w) => QUALIFIER.has(w)) && t.some((w) => PLACE_NOUN.has(w)));
  };
  const towns = townsOf(d, confirmed);
  const here = new Set([...towns, ...townsAt(d.location ?? '')]);
  // Commas join a name ("Smith, Jones Portfolio") as often as they end one, so they split only before a town or street.
  const groups = d.name.split(/\s[-–—/]+\s|[–—|()[\]\n:;•@]/).filter((g) => g.trim()).flatMap((g, i) => {
    let raw = g.split(',').map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean);
    const street = raw.findIndex((x, j) => j > 0 && numberedStreet(x));
    const had = raw.length;
    if (street > 0) raw = raw.slice(0, street);
    while (raw.length > 0 && ((had + i > 1 && isState(raw.at(-1))) || (raw.length + i > 1 && isCounty(raw.at(-1)!)))) raw.pop();
    let tail = street < 0 && raw.length < had;
    const end = raw.at(-1);
    if (end && STATE_END.test(end) && !/\d/.test(end)) { raw[raw.length - 1] = end.replace(STATE_END, ''); tail = true; }
    while (raw.length > 1 && !distinct(raw[0]!)) { raw.shift(); tail = false; } // "Bldg 3, Kestrel Portfolio, OH"
    const last = raw.at(-1);
    if (raw.length > 1 && last && (confirmed.has(phrase(last)) || here.has(phrase(last)) || (tail && townLike(last)))) {
      raw.pop();
      return [{ text: raw.join(', '), sure: true, extra: false, state: tail }];
    }
    // A lone part before a state may be the town or, when the title opens with the town, the name.
    const whole = { text: raw.join(', '), sure: raw.length !== 1 || !(towns.has(phrase(raw[0]!)) || (tail && townLike(raw[0]!))), extra: false, state: tail };
    // "Kestrel, Hilliard" where nothing confirms Hilliard: it may be a town, so "Kestrel" counts as well.
    return raw.length > 1 && last && townLike(last) ? [whole, { text: raw.slice(0, -1).join(', '), sure: false, extra: true, state: tail }] : [whole];
  }).filter((g) => distinct(g.text) && (g.sure || !here.has(phrase(g.text))));
  // After a name that is no town itself, a lone town is only where the deal is: "Kestrel — Exampleville".
  const isTown = (x: string): boolean => confirmed.has(phrase(x)) || here.has(phrase(x));
  const lead = groups[0]?.text;
  const named = lead !== undefined && !numberedStreet(lead) && !isTown(lead);
  return [...new Set(groups.filter((g, i) => i === 0 || g.extra || !named || !isTown(g.text)).flatMap(({ text, state }) => {
    const name = text.replace(ALIAS, '');
    const short = name.replace(/^project\s+/i, '').replace(/,?\s+(?:llc|lp|inc|corp|co|ii|iii|iv|\d{1,2})\.?$/i, '');
    // Not the deal's own town: "Columbus 2" or "Columbus Portfolio" in Columbus.
    return [name, ...[short, bareName(name, isTown, state)].filter((x) => !here.has(phrase(x)))].filter(distinct);
  }))];
}

/** Does the text use one of these names? A name of six letters or more also counts inside a run-together word
 *  ("KestrelLOI.pdf"); a shorter one only as a word, so "Ash" is not in "cash". */
export function usesName(text: string | null | undefined, names: readonly string[]): boolean {
  if (!text || names.length === 0) return false;
  const spaced = text.replace(/%[0-9a-f]{2}|\p{Cf}/giu, ' ').replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2');
  const read = [...new Set([text, spaced])].map(tokens);
  return names.some((n) => {
    const p = phrase(n);
    const run = p.replace(/ /g, '');
    return p !== '' && read.some((t) => {
      const hay = ` ${t.join(' ')} `;
      return hay.includes(` ${p} `) || hay.includes(` ${p}s `) || t.some((w) => w === run || (run.length >= 6 && w.includes(run)));
    });
  });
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
  const towns = knownTowns(snapshot);
  const deals = snapshot.deals.filter((d) => d.confidential).map((d) => {
    const mine = townsOf(d, towns);
    const parts = [...ownParts(d.name, mine), ...(d.shortName ? partsOf(d.shortName) : []), ...(d.location ? ownParts(d.location, mine) : [])].map(tokens);
    const each = parts.map(keys);
    return { words: new Set(each.flatMap((k) => [...k.words])), numbers: new Set(each.flatMap((k) => [...k.numbers])), lines: parts.flatMap(lines) };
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
