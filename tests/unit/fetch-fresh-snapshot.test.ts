// @vitest-environment node
// The hand-run AR import (scripts/ar-import.ts) skips a balance older than the saved one. It used to
// compare against GET /api/snapshot alone, the server's cached copy, so a report the headless feed had
// just imported was invisible and an older one could replace it.
import { describe, it, expect, vi } from 'vitest';
import { fetchFreshSnapshotForImport } from '../../server/ar/fetch-fresh-snapshot';
import { filterAgainstPersisted } from '../../server/ar/resolve-latest';
import { ORA_CLIENT_HEADER } from '../../src/contracts/client-header';

const URL = 'http://localhost:3000';
const OK = { status: 'fresh', source: 'workbook', lastError: null };
const aged = (d90: number, asOfDate: string) => ({ d30: 0, d60: 0, d90, d90plus: 0, asOfDate, sourceFile: 'x' });

/** A server whose cached snapshot only catches up with the saved file when it is refreshed. */
function server(state: unknown = OK, refreshStatus = 200) {
  let served = aged(0, '2026-12-01');
  const calls: string[] = [];
  const doFetch = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${url.slice(URL.length)}`);
    if (url.endsWith('/api/refresh')) {
      expect(new Headers(init?.headers).has(ORA_CLIENT_HEADER)).toBe(true);
      served = aged(5000, '2026-12-20');
      return Response.json({ state }, { status: refreshStatus });
    }
    return Response.json({ snapshot: { leases: [{ id: 'l1', tenantName: 'Alpha Widgets LLC', company: null }], tenantArrears: { l1: served } }, state });
  });
  return { doFetch: doFetch as unknown as typeof fetch, calls };
}

describe('fetchFreshSnapshotForImport', () => {
  it('refreshes first, so an older report is skipped against a balance another process just saved', async () => {
    const s = server();
    const { tenantArrears } = await fetchFreshSnapshotForImport(URL, s.doFetch);
    expect(s.calls).toEqual(['POST /api/refresh', 'GET /api/snapshot']);
    const older = { leaseId: 'l1', tenant: 'Alpha Widgets LLC', arrears: { ...aged(0, '2026-12-10'), asOfDate: new Date('2026-12-10') } };
    const { toWrite, rejectedStale } = filterAgainstPersisted([older], tenantArrears);
    expect(toWrite).toEqual([]);
    expect(rejectedStale.map((r) => r.leaseId)).toEqual(['l1']);
  });

  it.each([
    ['the saved balances could not be re-read', { ...OK, lastError: 'overlay.json could not be re-read: EBUSY' }],
    ['the workbook could not be read', { status: 'fresh', source: 'snapshot-fallback', lastError: 'workbook locked' }],
    ['nothing could be loaded', { status: 'error', source: 'none', lastError: null }],
    ['another refresh is still running', { ...OK, status: 'refreshing' }],
    ['the reply has no state', null],
  ])('stops when %s, and never reads the old snapshot', async (_label, state) => {
    const s = server(state);
    await expect(fetchFreshSnapshotForImport(URL, s.doFetch)).rejects.toThrow(/cannot confirm which balances are newest/);
    expect(s.calls).toEqual(['POST /api/refresh']);
  });

  it('stops when the refresh request fails', async () => {
    const s = server(OK, 500);
    await expect(fetchFreshSnapshotForImport(URL, s.doFetch)).rejects.toThrow(/500/);
  });
});
