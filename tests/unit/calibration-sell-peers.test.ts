// tests/unit/calibration-sell-peers.test.ts
// Sell calls are graded against peers (rulings 2026-12-29): a Sell was right if the property's NOI/SF
// is still in the bottom quarter of its same-basis peers two full years later. The pending list suggests
// the grade; it counts only once a person records it. Covers both records of the call: `capital-action-v2` 'sell' and the property score's `capital-action` 'disposition-candidate'.
// Synthetic properties and figures only.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  calibrationLog,
  calibrationPending,
  calibrationReport,
  resolveDueOutcomes,
  resolveManualOutcome,
} from '../../server/warehouse/calibration';
import { openWarehouse } from '../../server/warehouse/db';
import type { WarehouseDb } from '../../server/warehouse/db';
import type { SellReview } from '../../src/contracts/warehouse';

const IVS = ['a'.repeat(16), 'b'.repeat(16)] as const;

function freshDb(ids: string[] = ['p1', 'p2', 'p3', 'p4', 'p5']): WarehouseDb {
  const db = openWarehouse(join(mkdtempSync(join(tmpdir(), 'cal-sell-')), 'f.sqlite'));
  for (const id of ids) addProperty(db, id);
  for (const iv of IVS) {
    db.prepare(`INSERT INTO calibration_inputs_version
      (inputs_version, ledger_fingerprint, config_hash, code_version, config_json) VALUES (?, 'x', 'y', 'z', '{}')`).run(iv);
  }
  return db;
}

function addProperty(db: WarehouseDb, id: string, sf: number | null = 1000): void {
  db.prepare('INSERT INTO property_master (id, name, rentable_sf) VALUES (?, ?, ?)').run(id, id, sf);
}

/** One year of books: a single rent line, so NOI = `noi` and NOI/SF = noi / 1000. */
function books(db: WarehouseDb, id: string, year: number, noi: number, opts: { grain?: string; basis?: string; end?: string } = {}): void {
  const { grain = 'year', basis = 'cash', end = '12-31' } = opts;
  const imp = db.prepare(`INSERT INTO import_batches
      (file_name, file_hash, raw_path, imported_at, property_id, period_start, period_grain, basis, status, period_end, version)
      VALUES (?, ?, 'x', '2030-01-01T00:00:00Z', ?, ?, ?, ?, 'committed', ?, 1)`)
    .run(`${id}-${year}`, `${id}-${year}-${noi}-${grain}-${basis}-${end}`, id, `${year}-01-01`, grain, basis, `${year}-${end}`);
  db.prepare(`INSERT INTO ledger_entries
      (import_id, property_id, period, raw_account, normalized_category, classification, amount, is_active)
      VALUES (?, ?, ?, 'Rent', 'Rental Revenue', 'revenue', ?, 1)`).run(imp.lastInsertRowid, id, String(year), noi);
}

/** Full-year books for p1..p5; p1 takes `p1Noi`, the peers sit well above it at 5000..8000. */
function allBooks(db: WarehouseDb, year: number, p1Noi: number): void {
  books(db, 'p1', year, p1Noi);
  [5000, 6000, 7000, 8000].forEach((n, i) => books(db, `p${i + 2}`, year, n));
}

type Kind = 'capital-action' | 'capital-action-v2';
function call(
  db: WarehouseDb,
  opts: { kind?: Kind; band?: string; subject?: string; asOf?: string; horizon?: number | null; iv?: string; value?: number | null } = {},
): number {
  const kind = opts.kind ?? 'capital-action-v2';
  const band = opts.band ?? (kind === 'capital-action' ? 'disposition-candidate' : 'sell');
  const horizon = opts.horizon !== undefined ? opts.horizon : kind === 'capital-action' ? 1 : null;
  const { subject = 'p1', asOf = '2025', iv = IVS[0], value = null } = opts;
  return Number(db.prepare(`INSERT INTO calibration_verdict
      (subject_kind, subject_id, verdict_kind, verdict_subkind, verdict_engine, predicted_band, predicted_value,
       predicted_unit, confidence, direction, reasons_json, as_of_period, horizon_periods, inputs_version, emitted_by, dedup_key)
      VALUES ('property', ?, ?, '', ?, ?, ?, 'band', 0.6, 'down', '[]', ?, ?, ?, 'test', ?)`)
    .run(subject, kind, kind === 'capital-action' ? 'scores' : 'capital-allocation', band, value, asOf, horizon, iv,
      `property|${subject}|${kind}||${asOf}|${iv}`).lastInsertRowid);
}

interface Graded { calibration_id: number; hit: number | null; outcome_period: string; resolved_by: string }
const graded = (db: WarehouseDb): Graded[] =>
  db.prepare('SELECT * FROM calibration_outcome WHERE is_resolution = 1 ORDER BY calibration_id').all() as Graded[];

/** The review of p1's call as the pending list shows it, or null while the call is not listed. */
const review = (db: WarehouseDb): SellReview | null =>
  calibrationPending(db).find((r) => r.subjectId === 'p1')?.sellReview ?? null;

const set = (db: WarehouseDb, id: string, sql: string): void => {
  db.prepare(`UPDATE property_master SET ${sql} WHERE id = ?`).run(id);
};

describe('a Sell grade counts only once a person records it', () => {
  it('the resolver never grades one, however clear the books', () => {
    const db = freshDb();
    call(db);
    call(db, { kind: 'capital-action' });
    for (const y of [2025, 2026, 2027, 2028]) allBooks(db, y, 1000);
    expect(resolveDueOutcomes(db)).toMatchObject({ scanned: 0, due: 0, resolved: 0, errors: 0 });
    expect(graded(db)).toEqual([]);
    expect(calibrationReport(db).scoreableVerdicts).toBe(0);
    expect(review(db)).toMatchObject({ suggestedHit: 1 });
  });

  it('recording the suggestion grades the call and clears it from the list', () => {
    const db = freshDb();
    const id = call(db);
    allBooks(db, 2027, 1000);
    expect(resolveManualOutcome(db, {
      calibrationId: id, outcomePeriod: '2027', hit: 1, realizedValue: 1, realizedUnit: 'usd-per-sf', realizedBand: 'bottom-quarter-noi-per-sf',
    })).toMatchObject({ ok: true });
    expect(calibrationPending(db)).toEqual([]);
    resolveDueOutcomes(db);
    expect(graded(db)).toMatchObject([{ calibration_id: id, hit: 1, outcome_period: '2027' }]);
    expect(calibrationReport(db)).toMatchObject({ scoreableVerdicts: 1, overallHitRate: 1 });
  });

  it('an automatic grade from the old one-year rule stops counting and is kept; a hand grade stands', () => {
    const db = freshDb();
    const a = call(db, { kind: 'capital-action' });
    const b = call(db, { kind: 'capital-action', subject: 'p2' });
    const old = db.prepare(`INSERT INTO calibration_outcome
      (calibration_id, realized_band, outcome_period, hit, resolved_by, resolution_basis, is_resolution)
      VALUES (?, 'noi-grew', '2026', 0, ?, 'realized-noi-trend', 1)`);
    old.run(a, 'auto:next-period');
    old.run(b, 'manual:test');
    allBooks(db, 2027, 1000);
    resolveDueOutcomes(db);
    expect(graded(db)).toMatchObject([{ calibration_id: b, hit: 0 }]);
    expect(db.prepare('SELECT COUNT(*) AS c FROM calibration_outcome').get()).toEqual({ c: 2 });
    expect(calibrationPending(db).map((r) => r.id)).toEqual([a]);
  });

  it('a grade may not be recorded as automatic', () => {
    const db = freshDb();
    const id = call(db);
    for (const resolvedBy of ['auto:x', 'AUTO:disposition']) {
      expect(resolveManualOutcome(db, { calibrationId: id, outcomePeriod: '2027', hit: 0, resolvedBy })).toMatchObject({ ok: false });
    }
    expect(graded(db)).toEqual([]);
  });

  it('a grade must be on the second full year', () => {
    const db = freshDb();
    const id = call(db);
    for (const y of ['2026', '2028']) {
      const r = resolveManualOutcome(db, { calibrationId: id, outcomePeriod: y, hit: 0 });
      expect(r).toMatchObject({ ok: false });
      expect((r as { error: string }).error).toContain('2027');
    }
    expect(resolveManualOutcome(db, { calibrationId: id, outcomePeriod: '2027', hit: 0 })).toMatchObject({ ok: true });
  });

  it('other calls keep their own rules', () => {
    const db = freshDb();
    db.prepare(`UPDATE property_master SET acquisition_date = '2015-01-01' WHERE id = 'p1'`).run(); // owned all of 2025
    call(db, { kind: 'capital-action', band: 'invest' });
    call(db, { band: 'hold' });
    call(db, { band: 'refinance', iv: IVS[1] });
    allBooks(db, 2025, 1000);
    allBooks(db, 2026, 2000);
    allBooks(db, 2027, 3000);
    expect(calibrationPending(db)).toHaveLength(1);
    expect(calibrationPending(db)[0]!.sellReview).toBeUndefined();
    resolveDueOutcomes(db);
    expect(graded(db)).toMatchObject([{ hit: 1, outcome_period: '2026', realized_band: 'noi-grew', realized_unit: 'pct-change' }]);
    expect(calibrationPending(db)).toEqual([]);
  });
});

describe('the suggestion', () => {
  for (const kind of ['capital-action-v2', 'capital-action'] as const) {
    it(`${kind}: right while NOI/SF is still bottom-quarter, even though NOI grew`, () => {
      const db = freshDb();
      call(db, { kind });
      allBooks(db, 2025, 1000);
      allBooks(db, 2026, 2000);
      expect(calibrationPending(db)).toEqual([]); // one year on is too early
      allBooks(db, 2027, 3000);
      expect(review(db)).toEqual({
        year: '2027', basis: 'cash', suggestedHit: 1, noiPerSf: 3, problems: [],
        peers: [['p5', 8], ['p4', 7], ['p3', 6], ['p2', 5], ['p1', 3]].map(([propertyId, noiPerSf]) => ({ propertyId, noiPerSf, noLongerOwned: false })),
      });
    });
  }

  it('wrong once NOI/SF has left the bottom quarter, even though NOI fell', () => {
    const db = freshDb();
    call(db);
    allBooks(db, 2026, 9000);
    allBooks(db, 2027, 6500);
    expect(review(db)).toMatchObject({ suggestedHit: 0, noiPerSf: 6.5 });
  });

  it('compares with same-basis peers only', () => {
    const db = freshDb(['p1', 'p2', 'p3', 'p4', 'p5', 'x1', 'x2']);
    call(db);
    allBooks(db, 2027, 4000);
    books(db, 'x1', 2027, 10, { basis: 'accrual' });
    expect(review(db)).toBeNull(); // x2 may be on either basis
    books(db, 'x2', 2027, 20, { basis: 'accrual' });
    expect(review(db)).toMatchObject({ suggestedHit: 1 });
    expect(review(db)!.peers).toHaveLength(5);
  });

  it('leaves out the solar royalty, and a building bought during the year whatever its file says', () => {
    const db = freshDb(['p1', 'p2', 'p3', 'p4', 'p5', 'late']);
    addProperty(db, 'solar', null);
    set(db, 'solar', "asset_class = 'Solar'");
    set(db, 'late', "acquisition_date = '2027-07-01'");
    call(db);
    allBooks(db, 2027, 4900);
    expect(review(db)).toMatchObject({ suggestedHit: 1 });
    books(db, 'late', 2027, 2000); // half a year of income in a Jan-Dec file
    expect(review(db)).toMatchObject({ suggestedHit: 1, problems: [] });
    expect(review(db)!.peers.map((p) => p.propertyId)).not.toContain('late');
  });

  it('marks a peer that is no longer owned, so its year can be checked', () => {
    const db = freshDb();
    call(db);
    allBooks(db, 2027, 1000);
    set(db, 'p3', "ownership_status = 'sold'");
    expect(review(db)!.peers.filter((p) => p.noLongerOwned).map((p) => p.propertyId)).toEqual(['p3']);
  });

  it('an exact tie at the cutoff is a tie, whatever the line order or building size', () => {
    const tie = (sf1: number, noi1: number[], sf2: number, noi2: number[]): number | null => {
      const db = freshDb();
      set(db, 'p1', `rentable_sf = ${sf1}`);
      set(db, 'p2', `rentable_sf = ${sf2}`);
      call(db);
      allBooks(db, 2027, 0);
      for (const [id, lines] of [['p1', noi1], ['p2', noi2]] as const) {
        const imp = db.prepare('SELECT id FROM import_batches WHERE property_id = ?').get(id) as { id: number };
        db.prepare('DELETE FROM ledger_entries WHERE property_id = ?').run(id);
        for (const a of lines) {
          db.prepare(`INSERT INTO ledger_entries (import_id, property_id, period, raw_account, normalized_category, classification, amount, is_active)
            VALUES (?, ?, '2027', 'Rent', 'Rental Revenue', 'revenue', ?, 1)`).run(imp.id, id, a);
        }
      }
      return review(db)!.suggestedHit;
    };
    expect(tie(1000, [0.1, 0.2, 0.3], 1000, [0.3, 0.2, 0.1])).toBe(0);
    expect(tie(1000, [0.3, 0.2, 0.1], 1000, [0.1, 0.2, 0.3])).toBe(0);
    expect(tie(30000, [3000.24], 10000, [1000.08])).toBe(0);
    // Equal to every decimal, but not after rounding each side to a fixed number of places.
    expect(tie(20000, [50008.09], 100000, [250040.45])).toBe(0);
    expect(tie(100000, [250040.45], 20000, [50008.09])).toBe(0);
    expect(tie(12500.5, [37501.5], 25001, [75003])).toBe(0);
    expect(tie(100000, [250040.44], 20000, [50008.09])).toBe(1); // a cent less is not a tie
  });

  it('follows the books: a corrected peer changes it', () => {
    const db = freshDb();
    call(db);
    allBooks(db, 2027, 4000);
    expect(review(db)).toMatchObject({ suggestedHit: 1 });
    db.prepare("UPDATE ledger_entries SET is_active = 0 WHERE property_id = 'p2'").run();
    books(db, 'p2', 2027, 100);
    expect(review(db)).toMatchObject({ suggestedHit: 0 });
  });
});

describe('no suggestion without a fair, complete comparison', () => {
  /** Listed with no suggestion once a later year shows the grading year is over. */
  const afterYear = (db: WarehouseDb): SellReview => {
    expect(review(db)).toBeNull();
    books(db, 'p5', 2028, 8000);
    const r = review(db)!;
    expect(r.suggestedHit).toBeNull();
    return r;
  };
  const without = (id: string, year = 2027): WarehouseDb => {
    const db = freshDb();
    call(db);
    for (const [p, noi] of [['p1', 1000], ['p2', 5000], ['p3', 6000], ['p4', 7000], ['p5', 8000]] as const) {
      if (p !== id) books(db, p, year, noi);
    }
    return db;
  };

  it('a missing peer holds the call, then is named, then the suggestion returns with its books', () => {
    const db = without('p3');
    set(db, 'p3', "acquisition_date = '2020-01-01'");
    expect(afterYear(db).problems).toEqual(['p3: no full-year 2027 books']);
    books(db, 'p3', 2027, 100);
    expect(review(db)).toMatchObject({ suggestedHit: 0, problems: [] });
  });

  for (const [name, opts] of [
    ['a part-year file on another basis', { grain: 'ytd', basis: 'accrual', end: '06-30' }],
    ['a half-year file named as a full year', { end: '06-30' }],
  ] as const) {
    it(`${name} is not a peer's full-year books`, () => {
      const db = without('p3');
      books(db, 'p3', 2027, 500, opts);
      expect(afterYear(db).problems).toEqual(['p3: no full-year 2027 books']);
    });
  }

  it('a peer sold before its books arrived is named; one gone before the year is not waited for', () => {
    const db = without('p3');
    books(db, 'p3', 2026, 6000);
    set(db, 'p3', "ownership_status = 'sold'");
    expect(afterYear(db).problems).toEqual(['p3: no full-year 2027 books (no longer owned)']);

    const gone = without('p3');
    books(gone, 'p3', 2026, 6000, { end: '08-31' });
    set(gone, 'p3', "ownership_status = 'sold'");
    expect(review(gone)).toMatchObject({ suggestedHit: 1 });
  });

  it('peer books with no basis, or no square footage, are named', () => {
    const noBasis = without('p3');
    books(noBasis, 'p3', 2027, 6000, { basis: 'unknown' });
    expect(afterYear(noBasis).problems).toEqual(['p3: its 2027 books do not say cash or accrual']);
    const noSf = without('');
    set(noSf, 'p3', 'rentable_sf = NULL');
    expect(afterYear(noSf).problems).toEqual(['p3: no square footage on file']);
  });

  it('a building with no books and no purchase date is named; a lease-run one is not expected to have any', () => {
    const db = without('');
    addProperty(db, 'new');
    set(db, 'new', "financial_mode = 'lease-run'");
    expect(review(db)).toMatchObject({ suggestedHit: 1 });
    set(db, 'new', "financial_mode = 'pnl'");
    expect(afterYear(db).problems).toEqual(['new: no full-year 2027 books, and no purchase date on file']);
    books(db, 'new', 2028, 100); // first books are later: it joined later
    expect(review(db)).toMatchObject({ suggestedHit: 1 });
  });

  it('its own second year missing: the third year is never used instead', () => {
    const db = without('p1');
    books(db, 'p1', 2028, 1000);
    expect(review(db)).toMatchObject({ suggestedHit: null, noiPerSf: null, peers: [], problems: ['p1: no full-year 2027 books'] });
  });

  it('the property itself sold, or bought after the year began, has no provable full year', () => {
    const db = without('');
    set(db, 'p1', "ownership_status = 'sold'");
    expect(review(db)).toMatchObject({ suggestedHit: null, problems: ['p1: no longer owned, so its 2027 books may cover part of the year'] });
    set(db, 'p1', "ownership_status = 'active', acquisition_date = '2027-02-01'");
    expect(review(db)).toMatchObject({ suggestedHit: null, problems: ['p1: bought 2027-02-01, after 2027 began'] });
  });

  it('a purchase date that cannot be read is named, for the property or a peer', () => {
    for (const date of ['06/15/2027', '2027', 'June 2027', '2027-13-01', '2027-6-15']) {
      const peer = without('');
      set(peer, 'p3', `acquisition_date = '${date}'`);
      expect(afterYear(peer).problems).toEqual([`p3: purchase date "${date}" is not a full date`]);
      const own = without('');
      set(own, 'p1', `acquisition_date = '${date}'`);
      expect(review(own)).toMatchObject({ suggestedHit: null, problems: [`p1: purchase date "${date}" is not a full date`] });
    }
    for (const date of ['', '2020-01-01', '2020-01-01T00:00:00Z']) {
      const db = without('');
      set(db, 'p3', `acquisition_date = '${date}'`);
      expect(review(db)).toMatchObject({ suggestedHit: 1, problems: [] });
    }
  });

  it('its own books with no basis or square footage, or too few peers', () => {
    const noBasis = without('p1');
    books(noBasis, 'p1', 2027, 1000, { basis: 'unknown' });
    expect(review(noBasis)).toMatchObject({ suggestedHit: null, problems: ['p1: its 2027 books do not say cash or accrual'] });
    const noSf = without('');
    set(noSf, 'p1', 'rentable_sf = NULL');
    expect(review(noSf)).toMatchObject({ suggestedHit: null, problems: ['p1: no square footage on file'] });
    const small = freshDb(['p1', 'p2']);
    call(small);
    books(small, 'p1', 2027, 1000);
    books(small, 'p2', 2027, 5000);
    expect(review(small)).toMatchObject({ suggestedHit: null, problems: ['only 2 comparable properties on cash books'] });
  });

  it('the order files arrive in does not matter', () => {
    const files: Array<[string, number, string]> = [
      ['p1', 3000, 'cash'], ['p2', 5000, 'cash'], ['p3', 6000, 'cash'], ['p4', 900, 'cash'], ['p5', 950, 'accrual'],
    ];
    const run = (order: number[]): string => {
      const db = freshDb();
      call(db);
      for (const id of ['p4', 'p5']) books(db, id, 2026, 4000, { basis: 'accrual' });
      for (const i of order) books(db, files[i]![0], 2027, files[i]![1], { basis: files[i]![2] });
      return JSON.stringify(review(db));
    };
    const seen = new Set([[0, 1, 2, 3, 4], [4, 3, 2, 1, 0], [2, 0, 4, 1, 3]].map(run));
    expect(seen.size).toBe(1);
    expect(JSON.parse([...seen][0]!)).toMatchObject({ suggestedHit: 0 });
  });
});

describe('a Sell counts once per property per year', () => {
  it('the two engines and re-logged copies are one entry; grading any record settles all', () => {
    const db = freshDb();
    const older = call(db, { iv: IVS[0] });
    const newer = call(db, { iv: IVS[1] });
    const score = call(db, { kind: 'capital-action' });
    allBooks(db, 2027, 1000);
    expect(calibrationPending(db).map((r) => r.id)).toEqual([newer]);
    const grade = (id: number, hit: 0 | 1) => resolveManualOutcome(db, { calibrationId: id, outcomePeriod: '2027', hit });
    expect(grade(score, 1)).toMatchObject({ ok: true });
    expect(calibrationPending(db)).toEqual([]);
    expect(calibrationLog(db, { status: 'open' })).toEqual([]);
    expect(calibrationLog(db).find((r) => r.id === older)).toMatchObject({ resolved: true, resolvedByVerdictId: score, hit: null });
    expect(grade(newer, 0)).toMatchObject({ ok: true, superseded: true });
    expect(graded(db)).toMatchObject([{ calibration_id: newer, hit: 0 }]);
    expect(calibrationReport(db)).toMatchObject({ totalVerdicts: 3, scoreableVerdicts: 1, overallHitRate: 0 });
  });

  it('two hand grades left on one call from before become one, the newest', () => {
    const db = freshDb();
    const a = call(db);
    const b = call(db, { kind: 'capital-action' });
    const ins = db.prepare(`INSERT INTO calibration_outcome (calibration_id, outcome_period, hit, resolved_by, resolution_basis, is_resolution)
      VALUES (?, '2026', ?, 'manual:test', 'analyst-judgment', 1)`);
    ins.run(b, 1);
    ins.run(a, 0);
    resolveDueOutcomes(db);
    expect(graded(db)).toMatchObject([{ calibration_id: a, hit: 0 }]);
  });

  it('separate years and separate properties are separate calls', () => {
    const db = freshDb();
    call(db, { asOf: '2025' });
    call(db, { asOf: '2026' });
    call(db, { asOf: '2025', subject: 'p2' });
    allBooks(db, 2027, 1000);
    allBooks(db, 2028, 1000);
    expect(calibrationPending(db).map((r) => [r.subjectId, r.sellReview?.year])).toEqual([['p2', '2027'], ['p1', '2028'], ['p1', '2027']]);
  });

  it('a due Sell is not pushed off the pending list by thousands of newer rows', () => {
    const db = freshDb();
    const id = call(db);
    allBooks(db, 2027, 1000);
    const ins = db.prepare(`INSERT INTO calibration_verdict (subject_kind, subject_id, verdict_kind, verdict_engine,
      predicted_band, as_of_period, horizon_periods, inputs_version, emitted_by, dedup_key)
      VALUES ('property', 'p3', 'anomaly', 'anomalies', 'low:x', '2027', 1, ?, 'test', ?)`);
    db.transaction(() => { for (let i = 0; i < 2100; i++) ins.run(IVS[0], `k${i}`); })();
    expect(calibrationPending(db).map((r) => r.id)).toEqual([id]);
  });
});

describe('the report does not mix units', () => {
  it('a graded Sell feeds neither the bias figure nor NOI-direction accuracy', () => {
    const db = freshDb();
    const id = call(db, { value: 0.05 });
    resolveManualOutcome(db, { calibrationId: id, outcomePeriod: '2027', hit: 1, realizedValue: 4.2, realizedUnit: 'usd-per-sf' });
    expect(calibrationReport(db).byKind[0]).toMatchObject({
      scoreable: 1, hits: 1, meanSignedError: null, directionalScoreable: 0, directionalAccuracy: null,
    });
  });
});
