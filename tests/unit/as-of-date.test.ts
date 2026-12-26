import { describe, expect, it } from 'vitest';
import { isFutureDay, isReportDate } from '../../src/lib/as-of-date';

describe('isFutureDay', () => {
  const day = new Date('2026-12-26T00:00:00Z');
  it('is true until the day has begun somewhere on Earth (UTC+14)', () => {
    expect(isFutureDay(day, Date.parse('2026-12-25T09:59:59Z'))).toBe(true);
    expect(isFutureDay(day, Date.parse('2026-12-25T10:00:00Z'))).toBe(false);
    expect(isFutureDay(day, Date.parse('2027-03-01T00:00:00Z'))).toBe(false);
    const late = new Date('2026-12-26T23:59:59Z'); // a time of day does not change which day it is
    expect(isFutureDay(late, Date.parse('2026-12-25T09:59:59Z'))).toBe(true);
    expect(isFutureDay(late, Date.parse('2026-12-25T10:00:00Z'))).toBe(false);
  });
});

describe('isReportDate', () => {
  it('accepts what a report date can be and refuses the rest', () => {
    const now = Date.parse('2026-12-25T17:00:00Z');
    expect(isReportDate('2026-12-21T00:00:00.000Z', now)).toBe(true);
    for (const v of ['2062-12-21T00:00:00.000Z', '2206-12-21T00:00:00.000Z', '2026-02-31', '', null]) expect(isReportDate(v, now)).toBe(false);
  });
});
