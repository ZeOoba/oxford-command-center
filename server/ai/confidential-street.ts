// server/ai/confidential-street.ts
//
// Does this address or short label point at a confidential deal's PROPERTY? Used only to HIDE rows and withhold
// labels in the Ask tools, so every rule leans toward a false match. It is a second line of defence: the tools
// do not send county parcels, unmapped policies or typed notes at all, because no matcher catches every spelling.
//
// It deliberately does not parse addresses. Two formatters of one address can differ in the suffix, the
// direction, the highway wording, an ordinal, a unit, a range or an accent, but not in EVERY street word and
// number at once (review 2026-12-24: a number-plus-word key missed 20 such pairs).
import type { PortfolioSnapshot } from '../../src/contracts/index';

type Deal = PortfolioSnapshot['deals'][number];

const SUFFIX = new Set(('road rd street st avenue ave av drive dr boulevard blvd parkway pkwy lane ln court ct place pl circle cir way terrace ter pike trail trl ' +
  'loop run row square sq alley aly crossing xing plaza plz cove cv path turnpike tpke expressway expy freeway fwy').split(' '));
const ROUTE = new Set('us state county route rt rte sr cr highway hwy interstate i'.split(' '));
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
/** Words that only say what KIND of property a deal is. A name made of nothing else ("Distribution Center",
 *  "Business Park") is not matched: it would withhold unrelated text. Accepted gap. */
const KIND = new Set(('industrial flex warehouse distribution logistics storage retail office portfolio building buildings bldg bldgs property properties site ' +
  'parcel parcels lot lots land center centre business light shallow bay multi tenant single multifamily value add off market opportunity acquisition deal project new').split(' '));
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

const FOOT = new Set('foot feet ft footage'.split(' '));
/** "Rd", "Rds", "Highway". A route word followed by a number ("US Highway 9") is a route, not a suffix. */
const isSuffix = (t: string[], i: number): boolean => {
  const w = t[i] ?? '';
  if ((w === 'square' || w === 'sq') && FOOT.has(t[i + 1] ?? '')) return false; // "industrial square footage"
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

/** "Mt Sample Rd" and "Mount Sample Rd", "St Clair Ave" and "Saint Clair Ave": the word that opens a street name. */
const LEAD = new Set(['mount', 'mt', 'saint', 'st']);
/** A run-together street name with those spelled one way, so "Old Mt Sample", "Fair Mount" and "Fairmount" compare alike. */
const fold = (name: string): string => name.replace(/mount/g, 'mt').replace(/saint/g, 'st');
/** "One Sample Plaza" is 1 Sample Plaza. */
const NUMBER_WORDS = 'zero one two three four five six seven eight nine ten eleven twelve'.split(' ');
/** After these a number word only counts things: "which one Sample Rd tenant", "is there one Sample lease". */
const COUNTING = new Set('which there each every just only no other another than least'.split(' '));
/** Only with the suffix written: "which One Sample deal" still names 1 Sample. */
const countsAt = (t: string[], i: number): boolean => COUNTING.has(t[i - 1] ?? '') && [2, 3, 4].some((k) => isSuffix(t, i + k));

/** States that can open a route number ("OH-37", "Ohio 37"). Not the ones that are also words: "4410 or 442". */
const ROUTE_STATE = new Set([...ST.toLowerCase().split('|').filter((x) => !['in', 'or', 'me', 'hi', 'ok'].includes(x)), ...STATE.split(' ')]);
/** Another way to write a route word: the "U S" of "U.S. 50", "St" in "St Rt 37", "OH" in "OH 37" and "OH Route 37". */
const routeWord = (t: string[], i: number): boolean => {
  const next = t[i + 1] ?? '';
  if (t[i] === 'u') return next === 's' && (/^\d{1,3}$/.test(t[i + 2] ?? '') || ROUTE.has(t[i + 2] ?? ''));
  if (t[i] === 'st') return ['rt', 'rte', 'route'].includes(next);
  return ROUTE_STATE.has(t[i]!) && (/^\d{1,3}$/.test(next) || (ROUTE.has(next) && [2, 3].some((k) => /^\d{1,3}$/.test(t[i + k] ?? ''))));
};

/** Direction-free, with every road-class wording alike: "8 N Hwy 35" and "8 US Route 35" both read 8, highway, 35.
 *  `at` is each word's place in the original tokens. */
function plain(t: string[]): { p: string[]; at: number[] } {
  const p: string[] = [];
  const at: number[] = [];
  t.forEach((w, i) => {
    if (DIRECTION.has(w)) return;
    const n = NUMBER_WORDS.indexOf(w);
    const c = ROUTE.has(w) || routeWord(t, i) ? 'highway' : n > 0 && !countsAt(t, i) ? String(n) : w;
    if (p.at(-1) === 'highway' && (c === 'highway' || c === 'road' || c === 'rd')) return;
    p.push(c);
    at.push(i);
  });
  return { p, at };
}

const isNumber = (w: string | undefined): boolean => /^\d+$/.test(w ?? '');
const JOINER = new Set('and or to thru through'.split(' '));
/** Before a number, these make it a unit or a route number, which starts no list of house numbers. */
const UNIT = new Set('suite ste unit bldg building lot parcel phase'.split(' '));
/** "4410B", "4410A/B": a lone letter, unless a suffix follows ("4410 K St"). */
const isUnitLetter = (p: string[], i: number): boolean => /^[a-z]$/.test(p[i] ?? '') && !isSuffix(p, i + 1);

/** Several numbers can share one street: "4410-4420 Sample", "4410, 4416 and 4420 Sample", "4410A/B Sample".
 *  `street` is where the words after the list begin; `to` is the far end of a range (or the next number listed,
 *  so a number between two listed ones also counts). */
function houseList(p: string[], i: number): { street: number; to: number } {
  const from = Number(p[i]);
  let to = from;
  let j = i + 1;
  if (p[i - 1] === 'highway' || UNIT.has(p[i - 1] ?? '')) return { street: j, to };
  // Long enough for any real list; a pasted column of numbers must not be rescanned from every row.
  for (let first = true; j <= i + 24; j++) {
    const w = p[j];
    if (UNIT.has(w ?? '') && (isNumber(p[j + 1]) || isUnitLetter(p, j + 1))) {
      j++; // "4410 Building B Sample Rd"
    } else if (isNumber(w)) {
      // "4410-20" is short for 4410-4420.
      const next = w!.length >= 2 && w!.length < p[i]!.length ? Number(p[i]!.slice(0, -w!.length) + w!) : Number(w);
      if (first && next > from && next - from <= 200) to = next;
      first = false;
    } else if (!isUnitLetter(p, j) && !(JOINER.has(w ?? '') && (isNumber(p[j + 1]) || isUnitLetter(p, j + 1)))) return { street: j, to };
  }
  return { street: j, to };
}

/** The directions written around a street: "4410 N Sample St", "4410 Sample St N". `before` leaves out one after it. */
function directionsIn(t: string[], from: number, end: number): { all: string; before: string } {
  const read = (words: string[]): string => words.filter((w) => DIRECTION.has(w)).map((w) => SAME[w] ?? w).sort().join(' ');
  const inside = t.slice(from + 1, end + 1);
  return { all: read([...inside, t[isSuffix(t, end + 1) ? end + 2 : end + 1] ?? '']), before: read(inside) };
}

/** The street type at this place, spelled one way: "rd" and "road" are "road"; '' when there is none. */
const suffixAt = (t: string[], i: number): string => (isSuffix(t, i) ? SAME[t[i]!] ?? SAME[t[i]!.replace(/s$/, '')] ?? t[i]!.replace(/s$/, '') : '');

/** Street names that are also ordinary words here. On these a question needs more than the bare words: "5 main
 *  tenants" is not 5 Main St, and "does industrial drive returns" is not Industrial Pkwy. */
const COMMON_STREET = new Set(('industrial market main park center centre commerce commercial warehouse business corporate enterprise technology tech state central office retail ' +
  'logistics distribution flex').split(' '));
/** Words that make what they follow a property: "the 2010 Commerce deal", "the Industrial Dr offer". */
const ADDRESS_CUE = new Set('deal offer loi psa om property building site acquisition purchase seller closing address loan llc'.split(' '));
/** Before a number, these make it a count: "our 5 main tenants", "top 10 industrial tenants". */
const COUNT_BEFORE = new Set('our my top bottom next last first all these those have has had own are were be other'.split(' '));
const isYear = (w: string | undefined): boolean => /^(?:19|20)\d\d$/.test(w ?? '');
/** What people describe by calendar year. "2025 Main" is only ever an address. */
const BY_YEAR = new Set('market industrial warehouse commercial office retail flex logistics'.split(' '));
/** On a street that is an ordinary word, is this bare number and word something else: a count, or a calendar year?
 *  Only what clearly is; anything unclear is the address. `next` is the word after, `raw` the number as typed. */
function isChance(raw: string, street: string, before: string, next: string): boolean {
  if (/^20[23]\d$/.test(raw)) return BY_YEAR.has(street) && next !== '' && !ADDRESS_CUE.has(next) && !['at', 'on', 'is'].includes(before); // "2025 market rents"
  const n = Number(raw);
  const spelled = !/^\d/.test(raw);
  if (!spelled && n > (before === 'top' ? 99 : 12)) return false; // a count that large is seldom the deal's own number
  const things = /[^s]s$/.test(next) && next !== 'is' && next !== 'was'; // "tenants", "risks"
  if (things) return spelled || COUNT_BEFORE.has(before) || (before === 'the' && n <= 12);
  return !ADDRESS_CUE.has(next) && (spelled || n <= 12) && (before === 'our' || before === 'top'); // "our 5 industrial to our 3 flex"
}

interface Line { from: number; to: number; rest: string; words: string[]; after: string; suffixed: boolean; suffix: string; dir: string }

/** House number or range plus street name or route, run together, so an exact address is caught even with a one-digit number. */
function lines(t: string[]): Line[] {
  const { p, at } = plain(t);
  return p.flatMap((number, i) => {
    if (!isNumber(number)) return [];
    const { street, to } = houseList(p, i);
    const line = (end: number): Line =>
      ({ from: Number(number), to, rest: fold(p.slice(street, end).join('')), words: p.slice(street, end), after: p[end] ?? '', suffixed: isSuffix(p, end), suffix: suffixAt(p, end), dir: directionsIn(t, at[i]!, at[end - 1]!).all });
    if (p[street] === 'highway' && isNumber(p[street + 1])) return [line(street + 2)];
    let end = street;
    if (LEAD.has(p[end] ?? '') && streetName(p[end + 1])) end++;
    while (streetName(p[end])) end++;
    // "935 Mt Sample Rd", "935 Court St": the first word alone says little, so read up to the suffix.
    for (let j = street + 1; end === street && j <= street + 3; j++) if (isSuffix(p, j)) end = j;
    return end > street ? [line(end)] : [];
  });
}

/** A text read once, so checking it against many deals does not read it again. */
interface Scan { t: string[]; p: string[]; at: number[]; spots: Array<{ i: number; from: number; to: number; street: number }> }
function scan(t: string[]): Scan {
  const { p, at } = plain(t);
  return { t, p, at, spots: p.flatMap((n, i) => (isNumber(n) ? [{ i, from: Number(n), ...houseList(p, i) }] : [])) };
}

const AREA = new Set('sf sqft rsf psf square sq feet ft acre acres'.split(' '));
/** Does the text give one of these numbers with its street? An address in `open` (owned or public) is excused only
 *  as itself: the same ends, a street type that is not the deal's instead, and the direction it is written with, or the one the deal has too. */
function hasLine({ t, p, at, spots }: Scan, want: Line[], open: Line[] = [], asked = false): boolean {
  // A direction after the address can belong to the sentence ("4410 S Sample St, east side"), unless it is the deal's.
  // An owned "4410 Sample Ct" excuses "4410 Sample Rd" only for a deal that is not itself on Sample Rd.
  const excused = (l: Line, from: number, to: number, dir: { all: string; before: string }, suffix: string): boolean =>
    open.some((o) => o.rest === l.rest && (o.suffix === '' || l.suffix === '' || o.suffix === l.suffix || o.suffix === suffix) && [from, to].every((x) => x === o.from || x === o.to)
      && (o.dir === dir.all || o.dir === l.dir || (o.dir === dir.before && (dir.before !== '' || dir.all !== l.dir))));
  return spots.some(({ i, from, to, street }) => {
    return want.some((l) => {
      if (from > l.to || to < l.from) return false;
      const common = l.words.length > 0 && l.words.every((w) => COMMON_STREET.has(w));
      // Each start is tried, because a letter can be a unit or the street itself ("4410B St Sample", "4410 B St").
      for (let s = i + 1; s <= (/^[a-z]$/.test(p[street] ?? '') ? street + 1 : street); s++) {
        let end = s;
        let said = fold(p[s] ?? '');
        while (said.length < l.rest.length && end + 1 < p.length && end < s + 8) said = fold(said + p[++end]!);
        if (/\d$/.test(l.rest) ? said !== l.rest : !said.startsWith(l.rest)) continue;
        if (asked && !isSuffix(p, end + 1)) {
          if (p[i - 1] === 'q' && from <= 4) continue; // "Q3 market rents"
          if (isYear(p[i]) && from !== l.from && from !== l.to) continue; // a year inside the deal's range
          if (common && (p[end + 1] ?? '') !== '' && p[end + 1] === l.after) return !excused(l, from, to, directionsIn(t, at[i]!, at[end]!), ''); // "our 10 Corporate Center LOI"
          if (common && isChance(t[at[i]!]!, said, t[at[i]! - 1] ?? '', p[end + 1] ?? '')) continue;
        }
        return !excused(l, from, to, directionsIn(t, at[i]!, at[end]!), suffixAt(p, end + 1));
      }
      // The number after the street: "IC_Sample4410", "Sample Rd 4410". Not "9 Sample Rd, 4410 SF", an area, or a
      // year that only falls inside the deal's range.
      if (/\d$/.test(l.rest) || AREA.has(p[i + 1] ?? '') || (isYear(p[i]) && from !== l.from && from !== l.to)) return false;
      if (asked && common && !isSuffix(p, i - 1) && (from < 100 || isYear(p[i]))) return false; // "our main 5", "market 2025"
      let start = isSuffix(p, i - 1) ? i - 2 : i - 1;
      let before = fold(p[start] ?? '');
      while (before.length < l.rest.length && start > 0) before = fold(p[--start]! + before);
      return before === l.rest && !isNumber(p[start - 1]) && !excused(l, from, to, directionsIn(t, Math.max(-1, at[start]! - 2), at[i]!), suffixAt(p, i - 1));
    });
  });
}

/** "4410", "4410A &", "4410, 4416 and": a piece of a list of house numbers whose street comes in a later part. */
const onlyNumbers = (part: string): boolean => {
  const t = tokens(part);
  return isNumber(t[0]) && t.every((w) => isNumber(w) || /^[a-z]$/.test(w) || JOINER.has(w));
};
/** The parts people separate with commas, dashes, bars, brackets and semicolons. A list of house numbers stays with its street. */
const partsOf = (text: string): string[] => {
  const out: string[] = [];
  for (const x of text.split(/\s[-–—/]\s|[–—,;|()\n:]/).map((y) => y.replace(/\s+/g, ' ').trim()).filter(Boolean)) {
    const prev = out.at(-1);
    if (prev !== undefined && onlyNumbers(prev) && /^(?:(?:and|or|to|thru|through|&)\s+)?\d/i.test(x)) out[out.length - 1] = `${prev} ${x}`;
    else out.push(x);
  }
  return out;
};
const phrase = (part: string): string => tokens(part).join(' ');
const isState = (part: string | undefined): boolean => part !== undefined && (STATE_PART.test(part) || STATE_NAMES.has(phrase(part).replace(/ \d{5}( \d{4})?$/, '')));
/** The two-letter state an address ends with ("Exampleville, OH", "Exampleville OH 43215"); null when it does not say. */
export function stateOf(address: string | null): string | null {
  const parts = partsOf(address ?? '');
  for (let i = parts.length - 1; i >= 0; i--) {
    const m = (i > 0 && STATE_PART.test(parts[i]!) ? parts[i]! : STATE_END.exec(parts[i]!)?.[0]?.trim())?.slice(0, 2);
    if (m) return m;
  }
  return null;
}
const isCounty = (part: string): boolean => !/\d/.test(part) && /\b(?:county|township|twp|parish)\.?$/i.test(part);
/** Could this part be a town? Not when it has a number, a street suffix or a property noun. */
const townLike = (part: string): boolean => {
  const t = tokens(part);
  return t.length > 0 && !t.some((w, i) => /^\d/.test(w) || PROPERTY_NOUN.has(w) || (i > 0 && isSuffix(t, i)));
};
const numberedStreet = (part: string | undefined): boolean => /\d/.test(part ?? '') && lines(tokens(part ?? '')).length > 0;

/** The parts written where a town goes: just before a state. */
function townsAt(address: string): string[] {
  const parts = partsOf(address).filter((x, i) => i === 0 || !isCounty(x));
  return parts.flatMap((x, i) => {
    const bare = x.replace(STATE_END, '');
    return !(i > 0 && isState(x)) && townLike(bare) && (bare !== x || isState(parts[i + 1])) ? [phrase(bare)] : [];
  });
}
/** The town a market names, as written: "Cleveland MSA", "Columbus". */
const marketAsWritten = (d: Deal): string[] => {
  const market = d.market ? partsOf(d.market)[0]?.replace(STATE_END, '') : undefined;
  return market && townLike(market) ? [phrase(market)] : [];
};
/** The same, and "Cleveland" for "Cleveland MSA". */
const marketTowns = (d: Deal): string[] => marketAsWritten(d).flatMap((t) => [t, t.replace(/ msa$/, '')]);

/**
 * Towns the snapshot confirms: the part before the state in an owned property's name or a public deal's
 * address, and market fields. Deal titles teach nothing, public ones included, because one public building
 * ("4410 Sample Rd — Kestrel Park") would make its confidential sibling's name a town. Nor does a confidential
 * deal's address ("4410 Sample Rd (Kestrel)"). Every looser rule tried lost some deal's name (2026-12-24 reviews).
 */
export function knownTowns(snapshot: PortfolioSnapshot): Set<string> {
  const addresses = [...(snapshot.properties ?? []).map((p) => p.name), ...snapshot.deals.filter((d) => !d.confidential).map((d) => d.location ?? '')];
  return new Set([...addresses.flatMap(townsAt), ...snapshot.deals.flatMap(marketTowns)]);
}

/**
 * Towns for reading a deal's everyday name out of its title (titleNames), which can refuse a question. Wider than
 * knownTowns: a town also counts last after a numbered street, and in a public deal's title. A market counts only as
 * written: read as "Cleveland", "Cleveland MSA" in a title hid the deal's name from this check (review 2026-12-25). Too many towns here
 * lose a name in a question; too few would refuse questions about a town.
 */
export function titleTowns(snapshot: PortfolioSnapshot): Set<string> {
  const at = (address: string | null | undefined): string[] => {
    const parts = partsOf(address ?? '').filter((x) => !isCounty(x));
    const last = parts.length - 1;
    return [...townsAt(parts.join(', ')), ...(last > 0 && !isState(parts[last]) && townLike(parts[last]!) && numberedStreet(parts[last - 1]) ? [phrase(parts[last]!)] : [])];
  };
  const open = snapshot.deals.filter((d) => !d.confidential);
  return new Set([
    ...(snapshot.properties ?? []).flatMap((p) => at(p.name)), ...open.flatMap((d) => at(d.location)), ...snapshot.deals.flatMap(marketAsWritten),
    ...open.flatMap((d) => at(d.name).filter((t) => t !== phrase(partsOf(d.name)[0] ?? ''))),
  ]);
}

/** The confirmed towns THIS deal uses as a town: before a state in its title or address, or its market. A deal
 *  called "Cambridge — Newtown, OH" keeps "Cambridge" though another property is in Cambridge. */
function townsOf(d: Deal, towns: ReadonlySet<string>): Set<string> {
  return new Set([...townsAt(d.name), ...townsAt(d.location ?? ''), ...marketTowns(d)].filter((t) => towns.has(t)));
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

/** What people put between the parts of a title: "A — B", "A- B", "A @ B", "A [B]", "A • B". */
const TITLE_SPLIT = /\s[-–—/]+\s|\s-+|-+\s|[–—―−|()[\]\n:;•@~]/;
const PICTURE = /(?![©®™])\p{Extended_Pictographic}\p{M}*/gu;
/** A title part made only of these says where a deal stands or who sent it: "LOI - Kestrel Ridge", "CBRE - Kestrel Ridge". */
const NOTE = new Set(('note loi psa om ic im dd uw nda dead active closed closing passed pass pursuing won lost hot new priority urgent draft confidential prospect pipeline under contract ' +
  'review offer bid bids tour off market on listed listing marketed hold watch sale lease leased leaseback package auction update revised vacant ' +
  'tract parcel lot phase building bldg').split(' '));
const isNote = (part: string): boolean => tokens(part).every((w) => NOTE.has(w) || /^\d/.test(w) || w.length === 1);
/** The whole part, because "Newmark Building" and "Wakefield" are names. */
const isBroker = (part: string): boolean => /^(?:cbre|jll|colliers|newmark|nai|cushman(?: (?:and )?wakefield)?|avison young|marcus (?:and )?millichap|lee (?:and )?associates)$/.test(phrase(part));
/** Ordinary words that also open a place: "Downtown Newtown", "Big Box Newtown". */
const ORDINARY = new Set('big box shop shops downtown uptown midtown historic airport brewery hub suburban urban rural river lake last mile grove'.split(' '));
/** "Grove City", "Eastern Shore": more likely a place than a deal's name. */
const PLACE_END = /\b(?:city|town|village|heights|springs|falls|beach|shore|county|township|hills|valley)$/i;
/** A size is not part of a name: "120,000 SF", "4.5 acres". */
const isSize = (part: string): boolean => /^[\d.]+\s*k?\s*(?:sf|sq\.? ?ft\.?|rsf|acres?|ac)\b/i.test(part);

/**
 * The deal's own name without its place: "Kestrel Center" for "Kestrel Center — Exampleville, OH", "Kestrel" for
 * "Project Kestrel". These may refuse a question (tools.ts namedIn), so nothing is shortened further here: "Kestrel"
 * for "Kestrel Center" is in shortDealNames. A part that is only common words ("Industrial") or only a confirmed
 * town is left out. `towns` is titleTowns. `location` is the deal's own address: the town before its state is a town
 * for this deal only, because a new deal is often the first one in its town.
 */
export function titleNames(name: string, towns: ReadonlySet<string>, location: string | null = null): string[] {
  const here = new Set(townsAt(location ?? ''));
  const distinct = (x: string): boolean => tokens(x).some((w) => telling(w) && !COMMON_NAME.has(w));
  const known = (x: string | undefined): boolean => x !== undefined && (towns.has(phrase(x)) || here.has(phrase(x)));
  /** Has a word that is more than a description: "Kestrel Ridge", not "Corporate Campus". */
  const own = (x: string): boolean => tokens(x).some((w) => telling(w) && !DESCRIPTOR.has(w) && !PLAIN.has(w) && !NOTE.has(w));
  /** Two such words: enough to stand as a name when no separator or confirmed town marks it off. */
  const several = (x: string): boolean => !PLACE_END.test(x) && tokens(x).filter((w) => own(w) && !ORDINARY.has(w)).length > 1;
  /** Only says whose or where: "Acme HQ", "Newtown Portfolio". The name is then in the next part. */
  const isLabel = (x: string): boolean => /\b(?:hq|headquarters)$/i.test(x) || known(tokens(x).filter((w) => !DESCRIPTOR.has(w)).join(' '));
  // Commas join a name ("Smith, Jones Portfolio") as often as they end one, so they split only before a town or street.
  const groups = name.replace(/(\d),(?=\d{3}(?!\d))/g, '$1').replace(/^\s*\*([^*]*)\*/, (_, x: string) => (isNote(x) ? '' : x)).replace(/\*/g, ' ').replace(PICTURE, ' | ').split(TITLE_SPLIT).filter((g) => g.trim()).map((g, i) => {
    let raw = g.split(',').map((x) => x.replace(/\s+/g, ' ').trim()).filter((x, j) => x !== '' && !(j > 0 && isSize(x)));
    const street = raw.findIndex((x, j) => j > 0 && numberedStreet(x));
    const had = raw.length;
    if (street > 0) raw = raw.slice(0, street);
    while (raw.length > 0 && ((had > 1 && isState(raw.at(-1))) || (raw.length + i > 1 && isCounty(raw.at(-1)!)))) raw.pop();
    let tail = street < 0 && raw.length < had;
    const end = raw.at(-1);
    if (end && STATE_END.test(end) && !/\d/.test(end)) { raw[raw.length - 1] = end.replace(STATE_END, ''); tail = true; }
    const town = raw.at(-1);
    // "Kestrel Ridge, Hilliard" where nothing confirms Hilliard: two words before it are a name on their own.
    if (raw.length > 1 && town && (known(town) || (townLike(town) && (tail || several(raw.slice(0, -1).join(', ')))))) { raw.pop(); tail = false; }
    // "Kestrel Ridge Exampleville OH", "Kestrel Ridge in Exampleville": the same place with no separator.
    const words = raw.join(', ').split(' ');
    for (const n of [3, 2, 1]) {
      const rest = words.slice(0, -n).join(' ').replace(/,?\s+(?:in|at|near)$/i, '').replace(/,$/, '');
      const place = words.slice(-n).join(' ');
      if (words.length > n && known(place) && several(rest) && (tail || here.has(phrase(place)))) { raw = [rest]; tail = false; break; }
    }
    const text = raw.join(', ');
    // A lone part before a state may be the town or, when the title opens with the town, the name.
    return { text: text.replace(ALIAS, ''), town: raw.length === 1 && known(text), maybe: raw.length === 1 && tail && townLike(text), alias: ALIAS.test(text) };
  });
  const all = groups.filter((g) => distinct(g.text));
  const said = all.some((g) => !isNote(g.text)) ? all.filter((g) => !isNote(g.text)) : all;
  const usable = said.some((g) => !isBroker(g.text) && !g.town) ? said.filter((g) => !isBroker(g.text)) : said;
  const others = usable.filter((g) => !g.town);
  const sure = others.filter((g) => !g.maybe);
  const isNamed = (x: string): boolean => tokens(x).some((w) => PLACE_NOUN.has(w) || PROPERTY_NOUN.has(w));
  let pick = sure.filter((g, i) => i === 0 || g.alias || isNamed(g.text) || (several(g.text) && isLabel(sure[i - 1]!.text)) || numberedStreet(sure[i - 1]!.text));
  // Nothing certain but a street or a town: the uncertain part is then the only name there is.
  if (pick.every((g) => numberedStreet(g.text)) && (pick.length > 0 || groups[0]?.town || groups[0]?.maybe)) pick = [...pick, ...others.filter((g) => g.maybe)];
  if (pick.length === 0 && groups[0]?.town && groups.slice(1).some((g) => g.town)) pick = usable.slice(0, 1);
  // "Kestrel Ridge & Falcon Point" is asked about by either name, and "&" is also typed "and".
  const pair = (x: string): string[] => (/[&+]/.test(x) ? [x.replace(/\s*[&+]\s*/g, ' and '), ...(x.split(/\s*[&+]\s*/).every(several) ? x.split(/\s*[&+]\s*/) : [])] : []);
  const terms = pick.flatMap((g) => [g.text, ...pair(g.text), g.text.replace(/^project\s+/i, '').replace(/,?\s+(?:llc|lp|inc|corp|co)\.?$/i, '')]);
  const out = [...new Set(terms)].filter((x) => x !== name && distinct(x));
  if (out.length > 0) return out;
  // No distinct word ("Route 50 Flex", "GE Building", "Southwest Business Park"): the whole phrase, exactly.
  const first = groups.find((g) => !g.town)?.text ?? '';
  const words = tokens(first);
  if (first !== name && INITIALS.test(first) && !GENERIC.has(words[0]!) && !isState(first)) return [first]; // "GE — Exampleville, OH"
  return first !== name && words.length > 1 && !words.every((w, i) => KIND.has(w) || (w === 'park' && KIND.has(words[i - 1] ?? ''))) ? [first] : [];
}

/**
 * Names shortened from the title: "Kestrel" for "Kestrel Commerce Center", "Kestrel Ridge" for "Kestrel Ridge
 * Center". Only to HIDE a row or detail (tools.ts mentions, noteMentions): these are often ordinary words, so they
 * must never refuse a question, the history or a document passage (Gabriel, 2026-12-24). A part that is only common
 * words ("Industrial") or only the deal's town is left out: it would withhold unrelated text. `confirmed` is knownTowns.
 */
export function shortDealNames(d: Deal, confirmed: ReadonlySet<string>): string[] {
  const distinct = (x: string): boolean => {
    const t = tokens(x);
    return t.some((w) => telling(w) && !COMMON_NAME.has(w) && !QUALIFIER.has(w)) || (t.some((w) => QUALIFIER.has(w)) && t.some((w) => PLACE_NOUN.has(w)));
  };
  const towns = townsOf(d, confirmed);
  const here = new Set([...towns, ...townsAt(d.location ?? '')]);
  // Commas join a name ("Smith, Jones Portfolio") as often as they end one, so they split only before a town or street.
  const groups = d.name.replace(PICTURE, ' | ').split(TITLE_SPLIT).filter((g) => g.trim()).flatMap((g, i) => {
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

/** Two capitals name a deal only when typed as capitals: "GE" is not in "Geneva" or "ge". */
const INITIALS = /^[A-Z]{2}$/;

/** Does the text use one of these names as words? For questions, so it stays narrow. "Ash" is in "the Ash deal" and "Ash's roof", not in "cash". */
export function usesName(text: string | null | undefined, names: readonly string[]): boolean {
  if (!text || names.length === 0) return false;
  const t = tokens(text);
  const hay = ` ${t.join(' ')} `;
  return names.some((n) => {
    if (INITIALS.test(n)) return text.split(/[^\p{L}\p{N}]+/u).includes(n);
    const p = phrase(n);
    const compact = p.replace(/ /g, '');
    return p !== '' && (hay.includes(` ${p} `) || hay.includes(` ${p}s `) || t.some((w) => w === compact || (compact.length >= 8 && w.startsWith(compact)))); // "kestrelridgeoffer.pdf"
  });
}

/** usesName, reading more: only to HIDE a row or detail. A name of six letters or more also counts inside a run-together word
 *  ("KestrelLOI.pdf"); a shorter one only as a word, so "Ash" is not in "cash". */
export function touchesName(text: string | null | undefined, names: readonly string[]): boolean {
  if (!text || names.length === 0) return false;
  if (usesName(text, names)) return true;
  const spaced = text.replace(/%[0-9a-f]{2}|\p{Cf}/giu, ' ').replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2');
  const read = [...new Set([text, spaced])].map(tokens);
  return names.some((n) => {
    if (INITIALS.test(n)) return false; // only as usesName reads them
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
  /** For a LABEL filed under an owned property that can share its street with a deal. With the property's own number
   *  in front, only the words the property does not have can point elsewhere; a direction or suffix it does not
   *  have, with the deal's exact number and street, also counts. */
  label: (text: string, own: readonly (string | null)[]) => boolean;
  /** For PROSE, where a lone shared number or word is usually chance: the exact number and street, a shared
   *  number plus a shared word, two shared numbers ("29000 US 50"), or a shared word used as a place
   *  ("Sample Rd", "the Sample industrial building"). */
  prose: (text: string | null) => boolean;
  /** For a QUESTION or a document: the exact number (or one in the deal's range) and street, or the street with a
   *  suffix ("the Sample Rd deal"). An address or street that `shared` texts (owned properties, public deals) also
   *  have does not count; a town or building name of theirs is not a street. `question` (the default) also lets
   *  ordinary wording through ("our 5 main tenants" is not 5 Main St); documents and typed names are read strictly. */
  spoken: (text: string, shared: readonly string[], question?: boolean) => boolean;
}

const SAME: Record<string, string> = Object.fromEntries(('road rd,street st,avenue ave av,drive dr,boulevard blvd,parkway pkwy,lane ln,court ct,place pl,circle cir,terrace ter,trail trl,square sq,' +
  'alley aly,crossing xing,plaza plz,cove cv,turnpike tpke,expressway expy,freeway fwy,highway hwy,building buildings bldg bldgs,suite ste,unit units,lot lots,' +
  'n north,s south,e east,w west,ne northeast,nw northwest,se southeast,sw southwest').split(',').flatMap((g) => g.split(' ').map((w) => [w, g.split(' ')[0]!])));
/** One key for the spellings of one label: "Bldg 2, 20 N Beta Road" and "Building 2 - 20 North Beta Rd." */
export const labelKey = (label: string): string => tokens(label).map((w) => SAME[w] ?? w).join(' ');

/** `names` is what can be read as the street's name, run together: "branch" and "redbranch" for "9050 Red Branch Rd". */
interface Street { names: string[]; full: string; suffix: string; plural: boolean; verb: boolean; cue: boolean }
/** Common words that are part of a street's name when a suffix follows: "Kestrel Industrial Pkwy", "Kestrel Business Park Dr". */
const NAME_PART = new Set('industrial flex warehouse business park center centre'.split(' '));
/** With one of these before it and one of TAKES after it a street type is a verb: "Does industrial drive our returns?" */
const HELPER = new Set('does do did can could will would should may might'.split(' '));
const TAKES = new Set('our my the more most up down higher returns growth demand'.split(' '));
/** Streets in one address part: the words before a suffix, with Mount and Saint folded. */
const streetsIn = (t: string[]): Street[] => t.flatMap((last, i) => {
  if (last.length < 2 || isNumber(last) || !isSuffix(t, i + 1)) return [];
  let from = i;
  while (streetName(t[from - 1]) || NAME_PART.has(t[from - 1] ?? '')) from--;
  if (LEAD.has(t[from - 1] ?? '')) from--;
  const names = Array.from({ length: i - from + 1 }, (_, k) => fold(t.slice(i - k, i + 1).join('')));
  return [{ names, full: names.at(-1)!, suffix: suffixAt(t, i + 1), plural: t[i + 1]!.endsWith('s'), verb: t.slice(Math.max(0, from - 1), i).some((w) => HELPER.has(w)) && TAKES.has(t[i + 2] ?? ''), cue: ADDRESS_CUE.has(t[i + 2] ?? '') }];
});

/** Street types that are also everyday words. "How does Easton run?" is not about Easton Rd. */
const EVERYDAY_TYPE = new Set('run way place row path loop square'.split(' '));
const VERB_TYPE = new Set('drive run way place row loop path court circle square'.split(' '));
/** Can a street in this text be this street of a deal? In a question, not when the words are more likely ordinary ones. */
function sameStreet(asked: Street, deal: Street, question: boolean): boolean {
  const name = deal.names.filter((n) => asked.names.includes(n));
  if (name.length === 0) return false;
  if (!question || asked.cue) return true;
  const common = name.every((n) => COMMON_STREET.has(n));
  // "which market drives NOI", "does Easton drive our returns" (Easton Rd). Otherwise it is the street: "When will Sample Drive close?"
  if ((common || asked.suffix !== deal.suffix) && VERB_TYPE.has(asked.suffix) && (asked.plural || asked.verb)) return false;
  return asked.suffix === deal.suffix || (!EVERYDAY_TYPE.has(asked.suffix) && !common);
}

const COMPASS: Record<string, string> = { n: 'north', s: 'south', e: 'east', w: 'west', ne: 'northeast', nw: 'northwest', se: 'southeast', sw: 'southwest' };
/** "W Sample Rd" as "Westsample Rd", because some street names open with a direction and are typed either way. */
const joined = (t: string[]): string[] => {
  const out: string[] = [];
  for (let i = 0; i < t.length; i++) {
    if (DIRECTION.has(t[i]!) && streetName(t[i + 1])) out.push((COMPASS[t[i]!] ?? t[i]!) + t[++i]!);
    else out.push(t[i]!);
  }
  return out;
};
/** An address or text read as typed and with its directions joined on. Only one side is ever read joined: with both,
 *  "N Sample" and "S Sample" would become two streets where the rest of this file sees one. */
interface Reading<T> { typed: T; joined: T | null }
function read<T>(t: string[], how: (t: string[]) => T): Reading<T> {
  const j = joined(t);
  return { typed: how(t), joined: j.length === t.length ? null : how(j) };
}
const either = <A, B>(text: Reading<A>, deal: Reading<B>, match: (a: A, b: B) => boolean): boolean =>
  match(text.typed, deal.typed) || (text.joined !== null && match(text.joined, deal.typed)) || (deal.joined !== null && match(text.typed, deal.joined));

/** Reads the confidential deals once; build one per tool call. */
export function streetMatcher(snapshot: PortfolioSnapshot): StreetMatcher {
  const towns = knownTowns(snapshot);
  const openTowns = titleTowns(snapshot);
  const deals = snapshot.deals.filter((d) => d.confidential).map((d) => {
    const mine = townsOf(d, towns);
    const parts = [...ownParts(d.name, mine), ...(d.shortName ? partsOf(d.shortName) : []), ...(d.location ? ownParts(d.location, mine) : [])].map(tokens);
    const each = parts.map(keys);
    return { words: new Set(each.flatMap((k) => [...k.words])), numbers: new Set(each.flatMap((k) => [...k.numbers])), places: parts.map((p) => ({ lines: read(p, lines), streets: read(p, streetsIn) })) };
  });
  type Known = (typeof deals)[number];
  const givesLine = (text: Reading<Scan>, d: Known, open: Line[] = [], asked = false): boolean => d.places.some((p) => either(text, p.lines, (a, b) => hasLine(a, b, open, asked)));
  const touches = (t: string[]): boolean => {
    const mine = keys(t);
    const text = read(t, scan);
    return deals.some((d) => shared(mine.words, d.words) > 0 || shared(mine.numbers, d.numbers) > 0 || givesLine(text, d));
  };
  return {
    address: (text) => text !== null && touches(tokens(text)),
    label: (text, own) => {
      const t = tokens(text);
      const mine = new Set(own.flatMap((x) => tokens(x ?? '')));
      if (!/^\d/.test(t[0] ?? '') || !mine.has(t[0]!)) return touches(t);
      const rest = t.filter((w) => !mine.has(w));
      return touches(rest) || (rest.some((w) => DIRECTION.has(w) || SUFFIX.has(w)) && deals.some((d) => givesLine(read(t, scan), d)));
    },
    spoken: (text, sharedTexts, question = true) => {
      if (deals.length === 0) return false;
      const t = tokens(text);
      const open = sharedTexts.flatMap((x) => partsOf(x).map(tokens));
      const openBoth = open.flatMap((x) => [x, joined(x)]);
      const openLines = openBoth.flatMap(lines);
      // "9 Sample, Exampleville" has no suffix, but its numbered street is a street all the same.
      const openStreets = [
        ...openBoth.flatMap(streetsIn),
        ...openLines.filter((l) => !l.suffixed).map((l) => ({ full: fold(l.words.filter((w) => !openTowns.has(w)).join('')), suffix: '' })),
      ].filter((o) => o.full !== '');
      const said = read(t, streetsIn);
      const spots = read(t, scan);
      // Excused when it ends with a shared street, unless the deal's own longer street says more ("Old Sample Rd"), or
      // the type of street written is the deal's and not the shared one's (Sample Rd against an owned Sample Ct).
      const excused = (x: Street, deal: Street[]): boolean =>
        openStreets.some((o) => x.full.endsWith(o.full) && !deal.some((y) => y.full.length > o.full.length && x.full.endsWith(y.full))
          && (o.suffix === '' || o.suffix === x.suffix || !deal.some((y) => y.suffix === x.suffix && sameStreet(x, y, question))));
      const onStreet = (mine: Street[], deal: Street[]): boolean => mine.some((x) => deal.some((y) => sameStreet(x, y, question)) && !excused(x, deal));
      return deals.some((d) => givesLine(spots, d, openLines, question) || d.places.some((p) => either(said, p.streets, onStreet)));
    },
    prose: (text) => {
      if (!text || deals.length === 0) return false;
      const t = tokens(text);
      const { words, numbers } = keys(t);
      for (const w of t) words.add(w);
      const asRead = read(t, scan);
      const placed = (i: number): boolean => PLACE_NOUN.has(t[i] ?? '') || (GENERIC.has(t[i] ?? '') && PLACE_NOUN.has(t[i + 1] ?? ''));
      return deals.some((d) => {
        const n = shared(numbers, d.numbers);
        return n >= 2 || (n === 1 && shared(words, d.words) > 0) || givesLine(asRead, d)
          || t.some((w, i) => (d.words.has(w) && placed(i + 1)) || (d.words.has(w + (t[i + 1] ?? '')) && placed(i + 2)));
      });
    },
  };
}

export const addressTouchesConfidential = (text: string | null, snapshot: PortfolioSnapshot): boolean => streetMatcher(snapshot).address(text);
export const proseTouchesConfidential = (text: string | null, snapshot: PortfolioSnapshot): boolean => streetMatcher(snapshot).prose(text);
