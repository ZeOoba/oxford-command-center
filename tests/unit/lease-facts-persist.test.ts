// @vitest-environment node
import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../../server/warehouse/migrate';
import { addFact, correctFact, persistFacts, rejectFact, verifyFact } from '../../server/warehouse/lease-facts-persist';
import { auditTrail } from '../../server/warehouse/audit';

const PAGES = ['LEASE AGREEMENT', 'The Term expires January 31, 2029.'];
const QUOTE = 'The Term expires January 31, 2029.';

let db: Database.Database;
beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  db.prepare(
    `INSERT INTO documents (document_id, sha256, path, doc_type, lease_canonical_id, landed_at)
     VALUES ('doc-1','h1','C:/x.pdf','lease','lease-1','2026-09-17T00:00:00Z')`,
  ).run();
});

const base = {
  leaseCanonicalId: 'lease-1',
  documentId: 'doc-1',
  pages: PAGES,
  needsHuman: [] as number[],
  runId: 'run-1',
  extractorVersion: 'lease-extract-v1',
};
const expires = { values: { expiration_date: '2029-01-31' }, quotes: { expiration_date: QUOTE } };

const live = () =>
  db.prepare("SELECT value_json AS v, status, page, quote_on_page AS q FROM lease_facts WHERE status <> 'superseded'").all();
const liveId = () =>
  (db.prepare("SELECT fact_id AS id FROM lease_facts WHERE status <> 'superseded'").get() as { id: string }).id;
const openObligations = () => db.prepare("SELECT COUNT(*) AS n FROM obligations WHERE status = 'open'").get();
const addObligation = () =>
  db.prepare(
    `INSERT INTO obligations (obligation_id, lease_canonical_id, kind, responsible_party, source_fact_ids)
     VALUES ('o1','lease-1','renewal_notice','tenant','[]')`,
  ).run();

describe('persistFacts', () => {
  it('writes a verifiable fact as extracted with its resolved page', () => {
    expect(persistFacts(db, { ...base, ...expires })).toEqual({ written: 1, disputed: [] });
    expect(live()).toEqual([{ v: '"2029-01-31"', status: 'extracted', page: 2, q: 1 }]);
  });

  it.each([
    ['a quote found on no page', { values: { expiration_date: '2031-12-31' }, quotes: { expiration_date: 'The Term expires December 31, 2031.' } }],
    ['a quote that states a different value', { values: { expiration_date: '2034-01-31' }, quotes: { expiration_date: QUOTE } }],
    ['a value with no quote', { values: { expiration_date: '2029-01-31' }, quotes: {} }],
    ['a quote with no value', { values: {}, quotes: { expiration_date: QUOTE } }],
    ['a value with the wrong shape', { values: {}, quotes: {}, invalid: ['expiration_date'] }],
    ['a quote on a page that needs a human', { ...expires, needsHuman: [2] }],
  ])('disputes %s', (_name, over) => {
    expect(persistFacts(db, { ...base, ...over }).disputed).toEqual(['expiration_date']);
    expect(live()).toMatchObject([{ status: 'disputed' }]);
  });

  it('disputes a quote that is clean on one page but marked on another', () => {
    persistFacts(db, { ...base, ...expires, pages: [QUOTE, QUOTE], needsHuman: [2] });
    expect(live()).toMatchObject([{ status: 'disputed', page: 2, q: 0 }]);
  });
});

describe('re-running extraction', () => {
  it('replaces unverified facts and leaves one live row', () => {
    persistFacts(db, { ...base, ...expires });
    persistFacts(db, { ...base, ...expires });
    expect(live()).toMatchObject([{ status: 'extracted' }]);
  });

  it('never overrides a verified or corrected fact', () => {
    persistFacts(db, { ...base, ...expires });
    correctFact(db, liveId(), '2027-01-31', 'gabriel');
    expect(persistFacts(db, { ...base, ...expires }).written).toBe(0);
    expect(live()).toMatchObject([{ v: '"2027-01-31"', status: 'verified' }]);
  });

  it('does not bring back a value a person rejected, but does raise a new one', () => {
    persistFacts(db, { ...base, ...expires });
    rejectFact(db, liveId(), 'gabriel');
    persistFacts(db, { ...base, ...expires });
    expect(live()).toEqual([]);
    persistFacts(db, { ...base, values: { expiration_date: '2031-01-31' }, quotes: {} });
    expect(live()).toMatchObject([{ v: '"2031-01-31"', status: 'disputed' }]);
  });

  it('disputes a field that a later run no longer finds', () => {
    persistFacts(db, { ...base, ...expires });
    persistFacts(db, { ...base, values: {}, quotes: {} });
    expect(live()).toMatchObject([{ v: 'null', status: 'disputed' }]);
  });
});

describe('decisions by a person', () => {
  it('marks a fact verified and records who did it', () => {
    persistFacts(db, { ...base, ...expires });
    const id = liveId();
    verifyFact(db, id, 'gabriel');
    expect(db.prepare('SELECT status, verified_by FROM lease_facts').get()).toEqual({ status: 'verified', verified_by: 'gabriel' });
    expect(auditTrail(db, 'lease_facts', id).map((e) => e.action)).toEqual(['verify']);
  });

  it('refuses to verify a fact with no value', () => {
    persistFacts(db, { ...base, values: {}, quotes: { expiration_date: QUOTE } });
    expect(() => verifyFact(db, liveId(), 'gabriel')).toThrow(/no value/);
  });

  it('supersedes rather than overwrites when a person corrects a value', () => {
    persistFacts(db, { ...base, ...expires });
    const original = liveId();
    const replacement = correctFact(db, original, '2029-02-28', 'gabriel');
    expect(db.prepare('SELECT status, superseded_by FROM lease_facts WHERE fact_id = ?').get(original)).toEqual({
      status: 'superseded',
      superseded_by: replacement,
    });
    expect(auditTrail(db, 'lease_facts', original).map((e) => e.action)).toEqual(['correct']);
    expect(() => correctFact(db, replacement, '02/28/2029', 'gabriel')).toThrow(/YYYY-MM-DD/);
  });

  it('refuses an id that was already replaced or rejected', () => {
    persistFacts(db, { ...base, ...expires });
    const original = liveId();
    const replacement = correctFact(db, original, '2027-01-31', 'gabriel');
    expect(() => verifyFact(db, original, 'gabriel')).toThrow(/replaced or rejected/);
    expect(() => correctFact(db, original, '2028-01-31', 'gabriel')).toThrow(/replaced or rejected/);
    rejectFact(db, replacement, 'gabriel');
    expect(live()).toEqual([]);
    expect(() => verifyFact(db, replacement, 'gabriel')).toThrow(/replaced or rejected/);
  });

  it('adds a term the extraction missed, once', () => {
    const input = { documentId: 'doc-1', field: 'expiration_date', value: '2031-01-31', page: 2, actor: 'gabriel' };
    const id = addFact(db, input);
    expect(live()).toEqual([{ v: '"2031-01-31"', status: 'verified', page: 2, q: 0 }]);
    expect(auditTrail(db, 'lease_facts', id).map((e) => e.action)).toEqual(['add']);
    expect(() => addFact(db, input)).toThrow(/already has expiration_date/);
  });

  it('drops open obligations whenever a fact changes', () => {
    const changes: Array<() => void> = [
      () => persistFacts(db, { ...base, ...expires }),
      () => verifyFact(db, liveId(), 'gabriel'),
      () => correctFact(db, liveId(), '2027-01-31', 'gabriel'),
      () => rejectFact(db, liveId(), 'gabriel'),
      () => addFact(db, { documentId: 'doc-1', field: 'guaranty', value: 'none', page: 1, actor: 'gabriel' }),
    ];
    for (const change of changes) {
      addObligation();
      change();
      expect(openObligations()).toEqual({ n: 0 });
    }
  });
});
