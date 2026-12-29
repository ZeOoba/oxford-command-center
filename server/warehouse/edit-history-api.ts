// server/warehouse/edit-history-api.ts
//
// GET /api/warehouse/edit-history?kind=&limit= — in-app edits, newest first (who, when, before, after).
// Read from audit_log; written by server/edit-audit.ts. Only the overlay edit kinds are returned: lease-fact
// and deal-decision entries in the same table have their own screens. Not in the bake list
// (scripts/bake-warehouse.ts), so the deployed mirror never carries it.
import { dirname } from 'node:path';
import { Hono } from 'hono';
import type { WarehouseDb } from './db';
import { flushEdits } from '../edit-audit';
import { overlayPath } from '../overlay';
import { parseLimitParam } from '../lib/query-params';
import { changedFields, EDIT_KINDS, type EditHistoryResponse, type EditKind } from '../../src/lib/edit-history';

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;

interface Row {
  seq: number;
  at: string;
  actor: string;
  action: string;
  kind: EditKind;
  entityId: string;
  before_json: string | null;
  after_json: string | null;
}

export function readEditHistory(db: WarehouseDb, kinds: readonly EditKind[], limit: number): Omit<EditHistoryResponse, 'waiting'> {
  const where = `entity IN (${kinds.map(() => '?').join(', ')})`;
  const rows = db
    .prepare(
      `SELECT seq, at, actor, action, entity AS kind, entity_id AS entityId, before_json, after_json
         FROM audit_log WHERE ${where} ORDER BY at DESC, seq DESC LIMIT ?`,
    )
    .all(...kinds, limit) as Row[];
  const { n } = db.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE ${where}`).get(...kinds) as { n: number };
  const value = (json: string | null): unknown => (json === null ? undefined : JSON.parse(json));
  return {
    total: n,
    edits: rows.map(({ before_json, after_json, ...r }) => ({ ...r, changes: changedFields(value(before_json), value(after_json)) })),
  };
}

export function editHistoryApi(getDb: () => WarehouseDb): Hono {
  const app = new Hono();
  app.get('/', (c) => {
    const kind = c.req.query('kind');
    const kinds = kind === undefined ? EDIT_KINDS : EDIT_KINDS.filter((k) => k === kind);
    if (kinds.length === 0) return c.json({ error: 'unknown kind' }, 400);
    let db: WarehouseDb;
    try {
      db = getDb();
    } catch {
      return c.json({ error: 'warehouse unavailable' }, 503);
    }
    const waiting = flushEdits(db, dirname(overlayPath()));
    const body: EditHistoryResponse = { ...readEditHistory(db, kinds, parseLimitParam(c.req.query('limit'), DEFAULT_LIMIT, MAX_LIMIT)), waiting };
    return c.json(body);
  });
  return app;
}
