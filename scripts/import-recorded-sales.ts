// scripts/import-recorded-sales.ts
//
// Imports the ora-county-sales-monitor's recorded sales into the warehouse (recorded_sales and
// recorded_sales_coverage, migration 041). READ-ONLY against Notion: the only calls are database reads.
// Display-only data: it feeds the comps surface (server/ai/comps.ts) and nothing that scores.
//
//   npx tsx scripts/import-recorded-sales.ts --notion [--db <path>]
//       Reads the Comps and Coverage databases through server/sources/notion-recorded-sales.ts.
//       Needs NOTION_TOKEN, NOTION_COUNTY_COMPS_DB and NOTION_COUNTY_COVERAGE_DB (database ids; never
//       hardcoded here). A COMPLETE pull or nothing: any failure writes nothing and exits 1; a quota/429
//       failure exits 2 so a scheduler can back off instead of retrying.
//   npx tsx scripts/import-recorded-sales.ts --file <pull.json> [--db <path>]
//       Same parse + import over a saved pull { comps: NotionPage[], coverage: NotionPage[] } (tests, replay).
//
// IDEMPOTENT: upsert by the monitor's transaction key; a second run over the same pull reports every row
// `unchanged`. Rows the monitor retired are soft-retired (active = 0); returning rows are reactivated.
// Opens the warehouse with openWarehouseNoMigrate: a DB behind this code is refused, never migrated.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadEnvFile } from '../server/load-env';
import { openWarehouseNoMigrate } from '../server/warehouse/db';
import { refuseIfSynthetic } from '../server/real-data-status';
import type { WarehouseDb } from '../server/warehouse/db';
import { importRecordedSales, parseCompsPages, parseCoveragePages, RecordedPullRefused } from '../server/warehouse/recorded-sales';
import type { NotionPageLike, RecordedSalesImportResult } from '../server/warehouse/recorded-sales';
import { pullRecordedSales } from '../server/sources/notion-recorded-sales';
import { localDate, readContractVersion, writeFeedStatus } from '../server/warehouse/feed-status';

export interface RawPull { comps: NotionPageLike[]; coverage: NotionPageLike[] }

/** Parse + import one complete pull. Pure over the db handle; used by the CLI and the tests. */
export function importRawPull(db: WarehouseDb, raw: RawPull, known?: string[] | null): RecordedSalesImportResult {
  const comps = parseCompsPages(raw.comps);
  const coverage = parseCoveragePages(raw.coverage);
  const pull = { comps: comps.rows, coverage: coverage.rows, rejected: comps.rejected.length, coverageRejected: coverage.rejected.length, conflictKeys: comps.conflicts };
  const res = known === undefined ? importRecordedSales(db, pull) : importRecordedSales(db, pull, known);
  for (const r of [...comps.rejected, ...coverage.rejected]) console.error(`rejected row ${r.index}: ${r.reason}`);
  return res;
}

export function parseArgs(argv: string[]): { mode: 'notion' | 'file'; file?: string; db: string } {
  let mode: 'notion' | 'file' | null = null;
  let file: string | undefined;
  let db = process.env.WAREHOUSE_DB ?? join(process.cwd(), 'data', 'warehouse', 'finance.sqlite');
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--notion') mode = 'notion';
    else if (a === '--file') { mode = 'file'; file = argv[++i]; }
    else if (a === '--db') db = argv[++i] ?? db;
    else throw new Error(`unknown argument ${String(a)}`);
  }
  if (!mode) throw new Error('give --notion or --file <pull.json>');
  if (mode === 'file' && !file) throw new Error('--file needs a path');
  return { mode, file, db };
}

/** Newest Coverage Run Date in a pull (the county-sales monitor's last run), or null when none parses. */
export function coverageAsOf(raw: RawPull): string | null {
  const dates = parseCoveragePages(raw.coverage).rows.map(r => r.runDate).sort();
  return dates.length ? (dates[dates.length - 1] as string) : null;
}

/** Rows the pull carried: every bucket the importer sorts a row into, reactivated included. */
export function feedRows(res: RecordedSalesImportResult | null): number | null {
  return res ? res.inserted + res.updated + res.unchanged + res.reactivated : null;
}

/** Item 6 status feed: best effort, counts and codes only, never fails the run. as_of = monitor run date when known, else the local run date. */
function reportFeed(ok: boolean, res: RecordedSalesImportResult | null, errors: string[] = [], asOf?: string | null): void {
  const codes = [...errors];
  if (res?.rejected) codes.push(`rejected-rows: ${res.rejected}`);
  if (res?.retirementSkipped) codes.push('retirement-skipped');
  writeFeedStatus({
    feed: 'recorded-sales', repo: 'oxford-command-center', staleAfterDays: 9, ok,
    asOf: asOf ?? localDate(),
    rows: feedRows(res),
    errors: codes, contractVersion: readContractVersion(),
  });
}

async function main(): Promise<number> {
  loadEnvFile(); // like every sibling Notion-reading script: NOTION_TOKEN and the county DB ids live in .env
  const args = parseArgs(process.argv.slice(2));
  let raw: RawPull;
  if (args.mode === 'file') {
    raw = JSON.parse(readFileSync(args.file as string, 'utf8')) as RawPull;
  } else {
    const token = process.env.NOTION_TOKEN;
    const compsDb = process.env.NOTION_COUNTY_COMPS_DB;
    const coverageDb = process.env.NOTION_COUNTY_COVERAGE_DB;
    if (!token || !compsDb || !coverageDb) {
      console.error('--notion needs NOTION_TOKEN, NOTION_COUNTY_COMPS_DB and NOTION_COUNTY_COVERAGE_DB; nothing imported');
      reportFeed(false, null, ['missing-config']);
      return 1;
    }
    const pulled = await pullRecordedSales({ token, compsDb, coverageDb });
    if (!pulled.ok) { console.error(pulled.error); reportFeed(false, null, [pulled.quota ? 'notion-quota' : 'notion-pull-failed']); return pulled.quota ? 2 : 1; }
    raw = pulled;
  }
  refuseIfSynthetic('import-recorded-sales');
  const db = openWarehouseNoMigrate(args.db);
  try {
    const res = importRawPull(db, raw);
    console.log(JSON.stringify(res));
    if (res.retirementSkipped) console.error(`retirement skipped: ${res.retirementSkipped}`);
    reportFeed(true, res, [], coverageAsOf(raw));
    return 0;
  } catch (e) {
    if (e instanceof RecordedPullRefused) { console.error(e.message); reportFeed(false, null, ['pull-refused']); return 1; }
    reportFeed(false, null, ['import-error']);
    throw e;
  } finally {
    db.close();
  }
}

if (process.argv[1] && /import-recorded-sales\.[tj]s$/.test(process.argv[1])) {
  main().then((c) => process.exit(c), (e) => { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); });
}
