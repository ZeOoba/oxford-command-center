// @vitest-environment node
// tests/unit/check-shared-contract.test.ts
//
// scripts/check-shared-contract.ts is the Brain's side of the ORA shared cross-repo contract (owner: ora-skills).
// Every drift path must exit non-zero: a check that returned 0 from a failure would let a stale governor mirror, an
// unstamped contract edit or an undeclared entity_xref system through. Tests run against temp copies of the committed
// contracts/ files, so the real files are never touched.
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RATIFIED_GOVERNORS } from '../../src/contracts/governor-constants';
import {
  CONTRACT_REL,
  ENTITY_XREF_REL,
  EXAMPLE_REL,
  MIGRATIONS_REL,
  SCHEMA_REL,
  SHARED_FILES,
  STAMP_REL,
  UNMAPPED_ISSUE_KIND,
  checkGovernorMirrors,
  checkParity,
  checkSelf,
  clusterGapNote,
  checkCrosswalkLists,
  checkGovernorNumerals,
  checkList,
  effectiveXref,
  constList,
  findDuplicateKey,
  contractHash,
  main,
  scanJson,
  unmappedLinks,
  validate,
} from '../../scripts/check-shared-contract';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
let dir: string;

function seed(into: string): void {
  for (const rel of SHARED_FILES) {
    mkdirSync(dirname(join(into, rel)), { recursive: true });
    copyFileSync(join(REPO, rel), join(into, rel));
  }
  mkdirSync(join(into, 'server', 'warehouse'), { recursive: true });
  copyFileSync(join(REPO, ENTITY_XREF_REL), join(into, ENTITY_XREF_REL));
  cpSync(join(REPO, MIGRATIONS_REL), join(into, MIGRATIONS_REL), { recursive: true });
}

const XREF_MIGRATION = '030_record_spine.sql';

interface TestContract {
  contract_version: string;
  governors: { mirror_only: boolean; dscr_floor: number; aggregate_ltv_ceiling: number; per_property_ltv_ceiling: number };
  [k: string]: unknown;
}

function readContract(into: string): TestContract {
  return JSON.parse(readFileSync(join(into, CONTRACT_REL), 'utf-8'));
}

function writeContractAndRestamp(into: string, c: unknown): void {
  const text = JSON.stringify(c, null, 2) + '\n';
  writeFileSync(join(into, CONTRACT_REL), text, 'utf-8');
  writeFileSync(join(into, STAMP_REL), `${contractHash(Buffer.from(text))}  ${CONTRACT_REL}\n`, 'utf-8');
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'shared-contract-'));
  seed(dir);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe('committed contract in this repo', () => {
  it('passes every check', () => {
    expect(main([], REPO)).toBe(0);
  });

  it('mirrors the ratified governors exactly (mirror only — never a source)', () => {
    const c = readContract(REPO);
    expect(c.governors.mirror_only).toBe(true);
    expect(checkGovernorMirrors(c as never)).toEqual([]);
    expect(c.governors.dscr_floor).toBe(RATIFIED_GOVERNORS.dscrFloor);
  });

  it('code lists, migration CHECKs and the contract agree on types, methods and systems', () => {
    const src = readFileSync(join(REPO, ENTITY_XREF_REL), 'utf-8');
    const eff = effectiveXref(REPO, readContract(REPO) as never);
    expect(eff.errs).toEqual([]);
    expect(eff.sql).toContain('entity_xref');
    expect(checkCrosswalkLists(readContract(REPO) as never, src, eff.sql as string)).toEqual([]);
    expect(constList(src, 'ENTITY_SYSTEMS')).toHaveLength(10);
    expect(checkList(eff.sql as string, 'system')?.slice().sort()).toEqual(constList(src, 'ENTITY_SYSTEMS')?.slice().sort());
  });

  it('the committed governor numerals are canonical', () => {
    expect(checkGovernorNumerals(readFileSync(join(REPO, CONTRACT_REL), 'utf-8'))).toEqual([]);
  });

  it('carries no real-data-shaped values in the committed crosswalk example', () => {
    const text = readFileSync(join(REPO, EXAMPLE_REL), 'utf-8');
    expect(text).toContain('"_example": true');
    expect(text).not.toMatch(/\d+\s+[A-Z][a-z]+ (St|Rd|Ave|Dr|Way|Blvd)\b/);
  });
});

describe('drift paths fail', () => {
  it('a contract edited without a restamp fails the stamp check', () => {
    const c = readContract(dir);
    c.contract_version = '9.9.9';
    writeFileSync(join(dir, CONTRACT_REL), JSON.stringify(c, null, 2) + '\n', 'utf-8');
    expect(checkSelf(dir).some((e) => e.includes('stamp mismatch'))).toBe(true);
    expect(main([], dir)).toBe(1);
  });

  it('a deliberate version mismatch against another copy fails parity', () => {
    const other = mkdtempSync(join(tmpdir(), 'shared-contract-other-'));
    try {
      seed(other);
      const c = readContract(other);
      c.contract_version = '1.0.1';
      writeContractAndRestamp(other, c);
      expect(checkParity(dir, other).some((e) => e.includes(CONTRACT_REL))).toBe(true);
      expect(main(['--against', other], dir)).toBe(1);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('an identical copy passes parity, even with CRLF line endings', () => {
    const other = mkdtempSync(join(tmpdir(), 'shared-contract-other-'));
    try {
      seed(other);
      const p = join(other, CONTRACT_REL);
      // Windows checks the contract out with CRLF already: normalise first, or this writes \r\r\n.
      writeFileSync(p, readFileSync(p, 'utf-8').replace(/\r?\n/g, '\r\n'), 'utf-8');
      expect(checkParity(dir, other)).toEqual([]);
      expect(checkSelf(other)).toEqual([]);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('a governor mirror that disagrees with RATIFIED_GOVERNORS fails, even when restamped', () => {
    const c = readContract(dir);
    c.governors.dscr_floor = 1.2;
    writeContractAndRestamp(dir, c);
    expect(checkSelf(dir)).toEqual([]);
    expect(main([], dir)).toBe(1);
    expect(checkGovernorMirrors(c as never).join(' ')).toContain('dscr_floor');
  });

  it('a system added to the code list but not the contract fails', () => {
    const p = join(dir, ENTITY_XREF_REL);
    const before = readFileSync(p, 'utf-8');
    const after = before.replace("'hubspot',", "'hubspot', 'brand_new',");
    expect(after).not.toBe(before);
    writeFileSync(p, after, 'utf-8');
    expect(main([], dir)).toBe(1);
  });

  it('a contract system the code list lacks fails', () => {
    const p = join(dir, ENTITY_XREF_REL);
    const before = readFileSync(p, 'utf-8');
    const after = before.replace(/\s*'hubspot',/, '');
    expect(after).not.toBe(before);
    writeFileSync(p, after, 'utf-8');
    expect(main([], dir)).toBe(1);
  });

  it('a migration CHECK that allows a system the contract does not declare fails', () => {
    const p = join(dir, MIGRATIONS_REL, XREF_MIGRATION);
    const before = readFileSync(p, 'utf-8');
    const after = before.replace("'hubspot')", "'hubspot','sneaky')");
    expect(after).not.toBe(before);
    writeFileSync(p, after, 'utf-8');
    expect(main([], dir)).toBe(1);
  });

  const SWAP = [
    'CREATE TABLE ex_new (entity_type TEXT NOT NULL, canonical_id TEXT NOT NULL, system TEXT NOT NULL,',
    ' external_id TEXT NOT NULL, match_method TEXT NOT NULL, confidence REAL NOT NULL DEFAULT 1.0,',
    ' verified_at TEXT, created_at TEXT, PRIMARY KEY (system, entity_type, external_id));',
    'DROP TABLE entity_xref;',
    'ALTER TABLE ex_new RENAME TO entity_xref;',
    '',
  ].join('\n');

  it('a table swap in a LATER migration is caught by the effective-schema check', () => {
    writeFileSync(join(dir, MIGRATIONS_REL, '099_swap.sql'), SWAP, 'utf-8');
    const eff = effectiveXref(dir, readContract(dir) as never);
    expect(eff.errs.join(' ')).toContain('accepts a');
    expect(main([], dir)).toBe(1);
  });

  it('the same table swap appended INSIDE migration 030 is caught too', () => {
    const p = join(dir, MIGRATIONS_REL, XREF_MIGRATION);
    writeFileSync(p, readFileSync(p, 'utf-8') + '\n' + SWAP, 'utf-8');
    expect(main([], dir)).toBe(1);
  });

  it.each([
    ['rewrites', "CREATE TRIGGER xref_t AFTER INSERT ON entity_xref BEGIN UPDATE entity_xref SET system = 'notion' WHERE rowid = NEW.rowid; END;", 'stores'],
    ['silently drops', 'CREATE TRIGGER xref_t BEFORE INSERT ON entity_xref BEGIN SELECT RAISE(IGNORE); END;', 'drops'],
  ])('a trigger that %s rows is caught by reading each probe back', (_n, sql, want) => {
    writeFileSync(join(dir, MIGRATIONS_REL, '099_trigger.sql'), sql, 'utf-8');
    expect(effectiveXref(dir, readContract(dir) as never).errs.join(' ')).toContain(want);
    expect(main([], dir)).toBe(1);
  });

  it.each([
    ['first', ['property', 'workbook']],
    ['last', ['lease', 'lease_market']],
  ])('a rule on a COMBINATION of columns is caught whichever member the contract lists %s', (_n, [et, sys]) => {
    writeFileSync(
      join(dir, MIGRATIONS_REL, '099_pair.sql'),
      `CREATE TRIGGER xref_pair BEFORE INSERT ON entity_xref WHEN NEW.entity_type = '${et}' AND NEW.system = '${sys}' BEGIN SELECT RAISE(ABORT, 'pair refused'); END;`,
      'utf-8',
    );
    expect(effectiveXref(dir, readContract(dir) as never).errs.join(' ')).toContain('combination');
    expect(main([], dir)).toBe(1);
  });

  it.each([
    ['entity_type', 'NOCASE'],
    ['match_method', 'NOCASE'],
    ['system', 'RTRIM'],
  ])('a column COLLATE %s %s that loosens the CHECK is caught', (column, collation) => {
    const sql = readFileSync(join(dir, MIGRATIONS_REL, XREF_MIGRATION), 'utf-8');
    const m = new RegExp(`${column}\\s+TEXT NOT NULL CHECK \\(${column} IN\\s*\\([^)]*\\)\\)`).exec(sql);
    expect(m).not.toBeNull();
    const p = join(dir, MIGRATIONS_REL, XREF_MIGRATION);
    writeFileSync(p, sql.replace(m![0], `${m![0]} COLLATE ${collation}`), 'utf-8');
    expect(readFileSync(p, 'utf-8')).not.toBe(sql);
    expect(effectiveXref(dir, readContract(dir) as never).errs.join(' ')).toContain('loose spelling');
    expect(main([], dir)).toBe(1);
  });

  it('a migration that fails to apply fails closed', () => {
    writeFileSync(join(dir, MIGRATIONS_REL, '099_broken.sql'), 'THIS IS NOT SQL;', 'utf-8');
    expect(effectiveXref(dir, readContract(dir) as never).errs.join(' ')).toContain('failed');
    expect(main([], dir)).toBe(1);
  });

  it('a contract value the effective table refuses is an error', () => {
    const c = readContract(dir) as unknown as { crosswalk: { systems_reserved: string[] } };
    c.crosswalk.systems_reserved.push('brand_new');
    expect(effectiveXref(dir, c as never).errs.join(' ')).toContain("refuses the contract's system 'brand_new'");
  });

  it('a top-level key containing a dot cannot alias a nested governor path', () => {
    const text = readFileSync(join(REPO, CONTRACT_REL), 'utf-8').replace(/^\{\r?\n/, '{\n  "governors.dscr_floor": 1.25,\n');
    expect(scanJson(text).dottedKey).toBe('governors.dscr_floor');
    expect(checkGovernorNumerals(text).join(' ')).toContain('ambiguous');
    writeFileSync(join(dir, CONTRACT_REL), text, 'utf-8');
    writeFileSync(join(dir, STAMP_REL), `${contractHash(Buffer.from(text))}  ${CONTRACT_REL}\n`, 'utf-8');
    expect(checkSelf(dir).join(' ')).toContain("contains '.'");
    expect(main([], dir)).toBe(1);
  });

  it('the same system listed as active and reserved fails', () => {
    const c = readContract(dir) as unknown as { crosswalk: { systems_active: string[]; systems_reserved: string[] } };
    c.crosswalk.systems_reserved.push(c.crosswalk.systems_active[0] as string);
    writeContractAndRestamp(dir, c);
    expect(main([], dir)).toBe(1);
  });

  it('a duplicate object key in the contract fails even when the stamp is refreshed', () => {
    const p = join(dir, CONTRACT_REL);
    const before = readFileSync(p, 'utf-8');
    const text = before.replace('"dscr_floor": 1.25,', '"dscr_floor": 9,\n    "dscr_floor": 1.25,');
    expect(text).not.toBe(before);
    writeFileSync(p, text, 'utf-8');
    writeFileSync(join(dir, STAMP_REL), `${contractHash(Buffer.from(text))}  ${CONTRACT_REL}\n`, 'utf-8');
    expect(checkSelf(dir).join(' ')).toContain('duplicate object key');
    expect(main([], dir)).toBe(1);
  });

  it('a non-canonical governor numeral fails even though it parses to the same double', () => {
    const p = join(dir, CONTRACT_REL);
    const before = readFileSync(p, 'utf-8');
    const text = before.replace('"dscr_floor": 1.25,', '"dscr_floor": 1.2500000000000001,');
    expect(text).not.toBe(before);
    expect(JSON.parse(text).governors.dscr_floor).toBe(1.25);
    writeFileSync(p, text, 'utf-8');
    writeFileSync(join(dir, STAMP_REL), `${contractHash(Buffer.from(text))}  ${CONTRACT_REL}\n`, 'utf-8');
    expect(checkSelf(dir)).toEqual([]);
    expect(checkGovernorNumerals(text).join(' ')).toContain('canonical');
    expect(main([], dir)).toBe(1);
  });

  it('a missing contract file fails closed', () => {
    rmSync(join(dir, SCHEMA_REL));
    expect(main([], dir)).toBe(1);
  });

  it('invalid UTF-8 in the contract fails instead of being silently repaired', () => {
    const p = join(dir, CONTRACT_REL);
    writeFileSync(p, Buffer.concat([readFileSync(p).subarray(0, 20), Buffer.from([0xff, 0xfe]), readFileSync(p).subarray(20)]));
    expect(checkSelf(dir).length).toBeGreaterThan(0);
    expect(main([], dir)).toBe(1);
  });

  it('a contract saved with a UTF-8 BOM fails, as it does in the Python owner check', () => {
    const p = join(dir, CONTRACT_REL);
    const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), readFileSync(p)]);
    writeFileSync(p, withBom);
    writeFileSync(join(dir, STAMP_REL), `${contractHash(withBom)}  ${CONTRACT_REL}\n`, 'utf-8');
    expect(checkSelf(dir).length).toBeGreaterThan(0);
    expect(main([], dir)).toBe(1);
  });

  it('an unknown flag is a usage error', () => {
    expect(main(['--wat'], dir)).toBe(2);
  });
});

describe('--crosswalk against a private file (path injected; the real home dir is never read)', () => {
  const write = (text: string): string => {
    const p = join(dir, 'crosswalk.local.json');
    writeFileSync(p, text, 'utf-8');
    return p;
  };
  const row = { entity_type: 'property', canonical_id: 'P-1', system: 'workbook', external_id: 'W-1', match_method: 'exact_id' };

  it('a missing file is reported as nothing to do, not an error', () => {
    expect(main(['--crosswalk'], dir, join(dir, 'nope.json'))).toBe(0);
  });

  it('a clean file passes', () => {
    expect(main(['--crosswalk'], dir, write(JSON.stringify({ links: [row] })))).toBe(0);
  });

  it.each([
    ['not an object with links', JSON.stringify({ links: {} })],
    ['null', 'null'],
    ['a bare array', '[]'],
    ['a rows key instead of links', JSON.stringify({ rows: [row] })],
    ['a null row', JSON.stringify({ links: [null] })],
    ['an unmapped system', JSON.stringify({ links: [{ ...row, system: 'mystery' }] })],
  ])('fails closed on %s', (_n, text) => {
    expect(main(['--crosswalk'], dir, write(text))).toBe(1);
  });

  it('invalid JSON fails without echoing any of the file content', () => {
    const errSpy = vi.mocked(console.error);
    errSpy.mockClear();
    expect(main(['--crosswalk'], dir, write('SECRETID123 junk'))).toBe(1);
    expect(JSON.stringify(errSpy.mock.calls)).not.toContain('SECRETID123');
  });

  it('other failures are still printed when the crosswalk file is bad', () => {
    const c = readContract(dir);
    c.governors.dscr_floor = 1.2;
    writeContractAndRestamp(dir, c);
    const errSpy = vi.mocked(console.error);
    errSpy.mockClear();
    expect(main(['--crosswalk'], dir, write('null'))).toBe(1);
    expect(JSON.stringify(errSpy.mock.calls)).toContain('dscr_floor');
  });
});

describe('crosswalk unmapped report', () => {
  const contract = (): never => readContract(REPO) as never;
  const ok = { entity_type: 'property', canonical_id: 'P-1', system: 'workbook', external_id: 'W-1', match_method: 'exact_id' };

  it('accepts a well-formed link', () => {
    expect(unmappedLinks([ok], contract())).toEqual([]);
  });

  it('reports each problem by row index and never echoes an id', () => {
    const issues = unmappedLinks(
      [
        { ...ok, system: 'mystery' },
        { ...ok, canonical_id: '  ' },
        { ...ok, match_method: 'ambiguous' },
        { ...ok, entity_type: 'building' },
      ],
      contract(),
    );
    expect(issues.map((i) => i.index)).toEqual([0, 1, 2, 3]);
    expect(issues.every((i) => i.kind === UNMAPPED_ISSUE_KIND)).toBe(true);
    expect(JSON.stringify(issues)).not.toContain('P-1');
  });

  it('reports one external id mapped to two canonical ids, by index only', () => {
    const reason = 'external id mapped to more than one canonical_id';
    const flagged = (rows: unknown[]): number[] => unmappedLinks(rows as never, contract()).map((i) => i.index);
    expect(unmappedLinks([ok, { ...ok, canonical_id: 'P-2' }], contract())).toEqual([
      { kind: UNMAPPED_ISSUE_KIND, index: 0, reason },
      { kind: UNMAPPED_ISSUE_KIND, index: 1, reason },
    ]);
    // order-independent: every row of a conflicting key is flagged, wherever it sits
    const [a, b2, c] = [ok, { ...ok, canonical_id: 'P-2' }, { ...ok }];
    for (const rows of [[a, b2, c], [a, c, b2], [b2, a, c]]) expect(flagged(rows)).toEqual([0, 1, 2]);
    expect(unmappedLinks([ok, { ...ok }], contract())).toEqual([]);
    expect(unmappedLinks([ok, { ...ok, entity_type: 'unit', canonical_id: 'U-1' }], contract())).toEqual([]);
    expect(unmappedLinks([ok, { ...ok, system: 'notion', canonical_id: 'P-2' }], contract())).toEqual([]);
  });
});

// The SAME table is embedded in ora-skills (tools/test_contract_sync.py) and ora-pm
// (tests/scripts/check-shared-contract.test.ts). The three validators must agree on every row.
const PARITY_CASES: Array<[string, string, string, boolean]> = [
  ['semver ok', String.raw`{"type":"string","pattern":"^\\d+\\.\\d+\\.\\d+$"}`, String.raw`"1.0.0"`, true],
  ['semver trailing newline', String.raw`{"type":"string","pattern":"^\\d+\\.\\d+\\.\\d+$"}`, String.raw`"1.0.1\n"`, false],
  ['semver non-ascii digits', String.raw`{"type":"string","pattern":"^\\d+\\.\\d+\\.\\d+$"}`, String.raw`"١.٠.٠"`, false],
  ['state ok', String.raw`{"type":"string","pattern":"^[A-Z]{2}$"}`, String.raw`"OH"`, true],
  ['state trailing newline', String.raw`{"type":"string","pattern":"^[A-Z]{2}$"}`, String.raw`"OH\n"`, false],
  ['inherited-name extra key', '{"type":"object","additionalProperties":false,"properties":{"a":{"type":"integer"}}}', '{"constructor":1}', false],
  ['inherited-name required', '{"type":"object","required":["toString"]}', '{}', false],
  ['integer 1.0', '{"type":"integer"}', '1.0', true],
  ['integer 1.5', '{"type":"integer"}', '1.5', false],
  ['integer bool', '{"type":"integer"}', 'true', false],
  ['unique 1 vs 1.0', '{"type":"array","uniqueItems":true}', '[1,1.0]', false],
  ['unique key order', '{"type":"array","uniqueItems":true}', '[{"a":1,"b":2},{"b":2,"a":1}]', false],
  ['enum true vs 1', '{"enum":[1]}', 'true', false],
  ['enum match', '{"enum":["x","y"]}', '"y"', true],
  ['const bool', '{"const":true}', 'true', true],
  ['minLength emoji (UTF-16 units)', '{"type":"string","minLength":2}', String.raw`"😀"`, true],
  ['minimum', '{"type":"number","minimum":1}', '0.5', false],
  ['maximum', '{"type":"number","maximum":3}', '3', true],
];

describe('validator parity table (shared with ora-skills and ora-pm)', () => {
  it.each(PARITY_CASES)('%s', (_name, schema, value, expected) => {
    expect(validate(JSON.parse(value), JSON.parse(schema)).length === 0).toBe(expected);
  });

  it('JSON.parse rejects non-finite numbers, as the Python side does explicitly', () => {
    for (const t of ['NaN', 'Infinity', '-Infinity']) expect(() => JSON.parse(t)).toThrow();
  });
});

describe('findDuplicateKey and list parsers', () => {
  it.each([
    ['no duplicates', '{"a":1,"b":{"a":2},"c":[{"a":3},{"a":4}]}', null],
    ['top-level duplicate', '{"a":1,"a":2}', 'a'],
    ['nested duplicate', '{"o":{"k":1,"k":2}}', 'k'],
    ['duplicate via escape', '{"a":1,"\\u0061":2}', 'a'],
    ['same key in sibling arrays is fine', '{"x":[{"k":1}],"y":[{"k":1}]}', null],
    ['a string value equal to a key is fine', '{"a":"a","b":"a"}', null],
    ['braces inside strings are ignored', '{"a":"{\\"a\\":1,\\"a\\":2}"}', null],
  ])('%s', (_n, text, want) => {
    expect(findDuplicateKey(text)).toBe(want);
  });

  it('scanJson reads raw scalar tokens by decoded key path', () => {
    const { scalars, duplicate } = scanJson('{"g":{"a":1.0,"b\\u0063":0.40},"l":[{"k":true},{"k":null}],"s":"x"}');
    expect(duplicate).toBeNull();
    expect(scalars.get('g.a')).toBe('1.0');
    expect(scalars.get('g.bc')).toBe('0.40');
    expect(scalars.get('l[].k')).toBe('null');
    expect(scalars.has('s')).toBe(false);
  });

  it('an escaped governor key cannot hide a non-canonical numeral from check 3b', () => {
    const text = readFileSync(join(REPO, CONTRACT_REL), 'utf-8');
    const hidden = text.replace('"dscr_floor": 1.25,', '"dscr\\u005ffloor": 1.2500000000000001,');
    expect(hidden).not.toBe(text);
    expect(JSON.parse(hidden).governors.dscr_floor).toBe(1.25);
    expect(checkGovernorNumerals(hidden).join(' ')).toContain('1.2500000000000001');
    writeFileSync(join(dir, CONTRACT_REL), hidden, 'utf-8');
    writeFileSync(join(dir, STAMP_REL), `${contractHash(Buffer.from(hidden))}  ${CONTRACT_REL}\n`, 'utf-8');
    expect(main([], dir)).toBe(1);
  });

  it('a governor with no numeral in the text is an error, never a pass', () => {
    expect(checkGovernorNumerals('{"governors":{"dscr_floor":1.25}}').join(' ')).toContain('aggregate_ltv_ceiling');
    expect(checkGovernorNumerals('not json at all')).toHaveLength(3);
  });

  it('a commented-out decoy above the real list cannot decide the comparison', () => {
    const real = "export const ENTITY_SYSTEMS = ['a', 'b', 'rogue'] as const;\n";
    const decoy = "// export const ENTITY_SYSTEMS = ['a', 'b'] as const;\n/* export const ENTITY_SYSTEMS = ['a'] as const; */\n";
    expect(constList(decoy + real, 'ENTITY_SYSTEMS')).toEqual(['a', 'b', 'rogue']);
  });

  it('constList reads every quote style, ignores commented members, and refuses anything but quoted strings', () => {
    expect(constList("export const X = ['a', \"b\", `c`] as const;", 'X')).toEqual(['a', 'b', 'c']);
    expect(constList("export const X = [\n  'a',\n  // 'gone',\n  'b',\n] as const;", 'X')).toEqual(['a', 'b']);
    expect(constList("export const X = [...OTHER, 'a'] as const;", 'X')).toBeNull();
    expect(constList("export const X = ['a', y] as const;", 'X')).toBeNull();
    expect(constList("export const X = ['a'] as const;\nexport const X = ['b'] as const;", 'X')).toBeNull();
  });

  it('checkList ignores commented decoys, needs exactly one CHECK, and stays inside the entity_xref table', () => {
    const real = "CREATE TABLE IF NOT EXISTS entity_xref (\n  system TEXT NOT NULL CHECK (system IN ('a','b','rogue')),\n  x TEXT\n);";
    const decoy = "-- system TEXT NOT NULL CHECK (system IN ('a','b'))\n/* system TEXT NOT NULL CHECK (system IN ('a')) */\n";
    expect(checkList(decoy + real, 'system')).toEqual(['a', 'b', 'rogue']);
    const other = "CREATE TABLE other (\n  system TEXT NOT NULL CHECK (system IN ('z'))\n);\n";
    expect(checkList(other + real, 'system')).toEqual(['a', 'b', 'rogue']);
    expect(checkList(other, 'system')).toBeNull();
    const twice = "CREATE TABLE entity_xref (\n  system TEXT NOT NULL CHECK (system IN ('a')),\n  system TEXT NOT NULL CHECK (system IN ('b'))\n);";
    expect(checkList(twice, 'system')).toBeNull();
  });

  it('a decoy comment in the real entity-xref.ts cannot make a rogue system pass the gate', () => {
    const p = join(dir, ENTITY_XREF_REL);
    const before = readFileSync(p, 'utf-8');
    const decl = /export const ENTITY_SYSTEMS = \[[^\]]*\] as const;/.exec(before)?.[0] as string;
    expect(decl).toBeTruthy();
    const after = before.replace(decl, `// ${decl.replace(/\s+/g, ' ')}\n${decl.replace("'hubspot',", "'hubspot', 'rogue',")}`);
    expect(after).not.toBe(before);
    writeFileSync(p, after, 'utf-8');
    expect(main([], dir)).toBe(1);
  });

  it('a decoy comment in migration 030 cannot make a rogue CHECK member pass the gate', () => {
    const p = join(dir, MIGRATIONS_REL, XREF_MIGRATION);
    const before = readFileSync(p, 'utf-8');
    const m = /system\s+TEXT NOT NULL CHECK \(system IN\s*\([^)]*\)\)/.exec(before)?.[0] as string;
    expect(m).toBeTruthy();
    const after = before.replace(m, m.replace("'hubspot'", "'hubspot','rogue'")).replace('CREATE TABLE IF NOT EXISTS entity_xref', `-- ${m.replace(/\s+/g, ' ')}\nCREATE TABLE IF NOT EXISTS entity_xref`);
    expect(after).not.toBe(before);
    writeFileSync(p, after, 'utf-8');
    expect(main([], dir)).toBe(1);
  });

  it('constList and checkList return null when the declaration is absent', () => {
    expect(constList('const x = 1;', 'ENTITY_SYSTEMS')).toBeNull();
    expect(checkList('CREATE TABLE t (a TEXT);', 'system')).toBeNull();
    expect(constList("export const ENTITY_SYSTEMS = ['a', 'b'] as const;", 'ENTITY_SYSTEMS')).toEqual(['a', 'b']);
  });
});

describe('validate (schema subset)', () => {
  it('enforces type, required, additionalProperties, enum and uniqueItems', () => {
    const s = {
      type: 'object' as const,
      required: ['a'],
      additionalProperties: false,
      properties: { a: { type: 'integer' as const, minimum: 1 }, b: { type: 'array' as const, uniqueItems: true, items: { enum: ['x', 'y'] } } },
    };
    expect(validate({ a: 2, b: ['x'] }, s)).toEqual([]);
    expect(validate({ a: 0 }, s).length).toBe(1);
    expect(validate({}, s).length).toBe(1);
    expect(validate({ a: 1, c: 1 }, s).length).toBe(1);
    expect(validate({ a: 1, b: ['x', 'x'] }, s).length).toBe(1);
    expect(validate({ a: 1, b: ['z'] }, s).length).toBe(1);
  });
});

describe('cluster roster known-gap note (informational, never a failure)', () => {
  const real = (rel: string): unknown => JSON.parse(readFileSync(join(REPO, rel), 'utf-8'));
  const note = (): string[] => clusterGapNote(readContract(REPO) as never, real('config/acquisition-ruleset.v1.json'), real('config/lease-market.json'));

  it('lists the real differences with both config files', () => {
    const text = note().join('\n');
    expect(text).toContain('config/acquisition-ruleset.v1.json');
    expect(text).toContain('config/lease-market.json');
    expect(text).toMatch(/Louisville/);
    expect(text).toMatch(/Chicago/);
  });

  it('says nothing when the rosters agree', () => {
    const c = readContract(REPO) as unknown as { clusters: Array<{ market: string }> };
    const same = { gates: { establishedClusters: c.clusters.map((m) => m.market), entryClusters: [] } };
    const lm = { markets: c.clusters.map((m) => ({ label: m.market })) };
    expect(clusterGapNote(c as never, same, lm)).toEqual([]);
  });

  it('an unreadable or malformed roster is reported, not thrown', () => {
    const out = clusterGapNote(readContract(REPO) as never, undefined, { markets: 'x' });
    expect(out).toHaveLength(2);
    expect(out.join(' ')).toContain('no comparison was made');
  });

  it('never changes the verdict: main stays 0 with the real configs, and with no config files at all', () => {
    expect(main([], REPO)).toBe(0);
    expect(main([], dir)).toBe(0); // a seeded copy has no config/ directory
  });

  it('the note is printed on the real repo', () => {
    expect(main([], REPO)).toBe(0);
    const log = vi.mocked(console.log);
    expect(log.mock.calls.map((c) => String(c[0])).join('\n')).toContain('NOTE (known gap, not a failure)');
  });
});
