/**
 * Record an acquisition decision with its reason codes, or list what is recorded.
 *
 * Usage:
 *   npx tsx scripts/record-deal-decision.ts --codes                 # the reason codes
 *   npx tsx scripts/record-deal-decision.ts --find "sample st"      # find a deal's id
 *   npx tsx scripts/record-deal-decision.ts --list [--deal <id>]    # what is recorded
 *   npx tsx scripts/record-deal-decision.ts --deal <id> --stage screen --decision pass \
 *     --reasons PRICE-BASIS,BUILDING --price 1000000 --note "..." --by "..." --date YYYY-MM-DD [--write]
 *   npx tsx scripts/record-deal-decision.ts --void <decision id> --note "why" --by "..." [--write]
 *
 * --price unpriced when the deal has no asking price. Add --correct to replace the reasons, note,
 * price or name on an entry already recorded for the same deal, stage, decision and day; use --void
 * when one of those four was wrong. --ruleset <version> is required when the decision predates the
 * current scorecard. Without --write no record is saved.
 *
 * Opens the warehouse WITHOUT applying migrations (openWarehouseNoMigrate), so running this from an
 * unmerged branch can never change the live schema.
 */
import { loadEnvFile } from '../server/load-env';

loadEnvFile();

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { loadRatifiedRuleset } from '../server/warehouse/acquisition';
import { openWarehouseNoMigrate, openWarehouseReadOnly, type WarehouseDb } from '../server/warehouse/db';
import {
  DEAL_REASON_CODES,
  listDealDecisions,
  recordDealDecision,
  voidDealDecision,
  type DealDecisionInput,
  type DealDecisionRecord,
} from '../server/warehouse/deal-decisions';
import { refuseIfSynthetic } from '../server/real-data-status';

const DRY_RUN = '__DRY_RUN__';

function parsePrice(raw: string): number | null {
  if (raw === 'unpriced') return null;
  // Plain digits only: Number('1.3M') is NaN but Number('0x10') and Number('') are not.
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) throw new Error(`--price '${raw}' must be dollars as plain digits, or 'unpriced'`);
  return Number(raw);
}

/** The scorecard version in force on the decision date; only the current one's start is known here. */
function rulesetFor(date: string, given: string | undefined): string {
  if (given !== undefined) return given;
  const current = loadRatifiedRuleset();
  if (current.ratifiedDate === null || date < current.ratifiedDate) {
    throw new Error(
      `--ruleset is required: scorecard ${current.rulesetVersion} was not in force on ${date}`,
    );
  }
  return current.rulesetVersion;
}

function describe(r: DealDecisionRecord): string {
  const price = r.priceAtDecision === null ? 'unpriced' : `$${r.priceAtDecision.toLocaleString('en-US')}`;
  return `${r.decidedAt}  ${r.candidateId}  ${r.stage}/${r.decision}  ${r.reasonCodes.join(', ')}  ${price}  scorecard ${r.rulesetVersion}  by ${r.decidedBy}\n    ${r.note}  [${r.decisionId}]`;
}

function readOnly(path: string, fn: (db: WarehouseDb) => void): void {
  const db = openWarehouseReadOnly(path);
  try {
    fn(db);
  } finally {
    db.close();
  }
}

export function main(argv: string[], log: (line: string) => void = console.log): void {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      codes: { type: 'boolean' }, list: { type: 'boolean' }, find: { type: 'string' },
      deal: { type: 'string' }, stage: { type: 'string' }, decision: { type: 'string' },
      reasons: { type: 'string' }, price: { type: 'string' }, note: { type: 'string' },
      by: { type: 'string' }, date: { type: 'string' },
      ruleset: { type: 'string' }, void: { type: 'string' },
      correct: { type: 'boolean' }, write: { type: 'boolean' },
    },
  });
  const reading = [v.codes && '--codes', v.find !== undefined && '--find', v.list && '--list'].filter(Boolean);
  const changing = [
    v.write && '--write', v.correct && '--correct', v.void !== undefined && '--void',
    v.decision !== undefined && '--decision',
  ].filter(Boolean);
  if (reading.length > 1 || (reading.length === 1 && changing.length > 0)) {
    throw new Error(`${[...reading, ...changing].join(' and ')} cannot be used together`);
  }
  if (v.void !== undefined) {
    const extra = (['deal', 'stage', 'decision', 'reasons', 'price', 'date', 'ruleset', 'correct'] as const)
      .filter((k) => v[k] !== undefined);
    if (extra.length > 0) throw new Error(`--void cannot be combined with --${extra.join(', --')}`);
  }
  if (v.correct && v.ruleset !== undefined) {
    throw new Error('--ruleset cannot be used with --correct: a correction keeps the original version');
  }

  const dbPath = process.env.WAREHOUSE_DB ?? join(process.cwd(), 'data', 'warehouse', 'finance.sqlite');

  if (v.codes) {
    for (const [code, meaning] of Object.entries(DEAL_REASON_CODES)) log(`${code.padEnd(15)} ${meaning}`);
    return;
  }
  if (v.find !== undefined) {
    const needle = v.find.toLowerCase();
    readOnly(dbPath, (db) => {
      const rows = db.prepare('SELECT id, address, status FROM acq_candidates ORDER BY id').all() as Array<{
        id: string; address: string | null; status: string;
      }>;
      const hits = rows.filter((r) => `${r.id} ${r.address ?? ''}`.toLowerCase().includes(needle));
      for (const r of hits) log(`${r.id}  ${r.address ?? '(no address)'}  ${r.status}`);
      if (hits.length === 0) log('No matching deal.');
    });
    return;
  }
  if (v.list) {
    readOnly(dbPath, (db) => {
      const rows = listDealDecisions(db, v.deal);
      for (const r of rows) log(describe(r));
      if (rows.length === 0) log('No decisions recorded.');
    });
    return;
  }

  const need = (name: 'deal' | 'stage' | 'decision' | 'reasons' | 'price' | 'note' | 'by' | 'date'): string => {
    const value = v[name];
    if (value === undefined) throw new Error(`--${name} is required`);
    return value;
  };
  let change: (db: WarehouseDb) => { outcome: string; record: DealDecisionRecord };
  if (v.void !== undefined) {
    const id = v.void;
    const by = { actor: need('by'), reason: need('note') };
    change = (db) => ({ outcome: 'voided', record: voidDealDecision(db, id, by) });
  } else {
    // recordDealDecision validates every field, so the cast only satisfies the input type.
    const input = {
      candidateId: need('deal'),
      stage: need('stage'),
      decision: need('decision'),
      reasonCodes: need('reasons').split(',').map((s) => s.trim().toUpperCase()),
      note: need('note'),
      priceAtDecision: parsePrice(need('price')),
      decidedBy: need('by'),
      decidedAt: need('date'),
      // A correction keeps the version already stored, so the one passed here is not used.
      rulesetVersion: v.correct ? loadRatifiedRuleset().rulesetVersion : rulesetFor(need('date'), v.ruleset),
    } as DealDecisionInput;
    change = (db) => recordDealDecision(db, input, { correct: v.correct });
  }

  refuseIfSynthetic('record-deal-decision');
  const db = openWarehouseNoMigrate(dbPath);
  try {
    let result: ReturnType<typeof change> | undefined;
    const run = db.transaction(() => {
      result = change(db);
      if (!v.write) throw new Error(DRY_RUN);
    });
    try {
      run.immediate();
    } catch (err) {
      if (!(err instanceof Error) || err.message !== DRY_RUN) throw err;
    }
    if (!result) throw new Error('no result');
    log(`${v.write ? '' : 'DRY RUN: would be '}${result.outcome}`);
    log(describe(result.record));
    if (!v.write) log('Nothing was saved. Re-run with --write to save.');
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
