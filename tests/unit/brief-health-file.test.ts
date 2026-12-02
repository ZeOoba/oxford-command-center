import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { briefHealthPath, readBriefHealth } from '../../server/brief/health-file';

describe('brief-health file location', () => {
  let saved: string | undefined;
  let dir: string;
  beforeEach(() => {
    saved = process.env.BRIEF_HEALTH_PATH;
    dir = mkdtempSync(join(tmpdir(), 'brief-health-'));
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.BRIEF_HEALTH_PATH;
    else process.env.BRIEF_HEALTH_PATH = saved;
  });

  it('reads the file BRIEF_HEALTH_PATH names, not the cwd-relative default', () => {
    const p = join(dir, 'brief-health.json');
    writeFileSync(p, JSON.stringify({ ranAt: '2026-12-02T11:00:00Z', briefSent: true, alertsSent: 2, failures: [] }));
    process.env.BRIEF_HEALTH_PATH = p;
    expect(briefHealthPath()).toBe(p);
    const r = readBriefHealth();
    expect(r.error).toBeNull();
    expect(r.health?.ranAt).toBe('2026-12-02T11:00:00Z');
    expect(r.health?.alertsSent).toBe(2);
  });

  it('falls back to data/brief-health.json when the env var is unset', () => {
    delete process.env.BRIEF_HEALTH_PATH;
    expect(briefHealthPath()).toBe('data/brief-health.json');
  });

  it('absent file is "no run recorded" (null, no error)', () => {
    process.env.BRIEF_HEALTH_PATH = join(dir, 'nope.json');
    expect(readBriefHealth()).toMatchObject({ health: null, error: null });
  });

  it('a torn write is an error, never a throw', () => {
    const p = join(dir, 'torn.json');
    writeFileSync(p, '{"ranAt": "2026-12');
    process.env.BRIEF_HEALTH_PATH = p;
    const r = readBriefHealth();
    expect(r.health).toBeNull();
    expect(r.error).toEqual(expect.any(String));
  });

  it('neither the /api/health reader nor the brief writer hardcodes the path', () => {
    // 2026-12-02: index.ts read the literal 'data/brief-health.json' while run.ts wrote BRIEF_HEALTH_PATH,
    // so a server whose cwd lacks data/ (the main-live worktree) graded the brief "missing" forever.
    for (const f of ['server/index.ts', 'server/brief/run.ts']) {
      const src = readFileSync(f, 'utf8');
      expect(src, f).not.toMatch(/['"`]data\/brief-health\.json['"`]/);
    }
  });
});
