// @vitest-environment node
//
// Item 6: the recorded-sales importer CLI reports its outcome to the cross-repo status feed.
// Runs the real script (main()) as a child process over a saved pull, a fresh tmpdir warehouse and a
// tmpdir status directory (ORA_FEED_STATUS_DIR). Every county, address and figure is synthetic.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { coverageAsOf, feedRows } from '../../scripts/import-recorded-sales';
import { localDate } from '../../server/warehouse/feed-status';
import { openWarehouse } from '../../server/warehouse/db';

let dir: string;
let statusDir: string;
let dbPath: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'feed-importer-'));
  statusDir = join(dir, 'status');
  dbPath = join(dir, 'w.sqlite');
  openWarehouse(dbPath).close(); // migrate once; the importer opens without migrating
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const rt = (s: string) => ({ rich_text: [{ plain_text: s }] });
const sel = (s: string) => ({ select: { name: s } });
const dt = (s: string) => ({ date: { start: s } });
const nm = (n: number) => ({ number: n });

function compPage(key: string, price: number) {
  return {
    id: `page-${key}`,
    properties: {
      'Property Address': { title: [{ plain_text: '1 Test Way' }] },
      'Comp Key': rt(key), County: sel('Alpha'), State: sel('ZZ'), Market: sel('Testville ZZ'),
      'Parcel ID': rt('P1'), 'Sale Date': dt('2026-11-02'), 'Sale Price': nm(price), 'Building SF': nm(20_000),
      'Price PSF': nm(50), 'SF Source': sel('in-layer'), Flags: { multi_select: [] },
      Source: rt('synthetic'), 'First Seen': dt('2026-11-10'), 'Last Synced': dt('2026-12-14'), 'Parcel Count': nm(1),
    },
  };
}
const coveragePage = {
  properties: {
    Name: { title: [{ plain_text: 'x' }] }, County: sel('Alpha'), State: sel('ZZ'), 'Run Date': dt('2026-12-14'), Status: sel('OK'),
    'Raw Rows': nm(10), Transactions: nm(8), 'Clean $/SF Rows': nm(6), 'NONARMS Rows': nm(1), 'Median PSF': nm(55),
    'Newest Sale Date': dt('2026-12-01'), Notes: rt(''),
  },
};

function runImporter(pull: unknown) {
  const file = join(dir, 'pull.json');
  writeFileSync(file, JSON.stringify(pull), 'utf8');
  const tsx = join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
  return spawnSync(process.execPath, [tsx, 'scripts/import-recorded-sales.ts', '--file', file, '--db', dbPath], {
    cwd: process.cwd(),
    env: { ...process.env, NODE_ENV: 'test', ORA_FEED_STATUS_DIR: statusDir },
    encoding: 'utf8',
    timeout: 60_000,
  });
}
const status = () => JSON.parse(readFileSync(join(statusDir, 'recorded-sales.json'), 'utf8'));

describe('import-recorded-sales status feed', () => {
  it('writes a fresh feed file after a successful run', () => {
    const r = runImporter({ comps: [compPage('Alpha|P1|2026-11-02|1000000', 1_000_000)], coverage: [coveragePage] });
    expect(r.status).toBe(0);
    const s = status();
    expect(s).toMatchObject({
      schema: 'ora.feed-status/1', feed: 'recorded-sales', repo: 'oxford-command-center',
      rows: 1, stale_after_days: 9, errors: [],
    });
    expect(s.last_success).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
    expect(s.as_of).toBe('2026-12-14'); // the monitor's Coverage Run Date, not today
  });

  it('a refused empty pull exits 1, keeps last_success and records pull-refused', () => {
    expect(runImporter({ comps: [compPage('Alpha|P1|2026-11-02|1000000', 1_000_000)], coverage: [coveragePage] }).status).toBe(0);
    const good = status().last_success;
    const r = runImporter({ comps: [], coverage: [coveragePage] });
    expect(r.status).toBe(1);
    const s = status();
    expect(s.last_success).toBe(good);
    expect(s.errors).toEqual(['pull-refused']);
  });

  it('writes no row contents into the feed file', () => {
    runImporter({ comps: [compPage('Alpha|P1|2026-11-02|1000000', 1_000_000)], coverage: [coveragePage] });
    const raw = readFileSync(join(statusDir, 'recorded-sales.json'), 'utf8');
    expect(raw).not.toMatch(/Test Way|Alpha|P1|1000000/);
  });

  it('feedRows counts every bucket, reactivated included, and is null without a result', () => {
    expect(feedRows({ inserted: 1, updated: 2, unchanged: 3, reactivated: 4 } as never)).toBe(10);
    expect(feedRows(null)).toBeNull();
  });

  it('localDate is the local calendar date of the same clock as last_success', () => {
    expect(localDate(new Date(2026, 11, 18, 20, 30))).toBe('2026-12-18');
  });

  it('coverageAsOf takes the newest Coverage run date and is null with no parseable Coverage row', () => {
    const later = { properties: { ...coveragePage.properties, County: sel('Beta'), 'Run Date': dt('2026-12-16') } };
    expect(coverageAsOf({ comps: [], coverage: [coveragePage, later] })).toBe('2026-12-16');
    expect(coverageAsOf({ comps: [], coverage: [] })).toBeNull();
    const bad = { properties: { ...coveragePage.properties, 'Run Date': dt('12/14/2026') } };
    expect(coverageAsOf({ comps: [], coverage: [bad] })).toBeNull();
  });
});
