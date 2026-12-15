// @vitest-environment node
import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../../server/warehouse/migrate';
import { hasDraftMarker, hasGuarantyTitle, mayHoldGuaranty, registerDocument } from '../../server/warehouse/lease-documents';

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

describe('hasDraftMarker', () => {
  it('flags a draft, and says nothing about a typed signature block', () => {
    expect(hasDraftMarker('DRAFT - FOR DISCUSSION ONLY')).toBe(true);
    expect(hasDraftMarker('IN WITNESS WHEREOF  By: ______________  Date: __________')).toBe(false);
  });
});

const TYPED = 'An ordinary typed page of the lease, with nothing on it that needs a second look. '.repeat(4);

describe('mayHoldGuaranty', () => {
  it.each([
    ['Personal Guaranty.pdf', TYPED],
    ['Lease.pdf', `${TYPED}\nEXHIBIT D \u2014 GUARANTY`],
    ['Lease.pdf', `${TYPED}\nG U A R A N T Y`],
    ['Lease.pdf', `${TYPED}\nTenant shall cause Guarantor to sign`],
    ['Lease.pdf', 'Bates 0001'], // a scan: nothing to check, so a person has to
  ])('stops %s until a person has looked', (name, page) => expect(mayHoldGuaranty(name, [TYPED, page])).toBe(true));

  it('lets through a typed lease that never mentions one', () => {
    expect(mayHoldGuaranty('Lease.pdf', [TYPED])).toBe(false);
  });
});

describe('hasGuarantyTitle', () => {
  it.each(['GUARANTY OF LEASE AGREEMENT', 'UNCONDITIONAL GUARANTY OF PAYMENT AND PERFORMANCE', 'JOINDER BY GUARANTOR', 'GUARANTY.',
    'Guaranty of Lease', 'Personal Guaranty', 'Exhibit C - Guaranty of Payment and Performance',
    'Exhibit 3 - Guaranty of Lease', 'Exhibit C-1 - Guaranty of Lease',
    'EXHIBIT C-GUARANTY OF LEASE', 'Exhibit C\u2013Guaranty of Lease', 'EXHIBIT "C"-GUARANTY', 'EXHIBIT GUARANTY OF LEASE', 'ADDENDUM GUARANTY', 'Guaranty of Lease dated January 1, 2024', 'Unconditional Guaranty in Favor of Landlord',
    'Exhibit No. 2 - Guaranty of Lease', 'Appendix 2 - Guaranty of Lease', 'Rider 2 Guaranty of Lease', 'Exhibit 10(a) Guaranty',
    'Exhibit C.1.2 Guaranty of Lease', 'Schedule 2.1(a) Guaranty', 'Guaranty Agreement 2024', 'Guaranty, Page 1',
    'Appendix (b) Guaranty', 'Appendix (b): Guaranty', 'Exhibit No. 2 - Guaranty of lease', 'PARAGRAPH 3 GUARANTY OF LEASE'])(
    'recognizes "%s"',
    (title) => expect(hasGuarantyTitle(`page text\n${title}\nmore`)).toBe(true),
  );
  it.each(['Tenant shall cause the GUARANTY to be signed', 'GUARANTOR: NONE', 'GUARANTOR:', 'GUARANTY: NONE',
    'Guaranty: None', 'Guaranty: N/A', 'GUARANTY: N/A', 'Guaranty: Not Applicable', 'Guaranty: None Required',
    'Article XXV Guaranty', 'Guaranty.', '25. Guaranty', '25.1 Guaranty', 'Section 25 Guaranty', 'Paragraph 25 Guaranty', 'Clause 25 - Guaranty', 'Guaranty of even date herewith', 'The Guaranty shall survive'])('ignores "%s"', (line) =>
    expect(hasGuarantyTitle(line)).toBe(false),
  );
});

describe('registerDocument', () => {
  it('stores the document and returns a stable id for the same hash', () => {
    const db = makeDb();
    const input = {
      sha256: 'abc123', path: 'C:/leases/Lease.pdf', docType: 'lease' as const,
      leaseCanonicalId: 'lease-1', chainSeq: 0, executed: 'yes' as const, pageCount: 3,
    };
    const id1 = registerDocument(db, input);
    const id2 = registerDocument(db, input);
    expect(id1).toBe(id2);
    expect((db.prepare('SELECT COUNT(*) AS n FROM documents').get() as { n: number }).n).toBe(1);
  });

  it('applies a corrected executed flag and chain position on re-scan', () => {
    const db = makeDb();
    const input = {
      sha256: 'abc123', path: 'C:/leases/Amendment.pdf', docType: 'amendment' as const,
      leaseCanonicalId: 'lease-1', chainSeq: 1, executed: 'yes' as const, pageCount: 3,
    };
    registerDocument(db, input);
    registerDocument(db, { ...input, executed: 'no', chainSeq: 2 });
    expect(db.prepare('SELECT executed, chain_seq FROM documents').get()).toEqual({ executed: 'no', chain_seq: 2 });
    expect(() => registerDocument(db, { ...input, leaseCanonicalId: 'lease-2' })).toThrow(/already registered/);
  });

  it('marks a guaranty as PII-bearing automatically', () => {
    const db = makeDb();
    registerDocument(db, {
      sha256: 'def456', path: 'C:/leases/Guaranty.pdf', docType: 'guaranty',
      leaseCanonicalId: 'lease-1', chainSeq: 2, executed: 'yes', pageCount: 2,
    });
    registerDocument(db, {
      sha256: 'ghi789', path: 'C:/leases/Amendment.pdf', docType: 'guaranty',
      leaseCanonicalId: 'lease-1', chainSeq: 3, executed: 'yes', pageCount: 2,
    });
    registerDocument(db, {
      sha256: 'ghi789', path: 'C:/leases/Amendment.pdf', docType: 'amendment',
      leaseCanonicalId: 'lease-1', chainSeq: 3, executed: 'yes', pageCount: 2,
    });
    // A document first mistyped as a guaranty must not stay excluded after the type is corrected.
    expect(db.prepare('SELECT contains_pii AS p FROM documents WHERE sha256=?').get('ghi789')).toEqual({ p: 0 });
    expect((db.prepare('SELECT contains_pii AS p FROM documents WHERE sha256=?').get('def456') as { p: number }).p).toBe(1);
  });
});
