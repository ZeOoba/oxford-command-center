// @vitest-environment node
// OI-027 guard: a test that vi.mock()s a Node builtin must pin the node environment (jsdom can make the
// mock a silent no-op). Scanner lives in tests/support/vi-mock-node-builtin-guard.ts. Runs inside
// `npm run test`, so it is part of both `gate` and `gate:ci` with no package.json change.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  checkTestSource,
  findBuiltinMocks,
  hasNodeEnvDocblock,
  isNodeBuiltinSpecifier,
} from '../support/vi-mock-node-builtin-guard';

// Files exempt from the docblock requirement, keyed by repo-relative posix path -> reason. Empty on
// purpose: every current violator was fixed by adding the docblock. Adding an entry needs a reason
// the test still passes for the right thing under jsdom; stale entries fail the test below.
const ALLOWLIST: Readonly<Record<string, string>> = {};

describe('scanner: positive fixtures (must be flagged)', () => {
  it.each([
    ["vi.mock('node:fs');"],
    ['vi.mock("node:fs/promises", async () => ({}));'],
    ["vi.mock('fs');"],
    ["vi.mock('child_process', () => ({}));"],
    ["vi.doMock('node:os', () => ({}));"],
    ["vi.mock(`node:path`);"],
    ["vi . mock (\n  'node:crypto',\n);"],
  ])('flags %s with no docblock', (body) => {
    const v = checkTestSource(`import { vi } from 'vitest';\n${body}\n`);
    expect(v).not.toBeNull();
  });

  it('ignores a docblock that is not in the leading comment block', () => {
    const src = "import { vi } from 'vitest';\n// @vitest-environment node\nvi.mock('node:fs');\n";
    expect(hasNodeEnvDocblock(src)).toBe(false);
    expect(checkTestSource(src)).not.toBeNull();
  });

  it('ignores a docblock naming a different environment', () => {
    const src = "// @vitest-environment jsdom\nvi.mock('node:fs');\n";
    expect(checkTestSource(src)).not.toBeNull();
  });

  it('reports every distinct specifier and the first line', () => {
    const src = "import x from 'y';\nvi.mock('node:fs');\nvi.mock('node:fs');\nvi.mock('os');\n";
    expect(checkTestSource(src)).toEqual({ specifiers: ['node:fs', 'os'], firstLine: 2 });
  });
});

describe('scanner: negative fixtures (must pass)', () => {
  it.each([
    ["// @vitest-environment node\nvi.mock('node:fs');\n"],
    ["/** @vitest-environment node */\nvi.mock('fs/promises');\n"],
    ["// header comment\n// @vitest-environment node\n// more\nimport { vi } from 'vitest';\nvi.mock('node:fs');\n"],
    ["\n\n/* block\n * @vitest-environment node\n */\nvi.mock('node:os');\n"],
  ])('accepts a node-env file: %j', (src) => {
    expect(checkTestSource(src)).toBeNull();
  });

  it('does not flag mocks of non-builtin modules', () => {
    const src = "vi.mock('chokidar');\nvi.mock('../../server/config');\nvi.mock('framer-motion');\nvi.mock('fs-extra');\n";
    expect(checkTestSource(src)).toBeNull();
  });

  it('does not flag vi.mock text inside comments or string/template literals', () => {
    const src = [
      "// vi.mock('node:fs') is a no-op under jsdom",
      "/* vi.mock('node:fs'); */",
      "const s = \"vi.mock('node:fs')\";",
      'const t = `vi.mock("node:fs")`;',
      "const u = 'http://x/y'; // trailing vi.mock('node:os')",
      '',
    ].join('\n');
    expect(findBuiltinMocks(src)).toEqual([]);
    expect(checkTestSource(src)).toBeNull();
  });

  it('does not flag a non-literal specifier (documented static-scan limit)', () => {
    expect(checkTestSource('const name = "node:fs";\nvi.mock(name);\n')).toBeNull();
  });

  it('classifies builtin specifiers', () => {
    for (const s of ['node:fs', 'fs', 'fs/promises', 'child_process', 'node:test']) expect(isNodeBuiltinSpecifier(s)).toBe(true);
    for (const s of ['chokidar', './fs', '../../server/config', 'fs-extra', 'react']) expect(isNodeBuiltinSpecifier(s)).toBe(false);
  });
});

// Mirror of vitest.config.ts `include`: tests/unit/** and src/** (.test|.spec .ts|.tsx).
const ROOT = process.cwd(); // vitest runs from the repo root (npm run test / gate)
const TEST_FILE_RE = /\.(?:test|spec)\.tsx?$/;
function walk(dir: string, acc: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, acc);
    else if (TEST_FILE_RE.test(name)) acc.push(p);
  }
  return acc;
}
const rel = (p: string): string => relative(ROOT, p).split('\\').join('/');

describe('tree scan: every discovered test file', () => {
  const files = [...walk(resolve(ROOT, 'tests/unit')), ...walk(resolve(ROOT, 'src'))];

  it('finds the test files (guards a vacuous pass)', () => {
    expect(files.length).toBeGreaterThan(50);
  });

  it('every file that vi.mock()s a Node builtin pins @vitest-environment node', () => {
    const bad: string[] = [];
    for (const f of files) {
      const v = checkTestSource(readFileSync(f, 'utf8'));
      if (v && !(rel(f) in ALLOWLIST)) {
        bad.push(`${rel(f)}:${v.firstLine} mocks ${v.specifiers.join(', ')} without a leading "// @vitest-environment node"`);
      }
    }
    expect(bad, `OI-027: add the docblock (jsdom can make a builtin mock a silent no-op)\n${bad.join('\n')}`).toEqual([]);
  });

  it('allowlist has no stale entries', () => {
    const live = new Set(files.map(rel));
    for (const key of Object.keys(ALLOWLIST)) {
      expect(live.has(key), `${key} is allowlisted but is not a discovered test file`).toBe(true);
      expect(checkTestSource(readFileSync(resolve(ROOT, key), 'utf8')), `${key} no longer violates; remove it`).not.toBeNull();
    }
  });

  it('scanner agrees with a plain-text grep floor (masker sanity)', () => {
    // Any raw `vi.mock('node:...')` line that is not a comment line must be seen by the scanner.
    const rawRe = /^\s*(?:vi|vitest)\.(?:mock|doMock)\(\s*['"`]node:/;
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      const rawHits = src.split(/\r?\n/).filter((l) => rawRe.test(l)).length;
      if (rawHits > 0) expect(findBuiltinMocks(src).length, rel(f)).toBeGreaterThanOrEqual(1);
    }
  });
});
