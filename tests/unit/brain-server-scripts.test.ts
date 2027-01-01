import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 2026-12-31: the live app runs from the ORA-LiveCC-server/web scheduled tasks, but stop-brain-server.ps1 only
// knew the run/brain-server.pid launcher, so it reported "nothing to stop" with the app still serving.
// Every Windows command the scripts use is replaced by a function here: nothing real is touched.
const onWindows = process.platform === 'win32';

type Opts = { mainCheckout?: boolean; liveTasks?: boolean; stillAnswers?: boolean; timesOut?: boolean; pidFile?: boolean };

const PROCESSES = [
  [101, 'powershell.exe', 'powershell.exe -File C:\\x\\run-live.ps1 -Role server'],
  [102, 'node.exe', 'node.exe node_modules\\tsx\\dist\\cli.mjs server\\index.ts'],
  [201, 'powershell.exe', 'powershell.exe -File C:\\x\\run-live.ps1 -Role web'],
  [202, 'node.exe', 'node.exe node_modules/vite/bin/vite.js preview --config vite.live.config.ts --host 127.0.0.1 --port 5273 --strictPort'],
  [301, 'node.exe', 'node.exe node_modules/vite/bin/vite.js'],
] as const;

function run(script: 'start' | 'stop', o: Opts = {}) {
  const { mainCheckout = true, liveTasks = true, stillAnswers = false, timesOut = false, pidFile = false } = o;
  const dir = mkdtempSync(join(tmpdir(), 'brain-scripts-'));
  try {
    mkdirSync(join(dir, 'scripts'));
    const file = `${script}-brain-server.ps1`;
    copyFileSync(join(process.cwd(), 'scripts', file), join(dir, 'scripts', file));
    // A main checkout has a .git folder; a linked worktree has a .git file.
    if (mainCheckout) mkdirSync(join(dir, '.git'));
    else writeFileSync(join(dir, '.git'), 'gitdir: elsewhere');
    if (pidFile) {
      mkdirSync(join(dir, 'run'));
      writeFileSync(join(dir, 'run', 'brain-server.pid'), '999');
    }
    const procs = PROCESSES.map(
      ([id, name, cmd]) => `[pscustomobject]@{ProcessId=${id};Name='${name}';CommandLine='${cmd}'}`,
    ).join(',');
    const mocks = [
      liveTasks
        ? `function Get-ScheduledTask { param($TaskName) [pscustomobject]@{TaskName=$TaskName} }`
        : `function Get-ScheduledTask { param($TaskName) }`,
      `function Stop-ScheduledTask { param($TaskName) Write-Host "STOPTASK $TaskName" }`,
      `function Start-ScheduledTask { param($TaskName) Write-Host "STARTTASK $TaskName" }`,
      `function Get-CimInstance { ${procs} }`,
      `function Get-Process { param($Id) [pscustomobject]@{Id=$Id} }`,
      `function taskkill { Write-Host "KILL $($args[1])" }`,
      `function Start-Sleep { }`,
      stillAnswers
        ? `function Invoke-WebRequest { [pscustomobject]@{StatusCode=200} }`
        : timesOut
          ? `function Invoke-WebRequest { throw 'The operation has timed out.' }`
          : `function Invoke-WebRequest { throw 'refused' }`,
      `function Start-Process { Write-Host 'STARTDEV'; [pscustomobject]@{Id=4242} }`,
    ].join('; ');
    const r = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `${mocks}; & '${join(dir, 'scripts', file)}'`],
      { encoding: 'utf8', timeout: 60_000 },
    );
    const out = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
    const lines = (prefix: string) =>
      out.split(/\r?\n/).filter((l) => l.startsWith(`${prefix} `)).map((l) => l.slice(prefix.length + 1)).sort();
    return { status: r.status, out, lines, pidLeft: existsSync(join(dir, 'run', 'brain-server.pid')) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.runIf(onWindows)('brain server stop/start scripts', () => {
  it('stop ends both live tasks and their processes, and leaves a dev server alone', () => {
    const r = run('stop');
    expect(r.status, r.out).toBe(0);
    expect(r.lines('STOPTASK')).toEqual(['ORA-LiveCC-server', 'ORA-LiveCC-web']);
    expect(r.lines('KILL')).toEqual(['101', '102', '201', '202']);
  }, 120_000);

  it('stop also ends a launcher recorded in the pid file', () => {
    const r = run('stop', { pidFile: true });
    expect(r.status, r.out).toBe(0);
    expect(r.lines('KILL')).toContain('999');
    expect(r.pidLeft).toBe(false);
  }, 120_000);

  it('stop fails if the app still answers afterwards', () => {
    const r = run('stop', { stillAnswers: true });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('still answers');
  }, 120_000);

  it('stop treats a reply that times out as still running', () => {
    const r = run('stop', { timesOut: true });
    expect(r.status, r.out).toBe(1);
  }, 120_000);

  it('stop run from a linked worktree never touches the live app', () => {
    const r = run('stop', { mainCheckout: false });
    expect(r.status, r.out).toBe(0);
    expect(r.lines('STOPTASK')).toEqual([]);
    expect(r.lines('KILL')).toEqual([]);
  }, 120_000);

  it('start uses the live tasks instead of a second dev server', () => {
    const r = run('start');
    expect(r.status, r.out).toBe(0);
    expect(r.lines('STARTTASK')).toEqual(['ORA-LiveCC-server', 'ORA-LiveCC-web']);
    expect(r.out).not.toContain('STARTDEV');
  }, 120_000);

  it.each([
    ['no live tasks are registered', { liveTasks: false }],
    ['run from a linked worktree', { mainCheckout: false }],
  ])('start launches the dev server when %s', (_why, opts) => {
    const r = run('start', opts);
    expect(r.status, r.out).toBe(0);
    expect(r.lines('STARTTASK')).toEqual([]);
    expect(r.out).toContain('STARTDEV');
    expect(r.pidLeft).toBe(true);
  }, 120_000);
});
