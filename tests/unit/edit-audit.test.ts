// @vitest-environment node
// The edit history end to end on the REAL overlay writer, a real warehouse and the real route.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { openWarehouse, openWarehouseNoMigrate, type WarehouseDb } from '../../server/warehouse/db';
import { mutateOverlay, setLeaseRunAssumptions } from '../../server/overlay';
import { editActor, setEditRecorder } from '../../server/edit-audit';
import { editHistoryApi } from '../../server/warehouse/edit-history-api';
import { changedFields, type EditHistoryResponse } from '../../src/lib/edit-history';

let dir: string;
let db: WarehouseDb;
let savedPath: string | undefined;
const pending = () => join(dir, 'edit-audit-pending');
const wh = () => join(dir, 'wh.sqlite');
const rent = (key: string, v: number) => mutateOverlay((o) => ({ ...o, marketRents: { ...o.marketRents, [key]: v } }));
const history = async (query = ''): Promise<EditHistoryResponse> => (await editHistoryApi(() => db).request(`/${query}`)).json() as Promise<EditHistoryResponse>;
const cold = () => {
  throw new Error('cold');
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'edit-audit-'));
  savedPath = process.env.OVERLAY_PATH;
  process.env.OVERLAY_PATH = join(dir, 'overlay.json');
  db = openWarehouse(wh());
  setEditRecorder(() => openWarehouseNoMigrate(wh()));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  setEditRecorder(null);
  if (savedPath === undefined) delete process.env.OVERLAY_PATH;
  else process.env.OVERLAY_PATH = savedPath;
  db.close();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('edit history', () => {
  it('records add, change and clear with the value before and after', async () => {
    await rent('p1', 5);
    await rent('p1', 6.5);
    await mutateOverlay((o) => ({ ...o, marketRents: {} }));
    const h = await history();
    expect(h).toMatchObject({ total: 3, waiting: 0 });
    expect(h.edits.map((e) => [e.action, e.kind, e.entityId, e.changes])).toEqual([
      ['clear', 'marketRents', 'p1', [{ field: '', before: 6.5, after: null }]],
      ['change', 'marketRents', 'p1', [{ field: '', before: 5, after: 6.5 }]],
      ['add', 'marketRents', 'p1', [{ field: '', before: null, after: 5 }]],
    ]);
    expect(readdirSync(pending())).toEqual([]);
  });

  it('records nothing for a save that changes no value, and covers lease-run assumptions', async () => {
    await setLeaseRunAssumptions('p1', { managementFeePct: 0.03 });
    await setLeaseRunAssumptions('p1', { managementFeePct: 0.03 });
    const h = await history();
    expect(h.edits.map((e) => [e.kind, e.changes])).toEqual([['leaseRunAssumptions', [{ field: 'managementFeePct', before: null, after: 0.03 }]]]);
  });

  it('does not record an edit whose save failed', async () => {
    await rent('p1', 5);
    await expect(mutateOverlay(() => { throw new Error('no'); })).rejects.toThrow('no');
    expect((await history()).total).toBe(1);
  });

  it('names the verified identity, never a header, and keeps concurrent requests apart', async () => {
    const app = new Hono();
    app.use('*', async (c, next) => {
      const who = c.req.query('verified');
      if (who) c.set('accessEmail' as never, who as never);
      await next();
    });
    app.use('*', editActor);
    app.post('/:k', async (c) => {
      await rent(c.req.param('k'), 4);
      return c.json({});
    });
    const forged = ['Cf-Access-Authenticated-User-Email', 'Tailscale-User-Login', 'X-User', 'X-Forwarded-User', 'X-Forwarded-Email', 'Remote-User', 'From', 'Authorization'];
    await Promise.all([
      app.request('/a?verified=One@Example.test', { method: 'POST' }),
      app.request('/b?verified=two@example.test', { method: 'POST' }),
      app.request('/c', { method: 'POST', headers: Object.fromEntries(forged.map((h) => [h, 'forged@example.test'])) }),
    ]);
    const who = Object.fromEntries((await history()).edits.map((e) => [e.entityId, e.actor]));
    expect(who).toEqual({ a: 'one@example.test', b: 'two@example.test', c: 'not signed in' });
  });

  it('a locked warehouse neither fails nor long delays the edit; the entry is written later, once', async () => {
    const locker = new Database(wh());
    locker.exec('BEGIN IMMEDIATE');
    const t = Date.now();
    await rent('p1', 5);
    expect(Date.now() - t).toBeLessThan(3000);
    expect(JSON.parse(readFileSync(process.env.OVERLAY_PATH!, 'utf8')).marketRents).toEqual({ p1: 5 });
    expect(await history()).toMatchObject({ total: 0, waiting: 1 });
    locker.exec('ROLLBACK');
    locker.close();
    const file = join(pending(), readdirSync(pending())[0]!);
    const kept = readFileSync(file, 'utf8');
    expect(await history()).toMatchObject({ total: 1, waiting: 0 });
    expect(readdirSync(pending())).toEqual([]);
    writeFileSync(file, kept); // a crash after the commit, before the file was removed
    expect(await history()).toMatchObject({ total: 1, waiting: 0 });
    expect(db.pragma('busy_timeout', { simple: true })).toBeGreaterThan(1000);
  });

  it('closes the handle it opened for the edit', async () => {
    const opened: WarehouseDb[] = [];
    setEditRecorder(() => {
      const handle = openWarehouseNoMigrate(wh());
      opened.push(handle);
      return handle;
    });
    await rent('p1', 5);
    expect(opened.map((h) => h.open)).toEqual([false]);
  });

  it('editActor reads no request header at all', () => {
    const source = readFileSync(join(process.cwd(), 'server', 'edit-audit.ts'), 'utf8');
    expect(source).not.toMatch(/\.header\(|\.headers\b|\.req\b|\.raw\b/);
  });

  it('has the entry on disk before it touches the warehouse, so a stop during the lock wait loses nothing', async () => {
    let onDisk: string[] = [];
    setEditRecorder(() => {
      onDisk = readdirSync(pending());
      return cold();
    });
    await rent('p1', 5);
    expect(onDisk).toHaveLength(1);
    expect(await history()).toMatchObject({ total: 1, waiting: 0 });
  });

  it('a pending migration under a held write lock does not hold up an edit', async () => {
    db.prepare(`UPDATE _migrations SET filename = 'zz' WHERE filename = (SELECT MAX(filename) FROM _migrations)`).run();
    const locker = new Database(wh());
    locker.exec('BEGIN IMMEDIATE');
    const t = Date.now();
    await rent('p1', 5);
    expect(Date.now() - t).toBeLessThan(3000);
    locker.exec('ROLLBACK');
    locker.close();
    expect(readdirSync(pending())).toHaveLength(1);
  });

  it('keeps and counts a file cut short by a crash without losing the next entry', async () => {
    mkdirSync(pending());
    writeFileSync(join(pending(), '1-1-000001.json'), '[{"at":"2026-01-01T00');
    await rent('p1', 5);
    expect(await history()).toMatchObject({ total: 1, waiting: 1 });
    expect(readdirSync(pending())).toEqual(['1-1-000001.json']);
  });

  it('holds entries in memory when the waiting file cannot be written either', async () => {
    writeFileSync(pending(), '');
    setEditRecorder(cold);
    await rent('p1', 5);
    renameSync(pending(), join(dir, 'moved-aside'));
    expect(await history()).toMatchObject({ total: 1, waiting: 0 });
  });

  it('lists by time, so an entry written late still appears in its place', async () => {
    await rent('p1', 5);
    const late = { at: '2020-01-01T00:00:00.000Z', actor: 'x', action: 'add', entity: 'marketRents', entityId: 'old', after: 1 };
    writeFileSync(join(pending(), '1-1-000001.json'), JSON.stringify([late]));
    expect((await history()).edits.map((e) => e.entityId)).toEqual(['p1', 'old']);
  });

  it('filters by kind, reports the full total past the limit and refuses an unknown kind', async () => {
    await rent('p1', 5);
    await rent('p2', 5);
    await mutateOverlay((o) => ({ ...o, tenantNotes: { t: 'call back' } }));
    expect((await history('?kind=tenantNotes')).edits.map((e) => e.kind)).toEqual(['tenantNotes']);
    const h = await history('?kind=marketRents&limit=1');
    expect([h.edits.length, h.total]).toEqual([1, 2]);
    expect((await editHistoryApi(() => db).request('/?kind=nope')).status).toBe(400);
  });
});

describe('changedFields', () => {
  it('lists only changed fields, with the items of a changed list, also under a key with a dot', () => {
    expect(changedFields({ a: 1, n: { x: 1, y: 2 }, 'l.m': [{ p: 1, q: null }] }, { a: 1, n: { x: 3, y: 2 }, 'l.m': [{ p: 2, q: 'z' }] })).toEqual([
      { field: 'n.x', before: 1, after: 3 },
      { field: 'l.m', before: '1 item', after: '1 item', items: { before: ['p: 1'], after: ['p: 2, q: z'] } },
    ]);
  });
});

describe('changedFields: list items', () => {
  it('shows a change inside a nested or blank value of an item', () => {
    const items = (b: unknown, a: unknown) => changedFields({ l: [b] }, { l: [a] })[0]?.items;
    expect(items({ a: 1, r: [1] }, { a: 1, r: [2] })).toEqual({ before: ['a: 1, r: [1]'], after: ['a: 1, r: [2]'] });
    expect(items({ a: 1, b: null }, { a: 1, b: [] })).toEqual({ before: ['a: 1'], after: ['a: 1, b: []'] });
  });
});

describe('wiring', () => {
  const read = (...p: string[]) => readFileSync(join(process.cwd(), ...p), 'utf8');
  // Matched as whole lines of code, so a commented-out call does not count.
  const lines = read('server', 'index.ts').split(/\r?\n/);
  const at = (code: string) => {
    const i = lines.indexOf(code);
    expect(i, code).toBeGreaterThan(-1);
    return i;
  };
  it('mounts editActor after the access gate and before every API route, and turns recording on', () => {
    const actor = at("app.use('/api/*', editActor);");
    expect(actor).toBeGreaterThan(at("app.use('/api/*', accessGate);"));
    expect(actor).toBeLessThan(lines.findIndex((l) => /^\s*app\.(route|get|post)\('\/api/.test(l)));
    at('setEditRecorder(() => openWarehouseNoMigrate(warehouseDbPath()));');
  });
  it('is not baked into the deployed mirror', () => {
    expect(read('scripts', 'bake-warehouse.ts')).not.toMatch(/edit-history|audit_log|edit-audit/);
  });
});
