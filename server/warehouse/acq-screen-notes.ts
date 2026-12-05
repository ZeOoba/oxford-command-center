// server/warehouse/acq-screen-notes.ts
//
// Parser for the two STAGE 3.5 display lines a screen packet (ora.acq-screen-packet/1) carries from
// acquisition-underwriting v4.68 onward (renumbered from v4.67; a v4.67 packet carries neither line):
//
//   notes.completion  'Inputs: 7 confirmed · 3 calculated · 4 estimated · 1 unknown — 47% confirmed'
//   notes.dataDrag    'Combined as scored: 48 · if unverified inputs came in at mid-range: 55 · data drag: 7 pts'
//
// DISPLAY ONLY. These values describe how much of a screen rests on confirmed data. They are shown on the
// deal card and must never feed scoring, grading, the verdict or the engine (acq-engine.ts / acquisition.ts).
//
// Exact port of the skill's own grammar and checks (acquisition-underwriting/scripts/screen_packet.py,
// parse_completion / parse_data_drag / _decision_block_rules, ora-skills e3d07d89):
//   - '|' is accepted in place of '·'; a hyphen or en dash in place of '—' before the percent;
//   - a number's sign may be a hyphen, U+2212 minus, en dash or plus; digits are ASCII only;
//   - the percent must equal confirmed / total rounded half up (1 of 8 = 13%); all-zero counts are invalid;
//   - the drag must equal mid-range minus as-scored within 0.05.
// Whitespace is Python's str whitespace set (what `\s` and str.strip() match there), not JavaScript's,
// so a line the skill's validator accepts parses here and one it rejects does not.

/** Python 3 `\s` / str.isspace() for str patterns (differs from JS `\s`: adds U+001C–U+001F and U+0085, drops U+FEFF). */
const WS = '[\\t\\n\\v\\f\\r\\u001c-\\u001f \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]';
const TRIM_RE = new RegExp(`^${WS}+|${WS}+$`, 'g');
const SEP = `${WS}*[·|]${WS}*`;
const COMPLETION_RE = new RegExp(
  `^Inputs:${WS}*([0-9]+) confirmed${SEP}([0-9]+) calculated${SEP}([0-9]+) estimated${SEP}([0-9]+) unknown${WS}*[—–-]${WS}*([0-9]+)% confirmed$`,
);
const NUM = '([+\\-−–]?[0-9]+(?:\\.[0-9]+)?)';
const DRAG_RE = new RegExp(
  `^Combined as scored:${WS}*${NUM}${SEP}if unverified inputs came in at mid-range:${WS}*${NUM}${SEP}data drag:${WS}*${NUM} pts?$`,
);

export interface ScreenCompletion {
  confirmed: number;
  calculated: number;
  estimated: number;
  unknown: number;
  /** Percent of inputs confirmed, as printed (an integer 0–100, half-up). */
  pctConfirmed: number;
}

export interface ScreenDataDrag {
  /** Combined score as scored. */
  asScored: number;
  /** Combined score if the unverified inputs came in at mid-range. */
  midRange: number;
  /** midRange − asScored, in points, as printed. */
  dragPts: number;
}

export type NoteParse<T> = { ok: true; value: T } | { ok: false; reason: string };

function pyStrip(text: string): string {
  return text.replace(TRIM_RE, '');
}

function toNumber(raw: string): number {
  return Number(raw.replaceAll('−', '-').replaceAll('–', '-'));
}

/** Half-up integer percent of a over total (total > 0): 1 of 8 = 13%. */
export function halfUpPercent(a: number, total: number): number {
  return Math.floor((200 * a + total) / (2 * total));
}

export function parseCompletion(text: unknown): NoteParse<ScreenCompletion> {
  const m = typeof text === 'string' ? COMPLETION_RE.exec(pyStrip(text)) : null;
  if (!m) {
    return { ok: false, reason: "notes.completion: expected 'Inputs: N confirmed · N calculated · N estimated · N unknown — P% confirmed'" };
  }
  const [confirmed, calculated, estimated, unknown, pctConfirmed] = m.slice(1, 6).map((g) => Number(g)) as [number, number, number, number, number];
  const total = confirmed + calculated + estimated + unknown;
  if (total === 0) return { ok: false, reason: 'notes.completion: counts are all zero' };
  const want = halfUpPercent(confirmed, total);
  if (pctConfirmed !== want) {
    return { ok: false, reason: `notes.completion: ${pctConfirmed}% does not match the counts (${confirmed} of ${total} = ${want}%)` };
  }
  return { ok: true, value: { confirmed, calculated, estimated, unknown, pctConfirmed } };
}

export function parseDataDrag(text: unknown): NoteParse<ScreenDataDrag> {
  const m = typeof text === 'string' ? DRAG_RE.exec(pyStrip(text)) : null;
  if (!m) {
    return { ok: false, reason: "notes.dataDrag: expected 'Combined as scored: X · if unverified inputs came in at mid-range: Y · data drag: Z pts'" };
  }
  const [asScored, midRange, dragPts] = m.slice(1, 4).map(toNumber) as [number, number, number];
  if (Math.abs(midRange - asScored - dragPts) > 0.05) {
    return { ok: false, reason: `notes.dataDrag: drag ${dragPts} is not mid-range ${midRange} minus as-scored ${asScored}` };
  }
  return { ok: true, value: { asScored, midRange, dragPts } };
}

export interface ScreenDataQuality {
  completion: ScreenCompletion | null;
  dataDrag: ScreenDataDrag | null;
  /** One reason per line that was present but did not parse (never a reason for an absent line). */
  problems: string[];
}

/**
 * Read both lines from a packet's notes. An absent line is null with no problem (packets older than v4.68
 * carry neither). A present line that does not parse is null WITH a problem — display-only data never
 * blocks a screen's import, it is just not shown.
 */
export function readScreenDataQuality(notes: Readonly<Record<string, string>> | undefined): ScreenDataQuality {
  const out: ScreenDataQuality = { completion: null, dataDrag: null, problems: [] };
  if (!notes) return out;
  if (Object.prototype.hasOwnProperty.call(notes, 'completion')) {
    const c = parseCompletion(notes['completion']);
    if (c.ok) out.completion = c.value;
    else out.problems.push(c.reason);
  }
  if (Object.prototype.hasOwnProperty.call(notes, 'dataDrag')) {
    const d = parseDataDrag(notes['dataDrag']);
    if (d.ok) out.dataDrag = d.value;
    else out.problems.push(d.reason);
  }
  return out;
}
