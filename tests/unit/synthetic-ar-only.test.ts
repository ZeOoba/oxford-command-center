// The synthetic generator's AR-only (former-tenant) registry stand-in (scripts/fixtures/build-synthetic-data.ts).
// A fixture regen must not leave an AR-only lease id dangling: the registry stand-in, the snapshot's
// tenantArrears key, its arBalances row and the AR mapping cache must all carry the SAME fake id, and the
// stand-in must hold no input name. Runs on the committed synthetic fixtures as input (no real data needed).
import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { build } from '../../scripts/fixtures/build-synthetic-data';
import { partitionPastTenantRows } from '../../server/ar/past-tenants';
import { AR_ONLY_LEASES_REL, parseArOnlyLeases } from '../../server/ar/ar-only-leases';

const FIXTURES = join(process.cwd(), 'fixtures', 'synthetic');
const SNAP = 'data/snapshots/portfolio.json';
const CACHE = 'data/ar-mapping-cache.json';
type O = Record<string, unknown>;

function put(root: string, rel: string, v: unknown): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), JSON.stringify(v));
}

/** A temp root where one roster tenant has vacated: its lease is off the roster, it is carried AR-only. */
function vacatedRoot(withRegistry: boolean): { root: string; gone: O } {
  const root = mkdtempSync(join(tmpdir(), 'synthetic-ar-only-'));
  const snap = JSON.parse(readFileSync(join(FIXTURES, SNAP), 'utf8')) as O;
  const leases = snap['leases'] as O[];
  const gone = leases.find((l) => typeof l['company'] === 'string' && typeof l['unit'] === 'string' && typeof l['propertyId'] === 'string')!;
  snap['leases'] = leases.filter((l) => l !== gone);
  const id = String(gone['id']);
  const arrears = { d30: 0, d60: 0, d90: 0, d90plus: 1234, sourceFile: null };
  (snap['tenantArrears'] as O)[id] = arrears;
  (snap['arBalances'] as O[]).push({
    leaseId: id, tenantName: gone['tenantName'], company: gone['company'], unit: gone['unit'],
    propertyKey: gone['propertyKey'], propertyId: gone['propertyId'], ...arrears, total: 1234, asOfDate: null,
  });
  put(root, SNAP, snap);
  const cache = JSON.parse(readFileSync(join(FIXTURES, CACHE), 'utf8')) as O;
  (cache['entries'] as O)['vacated tenant ar name'] = id;
  put(root, CACHE, cache);
  if (withRegistry) {
    put(root, AR_ONLY_LEASES_REL, {
      leases: [{
        id, tenantName: gone['tenantName'], company: gone['company'], unit: gone['unit'],
        propertyKey: gone['propertyKey'], propertyId: gone['propertyId'], note: 'vacated; liable until re-let',
      }],
    });
  }
  return { root, gone };
}

describe('synthetic generator: AR-only registry stand-in', () => {
  it('maps the AR-only id identically in the registry, tenantArrears, arBalances and the AR cache', async () => {
    const { root, gone } = vacatedRoot(true);
    const out = await build(root, false);
    const reg = parseArOnlyLeases(JSON.parse(out.contents.get(AR_ONLY_LEASES_REL)!), 'stand-in');
    expect(reg).toHaveLength(2);
    const [entry, sentinel] = reg as [(typeof reg)[number], (typeof reg)[number]];
    expect(sentinel.id).toBe('synthetic-sentinel-no-such-lease');

    const snap = JSON.parse(out.contents.get(SNAP)!) as O;
    const cache = JSON.parse(out.contents.get(CACHE)!) as { entries: Record<string, string> };
    expect(Object.keys(snap['tenantArrears'] as O)).toContain(entry.id);
    expect((snap['arBalances'] as O[]).map((b) => b['leaseId'])).toContain(entry.id);
    expect(Object.values(cache.entries)).toContain(entry.id);
    // Not orphaned, and not on the synthetic roster.
    expect(entry.id).not.toMatch(/^orphan-lease-/);
    expect((snap['leases'] as O[]).some((l) => l['id'] === entry.id)).toBe(false);
    // Identity: names replaced, property identity and suite kept, note is synthetic free text.
    expect(entry.id).not.toBe(gone['id']);
    expect(entry.company).not.toBe(gone['company']);
    expect(entry.tenantName).not.toBe(gone['tenantName']);
    expect(entry.unit).toBe(gone['unit']);
    expect(entry.propertyKey).toBe(gone['propertyKey']);
    expect(entry.propertyId).toBe(gone['propertyId']);
    expect(entry.note).not.toContain('liable');
    // The arBalances row carries the same aliased identity as the registry entry.
    const row = (snap['arBalances'] as O[]).find((b) => b['leaseId'] === entry.id)!;
    expect(row['company']).toBe(entry.company);
    expect(row['tenantName']).toBe(entry.tenantName);
  }, 120_000);

  it('a registry id that is back on the roster (collision) keeps the roster-named fake id', async () => {
    const root = mkdtempSync(join(tmpdir(), 'synthetic-ar-only-collision-'));
    const snap = JSON.parse(readFileSync(join(FIXTURES, SNAP), 'utf8')) as O;
    const lease = (snap['leases'] as O[]).find((l) => typeof l['company'] === 'string')!;
    put(root, SNAP, snap);
    put(root, CACHE, JSON.parse(readFileSync(join(FIXTURES, CACHE), 'utf8')));
    // Same id, but the stale registry entry names the tenant differently (no company).
    put(root, AR_ONLY_LEASES_REL, {
      leases: [{ id: lease['id'], tenantName: 'Someone Else', company: null, unit: lease['unit'] ?? null,
        propertyKey: lease['propertyKey'], propertyId: lease['propertyId'] ?? null, note: 'stale entry' }],
    });
    const out = await build(root, false);
    const synthLease = (JSON.parse(out.contents.get(SNAP)!)['leases'] as O[])[(snap['leases'] as O[]).indexOf(lease)]!;
    const reg = parseArOnlyLeases(JSON.parse(out.contents.get(AR_ONLY_LEASES_REL)!), 'stand-in');
    expect(reg[0]!.id).toBe(synthLease['id']);
    const unaffected = await build((() => {
      const r = mkdtempSync(join(tmpdir(), 'synthetic-ar-only-noreg-'));
      put(r, SNAP, snap);
      put(r, CACHE, JSON.parse(readFileSync(join(FIXTURES, CACHE), 'utf8')));
      return r;
    })(), false);
    const plain = (JSON.parse(unaffected.contents.get(SNAP)!)['leases'] as O[])[(snap['leases'] as O[]).indexOf(lease)]!;
    expect(synthLease['id']).toBe(plain['id']);
  }, 240_000);

  it('emits no registry stand-in when the input has no registry', async () => {
    const { root } = vacatedRoot(false);
    const out = await build(root, false);
    expect(out.contents.has(AR_ONLY_LEASES_REL)).toBe(false);
  }, 120_000);

  it('the committed stand-in is a valid registry holding only the sentinel', () => {
    const reg = parseArOnlyLeases(JSON.parse(readFileSync(join(FIXTURES, AR_ONLY_LEASES_REL), 'utf8')), 'committed');
    expect(reg.map((l) => l.id)).toEqual(['synthetic-sentinel-no-such-lease']);
  });

  it('replaces the names of past tenants that only the review queue knows, and keeps a past ruling a past ruling', async () => {
    const root = mkdtempSync(join(tmpdir(), 'synthetic-past-queue-'));
    put(root, SNAP, JSON.parse(readFileSync(join(FIXTURES, SNAP), 'utf8')));
    put(root, CACHE, { entries: { 'past::quillon movers inc': 'SKIP' }, savedAt: '' });
    put(root, 'config/local/ar-seed-mappings.json', { confirmed: [{ name: 'Quillon Movers', leaseId: 'SKIP', why: 'x', past: true }, { name: 'Other Co', leaseId: 'SKIP', why: 'x' }] });
    const names = ['Wexlorne Upholstery LLC', 'Dorvane, Hilbert'];
    const { review } = partitionPastTenantRows(names.map((tenant) => ({ tenant, property: '10 Sample Rd', d30: 1, d60: 0, d90: 0, d90plus: 0 })), {}, [], []);
    const unitRow = { ...review[0]!, tenant: '10 Sample Rd / C 4 (storage)' };
    put(root, 'data/ar/review-queue.json', [...review, unitRow].map((r) => ({ ...r, sourceFile: 'x.xls', queuedAt: '2026-10-13T00:00:00.000Z' })));
    const out = await build(root, false);
    expect(out.contents.get('data/ar/review-queue.json')!.toLowerCase()).not.toMatch(/wexlorne|dorvane|hilbert/);
    expect(out.contents.get('data/ar/review-queue.json')!).toContain('10 Sample Rd / C 4 (storage)');
    const keys = Object.keys((JSON.parse(out.contents.get(CACHE)!) as { entries: O }).entries);
    expect(keys).toEqual([expect.stringMatching(/^past::/)]);
    expect(keys[0]).not.toContain('quillon');
    const seeds = (JSON.parse(out.contents.get('config/local/ar-seed-mappings.json')!) as { confirmed: O[] }).confirmed;
    expect(seeds.map((c) => c['past'])).toEqual([true, undefined]);
  }, 120_000);
});
