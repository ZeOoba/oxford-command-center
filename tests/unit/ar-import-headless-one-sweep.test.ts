// End to end, with invented data: one sweep over several reports must end where one sweep per report date
// would, and no report's row may be lost between the steps that drop files, write balances and clear them.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { sheetsToWorkbook, type XlsCell } from '../../server/ar/xls-read';
import { allTenantsGrid, currentTenantsGrid, SEPICH_PROPERTIES, type SynPage, type SynTenant } from './helpers-rm-export';

const REPO = resolve(__dirname, '..', '..');
const AUG = 'Sepich Portfolio Delinquency 8.21.2026.xlsx';
const RARIG_AUG = '1100 Rarig Delinquency 8.21.2026.xlsx';

let dir: string;
const at = (...p: string[]): string => join(dir, ...p);
const reset = (): void => {
  rmSync(at('ar'), { recursive: true, force: true });
  mkdirSync(at('ar', 'inbox'), { recursive: true });
};
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ar-one-'));
  reset();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const t = (name: string, unit: string, rent: number, past = false): SynTenant => ({ name, unit, past, charges: [{ date: '2026-10-01', rent }] });
/** Some charges were lost in reading: the blank-date one is not aged, so the rows miss the subtotal. */
const misread = (name: string, unit: string, good: number, lost: number): SynTenant => ({ name, unit, charges: [{ date: '2026-10-01', rent: good }, { date: null, rent: lost }] });
const pages = (tenants: SynTenant[], on = 0): SynPage[] => SEPICH_PROPERTIES.map((property, i) => ({ property, tenants: i === on ? tenants : [] }));
const rarig = (tenants: SynTenant[]): SynPage => ({ property: '1100 Rarig Ave', tenants });
const lease = (id: string, tenantName: string, unit: string, status = 'Active') => ({ id, tenantName, company: null, unit, propertyId: 'p', status, annualRent: 1000, monthlyRent: 100 });
const owed = (d30: number, sourceFile = AUG) => ({ d30, d60: 0, d90: 0, d90plus: 0, asOfDate: '2026-08-21T00:00:00.000Z', sourceFile });

const ROSTER = [lease('alpha', 'Alpha Widgets LLC', '2002'), lease('beta', 'Beta Gadgets Inc', '2004'), lease('gone', 'Gone Movers Inc', '2006', 'Expired')];
const GONE = { 'gone movers inc': 'gone', 'past::gone movers inc': 'gone' };

interface Setup { leases?: unknown[]; arrears?: Record<string, unknown>; cache?: Record<string, string> }
type File = [name: string, rows: XlsCell[][]];
const all = (stamp: string, mdy: string, p: SynPage[]): File => [`Delinquency_${stamp}.xlsx`, allTenantsGrid(mdy, p)];
const cur = (stamp: string, mdy: string, p: SynPage[]): File => [`Delinquency_${stamp}.xlsx`, currentTenantsGrid(mdy, p)];

const setCache = (entries: Record<string, string>): void => writeFileSync(at('cache.json'), JSON.stringify({ entries, savedAt: '' }));
const setup = (s: Setup): void => {
  writeFileSync(at('portfolio.json'), JSON.stringify({ leases: s.leases ?? ROSTER, tenantArrears: {} }));
  writeFileSync(at('overlay.json'), JSON.stringify({ tenantArrears: s.arrears ?? {} }));
  setCache(s.cache ?? {});
};
async function run(...files: File[]) {
  for (const [name, rows] of files) {
    const bytes = await sheetsToWorkbook([{ name: 'Sheet1', rows }]).xlsx.writeBuffer();
    writeFileSync(at('ar', 'inbox', name), Buffer.from(bytes));
  }
  const r = spawnSync(process.execPath, [join(REPO, 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'scripts/ar-import-headless.ts'], {
    cwd: REPO,
    encoding: 'utf8',
    env: { ...process.env, AR_INBOX: at('ar', 'inbox'), SNAPSHOT_PATH: at('portfolio.json'), OVERLAY_PATH: at('overlay.json'), AR_MAPPING_CACHE: at('cache.json'), AR_ONLY_LEASES: at('none.json') },
  });
  const arrears = (JSON.parse(readFileSync(at('overlay.json'), 'utf8')) as { tenantArrears: Record<string, { d30: number; d60: number; d90: number; d90plus: number; asOfDate: string }> }).tenantArrears;
  const queue = at('ar', 'review-queue.json');
  return {
    out: r.stdout + r.stderr,
    arrears,
    /** "<total> @<day>", or undefined with no record. */
    owes: (id: string): string | undefined => {
      const a = arrears[id];
      return a && `${a.d30 + a.d60 + a.d90 + a.d90plus} @${a.asOfDate.slice(0, 10)}`;
    },
    review: existsSync(queue) ? (JSON.parse(readFileSync(queue, 'utf8')) as Array<{ tenant: string }>).map((q) => q.tenant) : [],
    inbox: readdirSync(at('ar', 'inbox')).length,
  };
}
/** The same files, one sweep per date and then all at once. */
async function bothWays(s: Setup, id: string, sweeps: File[][]): Promise<Array<string | undefined>> {
  const ends: Array<string | undefined> = [];
  for (const batches of [sweeps, [sweeps.flat()]]) {
    reset();
    setup(s);
    let last: string | undefined;
    for (const b of batches) last = (await run(...b)).owes(id);
    ends.push(last);
  }
  return ends;
}

describe('one sweep ends where one sweep per date would', { timeout: 120_000 }, () => {
  it('finding 1: a newer all-tenants export with an unmatched tenant does not discard the older balance', async () => {
    const unmatched = t('Nobody Known LLC', '2050', 5);
    expect(
      await bothWays({ arrears: { alpha: owed(900) } }, 'alpha', [
        [cur('202610131852502490', '10/13/26', pages([t('Alpha Widgets LLC', '2002', 500)]))],
        [all('202611131852502490', '11/13/26', pages([unmatched]))],
      ]),
    ).toEqual(['500 @2026-10-13', '500 @2026-10-13']);
  });

  it('finding 1: a tenant who moved out between two exports keeps the last balance', async () => {
    expect(
      await bothWays({ arrears: {} }, 'beta', [
        [all('202609151852502490', '09/15/26', pages([t('Beta Gadgets Inc', '2004', 8000)]))],
        [all('202610131852502490', '10/13/26', pages([t('Beta Gadgets Inc', '2004', 8500, true)]))],
      ]),
    ).toEqual(['8000 @2026-09-15', '8000 @2026-09-15']);
  });

  it('finding 1: a newer pair that disagrees does not discard the older balance', async () => {
    const row = (n: number) => pages([t('Alpha Widgets LLC', '2002', n)]);
    expect(
      await bothWays({ arrears: { alpha: owed(250) } }, 'alpha', [
        [all('202610201852502490', '10/20/26', row(5000))],
        [all('202610271852502490', '10/27/26', row(6000)), cur('202610271853002490', '10/27/26', row(6001))],
      ]),
    ).toEqual(['5000 @2026-10-20', '5000 @2026-10-20']);
  });

  it('finding 6: a SKIP on the past account leaves a combined balance alone, however the files are split', async () => {
    const s: Setup = { cache: GONE };
    const first = all('202610131852502490', '10/13/26', pages([t('Gone Movers Inc', '2006', 100), t('Gone Movers Inc', '2006', 900, true)]));
    const later = [
      all('202610201852502490', '10/20/26', pages([t('Gone Movers Inc', '2006', 900, true)])),
      cur('202610271852502490', '10/27/26', pages([t('Gone Movers Inc', '2006', 100)])),
    ];
    for (const batches of [later.map((f) => [f]), [later]]) {
      reset();
      setup(s);
      expect((await run(first)).owes('gone')).toBe('1000 @2026-10-13');
      setCache({ ...GONE, 'past::gone movers inc': 'SKIP' });
      let r = await run(...batches[0]!);
      for (const b of batches.slice(1)) r = await run(...b);
      expect(r.owes('gone'), r.out).toBe('1000 @2026-10-13');
    }
    const both = await run(all('202611031852502490', '11/03/26', pages([t('Gone Movers Inc', '2006', 100), t('Gone Movers Inc', '2006', 900, true)])));
    expect(both.owes('gone'), both.out).toBe('1000 @2026-10-13');
    expect(both.out).toMatch(/NOT updated.*gone/);
  });

  it('finding 10: an older report with an unmatched row does not stop a newer clean one from clearing', async () => {
    expect(
      await bothWays({ arrears: { beta: owed(700) } }, 'beta', [
        [cur('202610201852502490', '10/20/26', pages([t('Nobody Known LLC', '2050', 5)]))],
        [cur('202610271852502490', '10/27/26', pages([]))],
      ]),
    ).toEqual(['0 @2026-10-27', '0 @2026-10-27']);
  });

  it('a clear is undone when a later report of the sweep lists the tenant but cannot be written', async () => {
    setup({ arrears: { alpha: owed(250) } });
    const row = (n: number) => pages([t('Alpha Widgets LLC', '2002', n)]);
    const r = await run(
      cur('202610201852502490', '10/20/26', pages([])),
      all('202610271852502490', '10/27/26', row(300)),
      cur('202610271853002490', '10/27/26', row(301)),
    );
    expect(r.owes('alpha'), r.out).toBe('250 @2026-08-21');
    expect(r.inbox).toBe(2);
  });

  it('does not queue an older export\'s unmatched tenants once a newer full all-tenants export is in', async () => {
    setup({});
    const r = await run(
      all('202609151852502490', '09/15/26', pages([t('Left Long Ago', '2050', 5, true)])),
      all('202610131852502490', '10/13/26', pages([t('Old Co', '2050', 5, true)])),
    );
    expect(r.review, r.out).toEqual(['Old Co']);
  });
});

describe('a tenant any report still lists', { timeout: 120_000 }, () => {
  it('finding 2: is not cleared by another series when the row misses its subtotal', async () => {
    setup({ arrears: { beta: owed(700, RARIG_AUG) } });
    const r = await run(cur('202610131852502490', '10/13/26', [...pages([misread('Beta Gadgets Inc', '2004', 50, 5000)]), rarig([t('Alpha Widgets LLC', '1', 20)])]));
    expect(r.owes('beta'), r.out).toBe('700 @2026-08-21');
    expect(r.review).toContain('Beta Gadgets Inc');
  });

  it('finding 3: is not written at half the debt when the other half misses its subtotal', async () => {
    setup({ arrears: { beta: owed(5300) } });
    const r = await run(cur('202610131852502490', '10/13/26', [...pages([t('Beta Gadgets Inc', '2004', 300)]), rarig([misread('Beta Gadgets Inc', '1', 50, 5000)])]));
    expect(r.owes('beta'), r.out).toBe('5300 @2026-08-21');
    expect(r.out).toMatch(/NOT updated.*does not add up.*beta/);
  });

  it('finding 3 (round 5): keeps the old balance and flags it when one report of that date misreads the account and another reads it in full', async () => {
    setup({ arrears: { beta: owed(700) } });
    const r = await run(
      cur('202610131852502490', '10/13/26', pages([misread('Beta Gadgets Inc', '2004', 50, 250)])),
      all('202610131853002490', '10/13/26', pages([t('Beta Gadgets Inc', '2004', 300)])),
    );
    // The reports of that date disagree about the account, so neither may change it; a later date will.
    expect(r.owes('beta'), r.out).toBe('700 @2026-08-21');
    expect(r.out).toMatch(/NOT updated.*beta/);
  });

  it('finding 8: is not cleared by another series when a SKIP row names it', async () => {
    setup({ arrears: { beta: owed(700, RARIG_AUG), sig: owed(40, RARIG_AUG) }, leases: [...ROSTER, lease('sig', 'Sigma Signs LLC', '3')], cache: { 'beta gadgets inc': 'SKIP' } });
    const r = await run(cur('202610131852502490', '10/13/26', [...pages([t('Beta Gadgets Inc', '2004', 5000)]), rarig([t('Alpha Widgets LLC', '1', 20)])]));
    expect([r.owes('beta'), r.owes('sig')], r.out).toEqual(['700 @2026-08-21', '0 @2026-10-13']);
    expect(r.out).toMatch(/HELD.*SKIP.*beta \(\$700\.00/);
  });
});

describe('same-date exports, in either order', { timeout: 120_000 }, () => {
  const CUR = cur('202610131853002490', '10/13/26', pages([t('Gone Movers Inc', '2006', 100)]));
  const ALL = all('202610131852502490', '10/13/26', pages([t('Gone Movers Inc', '2006', 100), t('Gone Movers Inc', '2006', 900, true)]).slice(0, 1));
  it.each([['together', [[CUR, ALL]]], ['all first', [[ALL], [CUR]]], ['current first', [[CUR], [ALL]]]] as Array<[string, File[][]]>)(
    'finding 4: the past account is kept (%s)',
    async (_name, batches) => {
      setup({ cache: GONE });
      let r = await run(...batches[0]!);
      for (const b of batches.slice(1)) r = await run(...b);
      expect([r.owes('gone'), r.inbox], r.out).toEqual(['1000 @2026-10-13', 0]);
      const next = await run(cur('202610201852502490', '10/20/26', pages([t('Gone Movers Inc', '2006', 120)])));
      expect(next.owes('gone'), next.out).toBe('1000 @2026-10-13');
    },
  );
});

describe('a file whose name does not say which series it is', { timeout: 120_000 }, () => {
  it('finding 5 (round 5): a dated file named for another series is refused, not read under its contents', async () => {
    setup({ cache: GONE });
    const r = await run(['October aging 10.13.2026.xlsx', allTenantsGrid('10/13/26', pages([t('Gone Movers Inc', '2006', 900, true)]))]);
    expect(r.arrears['gone'], r.out).toBeUndefined();
    expect(r.out).toMatch(/name.*does not match/i);
  });

  it.each(['Sepich Portfolio Delinquency 10.13.2026 (1).xlsx'])('finding 5: a combined balance from "%s" is updated and cleared by later exports', async (name) => {
    setup({ cache: GONE });
    expect((await run([name, allTenantsGrid('10/13/26', pages([t('Gone Movers Inc', '2006', 900, true)]))])).owes('gone')).toBe('900 @2026-10-13');
    const second = await run(all('202611131852502490', '11/13/26', pages([t('Gone Movers Inc', '2006', 200, true)])));
    expect(second.owes('gone'), second.out).toBe('200 @2026-11-13');
    const third = await run(all('202612131852502490', '12/13/26', pages([])));
    expect(third.owes('gone'), third.out).toBe('0 @2026-12-13');
  });
});

describe('a standing SKIP', { timeout: 120_000 }, () => {
  const leases = [lease('banwick-a-other', 'Other Tenant LLC', 'A'), lease('zettler-b-movers', 'Movers LLC', 'B'), lease('zettler-c-unit', 'Plain Name Co', 'C')];
  it('finding 7: holds a lease at the same suite only in the same building, and never on one shared word', async () => {
    setup({ leases, arrears: Object.fromEntries(leases.map((l) => [l.id, owed(700)])), cache: { 'vendor nobody': 'SKIP', 'example movers inc': 'SKIP', 'trade name only': 'SKIP' } });
    const r = await run(cur('202610131852502490', '10/13/26', pages([t('Vendor Nobody', 'A', 5), t('Example Movers, Inc.', 'D', 5), t('Trade Name Only', 'C', 5)])));
    expect(leases.map((l) => r.arrears[l.id]!.d30), r.out).toEqual([0, 0, 700]);
  });
});
