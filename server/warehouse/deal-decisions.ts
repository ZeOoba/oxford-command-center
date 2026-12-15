// server/warehouse/deal-decisions.ts — the acquisition decision log (table deal_decisions, 030).
//
// Records what was decided on a deal and why, so the scorecard can later be compared with real
// decisions. The reason codes were approved by Gabriel 2026-12-14 (OI-413). Nothing here scores a
// deal or changes a candidate's status. This module is the only sanctioned writer of the table, and
// every write also lands in audit_log.
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { appendAudit } from './audit';
import type { WarehouseDb } from './db';
import { isIsoCalendarDate } from './placeholder-data';

export const REASON_CODES_VERSION = '2026-12-14';

export const DEAL_REASON_CODES = {
  'PRICE-BASIS': 'Price is too close to replacement cost',
  'PRICE-YIELD': 'IRR or yield on cost is below the floor',
  MARKET: 'Outside the target markets',
  PRODUCT: 'Wrong property type',
  SIZE: 'Too large, too small, or only sold as a bundle',
  BUILDING: 'Clear height, layout, access or heavy repairs',
  TENANCY: 'Tenant credit, rollover or a blocked use',
  'SITE-RISK': 'Environmental, zoning or flood problem',
  TERMS: 'Deal structure does not work',
  DATA: 'Facts could not be verified',
  OUTBID: 'ORA offered and another buyer won or bid above its price',
  UNAVAILABLE: 'Sold or withdrawn before ORA could act',
  'MEETS-CRITERIA': 'Reason for a decision to pursue',
} as const;

export type DealReasonCode = keyof typeof DEAL_REASON_CODES;
const CODES = Object.keys(DEAL_REASON_CODES) as [DealReasonCode, ...DealReasonCode[]];

// Same list as the CHECK constraint in 030_record_spine.sql.
export const DEAL_DECISIONS = [
  'pass', 'watch', 'investigate', 'underwrite', 'contact_broker', 'loi', 'acquired', 'lost',
] as const;
export type DealDecision = (typeof DEAL_DECISIONS)[number];
const NOT_PURSUING: ReadonlySet<DealDecision> = new Set(['pass', 'watch', 'lost']);

export const DEAL_STAGES = ['screen', 'underwrite', 'loi', 'psa', 'closing'] as const;

const MAX_CODES = 3;
/** Far above any deal ORA would see; catches a mistyped price and keeps cents exact. */
const MAX_PRICE = 1_000_000_000;

const DecisionInput = z
  .object({
    candidateId: z.string().trim().min(1),
    stage: z.enum(DEAL_STAGES),
    decision: z.enum(DEAL_DECISIONS),
    /** Main code first. */
    reasonCodes: z.array(z.enum(CODES)).min(1).max(MAX_CODES),
    note: z.string().trim().min(1),
    /** Asking price that day in dollars; null only when the deal has no asking price. */
    priceAtDecision: z.number().finite().positive().max(MAX_PRICE).nullable(),
    /** Scorecard version in force on decidedAt, not the one in force when this is typed in. */
    rulesetVersion: z.string().regex(/^\d+\.\d+\.\d+$/, 'must look like 2.0.0'),
    decidedBy: z.string().trim().min(1),
    decidedAt: z.string().refine(isIsoCalendarDate, 'must be a calendar date (YYYY-MM-DD)'),
  })
  .strict()
  .superRefine((d, ctx) => {
    const fail = (message: string) =>
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['reasonCodes'], message });
    if (new Set(d.reasonCodes).size !== d.reasonCodes.length) fail('lists the same code twice');
    const meets = d.reasonCodes.includes('MEETS-CRITERIA');
    if (NOT_PURSUING.has(d.decision)) {
      if (meets) fail(`MEETS-CRITERIA does not explain a '${d.decision}' decision`);
    } else if (d.reasonCodes[0] !== 'MEETS-CRITERIA') {
      fail(`a '${d.decision}' decision needs MEETS-CRITERIA as its main code`);
    }
  });

export type DealDecisionInput = z.input<typeof DecisionInput>;
export type DealDecisionRecord = z.output<typeof DecisionInput> & { decisionId: string };

export type RecordOutcome = 'recorded' | 'unchanged' | 'corrected';

interface Row {
  decision_id: string;
  candidate_id: string;
  stage: string;
  decision: string;
  reason_codes: string;
  note: string | null;
  price_at_decision: number | null;
  ruleset_version: string;
  decided_by: string;
  decided_at: string;
}

function fromRow(r: Row): DealDecisionRecord {
  return {
    decisionId: r.decision_id,
    candidateId: r.candidate_id,
    stage: r.stage as DealDecisionRecord['stage'],
    decision: r.decision as DealDecision,
    reasonCodes: JSON.parse(r.reason_codes) as DealReasonCode[],
    note: r.note ?? '',
    priceAtDecision: r.price_at_decision,
    rulesetVersion: r.ruleset_version,
    decidedBy: r.decided_by,
    decidedAt: r.decided_at,
  };
}

/** One decision of a kind, per deal, per stage, per day. Re-running the same command is a no-op. */
function decisionIdFor(d: { candidateId: string; stage: string; decision: string; decidedAt: string }): string {
  return createHash('sha256')
    .update(JSON.stringify([d.candidateId, d.stage, d.decision, d.decidedAt]))
    .digest('hex')
    .slice(0, 32);
}

/**
 * Record one decision. A second, different entry under the same deal, stage, decision and day is
 * refused unless `correct` is set; a correction keeps the earlier values in audit_log. The scorecard
 * version is fixed by the first entry: a later re-run or correction neither conflicts on it nor
 * changes it. A wrong deal, stage, decision or day is undone with voidDealDecision.
 */
export function recordDealDecision(
  db: WarehouseDb,
  raw: DealDecisionInput,
  opts: { correct?: boolean; now?: Date } = {},
): { outcome: RecordOutcome; record: DealDecisionRecord } {
  const parsed = DecisionInput.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `deal decision: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'input'} ${i.message}`).join('; ')}`,
    );
  }
  const d = parsed.data;
  const now = opts.now ?? new Date();
  // Local evening is already tomorrow in UTC, so allow the next UTC day and nothing later.
  const latest = new Date(now.getTime() + 86_400_000).toISOString().slice(0, 10);
  if (d.decidedAt > latest) throw new Error(`deal decision: decidedAt ${d.decidedAt} is in the future`);

  const decisionId = decisionIdFor(d);

  const run = db.transaction((): { outcome: RecordOutcome; record: DealDecisionRecord } => {
    // The table has no foreign key to acq_candidates, so an unknown id would be stored silently and
    // never join to a score.
    if (!db.prepare('SELECT 1 FROM acq_candidates WHERE id = ?').get(d.candidateId)) {
      throw new Error(`deal decision: no deal '${d.candidateId}' in acq_candidates`);
    }
    const found = db.prepare('SELECT * FROM deal_decisions WHERE decision_id = ?').get(decisionId) as
      | Row
      | undefined;
    const before = found ? fromRow(found) : undefined;
    if (!before && opts.correct) {
      throw new Error('deal decision: nothing to correct for this deal, stage, decision and day');
    }
    const record: DealDecisionRecord = {
      decisionId,
      ...d,
      rulesetVersion: before?.rulesetVersion ?? d.rulesetVersion,
    };
    const same =
      before !== undefined &&
      JSON.stringify(before.reasonCodes) === JSON.stringify(record.reasonCodes) &&
      before.note === record.note &&
      before.priceAtDecision === record.priceAtDecision &&
      before.decidedBy === record.decidedBy;
    if (same) return { outcome: 'unchanged', record };
    if (before && !opts.correct) {
      throw new Error(
        `deal decision: a different '${d.decision}' entry for this deal, stage and day already exists; ` +
          'pass correct to replace it',
      );
    }
    const codes = JSON.stringify(record.reasonCodes);
    if (before) {
      db.prepare(
        `UPDATE deal_decisions SET reason_codes = ?, note = ?, price_at_decision = ?, decided_by = ?
          WHERE decision_id = ?`,
      ).run(codes, record.note, record.priceAtDecision, record.decidedBy, decisionId);
    } else {
      db.prepare(
        `INSERT INTO deal_decisions (decision_id, candidate_id, stage, decision, reason_codes, note,
           price_at_decision, ruleset_version, decided_by, decided_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        decisionId, record.candidateId, record.stage, record.decision, codes, record.note,
        record.priceAtDecision, record.rulesetVersion, record.decidedBy, record.decidedAt,
      );
    }
    appendAudit(db, {
      at: now.toISOString(),
      actor: d.decidedBy,
      action: before ? 'correct' : 'record',
      entity: 'deal_decision',
      entityId: decisionId,
      before,
      after: { ...record, reasonCodesVersion: REASON_CODES_VERSION },
    });
    return { outcome: before ? 'corrected' : 'recorded', record };
  });

  // IMMEDIATE takes the write lock before the duplicate check, so two processes cannot both pass it.
  return run.immediate();
}

/**
 * Remove an entry recorded by mistake. The whole entry stays in audit_log, with who removed it and
 * why, so nothing is lost; the same decision can be recorded again afterwards.
 */
export function voidDealDecision(
  db: WarehouseDb,
  decisionId: string,
  by: { actor: string; reason: string; now?: Date },
): DealDecisionRecord {
  const actor = by.actor.trim();
  const reason = by.reason.trim();
  if (!actor || !reason) throw new Error('void deal decision: who and why are both required');
  return db
    .transaction((): DealDecisionRecord => {
      const row = db.prepare('SELECT * FROM deal_decisions WHERE decision_id = ?').get(decisionId) as Row | undefined;
      if (!row) throw new Error(`void deal decision: no entry '${decisionId}'`);
      const before = fromRow(row);
      appendAudit(db, {
        at: (by.now ?? new Date()).toISOString(),
        actor,
        action: 'void',
        entity: 'deal_decision',
        entityId: decisionId,
        before,
        after: { voided: true, reason },
      });
      db.prepare('DELETE FROM deal_decisions WHERE decision_id = ?').run(decisionId);
      return before;
    })
    .immediate();
}

/** Decisions, newest first; one deal's when candidateId is given. */
export function listDealDecisions(db: WarehouseDb, candidateId?: string): DealDecisionRecord[] {
  const order = 'ORDER BY decided_at DESC, rowid DESC';
  const rows = (
    candidateId === undefined
      ? db.prepare(`SELECT * FROM deal_decisions ${order}`).all()
      : db.prepare(`SELECT * FROM deal_decisions WHERE candidate_id = ? ${order}`).all(candidateId)
  ) as Row[];
  return rows.map(fromRow);
}
