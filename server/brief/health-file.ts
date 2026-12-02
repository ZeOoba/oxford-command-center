import { existsSync, readFileSync } from 'node:fs';

/** Where the daily brief records its last run. The writer (server/brief/run.ts) and the reader
 *  (/api/health) must resolve the SAME path: the live server runs from the main-live worktree,
 *  which has no data/brief-health.json, so a reader hardcoded to the cwd-relative default read
 *  "missing" forever while the brief wrote to the checkout BRIEF_HEALTH_PATH names (2026-12-02).
 *  Resolved per call (not at import) so a test or caller can redirect it after the module loads. */
export const briefHealthPath = (): string => process.env.BRIEF_HEALTH_PATH ?? 'data/brief-health.json';

export interface BriefHealth {
  ranAt: string;
  briefSent: boolean;
  alertsSent: number;
  failures: string[];
}

/** Absent file → { health: null, error: null } ("no run recorded yet"). A torn or unparsable read
 *  (the brief task writing concurrently) → { health: null, error } so /api/health can grade it,
 *  never a throw that 500s the whole response (M4, 2026-09-23 review). */
export function readBriefHealth(): { health: BriefHealth | null; error: string | null; path: string } {
  const path = briefHealthPath();
  try {
    if (!existsSync(path)) return { health: null, error: null, path };
    return { health: JSON.parse(readFileSync(path, 'utf8')) as BriefHealth, error: null, path };
  } catch (err) {
    return { health: null, error: err instanceof Error ? err.message : String(err), path };
  }
}
