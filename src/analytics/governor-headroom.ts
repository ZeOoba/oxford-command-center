// src/analytics/governor-headroom.ts
//
// Headroom of the portfolio against its ratified governors, for the Overview KPI strip's bullet
// tiles (design review 2026-10-31 finding 9). Pure. Every figure is an aggregate of existing
// snapshot values — nothing is estimated — and a missing input yields null, never a placeholder.
//
// Breach semantics match the alert engine (conditions.ts): DSCR breaches strictly BELOW its floor,
// LTV strictly ABOVE its ceiling, cash strictly BELOW its floor. The boundary values themselves
// (GovernorSet / LIQUIDITY_POLICY) are passed in, never restated here.
import type { Property } from '@contracts/index';
import { isBalanceUnreadable } from './debt-basis';
import { isInvestmentProperty } from './property-basis';
import { dscrIncompleteRows, type IncompleteGovernorRow } from './governor-inputs';

export interface DscrHeadroom {
  /** Σ NOI / Σ annual debt service over levered investment properties (Oxford share, workbook). */
  portfolio: number | null;
  /** Lowest per-property workbook DSCR in the same levered set — the exact field the per-property
   *  DSCR alerts in conditions.ts read, so the tile and the alerts can never name different rows. A
   *  blank workbook DSCR is skipped here (as the alerts skip it) but still counts in `portfolio`.
   *  The set is id-sorted, so a tie resolves to the lowest id. */
  weakest: { id: string; name: string; dscr: number } | null;
  floor: number;
  leveredCount: number;
  /** Ids of the levered set `leveredCount` counts (levered + unknown-Debt-Service investment rows),
   *  id-sorted, so a caveat over "the levered properties" counts the same rows (refute wf_da5abccb-d31). */
  leveredIds: string[];
  breached: boolean;
  weakestBelowFloor: boolean;
  /** Investment rows whose blank workbook NOI or Debt Service cell makes the aggregate uncomputable
   *  (./governor-inputs dscrIncompleteRows). Non-empty ⇒ `portfolio` is null and `breached` false: the aggregate cannot be
   *  computed, so the tile is incomplete — never a placeholder pass or breach (audit 2026-11-12 HIGH #2). */
  incomplete: IncompleteGovernorRow[];
}

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

/**
 * Levered set: investment properties (residence excluded, ratified 2026-09-23) carrying positive
 * debt service. Affiliate-note properties STAY IN: the split basis ratified 2026-09-27
 * (./debt-basis header) keeps affiliate debt service in DSCR, since it is real cash out of the
 * property, and the per-property DSCR alerts in conditions.ts include them too. Only the LTV tile
 * (PortfolioKpis.ltv) excludes affiliate notes.
 */
export function dscrHeadroom(properties: readonly Property[], floor: number): DscrHeadroom {
  // Sorted by id so the float sums (and so a breach exactly at the floor) never depend on array order.
  const levered = properties
    .filter((p) => isInvestmentProperty(p) && finite(p.debtService) && p.debtService > 0 && finite(p.noi))
    .sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  const noi = levered.reduce((s, p) => s + p.noi, 0);
  const ds = levered.reduce((s, p) => s + p.debtService, 0);
  const incomplete = dscrIncompleteRows(properties.filter(isInvestmentProperty));
  const portfolio = incomplete.length === 0 && levered.length > 0 ? noi / ds : null;
  // A row whose Debt Service is unknown is still levered, and a typed workbook DSCR on it is
  // evidence: it counts and can be the weakest (refute wf_406ad3ef-7de: a known 1.10x row used to
  // vanish from the tile, which then named the wrong weakest property and dropped 'watch').
  const unknownDs = new Set(incomplete.filter((r) => r.fields.includes('debtService')).map((r) => r.id));
  const candidates = properties
    .filter((p) => isInvestmentProperty(p) && (levered.includes(p) || unknownDs.has(p.id)))
    .sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  let weakest: DscrHeadroom['weakest'] = null;
  for (const p of candidates) {
    if (finite(p.dscr) && (weakest === null || p.dscr < weakest.dscr)) weakest = { id: p.id, name: p.name, dscr: p.dscr };
  }
  return {
    portfolio,
    weakest,
    floor,
    leveredCount: candidates.length,
    leveredIds: candidates.map((p) => p.id),
    breached: portfolio !== null && portfolio < floor,
    weakestBelowFloor: weakest !== null && weakest.dscr < floor,
    incomplete,
  };
}

export interface LtvHeadroom {
  value: number | null;
  ceiling: number;
  breached: boolean;
}

/** Aggregate LTV (PortfolioKpis.ltv — third-party debt / Σ value) against the aggregate ceiling. */
export function ltvHeadroom(ltv: number | null, ceiling: number): LtvHeadroom {
  const value = finite(ltv) ? ltv : null;
  return { value, ceiling, breached: value !== null && value > ceiling };
}

export interface CashHeadroom {
  value: number | null;
  floor: number;
  /** value − floor; negative when below the floor. */
  cushion: number | null;
  breached: boolean;
}

/** Total cash (Cash Balances · total) against the firm cash floor. */
export function cashHeadroom(totalCash: number | null, floor: number): CashHeadroom {
  const value = finite(totalCash) ? totalCash : null;
  return { value, floor, cushion: value === null ? null : value - floor, breached: value !== null && value < floor };
}

/** The Cash Balances entity that is the firm's own account. */
export const FIRM_CASH_ENTITY = { id: 'oxford', name: 'Oxford' } as const;

/**
 * Firm cash — the balance the $1.5M floor (LIQUIDITY_POLICY.firmCashFloorUsd) governs.
 *
 * TARGET BASIS is the ratified (2026-09-18) sweepable-cash definition: JV entities pro-rata via
 * ownershipPct, excluding lender escrows / lockboxes. The snapshot cannot compute it exactly (Cash
 * Balances carries no escrow/lockbox split). ./deployable-capacity estimates it for Capital > Capacity,
 * net of reserves; this tile keeps the INTERIM PROXY (Gabriel, 2026-11-02), the "Oxford" Cash Balances
 * entity balance, until he moves it. The two can disagree, and Capacity says so. Matched exactly on id or trimmed name, never a substring ("Oxford Capital", "FIRM 13"
 * and property accounts are not firm cash). Returns null — unknown, never a breach and never OK —
 * when no entity or more than one matches, or the balance is blank, unreadable or non-finite.
 */
export function firmCashBalance(entities: readonly { readonly id: string; readonly entity: string; readonly currentBalance: number; readonly flags?: readonly { readonly issue: string }[] }[]): number | null {
  const hits = entities.filter((e) => e.id === FIRM_CASH_ENTITY.id || e.entity.trim() === FIRM_CASH_ENTITY.name);
  if (hits.length !== 1) return null;
  if (isBalanceUnreadable(hits[0]!)) return null;
  const bal = hits[0]!.currentBalance;
  return finite(bal) ? bal : null;
}
