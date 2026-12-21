// Display-time verdicts for recorded county sales (follow-up to PR 664): a cached comp set must age.
import { describe, expect, it } from 'vitest';
import { CompSet, RecordedCoverage } from '../../src/contracts/comps';
import { displayCoverage, forDisplay, isRecordedCompShown, monthsBack } from '../../src/lib/recorded-coverage';

const fact = (o: Partial<RecordedCoverage> = {}): RecordedCoverage =>
  RecordedCoverage.parse({ county: 'Franklin', status: 'OK', runDate: '2026-12-10', newestSaleDate: null, note: 'Coverage OK.', notes: '', ...o });

describe('displayCoverage', () => {
  it('keeps a fresh OK as OK', () => {
    expect(displayCoverage(fact(), '2026-12-20')).toMatchObject({ status: 'OK', note: 'Coverage OK.' });
  });
  it('turns the SAME stored OK into STALE once today moves past 14 days', () => {
    const stored = fact();
    expect(displayCoverage(stored, '2026-12-24').status).toBe('OK'); // exactly 14 days
    const aged = displayCoverage(stored, '2026-12-25');
    expect(aged.status).toBe('STALE');
    expect(aged.note).toContain('15 days ago');
    expect(stored.status).toBe('OK'); // input untouched
  });
  it('a future-dated OK reads WARN; a future-dated ERROR stays ERROR', () => {
    expect(displayCoverage(fact({ runDate: '2027-01-05' }), '2026-12-20').status).toBe('WARN');
    expect(displayCoverage(fact({ status: 'ERROR', runDate: '2027-01-05', notes: 'feed down' }), '2026-12-20')).toMatchObject({ status: 'ERROR' });
  });
  it('a stale WARN/ERROR keeps its own status and the monitor notes', () => {
    expect(displayCoverage(fact({ status: 'WARN', notes: 'transfer file unavailable', runDate: '2026-10-01' }), '2026-12-20'))
      .toMatchObject({ status: 'WARN', note: expect.stringContaining('transfer file unavailable') });
  });
  it('entries with no run date (NOT MONITORED, server read failure) are returned as stored', () => {
    const nm = RecordedCoverage.parse({ county: 'Columbus OH', status: 'NOT MONITORED', runDate: null, note: 'No county-sales coverage row exists for Columbus OH.' });
    expect(displayCoverage(nm, '2026-12-20')).toEqual(nm);
  });
  it('legacy cached entries (no notes key) parse; a legacy non-OK verdict is shown as stored, a legacy OK ages', () => {
    const legacyStale = RecordedCoverage.parse({ county: 'A', status: 'STALE', runDate: '2026-11-01', newestSaleDate: null, note: 'Coverage last ran 2026-11-01 (40 days ago)...' });
    expect(displayCoverage(legacyStale, '2026-12-20')).toEqual(legacyStale);
    const legacyOk = RecordedCoverage.parse({ county: 'A', status: 'OK', runDate: '2026-11-01', newestSaleDate: null, note: 'Coverage OK.' });
    expect(displayCoverage(legacyOk, '2026-12-20').status).toBe('STALE');
  });
});

describe('isRecordedCompShown / forDisplay', () => {
  const base = { market: null, sf: null, pricePerSf: null, capRate: null, source: 's' };
  const set = CompSet.parse({
    saleComps: [
      { ...base, basis: 'recorded', address: 'fresh', price: 1, date: '2026-12-01' },
      { ...base, basis: 'recorded', address: 'aged', price: 1, date: '2025-06-19' },
      { ...base, basis: 'recorded', address: 'future', price: 1, date: '2026-12-21' },
      { ...base, basis: 'recorded', address: 'noprice', price: null, date: '2026-12-01' },
      { ...base, basis: 'web-researched', address: 'web', price: null, date: null },
    ],
    recordedCoverage: [fact()],
    sourcedAt: '2026-12-11T00:00:00Z',
  });
  it('drops recorded comps that fell out of the 18-month window or are future/unpriced, never web comps', () => {
    expect(forDisplay(set, '2026-12-20').saleComps.map((c) => c.address)).toEqual(['fresh', 'web']);
    expect(forDisplay(set, '2026-12-20').saleComps.length).toBeLessThan(set.saleComps.length);
  });
  it('the same cached set shows a comp on an earlier day that it hides later (window is evaluated at display time)', () => {
    expect(forDisplay(set, '2026-12-20').saleComps.some((c) => c.address === 'aged')).toBe(false);
    expect(forDisplay(set, '2026-12-18').saleComps.some((c) => c.address === 'aged')).toBe(true);
    expect(isRecordedCompShown({ basis: 'recorded', price: 1, date: '2025-06-20' }, '2026-12-20')).toBe(true);
    expect(isRecordedCompShown({ basis: 'recorded', price: 1, date: '2025-06-20' }, '2026-12-21')).toBe(false);
  });
  it('re-derives coverage and does not mutate the cached set', () => {
    expect(forDisplay(set, '2026-12-30').recordedCoverage[0]?.status).toBe('STALE');
    expect(set.recordedCoverage[0]?.status).toBe('OK');
  });
  it('clamps the window at month end', () => {
    expect(monthsBack('2026-08-31', 18)).toBe('2025-02-28');
  });
});

describe('review follow-ups (refute wf_37411ab7-29d lows)', () => {
  it('a stale non-OK row keeps its badge and says how long ago it ran', () => {
    for (const status of ['WARN', 'ERROR', 'NO PUBLIC SALE PRICE'] as const) {
      const out = displayCoverage(fact({ status, notes: 'monitor note', runDate: '2026-06-01' }), '2026-12-21');
      expect(out.status).toBe(status);
      expect(out.note).toContain('203 days ago');
      expect(out.note).toContain('monitor note');
    }
  });
  it('a county feed with no visible recorded comp left stops counting as a source; web sources stay', () => {
    const base = { market: null, sf: null, pricePerSf: null, capRate: null };
    const set = CompSet.parse({
      saleComps: [
        { ...base, basis: 'recorded', address: 'old', price: 1, date: '2025-01-01', source: 'County recorded sale: Alpha (src) [MULTI-PARCEL]' },
        { ...base, basis: 'recorded', address: 'new', price: 1, date: '2026-12-01', source: 'County recorded sale: Beta' },
      ],
      sources: ['web1', 'County recorded sale: Alpha', 'County recorded sale: Beta'],
      sourcedAt: '2026-12-11T00:00:00Z',
    });
    expect(forDisplay(set, '2026-12-21').sources).toEqual(['web1', 'County recorded sale: Beta']);
  });
});
