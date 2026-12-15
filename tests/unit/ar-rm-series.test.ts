// Series identity for Rent Manager exports whose filename carries no date (OI-415).
import { describe, it, expect } from 'vitest';
import { coversOnlyPartOfSeries, nameMismatch, provenanceLabel, planRentManagerReports, splitBySeries, type RmReport } from '../../server/ar/rm-report-series';
import { reportSeriesKey } from '../../server/ar/clear-dropped-leases';
import { labelAudience } from '../../server/ar/report-label';
import { SEPICH_PROPERTIES } from './helpers-rm-export';

const asOf = (iso: string): Date => new Date(`${iso}T00:00:00.000Z`);
const label = (file: string, audience: 'all' | 'current', iso: string, properties: readonly string[]): string =>
  provenanceLabel(file, { audience, asOfDate: asOf(iso), properties });

describe('provenanceLabel + reportSeriesKey', () => {
  it('gives two portal exports of the same properties one series, whatever their download timestamps', () => {
    const a = label('Delinquency_202609151855502040.xls', 'all', '2026-09-15', SEPICH_PROPERTIES);
    const b = label('Delinquency_202610131852502490.xls', 'all', '2026-10-13', [...SEPICH_PROPERTIES].reverse());
    expect(a).not.toBe(b);
    expect(reportSeriesKey(a)).toBe(reportSeriesKey(b));
  });
  it('joins the series of the hand-named .xlsx exports already on file', () => {
    const portal = (properties: readonly string[]) => reportSeriesKey(label('Delinquency_202610131852502490.xls', 'all', '2026-10-13', properties));
    expect(portal(SEPICH_PROPERTIES)).toBe(reportSeriesKey('Sepich Portfolio Delinquency 8.21.2026.xlsx'));
    expect(portal(['1100 Rarig Ave'])).toBe(reportSeriesKey('1100 Rarig Delinquency 8.21.2026.xlsx'));
    expect(portal(['3034 Westerville Rd'])).toBe(reportSeriesKey('3034 Westerville Delinquency 8.21.2026.xlsx'));
    expect(portal(['3540 E 5th Ave'])).toBe(reportSeriesKey('3540 E 5th Delinquency 8.21.2026.xlsx'));
    expect(portal(['350 Highway Center'])).toBe(reportSeriesKey('9620 State 350 Delinquency 8.21.2026.xlsx'));
  });
  it('keeps a partial portal export in its known series, and marks it as unable to prove anyone paid', () => {
    const file = 'Delinquency_202610131900000000.xls';
    expect(reportSeriesKey(label(file, 'all', '2026-10-13', SEPICH_PROPERTIES.slice(0, 2)))).toBe(reportSeriesKey('Sepich Portfolio Delinquency 8.21.2026.xlsx'));
    expect(coversOnlyPartOfSeries(file, SEPICH_PROPERTIES.slice(0, 2))).toBe(true);
    expect(coversOnlyPartOfSeries(file, SEPICH_PROPERTIES)).toBe(false);
    expect(coversOnlyPartOfSeries(file, ['10 Sample Rd'])).toBe(false);
    expect(coversOnlyPartOfSeries('Sepich Portfolio Delinquency 9.18.2026.xlsx', SEPICH_PROPERTIES.slice(0, 2))).toBe(false); // a person named it
  });
  it('keeps unlisted property sets apart from each other, and two dates of one set together', () => {
    const key = (iso: string, properties: readonly string[]) => reportSeriesKey(label('Delinquency_202610131900000001.xls', 'all', iso, properties));
    const other = key('2026-10-13', ['10 Sample Rd']);
    expect(new Set([key('2026-10-13', SEPICH_PROPERTIES), key('2026-10-13', ['10 Sample Rd', '1100 Rarig Ave']), other]).size).toBe(3);
    expect(key('2026-11-13', ['10 Sample Rd'])).toBe(other);
  });
  it('keeps the original filename and the audience readable in the label', () => {
    const l = label('Delinquency_202610131852502490.xls', 'all', '2026-10-13', SEPICH_PROPERTIES);
    expect(l).toContain('Delinquency_202610131852502490.xls');
    expect(labelAudience(l)).toBe('all');
    expect(labelAudience(label('Delinquency_202610131853569110.xls', 'current', '2026-10-13', SEPICH_PROPERTIES))).toBe('current');
  });
  it('leaves a dated current-tenants .xlsx name unchanged, and marks a dated all-tenants one without moving its series', () => {
    const name = '10 Sample Delinquency 9.18.2026.xlsx';
    expect(label(name, 'current', '2026-09-18', ['10 Sample Rd'])).toBe(name);
    const marked = label(name, 'all', '2026-09-18', ['10 Sample Rd']);
    expect(labelAudience(marked)).toBe('all');
    expect(reportSeriesKey(marked)).toBe(reportSeriesKey(name));
    expect(labelAudience(name)).toBeNull();
  });
});

describe('planRentManagerReports', () => {
  const r = (tenant: string, d30: number, pastTenant?: true) => ({ tenant, property: '10 Sample Rd', unit: '1', d30, d60: 0, d90: 0, d90plus: 0, ...(pastTenant ? { pastTenant } : {}) });
  const report = (file: string, audience: 'all' | 'current', iso: string, rows: RmReport['rows'], sha = file): RmReport => ({
    file, sha256: sha, label: label(file, audience, iso, ['10 Sample Rd']), audience, asOfDate: asOf(iso), rows,
  });
  const all = report('Delinquency_202610131852502490.xls', 'all', '2026-10-13', [r('Alpha', 100), r('Gone Co', 900, true)]);

  it('keeps one of several byte-identical files, the same one whatever the order', () => {
    const copy = { ...all, file: 'Delinquency_202610131853004900.xls' };
    expect([...planRentManagerReports([all, copy]).keys()]).toEqual([copy.file]);
    expect([...planRentManagerReports([copy, all]).keys()]).toEqual([copy.file]);
  });
  it('drops a same-date current-tenants file whose rows the all-tenants file repeats exactly', () => {
    const cur = report('Delinquency_202610131853569110.xls', 'current', '2026-10-13', [r('Alpha', 100)]);
    expect([...planRentManagerReports([all, cur]).keys()]).toEqual([cur.file]);
  });
  it('keeps both when a same-date pair disagrees, so the conflict reaches a person', () => {
    for (const rows of [[r('Alpha', 101)], [r('Alpha', 100), r('Beta', 5)], [r('Gone Co', 900)], []]) {
      const cur = report('Delinquency_202610131853569110.xls', 'current', '2026-10-13', rows);
      expect(planRentManagerReports([all, cur]).size).toBe(0);
    }
  });
  it('keeps an older report beside a newer one, which may be unable to settle a lease the older one states', () => {
    const older = report('Delinquency_202609151855502040.xls', 'all', '2026-09-15', [r('Alpha', 80)]);
    const newerCurrent = report('Delinquency_202611131853569110.xls', 'current', '2026-11-13', [r('Alpha', 120)]);
    expect(planRentManagerReports([older, all, newerCurrent]).size).toBe(0);
  });
  it('never drops a report of a different series', () => {
    const other: RmReport = { ...report('Delinquency_202609151900000000.xls', 'all', '2026-09-15', [r('Zeta', 5)]), label: label('x.xls', 'all', '2026-09-15', ['99 Other Rd']) };
    expect(planRentManagerReports([all, other]).size).toBe(0);
  });
  it('of two identical files keeps the one whose name carries the report date, not a browser "(1)" copy', () => {
    const named = report('Sample Delinquency 8.21.2026.xlsx', 'current', '2026-08-21', [r('Alpha', 100)], 'same');
    const copy = report('Sample Delinquency 8.21.2026 (1).xlsx', 'current', '2026-08-21', [r('Alpha', 100)], 'same');
    expect([...planRentManagerReports([copy, named]).keys()]).toEqual([copy.file]);
  });
});

describe('splitBySeries', () => {
  const file = 'Delinquency_202610131852502490.xls';
  const row = (property: string | null) => ({ tenant: `T ${property}`, property, d30: 1, d60: 0, d90: 0, d90plus: 0 });
  const parsed = (properties: readonly string[], rows = properties.map(row)) => ({
    rows, asOfDate: asOf('2026-10-13'), audience: 'all' as const, properties: [...properties], subtotalMismatches: [],
    propertyTotalMismatches: [{ property: '1100 Rarig Ave', computedTotal: 1, reportedTotal: 2 }],
  });
  it('gives each known series its properties and every other property its own report', () => {
    const parts = splitBySeries(file, parsed([...SEPICH_PROPERTIES, '1100 Rarig Ave', '10 Sample Rd', '20 Sample Rd']))!;
    expect(parts.map((p) => p.properties)).toEqual([[...SEPICH_PROPERTIES], ['1100 Rarig Ave'], ['10 Sample Rd'], ['20 Sample Rd']]);
    expect(parts.map((p) => p.rows.length)).toEqual([5, 1, 1, 1]);
    expect(parts.map((p) => p.propertyTotalMismatches.length)).toEqual([0, 1, 0, 0]);
  });
  it('leaves a single-series file whole, and refuses a portal row it cannot place', () => {
    expect(splitBySeries(file, parsed(SEPICH_PROPERTIES))).toHaveLength(1);
    expect(splitBySeries(file, parsed(['10 Sample Rd', '1100 Rarig Ave'], [row(null)]))).toBeNull();
  });
  it('never splits a dated hand-named file: one that mixes series is refused instead (round 5)', () => {
    const named = 'All of it 10.13.2026.xlsx';
    expect(splitBySeries(named, parsed(['10 Sample Rd', '1100 Rarig Ave']))).toHaveLength(1);
    expect(nameMismatch(named, ['10 Sample Rd', '1100 Rarig Ave'])).toMatch(/does not match/);
    expect(nameMismatch(named, ['10 Sample Rd', '20 Sample Rd'])).toBeNull(); // no known series: taken at its name
    expect(nameMismatch('Sepich Portfolio Delinquency 10.13.2026.xlsx', SEPICH_PROPERTIES)).toBeNull();
    expect(nameMismatch('October aging 10.13.2026.xlsx', SEPICH_PROPERTIES)).toMatch(/does not match/);
    expect(nameMismatch('Delinquency_202610131852502490.xlsx', ['10 Sample Rd', '1100 Rarig Ave'])).toBeNull(); // portal names are split
    expect(splitBySeries('Delinquency_202610131852502490.xlsx', parsed(['10 Sample Rd', '1100 Rarig Ave']))).toHaveLength(2);
  });
  it('takes the series from the properties when the name has no closing date', () => {
    const series = (name: string, properties: readonly string[]) => reportSeriesKey(label(name, 'all', '2026-10-13', [...properties]));
    const sepich = reportSeriesKey('Sepich Portfolio Delinquency 8.21.2026.xlsx');
    expect(['Sepich Portfolio Delinquency 10.13.2026.xlsx', 'Sepich Portfolio Delinquency 10.13.2026 (1).xlsx'].map((n) => series(n, SEPICH_PROPERTIES))).toEqual([sepich, sepich]);
    expect(series('Sample Delinquency 10.13.2026.xlsx', ['10 Sample Rd'])).toBe(reportSeriesKey('Sample Delinquency 8.21.2026.xlsx'));
  });
});
