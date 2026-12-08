/**
 * perf-crowd-restore - leave the local world and the perf account as a perf run found them (the EXIT trap of the crowd matrix night step).
 *
 *   npx tsx tools/perf-crowd-restore.ts [--crowd <scenario>]... [--sweep] [--restore] [--home <scenario>]
 *
 * One login (as the perf account, under runLive: the live-stack lock, then the preflight). For each `--crowd <scenario>`: enter the scenario (its realm, its
 * prep, its teleport; NO spawn), then remove the crowd its ledger lists (`--sweep`: every crowd-wcid dynamic object near the spot, as perf-world-reset does).
 * With `--restore`: send `@attackable on` and `@telerealm 0` and verify realm 0 from the `@realm` reply; `--home <scenario>` names the retail scenario whose
 * teleport is sent afterwards (default town-noon), because the crowd's coordinates may not exist in realm 0.
 *
 * Exit codes (the perf-lab convention): 0 everything asked for was done; 3 a crowd object is still listed, a scenario was not reached, or realm 0 did not read
 * back (the spawns expire after their lifespan; run it again); 2 usage or an error; 10 the preflight skipped (retry later); 75 another tool holds the account.
 * Local server only (crowd-spawn's loopback check; no override).
 */
import { loadScenario, gotoScenarioTask } from './lib/perf-scenario.ts';
import { RealmError, restoreRealmTask } from './lib/perf-realm.ts';
import { idleOverrideProblem, runLive } from './lib/perf-preflight.ts';
import { CrowdTargetError, assertLocalCrowdTarget, cleanupCrowdTask, hasCrowd, sweepCrowdTask } from './lib/crowd-spawn.ts';
import { resetLiveOpts } from './perf-world-reset.ts';

const argv = process.argv.slice(2);

export interface RestoreOptions { crowds: string[]; sweep: boolean; restore: boolean; home: string }

export function parseRestoreArgs(args: string[]): RestoreOptions {
  const known = new Set(['--crowd', '--sweep', '--restore', '--home']);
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
  return { crowds, sweep, restore, home };
}

async function run(o: RestoreOptions): Promise<number> {
  const scenarios = o.crowds.map((n) => { const s = loadScenario(n); if (!hasCrowd(s)) throw new Error(`scenario ${n} has no population.spawn`); return s; });
  const home = o.restore ? loadScenario(o.home) : null;
  const { closeOwnPageWithBrowser, enterWorld, gameUrl, sessionArgs } = await import('./lib/game-session.ts');
  const url = gameUrl({ role: 'perf', cb: 'perf-crowd-restore' });
  if (scenarios.length) assertLocalCrowdTarget(url);
  const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'perf-crowd-restore', needsStaff: true, ...sessionArgs() });
  closeOwnPageWithBrowser(browser, page);
  const log = (m: string): void => console.log(`[perf-crowd-restore] ${m}`);
  let code = 0;
  try {
    const pp = { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) };
    for (const s of scenarios) {
      const { arrived, realmError } = await gotoScenarioTask(pp, s, { settle: false, spawn: false });
      if (!arrived) { console.error(`[perf-crowd-restore] ${s.name}: ${realmError ? `the realm could not be entered: ${realmError}` : 'the teleport never reached its target'}`); code = 3; continue; }
      const r = await (o.sweep ? sweepCrowdTask : cleanupCrowdTask)(pp, s, { log });
      log(`${s.name}: ${JSON.stringify(r)}`);
      if (r.remaining > 0) { console.error(`[perf-crowd-restore] ${s.name}: ${r.remaining} spawned object(s) are still listed (they expire after their lifespan)`); code = 3; }
    }
    if (o.restore) {
      try { const r = await restoreRealmTask(pp, { log, homeTeleport: home?.teleport }); log(`restored: @attackable on, realm ${r.id} (${r.line})`); }
      catch (e) { if (e instanceof RealmError) { console.error(`[perf-crowd-restore] realm 0 did not read back: ${e.message}`); code = 3; } else throw e; }
    }
    return code;
  } finally {
    await browser.close().catch(() => undefined);
  }
}

async function main(): Promise<number> {
  const idleBad = idleOverrideProblem();
  if (idleBad) { console.error(`perf-crowd-restore: ${idleBad}`); return 2; }
  let o: RestoreOptions;
  try { o = parseRestoreArgs(argv); } catch (e) { console.error(`perf-crowd-restore: ${(e as Error).message}`); return 2; }
  try {
    for (const n of [...o.crowds, ...(o.restore ? [o.home] : [])]) loadScenario(n); // a bad name fails before the preflight and the lock
    return await runLive(() => run(o), resetLiveOpts());
  } catch (e) {
    if (e instanceof CrowdTargetError) { console.error(`perf-crowd-restore: refused: ${e.message}`); return 2; }
    throw e;
  }
}

if (process.argv[1] && /perf-crowd-restore\.ts$/.test(process.argv[1])) main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });
