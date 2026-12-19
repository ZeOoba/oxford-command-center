// tests/unit/acquisition-irr-addons.test.ts
//
// Ruleset 2.1.0: the risk-tiered IRR floor add-ons of acquisition-underwriting STAGE 1 (v4.53, narrowed v4.60) and the
// single/two-tenant tier of add-on (b) (v4.82, references/single-two-tenant-path.md). Add-on (a), majority-vacant, shipped
// in 2.0.0 and is covered by acquisition-ruleset-v2.test.ts. Synthetic fixtures only.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AcquisitionInput } from '@contracts/acquisition';
import { computeInputsVersion, parseRuleset, scoreAcquisition, singleTenantTierPremium, unleveredIrrFloor } from '../../server/warehouse/acquisition';
import { buildInput, dealToForm, inputToForm } from '../../src/modules/acquisitions/acquisition-score';
import { loadTestRct } from '../support/rct';

const ruleset = parseRuleset(JSON.parse(readFileSync(resolve(process.cwd(), 'config/acquisition-ruleset.v1.json'), 'utf8')));
const RCT = loadTestRct();
const NOW = '2026-12-19T00:00:00Z';

// Every add-on input is stated and none applies, so the floor is the 10.00% base (UST 4.00% + 550 bps < 10%).
const BASE: Record<string, unknown> = {
  dealId: 'addons-synthetic', isPortfolio: false,
  price: 3_500_000, maxBuildingSf: 42_000, totalSf: 42_000, productType: 'shallow-bay-multi', officePct: 0.1,
  clearHeightFt: 28, hasDriveIn: true, hasDock: true, dockCount: 5, driveInCount: 5, multiStory: false, truckCourtFt: 120,
  constructionType: 'tilt-precast', yearBuilt: 2005, sfhaOnPad: false,
  groundLeased: false, envRemediationPctOfPrice: 0, use: { automotive: false, childRelated: false, childSafetyReviewed: false },
  allInBasis: 800_000, stabilizedYoc: 0.12,
  unleveredIrr10yr: 0.14, ust10yr: 0.04, ustAsOf: '2026-12-15', vacantSfShareAtClose: 0,
  clusterTier: 'established', market: 'Columbus OH', sellerMotivationScore: 0.8,
  isVacant: false, inPlaceRentPsf: 4.5, marketRentPsf: 6, valueAddScore: 0.5,
  singleTenant: false, environmentalHeavyUse: false, newOperatingCompetency: false,
  ddKnown: { flood: true, zoning: true, roof: true, 'deferred-maintenance-capex': true },
};
const score = (over: Record<string, unknown> = {}) =>
  scoreAcquisition(AcquisitionInput.parse({ ...BASE, ...over }), ruleset, { now: NOW, rct: RCT });
const floor = (over: Record<string, unknown> = {}) => score(over).floors.find((f) => f.id === 'irr')!;
const issues = (over: Record<string, unknown> = {}) => score(over).dataQuality.map((d) => d.issue).join('\n');
/** Single tenant on the path, every scope test met. */
const PATH = { singleTenant: true, singleTwoTenantPath: true, pathTenantCount: 1, tenantCreditScore: 3, remainingTermYears: 5, tenantGuaranty: false };

describe('ruleset values', () => {
  it('carries the doctrine add-ons and leaves the 2.0.0 floor values alone', () => {
    expect(ruleset.floors).toMatchObject({
      unleveredIrrFloorMin: 0.1, unleveredIrrUstSpread: 0.055, majorityVacantIrrPremium: 0.01, majorityVacantSfShare: 0.5,
      singleTenantIrrPremium: 0.01, singleTenantTierMidPremium: 0.005, singleTenantTierLowPremium: 0,
      singleTenantTierMinTermYears: 4, singleTenantTierLongTermYears: 7,
      tertiaryMarketIrrPremium: 0.005, environmentalIrrPremium: 0.005, newCompetencyIrrPremium: 0.01,
    });
    expect(ruleset.floors.tertiaryMarkets).toEqual(['Grand Rapids MI', 'Richmond VA', 'Des Moines IA']);
    expect(ruleset.floors.nonTertiaryEntryMarkets).toEqual(['Louisville KY', 'Chicago Cook County IL']);
  });
  it('archives 2.0.0 and changes nothing in it except the floors, provenance and notes', () => {
    const load = (p: string) => JSON.parse(readFileSync(resolve(process.cwd(), p), 'utf8')) as Record<string, unknown>;
    const old = load('config/archive/acquisition-ruleset.v2.0.0.json');
    const now = load('config/acquisition-ruleset.v1.json');
    expect(old.rulesetVersion).toBe('2.0.0');
    for (const k of ['gates', 'scorecard', 'scoring', 'ddCritical', 'bands']) expect(now[k]).toEqual(old[k]);
    expect(now.floors).toMatchObject(old.floors as Record<string, unknown>);
  });
});

describe('flat add-ons', () => {
  it('no add-on applies: the floor is the base', () => {
    expect(floor()).toMatchObject({ required: 0.1, passed: true });
  });
  it.each([
    ['(b) single tenant, standard path', { singleTenant: true, singleTwoTenantPath: false }, 0.11, /single tenant.*\+100 bps/],
    ['(c) tertiary entry market', { market: 'Grand Rapids MI', clusterTier: 'entry' }, 0.105, /tertiary.*\+50 bps/],
    ['(c) Richmond', { market: 'Richmond VA', clusterTier: 'entry' }, 0.105, /tertiary/],
    ['(c) Des Moines', { market: 'Des Moines IA', clusterTier: 'entry' }, 0.105, /tertiary/],
    ['(c) any satellite', { clusterTier: 'satellite', driveMinutesToCluster: 20 }, 0.105, /tertiary/],
    ['(d) environmental-heavy', { environmentalHeavyUse: true }, 0.105, /environmental.*\+50 bps/],
    ['(d) Phase II not clean', { environmentalHeavyUse: true, cleanPhaseTwo: false }, 0.105, /environmental/],
    ['(d) automotive use implies it', { environmentalHeavyUse: null, use: { automotive: true, childRelated: false, childSafetyReviewed: false } }, 0.105, /environmental/],
    ['(d) quasi-IOS implies it', { environmentalHeavyUse: null, productType: 'quasi-ios' }, 0.105, /environmental/],
    ['(e) new operating competency', { newOperatingCompetency: true }, 0.11, /new operating competency \+100 bps/],
  ])('%s', (_n, over, required, text) => {
    const f = floor(over);
    expect(f.required).toBe(required);
    expect(f.detail).toMatch(text);
  });
  it.each([
    ['Louisville is entry but not tertiary', { market: 'Louisville KY', clusterTier: 'entry' }],
    ['Chicago-Cook is entry but not tertiary', { market: 'Chicago Cook County IL', clusterTier: 'entry' }],
    ['a clean Phase II lifts (d)', { environmentalHeavyUse: true, cleanPhaseTwo: true }],
    ['a clean Phase II settles an unknown use', { environmentalHeavyUse: null, cleanPhaseTwo: true }],
    ['a known industrial product cannot be a new competency', { newOperatingCompetency: null }],
  ])('%s', (_n, over) => {
    const s = score(over);
    expect(s.floors.find((f) => f.id === 'irr')).toMatchObject({ required: 0.1, passed: true });
    expect(s.floorIndeterminate).toBe(false);
  });
  it('the add-ons stack, with majority-vacant and over a UST-linked base', () => {
    const all = { vacantSfShareAtClose: 0.6, singleTenant: true, market: 'Richmond VA', clusterTier: 'entry', environmentalHeavyUse: true, newOperatingCompetency: true };
    expect(floor(all).required).toBe(0.14);
    expect(floor({ ...all, ust10yr: 0.05 }).required).toBe(0.145);
    expect(floor({ ...all, unleveredIrr10yr: 0.14 }).passed).toBe(true);
    expect(score({ ...all, unleveredIrr10yr: 0.1399 }).verdict).toBe('FLOOR-FLAGGED');
  });
});

describe('an unknown add-on input is never a silent zero', () => {
  it.each([
    ['tenancy', { singleTenant: null }, 0.1, 0.11, /\[DATA-GAP: tenant concentration\]/],
    ['tenancy of a vacant building (expected lease-up)', { isVacant: true, vacantSfShareAtClose: 1, singleTenant: null }, 0.11, 0.12, /tenant concentration/],
    ['cluster tier', { clusterTier: null }, 0.1, 0.105, /\[DATA-GAP: tertiary market\]/],
    ['entry cluster with no market', { clusterTier: 'entry', market: null }, 0.1, 0.105, /tertiary market/],
    ['entry cluster with an unrecognised market name', { clusterTier: 'entry', market: 'Grand Rapids' }, 0.1, 0.105, /tertiary market/],
    ['environmental use', { environmentalHeavyUse: null }, 0.1, 0.105, /\[DATA-GAP: environmental use\]/],
    ['competency on an "other" product', { newOperatingCompetency: null, productType: 'other' }, 0.1, 0.11, /\[DATA-GAP: operating competency\]/],
  ])('%s: undecided between the two floors, decided outside them', (_n, over, low, high, tag) => {
    const between = score({ ...over, unleveredIrr10yr: high - 0.0001 });
    const f = between.floors.find((x) => x.id === 'irr')!;
    expect(f).toMatchObject({ passed: false, actual: null, required: low });
    expect(f.detail).toMatch(/indeterminate/);
    expect(between.floorIndeterminate).toBe(true);
    expect(between.tier).not.toBe('T1');
    expect(issues(over)).toMatch(tag);
    expect(floor({ ...over, unleveredIrr10yr: high })).toMatchObject({ passed: true, required: low });
    expect(floor({ ...over, unleveredIrr10yr: low - 0.0001 })).toMatchObject({ passed: false, actual: low - 0.0001 });
  });
  it('several unknowns stack in the worst case', () => {
    const over = { singleTenant: null, environmentalHeavyUse: null, vacantSfShareAtClose: null };
    expect(floor({ ...over, unleveredIrr10yr: 0.1249 }).actual).toBeNull();
    expect(floor({ ...over, unleveredIrr10yr: 0.125 }).passed).toBe(true);
  });
});

describe('single/two-tenant tier (v4.82 section 4)', () => {
  const t = (c: number | null, y: number | null, g: boolean | null) => singleTenantTierPremium(c, y, g, ruleset);
  it.each([
    [3, 3.99, true, 0.01], [3, null, true, 0.01], [null, 10, true, 0.01], [0, 10, true, 0.01], [1, 10, true, 0.01],
    [3, 4, null, 0], [3, 12, false, 0],
    [2, 7, true, 0], [2, 7, false, 0.005], [2, 7, null, 0.005], [2, 4, true, 0.005], [2, 6.99, true, 0.005], [2, 3.99, true, 0.01],
  ])('credit %s, term %s, guaranty %s => %s', (c, y, g, want) => { expect(t(c, y, g)).toBe(want); });

  it('replaces the flat +100 in the floor, and names the tier and its inputs', () => {
    expect(floor(PATH)).toMatchObject({ required: 0.1 });
    expect(floor({ ...PATH, tenantCreditScore: 2 })).toMatchObject({ required: 0.105 });
    expect(floor({ ...PATH, tenantCreditScore: 2 }).detail).toMatch(/single\/two-tenant tier \+50 bps \(credit 2, term 5\.0 yrs, guaranty no\)/);
    expect(floor({ ...PATH, tenantCreditScore: 1 })).toMatchObject({ required: 0.11 });
  });
  it('unknown tenant facts read conservatively and are flagged', () => {
    expect(floor({ ...PATH, tenantCreditScore: null }).required).toBe(0.11);
    expect(issues({ ...PATH, tenantCreditScore: null })).toMatch(/\[DATA-GAP: tenant credit\]/);
    expect(floor({ ...PATH, remainingTermYears: null }).required).toBe(0.11);
  });
  it('two tenants: the highest tier governs, in either order', () => {
    const two = { ...PATH, pathTenantCount: 2, tenant2CreditScore: 2, tenant2RemainingTermYears: 5, tenant2Guaranty: true };
    expect(floor(two).required).toBe(0.105);
    expect(floor({ ...two, tenantCreditScore: 2, tenant2CreditScore: 3 }).required).toBe(0.105);
    expect(floor({ ...two, tenant2CreditScore: null }).required).toBe(0.11);
  });
  it('one tenant: the shorter of the stated term and the WALT governs', () => {
    expect(floor({ ...PATH, remainingTermYears: 5, waltYears: 3.9 }).required).toBe(0.11);
    expect(issues({ ...PATH, remainingTermYears: 5, waltYears: 3.9 })).toMatch(/shorter/);
    expect(floor({ ...PATH, remainingTermYears: 3.9, waltYears: 5 }).required).toBe(0.11);
    expect(issues({ ...PATH, remainingTermYears: 5, waltYears: 9 })).toMatch(/shorter/);
    expect(issues({ ...PATH, remainingTermYears: 5, waltYears: 5 })).not.toMatch(/shorter/);
  });
  it.each([
    ['majority vacant', { vacantSfShareAtClose: 0.51 }, 0.12],
    ['fully vacant', { isVacant: true, vacantSfShareAtClose: 1 }, 0.12],
    ['portfolio', { isPortfolio: true }, 0.11],
    ['retail-only', { productType: 'retail-only' }, 0.11],
    ['office-only', { productType: 'office-only' }, 0.11],
    ['automotive', { use: { automotive: true, childRelated: false, childSafetyReviewed: false } }, 0.115],
  ])('off the path (%s): flat +100', (_n, over, required) => {
    expect(floor({ ...PATH, ...over }).required).toBe(required);
    expect(issues({ ...PATH, ...over })).toMatch(/Tenancy path: standard/);
  });
  it.each([
    ['path not stated', { singleTwoTenantPath: null }], ['tenant count', { pathTenantCount: null }],
    ['vacant share', { vacantSfShareAtClose: null }], ['portfolio status', { isPortfolio: null }],
    ['product type', { productType: null }], ['use screen', { use: null }],
    ['total SF', { totalSf: null }], ['largest-building SF', { maxBuildingSf: null }],
  ])('scope unknown (%s): flat +100 and a data gap', (_n, over) => {
    expect(floor({ ...PATH, ...over }).required).toBe(0.11);
    expect(issues({ ...PATH, ...over })).toMatch(/\[DATA-GAP: single\/two-tenant scope\]/);
  });
  it('the path never creates an add-on where (b) does not fire', () => {
    const two = { ...PATH, singleTenant: false, pathTenantCount: 2, tenant2CreditScore: 0 };
    expect(floor(two).required).toBe(0.1);
  });
  it('one tenant contradicts "not single tenant": the strict reading wins and is flagged', () => {
    expect(floor({ ...PATH, singleTenant: false, tenantCreditScore: 1 }).required).toBe(0.11);
    expect(issues({ ...PATH, singleTenant: false })).toMatch(/contradict/);
  });
});

// Refute wf_d83c8768-3fa: a contradiction always takes the stricter floor, and is flagged.
describe('contradictory entries never lower the floor', () => {
  const TWO = { ...PATH, pathTenantCount: 2, remainingTermYears: 8, tenant2CreditScore: 3, tenant2RemainingTermYears: 9, tenant2Guaranty: true };
  it('count 1 with second-tenant facts: flat +100', () => {
    const over = { ...TWO, pathTenantCount: 1, tenant2CreditScore: 0, tenant2RemainingTermYears: 1 };
    expect(floor(over).required).toBe(0.11);
    expect(issues(over)).toMatch(/second-tenant facts contradict/);
    expect(floor({ ...PATH, tenant2Guaranty: false }).required).toBe(0.11);
  });
  it('two tenants: a WALT outside both terms keeps the flat +100; between is normal', () => {
    expect(floor({ ...TWO, waltYears: 3 }).required).toBe(0.11);
    expect(issues({ ...TWO, waltYears: 3 })).toMatch(/WALT/);
    expect(floor({ ...TWO, waltYears: 12 }).required).toBe(0.11);
    expect(issues({ ...TWO, waltYears: 12 })).toMatch(/WALT/);
    for (const waltYears of [8, 8.5, 9]) {
      expect(issues({ ...TWO, waltYears })).not.toMatch(/WALT/);
      expect(floor({ ...TWO, waltYears }).required).toBe(0.1);
    }
  });
  it('several buildings by square footage: off the path whatever isPortfolio says', () => {
    const over = { ...PATH, totalSf: 120_000, maxBuildingSf: 20_000, isPortfolio: false };
    expect(floor(over).required).toBe(0.11);
    expect(issues(over)).toMatch(/more than one building/);
    expect(floor({ ...PATH, totalSf: 20_000, maxBuildingSf: 42_000 }).required).toBe(0.11); // impossible: total below the largest
  });
  it('a remediation cost contradicts a clean Phase II: the add-on stays', () => {
    const over = { environmentalHeavyUse: true, cleanPhaseTwo: true, envRemediationPctOfPrice: 0.04 };
    expect(floor(over).required).toBe(0.105);
    expect(issues(over)).toMatch(/remediation cost contradicts/);
    expect(floor({ ...over, envRemediationPctOfPrice: null }).required).toBe(0.1);
  });
  it('tertiary market on a non-entry tier, and new competency on an industrial product, are flagged', () => {
    expect(issues({ market: 'Richmond VA', clusterTier: 'established' })).toMatch(/tertiary market contradicts/);
    expect(issues({ market: 'Richmond VA', clusterTier: 'entry' })).not.toMatch(/contradicts/);
    expect(issues({ newOperatingCompetency: true })).toMatch(/new operating competency contradicts/);
  });
});

describe('a confirmed path contradicts "no tenant over 50%"', () => {
  it('unless two tenants split the rent 50/50', () => {
    expect(floor({ ...PATH, singleTenant: false, pathTenantCount: null }).required).toBe(0.11);
    expect(floor({ ...PATH, singleTenant: false, pathTenantCount: 2 }).required).toBe(0.1);
    expect(issues({ ...PATH, singleTenant: false, pathTenantCount: 2 })).toMatch(/50\/50/);
  });
  it('a functional single-tenant building entered as not single-tenant is flagged, not repriced', () => {
    const over = { productType: 'functional-single-tenant', singleTenant: false };
    expect(floor(over).required).toBe(0.1);
    expect(issues(over)).toMatch(/functional-single-tenant/);
  });
  it('the form prefill for a 6-building deal never reaches the tier', () => {
    const form = dealToForm({ buildings: 6, sf: 90_000, estPrice: 1_400_000, market: 'Columbus OH' } as never);
    const i = AcquisitionInput.parse({ ...BASE, ...PATH, maxBuildingSf: null, ...buildInput(form, 'six') });
    expect(scoreAcquisition(i, ruleset, { now: NOW, rct: RCT }).floors.find((f) => f.id === 'irr')!.required).toBe(0.11);
  });
});

// Every blank and conflict over the tenancy facts, against an oracle written from the doctrine, not from the engine.
describe('exhaustive tenancy sweep', () => {
  const credits = [null, 1, 2, 3]; const terms = [null, 3, 5, 8]; const guar = [null, false, true];
  const tenants = credits.flatMap((c) => terms.flatMap((y) => guar.map((g) => [c, y, g] as const)));
  const walts = [null, 2, 5, 8, 12];
  const run = (over: Record<string, unknown>) => {
    const r = unleveredIrrFloor({ ...clean, ...over } as AcquisitionInput, ruleset, NOW);
    return { low: r.required, worst: r.requiredIfUnresolved ?? r.required, flagged: r.flags.length > 0 };
  };
  const clean = AcquisitionInput.parse({ ...BASE, ...PATH });
  type T = readonly [number | null, number | null, boolean | null];
  const tier = ([c, y, g]: T): number =>
    y === null || y < 4 || c === null || c < 2 ? 0.11 : c === 3 || (y >= 7 && g === true) ? 0.1 : 0.105;
  const facts = (a: T, b: T) => ({
    tenantCreditScore: a[0], remainingTermYears: a[1], tenantGuaranty: a[2],
    tenant2CreditScore: b[0], tenant2RemainingTermYears: b[1], tenant2Guaranty: b[2],
  });
  const BLANK: T = [null, null, null];

  it('one and two tenants: the floor equals the oracle, below +100 only when consistent, and tenant order never matters', () => {
    const bad: string[] = [];
    for (const a of tenants) for (const waltYears of walts) {
      for (const b of tenants) for (const pathTenantCount of [1, 2]) {
        const got = run({ ...facts(a, b), pathTenantCount, waltYears });
        let want: number;
        if (pathTenantCount === 1) {
          const term = a[1] !== null && waltYears !== null ? Math.min(a[1], waltYears) : a[1];
          want = b.some((x) => x !== null) ? 0.11 : tier([a[0], term, a[2]]);
        } else {
          const conflict = a[1] !== null && b[1] !== null && waltYears !== null
            && (waltYears < Math.min(a[1], b[1]) || waltYears > Math.max(a[1], b[1]));
          want = conflict ? 0.11 : Math.max(tier(a), tier(b));
        }
        const swapped = run({ ...facts(b, a), pathTenantCount, waltYears });
        const both = [a, b].every((t) => t.some((x) => x !== null));
        if (got.low !== want || got.worst !== want || (both && swapped.low !== got.low)) bad.push(JSON.stringify([a, b, pathTenantCount, waltYears, got, want]));
      }
    }
    expect(bad.slice(0, 5)).toEqual([]);
  });
  it('blanking any required fact never lowers the worst-case floor, and is always flagged on the path', () => {
    const bad: string[] = [];
    const required = ['singleTenant', 'singleTwoTenantPath', 'pathTenantCount', 'isPortfolio', 'totalSf', 'maxBuildingSf', 'vacantSfShareAtClose', 'productType', 'use'];
    for (const a of tenants) for (const b of [BLANK, ...tenants]) for (const singleTenant of [true, null]) {
      const pathTenantCount = b === BLANK ? 1 : 2;
      const base = { ...facts(a, b), pathTenantCount, singleTenant };
      const full = run(base);
      for (const k of required) {
        const blank = run({ ...base, [k]: null });
        // Blanking singleTenant with a count of 1 leaves nothing unknown: one tenant is a single tenant.
        const implied = k === 'singleTenant' && pathTenantCount === 1;
        if (blank.worst < full.worst || (!blank.flagged && !implied)) bad.push(JSON.stringify([k, base, full, blank]));
      }
    }
    expect(bad.slice(0, 5)).toEqual([]);
  });
});

describe('unknown tenant concentration on a confirmed path', () => {
  const unknown = { ...PATH, singleTenant: null, pathTenantCount: 2, remainingTermYears: 8, tenant2CreditScore: 3, tenant2RemainingTermYears: 8, unleveredIrr10yr: 0.102 };
  it('a +0 tier cannot decide the floor', () => {
    expect(floor(unknown)).toMatchObject({ required: 0.1, passed: true });
    expect(issues(unknown)).toMatch(/tenant concentration/);
  });
  it('a +50 tier is the worst case, not the flat +100', () => {
    expect(floor({ ...unknown, tenant2CreditScore: 2 }).actual).toBeNull();
    expect(floor({ ...unknown, tenant2CreditScore: 2, unleveredIrr10yr: 0.105 }).passed).toBe(true);
  });
});

describe('input hash', () => {
  const key = (over: Record<string, unknown>) => computeInputsVersion(AcquisitionInput.parse({ ...BASE, ...over }), ruleset);
  it('unknown and "no" portfolio status key apart on the path, where they decide differently', () => {
    expect(floor({ ...PATH, isPortfolio: null }).required).not.toBe(floor({ ...PATH, isPortfolio: false }).required);
    expect(key({ ...PATH, isPortfolio: null })).not.toBe(key({ ...PATH, isPortfolio: false }));
  });
  it('off the path they still share a key', () => {
    expect(key({ isPortfolio: null })).toBe(key({ isPortfolio: false }));
  });
});

describe('form round trip', () => {
  it('every add-on input survives buildInput -> contract -> inputToForm', () => {
    const form: Record<string, string> = {
      singleTenant: 'yes', singleTwoTenantPath: 'yes', pathTenantCount: '2', tenantCreditScore: '0', remainingTermYears: '5.5',
      tenantGuaranty: 'no', tenant2CreditScore: '3', tenant2RemainingTermYears: '8', tenant2Guaranty: 'yes',
      environmentalHeavyUse: 'yes', cleanPhaseTwo: 'no', newOperatingCompetency: 'no',
    };
    const parsed = AcquisitionInput.parse(buildInput(form, 'rt'));
    expect(parsed).toMatchObject({ pathTenantCount: 2, tenantCreditScore: 0, remainingTermYears: 5.5, tenantGuaranty: false, cleanPhaseTwo: false });
    expect(inputToForm(parsed)).toMatchObject(form);
  });
  it('the contract rejects out-of-range facts', () => {
    for (const bad of [{ tenantCreditScore: 4 }, { tenantCreditScore: 1.5 }, { pathTenantCount: 3 }, { remainingTermYears: -1 }]) {
      expect(AcquisitionInput.safeParse({ ...BASE, ...bad }).success).toBe(false);
    }
  });
});
