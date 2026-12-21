// scripts/check-shared-contract.ts
//
// Drift gate for the ORA shared cross-repo contract v1 (owner: ora-skills, tools/contract_sync.py). The same
// public-safe contract sits byte-identical in ora-skills, oxford-command-center and ora-pm under contracts/. This
// copy's check proves, with no network and no private data (so it runs in CI):
//   1. the contract validates against its schema (a subset implemented below, identical to contract_sync.py's);
//   2. the .sha256 stamp matches the LF-normalised contract bytes (an edit without a restamp fails). The
//      contract_version BUMP is enforced only in ora-skills (`contract_sync.py check --base`), where the history is;
//      this copy cannot see its own past, and a consumer that restamps its own copy is caught only by --against;
//   3. the governor MIRRORS equal RATIFIED_GOVERNORS (src/contracts/governor-constants.ts). The mirror is read only:
//      this script never writes a governor constant (Invariant 4). A mismatch means one side moved without the
//      other and Gabriel must say which is right;
//   4. the entity_xref entity types, match methods and SYSTEMS agree three ways: the exported constant lists in
//      server/warehouse/entity-xref.ts (which also type `system` at every call site), the table the migrations
//      actually produce (every migration is applied, in the runner's order, to a throwaway in-memory database; the
//      stored CREATE statement's CHECK lists are compared and the table is probed with every contract value and an
//      undeclared one), and the contract's crosswalk (systems_active + systems_reserved). Any difference fails,
//      whichever migration file causes it.
//
// The crosswalk OWNER is this repo (entity_xref). The contract pins the SHAPE only. Real ids live in
// ~/.ora-private/contract/crosswalk.local.json and are read ONLY by `--crosswalk`, which reports links the contract
// cannot place (unknown system / entity type / match method, blank ids, ambiguous matches, one external id mapped to
// two canonical ids) and never links or writes. The active / reserved split of systems is descriptive only: this check
// compares their union, and does not prove which systems the code writes today.
//
//   npm run check:shared-contract                      checks 1-4
//   npm run check:shared-contract -- --crosswalk       also reports unmapped links from the private file
//   npm run check:shared-contract -- --against <dir>   also requires byte-identical copies in <dir>/contracts
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RATIFIED_GOVERNORS } from '../src/contracts/governor-constants';

export const CONTRACT_REL = 'contracts/ora-shared.contract.json';
export const SCHEMA_REL = 'contracts/ora-shared.contract.schema.json';
export const STAMP_REL = 'contracts/ora-shared.contract.sha256';
export const EXAMPLE_REL = 'contracts/crosswalk.example.json';
export const SHARED_FILES = [CONTRACT_REL, SCHEMA_REL, STAMP_REL, EXAMPLE_REL] as const;
export const ENTITY_XREF_REL = 'server/warehouse/entity-xref.ts';
export const MIGRATIONS_REL = 'server/warehouse/migrations';
export const PRIVATE_CROSSWALK = join(homedir(), '.ora-private', 'contract', 'crosswalk.local.json');
export const UNMAPPED_ISSUE_KIND = 'contract-crosswalk-unmapped';

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
interface Schema {
  type?: 'object' | 'array' | 'string' | 'boolean' | 'number' | 'integer';
  const?: Json;
  enum?: Json[];
  required?: string[];
  properties?: Record<string, Schema>;
  additionalProperties?: boolean;
  items?: Schema;
  minItems?: number;
  uniqueItems?: boolean;
  minLength?: number;
  pattern?: string;
  minimum?: number;
  maximum?: number;
}

export function normalizedBytes(raw: Buffer): Buffer {
  return Buffer.from(raw.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
}

export function contractHash(raw: Buffer): string {
  return createHash('sha256').update(normalizedBytes(raw)).digest('hex');
}

function typeOk(v: unknown, t: string): boolean {
  switch (t) {
    case 'object': return typeof v === 'object' && v !== null && !Array.isArray(v);
    case 'array': return Array.isArray(v);
    case 'string': return typeof v === 'string';
    case 'boolean': return typeof v === 'boolean';
    case 'number': return typeof v === 'number';
    case 'integer': return typeof v === 'number' && Number.isInteger(v);
    default: return false;
  }
}

const has = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/**
 * One pass over text JSON.parse already accepted. Returns the first object key that repeats inside one object (a
 * duplicate resolves last-wins in every parser, so the bytes a person reads could differ from the value a checker
 * sees) and the RAW token of every non-string scalar, keyed by its path of DECODED keys (`governors.dscr_floor`;
 * array items use `[]`). Reading raw tokens by decoded path means a key spelled with a JSON escape cannot hide from
 * a check that looks at how a number was written. Keys are compared decoded, like Python's object_pairs_hook.
 */
export function scanJson(text: string): { duplicate: string | null; dottedKey: string | null; scalars: Map<string, string> } {
  const scalars = new Map<string, string>();
  let duplicate: string | null = null;
  let dottedKey: string | null = null; // a key containing '.' could alias a nested path, so paths would be ambiguous
  let i = 0;
  const ws = (): void => {
    while (i < text.length && ' \t\n\r'.includes(text[i] as string)) i++;
  };
  const str = (): string => {
    const start = i;
    i++;
    while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    i++;
    return JSON.parse(text.slice(start, i)) as string;
  };
  const value = (path: string): void => {
    ws();
    const c = text[i];
    if (c === '{') {
      i++;
      ws();
      if (text[i] === '}') {
        i++;
        return;
      }
      const keys = new Set<string>();
      for (;;) {
        ws();
        const key = str();
        if (keys.has(key) && duplicate === null) duplicate = key;
        if (key.includes('.') && dottedKey === null) dottedKey = key;
        keys.add(key);
        ws();
        i++; // ':'
        value(path === '' ? key : `${path}.${key}`);
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        i++; // '}'
        return;
      }
    } else if (c === '[') {
      i++;
      ws();
      if (text[i] === ']') {
        i++;
        return;
      }
      for (;;) {
        value(`${path}[]`);
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        i++; // ']'
        return;
      }
    } else if (c === '"') {
      str();
    } else {
      const start = i;
      while (i < text.length && !',}] \t\n\r'.includes(text[i] as string)) i++;
      scalars.set(path, text.slice(start, i));
    }
  };
  value('');
  return { duplicate, dottedKey, scalars };
}

/** First object key that repeats inside one object, or null. Call only on text JSON.parse already accepted. */
export function findDuplicateKey(text: string): string | null {
  return scanJson(text).duplicate;
}

/** Key-order-independent JSON, so const / enum / uniqueItems compare the same way contract_sync.py does. */
function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (typeof v === 'object' && v !== null) {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canon(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

/** The JSON-Schema subset contract_sync.py also implements (JS semantics are the reference; the three must agree). */
export function validate(value: unknown, schema: Schema, path = '$'): string[] {
  if (schema.type && !typeOk(value, schema.type)) {
    return [`${path}: expected ${schema.type}, got ${Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value}`];
  }
  const errs: string[] = [];
  if (has(schema, 'const') && canon(value) !== canon(schema.const)) {
    errs.push(`${path}: must equal ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`);
  }
  if (schema.enum && !schema.enum.some((e) => canon(e) === canon(value))) {
    errs.push(`${path}: ${JSON.stringify(value)} not in ${JSON.stringify(schema.enum)}`);
  }
  if (typeof value === 'string') {
    if (value.length < (schema.minLength ?? 0)) errs.push(`${path}: shorter than ${schema.minLength}`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errs.push(`${path}: ${JSON.stringify(value)} does not match ${schema.pattern}`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errs.push(`${path}: ${value} < minimum ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errs.push(`${path}: ${value} > maximum ${schema.maximum}`);
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const props = schema.properties ?? {};
    for (const req of schema.required ?? []) if (!has(obj, req)) errs.push(`${path}: missing required '${req}'`);
    if (schema.additionalProperties === false) {
      for (const k of Object.keys(obj)) if (!has(props, k)) errs.push(`${path}: unexpected key '${k}'`);
    }
    for (const [k, sub] of Object.entries(props)) if (has(obj, k)) errs.push(...validate(obj[k], sub, `${path}.${k}`));
  }
  if (Array.isArray(value)) {
    if (value.length < (schema.minItems ?? 0)) errs.push(`${path}: fewer than ${schema.minItems} items`);
    if (schema.uniqueItems && new Set(value.map(canon)).size !== value.length) errs.push(`${path}: items are not unique`);
    if (schema.items) value.forEach((item, i) => errs.push(...validate(item, schema.items as Schema, `${path}[${i}]`)));
  }
  return errs;
}

interface Contract {
  contract_version: string;
  clusters: Array<{ market: string }>;
  governors: { mirror_only: boolean; dscr_floor: number; aggregate_ltv_ceiling: number; per_property_ltv_ceiling: number };
  crosswalk: {
    entity_types: string[];
    match_methods: string[];
    systems_active: string[];
    systems_reserved: string[];
  };
}

/** Checks 1 + 2: schema + stamp. Pure of the Brain's own constants. */
export function checkSelf(root: string): string[] {
  const errs: string[] = [];
  for (const rel of [CONTRACT_REL, SCHEMA_REL, STAMP_REL]) if (!existsSync(join(root, rel))) errs.push(`missing ${rel}`);
  if (errs.length) return errs;
  const raw = readFileSync(join(root, CONTRACT_REL));
  let contract: unknown;
  let schema: Schema;
  try {
    // fatal: invalid UTF-8 must fail like Python's strict decode, not silently become U+FFFD.
    // ignoreBOM: true keeps a leading BOM in the text, so JSON.parse rejects it exactly as Python does.
    const contractText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
    const schemaText = readFileSync(join(root, SCHEMA_REL), 'utf-8');
    contract = JSON.parse(contractText);
    schema = JSON.parse(schemaText) as Schema;
    for (const [rel, text] of [[CONTRACT_REL, contractText], [SCHEMA_REL, schemaText]] as const) {
      const scan = scanJson(text);
      if (scan.duplicate !== null) errs.push(`${rel}: duplicate object key ${JSON.stringify(scan.duplicate)}`);
      if (scan.dottedKey !== null) errs.push(`${rel}: object key ${JSON.stringify(scan.dottedKey)} contains '.', which makes key paths ambiguous`);
    }
  } catch (e) {
    return [`contract or schema is not valid JSON: ${(e as Error).message}`];
  }
  errs.push(...validate(contract, schema));
  const want = (readFileSync(join(root, STAMP_REL), 'utf-8').trim().split(/\s+/)[0] ?? '');
  const got = contractHash(raw);
  if (want !== got) {
    errs.push(`stamp mismatch: ${STAMP_REL} says ${want.slice(0, 12) || '(empty)'}, contract hashes to ${got.slice(0, 12)} — the contract changed without \`contract_sync.py stamp\` in ora-skills (the version bump is enforced there)`);
  }
  return errs;
}

/** Check 3: governor mirrors == the Brain's ratified constants. Read-only comparison. */
export function checkGovernorMirrors(contract: Contract, ratified: { dscrFloor: number; ltvCeiling: number; perPropertyLtvCeiling: number } = RATIFIED_GOVERNORS): string[] {
  const pairs: Array<[string, number, number]> = [
    ['dscr_floor', contract.governors.dscr_floor, ratified.dscrFloor],
    ['aggregate_ltv_ceiling', contract.governors.aggregate_ltv_ceiling, ratified.ltvCeiling],
    ['per_property_ltv_ceiling', contract.governors.per_property_ltv_ceiling, ratified.perPropertyLtvCeiling],
  ];
  return pairs
    .filter(([, mirror, live]) => mirror !== live)
    .map(([name, mirror, live]) => `governor mirror ${name}=${mirror} != RATIFIED_GOVERNORS (${live}) — neither side is changed by this check; Gabriel decides which is right`);
}

/**
 * Check 3b: each governor's written numeral is the canonical form of the ratified number. Two different numerals can
 * parse to one double (1.2500000000000001 === 1.25), which would pass the equality above while a decimal-based
 * consumer elsewhere read a different value. The numeral is read by DECODED key path, and a governor with no numeral
 * found is an error, never a pass.
 */
export function checkGovernorNumerals(contractText: string, ratified: { dscrFloor: number; ltvCeiling: number; perPropertyLtvCeiling: number } = RATIFIED_GOVERNORS): string[] {
  const want: Array<[string, number]> = [
    ['dscr_floor', ratified.dscrFloor],
    ['aggregate_ltv_ceiling', ratified.ltvCeiling],
    ['per_property_ltv_ceiling', ratified.perPropertyLtvCeiling],
  ];
  let scalars: Map<string, string>;
  try {
    const scan = scanJson(contractText);
    if (scan.dottedKey !== null) return [`governor numerals: object key ${JSON.stringify(scan.dottedKey)} contains '.', so key paths are ambiguous`];
    scalars = scan.scalars;
  } catch {
    return ['governor numerals: the contract text could not be scanned'];
  }
  const errs: string[] = [];
  for (const [key, live] of want) {
    const token = scalars.get(`governors.${key}`);
    if (token === undefined) errs.push(`governor mirror ${key}: no numeral found in the contract text`);
    else if (token !== String(live)) errs.push(`governor mirror ${key} is written ${token}, not the canonical ${String(live)}`);
  }
  return errs;
}

/**
 * Remove comments so a commented-out decoy cannot be matched. `kind` ts strips // and block comments, sql strips --
 * and block comments. Quoted text is left alone, so a quoted `--` or `//` survives.
 */
function stripComments(text: string, kind: 'ts' | 'sql'): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i] as string;
    const two = text.slice(i, i + 2);
    if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += text[j] === '\\' && kind === 'ts' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (two === '/*') {
      const end = text.indexOf('*/', i + 2);
      out += ' ';
      i = end === -1 ? text.length : end + 2;
    } else if ((kind === 'ts' && two === '//') || (kind === 'sql' && two === '--')) {
      const end = text.indexOf('\n', i);
      i = end === -1 ? text.length : end;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** The members of a comma-separated list of quoted strings, or null if it holds anything else. */
function quotedMembers(body: string): string[] | null {
  const members: string[] = [];
  const rest = body.replace(/(['"`])((?:(?!\1)[^\\\n])*)\1/g, (_m, _q: string, inner: string) => {
    members.push(inner);
    return '';
  });
  return /^[\s,]*$/.test(rest) ? members : null;
}

/**
 * Members of `export const NAME = [ 'a', 'b' ] as const;` (any quote style) in a source file. Null unless exactly one
 * declaration exists outside comments and it holds only quoted strings (no spreads, identifiers or expressions).
 */
export function constList(source: string, name: string): string[] | null {
  const matches = [...stripComments(source, 'ts').matchAll(new RegExp(`export const ${name}\\s*=\\s*\\[([^\\]]*)\\]\\s*as const`, 'g'))];
  return matches.length === 1 ? quotedMembers(matches[0]?.[1] as string) : null;
}

/** Text between the parentheses of `CREATE TABLE [IF NOT EXISTS] <table> (...)`, comments removed, or null. */
function tableBody(sql: string, table: string): string | null {
  const clean = stripComments(sql, 'sql');
  const starts = [...clean.matchAll(new RegExp(`CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?["'\\x60\\[]?${table}["'\\x60\\]]?\\s*\\(`, 'gi'))];
  if (starts.length !== 1) return null;
  let depth = 1;
  let i = (starts[0]?.index as number) + (starts[0]?.[0].length as number);
  const begin = i;
  while (i < clean.length && depth > 0) {
    if (clean[i] === '(') depth++;
    else if (clean[i] === ')') depth--;
    i++;
  }
  return depth === 0 ? clean.slice(begin, i - 1) : null;
}

/**
 * Members of `<column> TEXT NOT NULL CHECK (<column> IN ('a','b'))` inside the CREATE TABLE for `table`, comments
 * ignored. Null unless exactly one such CHECK exists in that table and it holds only quoted strings.
 */
export function checkList(sql: string, column: string, table = 'entity_xref'): string[] | null {
  const body = tableBody(sql, table);
  if (body === null) return null;
  const matches = [...body.matchAll(new RegExp(`\\b${column}\\s+TEXT\\s+NOT\\s+NULL\\s+CHECK\\s*\\(\\s*${column}\\s+IN\\s*\\(([^)]*)\\)\\s*\\)`, 'g'))];
  return matches.length === 1 ? quotedMembers(matches[0]?.[1] as string) : null;
}

function sameSet(label: string, a: string[], b: string[], against: string): string[] {
  const A = new Set(a);
  const B = new Set(b);
  const errs: string[] = [];
  const onlyA = [...A].filter((x) => !B.has(x)).sort();
  const onlyB = [...B].filter((x) => !A.has(x)).sort();
  if (onlyA.length) errs.push(`${label}: ${onlyA.join(', ')} present here but missing from ${against}`);
  if (onlyB.length) errs.push(`${label}: ${onlyB.join(', ')} present in ${against} but missing here`);
  if (a.length !== A.size) errs.push(`${label}: duplicate members`);
  return errs;
}

/** Migration files in the runner's order (server/warehouse/migrate.ts): numeric prefix, then locale name. */
function migrationFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort((a, b) => {
      const numA = parseInt(a.split('_')[0] ?? '0', 10);
      const numB = parseInt(b.split('_')[0] ?? '0', 10);
      return numA - numB || a.localeCompare(b, 'en');
    });
}

/**
 * The entity_xref table AS THE DATABASE ENDS UP WITH IT, not as one migration file spells it. Applies every
 * migration, in the runner's order, to a throwaway in-memory database, then
 *   - returns the CREATE statement SQLite stored for entity_xref (after any later DROP / RENAME / rebuild), and
 *   - probes it: every contract value must be accepted in its column and an out-of-contract value must be refused,
 *     so a constraint that parses right but does not bite still fails. Each accepted row is read back, so a trigger
 *     that rewrites or drops rows on insert fails too.
 * Any failure to apply, find or probe the table is an error (fail closed).
 */
export function effectiveXref(root: string, contract: Contract): { sql: string | null; errs: string[] } {
  const dir = join(root, MIGRATIONS_REL);
  if (!existsSync(dir)) return { sql: null, errs: [`missing ${MIGRATIONS_REL}`] };
  const db = new Database(':memory:');
  try {
    try {
      // Same bookkeeping as the runner: some migrations (031) alter _migrations itself.
      db.exec('CREATE TABLE IF NOT EXISTS _migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, filename TEXT NOT NULL UNIQUE, applied_at TEXT NOT NULL DEFAULT (datetime(\'now\')))');
      for (const f of migrationFiles(dir)) {
        // One transaction per file, as the runner does: a PRAGMA such as foreign_keys is a no-op inside one.
        db.transaction(() => {
          db.exec(readFileSync(join(dir, f), 'utf-8'));
          const hasActor = (db.pragma('table_info(_migrations)') as Array<{ name: string }>).some((c) => c.name === 'applied_by');
          if (hasActor) db.prepare('INSERT INTO _migrations (filename, applied_by) VALUES (?, ?)').run(f, 'check-shared-contract');
          else db.prepare('INSERT INTO _migrations (filename) VALUES (?)').run(f);
        })();
      }
    } catch (e) {
      return { sql: null, errs: [`applying the migrations to an in-memory database failed: ${(e as Error).message}`] };
    }
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'entity_xref'").get() as { sql: string } | undefined;
    if (!row) return { sql: null, errs: ['no entity_xref table exists after applying the migrations'] };
    const errs: string[] = [];
    const base = { entity_type: contract.crosswalk.entity_types[0], system: contract.crosswalk.systems_active[0], match_method: contract.crosswalk.match_methods[0] };
    const sentinel = '__not_in_the_contract__';
    let n = 0;
    const tryInsert = (over: Partial<typeof base>): string | null => {
      const v = { ...base, ...over };
      try {
        const id = `probe-${++n}`;
        db.prepare('INSERT INTO entity_xref (entity_type, canonical_id, system, external_id, match_method) VALUES (?, ?, ?, ?, ?)').run(v.entity_type, 'probe', v.system, id, v.match_method);
        const got = db.prepare('SELECT entity_type, canonical_id, system, match_method FROM entity_xref WHERE external_id = ?').get(id) as (typeof base & { canonical_id: string }) | undefined;
        if (!got) return 'the table silently drops the row';
        if (got.entity_type !== v.entity_type || got.system !== v.system || got.match_method !== v.match_method || got.canonical_id !== 'probe') return 'the table stores different values from those inserted';
        return null;
      } catch (e) {
        return (e as Error).message;
      }
    };
    const dims: Array<['entity_type' | 'system' | 'match_method', string[]]> = [
      ['entity_type', contract.crosswalk.entity_types],
      ['match_method', contract.crosswalk.match_methods],
      ['system', [...contract.crosswalk.systems_active, ...contract.crosswalk.systems_reserved]],
    ];
    for (const [column, values] of dims) {
      for (const v of values) {
        const err = tryInsert({ [column]: v });
        if (err !== null) errs.push(`effective entity_xref refuses the contract's ${column} '${v}': ${err}`);
      }
      if (tryInsert({ [column]: sentinel }) === null) errs.push(`effective entity_xref accepts a ${column} the contract does not declare`);
      // A column COLLATE (NOCASE, RTRIM) leaves the CHECK list intact but makes `IN` match loosely, so the table would
      // store spellings the contract never declared. Near-miss spellings of every declared value must be refused too.
      const declared = new Set(values);
      for (const v of values) {
        for (const variant of [v.toUpperCase(), v.toLowerCase(), `${v} `, ` ${v}`, v.charAt(0).toUpperCase() + v.slice(1)]) {
          if (declared.has(variant)) continue;
          if (tryInsert({ [column]: variant }) === null) errs.push(`effective entity_xref accepts a loose spelling of the ${column} '${v}' (collation?)`);
        }
      }
    }
    // Cross product: a rule on a COMBINATION of columns (a trigger, a multi-column CHECK) is only seen by trying
    // every combination, so the verdict does not depend on which value the contract happens to list first.
    const allSystems = [...contract.crosswalk.systems_active, ...contract.crosswalk.systems_reserved];
    for (const entity_type of contract.crosswalk.entity_types) {
      for (const system of allSystems) {
        for (const match_method of contract.crosswalk.match_methods) {
          const err = tryInsert({ entity_type, system, match_method });
          if (err !== null) errs.push(`effective entity_xref refuses the combination ${entity_type} / ${system} / ${match_method}: ${err}`);
        }
      }
    }
    return { sql: row.sql, errs };
  } finally {
    db.close();
  }
}

/**
 * Check 4: entity types, match methods and systems agree between the code lists, the migration CHECKs and the
 * contract. This replaces a source-text scan for `system: '<x>'` literals, which missed variables, quoted keys,
 * positional arguments and every other file.
 */
export function checkCrosswalkLists(contract: Contract, xrefSource: string, effectiveTableSql: string): string[] {
  const errs: string[] = [];
  const dims: Array<[string, string, string, string[]]> = [
    ['entity_type', 'ENTITY_TYPES', 'entity_types', contract.crosswalk.entity_types],
    ['match_method', 'MATCH_METHODS', 'match_methods', contract.crosswalk.match_methods],
    ['system', 'ENTITY_SYSTEMS', 'systems_active + systems_reserved', [...contract.crosswalk.systems_active, ...contract.crosswalk.systems_reserved]],
  ];
  for (const [column, constName, contractKey, contractList] of dims) {
    const code = constList(xrefSource, constName);
    const sql = checkList(effectiveTableSql, column);
    if (code === null) errs.push(`${ENTITY_XREF_REL}: cannot find \`export const ${constName} = [...] as const\``);
    else errs.push(...sameSet(`${column} (${constName})`, code, contractList, `the contract's ${contractKey}`));
    if (sql === null) errs.push(`effective entity_xref: cannot find exactly one clean ${column} CHECK list`);
    else errs.push(...sameSet(`${column} (effective table CHECK)`, sql, contractList, `the contract's ${contractKey}`));
  }
  const active = new Set(contract.crosswalk.systems_active);
  const both = contract.crosswalk.systems_reserved.filter((x) => active.has(x));
  if (both.length) errs.push(`systems listed as both active and reserved: ${both.join(', ')}`);
  return errs;
}

export interface CrosswalkLink {
  entity_type?: unknown;
  canonical_id?: unknown;
  system?: unknown;
  external_id?: unknown;
  match_method?: unknown;
}
export interface UnmappedIssue {
  kind: typeof UNMAPPED_ISSUE_KIND;
  index: number;
  reason: string;
}

/** Reports (never repairs) links the contract cannot place. Ids are NOT echoed back: only the row index. */
export function unmappedLinks(links: CrosswalkLink[], contract: Contract): UnmappedIssue[] {
  const systems = new Set([...contract.crosswalk.systems_active, ...contract.crosswalk.systems_reserved]);
  const issues: UnmappedIssue[] = [];
  const canonicals = new Map<string, Set<string>>(); // (system, entity_type, external_id) -> distinct canonical_ids
  const keyOf = (l: CrosswalkLink): string | null =>
    typeof l.canonical_id === 'string' && l.canonical_id.trim() !== '' && typeof l.external_id === 'string' && l.external_id.trim() !== ''
      ? JSON.stringify([l.system, l.entity_type, l.external_id]) // the table's primary key
      : null;
  for (const row of links) {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) continue;
    const key = keyOf(row);
    if (key !== null) (canonicals.get(key) ?? canonicals.set(key, new Set()).get(key)!).add(String(row.canonical_id));
  }
  links.forEach((row, index) => {
    const bad = (reason: string): void => void issues.push({ kind: UNMAPPED_ISSUE_KIND, index, reason });
    if (typeof row !== 'object' || row === null || Array.isArray(row)) {
      bad('malformed row (not an object)');
      return;
    }
    const l: CrosswalkLink = row;
    if (typeof l.entity_type !== 'string' || !contract.crosswalk.entity_types.includes(l.entity_type)) bad('unknown entity_type');
    if (typeof l.system !== 'string' || !systems.has(l.system)) bad('unknown system');
    if (typeof l.canonical_id !== 'string' || l.canonical_id.trim() === '') bad('blank canonical_id');
    if (typeof l.external_id !== 'string' || l.external_id.trim() === '') bad('blank external_id');
    if (typeof l.match_method !== 'string' || !contract.crosswalk.match_methods.includes(l.match_method)) bad('unknown match_method');
    else if (l.match_method === 'ambiguous') bad('ambiguous match awaiting a human');
    const key = keyOf(l);
    // Order-independent: EVERY row of a key with more than one distinct canonical_id is reported.
    if (key !== null && (canonicals.get(key)?.size ?? 0) > 1) bad('external id mapped to more than one canonical_id');
  });
  return issues;
}

const RULESET_REL = 'config/acquisition-ruleset.v1.json';
const LEASE_MARKET_REL = 'config/lease-market.json';

/** Leading word of a market name, lower-cased ("Des Moines IA" -> "des", "grand-rapids" -> "grand"). */
const marketKey = (name: string): string => (/[a-z]+/i.exec(name)?.[0] ?? '').toLowerCase();

function readJsonQuiet(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return undefined;
  }
}

/**
 * KNOWN GAP, informational only (Gabriel, 2026-12-19): the contract's cluster list mirrors the ora-skills
 * target-markets.json, which is canonical. This repo's own rosters differ: config/acquisition-ruleset.v1.json
 * (gates.establishedClusters + gates.entryClusters) and config/lease-market.json (markets[]). Both files are
 * RATIFIED config and are only READ here, never edited. The returned lines never make the check fail.
 * Names are matched by their leading word, so this is a pointer to the difference, not a proof of it.
 */
export function clusterGapNote(contract: Contract, ruleset: unknown, leaseMarket: unknown): string[] {
  const mine = new Map(contract.clusters.map((c) => [marketKey(c.market), c.market]));
  const gates = (ruleset as { gates?: { establishedClusters?: unknown; entryClusters?: unknown } } | undefined)?.gates;
  const names = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  const rulesetNames = [...names(gates?.establishedClusters), ...names(gates?.entryClusters)];
  const lm = (leaseMarket as { markets?: unknown } | undefined)?.markets;
  const leaseNames = Array.isArray(lm)
    ? (lm as unknown[]).map((m) => (m ?? {}) as { label?: unknown; id?: unknown }).map((m) => (typeof m.label === 'string' ? m.label : typeof m.id === 'string' ? m.id : '')).filter((x) => x !== '')
    : [];
  const out: string[] = [];
  for (const [file, list] of [[RULESET_REL, rulesetNames], [LEASE_MARKET_REL, leaseNames]] as const) {
    if (list.length === 0) {
      out.push(`${file}: no cluster roster could be read, so no comparison was made`);
      continue;
    }
    const theirs = new Map(list.map((n) => [marketKey(n), n]));
    const onlyContract = [...mine].filter(([k]) => !theirs.has(k)).map(([, v]) => v);
    const onlyConfig = [...theirs].filter(([k]) => !mine.has(k)).map(([, v]) => v);
    if (onlyContract.length === 0 && onlyConfig.length === 0) continue;
    out.push(`${file}: in the contract only: ${onlyContract.join(', ') || 'none'}; in this file only: ${onlyConfig.join(', ') || 'none'}`);
  }
  return out;
}

export function checkParity(root: string, other: string): string[] {
  const errs: string[] = [];
  for (const rel of SHARED_FILES) {
    const a = join(root, rel);
    const b = join(other, rel);
    if (!existsSync(b)) errs.push(`${other}: missing ${rel}`);
    else if (!existsSync(a)) errs.push(`${root}: missing ${rel}`);
    else if (!normalizedBytes(readFileSync(a)).equals(normalizedBytes(readFileSync(b)))) errs.push(`${other}: ${rel} differs from this repo's copy`);
  }
  return errs;
}

export function main(
  argv: string[] = process.argv.slice(2),
  root: string = resolve(dirname(fileURLToPath(import.meta.url)), '..'),
  crosswalkPath: string = PRIVATE_CROSSWALK,
): number {
  const against: string[] = [];
  let crosswalk = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--crosswalk') crosswalk = true;
    else if (argv[i] === '--against' && argv[i + 1]) against.push(argv[++i] as string);
    else {
      console.error('usage: check-shared-contract.ts [--crosswalk] [--against <repo-dir> ...]');
      return 2;
    }
  }
  let errs = checkSelf(root);
  if (errs.length === 0) {
    const contract = JSON.parse(readFileSync(join(root, CONTRACT_REL), 'utf-8')) as Contract;
    errs = [...checkGovernorMirrors(contract), ...checkGovernorNumerals(readFileSync(join(root, CONTRACT_REL), 'utf-8'))];
    const xref = join(root, ENTITY_XREF_REL);
    const eff = effectiveXref(root, contract);
    errs.push(...eff.errs);
    if (!existsSync(xref)) errs.push(`missing ${ENTITY_XREF_REL}`);
    else if (eff.sql !== null) errs.push(...checkCrosswalkLists(contract, readFileSync(xref, 'utf-8'), eff.sql));
    for (const other of against) errs.push(...checkParity(root, other));
    if (crosswalk) {
      if (!existsSync(crosswalkPath)) {
        console.log(`[check-shared-contract] no private crosswalk at ${crosswalkPath}; nothing to report`);
      } else {
        let parsed: unknown;
        let readable = true;
        try {
          parsed = JSON.parse(readFileSync(crosswalkPath, 'utf-8'));
        } catch {
          // Never echo the parser's message: it can quote the first characters of a private id.
          errs.push('the private crosswalk file is not valid JSON');
          readable = false;
        }
        const links = (parsed as { links?: unknown } | null | undefined)?.links;
        if (readable && (typeof parsed !== 'object' || parsed === null || !Array.isArray(links))) {
          errs.push('the private crosswalk file must be an object with a "links" array');
        } else if (readable) {
          const issues = unmappedLinks(links as CrosswalkLink[], contract);
          for (const i of issues) console.error(`[check-shared-contract] ${i.kind}: row ${i.index}: ${i.reason}`);
          if (issues.length) errs.push(`${issues.length} unmapped crosswalk link(s) in the private file`);
        }
      }
    }
  }
  for (const e of errs) console.error(`[check-shared-contract] FAIL: ${e}`);
  if (errs.length) return 1;
  try {
    const contract = JSON.parse(readFileSync(join(root, CONTRACT_REL), 'utf-8')) as Contract;
    const gap = clusterGapNote(contract, readJsonQuiet(join(root, RULESET_REL)), readJsonQuiet(join(root, LEASE_MARKET_REL)));
    if (gap.length) {
      console.log('[check-shared-contract] NOTE (known gap, not a failure): the contract mirrors target-markets.json; this repo\'s cluster rosters differ');
      for (const g of gap) console.log(`[check-shared-contract]   ${g}`);
    }
  } catch {
    // informational only: never let the note change the verdict
  }
  console.log(`[check-shared-contract] OK (${against.length} copy comparison(s))`);
  return 0;
}

const invoked = process.argv[1] !== undefined && /check-shared-contract\.ts$/.test(process.argv[1].replace(/\\/g, '/'));
if (invoked) process.exit(main());
