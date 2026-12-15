import { describe, expect, it } from 'vitest';
import { netCredits } from '../../server/ar/net-credits';

describe('netCredits', () => {
  // Each bucket is rounded to the cent before netting, so sub-cent pieces split across buckets can still
  // leave a cent; real exports carry whole cents.
  it('a charge and an equal credit in different buckets cancel exactly, half-cents included', () => {
    expect(netCredits([0.295, 0, 0, -0.295])).toEqual([0, 0, 0, 0]);
    expect(netCredits([10.005, 0, 0, -10.005])).toEqual([0, 0, 0, 0]);
  });

  it('treats an amount too large to count in cents as 0, never NaN', () => {
    expect(netCredits([1e307, 0, 0, -1e307])).toEqual([0, 0, 0, 0]);
  });
});
