/**
 * sim-grant - recognise a "grant" handed out by the central sim manager (altpc repo, src/grant.js writes it).
 *
 * A job the manager runs gets SIM_GRANT=<job>.<token> and SIM_GRANT_FILE=<path to <job>.json> in its environment. The file says which
 * live-stack lock and which accounts the manager already holds on the job's behalf, so a live tool must not take them a second time
 * (runLive skips its own live-stack and vitest locks; claimAccount leaves the manager's account lock file alone).
 *
 * The environment is only a hint. A shell that still has SIM_GRANT exported after its job ended must get today's behaviour, so a grant
 * counts only while ALL of these hold: both variables are set; the file parses with v === 1; SIM_GRANT === job + '.' + token; expires_at is in
 * the future; manager_pid is alive. Covering the live lock further needs class 'exclusive', live_lock === the lock file the tool would take,
 * and the sidecar `<lock file>.holder` naming manager_pid: the tool skips its own lock only when the manager demonstrably holds it.
 * Covering an account further needs the account in grant.accounts and the manager's lock file on disk to carry `grant === grant.job`.
 *
 * Every function takes its environment and its IO as injectable deps, so a test never touches the real locks.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

export interface SimGrant {
  v: 1;
  job: string;
  token: string;
  class: 'batch' | 'exclusive' | 'soak';
  machine: string;
  accounts: string[];
  manager_pid: number;
  live_lock: string | null;
  vitest_lock: string | null;
  granted_at: string;
  expires_at: string;
}

export interface SimGrantDeps {
  /** Read a file as UTF-8 text; throws when it cannot. */
  readFile?: (path: string) => string;
  /** Epoch milliseconds. */
  now?: () => number;
  pidAlive?: (pid: number) => boolean;
  /** True when somebody holds the flock on this file right now. Default: `flock -n <file> true` exits 1 (never creates the file). */
  flockHeld?: (file: string) => boolean;
}

export type SimGrantResult = { grant: SimGrant } | { grant: null; problem: string | null };

const CLASSES = ['batch', 'exclusive', 'soak'];

function defaultPidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}
function defaultFlockHeld(file: string): boolean {
  if (!existsSync(file)) return false;
  return spawnSync('flock', ['-n', file, 'true'], { stdio: 'ignore' }).status === 1;
}
const defaultRead = (p: string): string => readFileSync(p, 'utf8');

/** The grant the environment names, or why it is not usable. `problem` is null only when neither SIM_GRANT nor SIM_GRANT_FILE is set. */
export function readSimGrant(env: NodeJS.ProcessEnv = process.env, deps: SimGrantDeps = {}): SimGrantResult {
  const readFile = deps.readFile ?? defaultRead;
  const now = deps.now ?? Date.now;
  const pidAlive = deps.pidAlive ?? defaultPidAlive;
  const token = env.SIM_GRANT;
  const file = env.SIM_GRANT_FILE;
  if (token === undefined && file === undefined) return { grant: null, problem: null };
  if (token === undefined) return { grant: null, problem: 'only SIM_GRANT_FILE is set' };
  if (file === undefined) return { grant: null, problem: 'only SIM_GRANT is set' };
  let o: unknown;
  try { o = JSON.parse(readFile(file)); } catch (e) { return { grant: null, problem: `grant file ${file} unreadable: ${(e as Error).message}` }; }
  if (!o || typeof o !== 'object') return { grant: null, problem: `grant file ${file} is not a JSON object` };
  const g = o as Record<string, unknown>;
  if (g.v !== 1) return { grant: null, problem: `grant file version ${String(g.v)} is not 1` };
  const lockOrNull = (x: unknown): boolean => x === null || typeof x === 'string';
  if (typeof g.job !== 'string' || typeof g.token !== 'string' || typeof g.machine !== 'string' || !CLASSES.includes(g.class as string)
    || !Array.isArray(g.accounts) || !g.accounts.every((a) => typeof a === 'string')
    || typeof g.manager_pid !== 'number' || !Number.isInteger(g.manager_pid) || g.manager_pid <= 0
    || !lockOrNull(g.live_lock) || !lockOrNull(g.vitest_lock)
    || typeof g.granted_at !== 'string' || typeof g.expires_at !== 'string') return { grant: null, problem: 'grant file is malformed' };
  const grant = g as unknown as SimGrant;
  if (token !== `${grant.job}.${grant.token}`) return { grant: null, problem: 'SIM_GRANT does not match the grant file' };
  const expires = Date.parse(grant.expires_at);
  if (!Number.isFinite(expires)) return { grant: null, problem: `grant expires_at '${grant.expires_at}' is not a date` };
  if (expires <= now()) return { grant: null, problem: `grant for job ${grant.job} expired at ${grant.expires_at}` };
  if (!pidAlive(grant.manager_pid)) return { grant: null, problem: `grant for job ${grant.job}: manager pid ${grant.manager_pid} is not alive` };
  return { grant };
}

/** null when the (already valid) grant covers the live-stack lock `flockFile`, else why not. */
export function grantCoversLiveLock(grant: SimGrant, flockFile: string, deps: SimGrantDeps = {}): string | null {
  const readFile = deps.readFile ?? defaultRead;
  if (grant.class !== 'exclusive') return `grant class is ${grant.class}, not exclusive`;
  if (grant.live_lock !== flockFile) return `grant live_lock ${grant.live_lock ?? 'null'} is not ${flockFile}`;
  const sidecar = `${flockFile}.holder`;
  let pid: unknown;
  try { pid = (JSON.parse(readFile(sidecar)) as { pid?: unknown } | null)?.pid; } catch { return `no readable lock sidecar ${sidecar}`; }
  if (pid !== grant.manager_pid) return `lock sidecar ${sidecar} names pid ${String(pid)}, not the manager pid ${grant.manager_pid}`;
  if (!(deps.flockHeld ?? defaultFlockHeld)(flockFile)) return `lock ${flockFile} is not held`;
  return null;
}

/** null when the (already valid) grant covers the vitest machine lock directory `vitestLockDir`, else why not: grant.vitest_lock is that directory and its owner.json names the manager pid. */
export function grantCoversVitestLock(grant: SimGrant, vitestLockDir: string, deps: SimGrantDeps = {}): string | null {
  const readFile = deps.readFile ?? defaultRead;
  if (grant.vitest_lock !== vitestLockDir) return `grant vitest_lock ${grant.vitest_lock ?? 'null'} is not ${vitestLockDir}`;
  const owner = `${vitestLockDir}/owner.json`;
  let pid: unknown;
  try { pid = (JSON.parse(readFile(owner)) as { pid?: unknown } | null)?.pid; } catch { return `no readable vitest lock owner ${owner}`; }
  if (pid !== grant.manager_pid) return `vitest lock owner ${owner} names pid ${String(pid)}, not the manager pid ${grant.manager_pid}`;
  return null;
}

/** True when the (already valid) grant lists `account` and the account lock file on disk (`lockHolder`, the parsed file, or null when absent) carries grant === grant.job and pid === grant.manager_pid. */
export function grantCoversAccount(grant: SimGrant, account: string, lockHolder: { grant?: unknown; pid?: unknown } | null): boolean {
  if (!lockHolder || typeof lockHolder !== 'object') return false;
  return grant.accounts.includes(account.toLowerCase()) && lockHolder.grant === grant.job && lockHolder.pid === grant.manager_pid;
}
