// tests/unit/deal-baseline.test.ts
// The at-close underwriting baseline is the "underwritten" half of the closed-deal variance review
// (doctrine v4.33). It must be append-only: a baseline that can be edited after the fact is
// hindsight, which the doctrine forbids. Spec: docs/superpowers/specs/2026-12-17-closed-deal-variance-loop-design.md
import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  currentBaseline,
  freezeBaseline,
  reviseBaseline,
  VARIANCE_LINES,
} from '../../server/warehouse/deal-baseline';
import { runMigrations } from '../../server/warehouse/migrate';

function makeTestDb() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

const base = {
  dealKey: 'DEAL-A',
  propertyId: null,
  line: 'Stabilized NOI' as const,
  underwrittenValue: 100_000,
  unit: '$/yr',
  closeDate: '2025-03-31',
  closeDateSource: 'settlement statement',
  source: 'UNDERWRITE workbook, Pro Forma tab',
  frozenBy: 'test',
};

describe('deal baseline / vocabulary', () => {
  it('carries exactly the 13 workbook line labels', () => {
    expect(VARIANCE_LINES).toEqual([
      'Stabilized NOI',
      'Reassessed property tax (vs State Reassessment Matrix)',
      'Insurance',
      'CapEx: roof',
      'CapEx: paving',
      'CapEx: HVAC',
      'CapEx: doors',
      'CapEx: electrical',
      'Downtime per rollover',
      'Renewal rate',
      'TI/LC per lease',
      'Credit loss',
      'Market rent achieved at rollover (vs growth input)',
    ]);
  });
});

describe('deal baseline / freeze and read', () => {
  let db: ReturnType<typeof makeTestDb>;
  beforeEach(() => {
    db = makeTestDb();
  });

  it('freezes a line at revision 1 and returns it as current', () => {
    const row = freezeBaseline(db, base);
    expect(row.revision).toBe(1);
    expect(currentBaseline(db, 'DEAL-A')).toEqual([row]);
  });

  it('refuses a second freeze of the same deal and line (use reviseBaseline)', () => {
    freezeBaseline(db, base);
    expect(() => freezeBaseline(db, base)).toThrow(/already frozen/i);
  });

  it('keeps a revision as a new row and makes it current', () => {
    freezeBaseline(db, base);
    const rev = reviseBaseline(db, { ...base, underwrittenValue: 110_000, reason: 'transcription fix, IC memo p.4' });
    expect(rev.revision).toBe(2);
    expect(currentBaseline(db, 'DEAL-A').map((r) => r.underwrittenValue)).toEqual([110_000]);
    const all = db.prepare('SELECT revision FROM deal_underwriting_baseline ORDER BY revision').all();
    expect(all).toHaveLength(2);
  });

  it('requires a reason to revise and an existing baseline to revise', () => {
    expect(() => reviseBaseline(db, { ...base, reason: 'x' })).toThrow(/no baseline/i);
    freezeBaseline(db, base);
    expect(() => reviseBaseline(db, { ...base, reason: '  ' })).toThrow(/reason/i);
  });

  it('returns only the latest revision per line, across several lines', () => {
    freezeBaseline(db, base);
    freezeBaseline(db, { ...base, line: 'Insurance', underwrittenValue: 9_000 });
    reviseBaseline(db, { ...base, underwrittenValue: 105_000, reason: 'fix' });
    const cur = currentBaseline(db, 'DEAL-A');
    expect(cur.map((r) => [r.line, r.underwrittenValue, r.revision])).toEqual([
      ['Stabilized NOI', 105_000, 2],
      ['Insurance', 9_000, 1],
    ]);
  });
});

describe('deal baseline / append-only is enforced by the database', () => {
  it('aborts UPDATE and DELETE on a frozen row', () => {
    const db = makeTestDb();
    freezeBaseline(db, base);
    expect(() => db.prepare('UPDATE deal_underwriting_baseline SET underwritten_value = 1').run()).toThrow(/append-only/i);
    expect(() => db.prepare('DELETE FROM deal_underwriting_baseline').run()).toThrow(/append-only/i);
  });

  it('aborts INSERT OR REPLACE and upsert over a frozen revision (REPLACE skips the DELETE trigger)', () => {
    const db = makeTestDb();
    freezeBaseline(db, base);
    const before = db.prepare('SELECT id, underwritten_value AS v, source FROM deal_underwriting_baseline').all();
    const cols =
      "(deal_key, property_id, line, revision, underwritten_value, unit, close_date, close_date_source, source, frozen_by)";
    const vals = `('${base.dealKey}', NULL, '${base.line}', 1, 1, '$/yr', '${base.closeDate}', 'x', 'hindsight', 'x')`;
    expect(() => db.exec(`INSERT OR REPLACE INTO deal_underwriting_baseline ${cols} VALUES ${vals}`)).toThrow(/append-only/i);
    expect(() =>
      db.exec(`INSERT INTO deal_underwriting_baseline ${cols} VALUES ${vals} ON CONFLICT DO UPDATE SET underwritten_value = 1`),
    ).toThrow(/append-only/i);
    expect(db.prepare('SELECT id, underwritten_value AS v, source FROM deal_underwriting_baseline').all()).toEqual(before);
  });
});

describe('deal baseline / provenance cannot be forged with raw SQL', () => {
  const ins = (rev: number, reason: string | null, frozenAt?: string) =>
    `INSERT INTO deal_underwriting_baseline (deal_key, property_id, line, revision, underwritten_value, unit, close_date,
       close_date_source, source, revision_reason, frozen_by${frozenAt ? ', frozen_at' : ''})
     VALUES ('${base.dealKey}', NULL, '${base.line}', ${rev}, 1, '$/yr', '${base.closeDate}', 'x', 'x', ${reason === null ? 'NULL' : `'${reason}'`}, 'x'${frozenAt ? `, '${frozenAt}'` : ''})`;

  it('refuses a revision with no reason, a gap in numbering, and a back-dated frozen_at', () => {
    const db = makeTestDb();
    freezeBaseline(db, base);
    expect(() => db.exec(ins(2, null))).toThrow();
    expect(() => db.exec(ins(2, '   '))).toThrow();
    expect(() => db.exec(ins(99, 'gap'))).toThrow(/append-only|no gaps/i);
    expect(() => db.exec(ins(2, 'late', '2024-03-30 00:00:00'))).toThrow(/back-dated/i);
    expect(() => db.exec(ins(2, '\t\n '))).toThrow(); // tab/newline-only reason
    expect(() => db.exec(ins(2, 'late', 'Jan 1 2020'))).toThrow();
    expect(() => db.exec(ins(2, 'a real reason'))).not.toThrow();
  });

  it('refuses a non-finite underwritten_value in raw SQL (an overflowing literal reads as Infinity)', () => {
    const db = makeTestDb();
    freezeBaseline(db, base);
    const inf = `INSERT INTO deal_underwriting_baseline (deal_key, property_id, line, revision, underwritten_value, unit, close_date,
       close_date_source, source, frozen_by)
     VALUES ('D-INF', NULL, '${base.line}', 1, 9e999, '$/yr', '${base.closeDate}', 'x', 'x', 'x')`;
    expect(() => db.exec(inf)).toThrow(/check/i);
  });

  it('cannot be wedged by a row with an explicit id of -1 (an auto id reads as -1 inside the trigger)', () => {
    const db = makeTestDb();
    freezeBaseline(db, base);
    const fresh = ins(1, null).replace('(deal_key,', '(id, deal_key,').replace(`VALUES ('${base.dealKey}'`, "VALUES (-1, 'D-WEDGE'");
    expect(fresh).toContain("VALUES (-1, 'D-WEDGE'");
    expect(() => db.exec(fresh)).toThrow(/check/i);
    expect(() => freezeBaseline(db, { ...base, dealKey: 'D-2' })).not.toThrow();
  });
});

describe('deal baseline / input validation', () => {
  const db = makeTestDb();
  it('rejects a line outside the vocabulary', () => {
    expect(() => freezeBaseline(db, { ...base, line: 'Made up line' as never })).toThrow();
  });
  it('rejects a non-finite value', () => {
    expect(() => freezeBaseline(db, { ...base, underwrittenValue: Number.NaN })).toThrow();
    expect(() => freezeBaseline(db, { ...base, underwrittenValue: Number.POSITIVE_INFINITY })).toThrow();
  });
  it('rejects an impossible calendar date', () => {
    expect(() => freezeBaseline(db, { ...base, closeDate: '2025-02-30' })).toThrow(/close date/i);
    expect(() => freezeBaseline(db, { ...base, closeDate: '03/31/2025' })).toThrow();
  });
  it('rejects a blank source or close-date source (every figure must be traceable)', () => {
    expect(() => freezeBaseline(db, { ...base, source: ' ' })).toThrow();
    expect(() => freezeBaseline(db, { ...base, closeDateSource: '' })).toThrow();
  });
});
