// @vitest-environment node
// The arrears request body. Its as-of date decides whether a later report may replace the balance, so a date
// that is not a real day is refused here (400), before anything is saved.
import { describe, expect, it } from 'vitest';
import { TenantArrearsInput } from '../../src/contracts/index';

const parse = (extra: Record<string, unknown>) => TenantArrearsInput.safeParse({ leaseId: 'l1', arrears: { d30: 5, ...extra } });

describe('TenantArrearsInput as-of date', () => {
  it.each(['45000', 45000, 1e15, '10/13/20260', '+020260-10-13T00:00:00.000Z', '2026-02-31', '2026-02-31T00:00:00.000Z', '2/30/2026', '0026-10-13', '2026-10-13T23:30', '2026-10-13T23:30:00-05:00', '2026-10-13T24:00:00Z', '2099-12-31', '12/31/2099', 'junk 5', '', true, {}, []])(
    'refuses %j',
    (asOfDate) => {
      expect(parse({ asOfDate }).success).toBe(false);
    },
  );

  it.each([
    ['2026-10-13', '2026-10-13T00:00:00.000Z'],
    ['10/13/2026', '2026-10-13T00:00:00.000Z'],
    ['2026-10-13T00:00:00.000Z', '2026-10-13T00:00:00.000Z'],
    ['2024-02-29', '2024-02-29T00:00:00.000Z'],
  ])('reads %s as that day', (asOfDate, iso) => {
    const r = parse({ asOfDate });
    if (!r.success) throw r.error;
    expect(r.data.arrears.asOfDate).toEqual(new Date(iso));
  });

  it('keeps a null date, and adds no date or file to a balance sent without them', () => {
    expect(parse({ asOfDate: null }).data!.arrears).toEqual({ d30: 5, d60: 0, d90: 0, d90plus: 0, asOfDate: null });
    expect(Object.keys(parse({}).data!.arrears)).toEqual(['d30', 'd60', 'd90', 'd90plus']);
  });
});
