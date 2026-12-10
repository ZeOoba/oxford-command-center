// Collections alerts for AR-only (former-tenant) leases (server/ar/ar-only-leases.ts).
//
// An AR-only lease never enters snapshot.leases, so its identity reaches evaluateConditions only
// through snapshot.arBalances (deriveArBalances joins tenantArrears to the roster, falling back to
// the registry). The collections loop and the ar-stale notice fall back to that identity when a
// tenantArrears key is not on the roster. Buckets always come from tenantArrears (the same record
// the roster path reads), the per-record staleness gate applies unchanged, and the roster wins on
// a shared id.
import { describe, it, expect } from 'vitest';
import type { PortfolioSnapshot, Lease, TenantArrears, ArBalance } from '@contracts/index';
import { evaluateConditions } from '@analytics/index';

const ASOF = '2026-06-20';
const NOW = Date.parse('2026-06-20T12:00:00.000Z');
const opts = { now: NOW };
const fresh = new Date(NOW - 5 * 86_400_000);
const stale = new Date(NOW - 40 * 86_400_000);

function snap(over: Partial<PortfolioSnapshot> = {}): PortfolioSnapshot {
  const base = {
    meta: { schemaVersion: '1.0.0', asOf: ASOF, generatedAt: '2026-06-20T00:00:00.000Z', source: 't', scenario: 'Base' },
    assumptions: { activeScenario: 'Base', revenueFactor: 1, vacancyFactor: 1, exitCapFactor: 1, thresholds: { balloonAlertMonths: 18, concentrationYellow: 0.25, concentrationRed: 0.5 }, asOf: ASOF },
    properties: [], leases: [], loans: [], deals: [], insurance: [], tasks: [], counterparties: [],
    renewalStages: {}, tenantNotes: {}, dealComps: {}, noiBudgets: {}, quickbooks: null, dataQuality: [],
    tenantArrears: {}, arBalances: [],
    acquisitionInputs: {},
    cash: { asOf: ASOF, totalCash: 0, activeEntities: 0, largestEntity: null, concentrationTopPct: null, cagr: null, entities: [], history: [] },
  };
  return { ...base, ...over } as unknown as PortfolioSnapshot;
}

const rosterLease: Lease = {
  id: 'l1', propertyKey: 'Prop A', propertyId: 'p1', tenantName: 'Tenant A', unit: '100', company: 'Acme Co',
  sf: 1000, monthlyRent: 1000, rentPerSf: null, leaseStart: null, leaseEnd: null, escalationDate: null,
  escalationPct: null, status: 'Active', annualRent: 12000, monthsToExpiry: null, flags: [],
};

function rec(b: Partial<TenantArrears>, asOfDate: Date | null | undefined = fresh): TenantArrears {
  const r: TenantArrears = { d30: 0, d60: 0, d90: 0, d90plus: 0, sourceFile: null, ...b };
  if (asOfDate !== undefined) r.asOfDate = asOfDate;
  return r;
}

/** An arBalances row as deriveArBalances would emit it for an AR-only registry entry. */
function bal(leaseId: string, a: TenantArrears, id: Partial<ArBalance> = {}): ArBalance {
  return {
    leaseId, tenantName: 'Former Tenant', company: 'Gone LLC', unit: '200', propertyKey: 'Prop B', propertyId: 'p2',
    d30: a.d30, d60: a.d60, d90: a.d90, d90plus: a.d90plus, total: a.d30 + a.d60 + a.d90 + a.d90plus,
    asOfDate: a.asOfDate ?? null, sourceFile: a.sourceFile ?? null,
    ...id,
  };
}

describe('collections alerts — AR-only (former-tenant) leases', () => {
  it('a fresh 60+ balance on an AR-only lease raises a critical collections alert with its registry identity', () => {
    const a = rec({ d30: 500, d90plus: 3000 });
    const out = evaluateConditions(snap({ tenantArrears: { x1: a }, arBalances: [bal('x1', a)] }), opts);
    const ins = out.find((i) => i.id === 'arrears-x1');
    expect(ins).toBeDefined();
    expect(ins?.severity).toBe('critical');
    expect(ins?.category).toBe('collections');
    expect(ins?.entityType).toBe('lease');
    expect(ins?.entityId).toBe('x1');
    expect(ins?.impactAnnualUsd).toBe(3500);
    expect(ins?.title).toContain('Gone LLC');
    expect(ins?.title).toMatch(/former tenant/i);
    expect(ins?.detail).toContain('Prop B 200');
    expect(ins?.provenance).toBe('real');
    expect(ins?.spine).toBe('A');
  });

  it('a material under-60 balance on an AR-only lease raises a warning', () => {
    const a = rec({ d30: 6000 });
    const out = evaluateConditions(snap({ tenantArrears: { x1: a }, arBalances: [bal('x1', a)] }), opts);
    const ins = out.find((i) => i.id === 'arrears-x1');
    expect(ins?.severity).toBe('warning');
    expect(ins?.title).toMatch(/former tenant/i);
  });

  it('a below-material under-60 or all-zero AR-only record raises nothing', () => {
    const small = rec({ d30: 100 });
    const zero = rec({});
    const out = evaluateConditions(snap({
      tenantArrears: { x1: small, x2: zero },
      arBalances: [bal('x1', small), bal('x2', zero)],
    }), opts);
    expect(out.some((i) => i.category === 'collections')).toBe(false);
  });

  it('falls back to tenantName when the AR-only entry has no company, and omits a null unit', () => {
    const a = rec({ d90: 2000 });
    const out = evaluateConditions(snap({
      tenantArrears: { x1: a }, arBalances: [bal('x1', a, { company: null, unit: null })],
    }), opts);
    const ins = out.find((i) => i.id === 'arrears-x1');
    expect(ins?.title).toContain('Former Tenant');
    expect(ins?.detail.startsWith('Prop B (former tenant, vacated) ·')).toBe(true);
  });

  it('buckets come from tenantArrears, not the arBalances projection', () => {
    // A projection that disagrees with the record (e.g. read from an older mirror) must not drive severity.
    const a = rec({ d90plus: 4000 });
    const out = evaluateConditions(snap({
      tenantArrears: { x1: a }, arBalances: [bal('x1', rec({ d30: 10 }))],
    }), opts);
    const ins = out.find((i) => i.id === 'arrears-x1');
    expect(ins?.severity).toBe('critical');
    expect(ins?.impactAnnualUsd).toBe(4000);
  });

  it('an arBalances row with no tenantArrears record raises nothing', () => {
    const out = evaluateConditions(snap({ tenantArrears: {}, arBalances: [bal('x1', rec({ d90plus: 4000 }))] }), opts);
    expect(out.some((i) => i.id === 'arrears-x1')).toBe(false);
  });

  it('a stale AR-only record is withheld and the ar-stale notice names it, not as an unmatched record', () => {
    const a = rec({ d90plus: 4000 }, stale);
    const out = evaluateConditions(snap({ tenantArrears: { x1: a }, arBalances: [bal('x1', a)] }), opts);
    expect(out.some((i) => i.id === 'arrears-x1')).toBe(false);
    const notice = out.find((i) => i.id === 'ar-stale');
    expect(notice).toBeDefined();
    expect(notice?.detail).toContain('Gone LLC (Prop B 200, former tenant)');
    expect(notice?.detail).not.toMatch(/unmatched record/);
  });

  it('a stale AR-only record does not suppress a fresh roster lease, and vice versa', () => {
    const arOnly = rec({ d90plus: 4000 }, stale);
    const out = evaluateConditions(snap({
      leases: [rosterLease],
      tenantArrears: { l1: rec({ d90plus: 2000 }), x1: arOnly },
      arBalances: [bal('x1', arOnly)],
    }), opts);
    expect(out.find((i) => i.id === 'arrears-l1')?.severity).toBe('critical');
    expect(out.some((i) => i.id === 'arrears-x1')).toBe(false);

    const out2 = evaluateConditions(snap({
      leases: [rosterLease],
      tenantArrears: { l1: rec({ d90plus: 2000 }, stale), x1: rec({ d90plus: 4000 }) },
      arBalances: [bal('x1', rec({ d90plus: 4000 }))],
    }), opts);
    expect(out2.some((i) => i.id === 'arrears-l1')).toBe(false);
    expect(out2.find((i) => i.id === 'arrears-x1')?.severity).toBe('critical');
  });

  it('roster wins: an id on both the roster and arBalances raises exactly one alert, with the roster identity', () => {
    const a = rec({ d90plus: 4000 });
    const out = evaluateConditions(snap({
      leases: [rosterLease],
      tenantArrears: { l1: a },
      arBalances: [bal('l1', a)], // a registry collision that slipped into the projection
    }), opts);
    const hits = out.filter((i) => i.id === 'arrears-l1');
    expect(hits).toHaveLength(1);
    expect(hits[0]?.title).toContain('Acme Co');
    expect(hits[0]?.title).not.toMatch(/former tenant/i);
    expect(hits[0]?.detail).toContain('Prop A 100');
  });

  it('roster wins in the ar-stale notice too', () => {
    const a = rec({ d90plus: 4000 }, stale);
    const out = evaluateConditions(snap({ leases: [rosterLease], tenantArrears: { l1: a }, arBalances: [bal('l1', a)] }), opts);
    const detail = out.find((i) => i.id === 'ar-stale')?.detail ?? '';
    expect(detail).toContain('Acme Co (Prop A 100)');
    expect(detail).not.toContain('former tenant');
  });

  it('the ar-stale named list does not depend on tenantArrears key order (7+ stale records, MAX_NAMED cut)', () => {
    const ids = ['x7', 'x3', 'x1', 'x6', 'x2', 'x5', 'x4', 'x8'];
    const recs = Object.fromEntries(ids.map((id) => [id, rec({ d90plus: 100 }, stale)]));
    const arBalances = ids.map((id) => bal(id, recs[id]!, { company: `Co ${id}` }));
    const detail = (keys: string[]): string =>
      evaluateConditions(snap({ tenantArrears: Object.fromEntries(keys.map((k) => [k, recs[k]!])), arBalances }), opts)
        .find((i) => i.id === 'ar-stale')?.detail ?? '';
    const a = detail(ids);
    expect(a).toBe(detail([...ids].reverse()));
    expect(a).toContain('Co x1');
    expect(a).not.toContain('Co x8');
    expect(a).toContain('+2 more');
  });

  it('a record in neither leases nor arBalances is still an unmatched orphan: no alert, named as unmatched', () => {
    const a = rec({ d90plus: 4000 }, stale);
    const out = evaluateConditions(snap({ tenantArrears: { ghost: a } }), opts);
    expect(out.some((i) => i.id === 'arrears-ghost')).toBe(false);
    expect(out.find((i) => i.id === 'ar-stale')?.detail).toContain('unmatched record ghost');

    const out2 = evaluateConditions(snap({ tenantArrears: { ghost: rec({ d90plus: 4000 }) } }), opts);
    expect(out2.some((i) => i.category === 'collections')).toBe(false);
  });

  it('a snapshot without arBalances (legacy payload) behaves exactly as before', () => {
    const s = snap({ leases: [rosterLease], tenantArrears: { l1: rec({ d90plus: 2000 }), x1: rec({ d90plus: 4000 }) } });
    delete (s as { arBalances?: unknown }).arBalances;
    const out = evaluateConditions(s, opts);
    expect(out.find((i) => i.id === 'arrears-l1')?.severity).toBe('critical');
    expect(out.some((i) => i.id === 'arrears-x1')).toBe(false);
  });

  it('output does not depend on tenantArrears key order (roster and AR-only alerts all present, same result)', () => {
    const a1 = rec({ d90plus: 1000 });
    const a2 = rec({ d90plus: 9000 });
    const l1 = rec({ d90plus: 2000 });
    const arBalances = [bal('x2', a2, { company: 'Second LLC' }), bal('x1', a1)];
    const run = (tenantArrears: Record<string, TenantArrears>): string[] =>
      evaluateConditions(snap({ leases: [rosterLease], tenantArrears, arBalances }), opts)
        .filter((i) => i.category === 'collections')
        .map((i) => `${i.id}|${i.severity}|${i.title}|${i.detail}`);
    const a = run({ x2: a2, l1, x1: a1 });
    const b = run({ x1: a1, l1, x2: a2 });
    expect(a).toEqual(b);
    expect(a.map((x) => x.split('|')[0]).sort()).toEqual(['arrears-l1', 'arrears-x1', 'arrears-x2']);
  });
});
