// tests/unit/heavy-run-lock.test.ts - the queue for full vitest runs (tests/support/heavy-run-lock.ts).
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { holdHeavyLock, isHeavyRun } from '../support/heavy-run-lock';

describe('isHeavyRun', () => {
  const heavy = (args: string[], env: Record<string, string> = {}, isTTY = true) =>
    isHeavyRun(['node', 'vitest.mjs', ...args], env as NodeJS.ProcessEnv, isTTY);
  it('queues full runs only', () => {
    expect(heavy(['run'])).toBe(true);
    expect(heavy(['run', '--coverage'])).toBe(true);
    expect(heavy(['--run'])).toBe(true);
    expect(heavy(['run', '--reporter', 'dot'])).toBe(true); // an option's value is not a file filter
    expect(heavy(['run', '--config', './vitest.config.ts', '--shard', '1/2'])).toBe(true);
    expect(heavy([], {}, false)).toBe(true); // no terminal: vitest runs once and exits
    expect(heavy(['--watch'], {}, false)).toBe(false);
    expect(heavy(['run', 'tests/unit/a.test.ts'])).toBe(false);
    expect(heavy(['run', '--coverage', 'tests/unit/a.test.ts'])).toBe(false);
    expect(heavy(['run', 'lease'])).toBe(false);
    expect(heavy([])).toBe(false); // watch mode would hold the lock all day
    expect(heavy(['run'], { CI: 'true' })).toBe(false);
  });
});

describe('holdHeavyLock', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'heavy-lock-'));
    vi.stubEnv('ORA_HEAVY_LOCK_HELD', undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });
  // The stand-in lock is a node script: these tests must not need python or ~/.claude.
  const script = (body: string): string => {
    const p = join(dir, 'lock.cjs');
    writeFileSync(p, body);
    return p;
  };

  it('waits for READY, marks children as nested, and lets go on release', async () => {
    const gone = join(dir, 'released');
    const s = script(
      `setTimeout(() => console.log('READY held'), 200);` +
        `process.stdin.resume().on('end', () => { require('fs').writeFileSync(${JSON.stringify(gone)}, ''); process.exit(0); });`,
    );
    const release = await holdHeavyLock(s, 'x', process.execPath);
    expect(process.env.ORA_HEAVY_LOCK_HELD).toBe('1');
    expect(existsSync(gone)).toBe(false);
    release();
    expect(process.env.ORA_HEAVY_LOCK_HELD).toBeUndefined();
    await vi.waitFor(() => expect(existsSync(gone)).toBe(true), { timeout: 20_000 });
  });

  it('runs anyway when the lock is missing, crashes, has no interpreter, or reached its limit', async () => {
    (await holdHeavyLock(join(dir, 'absent.py'), 'x', process.execPath))();
    (await holdHeavyLock(script('process.exit(3)'), 'x', process.execPath))();
    (await holdHeavyLock(script(''), 'x', join(dir, 'no-such-python')))();
    const release = await holdHeavyLock(script(`console.log('READY timeout')`), 'x', process.execPath);
    expect(process.env.ORA_HEAVY_LOCK_HELD).toBe('1'); // its children must not queue again
    release();
    expect(process.env.ORA_HEAVY_LOCK_HELD).toBeUndefined();
  });
});

describe('global setup', () => {
  it('takes the lock for a full run and lets go in teardown', async () => {
    const events: string[] = [];
    vi.resetModules();
    vi.doMock('../support/heavy-run-lock', () => ({
      isHeavyRun: () => true,
      lockScript: () => 'x',
      holdHeavyLock: async () => {
        events.push('hold');
        return () => events.push('release');
      },
    }));
    vi.doMock('../../scripts/ensure-local-data', () => ({ ensureLocalData: () => events.push('work') }));
    vi.doMock('../support/temp-run-dir', () => ({
      createRunDir: () => 'run-dir',
      redirectTmpEnv: () => {},
      removeRunDir: () => true,
      scheduleDeferredRemoval: () => true,
      sweepStaleRunDirs: () => 0,
    }));
    try {
      const { default: setup } = await import('../global-setup');
      const teardown = await setup();
      expect(events).toEqual(['hold', 'work']);
      teardown();
      expect(events).toEqual(['hold', 'work', 'release']);
    } finally {
      vi.doUnmock('../support/heavy-run-lock');
      vi.doUnmock('../../scripts/ensure-local-data');
      vi.doUnmock('../support/temp-run-dir');
      vi.resetModules();
    }
  });
});
