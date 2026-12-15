// End to end: runs the real importer against a throwaway inbox/overlay/snapshot with invented data.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { sheetsToWorkbook, type XlsCell } from '../../server/ar/xls-read';
import { allTenantsGrid, currentTenantsGrid, SEPICH_PROPERTIES, type SynPage, type SynTenant } from './helpers-rm-export';

const REPO = resolve(__dirname, '..', '..');
const HAS_CALAMINE = spawnSync(process.env.ORA_PYTHON ?? 'python', ['-c', 'import python_calamine']).status === 0;
const AUG = 'Sepich Portfolio Delinquency 8.21.2026.xlsx';

let dir: string;
const at = (...p: string[]): string => join(dir, ...p);
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ar-rm-'));
  mkdirSync(at('ar', 'inbox'), { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const t = (name: string, unit: string, rent: number, past = false): SynTenant => ({ name, unit, past, charges: [{ date: '2026-10-01', rent }] });
/** All five pages; the tenants sit on the first. */
const pages = (tenants: SynTenant[]): SynPage[] => SEPICH_PROPERTIES.map((property, i) => ({ property, tenants: i === 0 ? tenants : [] }));
const drop = async (name: string, rows: XlsCell[][]): Promise<void> => {
  const bytes = await sheetsToWorkbook([{ name: 'Sheet1', rows }]).xlsx.writeBuffer();
  writeFileSync(at('ar', 'inbox', name), Buffer.from(bytes));
};
const lease = (id: string, tenantName: string, unit: string, status = 'Active') => ({ id, tenantName, company: null, unit, propertyId: 'p', status, annualRent: 1000, monthlyRent: 100 });
const aug = (d30: number) => ({ d30, d60: 0, d90: 0, d90plus: 0, asOfDate: '2026-08-21T00:00:00.000Z', sourceFile: AUG });

function sweep(opts: { leases: unknown[]; arrears: Record<string, unknown>; cache?: Record<string, string> }) {
  writeFileSync(at('portfolio.json'), JSON.stringify({ leases: opts.leases, tenantArrears: {} }));
  writeFileSync(at('overlay.json'), JSON.stringify({ tenantArrears: opts.arrears }));
  writeFileSync(at('cache.json'), JSON.stringify({ entries: opts.cache ?? {}, savedAt: '' }));
  return run();
}
function run() {
  const r = spawnSync(process.execPath, [join(REPO, 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'scripts/ar-import-headless.ts'], {
    cwd: REPO,
    encoding: 'utf8',
    env: { ...process.env, AR_INBOX: at('ar', 'inbox'), SNAPSHOT_PATH: at('portfolio.json'), OVERLAY_PATH: at('overlay.json'), AR_MAPPING_CACHE: at('cache.json'), AR_ONLY_LEASES: at('none.json') },
  });
  const arrears = (JSON.parse(readFileSync(at('overlay.json'), 'utf8')) as { tenantArrears: Record<string, { d30: number; asOfDate: string; sourceFile: string }> }).tenantArrears;
  const queue = at('ar', 'review-queue.json');
  return {
    out: r.stdout + r.stderr,
    status: r.status,
    arrears,
    review: existsSync(queue) ? (JSON.parse(readFileSync(queue, 'utf8')) as Array<{ tenant: string }>).map((q) => q.tenant) : [],
    files: (d: string) => (existsSync(at('ar', d)) ? readdirSync(at('ar', d)).sort() : []),
  };
}

const ROSTER = [lease('alpha', 'Alpha Widgets LLC', '2002'), lease('beta', 'Beta Gadgets Inc', '2004'), lease('gone', 'Gone Movers Inc', '2006', 'Expired')];

describe('ar-import-headless: Rent Manager portal exports', { timeout: 60_000 }, () => {
  it('imports an all-tenants export by its in-file date, clears the paid-off tenant, keeps past debt off live leases', async () => {
    await drop('Delinquency_202610131852502490.xlsx', allTenantsGrid('10/13/26', pages([t('Alpha Widgets LLC', '2002', 300), t('Alpha Widgets LLC', '2099', 9000, true), t('Gone Movers Inc', '2006', 55, true)])));
    const r = sweep({ leases: ROSTER, arrears: { alpha: aug(1), beta: aug(700), gone: aug(40) }, cache: { 'past::gone movers inc': 'gone' } });
    expect(r.status, r.out).toBe(0);
    expect(r.arrears['alpha']).toMatchObject({ d30: 300, asOfDate: '2026-10-13T00:00:00.000Z' });
    expect(r.arrears['beta']).toMatchObject({ d30: 0, asOfDate: '2026-10-13T00:00:00.000Z' });
    expect(r.arrears['gone']).toMatchObject({ d30: 55 });
    expect(r.review).toEqual(['Alpha Widgets LLC']);
  });

  it('a current-tenants export clears a live paid-off lease but never an ended one', async () => {
    await drop('Delinquency_202610131853569110.xlsx', currentTenantsGrid('10/13/26', pages([t('Alpha Widgets LLC', '2002', 300)])));
    const r = sweep({ leases: ROSTER, arrears: { beta: aug(700), gone: aug(40) } });
    expect(r.arrears['beta']).toMatchObject({ d30: 0 });
    expect(r.arrears['gone']).toMatchObject({ d30: 40, sourceFile: AUG });
    expect(r.out).toMatch(/1 lease\(s\) HELD.*gone/);
  });

  it('then a later current-tenants export does not clear a tenant last seen on the all-tenants one', async () => {
    await drop('Delinquency_202610131852502490.xlsx', allTenantsGrid('10/13/26', pages([t('Alpha Widgets LLC', '2002', 300)])));
    sweep({ leases: ROSTER, arrears: { alpha: aug(1) } });
    await drop('Delinquency_202610201852502490.xlsx', currentTenantsGrid('10/20/26', pages([t('Beta Gadgets Inc', '2004', 10)])));
    const r = run();
    expect(r.arrears['alpha']).toMatchObject({ d30: 300, asOfDate: '2026-10-13T00:00:00.000Z' });
    expect(r.arrears['beta']).toMatchObject({ d30: 10 });
  });

  it('imports one of a same-date pair plus copies and an older export, and archives the rest', async () => {
    const all = allTenantsGrid('10/13/26', pages([t('Alpha Widgets LLC', '2002', 300), t('Old Co', '2050', 5, true)]));
    await drop('Delinquency_202610131852502490.xlsx', all);
    writeFileSync(at('ar', 'inbox', 'Delinquency_202610131853004900.xlsx'), readFileSync(at('ar', 'inbox', 'Delinquency_202610131852502490.xlsx')));
    await drop('Delinquency_202610131853569110.xlsx', currentTenantsGrid('10/13/26', pages([t('Alpha Widgets LLC', '2002', 300)])));
    await drop('Delinquency_202610131855502040.xlsx', allTenantsGrid('09/15/26', pages([t('Alpha Widgets LLC', '2002', 100), t('Beta Gadgets Inc', '2004', 80)])));
    const r = sweep({ leases: ROSTER, arrears: { beta: aug(700) } });
    expect(r.out.match(/not imported:/g)).toHaveLength(2);
    expect(r.review).toEqual(['Old Co']);
    expect(r.arrears['alpha']).toMatchObject({ d30: 300 });
    expect(r.arrears['beta']).toMatchObject({ d30: 0, asOfDate: '2026-10-13T00:00:00.000Z' });
    expect([r.files('inbox').length, r.files('processed').length, r.files('failed').length]).toEqual([0, 4, 0]);
  });

  it('a same-date pair that disagrees writes neither side and stays in the inbox', async () => {
    await drop('Delinquency_202610131852502490.xlsx', allTenantsGrid('10/13/26', pages([t('Alpha Widgets LLC', '2002', 300)])));
    await drop('Delinquency_202610131853569110.xlsx', currentTenantsGrid('10/13/26', pages([t('Alpha Widgets LLC', '2002', 301)])));
    const r = sweep({ leases: ROSTER, arrears: { alpha: aug(250) } });
    expect(r.arrears['alpha']).toMatchObject({ d30: 250, sourceFile: AUG }); // both files say money is owed: never zeroed
    expect(r.files('inbox')).toHaveLength(2);
  });

  it('clears nothing when the rows do not add up to the printed total', async () => {
    const p = pages([t('Alpha Widgets LLC', '2002', 300)]);
    p[0]!.printedTotal = 1000;
    await drop('Delinquency_202610131852502490.xlsx', allTenantsGrid('10/13/26', p));
    const r = sweep({ leases: ROSTER, arrears: { beta: aug(700) } });
    expect(r.arrears['beta']).toMatchObject({ d30: 700 });
    expect(r.out).toMatch(/do not add up/);
  });

  it.skipIf(!HAS_CALAMINE)('picks up a .xls through the Python reader, and quarantines one that is not a delinquency export', async () => {
    await drop('Delinquency_202610131852502490.xls', allTenantsGrid('10/13/26', pages([t('Alpha Widgets LLC', '2002', 300)])));
    await drop('Something else.xls', [['Rent roll']]);
    writeFileSync(at('ar', 'inbox', 'Broken.xls'), 'not a workbook');
    const r = sweep({ leases: ROSTER, arrears: {} });
    expect(r.arrears['alpha'], r.out).toMatchObject({ d30: 300, sourceFile: expect.stringContaining('Delinquency_202610131852502490.xls') });
    expect(r.files('failed')).toEqual(['Broken.xls', 'Something else.xls']);
  });

  it.each(['SKIP', 'alpha-old'])('a ruling (%s) on a past tenant never touches the current tenant of the same name', async (ruling) => {
    await drop('Delinquency_202610201852502490.xlsx', allTenantsGrid('10/20/26', pages([t('Alpha Widgets LLC', '2002', 300), t('Alpha Widgets LLC', '2099', 9000, true)])));
    const r = sweep({ leases: [...ROSTER, lease('alpha-old', 'Alpha Widgets LLC', '2099', 'Expired')], arrears: { alpha: aug(250) }, cache: { 'past::alpha widgets llc': ruling } });
    expect(r.arrears['alpha'], r.out).toMatchObject({ d30: 300 });
    expect(r.arrears['alpha-old']?.d30).toBe(ruling === 'SKIP' ? undefined : 9000);
    expect(r.review).toEqual([]);
  });

  it('a same-date pair split across sweeps leaves the same protection as one sweep', async () => {
    const all = allTenantsGrid('10/13/26', pages([t('Alpha Widgets LLC', '2002', 300)]));
    const cur = currentTenantsGrid('10/13/26', pages([t('Alpha Widgets LLC', '2002', 300)]));
    await drop('Delinquency_202610131852502490.xlsx', all);
    sweep({ leases: ROSTER, arrears: {} });
    await drop('Delinquency_202610131853569110.xlsx', cur);
    run();
    await drop('Delinquency_202611131852502490.xlsx', currentTenantsGrid('11/13/26', pages([t('Beta Gadgets Inc', '2004', 10)])));
    const r = run();
    expect(r.arrears['alpha'], r.out).toMatchObject({ d30: 300 });
    expect(r.out).toMatch(/HELD.*alpha/);
  });

  it('a later current-tenants export does not drop the past-account part of a balance; an all-tenants one updates it', async () => {
    const cache = { 'gone movers inc': 'gone', 'past::gone movers inc': 'gone' };
    await drop('Delinquency_202610131852502490.xlsx', allTenantsGrid('10/13/26', pages([t('Gone Movers Inc', '2006', 100), t('Gone Movers Inc', '2006', 900, true)])));
    expect(sweep({ leases: ROSTER, arrears: {}, cache }).arrears['gone']).toMatchObject({ d30: 1000 });
    await drop('Delinquency_202610201852502490.xlsx', currentTenantsGrid('10/20/26', pages([t('Gone Movers Inc', '2006', 100)])));
    const held = run();
    expect(held.arrears['gone'], held.out).toMatchObject({ d30: 1000 });
    expect(held.out).toMatch(/past-account balance.*gone/);
    // both in one sweep: same answer
    for (const f of held.files('processed')) writeFileSync(at('ar', 'inbox', f), readFileSync(at('ar', 'processed', f)));
    expect(sweep({ leases: ROSTER, arrears: {}, cache }).arrears['gone']).toMatchObject({ d30: 1000 });
    await drop('Delinquency_202610271852502490.xlsx', allTenantsGrid('10/27/26', pages([t('Gone Movers Inc', '2006', 100)])));
    expect(run().arrears['gone']).toMatchObject({ d30: 100 });
  });

  it('an export missing a property writes its rows but clears nobody, and a full one later clears them', async () => {
    const part = (tenants: SynTenant[]) => pages(tenants).slice(0, 4);
    await drop('Delinquency_202610131852502490.xlsx', currentTenantsGrid('10/13/26', part([t('Alpha Widgets LLC', '2002', 300)])));
    const r = sweep({ leases: ROSTER, arrears: { beta: aug(700) } });
    expect([r.arrears['alpha']!.d30, r.arrears['beta']!.d30]).toEqual([300, 700]);
    expect(r.out).toMatch(/covers only part of/);
    await drop('Delinquency_202610201852502490.xlsx', allTenantsGrid('10/20/26', pages([])));
    const full = run();
    expect([full.arrears['alpha']!.d30, full.arrears['beta']!.d30]).toEqual([0, 0]);
  });

  it('a credit line does not read as missing rows, so the series still clears', async () => {
    const credit: SynTenant = { name: 'Alpha Widgets LLC', unit: '2002', charges: [{ date: '2026-10-01', rent: 500 }, { date: '2026-10-02', other: -100 }] };
    await drop('Sepich Portfolio Delinquency 10.13.2026.xlsx', currentTenantsGrid('10/13/26', pages([credit])));
    const r = sweep({ leases: ROSTER, arrears: { beta: aug(700) } });
    expect(r.out).not.toMatch(/do not add up/);
    expect(r.arrears['beta']!.d30).toBe(0);
  });

  const setCache = (entries: Record<string, string>): void => writeFileSync(at('cache.json'), JSON.stringify({ entries, savedAt: '' }));
  const BG = t('BG Trading Co', '2004', 700, true);

  it('a hold lasts across sweeps until the past tenant is ruled on', async () => {
    await drop('Delinquency_202610131852502490.xlsx', allTenantsGrid('10/13/26', pages([BG])));
    const first = sweep({ leases: ROSTER, arrears: { beta: aug(700) } });
    expect(first.out).toMatch(/HELD.*beta/);
    await drop('Delinquency_202610201852502490.xlsx', currentTenantsGrid('10/20/26', pages([t('Alpha Widgets LLC', '2002', 5)])));
    const second = run();
    expect(second.arrears['beta'], second.out).toMatchObject({ d30: 700, sourceFile: AUG });
    expect(second.out).toMatch(/HELD.*beta/);
    setCache({ 'past::bg trading co': 'SKIP' });
    await drop('Delinquency_202610271852502490.xlsx', currentTenantsGrid('10/27/26', pages([t('Alpha Widgets LLC', '2002', 5)])));
    expect(run().arrears['beta']).toMatchObject({ d30: 0, asOfDate: '2026-10-27T00:00:00.000Z' });
  });

  it('a newer full all-tenants export without the past tenant ends the hold; a partial one does not', async () => {
    await drop('Delinquency_202610131852502490.xlsx', allTenantsGrid('10/13/26', pages([BG])));
    sweep({ leases: ROSTER, arrears: { beta: aug(700) } });
    await drop('Delinquency_202610151852502490.xlsx', allTenantsGrid('10/15/26', pages([]).slice(1, 2)));
    await drop('Delinquency_202610201852502490.xlsx', currentTenantsGrid('10/20/26', pages([])));
    const r = run();
    expect(r.arrears['beta'], r.out).toMatchObject({ d30: 700 });
    await drop('Delinquency_202610271852502490.xlsx', allTenantsGrid('10/27/26', pages([])));
    expect(run().arrears['beta']).toMatchObject({ d30: 0 });
  });

  it('a past tenant listed on a partial all-tenants export holds the lease too', async () => {
    await drop('Delinquency_202610131852502490.xlsx', allTenantsGrid('10/13/26', pages([BG]).slice(0, 1)));
    await drop('Delinquency_202610201852502490.xlsx', currentTenantsGrid('10/20/26', pages([])));
    const r = sweep({ leases: ROSTER, arrears: { beta: aug(700) } });
    expect(r.arrears['beta'], r.out).toMatchObject({ d30: 700 });
  });

  it('refuses to run when the saved holds cannot be read', async () => {
    writeFileSync(at('ar', 'all-tenants-evidence.json'), '{oops');
    await drop('Delinquency_202610201852502490.xlsx', currentTenantsGrid('10/20/26', pages([])));
    const r = sweep({ leases: ROSTER, arrears: { beta: aug(700) } });
    expect([r.status, r.arrears['beta']!.d30, r.files('inbox').length]).toEqual([1, 700, 1]);
    expect(r.out).toMatch(/all-tenants-evidence\.json/);
  });

  it.each(['partial', 'unreconciled'])('a newer %s all-tenants export does not release a past-account balance', async (kind) => {
    const cache = { 'gone movers inc': 'gone', 'past::gone movers inc': 'gone' };
    await drop('Delinquency_202610131852502490.xlsx', allTenantsGrid('10/13/26', pages([t('Gone Movers Inc', '2006', 100), t('Gone Movers Inc', '2006', 900, true)])));
    sweep({ leases: ROSTER, arrears: {}, cache });
    const other = pages([]);
    if (kind === 'unreconciled') other[0]!.printedTotal = 1000;
    await drop('Delinquency_202610151852502490.xlsx', allTenantsGrid('10/15/26', kind === 'partial' ? other.slice(1, 2) : other));
    await drop('Delinquency_202610201852502490.xlsx', currentTenantsGrid('10/20/26', pages([t('Gone Movers Inc', '2006', 100)])));
    const r = run();
    expect(r.arrears['gone'], r.out).toMatchObject({ d30: 1000 });
    expect(r.out).toMatch(/past-account balance.*gone/);
  });

  it('an all-tenants export whose past half is not attributed does not replace a combined balance', async () => {
    await drop('Delinquency_202610131852502490.xlsx', allTenantsGrid('10/13/26', pages([t('Gone Movers Inc', '2006', 900, true)])));
    expect(sweep({ leases: ROSTER, arrears: {}, cache: { 'gone movers inc': 'gone' } }).arrears['gone']).toMatchObject({ d30: 900 });
    await drop('Delinquency_202610201852502490.xlsx', allTenantsGrid('10/20/26', pages([t('Gone Movers Inc', '2002', 100), t('Gone Movers Inc', '2006', 900, true)])));
    const r = run();
    expect(r.arrears['gone'], r.out).toMatchObject({ d30: 900 });
    expect(r.review).toEqual(['Gone Movers Inc']);
  });

  it('a past tenant ruled to a live lease holds that lease whatever the unit label says', async () => {
    await drop('Delinquency_202610131852502490.xlsx', allTenantsGrid('10/13/26', pages([t('BG Trading Co', 'B', 700, true)])));
    const r = sweep({ leases: ROSTER, arrears: { beta: aug(700) }, cache: { 'bg trading co': 'beta' } });
    expect(r.arrears['beta'], r.out).toMatchObject({ d30: 700, sourceFile: AUG });
  });

  it('a tenant whose charges do not add up to the printed subtotal goes to review, not to a lower balance', async () => {
    const blank: SynTenant = { name: 'Beta Gadgets Inc', unit: '2004', charges: [{ date: null, rent: 700 }] };
    const half: SynTenant = { name: 'Alpha Widgets LLC', unit: '2003', charges: [{ date: null, rent: 40 }] };
    await drop('Delinquency_202610131852502490.xlsx', allTenantsGrid('10/13/26', pages([blank, t('Alpha Widgets LLC', '2002', 300), half])));
    const r = sweep({ leases: ROSTER, arrears: { beta: aug(700), alpha: aug(340) } });
    expect([r.arrears['beta']!.d30, r.arrears['alpha']!.d30], r.out).toEqual([700, 340]); // alpha's good row alone would understate it
    expect(r.review.sort()).toEqual(['Alpha Widgets LLC', 'Beta Gadgets Inc']);
  });

  it('an export spanning two known series is read as one report per series', async () => {
    const both = (a: SynTenant[], rarig: SynTenant[]): SynPage[] => [...pages(a), { property: '1100 Rarig Ave', tenants: rarig }];
    const rarigAug = { ...aug(50), sourceFile: '1100 Rarig Delinquency 8.21.2026.xlsx' };
    await drop('Delinquency_202610131852502490.xlsx', allTenantsGrid('10/13/26', both([t('Alpha Widgets LLC', '2002', 300)], [t('Rho Rugs LLC', '1', 20)])));
    const r = sweep({ leases: [...ROSTER, lease('rho', 'Rho Rugs LLC', '1'), lease('sig', 'Sigma Signs LLC', '3')], arrears: { alpha: aug(1), beta: aug(700), rho: rarigAug, sig: rarigAug } });
    expect([r.arrears['alpha']!.d30, r.arrears['beta']!.d30, r.arrears['rho']!.d30, r.arrears['sig']!.d30], r.out).toEqual([300, 0, 20, 0]);
    expect([r.files('inbox').length, r.files('processed').length]).toEqual([0, 1]);
    await drop('Delinquency_202611131852502490.xlsx', allTenantsGrid('11/13/26', pages([])));
    const later = run();
    expect([later.arrears['alpha']!.d30, later.arrears['rho']!.d30]).toEqual([0, 20]);
  });

  // Round 3 of the review (2026-12-14).
  const GONE = { 'gone movers inc': 'gone', 'past::gone movers inc': 'gone' };
  /** Current account on the first page, past account on the second. */
  const twoPages = (current: SynTenant[], past: SynTenant[]): SynPage[] => SEPICH_PROPERTIES.map((property, i) => ({ property, tenants: i === 0 ? current : i === 1 ? past : [] }));
  const combined = async (): Promise<void> => {
    await drop('Delinquency_202610131852502490.xlsx', allTenantsGrid('10/13/26', twoPages([t('Gone Movers Inc', '2006', 100)], [t('Gone Movers Inc', '2012', 900, true)])));
    expect(sweep({ leases: ROSTER, arrears: {}, cache: GONE }).arrears['gone']).toMatchObject({ d30: 1000 });
  };

  it('a balance kept because its past half is unsettled is not cleared by the report that lists it', async () => {
    const zed = (unit: string, rent: number, past: boolean) => t('Zed Trading', unit, rent, past);
    await drop('Delinquency_202610131852502490.xlsx', allTenantsGrid('10/13/26', pages([zed('2050', 900, true)])));
    expect(sweep({ leases: ROSTER, arrears: {}, cache: { 'zed trading': 'gone' } }).arrears['gone']).toMatchObject({ d30: 900 });
    await drop('Delinquency_202610201852502490.xlsx', allTenantsGrid('10/20/26', pages([zed('2002', 100, false), zed('2050', 900, true)])));
    const r = run();
    expect(r.arrears['gone'], r.out).toMatchObject({ d30: 900 });
    await drop('Delinquency_202610271852502490.xlsx', currentTenantsGrid('10/27/26', pages([])));
    expect(run().arrears['gone']).toMatchObject({ d30: 900 });
  });

  it.each(['partial', 'unreconciled', 'renamed'])('a %s all-tenants export does not replace a combined balance with the current half it lists', async (kind) => {
    await combined();
    const p = twoPages([t('Gone Movers Inc', '2006', 110)], kind === 'renamed' ? [t('Old Haulage', '2006', 900, true)] : []);
    if (kind === 'unreconciled') p[1]!.printedTotal = 900;
    await drop('Delinquency_202610201852502490.xlsx', allTenantsGrid('10/20/26', kind === 'partial' ? p.slice(0, 1) : p));
    const r = run();
    expect(r.arrears['gone'], r.out).toMatchObject({ d30: 1000 });
    expect(r.out).toMatch(/past-account balance.*gone/);
  });

  it.each([['current', 'past'], ['past', 'current']])('one-property exports (%s first) leave a combined balance alone in either order', async (...order) => {
    await combined();
    const p = twoPages([t('Gone Movers Inc', '2006', 110)], [t('Gone Movers Inc', '2012', 900, true)]);
    for (const half of order) {
      await drop(half === 'current' ? 'Delinquency_202610201852502490.xlsx' : 'Delinquency_202610201853002490.xlsx', allTenantsGrid('10/20/26', half === 'current' ? p.slice(0, 1) : p.slice(1, 2)));
      expect(run().arrears['gone']).toMatchObject({ d30: 1000 });
    }
  });

  it('one lease owing at two properties of a split export is not recorded at half its debt', async () => {
    const both: SynPage[] = [...pages([t('Alpha Widgets LLC', '2002', 500)]), { property: '1100 Rarig Ave', tenants: [t('Alpha Widgets LLC', '1', 500)] }];
    await drop('Delinquency_202610131852502490.xlsx', allTenantsGrid('10/13/26', both));
    const r = sweep({ leases: ROSTER, arrears: { alpha: aug(900), beta: aug(700) } });
    expect(r.arrears['alpha'], r.out).toMatchObject({ d30: 900, sourceFile: AUG });
    expect(r.review).toEqual(['Alpha Widgets LLC']);
    expect(r.arrears['beta']).toMatchObject({ d30: 0 });
  });

  it('two one-property exports for one date that each list the lease do not overwrite each other', async () => {
    const p = twoPages([t('Alpha Widgets LLC', '2002', 500)], [t('Alpha Widgets LLC', '2012', 300)]);
    await drop('Delinquency_202610131852502490.xlsx', allTenantsGrid('10/13/26', p.slice(0, 1)));
    expect(sweep({ leases: ROSTER, arrears: {} }).arrears['alpha']).toMatchObject({ d30: 500 });
    await drop('Delinquency_202610131853002490.xlsx', allTenantsGrid('10/13/26', p.slice(1, 2)));
    const r = run();
    expect(r.arrears['alpha'], r.out).toMatchObject({ d30: 500 });
    expect(r.review).toEqual(['Alpha Widgets LLC']);
  });

  it('the same two reports give the same balance in one sweep as in two, and a lower same-date re-export does not lower the combined balance', async () => {
    const results: unknown[] = [];
    for (const together of [false, true]) {
      rmSync(at('ar'), { recursive: true, force: true });
      mkdirSync(at('ar', 'inbox'), { recursive: true });
      await combined();
      // A clean re-export of the same date without the past account, then a current-tenants one.
      await drop('Delinquency_202610131953002490.xlsx', allTenantsGrid('10/13/26', pages([t('Gone Movers Inc', '2006', 110)])));
      if (!together) run();
      await drop('Delinquency_202610271852502490.xlsx', currentTenantsGrid('10/27/26', pages([t('Gone Movers Inc', '2006', 120)])));
      const { d30, asOfDate } = run().arrears['gone']!;
      results.push({ d30, asOfDate });
    }
    expect(results[1]).toEqual(results[0]);
    // The re-export disagrees with the record of its date, so that date is frozen and the combined balance
    // stands; a current-tenants report cannot speak for the past account.
    expect(results[0]).toEqual({ d30: 1000, asOfDate: '2026-10-13T00:00:00.000Z' });
  });

  it('a SKIP for a current tenant does not swallow a past tenant of that name in another series of the file', async () => {
    const rarigAug = { ...aug(800), sourceFile: '1100 Rarig Delinquency 8.21.2026.xlsx' };
    const both: SynPage[] = [...pages([t('Shared Name LLC', '2050', 10)]), { property: '1100 Rarig Ave', tenants: [t('Shared Name LLC', '1', 800, true)] }];
    await drop('Delinquency_202610131852502490.xlsx', allTenantsGrid('10/13/26', both));
    const r = sweep({ leases: [...ROSTER, lease('rho', 'Rho Rugs LLC', '1')], arrears: { rho: rarigAug }, cache: { 'shared name llc': 'SKIP' } });
    expect(r.arrears['rho'], r.out).toMatchObject({ d30: 800 });
    expect(r.review).toEqual(['Shared Name LLC']);
    await drop('Delinquency_202610201852502490.xlsx', currentTenantsGrid('10/20/26', [{ property: '1100 Rarig Ave', tenants: [] }]));
    expect(run().arrears['rho']).toMatchObject({ d30: 800 });
  });

  it('an all-tenants export dated the same day as the record still holds it', async () => {
    await drop('Delinquency_202610131853569110.xlsx', currentTenantsGrid('10/13/26', pages([t('Beta Gadgets Inc', '2004', 700)])));
    sweep({ leases: ROSTER, arrears: {} });
    await drop('Delinquency_202610131952502490.xlsx', allTenantsGrid('10/13/26', pages([t('Beta Gadgets Inc', '2004', 700, true)])));
    run();
    await drop('Delinquency_202610201852502490.xlsx', currentTenantsGrid('10/20/26', pages([])));
    const r = run();
    expect(r.arrears['beta'], r.out).toMatchObject({ d30: 700 });
    expect(r.out).toMatch(/HELD.*beta/);
  });
});
