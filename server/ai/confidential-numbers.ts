// server/ai/confidential-numbers.ts
//
// The numbers that give a confidential deal's address away: its house number and its route number. Read from the
// text as typed, because only the punctuation tells "$4,410" and "4,410 SF" from the 4410 of an address. A deal is
// matched on the number however the road is written (Gabriel, 2026-12-26): each review of a list of spellings
// found another one ("S.R. 37", "IN-37", "40 Highway").

/** Underscores join words in file names ("OM_Route_37.pdf") and count as letters to \b, so they become spaces. "4410's" keeps a mark after it, so
 *  "4410's square footage" is not read as an area. */
const plainText = (text: string): string => text.normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu, '').replace(/(\d)['’‘`]s\b/gi, '$1 . ').replace(/['’‘`]s\b/gi, ' ').replace(/_/g, ' ');

const STATES = 'alabama|arizona|arkansas|california|colorado|connecticut|delaware|florida|georgia|illinois|indiana|iowa|kansas|kentucky|louisiana|maryland|massachusetts|michigan|minnesota|' +
  'mississippi|missouri|nebraska|nevada|ohio|oklahoma|oregon|pennsylvania|tennessee|texas|virginia|washington|wisconsin';
const CODES = 'az|ar|ca|dc|fl|ga|il|ia|ks|ky|md|mi|mn|ms|mt|ne|nv|nh|nj|nm|ny|nc|nd|oh|ri|sc|sd|tn|tx|ut|vt|va|wa|wv|wi|wy';

/** What a number counts, so not a house number: "250 Unit Portfolio", "300 Tenant Flex". */
const COUNTED = /^[\s-]*(?:units|buildings|bldgs|(?:unit|building|bldg)(?!\s+(?:[a-z]|\d+)\b)|bays?|doors?|keys?|tenants?|docks?|leases?|years?|yrs?|months?|days?|k(?![\s-]?\d))\b/i;
const AREA = /^\s*-?(?:sf|sqft|rsf|sq(?!\.?\s*footage)|square(?!\s*footage)|ft|feet|foot|acres?)\b/i;
/** "4410 Bay Rd", "4410 Square Lake Rd": the counting word is the street's own name. */
const STREET_AHEAD = /^[a-z]?(?:\s+(?!(?:on|at|in|of|near|along)\b)[a-z][a-z.]*){1,3}?\s+(?:rd|road|st|street|ave|avenue|blvd|boulevard|dr|drive|ln|lane|ct|court|pike|pkwy|parkway|hwy|highway|way|cir|circle|pl|place|ter|terrace|trl|trail|run|loop|crossing|xing|square|plaza|cove|row|path|bend|pass|point|trace|meadows?)\b/i;
/** A state before five digits is a ZIP. Not IN, OR, ME, HI or OK, which are words in "WHAT IS IN 14410". */
const ZIP_BEFORE = new RegExp(`\\b(?:${`${CODES}|al|ak|co|ct|de|id|la|ma|mo|pa`.toUpperCase()})\\.?\\s+$`);

interface Said { n: number; before: string; after: string }
/** Numbers of three to five digits that can be a house number. Not a price, a share, an area, part of a longer
 *  number, a phone number, a ZIP, a suite, or a year: those need the street beside them (streetMatcher). */
function said(text: string, address: boolean): Said[] {
  return [...text.matchAll(/(?<!\d)\d{3,5}(?!\d)/g)].flatMap((m) => {
    const digits = m[0];
    const before = text.slice(Math.max(0, m.index - 40), m.index);
    const after = text.slice(m.index + digits.length, m.index + digits.length + 80);
    const partOfLonger = /\d\.$/.test(before) || /^\.\d/.test(after) || (digits.length === 3 && (/(?<!\d)\d{1,3},$/.test(before) || /^,\d{3}(?!\d)/.test(after)));
    const phone = /\d{3}\)?[-.\s]\s?\d{3}[-.]$/.test(before) || /^\)?[-.\s]\s?\d{3}[-.]\d{4}(?!\d)/.test(after) || (/\d{3}\)?[-.\s]$/.test(before) && /^[-.]\d{4}(?!\d)/.test(after) && digits.length === 3);
    if (/\$\s?$/.test(before) || partOfLonger || phone || /^\s?%(?![0-9a-f]{2})/i.test(after) || /^(?:19|20)\d\d$/.test(digits)
      || (AREA.test(after) && !(address && STREET_AHEAD.test(after)))
      || /\b(?:suite|ste|unit|apt)\.?\s*$/i.test(before) || (digits.length === 5 && ZIP_BEFORE.test(before))) return [];
    return [{ n: Number(digits), before, after }];
  });
}

/** Every number in a question or document that can be a house number. */
export const saidNumbers = (text: string): number[] => said(plainText(text), false).map((x) => x.n);

/** The house numbers in a deal's title or address: a number that opens a part and has words after it ("4410 M-37",
 *  "4400 & 4410 Sample Rd"), or one the street reading already took as a house number (`read`). */
export const houseNumbers = (text: string, read: readonly number[]): number[] =>
  said(plainText(text), true).filter(({ n, before, after }) => (!COUNTED.test(after) || STREET_AHEAD.test(after))
    && (read.includes(n) || (/(?:^|[—–,(|:;/&#\n]|\s-|\d[a-z]?\s?-|\band|\bto)\s*$/i.test(before) && /^[a-z]?(?:[\s,&/–-]|and\b|or\b|to\b|\d+[a-z]?\b)*\s[a-z]/i.test(after)))).map((x) => x.n);

const ROAD = /\b(?:us|sr|cr|sh|routes?|rtes?|rts?|highways?|hwys?|interstates?)$/i;
const STATE_ROAD = new RegExp(`\\b(?:${STATES}|state|county|${CODES})$`, 'i');
/** Also ordinary words or initials, so only in capitals or with a hyphen: "IN 37", "in-37", "M-37", "I-37". */
const SHORT_ROAD = /\b(?:in|or|me|hi|ok|m|k|i|ct|co|de|la|al|ak|id|ma|mo|pa)$/i;
/** What can stand between the road word and its number: "Route No. 37", "US Business 37", "Routes 9, 13 & 37", "State Rd 37". */
const BETWEEN = /(?:[\s\-/&,.#]|\b(?:no|nos|number|business|bus|alt|alternate|bypass|truck|old|and|or|n|s|e|w|north|south|east|west|roads?|rds?|\d{1,4}))$/i;
const ENDS_PART = /^\s*(?:$|[,;\n/&]|-\s|(?:n|s|e|w|north|south|east|west)\b)/i;
/** After a state: an optional "Road", then any numbers listed before this one ("State Roads 9 and 37", "OH-9/37"). */
const STATE_GAP = /^[\s.,#-]*(?:(?:roads?|rds?)\b[\s.,#]*)?(?:nos?\b[\s.]*)?(?:\d{1,4}(?:[\s,/&-]|\band\b|\bor\b)+)*$/i;
/** "Ohio 10-Building Portfolio", "Phase I 5 Buildings": a count, not a route. "4410 OH 37 Building" is on a route. */
const COUNT_AFTER_STATE = new RegExp(`((?<!\\d[a-z]?\\s)\\b(?:${STATES}|${CODES}|in|or|me|hi|ok|(?<=phase\\s)i|ct|co|de|la|al|ak|id|ma|mo|pa)\\s+)\\d{1,4}(?=-(?:unit|building|bldg|bay|tenant|door|dock|year)|\\s+(?:units|buildings|bldgs|bays|tenants|doors|docks|years|(?:unit|building|bldg|bay|tenant)\\s+(?:portfolio|package))\\b)`, 'gi');

/** A deal's own title or address without the counts a state name makes look like routes. */
export const withoutCounts = (text: string): string => plainText(text).replace(COUNT_AFTER_STATE, '$1');

/** The numbers of the roads a text names, in any spelling. In a deal's `own` title or address a bracket is not read
 *  through ("Exampleville, OH (55 units)"). In an `excuse`, an owned or public name, neither is a long dash, and a state
 *  name before a number needs a hyphen, or a number that ends its part. */
export function routeNumbers(text: string, from: 'said' | 'own' | 'excuse' = 'said'): number[] {
  const strict = from === 'excuse';
  const t = plainText(text).replace(strict ? /[–—]/g : /\s[–—]\s/g, from === 'said' ? '-' : ';').replace(/[;|:()[\]{}]/g, from === 'said' ? '-' : ';').replace(/\p{Pd}/gu, '-').replace(/[^\p{L}\p{N}\s$%.,;/&#-]/gu, ' ')
    .replace(/\b(?:(u)\.?\s?(s)|(s)\.?\s?([rh])|(c)\.?\s?(r))\b\.?(?=[\s,-]*(?:(?:route|rte?|hwy|highway|no|business|bus|alt)\b\.?[\s,-]*)*\d)/gi, (m) => `${m.replace(/[^a-z]/gi, '')} `);
  return [...t.matchAll(/(?<!\d|\$)\d{1,4}(?!\d|\s?%)/g)].flatMap((m) => {
    const after = t.slice(m.index + m[0].length, m.index + m[0].length + 60);
    const n = Number(m[0]);
    const before = t.slice(Math.max(0, m.index - 160), m.index);
    const decimal = /\d[.,]$/.test(before) || /^[.,]\d/.test(after);
    if (!decimal && /^(?:[\s,/&-]|\band\b|\bor\b|\b\d{1,4}\b)*\b(?:highway|hwy)s?\b(?![\s-]*\d)/i.test(after) && !(strict && /(?:highway|hwy)s?\s+[a-z]/i.test(after))) return [n]; // "40 Highway", "9 and 40 Highway"
    let head = before;
    for (let x = head.replace(BETWEEN, ''); x !== head; x = head.replace(BETWEEN, '')) {
      if (ROAD.test(head)) break;
      head = x;
    }
    if (ROAD.test(head)) return [n];
    if (decimal) return [];
    const gap = before.slice(head.length);
    const road = /^[\s.]*(?:road|rd)s?\b/i.test(gap);
    if (/\b(?:st|co)$/i.test(head) && road) return [n]; // "St. Rd. 37", "Co. Rd. 37"
    const hyphen = /^-?\d*$/.test(gap) || gap.startsWith('-'); // or joined: "m37"
    const short = SHORT_ROAD.exec(head)?.[0];
    if (!STATE_ROAD.test(head) && (short === undefined || (short !== short.toUpperCase() && !hyphen))) return [];
    if (!STATE_GAP.test(gap) || (!road && !hyphen && /^(?:19|20)\d\d$/.test(m[0]))) return []; // "Ohio 2026 taxes"
    return !strict || road || hyphen || ENDS_PART.test(after) ? [n] : [];
  });
}
