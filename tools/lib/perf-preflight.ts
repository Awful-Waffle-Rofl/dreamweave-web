/**
 * perf-preflight - decide whether an overnight perf run may use THIS PC, and hold the live stack while it does
 * (plan docs/superpowers/specs/2026-12-03-perf-lab-plan.md sections 4 PR5, 5, 6 and owner rulings in PR #174 section 7).
 *
 * `preflight` SKIPS (ok false, reasons) when:
 *   - the owner gave Windows input in the last `idleMinSecs` (default 1200 s): Windows idle time (GetLastInputInfo) is the PRIMARY guard,
 *     because the owner usually plays the web client against STAGE in Windows Chrome, which the local bridge cannot see;
 *   - a bridge session other than ours is open (the `health` WebSocket: lsof in WSL cannot see a Windows-side socket, and a /dev/tcp
 *     probe can hang under WSL mirrored networking);
 *   - acclient.exe is running;
 *   - a port the live stack needs (Vite 3215, Edge debugging 9345) is already listening, seen from BOTH sides: `ss -ltn` (WSL) unioned with
 *     Get-NetTCPConnection -State Listen through powershell.exe (Windows; ss cannot see Windows-side sockets).
 * Windows CPU load is a FACT for the session record, never a skip. A check that cannot run (a command failed or hung) is an `errors`
 * entry, and an error also makes ok false: an unknown is not a green light.
 *
 * `withLiveLock` takes `flock /tmp/dw-live-stack.lock` AND the vitest machine lock (tests/_harness/suite-guard.ts: a mkdir lock with an
 * owner.json, reclaimed when the owner pid is gone) for the whole callback, and sets AC_ACCOUNT_WAIT=600 for child processes.
 *
 * A localized Windows (non-English tasklist/PowerShell output) fails the output-format checks and reports an error, never green.
 *
 * Exit-code convention across the perf-lab tools: 10 = preflight skip (EXIT_PREFLIGHT_SKIP; perf-preflight, perf-world-reset and every later live tool).
 *
 * Every external command goes through an injectable runner so the selftest never touches the machine.
 */
import { spawn, execFile } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';

export interface RunResult { code: number; stdout: string }
/** Run a command; reject on spawn failure or timeout. */
export type Runner = (cmd: string, args: string[], timeoutMs: number) => Promise<RunResult>;
/** Number of sessions the bridge reports, or 'down' when nothing listens on the bridge port. Reject on a hang or a bad reply. */
export type HealthProbe = (timeoutMs: number) => Promise<number | 'down'>;

export const EXIT_PREFLIGHT_SKIP = 10;
/** A preflight check could not run (an unknown is not a green light). */
export const EXIT_PREFLIGHT_ERROR = 2;
export const IDLE_MIN_SECS = 1200;
export const DEFAULT_PORTS = [3215, 9345];
export const LIVE_STACK_LOCK = '/tmp/dw-live-stack.lock';
export const VITEST_LOCK_DIR = '/tmp/acjs-vitest.lock';
export const ACCOUNT_WAIT_SECS = 600;

/** The powershell.exe snippet: seconds since the last Windows keyboard/mouse input (a decimal, e.g. "135.625"). */
export const IDLE_PS = `$s=@"
using System; using System.Runtime.InteropServices;
public static class PfIdle { [StructLayout(LayoutKind.Sequential)] struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
[DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO p);
public static double Secs() { LASTINPUTINFO i = new LASTINPUTINFO(); i.cbSize=(uint)Marshal.SizeOf(i); if (!GetLastInputInfo(ref i)) return -1; return ((uint)Environment.TickCount - i.dwTime)/1000.0; } }
"@; Add-Type -TypeDefinition $s; [PfIdle]::Secs()`;
/** Windows listening TCP ports, one per line. Stop on any error so a failed cmdlet is a nonzero exit. */
export const WIN_PORTS_PS = "$ErrorActionPreference='Stop'; Get-NetTCPConnection -State Listen | Select-Object -ExpandProperty LocalPort | Sort-Object -Unique";
/**
 * Three lines: the ACTIVE console session id (kernel32 WTSGetActiveConsoleSessionId), a CSV of the distinct sessions explorer.exe runs in, and
 * this PowerShell's own session id. GetLastInputInfo only sees input of its own session, so it is trusted only when all three agree.
 */
export const SESSION_PS = `$ErrorActionPreference='Stop'; $s=@"
using System; using System.Runtime.InteropServices;
public static class PfCon { [DllImport("kernel32.dll")] public static extern uint WTSGetActiveConsoleSessionId(); }
"@; Add-Type -TypeDefinition $s; [PfCon]::WTSGetActiveConsoleSessionId(); (Get-Process explorer | Select-Object -ExpandProperty SessionId | Sort-Object -Unique) -join ','; (Get-Process -Id $PID).SessionId`;
export const CPU_PS = '(Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average';

export interface PreflightOpts {
  run?: Runner;
  health?: HealthProbe;
  /** Bridge sessions that are ours (the health probe itself is always subtracted). Default 0. */
  ownSessions?: number;
  idleMinSecs?: number;
  ports?: number[];
  /** Hard timeout per external command / probe, ms. */
  timeoutMs?: number;
}

export interface PreflightFacts {
  bridgeSessions: number | 'down' | null;
  otherSessions: number | null;
  idleSecs: number | null;
  acclientProcesses: number | null;
  busyPorts: number[] | null;
  /** This PowerShell's session id and the active console session id; idle time is only trusted when they match (and explorer.exe is in that one session). */
  psSession: number | null;
  interactiveSession: number | null;
  windowsCpuPct: number | null;
}
export interface PreflightResult { ok: boolean; reasons: string[]; errors: string[]; facts: PreflightFacts }

export const defaultRun: Runner = (cmd, args, timeoutMs) => new Promise((resolve, reject) => {
  execFile(cmd, args, { timeout: timeoutMs, encoding: 'utf8', maxBuffer: 4 << 20 }, (err, stdout) => {
    if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') return reject(err);
    if (err && (err as { killed?: boolean }).killed) return reject(new Error(`${cmd} timed out after ${timeoutMs} ms`));
    resolve({ code: err ? Number((err as { code?: unknown }).code) || 1 : 0, stdout });
  });
});

export const BRIDGE_URL = 'ws://127.0.0.1:9090';
/** Health probe against `url`: the reply's numeric `sessions`; 'down' on ECONNREFUSED; rejects on a hang, a close without a reply, or an unusable reply. */
export function makeHealthProbe(url = BRIDGE_URL): HealthProbe {
  return async (timeoutMs) => {
    const { WebSocket } = await import('ws');
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      let done = false;
      const finish = (f: () => void): void => { if (!done) { done = true; clearTimeout(t); f(); } };
      const t = setTimeout(() => finish(() => { ws.terminate(); reject(new Error(`bridge health timed out after ${timeoutMs} ms`)); }), timeoutMs);
      ws.on('open', () => ws.send('health'));
      ws.on('message', (d) => finish(() => {
        ws.close();
        try {
          const n = (JSON.parse(d.toString()) as { sessions?: unknown }).sessions;
          if (typeof n !== 'number') throw new Error('no numeric "sessions"');
          resolve(n);
        } catch (e) { reject(new Error(`bridge health reply unusable: ${(e as Error).message}`)); }
      }));
      ws.on('close', () => finish(() => reject(new Error('bridge closed without a health reply'))));
      ws.on('error', (e) => finish(() => { if ((e as NodeJS.ErrnoException).code === 'ECONNREFUSED') resolve('down'); else reject(e); }));
    });
  };
}
export const defaultHealth: HealthProbe = makeHealthProbe();

/** Bound any promise: a probe that hangs becomes an error, never a hang (the injected one too). */
function bounded<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

/** `ss -ltn` output -> the set of listening local ports. */
export function parseListeningPorts(ss: string): number[] {
  if (!/^State\s+Recv-Q/.test(ss.trimStart())) throw new Error(`ss: no State header in ${JSON.stringify(ss.trim().slice(0, 80))}`);
  const out: number[] = [];
  for (const line of ss.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols[0] !== 'LISTEN' || cols.length < 5) continue;
    const m = /:(\d+)$/.exec(cols[3]!);
    if (m) out.push(Number(m[1]));
  }
  return out;
}
/** `tasklist.exe /FI "IMAGENAME eq acclient.exe"` output -> how many acclient.exe rows. "INFO: No tasks ..." -> 0. */
export function parseAcclientCount(tasklist: string): number {
  const t = tasklist.trim();
  if (!/^INFO: No tasks/.test(t) && !/^Image Name\s+PID/.test(t)) throw new Error(`tasklist: unrecognised output ${JSON.stringify(t.slice(0, 80))}`);
  return tasklist.split(/\r?\n/).filter((l) => /^acclient\.exe\s+\d+/i.test(l)).length;
}
/** Throw unless the command exited 0: a failed command's empty or ERROR output must never read as "nothing found". */
function exited0(r: RunResult, what: string): string {
  if (r.code !== 0) throw new Error(`${what} exited ${r.code}: ${JSON.stringify(r.stdout.trim().slice(0, 80))}`);
  return r.stdout;
}
/** Windows `netstat`-style port list: one integer per line. */
export function parsePortLines(out: string): number[] {
  return out.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^\d+$/.test(l)).map(Number);
}
export function parseDecimal(out: string): number | null {
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*$/.exec(out.trim().split(/\r?\n/).pop() ?? '');
  return m ? Number(m[1]) : null;
}

export async function preflight(opts: PreflightOpts = {}): Promise<PreflightResult> {
  const run = opts.run ?? defaultRun;
  const health = opts.health ?? defaultHealth;
  const to = opts.timeoutMs ?? 15_000;
  const idleMin = opts.idleMinSecs ?? IDLE_MIN_SECS;
  const ports = opts.ports ?? DEFAULT_PORTS;
  const reasons: string[] = [];
  const errors: string[] = [];
  const listening = new Set<number>();
  const facts: PreflightFacts = { bridgeSessions: null, otherSessions: null, idleSecs: null, acclientProcesses: null, busyPorts: null, psSession: null, interactiveSession: null, windowsCpuPct: null };

  // Each check is independent: one failing must not hide the others' skip reasons.
  const checks: Array<() => Promise<void>> = [
    async () => {
      const s = await bounded(health(to), to + 500, 'bridge health');
      facts.bridgeSessions = s;
      if (s === 'down') { facts.otherSessions = 0; return; }
      // The probe's own socket is one session (tools/recreate-ace-server.sh does the same subtraction).
      facts.otherSessions = Math.max(0, s - 1 - (opts.ownSessions ?? 0));
      if (facts.otherSessions > 0) reasons.push(`${facts.otherSessions} other bridge session(s) open`);
    },
    async () => {
      const r = await bounded(run('powershell.exe', ['-NoProfile', '-Command', IDLE_PS], to), to + 500, 'Windows idle time');
      const secs = parseDecimal(exited0(r, 'Windows idle time'));
      if (secs === null) throw new Error(`Windows idle time: unparseable output ${JSON.stringify(r.stdout.slice(0, 80))}`);
      if (secs < 0) throw new Error(`Windows idle time: GetLastInputInfo failed (returned ${secs})`);
      facts.idleSecs = secs;
      if (secs < idleMin) reasons.push(`Windows input ${Math.round(secs)} s ago (need ${idleMin} s idle)`);
    },
    async () => {
      const r = await bounded(run('tasklist.exe', ['/FI', 'IMAGENAME eq acclient.exe'], to), to + 500, 'tasklist');
      const n = parseAcclientCount(exited0(r, 'tasklist.exe'));
      facts.acclientProcesses = n;
      if (n > 0) reasons.push(`acclient.exe is running (${n} process${n === 1 ? '' : 'es'})`);
    },
    async () => {
      const r = await bounded(run('ss', ['-ltn'], to), to + 500, 'ss -ltn');
      for (const p of parseListeningPorts(exited0(r, 'ss -ltn'))) listening.add(p);
    },
    async () => {
      const r = await bounded(run('powershell.exe', ['-NoProfile', '-Command', WIN_PORTS_PS], to), to + 500, 'Windows listeners');
      const ps = parsePortLines(exited0(r, 'Get-NetTCPConnection'));
      if (ps.length === 0) throw new Error('Get-NetTCPConnection: no listening ports reported (a Windows host always has some)');
      for (const p of ps) listening.add(p);
    },
    async () => {
      // The idle reading is only meaningful when this PowerShell runs in the interactive session.
      const r = await bounded(run('powershell.exe', ['-NoProfile', '-Command', SESSION_PS], to), to + 500, 'PowerShell session id');
      const lines = exited0(r, 'session id query').split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '');
      const [active, csv, own] = lines;
      if (lines.length !== 3 || !/^\d+$/.test(active!) || !/^\d+(,\d+)*$/.test(csv!) || !/^\d+$/.test(own!)) throw new Error(`session id query: unparseable output ${JSON.stringify(r.stdout.slice(0, 80))}`);
      facts.interactiveSession = Number(active); facts.psSession = Number(own);
      const explorers = csv!.split(',').map(Number);
      if (explorers.length > 1) throw new Error(`explorer.exe runs in ${explorers.length} sessions (${csv}): input in other sessions is not visible to GetLastInputInfo`);
      if (facts.psSession !== facts.interactiveSession) throw new Error(`PowerShell session ${own} is not the active console session ${active}: GetLastInputInfo would not see the owner's input`);
      if (explorers[0] !== facts.interactiveSession) throw new Error(`explorer.exe session ${csv} is not the active console session ${active}`);
    },
    async () => {
      // A fact for the session record only: failure to read it is not an error.
      try {
        const r = await bounded(run('powershell.exe', ['-NoProfile', '-Command', CPU_PS], to), to + 500, 'Windows CPU');
        facts.windowsCpuPct = parseDecimal(r.stdout);
      } catch { facts.windowsCpuPct = null; }
    },
  ];
  const names = ['bridge health', 'Windows idle time', 'acclient.exe check', 'ss port check', 'Windows port check', 'session check', 'Windows CPU'];
  const settled = await Promise.allSettled(checks.map((c) => c()));
  settled.forEach((r, i) => { if (r.status === 'rejected') errors.push(`${names[i]}: ${(r.reason as Error).message}`); });
  facts.busyPorts = ports.filter((p) => listening.has(p));
  if (facts.busyPorts.length) reasons.push(`port(s) already listening: ${facts.busyPorts.join(', ')}`);
  return { ok: reasons.length === 0 && errors.length === 0, reasons, errors, facts };
}

// -- The live-stack lock ---------------------------------------------------------------------------------------------

export interface LockOpts {
  flockFile?: string;
  vitestLockDir?: string;
  /** Seconds to wait for each lock. Default 600. */
  waitSecs?: number;
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** Same protocol as tests/_harness/suite-guard.ts: mkdir the lock dir, write owner.json; reclaim a dead owner or an ownerless dir older than 30 s. */
function takeVitestLock(dir: string): boolean {
  const owner = `${dir}/owner.json`;
  try { mkdirSync(dir); } catch {
    let o: { pid: number } | null = null;
    try { o = JSON.parse(readFileSync(owner, 'utf8')); } catch { /* none */ }
    let age = 0;
    try { age = Date.now() - statSync(dir).mtimeMs; } catch { /* gone */ }
    if ((o && !pidAlive(o.pid)) || (!o && age > 30_000)) { rmSync(dir, { recursive: true, force: true }); return takeVitestLock(dir); }
    return false;
  }
  writeFileSync(owner, JSON.stringify({ pid: process.pid, cwd: process.cwd(), started: new Date().toISOString(), holder: 'perf-preflight withLiveLock' }));
  return true;
}
function releaseVitestLock(dir: string): void {
  try { if (JSON.parse(readFileSync(`${dir}/owner.json`, 'utf8')).pid === process.pid) rmSync(dir, { recursive: true, force: true }); } catch { /* not ours */ }
}

/** Hold `flock <file>` via a child that prints LOCKED then blocks on stdin; closing stdin (or our death) releases it. */
function takeFlock(file: string, waitSecs: number): Promise<{ release(): Promise<void> }> {
  return new Promise((resolve, reject) => {
    const child = spawn('flock', ['-w', String(waitSecs), file, 'sh', '-c', 'echo LOCKED; cat'], { stdio: ['pipe', 'pipe', 'inherit'] });
    let got = false;
    const exited = new Promise<void>((r) => child.once('exit', () => r()));
    child.stdout!.on('data', (d: Buffer) => {
      if (!got && d.toString().includes('LOCKED')) {
        got = true;
        resolve({ release: async () => { child.stdin!.end(); await exited; } });
      }
    });
    child.once('error', (e) => reject(e));
    child.once('exit', (code) => { if (!got) reject(new Error(`could not take ${file} within ${waitSecs} s (flock exit ${code})`)); });
  });
}

/** Run `fn` holding the live-stack flock and the vitest lock; AC_ACCOUNT_WAIT=600 is set for its children. Everything is released on exit. */
export async function withLiveLock<T>(fn: () => Promise<T>, opts: LockOpts = {}): Promise<T> {
  const waitSecs = opts.waitSecs ?? ACCOUNT_WAIT_SECS;
  const vdir = opts.vitestLockDir ?? VITEST_LOCK_DIR;
  const flock = await takeFlock(opts.flockFile ?? LIVE_STACK_LOCK, waitSecs);
  const onExit = (): void => releaseVitestLock(vdir);
  const prev = process.env.AC_ACCOUNT_WAIT;
  try {
    const deadline = Date.now() + waitSecs * 1000;
    while (!takeVitestLock(vdir)) {
      if (Date.now() > deadline) throw new Error(`could not take the vitest lock ${vdir} within ${waitSecs} s`);
      await new Promise((r) => setTimeout(r, 1000));
    }
    process.once('exit', onExit);
    process.env.AC_ACCOUNT_WAIT = String(ACCOUNT_WAIT_SECS);
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.AC_ACCOUNT_WAIT; else process.env.AC_ACCOUNT_WAIT = prev;
    process.removeListener('exit', onExit);
    releaseVitestLock(vdir);
    await flock.release();
  }
}

/**
 * THE pattern for a live perf tool: take the live-stack lock FIRST, then preflight, then `fn`. Preflight must run inside the lock, because a
 * lock wait of up to 600 s makes an earlier reading stale. Returns the process exit code: EXIT_PREFLIGHT_SKIP (10) with the reasons on
 * stderr, 2 when a check could not run, else whatever `fn` returns. perf-world-reset uses it, and so does every later live tool.
 * `fn` receives the clean preflight result, so a tool can record the facts it was cleared on.
 */
export async function runLive(fn: (pf: PreflightResult) => Promise<number>, opts: PreflightOpts & LockOpts = {}): Promise<number> {
  return withLiveLock(async () => {
    const pf = await preflight(opts);
    if (pf.reasons.length) { console.error(`preflight: SKIP\n  ${pf.reasons.join('\n  ')}`); return EXIT_PREFLIGHT_SKIP; }
    if (pf.errors.length) { console.error(`preflight could not run:\n  ${pf.errors.join('\n  ')}`); return EXIT_PREFLIGHT_ERROR; }
    return fn(pf);
  }, opts);
}
