// @vitest-environment node
//
// server/ai/confidential-street.ts. Pairs come from the 2026-12-24 second and third reviews; all names are synthetic.
import { describe, expect, it } from 'vitest';
import type { PortfolioSnapshot } from '../../src/contracts/index';
import { addressTouchesConfidential, bareDealName, proseTouchesConfidential } from '../../server/ai/confidential-street';

const snap = (location: string | null, over: Record<string, unknown> = {}): PortfolioSnapshot =>
  ({ deals: [{ id: 'k', name: 'Project Kestrel', shortName: null, location, confidential: true, ...over }] }) as unknown as PortfolioSnapshot;

describe('address fields: hidden however either side is written', () => {
  it.each([
    ['29000 US Highway 50, Testville, MD', '29000 US HWY 50'], ['29000 Highway 50', '29000 US HWY 50'],
    ['960 State Route 35', '960 SR 35'], ['960 County Road 35', '960 CR 35'],
    ['100 5th Ave', '100 FIFTH AVE'], ['100 5th Ave', '100 E 5 AVE'],
    ['4410 Sample Rd', '4410B SAMPLE RD'], ['4410 Sample Rd', '4410-A SAMPLE RD'], ['4410 Sample Rd', '04410 SAMPLE RD'],
    ['4410 Sample Rd', '4400-4420 SAMPLE RD'], ['4400-4410 Sample Rd', '4406 SAMPLE RD'], ['4410 and 4420 Sample Rd', '4410 SAMPLE RD'],
    ['4410 Suite B Sample Rd', '4410 SAMPLE RD'], ['4410 Saint Clair Ave', '4410 ST CLAIR AVE'], ['4410 Mount Sample Rd', '4410 MT SAMPLE RD'],
    ['4410 Red Branch Rd', '4410 REDBRANCH RD'], ['4410 Peña Rd', '4410 PENA RD'], ['Peña Road Portfolio', '9 PENA RD'],
    ['4410 North Ave', '4410 NORTH AVENUE'], ['North Ave Portfolio', '77 NORTH AVENUE'], ['Portfolio 2 - Sample Street', '77 SAMPLE ST'],
    ['3 buildings on Sample Road', '77 SAMPLE RD'], ["12 O'Sample Rd", '12 OSAMPLE RD'], ['44-10 Sample Rd', '4410 SAMPLE RD'],
    ['One Sample Plaza', '1 SAMPLE PLZ'], ['4410 Sam\u200bple Rd', '7 SAMPLE RD'], ['Sample Loop', '8 SAMPLE LOOP'],
    ['5th Ave and 9th St', '100 9TH ST'], ['Park Avenue Portfolio', '77 PARK AVE'],
    ['Old National Highway, Exampleville, OH', '77 OLD NATIONAL HWY'], ['Broadway, Exampleville', '4410 BROADWAY'], ['Birch Bend, Exampleville, OH', '4 BIRCH BEND'],
    ['Birch & Sample Rds, Exampleville', '4410 SAMPLE RD'], ['4 US Highway 9, Exampleville', '4 US HWY 9'], ['US Highway 9, Exampleville', '77 US HWY 9'],
    ['4410 Sample Rd Exampleville OH 43215', '4410 SAMPLE RD'], ['4410 Sample Way Birch Ln OH 43215', '9 BIRCH LN'], ['4410 Sample Rd, Exampleville, OH 43215, USA', '4410 SAMPLE RD'], ['Exampleville, OH - 4410 Sample Rd', '4410 SAMPLE RD'],
    ['12 Red Branch Rd', 'ins-9redbranch-prop'], ['9 Redbranch Rd', '7 RED BRANCH RD'], ['8 Broadway', '8 N BROADWAY'],
  ])('%s hides %s', (location, parcel) => {
    expect(addressTouchesConfidential(parcel, snap(location))).toBe(true);
  });

  it('leaves other streets in the same town, and every row when nothing is confidential', () => {
    const s = snap('4410 Sample Rd, Exampleville, OH 43215');
    for (const a of ['77 OTHER ST', '12 OTHER ST EXAMPLEVILLE OH 43215', '9 US HWY 12']) expect(addressTouchesConfidential(a, s)).toBe(false);
    expect(addressTouchesConfidential('4410 SAMPLE RD', snap('4410 Sample Rd', { confidential: false }))).toBe(false);
    expect(addressTouchesConfidential('77 OTHER ST', snap('Exampleville, OH'))).toBe(false); // a town is not an address
    expect(addressTouchesConfidential(null, s)).toBe(false);
  });

  it.each([
    ['Kestrel — Exampleville, OH', '4410 Sample Rd, Exampleville, OH', 'Public Flex — Exampleville, OH'],
    ['Kestrel, Exampleville, OH', '4410 Sample Rd', '77 OTHER ST EXAMPLEVILLE'],
    ['Kestrel — Exampleville, OH 43215 (Test County)', '4410 Sample Rd', '77 OTHER ST EXAMPLEVILLE 43215'],
    ['Kestrel', '4410 Sample Rd, Exampleville, OH 43215, USA', '9 OTHER ST EXAMPLEVILLE 43215'],
    ['Kestrel', '4410 Sample Rd Exampleville OH 43215', '77 OTHER ST EXAMPLEVILLE'],
    ['Kestrel', 'Exampleville, Test County, OH', '77 OTHER ST EXAMPLEVILLE'],
    ['Kestrel', 'Exampleville, Ohio', '77 OTHER ST EXAMPLEVILLE'],
  ])('%s at %s does not hide another property in the same town', (name, location, other) => {
    expect(addressTouchesConfidential(other, snap(location, { name }))).toBe(false);
    expect(proseTouchesConfidential('Exampleville property tax office', snap(location, { name }))).toBe(false);
  });

  it('a street written only in the deal name still hides, even inside the locality tail', () => {
    for (const name of ['4410 Sample Rd — Exampleville, OH', 'Exampleville — 4410 Sample Rd, OH', '4410 Sample Rd, Exampleville, OH']) {
      expect(addressTouchesConfidential('4410 SAMPLE RD', snap(null, { name }))).toBe(true);
    }
  });

  it('stays fast on padded text', () => {
    const pad = `Sample${' '.repeat(100_000)}x`;
    const t0 = performance.now();
    addressTouchesConfidential('1 X ST', snap(pad, { name: pad }));
    expect(performance.now() - t0).toBeLessThan(2_000);
  });
});

describe('bareDealName', () => {
  it.each([
    ['Kestrel Center — Exampleville, OH', 'Kestrel Center'], ['Kestrel Center - St. Example, MO 63101', 'Kestrel Center'], ['Kestrel, Exampleville, Ohio', 'Kestrel'],
    ['Kestrel Center', 'Kestrel Center'], ['Exampleville — 4410 Sample Rd, OH', 'Exampleville — 4410 Sample Rd, OH'], ['Holdings, Kestrel, LP', 'Holdings, Kestrel, LP'],
  ])('%s -> %s', (name, bare) => expect(bareDealName(name)).toBe(bare));
});

describe('prose', () => {
  const s = snap('4410 Sample Rd, Exampleville, OH');
  it.each(['Bundle price with 4410 Sample Rd', 'Same roof as the Sample building', '10 Alpha Rd / 4410 sample', 'ins-4410sample-prop', 'see Sample Road roof', 'the Sample industrial building', 'Bundle with 4410 Samplerd'])('withholds "%s"', (t) => {
    expect(proseTouchesConfidential(t, s)).toBe(true);
  });
  it.each([
    ['8 Highway 35, Exampleville', 'Bundle with 8 Hwy 35'], ['8 Broadway, Exampleville', 'Unit 2, 8 Broadway'], ['9 Birch Commons, Exampleville', 'Bundle with 9 Birch Commons'],
    ['9 Commerce Park, Exampleville', 'Bundle with 9 Commerce Park'], ['4410 Red Branch Rd', 'Bundle with 4410 Redbranch Rd'], ['9 Red Branch Rd', 'the Redbranch building'],
    ['9 Redbranch Rd', 'the Red Branch building'],
  ])('a deal at %s withholds "%s"', (location, t) => expect(proseTouchesConfidential(t, snap(location))).toBe(true));
  it('a one-digit house number needs its own street or route', () => {
    for (const t of ['8 Highway 350', '18 Highway 35', '8 dock doors', 'Highway 35 frontage']) expect(proseTouchesConfidential(t, snap('8 Highway 35, Exampleville'))).toBe(false);
  });
  it.each(['Sample cores taken from the roof', 'Budget 4410 for sealcoat', 'Exampleville, OH', 'TPO roof, 26,700 SF'])('keeps "%s"', (t) => {
    expect(proseTouchesConfidential(t, s)).toBe(false);
  });
});
