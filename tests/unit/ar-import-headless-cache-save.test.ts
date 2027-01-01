// End to end, with invented data: a disputed balance must reach the review queue whichever save fails after the
// balances are on file. The import memory marks the dispute as known, so if it is saved and the review row is
// not, the retry archives the report and never queues the row.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sheetsToWorkbook } from '../../server/ar/xls-read';
import { currentTenantsGrid, SEPICH_PROPERTIES, type SynTenant } from './helpers-rm-export';

const REPO = resolve(__dirname, '..', '..');
let dir: string;
const at = (...p: string[]): string => join(dir, ...p);
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ar-cache-save-'));
  mkdirSync(at('ar', 'inbox'), { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const lease = (id: string, tenantName: string, unit: string) => ({ id, tenantName, company: null, unit, propertyId: 'p', status: 'Active', annualRent: 1000, monthlyRent: 100 });
const tenant = (name: string, unit: string, rent: number): SynTenant => ({ name, unit, past: false, charges: [{ date: '2026-10-01', rent }] });
const ALPHA = 'Alpha Widgets LLC';

/** Makes every rename onto the named file fail, as it does on Windows while another program holds it open. */
const lockRename = (file: string): string => {
  writeFileSync(at('lock.mjs'), `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  if (String(to).endsWith(${JSON.stringify(file)})) throw Object.assign(new Error('EPERM: locked ' + to), { code: 'EPERM' });
  return rename(from, to);
};
syncBuiltinESMExports();
`);
  return `--import ${pathToFileURL(at('lock.mjs')).href}`;
};

async function place(name: string, tenants: SynTenant[]): Promise<void> {
  const rows = currentTenantsGrid('10/13/26', SEPICH_PROPERTIES.map((property, i) => ({ property, tenants: i === 0 ? tenants : [] })));
  writeFileSync(at('ar', 'inbox', name), Buffer.from(await sheetsToWorkbook([{ name: 'Sheet1', rows }]).xlsx.writeBuffer()));
}
function sweep({ cache = at('cache.json'), locked }: { cache?: string; locked?: string } = {}) {
  const r = spawnSync(process.execPath, [join(REPO, 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'scripts/ar-import-headless.ts'], {
    cwd: REPO,
    encoding: 'utf8',
    env: { ...process.env, AR_INBOX: at('ar', 'inbox'), SNAPSHOT_PATH: at('portfolio.json'), OVERLAY_PATH: at('overlay.json'), AR_MAPPING_CACHE: cache, AR_ONLY_LEASES: at('none.json'), ...(locked ? { NODE_OPTIONS: lockRename(locked) } : {}) },
  });
  const arrears = (JSON.parse(readFileSync(at('overlay.json'), 'utf8')) as { tenantArrears: Record<string, { d30: number }> }).tenantArrears;
  const queue = at('ar', 'review-queue.json');
  return {
    out: r.stdout + r.stderr,
    status: r.status,
    arrears,
    review: existsSync(queue) ? (JSON.parse(readFileSync(queue, 'utf8')) as Array<{ proposedLeaseId: string | null }>) : [],
    inbox: readdirSync(at('ar', 'inbox')),
  };
}

const LONG = { timeout: 180_000 };

/** Alpha is on file at 100; a second report of the same date says 200, and adds Beta at 70. */
async function dispute(): Promise<void> {
  writeFileSync(at('portfolio.json'), JSON.stringify({ leases: [lease('alpha', ALPHA, '2002'), lease('beta', 'Beta Gadgets Inc', '2004')], tenantArrears: {} }));
  writeFileSync(at('overlay.json'), JSON.stringify({ tenantArrears: {} }));
  writeFileSync(at('cache.json'), JSON.stringify({ entries: {}, savedAt: '' }));
  await place('Delinquency_202610130000000001.xlsx', [tenant(ALPHA, '2002', 100)]);
  const first = sweep();
  expect([first.status, first.arrears['alpha']?.d30, first.review.length], first.out).toEqual([0, 100, 0]);
  await place('Delinquency_202610130000000002.xlsx', [tenant(ALPHA, '2002', 200), tenant('Beta Gadgets Inc', '2004', 70)]);
}
type Sweep = ReturnType<typeof sweep>;
const balances = (r: Sweep) => [r.arrears['alpha']?.d30, r.arrears['beta']?.d30];
const queued = (r: Sweep) => r.review.map((x) => x.proposedLeaseId);

it('tenant-match save fails: the dispute is queued, the report archived, and the sweep exits 1', LONG, async () => {
  await dispute();
  // The cache's folder is a file here, so loading finds nothing and saving cannot succeed.
  writeFileSync(at('blocker'), '');
  const r = sweep({ cache: at('blocker', 'cache.json') });
  expect([balances(r), queued(r), r.inbox, r.status], r.out).toEqual([[100, 70], ['alpha'], [], 1]);
  expect(r.out).toMatch(/tenant-match file could not be saved/i);
});

it.each([
  ['review queue', 'review-queue.json', []],
  ['import memory', 'import-memory.json', ['alpha']],
])('%s save fails: the report stays in the inbox, and the retry leaves the dispute queued once', LONG, async (_label, locked, rows) => {
  await dispute();
  const failed = sweep({ locked });
  expect([balances(failed), queued(failed), failed.inbox.length, failed.status], failed.out).toEqual([[100, 70], rows, 1, 1]);
  const retry = sweep();
  expect([balances(retry), queued(retry), retry.inbox, retry.status], retry.out).toEqual([[100, 70], ['alpha'], [], 0]);
});
