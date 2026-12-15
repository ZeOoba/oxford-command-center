// server/ar/net-credits.ts
//
// One rule for credits in the Excel exports. Within a bucket a credit offsets that bucket's charges, so a
// charge and its reversal cancel out. What is left over pays the tenant's oldest debt first. A credit is
// usually recent while the charge it pays is old, so clamping each bucket at 0 on its own would drop the
// credit and overstate the balance. The PDF parsers (ar-aging.ts) still clamp.
//
// Credits are netted within one tenant block. One unit's credit does not reduce another unit's debt, and a
// credit left over after the debt is paid is dropped: a balance is never negative.

/** `buckets` are signed sums, oldest first. Returns them in the same order, none negative, to the cent. */
export function netCredits(buckets: readonly number[]): number[] {
  // Round half away from zero, so a charge and an equal credit always cancel; a value too large to count
  // in cents counts as 0, like any other non-finite amount.
  const cents = buckets.map((b) => {
    const c = Math.sign(b) * Math.round(Math.abs(b) * 100);
    return Number.isFinite(c) ? c : 0;
  });
  let credit = cents.reduce((sum, c) => sum + Math.max(0, -c), 0);
  return cents.map((c) => {
    const owed = Math.max(0, c);
    const applied = Math.min(owed, credit);
    credit -= applied;
    return (owed - applied) / 100;
  });
}
