/**
 * account-lock - one game account, one tool at a time, across processes.
 *
 * ACE allows one session per account: a second login drops the first. Several automated sessions on one
 * workstation drive the same local server through these tools, and two of them on one account silently
 * break each other (2026-12-01: a hitch-probe run on testacjs was dropped 10 s in by another tool's login
 * on the same account). tools/lib/game-session.ts takes this lock before a tool logs in, and a second tool
 * asking for a locked account gets a one-line refusal naming the holder and exits ACCOUNT_LOCKED_EXIT
 * instead of logging in.
 *
 * The lock is a file per (server target, account), created with O_EXCL ('wx'), holding the holder's pid,
 * side (wsl / win32 / darwin / linux), host, tool and start time. The holder refreshes the file's mtime every
 * HEARTBEAT_EVERY_MS. A lock is stale, and is broken with a message, when its heartbeat is older than
 * HEARTBEAT_STALE_MS, when it started more than MAX_AGE_MS ago, or when its holder ran on this side of this
 * host and that pid is gone.
 *
 * Where the lock lives (lockDirFor): Windows uses C:\ProgramData\dreamweave-web\account-locks and WSL uses
 * /mnt/c/ProgramData/dreamweave-web/account-locks, the same directory seen from both sides, so a WSL tool and
 * a Windows tool exclude each other. A pid cannot be checked across that boundary, so a holder on the other
 * side is judged by its heartbeat alone. macOS and plain Linux use the OS temp dir (one machine, one side).
 *
 * The pure functions here are self-tested by tools/account-lock.selftest.ts. The IO functions take the
 * directory explicitly, so the self-test runs them against a throwaway directory.
 */
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { hostname, tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';

// -- Accounts --------------------------------------------------------------

/** Which default account a tool logs in as when AC_ACCOUNT is unset. */
export type AccountRole = 'shared' | 'perf';

/**
 * The perf and measurement tools' own account (tools/hitch-probe.ts, tools/perf-login-hitch.ts,
 * tools/measure-perf.ts and the other perf-* tools). Distinct from the shared harness default, so a
 * measurement never shares a session with a probe, a capture or a retail A/B.
 */
export const PERF_ACCOUNT = 'perfacjs';
/** The character the perf tools create on PERF_ACCOUNT when it has none (character names are unique per server). */
export const PERF_CHARACTER = 'Perf Bench';

/** The harness default for every non-perf tool (unchanged): testacjs2 on macOS, testacjs elsewhere. */
export function sharedDefaultAccount(platform: NodeJS.Platform): string {
  return platform === 'darwin' ? 'testacjs2' : 'testacjs';
}

/** The account a tool logs in as: AC_ACCOUNT when set, else the role's default. */
export function defaultAccount(opts: { role?: AccountRole; env: NodeJS.ProcessEnv; platform: NodeJS.Platform }): string {
  if (opts.env.AC_ACCOUNT !== undefined) return opts.env.AC_ACCOUNT;
  return opts.role === 'perf' ? PERF_ACCOUNT : sharedDefaultAccount(opts.platform);
}

/**
 * The one-time setup a perf account needs on a local ACE, as a message, or null when nothing is missing.
 * `staff` is the page's own reading of the login description (IsAdmin / IsArch / PSR, see STAFF_CHECK_JS):
 * false = the account is a plain player, so @telepoi / @teleloc / @ci (Developer commands) are silently
 * ignored by the server; null = the page could not say (an older build), which is not treated as missing.
 */
export function perfSetupProblem(account: string, staff: boolean | null): string | null {
  if (staff !== false) return null;
  return `account-setup: account '${account}' is not Developer or Admin on this server, so its admin commands `
    + `(@telepoi, @teleloc, @ci) would be ignored. Run once in the ACE server console: set-accountaccess ${account} 4 `
    + `(an account that does not exist yet: accountcreate ${account} ${account} 4), then run the tool again. `
    + `AC_ACCOUNT=<account> runs on another account instead.`;
}

/**
 * Page-side source: whether the logged-in character carries staff flags (window.__ac.gameUI.mapTeleportAllowed,
 * true for IsAdmin / IsArch, which ACE sets from the account's Admin / Developer access level when
 * Server.Accounts.OverrideCharacterPermissions is on, or for a PSR advocate). null when the hook is absent.
 */
export const STAFF_CHECK_JS = "(() => { const ui = window.__ac && window.__ac.gameUI; return ui && typeof ui.mapTeleportAllowed === 'function' ? !!ui.mapTeleportAllowed() : null; })()";

// -- Lock keys -------------------------------------------------------------

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|::1|0\.0\.0\.0|0:0:0:0:0:0:0:1)$/i;

/**
 * The server a game URL logs into, as a lock key: the bridge's host (the `bridge=` parameter), or the page's own
 * host when there is none. Every loopback host is 'local': two local bridges (ws://localhost:9090 and :9097) reach
 * the same local ACE, so they must share one lock. Ports are ignored for the same reason.
 */
export function serverTargetOf(gameUrl: string): string {
  let u: URL;
  try { u = new URL(gameUrl); } catch { return 'unknown'; }
  let host = u.hostname;
  const bridge = u.searchParams.get('bridge');
  if (bridge) { try { host = new URL(bridge).hostname; } catch { /* keep the page host */ } }
  return targetOfHost(host);
}

/** A bridge URL or bare host as a lock key (see serverTargetOf). */
export function targetOfHost(hostOrUrl: string): string {
  let host = hostOrUrl;
  if (/^[a-z]+:\/\//i.test(hostOrUrl)) { try { host = new URL(hostOrUrl).hostname; } catch { /* as given */ } }
  host = host.replace(/^\[|\]$/g, '').toLowerCase();
  return LOOPBACK.test(host) ? 'local' : (host || 'unknown');
}

/** The account a game URL logs in as (lowercased: ACE lowercases account names), or null when the URL names none. */
export function accountOf(gameUrl: string): string | null {
  try {
    const a = new URL(gameUrl).searchParams.get('account');
    return a ? a.toLowerCase() : null;
  } catch { return null; }
}

const safe = (s: string): string => s.toLowerCase().replace(/[^a-z0-9._-]/g, '_');

/** The lock file's name for (target, account). */
export function lockFileName(target: string, account: string): string {
  return `${safe(target)}--${safe(account)}.lock`;
}

// -- Where the lock lives --------------------------------------------------

export type Side = 'wsl' | 'win32' | 'darwin' | 'linux' | string;

/** Which side of the workstation this process runs on. `procVersion` is /proc/version's text (Linux only). */
export function sideOf(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, procVersion: string | null): Side {
  if (platform === 'linux' && (env.WSL_DISTRO_NAME || /microsoft/i.test(procVersion ?? ''))) return 'wsl';
  return platform;
}

/**
 * The lock directory, and whether WSL and Windows see the same one. WSL maps C:\ProgramData to /mnt/c/ProgramData;
 * a Windows ProgramData on another drive would break that mapping (not the case on this workstation).
 */
export function lockDirFor(side: Side, env: NodeJS.ProcessEnv, osTmp: string): { dir: string; sharedAcrossWslAndWindows: boolean } {
  if (side === 'win32') return { dir: win32.join(env.ProgramData || 'C:\\ProgramData', 'dreamweave-web', 'account-locks'), sharedAcrossWslAndWindows: true };
  if (side === 'wsl') return { dir: '/mnt/c/ProgramData/dreamweave-web/account-locks', sharedAcrossWslAndWindows: true };
  return { dir: posix.join(osTmp, 'dreamweave-web-account-locks'), sharedAcrossWslAndWindows: false };
}

// -- Holders and staleness -------------------------------------------------

export interface Holder {
  v: 1;
  /** Unique per claim: tells this claim's file from a newer one with the same pid. */
  nonce: string;
  pid: number;
  side: Side;
  host: string;
  /** The tool's script, relative to the repo when possible. */
  tool: string;
  account: string;
  target: string;
  /** ISO start time. */
  startedAt: string;
}

export interface Self { pid: number; side: Side; host: string }

/** Heartbeat period, and how old a heartbeat may get before the lock is stale (long synchronous work must fit). */
export const HEARTBEAT_EVERY_MS = 15_000;
export const HEARTBEAT_STALE_MS = 5 * 60_000;
/** No claim outlives this, heartbeat or not. */
export const MAX_AGE_MS = 24 * 3600_000;
/** An unreadable lock (a holder caught between creating and writing it) is only stale after this long. */
export const UNREADABLE_GRACE_MS = 10_000;
/** Exit code of a tool refused a locked account (EX_TEMPFAIL), and of a perf account missing its one-time setup (EX_CONFIG). */
export const ACCOUNT_LOCKED_EXIT = 75;
export const ACCOUNT_SETUP_EXIT = 78;
/** AC_ACCOUNT_WAIT is capped here. */
export const MAX_WAIT_SEC = 600;

/** A lock file's text as a Holder, or null when it is not one (empty, partly written, foreign). */
export function parseHolder(text: string): Holder | null {
  let o: unknown;
  try { o = JSON.parse(text); } catch { return null; }
  if (!o || typeof o !== 'object') return null;
  const h = o as Record<string, unknown>;
  if (h.v !== 1 || typeof h.nonce !== 'string' || typeof h.pid !== 'number' || !Number.isInteger(h.pid) || h.pid <= 0
    || typeof h.side !== 'string' || typeof h.host !== 'string' || typeof h.tool !== 'string'
    || typeof h.account !== 'string' || typeof h.target !== 'string' || typeof h.startedAt !== 'string'
    || !Number.isFinite(Date.parse(h.startedAt))) return null;
  return h as unknown as Holder;
}

/** "pid 4432 (wsl) tools/hitch-probe.ts since 2026-12-01T15:43:03Z". */
export function formatHolder(h: Holder): string {
  return `pid ${h.pid} (${h.side}${h.host ? ` on ${h.host}` : ''}) ${h.tool} since ${h.startedAt.replace(/\.\d{3}Z$/, 'Z')}`;
}

/**
 * Why an existing lock is stale, or null when it must be honoured. `heartbeatMs` is the file's mtime.
 * `pidAlive` is only asked about a holder on this side of this host.
 */
export function staleReason(holder: Holder | null, heartbeatMs: number, nowMs: number, self: Self, pidAlive: (pid: number) => boolean): string | null {
  const beatAge = nowMs - heartbeatMs;
  if (!holder) return beatAge > UNREADABLE_GRACE_MS ? `unreadable lock file, last written ${Math.round(beatAge / 1000)} s ago` : null;
  if (beatAge > HEARTBEAT_STALE_MS) return `no heartbeat for ${Math.round(beatAge / 1000)} s (bound ${HEARTBEAT_STALE_MS / 1000} s)`;
  const age = nowMs - Date.parse(holder.startedAt);
  if (age > MAX_AGE_MS) return `started ${(age / 3600_000).toFixed(1)} h ago (bound ${MAX_AGE_MS / 3600_000} h)`;
  if (holder.side === self.side && holder.host === self.host && holder.pid !== self.pid && !pidAlive(holder.pid)) return `holder pid ${holder.pid} is gone`;
  return null;
}

export type ClaimDecision =
  | { kind: 'free' }
  | { kind: 'stale'; reason: string }
  | { kind: 'held'; holder: Holder | null };

/** What to do about the lock file found on disk (null = none). */
export function decideClaim(existing: { holder: Holder | null; mtimeMs: number } | null, self: Self, nowMs: number, pidAlive: (pid: number) => boolean): ClaimDecision {
  if (!existing) return { kind: 'free' };
  const reason = staleReason(existing.holder, existing.mtimeMs, nowMs, self, pidAlive);
  return reason ? { kind: 'stale', reason } : { kind: 'held', holder: existing.holder };
}

/** The one-line refusal. */
export function refusalLine(account: string, target: string, holder: Holder | null, lockPath: string): string {
  const who = holder ? formatHolder(holder) : 'a holder whose lock file is still being written';
  return `account-lock: account '${account}' on ${target} is in use by ${who}; not logging in (it would drop that session). `
    + `Use another account (AC_ACCOUNT=<name>) or wait for it (AC_ACCOUNT_WAIT=<seconds>, at most ${MAX_WAIT_SEC}). Lock: ${lockPath}`;
}

/** AC_ACCOUNT_WAIT as whole seconds (0 when unset), or an error. */
export function parseWaitSec(raw: string | undefined): { sec: number; error?: string } {
  if (raw === undefined || raw === '') return { sec: 0 };
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return { sec: 0, error: `AC_ACCOUNT_WAIT must be a number of seconds >= 0 (got '${raw}')` };
  return { sec: Math.min(Math.round(n), MAX_WAIT_SEC) };
}

/** Whether a pid is alive on this side (EPERM = alive but not ours). */
export function pidAliveHere(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

// -- File IO ---------------------------------------------------------------

/** The lock file on disk: its raw text, parsed holder and mtime; null when there is none. */
export function readLock(path: string): { raw: string; holder: Holder | null; mtimeMs: number } | null {
  try {
    const mtimeMs = statSync(path).mtimeMs;
    const raw = readFileSync(path, 'utf8');
    return { raw, holder: parseHolder(raw), mtimeMs };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/**
 * Remove a stale lock without removing a fresh one that replaced it in between: rename it aside, and if the
 * renamed file is not the one judged stale, put it back (no-clobber) and report that it was not broken.
 */
export function breakStaleLock(path: string, judged: string): boolean {
  const tomb = `${path}.broken-${process.pid}-${randomUUID()}`;
  try { renameSync(path, tomb); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return true; throw e; }
  let raw = '';
  try { raw = readFileSync(tomb, 'utf8'); } catch { /* gone: treat as broken */ }
  if (raw !== judged) {
    try { writeFileSync(path, raw, { flag: 'wx' }); } catch { /* a newer lock is already there: it wins */ }
    try { unlinkSync(tomb); } catch { /* ignore */ }
    return false;
  }
  try { unlinkSync(tomb); } catch { /* ignore */ }
  return true;
}

export type TryClaimResult =
  | { ok: true; broke: string[] }
  | { ok: false; holder: Holder | null; broke: string[] };

/** One attempt: create the lock, or report who holds it, breaking stale locks on the way. */
export function tryClaimOnce(path: string, holder: Holder, self: Self, nowMs: () => number, pidAlive: (pid: number) => boolean): TryClaimResult {
  const broke: string[] = [];
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const fd = openSync(path, 'wx');
      try { writeSync(fd, JSON.stringify(holder)); } finally { closeSync(fd); }
      return { ok: true, broke };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    const existing = readLock(path);
    const d = decideClaim(existing, self, nowMs(), pidAlive);
    if (d.kind === 'free') continue;
    if (d.kind === 'held') return { ok: false, holder: d.holder, broke };
    const was = existing?.holder ? formatHolder(existing.holder) : 'unknown holder';
    if (breakStaleLock(path, existing!.raw)) broke.push(`account-lock: broke a stale lock on '${holder.account}' (${was}): ${d.reason}`);
  }
  const last = readLock(path);
  return { ok: false, holder: last?.holder ?? null, broke };
}

/** Release a claim: delete the file only when it is still this claim's. */
export function releaseLock(path: string, nonce: string): void {
  const cur = readLock(path);
  if (cur?.holder?.nonce === nonce) { try { unlinkSync(path); } catch { /* already gone */ } }
}

/** Refresh the heartbeat; false when the file is no longer this claim's (someone broke it). */
export function heartbeat(path: string, nonce: string, nowMs: number): boolean {
  const cur = readLock(path);
  if (cur?.holder?.nonce !== nonce) return false;
  const t = new Date(nowMs);
  try { utimesSync(path, t, t); return true; } catch { return false; }
}

// -- Process-level claims --------------------------------------------------

export class AccountLockedError extends Error {
  // A plain field, not a constructor parameter property: Node's type stripping (a Windows node running this file
  // directly) rejects parameter properties.
  readonly holder: Holder | null;
  constructor(message: string, holder: Holder | null) { super(message); this.holder = holder; }
}

export interface ClaimOptions {
  account: string;
  target: string;
  tool: string;
  /** Lock directory (default: lockDirFor this side). */
  dir?: string;
  /** Seconds to wait for a held lock (default: AC_ACCOUNT_WAIT). */
  waitSec?: number;
  log?: (line: string) => void;
}

export interface AccountClaim { path: string; account: string; target: string; release(): void }

interface Held { holder: Holder; path: string; count: number; timer: ReturnType<typeof setInterval> }
const HELD = new Map<string, Held>();
let hooksInstalled = false;

function readProcVersion(): string | null {
  try { return readFileSync('/proc/version', 'utf8'); } catch { return null; }
}

export function thisSide(): Side {
  return sideOf(process.platform, process.env, process.platform === 'linux' ? readProcVersion() : null);
}

export function defaultLockDir(): { dir: string; sharedAcrossWslAndWindows: boolean } {
  return lockDirFor(thisSide(), process.env, tmpdir());
}

function releaseAllNow(): void {
  for (const h of HELD.values()) { clearInterval(h.timer); releaseLock(h.path, h.holder.nonce); }
  HELD.clear();
}

function installHooks(): void {
  if (hooksInstalled) return;
  hooksInstalled = true;
  process.on('exit', releaseAllNow);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    const onSig = (): void => {
      releaseAllNow();
      // Only ours: keep the default (terminate) behaviour. With other listeners the tool owns its shutdown.
      if (process.listenerCount(sig) === 1) { process.removeListener(sig, onSig); process.kill(process.pid, sig); }
    };
    try { process.on(sig, onSig); } catch { /* signal not supported here (SIGHUP on Windows) */ }
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Claim (target, account) for this process, waiting up to `waitSec` for a holder to let go. Reentrant within a
 * process (a tool that logs the same account in twice on purpose, or relogs). Throws AccountLockedError with the
 * one-line refusal when the account stays held.
 */
export async function claimAccount(opts: ClaimOptions): Promise<AccountClaim> {
  const log = opts.log ?? ((s: string) => console.error(s));
  const dir = opts.dir ?? defaultLockDir().dir;
  const path = join(dir, lockFileName(opts.target, opts.account));
  const held = HELD.get(path);
  let released = false;
  const handle = (h: Held): AccountClaim => ({
    path, account: opts.account, target: opts.target,
    release() {
      if (released) return;
      released = true;
      h.count--;
      if (h.count <= 0) { clearInterval(h.timer); HELD.delete(path); releaseLock(path, h.holder.nonce); }
    },
  });
  if (held) { held.count++; return handle(held); }
  mkdirSync(dir, { recursive: true });
  const self: Self = { pid: process.pid, side: thisSide(), host: hostname() };
  const holder: Holder = {
    v: 1, nonce: randomUUID(), pid: self.pid, side: self.side, host: self.host,
    tool: opts.tool, account: opts.account, target: opts.target, startedAt: new Date().toISOString(),
  };
  const waitSec = opts.waitSec ?? 0;
  const deadline = Date.now() + waitSec * 1000;
  let announced = false;
  for (;;) {
    const r = tryClaimOnce(path, holder, self, Date.now, pidAliveHere);
    for (const line of r.broke) log(line);
    if (r.ok) break;
    if (Date.now() >= deadline) throw new AccountLockedError(refusalLine(opts.account, opts.target, r.holder, path), r.holder);
    if (!announced) { log(`account-lock: '${opts.account}' on ${opts.target} is held by ${r.holder ? formatHolder(r.holder) : 'another tool'}; waiting up to ${waitSec} s (AC_ACCOUNT_WAIT)`); announced = true; }
    await sleep(2000);
  }
  installHooks();
  const h: Held = { holder, path, count: 1, timer: setInterval(() => {
    if (!heartbeat(path, holder.nonce, Date.now())) { log(`account-lock: the lock on '${opts.account}' is no longer this process's (broken as stale?); another tool may log in on it`); clearInterval(h.timer); }
  }, HEARTBEAT_EVERY_MS) };
  h.timer.unref?.();
  HELD.set(path, h);
  return handle(h);
}

/** Test hook: forget in-process claims without touching files. */
export function __resetForTests(): void {
  for (const h of HELD.values()) clearInterval(h.timer);
  HELD.clear();
}
