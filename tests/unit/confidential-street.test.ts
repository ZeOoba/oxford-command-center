// @vitest-environment node
//
// server/ai/confidential-street.ts. Pairs come from the 2026-12-24 second, third and fourth reviews; all names are synthetic.
import { describe, expect, it } from 'vitest';
import type { PortfolioSnapshot } from '../../src/contracts/index';
import { addressTouchesConfidential, knownTowns, proseTouchesConfidential, shortDealNames, streetMatcher, titleNames, titleTowns, touchesName, usesName } from '../../server/ai/confidential-street';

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

  it('an owned name with no state does not confirm its town for hiding, so rows in that town hide too', () => {
    const s = { ...snap('4410 Sample Rd, Exampleville, OH'), properties: [{ id: 'p', name: '9 Owned Way, Exampleville' }] } as unknown as PortfolioSnapshot;
    expect(addressTouchesConfidential('77 OTHER ST EXAMPLEVILLE', s)).toBe(true);
    expect(addressTouchesConfidential('77 OTHER ST EXAMPLEVILLE', inTown('4410 Sample Rd, Exampleville, OH'))).toBe(false);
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

describe('titleNames: the names that may refuse a question', () => {
  const towns = titleTowns({ properties: [{ name: '9 Owned Way, Exampleville' }], deals: [] } as unknown as PortfolioSnapshot);
  it.each([
    'Kestrel Center — Exampleville, OH', 'Kestrel Center, Exampleville, Ohio', 'Kestrel Center, Exampleville OH', 'Kestrel Center — Exampleville OH', 'Kestrel Center — Exampleville',
    'Kestrel Center (Exampleville, OH)', 'Kestrel Center | Exampleville, OH', 'Kestrel Center—Exampleville, OH', 'Kestrel Center – Exampleville, OH – 42,000 SF',
    'Kestrel Center - St. Example, MO 63101', 'Exampleville — Kestrel Center, OH', 'Kestrel Center, 4410 Sample Rd, Exampleville, OH', 'Kestrel Center: Exampleville, OH', 'Kestrel Center / Exampleville, OH',
    'Exampleville — Kestrel Center', 'Project Kestrel Center',
  ])('%s is also called Kestrel Center', (name) => expect(titleNames(name, towns)).toEqual(['Kestrel Center']));

  it.each(['Industrial — Exampleville, OH', 'Flex Portfolio, Exampleville, OH', 'Portfolio, Sample, Ohio', 'Kestrel Center'])('%s adds no term', (name) => {
    expect(titleNames(name, towns)).toEqual([]);
  });
  it.each([
    ['4410 Sample Rd — Kestrel', 'Kestrel'], ['4410 Sample Rd — Kestrel, OH', 'Kestrel'], ['Exampleville — Kestrel, OH', 'Kestrel'], ['Kestrel LLC — Exampleville, OH', 'Kestrel'], ['Project Kestrel', 'Kestrel'],
    ['Kestrel Township — Exampleville, OH', 'Kestrel Township'],
  ])('%s is also called %s', (name, term) => expect(titleNames(name, towns)).toContain(term));
  it('a name made only of common property words is kept as a whole phrase, unless it only says what kind of property it is', () => {
    for (const n of ['Southwest Business Park', 'Park Center', 'Industrial Way Flex']) {
      expect(titleNames(`${n} — Exampleville, OH`, towns)).toEqual([n]);
      expect(usesName(`Price of ${n}?`, [n])).toBe(true);
      expect(usesName('The business park on the southwest side has a center', [n])).toBe(false);
    }
    for (const n of ['Distribution Center', 'Industrial Portfolio', 'Business Park', 'Industrial Flex Building']) expect(titleNames(`${n} — Exampleville, OH`, towns)).toEqual([]);
  });
  it('initials and number names match exactly, in capitals when they are two characters', () => {
    expect(titleNames('GE — Exampleville, OH', towns)).toEqual(['GE']);
    for (const t of ['the GE deal', 'GE: hold']) expect(usesName(t, ['GE'])).toBe(true);
    for (const t of ['ge neva', 'MERGE', 'GEN set']) expect(usesName(t, ['GE'])).toBe(false);
    for (const n of ['OH — Exampleville', '410 — Exampleville, OH', 'A — Exampleville, OH']) expect(titleNames(n, towns)).toEqual([]);
  });
  it('short names match as whole words', () => {
    for (const t of ['Waiting on Kestrel LOI', "Kestrel's roof", 'kestrel_LOI.pdf']) expect(usesName(t, ['Kestrel'])).toBe(true);
    expect(usesName('KestrelCenter LOI', ['Kestrel Center'])).toBe(true);
    for (const t of ['petty cash', 'Current lease']) expect(usesName(t, ['Ash', 'Rent'])).toBe(false);
  });
  const AT = '4410 Sample Rd, Newtown, OH 43215';
  it.each([
    'Kestrel Ridge, Newtown', 'Kestrel Ridge @ Newtown, OH', 'Kestrel Ridge -- Newtown, OH', 'Kestrel Ridge • Newtown, OH', 'Kestrel Ridge [Newtown, OH]', 'Kestrel Ridge; Newtown, OH', 'Kestrel Ridge- Newtown, OH',
    'Kestrel Ridge ~ Newtown, OH', 'Kestrel Ridge−Newtown, OH', 'Kestrel Ridge ― Newtown, OH', 'Kestrel Ridge in Newtown, OH', 'Kestrel Ridge Newtown OH', 'Kestrel Ridge Newtown', '*Kestrel Ridge* — Newtown, OH', 'Cushman & Wakefield - Kestrel Ridge', 'Newtown — Kestrel Ridge', 'Newtown: Kestrel Ridge',
    'LOI - Kestrel Ridge', 'PSA — Kestrel Ridge', 'Dead - Kestrel Ridge', 'Off-Market - Kestrel Ridge, Newtown OH', 'CBRE - Kestrel Ridge - Newtown, OH', 'Tract 1 - Kestrel Ridge', '*NEW* Kestrel Ridge — Newtown, OH',
    'Kestrel Ridge, 120,000 SF, Newtown, OH', 'Kestrel Ridge \u{1F4CD} Newtown, OH', 'Kestrel Ridge, Hilliard',
  ])('%s is also called Kestrel Ridge, and nothing else', (name) => expect(titleNames(name, new Set(), AT)).toEqual(['Kestrel Ridge']));
  it.each([['Acme HQ | Kestrel Ridge | Newtown, OH', 'Kestrel Ridge'], ['Newtown Portfolio — Kestrel Ridge', 'Kestrel Ridge'], ['Kestrel Ridge & Falcon Point — Newtown, OH', 'Falcon Point'], ['Kestrel & Ridge — Newtown, OH', 'Kestrel and Ridge']])(
    '%s is also called %s', (name, term) => expect(titleNames(name, new Set(), AT)).toContain(term));
  it('a title that is only the town of the deal adds no name', () => {
    for (const n of ['Newtown', 'Newtown, OH', 'Newtown OH', 'Newtown — LOI']) expect(titleNames(n, new Set(), AT), n).toEqual([]);
  });
  it.each(['Below Market Rents', 'Triple Net', 'Fully Leased', 'Rent Roll', 'Due Diligence', 'Credit Tenant', 'Last Mile', 'Seller Financing', 'Grove City', 'Northern Kentucky', 'Eastern Shore', 'Owner User'])(
    'a second part "%s" is no name of the deal', (x) => expect(titleNames(`Kestrel Ridge — ${x}`, new Set(), '4410 Sample Rd')).toEqual(['Kestrel Ridge']));
  it.each(['Downtown Newtown', 'Historic Newtown', 'Airport Newtown OH', 'Big Box Newtown', 'Brewery Newtown OH', 'Logistics Hub Newtown, OH', 'The Shops in Newtown, OH', 'Grove City, Columbus'])(
    '%s leaves no ordinary word as a name', (n) => {
      for (const t of ['How is downtown vacancy?', 'historic rents', 'airport tenants', 'big box demand', 'brewery tenants', 'a logistics hub', 'the shops', 'What do we own in Grove City?']) expect(usesName(t, titleNames(n, new Set(), AT)), t).toBe(false);
    });
  it.each([['Wakefield — Newtown, OH', 'Wakefield'], ['Newmark — Newtown, OH', 'Newmark'], ['Newmark Building — Kestrel Ridge', 'Newmark Building'], ['Newmark Building — 4410 Sample Rd', 'Newmark Building']])(
    '%s keeps %s, though a broker has that name', (n, term) => expect(titleNames(n, new Set(), AT)).toContain(term));
  it('a comma inside a name adds no half of it, and a description is no name', () => {
    expect(titleNames('Smith, Jones', new Set())).toEqual([]);
    expect(titleNames('Kestrel — Corporate Campus', new Set())).not.toContain('Corporate Campus');
  });
  it('keeps a former name', () => expect(titleNames('Zephyr — Exampleville, OH (fka Kestrel)', towns)).toEqual(['Zephyr', 'Kestrel']));
});

describe('shortDealNames: names that only hide', () => {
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
      for (const t of ['Two bids in', 'the main contractor', 'truck court', 'Commerce', 'Corporate guaranty', 'Ohio', 'Route 70 frontage']) expect(touchesName(t, shortDealNames(deal(name), towns))).toBe(false);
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
    for (const t of ['Waiting on Kestrel LOI', "Kestrel's roof", 'kestrel_LOI.pdf', 'KestrelLOI.pdf', 'LOIKestrel', 'KESTRELLOI', 'OM%2FKestrel', 'kestrelflex.com', 'the\u200bKestrel\u200bLOI']) expect(touchesName(t, ['Kestrel'])).toBe(true);
    expect(touchesName('KestrelCenter LOI', ['Kestrel Center'])).toBe(true);
    for (const t of ['petty cash', 'Current lease', 'parENTal']) expect(touchesName(t, ['Ash', 'Rent'])).toBe(false);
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
    expect(touchesName('Waiting on Kestrel Park LOI', shortDealNames(s.deals[0]!, knownTowns(s)))).toBe(true);
  });

  it.each(['Cambridge, Newtown, OH', 'Cambridge / Newtown, OH', 'Cambridge — Newtown, OH', '77 Birch Ln — Cambridge', 'Cambridge'])('%s stays hidden though another property is in Cambridge', (name) => {
    const s = { ...snap('77 Birch Ln, Newtown, OH', { name }), properties: [{ id: 'c', name: '401 Owned Hwy, Cambridge MD' }] } as unknown as PortfolioSnapshot;
    expect(addressTouchesConfidential('10 CAMBRIDGE DR', s)).toBe(true);
    expect(touchesName('Waiting on Cambridge LOI', [name, ...shortDealNames(s.deals[0]!, knownTowns(s))])).toBe(true);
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

describe('questions and documents', () => {
  const spoken = (deal: { name?: string; location?: string }, text: string, shared: string[] = []) =>
    streetMatcher(snap(deal.location ?? null, { name: deal.name ?? 'Project Kestrel' })).spoken(text, shared);
  const SAME_STREET = ['9 Sample Rd, Exampleville'];

  it.each([
    '4410-4420 Sample Rd', '4410 - 4420 Sample Rd', '4410–4420 Sample Rd', '4410 & 4420 Sample Rd', '4410 and 4420 Sample Rd', '4410 to 4420 Sample Rd', '4410 thru 4420 Sample Rd',
    '4410/4420 Sample Rd', '4410 / 4420 Sample Rd', '4410, 4420 Sample Rd', '4410, 4416, and 4420 Sample Rd', '4410-20 Sample Rd', '4410A-4420B Sample Rd', '4410-4420 N Sample Rd',
  ])('a deal at %s is caught by either end, in its title or its address, on a shared street or not', (a) => {
    for (const deal of [{ name: `${a} — Exampleville, OH` }, { location: `${a}, Exampleville, OH` }]) {
      for (const shared of [[], SAME_STREET]) {
        for (const q of ['NOI at 4410 Sample?', 'NOI at 4420 Sample?', 'NOI at 4416 Sample Rd?', 'the 4410-4420 Sample deal']) expect(spoken(deal, q, shared), `${JSON.stringify(deal)} ${q}`).toBe(true);
      }
      for (const q of ['NOI at 9 Sample Rd?', 'NOI at 4430 Sample?', 'Any 4410 SF units?', '9 Sample Rd, 4410 SF']) expect(spoken(deal, q, SAME_STREET), `${JSON.stringify(deal)} ${q}`).toBe(false);
      expect(spoken(deal, 'sample of 4410', SAME_STREET), 'the house number alone').toBe(true);
    }
  });

  it.each(['4410 to 4420 Sample', '4400-4420 Sample', '4400, 4410 and 4420 Sample', '4410A/B Sample', '4410 A & B Sample', '4410 or 4420 Sample Rd', '4400–4410 Sample'])('a deal at 4410 Sample Rd is caught in "%s"', (q) => {
    expect(spoken({ location: '4410 Sample Rd, Exampleville, OH' }, q, SAME_STREET)).toBe(true);
  });

  it.each([
    ['4410 Mount Sample Rd', '4410 Mt Sample'], ['4410 Mt Sample Rd', '4410 Mount Sample'], ['4410 St Clair Ave', '4410 Saint Clair'], ['4410 Saint Clair Ave', '4410 St. Clair'], ['4410 Mt Sample', '4410 Mount Sample'],
    ['4410 Building B Sample Rd', '4410 Sample'], ['4410 Sample Rd', '4410 Bldg 2 Sample'], ['4410 Sample Rd', '4410 Suite B Sample'], ['4410 Unit 5 Sample Rd', '4410 Sample'],
    ['One Sample Plaza', 'One Sample'], ['One Sample Plaza', '1 Sample'], ['1 Sample Plz', 'One Sample'],
    ['4410 Sample Rd', 'IC_Sample4410.pdf'], ['4410 Sample Rd', 'Sample Rd 4410'], ['4410 Blue Branch Rd', 'OM BlueBranch 4410'], ['4410-4420 Sample Rd', 'IC_Sample4420'],
  ])('a deal at %s is caught in "%s", on a shared street or not', (a, q) => {
    for (const deal of [{ name: `${a} — Exampleville, OH` }, { location: `${a}, Exampleville, OH` }]) {
      for (const shared of [[], ['9 Sample Rd, Exampleville', '9 St Clair Ave', '9 Mount Sample Rd', '9 Blue Branch Rd']]) expect(spoken(deal, q, shared), `${JSON.stringify(deal)}`).toBe(true);
    }
  });

  it('the wider spellings refuse nothing about an owned address', () => {
    const mt = { location: '4410 Mt Sample Rd, Exampleville, OH' };
    for (const q of ['NOI at 9 Mount Sample Rd?', 'Leases on Mt Sample Rd?', 'NOI at 9 Mt. Sample?']) expect(spoken(mt, q, ['9 Mount Sample Rd, Exampleville']), q).toBe(false);
    const deal = { location: '4410 Sample Rd, Exampleville, OH' };
    for (const q of ['NOI at Sample 4410?', 'IC_Sample4410']) expect(spoken(deal, q, ['4410 Sample Rd, Exampleville']), q).toBe(false);
    for (const q of ['9 Sample 4410 SF', 'one of the Sample leases', 'sample 44', 'Unit 4410 at 9 Sample']) expect(spoken(deal, q, ['9 Sample Rd']), q).toBe(false);
  });

  it.each([
    ['4410 Fairmount Rd', '4410 Fair Mount Rd'], ['4410 Fairmount Rd', '4410 Fair Mount'], ['4410 Fair Mount Rd', '4410 Fairmount'], ['4410 Mount Sample Rd', 'Budget_MountSample4410'],
    ['4410 Blue Mount Rd', 'the Blue Mount Rd deal'], ['4410 Old Mount Sample Rd', '4410 Old Mt Sample'], ['4410 Old Saint Sample Rd', '4410 Old St. Sample'],
    ['4410 Old Mount Sample Rd', '4410 Old Mt Sample Rd'], ['4410 Fair Mount Rd', '4410 Fair Mt Rd'], ['4410B Saint Sample Ct', 'IC_4410B St Sample'], ['One Mount Sample Plaza', '1 Mt Sample'], ['1 Mount Sample Plaza', 'One Saint Sample or One Mount Sample'],
  ])('Mount inside a street name is part of it: a deal at %s is caught in "%s"', (location, q) => {
    expect(spoken({ location: `${location}, Exampleville, OH` }, q.replace(/([a-z])([A-Z])/g, '$1 $2'), ['9 Fairmount Rd', '9 Fair Mount Rd', '9 Red Mount Rd'])).toBe(true);
  });

  it.each([
    ['4410 Westsample Rd', '4410 West Sample Rd'], ['4410 Westsample Rd', 'the West Sample Rd deal'], ['4410 Westsample Rd', '4410 W. Sample'],
    ['4410 West Sample Rd', '4410 Westsample'], ['4410 W Sample Rd', 'the Westsample Rd deal'], ['4410 Red Branch Rd', 'the Redbranch Rd deal'],
    ['4410 Redbranch Rd', 'the Red Branch Rd deal'], ['4410 Fairmount Rd', 'the Fair Mt Rd deal'], ['4410 Fair Mount Rd', 'the Fairmount Rd deal'],
  ])('a street typed as one word or two is the same street: a deal at %s is caught in "%s"', (location, q) => {
    const deal = { location: `${location}, Exampleville, OH` };
    expect(spoken(deal, q)).toBe(true);
    expect(spoken(deal, q, ['9 Branch Rd', '9 Crow Rd', '9 Westcrow Rd'])).toBe(true);
  });

  it.each(['Industrial Pkwy', 'Park Dr', 'Center Dr', 'Business Park Dr', 'Plaza Dr', 'Park Central Dr', 'North St'])('two streets that both end in "%s" are told apart by the word before it', (end) => {
    const deal = { name: `4410 Kestrel ${end} — Exampleville, OH`, location: `4410 Kestrel ${end}, Exampleville, OH` };
    const owned = [`9 Dunlin ${end}, Exampleville`];
    for (const q of [`the Kestrel ${end} deal`, `Compare Dunlin ${end} and Kestrel ${end}`]) expect(spoken(deal, q, owned), q).toBe(true);
    for (const q of [`Leases on Dunlin ${end}?`, `Show Dunlin ${end} rents`, `NOI at 9 Dunlin ${end}?`]) expect(spoken(deal, q, owned), q).toBe(false);
    expect(spoken(deal, `Leases on ${end}?`, [`9 ${end}, Exampleville`])).toBe(false);
    expect(spoken(deal, `the Kestrel ${end} deal`, [`9 ${end}, Exampleville`])).toBe(true);
  });

  it('a common word before the last street word tells two streets apart too', () => {
    expect(spoken({ location: '4410 Park Sample Dr, Exampleville, OH' }, 'the Park Sample Dr deal', ['9 Business Sample Dr'])).toBe(true);
    expect(spoken({ location: '4410 Park Sample Dr, Exampleville, OH' }, 'Leases on Business Sample Dr?', ['9 Business Sample Dr'])).toBe(false);
  });

  it('prose with the exact number and the street split in two is caught', () => {
    for (const [location, text] of [['4410 Westsample Rd', 'roof bid for 4410 West Sample'], ['4410 West Sample Rd', 'roof bid for 4410 Westsample']] as const) {
      const snapshot = { deals: [{ id: 'd', name: 'Project Zed', location: `${location}, Exampleville, OH`, confidential: true }] } as unknown as PortfolioSnapshot;
      expect(streetMatcher(snapshot).prose(text)).toBe(true);
    }
  });

  it('one word or two refuses nothing about an owned street', () => {
    for (const [location, owned, q] of [
      ['4410 Westsample Rd', '9 West Sample Rd', 'Leases on Westsample Rd?'], ['4410 Westsample Rd', '9 West Sample Rd', 'Leases on W Sample Rd?'],
      ['4410 Westsample Rd', '9 Westsample Rd', 'NOI at 9 West Sample Rd?'], ['4410 S Sample Rd', '9 N Sample Rd', 'NOI at 9 N Sample Rd?'],
      ['4410 S Sample Rd', '9 Sample Rd', 'NOI at 9 S Sample Rd?'], ['4410 Westsample Rd', '9 Sample Rd', 'NOI at 9 Sample Rd?'], ['4410 Westsample Rd', '9 East Sample Rd', 'Leases on East Sample Rd?'],
      ['4410 Red Branch Rd', '9 Redbranch Rd', 'Leases on Red Branch Rd?'], ['4410 Red Branch Rd', '9 Redbranch Rd', 'Leases on Redbranch Rd?'], ['4410 Red Branch Rd', '9 Branch Rd', 'Leases on Branch Rd?'],
      ['4410 Oak Rd', '9 Royaloak Rd', 'Leases on Royaloak Rd?'],
    ] as const) expect(spoken({ location: `${location}, Exampleville, OH` }, q, [`${owned}, Exampleville`]), `${location} / ${q}`).toBe(false);
    expect(spoken({ location: '4410 Westsample Rd, Exampleville, OH' }, 'the West Sample Rd deal', ['9 Sample Rd'])).toBe(true);
  });

  it('ordinary questions about an owned street are not read as a deal on it', () => {
    for (const [location, owned, q] of [
      ['4410 Blue Mount Rd', '4410 Blue Crow Rd', 'NOI at 4410 Blue Crow Rd?'], ['4410 Sample Rd', '9 Mount Sample Rd', 'Show Mount Sample Rd leases'],
      ['4410 Sample Rd', '9 Sample Rd', 'The Sample Rd 4410 SF suite'], ['4410 Sample Rd', '9 Sample Rd', 'Sample Rd 4,410 square feet'.replace(',', '')], ['2000-2050 Sample Rd', '9 Sample Rd', 'Sample Rd 2025 NOI'],
      ['1 Sample Rd', '9 Sample Rd', 'Which one Sample Rd tenant is late?'], ['1 Sample Rd', '9 Sample Rd', 'Is there one Sample Rd lease left?'],
      ['4410 N Sample St', '4410 S Sample St', 'NOI at 4410 S Sample St, east side?'], ['4410 N Sample St', '4410 Sample St', 'NOI at 4410 Sample St, east side?'],
    ] as const) expect(spoken({ location: `${location}, Exampleville, OH` }, q, [`${owned}, Exampleville`]), q).toBe(false);
    for (const q of ['show me One Sample', 'Tell me One Sample price', 'What are One Sample Plaza terms', 'which One Sample deal']) {
      expect(spoken({ location: '1 Sample Plaza, Exampleville, OH' }, q, ['5 Sample Plaza']), q).toBe(true);
    }
    for (const q of ['IC memo Sample Rd 2010', 'Budget Sample 2010']) expect(spoken({ location: '2010 Sample Rd, Exampleville, OH' }, q, ['9 Sample Rd']), q).toBe(true);
    expect(spoken({ location: '4410 N Sample St, Exampleville, OH' }, 'NOI at 4410 Sample St N?', ['4410 Sample St, Exampleville'])).toBe(true);
    expect(spoken({ location: '1 Sample Rd, Exampleville, OH' }, 'What is the price on One Sample?', ['9 Sample Rd'])).toBe(true);
  });

  it.each([
    ['4410 Industrial Pkwy', 'What is our total industrial square footage?'], ['4410 Industrial Pkwy', 'average rent per industrial square foot'],
    ['4410 Columbus Pike', 'Columbus square footage'], ['4410 Easton Rd', 'What is the Easton square footage?'], ['4410 Warehouse Rd', 'What is the warehouse square footage by market?'],
  ])('a deal at %s does not refuse "%s"', (location, q) => expect(spoken({ location: `${location}, Exampleville, OH` }, q)).toBe(false));

  // The price of reading questions as strictly as documents (Gabriel, 2026-12-26): refused only while a deal is at that address.
  it.each([
    ['4410 Industrial Dr', 'Does industrial drive our returns?'], ['4410 Easton Rd', 'How does Easton run?'], ['4410 Market St', 'Which market drives NOI?'], ['5 Main St', 'What are our 5 main tenants?'],
    ['10 Industrial Dr', 'Top 10 industrial tenants by rent'], ['2025 Market St', 'how did the 2025 market do'], ['2000-2050 Easton Rd', '2025 Easton NOI'],
  ])('a deal at %s refuses even "%s"', (location, q) => expect(spoken({ location: `${location}, Exampleville, OH` }, q)).toBe(true));

  it.each([
    ['4410 Industrial Pkwy', 'the Industrial Parkway deal'], ['4410 Industrial Pkwy', 'NOI at 4410 Industrial?'], ['4410 Industrial Pkwy', '4410 industrial tenants'], ['5 Main St', 'NOI at 5 Main?'], ['5 Main St', '5 Main St tenants'], ['45 Main St', '45 Main tenants'], ['45 Main St', '45 Main rent roll'], ['45 Main St', 'how much is 45 Main worth'], ['45 Main St', 'email the 45 Main broker'],
    ['45 Main St', 'estoppel for 45 Main tenant'], ['99 Commerce Blvd', '99 Commerce rent'], ['4410 Industrial Pkwy', "What is 4410 Industrial's NOI"], ['4410 Main St', "4410 Main's roof"], ['4410 Main St', '4410 Mainstreet'],
    ['2010 Commerce Dr', '2010 Commerce deal'], ['2010 Commerce Dr', 'price at 2010 Commerce'], ['2010 Commerce Dr', 'who owns 2010 Commerce'], ['2025 Main St', '2025 Main rent roll'], ['2025 Market St', 'who owns 2025 Market'], ['2025 Market St', "2025 Market's roof"], ['1955 Market St', 'the 1955 Market numbers'], ['4410 Industrial Pkwy', 'the Industrial Dr deal'], ['4410 Sample Rd', 'the Sample Way deal'],
    ['4410 Sample Dr', 'When will Sample Drive close?'], ['4410 Sample Dr', 'Does Sample Dr have a Phase I?'], ['4410 Sample Dr', 'Does Sample Drive the most NOI?'], ['4410 Sample Ct', 'Did Sample Ct trade?'], ['4410 Sample Way', 'Can Sample Way be split?'],
    ['4410 Kestrel Ridge Dr', 'Will Kestrel Ridge Drive close in March?'], ['4410 Industrial Dr', 'When will Industrial Drive close?'], ['4410 Industrial Dr', 'What does Industrial Drive cost?'], ['4410 Industrial Dr', 'Will Industrial Drive rents grow?'], ['4410 Market Pl', 'Does Market Place vacancy hurt us?'], ['4410 Sample Rd', 'When will Sample Drive close?'],
    ['10 Corporate Center Dr', 'Status of our 10 Corporate Center LOI'], ['10 Corporate Center Dr', 'our 10 Corporate Center tenants'], ['45 Industrial Dr', 'rent on our 45 Industrial tenants'],
    ['4410 Industrial Dr', 'What are the Industrial Drive rents?'], ['5 Main St', 'the 5 Main deal'],
    ['3 Main St', 'three Main St'], ['2025 Market St', '2025 Market St NOI'], ['2025 Easton Rd', '2025 Easton NOI'], ['4410 Easton Rd', 'the Easton Rd deal'], ['4410 Easton Rd', 'the Easton Road square footage'], ['4410 Market St', 'rents on Market Street'],
    ['4410 Kestrel Industrial Pkwy', 'the Kestrel Industrial Dr deal'], ['4410 Sample Square', 'the Sample Square deal'],
  ])('a deal at %s still refuses "%s"', (location, q) => expect(spoken({ location: `${location}, Exampleville, OH` }, q)).toBe(true));

  it.each(['8900 US-50', '8900 US Route 50', '8900 US Highway 50'])('a deal at %s is caught in every spelling of the route', (location) => {
    for (const q of ['8900 U.S. 50', '8900 U.S. Route 50', '8900 US 50', '8900 Rt 50', '8900 Hwy 50']) expect(spoken({ location: `${location}, Exampleville, OH` }, q), q).toBe(true);
    expect(spoken({ location: `${location}, Exampleville, OH` }, '89 US 50')).toBe(true); // the same road, as with "89 Sample Rd"
    for (const q of ['8900 U.S. 40', '8900 units in the U.S.']) expect(spoken({ location: `${location}, Exampleville, OH` }, q), q).toBe(true); // the house number alone
    for (const q of ['7100 U.S. 40', '8900 SF units in the U.S.']) expect(spoken({ location: `${location}, Exampleville, OH` }, q), q).toBe(false);
  });
  it.each(['8900 State Route 37', '8900 OH-37', '8900 Ohio 37', '8900 St Rt 37', '8900 OH Route 37'])('a deal at %s is caught in every spelling of the state route', (location) => {
    for (const q of ['8900 OH-37', '8900 Ohio 37', '8900 St Rt 37', '8900 St. Rte. 37', '8900 OH Route 37', '8900 SR 37', '8900 State Rte 37', '8900 Ohio State Route 37']) expect(spoken({ location: `${location}, Exampleville, OH` }, q), q).toBe(true);
    for (const q of ['8900 OH 38', '8900 or 37 tenants']) expect(spoken({ location: `${location}, Exampleville, OH` }, q), q).toBe(true); // the house number alone
    for (const q of ['7100 OH 38', '7100 or 37 tenants']) expect(spoken({ location: `${location}, Exampleville, OH` }, q), q).toBe(false);
  });

  // Gabriel, 2026-12-26: refuse on the deal's house number or route number, however the road is written.
  it.each(['4410 Sample Bend', '4410 Avenue B', '4410 The Alameda', '4410 Broadway', '4410 M-37', '4410 K-10', '4410 IN-37', '4410 E 40 Highway', '4410 Co Rd 9', '4410 S.R. 37', '4410 Sample Highway', '4410-4420 Sample Rd', '4400 & 4410 Sample Rd', '4410B Sample Rd', '#4410 Sample Rd'])(
    'a deal at %s is refused on its house number', (location) => {
      for (const deal of [{ location: `${location}, Exampleville, OH` }, { name: `${location} — Exampleville, OH` }]) {
        for (const q of ['NOI at 4410?', "4410's cap rate", '4410 S.R. 99 taxes', 'the 4410 deal', 'compare 9 Dunlin Rd, 4410', 'PSA_4410_Final.pdf', 'No.4410', '4410-12 Sample']) expect(spoken(deal, q), `${JSON.stringify(deal)} ${q}`).toBe(true);
        for (const q of ['Rent is $4,410 a month', 'Rent is $4410', '4,410 SF', '4410 SF', '4410 sq ft', '4410 square feet', '24410', '44100', '1,004,410', '$1,234,410', '4410%', '4410.5', '614-555-4410', 'the 4300s']) expect(spoken(deal, q), `${JSON.stringify(deal)} ${q}`).toBe(false);
      }
    });
  it('a three-digit house number is not the end of a longer number', () => {
    const deal = { location: '410 Sample Rd, Exampleville, OH' };
    for (const q of ['NOI at 410?', '410, 412 and 414']) expect(spoken(deal, q), q).toBe(true);
    for (const q of ['4,410', '$1,410', '1,234,410', '410,000', '0.410', '410%', '12 410 SF']) expect(spoken(deal, q), q).toBe(false);
  });
  it('a house number that an owned property or public deal also has, a year, or one of two digits needs its street', () => {
    expect(spoken({ location: '4410 Sample Rd, Exampleville, OH' }, 'NOI at 4410?', ['4410 Dunlin Rd, Exampleville'])).toBe(false);
    expect(spoken({ location: '4410 Sample Rd, Exampleville, OH' }, 'NOI at 4410 Sample?', ['4410 Dunlin Rd, Exampleville'])).toBe(true);
    for (const [location, q, named] of [['2025 Sample Rd', 'What was 2025 NOI?', '2025 Sample NOI'], ['75 Sample Rd', 'our 75 tenants', '75 Sample']] as const) {
      expect(spoken({ location: `${location}, Exampleville, OH` }, q), q).toBe(false);
      expect(spoken({ location: `${location}, Exampleville, OH` }, named), named).toBe(true);
    }
  });
  it.each(['120,000 SF Flex — Exampleville, OH', '250-Unit Portfolio — Exampleville, OH', 'Kestrel, 100% Leased', 'Kestrel — Exampleville, OH 43215', 'Kestrel Suite 300', '300 Tenant Flex', 'Kestrel, 180 acres'])('a deal titled %s has no house number', (name) => {
    for (const q of ['top 120 tenants', 'our 000', 'the 250 units', '100 leases', '43215', '300 leases', '180 days']) expect(spoken({ name }, q), q).toBe(false);
  });

  const ROUTE_TEXTS = ['S.R. 37', 'SR-37', 'S R 37', 'C.R. 37', 'St. Rd. 37', 'St Rt 37', 'Co. Rd. 37', 'State Road 37', 'State Rte. No. 37', 'Route No. 37', 'Rt 37', 'Routes 37 and 9', 'Routes 9 and 37', 'Rtes. 9, 13 & 37', 'US 9/37', 'US 37/9', 'U.S. 37', 'Hwys 9 and 37', '37 Highway', '37 Hwy', 'US Business 37', 'US Hwy Alt 37', 'SH 37', 'IN-37', 'IN 37', 'in-37', 'OH-37', 'Ohio 37', 'M-37', 'K-37', 'I-37', 'Interstate 37', 'Route 37\u2019s'];
  it.each(['4410 State Road 37', '9 S.R. 37', '9 IN-37', '9 IN 37', '9 M-37', '9 K-37', '9 E 37 Highway', '9 US 37/301', '9 US 301/37', '9 US Routes 301 & 37', '9 US Business 37', '9 St. Rd. 37', '9 OH-37', 'Route 37'])('a deal at %s is refused in every spelling of its road', (location) => {
    for (const deal of [{ location: `${location}, Exampleville, OH` }, { name: `${location} — Exampleville, OH` }]) {
      for (const r of ROUTE_TEXTS) for (const q of [`the ${r} deal`, `What is NOI on ${r}?`]) expect(spoken(deal, q), `${JSON.stringify(deal)} ${q}`).toBe(true);
      for (const q of ['the Route 370 deal', 'S.R. 3', '37 tenants', 'in 37 days', 'leases of 37 or 38 months', 'give me 37 comps', '37% of rent', '$37 PSF', 'the highway tenants, 12 of them']) expect(spoken(deal, q), `${JSON.stringify(deal)} ${q}`).toBe(false);
      for (const q of ['the Route 37 building', 'IN-37 rents']) expect(spoken(deal, q, ['9 State Road 37, Newtown']), q).toBe(false);
    }
  });
  it.each(['Ohio 10-Building Portfolio', 'Kestrel Phase I 10 Buildings', 'Newtown OH 10 Building Portfolio'])('a count in the title %s is no route, for a deal or for an excuse', (name) => {
    expect(spoken({ name }, 'What is the US 10-year Treasury at?')).toBe(false);
    expect(spoken({ location: '9 State Route 10, Exampleville, OH' }, 'the Route 10 deal', [name])).toBe(true);
  });
  it.each([['Sample Highway', 'Rd'], ['Sample Hwy', 'Rd'], ['Old Sample Highway', 'Rd']])('a deal on %s is refused whatever number follows', (street, other) => {
    for (const q of [`Is ${street} 100% leased?`, `What is ${street}'s 2026 NOI?`, `${street} 12-month NOI`, `${street}, 2 weeks ago`]) {
      expect(spoken({ location: `9 ${street}, Exampleville, OH` }, q), q).toBe(true);
      expect(spoken({ location: `9 ${street}, Exampleville, OH` }, q, [`5 ${street}, Exampleville`]), q).toBe(false);
      expect(spoken({ location: `9 ${street}, Exampleville, OH` }, q, [`5 ${street.replace(/ (?:Highway|Hwy)$/, '')} ${other}, Exampleville`]), q).toBe(true);
    }
  });
  it('the rest of the short addresses the last review found', () => {
    for (const [name, location, q] of [
      ['75 Delaware 100% Leased — Exampleville, OH', null, 'NOI at 75 Delaware?'], ['75 Michigan 2-Building Portfolio', 'Exampleville, OH', 'NOI at 75 Michigan?'],
      ['Project Kestrel', '75 State Rd, Exampleville, OH', 'NOI at 75 State?'], ['Project Kestrel', '75 State Rd, Exampleville, OH', "75 State Rd's roof"], ['Project Kestrel', '75 W 3rd St, Exampleville, OH', "75 W 3rd's cap rate"], ['Project Kestrel', '75 W 22nd St, Exampleville, OH', "75 W 22nd\u2019s cap rate"],
    ] as const) expect(streetMatcher(snap(location, { name })).spoken(q, []), `${name} ${q}`).toBe(true);
  });
  it('a label or contact that names the road of a deal is hidden, unless an owned property is on that road', () => {
    const at = snap('9 US Highway 50, Exampleville, OH', { name: 'Project Kestrel' });
    for (const t of ['Broker, US-50 deal', 'Route 50 seller broker', 'S.R. 50 lender']) {
      expect(streetMatcher(at).prose(t), t).toBe(true);
      expect(streetMatcher({ ...at, properties: [{ id: 'p', name: '7 Route 50, Newtown' }] } as unknown as PortfolioSnapshot).prose(t), t).toBe(false);
    }
    for (const t of ['50 year roof', 'Sealed 50 docks']) expect(streetMatcher(at).prose(t), t).toBe(false);
  });

  // Refute wf_c59ac796-dce: the number rule had replaced the older route reading and lost these.
  it('a route is read through any punctuation, in file names, in lower case and as a word', () => {
    for (const location of ['9 US Highway 37, Exampleville, OH', '9 State Route 37, Exampleville, OH', '9 IN-37, Exampleville, IN', '4410 OH 37 Exampleville, OH 43215', '4410 OH 37 Suite 5, Exampleville, OH', '4410 Ohio 37 Industrial Building, Exampleville']) {
      for (const q of ['Summarize OM_Route_37.pdf', 'PSA_US37_Final.pdf', 'PSA_SR-37.pdf', 'State_Route_37_PSA.pdf', 'OM_OH-37.pdf', 'the US\u201337 deal', 'the US\u201437 deal', 'the SR\u201137 deal', 'Route: 37', 'Route (37)', 'Route "37"', '**Route** 37 rents', 'Rt 37,9 deal', 'Route 37.2026 rent roll', 'the i37 deal', 'the i 37 building', 'pa 37 deal', 'the Route 37 deal', 'OH 37 roof',
        'State Road 9 and 37', 'State Roads 9 and 37', 'State Rd 9 & 37', 'County Roads 37 and 9', 'IN 9 and 37', 'Indiana 9 and 37', 'OH-9/37', 'I-9/37', 'between I-9 and 37', '37 and 9 Highway', 'Routes 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18 and 37']) {
        expect(spoken({ location }, q), `${location}: ${q}`).toBe(true);
      }
    }
    for (const q of ['the Route Nine deal', 'Highway nine rents', 'County Road Nine 2-building']) expect(spoken({ location: '9 Route 9, Exampleville, OH' }, q), q).toBe(true);
  });
  it('a count in brackets after a state is no route of the deal', () => {
    for (const name of ['Kestrel \u2014 Exampleville, OH (55-unit flex)', 'Kestrel, Exampleville, OH (5 bldgs, 120,000 SF)', 'Kestrel, Exampleville OH \u2014 55 units']) for (const q of ['Route 55 rents', 'US 5-year yield']) expect(spoken({ name }, q), `${name} ${q}`).toBe(false);
  });
  it.each(['9 Highway 1747', '9 State Route 1747', '9 County Road 1747', '9 KY Route 1747', '9 KY-1747', 'Highway 1747 Flex'])('a deal at %s is refused on its four-digit route', (location) => {
    for (const q of ['the Highway 1747 deal', 'SR 1747', 'CR-1747 cap rate', 'Rt. 1747 NOI', 'OM_CR_1747.pdf', 'KY-1747']) expect(spoken({ location: `${location}, Exampleville, KY` }, q), q).toBe(true);
    for (const q of ['Route 174', '1747 SF', '$1,747', 'SR 17470']) expect(spoken({ location: `${location}, Exampleville, KY` }, q), q).toBe(false);
  });
  it.each(['Bay Rd', 'Dock St', 'Key Blvd', 'Key Highway', 'Day Rd', 'K St', 'Bay Shore Rd', 'Square Lake Rd', 'Acre Dr', 'Building Rd', 'Ft Sample Rd'])('a deal on %s has a house number like any other', (street) => {
    expect(spoken({ location: `4410 ${street}, Exampleville, OH` }, 'NOI at 4410?')).toBe(true);
    expect(spoken({ name: `4410 ${street} \u2014 Exampleville, OH` }, 'NOI at 4410?')).toBe(true);
    expect(spoken({ location: '4410 Dunlin Rd, Exampleville, OH' }, 'NOI at 4410?', [`4410 ${street}, Newtown`])).toBe(false);
  });
  it('capitals, a missing apostrophe, an AC unit and the short end of a range are still the house number', () => {
    for (const q of ['NOI AT 14410?', 'IS 14410 LEASED', 'Summarize the OM 14410', 'IC 14410', 'DD 14410 list']) expect(spoken({ location: '14410 Sample Rd, Exampleville, OH' }, q), q).toBe(true);
    for (const q of ['Exampleville, OH 14410', 'MD 14410']) expect(spoken({ location: '14410 Sample Rd, Exampleville, OH' }, q), q).toBe(false);
    for (const q of ['4410s NOI', 'What did the 4410 AC replacement cost?', 'OM_4410_v2.pdf']) expect(spoken({ location: '4410 Sample Rd, Exampleville, OH' }, q), q).toBe(true);
    for (const a of ['4400-4420 Sample Rd', '4400-20 Sample Rd', '4400 / 4408 / 4420 Sample Rd']) {
      for (const q of ['NOI at 4400?', 'the 4420 deal', '4410 Sample']) expect(spoken({ location: `${a}, Exampleville, OH` }, q), `${a} ${q}`).toBe(true);
      for (const q of ['4410 Dunlin LLC (Operating)', 'the 4410 deal']) expect(spoken({ location: `${a}, Exampleville, OH` }, q), `${a} ${q}`).toBe(false); // an owned building's own account
    }
  });

  // Refute wf_e305cf66-3df.
  it('asking for the size of the building at a house number is not an area', () => {
    for (const q of ["What is 4410's square footage?", 'What is 4410\u2019s SF?', 'What is the 4410 square footage?', '4410 psf price', '4410 sq footage']) expect(spoken({ location: '4410 Sample Rd, Exampleville, OH' }, q), q).toBe(true);
    for (const q of ['4410 square feet', '4410 sq. ft.', '4410 SF', '4,410 square feet']) expect(spoken({ location: '4410 Sample Rd, Exampleville, OH' }, q), q).toBe(false);
  });
  it.each(['9 OH 37 Units 1-4', '9 Ohio 37 Buildings A & B', '8900 OH 37 Bldgs A & B', '9 KY 37 Bays 1-4', 'I 37 Building Portfolio'])('a deal at %s is still on its route', (location) => {
    for (const q of ['the Route 37 deal', 'OH-37 rents']) expect(spoken({ location: `${location}, Exampleville` }, q), q).toBe(true);
  });
  it('a house number after another road does not excuse that route', () => {
    for (const pub of ['8900 US 50, 37 acres, Newtown', 'Newtown, OH, 37 N Dunlin St', 'Newtown, OH - 37 N Dunlin St', 'Dunlin Phase I, 37 W Dunlin St', '100 US Highway 50, 37 Dunlin Rd', '37 Highway Blvd, Newtown']) expect(spoken({ location: '9 State Route 37, Exampleville, OH' }, 'the Route 37 deal', [pub]), pub).toBe(true);
  });
  it('a short road code joined to its number counts in lower case', () => {
    for (const [a, q] of [['9 M-37', 'the m37 deal'], ['9 IN-37', 'in37 rents'], ['9 K-10', 'the k10 deal']] as const) expect(spoken({ location: `${a}, Exampleville` }, q), q).toBe(true);
    expect(spoken({ location: '9 IN-37, Exampleville' }, 'in 37 days')).toBe(false);
  });
  it.each(['4410 Building A, Sample Rd', '4410 Unit B, Sample Rd', '4410 Bldg 3 Sample Rd', '4410 Bay Run', '4410 Bay Crossing', '4410 Key Loop', '4410 Dock Plaza', '4410 Bay Meadows'])('a deal at %s has its house number', (location) => {
    expect(spoken({ location: `${location}, Exampleville, OH` }, 'NOI at 4410?')).toBe(true);
  });

  it('a state name before a list of house numbers does not hide the list', () => {
    expect(spoken({ location: '85 Commerce Dr, Exampleville, OH' }, 'NOI for Ohio 75-95 Commerce')).toBe(true);
    expect(spoken({ location: '75 Commerce Dr, Exampleville, OH' }, 'our Ohio 75 and 77 Commerce buildings')).toBe(true);
  });
  it('"Ct" before a number is a Court, so an owned Court is not refused, in either order', () => {
    const deal = { location: '4410 Sample Rd, Exampleville, OH' };
    const owned = ['4410 Sample Ct, Exampleville', '9 Dunlin Rd, Newtown'];
    for (const q of ['Is 4410 Sample Ct 100% leased?', 'compare 9 Dunlin Rd, 4410 Sample Ct', 'compare 4410 Sample Ct, 9 Dunlin Rd']) expect(spoken(deal, q, owned), q).toBe(false);
    expect(spoken({ location: '5 Sample Ct, Exampleville, OH' }, 'Sample Ct 5 year IRR', ['4410 Sample Ct, Exampleville'])).toBe(true);
  });
  it.each([['4410 State St', "What is 4410 State's NOI?"], ['4410 Interstate Dr', "4410 Interstate's taxes"], ['4410 E 5th Ave', '4410 E. Fifth\u2019s NOI']])('a deal at %s is caught in "%s"', (location, q) => {
    expect(spoken({ location: `${location}, Exampleville, OH` }, q)).toBe(true);
  });

  it('an owned address on another type of street does not excuse the street of the deal', () => {
    const deal = { location: '4410 Sample Rd, Exampleville, OH' };
    for (const owned of ['9 Sample Ct, Exampleville', '4410 Sample Ct, Exampleville']) {
      for (const q of ['the Sample Rd deal', '4410 Sample Rd', '4410 Sample Road NOI']) expect(spoken(deal, q, [owned]), `${owned} ${q}`).toBe(true);
      for (const q of ['Leases on Sample Ct?', 'NOI at 9 Sample Ct?', 'the Sample Court building']) expect(spoken(deal, q, [owned]), `${owned} ${q}`).toBe(false);
    }
    expect(spoken(deal, 'NOI at 4410 Sample Ct?', ['4410 Sample Ct, Exampleville'])).toBe(false);
    expect(spoken(deal, 'Compare Sample Ct and Sample Rd', ['9 Sample Ct, Exampleville'])).toBe(true);
  });

  it('a long pasted run of numbers still finds the address at its end', () => {
    const run = Array.from({ length: 500 }, (_, i) => 100 + i).join(' ');
    expect(spoken({ location: '4410 Sample Rd, Exampleville, OH' }, `${run} 4410 4420 Sample`)).toBe(true);
    expect(spoken({ location: '4410 Sample Rd, Exampleville, OH' }, `${run} Sample`)).toBe(false);
  });

  it('a spelled-out number leaves the everyday name of a deal alone', () => {
    expect(titleNames('One Kestrel Center — Exampleville, OH', new Set())).toEqual(['One Kestrel Center']);
  });

  it('a one-letter street is a street, not a unit, and a route number starts no list', () => {
    expect(spoken({ location: '4410 K St, Exampleville, OH' }, 'NOI at 4410 K St?')).toBe(true);
    expect(spoken({ location: '4410-4420 US Highway 9, Exampleville, OH' }, 'NOI at 4410 US Hwy 9?')).toBe(true);
    expect(spoken({ location: '4410 US Highway 9, Exampleville, OH' }, 'NOI at 9 Sample?')).toBe(false);
  });

  it.each([
    ['its town', '9 Owned Way, Sampleton', 'Where is the Sampleton Rd deal?', '4410 Sampleton Rd'],
    ['a building name', 'Kestrel Sample Center', 'Where is the Sample Rd deal?', '4410 Sample Rd'],
    ['part of another street', '9 Red Sample Rd', 'Where is the Blue Sample Rd deal?', '4410 Blue Sample Rd'],
    ['part of another street, the longer one', '9 Blue Sample Rd', 'Where is the Red Sample Rd deal?', '4410 Red Sample Rd'],
    ['a shorter street', '9 Sample Rd', 'Where is the Old Sample Rd deal?', '4410 Old Sample Rd'],
  ])('an owned property that shares the street word only as %s does not excuse the street', (_why, owned, q, location) => {
    expect(spoken({ location: `${location}, Exampleville, OH` }, q, [owned])).toBe(true);
  });

  it('an owned property on the same street does excuse it, suffix or not', () => {
    for (const owned of ['9 Sample Rd, Exampleville', '9 Sample, Exampleville', '9-11 N Sample Road']) {
      for (const q of ['Which Sample Rd leases expire?', 'NOI at 9 Sample Rd?']) expect(spoken({ location: '4410 Sample Rd, Exampleville, OH' }, q, [owned]), owned).toBe(false);
    }
    expect(spoken({ location: '4410 Blue Sample Rd, Exampleville, OH' }, 'Leases on Red Sample Rd?', ['9 Red Sample Rd'])).toBe(false);
  });

  it('the same number on the other side of the street is excused only as the owned property writes it', () => {
    const deal = { location: '4410 N Sample St, Exampleville, OH' };
    const owned = ['4410 S Sample St, Exampleville'];
    for (const q of ['NOI at 4410 S Sample St?', 'NOI at 4410 South Sample?', 'OM S Sample St 4410']) expect(spoken(deal, q, owned), q).toBe(false);
    for (const q of ['NOI at 4410 N Sample St?', 'NOI at 4410 North Sample?', 'NOI at 4410 Sample St N?', 'NOI at 4410 Sample St?', 'OM N Sample St 4410']) expect(spoken(deal, q, owned), q).toBe(true);
    expect(spoken(deal, 'NOI at 4410 Sample St?', ['4410 Sample St, Exampleville'])).toBe(false);
    expect(spoken(deal, 'NOI at 4410 Sample St?', ['4410 North Sample St, Exampleville'])).toBe(false); // the two addresses are one
  });

  it('an owned range excuses its own ends and itself, not a deal inside it', () => {
    const owned = ['4400-4420 Sample Rd, Exampleville'];
    const deal = { location: '4410 Sample Rd, Exampleville, OH' };
    for (const q of ['NOI at 4400-4420 Sample Rd?', 'NOI at 4400 Sample?']) expect(spoken(deal, q, owned), q).toBe(false);
    expect(spoken(deal, 'NOI at 4410 Sample Rd?', owned)).toBe(true);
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
  it('a one-digit house number needs its own street or route, and the route is enough', () => {
    for (const t of ['8 Highway 350', '8 dock doors']) expect(proseTouchesConfidential(t, snap('8 Highway 35, Exampleville')), t).toBe(false);
    for (const t of ['18 Highway 35', 'Highway 35 frontage']) expect(proseTouchesConfidential(t, snap('8 Highway 35, Exampleville')), t).toBe(true);
  });
  it.each(['Sample cores taken from the roof', 'Budget 4410 for sealcoat', 'Exampleville, OH', 'TPO roof, 26,700 SF'])('keeps "%s"', (t) => {
    expect(proseTouchesConfidential(t, s)).toBe(false);
  });
});
