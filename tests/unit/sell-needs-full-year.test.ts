// tests/unit/sell-needs-full-year.test.ts
// No Sell call until the property's first full calendar year of ownership (ruling 2026-12-30): a building
// bought mid-year ranks at the bottom on part of a year's rent. Synthetic properties and figures only.
import { describe, expect, it } from 'vitest';
import {
  computeInputsVersion, logVerdicts, resolveDueOutcomes, verdictsFromScores,
} from '../../server/warehouse/calibration';
import { openWarehouse } from '../../server/warehouse/db';
import type { WarehouseDb } from '../../server/warehouse/db';
import { firstFullYear, ownershipGap, readPurchaseDate } from '../../server/warehouse/ownership';
import { scoreProperties } from '../../server/warehouse/scores';
import type { PropertyScore } from '../../server/warehouse/scores';
import { propertyPeriodMetrics } from '../../server/warehouse/metrics';
import type { PeriodMetrics } from '../../server/warehouse/metrics';
import { topReason } from '../../src/contracts/warehouse';

const pm = (propertyId: string, period: string, noiPerSf: number, grainHint = 'year'): PeriodMetrics => ({
  propertyId, propertyName: propertyId, period, grainHint, basis: 'cash', rentableSf: 1000, noiPerSf,
  revenue: 10000, opex: 10000 - noiPerSf * 1000, noi: noiPerSf * 1000, noiMargin: noiPerSf / 10,
  expenseRatio: 1 - noiPerSf / 10, revenuePerSf: 10, taxesPerSf: 10 - noiPerSf, insurancePerSf: 10 - noiPerSf,
  repairsPerSf: 10 - noiPerSf, ownershipPct: 1, categories: {}, revenueCategories: {},
} as unknown as PeriodMetrics);

function db(bought: string | null): WarehouseDb {
  const d = openWarehouse(':memory:');
  const add = d.prepare('INSERT INTO property_master (id, name, rentable_sf, acquisition_date) VALUES (?, ?, 1000, ?)');
  add.run('weak', 'weak', bought);
  for (const id of ['p2', 'p3', 'p4', 'p5']) add.run(id, id, '2015-01-01');
  return d;
}
const peers = (period: string): PeriodMetrics[] => ['p2', 'p3', 'p4', 'p5'].map((id, i) => pm(id, period, 5 + i));
/** The score of a property that is weakest on every measure, so only the ownership rule can spare it a Sell. */
const weak = (bought: string | null, rows: PeriodMetrics[] = [pm('weak', '2025', 1)], period = '2025', end = '12-31'): PropertyScore => {
  const d = db(bought);
  file(d, 'weak', period, 1000, end);
  return scoreProperties(d, [...rows, ...peers(period)]).find((s) => s.propertyId === 'weak')!;
};
/** One imported file labelled a full year, whose own dates run Jan 1 to `end`. */
function file(d: WarehouseDb, id: string, year: string, noi: number, end = '12-31'): void {
  const imp = d.prepare(`INSERT INTO import_batches
      (file_name, file_hash, raw_path, imported_at, property_id, period_start, period_grain, basis, status, period_end, version)
      VALUES (?, ?, 'x', '2030-01-01T00:00:00Z', ?, ?, 'year', 'cash', 'committed', ?, 1)`)
    .run(`${id}-${year}`, `${id}-${year}`, id, `${year}-01-01`, `${year}-${end}`);
  const line = d.prepare(`INSERT INTO ledger_entries
      (import_id, property_id, period, raw_account, normalized_category, classification, amount, is_active)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1)`);
  const cost = id === 'weak' ? 1000 : 10; // the weak one also has the highest costs
  line.run(imp.lastInsertRowid, id, year, 'Rent', 'Rental Revenue', 'revenue', noi + 3 * cost);
  for (const kind of ['Taxes', 'Insurance', 'Repairs']) line.run(imp.lastInsertRowid, id, year, kind, kind, 'opex', cost);
}
const blocked = (s: PropertyScore): string | undefined => s.reasons.find((r) => r.startsWith('No Sell call'));

describe('a property owned for the whole year', () => {
  for (const bought of ['2015-06-01', '2024-12-31', '2025-01-01', '2025-01-01T00:00:00Z']) {
    it(`bought ${bought}: a weak 2025 is a Sell`, () => {
      const s = weak(bought);
      expect(s.capitalAction).toBe('disposition-candidate');
      expect(blocked(s)).toBeUndefined();
    });
  }
});

describe('a property without a full year of ownership', () => {
  for (const bought of ['2025-01-02', '2025-06-01', '2025-12-31', '2026-03-01']) {
    it(`bought ${bought}: a weak 2025 is not a Sell, and the reason says why`, () => {
      const s = weak(bought);
      expect(s.capitalAction).toBe('monitor');
      expect(blocked(s)).toContain(`bought ${bought}`);
      expect(blocked(s)).toContain(`first full year ${bought === '2026-03-01' ? 2027 : 2026}`);
    });
  }

  it('the rule changes the call and nothing else', () => {
    const { capitalAction: a, reasons: ra, ...before } = weak('2015-06-01');
    const { capitalAction: b, reasons: rb, ...after } = weak('2025-06-01');
    expect([a, b]).toEqual(['disposition-candidate', 'monitor']);
    expect(after).toEqual(before);
    expect(rb.slice(0, ra.length - 1)).toEqual(ra.slice(0, -1));
  });

  it('the first full year allows a Sell once its books are complete, not on part of it', () => {
    expect(weak('2025-06-01', [pm('weak', '2026', 1)], '2026').capitalAction).toBe('disposition-candidate');
    const ytd = weak('2025-06-01', [pm('weak', '2026', 1, 'ytd')], '2026', '06-30');
    expect(ytd.capitalAction).toBe('monitor');
    expect(blocked(ytd)).toContain('2026 is the first full year');
  });

  it('a property long owned keeps its call on year-to-date books', () => {
    expect(weak('2015-06-01', [pm('weak', '2025', 1, 'ytd')]).capitalAction).toBe('disposition-candidate');
  });
});

describe('a purchase date that is missing or cannot be read', () => {
  for (const bought of [null, '', '06/01/2025', '2025']) {
    it(`${JSON.stringify(bought)}: no Sell on the only year of books, a Sell once an earlier year is on file`, () => {
      const s = weak(bought);
      expect(s.capitalAction).toBe('monitor');
      expect(blocked(s)).toContain('purchase date');
      // Flat books in both years, so growth is neutral and only the ownership rule is in play.
      expect(weak(bought, [pm('weak', '2024', 1), pm('weak', '2025', 1)]).capitalAction).toBe('disposition-candidate');
    });
  }

  for (const [name, years, call, says] of [
    ['two part years', [['2025', '06-30'], ['2026', '06-30']], 'monitor', 'no year of books runs January to December'],
    ['a part year, then a full one', [['2025', '06-30'], ['2026', '12-31']], 'disposition-candidate', null],
    ['a full year, then a part one', [['2025', '12-31'], ['2026', '06-30']], 'disposition-candidate', null],
    ['a part year, with a full year only after it', [['2025', '06-30'], ['2026', '06-30'], ['2027', '12-31']], 'monitor', 'no year of books'],
  ] as const) {
    it(`no date and ${name}: ${call}`, () => {
      const d = db(null);
      for (const [year, end] of years) file(d, 'weak', year, 1000, end);
      const s = scoreProperties(d, [pm('weak', '2025', 1), pm('weak', '2026', 1), ...peers('2026')]).find((x) => x.propertyId === 'weak')!;
      expect(s.capitalAction).toBe(call);
      if (says === null) expect(blocked(s)).toBeUndefined();
      else expect(blocked(s)).toContain(says);
    });
  }

  it('another property\'s full year does not count', () => {
    const d = db(null);
    for (const year of ['2025', '2026']) { file(d, 'weak', year, 1000, '06-30'); file(d, 'p2', year, 5000); }
    const s = scoreProperties(d, [pm('weak', '2025', 1), pm('weak', '2026', 1), ...peers('2026')]).find((x) => x.propertyId === 'weak')!;
    expect(s.capitalAction).toBe('monitor');
  });

  it('a date on file wins over earlier books, which may be the seller\'s', () => {
    expect(weak('2025-06-01', [pm('weak', '2024', 1), pm('weak', '2025', 1)]).capitalAction).toBe('monitor');
  });
});

describe('a file named as a year whose own dates stop short', () => {
  it('is not a full year of ownership, whatever the label says', () => {
    const s = weak('2025-06-01', [pm('weak', '2026', 1)], '2026', '06-30');
    expect(s.capitalAction).toBe('monitor');
    expect(blocked(s)).toContain('books do not run January to December');
    expect(weak('2025-01-01', undefined, '2025', '06-30').capitalAction).toBe('monitor');
  });
  it('does not touch a property already owned for a full year', () => {
    expect(weak('2023-06-01', undefined, '2025', '06-30').capitalAction).toBe('disposition-candidate');
  });
});

describe('the calibration log', () => {
  /** Imported books for all five properties; the strong ones earn 5000 to 8000. */
  function booked(bought: string | null, years: Array<[string, number]>): WarehouseDb {
    const d = db(bought);
    for (const [year, noi] of years) {
      file(d, 'weak', year, noi);
      ['p2', 'p3', 'p4', 'p5'].forEach((id, i) => file(d, id, year, 5000 + i * 1000));
    }
    return d;
  }
  const log = (d: WarehouseDb) => {
    const iv = computeInputsVersion(d);
    return { iv: iv.inputsVersion, ...logVerdicts(d, verdictsFromScores(scoreProperties(d, propertyPeriodMetrics(d)), iv, 'test')) };
  };
  const calls = (d: WarehouseDb) => (d.prepare(`SELECT predicted_band AS band FROM calibration_verdict
    WHERE subject_id = 'weak' AND verdict_kind = 'capital-action' ORDER BY id`).all() as Array<{ band: string }>).map((r) => r.band);
  const grades = (d: WarehouseDb, id: string) => d.prepare(`SELECT o.hit FROM calibration_outcome o
    JOIN calibration_verdict v ON v.id = o.calibration_id WHERE v.subject_id = ?`).all(id).length;

  for (const [from, to, bands] of [
    ['2025-06-01', '2024-06-01', ['monitor', 'disposition-candidate']],
    ['2024-06-01', '2025-06-01', ['disposition-candidate', 'monitor']],
    [null, '2024-10-22', ['monitor', 'disposition-candidate']],
  ] as const) {
    it(`logs the new call when the purchase date changes from ${from} to ${to}`, () => {
      const d = booked(from, [['2025', 100]]);
      const before = log(d);
      expect(log(d)).toMatchObject({ iv: before.iv, written: 0 });
      d.prepare(`UPDATE property_master SET acquisition_date = ? WHERE id = 'weak'`).run(to);
      expect(log(d).iv).not.toBe(before.iv);
      expect(calls(d)).toEqual(bands);
    });
  }

  it('moves with square footage, and not with a property that has no books', () => {
    const d = booked('2015-06-01', [['2025', 100]]);
    const { iv } = log(d);
    d.prepare(`INSERT INTO property_master (id, name, acquisition_date) VALUES ('new', 'new', '2025-01-01')`).run();
    expect(computeInputsVersion(d).inputsVersion).toBe(iv);
    d.prepare(`UPDATE property_master SET rentable_sf = 2000 WHERE id = 'weak'`).run();
    expect(computeInputsVersion(d).inputsVersion).not.toBe(iv);
  });

  for (const bought of ['2025-06-01', null]) {
    it(`bought ${bought}: nothing is graded on growth from a part year, and the peers still are`, () => {
      const d = booked(bought, [['2025', 100]]);
      log(d);
      file(d, 'weak', '2026', 200);
      ['p2', 'p3', 'p4', 'p5'].forEach((id, i) => file(d, id, '2026', 5000 + i * 1000));
      expect(resolveDueOutcomes(d).errors).toBe(0);
      expect(grades(d, 'weak')).toBe(0);
      expect(grades(d, 'p2')).toBeGreaterThan(0);
    });
  }
  const all = (d: WarehouseDb, year: string, noi: number, end?: string) => {
    file(d, 'weak', year, noi, end);
    ['p2', 'p3', 'p4', 'p5'].forEach((id, i) => file(d, id, year, 5000 + i * 1000));
  };
  for (const bought of ['2024-06-01', null]) {
    it(`bought ${bought}, a year of books missing: nothing is graded on growth from the part year before it`, () => {
      const d = booked(bought, [['2024', 100]]);
      log(d);
      all(d, '2026', 200);
      expect(resolveDueOutcomes(d).errors).toBe(0);
      expect(grades(d, 'weak')).toBe(0);
      expect(grades(d, 'p2')).toBeGreaterThan(0); // health, across the same gap, from a full year
      // The missing year arriving late leaves the same state as arriving in order.
      all(d, '2025', 150);
      resolveDueOutcomes(d);
      expect(grades(d, 'weak')).toBe(0);
    });
  }
  it('a first full year whose books stop short is not a base for a grade', () => {
    const d = booked('2024-06-01', []);
    all(d, '2025', 100, '06-30');
    log(d);
    all(d, '2026', 200);
    resolveDueOutcomes(d);
    expect(grades(d, 'weak')).toBe(0);
  });
  it('grading resumes from the first full year', () => {
    const d = booked('2024-06-01', [['2025', 100]]);
    log(d);
    file(d, 'weak', '2026', 200);
    resolveDueOutcomes(d);
    expect(grades(d, 'weak')).toBeGreaterThan(0);
  });
});

describe('the one reason a small space shows', () => {
  it('is why the Sell was withheld, else the first', () => {
    const s = weak('2025-06-01');
    expect(topReason(s.reasons)).toBe(blocked(s));
    expect(topReason(weak('2015-06-01').reasons)).toMatch(/^Health/);
    expect(topReason([])).toBeUndefined();
  });
  it('is the debt signal where the allocation is a refinance, so it never argues about a Sell', () => {
    const reasons = ['Health 20/100 (concern).', blocked(weak('2025-06-01'))!, 'Debt signal: refi', 'Forecast inputs absent'];
    expect(topReason(reasons, 'refinance')).toBe('Debt signal: refi');
    expect(topReason(reasons, 'hold')).toBe(reasons[1]);
    expect(topReason(reasons.slice(0, 2), 'refinance')).toBe(reasons[0]);
  });
});

describe('other calls are untouched by a purchase date', () => {
  it('the strong properties score the same whatever the weak one\'s date', () => {
    const rows = [pm('weak', '2025', 1), ...peers('2025')];
    const rest = (bought: string) => scoreProperties(db(bought), rows).filter((s) => s.propertyId !== 'weak');
    expect(rest('2025-06-01')).toEqual(rest('2015-06-01'));
  });
});

describe('reading a purchase date', () => {
  it('without one, only earlier books show ownership', () => {
    const full = (...years: number[]) => (y: number) => years.includes(y);
    expect(ownershipGap('2025-06-01', 2025, [2020], full(2020, 2025))).toBe('not-shown');
    expect(ownershipGap('2025-06-01', 2026, [], full())).toBe('part-year-books');
    expect(ownershipGap('2025-06-01', 2026, [], full(2026))).toBeNull();
    expect(ownershipGap('2025-06-01', 2027, [], full())).toBeNull();
    expect(ownershipGap(null, 2025, [2025, 2026], full(2025, 2026))).toBe('not-shown');
    expect(ownershipGap('bad', 2025, [2024, 2025], full(2024))).toBeNull();
    expect(ownershipGap('bad', 2025, [2024, 2025, 2026], full(2026))).toBe('part-year-books');
  });
  it('takes a full date, with or without a time, and reports anything else', () => {
    expect(readPurchaseDate('2025-06-01')).toEqual({ date: '2025-06-01', unreadable: null });
    expect(readPurchaseDate(' 2025-06-01T00:00:00Z ')).toEqual({ date: '2025-06-01', unreadable: null });
    expect(readPurchaseDate(null)).toEqual({ date: null, unreadable: null });
    expect(readPurchaseDate('  ')).toEqual({ date: null, unreadable: null });
    expect(readPurchaseDate('6/1/2025')).toEqual({ date: null, unreadable: '6/1/2025' });
  });
  it('the first full year is the purchase year only for a January 1 purchase', () => {
    expect(firstFullYear('2025-01-01')).toBe(2025);
    expect(firstFullYear('2025-01-02')).toBe(2026);
    expect(firstFullYear('2025-12-31')).toBe(2026);
  });
});
