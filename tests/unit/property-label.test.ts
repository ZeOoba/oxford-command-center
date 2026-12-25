import { describe, expect, it } from 'vitest';
import { labelNumberConflicts } from '../../server/warehouse/property-label';

describe('labelNumberConflicts', () => {
  const own = ['3875-3883-e-sample-ave-exampleville-oh', '3875-3883 E Sample Ave', null];
  it.each(['3875 E Sample Ave', '3879 E Sample', '3875-83 E Sample Ave', '3875–3883 E Sample', '#3883 Sample', 'E Sample Ave', '3 buildings, Sample Ave', 'Sample 2019 report'])('%s fits', (label) => {
    expect(labelNumberConflicts(label, own)).toBe(false);
  });
  it.each(['7788 Sample St', '38 Sample Ave', '3885-3890 E Sample Ave', '8 Sample Ave'])('%s is another building', (label) => {
    expect(labelNumberConflicts(label, own)).toBe(true);
  });
  it('a property with no street number of its own conflicts with nothing', () => {
    expect(labelNumberConflicts('2800 Sample Rd', ['sample-portfolio', 'Sample Portfolio', null])).toBe(false);
  });
});
