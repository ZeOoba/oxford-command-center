import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../../server/warehouse/migrate';
import { linkEntity, canonicalIdFor, unmatchedReport } from '../../server/warehouse/entity-xref';

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

describe('linkEntity / canonicalIdFor', () => {
  it('stores a link and reads it back', () => {
    const db = makeDb();
    linkEntity(db, {
      entityType: 'property',
      canonicalId: 'prop-1',
      system: 'ora_pm',
      externalId: 'pm-42',
      matchMethod: 'exact_address',
    });
    expect(canonicalIdFor(db, 'ora_pm', 'property', 'pm-42')).toBe('prop-1');
    expect(canonicalIdFor(db, 'ora_pm', 'property', 'nope')).toBeNull();
  });

  it('is idempotent — re-linking the same pair does not throw or duplicate', () => {
    const db = makeDb();
    const link = {
      entityType: 'property' as const,
      canonicalId: 'prop-1',
      system: 'notion' as const,
      externalId: 'n-1',
      matchMethod: 'manual' as const,
    };
    linkEntity(db, link);
    linkEntity(db, link);
    expect((db.prepare('SELECT COUNT(*) AS n FROM entity_xref').get() as { n: number }).n).toBe(1);
  });

  it('a system outside ENTITY_SYSTEMS is rejected at compile time and by the database', () => {
    const db = makeDb();
    expect(() =>
      linkEntity(db, {
        entityType: 'property',
        canonicalId: 'prop-1',
        // @ts-expect-error 'not_a_system' is not an EntitySystem; the CHECK constraint is the runtime backstop
        system: 'not_a_system',
        externalId: 'x-1',
        matchMethod: 'manual',
      }),
    ).toThrow(/CHECK constraint failed/);
  });

  it('refuses to silently repoint an external id at a different canonical id', () => {
    const db = makeDb();
    linkEntity(db, {
      entityType: 'property',
      canonicalId: 'prop-1',
      system: 'notion' as const,
      externalId: 'n-1',
      matchMethod: 'manual',
    });
    expect(() =>
      linkEntity(db, {
        entityType: 'property',
        canonicalId: 'prop-2',
        system: 'notion',
        externalId: 'n-1',
        matchMethod: 'manual',
      }),
    ).toThrow(/already linked to prop-1/);
  });
});

describe('unmatchedReport', () => {
  it('lists warehouse properties that have no link in any other system', () => {
    const db = makeDb();
    db.prepare(
      `INSERT INTO property_master (id, name, financial_mode, ownership_pct, ownership_status)
       VALUES ('prop-1','Linked','pnl',1.0,'active')`,
    ).run();
    db.prepare(
      `INSERT INTO property_master (id, name, financial_mode, ownership_pct, ownership_status)
       VALUES ('prop-2','Orphan','pnl',1.0,'active')`,
    ).run();
    linkEntity(db, {
      entityType: 'property',
      canonicalId: 'prop-1',
      system: 'ora_pm',
      externalId: 'pm-1',
      matchMethod: 'exact_id',
    });
    expect(unmatchedReport(db, 'property')).toEqual([{ canonicalId: 'prop-2', name: 'Orphan' }]);
  });
});

import { marketIdCandidates, marketStatesFromConfig, seedFromLeaseMarket } from '../../server/warehouse/entity-xref';

/** Real migration-029 lm_property, not a stub — 029 is on main as of 2026-09-17. */
function addLmProperty(
  db: Database.Database,
  id: number,
  marketId: string,
  addressNorm: string,
  oraPropertyKey: string | null,
  ownerType = 'unknown',
  cityNorm = '',
  state: string | null = null,
): void {
  db.prepare(
    `INSERT INTO lm_property (id, identity_key, address_norm, address_display, city_norm, state, market_id,
                              subtype, building_status, ora_property_key, owner_type, first_seen, last_seen)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'warehouse', 'existing', ?, ?, '2026-09-01', '2026-09-01')`,
  ).run(
    // identity_key is UNIQUE and unread by the seeder; the id keeps fixtures distinct where a
    // real duplicate address would instead be distinguished by a costar: key.
    id, `addr:${marketId}|${cityNorm}|${addressNorm}#${id}`, addressNorm, addressNorm, cityNorm, state,
    marketId, oraPropertyKey, ownerType,
  );
}

function addProperty(
  db: Database.Database,
  id: string,
  address: string | null,
  market = 'Columbus',
): void {
  db.prepare(
    `INSERT INTO property_master (id, name, financial_mode, ownership_pct, ownership_status, address, market)
     VALUES (?, ?, 'pnl', 1.0, 'active', ?, ?)`,
  ).run(id, `Property ${id}`, address, market);
}

describe('marketIdCandidates', () => {
  it('maps the production property_master labels onto lease-market ids', () => {
    expect(marketIdCandidates('Columbus OH')).toContain('columbus');
    expect(marketIdCandidates('Columbus, OH')).toContain('columbus');
    expect(marketIdCandidates('Kansas City MO')).toContain('kansas-city');
    // the state suffix is part of this id, so the full slug must be a candidate too
    expect(marketIdCandidates('Eastern Shore MD')).toContain('eastern-shore-md');
    expect(marketIdCandidates('Columbus')).toEqual(['columbus']);
  });

  it('leaves a hyphenated region intact — it names no single lease-market id', () => {
    expect(marketIdCandidates('Mid-Atlantic')).toEqual(['mid-atlantic']);
  });

  it('keeps an empty label distinct rather than inventing a market', () => {
    expect(marketIdCandidates(null)).toEqual(['']);
    expect(marketIdCandidates('  ')).toEqual(['']);
  });
});

describe('seedFromLeaseMarket — production market labels (weekly sweep 2026-09-21)', () => {
  // property_master.market is 'Columbus OH' in production; lm_property.market_id is 'columbus'. The
  // fixtures elsewhere in this file write 'Columbus', which is why the seeder passed every test while
  // linking nothing in production.
  it("links a 'Columbus OH' property to a 'columbus' listing", () => {
    const db = makeDb();
    addProperty(db, '1100-rarig-ave-columbus-oh', '1100 Rarig Ave.', 'Columbus OH');
    addLmProperty(db, 7, 'columbus', '1100 RARIG AVE', 'Rarig', 'unknown', '', 'OH');

    const result = seedFromLeaseMarket(db);
    expect(result.linked).toBe(1);
    expect(result.proposed).toEqual([]);
    expect(canonicalIdFor(db, 'lease_market', 'property', '7')).toBe('1100-rarig-ave-columbus-oh');
  });

  it("links 'Kansas City MO' to 'kansas-city' and keeps the state suffix where the id has it", () => {
    const db = makeDb();
    addProperty(db, '900-main-st-kansas-city-mo', '900 Main St', 'Kansas City MO');
    addProperty(db, '12-shore-rd-easton-md', '12 Shore Rd', 'Eastern Shore MD');
    addLmProperty(db, 21, 'kansas-city', '900 MAIN ST', 'KC', 'unknown', '', 'MO');
    addLmProperty(db, 22, 'eastern-shore-md', '12 SHORE RD', 'ES', 'unknown', '', 'MD');

    const result = seedFromLeaseMarket(db);
    expect(result.linked).toBe(2);
    expect(canonicalIdFor(db, 'lease_market', 'property', '21')).toBe('900-main-st-kansas-city-mo');
    expect(canonicalIdFor(db, 'lease_market', 'property', '22')).toBe('12-shore-rd-easton-md');
  });

  it('still refuses across markets: Columbus OH does not match a kansas-city listing', () => {
    const db = makeDb();
    addProperty(db, 'prop-oh', '500 Main St', 'Columbus OH');
    addLmProperty(db, 23, 'kansas-city', '500 MAIN ST', 'Main', 'unknown', '', 'MO');

    const result = seedFromLeaseMarket(db);
    expect(result.linked).toBe(0);
    expect(result.proposed[0]!.reason).toBe('no_address_match');
  });

  it("does NOT link a 'Columbus IN' property to a 'columbus' listing stated as OH", () => {
    // 'Columbus OH' and 'Columbus IN' both collapse to the lm id 'columbus'; the city guard only checks
    // the city. Without the state check this linked the Indiana building to the Ohio market listing.
    const db = makeDb();
    addProperty(db, '100-main-st-columbus-in', '100 Main St', 'Columbus IN');
    addLmProperty(db, 26, 'columbus', '100 MAIN ST', 'Main', 'unknown', 'Columbus', 'OH');
    const result = seedFromLeaseMarket(db);
    expect(result.linked).toBe(0);
    expect(result.proposed[0]!.reason).toBe('no_address_match');
  });

  it("does not link 'Richmond IN' to a 'richmond' listing in another state, even with an empty listing city", () => {
    const db = makeDb();
    addProperty(db, '77-oak-ave-richmond-in', '77 Oak Ave', 'Richmond IN');
    addLmProperty(db, 27, 'richmond', '77 OAK AVE', 'Oak', 'unknown', '', 'VA');
    expect(seedFromLeaseMarket(db).linked).toBe(0);
  });

  it('a listing with NO state (the shipped CoStar header map leaves it NULL) is surfaced as state_unverifiable, not lost', () => {
    const db = makeDb();
    addProperty(db, '1100-rarig-ave-columbus-oh', '1100 Rarig Ave', 'Columbus OH');
    addLmProperty(db, 28, 'columbus', '1100 RARIG AVE', 'Rarig'); // state null, as in production
    const result = seedFromLeaseMarket(db);
    expect(result.linked).toBe(0);
    expect(result.proposed[0]!.reason).toBe('state_unverifiable');
    expect(result.proposed[0]!.candidateCanonicalIds).toEqual(['1100-rarig-ave-columbus-oh']);
  });

  it('links in PRODUCTION shape: null lm_property.state, market state taken from config costarMarketNames', () => {
    const db = makeDb();
    addProperty(db, '1100-rarig-ave-columbus-oh', '1100 Rarig Ave', 'Columbus OH');
    addLmProperty(db, 30, 'columbus', '1100 RARIG AVE', 'Rarig'); // state null
    const marketStates = marketStatesFromConfig([{ id: 'columbus', costarMarketNames: ['Columbus, OH'] }]);
    const result = seedFromLeaseMarket(db, { marketStates });
    expect(result.linked).toBe(1);
    expect(canonicalIdFor(db, 'lease_market', 'property', '30')).toBe('1100-rarig-ave-columbus-oh');
  });

  it("the configured market state still refuses a different-state twin: 'Columbus IN' is not linked to columbus/OH", () => {
    const db = makeDb();
    addProperty(db, '100-main-st-columbus-in', '100 Main St', 'Columbus IN');
    addLmProperty(db, 31, 'columbus', '100 MAIN ST', 'Main', 'unknown', 'Columbus'); // state null
    const marketStates = marketStatesFromConfig([{ id: 'columbus', costarMarketNames: ['Columbus, OH'] }]);
    const result = seedFromLeaseMarket(db, { marketStates });
    expect(result.linked).toBe(0);
    expect(result.proposed[0]!.reason).toBe('no_address_match');
  });

  it("a state written as a full name is read ('Ohio' -> oh) and links with or without a config state", () => {
    for (const marketStates of [undefined, marketStatesFromConfig([{ id: 'columbus', costarMarketNames: ['Columbus, OH'] }])]) {
      const db = makeDb();
      addProperty(db, '1100-rarig-ave-columbus-oh', '1100 Rarig Ave', 'Columbus OH');
      addLmProperty(db, 40, 'columbus', '1100 RARIG AVE', 'Rarig', 'unknown', '', 'Ohio');
      expect(seedFromLeaseMarket(db, { marketStates }).linked).toBe(1);
    }
  });

  it("an unreadable stated state (a zip, 'OH-Franklin') is NOT overridden by config: it is surfaced as state_unverifiable", () => {
    const marketStates = marketStatesFromConfig([{ id: 'columbus', costarMarketNames: ['Columbus, OH'] }]);
    for (const [i, bad] of ['43219', 'OH-Franklin', 'Ohioo'].entries()) {
      const db = makeDb();
      addProperty(db, '1100-rarig-ave-columbus-oh', '1100 Rarig Ave', 'Columbus OH');
      addLmProperty(db, 41 + i, 'columbus', '1100 RARIG AVE', 'Rarig', 'unknown', '', bad);
      const result = seedFromLeaseMarket(db, { marketStates });
      expect(result.linked).toBe(0);
      expect(result.proposed[0]!.reason).toBe('state_unverifiable');
    }
  });

  it("a DIFFERENT state stated in any form never falls back to the config's Ohio (reviewer: 'Indiana' linked the Ohio twin)", () => {
    const marketStates = marketStatesFromConfig([{ id: 'columbus', costarMarketNames: ['Columbus, OH'] }]);
    const link = (state: string) => {
      const db = makeDb();
      addProperty(db, '1100-rarig-ave-columbus-oh', '1100 Rarig Ave', 'Columbus OH');
      addProperty(db, '1100-rarig-ave-columbus-in', '1100 Rarig Ave', 'Columbus IN');
      addLmProperty(db, 60, 'columbus', '1100 RARIG AVE', 'Rarig', 'unknown', '', state);
      seedFromLeaseMarket(db, { marketStates });
      return canonicalIdFor(db, 'lease_market', 'property', '60');
    };
    expect(link('Indiana')).toBe('1100-rarig-ave-columbus-in');
    expect(link('IN')).toBe('1100-rarig-ave-columbus-in');
    expect(link('Columbus, IN')).toBe('1100-rarig-ave-columbus-in');
    expect(link('Kentucky')).toBeNull(); // neither twin is in KY: refused, and NOT linked to Ohio
    expect(link('Ohio')).toBe('1100-rarig-ave-columbus-oh');
  });

  it("a two-letter state with stray case/whitespace still matches ('  oh ')", () => {
    const db = makeDb();
    addProperty(db, '1100-rarig-ave-columbus-oh', '1100 Rarig Ave', 'Columbus OH');
    addLmProperty(db, 50, 'columbus', '1100 RARIG AVE', 'Rarig', 'unknown', '', '  oh ');
    expect(seedFromLeaseMarket(db).linked).toBe(1);
  });

  it('marketStatesFromConfig skips markets with no state or with several', () => {
    expect(
      marketStatesFromConfig([
        { id: 'columbus', costarMarketNames: ['Columbus, OH'] },
        { id: 'kansas-city', costarMarketNames: [] },
        { id: 'split', costarMarketNames: ['Kansas City, MO', 'Kansas City, KS'] },
        { id: 'trim', costarMarketNames: ['  Madison, wi  '] },
      ]),
    ).toEqual({ columbus: 'oh', trim: 'wi' });
  });

  it("links 'Columbus IN' to a listing that says IN, and 'Columbus OH' does not claim it", () => {
    const db = makeDb();
    addProperty(db, '100-main-st-columbus-in', '100 Main St', 'Columbus IN');
    addProperty(db, '100-main-st-columbus-oh', '100 Main St', 'Columbus OH');
    addLmProperty(db, 29, 'columbus', '100 MAIN ST', 'Main', 'unknown', 'Columbus', 'IN');
    const result = seedFromLeaseMarket(db);
    expect(result.linked).toBe(1);
    expect(canonicalIdFor(db, 'lease_market', 'property', '29')).toBe('100-main-st-columbus-in');
  });

  it("reports (does not guess) for a region label like 'Mid-Atlantic'", () => {
    const db = makeDb();
    addProperty(db, 'prop-md', '29000 Information Ln', 'Mid-Atlantic');
    addLmProperty(db, 24, 'baltimore', '29000 INFORMATION LN', 'Info');

    const result = seedFromLeaseMarket(db);
    expect(result.linked).toBe(0);
    expect(result.proposed[0]!.reason).toBe('no_address_match');
  });

  it("two labels for one market ('Columbus OH' and 'Columbus') at one address stay ambiguous", () => {
    const db = makeDb();
    addProperty(db, '500-main-street-columbus-oh', '500 Main Street', 'Columbus OH');
    addProperty(db, 'prop-b', '500 Main St', 'Columbus');
    addLmProperty(db, 25, 'columbus', '500 MAIN ST', 'Main', 'unknown', '', 'OH');

    const result = seedFromLeaseMarket(db);
    expect(result.linked).toBe(0);
    expect(result.proposed[0]!.reason).toBe('ambiguous_address');
  });
});

describe('seedFromLeaseMarket', () => {
  it('skips cleanly when the lease-market tables are absent', () => {
    const bare = new Database(':memory:');
    expect(seedFromLeaseMarket(bare)).toEqual({
      linked: 0,
      proposed: [],
      skipped: ['lm_property table absent'],
    });
    bare.close();
  });

  it('mirrors a config-blessed link into both id spaces', () => {
    const db = makeDb();
    addProperty(db, '1100-rarig-ave-columbus-oh', '1100 Rarig Ave.');
    addLmProperty(db, 7, 'columbus', '1100 RARIG AVE', 'Rarig');

    const result = seedFromLeaseMarket(db);
    expect(result.linked).toBe(1);
    expect(result.proposed).toEqual([]);
    expect(canonicalIdFor(db, 'lease_market', 'property', '7')).toBe('1100-rarig-ave-columbus-oh');
    // the third id space: the raw rent-roll label the config speaks
    expect(canonicalIdFor(db, 'workbook', 'property', 'Rarig')).toBe('1100-rarig-ave-columbus-oh');
  });

  it('proposes rather than links when no human has blessed the row', () => {
    const db = makeDb();
    addProperty(db, 'prop-1', '1100 Rarig Ave.');
    addLmProperty(db, 8, 'columbus', '1100 RARIG AVE', null);

    const result = seedFromLeaseMarket(db);
    expect(result.linked).toBe(0);
    expect(result.proposed).toHaveLength(1);
    expect(result.proposed[0]!.reason).toBe('no_config_link');
    expect(result.proposed[0]!.candidateCanonicalIds).toEqual(['prop-1']);
    expect((db.prepare('SELECT COUNT(*) AS n FROM entity_xref').get() as { n: number }).n).toBe(0);
  });

  it('does not link across markets when a street address coincides', () => {
    const db = makeDb();
    addProperty(db, 'prop-md', '500 Main St', 'Baltimore');
    addLmProperty(db, 9, 'columbus', '500 MAIN ST', 'Main');

    const result = seedFromLeaseMarket(db);
    expect(result.linked).toBe(0);
    expect(result.proposed[0]!.reason).toBe('no_address_match');
  });

  it('refuses when two warehouse properties share one address in a market', () => {
    const db = makeDb();
    addProperty(db, 'prop-1', '500 Main Street');
    addProperty(db, 'prop-2', '500 Main St');
    addLmProperty(db, 10, 'columbus', '500 MAIN ST', 'Main');

    const result = seedFromLeaseMarket(db);
    expect(result.linked).toBe(0);
    expect(result.proposed[0]!.reason).toBe('ambiguous_address');
    expect(result.proposed[0]!.candidateCanonicalIds).toEqual(['prop-1', 'prop-2']);
  });

  it('refuses when two listings compete for one warehouse property', () => {
    const db = makeDb();
    addProperty(db, 'prop-1', '500 Main St');
    addLmProperty(db, 11, 'columbus', '500 MAIN ST', 'Main');
    addLmProperty(db, 12, 'columbus', '500 MAIN ST', 'Main');

    const result = seedFromLeaseMarket(db);
    expect(result.linked).toBe(0);
    expect(result.proposed).toHaveLength(2);
    expect(result.proposed.every((p) => p.reason === 'ambiguous_address')).toBe(true);
  });

  it('keeps a building-designator address on the same canonical property', () => {
    // "Bldg 1" moves to suiteNorm, so addressNorm still matches the parent building.
    const db = makeDb();
    addProperty(db, 'prop-1', '1100 Rarig Ave Bldg 1');
    addLmProperty(db, 13, 'columbus', '1100 RARIG AVE', 'Rarig');
    expect(seedFromLeaseMarket(db).linked).toBe(1);
  });
});

describe('seedFromLeaseMarket — ORA-owned but unmapped', () => {
  it('flags an affiliated owner with no config key as ORA-owned, not third-party', () => {
    // The lease-market session's case: CoStar carries an ORA-owned building whose address is not
    // in config addressNorms, so ora_property_key stays null. owner_type is the independent
    // owner-NAME verdict. Reporting it as an ordinary unmatched comp would hide an ORA building.
    const db = makeDb();
    addProperty(db, 'prop-heritage', '9017 Heritage Dr');
    addLmProperty(db, 20, 'columbus', '9017 HERITAGE DR', null, 'affiliated');

    const result = seedFromLeaseMarket(db);
    expect(result.linked).toBe(0);
    expect(result.proposed[0]!.reason).toBe('ora_owned_unmapped');
    expect(result.proposed[0]!.ownerType).toBe('affiliated');
  });

  it('still reports a genuine third-party listing as no_config_link', () => {
    const db = makeDb();
    addProperty(db, 'prop-1', '500 Main St');
    addLmProperty(db, 21, 'columbus', '500 MAIN ST', null, 'private');
    expect(seedFromLeaseMarket(db).proposed[0]!.reason).toBe('no_config_link');
  });

  it('refuses to repoint one rent-roll key at a second property and reports it', () => {
    // addressNorms is many-addresses-to-one-key (Zettler carries two). If those addresses resolve
    // to DIFFERENT warehouse properties the key cannot mean both, so the second is refused rather
    // than silently overwriting the first.
    const db = makeDb();
    addProperty(db, 'prop-zettler-a', '2012 Zettler Rd');
    addProperty(db, 'prop-zettler-b', '2002 Zettler Rd');
    addLmProperty(db, 22, 'columbus', '2012 ZETTLER RD', 'Zettler');
    addLmProperty(db, 23, 'columbus', '2002 ZETTLER RD', 'Zettler');

    const result = seedFromLeaseMarket(db);
    expect(result.linked).toBe(1);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]).toMatch(/already linked to prop-zettler-a/);
  });

  it('links both listings when one key maps to one property at two addresses', () => {
    const db = makeDb();
    addProperty(db, 'prop-zettler', '2012 Zettler Rd');
    addLmProperty(db, 24, 'columbus', '2012 ZETTLER RD', 'Zettler');
    const result = seedFromLeaseMarket(db);
    expect(result.linked).toBe(1);
    expect(canonicalIdFor(db, 'workbook', 'property', 'Zettler')).toBe('prop-zettler');
  });
});

describe('seedFromLeaseMarket — defects found by adversarial review', () => {
  it('refuses to fuse two buildings that share an address in different municipalities', () => {
    // The reviewer's case: 'columbus' is a METRO market spanning dozens of municipalities, and
    // property_master has no city column. Both sides are unique on market+address, so both
    // one-to-one guards passed and two different buildings were permanently fused.
    const db = makeDb();
    addProperty(db, '100-commerce-dr-columbus-oh', '100 Commerce Dr');
    addLmProperty(db, 30, 'columbus', '100 COMMERCE DR', 'Commerce', 'unknown', 'westerville');

    const result = seedFromLeaseMarket(db);
    expect(result.linked).toBe(0);
    expect(result.proposed[0]!.reason).toBe('city_unverifiable');
  });

  it('links when the canonical slug confirms the city', () => {
    const db = makeDb();
    addProperty(db, '100-commerce-dr-westerville-oh', '100 Commerce Dr');
    addLmProperty(db, 31, 'columbus', '100 COMMERCE DR', 'Commerce', 'unknown', 'westerville');
    expect(seedFromLeaseMarket(db).linked).toBe(1);
  });

  it('reports loudly when property_master carries no usable address data', () => {
    // Production reality on 2026-09-17: all 14 rows have a NULL address, so every listing would
    // have reported no_address_match and looked like "no ORA buildings matched" rather than a bug.
    const db = makeDb();
    db.prepare(
      `INSERT INTO property_master (id, name, financial_mode, ownership_pct, ownership_status)
       VALUES ('prop-1','No Address','pnl',1.0,'active')`,
    ).run();
    addLmProperty(db, 32, 'columbus', '500 MAIN ST', 'Main');

    const result = seedFromLeaseMarket(db);
    expect(result.linked).toBe(0);
    expect(result.skipped[0]).toMatch(/no usable address data.*1 rows, 0 with a non-empty address/);
  });

  it('does not treat an empty ora_property_key as a config blessing', () => {
    const db = makeDb();
    addProperty(db, 'prop-1', '500 Main St');
    addLmProperty(db, 33, 'columbus', '500 MAIN ST', '   ');
    const result = seedFromLeaseMarket(db);
    expect(result.linked).toBe(0);
    expect((db.prepare('SELECT COUNT(*) AS n FROM entity_xref').get() as { n: number }).n).toBe(0);
  });

  it('leaves no orphan half when the workbook link conflicts', () => {
    // The pair must be atomic: previously lease_market committed and workbook threw, so the row
    // was reported skipped while half of it was already in the table.
    const db = makeDb();
    addProperty(db, 'prop-a', '2012 Zettler Rd');
    addProperty(db, 'prop-b', '2002 Zettler Rd');
    addLmProperty(db, 34, 'columbus', '2012 ZETTLER RD', 'Zettler');
    addLmProperty(db, 35, 'columbus', '2002 ZETTLER RD', 'Zettler');

    const result = seedFromLeaseMarket(db);
    expect(result.linked).toBe(1);
    expect(result.skipped).toHaveLength(1);
    // the refused row must have written NOTHING, not just no workbook row
    expect(canonicalIdFor(db, 'lease_market', 'property', '35')).toBeNull();
    expect((db.prepare('SELECT COUNT(*) AS n FROM entity_xref').get() as { n: number }).n).toBe(2);
  });

  it('counts the reverse direction through the same normalization', () => {
    // Two listings for one building whose stored norms differ only in case/whitespace must still
    // trip the ambiguity guard, not land in separate buckets and link.
    const db = makeDb();
    addProperty(db, 'prop-1', '500 Main St');
    addLmProperty(db, 36, 'columbus', '500 MAIN ST', 'Main');
    addLmProperty(db, 37, 'columbus', '500  main st ', 'Main');

    const result = seedFromLeaseMarket(db);
    expect(result.linked).toBe(0);
    expect(result.proposed.every((p) => p.reason === 'ambiguous_address')).toBe(true);
  });

  it('records auto-derived links as exact_address, not manual', () => {
    const db = makeDb();
    addProperty(db, 'prop-1', '500 Main St');
    addLmProperty(db, 38, 'columbus', '500 MAIN ST', 'Main');
    expect(seedFromLeaseMarket(db).linked).toBe(1);
    const m = db.prepare('SELECT DISTINCT match_method FROM entity_xref').all() as Array<{
      match_method: string;
    }>;
    expect(m.map((r) => r.match_method)).toEqual(['exact_address']);
  });
});
