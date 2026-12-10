// server/ar/ar-only-leases.ts: a former tenant who has vacated but still owes rent has no roster row,
// so its human-confirmed AR mapping dangles and its arrears drop out of arBalances. The AR-only
// registry (gitignored config/local file) restores the lease identity for AR purposes ONLY: the
// reconcile cache check, the importers' confirmed-mapping validation, the unit-only re-let guard and
// the arBalances join. It never becomes a fresh-match candidate and never enters snapshot.leases.
// Temp roots and pseudonymous ids only; no real data.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AR_ONLY_LEASES_REL,
  arOnlyLeasesPath,
  loadArOnlyLeasesOrWarn,
  arOnlyOutsideRoster,
  arOnlyUnitLeases,
  loadArOnlyLeases,
  parseArOnlyLeases,
  type ArOnlyLease,
} from '../../server/ar/ar-only-leases';
import { deriveArBalances } from '../../server/ar/derive-ar-balances';
import { runCacheCheck } from '../../server/ar/mapping-cache-basis';
import { resolveByUnit, type UnitLease } from '../../server/ar/resolve-by-unit';
import { applyOverlay } from '../../server/overlay';
import type { Lease } from '../../src/contracts/lease';
import type { PortfolioSnapshot } from '../../src/contracts/index';

const roots: string[] = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function rootWith(body?: string): string {
  const root = mkdtempSync(join(tmpdir(), 'ar-only-'));
  roots.push(root);
  if (body !== undefined) {
    mkdirSync(dirname(join(root, AR_ONLY_LEASES_REL)), { recursive: true });
    writeFileSync(join(root, AR_ONLY_LEASES_REL), body);
  }
  return root;
}

const FORMER: ArOnlyLease = {
  id: 'prop-x-7-former-co',
  tenantName: 'Pat Former',
  company: 'Former Co',
  unit: '7',
  propertyKey: 'Prop X',
  propertyId: 'prop-x',
  note: 'vacated; liable until re-let',
};

function lease(over: Partial<Lease> & { id: string }): Lease {
  return {
    id: over.id,
    propertyKey: over.propertyKey ?? 'Prop X',
    propertyId: over.propertyId ?? 'prop-x',
    tenantName: over.tenantName ?? 'Tenant',
    unit: over.unit ?? null,
    company: over.company ?? null,
    sf: 0,
    monthlyRent: over.monthlyRent ?? 0,
    rentPerSf: null,
    leaseStart: null,
    leaseEnd: null,
    escalationDate: null,
    escalationPct: null,
    status: over.status ?? 'Active',
    annualRent: over.annualRent ?? 0,
    monthsToExpiry: null,
    flags: [],
  };
}

describe('loadArOnlyLeases', () => {
  it('returns [] when the registry file is absent (behavior identical to no feature)', () => {
    expect(loadArOnlyLeases(rootWith())).toEqual([]);
  });

  it('reads a well-formed registry', () => {
    const root = rootWith(JSON.stringify({ leases: [FORMER] }));
    expect(loadArOnlyLeases(root)).toEqual([FORMER]);
  });

  it('fails loudly on malformed JSON, naming the file', () => {
    expect(() => loadArOnlyLeases(rootWith('{not json'))).toThrow(/ar-only-leases\.local\.json/);
  });

  it('fails loudly on an entry missing a required identity field', () => {
    const { tenantName: _drop, ...bad } = FORMER;
    expect(() => loadArOnlyLeases(rootWith(JSON.stringify({ leases: [bad] })))).toThrow(/tenantName/);
  });

  it('rejects duplicate ids inside the registry', () => {
    expect(() => parseArOnlyLeases({ leases: [FORMER, FORMER] }, 'x')).toThrow(/duplicate/i);
  });

  it('rejects a registry whose leases is not an array', () => {
    expect(() => parseArOnlyLeases({ leases: FORMER }, 'x')).toThrow(/leases/);
  });
});

describe('registry path and the snapshot-writer loader', () => {
  it('an explicit root wins over AR_ONLY_LEASES', () => {
    expect(arOnlyLeasesPath('/r', { AR_ONLY_LEASES: '/elsewhere.json' })).toBe(join('/r', AR_ONLY_LEASES_REL));
  });

  it('with no root, AR_ONLY_LEASES overrides the default (the suite points it at an absent file)', () => {
    expect(arOnlyLeasesPath(undefined, { AR_ONLY_LEASES: join(tmpdir(), 'x.json') })).toBe(join(tmpdir(), 'x.json'));
    expect(loadArOnlyLeases()).toEqual([]);
  });

  it('loadArOnlyLeasesOrWarn warns and returns [] on a malformed registry instead of throwing', () => {
    const warnings: string[] = [];
    expect(loadArOnlyLeasesOrWarn(rootWith('{bad'), (m) => warnings.push(m))).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/ignored/);
  });
});

describe('arOnlyOutsideRoster', () => {
  it('keeps entries absent from the roster', () => {
    expect(arOnlyOutsideRoster([FORMER], ['a', 'b'])).toEqual({ active: [FORMER], collisions: [] });
  });

  it('drops and reports an entry whose id is back on the roster (roster wins)', () => {
    expect(arOnlyOutsideRoster([FORMER], [FORMER.id])).toEqual({ active: [], collisions: [FORMER.id] });
  });
});

describe('reconcile cache check with AR-only ids', () => {
  const cache = { savedAt: '2026-12-10T00:00:00.000Z', entries: { 'former co': FORMER.id, 'gone co': 'SKIP' } };

  it('FAILS without the AR-only lease (the regression this fixes)', () => {
    expect(runCacheCheck('workbook', ['live-1'], cache, '.').failed).toBe(true);
  });

  it('PASSES once the AR-only id joins the roster', () => {
    const { active } = arOnlyOutsideRoster([FORMER], ['live-1']);
    expect(runCacheCheck('workbook', ['live-1', ...active.map((l) => l.id)], cache, '.').failed).toBe(false);
  });
});

describe('deriveArBalances with AR-only leases', () => {
  const arrears = { [FORMER.id]: { d30: 0, d60: 0, d90: 0, d90plus: 1234.56 } };

  it('skips the record as an orphan without the registry (current behavior)', () => {
    expect(deriveArBalances([lease({ id: 'live-1' })], arrears)).toEqual([]);
  });

  it('attributes the record to the AR-only identity', () => {
    const out = deriveArBalances([lease({ id: 'live-1' })], arrears, [FORMER]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      leaseId: FORMER.id,
      tenantName: 'Pat Former',
      company: 'Former Co',
      unit: '7',
      propertyKey: 'Prop X',
      propertyId: 'prop-x',
      total: 1234.56,
    });
  });

  it('prefers the roster lease when the same id is in both', () => {
    const out = deriveArBalances([lease({ id: FORMER.id, tenantName: 'Roster Name' })], arrears, [FORMER]);
    expect(out).toHaveLength(1);
    expect(out[0]!.tenantName).toBe('Roster Name');
  });

  it('orders equal-total, equal-name rows by leaseId regardless of tenantArrears key order', () => {
    const roster = [lease({ id: 'new-suite', tenantName: 'Pat Former' })];
    const a = { d30: 100, d60: 0, d90: 0, d90plus: 0 };
    const old = { ...FORMER, id: 'old-suite' };
    const one = deriveArBalances(roster, { 'new-suite': a, 'old-suite': a }, [old]).map((b) => b.leaseId);
    const two = deriveArBalances(roster, { 'old-suite': a, 'new-suite': a }, [old]).map((b) => b.leaseId);
    expect(one).toEqual(['new-suite', 'old-suite']);
    expect(two).toEqual(one);
  });

  it('still skips a true orphan', () => {
    expect(deriveArBalances([], { nobody: { d30: 5, d60: 0, d90: 0, d90plus: 0 } }, [FORMER])).toEqual([]);
  });
});

describe('applyOverlay threads AR-only leases into arBalances only', () => {
  const snap = { deals: [], tasks: [], leases: [lease({ id: 'live-1' })] } as unknown as PortfolioSnapshot;
  const overlay = {
    dealStages: {},
    tasks: [],
    renewalStages: {},
    tenantNotes: {},
    dealComps: {},
    noiBudgets: {},
    tenantArrears: { [FORMER.id]: { d30: 0, d60: 0, d90: 0, d90plus: 10 } },
    acquisitionInputs: {},
    leaseRunAssumptions: {},
    marketRents: {},
  } as unknown as Parameters<typeof applyOverlay>[1];

  it('joins the AR-only balance and leaves snapshot.leases untouched', () => {
    const merged = applyOverlay(snap, overlay, [FORMER]);
    expect(merged.arBalances.map((b) => b.leaseId)).toEqual([FORMER.id]);
    expect(merged.leases.map((l) => l.id)).toEqual(['live-1']);
  });

  it('defaults to no AR-only leases', () => {
    expect(applyOverlay(snap, overlay).arBalances).toEqual([]);
  });
});

describe('arOnlyUnitLeases: unit-only rows on a re-let suite go to review', () => {
  const live: UnitLease = { id: 'prop-x-7-new-co', unit: '7', propertyId: 'prop-x', status: 'Active', annualRent: 12000, monthlyRent: 1000 };
  const row = { unit: '7', property: 'Prop X', d30: 100, d30plus: 0 };

  it('without the AR-only sibling, the new tenant takes an exact auto-write (the hazard)', () => {
    expect(resolveByUnit(row, [live], 'prop-x')).toMatchObject({ leaseId: live.id, confidence: 'exact' });
  });

  it('with the AR-only sibling as Expired, the row is ambiguous and goes to review', () => {
    const units = [live, ...arOnlyUnitLeases([FORMER], [live.id])];
    expect(resolveByUnit(row, units, 'prop-x')).toMatchObject({ leaseId: null, ambiguous: true });
  });

  it('marks AR-only unit leases dead and skips ids already on the roster or with no property', () => {
    const noProp: ArOnlyLease = { ...FORMER, id: 'no-prop', propertyId: null };
    const out = arOnlyUnitLeases([FORMER, noProp], ['other']);
    expect(out).toEqual([{ id: FORMER.id, unit: '7', propertyId: 'prop-x', status: 'Expired', annualRent: 0, monthlyRent: 0, tenantName: 'Pat Former' }]);
    expect(arOnlyUnitLeases([FORMER], [FORMER.id])).toEqual([]);
  });
});
