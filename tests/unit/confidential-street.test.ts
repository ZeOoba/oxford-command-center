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
      for (const q of ['NOI at 9 Sample Rd?', 'NOI at 4430 Sample?', 'Any 4410 SF units?', '9 Sample Rd, 4410 SF', 'sample of 4410']) expect(spoken(deal, q, SAME_STREET), `${JSON.stringify(deal)} ${q}`).toBe(false);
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
    ['4410 Industrial Pkwy', 'What is our total industrial square footage?'], ['4410 Industrial Pkwy', 'average rent per industrial square foot'], ['4410 Industrial Pkwy', 'Does industrial drive our returns?'],
    ['4410 Columbus Pike', 'Columbus square footage'], ['4410 Easton Rd', 'What is the Easton square footage?'], ['4410 Easton Rd', 'How does Easton run?'], ['4410 Warehouse Rd', 'What is the warehouse square footage by market?'],
    ['4410 Market St', 'Which market drives NOI?'], ['3 Main St', 'What are the three main risks?'], ['5 Main St', 'What are our 5 main tenants?'], ['10 Industrial Dr', 'Top 10 industrial tenants by rent'],
    ['2000-2050 Market St', 'how did the 2025 market do'], ['2025 Market St', 'how did the 2025 market do'], ['2000-2050 Easton Rd', '2025 Easton NOI'],
    ['4410 Industrial Dr', 'Does industrial drive our returns?'], ['5 Industrial Dr', 'Compare our 5 industrial to our 3 flex'], ['5 Industrial Dr', 'our 5 industrial and 3 flex buildings'], ['3 Market St', 'Q3 market price trend'],
    ['5 Main St', 'What are the 5 main tenants?'], ['45 Industrial Dr', 'rent on our top 45 industrial tenants'], ['4410 Easton Rd', 'Does Easton drive our returns?'], ['4410 Easton Rd', 'Easton drives most of our NOI'],
  ])('a deal at %s does not refuse "%s"', (location, q) => expect(spoken({ location: `${location}, Exampleville, OH` }, q)).toBe(false));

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
    for (const q of ['8900 U.S. 40', '89 US 50', '8900 units in the U.S.']) expect(spoken({ location: `${location}, Exampleville, OH` }, q), q).toBe(false);
  });
  it.each(['8900 State Route 37', '8900 OH-37', '8900 Ohio 37', '8900 St Rt 37', '8900 OH Route 37'])('a deal at %s is caught in every spelling of the state route', (location) => {
    for (const q of ['8900 OH-37', '8900 Ohio 37', '8900 St Rt 37', '8900 St. Rte. 37', '8900 OH Route 37', '8900 SR 37', '8900 State Rte 37', '8900 Ohio State Route 37']) expect(spoken({ location: `${location}, Exampleville, OH` }, q), q).toBe(true);
    for (const q of ['8900 OH 38', '8900 or 37 tenants']) expect(spoken({ location: `${location}, Exampleville, OH` }, q), q).toBe(false);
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

  it('a document or a typed name is read strictly, not as a sentence', () => {
    for (const [location, text] of [['2025 Market St', '2025 market rents'], ['5 Main St', 'our 5 main tenants'], ['4410 Industrial Pkwy', 'Industrial Drive rents']] as const) {
      const m = streetMatcher(snap(`${location}, Exampleville, OH`, { name: 'Project Kestrel' }));
      expect([m.spoken(text, [], false), m.spoken(text, [])], text).toEqual([true, false]);
    }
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
  it('a one-digit house number needs its own street or route', () => {
    for (const t of ['8 Highway 350', '18 Highway 35', '8 dock doors', 'Highway 35 frontage']) expect(proseTouchesConfidential(t, snap('8 Highway 35, Exampleville'))).toBe(false);
  });
  it.each(['Sample cores taken from the roof', 'Budget 4410 for sealcoat', 'Exampleville, OH', 'TPO roof, 26,700 SF'])('keeps "%s"', (t) => {
    expect(proseTouchesConfidential(t, s)).toBe(false);
  });
});
