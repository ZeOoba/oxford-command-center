// tests/unit/variance-extract.test.ts
// CSV output, CLI parsing, deal sourcing, and the read-only guarantee for the closed-deal variance
// extractor. Spec: docs/superpowers/specs/2026-12-17-closed-deal-variance-loop-design.md.
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { freezeBaseline, reviseBaseline } from '../../server/warehouse/deal-baseline';
import { runMigrations } from '../../server/warehouse/migrate';
import { dealsFromBaseline } from '../../server/warehouse/variance-actuals';
import type { VarianceRow } from '../../server/warehouse/variance-actuals';
import { CSV_HEADER, varianceRowsToCsv } from '../../server/warehouse/variance-csv';
import { main, outPathProblem, parseArgs, parseDealsJson, runExtract } from '../../scripts/variance-extract';

const sampleRow = (over: Partial<VarianceRow> = {}): VarianceRow => ({
  dealKey: 'D-1', property: 'Prop One', closeDate: '2024-03-31', monthsSinceClose: 32,
  reviewMarkMonths: 24, reviewMark: '2026-03-31', line: 'Stabilized NOI', unit: '$/yr',
  underwritten: 95_000, underwrittenSource: 'UNDERWRITE workbook, Pro Forma tab',
  actual: 80_000, actualSource: 'warehouse ledger FY2025', note: '', ...over,
});

describe('variance extract / csv', () => {
  it('header matches the workbook Variance_Review columns A-K, then the extractor note', () => {
    expect(CSV_HEADER).toEqual([
      'Deal ID', 'Property', 'Close date', 'Months since close at as-of', 'Review mark (latest crossed)',
      'Line', 'Unit', 'Underwritten', 'Underwritten source', 'Actual', 'Actual source',
      'Extractor note (not a workbook column)',
    ]);
  });

  it('writes one line per row plus the header, numbers unquoted', () => {
    const lines = varianceRowsToCsv([sampleRow()]).trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe(
      'D-1,Prop One,2024-03-31,32,"24-month mark, 2026-03-31",Stabilized NOI,$/yr,95000,"UNDERWRITE workbook, Pro Forma tab",80000,warehouse ledger FY2025,',
    );
  });

  it('quotes cells containing commas, quotes and newlines', () => {
    const csv = varianceRowsToCsv([sampleRow({ actualSource: 'a, "b"\nc' })]);
    expect(csv).toContain('"a, ""b""\nc"');
  });

  it('neutralises a text cell that would run as a spreadsheet formula', () => {
    const csv = varianceRowsToCsv([sampleRow({ underwrittenSource: '=HYPERLINK("http://x")', actualSource: '@SUM(A1)' })]);
    expect(csv).toContain(`"'=HYPERLINK(""http://x"")"`);
    expect(csv).toContain("'@SUM(A1)");
  });

  it('keeps a negative number numeric and DATA-GAP as plain text', () => {
    const csv = varianceRowsToCsv([sampleRow({ actual: -1_250.5, underwritten: 'DATA-GAP' })]);
    expect(csv).toContain(',DATA-GAP,');
    expect(csv).toContain(',-1250.5,');
  });
});

describe('variance extract / args', () => {
  it('parses flags', () => {
    expect(parseArgs(['--as-of', '2026-12-17', '--db', 'x.sqlite', '--deals', 'd.json', '--out', 'o.csv', '--force'])).toEqual({
      asOf: '2026-12-17', db: 'x.sqlite', deals: 'd.json', out: 'o.csv', force: true,
    });
  });
  it('rejects a flag with no value, an unknown flag, and a bad as-of date', () => {
    expect(() => parseArgs(['--db'])).toThrow(/missing value/i);
    expect(() => parseArgs(['--bogus'])).toThrow(/unknown/i);
    expect(() => parseArgs(['--as-of', '2026-02-30'])).toThrow(/as-of/i);
  });
});

describe('variance extract / deals file', () => {
  const ok = { dealKey: 'D-1', label: 'Prop One', propertyId: 'P1', closeDate: '2024-03-31', closeDateSource: 'settlement' };
  it('accepts a valid list', () => {
    expect(parseDealsJson(JSON.stringify([ok]))).toEqual([ok]);
  });
  it('rejects an impossible close date, a missing source, and duplicate deal keys', () => {
    expect(() => parseDealsJson(JSON.stringify([{ ...ok, closeDate: '2024-02-30' }]))).toThrow();
    expect(() => parseDealsJson(JSON.stringify([{ ...ok, closeDateSource: '' }]))).toThrow();
    expect(() => parseDealsJson(JSON.stringify([ok, ok]))).toThrow(/duplicate/i);
  });
});

function makeDb() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  db.prepare("INSERT INTO property_master (id, name) VALUES ('P1', 'Prop One'), ('P2', 'Prop Two')").run();
  return db;
}
const frozen = (over: Record<string, unknown> = {}) => ({
  dealKey: 'D-1', propertyId: 'P1', line: 'Stabilized NOI' as const, underwrittenValue: 1, unit: '$/yr',
  closeDate: '2024-03-31', closeDateSource: 'settlement', source: 'workbook', frozenBy: 'test', ...over,
});

describe('variance extract / deals from the baseline table', () => {
  it('derives one deal per baseline deal_key, labelled by the property name', () => {
    const db = makeDb();
    freezeBaseline(db, frozen());
    freezeBaseline(db, frozen({ line: 'Insurance' }));
    expect(dealsFromBaseline(db)).toEqual({
      deals: [{ dealKey: 'D-1', label: 'Prop One', propertyId: 'P1', closeDate: '2024-03-31', closeDateSource: 'settlement' }],
      skipped: [],
    });
  });
  it('skips, and says why, a deal whose lines disagree on close date or span properties or have no property', () => {
    const db = makeDb();
    freezeBaseline(db, frozen({ dealKey: 'CONF' }));
    freezeBaseline(db, frozen({ dealKey: 'CONF', line: 'Insurance', closeDate: '2024-04-15' }));
    freezeBaseline(db, frozen({ dealKey: 'MULTI' }));
    freezeBaseline(db, frozen({ dealKey: 'MULTI', line: 'Insurance', propertyId: 'P2' }));
    freezeBaseline(db, frozen({ dealKey: 'NOPROP', propertyId: null }));
    const { deals, skipped } = dealsFromBaseline(db);
    expect(deals).toEqual([]);
    expect(skipped.map((s) => s.dealKey).sort()).toEqual(['CONF', 'MULTI', 'NOPROP']);
    expect(skipped.find((s) => s.dealKey === 'CONF')?.reason).toMatch(/close date/i);
    expect(skipped.find((s) => s.dealKey === 'MULTI')?.reason).toMatch(/more than one property/i);
    expect(skipped.find((s) => s.dealKey === 'NOPROP')?.reason).toMatch(/no property/i);
  });
  it('builds the deal from revision 1, so a later revision cannot move the close date or drop the deal', () => {
    const db = makeDb();
    freezeBaseline(db, frozen());
    freezeBaseline(db, frozen({ line: 'Insurance' }));
    reviseBaseline(db, { ...frozen({ line: 'Insurance', closeDate: '2024-04-15' }), reason: 'corrected' });
    const { deals, skipped } = dealsFromBaseline(db);
    expect(skipped).toEqual([]);
    expect(deals[0]?.closeDate).toBe('2024-03-31');
  });
  it('returns nothing, without erroring, when migration 040 is not applied', () => {
    const db = makeDb();
    db.exec('DROP TABLE deal_underwriting_baseline');
    expect(dealsFromBaseline(db)).toEqual({ deals: [], skipped: [] });
  });
});

function seededFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'variance-extract-'));
  const path = join(dir, 'w.sqlite');
  const db = new Database(path);
  runMigrations(db);
  db.prepare("INSERT INTO property_master (id, name, rentable_sf) VALUES ('P1', 'Prop One', 50000)").run();
  db.prepare(
    `INSERT INTO import_batches (file_name, file_hash, raw_path, imported_at, property_id, period_end, period_start, period_grain, basis, source_system, version, status)
     VALUES ('f.xlsx', 'h', 'x', '2026-01-01', 'P1', '2025-12-31', '2025-01-01', 'year', 'accrual', 'test', 1, 'active')`,
  ).run();
  db.prepare(
    `INSERT INTO ledger_entries (import_id, property_id, period, raw_account, amount, normalized_category, classification)
     VALUES (1, 'P1', '2025', 'Base rent', 120000, 'Rent', 'revenue'), (1, 'P1', '2025', 'Repairs', 40000, 'Repairs', 'opex')`,
  ).run();
  freezeBaseline(db, frozen());
  db.close();
  return path;
}
const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');

describe('variance extract / run against a warehouse file', () => {
  it('produces rows from the baseline-derived deals and leaves the database file byte-identical', () => {
    const path = seededFile();
    const before = sha(path);
    const res = runExtract({ dbPath: path, asOf: '2026-12-17' });
    expect(res.rows).toHaveLength(13);
    expect(res.rows.find((r) => r.line === 'Stabilized NOI')?.actual).toBe(80_000);
    expect(res.csv.startsWith(CSV_HEADER[0]!)).toBe(true);
    expect(sha(path)).toBe(before);
  });

  it('opens the warehouse read-only (a write through the handle is impossible)', () => {
    const src = readFileSync(join(__dirname, '../../scripts/variance-extract.ts'), 'utf8');
    expect(src).toMatch(/openWarehouseReadOnly/);
    expect(src).not.toMatch(/openWarehouse\(|openWarehouseNoMigrate/);
  });

  it('fails clearly when the warehouse file does not exist, and does not create it', () => {
    const missing = join(mkdtempSync(join(tmpdir(), 'variance-extract-')), 'nope.sqlite');
    expect(() => runExtract({ dbPath: missing, asOf: '2026-12-17' })).toThrow(/cannot open warehouse/i);
    expect(existsSync(missing)).toBe(false);
  });

  it('does not overwrite an existing output file without --force', () => {
    const path = seededFile();
    const out = join(mkdtempSync(join(tmpdir(), 'variance-out-')), 'o.csv');
    writeFileSync(out, 'precious');
    expect(main(['--db', path, '--as-of', '2026-12-17', '--out', out])).toBe(1);
    expect(readFileSync(out, 'utf8')).toBe('precious');
    expect(main(['--db', path, '--as-of', '2026-12-17', '--out', out, '--force'])).toBe(0);
    expect(readFileSync(out, 'utf8').startsWith('Deal ID')).toBe(true);
  });
});

describe('variance extract / --out can never overwrite the warehouse or the deals file', () => {
  it('refuses the db file, its sidecars and the deals file, by name and by identity', () => {
    const dir = mkdtempSync(join(tmpdir(), 'variance-guard-'));
    const db = join(dir, 'w.sqlite');
    writeFileSync(db, 'SQLite format 3\u0000 precious');
    const deals = join(dir, 'deals.json');
    writeFileSync(deals, '[]');
    for (const out of [db, db.toUpperCase(), `${db}-wal`, `${db}-shm`, `${db}-journal`]) {
      expect(outPathProblem(out, [db, `${db}-wal`, `${db}-shm`, `${db}-journal`], deals), out).toMatch(/refusing/);
    }
    expect(outPathProblem(deals, [db], deals)).toMatch(/deals file/);
    expect(outPathProblem('x/out.csv.', [db], deals)).toMatch(/trailing dot/);
    // any database file is refused by extension, even when --db points elsewhere
    for (const f of ['x/finance.sqlite', 'x/a.db', 'x/finance.sqlite-wal', 'x/finance.sqlite3']) expect(outPathProblem(f, [db], deals), f).toMatch(/refusing/);
    // a hard link to the db is the same file under another name
    const link = join(dir, 'link.csv');
    linkSync(db, link);
    expect(outPathProblem(link, [db], deals)).toMatch(/warehouse file/);
    expect(outPathProblem(join(dir, 'ok.csv'), [db], deals)).toBeNull();
  });

  it('refuses alias path forms outright', () => {
    for (const out of ['C:\\x\\w.sqlite::$DATA', '\\\\?\\C:\\x\\w.sqlite', '//?/C:/x/w.sqlite']) {
      expect(outPathProblem(out, [], undefined), out).toMatch(/alias path/);
    }
  });

  it('main() leaves a database named as --out untouched', () => {
    const path = seededFile();
    const before = sha(path);
    expect(main(['--db', path, '--as-of', '2026-12-17', '--out', path, '--force'])).toBe(1);
    expect(sha(path)).toBe(before);
  });
});
