// tests/unit/variance-actuals.test.ts
// Warehouse-backed actuals for the closed-deal variance review. Spec:
// docs/superpowers/specs/2026-12-17-closed-deal-variance-loop-design.md.
// Doctrine v4.33: every actual is source-tagged; a missing actual is DATA-GAP, never estimated.
import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import { freezeBaseline, reviseBaseline } from '../../server/warehouse/deal-baseline';
import { runMigrations } from '../../server/warehouse/migrate';
import { buildVarianceRows } from '../../server/warehouse/variance-actuals';
import type { DealSpec } from '../../server/warehouse/variance-actuals';

function makeTestDb() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}
type Db = ReturnType<typeof makeTestDb>;

let importSeq = 0;
function addBatch(db: Db, propertyId: string, grain: 'year' | 'ytd', periodEnd: string, periodStart: string | null = `${periodEnd.slice(0, 4)}-01-01`): number {
  importSeq += 1;
  const r = db
    .prepare(
      `INSERT INTO import_batches (file_name, file_hash, raw_path, imported_at, property_id, period_end, period_start,
         period_grain, basis, source_system, version, status)
       VALUES (?, ?, 'x', '2026-01-01', ?, ?, ?, ?, 'accrual', 'test', 1, 'active')`,
    )
    .run(`f${importSeq}.xlsx`, `hash${importSeq}`, propertyId, periodEnd, periodStart, grain);
  return Number(r.lastInsertRowid);
}
function addLedger(
  db: Db, importId: number, propertyId: string, period: string,
  rows: Array<[raw: string, amount: number, category: string, cls: string]>,
) {
  const ins = db.prepare(
    `INSERT INTO ledger_entries (import_id, property_id, period, raw_account, amount, normalized_category, classification)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const [raw, amount, category, cls] of rows) ins.run(importId, propertyId, period, raw, amount, category, cls);
}

const deal: DealSpec = {
  dealKey: 'D-1', label: 'Prop One', propertyId: '1100-rarig-ave-columbus-oh',
  closeDate: '2024-03-31', closeDateSource: 'settlement statement (test)',
};
const AS_OF = '2026-12-17';

function seedBase(db: Db) {
  db.prepare("INSERT INTO property_master (id, name, rentable_sf) VALUES ('1100-rarig-ave-columbus-oh', 'Prop One', 50000)").run();
  const imp = addBatch(db, '1100-rarig-ave-columbus-oh', 'year', '2025-12-31');
  addLedger(db, imp, '1100-rarig-ave-columbus-oh', '2025', [
    ['Base rent', 120_000, 'Rent', 'revenue'],
    ['Repairs', 40_000, 'Repairs', 'opex'],
    ['Roof replacement - building A', 25_000, 'Capital', 'capex'],
    ['Misc improvements', 5_000, 'Capital', 'capex'],
  ]);
}

const row = (rows: ReturnType<typeof buildVarianceRows>['rows'], line: string) => {
  const r = rows.find((x) => x.line === line);
  if (!r) throw new Error(`no row for ${line}`);
  return r;
};

describe('variance actuals / assembly and review marks', () => {
  let db: Db;
  beforeEach(() => {
    db = makeTestDb();
    seedBase(db);
  });

  it('emits all 13 lines per due deal with months-since-close and the latest crossed mark', () => {
    const { rows, notDue } = buildVarianceRows(db, [deal], AS_OF);
    expect(notDue).toEqual([]);
    expect(rows).toHaveLength(13);
    const r = rows[0]!;
    expect(r.dealKey).toBe('D-1');
    expect(r.monthsSinceClose).toBe(32);
    expect(r.reviewMarkMonths).toBe(24);
    expect(r.reviewMark).toBe('2026-03-31');
  });

  it('lists a deal that has not crossed 12 months as not due, with its next mark, and emits no rows for it', () => {
    const young: DealSpec = { ...deal, dealKey: 'D-2', closeDate: '2026-01-27' };
    const { rows, notDue } = buildVarianceRows(db, [young], AS_OF);
    expect(rows).toEqual([]);
    expect(notDue).toEqual([{ dealKey: 'D-2', nextMark: { months: 12, date: '2027-01-27' } }]);
  });
});

describe('variance actuals / stabilized NOI', () => {
  it('uses the warehouse NOI for the selected full year and tags the offset and basis', () => {
    const db = makeTestDb();
    seedBase(db);
    const r = row(buildVarianceRows(db, [deal], AS_OF).rows, 'Stabilized NOI');
    expect(r.actual).toBe(80_000);
    expect(r.actualSource).toMatch(/FY2025 \(offset -3 mo from mark\)/);
    expect(r.actualSource).toMatch(/100% basis/);
    expect(r.actualSource).toMatch(/accrual/);
  });

  it('is DATA-GAP, with the reason, when no full post-close year exists', () => {
    const db = makeTestDb();
    db.prepare("INSERT INTO property_master (id, name, rentable_sf) VALUES ('1100-rarig-ave-columbus-oh', 'Prop One', 50000)").run();
    const imp = addBatch(db, '1100-rarig-ave-columbus-oh', 'ytd', '2026-09-30');
    addLedger(db, imp, '1100-rarig-ave-columbus-oh', '2026', [['Base rent', 90_000, 'Rent', 'revenue']]);
    const { rows } = buildVarianceRows(db, [deal], AS_OF);
    for (const r of rows) {
      expect(r.actual).toBe('DATA-GAP');
      expect(r.actualSource).toMatch(/^DATA-GAP: no full post-close year/);
    }
  });

  it('never estimates from a YTD period even when a full year also exists', () => {
    const db = makeTestDb();
    seedBase(db);
    const ytd = addBatch(db, '1100-rarig-ave-columbus-oh', 'ytd', '2026-09-30');
    addLedger(db, ytd, '1100-rarig-ave-columbus-oh', '2026', [['Base rent', 999_999, 'Rent', 'revenue']]);
    expect(row(buildVarianceRows(db, [deal], AS_OF).rows, 'Stabilized NOI').actual).toBe(80_000);
  });
});

describe('variance actuals / property tax', () => {
  it('reads the billed tax for the tax year equal to the selected year, tagged as a proxy', () => {
    const db = makeTestDb();
    seedBase(db);
    db.prepare(
      `INSERT INTO property_tax_assessments (property_id, tax_year, annual_tax_billed, source)
       VALUES ('1100-rarig-ave-columbus-oh', 2025, 18_500, 'county-portal')`,
    ).run();
    const r = row(buildVarianceRows(db, [deal], AS_OF).rows, 'Reassessed property tax (vs State Reassessment Matrix)');
    expect(r.actual).toBe(18_500);
    expect(r.actualSource).toMatch(/property_tax_assessments tax_year 2025/);
    expect(r.actualSource).toMatch(/payable-year convention unverified/);
  });

  it('is DATA-GAP when no bill is recorded for that year', () => {
    const db = makeTestDb();
    seedBase(db);
    const r = row(buildVarianceRows(db, [deal], AS_OF).rows, 'Reassessed property tax (vs State Reassessment Matrix)');
    expect(r.actual).toBe('DATA-GAP');
    expect(r.actualSource).toMatch(/no tax bill recorded for tax_year 2025/);
  });

  it('is DATA-GAP when the row exists but the billed amount is null', () => {
    const db = makeTestDb();
    seedBase(db);
    db.prepare("INSERT INTO property_tax_assessments (property_id, tax_year, source) VALUES ('1100-rarig-ave-columbus-oh', 2025, 'county-portal')").run();
    expect(row(buildVarianceRows(db, [deal], AS_OF).rows, 'Reassessed property tax (vs State Reassessment Matrix)').actual).toBe('DATA-GAP');
  });
});

describe('variance actuals / insurance', () => {
  it('is always DATA-GAP, with the row count and no per-building premium read', () => {
    const db = makeTestDb();
    seedBase(db);
    for (const key of ['ins-1100rarig-prop', 'ins-1100rarig-gl']) {
      db.prepare(
        `INSERT INTO property_insurance_policies (property_id, insurer, policy_number, effective_date, expiration_date,
           premium_annual, policy_type, source, source_date, ingested_by)
         VALUES (?, 'Carrier', NULL, '2025-01-01', '2026-01-01', 9000, 'property', 'test', '2026-01-01', 'test')`,
      ).run(key);
    }
    const r = row(buildVarianceRows(db, [deal], AS_OF).rows, 'Insurance');
    expect(r.actual).toBe('DATA-GAP');
    expect(r.actualSource).toMatch(/no per-building allocation/);
    expect(r.actualSource).toMatch(/2 register rows touch 2025/);
  });
});

describe('variance actuals / capex by system', () => {
  it('is DATA-GAP for every system, whatever the account names, and reports total capex only', () => {
    const db = makeTestDb();
    seedBase(db);
    const imp = db.prepare('SELECT id FROM import_batches').get() as { id: number };
    addLedger(db, imp.id, '1100-rarig-ave-columbus-oh', '2025', [
      ['Roof replacement', 40_000, 'Capital', 'capex'],
      ['RTU replacement', 8_000, 'Capital', 'capex'],
      ['Parking lot resurfacing', 11_000, 'Capital', 'capex'],
      ['Fire sprinkler - roof', -5_000, 'Capital', 'capex'],
    ]);
    const { rows } = buildVarianceRows(db, [deal], AS_OF);
    for (const line of ['CapEx: roof', 'CapEx: paving', 'CapEx: HVAC', 'CapEx: doors', 'CapEx: electrical']) {
      expect(row(rows, line).actual).toBe('DATA-GAP');
      expect(row(rows, line).actualSource).toMatch(/no system tag/);
      expect(row(rows, line).actualSource).toMatch(/total FY2025 capex/);
    }
  });

  it('is DATA-GAP for every system when the ledger has no capex rows for the year', () => {
    const db = makeTestDb();
    db.prepare("INSERT INTO property_master (id, name, rentable_sf) VALUES ('1100-rarig-ave-columbus-oh', 'Prop One', 50000)").run();
    const imp = addBatch(db, '1100-rarig-ave-columbus-oh', 'year', '2025-12-31');
    addLedger(db, imp, '1100-rarig-ave-columbus-oh', '2025', [['Base rent', 100, 'Rent', 'revenue']]);
    const { rows } = buildVarianceRows(db, [deal], AS_OF);
    for (const line of ['CapEx: roof', 'CapEx: paving', 'CapEx: HVAC', 'CapEx: doors', 'CapEx: electrical']) {
      expect(row(rows, line).actual).toBe('DATA-GAP');
      expect(row(rows, line).actualSource).toMatch(/no capex rows in the ledger/);
    }
  });

});

describe('variance actuals / lease-driven lines (Tier 2)', () => {
  it('stays DATA-GAP with the reason until lease_events semantics are verified for the line', () => {
    const db = makeTestDb();
    seedBase(db);
    const { rows } = buildVarianceRows(db, [deal], AS_OF);
    for (const line of ['Downtime per rollover', 'Renewal rate', 'TI/LC per lease', 'Credit loss', 'Market rent achieved at rollover (vs growth input)']) {
      expect(row(rows, line).actual).toBe('DATA-GAP');
      expect(row(rows, line).actualSource).toMatch(/lease_events semantics not yet verified/);
    }
  });
});

describe('variance actuals / underwritten side from the frozen baseline', () => {
  const frozen = {
    dealKey: 'D-1', propertyId: '1100-rarig-ave-columbus-oh', line: 'Stabilized NOI' as const, underwrittenValue: 95_000, unit: '$/yr',
    closeDate: '2024-03-31', closeDateSource: 'settlement statement (test)',
    source: 'UNDERWRITE workbook, Pro Forma tab', frozenBy: 'test',
  };

  it('fills Underwritten and its source from the at-close (revision 1) baseline', () => {
    const db = makeTestDb();
    seedBase(db);
    freezeBaseline(db, frozen);
    const r = row(buildVarianceRows(db, [deal], AS_OF).rows, 'Stabilized NOI');
    expect(r.underwritten).toBe(95_000);
    expect(r.underwrittenSource).toMatch(/^UNDERWRITE workbook, Pro Forma tab/);
    expect(r.unit).toBe('$/yr');
  });

  it('is DATA-GAP for a line with no frozen baseline (never back-filled from results)', () => {
    const db = makeTestDb();
    seedBase(db);
    const r = row(buildVarianceRows(db, [deal], AS_OF).rows, 'Stabilized NOI');
    expect(r.underwritten).toBe('DATA-GAP');
    expect(r.underwrittenSource).toMatch(/no at-close baseline frozen/);
  });

  it('tolerates a warehouse that has not applied migration 040', () => {
    const db = makeTestDb();
    seedBase(db);
    db.exec('DROP TABLE deal_underwriting_baseline');
    const r = row(buildVarianceRows(db, [deal], AS_OF).rows, 'Stabilized NOI');
    expect(r.underwritten).toBe('DATA-GAP');
    expect(r.underwrittenSource).toMatch(/migration 040 not applied/);
  });

  it('warns when the baseline close date disagrees with the deal spec close date', () => {
    const db = makeTestDb();
    seedBase(db);
    freezeBaseline(db, { ...frozen, closeDate: '2024-04-15' });
    const r = row(buildVarianceRows(db, [deal], AS_OF).rows, 'Stabilized NOI');
    expect(r.note).toMatch(/close date conflict/i);
  });
});

describe('variance actuals / adversarial-review regressions', () => {
  const KEY = '1100-rarig-ave-columbus-oh';
  it('flags lender-escrowed tax/insurance that is missing from NOI', () => {
    const db = makeTestDb();
    seedBase(db);
    const imp = db.prepare('SELECT id FROM import_batches').get() as { id: number };
    addLedger(db, imp.id, KEY, '2025', [['Tax escrow funding', 20_000, 'Taxes', 'excluded']]);
    expect(row(buildVarianceRows(db, [deal], AS_OF).rows, 'Stabilized NOI').actualSource).toMatch(/WARNING: excludes \$20,000/);
  });

  it('refuses a "year" batch whose period end is not 12-31', () => {
    const db = makeTestDb();
    seedBase(db);
    db.prepare('UPDATE import_batches SET period_end = ?').run('2025-09-30');
    const { rows } = buildVarianceRows(db, [deal], AS_OF);
    expect(row(rows, 'Stabilized NOI').actual).toBe('DATA-GAP');
    expect(row(rows, 'Stabilized NOI').actualSource).toMatch(/not a full year/);
    expect(row(rows, 'CapEx: roof').actual).toBe('DATA-GAP');
  });

  describe('underwritten-side integrity', () => {
    const base = {
      dealKey: 'D-1', propertyId: KEY, line: 'Stabilized NOI' as const, underwrittenValue: 95_000, unit: '$/yr',
      closeDate: '2024-03-31', closeDateSource: 'settlement (test)', source: 'UW', frozenBy: 'test',
    };
    it('uses revision 1 as Underwritten and shows a later revision without substituting it', () => {
      const db = makeTestDb();
      seedBase(db);
      freezeBaseline(db, base);
      reviseBaseline(db, { ...base, underwrittenValue: 80_000, reason: 'trued up to FY2025 actuals' });
      const r = row(buildVarianceRows(db, [deal], AS_OF).rows, 'Stabilized NOI');
      expect(r.underwritten).toBe(95_000);
      expect(r.underwrittenSource).toMatch(/later revision 2 = 80000 \(trued up to FY2025 actuals\), NOT used/);
    });
    it('is DATA-GAP for a deal-level baseline, a different property, or a non-dollar unit', () => {
      for (const over of [{ propertyId: null }, { propertyId: 'other-prop' }, { unit: '$/SF' }]) {
        const db = makeTestDb();
        seedBase(db);
        db.prepare("INSERT INTO property_master (id, name, rentable_sf) VALUES ('other-prop', 'Other', 1000)").run();
        freezeBaseline(db, { ...base, ...over } as typeof base);
        const r = row(buildVarianceRows(db, [deal], AS_OF).rows, 'Stabilized NOI');
        expect(r.underwritten).toBe('DATA-GAP');
        expect(r.underwrittenSource).toMatch(/^DATA-GAP:/);
      }
    });
  });

  describe('second-review regressions', () => {
    it('is DATA-GAP when two active batches cover different halves of one year (never one half as the year)', () => {
      const db = makeTestDb();
      seedBase(db);
      db.prepare('UPDATE import_batches SET period_start = ?').run('2025-07-01'); // the seeded batch is now only H2
      const h1 = addBatch(db, KEY, 'year', '2025-06-30', '2025-01-01');
      addLedger(db, h1, KEY, '2025', [['Base rent', 40_000, 'Rent', 'revenue'], ['Roof repair', 50_000, 'Capital', 'capex']]);
      const { rows } = buildVarianceRows(db, [deal], AS_OF);
      expect(row(rows, 'Stabilized NOI').actual).toBe('DATA-GAP');
      expect(row(rows, 'Stabilized NOI').actualSource).toMatch(/not a full year|reaches outside/);
      expect(row(rows, 'CapEx: roof').actual).toBe('DATA-GAP');
    });

    it('is DATA-GAP when the batch starts mid-year or has no dates', () => {
      for (const [start, end] of [['2025-04-01', '2025-12-31'], [null, '2025-12-31']] as const) {
        const db = makeTestDb();
        seedBase(db);
        db.prepare('UPDATE import_batches SET period_start = ?, period_end = ?').run(start, end);
        expect(row(buildVarianceRows(db, [deal], AS_OF).rows, 'Stabilized NOI').actual).toBe('DATA-GAP');
      }
      const db = makeTestDb();
      seedBase(db);
      db.prepare('UPDATE import_batches SET period_end = NULL').run();
      expect(row(buildVarianceRows(db, [deal], AS_OF).rows, 'Stabilized NOI').actual).toBe('DATA-GAP');
    });

    it('NOI income gate counts income rows, not a float sum (rows netting to zero are still income)', () => {
      const db = makeTestDb();
      db.prepare("INSERT INTO property_master (id, name, rentable_sf) VALUES ('1100-rarig-ave-columbus-oh', 'Prop One', 50000)").run();
      const imp = addBatch(db, '1100-rarig-ave-columbus-oh', 'year', '2025-12-31', '2025-01-01');
      addLedger(db, imp, '1100-rarig-ave-columbus-oh', '2025', [
        ['Rent a', 0.1, 'Rent', 'revenue'], ['Rent b', 0.3, 'Rent', 'revenue'], ['Rent c', -0.4, 'Rent', 'revenue'],
        ['Repairs', 40_000, 'Repairs', 'opex'],
      ]);
      expect(row(buildVarianceRows(db, [deal], AS_OF).rows, 'Stabilized NOI').actual).toBe(-40_000);
    });

    it('is DATA-GAP for NOI when the batch has income but no expense rows (would be gross revenue)', () => {
      const db = makeTestDb();
      db.prepare("INSERT INTO property_master (id, name, rentable_sf) VALUES ('1100-rarig-ave-columbus-oh', 'Prop One', 50000)").run();
      const imp = addBatch(db, '1100-rarig-ave-columbus-oh', 'year', '2025-12-31', '2025-01-01');
      addLedger(db, imp, '1100-rarig-ave-columbus-oh', '2025', [['Base rent', 120_000, 'Rent', 'revenue']]);
      const r = row(buildVarianceRows(db, [deal], AS_OF).rows, 'Stabilized NOI');
      expect(r.actual).toBe('DATA-GAP');
      expect(r.actualSource).toMatch(/no operating-expense rows/);
    });

    it('is DATA-GAP for Stabilized NOI when the full-year batch carries no income rows', () => {
      const db = makeTestDb();
      db.prepare("INSERT INTO property_master (id, name, rentable_sf) VALUES ('1100-rarig-ave-columbus-oh', 'Prop One', 50000)").run();
      const imp = addBatch(db, '1100-rarig-ave-columbus-oh', 'year', '2025-12-31', '2025-01-01');
      addLedger(db, imp, '1100-rarig-ave-columbus-oh', '2025', [['Roof replacement', 25_000, 'Capital', 'capex']]);
      const r = row(buildVarianceRows(db, [deal], AS_OF).rows, 'Stabilized NOI');
      expect(r.actual).toBe('DATA-GAP');
      expect(r.actualSource).toMatch(/no income rows/);
    });

    it('a same-year YTD batch coexists with its full year without gapping the actual', () => {
      const db = makeTestDb();
      seedBase(db);
      const ytd = addBatch(db, KEY, 'ytd', '2025-06-30', '2025-01-01');
      addLedger(db, ytd, KEY, '2025', [['Base rent', 55_000, 'Rent', 'revenue']]);
      expect(row(buildVarianceRows(db, [deal], AS_OF).rows, 'Stabilized NOI').actual).toBe(80_000);
    });

    it('does not label the actual with the unit of a rejected baseline', () => {
      const db = makeTestDb();
      seedBase(db);
      freezeBaseline(db, {
        dealKey: 'D-1', propertyId: '1100-rarig-ave-columbus-oh', line: 'Stabilized NOI', underwrittenValue: 5.25, unit: '$/SF',
        closeDate: '2024-03-31', closeDateSource: 'settlement statement (test)', source: 'test memo', frozenBy: 'test',
      });
      const r = row(buildVarianceRows(db, [deal], AS_OF).rows, 'Stabilized NOI');
      expect(r.underwritten).toBe('DATA-GAP');
      expect(r.unit).toBe('(see workbook)');
    });

    it('does not accept a bare "$" unit for a yearly actual', () => {
      const db = makeTestDb();
      seedBase(db);
      freezeBaseline(db, {
        dealKey: 'D-1', propertyId: KEY, line: 'CapEx: roof', underwrittenValue: 30_000, unit: '$',
        closeDate: '2024-03-31', closeDateSource: 'test', source: 'UW', frozenBy: 'test',
      });
      expect(row(buildVarianceRows(db, [deal], AS_OF).rows, 'CapEx: roof').underwritten).toBe('DATA-GAP');
    });
  });
});
