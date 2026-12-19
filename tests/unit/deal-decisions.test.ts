import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../../scripts/record-deal-decision';
import { loadRatifiedRuleset } from '../../server/warehouse/acquisition';
import { auditTrail } from '../../server/warehouse/audit';
import {
  DEAL_DECISIONS,
  DEAL_REASON_CODES,
  listDealDecisions,
  recordDealDecision,
  voidDealDecision,
  type DealDecisionInput,
} from '../../server/warehouse/deal-decisions';
import { runMigrations } from '../../server/warehouse/migrate';

const NOW = new Date('2026-12-14T21:00:00Z');

function seed(db: Database.Database): Database.Database {
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  db.prepare("INSERT INTO acq_candidates (id, source, address) VALUES ('deal:a', 'manual', '1 Sample St')").run();
  db.prepare("INSERT INTO acq_candidates (id, source, address) VALUES ('deal:b', 'manual', '2 Sample St')").run();
  return db;
}

const base: DealDecisionInput = {
  candidateId: 'deal:a',
  stage: 'screen',
  decision: 'pass',
  reasonCodes: ['PRICE-BASIS', 'BUILDING'],
  note: 'Low clear height',
  priceAtDecision: 1_000_000,
  rulesetVersion: '2.0.0',
  decidedBy: 'Tester',
  decidedAt: '2026-12-14',
};

const count = (db: Database.Database, table: string) =>
  (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe('recordDealDecision', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = seed(new Database(':memory:'));
  });
  afterEach(() => {
    db.close();
  });
  const rec = (over: Partial<DealDecisionInput> = {}, opts: { correct?: boolean } = {}) =>
    recordDealDecision(db, { ...base, ...over }, { now: NOW, ...opts });

  it('stores every field, keeps the main code first, and audits the write', () => {
    const { outcome, record } = rec();
    expect(outcome).toBe('recorded');
    expect(listDealDecisions(db)).toEqual([{ ...base, decisionId: record.decisionId }]);
    const [entry] = auditTrail(db, 'deal_decision', record.decisionId);
    expect(entry).toMatchObject({ action: 'record', actor: 'Tester', after: { reasonCodes: base.reasonCodes } });
  });

  it('accepts every decision the database allows', () => {
    for (const decision of DEAL_DECISIONS) {
      const pursuing = !['pass', 'watch', 'lost'].includes(decision);
      rec({ decision, reasonCodes: pursuing ? ['MEETS-CRITERIA', 'TENANCY'] : ['PRICE-YIELD'] });
    }
    expect(count(db, 'deal_decisions')).toBe(DEAL_DECISIONS.length);
  });

  it('has the 13 approved codes', () => {
    expect(Object.keys(DEAL_REASON_CODES)).toHaveLength(13);
  });

  it.each<[string, Partial<DealDecisionInput>, RegExp]>([
    ['an unknown code', { reasonCodes: ['CHEAP'] as never }, /reasonCodes/],
    ['no codes', { reasonCodes: [] }, /reasonCodes/],
    ['four codes', { reasonCodes: ['MARKET', 'SIZE', 'TERMS', 'DATA'] }, /reasonCodes/],
    ['a repeated code', { reasonCodes: ['MARKET', 'MARKET'] }, /same code twice/],
    ['a pass that meets criteria', { reasonCodes: ['PRICE-BASIS', 'MEETS-CRITERIA'] }, /does not explain/],
    ['a pursuit led by a problem', { decision: 'loi', reasonCodes: ['TENANCY', 'MEETS-CRITERIA'] }, /main code/],
    ['an empty note', { note: '  ' }, /note/],
    ['a zero price', { priceAtDecision: 0 }, /priceAtDecision/],
    ['an absurd price', { priceAtDecision: 1_000_000_001 }, /priceAtDecision/],
    ['an impossible date', { decidedAt: '2026-02-30' }, /decidedAt/],
    ['a future date', { decidedAt: '2026-12-16' }, /future/],
    ['a malformed scorecard version', { rulesetVersion: 'banana' }, /rulesetVersion/],
    ['an unknown stage', { stage: 'later' as never }, /stage/],
    ['an unknown deal', { candidateId: 'deal:zzz' }, /no deal 'deal:zzz'/],
  ])('refuses %s and writes nothing', (_name, over, message) => {
    expect(() => rec(over)).toThrow(message);
    expect(count(db, 'deal_decisions')).toBe(0);
    expect(count(db, 'audit_log')).toBe(0);
  });

  it('is a no-op when the same entry is recorded twice', () => {
    rec();
    expect(rec().outcome).toBe('unchanged');
    expect(count(db, 'deal_decisions')).toBe(1);
    expect(count(db, 'audit_log')).toBe(1);
  });

  it('refuses a conflicting entry unless it is a correction, and keeps the old values', () => {
    const { record } = rec();
    expect(() => rec({ reasonCodes: ['MARKET'] })).toThrow(/already exists/);
    expect(listDealDecisions(db)[0]?.reasonCodes).toEqual(base.reasonCodes);

    expect(rec({ reasonCodes: ['MARKET'], priceAtDecision: null }, { correct: true }).outcome).toBe('corrected');
    expect(listDealDecisions(db)).toEqual([
      { ...base, reasonCodes: ['MARKET'], priceAtDecision: null, decisionId: record.decisionId },
    ]);
    const trail = auditTrail(db, 'deal_decision', record.decisionId);
    expect(trail).toHaveLength(2);
    expect(trail[1]).toMatchObject({
      action: 'correct',
      before: { reasonCodes: base.reasonCodes, priceAtDecision: 1_000_000 },
    });
  });

  it.each<[string, Partial<DealDecisionInput>]>([
    ['reasons', { reasonCodes: ['BUILDING', 'PRICE-BASIS'] }],
    ['note', { note: 'Other' }],
    ['price', { priceAtDecision: 1_000_001 }],
    ['name', { decidedBy: 'Someone else' }],
  ])('treats a different %s alone as a conflict, and a correction saves it', (_name, change) => {
    const { record } = rec();
    expect(() => rec(change)).toThrow(/already exists/);
    rec(change, { correct: true });
    expect(listDealDecisions(db)).toEqual([{ ...base, ...change, decisionId: record.decisionId }]);
  });

  it('keeps the scorecard version of the first entry on a re-run and on a correction', () => {
    rec();
    expect(rec({ rulesetVersion: '9.9.9' }).outcome).toBe('unchanged');
    const { record } = rec({ rulesetVersion: '9.9.9', note: 'Fixed' }, { correct: true });
    expect(record.rulesetVersion).toBe('2.0.0');
    expect(listDealDecisions(db)[0]).toMatchObject({ rulesetVersion: '2.0.0', note: 'Fixed' });
    expect(auditTrail(db, 'deal_decision', record.decisionId)[1]).toMatchObject({ after: { rulesetVersion: '2.0.0' } });
  });

  it('voids a mistaken entry, keeps it in the audit trail, and lets it be recorded again', () => {
    const { record } = rec();
    rec({ candidateId: 'deal:b' });
    voidDealDecision(db, record.decisionId, { actor: 'Tester', reason: 'Meant watch', now: NOW });
    expect(listDealDecisions(db).map((r) => r.candidateId)).toEqual(['deal:b']);
    expect(auditTrail(db, 'deal_decision', record.decisionId)[1]).toMatchObject({
      action: 'void', actor: 'Tester', before: record, after: { reason: 'Meant watch' },
    });
    expect(rec().outcome).toBe('recorded');
  });

  it('refuses a correction when there is nothing to correct', () => {
    rec();
    expect(() => rec({ decidedAt: '2026-12-13' }, { correct: true })).toThrow(/nothing to correct/);
    expect(count(db, 'deal_decisions')).toBe(1);
  });

  it('refuses a void with no reason or no such entry', () => {
    const { record } = rec();
    expect(() => voidDealDecision(db, record.decisionId, { actor: 'Tester', reason: ' ' })).toThrow(/required/);
    expect(() => voidDealDecision(db, record.decisionId, { actor: ' ', reason: 'x' })).toThrow(/required/);
    expect(() => voidDealDecision(db, 'nope', { actor: 'Tester', reason: 'x' })).toThrow(/no entry/);
    expect(count(db, 'deal_decisions')).toBe(1);
    expect(count(db, 'audit_log')).toBe(1);
  });

  it('keeps separate entries per deal, stage, decision and day, newest first', () => {
    rec({ decidedAt: '2026-12-01' });
    rec({ decidedAt: '2026-12-10', decision: 'watch' });
    rec({ candidateId: 'deal:b' });
    expect(listDealDecisions(db, 'deal:a').map((r) => r.decidedAt)).toEqual(['2026-12-10', '2026-12-01']);
    expect(listDealDecisions(db)).toHaveLength(3);
  });
});

describe('record-deal-decision script', () => {
  // The first day the current scorecard is in force: an earlier date must name its --ruleset.
  const IN_FORCE = loadRatifiedRuleset().ratifiedDate!;
  let dir: string;
  let path: string;
  const args = [
    '--deal', 'deal:a', '--stage', 'screen', '--decision', 'pass', '--reasons', 'price-basis, MARKET',
    '--price', 'unpriced', '--note', 'n', '--by', 'Tester', '--date', IN_FORCE,
  ];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'deal-decisions-'));
    path = join(dir, 'w.sqlite');
    seed(new Database(path)).close();
    vi.stubEnv('WAREHOUSE_DB', path);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });
  const run = (...argv: string[]) => {
    const out: string[] = [];
    main(argv, (line) => out.push(line));
    return out.join('\n');
  };

  it('saves nothing without --write, and saves with it', () => {
    expect(run(...args)).toMatch(/DRY RUN: would be recorded/);
    expect(run('--list')).toBe('No decisions recorded.');
    expect(run(...args, '--write')).toMatch(/^recorded/);
    expect(run('--list')).toMatch(/PRICE-BASIS, MARKET {2}unpriced/);
  });

  it('takes the write lock before it checks for a duplicate', () => {
    const holder = new Database(path);
    const other = new Database(path, { timeout: 0 });
    try {
      holder.exec('BEGIN IMMEDIATE');
      // Deferred, an invalid deal would be reported; IMMEDIATE stops at the lock before reading.
      expect(() => recordDealDecision(other, { ...base, candidateId: 'deal:zzz' }, { now: NOW })).toThrow(/locked/);
      holder.exec('ROLLBACK');
    } finally {
      other.close();
      holder.close();
    }
  });

  it('asks for the scorecard version when the decision predates the current one', () => {
    const old = args.map((a) => (a === IN_FORCE ? '2026-01-05' : a));
    expect(() => run(...old, '--write')).toThrow(/--ruleset is required/);
    expect(run(...old, '--ruleset', '1.0.0', '--write')).toMatch(/^recorded/);
    expect(run('--list')).toContain('scorecard 1.0.0');
    const fixed = old.map((a) => (a === 'n' ? 'Fixed note' : a));
    expect(() => run(...fixed, '--correct', '--ruleset', '1.1.0', '--write')).toThrow(/keeps the original/);
    expect(run(...fixed, '--correct', '--write')).toMatch(/^corrected[\s\S]*scorecard 1\.0\.0/);
  });

  it('voids by id, only with --write', () => {
    run(...args, '--write');
    const id = /\[([0-9a-f]{32})\]/.exec(run('--list'))?.[1] ?? '';
    const argv = ['--void', id, '--note', 'Wrong deal', '--by', 'Tester'];
    expect(() => run(...argv, '--deal', 'deal:b', '--write')).toThrow(/cannot be combined with --deal/);
    expect(run(...argv)).toMatch(/DRY RUN: would be voided/);
    expect(run('--list')).toContain(id);
    expect(run(...argv, '--write')).toMatch(/^voided/);
    expect(run('--list')).toBe('No decisions recorded.');
  });

  it.each([['--list'], ['--codes'], ['--find', 'x']])('refuses %s together with a record', (...mode) => {
    expect(() => run(...args, '--write', ...mode)).toThrow(/cannot be used together/);
    expect(() => run('--void', 'x', '--correct')).toThrow(/cannot be combined/);
  });

  it('finds a deal by address', () => {
    expect(run('--find', '2 sample')).toBe('deal:b  2 Sample St  active');
  });

  it.each(['1.3M', '', '0x10', '-5', '1,300,000'])('refuses the price %j', (price) => {
    expect(() => run(...args.map((a) => (a === 'unpriced' ? price : a)), '--write')).toThrow(/--price|argument/);
    expect(run('--list')).toBe('No decisions recorded.');
  });

  it('names a missing field', () => {
    expect(() => run('--deal', 'deal:a')).toThrow('--stage is required');
  });
});
