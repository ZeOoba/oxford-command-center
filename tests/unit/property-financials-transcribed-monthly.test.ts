// @vitest-environment node
//
// tests/unit/property-financials-transcribed-monthly.test.ts — config/transcribed-monthly.csv
// (dataset v07 port, 2026-11-30): hand-normalised monthly rows for monthly-kind entities whose only
// monthly source is a transcribed QuickBooks screenshot (2203-2207 Northwood, 1851 South Club Solar).
// A FALLBACK, all-or-nothing per entity: appended when no parsed PM rows exist for the entity,
// superseded when parsed rows cover EVERY transcribed month, and refused (the refresh fails) when the
// parsed rows cover only part of the transcript — a silent partial swap would drop history. Duplicate
// rows, entities outside the registry, annual-kind entities and non-month periods are refused too.
// checkTranscribedProvenance then keeps the registry's "transcribed" wording (which drives the
// scorecard label and the lever base) equal to what the rows actually are.
import { describe, expect, it } from 'vitest';
import type { MonthlyLongRow } from '@analytics/property-financials/aggregate';
import { checkTranscribedProvenance, mergeTranscribedMonthly, TRANSCRIBED_ACCOUNT_SUFFIX } from '@analytics/property-financials/normalize';

const KINDS = { 'Parsed Co': 'monthly', 'Screenshot Co': 'monthly', 'Annual Co': 'annual' } as const;

const row = (entity: string, period: string, amount = 100, account = `Base rent${TRANSCRIBED_ACCOUNT_SUFFIX}`): MonthlyLongRow => ({
  entity,
  period,
  line_type: 'rev',
  category: 'Base rent',
  source_account: account,
  amount_usd: amount,
});
const parsedRow = (entity: string, period: string) => row(entity, period, 1, 'Rent Income');

describe('mergeTranscribedMonthly', () => {
  it('appends rows for an entity with no parsed monthly rows', () => {
    const parsed = [parsedRow('Parsed Co', '2026-01')];
    const r = mergeTranscribedMonthly(parsed, [row('Screenshot Co', '2026-01', 5), row('Screenshot Co', '2026-02', 6)], KINDS);
    expect(r.rows).toHaveLength(3);
    expect(r.appended).toEqual([{ entity: 'Screenshot Co', rows: 2 }]);
    expect(r.superseded).toEqual([]);
  });

  it('supersedes (and reports) a transcript whose every month the parsed exports cover — parsed data wins', () => {
    const parsed = [parsedRow('Parsed Co', '2026-01'), parsedRow('Parsed Co', '2026-02')];
    const r = mergeTranscribedMonthly(parsed, [row('Parsed Co', '2026-01', 999), row('Parsed Co', '2026-02', 999)], KINDS);
    expect(r.rows).toEqual(parsed);
    expect(r.appended).toEqual([]);
    expect(r.superseded).toEqual(['Parsed Co']);
  });

  it('REFUSES partial coverage: parsed rows for some transcribed months must not silently drop the rest', () => {
    const parsed = [parsedRow('Screenshot Co', '2026-01')];
    const transcribed = [row('Screenshot Co', '2025-12'), row('Screenshot Co', '2026-01'), row('Screenshot Co', '2026-02')];
    expect(() => mergeTranscribedMonthly(parsed, transcribed, KINDS)).toThrow(/cover 1 of 3 transcribed months/);
  });

  it('REFUSES parsed months outside the transcript beside it (mixed provenance is never merged silently)', () => {
    expect(() => mergeTranscribedMonthly([parsedRow('Screenshot Co', '2026-10')], [row('Screenshot Co', '2026-01')], KINDS)).toThrow(/cover 0 of 1/);
  });

  it('an annual period row in the parsed set does not count as monthly coverage', () => {
    const r = mergeTranscribedMonthly([parsedRow('Screenshot Co', '2025-FY')], [row('Screenshot Co', '2025-01')], KINDS);
    expect(r.appended).toEqual([{ entity: 'Screenshot Co', rows: 1 }]);
  });

  it('refuses an entity outside the registry, an annual-kind entity, a non-month period or a duplicate row', () => {
    expect(() => mergeTranscribedMonthly([], [row('Nobody', '2026-01')], KINDS)).toThrow(/not in the entity registry/);
    expect(() => mergeTranscribedMonthly([], [row('Annual Co', '2026-01')], KINDS)).toThrow(/not kind=monthly/);
    expect(() => mergeTranscribedMonthly([], [row('Screenshot Co', '2026-FY')], KINDS)).toThrow(/YYYY-MM/);
    expect(() => mergeTranscribedMonthly([], [row('Screenshot Co', '2026-03', 5), row('Screenshot Co', '2026-03', 7)], KINDS)).toThrow(/duplicate row/);
  });

  it('is a no-op with no transcribed rows', () => {
    const parsed = [parsedRow('Parsed Co', '2026-01')];
    expect(mergeTranscribedMonthly(parsed, [], KINDS)).toEqual({ rows: parsed, appended: [], superseded: [] });
  });
});

describe('checkTranscribedProvenance', () => {
  const reg = (source: string) => ({ entities: [{ id: 'Screenshot Co', kind: 'monthly' as const, source }] });

  it('passes when the registry says transcribed and every monthly row is transcribed (and the converse)', () => {
    expect(() => checkTranscribedProvenance([row('Screenshot Co', '2026-01')], reg('QuickBooks monthly P&L, transcribed from a screenshot'))).not.toThrow();
    expect(() => checkTranscribedProvenance([parsedRow('Screenshot Co', '2026-01')], reg('PM monthly exports'))).not.toThrow();
  });

  it('throws when a PM export superseded the transcript but the registry still says transcribed', () => {
    expect(() => checkTranscribedProvenance([parsedRow('Screenshot Co', '2026-01')], reg('QuickBooks monthly P&L, transcribed'))).toThrow(/says transcribed/);
  });

  it('throws when transcribed rows feed an entity whose registry source does not say so', () => {
    expect(() => checkTranscribedProvenance([row('Screenshot Co', '2026-01')], reg('PM monthly exports'))).toThrow(/does not say transcribed/);
  });

  it('ignores annual period rows', () => {
    expect(() => checkTranscribedProvenance([parsedRow('Screenshot Co', '2025-FY'), row('Screenshot Co', '2026-01')], reg('transcribed'))).not.toThrow();
  });
});
