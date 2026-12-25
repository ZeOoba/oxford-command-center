// src/lib/money.ts
//
// Shared money coercion for the overlay numeric boundary. overlay.json is a user-/export-editable
// surface that bypasses Zod on the live path (CLAUDE.md §9), so a numeric value can arrive partial,
// negative, or currency-formatted from a hand-edit or a pasted QuickBooks/Excel/CSV export.
// coerceNonNegMoney normalizes any such value to a NON-NEGATIVE number — a real positive balance
// (incl. '$12,500', '1,200.00') survives; a credit / negative / accounting-parens / non-numeric
// value clamps to 0. It is the single source of truth used at every overlay numeric boundary
// (tenantArrears buckets, noiBudgets) AND as the in-memory backstop in src/analytics/conditions.ts,
// so the load path and the rule agree on exactly one coercion (no string/number asymmetry).

/** The number a money value states (sign kept), or null when it states none ('12,500 USD', a list, blank). */
export function parseMoney(v: unknown): number | null {
  if (typeof v !== 'number' && typeof v !== 'string') return null;
  const s = typeof v === 'string' ? v.replace(/[$,\s]/g, '').replace(/^\((.*)\)$/, '-$1') : v;
  const n = s === '' ? NaN : Number(s);
  return Number.isFinite(n) ? n : null;
}

/**
 * Whether a saved amount says one clear thing. Stricter than parseMoney, which strips commas and spaces
 * wherever they sit: '1.200,00' would read as 1.2, '$100 $200' as 100200 and '0x1F4' as 500. '12.500' is
 * refused too, because it may mean 12,500. A lone dash is an accounting zero.
 */
export function isClearAmount(v: unknown): boolean {
  if (typeof v !== 'string') return parseMoney(v) !== null;
  if (/^[\s$]*[-\u2013\u2014]\s*$/.test(v)) return true;
  if (/\$[^$]*\$/.test(v) || /^\D*[1-9]\d{0,2}\.\d{3}\D*$/.test(v)) return false;
  return parseMoney(v) !== null && /^[\s$(+-]*(\d+|\d{1,3}(,\d{3})+)?(\.\d*)?[\s$)]*$/.test(v);
}

/**
 * Coerce an arbitrary value to a non-negative number.
 * - number → itself if finite and > 0, else 0
 * - string → strip `$`, thousands separators and whitespace; accounting parens `(x)` → `-x`; then
 *   Number(); finite and > 0 → that number, else 0
 * - anything else → 0
 * Directional safety: errs toward 0 (dropping a credit/junk), never toward a spurious positive.
 */
export function coerceNonNegMoney(v: unknown): number {
  const n = parseMoney(v);
  return n !== null && n > 0 ? n : 0;
}
