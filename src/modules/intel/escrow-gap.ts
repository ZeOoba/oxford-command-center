// src/modules/intel/escrow-gap.ts
//
// Warning for ledger NOI at a property whose lender pays tax and insurance from escrow. Escrow
// funding is never opex (ruling 2026-06-12), so when the bill itself is not in the books that NOI is
// too high. Labels only: no figure is restated (Gabriel 2026-12-15 chose a warning, not an estimate).
import { fmtUsd, fmtUsdCompact } from '@analytics/index';
import type { PeriodMetrics } from './analytics-hooks';

export interface EscrowGap {
  /** Short chip text, e.g. "~$157K too high: escrow not counted". */
  text: string;
  /** Full explanation for the tooltip and screen readers. */
  title: string;
}

/**
 * The warning for an NOI built from `rows` (one row per property), or null when none has uncounted
 * escrow. `oxfordShare` weights each gap by ownership, to match an ownership-weighted NOI.
 */
export function escrowGap(rows: readonly PeriodMetrics[], { oxfordShare = false }: { oxfordShare?: boolean } = {}): EscrowGap | null {
  const hit = rows.filter((m) => (m.escrowNotInNoi ?? 0) > 0);
  if (hit.length === 0) return null;
  const total = hit.reduce((sum, m) => sum + m.escrowNotInNoi! * (oxfordShare ? m.ownershipPct : 1), 0);
  const names = [...new Set(hit.map((m) => m.propertyName ?? m.propertyId))].join(', ');
  return {
    text: `~${fmtUsdCompact(total)} too high: escrow not counted`,
    title:
      `${fmtUsd(total)}${oxfordShare ? ' (Oxford share)' : ''} of tax and insurance escrow payments is not in this NOI, ` +
      `beyond the tax and insurance costs already booked. The NOI is overstated by about that much. ` +
      `The figure is not adjusted. ${names}.`,
  };
}
