/**
 * scheduler-grant - recognise a "grant" from an external scheduler that already holds this tool's locks.
 *
 * A job such a scheduler runs gets two hints in its environment: SIM_GRANT=<job>.<token> and SIM_GRANT_FILE=<path to a JSON file>.
 * The file says which live-stack lock, which vitest lock and which accounts the scheduler already holds on the job's behalf, so a live tool must not
 * take them a second time (runLive skips its own live-stack and vitest locks; claimAccount leaves the scheduler's account lock file alone).
 *
 * The environment is only a hint. A shell that still has the variables exported after its job ended must get today's behaviour, so a grant counts
 * only while ALL of these hold: both variables are set; the file parses with v === 1 and well-typed fields; SIM_GRANT === job + '.' + token and the
 * token is 32 hex characters; expires_at is in the future; manager_pid is an integer above 1 and alive.
 *
 * Covering the live locks further needs proof that they are really held right now (grantHoldsLiveLocks): grant.live_lock is the lock file the tool
 * would take and a flock on it is held in the mode the class holds it (batch and soak hold it SHARED: held, and nobody holds it exclusively;
 * an exclusive job holds it exclusively); for class exclusive, grant.vitest_lock is the vitest lock directory the tool would take and its owner.json names
 * manager_pid. Covering an account needs the account in grant.accounts and the lock file on disk to carry grant === job and pid === manager_pid.
 *
 * With neither variable set nothing here does any IO: no file read, no spawn, no log. Anything unproven means the caller takes today's locked path;
 * never unlocked on a guess.
 *
 * Every function takes its environment and its IO as injectable deps, so a test never touches the real locks.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

/** How the scheduler holds the live lock for a class: batch and soak hold it shared, exclusive holds it exclusively. */
export type HoldMode = 'shared' | 'exclusive';
export type GrantClass = 'batch' | 'exclusive' | 'soak';

/** The fields of a grant file this code reads; any other field is ignored. */
export interface SchedulerGrant {
  v: 1;
  job: string;
  token: string;
  class: GrantClass;
  accounts: string[];
  manager_pid: number;
  live_lock: string | null;
  vitest_lock: string | null;
  expires_at: string;
}

export interface GrantDeps {
  /** Read a file as UTF-8 text; throws when it cannot. */
  readFile?: (path: string) => string;
  /** Epoch milliseconds. */
  now?: () => number;
  pidAlive?: (pid: number) => boolean;
  /**
   * True when the flock on this file is held right now in the mode the grant's class holds it: 'shared' (batch and soak: held, and nobody holds it
   * exclusively) or 'exclusive' (held exclusively). Default: the file exists and the two probes below give the held-in-that-mode answers (never creates the file).
   */
  flockHeld?: (file: string, mode: HoldMode) => boolean;
}

export type GrantResult = { grant: SchedulerGrant } | { grant: null; problem: string | null };

const CLASSES: readonly string[] = ['batch', 'exclusive', 'soak'];
const TOKEN_RE = /^[0-9a-f]{32}$/i;

function defaultPidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}
/**
 * Two non-blocking probes, `flock -n <file> true` (exclusive) and `flock -n -s <file> true` (shared): exit 0 means the probe got the lock (and let it go at
 * once), exit 1 means it could not. Free: 0,0. Held shared: 1,0. Held exclusive: 1,1 [obs flock 2.41.3]. 'shared' needs 1,0 and 'exclusive' needs 1,1;
 * every other outcome (free, flock missing, a spawn error, a timeout, another exit code) is "not proven held in that mode".
 */
function defaultFlockHeld(file: string, mode: HoldMode): boolean {
  if (!existsSync(file)) return false;
  const probe = (args: string[]): number | null => spawnSync('flock', args, { stdio: 'ignore', timeout: 10_000 }).status;
  if (probe(['-n', file, 'true']) !== 1) return false;
  return probe(['-n', '-s', file, 'true']) === (mode === 'shared' ? 0 : 1);
}
const defaultRead = (p: string): string => readFileSync(p, 'utf8');

/** A variable counts as set when it is not empty: `SIM_GRANT= tool` is no grant. */
const isSet = (v: string | undefined): v is string => v !== undefined && v.trim() !== '';

/** The grant the environment names, or why it is not usable. `problem` is null only when neither variable is set (and then nothing was read). */
export function readSchedulerGrant(env: NodeJS.ProcessEnv = process.env, deps: GrantDeps = {}): GrantResult {
  const token = env.SIM_GRANT;
  const file = env.SIM_GRANT_FILE;
  if (!isSet(token) && !isSet(file)) return { grant: null, problem: null };
  if (!isSet(token)) return { grant: null, problem: 'only SIM_GRANT_FILE is set' };
  if (!isSet(file)) return { grant: null, problem: 'only SIM_GRANT is set' };
  const readFile = deps.readFile ?? defaultRead;
  const now = deps.now ?? Date.now;
  const pidAlive = deps.pidAlive ?? defaultPidAlive;
  let o: unknown;
  try { o = JSON.parse(readFile(file)); } catch (e) { return { grant: null, problem: `grant file ${file} unreadable: ${(e as Error).message}` }; }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return { grant: null, problem: `grant file ${file} is not a JSON object` };
  const g = o as Record<string, unknown>;
  if (g.v !== 1) return { grant: null, problem: `grant file version ${String(g.v)} is not 1` };
  const strOrNull = (x: unknown): boolean => x === null || typeof x === 'string';
  if (typeof g.job !== 'string' || g.job === '' || typeof g.token !== 'string' || !CLASSES.includes(g.class as string)
    || !Array.isArray(g.accounts) || !g.accounts.every((a) => typeof a === 'string')
    || typeof g.manager_pid !== 'number' || !Number.isInteger(g.manager_pid) || g.manager_pid <= 1
    || !strOrNull(g.live_lock) || !strOrNull(g.vitest_lock)
    || typeof g.expires_at !== 'string') return { grant: null, problem: 'grant file is malformed' };
  const grant = g as unknown as SchedulerGrant;
  if (!TOKEN_RE.test(grant.token)) return { grant: null, problem: 'grant token is not 32 hex characters' };
  if (token !== `${grant.job}.${grant.token}`) return { grant: null, problem: 'SIM_GRANT does not match the grant file' };
  const expires = Date.parse(grant.expires_at);
  if (!Number.isFinite(expires)) return { grant: null, problem: `grant expires_at '${grant.expires_at}' is not a date` };
  if (expires <= now()) return { grant: null, problem: `grant for job ${grant.job} expired at ${grant.expires_at}` };
  if (!pidAlive(grant.manager_pid)) return { grant: null, problem: `grant for job ${grant.job}: scheduler pid ${grant.manager_pid} is not alive` };
  return { grant };
}

/**
 * null when the (already valid) grant demonstrably covers the live locks this tool would take, else why not.
 * Every class: grant.live_lock is `flockFile` and a flock on it is held in the class's mode (shared for batch and soak, exclusive for exclusive). Class exclusive also: grant.vitest_lock is `vitestDir` and `<vitestDir>/owner.json`
 * names manager_pid.
 */
export function grantHoldsLiveLocks(grant: SchedulerGrant, flockFile: string, vitestDir: string, deps: GrantDeps = {}): string | null {
  if (grant.live_lock !== flockFile) return `grant live_lock ${grant.live_lock ?? 'null'} is not ${flockFile}`;
  const mode: HoldMode = grant.class === 'exclusive' ? 'exclusive' : 'shared';
  if (!(deps.flockHeld ?? defaultFlockHeld)(flockFile, mode)) return `lock ${flockFile} is not held ${mode === 'shared' ? 'shared' : 'exclusively'}`;
  if (grant.class !== 'exclusive') return null;
  if (grant.vitest_lock !== vitestDir) return `grant vitest_lock ${grant.vitest_lock ?? 'null'} is not ${vitestDir}`;
  const owner = `${vitestDir}/owner.json`;
  let pid: unknown;
  try { pid = (JSON.parse((deps.readFile ?? defaultRead)(owner)) as { pid?: unknown } | null)?.pid; } catch { return `no readable vitest lock owner ${owner}`; }
  if (pid !== grant.manager_pid) return `vitest lock owner ${owner} names pid ${String(pid)}, not the scheduler pid ${grant.manager_pid}`;
  return null;
}

/**
 * True when the (already valid) grant lists `account` (case-insensitive) and the account lock file on disk (`lockFileJson`, the parsed file, or null
 * when it is absent or unreadable) carries grant === grant.job and pid === grant.manager_pid.
 */
export function grantCoversAccount(grant: SchedulerGrant, account: string, lockFileJson: unknown): boolean {
  if (!lockFileJson || typeof lockFileJson !== 'object') return false;
  const f = lockFileJson as { grant?: unknown; pid?: unknown };
  const want = account.toLowerCase();
  return grant.accounts.some((a) => a.toLowerCase() === want) && f.grant === grant.job && f.pid === grant.manager_pid;
}
