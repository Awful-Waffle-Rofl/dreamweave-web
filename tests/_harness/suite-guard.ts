/**
 * Vitest globalSetup: one test run per machine, and only with memory to spare.
 *
 * 2026-09-30: seven subagents plus the lead each ran the full suite at once.
 * One run at vitest's default worker count peaks around 21 GB RSS, so the
 * machine (36 GB) ran out of memory and crashed. Every vitest invocation in
 * this repo passes through here, whatever the checkout (worktrees included):
 *
 * 1. A machine-wide lock (a directory created atomically under /tmp). A second
 *    run waits for the first to finish and says so. A lock whose owner PID is
 *    gone is taken over.
 * 2. A free-memory gate: the run waits until at least ACJS_TEST_MIN_FREE_GB
 *    (default 8, or 30% of RAM if smaller) is available (macOS vm_stat free+inactive+speculative+
 *    purgeable, Linux MemAvailable). After ACJS_TEST_MEM_WAIT_MIN minutes
 *    (default 10) it fails with a clear message instead of starting.
 *
 * Both are skipped on CI (CI=true: one job per VM) and with ACJS_TEST_LOCK=0. The worker cap and per-worker heap limit live in vitest.config.ts.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { freemem, totalmem } from 'node:os';
import { join } from 'node:path';

const LOCK_DIR = process.platform === 'win32' ? join(process.env.TEMP ?? '.', 'acjs-vitest.lock') : '/tmp/acjs-vitest.lock';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Bytes the OS could hand a new process right now. */
export function availableMemoryBytes(): number {
  try {
    if (process.platform === 'darwin') {
      const out = execFileSync('vm_stat', { encoding: 'utf8' });
      const page = Number(/page size of (\d+) bytes/.exec(out)?.[1] ?? 16384);
      const pages = (name: string) => Number(new RegExp(`${name}:\\s+(\\d+)`).exec(out)?.[1] ?? 0);
      return (pages('Pages free') + pages('Pages inactive') + pages('Pages speculative') + pages('Pages purgeable')) * page;
    }
    if (process.platform === 'linux') {
      const kb = Number(/MemAvailable:\s+(\d+) kB/.exec(readFileSync('/proc/meminfo', 'utf8'))?.[1]);
      if (kb) return kb * 1024;
    }
  } catch { /* fall through */ }
  return freemem();
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** owner.json. The first three fields are read by perf-preflight.ts and live-gate.sh: only ever ADD fields. */
export interface LockOwner {
  pid: number;
  cwd: string;
  started: string;
  /** "full", or "scoped: N files" / "scoped: -t filter". Absent in records from older runs. */
  scope?: string;
  /** Declared (ACJS_TEST_BUDGET_SEC) or detected (wrapping `timeout`) wall-clock budget; null when unknown. */
  budgetSec?: number | null;
  /** When the budget runs out, ISO; null when unknown. */
  expectedEndAt?: string | null;
  /** What expectedEndAt counts from: 'lock' = lock acquisition (env budget), 'timeout' = the wrapping timeout's own start. */
  budgetAnchor?: 'lock' | 'timeout' | null;
  /** Written by perf-preflight's withLiveLock instead of the fields above. */
  holder?: string;
}

/** A budget is believable only in (0, 7 days]; anything else (0 = `timeout 0` = no limit, 1e13, NaN) is unknown. */
export const MAX_BUDGET_SEC = 7 * 86400;
export function sanitizeBudget(n: number): number | null {
  return Number.isFinite(n) && n > 0 && n <= MAX_BUDGET_SEC ? n : null;
}

// Long flags that consume the next argv token as their value (so it is not a file filter).
const VALUE_FLAGS = new Set([
  '--reporter', '--outputFile', '--config', '--root', '--project', '--shard', '--pool', '--maxWorkers',
  '--minWorkers', '--testNamePattern', '--testTimeout', '--hookTimeout', '--dir', '--environment',
  '--mode', '--logHeapUsage', '--coverage.reporter', '--coverage.provider', '--retry', '--sequence.seed',
  '--exclude', '--include', '--workspace', '--changed', '--typecheck.tsconfig',
]);
const VALUE_SHORT = new Set(['-t', '-c', '-r']);
const VITEST_COMMANDS = new Set(['run', 'watch', 'dev', 'related', 'bench', 'list']);

/** "full" when no file filters are on the vitest argv, else "scoped: N files" (or "scoped: -t filter"). */
export function deriveScope(argv: readonly string[]): string {
  const i = argv.findIndex((a) => /(^|[\\/])vitest(\.m?js)?$/.test(a));
  const rest = i >= 0 ? argv.slice(i + 1) : argv.slice(2);
  const files: string[] = [];
  let namePattern = false;
  for (let k = 0; k < rest.length; k++) {
    const a = rest[k];
    if (a === '--') { files.push(...rest.slice(k + 1)); break; }
    if (a.startsWith('-')) {
      if (a === '-t' || a === '--testNamePattern' || a.startsWith('--testNamePattern=')) namePattern = true;
      if ((VALUE_FLAGS.has(a) || VALUE_SHORT.has(a)) && !a.includes('=')) k++;
      // --bail takes an OPTIONAL number: swallow the next token only when it is one.
      else if (a === '--bail' && /^\d+$/.test(rest[k + 1] ?? '')) k++;
      continue;
    }
    if (k === 0 && VITEST_COMMANDS.has(a)) continue;
    files.push(a);
  }
  if (files.length > 0) return `scoped: ${files.length} file${files.length === 1 ? '' : 's'}`;
  return namePattern ? 'scoped: -t filter' : 'full';
}

/** GNU duration: number with optional s/m/h/d suffix. */
export function durationSec(text: string): number | null {
  const m = /^(\d+(?:\.\d+)?)([smhd]?)$/.exec(text);
  if (!m) return null;
  const mult = { '': 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2] as '' | 's' | 'm' | 'h' | 'd'];
  return Math.round(Number(m[1]) * mult);
}

/** Seconds from a `timeout [opts] DURATION cmd...` argv, or null when it is not a timeout wrapper or has no limit (`timeout 0`). */
export function parseTimeoutArgv(argv: readonly string[]): number | null {
  if (argv.length === 0 || !/(^|\/)timeout$/.test(argv[0])) return null;
  for (let k = 1; k < argv.length; k++) {
    const a = argv[k];
    if (a === '-k' || a === '-s' || a === '--kill-after' || a === '--signal') { k++; continue; }
    if (a.startsWith('-')) continue;
    const sec = durationSec(a);
    return sec === null ? null : sanitizeBudget(sec);
  }
  return null;
}

/** Reads a /proc file by absolute path; throws when unreadable. */
export type ProcReader = (path: string) => string;
const realProc: ProcReader = (path) => readFileSync(path, 'utf8');
const CLK_TCK = 100; // sysconf(_SC_CLK_TCK) on every Linux we run on

/** A `timeout` ancestor: its budget and, when readable, the epoch ms it started (its clock is the one that kills the run). */
export interface DetectedBudget { budgetSec: number; startedAtMs: number | null }

/** Epoch ms a process started, from /proc/<pid>/stat field 22 (ticks since boot) plus /proc/stat btime; null if unreadable. */
function procStartMs(read: ProcReader, stat: string, pid: number): number | null {
  try {
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' '); // fields[0] is field 3 (state)
    const ticks = Number(fields[22 - 3]);
    const btime = Number(/^btime\s+(\d+)/m.exec(read('/proc/stat'))?.[1]);
    const ms = btime * 1000 + (ticks / CLK_TCK) * 1000;
    return Number.isFinite(ms) && ticks >= 0 ? ms : null;
  } catch { void pid; return null; }
}

/**
 * Walk up to 6 ancestors via /proc and return the `timeout` wrapper that ends SOONEST (an outer shorter one wins).
 * Best effort: Linux only, null on any read problem. `readProc`/`ppid`/`platform` are injectable for tests.
 */
export function detectTimeoutBudget(
  readProc: ProcReader = realProc, ppid: number = process.ppid, platform: string = process.platform, nowMs: number = Date.now(),
): DetectedBudget | null {
  if (platform !== 'linux') return null;
  let best: DetectedBudget | null = null;
  const endOf = (d: DetectedBudget) => (d.startedAtMs ?? nowMs) + d.budgetSec * 1000;
  try {
    let pid = ppid;
    for (let depth = 0; depth < 6 && pid > 1; depth++) {
      const argv = readProc(`/proc/${pid}/cmdline`).split('\0').filter(Boolean);
      const stat = readProc(`/proc/${pid}/stat`);
      const sec = parseTimeoutArgv(argv);
      if (sec !== null) {
        const cand: DetectedBudget = { budgetSec: sec, startedAtMs: procStartMs(readProc, stat, pid) };
        if (best === null || endOf(cand) < endOf(best)) best = cand;
      }
      pid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    }
  } catch { /* best effort: keep what was found */ }
  return best;
}

/** Pure: the owner.json record for a run that just took the lock. Never throws on absurd budgets. */
export function buildOwnerRecord(
  o: { pid: number; cwd: string; now: Date; argv: readonly string[]; envBudgetSec?: string; detected?: DetectedBudget | null },
): LockOwner {
  const base = { pid: o.pid, cwd: o.cwd, started: o.now.toISOString(), scope: deriveScope(o.argv) };
  const env = o.envBudgetSec !== undefined && o.envBudgetSec !== '' ? sanitizeBudget(Number(o.envBudgetSec)) : null;
  if (env !== null) {
    return { ...base, budgetSec: env, expectedEndAt: new Date(o.now.getTime() + env * 1000).toISOString(), budgetAnchor: 'lock' };
  }
  const det = o.detected ? sanitizeBudget(o.detected.budgetSec) : null;
  if (o.detected && det !== null) {
    const startMs = o.detected.startedAtMs !== null && Number.isFinite(o.detected.startedAtMs) ? o.detected.startedAtMs : null;
    return {
      ...base, budgetSec: det,
      expectedEndAt: new Date((startMs ?? o.now.getTime()) + det * 1000).toISOString(),
      budgetAnchor: startMs === null ? 'lock' : 'timeout',
    };
  }
  return { ...base, budgetSec: null, expectedEndAt: null, budgetAnchor: null };
}

/** The record for THIS process; any failure degrades to the three legacy fields so the lock dir is never left ownerless. */
export function ownerRecordForThisProcess(
  env: NodeJS.ProcessEnv = process.env, argv: readonly string[] = process.argv,
  readProc: ProcReader = realProc, ppid: number = process.ppid, platform: string = process.platform,
): LockOwner {
  try {
    return buildOwnerRecord({
      pid: process.pid, cwd: process.cwd(), now: new Date(), argv,
      envBudgetSec: env.ACJS_TEST_BUDGET_SEC, detected: detectTimeoutBudget(readProc, ppid, platform),
    });
  } catch {
    return { pid: process.pid, cwd: process.cwd(), started: new Date().toISOString() };
  }
}

function fmtDur(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s >= 3600 ? `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`
    : s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s` : `${s}s`;
}

const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

/** Pure: the line a waiting run prints. */
export function formatWaitLine(lockDir: string, o: Partial<LockOwner> | null, now: Date, waitedMs: number): string {
  const startedMs = o?.started ? Date.parse(o.started) : NaN;
  const held = Number.isNaN(startedMs) ? 'held for ?' : `held for ${fmtDur(now.getTime() - startedMs)}`;
  const endMs = o?.expectedEndAt ? Date.parse(o.expectedEndAt) : NaN;
  const note = o?.budgetAnchor === 'lock' ? ', budget from lock' : o?.budgetAnchor === 'timeout' ? ', budget from timeout start' : '';
  const budget = Number.isNaN(endMs)
    ? 'budget unknown'
    : endMs <= now.getTime() ? 'budget already elapsed (holder may be stuck)'
      : `budget ends in ~${Math.max(1, Math.round((endMs - now.getTime()) / 60000))}m (at ${hhmm(new Date(endMs))}${note})`;
  return `[suite-guard] another vitest run holds ${lockDir} (pid ${o?.pid ?? '?'}, ${o?.cwd ?? '?'}, ${o?.scope ?? o?.holder ?? 'scope ?'}, ${held}, ${budget}); you have waited ${fmtDur(waitedMs)}`;
}

function readOwner(lockDir: string = LOCK_DIR): LockOwner | null {
  try { return JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf8')); } catch { return null; }
}

/** An ownerless lock dir this old is an orphan (owner.json is written right after mkdir). */
export const ORPHAN_LOCK_MS = 30_000;

function lockAgeMs(lockDir: string): number {
  try { return Date.now() - statSync(lockDir).mtimeMs; } catch { return 0; }
}

/** The record is built BEFORE mkdir so nothing can throw between mkdir and the write (that left an ownerless dir). */
export function tryAcquire(lockDir: string = LOCK_DIR, makeRecord: () => LockOwner = ownerRecordForThisProcess): boolean {
  let rec: LockOwner;
  try { rec = makeRecord(); } catch { rec = { pid: process.pid, cwd: process.cwd(), started: new Date().toISOString() }; }
  try {
    mkdirSync(lockDir);
  } catch {
    const owner = readOwner(lockDir);
    // Owner gone (crashed run), or the dir was created but owner.json never
    // written (the run died in between): an ownerless lock older than
    // ORPHAN_LOCK_MS is reclaimed. Without that, every later suite waited
    // forever behind an empty lock dir (2026-10-10).
    if ((owner && !pidAlive(owner.pid)) || (!owner && lockAgeMs(lockDir) > ORPHAN_LOCK_MS)) {
      rmSync(lockDir, { recursive: true, force: true });
      return tryAcquire(lockDir, makeRecord);
    }
    return false;
  }
  writeFileSync(join(lockDir, 'owner.json'), JSON.stringify(rec));
  return true;
}

function release(): void {
  if (readOwner()?.pid === process.pid) rmSync(LOCK_DIR, { recursive: true, force: true });
}

export default async function setup(): Promise<() => void> {
  const onCi = !!process.env.CI && process.env.CI !== 'false';
  if (process.env.ACJS_TEST_LOCK === '0' || onCi) return () => {};

  let waited = 0;
  while (!tryAcquire()) {
    if (waited % 15000 === 0) console.log(formatWaitLine(LOCK_DIR, readOwner(), new Date(), waited));
    await sleep(1000);
    waited += 1000;
  }
  const onExit = () => release();
  process.once('exit', onExit);
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => { release(); process.exit(130); });

  // Default: 8 GB, or 30% of RAM on a smaller machine (the cloud container).
  const minFree = process.env.ACJS_TEST_MIN_FREE_GB
    ? Number(process.env.ACJS_TEST_MIN_FREE_GB) * 1024 ** 3
    : Math.min(8 * 1024 ** 3, 0.3 * totalmem());
  const deadline = Date.now() + Number(process.env.ACJS_TEST_MEM_WAIT_MIN ?? 10) * 60_000;
  let lastLog = 0;
  for (;;) {
    const avail = availableMemoryBytes();
    if (avail >= minFree) break;
    if (Date.now() > deadline) {
      release();
      throw new Error(`[suite-guard] only ${(avail / 1024 ** 3).toFixed(1)} GB available (need ${(minFree / 1024 ** 3).toFixed(0)} GB); not starting the test run. Close something or set ACJS_TEST_MIN_FREE_GB.`);
    }
    if (Date.now() - lastLog > 15000) {
      console.log(`[suite-guard] ${(avail / 1024 ** 3).toFixed(1)} GB available, waiting for ${(minFree / 1024 ** 3).toFixed(0)} GB…`);
      lastLog = Date.now();
    }
    await sleep(2000);
  }

  return () => { process.removeListener('exit', onExit); release(); };
}

export const SUITE_LOCK_DIR = LOCK_DIR;
export const suiteLockHeld = (): boolean => existsSync(LOCK_DIR);
