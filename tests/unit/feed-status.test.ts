import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FEED_STATUS_SCHEMA, readContractVersion, writeFeedStatus } from '../../server/warehouse/feed-status';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'feed-status-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const base = { feed: 'recorded-sales', repo: 'oxford-command-center', staleAfterDays: 9 };
const read = (feed = 'recorded-sales') => JSON.parse(readFileSync(join(dir, `${feed}.json`), 'utf8'));

describe('writeFeedStatus', () => {
  it('writes the schema fields on success', () => {
    const p = writeFeedStatus({ ...base, ok: true, at: '2026-12-18T10:00:00-05:00', asOf: '2026-12-17', rows: 412 }, dir);
    expect(p).toBe(join(dir, 'recorded-sales.json'));
    expect(read()).toEqual({
      schema: FEED_STATUS_SCHEMA, feed: 'recorded-sales', repo: 'oxford-command-center', contract_version: null,
      last_success: '2026-12-18T10:00:00-05:00', as_of: '2026-12-17', rows: 412, stale_after_days: 9, errors: [],
    });
  });

  it('a failed run keeps last_success, as_of and rows and records an error', () => {
    writeFeedStatus({ ...base, ok: true, at: '2026-12-18T10:00:00-05:00', asOf: '2026-12-17', rows: 412 }, dir);
    writeFeedStatus({ ...base, ok: false, errors: ['notion-quota'] }, dir);
    const s = read();
    expect(s.last_success).toBe('2026-12-18T10:00:00-05:00');
    expect(s.as_of).toBe('2026-12-17');
    expect(s.rows).toBe(412);
    expect(s.errors).toEqual(['notion-quota']);
  });

  it('a failed run with no prior success leaves last_success null and still names an error', () => {
    writeFeedStatus({ ...base, ok: false }, dir);
    const s = read();
    expect(s.last_success).toBeNull();
    expect(s.errors).toEqual(['run-failed']);
  });

  it('a later success clears errors', () => {
    writeFeedStatus({ ...base, ok: false, errors: ['x'] }, dir);
    writeFeedStatus({ ...base, ok: true, at: '2026-12-19T10:00:00-05:00', rows: 1 }, dir);
    expect(read().errors).toEqual([]);
  });

  it('recovers from a corrupt previous file', () => {
    writeFileSync(join(dir, 'recorded-sales.json'), '{not json', 'utf8');
    expect(writeFeedStatus({ ...base, ok: true, at: '2026-12-18T10:00:00-05:00', rows: 3 }, dir)).not.toBeNull();
    expect(read().rows).toBe(3);
  });

  it('rejects an unsafe feed name and never throws', () => {
    expect(writeFeedStatus({ ...base, feed: '../evil', ok: true }, dir)).toBeNull();
    expect(readdirSync(dir)).toEqual([]);
    expect(() => writeFeedStatus({ ...base, ok: true }, join(dir, 'a\0b'))).not.toThrow();
  });

  it('truncates error strings and leaves no temp file behind', () => {
    writeFeedStatus({ ...base, ok: true, errors: ['a'.repeat(500)] }, dir);
    expect(read().errors[0]).toHaveLength(200);
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });
});

describe('readContractVersion', () => {
  it('returns null when the contract file is absent', () => {
    expect(readContractVersion(join(dir, 'missing.json'))).toBeNull();
  });
  it('reads contract_version', () => {
    const f = join(dir, 'c.json');
    writeFileSync(f, JSON.stringify({ contract_version: '1.1.0' }));
    expect(readContractVersion(f)).toBe('1.1.0');
  });
});
