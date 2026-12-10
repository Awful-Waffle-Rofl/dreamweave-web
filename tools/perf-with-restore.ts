/**
 * perf-with-restore - run one live perf command, then ALWAYS restore the character it may have changed, inside the same queue job.
 *
 *   npx tsx tools/perf-with-restore.ts --crowd <scenario> [--crowd <scenario>]... [--home <scenario>] [--tries 3] [--gap-s 20] [--budget-s N] [--restore-reserve-s 240] -- <command> [args...]
 *
 * Why it exists. A scenario's prep (`@attackable off`, `@god`, a realm switch, a spawned crowd and its ledger under ~/perf-lab/crowd) changes the character and the machine
 * the run happened on. Under a scheduler the next job may get another machine and another account, so a restore run as a SEPARATE job restores the wrong character
 * and finds no ledger. Run in the same job, the restore uses the same account, the same machine's ledger and the same GOD-OWED marker, and a failed run
 * (a gate refusal, a budget cut) cannot skip it. On the main PC with a hand-made wrapper the same shape is `cmd; rc=$?; restore; exit $rc`: this is that, with the exit-code rule below.
 *
 * Order: run <command> (stdout and stderr pass through, the environment is inherited untouched), then `perf-crowd-restore --crowd <each> --restore --home <h>`, retried `--tries` times
 * `--gap-s` seconds apart until it exits 0, but only while it exits a transient code (RETRYABLE_RESTORE_CODES: 2, 3, 10, 75); any other code ends the loop at once. A scenario that changed nothing (no spawn, realm or prep) is skipped by perf-crowd-restore itself, so any scenario name is safe here.
 * SIGTERM / SIGINT are forwarded to the command, which is waited for, and the restore still runs (it cannot if the scheduler follows the signal with a kill before the command ends).
 *
 * The queue ends a job with `timeout -k 30 <budget>`: at the budget everything gets SIGTERM and 30 s later SIGKILL, so a restore that only starts then is killed before it can log in.
 * To keep the restore inside the budget this tool stops the COMMAND itself earlier: `--budget-s N` (or the SIM_BUDGET_S environment variable, when the queue sets one) is the job's
 * budget in seconds, and the command is sent SIGTERM at N minus `--restore-reserve-s` (default 240 s, enough for the restore's login, cleanup and teleport home plus one retry), then SIGKILL
 * after 20 s. With no budget given there is no internal deadline (a log line says so), and the README's rule applies: leave the restore reserve in the job's own `--budget`.
 *
 * A command that exits 10 (the tool's preflight skipped it), 64 (usage), 75 (the account is held) or 78 (the account is not staff) never began a scenario, so no restore runs and the
 * command's code passes through. Any other code (including a failure or a kill) restores. A restore that exits 78 after the command ran is a FAILURE like any other non-zero code.
 * Exit code: the command's own code, UNLESS the restore never reached 0, which wins with EXIT_RESTORE_FAILED (79) and a RESTORE-FAILED line on stderr naming the scenarios and the
 * command's code (the character may still be god or unattackable, or in a density realm; run perf-crowd-restore by hand). A command killed by a signal exits 128 + the signal number.
 * 64 is bad arguments (nothing ran). 79 is used by no other perf tool (probe-indoor-shots and perf-compare use 4, perf-lab uses 4 for "already filed").
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXIT_RESTORE_FAILED = 79;
export const EXIT_USAGE = 64;
export const DEFAULT_TRIES = 3;
export const DEFAULT_GAP_S = 20;
/** Seconds kept for the restore inside the job's budget. */
export const DEFAULT_RESTORE_RESERVE_S = 240;
/** Set by withRestore in the command's environment: the `--crowd` scenario names it will restore, comma separated (empty = none named). Absent when the command runs without the wrapper. */
export const RESTORE_CROWDS_ENV = 'PERF_RESTORE_CROWDS';
/** Seconds the command gets between SIGTERM and SIGKILL at its deadline. */
export const KILL_GRACE_S = 20;
/**
 * Exit codes of a command that ended BEFORE it began a scenario, so nothing needs restoring and a restore login would only meet the same refusal: 10 (the tool's own preflight
 * skipped the run: retry later), 64 (bad arguments), 75 (the account is held by another tool) and 78 (the account is not staff, or the server refused its login). 2 is not here: it is also a mid-run error.
 */
/**
 * The restore exit codes worth another attempt: 2 (perf-crowd-restore's preflight could not run, or an uncaught error such as a login that never reached the world: a slow login or a
 * bridge probe that timed out on a shared server; its bad-invocation exits are 64, not 2), 3 (the restore ran but a removal, the realm read-back or the teleport home did not land: the
 * server may simply be slow), 10 (the tool's own preflight skipped it: a busy bridge or port clears) and 75 (the account is held by another tool for now). Everything else is
 * deterministic and a retry only repeats it, so it ends the loop at once: 64 (usage, an unknown scenario or flag, a bad override, a target that is not local), 78 (not staff, or the
 * login was refused), 1 and the like. Six runs on 2026-12-10 each retried an unknown-argument failure eight times (about 25 minutes of machine time).
 */
export const RETRYABLE_RESTORE_CODES: readonly number[] = [2, 3, 10, 75];
export const NOTHING_RAN_CODES: readonly number[] = [10, 64, 75, 78];

export interface WithRestoreOptions { crowds: string[]; home: string | null; tries: number; gapS: number; budgetS: number | null; reserveS: number; command: string[] }

/** The command's own deadline in ms from the job's start, or null when no budget is known. Throws when the budget leaves no room for the reserve. */
export function commandDeadlineMs(o: Pick<WithRestoreOptions, 'budgetS' | 'reserveS'>): number | null {
  if (o.budgetS === null) return null;
  if (o.budgetS <= o.reserveS) throw new Error(`the budget (${o.budgetS} s) leaves no room for the restore reserve (${o.reserveS} s): raise the job's --budget or lower --restore-reserve-s`);
  return (o.budgetS - o.reserveS) * 1000;
}

/** Parse argv (everything before the first `--` is ours, everything after is the command). Throws a one-line message on bad input. */
export function parseWithRestoreArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): WithRestoreOptions {
  const cut = argv.indexOf('--');
  if (cut < 0 || cut === argv.length - 1) throw new Error('give the command after `--`');
  const own = argv.slice(0, cut), command = argv.slice(cut + 1);
  const crowds: string[] = [];
  let home: string | null = null, tries = DEFAULT_TRIES, gapS = DEFAULT_GAP_S, budgetS: number | null = null, reserveS = DEFAULT_RESTORE_RESERVE_S;
  const envBudget = (env.SIM_BUDGET_S ?? '').trim();
  if (envBudget !== '') { if (!/^\d+$/.test(envBudget) || Number(envBudget) < 1) throw new Error(`SIM_BUDGET_S must be a whole number of seconds, got '${envBudget}'`); budgetS = Number(envBudget); }
  for (let i = 0; i < own.length; i++) {
    const a = own[i]!;
    if (!['--crowd', '--home', '--tries', '--gap-s', '--budget-s', '--restore-reserve-s'].includes(a)) throw new Error(`unknown argument '${a}'`);
    const v = own[++i];
    if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
    if (a === '--crowd') crowds.push(v);
    else if (a === '--home') home = v;
    else {
      const n = Number(v);
      if (!/^\d+$/.test(v) || !Number.isInteger(n)) throw new Error(`${a} must be a whole number, got '${v}'`);
      if (a === '--tries') { if (n < 1 || n > 10) throw new Error('--tries must be 1 to 10'); tries = n; }
      else if (a === '--budget-s') { if (n < 1) throw new Error('--budget-s must be at least 1'); budgetS = n; }
      else if (a === '--restore-reserve-s') reserveS = n;
      else gapS = n;
    }
  }
  if (new Set(crowds).size !== crowds.length) throw new Error('--crowd names a scenario twice');
  const o = { crowds, home, tries, gapS, budgetS, reserveS, command };
  commandDeadlineMs(o); // a budget with no room for the reserve is a usage error now, not a surprise later
  return o;
}

/** The `perf-crowd-restore` arguments for these options. With no --crowd it is a marker/realm-only restore (`--restore` alone). */
export function restoreArgs(o: Pick<WithRestoreOptions, 'crowds' | 'home'>): string[] {
  return [...o.crowds.flatMap((c) => ['--crowd', c]), '--restore', ...(o.home ? ['--home', o.home] : [])];
}

export interface WithRestoreDeps {
  /** Runs the command, answers its exit code (128 + n for a signal). `deadlineMs`: stop it (SIGTERM, then SIGKILL) when it is still running after that many ms; null = no deadline. */
  runCommand: (command: string[], deadlineMs: number | null, env?: NodeJS.ProcessEnv) => Promise<number>;
  /** Runs one restore attempt with perf-crowd-restore's arguments, answers its exit code. */
  runRestore: (args: string[]) => Promise<number>;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
}

/** The whole flow; returns the process exit code. */
export async function withRestore(o: WithRestoreOptions, d: WithRestoreDeps): Promise<number> {
  const deadlineMs = commandDeadlineMs(o);
  if (deadlineMs === null) d.log('[perf-with-restore] no budget known (no --budget-s, no SIM_BUDGET_S): the command has no internal deadline; leave the restore reserve in the job\'s own budget');
  // The command is told which scenarios this wrapper will restore, so a multi-scenario tool (perf-steps) can refuse a list the restore would not cover.
  const cmdCode = await d.runCommand(o.command, deadlineMs, { [RESTORE_CROWDS_ENV]: o.crowds.join(',') });
  // The command never began a scenario: a restore would log in only to meet the same refusal, and its failure would hide the command's own, more useful, code.
  if (NOTHING_RAN_CODES.includes(cmdCode)) { d.log(`[perf-with-restore] the command exited ${cmdCode} (it ended before it began a scenario); nothing to restore`); return cmdCode; }
  d.log(`[perf-with-restore] the command exited ${cmdCode}; restoring${o.crowds.length ? ` (${o.crowds.join(', ')})` : ''}`);
  let restoreCode = -1;
  for (let attempt = 1; attempt <= o.tries; attempt++) {
    restoreCode = await d.runRestore(restoreArgs(o));
    if (restoreCode === 0) { d.log(`[perf-with-restore] restored (attempt ${attempt})`); return cmdCode; }
    d.log(`[perf-with-restore] restore attempt ${attempt} of ${o.tries} exited ${restoreCode}`);
    if (!RETRYABLE_RESTORE_CODES.includes(restoreCode)) { d.log(`[perf-with-restore] exit ${restoreCode} is not transient (usage, an unknown scenario or flag, a refused login): not retrying`); break; }
    if (attempt < o.tries) await d.sleep(o.gapS * 1000);
  }
  d.log(`[perf-with-restore] RESTORE-FAILED: perf-crowd-restore never reached 0 (last ${restoreCode}); the command's code was ${cmdCode}. The character may still be a god, unattackable or in a density realm: run perf-crowd-restore ${restoreArgs(o).join(' ')} by hand.`);
  return EXIT_RESTORE_FAILED;
}

/** Send a signal to the child's whole process group (it was spawned detached); falls back to the child alone. */
export function signalGroup(child: ChildProcess, sig: NodeJS.Signals): void {
  try { if (child.pid !== undefined) process.kill(-child.pid, sig); else child.kill(sig); } catch { try { child.kill(sig); } catch { /* already gone */ } }
}

/**
 * Spawn the command (stdio inherited) and wait for it. With a deadline, SIGTERM it when it is still running after `deadlineMs`, and SIGKILL it `KILL_GRACE_S` later; either way the
 * promise answers the exit code (128 + n for a signal, 127 when it cannot start). `onChild` hands the child out so the caller can forward its own signals to it.
 */
export function runCommandWithDeadline(command: string[], deadlineMs: number | null, onChild: (c: ChildProcess) => void = () => {}, log: (l: string) => void = () => {}, killGraceMs = KILL_GRACE_S * 1000, env?: NodeJS.ProcessEnv): Promise<number> {
  return new Promise<number>((res) => {
    // Its own process group (detached): `npx tsx tool.ts` is a chain (npx, node, the browser), and a signal to the direct child alone can leave the rest running.
    const child = spawn(command[0]!, command.slice(1), { stdio: 'inherit', detached: true, ...(env ? { env: { ...process.env, ...env } } : {}) });
    onChild(child);
    let term: NodeJS.Timeout | undefined, kill: NodeJS.Timeout | undefined;
    if (deadlineMs !== null) {
      term = setTimeout(() => {
        log(`[perf-with-restore] the command is still running at its deadline (${Math.round(deadlineMs / 1000)} s): SIGTERM, so the restore fits inside the job's budget`);
        signalGroup(child, 'SIGTERM');
        kill = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) signalGroup(child, 'SIGKILL'); }, killGraceMs);
      }, deadlineMs);
    }
    const done = (code: number): void => { if (term) clearTimeout(term); if (kill) clearTimeout(kill); res(code); };
    child.once('error', (e) => { console.error(`[perf-with-restore] cannot start '${command[0]}': ${e.message}`); done(127); });
    child.once('exit', (code, sig) => done(code ?? (sig ? 128 + (({ SIGINT: 2, SIGTERM: 15, SIGKILL: 9, SIGHUP: 1 } as Record<string, number>)[sig] ?? 0) : 1)));
  });
}

function realDeps(): WithRestoreDeps {
  let child: ChildProcess | null = null;
  const forward = (sig: NodeJS.Signals) => () => { if (child && child.exitCode === null && child.signalCode === null) signalGroup(child, sig); };
  process.on('SIGTERM', forward('SIGTERM'));
  process.on('SIGINT', forward('SIGINT'));
  const here = dirname(fileURLToPath(import.meta.url));
  return {
    runCommand: (command, deadlineMs, env) => {
      const r = runCommandWithDeadline(command, deadlineMs, (c) => { child = c; }, (l) => console.error(l), undefined, env);
      return r;
    },
    runRestore: async (args) => {
      const r = spawnSync('npx', ['tsx', join(here, 'perf-crowd-restore.ts'), ...args], { stdio: 'inherit', cwd: resolve(here, '..') });
      return r.status ?? 1;
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: (l) => console.error(l),
  };
}

async function main(): Promise<number> {
  let o: WithRestoreOptions;
  try { o = parseWithRestoreArgs(process.argv.slice(2)); } catch (e) {
    console.error(`perf-with-restore: ${(e as Error).message}\nusage: perf-with-restore --crowd <scenario>... [--home <scenario>] [--tries 3] [--gap-s 20] [--budget-s N] [--restore-reserve-s 240] -- <command> [args...]`);
    return EXIT_USAGE;
  }
  return withRestore(o, realDeps());
}

if (process.argv[1] && /perf-with-restore\.ts$/.test(process.argv[1])) main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(1); });
