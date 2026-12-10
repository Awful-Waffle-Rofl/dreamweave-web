/**
 * perf-crowd-restore - leave the local world and the perf account as a perf run found them (the EXIT trap of the crowd matrix night step).
 *
 *   npx tsx tools/perf-crowd-restore.ts [--crowd <scenario>]... [--sweep] [--restore] [--home <scenario>] [--skip-unrestorable]
 *
 * One login (as the perf account, under runLive: the live-stack lock, then the preflight). For each `--crowd <scenario>`: enter the scenario (its realm, its
 * prep, its teleport; NO spawn), then remove the crowd its ledger lists (`--sweep`: every crowd-wcid dynamic object near the spot, as perf-world-reset does).
 * With `--restore`: send `@attackable on` and `@telerealm 0` and verify realm 0 from the `@realm` reply; `--home <scenario>` names the retail scenario whose
 * teleport is sent afterwards (default town-noon), because the crowd's coordinates may not exist in realm 0. A COMBAT scenario among the `--crowd`s (population.combat) also
 * sends `@ungod` first (tools/lib/combat-gate.ts COMBAT_RESTORE): its prep left the character in god mode.
 *
 * A `--crowd` scenario that changed nothing (no population.spawn, no population.fixed, no realm, no prep: a tent census, a plain standing pose) is always dropped
 * with a log line, never refused, and when no scenario is left and the only other work would be the restore of a run that touched nothing (and no GOD-OWED marker
 * is waiting), the tool exits 0 without logging in. A scenario with a prep or a realm but no spawn (nothing to remove) is not entered: only the restore below
 * applies (`@attackable on`, realm 0). `--skip-unrestorable` is still accepted and means the same as leaving it out: skipping is the only behaviour, so a wrapper's
 * EXIT step (or a queue job's second command) never leaves a RESTORE-FAILED marker for a probe scenario that has no population.
 *
 * Exit codes (the perf-lab convention): 0 everything asked for was done; 3 a crowd object is still listed, a scenario was not reached, or realm 0 did not read
 * back (the spawns expire after their lifespan; run it again); 2 usage or an error; 10 the preflight skipped (retry later); 75 another tool holds the account.
 * Local server only (crowd-spawn's loopback check; no override).
 */
import { loadScenario, gotoScenarioTask, type PerfPage, type PerfScenario } from './lib/perf-scenario.ts';
import { RealmError, restoreRealmTask } from './lib/perf-realm.ts';
import { idleOverrideProblem, runLive } from './lib/perf-preflight.ts';
import { CrowdTargetError, assertLocalCrowdPage, assertLocalCrowdTarget, cleanupCrowdTask, godOwedPath, hasCrowd, hasFixedCrowd, sweepCrowdTask } from './lib/crowd-spawn.ts';
import { existsSync, unlinkSync } from 'node:fs';
import { resetLiveOpts } from './perf-world-reset.ts';
import { perfLoginUrl } from './lib/perf-login-url.ts';
import { COMBAT_RESTORE } from './lib/combat-gate.ts';

const argv = process.argv.slice(2);

export interface RestoreOptions { crowds: string[]; sweep: boolean; restore: boolean; home: string; skipUnrestorable?: boolean }

export function parseRestoreArgs(args: string[]): RestoreOptions {
  const known = new Set(['--crowd', '--sweep', '--restore', '--home', '--skip-unrestorable']);
  const crowds: string[] = [];
  let home = 'town-noon';
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!known.has(a)) throw new Error(`unknown argument '${a}'`);
    if (a === '--crowd' || a === '--home') {
      const v = args[i + 1];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a scenario name`);
      i++;
      if (a === '--crowd') crowds.push(v); else home = v;
    }
  }
  const sweep = args.includes('--sweep'), restore = args.includes('--restore');
  if (crowds.length === 0 && !restore) throw new Error('nothing to do: give --crowd <scenario> and/or --restore');
  if (new Set(crowds).size !== crowds.length) throw new Error('--crowd names a scenario twice');
  return { crowds, sweep, restore, home, ...(args.includes('--skip-unrestorable') ? { skipUnrestorable: true } : {}) };
}

/** What `restoreSession` needs from the outside: the scenario entry and the two removals (tests give fakes). */
export interface RestoreDeps {
  goto: (s: PerfScenario) => Promise<{ arrived: boolean; realmError?: string }>;
  cleanup: (s: PerfScenario) => Promise<{ remaining: number }>;
  sweep: (s: PerfScenario) => Promise<{ remaining: number }>;
  log: (m: string) => void;
  err: (m: string) => void;
  /** The realm confirmation wait (tests give a fake clock). */
  realm?: { switchTimeoutMs?: number; now?: () => number };
}

/**
 * The work of one restore login, on a page that is already in the world. Order: the loopback check on the page (before any command, with or without a crowd: the
 * restore alone sends admin commands too), then each crowd removal, each in its own try/catch (a crowd that cannot be removed is logged and makes the exit non-zero, and
 * the next one still runs), then, with `--restore`, ALWAYS `@telerealm 0` and `@attackable on` (and, when the character may be a god, `@ungod` AFTER the realm is left: see below): the restore is the last thing done whatever the removals did (except after a CrowdTargetError: the page stopped being local, so nothing more is sent to it). Returns the exit code
 * (0 all done, 3 something was not).
 */
export async function restoreSession(page: PerfPage, o: RestoreOptions, scenarios: readonly PerfScenario[], home: PerfScenario | null, d: RestoreDeps): Promise<number> {
  await assertLocalCrowdPage(page); // throws CrowdTargetError with nothing sent
  let code = 0;
  // A CrowdTargetError mid-loop means the page is no longer a local one: the finally below must NOT send the restore commands to it (the first assert said local, this one says it changed).
  let notLocal = false;
  try {
    for (const s of scenarios) {
      // A scenario with no spawn (a density scenario: population.fixed, or the control: a realm and no crowd at all; or a plain one with only a prep) has no ledger: nothing was
      // created, so nothing is deleted, and it is NOT entered (that would teleport into the density realm just to leave it). The restore below (attackable on, realm 0) is the whole job.
      if (!hasCrowd(s) && (hasFixedCrowd(s) || s.realm !== undefined || (s.prep ?? []).length > 0 || standsIndoors(s))) { d.log(`${s.name}: no population.spawn (${hasFixedCrowd(s) ? 'a density scenario' : s.realm !== undefined ? 'a realm scenario' : (s.prep ?? []).length > 0 ? 'a prep-only scenario' : 'an indoor scenario'}), nothing to remove`); continue; }
      try {
        const { arrived, realmError } = await d.goto(s);
        if (!arrived) { d.err(`[perf-crowd-restore] ${s.name}: ${realmError ? `the realm could not be entered: ${realmError}` : 'the teleport never reached its target'}`); code = 3; continue; }
        const r = await (o.sweep ? d.sweep : d.cleanup)(s);
        d.log(`${s.name}: ${JSON.stringify(r)}`);
        if (r.remaining > 0) { d.err(`[perf-crowd-restore] ${s.name}: ${r.remaining} spawned object(s) are still listed (they expire after their lifespan)`); code = 3; }
      } catch (e) {
        if (e instanceof CrowdTargetError) { notLocal = true; throw e; }
        d.err(`[perf-crowd-restore] ${s.name}: the crowd removal failed: ${(e as Error).message}`); code = 3;
      }
    }
  } finally {
    if (o.restore && !notLocal) {
      // `@ungod` comes AFTER the realm is left (and before `@attackable on`; the character stays god while it may stand amid an awake pack), whenever the character may be a god: the GOD-OWED marker (a goto of a combat scenario writes it before it sends `@god`,
      // whatever `--crowd` name this restore was given: the combat and standing replays share one ledger) or a combat scenario in the list. Read AFTER the removals, whose goto may have sent `@god`.
      const godMarker = godOwedPath();
      const godOwed = existsSync(godMarker) || scenarios.some((s) => s.population.combat === true);
      // Whenever the character may be a god it leaves the realm FIRST (still god), and only then `@ungod`, `@attackable on`: a density combat run leaves it amid the awake pack in realm 10x, and a marker-only
      // `--restore` (no --crowd) cannot know that, so the order does not depend on the scenario list.
      try {
        const r = await restoreRealmTask(page, { log: d.log, homeTeleport: home?.teleport, ...(godOwed ? { afterRealm: COMBAT_RESTORE } : {}), ...d.realm });
        if (godOwed) { try { unlinkSync(godMarker); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; } }
        d.log(`restored: ${godOwed ? `realm ${r.id} (${r.line}), @ungod, @attackable on` : `@attackable on, realm ${r.id} (${r.line})`}`);
      }
      catch (e) { if (e instanceof RealmError) { d.err(`[perf-crowd-restore] realm 0 did not read back: ${e.message}`); } else { d.err(`[perf-crowd-restore] the restore failed: ${(e as Error).message}`); } code = 3; }
    }
  }
  return code;
}

/** The restore login's URL: `perfLoginUrl` (diag=1, debug=1: see tools/lib/perf-login-url.ts for why the restore needs debug=1 on a production-shaped build). */
export async function restoreGameUrl(env: NodeJS.ProcessEnv = process.env): Promise<string> { return perfLoginUrl('perf-crowd-restore', env); }

/** Whether `--crowd` may name this scenario: one with a spawn (removed), a density scenario (population.fixed, or the control: a realm and nothing else; nothing to remove, the restore leaves the realm). */
export function restorable(s: PerfScenario): boolean { return hasCrowd(s) || hasFixedCrowd(s) || s.realm !== undefined; }

/** Whether the scenario's teleport lands in an interior or dungeon cell (the low 16 bits of the cell id are 0x0100 or more): a run leaves the character standing THERE, so the restore still teleports it home. */
export function standsIndoors(s: Pick<PerfScenario, 'teleport'>): boolean {
  const m = /^@teleloc 0x[0-9A-Fa-f]{4}([0-9A-Fa-f]{4}) /.exec(s.teleport);
  return m !== null && parseInt(m[1]!, 16) >= 0x0100;
}

/**
 * A scenario a run leaves nothing of to restore: not restorable (restorable), no prep commands (a prep such as `@attackable off` WOULD be left behind, and keeps the refusal),
 * and not indoors (a character left in a dungeon is stranded there until the restore teleports it home).
 */
export function nothingToRestore(s: PerfScenario): boolean { return !restorable(s) && (s.prep ?? []).length === 0 && !standsIndoors(s); }

/**
 * The options with every scenario that changed nothing removed (always: see the header), and whether the whole restore login can be skipped (no scenario left, and the
 * restore it was asked for belongs to scenarios that changed nothing). `skipped` names what was dropped, for the log. `godOwed` (a GOD-OWED marker is waiting, or the caller
 * says so) keeps the login: the character may still be a god, and only a login can `@ungod` it.
 */
export function dropUnrestorable(o: RestoreOptions, load: (name: string) => PerfScenario = loadScenario, godOwed = false): { options: RestoreOptions; skipped: string[]; skipLogin: boolean } {
  const skipped: string[] = [];
  const crowds = o.crowds.filter((n) => { if (nothingToRestore(load(n))) { skipped.push(n); return false; } return true; });
  return { options: { ...o, crowds }, skipped, skipLogin: skipped.length > 0 && crowds.length === 0 && !godOwed };
}

async function run(o: RestoreOptions): Promise<number> {
  const scenarios = o.crowds.map((n) => loadScenario(n));
  const home = o.restore ? loadScenario(o.home) : null;
  const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('./lib/game-session.ts');
  const url = await restoreGameUrl();
  assertLocalCrowdTarget(url); // always: the removals and the restore all send admin commands (local server only, no override)
  const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'perf-crowd-restore', needsStaff: true, ...sessionArgs() });
  closeOwnPageWithBrowser(browser, page);
  const log = (m: string): void => console.log(`[perf-crowd-restore] ${m}`);
  try {
    const pp = { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) };
    return await restoreSession(pp, o, scenarios, home, {
      goto: (s) => gotoScenarioTask(pp, s, { settle: false, spawn: false }),
      cleanup: (s) => cleanupCrowdTask(pp, s, { log }), sweep: (s) => sweepCrowdTask(pp, s, { log }),
      log, err: (m) => console.error(m),
    });
  } finally {
    await browser.close().catch(() => undefined);
  }
}

/** The preflight options of a restore: `resetLiveOpts()` with the idle reading off (idleMinSecs 0) and the alt-mode GPU-busy ceiling raised to never fire. */
export function restorePreflightOpts(args: string[] = argv, env: NodeJS.ProcessEnv = process.env): ReturnType<typeof resetLiveOpts> {
  return { ...resetLiveOpts(args, env), idleMinSecs: 0, gpuBusyMaxPct: 100 };
}

/**
 * Exit code of a bad invocation (EX_USAGE): an unknown flag, a bad argument, an unknown scenario name, a bad idle override, a target that is not local. Deterministic, so a wrapper
 * (perf-with-restore) never retries it. Exit 2 is kept for what is NOT deterministic: a preflight that could not run and an uncaught error such as a login that never reached the world.
 */
export const EXIT_USAGE = 64;

/** The exit code for a target that is not local (CrowdTargetError): the refusal on stderr and EXIT_USAGE; null for any other error. */
export function refusalExit(e: unknown, err: (m: string) => void = (m) => console.error(m)): number | null {
  if (!(e instanceof CrowdTargetError)) return null;
  err(`perf-crowd-restore: refused: ${e.message}`);
  return EXIT_USAGE;
}

async function main(): Promise<number> {
  const idleBad = idleOverrideProblem();
  if (idleBad) { console.error(`perf-crowd-restore: ${idleBad}`); return EXIT_USAGE; }
  let o: RestoreOptions;
  try { o = parseRestoreArgs(argv); } catch (e) { console.error(`perf-crowd-restore: ${(e as Error).message}`); return EXIT_USAGE; }
  try {
    try { for (const n of [...o.crowds, ...(o.restore ? [o.home] : [])]) loadScenario(n); } catch (e) { console.error(`perf-crowd-restore: ${(e as Error).message}`); return EXIT_USAGE; } // a bad name fails before the preflight and the lock
    const { options, skipped, skipLogin } = dropUnrestorable(o, loadScenario, existsSync(godOwedPath()));
    for (const n of skipped) console.log(`[perf-crowd-restore] ${n}: nothing to restore (no population.spawn, no population.fixed, no realm, no prep); skipped`);
    if (skipLogin) return 0;
    // A restore is cleanup, not a measurement: the owner-idle reading and the GPU-busy reading (which only gate a run whose numbers a busy PC would spoil) must not
    // block it, or a run long enough for the owner to sit down leaves the character unrestored. The bridge, port and account checks stay.
    return await runLive(() => run(options), restorePreflightOpts());
  } catch (e) {
    const refused = refusalExit(e);
    if (refused !== null) return refused;
    throw e;
  }
}

if (process.argv[1] && /perf-crowd-restore\.ts$/.test(process.argv[1])) main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });
