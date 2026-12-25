// server/ar/fetch-fresh-snapshot.ts
//
// The saved balances scripts/ar-import.ts checks an older report against. GET /api/snapshot is the
// server's cached copy: a sweep by scripts/ar-import-headless.ts (another process) is not in it until the
// server refreshes, so the check could pass an older report over a newer balance. Refresh first, and stop
// unless the server says it re-read both the workbook and overlay.json (BrainState.lastError is null).
// A sweep landing between this read and the write is still not seen.
// Its own module because scripts/ar-import.ts runs main() on import, so tests cannot load it.
import { ORA_CLIENT_HEADERS } from '../../src/contracts/client-header';
import type { BrainState } from '../../src/contracts/brain';
import { parseSnapshotForImport, type SnapshotForImport } from './parse-snapshot-for-import';

export async function fetchFreshSnapshotForImport(server: string, doFetch: typeof fetch = fetch): Promise<SnapshotForImport> {
  const refreshed = await doFetch(`${server}/api/refresh`, { method: 'POST', headers: ORA_CLIENT_HEADERS });
  if (!refreshed.ok) throw new Error(`/api/refresh returned ${refreshed.status}`);
  const { state } = (await refreshed.json()) as { state?: Partial<BrainState> };
  if (state?.status !== 'fresh' || state.source !== 'workbook' || state.lastError !== null) {
    throw new Error(
      `The Command Center could not refresh, so this import cannot confirm which balances are newest. Nothing was written. ` +
        `Fix this and run it again: ${state?.lastError ?? `server status ${state?.status ?? 'unknown'}`}`,
    );
  }
  const resp = await doFetch(`${server}/api/snapshot`);
  if (!resp.ok) throw new Error(`/api/snapshot returned ${resp.status}`);
  return parseSnapshotForImport(await resp.json());
}
