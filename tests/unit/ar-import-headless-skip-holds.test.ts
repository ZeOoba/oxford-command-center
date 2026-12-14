// End to end: runs the real importer against a throwaway inbox/overlay/snapshot with invented data.
// Covers the Yardi title-row layout, files the importer cannot read, and SKIP rulings: a tenant a report
// still names must never be cleared as "absent" just because a ruling kept their row from being written.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { sheetsToWorkbook, type XlsCell } from '../../server/ar/xls-read';
import { allTenantsGrid, currentTenantsGrid, SEPICH_PROPERTIES, type SynPage, type SynTenant } from './helpers-rm-export';

const REPO = resolve(__dirname, '..', '..');
const AUG = 'Sepich Portfolio Delinquency 8.21.2026.xlsx';
const OCT = 'Sepich Portfolio Delinquency 10.13.2026.xlsx';

let dir: string;
const at = (...p: string[]): string => join(dir, ...p);
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ar-skip-'));
  mkdirSync(at('ar', 'inbox'), { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const t = (name: string, unit: string, rent: number, past = false): SynTenant => ({ name, unit, past, charges: [{ date: '2026-10-01', rent }] });
const pages = (tenants: SynTenant[]): SynPage[] => SEPICH_PROPERTIES.map((property, i) => ({ property, tenants: i === 0 ? tenants : [] }));
const drop = async (name: string, rows: XlsCell[][]): Promise<void> => {
  const bytes = await sheetsToWorkbook([{ name: 'Sheet1', rows }]).xlsx.writeBuffer();
  writeFileSync(at('ar', 'inbox', name), Buffer.from(bytes));
};
const lease = (id: string, tenantName: string, unit: string, status = 'Active') => ({ id, tenantName, company: null, unit, propertyId: 'p', status, annualRent: 1000, monthlyRent: 100 });
const owed = (d30: number, sourceFile = AUG) => ({ d30, d60: 0, d90: 0, d90plus: 0, asOfDate: '2026-08-21T00:00:00.000Z', sourceFile });

const ROSTER = [lease('alpha', 'Alpha Widgets LLC', '2002'), lease('beta', 'Beta Gadgets Inc', '2004'), lease('gone', 'Gone Movers Inc', '2006', 'Expired')];
const FORMER = { id: 'former', tenantName: 'Former Cabinets LLC', company: null, unit: '2008', propertyKey: 'p', propertyId: 'p', note: 'vacated owing' };

function sweep(opts: { leases?: unknown[]; arrears?: Record<string, unknown>; cache?: Record<string, string>; arOnly?: unknown[] }) {
  writeFileSync(at('portfolio.json'), JSON.stringify({ leases: opts.leases ?? ROSTER, tenantArrears: {} }));
  writeFileSync(at('overlay.json'), JSON.stringify({ tenantArrears: opts.arrears ?? {} }));
  writeFileSync(at('cache.json'), JSON.stringify({ entries: opts.cache ?? {}, savedAt: '' }));
  writeFileSync(at('ar-only.json'), JSON.stringify({ leases: opts.arOnly ?? [] }));
  const r = spawnSync(process.execPath, [join(REPO, 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'scripts/ar-import-headless.ts'], {
    cwd: REPO,
    encoding: 'utf8',
    env: { ...process.env, AR_INBOX: at('ar', 'inbox'), SNAPSHOT_PATH: at('portfolio.json'), OVERLAY_PATH: at('overlay.json'), AR_MAPPING_CACHE: at('cache.json'), AR_ONLY_LEASES: at('ar-only.json') },
  });
  const arrears = (JSON.parse(readFileSync(at('overlay.json'), 'utf8')) as { tenantArrears: Record<string, { d30: number; d90plus: number; sourceFile: string }> }).tenantArrears;
  return { out: r.stdout + r.stderr, status: r.status, arrears, files: (d: string) => (existsSync(at('ar', d)) ? readdirSync(at('ar', d)).sort() : []) };
}

/** Yardi "DB Caption" sheet with the newer "Aging Detail" title row; banners are merged, so they echo. */
const echo = (s: string): XlsCell[] => Array.from({ length: 14 }, () => s);
const yardi = (rows: Array<[tenant: string, owed: number]>): XlsCell[][] => [
  echo('Aging Detail'),
  echo('DB Caption: LIVE'),
  ['Property', 'Customer', 'Lease', 'Status', 'Tran#', 'Charge', 'Date', 'Month', 'Current'],
  [null, null, null, null, null, 'Code', null, null, 'Owed'],
  ...rows.flatMap(([tenant, n]): XlsCell[][] => [
    ['park1', null, tenant, 'Current', 'R-1', 'rent', new Date('2026-10-01T00:00:00Z'), '10/2026', n],
    [null, null, tenant, null, null, null, null, null, n],
  ]),
];

describe('ar-import-headless: files and layouts', { timeout: 60_000 }, () => {
  it('imports the Yardi title-row layout, and the series still clears a paid-off tenant', async () => {
    const old = 'Sample Park Aging 8.21.2026.xlsx';
    await drop('Sample Park Aging 10.13.2026.xlsx', yardi([['Alpha Widgets LLC', 300]]));
    const r = sweep({ arrears: { alpha: owed(1, old), beta: owed(700, old) } });
    expect(r.files('failed'), r.out).toEqual([]);
    expect([r.arrears['alpha']!.d30, r.arrears['beta']!.d30]).toEqual([300, 0]);
  });

  it('names every file it cannot read and leaves it in the inbox', async () => {
    await drop(OCT, currentTenantsGrid('10/13/26', pages([t('Alpha Widgets LLC', '2002', 300)])));
    for (const f of ['October aging.csv', 'October aging.XLSM', '.gitkeep']) writeFileSync(at('ar', 'inbox', f), 'x');
    mkdirSync(at('ar', 'inbox', 'older'));
    const r = sweep({});
    expect(r.out).toMatch(/⚠ October aging\.csv — NOT READ/);
    expect(r.out).toMatch(/⚠ October aging\.XLSM — NOT READ/);
    expect(r.out.match(/NOT READ/g)).toHaveLength(2);
    expect(r.files('inbox')).toEqual(['.gitkeep', 'October aging.XLSM', 'October aging.csv', 'older']);
    expect(r.arrears['alpha']).toMatchObject({ d30: 300 });
  });

  it('warns even when nothing in the inbox is readable', () => {
    writeFileSync(at('ar', 'inbox', 'October aging.csv'), 'x');
    expect(sweep({}).out).toMatch(/⚠ October aging\.csv — NOT READ/);
  });
});

describe('ar-import-headless: a SKIP row still proves the tenant is on the report', { timeout: 60_000 }, () => {
  it('holds only the lease the SKIP row names; the rest of the series still clears', async () => {
    await drop(OCT, currentTenantsGrid('10/13/26', pages([t('Beta Gadgets', '2004', 650)])));
    const r = sweep({ arrears: { alpha: owed(40), beta: owed(700) }, cache: { 'beta gadgets': 'SKIP' } });
    expect(r.arrears['beta'], r.out).toMatchObject({ d30: 700, sourceFile: AUG });
    expect(r.arrears['alpha']).toMatchObject({ d30: 0, sourceFile: OCT });
    expect(r.out).toMatch(/HELD.*SKIP.*beta \(\$700\.00; the report lists Beta Gadgets at \$650\.00\)/);
  });

  it('holds on the Yardi format too', async () => {
    const old = 'Sample Park Aging 8.21.2026.xlsx';
    await drop('Sample Park Aging 10.13.2026.xlsx', yardi([['Beta Gadgets Inc', 650]]));
    const r = sweep({ arrears: { alpha: owed(40, old), beta: owed(700, old) }, cache: { 'beta gadgets inc': 'SKIP' } });
    expect([r.arrears['alpha']!.d30, r.arrears['beta']!.d30], r.out).toEqual([0, 700]);
  });

  it('a standing SKIP for a name no lease carries holds nothing', async () => {
    await drop(OCT, currentTenantsGrid('10/13/26', pages([t('(Past) Example Haulage, Inc.', '2050', 5)])));
    const r = sweep({ arrears: { alpha: owed(40), beta: owed(700) }, cache: { 'past example haulage inc': 'SKIP' } });
    expect([r.arrears['alpha']!.d30, r.arrears['beta']!.d30], r.out).toEqual([0, 0]);
  });

  it('on an all-tenants export, a past-account SKIP holds the ended and the AR-only lease it names', async () => {
    await drop(OCT, allTenantsGrid('10/13/26', pages([t('Gone Movers Inc', '2006', 55, true), t('Former Cabinets LLC', '2008', 66, true)])));
    const r = sweep({
      arrears: { beta: owed(700), gone: owed(40), former: owed(60) },
      cache: { 'past::gone movers inc': 'SKIP', 'past::former cabinets llc': 'SKIP' },
      arOnly: [FORMER],
    });
    expect([r.arrears['beta']!.d30, r.arrears['gone']!.d30, r.arrears['former']!.d30], r.out).toEqual([0, 40, 60]);
  });

  it('a past-account SKIP at another suite does not freeze the current tenant of the same name', async () => {
    await drop(OCT, allTenantsGrid('10/13/26', pages([t('Beta Gadgets Inc', '2099', 900, true)])));
    const r = sweep({ arrears: { beta: owed(700) }, cache: { 'past::beta gadgets inc': 'SKIP' } });
    expect(r.arrears['beta'], r.out).toMatchObject({ d30: 0 });
  });

  it('an older report without the tenant cannot clear what a newer report names; a newer one without them can', async () => {
    const all = (mdy: string, tenants: SynTenant[]) => allTenantsGrid(mdy, pages(tenants));
    const cache = { 'beta gadgets inc': 'SKIP' };
    await drop('Sepich Portfolio Delinquency 9.15.2026.xlsx', all('09/15/26', []));
    await drop(OCT, currentTenantsGrid('10/13/26', pages([t('Beta Gadgets Inc', '2004', 650)])));
    const named = sweep({ arrears: { beta: owed(700) }, cache });
    expect(named.arrears['beta'], named.out).toMatchObject({ d30: 700 });
    await drop(OCT, currentTenantsGrid('10/13/26', pages([t('Beta Gadgets Inc', '2004', 650)])));
    await drop('Sepich Portfolio Delinquency 11.13.2026.xlsx', currentTenantsGrid('11/13/26', pages([])));
    expect(sweep({ arrears: { beta: owed(700) }, cache }).arrears['beta']).toMatchObject({ d30: 0 });
  });

  it('a paid-off tenant who shares one word with the SKIP row still clears, with no unit to tell them apart', async () => {
    const old = 'Sample Park Aging 8.21.2026.xlsx';
    const leases = [lease('alpha', 'Alpha Gadgets LLC', '2002'), lease('beta', 'Beta Gadgets Inc', '2004')];
    await drop('Sample Park Aging 10.13.2026.xlsx', yardi([['Beta Gadgets Inc', 650], ['(Past) Example Gadgets, Inc.', 5]]));
    const r = sweep({ leases, arrears: { alpha: owed(900, old), beta: owed(700, old) }, cache: { 'beta gadgets inc': 'SKIP', 'past example gadgets inc': 'SKIP' } });
    expect([r.arrears['alpha']!.d30, r.arrears['beta']!.d30], r.out).toEqual([0, 700]);
  });

  it('holds the tenant listed at the lease\'s own suite under another name', async () => {
    await drop(OCT, currentTenantsGrid('10/13/26', pages([t('BGI Trading', '2004', 700)])));
    const r = sweep({ leases: [lease('zettler-2004', 'Beta Gadgets Inc', '2004')], arrears: { 'zettler-2004': owed(700) }, cache: { 'bgi trading': 'SKIP' } });
    expect(r.arrears['zettler-2004'], r.out).toMatchObject({ d30: 700, sourceFile: AUG });
  });

  it('names an owing SKIP row that matched no lease when the series cleared someone', async () => {
    await drop(OCT, currentTenantsGrid('10/13/26', pages([t('BGI Trading', '2050', 650)])));
    const r = sweep({ arrears: { beta: owed(700) }, cache: { 'bgi trading': 'SKIP' } });
    expect(r.arrears['beta']).toMatchObject({ d30: 0 });
    expect(r.out).toMatch(/SKIP row\(s\) matched no lease.*BGI Trading \(\$650\.00\)/);
  });

  it('a skipped past account outlives its sweep: a current-tenants export cannot clear the lease it names', async () => {
    const cache = { 'past::beta gadgets inc': 'SKIP' };
    await drop(OCT, allTenantsGrid('10/13/26', pages([t('Beta Gadgets Inc', '2004', 650, true)])));
    const first = sweep({ arrears: { beta: owed(700) }, cache });
    expect(first.arrears['beta'], first.out).toMatchObject({ d30: 700 });
    await drop('Sepich Portfolio Delinquency 11.13.2026.xlsx', currentTenantsGrid('11/13/26', pages([])));
    const second = sweep({ arrears: first.arrears, cache });
    expect(second.arrears['beta'], second.out).toMatchObject({ d30: 700 });
    await drop('Sepich Portfolio Delinquency 12.13.2026.xlsx', allTenantsGrid('12/13/26', pages([])));
    expect(sweep({ arrears: second.arrears, cache }).arrears['beta']).toMatchObject({ d30: 0 });
  });

  it('logs a SKIP hold whose stored balance is $0: the report says otherwise', async () => {
    await drop(OCT, currentTenantsGrid('10/13/26', pages([t('Beta Gadgets Inc', '2004', 650)])));
    const r = sweep({ arrears: { beta: owed(0) }, cache: { 'beta gadgets inc': 'SKIP' } });
    expect(r.out).toMatch(/HELD.*beta \(\$0\.00; the report lists Beta Gadgets Inc at \$650\.00\)/);
  });

  it('a SKIP row that nets to nothing does not hold a balance', async () => {
    const credit: SynTenant = { name: 'Beta Gadgets Inc', unit: '2004', charges: [{ date: '2026-10-02', other: -100 }] };
    await drop(OCT, currentTenantsGrid('10/13/26', pages([credit])));
    const r = sweep({ arrears: { beta: owed(700) }, cache: { 'beta gadgets inc': 'SKIP' } });
    expect(r.arrears['beta'], r.out).toMatchObject({ d30: 0 });
  });
});

describe('ar-import-headless: a current-tenants export and leases that have ended', { timeout: 60_000 }, () => {
  it('clears the active lease, holds the expired and the AR-only one, and logs each held balance', async () => {
    await drop(OCT, currentTenantsGrid('10/13/26', pages([t('Alpha Widgets LLC', '2002', 300)])));
    const r = sweep({ arrears: { beta: owed(700), gone: owed(40), former: owed(60) }, arOnly: [FORMER] });
    expect([r.arrears['beta']!.d30, r.arrears['gone']!.d30, r.arrears['former']!.d30], r.out).toEqual([0, 40, 60]);
    expect(r.out).toMatch(/HELD.*gone \(\$40\.00\)/);
    expect(r.out).toMatch(/HELD.*former \(\$60\.00\)/);
  });

  it('does not report an ended lease that owes nothing as held', async () => {
    await drop(OCT, currentTenantsGrid('10/13/26', pages([t('Alpha Widgets LLC', '2002', 300)])));
    const r = sweep({ arrears: { gone: owed(0) } });
    expect(r.out).not.toMatch(/HELD/);
  });
});
