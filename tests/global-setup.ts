// tests/global-setup.ts - vitest globalSetup (wired in vitest.config.ts).
//
// Runs once in the main process BEFORE the forked workers start, so the redirected TEMP/TMP/TMPDIR is
// inherited by every worker and by every child process a test spawns. See tests/support/temp-run-dir.ts
// for why (the suite leaks mkdtemp warehouses and filled the CI runner's disk).
import { tmpdir } from 'node:os';
import { ensureLocalData } from '../scripts/ensure-local-data';
import { holdHeavyLock, isHeavyRun, lockScript } from './support/heavy-run-lock';
import { createRunDir, redirectTmpEnv, removeRunDir, scheduleDeferredRemoval, sweepStaleRunDirs } from './support/temp-run-dir';

export default async function setup(): Promise<() => void> {
  // A full run waits its turn on this PC before doing anything else (tests/support/heavy-run-lock.ts).
  const releaseLock = isHeavyRun(process.argv, process.env, Boolean(process.stdin.isTTY))
    ? await holdHeavyLock(lockScript(), 'command-center vitest run')
    : (): void => {};

  // Real firm data is never tracked (ruling 2026-11-10): seed the committed synthetic stand-ins for
  // any manifest file absent from this checkout (never overwrites). postinstall does the same; this
  // covers a checkout whose install predates the change. Runs once, before the workers fork.
  ensureLocalData();

  const realRoot = tmpdir();
  const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };

  const swept = sweepStaleRunDirs(realRoot);
  if (swept > 0) console.warn(`[global-setup] swept ${swept} stale ocr-vitest run dir(s) from ${realRoot}`);

  const runDir = createRunDir(realRoot);
  redirectTmpEnv(runDir);

  return function teardown(): void {
    releaseLock();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (!removeRunDir(runDir)) {
      // Open SQLite handles can still lock files while workers wind down (Windows). Remove it right after this process exits.
      const deferred = scheduleDeferredRemoval(runDir);
      console.warn(`[global-setup] ${runDir} still locked; ${deferred ? 'removal deferred until this process exits' : 'the next run stale sweep will retry'}`);
    }
  };
}
