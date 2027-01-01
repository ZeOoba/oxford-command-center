/**
 * Ratified liquidity policy — the ONE import path for config/liquidity-policy.v1.json (mirrors the
 * governor single-source discipline in ./governor-constants; plan:
 * docs/superpowers/plans/2026-09-18-capital-deployable-capacity.md step 1). Runtime-agnostic, so the
 * client bundle and the Brain Server read the same parsed object. Fail-closed: a malformed or
 * missing field throws at import rather than silently running on a default.
 *
 * It carries the firm cash floor ($1.5M above all property-level reserves; added as code with Gabriel's
 * in-turn Invariant-4 approval 2026-11-02) and the reserve inputs of the deployable-capacity engine
 * (added with his in-turn approval 2026-12-31), all ratified by him 2026-09-18. Version 2 is version 1
 * (config/archive/liquidity-policy.v1.json) plus the reserve inputs. Kept OUT
 * of RATIFIED_GOVERNORS: it is not part of the capital_config GovernorSet / DB CHECK pair, so it
 * cannot move any DSCR/LTV boundary. NEVER change a value without Gabriel's permission.
 */
import { z } from 'zod';
import raw from '../../config/liquidity-policy.v1.json';

export const LiquidityPolicy = z
  .object({
    version: z.literal(2),
    ratifiedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    ratifiedBy: z.string().min(1),
    /** Firm cash floor (USD), held above all property-level reserves. */
    firmCashFloorUsd: z.number().finite().positive(),
    /** Operating reserve: months of a property's expenses. */
    operatingReserveMonths: z.number().finite().positive(),
    /** Debt-service reserve: months of principal and interest per levered property. */
    debtServiceReserveMonths: z.number().finite().positive(),
    /** Rollover reserve: leases ending within this many months. */
    rolloverHorizonMonths: z.number().int().positive(),
    /** Chance a tenant renews, until tenant-level scores feed it. */
    renewalProbabilityDefault: z.number().min(0).max(1),
    /** Months without rent when a tenant leaves. */
    downtimeMonths: z.number().finite().positive(),
    /** Placeholder, USD per SF. */
    tenantImprovementPerSfDefault: z.number().finite().nonnegative(),
    /** Placeholder, share of the first term's rent. */
    leasingCommissionPctDefault: z.number().min(0).max(1),
    /** Maturity set-aside: loans maturing within this many months. */
    maturityHorizonMonths: z.number().int().positive(),
    /** Weight of an LOI in the probability-weighted figure. It always counts in full in the hard figure. */
    loiWeight: z.number().min(0).max(1),
    notes: z.string().optional(),
  })
  .strict();
export type LiquidityPolicy = z.infer<typeof LiquidityPolicy>;

/** Parse a liquidity-policy document or throw — never returns a partial/defaulted policy. */
export function assertLiquidityPolicy(input: unknown): LiquidityPolicy {
  const r = LiquidityPolicy.safeParse(input);
  if (!r.success) throw new Error(`config/liquidity-policy.v1.json is invalid (fail closed): ${r.error.message}`);
  return r.data;
}

export const LIQUIDITY_POLICY: LiquidityPolicy = assertLiquidityPolicy(raw);
