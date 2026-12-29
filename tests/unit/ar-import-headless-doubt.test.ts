// End to end, with invented data: when reports conflict or do not add up, the old balance stays and the lease
// is flagged, however the files are split over sweeps. Doubtful evidence never lowers or clears a balance.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { sheetsToWorkbook, type XlsCell } from '../../server/ar/xls-read';
import { allTenantsGrid, currentTenantsGrid, SEPICH_PROPERTIES, type SynPage, type SynTenant } from './helpers-rm-export';

const REPO = resolve(__dirname, '..', '..');
const AUG = 'Sepich Portfolio Delinquency 8.21.2026.xlsx';
let dir: string;
const at = (...p: string[]): string => join(dir, ...p);
const reset = (): void => {
  rmSync(at('ar'), { recursive: true, force: true });
  mkdirSync(at('ar', 'inbox'), { recursive: true });
};
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ar-doubt-'));
  reset();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const t = (name: string, unit: string, rent: number, past = false): SynTenant => ({ name, unit, past, charges: [{ date: '2026-10-01', rent }] });
/** The blank-date charge is lost in reading, so the rows miss the printed subtotal. */
const misread = (name: string, unit: string, good: number, lost: number): SynTenant => ({ name, unit, charges: [{ date: '2026-10-01', rent: good }, { date: null, rent: lost }] });
/** The whole series; `on` puts tenants on its properties by position. */
const full = (on: Record<number, SynTenant[]> = {}): SynPage[] => SEPICH_PROPERTIES.map((property, i) => ({ property, tenants: on[i] ?? [] }));
const page = (property: string, ...tenants: SynTenant[]): SynPage => ({ property, tenants });
const P = SEPICH_PROPERTIES;
const lease = (id: string, tenantName: string, unit: string, status = 'Active') => ({ id, tenantName, company: null, unit, propertyId: 'p', status, annualRent: 1000, monthlyRent: 100 });
const owed = (d30: number, sourceFile = AUG) => ({ d30, d60: 0, d90: 0, d90plus: 0, asOfDate: '2026-08-21T00:00:00.000Z', sourceFile });
const ROSTER = [lease('alpha', 'Alpha Widgets LLC', '2002'), lease('beta', 'Beta Gadgets Inc', '2004'), lease('gamma', 'Gamma Trading Corp', '2008'), lease('gone', 'Gone Movers Inc', '2006', 'Expired')];
const GONE = { 'gone movers inc': 'gone', 'past::gone movers inc': 'gone' };
const BETA = 'Beta Gadgets Inc';
const MOVERS = 'Gone Movers Inc';

interface Setup { leases?: unknown[]; arrears?: Record<string, unknown>; cache?: Record<string, string> }
type File = [name: string, rows: XlsCell[][]];
let stamp = 0;
const mdy = (d: string): string => `${d}/26`;
const portal = (d: string): string => `Delinquency_2026${d.replace('/', '')}${String(++stamp).padStart(10, '0')}.xlsx`;
const all = (d: string, p: SynPage[]): File => [portal(d), allTenantsGrid(mdy(d), p)];
const cur = (d: string, p: SynPage[], name = portal(d)): File => [name, currentTenantsGrid(mdy(d), p)];

const setup = (s: Setup): void => {
  writeFileSync(at('portfolio.json'), JSON.stringify({ leases: s.leases ?? ROSTER, tenantArrears: {} }));
  writeFileSync(at('overlay.json'), JSON.stringify({ tenantArrears: s.arrears ?? {} }));
  writeFileSync(at('cache.json'), JSON.stringify({ entries: s.cache ?? {}, savedAt: '' }));
};
async function place(files: File[]): Promise<void> {
  for (const [name, rows] of files) {
    const bytes = await sheetsToWorkbook([{ name: 'Sheet1', rows }]).xlsx.writeBuffer();
    writeFileSync(at('ar', 'inbox', name), Buffer.from(bytes));
  }
}
async function run(files: File[], overlay = at('overlay.json')) {
  await place(files);
  const r = spawnSync(process.execPath, [join(REPO, 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'scripts/ar-import-headless.ts'], {
    cwd: REPO,
    encoding: 'utf8',
    env: { ...process.env, AR_INBOX: at('ar', 'inbox'), SNAPSHOT_PATH: at('portfolio.json'), OVERLAY_PATH: overlay, AR_MAPPING_CACHE: at('cache.json'), AR_ONLY_LEASES: at('none.json') },
  });
  const arrears = (JSON.parse(readFileSync(overlay, 'utf8')) as { tenantArrears: Record<string, { d30: number; d60: number; d90: number; d90plus: number; asOfDate: string; sourceFile: string }> }).tenantArrears;
  const queue = at('ar', 'review-queue.json');
  return {
    out: r.stdout + r.stderr,
    status: r.status,
    arrears,
    owes: (id: string): string | undefined => {
      const a = arrears[id];
      return a && `${a.d30 + a.d60 + a.d90 + a.d90plus} @${a.asOfDate.slice(5, 10)}`;
    },
    review: existsSync(queue) ? (JSON.parse(readFileSync(queue, 'utf8')) as Array<{ tenant: string; proposedLeaseId: string | null }>) : [],
    files: (d: string): string[] => (existsSync(at('ar', d)) ? readdirSync(at('ar', d)) : []),
  };
}
async function sweeps(s: Setup, batches: File[][]) {
  reset();
  setup(s);
  let r = await run(batches[0]!);
  for (const b of batches.slice(1)) r = await run(b);
  return r;
}
/** Two files: together, then one sweep each in both orders. */
const splits = (a: File, b: File): Array<[string, File[][]]> => [['together', [[a, b]]], ['first file first', [[a], [b]]], ['second file first', [[b], [a]]]];

const LONG = { timeout: 180_000 };

/** What the balance should end at: the old one, unless the first file arrived alone and was undisputed then.
 *  A later same-date file that disagrees flags the lease but restores nothing (Gabriel, 2026-12-14: hold, don't
 *  combine), so then it is whatever that file wrote. */
async function expected(s: Setup, batches: File[][], old: string, id: string): Promise<string | undefined> {
  if (batches.length === 1) return old;
  return (await sweeps(s, [batches[0]!])).owes(id);
}

describe('a saved balance that is damaged', LONG, () => {
  it.each([
    ['one entry', { alpha: 9000, beta: owed(700) }],
    ['the whole section', 'oops'],
    ['one amount', { alpha: { ...owed(9000), d30: '9,000 USD' }, beta: owed(700) }],
    ['one date, which would let this report replace a newer balance', { alpha: owed(9000), beta: { ...owed(700), asOfDate: '2026-10-32' } }],
  ])('%s: stops, saves nothing and leaves the report in the inbox, then imports once it is fixed', async (_label, arrears) => {
    reset();
    setup({});
    const damaged = JSON.stringify({ tenantNotes: { a: 'kept' }, tenantArrears: arrears });
    writeFileSync(at('overlay.json'), damaged);
    const portfolio = readFileSync(at('portfolio.json'), 'utf8');
    const file = cur('10/13', full({ 1: [t(BETA, '2004', 300)] }));
    const r = await run([file]);
    expect(r.out).toMatch(/Fatal: .*tenantArrears/);
    expect(readFileSync(at('overlay.json'), 'utf8')).toBe(damaged);
    expect(readFileSync(at('portfolio.json'), 'utf8')).toBe(portfolio);
    expect(r.files('inbox')).toEqual([file[0]]);
    expect(r.files('processed')).toEqual([]);
    expect(r.review).toEqual([]);

    writeFileSync(at('overlay.json'), JSON.stringify({ tenantNotes: { a: 'kept' }, tenantArrears: { alpha: owed(9000), beta: owed(700) } }));
    const fixed = await run([]);
    expect(fixed.owes('beta'), fixed.out).toBe('300 @10-13');
    expect(fixed.files('inbox')).toEqual([]);
  });
});

describe('a report with a mistyped year', LONG, () => {
  it('stops the import, and leaves no evidence that lets a later sweep clear a debt', async () => {
    const evidence = (): string => (existsSync(at('ar', 'all-tenants-evidence.json')) ? readFileSync(at('ar', 'all-tenants-evidence.json'), 'utf8') : '');
    reset();
    setup({ arrears: { gone: owed(700) } });
    const bad: File = [portal('10/13'), allTenantsGrid('10/13/2206', full({ 0: [t(MOVERS, '2006', 700, true)] }))];
    const good = cur('10/13', full({ 1: [t(BETA, '2004', 300)] }));
    const r = await run([bad, good]);
    expect([r.files('inbox').sort(), r.files('failed')], r.out).toEqual([[bad[0], good[0]].sort(), []]);
    expect(r.owes('beta'), r.out).toBeUndefined();
    expect(evidence()).toBe('');
    rmSync(at('ar', 'inbox', bad[0]));

    // The past tenant on a genuine all-tenants report has no ruling yet, so his balance is held, not cleared.
    await run([all('10/14', full({ 0: [t(MOVERS, '2006', 700, true)], 1: [t(BETA, '2004', 300)] }))]);
    const after = await run([cur('10/20', full({ 1: [t(BETA, '2004', 300)] }))]);
    expect(after.owes('gone'), after.out).toMatch(/^700 /);
  });
});

/** Yardi "DB Caption" and two-bucket sheets; merged banners echo across the row. */
const echo = (s: string): XlsCell[] => Array.from({ length: 14 }, () => s);
const yardi = (...rows: Array<[tenant: string, owed: number]>): XlsCell[][] => [
  echo('Aging Detail'),
  echo('DB Caption: LIVE'),
  ['Property', 'Customer', 'Lease', 'Status', 'Tran#', 'Charge', 'Date', 'Month', 'Current'],
  [null, null, null, null, null, 'Code', null, null, 'Owed'],
  ...rows.flatMap(([tenant, n]): XlsCell[][] => [
    ['park1', null, tenant, 'Current', 'R-1', 'rent', new Date('2026-10-01T00:00:00Z'), '10/2026', n],
    [null, null, tenant, null, null, null, null, null, n],
  ]),
];
const buckets = (...rows: Array<[unit: string, owed: number]>): XlsCell[][] => [
  ['Delinquency'],
  ['Exported On: 10/20/2026'],
  ['Unit', 'Amount Receivable'],
  echo('nbc-a - 2207 Nothwood Drive Bldg A Salisbury, MD 21801'),
  ...rows.map(([unit, n]): XlsCell[] => [unit, n, null, null, null, null, null, null, n, 0]),
];

describe('a workbook with more than one sheet', LONG, () => {
  type Grid = XlsCell[][];
  const NAME = 'Info Aging 10.20.2026.xlsx';
  const S = { arrears: { beta: owed(700), gamma: owed(700, 'Info Aging 8.21.2026.xlsx') } };
  async function book(name: string, sheets: Grid[]) {
    reset();
    setup(S);
    const bytes = await sheetsToWorkbook(sheets.map((rows, i) => ({ name: `Sheet${i + 1}`, rows }))).xlsx.writeBuffer();
    writeFileSync(at('ar', 'inbox', name), Buffer.from(bytes));
    return run([]);
  }
  const rm = (d: string, ...on: SynTenant[]): Grid => currentTenantsGrid(d, full({ 0: on }));
  const ALPHA = t('Alpha Widgets LLC', '2002', 50);
  const tx = (who: string, n: number): Grid => yardi([who, n]);

  it.each([
    ['two Rent Manager reports', portal('10/20'), [rm('10/20/26', ALPHA), rm('10/20/26', t(BETA, '2004', 900))]],
    ['the same report twice', portal('10/20'), [rm('10/20/26', ALPHA), rm('10/20/26', ALPHA)]],
    ['two Yardi reports', NAME, [tx('Alpha Widgets LLC', 50), tx('Gamma Trading Corp', 900)]],
    ['two two-bucket reports', 'Northwood Delinquency 10.20.2026.xlsx', [buckets(['9Z', 700]), buckets(['8Z', 700])]],
    ['a Rent Manager and a Yardi report', portal('10/20'), [tx('Gamma Trading Corp', 900), rm('10/20/26', ALPHA)]],
    ['a report behind an empty sheet and another', portal('10/20'), [rm('10/20/26', ALPHA), [], rm('10/20/26', t(BETA, '2004', 900))]],
  ] as Array<[string, string, Grid[]]>)('is set aside whole when it holds %s', async (_label, name, sheets) => {
    const r = await book(name, sheets);
    expect([r.files('inbox'), r.files('failed')], r.out).toEqual([[], [name]]);
    expect([r.owes('alpha'), r.owes('beta'), r.owes('gamma')], r.out).toEqual([undefined, '700 @08-21', '700 @08-21']);
    expect(r.review).toEqual([]);
    expect(r.out).toMatch(/holds 2 reports \(sheets 'Sheet1', 'Sheet[23]'\)/);
  });

  it('stops the import when only its second report is dated in the future', async () => {
    const name = portal('10/20');
    const r = await book(name, [rm('10/20/26', ALPHA), rm('10/27/62', t(BETA, '2004', 900))]);
    expect(r.status, r.out).toBe(1);
    expect(r.out).toMatch(/LEFT IN THE INBOX.*2062-10-27, is in the future/);
    expect([r.files('inbox'), r.owes('beta')]).toEqual([[name], '700 @08-21']);
  });

  it('still imports one report beside empty sheets, and says when another sheet was not read', async () => {
    const name = portal('10/20');
    const quiet = await book(name, [[], rm('10/20/26', ALPHA)]);
    expect([quiet.owes('alpha'), quiet.owes('beta')], quiet.out).toEqual(['50 @10-20', '0 @10-20']);
    expect(quiet.out).not.toContain('NOT READ');
    const noted = await book(name, [rm('10/20/26', ALPHA), [['Call the tenant']]]);
    expect(noted.owes('alpha'), noted.out).toBe('50 @10-20');
    expect(noted.out).toMatch(/sheet\(s\) 'Sheet2' NOT READ/);
  });
});

describe('a report dated in the future', LONG, () => {
  const ALPHA = t('Alpha Widgets LLC', '2002', 50);
  const STRANGER = 'Zzyzx Unknown Co';
  const dated = (mmddyy: string, grid: typeof currentTenantsGrid, p: SynPage[]): File => [portal('10/27'), grid(mmddyy, p)];
  const good = cur('10/20', full({ 0: [ALPHA] }));
  const info = (d: string, ...rows: Array<[string, number]>): File => [`Info Aging ${d}.xlsx`, yardi(...rows)];
  const INFO = owed(700, 'Info Aging 8.21.2026.xlsx');
  const NORTH = owed(700, 'Northwood Delinquency 8.21.2026.xlsx');
  const infoGood = info('10.20.2026', ['Alpha Widgets LLC', 50]);
  const SKIP = { 'beta gadgets inc': 'SKIP' };
  /** Every file the import can write, and what is in each folder. */
  const state = (): string =>
    JSON.stringify([
      ...['overlay.json', 'portfolio.json', 'cache.json'].map((f) => readFileSync(at(f), 'utf8')),
      ...(readdirSync(at('ar'), { recursive: true }) as string[]).sort().map((f) => [f, /\.json$/.test(f) ? readFileSync(at('ar', f), 'utf8') : '']),
    ]);
  /** Runs the import over `files` and expects it to have stopped with everything as it was. */
  async function stops(files: File[]) {
    await place(files);
    const before = state();
    const r = await run([]);
    expect(r.status, r.out).toBe(1);
    expect(state(), r.out).toBe(before);
    expect(r.out).toContain('Nothing was imported');
    return r;
  }

  // [what it is, setup, the future-dated file, a genuine report of its series without the tenant, the lease]
  const cases: Array<[string, Setup, File, File, string]> = [
    ['a SKIP row', { arrears: { beta: owed(700) }, cache: SKIP }, dated('10/27/62', currentTenantsGrid, full({ 1: [t(BETA, '2004', 700)] })), good, 'beta'],
    ['a row that misses its subtotal', { arrears: { beta: owed(700) } }, dated('10/27/62', currentTenantsGrid, full({ 1: [misread(BETA, '2004', 300, 400)] })), good, 'beta'],
    ['an unmatched row', { arrears: { beta: owed(700) } }, dated('10/27/62', currentTenantsGrid, full({ 1: [t(STRANGER, '9999', 700)] })), good, 'beta'],
    ['an ordinary row', { arrears: { beta: owed(700) } }, dated('10/27/62', currentTenantsGrid, full({ 1: [t(BETA, '2004', 900)] })), good, 'beta'],
    ['a past tenant without a ruling', { arrears: { gone: owed(700) } }, dated('10/27/62', allTenantsGrid, full({ 1: [t(MOVERS, '2006', 700, true)] })), all('10/20', full({ 0: [ALPHA] })), 'gone'],
    ['a Yardi file with an unmatched row', { arrears: { beta: INFO } }, info('10.27.2062', [STRANGER, 700]), infoGood, 'beta'],
    ['a Yardi file with a SKIP row', { arrears: { beta: INFO }, cache: SKIP }, info('10.27.2062', [BETA, 700]), infoGood, 'beta'],
    ['a two-bucket file', { arrears: { beta: NORTH } }, ['Northwood Delinquency 10.27.2062.xlsx', buckets(['9Z', 700])], ['Northwood Delinquency 10.20.2026.xlsx', buckets()], 'beta'],
    ['a PDF that cannot be read', { arrears: { beta: INFO } }, ['Info Aging 10.27.2062.pdf', []], infoGood, 'beta'],
  ];

  // Importing the rest and holding only the clears was tried: later imports still ended some balances too low
  // (refute wf_aaa7e36d-802).
  it.each(cases)('%s: nothing is imported until it is fixed, then everything is', async (_label, s, bad, genuine, id) => {
    const control = await sweeps(s, [[genuine]]);
    expect(control.owes(id)).toBe('0 @10-20');
    reset();
    setup(s);
    const r = await stops([bad, genuine]);
    expect(r.out).toMatch(/LEFT IN THE INBOX.*2062-10-27, is in the future/);
    await stops([]); // the next scheduled run, with nothing fixed
    rmSync(at('ar', 'inbox', bad[0]));
    const fixed = await run([]);
    expect(fixed.arrears, fixed.out).toEqual(control.arrears);
    expect([fixed.status, fixed.files('inbox')]).toEqual([0, []]);
  });

  it('names every such file, and says to fix the copy it came from', async () => {
    reset();
    setup({ arrears: { beta: owed(700) } });
    const r = await stops([cases[3]![2], good, ['Info Aging 10.28.2062.pdf', []]]);
    expect(r.out).toMatch(/2062-10-27, is in the future.*Export it again with the right date.*copied from/);
    expect(r.out).toMatch(/Info Aging 10\.28\.2062\.pdf LEFT IN THE INBOX.*Rename it with the report's own as-of date.*copied from/);
    expect(r.out).toContain('2 report(s)');
  });

  type SynGrid = ReturnType<typeof currentTenantsGrid>;
  const over = currentTenantsGrid;
  const BAD = full({ 1: [t(BETA, '2004', 900)] });
  const reword = (g: SynGrid, from: string, to: string): SynGrid => g.map((row) => row.map((c) => (typeof c === 'string' ? c.replace(from, to) : c)));
  it.each([
    ['its as-of line names no audience', [portal('10/27'), reword(over('10/27/62', BAD), 'Current tenants', 'Tenants')], '2062'],
    ['a column header is missing', [portal('10/27'), reword(over('10/27/62', BAD), 'Charge', 'Chg Code')], '2062'],
    ['only its second page is dated ahead', [portal('10/27'), [...over('10/27/26', [BAD[0]!]), ...over('10/27/62', BAD.slice(1))]], '2062'],
    ['its year is past 2099', [portal('10/27'), over('10/27/2206', BAD)], '2206'],
    ['the year in its file name is past 2099', info('10.27.2206', [BETA, 900]), '2206'],
    ['the year of a PDF is past 2099', ['Info Aging 10.27.2206.pdf', []], '2206'],
    ['its property is in no known series', cur('10/27', [page('99 Unknown Rd', t(STRANGER, '9999', 700))], 'Unknown Raod Delinquency 10.20.2026.xlsx'), null],
  ] as Array<[string, File, string | null]>)('stops it too when %s', async (_label, file, year) => {
    const bad: File = year === null ? [file[0], over('10/27/62', [page('99 Unknown Rd', t(STRANGER, '9999', 700))])] : file;
    reset();
    setup({ arrears: { beta: owed(700) } });
    const r = await stops([bad, good]);
    expect(r.out).toContain(`${year ?? '2062'}-10-27, is in the future`);
  });

  it.each(['Info Aging 10.27.2062.xlsx', 'Delinquency 10.27.2062.xls'])('a damaged workbook stops it by its file name (%s)', async (name) => {
    reset();
    setup({ arrears: { beta: INFO } });
    writeFileSync(at('ar', 'inbox', name), 'not a workbook');
    expect((await stops([infoGood])).out).toContain(`${name} LEFT IN THE INBOX`);
  });

  // The parser reads the as-of date from a page's heading only (refute wf_d7631d20-68b).
  it.each([
    ['a tenant name', full({ 0: [t('Alpha Widgets LLC (renewed as of 01/31/62)', '2002', 900)] })],
    ['a property header', [...full({ 0: [t('Alpha Widgets LLC', '2002', 900)] }), page('99 Unknown Rd as of 01/31/62')]],
  ] as Array<[string, SynPage[]]>)('a future date in %s is not the date of the report', async (_label, pages) => {
    const r = await sweeps({ arrears: { gamma: INFO } }, [[cur('10/20', pages), info('10.20.2026')]]);
    expect(r.files('inbox'), r.out).toEqual([]);
    expect(r.out).not.toContain('in the future');
    expect([r.owes('alpha'), r.owes('gamma')], r.out).toEqual(['900 @10-20', '0 @10-20']);
  });

  it.each([['an empty inbox', []], ['only a future-dated file', [['Info Aging 10.27.2062.pdf', []]]]] as Array<[string, File[]]>)('a saved balance dated in the future is named with %s too', async (_label, files) => {
    const r = await sweeps({ arrears: { beta: { ...INFO, asOfDate: '2062-10-27T00:00:00.000Z' } } }, [files]);
    expect(r.out).toMatch(/1 SAVED balance\(s\) dated in the future.*: beta \(2062-10-27\)/);
  });

  it('a saved balance dated in the future is named, not silently kept', async () => {
    const r = await sweeps({ arrears: { beta: { ...INFO, asOfDate: '2062-10-27T00:00:00.000Z' }, gamma: INFO } }, [[infoGood]]);
    expect(r.out).toMatch(/1 SAVED balance\(s\) dated in the future.*: beta \(2062-10-27\)/);
    expect(r.owes('gamma'), 'the rest imports').toBe('0 @10-20');
  });
});

describe.each([
  ['all-tenants-evidence.json', (asOfDate: string) => [{ sourceFile: 'Old Delinquency.xlsx', asOfDate, full: true, unresolvedPast: [], currentNamesakes: [] }]],
  ['import-memory.json', (asOfDate: string) => ({ doubts: [{ leaseId: 'beta', asOfDate, sourceFile: 'Old Delinquency.xlsx' }], listings: [], holds: [] })],
  ['import-memory.json', (asOfDate: string) => ({ doubts: [], listings: [], holds: [{ sourceFile: 'Old Delinquency.xlsx', asOfDate, hadUnresolvedRow: true, skippedLeaseIds: [] }] })],
])('a saved %s holding a date no report can have', LONG, (name, content) => {
  it.each(['2206-10-13T00:00:00.000Z', '2062-10-13T00:00:00.000Z'])('stops the import, names the file and changes nothing (%s)', async (date) => {
    reset();
    setup({ arrears: { beta: owed(700) } });
    const before = JSON.stringify(content(date));
    mkdirSync(at('ar'), { recursive: true });
    writeFileSync(at('ar', name), before);
    const file = cur('10/20', full({ 1: [t(BETA, '2004', 300)] }));
    const r = await run([file]);
    expect(r.out).toMatch(new RegExp(`${name.replace('.', '\\.')} cannot be read[^]*not a date a report can have`));
    expect(r.owes('beta')).toBe('700 @08-21');
    expect(r.files('inbox')).toEqual([file[0]]);
    expect(readFileSync(at('ar', name), 'utf8')).toBe(before);
  });
});

describe('one of a lease\'s accounts does not add up', LONG, () => {
  it.each([
    ['another property is read in full by a second file', { arrears: { beta: owed(5300) } }, 'beta', '5300 @08-21', cur('10/13', full({ 0: [t(BETA, '2004', 5000)], 1: [misread(BETA, '2004', 50, 250)] })), cur('10/13', [page(P[1]!, t(BETA, '2004', 300))])],
    ['the past account is only on the misread file', { arrears: { gone: owed(9050) }, cache: GONE }, 'gone', '9050 @08-21', all('10/13', full({ 0: [misread(MOVERS, '2006', 50, 50), t(MOVERS, '2006', 9000, true)] })), cur('10/13', full({ 0: [t(MOVERS, '2006', 100)] }))],
    ['the second file lists only the good property', { arrears: { beta: owed(5300) } }, 'beta', '5300 @08-21', cur('10/13', full({ 0: [misread(BETA, '2004', 50, 4950)], 1: [t(BETA, '2004', 300)] })), cur('10/13', [page(P[1]!, t(BETA, '2004', 300))])],
    ['the second file does not list the tenant at all', { arrears: { beta: owed(700) } }, 'beta', '700 @08-21', cur('10/13', full({ 0: [misread(BETA, '2004', 50, 650)] })), all('10/13', full())],
  ] as Array<[string, Setup, string, string, File, File]>)('keeps the balance it had and flags the lease: %s', async (_name, s, id, want, bad, good) => {
    for (const [how, batches] of splits(bad, good)) {
      const end = await expected(s, batches, want, id);
      if (how !== 'second file first') expect(end, how).toBe(want); // the misread file first: nothing written
      const r = await sweeps(s, batches);
      expect(r.owes(id), `${how}\n${r.out}`).toBe(end);
      expect(r.review.map((q) => q.proposedLeaseId), how).toContain(id);
      expect(r.files('inbox'), how).toEqual([]);
    }
  });

  it('takes a paydown, and a payoff, once a newer report adds up', async () => {
    const bad = cur('10/13', full({ 0: [misread(BETA, '2004', 50, 4950)], 1: [t(BETA, '2004', 300)] }));
    const good = cur('10/13', [page(P[1]!, t(BETA, '2004', 300))]);
    for (const [how, batches] of splits(bad, good)) {
      const paid = await sweeps({ arrears: { beta: owed(5300) } }, [...batches, [cur('10/20', full({ 1: [t(BETA, '2004', 120)] }))]]);
      expect(paid.owes('beta'), `${how}\n${paid.out}`).toBe('120 @10-20');
      const off = await run([cur('10/27', full())]);
      expect(off.owes('beta'), off.out).toBe('0 @10-27');
    }
    const offAtOnce = await sweeps({ arrears: { beta: owed(5300) } }, [[bad], [good], [cur('10/20', full())]]);
    expect(offAtOnce.owes('beta'), offAtOnce.out).toBe('0 @10-20');
  });

  it('never replaces a higher balance with a lower old one, or overrides a manual entry', async () => {
    const bad = cur('10/13', full({ 0: [misread(BETA, '2004', 50, 4950)], 1: [t(BETA, '2004', 300)] }));
    const good = cur('10/13', [page(P[1]!, t(BETA, '2004', 300))]);
    expect((await sweeps({ arrears: { beta: owed(100) } }, [[good], [bad]])).owes('beta')).toBe('300 @10-13');
    await sweeps({ arrears: { beta: owed(5300) } }, [[good]]);
    const overlay = JSON.parse(readFileSync(at('overlay.json'), 'utf8')) as { tenantArrears: Record<string, { d30: number }> };
    overlay.tenantArrears['beta']!.d30 = 222;
    writeFileSync(at('overlay.json'), JSON.stringify(overlay));
    expect((await run([bad])).owes('beta')).toBe('222 @10-13');
  });

  it('refuses to run on a memory file it cannot read', async () => {
    setup({ arrears: { beta: owed(700) } });
    writeFileSync(at('ar', 'import-memory.json'), '{oops');
    const r = await run([cur('10/13', full())]);
    expect(r.owes('beta')).toBe('700 @08-21');
    expect(r.out).toMatch(/import-memory\.json/);
  });
});

describe('same-date reports that disagree', LONG, () => {
  const CUR5 = full({ 0: [t(MOVERS, '2006', 100)], 1: [t(MOVERS, '2006', 200)] });
  it.each([
    ['the current list shows accounts at another property', cur('10/13', CUR5), all('10/13', [page(P[0]!, t(MOVERS, '2006', 100), t(MOVERS, '2006', 900, true))])],
    ['the sum has no current account', cur('10/13', full({ 1: [t(MOVERS, '2006', 5000)] })), all('10/13', [page(P[0]!, t(MOVERS, '2006', 900, true))])],
    ['the current accounts differ', cur('10/13', full({ 0: [t(MOVERS, '2006', 5000)] })), all('10/13', full({ 0: [t(MOVERS, '2006', 100), t(MOVERS, '2006', 900, true)] }))],
  ] as Array<[string, File, File]>)('a past-account sum does not override a current list it does not explain: %s', async (_name, a, b) => {
    for (const [how, batches] of splits(a, b)) {
      const s = { arrears: { gone: owed(6000) }, cache: GONE };
      const r = await sweeps(s, batches);
      expect(r.owes('gone'), `${how}\n${r.out}`).toBe(await expected(s, batches, '6000 @08-21', 'gone'));
      expect(r.review.map((q) => q.proposedLeaseId), how).toContain('gone');
    }
  });

  it('a second file of the same date never replaces the first, higher or lower; it is flagged, and a newer report settles it', async () => {
    const high = cur('10/13', full({ 0: [t(BETA, '2004', 5000)] }));
    const low = all('10/13', full({ 0: [t(BETA, '2004', 4000)] }));
    const r = await sweeps({ arrears: {} }, [[high], [low]]);
    expect(r.owes('beta'), r.out).toBe('5000 @10-13');
    expect(r.review.map((q) => q.proposedLeaseId)).toContain('beta');
    expect((await run([cur('10/20', full({ 0: [t(BETA, '2004', 4000)] }))])).owes('beta')).toBe('4000 @10-20');
    const other = await sweeps({ arrears: {} }, [[low], [high]]);
    expect(other.owes('beta'), other.out).toBe('4000 @10-13');
    expect(other.review.map((q) => q.proposedLeaseId)).toContain('beta');
  });
});

describe('a dated file whose name and contents disagree', LONG, () => {
  const extra = '999 Sample St';
  const respelled = full().map((p) => (p.property === '2012 Zettler Rd' ? { ...p, property: '2012 Zettler Road' } : p));
  const lost: SynPage[] = respelled.map((p) => (p.property === '2012 Zettler Road' ? { ...p, printedTotal: 9500 } : p));
  it.each([
    ['an unlisted property with an unmatched tenant', 'Sepich Portfolio Delinquency 10.13.2026.xlsx', [...full(), page(extra, t('Renamed Holdings Group', '2008', 900))]],
    ['a respelled property header', 'Sepich Portfolio Delinquency 10.13.2026.xlsx', respelled],
    ['a property total that is missed', 'Sepich Portfolio Delinquency 10.13.2026.xlsx', lost],
    ['several series under one name', 'ORA All Delinquency 10.13.2026.xlsx', [...full(), page('1100 Rarig Ave')]],
    ['a known series under another name', 'October aging 10.13.2026.xlsx', full()],
  ] as Array<[string, string, SynPage[]]>)('is refused, and says so: %s', async (_name, file, pages) => {
    const r = await sweeps({ arrears: { gamma: owed(700, file.replace('10.13', '8.21')) } }, [[cur('10/13', pages, file)]]);
    expect(r.owes('gamma'), r.out).toBe('700 @08-21');
    expect(r.files('failed')).toEqual([file]);
    expect(r.out).toMatch(/name.*does not match/i);
  });

  it('doubt on one part of a portal export holds the other parts too', async () => {
    const r = await sweeps({ arrears: { gamma: owed(700) } }, [[cur('10/13', [...full(), page(extra, t('Renamed Holdings Group', '2008', 900))])]]);
    expect(r.owes('gamma'), r.out).toBe('700 @08-21');
    expect(r.out).toMatch(/HELD.*gamma/);
    expect((await run([cur('10/20', [...full(), page(extra)])])).owes('gamma')).toBe('0 @10-20');
  });

  it('an identical "(1)" copy is dropped even when only the copy would be split', async () => {
    const roads = [page('77 Sample Rd', t('Alpha Widgets LLC', '2002', 500)), page('88 Sample Rd', t(BETA, '2004', 700))];
    const name = 'Sample Roads Delinquency 9.18.2026.xlsx';
    const first = await sweeps({}, [[cur('09/18', roads, name), cur('09/18', roads, name.replace('.xlsx', ' (1).xlsx'))]]);
    expect([first.arrears['alpha']?.sourceFile, first.arrears['beta']?.sourceFile], first.out).toEqual([name, name]);
    const next = await run([cur('10/16', [page('77 Sample Rd'), page('88 Sample Rd')], 'Sample Roads Delinquency 10.16.2026.xlsx')]);
    expect([next.owes('alpha'), next.owes('beta')], next.out).toEqual(['0 @10-16', '0 @10-16']);
  });
});

describe('one sweep over several dates clears what one sweep per date would', LONG, () => {
  const ends = async (s: Setup, id: string, files: File[]): Promise<Array<string | undefined>> => [
    (await sweeps(s, files.map((f) => [f]))).owes(id),
    (await sweeps(s, [files])).owes(id),
  ];
  it('a later past tenant whose unit cannot be read does not bring back a paid-off balance', async () => {
    const s = { arrears: { alpha: owed(9000) } };
    const files = [cur('09/15', full()), all('10/13', full({ 0: [t('Some Former Co', '', 5, true)] }))];
    expect(await ends(s, 'alpha', files)).toEqual(['0 @09-15', '0 @09-15']);
  });
  it('nor does a SKIP row of another series that a still newer report no longer has', async () => {
    const x = (name: string, d: string, ...who: SynTenant[]): File => cur(d, [page('77 Sample Rd', ...who)], `${name} ${d.replace('/', '.')}.2026.xlsx`);
    const s = { arrears: { alpha: owed(250, 'Aging East 8.21.2026.xlsx') }, cache: { 'alpha widgets trading': 'SKIP' } };
    expect(await ends(s, 'alpha', [x('Aging East', '10/20'), x('Aging West', '10/27', t('Alpha Widgets Trading', '2002', 60)), x('Aging West', '11/03')])).toEqual(['0 @10-20', '0 @10-20']);
  });
  it('a tenant two series list is cleared once both have dropped them, whichever goes first', async () => {
    const x = (name: string, d: string, ...who: SynTenant[]): File => cur(d, [page('77 Sample Rd', ...who)], `${name} ${d.replace('/', '.')}.2026.xlsx`);
    const alpha = t('Alpha Widgets LLC', '2002', 500);
    const west = (d: string): File => x('Aging West', d, t(BETA, '2004', 1)); // not byte-identical to East
    const pair = [x('Aging East', '10/13', alpha), x('Aging West', '10/13', alpha, t(BETA, '2004', 1))];
    for (const [e, w] of [['10/20', '10/27'], ['10/27', '10/20'], ['10/27', '10/27']] as const) {
      const r = await sweeps({}, [[...pair, x('Aging East', e), west(w)]]);
      expect(r.arrears['alpha']?.d30, `${e} ${w}\n${r.out}`).toBe(0);
    }
    const onlyOne = await sweeps({}, [[...pair, x('Aging East', '10/20')]]);
    expect(onlyOne.owes('alpha'), onlyOne.out).toBe('500 @10-13');
  });
});

it('a SKIP row holds the lease of its own suite at 350 Highway Center', LONG, async () => {
  const id = '350-highway-center-c-plain';
  const r = await sweeps(
    { leases: [lease(id, 'Plain Name Co', 'C')], arrears: { [id]: owed(5000, '9620 State 350 Delinquency 8.21.2026.xlsx') }, cache: { 'trade name only': 'SKIP' } },
    [[cur('10/13', [page('350 Highway Center', t('Trade Name Only', 'C', 5000))], '9620 State 350 Delinquency 10.13.2026.xlsx')]],
  );
  expect(r.owes(id), r.out).toBe('5000 @08-21');
});

describe('round 6: an overlay save that fails', LONG, () => {
  it('leaves the import memory as it was', async () => {
    reset();
    setup({ arrears: { beta: owed(700) } });
    // The overlay alone in a read-only folder, read-only itself: Windows refuses the rename over a read-only
    // file, Linux the temp file in a read-only folder.
    const overlay = at('locked', 'overlay.json');
    mkdirSync(at('locked'));
    renameSync(at('overlay.json'), overlay);
    chmodSync(overlay, 0o444);
    chmodSync(at('locked'), 0o555);
    try {
      const r = await run([cur('10/13', full({ 0: [t(BETA, '2004', 300)] }))], overlay);
      expect(r.out).toMatch(/overlay save failed/);
      expect(existsSync(at('ar', 'import-memory.json')), r.out).toBe(false);
    } finally {
      chmodSync(at('locked'), 0o755);
      chmodSync(overlay, 0o644);
    }
  });
});
