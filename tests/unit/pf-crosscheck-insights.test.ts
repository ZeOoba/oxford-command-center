// @vitest-environment node
//
// tests/unit/pf-crosscheck-insights.test.ts — the brief-facing wrapper: loads PF, runs the tax-timing and
// insurance-ledger checks, and is FAIL-OPEN and FAIL-LOUD. A stale / unreadable / invalid dataset must
// never turn into confident findings, and must never vanish silently either.
// Runs over the committed synthetic snapshot + PF dataset (fixtures/synthetic); findings are forced by
// editing a cloned copy, so no assertion depends on the synthetic values themselves.
import { readFileSync } from 'node:fs';
import ExcelJS from 'exceljs';
import { describe, expect, it, vi } from 'vitest';
import type { DataQualityFlag } from '@contracts/index';
import { parsePropertyFinancialsDataset, type PfDataset } from '@contracts/property-financials';
import type { PfLoadResult } from '../../server/property-financials/loader';
import { pfCrosscheckInsights } from '../../server/property-financials/crosscheck-insights';
import { policyEntityResolver } from '../../server/property-financials/insurance-ledger';
import { ENTITY_TO_CANONICAL } from '../../server/property-financials/mapping';
import { CANON_PROPERTIES } from '../../server/warehouse/property-master';
import { parseProperties } from '../../server/workbook/sheets/properties';
import { OWNERSHIP_BLANK_FIELD } from '../../src/analytics/property-basis';

const TAX = 'Real estate & property tax';
const baseDs = parsePropertyFinancialsDataset(JSON.parse(readFileSync('fixtures/synthetic/data/property-financials/dataset.json', 'utf8')));
const snapshot = JSON.parse(readFileSync('fixtures/synthetic/data/snapshots/portfolio.json', 'utf8'));
const NOW = new Date('2026-12-07T12:00:00Z');
const YEAR = baseDs.meta.as_of.slice(0, 4);
const PRIOR = String(Number(YEAR) - 1);
const FULL = Number(baseDs.meta.as_of.slice(5, 7));

type Own = { id: string; name: string; oxfordOwnPct?: number | null };
const props = snapshot.properties as Own[];
const ownOf = (id: string) => props.find((p) => p.id === id)?.oxfordOwnPct ?? 1;

/** Monthly entities with a full prior YTD and a tax base big enough to clear the dollar floor, mapped to a snapshot property. */
function taxCandidates(ds: PfDataset): { entity: string; id: string; own: number }[] {
  const out: { entity: string; id: string; own: number }[] = [];
  for (const [entity, h] of Object.entries(ds.history)) {
    const id = ENTITY_TO_CANONICAL[entity]?.id;
    if (!h?.monthly || !id || !props.some((p) => p.id === id)) continue;
    const cur = h.ytd[YEAR];
    const pri = h.ytd[PRIOR];
    if (!cur || !pri || cur.n !== FULL || pri.n !== FULL || !((pri.cats[TAX] ?? 0) > 20_000)) continue;
    out.push({ entity, id, own: ownOf(id) });
  }
  return out;
}

/** Clone the dataset and force a tax DROP on `entity` (current YTD = 30% of prior). */
function withTaxDrop(entity: string): PfDataset {
  const ds = structuredClone(baseDs);
  const h = ds.history[entity as keyof typeof ds.history]!;
  h.ytd[YEAR]!.cats[TAX] = (h.ytd[PRIOR]!.cats[TAX] ?? 0) * 0.3;
  return ds;
}

const meta = (staleness: 'fresh' | 'stale') => ({
  version: 'v03', generated: '2026-12-05', as_of: baseDs.meta.as_of, basis: 'cash', sha256: 'x', csvSha256: null, csvError: null,
  ageDays: staleness === 'fresh' ? 7 : 90, staleness, stalenessReason: staleness === 'fresh' ? null : 'as-of date is 90 days old (> 45)',
});
const loaded = (over: Partial<PfLoadResult>, ds: PfDataset = baseDs): PfLoadResult =>
  ({ availability: 'ok', readError: null, lastGoodLoadedAt: null, issues: [], dataset: ds, meta: meta('fresh'), ...over }) as PfLoadResult;
const run = (res: PfLoadResult | Error, snap = snapshot) =>
  pfCrosscheckInsights(snap, NOW, '/pf', () => (res instanceof Error ? Promise.reject(res) : Promise.resolve(res)));

const full = taxCandidates(baseDs).find((c) => c.own === 1);
const half = taxCandidates(baseDs).find((c) => c.own !== 1);

describe('pfCrosscheckInsights', () => {
  it('synthetic fixtures provide the candidates these tests need', () => {
    expect(full).toBeDefined();
    expect(half).toBeDefined();
  });

  it('fresh dataset: emits a forced tax drop with a stable id, none critical, sorted', async () => {
    const out = await run(loaded({}, withTaxDrop(full!.entity)));
    const ids = out.map((i) => i.id);
    expect(ids).toContain(`pf-tax-drop-${full!.id}-ytd${YEAR}`);
    expect(out.every((i) => i.severity !== 'critical')).toBe(true);
    expect(ids).toEqual([...ids].sort());
  });

  it('titles use the snapshot property name, not the PF label', async () => {
    const out = await run(loaded({}, withTaxDrop(full!.entity)));
    const t = out.find((i) => i.id === `pf-tax-drop-${full!.id}-ytd${YEAR}`)!;
    const name = props.find((p) => p.id === full!.id)!.name;
    expect(t.title).toContain(name);
  });

  it('uses the dataset as-of year for the YTD comparison (not a hard-coded year)', async () => {
    const out = await run(loaded({}, withTaxDrop(full!.entity)));
    expect(out.some((i) => i.id.endsWith(`-ytd${YEAR}`))).toBe(true);
  });

  it('stale dataset: one warning, no findings from old data', async () => {
    const out = await run(loaded({ meta: meta('stale') as PfLoadResult['meta'] }, withTaxDrop(full!.entity)));
    expect(out).toHaveLength(1);
    expect(out[0]!.id).toBe('brief-pf-crosschecks-unavailable');
    expect(out[0]!.severity).toBe('warning');
    expect(out[0]!.detail).toMatch(/90 days/);
  });

  it.each(['unreadable', 'invalid'] as const)('%s dataset: one warning with the reason', async (availability) => {
    const out = await run(loaded({ availability, dataset: null, meta: null, readError: 'boom' }));
    expect(out).toHaveLength(1);
    expect(out[0]!.id).toBe('brief-pf-crosschecks-unavailable');
    expect(out[0]!.detail).toMatch(/boom|unreadable|invalid/i);
  });

  it('missing dataset (mirror / fresh worktree): skipped quietly, like the missing-warehouse path', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const out = await run(loaded({ availability: 'missing', dataset: null, meta: null }));
    expect(out).toEqual([]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('a failure in the insurance check does not take the tax findings down with it', async () => {
    const broken = { ...snapshot, insurance: null };
    const out = await run(loaded({}, withTaxDrop(full!.entity)), broken);
    expect(out.some((i) => i.id.startsWith('pf-tax-drop-'))).toBe(true);
    const warn = out.find((i) => i.id === 'brief-pf-insurance-ledger-unavailable')!;
    expect(warn.severity).toBe('warning');
    expect(out.some((i) => i.id.startsWith('pf-ins-'))).toBe(false);
  });

  it('a blank Expires cell on a lapsed policy does not disable the cross-checks', async () => {
    const blank = {
      ...snapshot,
      insurance: snapshot.insurance.map((p: { status: string }, i: number) => (i === 0 ? { ...p, status: 'Expired', expires: null } : p)),
    };
    const out = await run(loaded({}), blank);
    expect(out.some((i) => i.id === 'brief-pf-crosschecks-unavailable')).toBe(false);
    expect(out.some((i) => i.id === 'brief-pf-insurance-ledger-unavailable')).toBe(false);
  });

  it('a dataset that loaded WITH a read error (last-good served after a failed refresh) is not trusted', async () => {
    const out = await run(loaded({ readError: 'EBUSY on refresh' }));
    expect(out).toHaveLength(1);
    expect(out[0]!.id).toBe('brief-pf-crosschecks-unavailable');
    expect(out[0]!.detail).toMatch(/EBUSY/);
  });

  it('amounts are the ORA share: a partly owned asset says so', async () => {
    const out = await run(loaded({}, withTaxDrop(half!.entity)));
    const t = out.find((i) => i.id === `pf-tax-drop-${half!.id}-ytd${YEAR}`)!;
    expect(t.detail).toMatch(/ORA share/);
  });

  // 1851 S Club Solar has P&L in the PF dataset but no workbook row, so the snapshot cannot supply its share.
  describe('an entity with no usable workbook ownership takes the property-master share, never 100%', () => {
    const SOLAR = '1851 South Club Solar';
    const solarId = ENTITY_TO_CANONICAL[SOLAR]!.id;
    const master = CANON_PROPERTIES.find((p) => p.id === solarId)!.ownershipPct;
    /** Solar tax YTD forced from $100,000 to $40,000: a $60,000 gap at 100%. Its file ends in Sep 2026, and a
     *  short year raises no alert, so both years are marked complete here. */
    const solarDrop = (): PfDataset => {
      const ds = structuredClone(baseDs);
      const h = ds.history[SOLAR as keyof typeof ds.history]!;
      h.ytd[PRIOR]!.n = FULL;
      h.ytd[YEAR]!.n = FULL;
      h.ytd[PRIOR]!.cats[TAX] = 100_000;
      h.ytd[YEAR]!.cats[TAX] = 40_000;
      return ds;
    };
    const taxDetail = async (id: string, ds: PfDataset, snap = snapshot) =>
      (await run(loaded({}, ds), snap)).find((i) => i.id === `pf-tax-drop-${id}-ytd${YEAR}`)?.detail;
    const withOwn = (id: string, oxfordOwnPct: number) => ({
      ...snapshot,
      properties: [...props.filter((p) => p.id !== id), { ...props.find((p) => p.id !== id)!, id, name: id, oxfordOwnPct }],
    });

    it('absent from the workbook: tax alert quotes the master share', async () => {
      expect(props.some((p) => p.id === solarId)).toBe(false);
      expect(master).toBe(0.25);
      const detail = await taxDetail(solarId, solarDrop());
      expect(detail).toContain('flattered by about $15,000 (ORA share, 25% of the 100%-basis figure)');
    });

    /** One Property NOI row (ownership is column 9) through the real workbook reader. */
    const readRow = (name: string, ownership: number | string | null) => {
      const ws = new ExcelJS.Workbook().addWorksheet('Property NOI');
      ws.addRow([1, name, 'Industrial', 10_000, 1, 1, new Date('2020-01-01'), 2_000_000, ownership, 1_000_000, 300_000, 100_000, 200_000, 200_000, null, 200_000]);
      const flags: DataQualityFlag[] = [];
      const [property] = parseProperties(ws, flags).properties;
      return { property: property!, flags };
    };
    const RED_BRANCH = '9050 Red Branch';
    const redBranchId = ENTITY_TO_CANONICAL[RED_BRANCH]!.id;
    const redBranchName = CANON_PROPERTIES.find((p) => p.id === redBranchId)!.name;
    const redBranchDrop = (): PfDataset => {
      const ds = structuredClone(baseDs);
      const h = ds.history[RED_BRANCH as keyof typeof ds.history]!;
      h.ytd[PRIOR]!.cats[TAX] = 100_000;
      h.ytd[YEAR]!.cats[TAX] = 40_000;
      return ds;
    };
    const withRow = (ownership: number | string | null) => {
      const { property } = readRow(redBranchName, ownership);
      expect(property.id).toBe(redBranchId);
      return { ...snapshot, properties: [...props.filter((p) => p.id !== redBranchId), property] };
    };

    it.each([null, '', 'TBD'])('ownership cell %j: the reader flags it and the alert takes the master share', async (cell) => {
      const { property, flags } = readRow(redBranchName, cell);
      expect(property.oxfordOwnPct).toBe(0.5); // every reader of the snapshot gets the master share
      expect(property.flags.filter((f) => f.field === OWNERSHIP_BLANK_FIELD)).toMatchObject([{ entity: redBranchId, severity: 'warn' }]);
      expect(flags).toEqual(property.flags);
      expect(await taxDetail(redBranchId, redBranchDrop(), withRow(cell))).toContain('about $30,000 (ORA share, 50%');
    });

    it('a blank share on a property the master does not list stays 100% and says so', () => {
      const { property } = readRow('1 Unlisted Way, Nowhere OH', null);
      expect(property.oxfordOwnPct).toBe(1);
      expect(property.flags.find((f) => f.field === OWNERSHIP_BLANK_FIELD)?.issue).toContain('does not list this property: read as 100%');
    });

    it.each(CANON_PROPERTIES.map((m) => [m.name, m.ownershipPct] as const))('a blank share on %s takes the master share', (name, share) => {
      const { property } = readRow(name, null);
      expect(property.oxfordOwnPct).toBe(share);
      expect(property.flags.find((f) => f.field === OWNERSHIP_BLANK_FIELD)?.issue).toContain(`the property-master share (${+(share * 100).toFixed(2)}%) is used`);
    });

    it('two blank rows for one address both take the master share, whichever is listed first', () => {
      for (const names of [[redBranchName, `${redBranchName}.`], [`${redBranchName}.`, redBranchName]]) {
        const ws = new ExcelJS.Workbook().addWorksheet('Property NOI');
        for (const n of names) ws.addRow([1, n, 'Industrial', 10_000, 1, 1, new Date('2020-01-01'), 2_000_000, null, 1_000_000, 300_000, 100_000, 200_000, 200_000, null, 200_000]);
        expect(parseProperties(ws, []).properties.map((p) => p.oxfordOwnPct)).toEqual([0.5, 0.5]);
      }
    });

    it.each([[1, 'about $60,000;'], [0.9, 'about $54,000 (ORA share, 90%']] as const)(
      'typed ownership %j is never flagged as blank', async (cell, text) => {
        const { property } = readRow(redBranchName, cell);
        expect(property.flags.some((f) => f.field === OWNERSHIP_BLANK_FIELD)).toBe(false);
        expect(await taxDetail(redBranchId, redBranchDrop(), withRow(cell))).toContain(text);
      },
    );

    it('a workbook share still wins over the master', async () => {
      expect(await taxDetail(solarId, solarDrop(), withOwn(solarId, 0.5))).toContain('about $30,000 (ORA share, 50%');
    });

    it('insurance alert uses the same share', async () => {
      const resolve = policyEntityResolver();
      const policy = (snapshot.insurance as { id: string }[]).find((p) => ENTITY_TO_CANONICAL[resolve(p.id) ?? '']?.id === half!.id);
      expect(policy).toBeDefined();
      const ds = structuredClone(baseDs);
      const cube = (ds.monthly as unknown as Record<string, Record<string, { opex_by: { Insurance: number } }>>)[half!.entity]!;
      const ms = Object.keys(cube).sort();
      const premium = (snapshot.insurance as { id: string; premium: number | null }[])
        .filter((p) => resolve(p.id) === half!.entity).reduce((n, p) => n + (p.premium ?? 0), 0);
      ms.forEach((m) => { cube[m]!.opex_by.Insurance = 0; });
      for (const back of [10, 9, 8]) cube[ms[ms.length - back]!]!.opex_by.Insurance = premium;
      const find = async (snap: typeof snapshot) => (await run(loaded({}, ds), snap)).find((i) => i.id === `pf-ins-ledger-excess-${half!.id}`);
      const present = await find(snapshot);
      const without = await find({ ...snapshot, properties: props.filter((p) => p.id !== half!.id) });
      expect(present).toBeDefined();
      expect(without?.impactAnnualUsd).toBe(present!.impactAnnualUsd);
      expect(without?.detail).toBe(present!.detail);
    });

    it('every mapped PF entity has a property-master share to fall back on', () => {
      const ids = new Set(CANON_PROPERTIES.map((p) => p.id));
      expect(Object.values(ENTITY_TO_CANONICAL).filter((e) => !ids.has(e.id))).toEqual([]);
    });
  });

  it('a forced double premium posting surfaces as a ledger-excess warning for that property', async () => {
    const resolve = policyEntityResolver();
    const ds = structuredClone(baseDs);
    const cube = ds.monthly as unknown as Record<string, Record<string, { opex_by: { Insurance: number } }>>;
    const policies = snapshot.insurance as { id: string; premium: number | null }[];
    const target = policies.map((p) => resolve(p.id)).find((e): e is string => !!e && !!cube[e] && Object.keys(cube[e]!).length >= 12);
    expect(target).toBeDefined();
    const id = ENTITY_TO_CANONICAL[target!]!.id;
    const premium = policies.filter((p) => resolve(p.id) === target).reduce((s, p) => s + (p.premium ?? 0), 0);
    const ms = Object.keys(cube[target!]!).sort();
    for (const m of ms) cube[target!]![m]!.opex_by.Insurance = 0;
    // two full-premium postings early in the trailing 12 (outside any advance-renewal window) plus a third
    cube[target!]![ms[ms.length - 10]!]!.opex_by.Insurance = premium;
    cube[target!]![ms[ms.length - 9]!]!.opex_by.Insurance = premium;
    cube[target!]![ms[ms.length - 8]!]!.opex_by.Insurance = premium;
    const out = await run(loaded({}, ds));
    const hit = out.find((i) => i.id === `pf-ins-ledger-excess-${id}`);
    expect(hit?.severity).toBe('warning');
  });

  it('no emitted insight puts a YTD gap into impactAnnualUsd', async () => {
    const out = await run(loaded({}, withTaxDrop(full!.entity)));
    expect(out.filter((i) => i.id.startsWith('pf-tax-')).every((i) => i.impactAnnualUsd === null)).toBe(true);
  });

  it('loader throwing is contained: one warning, never an exception', async () => {
    const out = await run(new Error('disk gone'));
    expect(out).toHaveLength(1);
    expect(out[0]!.detail).toMatch(/disk gone/);
  });
});

describe('brief wiring', () => {
  it('server/brief/run.ts merges PF cross-check insights BEFORE the critical-alert filter', () => {
    const src = readFileSync('server/brief/run.ts', 'utf8');
    const call = src.indexOf('pfCrosscheckInsights(');
    const filter = src.indexOf("insights.filter((i) => i.severity === 'critical')");
    expect(call).toBeGreaterThan(-1);
    expect(filter).toBeGreaterThan(call);
  });
});
