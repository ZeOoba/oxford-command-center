// src/contracts/acquisition.ts
//
// Acquisition Scorecard contract — the ONE shared shape imported by the platform engine
// (server/warehouse/acquisition.ts) and referenced as the numeric source of record by the Cowork
// `acquisition-underwriting` skill, so the two surfaces never re-derive scoring logic and never drift.
//
// Encodes Buy Box & Scorecard v1.0 (calibrated with Gabriel 2026-06-09). The answers to the §6 open
// calibration questions (2026-06-13-acquisition-scorecard-contract.md) are encoded as a PROPOSED ruleset
// (config/acquisition-ruleset.v1.proposed.json). Per CLAUDE.md Invariant 4 + the CAPITAL_CONFIG/INTEL_CONFIG
// ratified-vs-proposed discipline, the production engine is FAIL-CLOSED on a `proposed` ruleset: it will
// not emit a capital-allocation verdict until Gabriel ratifies. Nothing here is `ratified` until he signs.
import { z } from 'zod';
import { Confidence, DataQualityFlag } from './common';
import { RCT_ADDER_IDS, RCT_CONSTRUCTION_TYPES } from '../lib/rct-adjust';
import { EXIT_CAP_MAX, RATE_UNIT_MAX_EXCLUSIVE, UST10YR_MAX, UST10YR_MIN } from './acquisition-bounds';

/** Ruleset identity — both surfaces assert against it; bumped on any calibration change. */
export const RULESET_VERSION = '2.1.0' as const;

/** Ratification provenance (mirrors intel-config / CAPITAL_CONFIG ratified-vs-proposed). */
export const Ratification = z.enum(['ratified', 'proposed']);
export type Ratification = z.infer<typeof Ratification>;

/**
 * Replacement-Cost Table — versioned, ratified; the Basis floor + Basis score both divide by it.
 *
 * RCT v03 (ratified by Gabriel 2026-07-14) — supersedes replacement-cost.v1, which was a FLAT
 * firm-wide $125/$137.50/$150 with no per-market variation at all, sitting at roughly HALF true
 * all-in shallow-bay replacement cost. An understated replacement cost makes computed discounts
 * too small, so deals fail the floor: the old table made ORA TOO STRICT and passed on deals that
 * clear doctrine.
 *
 * `markets` is the per-market table (the authoritative shape). `psf` is retained as the
 * CONSERVATIVE FALLBACK used only when a deal's market is unknown or has no RCT row — it is set
 * to the CHEAPEST market to build in, which yields the STRICTEST floor. We never hand a deal a
 * looser floor because we failed to identify its market.
 *
 * The rctVersion is folded into inputsVersion, so bumping it correctly invalidates every score
 * cached under the old denominator. That is intended: those scores are stale, not merely old.
 */
export const RCT_VERSION = 'replacement-cost.v3.2' as const;

/** One market's all-in shallow-bay band. Basis floor and Basis score divide by `low`. */
export const MarketRct = z.object({
  low: z.number().positive(),
  point: z.number().positive(),
  high: z.number().positive(),
  /** Sourced C&W hard cost this row was built from — retained for the coherence check. */
  cwHardPsf: z.number().positive(),
  /** Neighbouring-metro stand-in ⇒ always DENOMINATOR-SENSITIVE pre-LOI. */
  proxy: z.boolean().default(false),
});
export type MarketRct = z.infer<typeof MarketRct>;

export const ReplacementCostTable = z.object({
  rctVersion: z.literal(RCT_VERSION),
  ratification: Ratification,
  ratifiedBy: z.string().nullable().default(null),
  ratifiedDate: z.string().nullable().default(null),
  basis: z.string(),
  /** CONSERVATIVE FALLBACK for unknown/uncovered markets — the cheapest-to-build row (strictest floor). */
  psf: z.object({ low: z.number().positive(), mid: z.number().positive(), high: z.number().positive() }),
  /** Per-market table, keyed by market name. Empty ⇒ every deal falls back to `psf`. Every row is the tilt-up baseline. */
  markets: z.record(z.string(), MarketRct).default({}),
  /** Construction-Type Multiplier Schedule (SKILL.md v4.37; every value [EST]). Applied to POINT before the adders. */
  constructionMultipliers: z.object({
    'tilt-precast': z.number().positive(),
    cmu: z.number().positive(),
    brick: z.number().positive(),
    hybrid: z.number().positive(),
    pemb: z.object({
      under20k: z.number().positive(),
      under40k: z.number().positive(),
      upTo50k: z.number().positive(),
      above50k: z.number().positive(),
    }),
    unknownCap: z.number().positive(),
  }),
  /** Adder schedule, $/SF added to the multiplied POINT (SKILL.md "Adder schedule"). */
  adders: z.object({
    'heavy-office': z.number().nonnegative(),
    'climate-controlled': z.number().nonnegative(),
    cranes: z.number().nonnegative(),
    esfr: z.number().nonnegative(),
    'excess-site-work': z.number().nonnegative(),
    'paving-lighting': z.number().nonnegative(),
  }),
})
  .refine(
    (t) => Object.values(t.markets).every((m) => m.point > m.cwHardPsf),
    'RCT coherence: every all-in POINT must exceed its C&W hard cost — all-in CONTAINS hard cost. (RCT v02 failed this in 5 of 9 markets.)',
  );
export type ReplacementCostTable = z.infer<typeof ReplacementCostTable>;

// ─── Identity enums ──────────────────────────────────────────────────────────────────────────
export const GateId = z.enum(['product', 'size-price', 'market', 'physical', 'flood', 'other-use']); // SKILL.md:25–30
export type GateId = z.infer<typeof GateId>;

export const FloorId = z.enum(['basis', 'yield', 'irr']); // SKILL.md:34–36
export type FloorId = z.infer<typeof FloorId>;

export const SubScore = z.enum(['market', 'asset', 'basis', 'risk']);
export type SubScore = z.infer<typeof SubScore>;

export const ScorecardCategoryId = z.enum([
  'basis', 'yield', 'product-physical', 'market-location', 'seller-motivation', 'tenancy-lease', 'value-add',
]);
export type ScorecardCategoryId = z.infer<typeof ScorecardCategoryId>;

export const ClusterTier = z.enum(['owned-submarket', 'established', 'entry', 'satellite', 'none']);
export type ClusterTier = z.infer<typeof ClusterTier>;

/**
 * Construction type (SKILL.md v4.37 Construction-Type Multiplier Schedule). Split 2026-11-12 from the pre-v4.37 lump
 * `block-tilt-brick`, which could not express the RCT multiplier: block, tilt-up and brick take different multipliers.
 * A stored or extracted legacy `block-tilt-brick` parses as `cmu` (Gabriel ruling 2026-11-12: the strictest of its
 * members short of PEMB). The Cat-3 construction score is unchanged by the split: tilt/CMU/brick take the
 * block-tilt-brick points, hybrid takes the mixed points.
 */
export const LEGACY_BLOCK_TILT_BRICK = 'block-tilt-brick' as const;
export const ConstructionType = z.preprocess(
  (v) => (v === LEGACY_BLOCK_TILT_BRICK ? 'cmu' : v),
  z.enum(RCT_CONSTRUCTION_TYPES),
);
export type ConstructionType = z.infer<typeof ConstructionType>;
export const RctAdder = z.enum(RCT_ADDER_IDS);
export type RctAdder = z.infer<typeof RctAdder>;

export const DdCriticalId = z.enum(['flood', 'zoning', 'roof', 'deferred-maintenance-capex']); // SKILL.md:69–75
export type DdCriticalId = z.infer<typeof DdCriticalId>;

// Ruling 5 (acquisition-underwriting SKILL.md, ratified 2026-06-09; engine alignment ratified by Gabriel in-turn
// 2026-11-20): a gate or floor breach is a FLAG, never a kill — only Gabriel kills a deal. A computable gate miss is
// GATE-FLAGGED, a computable floor miss (incl. the DSCR governor floor) FLOOR-FLAGGED; tier and verdict carry the same
// label, the composite is still scored, and a flagged deal is never BUY-eligible. 'KILLED' is LEGACY ONLY: rows
// persisted before 2026-11-20 may still carry it (until re-scored), so readers keep parsing it; the engine never emits it.

export const Tier = z.enum(['T1', 'T2', 'PASS', 'GATE-FLAGGED', 'FLOOR-FLAGGED', 'KILLED']);
export type Tier = z.infer<typeof Tier>;

export const Verdict = z.enum(['PURSUE', 'WATCH', 'PASS', 'GATE-FLAGGED', 'FLOOR-FLAGGED', 'KILLED']);
export type Verdict = z.infer<typeof Verdict>;

/** True for a Ruling 5 flag label or the legacy KILLED: a gate/floor breach, never BUY-eligible. */
export function isGateOrFloorBreach(v: string | null | undefined): boolean {
  return v === 'GATE-FLAGGED' || v === 'FLOOR-FLAGGED' || v === 'KILLED';
}

// ─── RULESET (single source of truth; imported by skill + engine) ──────────────────────────────

/** One of the seven calibrated scorecard categories. Points are RATIFIED structure — never tuned in code. */
export const ScorecardCategory = z.object({
  id: ScorecardCategoryId,
  label: z.string(),
  points: z.number().int().positive(),                       // base cap (SKILL.md:44–50)
  vacantPoints: z.number().int().nonnegative().nullable(),   // value-add 13 if vacant; tenancy-lease 0; else null
  subScore: SubScore,                                        // §2 fold-in target
  reallocatesToWhenVacant: z.enum(['value-add']).nullable(), // tenancy-lease → value-add (SKILL.md:49)
});
export type ScorecardCategory = z.infer<typeof ScorecardCategory>;

/** A size-banded clear-height minimum (SKILL.md:52–57). A NULL `clearHeightBands` array is the
 *  PENDING sentinel — the exact cutoffs were not transcribed into the platform spec and cannot be
 *  read in CI; the engine treats a null bands table as an incomplete ruleset (caps verdict at T2). */
export const ClearHeightBand = z.object({
  maxSf: z.number().positive(),        // upper SF bound of this size band
  idealClearFt: z.number().positive(), // full clear-height credit at/above this
});
export type ClearHeightBand = z.infer<typeof ClearHeightBand>;

export const AcquisitionRuleset = z.object({
  rulesetVersion: z.literal(RULESET_VERSION),
  ratification: Ratification,            // 'ratified' only after Gabriel signs the §7 decision list
  calibratedWith: z.string(),            // "Gabriel Goldberg 2026-06-09"
  skillVersion: z.string(),              // "acquisition-underwriting v4.45"
  sourceOfRecord: z.string(),            // SKILL.md path/citation
  ratifiedBy: z.string().nullable().default(null),   // who signed the ratification (Invariant 4 provenance)
  ratifiedDate: z.string().nullable().default(null), // ISO date of sign-off

  // STAGE 0 — gates (SKILL.md:23–30). Bounds, NOT governors.
  gates: z.object({
    sizePrice: z.object({
      singleAssetPriceMin: z.number().positive(),
      singleAssetPriceMax: z.number().positive(),
      portfolioPriceMax: z.number().positive(),
      maxSfPerBuilding: z.number().positive(), // strictly < this
    }),
    physical: z.object({ minClearHeightFt: z.number().positive() }),
    flood: z.object({ sfhaOnPadKills: z.boolean(), sfhaOnLandValuesAtZero: z.boolean() }),
    other: z.object({
      minGroundLeaseYearsRemaining: z.number().nonnegative(),
      maxEnvRemediationPctOfPrice: z.number().min(0).max(1),
    }),
    establishedClusters: z.array(z.string()),
    entryClusters: z.array(z.string()),
    satelliteMaxDriveMinutes: z.number().positive(),
  }),

  // STAGE 1 — floors (SKILL.md:32–38). NO score overrides a floor.
  floors: z.object({
    // VINTAGE RAMP (RCT v03, ratified 2026-07-14): the basis discount floor slides LINEARLY from
    // `basisDiscountMinPreMillennium` at/below basisVintageRampStartYear to
    // `basisDiscountMinPostMillennium` at/above basisVintageCutoffYear. Unknown vintage ⇒ the
    // STRICTER (pre) floor. This replaced a CLIFF, which was both a step function and calibrated to
    // the old understated denominator.
    // ⚠️ THE FLOOR % AND THE DENOMINATOR ARE A MATCHED PAIR — never move one without re-solving the
    // other. Against RCT v03 the legacy 25–30% floor would let a Columbus deal pay ~$160/SF and
    // "clear": every candidate in the buy-box passes. A floor that passes everything is not a floor.
    basisDiscountMinPostMillennium: z.number().min(0).max(1), // floor at/above cutoff (looser)
    basisDiscountMinPreMillennium: z.number().min(0).max(1),  // floor at/below ramp start (stricter)
    basisVintageRampStartYear: z.number().int().default(1995),
    basisVintageCutoffYear: z.number().int(),
    stabilizedYocFloorPct: z.number().min(0).max(1), // stabilized YoC must be STRICTLY above this (SKILL.md "YoC >8%")
    // IRR floor (ruleset 2.0.0, Gabriel in-turn 2026-11-12; SKILL.md v4.45 STAGE 1, v4.33 + v4.40): 10-yr UNLEVERED
    // IRR >= MAX(unleveredIrrFloorMin, UST + unleveredIrrUstSpread), + majorityVacantIrrPremium when MORE than
    // majorityVacantSfShare of the SF is vacant at close. Replaces the retired levered 5-yr/10-yr floor — levered IRR
    // is reported only. Deliberately above the 8% portfolio hurdle; never reconcile the two.
    unleveredIrrFloorMin: z.number().gt(0).max(1),
    unleveredIrrUstSpread: z.number().min(0).max(1),
    majorityVacantIrrPremium: z.number().min(0).max(1),
    majorityVacantSfShare: z.number().min(0).max(1),
    // Risk-tiered add-ons (ruleset 2.1.0; acquisition-underwriting STAGE 1 v4.53, (e) narrowed v4.60). They STACK on the
    // base and on the majority-vacant premium. (b) single tenant, or any one tenant > 50% of in-place rent; on the
    // single/two-tenant path (v4.82) its flat premium is replaced by a credit/term tier: flat, mid or low.
    singleTenantIrrPremium: z.number().min(0).max(1),
    singleTenantTierMidPremium: z.number().min(0).max(1),
    singleTenantTierLowPremium: z.number().min(0).max(1),
    singleTenantTierMinTermYears: z.number().positive(),  // a shorter (or unknown) remaining term takes the flat premium
    singleTenantTierLongTermYears: z.number().positive(),
    // (c) tertiary: the named entry markets, and any satellite. The non-tertiary entry markets are named too, so an
    // entry deal whose market is in NEITHER list is unresolved, never silently premium-free.
    tertiaryMarketIrrPremium: z.number().min(0).max(1),
    tertiaryMarkets: z.array(z.string()).min(1),
    nonTertiaryEntryMarkets: z.array(z.string()),
    environmentalIrrPremium: z.number().min(0).max(1),    // (d) environmental-heavy use until a clean Phase II is in hand
    newCompetencyIrrPremium: z.number().min(0).max(1),    // (e) new operating competency (MHC; never multifamily)
  })
    .refine((f) => f.singleTenantTierLowPremium <= f.singleTenantTierMidPremium && f.singleTenantTierMidPremium <= f.singleTenantIrrPremium,
      'single-tenant tiers must not exceed the flat single-tenant premium (low <= mid <= flat)')
    .refine((f) => f.singleTenantTierMinTermYears < f.singleTenantTierLongTermYears, 'single-tenant tier terms must ascend'),

  // STAGE 2 — 100-pt scorecard (SKILL.md:40–50). Base points MUST total 100.
  scorecard: z.array(ScorecardCategory)
    .refine((cs) => cs.reduce((s, c) => s + c.points, 0) === 100, 'base scorecard points must total 100'),

  // Linear anchors + the Q1/Q2 piecewise knobs (PROPOSED calibration — tunable until ratified).
  scoring: z.object({
    basisFullCreditDiscount: z.number().min(0).max(1), // 25 pts at ≥ this discount (SKILL.md:44)
    yocZeroPct: z.number().min(0).max(1),              // 0 pts at this YoC (SKILL.md:45)
    yocFullPct: z.number().min(0).max(1),              // full pts at ≥ this YoC
    // Q1 — Cat 3 (Product & Physical, 20)
    cat3: z.object({
      clearHeightPoints: z.number().nonnegative(),
      loadingPoints: z.number().nonnegative(),
      productFitPoints: z.number().nonnegative(),
      constructionPoints: z.object({
        blockTiltBrick: z.number().nonnegative(),
        mixed: z.number().nonnegative(),
        pemb: z.number().nonnegative(),               // PROPOSED: 2 of 4 (Q1)
      }),
      siteFunctionPoints: z.number().nonnegative(),
      truckCourtIdealFt: z.number().positive(),
      truckCourtZeroFt: z.number().positive(),
      loadingDoorsPer10kSf: z.object({                // ratified Q1 loading rule: ideally 1 dock + 1 drive-in / 10k SF
        docks: z.number().nonnegative(),
        driveIns: z.number().nonnegative(),
      }),
      clearHeightBands: z.array(ClearHeightBand)
        .refine((b) => new Set(b.map((x) => x.maxSf)).size === b.length, 'clearHeightBands maxSf values must be unique (deterministic banding)')
        .nullable(), // null = PENDING (SKILL.md:52–57)
    }),
    // Q1 — Cat 4 (Market & Location, 12)
    cat4: z.object({
      tierPoints: z.object({
        ownedSubmarket: z.number().nonnegative(),
        established: z.number().nonnegative(),
        entry: z.number().nonnegative(),
        satellite: z.number().nonnegative(),          // PROPOSED: 6 of 12 (Q1, "capped at half")
      }),
      fundamentalsAdjustMax: z.number().nonnegative(), // ± bound (PROPOSED: 3)
    }),
    // Q2 — Cat 6 (Tenancy & Lease, 7) inverse upside scoring
    cat6: z.object({
      mtmFullDiscountPct: z.number().min(0).max(1),    // PROPOSED: 0.30 below-market → full MtM pts
      mtmMaxPoints: z.number().nonnegative(),          // PROPOSED: 5
      waltSweetSpotYr: z.number().positive(),          // PROPOSED: ≤2yr → full capture factor
      waltDecayYr: z.number().positive(),              // PROPOSED: 2–4yr → half; >4yr → 0
      waltMaxPoints: z.number().nonnegative(),         // PROPOSED: 2
    }),
  }),

  guards: z.object({ marketEstimatedCannotCarryT1: z.boolean() }),    // Q3
  freshness: z.object({ marketFundamentalsWindowDays: z.number().positive() }), // Q6 (PROPOSED: 90)
  ddCritical: z.array(DdCriticalId),                                  // SKILL.md:69–75
  bands: z.object({ t1PursueMin: z.number(), t2WatchMin: z.number() }), // SKILL.md:85–87
});
export type AcquisitionRuleset = z.infer<typeof AcquisitionRuleset>;

// ─── INPUT (what must be known to score; the LLM/analyst populates it, the engine never invents it) ──
//
// The boundary (mirrors scores.ts:1–6): the engine is a pure f(input, ruleset). The model may populate
// these fields (comp research, motivation-signal detection, characteristics abstraction) but may NEVER
// move the resulting number. Qualitative signal lists (seller motivation, value-add optionality) enter
// as a pre-scored 0..1 strength so the deterministic core stays deterministic; their confidence rides
// along so a low-confidence input is visible in the output.
export const AcquisitionInput = z.object({
  dealId: z.string(),
  // Tri-state (architect-approved 2026-11-09, refute wf_6e927240-7cc): null = unknown, false = confirmed single asset,
  // true = portfolio. It used to default to false, so an unknown status was scored as a confirmed single asset and a
  // deal priced between the single-asset and portfolio caps was KILLED on a fact nobody had confirmed.
  isPortfolio: z.boolean().nullable().default(null),

  // size / price (gate: size-price)
  price: z.number().nullable().default(null),
  maxBuildingSf: z.number().nullable().default(null),  // largest single building SF (the <50k test)
  totalSf: z.number().nullable().default(null),

  // product (gate: product) + Cat 3 product fit
  productType: z.enum([
    'shallow-bay-multi', 'flex', 'office-warehouse', 'functional-single-tenant',
    'quasi-ios', 'retail-only', 'office-only', 'other',
  ]).nullable().default(null),
  officePct: z.number().min(0).max(1).nullable().default(null),
  demisableOffice: z.boolean().nullable().default(null),

  // physical (gate: physical) + Cat 3 clear/loading/site
  clearHeightFt: z.number().nullable().default(null),
  hasDriveIn: z.boolean().nullable().default(null),
  hasDock: z.boolean().nullable().default(null),
  dockCount: z.number().int().nonnegative().nullable().default(null),     // for the 1-dock-per-10k-SF loading rule
  driveInCount: z.number().int().nonnegative().nullable().default(null),  // for the 1-drive-in-per-10k-SF loading rule
  multiStory: z.boolean().nullable().default(null),
  truckCourtFt: z.number().nullable().default(null),
  constructionType: ConstructionType.nullable().default(null),
  // RCT adders the subject genuinely carries (SKILL.md adder schedule). null / [] = none applied, which is the
  // stricter denominator (an adder only raises replacement cost), so an unassessed list never loosens the floor.
  rctAdders: z.array(RctAdder).nullable().default(null),
  yearBuilt: z.number().int().nullable().default(null),

  // flood (gate: flood)
  sfhaOnPad: z.boolean().nullable().default(null),
  sfhaOnExcessLandOnly: z.boolean().nullable().default(null),

  // other kills (gate: other-use)
  // Tenure is TRI-STATE (audit 2026-11-08, other-use-gate-unfed-fail-open): null = UNKNOWN, false = confirmed fee
  // simple, true = ground-leased (then groundLeaseYearsRemaining is required to clear the gate). A null term used to
  // MEAN fee simple, so an unscreened deal silently passed the ground-lease KILL. A supplied term is always tested.
  groundLeased: z.boolean().nullable().default(null),
  groundLeaseYearsRemaining: z.number().nullable().default(null), // remaining term when ground-leased; null = not supplied
  envRemediationPctOfPrice: z.number().nullable().default(null), // 0 = Phase I clean; null = UNKNOWN (caps at T2)
  // null = automotive / child-related use NOT screened (caps at T2)
  use: z.object({
    automotive: z.boolean(),
    childRelated: z.boolean(),
    childSafetyReviewed: z.boolean(),
  }).nullable().default(null),

  // basis / yield / irr (floors + Cat 1 Basis, Cat 2 Yield)
  allInBasis: z.number().nullable().default(null),
  replacementCostTotal: z.number().nullable().default(null), // appraisal OVERRIDE; reconciled vs the ratified RCT (Q5)
  // DORMANT as of 2026-07-14 (refute-fix): the engine no longer reads this field. It predates RCT v03
  // and was intended as a subject-BUILDING-CLASS selector into the RCT, distinct from RCT v03's own
  // low/point/high CONFIDENCE band on each market row — the two concepts got conflated when RCT v03
  // reused this enum, and nothing in this codebase ever actually set a non-null value. The Basis
  // floor and Basis score now ALWAYS divide by the market's `low` (confidence-band) figure,
  // unconditionally — see server/warehouse/acquisition.ts's `rcBand` comment. If building-class
  // adjustment is wanted as a real feature, it needs its own field/design, not reuse of this one.
  replacementCostBand: z.enum(['low', 'mid', 'high']).nullable().default(null),
  /**
   * Market name, keyed into ReplacementCostTable.markets to pick the per-market replacement cost.
   * NULL or unrecognised ⇒ the engine falls back to the CONSERVATIVE firm-wide `psf` row (the
   * cheapest market to build in ⇒ the STRICTEST floor). We never hand a deal a looser floor because
   * we failed to identify its market. Added with RCT v03 (2026-07-14): before it, the engine had no
   * market at all, which is precisely why its RCT was flat.
   */
  market: z.string().nullable().default(null),
  // Decimal rate (0.095 = 9.50%): a percent-scale value (9.5) is rejected; the engine re-checks (isDecimalRate).
  stabilizedYoc: z.number().finite().lt(RATE_UNIT_MAX_EXCLUSIVE).nullable().default(null), // bound shared with the engine
  // IRR floor inputs (ruleset 2.0.0). unleveredIrr10yr: all-cash 10-yr IRR, exit at the market exit cap; null =>
  // the IRR floor is indeterminate (caps at T2). ust10yr: FRED DGS10 trailing 30-day average as a decimal (0.043 =
  // 4.30%), with its as-of date; null => the floor is tested at unleveredIrrFloorMin and flagged [UST UNVERIFIED].
  // vacantSfShareAtClose: share of SF vacant at close (0..1); null on a not-fully-vacant deal => premium not
  // applied, flagged, and the floor is indeterminate when the premium would decide it.
  unleveredIrr10yr: z.number().finite().lt(RATE_UNIT_MAX_EXCLUSIVE).nullable().default(null), // decimal; bound shared with the engine
  ust10yr: z.number().min(UST10YR_MIN).max(UST10YR_MAX).nullable().default(null), // bounds shared with the governor
  ustAsOf: z.string().nullable().default(null),
  vacantSfShareAtClose: z.number().min(0).max(1).nullable().default(null),
  // IRR floor add-on inputs (ruleset 2.1.0). null = NOT STATED: flagged, and the floor is indeterminate when the add-on
  // would decide it. For a portfolio, state the building with the highest floor (Amendment H).
  // singleTenant: one tenant, or any one tenant > 50% of in-place rent. Vacant building: the expected lease-up tenancy.
  singleTenant: z.boolean().nullable().default(null),
  // true = the underwriter confirms every scope test of the single/two-tenant path (one or two tenants hold 100% of
  // in-place rent; no tenant under notice; not a Gate 6 asset). The engine re-checks the tests it can see.
  singleTwoTenantPath: z.boolean().nullable().default(null),
  pathTenantCount: z.union([z.literal(1), z.literal(2)]).nullable().default(null),
  // Credit read of the entity that signs or guarantees the lease: 3 investment grade, 2 strong private with audited
  // financials, 1 small business 3+ yrs, 0 newer. Term in years from close, no unexercised options.
  tenantCreditScore: z.number().int().min(0).max(3).nullable().default(null),
  remainingTermYears: z.number().finite().min(0).nullable().default(null),
  tenantGuaranty: z.boolean().nullable().default(null),
  tenant2CreditScore: z.number().int().min(0).max(3).nullable().default(null),
  tenant2RemainingTermYears: z.number().finite().min(0).nullable().default(null),
  tenant2Guaranty: z.boolean().nullable().default(null),
  // IOS, automotive, legacy manufacturing, dry cleaner or UST use. cleanPhaseTwo: true only with a clean Phase II in hand.
  environmentalHeavyUse: z.boolean().nullable().default(null),
  cleanPhaseTwo: z.boolean().nullable().default(null),
  newOperatingCompetency: z.boolean().nullable().default(null), // MHC until ORA reaches management scale; never multifamily
  // DSCR floor input (2026-11-12, PR-C): the market exit cap (SKILL.md UNDERWRITING CONVENTIONS exit-cap table, e.g.
  // Columbus 7.50%) as a decimal. The governor DSCR test sizes a 65%-LTV loan on stabilized value (NOI ÷ exit cap) at
  // UST + 200 bps / 25 yr, reading ust10yr above; null => the DSCR floor is indeterminate (not BUY-eligible).
  exitCapPct: z.number().gt(0).max(EXIT_CAP_MAX).nullable().default(null), // bounds shared with the governor
  // REPORTED ONLY since ruleset 2.0.0 — the levered IRR floor is retired (SKILL.md v4.33). No floor reads these.
  leveredIrr: z.number().nullable().default(null),
  underwriteHorizonYrs: z.union([z.literal(5), z.literal(10)]).nullable().default(null),

  // market (Cat 4)
  clusterTier: ClusterTier.nullable().default(null),
  driveMinutesToCluster: z.number().nullable().default(null),
  marketFundamentalsAdj: z.number().min(-1).max(1).nullable().default(null), // structured ± in [-1,1]; null/stale ⇒ 0 (Q6)
  marketFundamentalsConfidence: Confidence.nullable().default(null),
  compSourcedAt: z.string().nullable().default(null),                        // ISO; drives Q6 staleness

  // seller / motivation (Cat 5) — pre-scored signal strength 0..1 of the 10 pts
  sellerMotivationScore: z.number().min(0).max(1).nullable().default(null),

  // tenancy / lease (Cat 6 inverse upside)
  isVacant: z.boolean().default(false),
  inPlaceRentPsf: z.number().nullable().default(null),
  marketRentPsf: z.number().nullable().default(null),
  marketRentConfidence: Confidence.nullable().default(null),
  waltYears: z.number().nullable().default(null),

  // value-add optionality (Cat 7) — pre-scored 0..1 of the 6 (13 if vacant) pts. INFO-ONLY, never a filter.
  valueAddScore: z.number().min(0).max(1).nullable().default(null),

  // STAGE 2.5 — DD-critical knowledge. A flag true = that item is KNOWN/resolved; missing/false ⇒ caps at T2.
  ddKnown: z.object({
    flood: z.boolean(),
    zoning: z.boolean(),
    roof: z.boolean(),
    'deferred-maintenance-capex': z.boolean(),
  }).partial().default({}),

  asAtUtc: z.string().nullable().default(null), // ISO "now" for deterministic staleness math; null ⇒ engine default
});
export type AcquisitionInput = z.infer<typeof AcquisitionInput>;

// ─── SCORED OUTPUT (engine result; UI + skill render from this) ────────────────────────────────
export const GateResult = z.object({
  id: GateId,
  passed: z.boolean(),
  detail: z.string(),
});
export type GateResult = z.infer<typeof GateResult>;

export const FloorResult = z.object({
  id: FloorId,
  passed: z.boolean(),
  actual: z.number().nullable(),
  required: z.number(),
  detail: z.string(),
});
export type FloorResult = z.infer<typeof FloorResult>;

export const SubScoreResult = z.object({
  id: SubScore,
  points: z.number(),                      // achieved, on native base
  maxPoints: z.number(),                   // 45/26/12/17 (vacant-shifted)
  normalized: z.number().min(0).max(100),  // for the UI gauge
  confidence: Confidence,                  // Market is the weak link (§5)
});
export type SubScoreResult = z.infer<typeof SubScoreResult>;

export const AcquisitionScore = z.object({
  schemaVersion: z.literal('1.0.0'),
  inputsVersion: z.string(),              // hash/version of the deal-input snapshot scored
  rulesetVersion: z.literal(RULESET_VERSION),
  ratification: Ratification,             // echoes the ruleset that produced this score
  scoredAt: z.string(),                   // ISO

  dealId: z.string(),
  isVacant: z.boolean(),

  gates: z.array(GateResult),
  gatesPassed: z.boolean(),
  floors: z.array(FloorResult),
  floorsPassed: z.boolean(),
  /** true when ANY hard floor input is null (basis / yield / IRR) so the floor could not be evaluated.
   *  Surfaced independently of cappedAtT2, which only flips on a T1→T2 band demotion (audit B5). */
  floorIndeterminate: z.boolean(),
  ddCriticalUnresolved: z.array(z.string()), // non-empty ⇒ cap at T2

  subScores: z.array(SubScoreResult),     // market / asset / basis / risk
  composite: z.number().min(0).max(100),  // = Σ scorecard pts = skill 100-pt total

  tier: Tier,
  verdict: Verdict,
  cappedAtT2: z.boolean(),
  /** true when the loaded ruleset is incomplete (e.g. clear-height bands pending) — verdict capped, never PURSUE. */
  incompleteRuleset: z.boolean(),
  /** true when the loaded ruleset is not ratified — production callers MUST treat the score as advisory only. */
  advisoryOnly: z.boolean(),
  confidence: Confidence,                 // weakest-link of the four sub-score confidences
  reasons: z.array(z.string()),           // deterministic narration (scores.ts pattern)
  dataQuality: z.array(DataQualityFlag),  // quarantined / missing inputs
});
export type AcquisitionScore = z.infer<typeof AcquisitionScore>;

// ─── WAREHOUSE PERSISTENCE SHAPES (Phase 4 additions) ────────────────────────────────────

/** Row shape written to / read from acq_candidates. */
export const AcqCandidateRow = z.object({
  id: z.string(),
  source: z.enum(['parcel-screen', 'notion-pipeline', 'hubspot-pipeline', 'manual']),
  sourceBatchId: z.string().nullable(),
  address: z.string().nullable(),
  county: z.string().nullable(),
  state: z.string().nullable(),
  market: ClusterTier.nullable(),
  rentableSf: z.number().nullable(),
  yearBuilt: z.number().int().nullable(),
  ownerName: z.string().nullable(),
  parcelScreenScore: z.number().int().min(0).max(100).nullable(),
  status: z.enum(['active', 'archived', 'acquired', 'passed']),
  notionDealId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AcqCandidateRow = z.infer<typeof AcqCandidateRow>;

/** Screen packet STAGE 3.5 lines, display only (see RankedCandidate.screenDataQuality). */
export const ScreenDataQuality = z.object({
  screenedAt: z.string(),
  skillVersion: z.string(),
  completion: z.object({
    confirmed: z.number().int().min(0),
    calculated: z.number().int().min(0),
    estimated: z.number().int().min(0),
    unknown: z.number().int().min(0),
    pctConfirmed: z.number().int().min(0).max(100),
  }).nullable(),
  dataDrag: z.object({
    asScored: z.number(),
    midRange: z.number(),
    dragPts: z.number(),
  }).nullable(),
});
export type ScreenDataQuality = z.infer<typeof ScreenDataQuality>;

/** Scored candidate — candidate row + latest score + calibration signal. */
export const RankedCandidate = z.object({
  candidate: AcqCandidateRow,
  latestScore: AcquisitionScore.nullable(),   // null = not yet scored
  governorDscrCleared: z.boolean().nullable(),
  governorLtvCleared: z.boolean().nullable(),
  calibrationHitRate: z.number().nullable(),  // from calibration_report for this subject_id; null until outcomes
  scoredAt: z.string().nullable(),
  /** Audit 2026-10-13 G3: freshness of latestScore against the LIVE ruleset / RCT / governor regime.
   *  'stale' = scored under a superseded regime (may still be readable); 'unparseable' = the stored
   *  blob no longer parses under the live contract (latestScore is null, but explicitly so).
   *  Optional so older producers (mirror bakes, fixtures) still parse. */
  scoreState: z.enum(['current', 'stale', 'unparseable', 'unscored']).optional(),
  staleReasons: z.array(z.string()).optional(),
  /** DISPLAY ONLY (2026-12-05): the latest imported screen packet's completion and data-drag lines
   *  (acquisition-underwriting v4.68+, table acq_screen_data_quality). Never read by scoring, grading or
   *  the engine. null = no packet with the lines; optional so older producers still parse. */
  screenDataQuality: ScreenDataQuality.nullable().optional(),
});
export type RankedCandidate = z.infer<typeof RankedCandidate>;

/** API response for the ranked deal-flow list. */
export const AcqIntelResponse = z.object({
  rankedCandidates: z.array(RankedCandidate),
  calibrationSummary: z.object({            // kind='acquisition-score' slice of calibrationReport
    totalVerdicts: z.number(),
    resolvedVerdicts: z.number(),
    // Deal-level counts (refute round 6): a re-keyed deal carries several verdicts but at most one
    // blessed outcome, so verdicts-vs-resolved reads "1 of 2" forever. Added beside the unchanged
    // verdict fields (published numbers kept); optional for backward compatibility.
    totalDeals: z.number().int().optional(),     // DISTINCT deals with an acquisition-score verdict
    resolvedDeals: z.number().int().optional(),  // of those, deals with a blessed outcome
    overallHitRate: z.number().nullable(),
    wilsonLow: z.number().nullable(),
    wilsonHigh: z.number().nullable(),
  }),
  advisoryOnly: z.boolean(),                // true until ruleset + RCT ratified
  rulesetVersion: z.string(),
  asOf: z.string(),                         // ISO
});
export type AcqIntelResponse = z.infer<typeof AcqIntelResponse>;

/** Parcel-screen import batch request body. */
export const ParcelScreenImportRequest = z.object({
  batchLabel: z.string().trim().min(1),
  county: z.string().trim().min(1),
  state: z.string().trim().min(1),
  candidates: z.array(z.object({
    apn: z.string().trim().min(1),
    address: z.string().nullable(),
    market: ClusterTier.nullable(),
    rentableSf: z.number().nullable(),
    yearBuilt: z.number().int().nullable(),
    ownerName: z.string().nullable(),
    parcelScreenScore: z.number().int().min(0).max(100).nullable(),
  })),
});
export type ParcelScreenImportRequest = z.infer<typeof ParcelScreenImportRequest>;
