// src/modules/acquisitions/screen-data-quality.ts
//
// Deal-card chips for the screen packet's display-only completion and data-drag lines
// (acquisition-underwriting v4.68+; GET /acq/intel RankedCandidate.screenDataQuality).
import type { RankedCandidate } from '@contracts/acquisition';
import type { TierChip } from '@/primitives/TierBoard';

/** A data drag at or above this many points shows as a warning on the card. */
export const DATA_DRAG_WARN_PTS = 10;

/**
 * DISPLAY ONLY: the latest screen packet's completion and data-drag lines (acquisition-underwriting v4.68+).
 * Nothing here feeds the score, tier, verdict or sort. No screen data (older packets) ⇒ no chips.
 */
export function screenDataQualityChips(sdq: RankedCandidate['screenDataQuality']): TierChip[] {
  if (!sdq) return [];
  const src = `Screen ${sdq.screenedAt} · ${sdq.skillVersion}`;
  const chips: TierChip[] = [];
  const c = sdq.completion;
  if (c) {
    chips.push({
      label: `${c.pctConfirmed}% confirmed`,
      tone: 'neutral',
      title: `Inputs: ${c.confirmed} confirmed · ${c.calculated} calculated · ${c.estimated} estimated · ${c.unknown} unknown (${src})`,
    });
  }
  const d = sdq.dataDrag;
  if (d) {
    const pts = String(d.dragPts).replace('-', '−');
    chips.push({
      label: `Drag ${pts} pts`,
      tone: d.dragPts >= DATA_DRAG_WARN_PTS ? 'amber' : 'neutral',
      title: `Combined as scored ${d.asScored}; ${d.midRange} if unverified inputs came in at mid-range (${src})`,
    });
  }
  return chips;
}
