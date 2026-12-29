// server/edit-audit.ts — who changed what in overlay.json, when, and what it was before.
//
// Every in-app edit reaches disk through mutateOverlay (server/overlay.ts). Right after a save is
// published it hands the overlay it read and the overlay it wrote to recordOverlayEdit, which writes
// one append-only audit_log row (migration 030) per changed entry.
//
// The edit is already saved by then, so nothing here may throw or hold it up. The entry goes to its own
// small file in edit-audit-pending/ beside overlay.json first, then into the warehouse; if the warehouse
// is locked or missing the file waits for the next edit or the next time the history is opened. One gap
// remains: a process killed in the instant between the overlay rename and that file leaves the edit
// unrecorded (the screen says so).
//
// With no recorder registered (scripts, tests) nothing is recorded. scripts/ar-import-headless.ts
// writes overlay.json from its own process through saveOverlay, so its balances are NOT in this log.
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { MiddlewareHandler } from 'hono';
import type { Overlay } from './overlay';
import type { WarehouseDb } from './warehouse/db';
import { appendAudit, type AuditEntry } from './warehouse/audit';
import { EDIT_KINDS, UNSIGNED_ACTOR, type EditKind } from '../src/lib/edit-history';

const actorStore = new AsyncLocalStorage<string>();

/** Runs the request as the verified Cloudflare Access identity. Must be mounted AFTER accessAuthz, the
 *  only place `accessEmail` is set. With that gate off nobody has signed in, and the log says so: no
 *  request header is trusted as a name. */
export const editActor: MiddlewareHandler = (c, next) => {
  const email: unknown = c.get('accessEmail' as never);
  const actor = typeof email === 'string' && email.trim() ? email.trim().toLowerCase() : UNSIGNED_ACTOR;
  return actorStore.run(actor, next);
};

/** Exactly what changed between two overlays: one entry per key, or per task. */
export function overlayEdits(before: Overlay, after: Overlay, at: string, actor: string): AuditEntry[] {
  const out: AuditEntry[] = [];
  for (const entity of EDIT_KINDS) {
    if (before[entity] === after[entity]) continue;
    const was = byId(before, entity);
    const now = byId(after, entity);
    for (const entityId of new Set([...was.keys(), ...now.keys()])) {
      const b = asSaved(was.get(entityId));
      const a = asSaved(now.get(entityId));
      if (isDeepStrictEqual(b, a)) continue;
      out.push({ at, actor, action: b === undefined ? 'add' : a === undefined ? 'clear' : 'change', entity, entityId, before: b, after: a });
    }
  }
  return out;
}

/** The value as JSON stores it, so a Date or an undefined field never reads as a change. */
function asSaved(v: unknown): unknown {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

function byId(o: Overlay, kind: EditKind): Map<string, unknown> {
  return kind === 'tasks' ? new Map(o.tasks.map((t) => [t.id, t])) : new Map(Object.entries(o[kind]));
}

let openDb: (() => WarehouseDb) | null = null;
let unsaved: AuditEntry[] = [];
let fileSeq = 0;

/**
 * Turns recording on for this process. `open` must return a NEW handle, closed here after each edit, on
 * an existing and up-to-date warehouse (openWarehouseNoMigrate): the server's own openWarehouse can hold
 * the event loop for 15 s when a migration is pending and another process has the write lock.
 */
export function setEditRecorder(open: (() => WarehouseDb) | null): void {
  openDb = open;
}

/** The longest an edit waits for a locked warehouse before its entry is left waiting. */
const LOCK_WAIT_MS = 250;
/** One file per edit, so two processes never rewrite each other's entries. */
export const PENDING_DIR = 'edit-audit-pending';

/** Called by overlay.ts after a publish. Never throws. */
export function recordOverlayEdit(dir: string, before: Overlay, after: Overlay): void {
  if (!openDb) return;
  try {
    const entries = overlayEdits(before, after, new Date().toISOString(), actorStore.getStore() ?? UNSIGNED_ACTOR);
    if (entries.length === 0) return;
    unsaved.push(...entries);
    // The file comes first: a server stopped while waiting on the lock below then loses nothing.
    saveUnsaved(dir);
    let db: WarehouseDb | null = null;
    try {
      db = openDb();
      flushEdits(db, dir);
    } finally {
      db?.close();
    }
  } catch (e) {
    console.error('⚠ edit history: the edit was saved; its history entry is waiting to be written:', e instanceof Error ? e.message : e);
  }
}

function saveUnsaved(dir: string): void {
  if (unsaved.length === 0) return;
  const file = join(dir, PENDING_DIR, `${Date.now()}-${process.pid}-${String(++fileSeq).padStart(6, '0')}.json`);
  try {
    mkdirSync(join(dir, PENDING_DIR), { recursive: true });
    writeFileSync(file, JSON.stringify(unsaved));
    unsaved = [];
  } catch (e) {
    // A full disk leaves half a file. The entries are still in memory, so that half would only be
    // counted as a missing edit for good. (The name carries this process's id: nobody else's file.)
    try {
      rmSync(file, { force: true });
    } catch {
      // It stays, and stays counted.
    }
    console.error('✗ edit history: the waiting file could not be written; entries are in memory only:', e);
  }
}

/**
 * Writes every waiting entry to audit_log and returns how many are still not in it. A file is removed
 * only after its rows commit; if it is replayed (a crash in between, or a file Windows would not let go
 * of) a row already there is skipped. A file that cannot be read stays, and counts as one.
 */
export function flushEdits(db: WarehouseDb, dir: string): number {
  const folder = join(dir, PENDING_DIR);
  const names = existsSync(folder) ? readdirSync(folder).filter((n) => n.endsWith('.json')).sort() : [];
  const files = names.map((n) => ({ path: join(folder, n), entries: readEntries(join(folder, n)) }));
  const unreadable = files.filter((f) => f.entries === null).length;
  const waiting = [...files.flatMap((f) => f.entries ?? []), ...unsaved];
  if (waiting.length === 0) return unreadable;
  try {
    insertAll(db, waiting);
  } catch (e) {
    console.error(`⚠ edit history: ${waiting.length} entr(ies) waiting to be written:`, e instanceof Error ? e.message : e);
    return unreadable + waiting.length;
  }
  unsaved = [];
  for (const f of files) {
    if (f.entries === null) continue;
    try {
      rmSync(f.path, { force: true });
    } catch {
      // Already in the log; the next flush skips its rows and tries again.
    }
  }
  return unreadable;
}

function insertAll(db: WarehouseDb, entries: AuditEntry[]): void {
  const wait = db.pragma('busy_timeout', { simple: true }) as number;
  db.pragma(`busy_timeout = ${LOCK_WAIT_MS}`);
  try {
    const exists = db.prepare(
      `SELECT 1 FROM audit_log WHERE entity = ? AND entity_id = ? AND at = ? AND actor = ? AND action = ? AND before_json IS ? AND after_json IS ?`,
    );
    const json = (v: unknown) => (v === undefined ? null : JSON.stringify(v));
    db.transaction(() => {
      for (const e of entries) {
        if (!exists.get(e.entity, e.entityId, e.at, e.actor, e.action, json(e.before), json(e.after))) appendAudit(db, e);
      }
    }).immediate();
  } finally {
    db.pragma(`busy_timeout = ${wait}`);
  }
}

/** null when the file cannot be read as entries. A file another process has just written and removed is empty. */
function readEntries(path: string): AuditEntry[] | null {
  try {
    const list = JSON.parse(readFileSync(path, 'utf8')) as Array<Partial<AuditEntry> | null>;
    const ok = list.every((e) => [e?.at, e?.actor, e?.action, e?.entity, e?.entityId].every((v) => typeof v === 'string'));
    return ok ? (list as AuditEntry[]) : null;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null;
  }
}
