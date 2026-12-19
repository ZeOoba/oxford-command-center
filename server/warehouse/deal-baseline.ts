// server/warehouse/deal-baseline.ts
//
// At-close underwriting baseline for the closed-deal variance review (doctrine v4.33; spec
// docs/superpowers/specs/2026-12-17-closed-deal-variance-loop-design.md).
//
// APPEND-ONLY: freezeBaseline writes revision 1; reviseBaseline writes revision N+1 with a reason.
// Migration 040's triggers abort UPDATE/DELETE, so nothing here (or anywhere) can rewrite history.
// This module stores what was underwritten. It never reads realized results, never edits a weight,
// floor or governor constant, and never computes a routing verdict (that stays a workbook formula).
import {
  BaselineInputSchema,
  VARIANCE_LINES,
} from '../../src/contracts/deal-baseline';
import type { BaselineInput, BaselineRow, VarianceLine } from '../../src/contracts/deal-baseline';
import type { WarehouseDb } from './db';

export { VARIANCE_LINES };
export type { BaselineInput, BaselineRow, VarianceLine };

interface DbRow {
  id: number;
  deal_key: string;
  property_id: string | null;
  line: string;
  revision: number;
  underwritten_value: number;
  unit: string;
  close_date: string;
  close_date_source: string;
  source: string;
  revision_reason: string | null;
  frozen_by: string;
  frozen_at: string;
}

function toRow(r: DbRow): BaselineRow {
  return {
    id: r.id,
    dealKey: r.deal_key,
    propertyId: r.property_id,
    line: r.line as VarianceLine,
    revision: r.revision,
    underwrittenValue: r.underwritten_value,
    unit: r.unit,
    closeDate: r.close_date,
    closeDateSource: r.close_date_source,
    source: r.source,
    revisionReason: r.revision_reason,
    frozenBy: r.frozen_by,
    frozenAt: r.frozen_at,
  };
}

const INSERT = `
  INSERT INTO deal_underwriting_baseline
    (deal_key, property_id, line, revision, underwritten_value, unit, close_date,
     close_date_source, source, revision_reason, frozen_by)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

function latestRevision(db: WarehouseDb, dealKey: string, line: string): number {
  const r = db
    .prepare('SELECT MAX(revision) AS m FROM deal_underwriting_baseline WHERE deal_key = ? AND line = ?')
    .get(dealKey, line) as { m: number | null };
  return r.m ?? 0;
}

function readById(db: WarehouseDb, id: number | bigint): BaselineRow {
  return toRow(db.prepare('SELECT * FROM deal_underwriting_baseline WHERE id = ?').get(id) as DbRow);
}

/** Freeze one line of a deal's at-close underwriting (revision 1). Throws if the line is already frozen. */
export function freezeBaseline(db: WarehouseDb, input: BaselineInput): BaselineRow {
  const v = BaselineInputSchema.parse(input);
  return db.transaction((): BaselineRow => {
    if (latestRevision(db, v.dealKey, v.line) > 0) {
      throw new Error(`Baseline for ${v.dealKey} / ${v.line} is already frozen; use reviseBaseline with a reason`);
    }
    const info = db
      .prepare(INSERT)
      .run(v.dealKey, v.propertyId, v.line, 1, v.underwrittenValue, v.unit, v.closeDate, v.closeDateSource, v.source, null, v.frozenBy);
    return readById(db, info.lastInsertRowid);
  })();
}

/** Correct a frozen line: inserts revision N+1 and leaves every earlier revision in place. */
export function reviseBaseline(db: WarehouseDb, input: BaselineInput & { reason: string }): BaselineRow {
  const { reason, ...rest } = input;
  const v = BaselineInputSchema.parse(rest);
  if (typeof reason !== 'string' || reason.trim().length === 0) {
    throw new Error('A revision needs a reason');
  }
  return db.transaction((): BaselineRow => {
    const latest = latestRevision(db, v.dealKey, v.line);
    if (latest === 0) {
      throw new Error(`No baseline frozen yet for ${v.dealKey} / ${v.line}; use freezeBaseline`);
    }
    const info = db
      .prepare(INSERT)
      .run(v.dealKey, v.propertyId, v.line, latest + 1, v.underwrittenValue, v.unit, v.closeDate, v.closeDateSource, v.source, reason.trim(), v.frozenBy);
    return readById(db, info.lastInsertRowid);
  })();
}

/** The latest revision of every frozen line for a deal, in workbook line order. */
export function currentBaseline(db: WarehouseDb, dealKey: string): BaselineRow[] {
  const rows = db
    .prepare(
      `SELECT b.* FROM deal_underwriting_baseline b
       WHERE b.deal_key = ?
         AND b.revision = (SELECT MAX(revision) FROM deal_underwriting_baseline WHERE deal_key = b.deal_key AND line = b.line)`,
    )
    .all(dealKey) as DbRow[];
  return rows
    .map(toRow)
    .sort((a, b) => VARIANCE_LINES.indexOf(a.line) - VARIANCE_LINES.indexOf(b.line));
}

/**
 * The AT-CLOSE figure of every frozen line: revision 1. This is what the variance review compares
 * against. A later revision is a correction made after the fact and, however well reasoned, can be
 * trued up toward the results, so it is shown beside revision 1 and never substituted for it.
 */
export function originalBaseline(db: WarehouseDb, dealKey: string): BaselineRow[] {
  const rows = db.prepare('SELECT * FROM deal_underwriting_baseline WHERE deal_key = ? AND revision = 1 ORDER BY line, id').all(dealKey) as DbRow[];
  return rows.map(toRow).sort((a, b) => VARIANCE_LINES.indexOf(a.line) - VARIANCE_LINES.indexOf(b.line));
}

/** True when migration 040 has been applied to this handle. A read-only handle on the live warehouse
 *  never runs migrations, so callers must tolerate the table not existing yet. */
export function baselineTableExists(db: WarehouseDb): boolean {
  const r = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'deal_underwriting_baseline'")
    .get() as { ok: number } | undefined;
  return r !== undefined;
}
