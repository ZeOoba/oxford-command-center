// A ratified config must not change under the same version. In 2026-07 the acquisition ruleset's
// bounds changed while the file still said v1.0.0 with the original ratified date, and nothing
// failed. Each pin ties a version and ratified date to the exact decision content of the file.
//
// This test fails after an edit? The change needs Gabriel's ratification. Copy the old file to
// config/archive/, point the old pin's `file` at that copy (its version, date and hash stay as they
// are), give the new content a new version and ratified date, then add a pin for the live file.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Pin = { file: string; version: string; ratified: string; sha256: string };

const PINS: Pin[] = [
  {
    file: 'config/acquisition-ruleset.v1.json',
    version: '2.1.0',
    ratified: '2026-12-19',
    sha256: 'd88b22c6e94d7bb2b66ac847e8035d77401d45eb0141caa50548692df80c0be9',
  },
  {
    file: 'config/archive/acquisition-ruleset.v2.0.0.json',
    version: '2.0.0',
    ratified: '2026-11-12',
    sha256: 'dcff218ab43c02673de7737e0b13c59c70146cd3a7f35c37f436313f20d6d791',
  },
  {
    file: 'config/archive/acquisition-ruleset.v1.1.0.json',
    version: '1.1.0',
    ratified: '2026-07-14',
    sha256: 'bf2b70b02533b49c797b2aa6e47df832e8983249fdf2451473d0bf4dd7d1f22a',
  },
  {
    file: 'config/archive/acquisition-ruleset.v1.0.0.json',
    version: '1.0.0',
    ratified: '2026-06-14',
    sha256: '7e4633761bf24dbe65541798c786c7d03231c6744347bfc0f424a712463b104a',
  },
  {
    file: 'config/liquidity-policy.v1.json',
    version: '2',
    ratified: '2026-09-18',
    sha256: '30f80ef1293dedb3e618e74d807eb6fbd98d0fe6cfdf54a2e2e35836d951dc9b',
  },
  {
    file: 'config/archive/liquidity-policy.v1.json',
    version: '1',
    ratified: '2026-09-18',
    sha256: 'ddc3c57fb8c9d622827a3e9c71ad9cb1569a2df7b4660d45845b2b6b5bdf222e',
  },
];

// Keys starting with "_", and top-level `notes` and `skillVersion`, may change without a new version.
// Everything else is pinned, including `sourceOfRecord`.
function decisionContent(value: Json, top = true): Json {
  if (Array.isArray(value)) return value.map((v) => decisionContent(v, false));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .filter((k) => !k.startsWith('_') && !(top && (k === 'skillVersion' || k === 'notes')))
      .sort()
      .map((k) => [k, decisionContent(value[k] as Json, false)]),
  );
}

const digest = (value: Json) => createHash('sha256').update(JSON.stringify(decisionContent(value))).digest('hex');
const load = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as { [key: string]: Json };
const actual = (file: string): Pin => {
  const c = load(file);
  return {
    file,
    version: String(c['rulesetVersion'] ?? c['version']),
    ratified: String(c['ratifiedDate'] ?? c['ratifiedOn']),
    sha256: digest(c),
  };
};

describe('ratified config content is pinned to its version and ratified date', () => {
  it.each(PINS)('$file v$version is unchanged since $ratified', (pin) => {
    expect(actual(pin.file)).toEqual(pin);
  });

  it('a changed bound fails the pin, a changed note does not', () => {
    const file = 'config/acquisition-ruleset.v1.json';
    const base = load(file);
    const nested = structuredClone(base);
    const bounds = (nested['gates'] ?? null) as { [key: string]: Json };
    bounds['extraGate'] = 1;
    expect(digest(nested)).not.toBe(digest(base));
    expect(digest({ ...base, ratifiedDate: '2099-01-01' })).not.toBe(digest(base));
    expect(digest({ ...base, _comment: 'reworded' })).toBe(digest(base));
  });

  it('each file has exactly one pin', () => {
    const files = PINS.map((p) => p.file);
    expect(new Set(files).size).toBe(files.length);
  });
});
