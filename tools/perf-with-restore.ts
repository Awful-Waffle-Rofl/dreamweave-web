/**
 * perf-with-restore - run one live perf command, then ALWAYS restore the character it may have changed, inside the same queue job.
 *
 *   npx tsx tools/perf-with-restore.ts --crowd <scenario> [--crowd <scenario>]... [--home <scenario>] [--tries 3] [--gap-s 20] -- <command> [args...]
 *
 * Why it exists. A scenario's prep (`@attackable off`, `@god`, a realm switch, a spawned crowd and its ledger under ~/perf-lab/crowd) changes the character and the machine
 * the run happened on. Under a scheduler the next job may get another machine and another account, so a restore run as a SEPARATE job restores the wrong character
 * and finds no ledger. Run in the same job, the restore uses the same account, the same machine's ledger and the same GOD-OWED marker, and a failed run
 * (a gate refusal, a budget cut) cannot skip it. On the main PC with a hand-made wrapper the same shape is `cmd; rc=$?; restore; exit $rc`: this is that, with the exit-code rule below.
 *
 * Order: run <command> (stdout and stderr pass through, the environment is inherited untouched), then `perf-crowd-restore --crowd <each> --restore --home <h>`, retried `--tries` times
 * `--gap-s` seconds apart until it exits 0. A scenario that changed nothing (no spawn, realm or prep) is skipped by perf-crowd-restore itself, so any scenario name is safe here.
 * SIGTERM / SIGINT are forwarded to the command, which is waited for, and the restore still runs (it cannot if the scheduler follows the signal with a kill before the command ends).
 *
 * A command that exits 64 (usage) or 78 (the account is not staff) sent nothing to the game, so no restore runs; a restore that itself exits 78 is not retried.
 * Exit code: the command's own code, UNLESS the restore never reached 0, which wins with EXIT_RESTORE_FAILED (4) and a RESTORE-FAILED line on stderr naming the scenarios and the
 * command's code (the character may still be god or unattackable, or in a density realm; run perf-crowd-restore by hand). A command killed by a signal exits 128 + the signal number.
 * 64 is bad arguments (nothing ran).
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXIT_RESTORE_FAILED = 4;
export const EXIT_USAGE = 64;
export const DEFAULT_TRIES = 3;
export const DEFAULT_GAP_S = 20;
/** Bad arguments (EX_USAGE) and an account that is not staff (ACCOUNT_SETUP_EXIT): the command ended before it sent anything to the game, and a restore login would meet the same refusal. */
export const NOTHING_RAN_CODES: readonly number[] = [64, 78];

export interface WithRestoreOptions { crowds: string[]; home: string | null; tries: number; gapS: number; command: string[] }

/** Parse argv (everything before the first `--` is ours, everything after is the command). Throws a one-line message on bad input. */
export function parseWithRestoreArgs(argv: string[]): WithRestoreOptions {
  const cut = argv.indexOf('--');
  if (cut < 0 || cut === argv.length - 1) throw new Error('give the command after `--`');
  const own = argv.slice(0, cut), command = argv.slice(cut + 1);
  const crowds: string[] = [];
  let home: string | null = null, tries = DEFAULT_TRIES, gapS = DEFAULT_GAP_S;
  for (let i = 0; i < own.length; i++) {
    const a = own[i]!;
    if (!['--crowd', '--home', '--tries', '--gap-s'].includes(a)) throw new Error(`unknown argument '${a}'`);
    const v = own[++i];
    if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
    if (a === '--crowd') crowds.push(v);
    else if (a === '--home') home = v;
    else {
      const n = Number(v);
      if (!/^\d+$/.test(v) || !Number.isInteger(n)) throw new Error(`${a} must be a whole number, got '${v}'`);
      if (a === '--tries') { if (n < 1 || n > 10) throw new Error('--tries must be 1 to 10'); tries = n; } else gapS = n;
    }
  }
  if (new Set(crowds).size !== crowds.length) throw new Error('--crowd names a scenario twice');
  return { crowds, home, tries, gapS, command };
}

/** The `perf-crowd-restore` arguments for these options. With no --crowd it is a marker/realm-only restore (`--restore` alone). */
export function restoreArgs(o: Pick<WithRestoreOptions, 'crowds' | 'home'>): string[] {
  return [...o.crowds.flatMap((c) => ['--crowd', c]), '--restore', ...(o.home ? ['--home', o.home] : [])];
}

export interface WithRestoreDeps {
  /** Runs the command, answers its exit code (128 + n for a signal). */
  runCommand: (command: string[]) => Promise<number>;
  /** Runs one restore attempt with perf-crowd-restore's arguments, answers its exit code. */
  runRestore: (args: string[]) => Promise<number>;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
}

/** The whole flow; returns the process exit code. */
export async function withRestore(o: WithRestoreOptions, d: WithRestoreDeps): Promise<number> {
  const cmdCode = await d.runCommand(o.command);
  // Nothing was sent to the game: a restore would log in only to be refused the same way, and its failure would hide the command's own, more useful, code.
  if (NOTHING_RAN_CODES.includes(cmdCode)) { d.log(`[perf-with-restore] the command exited ${cmdCode} (it ended before sending anything to the game); nothing to restore`); return cmdCode; }
  d.log(`[perf-with-restore] the command exited ${cmdCode}; restoring${o.crowds.length ? ` (${o.crowds.join(', ')})` : ''}`);
  let restoreCode = -1;
  for (let attempt = 1; attempt <= o.tries; attempt++) {
    restoreCode = await d.runRestore(restoreArgs(o));
    // The account cannot send admin commands (ACCOUNT_SETUP_EXIT): the command could not have changed the character either, so there is nothing to restore and retrying cannot help.
    if (restoreCode === 78) { d.log(`[perf-with-restore] the restore login was refused as not staff (78); the command's changes, if any, could not have been made by this account`); return cmdCode; }
    if (restoreCode === 0) { d.log(`[perf-with-restore] restored (attempt ${attempt})`); return cmdCode; }
    d.log(`[perf-with-restore] restore attempt ${attempt} of ${o.tries} exited ${restoreCode}`);
    if (attempt < o.tries) await d.sleep(o.gapS * 1000);
  }
  d.log(`[perf-with-restore] RESTORE-FAILED: perf-crowd-restore never reached 0 (last ${restoreCode}); the command's code was ${cmdCode}. The character may still be a god, unattackable or in a density realm: run perf-crowd-restore ${restoreArgs(o).join(' ')} by hand.`);
  return EXIT_RESTORE_FAILED;
}

function realDeps(): WithRestoreDeps {
  let child: ChildProcess | null = null;
  const forward = (sig: NodeJS.Signals) => () => { if (child && child.exitCode === null && child.signalCode === null) child.kill(sig); };
  process.on('SIGTERM', forward('SIGTERM'));
  process.on('SIGINT', forward('SIGINT'));
  const here = dirname(fileURLToPath(import.meta.url));
  return {
    runCommand: (command) => new Promise<number>((res) => {
      child = spawn(command[0]!, command.slice(1), { stdio: 'inherit' });
      child.once('error', (e) => { console.error(`[perf-with-restore] cannot start '${command[0]}': ${e.message}`); res(127); });
      child.once('exit', (code, sig) => res(code ?? (sig ? 128 + (({ SIGINT: 2, SIGTERM: 15, SIGKILL: 9, SIGHUP: 1 } as Record<string, number>)[sig] ?? 0) : 1)));
    }),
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
    console.error(`perf-with-restore: ${(e as Error).message}\nusage: perf-with-restore --crowd <scenario>... [--home <scenario>] [--tries 3] [--gap-s 20] -- <command> [args...]`);
    return EXIT_USAGE;
  }
  return withRestore(o, realDeps());
}

if (process.argv[1] && /perf-with-restore\.ts$/.test(process.argv[1])) main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(1); });
