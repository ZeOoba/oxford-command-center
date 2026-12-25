// @vitest-environment node
//
// server/ai/confidential-street.ts. Pairs come from the 2026-12-24 second, third and fourth reviews; all names are synthetic.
import { describe, expect, it } from 'vitest';
import type { PortfolioSnapshot } from '../../src/contracts/index';
import { addressTouchesConfidential, knownTowns, proseTouchesConfidential, shortDealNames, usesName } from '../../server/ai/confidential-street';

const snap = (location: string | null, over: Record<string, unknown> = {}): PortfolioSnapshot =>
  ({ deals: [{ id: 'k', name: 'Project Kestrel', shortName: null, location, confidential: true, ...over }] }) as unknown as PortfolioSnapshot;

/** Owned property in the town, as the real snapshot has: that, never the confidential deal itself, confirms a town. */
const inTown = (location: string | null, name = 'Project Kestrel'): PortfolioSnapshot =>
  ({ ...snap(location, { name }), properties: [{ id: 'p', name: '9 Owned Way, Exampleville' }, { id: 'q', name: '7 Owned Way, Othertown' }] }) as unknown as PortfolioSnapshot;

describe('address fields: hidden however either side is written', () => {
  it.each([
    ['29000 US Highway 50, Testville, MD', '29000 US HWY 50'], ['29000 Highway 50', '29000 US HWY 50'],
    ['960 State Route 35', '960 SR 35'], ['960 County Road 35', '960 CR 35'],
    ['100 5th Ave', '100 FIFTH AVE'], ['100 5th Ave', '100 E 5 AVE'],
    ['4410 Sample Rd', '4410B SAMPLE RD'], ['4410 Sample Rd', '4410-A SAMPLE RD'], ['4410 Sample Rd', '04410 SAMPLE RD'],
    ['4410 Sample Rd', '4400-4420 SAMPLE RD'], ['4400-4410 Sample Rd', '4406 SAMPLE RD'], ['4410 and 4420 Sample Rd', '4410 SAMPLE RD'],
    ['4410 Suite B Sample Rd', '4410 SAMPLE RD'], ['4410 Saint Clair Ave', '4410 ST CLAIR AVE'], ['4410 Mount Sample Rd', '4410 MT SAMPLE RD'],
    ['4410 Blue Branch Rd', '4410 BLUEBRANCH RD'], ['4410 Peña Rd', '4410 PENA RD'], ['Peña Road Portfolio', '9 PENA RD'],
    ['4410 North Ave', '4410 NORTH AVENUE'], ['North Ave Portfolio', '77 NORTH AVENUE'], ['Portfolio 2 - Sample Street', '77 SAMPLE ST'],
    ['3 buildings on Sample Road', '77 SAMPLE RD'], ["12 O'Sample Rd", '12 OSAMPLE RD'], ['44-10 Sample Rd', '4410 SAMPLE RD'],
    ['One Sample Plaza', '1 SAMPLE PLZ'], ['4410 Sam\u200bple Rd', '7 SAMPLE RD'], ['Sample Loop', '8 SAMPLE LOOP'],
    ['5th Ave and 9th St', '100 9TH ST'], ['Park Avenue Portfolio', '77 PARK AVE'],
    ['State Route 4', '5500 SR 4'], ['County Road 4, Testville, OH', '5500 CR 4'], ['8 State Road 9, Testville, IN', '8 STATE RD 9'], ['Interstate 5', '100 I-5'],
    ['Broadway, Testville, OH', '4410 BROADWAY'], ['Broadway, Testville OH 43215', '100 BROADWAY'], ['Sample Rd, Exampleville, OH 45246 (Test County)', '4410 SAMPLE RD'],
    ['Old National Highway, Exampleville, OH', '77 OLD NATIONAL HWY'], ['Broadway, Exampleville', '4410 BROADWAY'], ['Birch Bend, Exampleville, OH', '4 BIRCH BEND'],
    ['Birch & Sample Rds, Exampleville', '4410 SAMPLE RD'], ['4 US Highway 9, Exampleville', '4 US HWY 9'], ['US Highway 9, Exampleville', '77 US HWY 9'],
    ['4410 Sample Rd Exampleville OH 43215', '4410 SAMPLE RD'], ['4410 Sample Way Birch Ln OH 43215', '9 BIRCH LN'], ['4410 Sample Rd, Exampleville, OH 43215, USA', '4410 SAMPLE RD'], ['Exampleville, OH - 4410 Sample Rd', '4410 SAMPLE RD'],
    ['12 Blue Branch Rd', 'ins-9bluebranch-prop'], ['9 Bluebranch Rd', '7 BLUE BRANCH RD'], ['8 Broadway', '8 N BROADWAY'],
    ['Broadway, OH', 'Broadway roof'], ['Broadway', 'Broadway roof'], ['Broadway - Testville, OH', 'Broadway roof'], ['Broadway\nTestville, OH', 'Broadway roof'], ['Broadway Testville OH 43000', 'Broadway roof'],
  ])('%s hides %s', (location, parcel) => {
    expect(addressTouchesConfidential(parcel, snap(location))).toBe(true);
  });

  it('leaves other streets in the same town, and every row when nothing is confidential', () => {
    const s = inTown('4410 Sample Rd, Exampleville, OH 43215');
    for (const a of ['77 OTHER ST', '12 OTHER ST EXAMPLEVILLE OH 43215', '9 US HWY 12']) expect(addressTouchesConfidential(a, s)).toBe(false);
    expect(addressTouchesConfidential('4410 SAMPLE RD', snap('4410 Sample Rd', { confidential: false }))).toBe(false);
    expect(addressTouchesConfidential('77 OTHER ST', inTown('Exampleville, OH'))).toBe(false); // a town is not an address
    expect(addressTouchesConfidential('9 E 15TH AVE', snap('3500 E 5th Ave'))).toBe(false);
    expect(addressTouchesConfidential('5500 CR 5', snap('County Road 4, Testville, OH'))).toBe(false);
    expect(addressTouchesConfidential(null, s)).toBe(false);
  });

  it.each([
    ['Kestrel — Exampleville, OH', '4410 Sample Rd', '77 OTHER ST EXAMPLEVILLE'], ['Kestrel, Exampleville OH', null, '77 OTHER ST EXAMPLEVILLE'],
    ['Kestrel — Exampleville, OH 43215 (Test County)', '4410 Sample Rd', '77 OTHER ST EXAMPLEVILLE 43215'],
    ['Kestrel', '4410 Sample Rd, Exampleville, OH 43215, USA', '9 OTHER ST EXAMPLEVILLE 43215'],
    ['Kestrel', 'Exampleville, OH, Test County', '77 OTHER ST EXAMPLEVILLE'], ['Kestrel', 'Exampleville, Test Township, OH', '77 OTHER ST EXAMPLEVILLE'],
    ['Kestrel', 'Exampleville, OH; Othertown, OH', '77 OTHER ST OTHERTOWN'], ['Kestrel', 'Exampleville, Ohio', '77 OTHER ST EXAMPLEVILLE'],
  ])('%s at %s does not hide another property in a confirmed town', (name, location, other) => {
    expect(addressTouchesConfidential(other, inTown(location, name))).toBe(false);
    expect(proseTouchesConfidential('Exampleville property tax office', inTown(location, name))).toBe(false);
  });

  it('a public deal titled with the town confirms it; the confidential title alone does not', () => {
    const s = snap(null, { name: 'Kestrel — Exampleville, OH' });
    expect(addressTouchesConfidential('Public Flex — Exampleville, OH', s)).toBe(true); // hides when unsure
    s.deals.push({ ...s.deals[0]!, id: 'p', name: 'Public Flex — Exampleville, OH', confidential: false });
    expect(addressTouchesConfidential('Public Flex — Exampleville, OH', s)).toBe(false);
  });

  it.each([
    ['X', 'Exampleville, OH (4410 Sample Rd)', '4410 SAMPLE RD'], ['Zephyr — Exampleville, OH (fka Kestrel)', null, '10 KESTREL DR'],
    ['Exampleville — Kestrel Center, OH', null, '10 KESTREL DR'], ['Exampleville - Broadway, OH', null, '4410 BROADWAY'], ['Birch Holdings, Kestrel, Co.', null, '10 KESTREL DR'],
    ['X', '4410 E 5th, Exampleville, OH', '4420 E 5TH AVE'], ['X', '8 5th Ave, Exampleville', '8 5TH'], ['X', '5th & Sample, Exampleville', '8 E 5TH AVE'],
    ['X', '4410 North St Clair Exampleville OH 43215', '4420 ST CLAIR AVE'], ['X', '4410 Sample Rd and Broadway Exampleville OH 43215', '77 BROADWAY'],
    ['X', 'Lot 5, Broadway, Exampleville, OH', '4410 BROADWAY'], ['Exampleville Flex', null, '10 EXAMPLEVILLE RD'], ['Exampleville — Othertown, OH', 'Othertown, OH', '10 EXAMPLEVILLE RD'],
    ['Kestrel Yard — Exampleville, OH', '4410 Sample Rd (Kestrel Yard)', '10 KESTREL DR'], ['Kestrel', '4410 Sample Rd - Kestrel', '10 KESTREL DR'], ['Kestrel Township — Exampleville, OH', null, '10 KESTREL DR'],
  ])('%s at %s still hides %s when the town is confirmed', (name, location, parcel) => {
    expect(addressTouchesConfidential(parcel, inTown(location, name))).toBe(true);
  });

  it('a street written only in the deal name still hides, even inside the locality tail', () => {
    for (const name of ['4410 Sample Rd — Exampleville, OH', 'Exampleville — 4410 Sample Rd, OH', '4410 Sample Rd, Exampleville, OH']) {
      expect(addressTouchesConfidential('4410 SAMPLE RD', snap(null, { name }))).toBe(true);
    }
  });

  it('stays fast on long text', () => {
    for (const long of [`Sample${' '.repeat(100_000)}x`, `${'12 docks and 40 spaces per tenant '.repeat(1_000)}! OH 43215`]) {
      const t0 = performance.now();
      addressTouchesConfidential('1 X ST', snap(long, { name: long }));
      expect(performance.now() - t0).toBeLessThan(2_000);
    }
  });
});

describe('shortDealNames', () => {
  const towns = knownTowns({ properties: [{ name: '9 Owned Way, Exampleville' }], deals: [] } as unknown as PortfolioSnapshot);
  it.each([
    'Kestrel Center — Exampleville, OH', 'Kestrel Center, Exampleville, Ohio', 'Kestrel Center, Exampleville OH', 'Kestrel Center — Exampleville OH', 'Kestrel Center — Exampleville',
    'Kestrel Center (Exampleville, OH)', 'Kestrel Center | Exampleville, OH', 'Kestrel Center—Exampleville, OH', 'Kestrel Center – Exampleville, OH – 42,000 SF',
    'Kestrel Center - St. Example, MO 63101', 'Exampleville — Kestrel Center, OH', 'Kestrel Center, 4410 Sample Rd, Exampleville, OH', 'Kestrel Center: Exampleville, OH', 'Kestrel Center / Exampleville, OH',
    'Exampleville — Kestrel Center', 'Project Kestrel Center',
  ])('%s is also called Kestrel Center', (name) => expect(shortDealNames(name, towns)).toEqual(['Kestrel Center']));

  it.each(['Industrial — Exampleville, OH', 'Flex Portfolio, Exampleville, OH', 'Portfolio, Sample, Ohio', 'Kestrel Center'])('%s adds no term', (name) => {
    expect(shortDealNames(name, towns)).toEqual([]);
  });
  it.each([
    ['4410 Sample Rd — Kestrel', 'Kestrel'], ['4410 Sample Rd — Kestrel, OH', 'Kestrel'], ['Exampleville — Kestrel, OH', 'Kestrel'], ['Kestrel LLC — Exampleville, OH', 'Kestrel'], ['Project Kestrel', 'Kestrel'],
    ['Kestrel Township — Exampleville, OH', 'Kestrel Township'],
  ])('%s is also called %s', (name, term) => expect(shortDealNames(name, towns)).toContain(term));
  it('a name made only of common property words is kept as a whole phrase, unless it only says what kind of property it is', () => {
    for (const n of ['Southwest Business Park', 'Park Center', 'Industrial Way Flex']) {
      expect(shortDealNames(`${n} — Exampleville, OH`, towns)).toEqual([n]);
      expect(usesName(`Price of ${n}?`, [n])).toBe(true);
      expect(usesName('The business park on the southwest side has a center', [n])).toBe(false);
    }
    for (const n of ['Distribution Center', 'Industrial Portfolio', 'Business Park', 'Industrial Flex Building']) expect(shortDealNames(`${n} — Exampleville, OH`, towns)).toEqual([]);
  });
  it('initials and number names match exactly, in capitals when they are two characters', () => {
    expect(shortDealNames('GE — Exampleville, OH', towns)).toEqual(['GE']);
    for (const t of ['the GE deal', 'GE: hold']) expect(usesName(t, ['GE'])).toBe(true);
    for (const t of ['ge neva', 'MERGE', 'GEN set']) expect(usesName(t, ['GE'])).toBe(false);
    for (const n of ['OH — Exampleville', '410 — Exampleville, OH', 'A — Exampleville, OH']) expect(shortDealNames(n, towns)).toEqual([]);
  });
  it('short names match as whole words', () => {
    for (const t of ['Waiting on Kestrel LOI', "Kestrel's roof", 'kestrel_LOI.pdf']) expect(usesName(t, ['Kestrel'])).toBe(true);
    expect(usesName('KestrelCenter LOI', ['Kestrel Center'])).toBe(true);
    for (const t of ['petty cash', 'Current lease']) expect(usesName(t, ['Ash', 'Rent'])).toBe(false);
  });
  it('keeps a former name', () => expect(shortDealNames('Zephyr — Exampleville, OH (fka Kestrel)', towns)).toEqual(['Zephyr', 'Kestrel']));
});

describe('several deals at once', () => {
  it.each([
    ['4410 Sample Rd — Kestrel', '77 Birch Ln — Kestrel'], ['Phase 1 — Kestrel, OH', 'Phase 2 — Kestrel, OH'], ['Exampleville — Kestrel, OH', 'Othertown — Kestrel, MD'],
  ])('confidential titles %s and %s do not make the shared name a town', (a, b) => {
    const s = snap(null, { name: a });
    s.deals.push({ ...s.deals[0]!, id: 'k2', name: b });
    expect(addressTouchesConfidential('10 KESTREL DR', s)).toBe(true);
    expect(proseTouchesConfidential('the Kestrel building', s)).toBe(true);
  });
});

describe('prose', () => {
  const s = snap('4410 Sample Rd, Exampleville, OH');
  it.each(['Bundle price with 4410 Sample Rd', 'Same roof as the Sample building', '10 Alpha Rd / 4410 sample', 'ins-4410sample-prop', 'see Sample Road roof', 'the Sample industrial building', 'Bundle with 4410 Samplerd'])('withholds "%s"', (t) => {
    expect(proseTouchesConfidential(t, s)).toBe(true);
  });
  it.each([
    ['8 Highway 35, Exampleville', 'Bundle with 8 Hwy 35'], ['8 Broadway, Exampleville', 'Unit 2, 8 Broadway'], ['9 Birch Commons, Exampleville', 'Bundle with 9 Birch Commons'],
    ['9 Commerce Park, Exampleville', 'Bundle with 9 Commerce Park'], ['4410 Blue Branch Rd', 'Bundle with 4410 Bluebranch Rd'], ['9 Blue Branch Rd', 'the Bluebranch building'],
    ['9 Bluebranch Rd', 'the Blue Branch building'], ['8 E 5th, Exampleville', 'Bundle with 8 E 5th'],
  ])('a deal at %s withholds "%s"', (location, t) => expect(proseTouchesConfidential(t, snap(location))).toBe(true));
  it('a one-digit house number needs its own street or route', () => {
    for (const t of ['8 Highway 350', '18 Highway 35', '8 dock doors', 'Highway 35 frontage']) expect(proseTouchesConfidential(t, snap('8 Highway 35, Exampleville'))).toBe(false);
  });
  it.each(['Sample cores taken from the roof', 'Budget 4410 for sealcoat', 'Exampleville, OH', 'TPO roof, 26,700 SF'])('keeps "%s"', (t) => {
    expect(proseTouchesConfidential(t, s)).toBe(false);
  });
});
