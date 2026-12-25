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
  ({ ...snap(location, { name }), properties: [{ id: 'p', name: '9 Owned Way, Exampleville OH' }, { id: 'q', name: '7 Owned Way, Othertown MD' }] }) as unknown as PortfolioSnapshot;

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
    const s = inTown('4410 Sample Rd, Exampleville, OH 43215');
    for (const a of ['77 OTHER ST', '12 OTHER ST EXAMPLEVILLE OH 43215', '9 US HWY 12']) expect(addressTouchesConfidential(a, s)).toBe(false);
    expect(addressTouchesConfidential('4410 SAMPLE RD', snap('4410 Sample Rd', { confidential: false }))).toBe(false);
    expect(addressTouchesConfidential('77 OTHER ST', inTown('Exampleville, OH'))).toBe(false); // a town is not an address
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

  it('a public deal\'s address confirms a town; no title does', () => {
    const s = snap(null, { name: 'Kestrel — Exampleville, OH' });
    expect(addressTouchesConfidential('Public Flex — Exampleville, OH', s)).toBe(true); // hides when unsure
    s.deals.push({ ...s.deals[0]!, id: 'p', name: 'Public Flex — Exampleville, OH', confidential: false });
    expect(addressTouchesConfidential('Public Flex — Exampleville, OH', s)).toBe(true);
    s.deals[1]!.location = '5 Public Way, Exampleville, OH';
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
  const deal = (name: string, location: string | null = null) => snap(location, { name }).deals[0]!;
  const towns = knownTowns({ properties: [{ name: '9 Owned Way, Exampleville OH' }], deals: [] } as unknown as PortfolioSnapshot);
  it.each([
    'Kestrel Center — Exampleville, OH', 'Kestrel Center, Exampleville, Ohio', 'Kestrel Center, Exampleville OH', 'Kestrel Center — Exampleville OH', 'Kestrel Center — Exampleville',
    'Kestrel Center (Exampleville, OH)', 'Kestrel Center | Exampleville, OH', 'Kestrel Center—Exampleville, OH', 'Kestrel Center – Exampleville, OH – 42,000 SF',
    'Exampleville — Kestrel Center, OH', 'Kestrel Center, 4410 Sample Rd, Exampleville, OH', 'Kestrel Center: Exampleville, OH', 'Kestrel Center / Exampleville, OH',
    'Exampleville — Kestrel Center',
    'Kestrel Center [Exampleville, OH]', 'Kestrel Center; Exampleville', 'Kestrel Center @ Exampleville', 'Kestrel Center • Exampleville', 'Kestrel Center -- Exampleville',
  ])('%s is also called Kestrel Center', (name) => expect(shortDealNames(deal(name, '5 Sample Rd, Exampleville, OH'), towns)).toEqual(['Kestrel Center', 'Kestrel']));

  it.each(['Industrial — Exampleville, OH', 'Flex Portfolio, Exampleville, OH', 'Industrial — Newtown, OH' /* town only in its own address */])('%s adds no term', (name) => {
    expect(shortDealNames(deal(name, '5 Sample Rd, Newtown, OH'), towns)).toEqual([]);
  });
  it.each([
    ['4410 Sample Rd — Kestrel', 'Kestrel'], ['4410 Sample Rd — Kestrel, OH', 'Kestrel'], ['Exampleville — Kestrel, OH', 'Kestrel'], ['Kestrel LLC — Exampleville, OH', 'Kestrel'], ['Project Kestrel', 'Kestrel'],
    ['Kestrel Township — Exampleville, OH', 'Kestrel Township'], ['Cambridge, Newtown, OH', 'Cambridge'], ['Cambridge — Newtown, OH', 'Cambridge'], ['77 Birch Ln — Cambridge', 'Cambridge'],
    ['Smith Yard — Kestrel', 'Kestrel'], ['Bldg 3, Kestrel, OH', 'Kestrel'], ['Bldg 3, Kestrel Portfolio, OH', 'Kestrel Portfolio'], ['Kestrel II — Exampleville, OH', 'Kestrel'], ['Kestrel, Hilliard', 'Kestrel'], ['Kestrel Park, Hilliard', 'Kestrel Park'],
  ])('%s is also called %s', (name, term) => expect(shortDealNames(deal(name), towns)).toContain(term));
  it.each([
    ['Kestrel, Exampleville', '4410 Sample Rd'], ['Kestrel, Exampleville', null], ['Kestrel, Newtown', '4410 Sample Rd, Newtown, OH'], ['Kestrel — Exampleville', '4410 Sample Rd'],
    ['Kestrel — Newtown', '4410 Sample Rd, Newtown, OH'], ['Kestrel — Exampleville, OH', '4410 Sample Rd'], ['Kestrel (Vacant)', null], ['Kestrel — Package 1', null], ['Kestrel — Ohio', null],
  ])('%s at %s adds only Kestrel', (name, location) => expect(shortDealNames(deal(name, location), towns)).toEqual(['Kestrel']));
  it('a comma inside a name adds no half of it', () => expect(shortDealNames(deal('Smith, Jones Portfolio'), towns)).not.toContain('Smith'));
  it.each(['Kestrel Portfolio — Exampleville, OH', 'Kestrel Commerce Center — Exampleville, OH', 'Kestrel Phase II', 'The Kestrel', 'Project Kestrel Park', 'Kestrel Business Park, Bldg 3', 'Kestrel Flex, Exampleville',
    'Kestrel 70 Logistics Center — Exampleville, OH', 'Kestrel 317 Commerce Center', 'Kestrel Trade Center', 'Kestrel Light Industrial Portfolio', 'Kestrel Commerce Center North', 'Kestrel Building A',
    'Kestrel Cold Storage', 'Kestrel Small Bay Portfolio', '4410 Kestrel Commerce Center', 'Kestrel Portfolio Exampleville OH', 'Kestrel Exampleville OH', 'Exampleville, Kestrel Park'])(
    '%s is also called just Kestrel', (name) => expect(shortDealNames(deal(name), towns)).toContain('Kestrel'));
  it.each(['Exampleville Portfolio', 'Exampleville Business Park — Exampleville, OH'])('%s in Exampleville does not withhold the town', (name) =>
    expect(shortDealNames(deal(name, '5 Sample Rd, Exampleville, OH'), towns).map((t) => t.toLowerCase())).not.toContain('exampleville'));
  it.each(['Two Building Portfolio', 'Kestrel (Two Buildings)', 'Kestrel — Main Building', 'Kestrel — Truck Yard', 'Commerce Park', 'Ohio Industrial Portfolio', 'I-70 Logistics Center', 'Kestrel — Corporate Campus'])(
    '%s leaves no ordinary word as a term', (name) => {
      for (const t of ['Two bids in', 'the main contractor', 'truck court', 'Commerce', 'Corporate guaranty', 'Ohio', 'Route 70 frontage']) expect(usesName(t, shortDealNames(deal(name), towns))).toBe(false);
    });
  it('a name made of qualifier words stays a term', () => {
    expect(shortDealNames(deal('Solar Center — Exampleville, OH'), towns)).toEqual(['Solar Center']);
    expect(shortDealNames(deal('Exampleville / Solar Business Park'), towns)).toContain('Solar Business Park');
    expect(shortDealNames(deal('4410 Sample Rd Portfolio'), towns)).toEqual(['4410 Sample Rd Portfolio', '4410 Sample Rd']);
  });
  it('a numbered deal named for its market does not withhold the market', () => {
    const d = { ...deal('Columbus 2'), market: 'Columbus OH' as const };
    expect(shortDealNames(d, knownTowns({ deals: [d] } as unknown as PortfolioSnapshot))).toEqual(['Columbus 2']);
    const c = { ...deal('Kestrel — Cleveland, OH', '4410 Sample Rd'), market: 'Cleveland MSA' as const };
    expect(shortDealNames(c, knownTowns({ deals: [c] } as unknown as PortfolioSnapshot))).toEqual(['Kestrel']);
  });
  it('short names match as whole words', () => {
    for (const t of ['Waiting on Kestrel LOI', "Kestrel's roof", 'kestrel_LOI.pdf', 'KestrelLOI.pdf', 'LOIKestrel', 'KESTRELLOI', 'OM%2FKestrel', 'kestrelflex.com', 'the\u200bKestrel\u200bLOI']) expect(usesName(t, ['Kestrel'])).toBe(true);
    expect(usesName('KestrelCenter LOI', ['Kestrel Center'])).toBe(true);
    for (const t of ['petty cash', 'Current lease', 'parENTal']) expect(usesName(t, ['Ash', 'Rent'])).toBe(false);
  });
  it('keeps a former name', () => expect(shortDealNames(deal('Zephyr — Exampleville, OH (fka Kestrel)'), towns)).toEqual(['Zephyr', 'Kestrel']));
});

describe('several deals at once', () => {
  it.each([
    ['4410 Sample Rd — Kestrel Park', '4410 Sample Rd, Newtown, OH', 'Kestrel Park, Oldtown, OH'], ['Phase 1 — Kestrel, OH', null, 'Phase 2 — Kestrel, OH'],
    ['Public Flex', '4410 Sample Rd (Kestrel)', 'Kestrel'], ['Public Flex', '9 Elm Rd, Kestrel Park', 'Kestrel Park — Oldtown, OH'],
  ])('a public %s at %s does not un-hide the confidential %s', (pub, location, name) => {
    const s = snap(null, { name });
    s.deals.push({ ...s.deals[0]!, id: 'p', name: pub, location, confidential: false });
    expect(addressTouchesConfidential('10 KESTREL DR', s)).toBe(true);
    expect(proseTouchesConfidential('the Kestrel building', s)).toBe(true);
    expect(usesName('Waiting on Kestrel Park LOI', shortDealNames(s.deals[0]!, knownTowns(s)))).toBe(true);
  });

  it.each(['Cambridge, Newtown, OH', 'Cambridge / Newtown, OH', 'Cambridge — Newtown, OH', '77 Birch Ln — Cambridge', 'Cambridge'])('%s stays hidden though another property is in Cambridge', (name) => {
    const s = { ...snap('77 Birch Ln, Newtown, OH', { name }), properties: [{ id: 'c', name: '401 Owned Hwy, Cambridge MD' }] } as unknown as PortfolioSnapshot;
    expect(addressTouchesConfidential('10 CAMBRIDGE DR', s)).toBe(true);
    expect(usesName('Waiting on Cambridge LOI', [name, ...shortDealNames(s.deals[0]!, knownTowns(s))])).toBe(true);
  });

  it('a title made of the market and a suburb does not hide the whole market', () => {
    const s = { ...inTown('4410 Sample Rd, Othertown, OH', 'Columbus — Othertown, OH') };
    s.deals[0] = { ...s.deals[0]!, market: 'Columbus OH' };
    expect(addressTouchesConfidential('77 OTHER ST COLUMBUS', s)).toBe(false);
    expect(shortDealNames(s.deals[0]!, knownTowns(s))).toEqual([]);
  });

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
    ['9 Commerce Park, Exampleville', 'Bundle with 9 Commerce Park'], ['4410 Red Branch Rd', 'Bundle with 4410 Redbranch Rd'], ['9 Red Branch Rd', 'the Redbranch building'],
    ['9 Redbranch Rd', 'the Red Branch building'], ['8 E 5th, Exampleville', 'Bundle with 8 E 5th'],
  ])('a deal at %s withholds "%s"', (location, t) => expect(proseTouchesConfidential(t, snap(location))).toBe(true));
  it('a one-digit house number needs its own street or route', () => {
    for (const t of ['8 Highway 350', '18 Highway 35', '8 dock doors', 'Highway 35 frontage']) expect(proseTouchesConfidential(t, snap('8 Highway 35, Exampleville'))).toBe(false);
  });
  it.each(['Sample cores taken from the roof', 'Budget 4410 for sealcoat', 'Exampleville, OH', 'TPO roof, 26,700 SF'])('keeps "%s"', (t) => {
    expect(proseTouchesConfidential(t, s)).toBe(false);
  });
});
