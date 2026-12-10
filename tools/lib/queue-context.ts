/**
 * queue-context - what a live perf tool knows about the scheduler run it is inside, for messages and for the two places that must behave differently there.
 *
 * A job a scheduler runs gets SIM_GRANT / SIM_GRANT_FILE (tools/lib/scheduler-grant.ts), plus SIM_JOB and SIM_MACHINE, AC_ATTACH (the scheduler's own muted browser),
 * AC_ACCOUNT / AC_PASSWORD (the account the scheduler picked for this machine) and AC_BASE / AC_BRIDGE (its page and bridge). `queueContext` answers "is this run inside
 * such a job?" from a VALID grant only (a stale SIM_* left in a shell is not a queue run), with no IO when no SIM_* variable is set.
 *
 * Nothing here names a machine, an account or a path: every name comes from the environment at run time.
 *
 * Two behaviours depend on it:
 *  - `queueStaffRefusal`: the refusal text for an account that is not staff. The account was chosen by the scheduler, not by the person reading the log, so
 *    "set it in the ACE console" alone is not enough: the text names the job, the machine and the account, and says it is the account's setup (exit ACCOUNT_SETUP_EXIT).
 *  - `queueCharacterName`: the character a queue run creates on an account that has none (the scheduler's accounts are not seeded with a character).
 */
import { readSchedulerGrant, type GrantDeps } from './scheduler-grant.ts';

export interface QueueContext {
  job: string;
  /** The machine the scheduler ran the job on (SIM_MACHINE), or null when the environment does not say. */
  machine: string | null;
  cls: 'batch' | 'exclusive' | 'soak';
}

/** The scheduler job this process runs inside, or null (no SIM_* variable, or a grant that is not valid right now). A problem with a PRESENT grant is logged once by runLive, not here. */
export function queueContext(env: NodeJS.ProcessEnv = process.env, deps: GrantDeps = {}): QueueContext | null {
  if (!env.SIM_GRANT && !env.SIM_GRANT_FILE) return null;
  const g = readSchedulerGrant(env, deps);
  if (!g.grant) return null;
  return { job: g.grant.job, machine: env.SIM_MACHINE && env.SIM_MACHINE.trim() !== '' ? env.SIM_MACHINE : null, cls: g.grant.class };
}

/** `job <id> on <machine>`, for a log line. */
export function describeQueue(q: QueueContext): string {
  return `queue job ${q.job}${q.machine ? ` on ${q.machine}` : ''} (${q.cls})`;
}

/**
 * The refusal for an account that is not Developer or Admin, inside a queue job. The first line carries a fixed `queue-account-refused: reason=not-staff` marker so a
 * reader of `sim` output (or a script grepping it) sees the cause without parsing prose; the exit code is ACCOUNT_SETUP_EXIT (78), which no other perf-lab outcome uses.
 */
export function queueStaffRefusal(account: string, q: QueueContext): string {
  return `queue-account-refused: reason=not-staff account=${account} machine=${q.machine ?? 'unknown'} job=${q.job}\n`
    + `account-setup: the ${describeQueue(q)} logged in as '${account}', which is not Developer or Admin on the game server, so every admin command the scenario needs `
    + `(@teleloc, @telerealm, @attackable, @createliveops) would be ignored without a reply. Nothing ran. This is the account's setup, not the tool's: the server's owner raises it `
    + `once in the ACE server console (set-accountaccess ${account} 4; an account that does not exist yet: accountcreate ${account} <password> 4). Exit 78 means exactly this.`;
}

/**
 * The refusal for a login the game server rejected before the world (a wrong password for the account the queue gave the job), inside a queue job: the same exit code as
 * a non-staff account (ACCOUNT_SETUP_EXIT, 78: the account's setup, not the tool) with its own `reason=login-refused` marker. `why` is the server's text, cut and one line.
 */
export function queueLoginRefusal(account: string, q: QueueContext, why: string, passwordSet = true): string {
  return `queue-account-refused: reason=login-refused account=${account} machine=${q.machine ?? 'unknown'} job=${q.job}\n`
    + `account-setup: the ${describeQueue(q)} could not log in as '${account}': the game server refused it before the world (${why.replace(/\s+/g, ' ').slice(0, 200)}). Nothing ran. `
    + `${passwordSet ? 'The password the queue holds for this account does not match the server\'s' : 'The queue gave the job NO AC_PASSWORD, so the tool used the account name as the password, which the server rejected'}, or the account does not exist: an account-setup fix on the queue's side, not the tool's. Exit 78 means exactly this.`;
}

/** The console texts that mean the server refused the login before the world (the client's own AccountBoot dialog, and its diagnostic outcome). */
export const LOGIN_REFUSED_RE = /booted from Asheron's Call because the password|outcome":"login_refused/;

const DIGIT_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];

/**
 * The character name a queue run gives an account that has none: letters only (the names the server already holds for such accounts are two capitalised words),
 * built from the account name with digits spelled out so two accounts of one family ("name01", "name02") get different names, then " Bench". Pure.
 */
export function queueCharacterName(account: string): string {
  const letters = account.replace(/[^A-Za-z0-9]/g, '');
  const m = /^([A-Za-z]*)([0-9]*)$/.exec(letters);
  const head = (m?.[1] ?? letters.replace(/[0-9]/g, '')).toLowerCase();
  const tail = (m?.[2] ?? '').split('').map((d) => DIGIT_WORDS[Number(d)]).join('');
  const cap = (s: string): string => (s ? s[0]!.toUpperCase() + s.slice(1) : s);
  const words = [cap(head.length >= 3 ? head : 'Queue'), cap(tail), 'Bench'].filter(Boolean);
  return words.join(' ');
}
