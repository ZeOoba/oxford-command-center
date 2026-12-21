// scripts/variance-extract.ts
//
// Closed-deal variance extractor (doctrine v4.33; spec
// docs/superpowers/specs/2026-12-17-closed-deal-variance-loop-design.md).
//
// Reads the warehouse and emits one CSV row per line per due deal, in the back-test workbook's
// Variance_Review column order: the frozen at-close baseline as UNDERWRITTEN, the warehouse as ACTUAL,
// both source-tagged, DATA-GAP where a figure is not in hand. It never writes warehouse DATA (read-only
// handle: no migrations, no DDL; on a WAL database SQLite may still create the -wal/-shm sidecar
// files, which hold no data), refuses an --out that is the warehouse file or its sidecars, never writes the workbook, and never computes a delta,
// routing verdict, weight or default change: those stay workbook formulas and Gabriel's ratification.
//
// Invoke: npx tsx scripts/variance-extract.ts [--as-of YYYY-MM-DD] [--db <path>] [--deals <json>]
//                                             [--out <csv>] [--force]
//   --deals  JSON array of {dealKey,label,propertyId,closeDate,closeDateSource}; without it, deals are
//            derived from the frozen baseline table.
//   --out    write the CSV here (refuses to overwrite without --force); without it the CSV goes to stdout.
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { isRealIsoDate } from '../src/contracts/deal-baseline';
import { openWarehouseReadOnly } from '../server/warehouse/db';
import type { WarehouseDb } from '../server/warehouse/db';
import { buildVarianceRows, dealsFromBaseline, DATA_GAP } from '../server/warehouse/variance-actuals';
import type { DealSpec, VarianceRow } from '../server/warehouse/variance-actuals';
import { varianceRowsToCsv } from '../server/warehouse/variance-csv';

const nonBlank = z.string().refine((s) => s.trim().length > 0, { message: 'must not be blank' });
const DealSpecSchema = z.object({
  dealKey: nonBlank,
  label: nonBlank,
  propertyId: nonBlank,
  closeDate: z.string().refine(isRealIsoDate, { message: 'closeDate must be a real YYYY-MM-DD date' }),
  closeDateSource: nonBlank,
});

export function parseDealsJson(text: string): DealSpec[] {
  const deals = z.array(DealSpecSchema).parse(JSON.parse(text));
  const seen = new Set<string>();
  for (const d of deals) {
    if (seen.has(d.dealKey)) throw new Error(`duplicate dealKey in deals file: ${d.dealKey}`);
    seen.add(d.dealKey);
  }
  return deals;
}

export interface Args {
  asOf: string;
  db?: string;
  deals?: string;
  out?: string;
  force: boolean;
}

function todayLocal(): string {
  return new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD in local time
}

export function parseArgs(argv: string[]): Args {
  const out: Args = { asOf: todayLocal(), force: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--force') {
      out.force = true;
    } else if (arg === '--as-of' || arg === '--db' || arg === '--deals' || arg === '--out') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) throw new Error(`missing value for ${arg}`);
      if (arg === '--as-of') {
        if (!isRealIsoDate(next)) throw new Error(`--as-of must be a real YYYY-MM-DD date, got "${next}"`);
        out.asOf = next;
      } else if (arg === '--db') out.db = next;
      else if (arg === '--deals') out.deals = next;
      else out.out = next;
      i += 1;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return out;
}

export interface ExtractOptions {
  dbPath: string;
  asOf: string;
  dealsFile?: string;
}

export interface ExtractResult {
  rows: VarianceRow[];
  notDue: Array<{ dealKey: string; nextMark: { months: number; date: string } | null }>;
  skipped: Array<{ dealKey: string; reason: string }>;
  csv: string;
  summary: string;
}

function summarize(asOf: string, res: Omit<ExtractResult, 'csv' | 'summary'>, dealCount: number): string {
  const due = new Set(res.rows.map((r) => r.dealKey)).size;
  const lines = [`Variance extract as of ${asOf}: ${dealCount} deal(s) considered, ${due} due, ${res.rows.length} row(s).`];
  for (const n of res.notDue) {
    lines.push(`  not yet due: ${n.dealKey}${n.nextMark ? ` (${n.nextMark.months}-month mark ${n.nextMark.date})` : ''}`);
  }
  for (const s of res.skipped) lines.push(`  skipped: ${s.dealKey} — ${s.reason}`);
  const actualGaps = res.rows.filter((r) => r.actual === DATA_GAP).length;
  const underGaps = res.rows.filter((r) => r.underwritten === DATA_GAP).length;
  lines.push(`  ${DATA_GAP}: ${actualGaps} of ${res.rows.length} actuals, ${underGaps} of ${res.rows.length} underwritten figures.`);
  if (dealCount === 0) lines.push('  no deals found: freeze at-close baselines, or pass --deals <json>.');
  return lines.join('\n');
}

export function runExtract(opts: ExtractOptions): ExtractResult {
  let db: WarehouseDb;
  try {
    db = openWarehouseReadOnly(opts.dbPath);
  } catch (e) {
    throw new Error(`cannot open warehouse at ${opts.dbPath}: ${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    let deals: DealSpec[];
    let skipped: Array<{ dealKey: string; reason: string }> = [];
    if (opts.dealsFile) {
      deals = parseDealsJson(readFileSync(opts.dealsFile, 'utf8'));
    } else {
      const derived = dealsFromBaseline(db);
      deals = derived.deals;
      skipped = derived.skipped;
    }
    const { rows, notDue } = buildVarianceRows(db, deals, opts.asOf);
    const partial = { rows, notDue, skipped };
    return { ...partial, csv: varianceRowsToCsv(rows), summary: summarize(opts.asOf, partial, deals.length) };
  } finally {
    db.close();
  }
}

function defaultDbPath(): string {
  return process.env.WAREHOUSE_DB ?? join(process.cwd(), 'data', 'warehouse', 'finance.sqlite');
}

/** Path with the parent directory resolved through junctions/symlinks, lower-cased: works for a file that does not exist yet. */
function canonical(p: string): string {
  const abs = resolve(p);
  let dir = dirname(abs);
  try {
    dir = realpathSync.native(dir);
  } catch {
    /* parent missing: fall back to the lexical path */
  }
  return `${dir}${sep}${basename(abs)}`.toLowerCase();
}

/** True when two paths are the same file on disk (hard link, 8.3 short name, case, \\?\\ prefix included). */
function sameFile(a: string, b: string): boolean {
  try {
    const x = statSync(a, { bigint: true });
    const y = statSync(b, { bigint: true });
    return x.ino !== 0n && x.ino === y.ino && x.dev === y.dev;
  } catch {
    return false;
  }
}

/**
 * Why --out must not be written, or null. Refuses the warehouse file and its sidecars and the deals
 * file by name AND by file identity, and refuses Windows alias forms (an NTFS stream, the extended
 * \\?\ prefix) outright, because a string compare of paths cannot see through them.
 */
export function outPathProblem(out: string, protectedFiles: string[], dealsFile?: string): string | null {
  if (/[. ]$/.test(out)) {
    return `refusing --out ${out}: a trailing dot or space is a Windows alias of another file name`;
  }
  if (out.includes('::') || out.startsWith('\\\\?\\') || out.startsWith('//?/')) {
    return `refusing --out ${out}: alias path forms are not accepted`;
  }
  if (['.xlsx', '.xlsm', '.xls', '.xlsb', '.sqlite', '.sqlite3', '.db', '.db-wal', '.db-shm', '.db-journal'].includes(extname(out).toLowerCase()) || /\.(sqlite3?|db)-(wal|shm|journal)$/i.test(out)) {
    return `refusing --out ${out}: the extractor writes CSV and never a spreadsheet, the back-test workbook or a database file`;
  }
  const outCanon = canonical(out);
  for (const p of protectedFiles) {
    if (canonical(p) === outCanon || sameFile(out, p)) return `refusing to write the CSV over the warehouse file ${out}`;
  }
  if (dealsFile && (canonical(dealsFile) === outCanon || sameFile(out, dealsFile))) {
    return `refusing to write the CSV over the deals file ${out}`;
  }
  return null;
}

export function main(argv: string[]): number {
  try {
    const args = parseArgs(argv);
    const dbPath = args.db ?? defaultDbPath();
    if (args.out) {
      const live = defaultDbPath();
      const guard = outPathProblem(args.out, [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`, live, `${live}-wal`, `${live}-shm`, `${live}-journal`], args.deals);
      if (guard) {
        console.error(guard);
        return 1;
      }
      if (existsSync(args.out) && !args.force) {
        console.error(`refusing to overwrite ${args.out} (pass --force)`);
        return 1;
      }
    }
    const res = runExtract({ dbPath, asOf: args.asOf, dealsFile: args.deals });
    if (args.out) {
      writeFileSync(args.out, res.csv, 'utf8');
      console.log(res.summary);
      console.log(`  wrote ${args.out}`);
    } else {
      console.error(res.summary); // keep stdout a clean CSV
      process.stdout.write(res.csv);
    }
    return 0;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
}

// Run the CLI only when invoked directly (importing for tests must NOT open a db or write anything).
if (process.argv[1]?.replace(/\\/g, '/').endsWith('scripts/variance-extract.ts')) {
  process.exit(main(process.argv.slice(2)));
}
