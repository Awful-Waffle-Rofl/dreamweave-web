/**
 * perf-steps - run several live perf tools back to back on ONE login: the step-list runner (design and rules: tools/lib/perf-steps-lib.ts).
 *
 *   npx tsx tools/perf-steps.ts --steps steps.json [--out <dir>] [--label L] [--attended] [--stop-on-fail] [--budget-s N] [--restore-reserve-s 240]
 *   npx tsx tools/perf-steps.ts --step "ablate drift-hub-wall --ablate objects.anim --slices 8" --step "indoor-shots drift-hub-wall --on 'window.acDebug.setUnreachedEmitters(true)' --off 'window.acDebug.setUnreachedEmitters(false)'" ...
 *   npx tsx tools/perf-steps.ts plan --steps steps.json     the steps, their output directories and the `--scene` / `--crowd` flags a queue job for them needs (no browser)
 *
 * A step is `{ "scenario": "<name>", "tool": "ablate" | "indoor-shots" | "pixel-twin", "args": ["--ablate", "objects.anim", ...], "id"?: "...", "estS"?: 300 }`: the tool's own
 * arguments (the same ones its CLI takes), without --scenario, --label, --runs-dir, --out, --attach, --preflight-ports or --attended (the runner owns those). The steps run in
 * order on one shared session: the first step on a scenario prepares it with the tool's own goto, later steps on it re-apply and assert the pins instead, a step on another
 * scenario moves (crowd removed, account reset when the old scenario left state, then the tool's own goto). Each step writes under `<out>/<label>/<NN>-<id>/`; `steps.json`
 * there lists every step's exit code, how its scenario was prepared and what the isolation checks found.
 *
 * Restore: this tool does NOT restore the character. Run it under perf-with-restore, once for the whole list (the README recipe):
 *   npx tsx tools/perf-with-restore.ts --budget-s 1500 $(npx tsx tools/perf-steps.ts plan --steps steps.json --crowd-flags) -- npx tsx tools/perf-steps.ts --steps steps.json --out runs-out
 * `--budget-s` here (or SIM_BUDGET_S) is the same number perf-with-restore gets: a step whose estimate does not fit before the command's own deadline (budget minus the restore reserve) is
 * skipped, never started and cut.
 *
 * Exit codes: 0 every step exited 0; otherwise the FIRST non-zero step code (the per-step codes are in steps.json and the log); 5 every step that ran exited 0 but some were skipped for
 * the budget; 64 bad arguments, a bad step, an unknown scenario or a scenario that must run on the local server only on another one (nothing ran); 10, 2, 75 and 78 as every perf tool
 * (preflight skipped / could not run, account held, account not staff).
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { liveRunner, preflightPorts, defaultDeps } from './perf-ablate.ts';
import { commandDeadlineMs, DEFAULT_RESTORE_RESERVE_S, RESTORE_CROWDS_ENV } from './perf-with-restore.ts';
import { idleOverrideProblem } from './lib/perf-preflight.ts';
import { assertLocalCrowdTarget, cleanupCrowdIfAny, cleanupCrowdTask, CrowdTargetError, snapshotCrowdTask, sweepCrowdTask } from './lib/crowd-spawn.ts';
import { applyPinsAndSettle, gotoScenarioTask, needsLocalOnly, sceneFlagFor, type PerfPage, type PerfScenario } from './lib/perf-scenario.ts';
import { fingerprintTask } from './lib/ablations.ts';
import { restoreSession } from './perf-crowd-restore.ts';
import { parseAll, stepTools } from './lib/perf-step-tools.ts';
import {
  EXIT_USAGE, StepUsageError, parseInlineStep, parseStepFile, runSteps, stepLabels, summaryLines,
  type StepHost, type StepSession, type StepSpec,
} from './lib/perf-steps-lib.ts';

export const DEFAULT_OUT_DIR = join(homedir(), 'perf-lab', 'steps');

export interface StepsCliOptions {
  steps: StepSpec[];
  out: string;
  label: string;
  attended: boolean;
  stopOnFail: boolean;
  budgetS: number | null;
  reserveS: number;
  /** `plan` mode: print, do not run. */
  plan: 'none' | 'all' | 'scene-flags' | 'crowd-flags';
}

/** Parse argv (after an optional leading `plan`). Throws StepUsageError. */
export function parseStepsArgs(argv: string[], env: NodeJS.ProcessEnv = process.env, now: () => Date = () => new Date(), readFile: (p: string) => string = (p) => readFileSync(p, 'utf8')): StepsCliOptions {
  let plan: StepsCliOptions['plan'] = 'none';
  const args = [...argv];
  if (args[0] === 'plan') { args.shift(); plan = 'all'; }
  let file: string | null = null;
  const inline: string[] = [];
  let out = DEFAULT_OUT_DIR, label: string | null = null, attended = false, stopOnFail = false, budgetS: number | null = null, reserveS = DEFAULT_RESTORE_RESERVE_S;
  const envBudget = (env.SIM_BUDGET_S ?? '').trim();
  if (envBudget !== '') { if (!/^\d+$/.test(envBudget) || Number(envBudget) < 1) throw new StepUsageError(`SIM_BUDGET_S must be a whole number of seconds, got '${envBudget}'`); budgetS = Number(envBudget); }
  const whole = (k: string, v: string): number => { if (!/^\d+$/.test(v)) throw new StepUsageError(`${k} must be a whole number, got '${v}'`); return Number(v); };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--attended') { attended = true; continue; }
    if (a === '--stop-on-fail') { stopOnFail = true; continue; }
    if (a === '--scene-flags') { plan = 'scene-flags'; continue; }
    if (a === '--crowd-flags') { plan = 'crowd-flags'; continue; }
    if (a === '--attach') { if (args[i + 1] !== undefined && !args[i + 1]!.startsWith('--')) i++; continue; } // read by game-session's sessionArgs
    if (!['--steps', '--step', '--out', '--label', '--budget-s', '--restore-reserve-s', '--preflight-ports'].includes(a)) throw new StepUsageError(`unknown argument '${a}'`);
    const v = args[++i];
    if (v === undefined || (v.startsWith('--') && a !== '--step')) throw new StepUsageError(`${a} needs a value`);
    if (a === '--steps') file = v;
    else if (a === '--step') inline.push(v);
    else if (a === '--out') out = resolve(v);
    else if (a === '--label') label = v;
    else if (a === '--budget-s') budgetS = whole(a, v);
    else if (a === '--restore-reserve-s') reserveS = whole(a, v);
    // --preflight-ports: read by preflightPorts from process.argv. There is no top-level --param: a page param belongs in the step's own args (each step builds its own URL).
  }
  if (file !== null && inline.length) throw new StepUsageError('give --steps <file> or --step "<tool> <scenario> ..." (repeatable), not both');
  if (file === null && inline.length === 0) throw new StepUsageError('give the steps: --steps <file> or --step "<tool> <scenario> [tool args...]" (repeatable)');
  const steps = file !== null ? parseStepFile(readFile(file), file) : inline.map((l) => parseInlineStep(l));
  const lab = label ?? `steps-${now().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}`;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(lab)) throw new StepUsageError(`--label must be letters, digits, . _ - only, got '${lab}'`);
  const o = { steps, out, label: lab, attended, stopOnFail, budgetS, reserveS, plan };
  commandDeadlineMs(o); // a budget with no room for the reserve is a usage error now, not a surprise later
  return o;
}

/** The `--scene` flags and the `--crowd` scenario names for these steps (distinct, in first-use order). */
export function planFlags(scenarios: readonly Pick<PerfScenario, 'name' | 'teleport' | 'realm'>[]): { scene: string[]; crowd: string[] } {
  const byName = new Map(scenarios.map((s) => [s.name, s]));
  return { scene: [...new Set([...byName.values()].map((s) => sceneFlagFor(s)))], crowd: [...byName.keys()] };
}

/**
 * The CROWD scenarios of this list (a step that spawns a population.spawn crowd) that the wrapping perf-with-restore does NOT name with `--crowd`: its restore would not sweep that
 * crowd if the run were killed. Empty when nothing is missing. A list with no crowd scenario needs no `--crowd` at all (the restore's realm / attackable / god part does not depend on
 * the list), so a wrapper with no `--crowd` still runs it. `env[RESTORE_CROWDS_ENV]` is set only by perf-with-restore; without it (a standalone run) nothing is checked. Extra
 * names in the wrapper are harmless and not reported.
 */
export function restoreCoverageGap(env: NodeJS.ProcessEnv, steps: ReadonlyArray<{ scenario: Pick<PerfScenario, 'name' | 'population'>; spawns: boolean }>): string[] {
  const named = env[RESTORE_CROWDS_ENV];
  if (named === undefined) return [];
  const have = new Set(named.split(',').map((x) => x.trim()).filter(Boolean));
  const crowds = steps.filter((s) => s.spawns && (s.scenario.population?.spawn?.length ?? 0) > 0).map((s) => s.scenario.name);
  return [...new Set(crowds)].filter((n) => !have.has(n));
}

/** What perf-with-restore's SIGTERM (the command's own deadline) does here: stop starting steps. The step in flight runs on; the wrapper's SIGKILL follows its grace. */
export function installStopSignal(proc: Pick<NodeJS.Process, 'on' | 'off'> = process): { stopped(): boolean; dispose(): void } {
  let stopped = false;
  const onTerm = (): void => { stopped = true; };
  proc.on('SIGTERM', onTerm);
  return { stopped: () => stopped, dispose: () => { proc.off('SIGTERM', onTerm); } };
}

/** The account reset between scenarios: the restore's own session body, without a login (the home teleport is not sent, the next step's goto teleports). Takes the pieces so a test can pin the arguments. */
export async function resetAccountVia(
  restore: typeof restoreSession, page: PerfPage, left: PerfScenario, log: (s: string) => void,
  gotoFn: (s: PerfScenario) => Promise<unknown>, cleanup: (s: PerfScenario) => Promise<unknown>, sweep: (s: PerfScenario) => Promise<unknown>,
): Promise<boolean> {
  const code = await restore(page, { crowds: [], sweep: false, restore: true, home: 'town-noon' }, [left], null, {
    goto: gotoFn as never, cleanup: cleanup as never, sweep: sweep as never, log: (m) => log(`[perf-steps] ${m}`), err: (m) => console.error(m),
  });
  return code === 0;
}

function realHost(log: (s: string) => void): StepHost {
  const pageOf = (page: { evaluate(js: string): Promise<unknown>; waitForTimeout(ms: number): Promise<void> }): PerfPage => ({ evaluate: (js) => page.evaluate(js), waitForTimeout: (ms) => page.waitForTimeout(ms) });
  return {
    async openSession({ url, viewport, scenario }): Promise<StepSession> {
      // A scenario with prep, a realm or a crowd sends admin commands: local server only, judged on the URL here and again on the page's own connection by goto.
      if (needsLocalOnly(scenario)) assertLocalCrowdTarget(url);
      const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('./lib/game-session.ts');
      const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'perf-steps', needsStaff: true, timing: true, viewport, ...sessionArgs() });
      closeOwnPageWithBrowser(browser, page);
      return { page: pageOf(page), setViewport: (v) => page.setViewportSize(v), close: async () => { await browser.close().catch(() => undefined); } };
    },
    closeOwnPages: async () => { const { closeOwnPages } = await import('./lib/game-session.ts'); await closeOwnPages(); },
    applyPins: (page, s) => applyPinsAndSettle(page, s, { settle: false }),
    readHandles: async (page) => ((await page.evaluate(fingerprintTask())) as { handles: Record<string, string> }).handles,
    crowdHash: async (page, s) => (s.population.spawn?.length ? (await snapshotCrowdTask(page, s))?.posHash ?? null : null),
    removeCrowd: async (page, s) => { await cleanupCrowdIfAny(page, s, (m) => log(`[perf-steps] ${m}`)); },
    resetAccount: (page, left) => resetAccountVia(
      restoreSession, page, left, log,
      (s) => gotoScenarioTask(page, s, { settle: false, spawn: false }), (s) => cleanupCrowdTask(page, s, { log }), (s) => sweepCrowdTask(page, s, { log }),
    ),
    alive: async (page) => {
      let timer: NodeJS.Timeout | undefined;
      try { await Promise.race([page.evaluate('1'), new Promise((_r, rej) => { timer = setTimeout(() => rej(new Error('timeout')), 15_000); })]); return true; } catch { return false; } finally { if (timer) clearTimeout(timer); }
    },
  };
}

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  let o: StepsCliOptions;
  try { o = parseStepsArgs(argv); } catch (e) { log(`[perf-steps] ${(e as Error).message}`); log('usage: perf-steps (--steps <file> | --step "<tool> <scenario> [args...]"...) [--out dir] [--label L] [--attended] [--stop-on-fail] [--budget-s N] [--restore-reserve-s 240] | plan ...'); return EXIT_USAGE; }
  if (!o.attended && o.plan === 'none') { const bad = idleOverrideProblem(); if (bad) { log(`[perf-steps] ${bad}`); return EXIT_USAGE; } }
  const logLine = (s: string): void => { console.error(s); };
  const deps = defaultDeps(logLine, { argv, attended: o.attended });
  const tools = stepTools({ deps, env: process.env });
  let labels: string[], parsed: ReturnType<typeof parseAll>;
  try {
    labels = stepLabels(o.steps);
    parsed = parseAll(o.steps, labels, tools, { runDir: join(o.out, o.label), attended: o.attended });
    if (o.plan !== 'none') {
      const f = planFlags(parsed.map((p) => p.scenario));
      if (o.plan === 'scene-flags') console.log(f.scene.join(' '));
      else if (o.plan === 'crowd-flags') console.log(f.crowd.map((n) => `--crowd ${n}`).join(' '));
      else {
        o.steps.forEach((s, i) => console.log(`${labels[i]}  ${s.tool}  ${s.scenario}  ${s.args.join(' ')}`));
        console.log(`scene flags: ${f.scene.join(' ')}`);
        console.log(`crowd flags: ${f.crowd.map((n) => `--crowd ${n}`).join(' ')}`);
      }
      return 0;
    }
    // Under perf-with-restore the restore sweeps and goes home only for the scenarios named with --crowd: a list that uses another one would leave its crowd standing after a kill.
    const gap = restoreCoverageGap(process.env, parsed);
    if (gap.length) { log(`[perf-steps] the wrapping perf-with-restore does not name ${gap.map((n) => `--crowd ${n}`).join(' ')}: its restore would leave ${gap.length === 1 ? 'that crowd' : 'those crowds'} standing if the run were killed. Add the flag${gap.length === 1 ? '' : 's'} (perf-steps plan --crowd-flags prints them). Nothing ran.`); return EXIT_USAGE; }
    // A scenario that sends admin commands must not run on a non-local server: refuse before the lock, before any login.
    for (let i = 0; i < parsed.length; i++) if (needsLocalOnly(parsed[i]!.scenario)) assertLocalCrowdTarget(await parsed[i]!.url());
  } catch (e) {
    if (e instanceof StepUsageError) { log(`[perf-steps] ${e.message}`); return EXIT_USAGE; }
    if (e instanceof CrowdTargetError) { log(`[perf-steps] refused: ${e.message}`); return EXIT_USAGE; }
    throw e;
  }
  const host = realHost(logLine);
  const stop = installStopSignal();
  const deadlineMs = commandDeadlineMs(o);
  const started = Date.now();
  const run = liveRunner({ ports: preflightPorts(argv, process.env), ...(o.attended ? { idleMinSecs: 0 } : {}) });
  const code = await run(async (pre) => {
    const summary = await runSteps(o.steps, parsed, labels, host, pre, {
      label: o.label, outRoot: o.out, attended: o.attended, deadlineMs, now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      log: logLine, shouldStop: () => stop.stopped(), stopOnFail: o.stopOnFail,
    });
    for (const l of summaryLines(summary)) console.log(l);
    console.log(`[perf-steps] wrote ${join(o.out, o.label, 'steps.json')} (${Math.round((Date.now() - started) / 1000)} s)`);
    return summary.exitCode;
  });
  stop.dispose();
  return code;
}

if (process.argv[1] && /perf-steps\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[perf-steps] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    if (code === 10 || code === 2 || code === EXIT_USAGE || process.argv[2] === 'plan') process.exit(code);
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
