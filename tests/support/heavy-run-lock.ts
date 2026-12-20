// tests/support/heavy-run-lock.ts
//
// One heavy test run at a time on Gabriel's PC, across every Claude session and repo (2026-12-19).
// An unfiltered `vitest run` starts about one worker per core; several at once pinned the machine and
// timed out unrelated tests. The lock itself is ~/.claude/hooks/lib/heavy_lock.py. Its `hold` command
// prints "READY <state>" when it is this run's turn and keeps the lock until its stdin closes, which
// also happens if this process dies, so a crashed run can never block the next one.
//
// The lock only ever delays a run. No lock file, no python, a crash or the wait limit all mean "run now".
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const lockScript = (): string => join(homedir(), '.claude', 'hooks', 'lib', 'heavy_lock.py');

// Options whose value may be the next word, so that word is not a file filter.
const TAKES_VALUE = new Set([
  '-c', '--config', '-r', '--root', '--dir', '--reporter', '--outputFile', '--shard', '--project', '--pool',
  '--maxWorkers', '--exclude', '--environment', '--mode', '--bail', '--retry', '--testTimeout', '--hookTimeout',
]);

/**
 * True for a full one-shot run: not watch mode, not CI, and no file or name filter. Without `run`,
 * vitest watches only when it has a terminal, so `vitest` started by a Claude session is one-shot.
 * Guessing wrong costs a wait, or one run that does not queue; it never changes what runs.
 */
export function isHeavyRun(argv: readonly string[], env: NodeJS.ProcessEnv, isTTY: boolean): boolean {
  if (env.CI || env.GITHUB_ACTIONS) return false;
  const args = argv.slice(2);
  const command = args[0] === 'run';
  const watching = args.some((a) => a === '-w' || a === '--watch' || a === '--ui');
  if (watching || (!command && !args.includes('--run') && isTTY)) return false;
  return args
    .slice(command ? 1 : 0)
    .every((a, i, rest) => a.startsWith('-') || TAKES_VALUE.has(rest[i - 1] ?? ''));
}

/** Waits for this run's turn. Resolves to a release function; never rejects. */
export function holdHeavyLock(script: string, label: string, python = 'python'): Promise<() => void> {
  const nothing = (): void => {};
  if (!existsSync(script)) return Promise.resolve(nothing);
  return new Promise((done) => {
    const child = spawn(python, [script, 'hold', '--label', label], {
      stdio: ['pipe', 'pipe', 'inherit'],
      windowsHide: true,
    });
    let marked = false;
    let out = '';
    const release = (): void => {
      if (marked) delete process.env.ORA_HEAVY_LOCK_HELD;
      marked = false;
      child.stdin.end();
    };
    child.stdin.on('error', nothing);
    child.on('error', () => done(nothing));
    child.on('exit', () => done(nothing));
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      const state = /^READY (\w+)\r?\n/m.exec(out)?.[1];
      if (!state) return;
      // Tests that start a gate or suite of their own must not wait for this run.
      if (state !== 'nested' && state !== 'off') {
        process.env.ORA_HEAVY_LOCK_HELD = '1';
        marked = true;
      }
      // Never keep vitest alive just for the lock process.
      child.unref();
      (child.stdout as unknown as { unref?: () => void }).unref?.();
      (child.stdin as unknown as { unref?: () => void }).unref?.();
      done(release);
    });
  });
}
