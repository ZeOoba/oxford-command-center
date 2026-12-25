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
async function run(files: File[], overlay = at('overlay.json')) {
  for (const [name, rows] of files) {
    const bytes = await sheetsToWorkbook([{ name: 'Sheet1', rows }]).xlsx.writeBuffer();
    writeFileSync(at('ar', 'inbox', name), Buffer.from(bytes));
  }
  const r = spawnSync(process.execPath, [join(REPO, 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'scripts/ar-import-headless.ts'], {
    cwd: REPO,
    encoding: 'utf8',
    env: { ...process.env, AR_INBOX: at('ar', 'inbox'), SNAPSHOT_PATH: at('portfolio.json'), OVERLAY_PATH: overlay, AR_MAPPING_CACHE: at('cache.json'), AR_ONLY_LEASES: at('none.json') },
  });
  const arrears = (JSON.parse(readFileSync(overlay, 'utf8')) as { tenantArrears: Record<string, { d30: number; d60: number; d90: number; d90plus: number; asOfDate: string; sourceFile: string }> }).tenantArrears;
  const queue = at('ar', 'review-queue.json');
  return {
    out: r.stdout + r.stderr,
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
  it('is set aside alone: the other report imports, and it leaves no evidence that lets a later sweep clear a debt', async () => {
    const evidence = (): string => (existsSync(at('ar', 'all-tenants-evidence.json')) ? readFileSync(at('ar', 'all-tenants-evidence.json'), 'utf8') : '');
    reset();
    setup({ arrears: { gone: owed(700) } });
    const bad: File = [portal('10/13'), allTenantsGrid('10/13/2206', full({ 0: [t(MOVERS, '2006', 700, true)] }))];
    const r = await run([bad, cur('10/13', full({ 1: [t(BETA, '2004', 300)] }))]);
    expect(r.files('failed'), r.out).toEqual([bad[0]]);
    expect(r.owes('beta'), r.out).toBe('300 @10-13');
    expect(evidence()).not.toContain('2206');

    // The past tenant on a genuine all-tenants report has no ruling yet, so his balance is held, not cleared.
    await run([all('10/14', full({ 0: [t(MOVERS, '2006', 700, true)], 1: [t(BETA, '2004', 300)] }))]);
    const after = await run([cur('10/20', full({ 1: [t(BETA, '2004', 300)] }))]);
    expect(after.owes('gone'), after.out).toMatch(/^700 /);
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
