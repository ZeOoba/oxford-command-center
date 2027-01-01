// End to end, with invented data: when the learned tenant matches cannot be saved, the balances are already on
// file, so the sweep must still queue its review rows and archive the reports. Otherwise the retry sees the
// conflict as already known, archives the report and the disputed balance is never queued.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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

async function sweep(name: string, tenants: SynTenant[], cache: string) {
  const rows = currentTenantsGrid('10/13/26', SEPICH_PROPERTIES.map((property, i) => ({ property, tenants: i === 0 ? tenants : [] })));
  writeFileSync(at('ar', 'inbox', name), Buffer.from(await sheetsToWorkbook([{ name: 'Sheet1', rows }]).xlsx.writeBuffer()));
  const r = spawnSync(process.execPath, [join(REPO, 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'scripts/ar-import-headless.ts'], {
    cwd: REPO,
    encoding: 'utf8',
    env: { ...process.env, AR_INBOX: at('ar', 'inbox'), SNAPSHOT_PATH: at('portfolio.json'), OVERLAY_PATH: at('overlay.json'), AR_MAPPING_CACHE: cache, AR_ONLY_LEASES: at('none.json') },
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

it('queues the disputed balance and archives the report, then exits 1', { timeout: 180_000 }, async () => {
  writeFileSync(at('portfolio.json'), JSON.stringify({ leases: [lease('alpha', ALPHA, '2002'), lease('beta', 'Beta Gadgets Inc', '2004')], tenantArrears: {} }));
  writeFileSync(at('overlay.json'), JSON.stringify({ tenantArrears: {} }));
  writeFileSync(at('cache.json'), JSON.stringify({ entries: {}, savedAt: '' }));
  const first = await sweep('Delinquency_202610130000000001.xlsx', [tenant(ALPHA, '2002', 100)], at('cache.json'));
  expect([first.status, first.arrears['alpha']?.d30, first.review.length], first.out).toEqual([0, 100, 0]);

  // The cache's folder is a file here, so loading finds nothing and saving cannot succeed.
  writeFileSync(at('blocker'), '');
  const second = await sweep('Delinquency_202610130000000002.xlsx', [tenant(ALPHA, '2002', 200), tenant('Beta Gadgets Inc', '2004', 70)], at('blocker', 'cache.json'));
  expect(second.arrears['beta']?.d30, second.out).toBe(70);
  expect(second.arrears['alpha']?.d30, second.out).toBe(100);
  expect(second.review.map((r) => r.proposedLeaseId), second.out).toContain('alpha');
  expect(second.inbox, second.out).toEqual([]);
  expect(second.status, second.out).toBe(1);
  expect(second.out).toMatch(/tenant matches .*not saved/i);
});
