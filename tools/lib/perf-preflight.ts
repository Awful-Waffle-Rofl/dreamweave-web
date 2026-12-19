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
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { grantHoldsLiveLocks, readSchedulerGrant, type GrantDeps } from './scheduler-grant.ts';
import { LAB_ROOT_DIRNAME } from '../perf-firefox.ts';
import { ALT_PROBE_ARGS, gpuBusyMaxPctFrom, gpuBusyReason, parseAltProbe, parseGpuUtil, parseNetstatListeners, perfHostFrom, perfHostProblem, type PerfHost } from './perf-host.ts';

export interface RunResult { code: number; stdout: string }
/** Run a command; reject on spawn failure or timeout. */
export type Runner = (cmd: string, args: string[], timeoutMs: number) => Promise<RunResult>;
/** Number of sessions the bridge reports, or 'down' when nothing listens on the bridge port. Reject on a hang or a bad reply. */
export type HealthProbe = (timeoutMs: number) => Promise<number | 'down'>;

export const EXIT_PREFLIGHT_SKIP = 10;
/** A preflight check could not run (an unknown is not a green light). */
export const EXIT_PREFLIGHT_ERROR = 2;
export const IDLE_MIN_SECS = 1200;
/** The env var that lowers (or raises) the idle minimum for one run: `PERF_IDLE_MIN_SECS=0` runs a perf-ab A/B with the owner present (docs/perf-lab.md). */
export const IDLE_MIN_ENV = 'PERF_IDLE_MIN_SECS';
/**
 * `PERF_IGNORE_ACCLIENT=1` skips the acclient.exe check for one run, the way `PERF_IDLE_MIN_SECS=0` skips the idle check. The sim queue sets both for an exclusive
 * job the machine's owner released with the `available` override (the manager has already judged the owner). Only the exact value `1` counts; the preflight logs
 * that the check was skipped.
 */
export const IGNORE_ACCLIENT_ENV = 'PERF_IGNORE_ACCLIENT';
/**
 * Why a launch-time override in `env` is unusable, or null: the idle minimum (the message idleMinSecsFrom throws) first, then PERF_HOST (perf-host.ts) and, in alt mode,
 * the GPU busy threshold. A CLI calls this once at start so a bad value stops the run before any lock or login. (The name predates PERF_HOST; every live tool already calls it, so
 * the new variables are checked at the same one place.)
 */
export function idleOverrideProblem(env: NodeJS.ProcessEnv = process.env): string | null {
  try { idleMinSecsFrom(env); } catch (e) { return (e as Error).message; }
  const host = perfHostProblem(env);
  if (host) return host;
  if (perfHostFrom(env) === 'alt') { try { gpuBusyMaxPctFrom(env); } catch (e) { return (e as Error).message; } }
  return null;
}
/**
 * The idle minimum in force: `PERF_IDLE_MIN_SECS` when set, else IDLE_MIN_SECS. It must be a plain non-negative finite number of seconds; anything else
 * (empty, text, negative, NaN, Infinity) throws, because a mistyped override that silently became 0 (`Number('')` is 0) would switch the owner guard off.
 */
export function idleMinSecsFrom(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[IDLE_MIN_ENV];
  if (raw === undefined) return IDLE_MIN_SECS;
  const n = raw.trim() === '' ? NaN : Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${IDLE_MIN_ENV}=${JSON.stringify(raw)} is not a valid idle minimum: give a non-negative number of seconds (0 turns the idle check off for the run), or unset it for the default ${IDLE_MIN_SECS}`);
  return n;
}
/**
 * The ports an EDGE live run needs free: Vite 3215 and the lab Edge's debugging port 9345. Every tool drops the ones its own run uses (perf-ablate `preflightPorts`: the game
 * server and the attached Edge). The lab Firefox's BiDi port 9346 is NOT here: an idle lab Firefox does not disturb an Edge run, so an Edge run must not skip because one is up;
 * a Firefox run adds it (perf-ablate `preflightPorts`) unless it is the run's own attach endpoint.
 */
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
/**
 * How many OTHER Firefox browsers are running (a FACT for the record of a Firefox-lane run, never a skip reason): firefox.exe processes whose parent is not itself a firefox.exe
 * (the content and utility children of any one browser are not counted) and whose command line does not name the lab's profile folder. The lab Firefox's own main process names
 * it (`--profile ...\\perf-lab-ff\\dw-perf-ff`), so it is not counted; the owner's own Firefox, whatever its profile, is. Prints one integer.
 */
export const FIREFOX_COUNT_PS = `$p = @(Get-CimInstance Win32_Process -Filter "Name='firefox.exe'"); $ids = @($p | ForEach-Object { $_.ProcessId }); @($p | Where-Object { $ids -notcontains $_.ParentProcessId -and $_.CommandLine -notmatch '${LAB_ROOT_DIRNAME}' }).Count`;

export interface PreflightOpts {
  run?: Runner;
  health?: HealthProbe;
  /** Bridge sessions that are ours (the health probe itself is always subtracted). Default 0. */
  ownSessions?: number;
  idleMinSecs?: number;
  /** Skip the acclient.exe check. Default: true exactly when PERF_IGNORE_ACCLIENT=1 (IGNORE_ACCLIENT_ENV). */
  ignoreAcclient?: boolean;
  ports?: number[];
  /** Hard time limit per check (external command or probe), ms. Default DEFAULT_CHECK_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Per-check overrides of `timeoutMs`, by check name (CHECK_NAMES). */
  checkTimeoutMs?: Partial<Record<string, number>>;
  /** Cap on the whole preflight (the checks run in parallel, so this is the slowest allowed), ms. Default DEFAULT_OVERALL_TIMEOUT_MS. */
  overallMs?: number;
  /** Progress lines (start, one per check with its duration, lock waits). Default: stderr. */
  log?: (line: string) => void;
  /** Millisecond clock for the durations in the log (a test injects a fake one). Default Date.now. */
  now?: () => number;
  /** Which machine this is (perf-host.ts): default perfHostFrom(process.env), i.e. PERF_HOST. Never detected. */
  host?: PerfHost;
  /** Alt mode: GPU utilization (percent) above which the run is skipped. Default PERF_GPU_BUSY_MAX_PCT, else 15. */
  gpuBusyMaxPct?: number;
  /** Alt mode: how many nvidia-smi readings to take (default 3) and the pause between them in ms (default 1000; nvidia-smi's own figure is an average over its last sample period). */
  gpuSamples?: number;
  gpuSampleGapMs?: number;
  /** Alt mode: the time limit of ONE nvidia-smi.exe call, ms (default GPU_CALL_TIMEOUT_MS). A cold nvidia-smi through WSL interop in session 0 is slow, so it has its own limit, not the generic 20 s check limit shared by three serial calls. */
  gpuCallTimeoutMs?: number;
  /** Alt mode: the most readings the GPU check takes while waiting for `gpuSamples` quiet ones in a row (default GPU_MAX_READINGS). The lab's own page keeps the GPU busy until it is closed, so the check after a session must see the tail clear. */
  gpuMaxSamples?: number;
  /** Pause between GPU readings; default setTimeout (a test injects an instant one). */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Checks (by name) whose FAILURE TO RUN is logged as unavailable instead of being an error: a reading they find still skips the run. Set only by runLive under an
   * exclusive scheduler grant (see SCHEDULER_ADVISORY_CHECKS), never by a tool's own flags.
   */
  advisoryChecks?: readonly string[];
  /** Record how many other Firefox browsers are running as the fact `otherFirefoxProcesses` (a Firefox-lane run). One more check that, like the Windows CPU reading, can never skip or fail the run. */
  recordFirefoxProcesses?: boolean;
}

/**
 * The checks a scheduler-granted exclusive run takes as advisory. They read the MAIN PC's own Windows session (the console session id, tasklist.exe, Get-NetTCPConnection), and a
 * machine the scheduler runs the job on as a standard user in Windows session 0 over SSH denies all three (exit 1, empty output, "PowerShell session 0 is not the active console
 * session"). The scheduler has already held the machine exclusively and cleared its own quiet gate (owner idle, two quiet probes) before the grant, so a check that cannot run
 * there is not a reason to refuse the run; a check that runs and finds acclient.exe or a busy port still skips it. Everything else (bridge health, ss ports, the idle reading)
 * stays fail-closed.
 */
export const SCHEDULER_ADVISORY_CHECKS: readonly string[] = ['session check', 'acclient.exe check', 'Windows port check'];

/** A check that gets no time limit of its own is cut off after this long (powershell.exe cold start can take a few seconds). */
export const DEFAULT_CHECK_TIMEOUT_MS = 20_000;
/** The whole preflight is cut off after this long, whatever the checks are doing. */
export const DEFAULT_OVERALL_TIMEOUT_MS = 60_000;
/** Alt mode: the limit of one nvidia-smi.exe call (a cold start), ms. The whole GPU check is held under the overall cap (see gpuCheckLimitMs). */
export const GPU_CALL_TIMEOUT_MS = 15_000;
/** Alt mode: the most GPU readings one check takes (the lab's own just-closed page still draws for a second or two; a game or video does not stop). */
export const GPU_MAX_READINGS = 8;
/** Alt mode: how far under the overall cap the GPU check's own limit and loop deadline sit, ms, so a slow nvidia-smi ends as a refusal, never as the cap's error. */
export const GPU_CHECK_MARGIN_MS = 5_000;

/**
 * The time limit of the alt GPU check, ms: the sum of its worst-case calls and gaps, but never more than the overall cap less GPU_CHECK_MARGIN_MS. The loop also stops
 * starting calls that could not finish inside it, so a slow nvidia-smi still ends with a refusal reason (exit 10), not as the cap's error.
 */
export function gpuCheckLimitMs(o: { gpuSamples?: number; gpuMaxSamples?: number; gpuSampleGapMs?: number; gpuCallTimeoutMs?: number; overallMs?: number }): number {
  const n = Math.max(1, Math.floor(o.gpuSamples ?? 3));
  const max = Math.max(n, Math.floor(o.gpuMaxSamples ?? GPU_MAX_READINGS));
  const gap = o.gpuSampleGapMs ?? 1000;
  const call = o.gpuCallTimeoutMs ?? GPU_CALL_TIMEOUT_MS;
  return Math.min(max * (call + 500) + (max - 1) * gap + 1000, (o.overallMs ?? DEFAULT_OVERALL_TIMEOUT_MS) - GPU_CHECK_MARGIN_MS);
}
export const CHECK_NAMES = ['bridge health', 'Windows idle time', 'acclient.exe check', 'ss port check', 'Windows port check', 'session check', 'Windows CPU'] as const;
/** The alt PC's checks (PERF_HOST=alt): no acclient and no console-session check, the probe for idle (and the CPU fact), netstat for listeners, and the GPU-busy gate. */
/** The extra fact check of a Firefox-lane run (PreflightOpts.recordFirefoxProcesses). */
export const FIREFOX_CHECK_NAME = 'Firefox processes';
export const ALT_CHECK_NAMES = ['bridge health', 'alt probe idle time', 'ss port check', 'netstat port check', 'GPU busy'] as const;
const defaultLog = (line: string): void => { try { process.stderr.write(`${line}\n`); } catch { /* a closed log pipe must not fail a preflight */ } };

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
  /** Alt mode only (the keys are absent on the main PC, so its recorded facts are unchanged): the mode, the PEAK GPU utilization over the readings (percent), and the probe's free RAM (GB). */
  host?: PerfHost;
  gpuBusyPct?: number | null;
  freeRamGb?: number | null;
  /** Under a scheduler grant only (absent otherwise): the advisory checks that could not run on this host (SCHEDULER_ADVISORY_CHECKS). */
  advisoryUnavailable?: string[];
  /** Only when the run asked (`recordFirefoxProcesses`, a Firefox-lane run; the key is absent otherwise, so an Edge run's recorded facts are unchanged): how many other Firefox browsers were running (FIREFOX_COUNT_PS), null when the count could not be read. A fact, never a reason. */
  otherFirefoxProcesses?: number | null;
}
export interface PreflightResult { ok: boolean; reasons: string[]; errors: string[]; facts: PreflightFacts }

// -- Child process groups die with the runner ---------------------------------------------------------------------------
// A detached child (own process group, so a timeout or failure can kill it and its descendants) no longer shares the runner's fate: a SIGTERM or Ctrl-C
// of the runner would leave it behind. So while any group is registered, one exit handler and one SIGINT/SIGTERM handler kill them all; the signal
// handler removes itself and re-raises the signal ONLY when no other listener for it remains (the others then own the exit and their graceful cleanup runs once); the runner still dies of the signal. The handlers are removed when the last group is untracked.
const trackedGroups = new Set<number>();
function killTracked(): void { for (const g of trackedGroups) { try { process.kill(-g, 'SIGKILL'); } catch { /* gone */ } } }
const onSignal = (sig: NodeJS.Signals): void => {
  killTracked();
  // Other handlers for this signal (account-lock's last-listener re-raise, temp-profile's graceful Edge cleanup, the runner's own) must get to run: re-raise
  // only when ours is the LAST listener; otherwise they own the exit. Re-raising unconditionally fired them twice and cut graceful cleanup short.
  const others = process.listenerCount(sig) - 1;
  trackedGroups.clear();
  uninstallHandlers();
  if (others <= 0) process.kill(process.pid, sig);
};
const onSigint = (): void => onSignal('SIGINT');
const onSigterm = (): void => onSignal('SIGTERM');
function installHandlers(): void { process.on('exit', killTracked); process.on('SIGINT', onSigint); process.on('SIGTERM', onSigterm); }
function uninstallHandlers(): void { process.removeListener('exit', killTracked); process.removeListener('SIGINT', onSigint); process.removeListener('SIGTERM', onSigterm); }
/** Register a detached child's group; returns the function that unregisters it. */
export function trackGroup(pid: number | undefined): () => void {
  if (!pid) return () => undefined;
  if (trackedGroups.size === 0) installHandlers();
  trackedGroups.add(pid);
  return () => { trackedGroups.delete(pid); if (trackedGroups.size === 0) uninstallHandlers(); };
}

/**
 * Run a command in its OWN process group; on timeout kill the whole group with SIGKILL (a powershell.exe or tasklist.exe wrapper and anything it
 * spawned die together) and reject. execFile's own timeout signalled only the direct child, which left grandchildren holding the pipes.
 */
export const defaultRun: Runner = (cmd, args, timeoutMs) => new Promise((resolve, reject) => {
  const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'], detached: true });
  const untrack = trackGroup(child.pid);
  let out = '';
  let done = false;
  const killGroup = (): void => { try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* group already gone */ } };
  const finish = (f: () => void): void => { if (!done) { done = true; clearTimeout(timer); untrack(); f(); } };
  const timer = setTimeout(() => finish(() => { killGroup(); child.stdout?.destroy(); reject(new Error(`${cmd} timed out after ${timeoutMs} ms`)); }), timeoutMs);
  child.stdout!.on('data', (d: Buffer) => { out += d.toString(); if (out.length > 4 << 20) finish(() => { killGroup(); reject(new Error(`${cmd}: output over 4 MiB`)); }); });
  child.once('error', (e) => finish(() => reject(e)));
  child.once('close', (code) => finish(() => { killGroup(); resolve({ code: code ?? 1, stdout: out }); }));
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
  let host: PerfHost;
  try { host = opts.host ?? perfHostFrom(); } catch (e) {
    // a mistyped PERF_HOST must stop the run, as an error (exit 2), never pick a mode
    return { ok: false, reasons: [], errors: [(e as Error).message], facts: { bridgeSessions: null, otherSessions: null, idleSecs: null, acclientProcesses: null, busyPorts: null, psSession: null, interactiveSession: null, windowsCpuPct: null } };
  }
  const run = opts.run ?? defaultRun;
  const health = opts.health ?? defaultHealth;
  const log = opts.log ?? defaultLog;
  const clock = opts.now ?? Date.now;
  const gpuN = Math.max(1, Math.floor(opts.gpuSamples ?? 3));
  const gpuGap = opts.gpuSampleGapMs ?? 1000;
  const gpuMax = Math.max(gpuN, Math.floor(opts.gpuMaxSamples ?? GPU_MAX_READINGS));
  const gpuCallMs = opts.gpuCallTimeoutMs ?? GPU_CALL_TIMEOUT_MS;
  // the GPU check is serial (readings and the pauses between them), so its limit is the sum of its calls' limits, not the generic per-check one
  const limitOf = (name: string): number => opts.checkTimeoutMs?.[name] ?? (name === 'GPU busy' ? gpuCheckLimitMs(opts) : opts.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS);
  const overallMs = opts.overallMs ?? DEFAULT_OVERALL_TIMEOUT_MS;
  const idleMin = opts.idleMinSecs ?? idleMinSecsFrom();
  if (opts.idleMinSecs === undefined && idleMin !== IDLE_MIN_SECS) log(`preflight: idle minimum ${idleMin} s from ${IDLE_MIN_ENV} (default ${IDLE_MIN_SECS} s)`);
  const ignoreAcclient = opts.ignoreAcclient ?? process.env[IGNORE_ACCLIENT_ENV] === '1';
  if (ignoreAcclient) log(`preflight: acclient.exe check skipped (${IGNORE_ACCLIENT_ENV}=1)`);
  const ports = opts.ports ?? DEFAULT_PORTS;
  const reasons: string[] = [];
  const errors: string[] = [];
  const listening = new Set<number>();
  const facts: PreflightFacts = { bridgeSessions: null, otherSessions: null, idleSecs: null, acclientProcesses: null, busyPorts: null, psSession: null, interactiveSession: null, windowsCpuPct: null };

  // Each check is independent: one failing must not hide the others' skip reasons.
  const bridgeHealthCheck = async (to: number): Promise<void> => {
    const s = await bounded(health(to), to + 500, 'bridge health');
    facts.bridgeSessions = s;
    if (s === 'down') { facts.otherSessions = 0; return; }
    // The probe's own socket is one session (tools/recreate-ace-server.sh does the same subtraction).
    facts.otherSessions = Math.max(0, s - 1 - (opts.ownSessions ?? 0));
    if (facts.otherSessions > 0) reasons.push(`${facts.otherSessions} other bridge session(s) open`);
  };
  const mainChecks: Array<(to: number) => Promise<void>> = [
    bridgeHealthCheck,
    async (to) => {
      const r = await bounded(run('powershell.exe', ['-NoProfile', '-Command', IDLE_PS], to), to + 500, 'Windows idle time');
      const secs = parseDecimal(exited0(r, 'Windows idle time'));
      if (secs === null) throw new Error(`Windows idle time: unparseable output ${JSON.stringify(r.stdout.slice(0, 80))}`);
      if (secs < 0) throw new Error(`Windows idle time: GetLastInputInfo failed (returned ${secs})`);
      facts.idleSecs = secs;
      if (secs < idleMin) reasons.push(`Windows input ${Math.round(secs)} s ago (need ${idleMin} s idle)`);
    },
    async (to) => {
      if (ignoreAcclient) return;
      const r = await bounded(run('tasklist.exe', ['/FI', 'IMAGENAME eq acclient.exe'], to), to + 500, 'tasklist');
      const n = parseAcclientCount(exited0(r, 'tasklist.exe'));
      facts.acclientProcesses = n;
      if (n > 0) reasons.push(`acclient.exe is running (${n} process${n === 1 ? '' : 'es'})`);
    },
    async (to) => {
      const r = await bounded(run('ss', ['-ltn'], to), to + 500, 'ss -ltn');
      for (const p of parseListeningPorts(exited0(r, 'ss -ltn'))) listening.add(p);
    },
    async (to) => {
      const r = await bounded(run('powershell.exe', ['-NoProfile', '-Command', WIN_PORTS_PS], to), to + 500, 'Windows listeners');
      const ps = parsePortLines(exited0(r, 'Get-NetTCPConnection'));
      if (ps.length === 0) throw new Error('Get-NetTCPConnection: no listening ports reported (a Windows host always has some)');
      for (const p of ps) listening.add(p);
    },
    async (to) => {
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
    async (to) => {
      // A fact for the session record only: failure to read it is not an error (the wrapper below logs UNAVAILABLE and carries on).
      const r = await bounded(run('powershell.exe', ['-NoProfile', '-Command', CPU_PS], to), to + 500, 'Windows CPU');
      const pct = parseDecimal(r.stdout);
      if (pct === null) throw new Error(`unparseable output ${JSON.stringify(r.stdout.slice(0, 80))}`);
      facts.windowsCpuPct = pct;
    },
  ];
  // The alt PC (PERF_HOST=alt): standard user in session 0, so CIM, tasklist and Get-NetTCPConnection are denied and GetLastInputInfo sees the wrong session.
  // Every check keeps the main PC's fail-closed rule: a reading that cannot be taken or parsed is an error, never a pass.
  const altChecks: Array<(to: number) => Promise<void>> = [
    bridgeHealthCheck,
    async (to) => {
      // The altpc probe reports the CONSOLE user's idle time; its cpu and free RAM ride along as facts for the record.
      const r = await bounded(run('powershell.exe', [...ALT_PROBE_ARGS], to), to + 500, 'alt probe idle time');
      const p = parseAltProbe(exited0(r, 'alt probe'));
      facts.windowsCpuPct = p.cpuPct30s;
      facts.freeRamGb = p.freeRamGb;
      if (p.idleInputS === null) throw new Error('alt probe: idle_input_s is null (the console user\'s input time could not be read), so nobody can be ruled out: refusing');
      facts.idleSecs = p.idleInputS;
      if (p.idleInputS < idleMin) reasons.push(`console input ${Math.round(p.idleInputS)} s ago (need ${idleMin} s idle)`);
    },
    async (to) => {
      const r = await bounded(run('ss', ['-ltn'], to), to + 500, 'ss -ltn');
      for (const p of parseListeningPorts(exited0(r, 'ss -ltn'))) listening.add(p);
    },
    async (to) => {
      const r = await bounded(run('netstat.exe', ['-ano'], to), to + 500, 'netstat');
      for (const p of parseNetstatListeners(exited0(r, 'netstat.exe'))) listening.add(p);
    },
    async (to) => {
      // Games and video use the GPU with no input at all, so idle time alone cannot clear the box. A missing nvidia-smi is an error here, never a pass.
      // The lab's OWN page draws until it is closed (the world page measured 36-67% of this GPU, 0% two seconds after the close), so the check that runs between two
      // sessions would otherwise skip on the previous session's tail. That tail is a decay at the START: busy readings are accepted only BEFORE the first quiet one,
      // then `gpuN` quiet readings in a row clear the gate (at most `gpuMax` readings, and none started that could not finish inside this check's limit). A busy reading
      // AFTER a quiet one is a load that came back (a game, a video), not our tail: refuse. Every path without a quiet window ends with a refusal reason.
      if (!Number.isFinite(gpuN) || !Number.isFinite(gpuMax)) throw new Error(`GPU busy: invalid reading counts (gpuSamples ${opts.gpuSamples}, gpuMaxSamples ${opts.gpuMaxSamples})`);
      const maxPct = opts.gpuBusyMaxPct ?? gpuBusyMaxPctFrom();
      const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
      const readings: number[] = [];
      const started = clock();
      let quiet = false, seenQuiet = false, flapped = false, outOfTime = false;
      for (let i = 0; i < gpuMax && !quiet && !flapped; i++) {
        if (i > 0 && clock() - started + gpuGap + gpuCallMs + 500 > to) { outOfTime = true; break; }
        if (i > 0 && gpuGap > 0) await sleep(gpuGap);
        const r = await bounded(run('nvidia-smi.exe', ['--query-gpu=utilization.gpu', '--format=csv,noheader,nounits'], gpuCallMs), gpuCallMs + 500, 'nvidia-smi');
        const peak = Math.max(...parseGpuUtil(exited0(r, 'nvidia-smi.exe')));
        if (!Number.isFinite(peak)) throw new Error('GPU busy: nvidia-smi gave no usable reading');
        readings.push(peak);
        if (peak <= maxPct) seenQuiet = true; else if (seenQuiet) flapped = true;
        quiet = !flapped && readings.length >= gpuN && readings.slice(-gpuN).every((x) => x <= maxPct);
      }
      if (readings.length === 0) throw new Error('GPU busy: no reading was taken');
      facts.gpuBusyPct = Math.max(...(quiet ? readings.slice(-gpuN) : readings));
      if (!quiet) {
        const why = gpuBusyReason(readings, maxPct);
        reasons.push(flapped ? `${why ?? 'GPU busy'} (the load came back after a quiet reading: ${readings.join(', ')}%, so it is not the lab's own page closing)`
          : why ?? `GPU: no ${gpuN} consecutive readings at or under ${maxPct}% (${readings.join(', ')}%${outOfTime ? ', ran out of time' : ''})`);
      }
    },
  ];
  // Facts the record carries and the run never depends on: a check that cannot run is logged, never an error and never a reason.
  const factOnly = new Set<string>(['Windows CPU', FIREFOX_CHECK_NAME]);
  const firefoxFactCheck = async (to: number): Promise<void> => {
    const r = await bounded(run('powershell.exe', ['-NoProfile', '-Command', FIREFOX_COUNT_PS], to), to + 500, FIREFOX_CHECK_NAME);
    const n = parseDecimal(exited0(r, FIREFOX_CHECK_NAME));
    if (n === null || !Number.isInteger(n) || n < 0) throw new Error(`${FIREFOX_CHECK_NAME}: unparseable output ${JSON.stringify(r.stdout.slice(0, 80))}`);
    facts.otherFirefoxProcesses = n;
  };
  if (opts.recordFirefoxProcesses) facts.otherFirefoxProcesses = null;
  // The count runs powershell.exe on THIS machine: under PERF_HOST=alt the browser runs on the alt PC, so it would count the main PC's Firefoxes. There the fact stays null (not measured here).
  const countFirefox = opts.recordFirefoxProcesses && host !== 'alt';
  const checks = [...(host === 'alt' ? altChecks : mainChecks), ...(countFirefox ? [firefoxFactCheck] : [])];
  const checkNames: readonly string[] = [...(host === 'alt' ? ALT_CHECK_NAMES : CHECK_NAMES), ...(countFirefox ? [FIREFOX_CHECK_NAME] : [])];
  if (host === 'alt') {
    facts.host = 'alt'; facts.gpuBusyPct = null; facts.freeRamGb = null;
    log(`preflight: host alt (PERF_HOST): idle from the altpc probe, ports from netstat.exe, GPU busy gate; acclient and console-session checks skipped`);
  }
  // Every check runs under its own hard time limit and logs its duration; the whole preflight has a cap too. A check that hits its limit is an ERROR
  // naming the check (an unknown is not a green light). The Windows CPU reading is a fact for the record only: a hang there is logged, never an error.
  log(`preflight: start (${checks.length} checks, limit ${DEFAULT_CHECK_TIMEOUT_MS / 1000} s each unless overridden, overall cap ${overallMs / 1000} s)`);
  const t0 = clock();
  const running = new Set<string>(checkNames);
  const timedChecks = checks.map(async (c, i) => {
    const name = checkNames[i]!;
    const to = limitOf(name);
    const t = clock();
    const secs = (): string => ((clock() - t) / 1000).toFixed(1);
    try {
      await bounded(c(to), to + 1000, name);
      log(`preflight check ${name}: ok (${secs()} s)`);
    } catch (e) {
      if (factOnly.has(name)) { log(`preflight check ${name}: UNAVAILABLE (${(e as Error).message}; a fact for the record only, not an error)`); return; }
      if (opts.advisoryChecks?.includes(name)) {
        log(`preflight check ${name}: UNAVAILABLE on this host (${(e as Error).message}); advisory under a scheduler grant, whose own quiet gate stands in`);
        (facts.advisoryUnavailable ??= []).push(name);
        return;
      }
      log(`preflight check ${name}: ${/timed out/.test((e as Error).message) ? `TIMED OUT after ${secs()} s (limit ${to / 1000} s)` : `FAILED after ${secs()} s: ${(e as Error).message}`}`);
      throw e;
    } finally { running.delete(name); }
  });
  let capTimer: NodeJS.Timeout | undefined;
  const cap = new Promise<'cap'>((r) => { capTimer = setTimeout(() => r('cap'), overallMs); });
  const settledAll = Promise.allSettled(timedChecks);
  const first = await Promise.race([settledAll, cap]);
  clearTimeout(capTimer);
  if (first === 'cap') {
    const stuck = [...running];
    for (const name of stuck) {
      if (factOnly.has(name)) continue;
      if (opts.advisoryChecks?.includes(name)) { (facts.advisoryUnavailable ??= []).push(name); continue; } // a host that cannot run it may hang instead of failing: the same "unavailable"
      errors.push(`${name}: preflight overall cap of ${overallMs / 1000} s exceeded while this check was still running`);
    }
    log(`preflight: OVERALL CAP of ${overallMs / 1000} s hit; still running: ${stuck.join(', ')}`);
  } else {
    (first as PromiseSettledResult<void>[]).forEach((r, i) => { if (r.status === 'rejected' && !factOnly.has(checkNames[i]!)) errors.push(`${checkNames[i]}: ${(r.reason as Error).message}`); });
  }

  facts.busyPorts = ports.filter((p) => listening.has(p));
  if (facts.busyPorts.length) reasons.push(`port(s) already listening: ${facts.busyPorts.join(', ')}`);
  log(`preflight: done in ${((clock() - t0) / 1000).toFixed(1)} s: ${reasons.length} reason(s), ${errors.length} error(s)`);
  return { ok: reasons.length === 0 && errors.length === 0, reasons, errors, facts };
}

// -- The live-stack lock ---------------------------------------------------------------------------------------------

export interface LockOpts {
  flockFile?: string;
  vitestLockDir?: string;
  /** Seconds to wait for each lock. Default 600. */
  waitSecs?: number;
  /** Progress lines: lock wait start, every `progressMs` while waiting, and acquisition. Default: stderr. */
  log?: (line: string) => void;
  /** How often a waiting run says so, ms. Default 60 000. */
  progressMs?: number;
  /** Millisecond clock and sleep for the vitest-lock wait loop (a test injects a fake pair). Default Date.now and setTimeout. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Environment and IO runLive reads a grant from an external scheduler through (tools/lib/scheduler-grant.ts). Default: process.env and the real file system. */
  grantEnv?: NodeJS.ProcessEnv;
  grantDeps?: GrantDeps;
}
export const LOCK_PROGRESS_MS = 60_000;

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

/** Who holds a lock, as far as it can be known, for the wait log: `pid N (alive|gone), cwd, since T`; null when nothing says. */
function describeHolder(file: string, sidecar = false): string | null {
  try {
    const o = JSON.parse(readFileSync(file, 'utf8')) as { pid?: number; cwd?: string; started?: string; holder?: string };
    if (typeof o.pid !== 'number') return null;
    const alive = pidAlive(o.pid);
    // a sidecar outlives a holder that was killed: its pid says nothing about who holds the flock now
    if (sidecar && !alive) return `unknown (stale sidecar from pid ${o.pid}, gone)`;
    return `pid ${o.pid} (${alive ? 'alive' : 'gone'})${o.cwd ? `, cwd ${o.cwd}` : ''}${o.started ? `, since ${o.started}` : ''}${o.holder ? `, ${o.holder}` : ''}`;
  } catch { return null; }
}

/** A lock wait ran out of time. runLive turns it into EXIT_PREFLIGHT_SKIP (10): the night waits and retries instead of counting an error. */
export class LockWaitTimeout extends Error {}

/** True while another process holds the vitest lock (a dead owner, or an ownerless dir older than 30 s, counts as free: takeVitestLock reclaims it). */
function vitestLockHeld(dir: string): boolean {
  let st;
  try { st = statSync(dir); } catch { return false; }
  let o: { pid: number } | null = null;
  try { o = JSON.parse(readFileSync(`${dir}/owner.json`, 'utf8')); } catch { /* none */ }
  if (o) return pidAlive(o.pid);
  return Date.now() - st.mtimeMs <= 30_000;
}

/**
 * Hold `flock <file>` via a child that prints LOCKED then blocks on stdin; closing stdin (or our death) releases it.
 * The child runs in its own process group (so a failed or timed-out wait kills `flock -w` and its `sh` together) and the group is tracked, so a SIGTERM,
 * SIGINT or exit of this process kills it too: detached children do not die with their parent, and a `flock -w` left waiting would later take the lock
 * for a moment. (A SIGKILL of this process cannot be caught: the waiter then lives until its -w timeout.) A `<file>.holder` sidecar names the holder (pid,
 * cwd, time) so a waiter can say who it is waiting for; flock itself cannot tell. Logs the wait start (with the flock pid), progress, and acquisition.
 */
function takeFlock(file: string, waitSecs: number, log: (s: string) => void, progressMs: number): Promise<{ release(): Promise<void> }> {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const holderFile = `${file}.holder`;
    const child = spawn('flock', ['-w', String(waitSecs), file, 'sh', '-c', 'echo LOCKED; cat'], { stdio: ['pipe', 'pipe', 'inherit'], detached: true });
    const untrack = trackGroup(child.pid);
    log(`live-lock: waiting for ${file} (up to ${waitSecs} s; flock pid ${child.pid}); holder: ${describeHolder(holderFile, true) ?? 'unknown'}`);
    let got = false;
    const exited = new Promise<void>((r) => child.once('exit', () => r()));
    const ticker = setInterval(() => log(`live-lock: still waiting for ${file} (${Math.round((Date.now() - t0) / 1000)} s of ${waitSecs} s); holder: ${describeHolder(holderFile, true) ?? 'unknown'}`), progressMs);
    const killGroup = (): void => { try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } };
    child.stdout!.on('data', (d: Buffer) => {
      if (!got && d.toString().includes('LOCKED')) {
        got = true;
        clearInterval(ticker);
        try { writeFileSync(holderFile, JSON.stringify({ pid: process.pid, cwd: process.cwd(), started: new Date().toISOString(), holder: 'perf-preflight withLiveLock' })); } catch { /* the sidecar is information only */ }
        log(`live-lock: acquired ${file} after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
        resolve({ release: async () => {
          try { if (JSON.parse(readFileSync(holderFile, 'utf8')).pid === process.pid) rmSync(holderFile, { force: true }); } catch { /* not ours */ }
          child.stdin!.end(); await exited; killGroup(); untrack();
        } });
      }
    });
    child.once('error', (e) => { clearInterval(ticker); untrack(); reject(e); });
    child.once('exit', (code) => { clearInterval(ticker); if (!got) { killGroup(); untrack(); reject(code === 1 ? new LockWaitTimeout(`could not take ${file} within ${waitSecs} s (flock exit 1)`) : new Error(`could not take ${file}: flock exited ${code ?? 'without a code'} (not a wait timeout: the lock file is unusable)`)); } });
  });
}

/**
 * Run `fn` holding the live-stack flock and the vitest lock; AC_ACCOUNT_WAIT=600 is set for its children. Everything is released on exit, on every path.
 * The order never lets a waiter sit on the live-stack lock: wait for the vitest lock to be free with NO flock held (the wait_machine pattern of
 * tools/live-gate.sh), then take the flock, then try the vitest lock ONCE; if it was taken in between, release the flock and go round again. The whole
 * thing is bounded by `waitSecs`; running out throws LockWaitTimeout.
 */
export async function withLiveLock<T>(fn: () => Promise<T>, opts: LockOpts = {}): Promise<T> {
  const waitSecs = opts.waitSecs ?? ACCOUNT_WAIT_SECS;
  const vdir = opts.vitestLockDir ?? VITEST_LOCK_DIR;
  const flockFile = opts.flockFile ?? LIVE_STACK_LOCK;
  const log = opts.log ?? defaultLog;
  const progressMs = opts.progressMs ?? LOCK_PROGRESS_MS;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const t0 = now();
  const deadline = t0 + waitSecs * 1000;
  const holderOf = (): string => describeHolder(`${vdir}/owner.json`) ?? 'unknown';
  const timeout = (): LockWaitTimeout => new LockWaitTimeout(`could not take the vitest lock ${vdir} within ${waitSecs} s (holder: ${holderOf()})`);
  let nextNote = t0 + progressMs;
  let waited = false;
  let flock: { release(): Promise<void> } | null = null;
  for (;;) {
    // 1. wait for the vitest lock to be free, holding NOTHING
    while (vitestLockHeld(vdir)) {
      if (!waited) { waited = true; log(`live-lock: waiting for the vitest lock ${vdir} (up to ${waitSecs} s, holding no lock); holder: ${holderOf()}`); }
      if (now() > deadline) throw timeout();
      if (now() >= nextNote) { nextNote += progressMs; log(`live-lock: still waiting for the vitest lock ${vdir} (${Math.round((now() - t0) / 1000)} s of ${waitSecs} s); holder: ${holderOf()}`); }
      await sleep(1000);
    }
    // 2. the live-stack flock, for whatever time is left
    const left = Math.ceil((deadline - now()) / 1000);
    if (left < 1) throw timeout();
    flock = await takeFlock(flockFile, left, log, progressMs);
    // 3. the vitest lock, once
    let took = false;
    try { took = takeVitestLock(vdir); } catch (e) { await flock.release(); throw e; }
    if (took) break;
    log(`live-lock: the vitest lock ${vdir} was taken while we waited for the live-stack lock; releasing the live-stack lock and waiting again`);
    await flock.release();
    flock = null;
  }
  if (waited) log(`live-lock: acquired the vitest lock ${vdir} after ${((now() - t0) / 1000).toFixed(1)} s`);
  const onExit = (): void => releaseVitestLock(vdir);
  const prev = process.env.AC_ACCOUNT_WAIT;
  try {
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
  try { return await runLiveLocked(fn, opts); } catch (e) {
    // a lock wait that ran out of time is a skip, not an error: the night waits and retries
    if (e instanceof LockWaitTimeout) { console.error(`preflight: SKIP\n  ${e.message}`); return EXIT_PREFLIGHT_SKIP; }
    throw e;
  }
}
/** What `fn` receives under a batch or soak grant, where no preflight runs: every fact is unmeasured (null), and nothing is a skip reason or an error. */
export const NOT_MEASURED: PreflightResult = { ok: true, reasons: [], errors: [], facts: { bridgeSessions: null, otherSessions: null, idleSecs: null, acclientProcesses: null, busyPorts: null, psSession: null, interactiveSession: null, windowsCpuPct: null } };
function runLiveLocked(fn: (pf: PreflightResult) => Promise<number>, opts: PreflightOpts & LockOpts): Promise<number> {
  const body = async (advisory?: readonly string[]): Promise<number> => {
    // Under a scheduler grant the bridge that matters is the job's own (AC_BRIDGE), not the fixed 9090 of the main PC's long-lived one: a machine the scheduler runs the job on
    // has no such bridge (the port can belong to anything, and a listener that never answers `health` made the check time out), and a session on the job's own bridge IS another tool on its slot.
    const own = (opts.grantEnv ?? process.env).AC_BRIDGE;
    const jobBridge = advisory && !opts.health && own && /^wss?:\/\//.test(own) ? makeHealthProbe(own) : undefined;
    const pf = await preflight(advisory ? { ...opts, advisoryChecks: advisory, ...(jobBridge ? { health: jobBridge } : {}) } : opts);
    if (pf.reasons.length) { console.error(`preflight: SKIP\n  ${pf.reasons.join('\n  ')}`); return EXIT_PREFLIGHT_SKIP; }
    if (pf.errors.length) { console.error(`preflight could not run:\n  ${pf.errors.join('\n  ')}`); return EXIT_PREFLIGHT_ERROR; }
    return fn(pf);
  };
  // A grant from an external scheduler that demonstrably holds the live locks: it holds them for this job, so the tool neither takes nor waits for
  // them. Anything else (no grant, a stale or invalid one, one that does not cover) takes the normal locked path; this never runs unlocked on a guess.
  const log = opts.log ?? defaultLog;
  const g = readSchedulerGrant(opts.grantEnv, opts.grantDeps);
  if (g.grant) {
    const why = grantHoldsLiveLocks(g.grant, opts.flockFile ?? LIVE_STACK_LOCK, opts.vitestLockDir ?? VITEST_LOCK_DIR, opts.grantDeps);
    if (why === null) {
      log(`live-lock: held by an external scheduler (job ${g.grant.job}, class ${g.grant.class}); not taking it`);
      // Deliberate: withLiveLock sets AC_ACCOUNT_WAIT=600 for its children, and this path does not. The scheduler owns the job's accounts
      // (claimAccount returns a no-op claim for the ones the grant lists), so a tool must not sit 600 s on an account the grant does not list.
      if (g.grant.class === 'exclusive') {
        log(`preflight: scheduler-granted exclusive run; ${SCHEDULER_ADVISORY_CHECKS.join(', ')} are advisory here (a reading still skips the run; a check this host cannot run does not)`);
        return body(SCHEDULER_ADVISORY_CHECKS);
      }
      // Batch and soak run beside other jobs, so the machine-wide readings (owner input, other bridge sessions) would skip them for the wrong reason.
      log(`preflight: not run under a ${g.grant.class} grant; readings are not measured`);
      return fn({ ...NOT_MEASURED, reasons: [], errors: [], facts: { ...NOT_MEASURED.facts } });
    }
    log(`scheduler-grant: ignored (${why})`);
  } else if (g.problem !== null) log(`scheduler-grant: ignored (${g.problem})`);
  return withLiveLock(() => body(), opts);
}
