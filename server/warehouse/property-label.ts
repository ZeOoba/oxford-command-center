// server/warehouse/property-label.ts
//
// Is a typed property label plainly about a different building than the property it is filed under? Register rows
// are filed by a word in the label ("Broadway"), so "7788 Broadway St" would land under an owned "1900 N Broadway".
// Only the street number is compared: it is the one part of an address that two spellings of it always share.

/** The leading street number or range: "3875-3883 E Main" is 3875 to 3883, "3875-83" the same. null when none. */
function streetNumber(text: string): [number, number] | null {
  const m = /^\s*#?(\d+)(?:\s*[-–—]\s*(\d+)(?![a-z\d]))?(?!\s*(?:bldgs?|buildings?|units?|suites?)\b)/i.exec(text);
  if (!m) return null;
  const lo = Number(m[1]);
  const end = m[2] === undefined ? lo : m[2].length < m[1]!.length ? Number(m[1]!.slice(0, -m[2].length) + m[2]) : Number(m[2]);
  return [lo, Math.max(lo, end)];
}

/** True when both carry a street number and the ranges do not overlap. `own` is the property's id, name or address. */
export function labelNumberConflicts(label: string, own: readonly (string | null)[]): boolean {
  const a = streetNumber(label);
  const mine = own.flatMap((t) => { const n = t === null ? null : streetNumber(t); return n ? [n] : []; });
  return a !== null && mine.length > 0 && !mine.some(([lo, hi]) => a[0] <= hi && a[1] >= lo);
}
