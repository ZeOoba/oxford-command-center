// tests/support/vi-mock-node-builtin-guard.ts
//
// OI-027 (origin: PR #238, the vitest 4 migration). This repo's vitest default environment is jsdom
// (vitest.config.ts). Under jsdom a `vi.mock()` of a Node builtin ('node:fs', 'fs/promises', ...) can
// silently no-op: the mock factory never intercepts, the REAL implementation runs, and the test can
// pass for the wrong reason (governance-check.test.ts documents the failure, verified 2026-07-26).
// A test that mocks a builtin must therefore pin `// @vitest-environment node` in its leading comment
// block. This module is the pure scanner; tests/unit/vi-mock-node-builtin-guard.test.ts runs it over
// every vitest-discovered test file and fails the normal `npm run test` gate on a violation.
//
// Known limits (static scan, by design): only string-literal specifiers are seen (a computed
// `vi.mock(name)` is not), and the comment/string masker does not understand regex literals that
// contain quote characters. The tree scan in the unit test is the backstop for both: it compares the
// scanner's file set against a plain-text grep floor so a masker slip shows up as a count mismatch.

import { builtinModules } from 'node:module';

/** Specifier is a Node builtin: `node:` prefix, or a bare builtin name / subpath ('fs', 'fs/promises'). */
export function isNodeBuiltinSpecifier(spec: string): boolean {
  if (spec.startsWith('node:')) return true;
  return builtinModules.includes(spec); // includes subpaths such as 'fs/promises' and 'path/posix'
}

interface Masked {
  /** Same length as the source: comment and string/template CONTENT replaced by spaces (newlines kept). */
  code: string;
  /** Source text of each comment, in order, with its start offset. */
  comments: Array<{ start: number; text: string }>;
}

/** Blank out comments and string/template contents so call-shaped text inside them is never matched. */
export function mask(src: string): Masked {
  const out = src.split('');
  const comments: Masked['comments'] = [];
  const blank = (from: number, to: number): void => {
    for (let k = from; k < to; k++) if (out[k] !== '\n' && out[k] !== '\r') out[k] = ' ';
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    const n = src[i + 1];
    if (c === '/' && n === '/') {
      let j = i;
      while (j < src.length && src[j] !== '\n') j++;
      comments.push({ start: i, text: src.slice(i, j) });
      blank(i, j);
      i = j;
    } else if (c === '/' && n === '*') {
      const end = src.indexOf('*/', i + 2);
      const j = end === -1 ? src.length : end + 2;
      comments.push({ start: i, text: src.slice(i, j) });
      blank(i, j);
      i = j;
    } else if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== c) {
        if (src[j] === '\\') j++;
        else if (c !== '`' && src[j] === '\n') break; // unterminated plain string: stop at EOL
        j++;
      }
      blank(i + 1, j); // keep the quotes, blank the content
      i = j + 1;
    } else {
      i++;
    }
  }
  return { code: out.join(''), comments };
}

/** True when a comment in the leading comment-only block of the file pins the node environment. */
export function hasNodeEnvDocblock(src: string): boolean {
  const { code, comments } = mask(src);
  const firstCode = code.search(/\S/); // first char that is neither whitespace nor (blanked) comment
  const limit = firstCode === -1 ? src.length : firstCode;
  return comments.some((c) => c.start < limit && /@vitest-environment\s+node\b/.test(c.text));
}

export interface BuiltinMockCall {
  specifier: string;
  line: number;
}

const CALL_RE = /\b(?:vi|vitest)\s*\.\s*(?:mock|doMock)\s*\(\s*/g;

/** Every `vi.mock('<builtin>')` / `vi.doMock('<builtin>')` call written as code with a literal specifier. */
export function findBuiltinMocks(src: string): BuiltinMockCall[] {
  const { code } = mask(src);
  const found: BuiltinMockCall[] = [];
  CALL_RE.lastIndex = 0;
  for (let m = CALL_RE.exec(code); m; m = CALL_RE.exec(code)) {
    const argStart = m.index + m[0].length;
    const quote = src[argStart];
    if (quote !== '"' && quote !== "'" && quote !== '`') continue;
    const end = src.indexOf(quote, argStart + 1);
    if (end === -1) continue;
    const specifier = src.slice(argStart + 1, end);
    if (!isNodeBuiltinSpecifier(specifier)) continue;
    found.push({ specifier, line: src.slice(0, m.index).split('\n').length });
  }
  return found;
}

export interface GuardViolation {
  specifiers: string[];
  firstLine: number;
}

/** Null when the file is fine; otherwise the builtin mocks that lack the node-environment docblock. */
export function checkTestSource(src: string): GuardViolation | null {
  const calls = findBuiltinMocks(src);
  if (calls.length === 0 || hasNodeEnvDocblock(src)) return null;
  return { specifiers: [...new Set(calls.map((c) => c.specifier))], firstLine: calls[0]!.line };
}
