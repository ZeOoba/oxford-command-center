import { describe, it, expect } from 'vitest';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { PY_SCANNER_SHA256, scannerDigest } from '../../scripts/prepush-confidential-scan.mjs';
import { WRAPPER } from '../../scripts/install-git-hooks';

// scripts/prepush_confidential_scan.py is the shared, refute-hardened confidential-TERM scanner that
// the installed pre-push hook runs first (scripts/install-git-hooks.ts). It is VENDORED byte-identical
// from ora-skills (tools/prepush_confidential_scan.py), with its own end-to-end suite
// (scripts/test_prepush_confidential_scan.py) and the ora-skills shim that suite installs
// (scripts/hooks/pre-push, a test fixture here: OCC's real hook is the WRAPPER template).
//
// This file runs that suite inside `npm test`, so the CI gate job (and `npm run gate`) exercises the
// Python scanner with no workflow change. It FAILS, never skips, when no Python 3.8+ is found: the
// hook itself blocks every push without one.

const ROOT = process.cwd();

/** Same candidate order and isolated (-I) probe as the hook (a WindowsApps `python` stub fails it). */
function findPython(): string | null {
  for (const c of ['python', 'python3', 'py']) {
    const r = spawnSync(c, ['-I', '-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)'], { stdio: 'ignore' });
    if (r.status === 0) return c;
  }
  return null;
}

// Blob ids (`git hash-object`, LF-normalized) of the shared files as on ora-skills main 3547f79
// (ZeOoba/ora-skills#484: split addresses and over-cap files; #344: the private exposure denylist; #269: ref lines split by Unicode separators fail closed; earlier #257 duplicate
// roster keys, #261/#263 the shim): tools/prepush_confidential_scan.py,
// tools/test_prepush_confidential_scan.py and tools/hooks/pre-push. ora-pm takes the same
// version in ZeOoba/ora-pm#159. Re-vendor all three together from ora-skills main and update these
// ids AND PY_SCANNER_SHA256 in the same commit; an edit made only here would fork the shared scanner.
const VENDORED = {
  'scripts/prepush_confidential_scan.py': '64bb7a7eafc7b9ebc1dddcea6a45934e6623c624',
  'scripts/test_prepush_confidential_scan.py': 'aa97a3ab55fcc90be01a37114e2a6880bfda4880',
  'scripts/hooks/pre-push': '785c91047c2b6aa3bf16e007385366d7d0926abd',
} as const;

/** Runs every Nth test of the vendored suite from offset i, printing how many the suite holds. The suite file is
 *  pinned byte-identical, so the split lives here. */
const PART = [
  'import sys, unittest',
  'sys.path.insert(0, sys.argv[1])',
  'i, n = int(sys.argv[2]), int(sys.argv[3])',
  'def flat(s):',
  '    for t in s:',
  '        if isinstance(t, unittest.TestSuite): yield from flat(t)',
  '        else: yield t',
  "tests = list(flat(unittest.defaultTestLoader.loadTestsFromName('test_prepush_confidential_scan')))",
  "print('discovered', len(tests), flush=True)",
  'r = unittest.TextTestRunner(verbosity=2).run(unittest.TestSuite(tests[i::n]))',
  'sys.exit(0 if r.wasSuccessful() else 1)',
].join('\n');
const PARTS = 4;

function runPart(py: string, i: number): Promise<{ status: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    // No scripts/__pycache__ left in the (often shared) checkout.
    const child = spawn(py, ['-c', PART, join(ROOT, 'scripts'), String(i), String(PARTS)], {
      cwd: ROOT,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => (out += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (out += d));
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, out }));
  });
}

describe('vendored Python confidential-term scanner', () => {
  it('is byte-identical to the pinned ora-skills copy', () => {
    for (const [path, blob] of Object.entries(VENDORED)) {
      expect(execFileSync('git', ['hash-object', join(ROOT, path)], { cwd: ROOT, encoding: 'utf8' }).trim(), path).toBe(blob);
    }
  });

  // The hook runs only a scanner whose SHA-256 is PY_SCANNER_SHA256 (merge gate PR 577 round 2), so a
  // re-vendor must update that pin in the same commit as the blob id above.
  it('matches the SHA-256 pin the hook checks before running it', () => {
    expect(scannerDigest(readFileSync(join(ROOT, 'scripts', 'prepush_confidential_scan.py')))).toBe(PY_SCANNER_SHA256);
    expect(WRAPPER).toContain(`"${PY_SCANNER_SHA256}"`);
  });

  it(
    'passes its own end-to-end suite (real pushes against a synthetic roster)',
    async () => {
      const py = findPython();
      expect(py, 'no Python 3.8+ on PATH: the pre-push hook blocks every push without one').not.toBeNull();
      const parts = await Promise.all(Array.from({ length: PARTS }, (_, i) => runPart(py as string, i)));
      for (const [i, p] of parts.entries()) expect(p.status, `part ${i}\n${p.out}`.slice(-4000)).toBe(0);
      // Every test the suite holds ran in exactly one part.
      const count = (re: RegExp) => parts.map((p) => Number(re.exec(p.out)?.[1] ?? NaN));
      const discovered = count(/discovered (\d+)/);
      expect(discovered[0]).toBeGreaterThan(0);
      expect(new Set(discovered).size).toBe(1);
      expect(count(/Ran (\d+) tests? in/).reduce((a, n) => a + n, 0)).toBe(discovered[0]);
    },
    // Above the suite-wide 60 s budget on purpose (vitest.config.ts forbids only LOWER per-test
    // budgets): ~100 real pushes, split over 4 processes, take about 4.5 min on a busy Windows laptop. Run as
    // one process they passed 20 min there (2026-12-22).
    20 * 60_000,
  );
});
