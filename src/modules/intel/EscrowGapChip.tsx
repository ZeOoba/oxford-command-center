// src/modules/intel/EscrowGapChip.tsx
//
// The one rendering of an EscrowGap. The text may wrap: Badge is nowrap and the KPI card hides
// overflow, so an unwrapped chip would be clipped on a narrow tile.
import { Badge } from '@/primitives/Badge';
import type { EscrowGap } from './escrow-gap';

export function EscrowGapChip({ gap }: { gap: EscrowGap }) {
  return (
    <span title={gap.title} className="min-w-0">
      <Badge tone="amber">
        <span className="whitespace-normal">{gap.text}</span>
        <span className="sr-only">. {gap.title}</span>
      </Badge>
    </span>
  );
}
