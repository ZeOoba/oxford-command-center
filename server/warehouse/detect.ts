// server/warehouse/detect.ts

/** Filename token -> property_master id (staged-corpus aliases, audited 2026-06-12). */
export const PROPERTY_ALIASES: Record<string, string> = {
  '1100 rarig': '1100-rarig-ave-columbus-oh',
  '1851 south club solar': '1851-s-club-solar',
  '1851 s club solar': '1851-s-club-solar',
  '1900 broadway': '1900-n-broadway-baltimore-md',
  '29000 info lane': '29000-information-lane-easton-md',
  '3034 westerville': '3034-westerville-rd-columbus-oh',
  '3540 e 5th': '3540-e-5th-ave-columbus-oh',
  '3883 livingston': '3875-3883-e-livingston-ave-columbus-oh',
  '55 new plant (egfllc)': '55-new-plant-ct-owings-mills-md',
  '55 new plant': '55-new-plant-ct-owings-mills-md',
  '9050 red branch': '9050-red-branch-rd-columbia-md',
  '9620 state 350': '9620-e-state-route-350-raytown-mo',
  'fvc': 'sepich-portfolio-columbus-oh-8-props',
  'fvc (sepich)': 'sepich-portfolio-columbus-oh-8-props',
  '2203-2207 northwood': '2203-2207-northwood-dr-salisbury-md',
  '2203 northwood': '2203-2207-northwood-dr-salisbury-md',
  '401 sunburst': '401-sunburst-hwy-cambridge-md',
  '7658 fishel': '7658-fishel-dr-n-dublin-oh',
};

export interface FilenameDetection {
  propertyId: string | null;
  propertyToken: string;
  year: number;
  grain: 'year' | 'ytd';
  format: 'xlsx' | 'xlsm' | 'csv' | 'pdf';
  confidence: number;
  /** Period range stated in the name ("1.1-12.31"), as month/day pairs; null for forms without one. */
  range: { startMonth: number; startDay: number; endMonth: number; endDay: number } | null;
  /** Source-system tag in the name ("Yardi", "Rentmanager", ...), as written; null for forms without one. */
  softwareTag: string | null;
}

// Forms: "P&L 2025 -- token.ext" | "P&L 2026 YTD -- token.ext" | "2025 P&L -- token.ext" | "2026 YTD P&L -- token.ext"
//        | "P&L 2025 1.1-12.31 Yardi -- token.ext" (period range + source-system tag; both optional, range first).
// The tag is an ALLOWLIST (Yardi|Rentmanager|Quickbooks|Appfolio), never any word: an open tag let "Q3", "Budget" or
// "December" through as a full-year file. A new system is added here on purpose, or its files are skipped (verify's committed floor trips).
const PATTERNS = [
  /^P&L\s+(?<year>20\d{2})(?:\s+(?<range>\d{1,2}\.\d{1,2}-\d{1,2}\.\d{1,2}))?(?<ytd>\s+YTD)?(?:\s+(?<tag>Yardi|Rentmanager|Quickbooks|Appfolio))?\s*--\s*(?<token>.+)\.(?<ext>xlsx|xlsm|csv|pdf)$/i,
  /^(?<year>20\d{2})(?<ytd>\s+YTD)?\s+P&L\s*--\s*(?<token>.+)\.(?<ext>xlsx|xlsm|csv|pdf)$/i,
];

const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]; // Feb = 29: the day is validated without a year

function parseRange(raw: string): NonNullable<FilenameDetection['range']> | null {
  const m = raw.match(/^(\d{1,2})\.(\d{1,2})-(\d{1,2})\.(\d{1,2})$/);
  if (!m) return null;
  const [startMonth, startDay, endMonth, endDay] = m.slice(1).map(Number) as [number, number, number, number];
  const ok = (mo: number, d: number): boolean => mo >= 1 && mo <= 12 && d >= 1 && d <= DAYS_IN_MONTH[mo - 1]!;
  if (!ok(startMonth, startDay) || !ok(endMonth, endDay)) return null;
  if (endMonth < startMonth || (endMonth === startMonth && endDay < startDay)) return null;
  return { startMonth, startDay, endMonth, endDay };
}

export function detectFromFilename(fileName: string): FilenameDetection | null {
  for (const re of PATTERNS) {
    const m = fileName.match(re);
    if (!m?.groups) continue;
    const token = m.groups['token']!.trim();
    const year = Number(m.groups['year']);
    const rawRange = m.groups['range'];
    const range = rawRange ? parseRange(rawRange) : null;
    // A malformed/impossible range is not a trustworthy P&L name: skip, never guess a grain. So is a range that does not
    // start on Jan 1 (a single month such as 12.1-12.31): neither 'year' nor a true year-to-date, and the 'ytd' grain would
    // let it win the YTD slot on a later end date and be compared against real YTD files. Skipped until a distinct grain exists.
    if (rawRange && (!range || range.startMonth !== 1 || range.startDay !== 1)) return null;
    // grain = 'year' ONLY for a whole calendar year (no YTD flag; a stated range must be exactly 1.1-12.31). Any other
    // stated range (1.1-11.30, a single month 12.1-12.31) is a partial period and must never feed full-year comparisons.
    const fullYear = !range || (range.startMonth === 1 && range.startDay === 1 && range.endMonth === 12 && range.endDay === 31);
    const grain = m.groups['ytd'] || !fullYear ? 'ytd' as const : 'year' as const;
    const ext = m.groups['ext']!.toLowerCase() as FilenameDetection['format'];
    // Collapse spaces around hyphens before alias lookup: AppFolio-named files carry a
    // stray space ("2203 -2207 Northwood") that must still hit "2203-2207 northwood".
    const normalized = token.toLowerCase().replace(/\s*-\s*/g, '-');
    const propertyId = PROPERTY_ALIASES[normalized] ?? null;
    return {
      propertyId, propertyToken: token, year, grain, format: ext,
      confidence: propertyId ? 0.95 : 0.4,
      range, softwareTag: m.groups['tag'] ?? null,
    };
  }
  return null; // not a P&L filename (leases, misc) — skip gracefully
}
