/**
 * perf-ladder - the reality ladder: run ONE scenario and step the lab's conditions, one at a time, toward a real player's browser, reporting at each rung the effective fps, slow-frame %,
 * CPU work ms and GPU ms (plan: tools/lib/ladder-lib.ts header).
 *
 *   npx tsx tools/perf-ladder.ts --scenario <name> --target <W>x<H>@<dpr> [--panels F12,F8] [--arms headless,headed,headed-dsf] [--per-arm 3]
 *                                [--slices 4] [--slice-ms 4000] [--settle-ms 400] [--seed N] [--label L] [--runs-dir D] [--attended] [--json]
 *
 * `--target` is required: the owner's real window is not known, so nothing is assumed. `--panels` names the retail panel keys the panels rung presses (none = no panels rung, recorded as such).
 *
 * Rungs (live, inside one browser launch, interleaved with base slices so they share its noise floor): canvas -> canvas + DPR -> canvas + DPR + panels. Launch arms (a browser restart each,
 * through the sim manager's browser-control directory, tools/lib/browser-ctl.ts): headless at DPR 1 (A), headed at DPR 1 (B), headed at the target's device scale factor (C), in the balanced
 * order A B C C B A A B C. `--per-arm N` sets launches per arm (default 3, the perf-stats minimum for a confidence interval; 2 gives spreads only and the report says so).
 *
 * Without browser control (SIM_BROWSER_CTL unset: an older manager, or a hand run) only the browser the job was given exists: the arm it IS runs once, and every other arm or repeat launch is
 * refused with `no browser control (SIM_BROWSER_CTL unset)`. A rung or arm the machine cannot do is refused and recorded, never skipped or downgraded.
 *
 * Runs under runLive (the live-stack lock, then the preflight) like perf-ablate, with the scenario's pins; the account claim is taken and released per launch.
 * Writes <runs-dir>/<label>/ladder.json and ladder.md, and per launch <runs-dir>/<label>/launch-<n>-<arm>/ (records.json, ablate.json).
 *
 * Exit codes (the perf-lab convention, tools/lib/perf-preflight.ts): 0 every requested launch and rung ran; 3 something was refused or failed (it is in the report with its reason); 10 the preflight
 * skipped; 2 the preflight could not decide; 64 bad arguments or an unknown scenario; 1 an unexpected failure; 75 another tool holds the account.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { EXIT_USAGE, LIVE_VIEWPORT, defaultDeps, preflightPortsFlag, ablateOnSession, type AblateOptions, type PerfAblateDeps } from './perf-ablate.ts';
import { EXIT_PREFLIGHT_ERROR, EXIT_PREFLIGHT_SKIP, idleOverrideProblem, type PreflightResult } from './lib/perf-preflight.ts';
import { MIN_SESSIONS_PER_ARM } from './lib/perf-stats.ts';
import { BrowserCtl, CtlError, ctlEnv, launchRefusal, type CtlEnv, type CtlReply } from './lib/browser-ctl.ts';
import {
  ARM_IDS, LADDER_NOTES, LADDER_SCHEMA, analyzeLadder, armDefs, armOfObserved, blankRefusal, buildRungRows, buildSteps, compareAllArms, formatLadderMd, hiddenSliceRefusal, parseArms, parseTarget,
  pinRefusal, planLaunches, readState, refreshFromIntervals, refreshProbeJs, scheduleFailureReason, stepsNotApplicable, summarizeArm, targetText, worldRefusal,
  type ArmDef, type ArmId, type BaseState, type LadderBrowser, type LadderResult, type LaunchResult, type ObservedLaunch, type PlannedLaunch, type Refusal, type Target,
} from './lib/ladder-lib.ts';
import { assertFloorSupport, type SliceRecord } from './lib/perf-ablate-lib.ts';
import { CrowdSpawnError } from './lib/crowd-spawn.ts';
import { gotoFailureText, type PerfPage, type PerfScenario } from './lib/perf-scenario.ts';
import { readRenderer } from './lib/perf-renderer.ts';

export const DEFAULT_RUNS_DIR = join(homedir(), 'perf-lab', 'runs');
export const DEFAULT_LADDER_SLICES = 4;
export const DEFAULT_LADDER_SLICE_MS = 4000;
export const DEFAULT_LADDER_SETTLE_MS = 400;
export const DEFAULT_LADDER_SEED = 20261211;
export const EXIT_REFUSED = 3;
export const BLANK_PROBE_MS = 2500;

export interface LadderOptions {
  scenario: string;
  target: Target;
  panels: string[];
  arms: ArmId[];
  perArm: number;
  slices: number;
  sliceMs: number;
  settleMs: number;
  seed: number;
  label: string;
  runsDir: string;
  json: boolean;
  attended: boolean;
}

const VALUE_FLAGS = ['scenario', 'target', 'panels', 'arms', 'per-arm', 'slices', 'slice-ms', 'settle-ms', 'seed', 'label', 'runs-dir', 'param', 'gpu', 'attach', 'preflight-ports'];
const BOOL_FLAGS = ['json', 'attended'];

/** Parse argv. Throws a one-line message on bad input (exit 64). */
export function parseLadderArgs(argv: string[], now: () => Date = () => new Date()): LadderOptions {
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`unexpected argument '${a}'`);
    const key = a.slice(2);
    if (BOOL_FLAGS.includes(key)) { flags.set(key, true); continue; }
    if (!VALUE_FLAGS.includes(key)) throw new Error(`unknown flag '${a}'`);
    const v = argv[i + 1];
    if (key === 'gpu') continue;
    if (key === 'attach') { if (v !== undefined && !v.startsWith('--')) i++; continue; }
    if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
    i++;
    if (key === 'param' || key === 'preflight-ports') continue; // read by game-session's paramArgs / preflightPorts
    flags.set(key, v);
  }
  preflightPortsFlag(argv);
  const int = (k: string, dflt: number, min: number): number => {
    const raw = flags.get(k);
    if (raw === undefined) return dflt;
    const n = Number(raw);
    if (typeof raw !== 'string' || !Number.isInteger(n) || n < min) throw new Error(`--${k} must be an integer >= ${min}, got '${String(raw)}'`);
    return n;
  };
  const scenario = flags.get('scenario');
  if (typeof scenario !== 'string') throw new Error('--scenario <name> is required');
  const targetRaw = flags.get('target');
  if (typeof targetRaw !== 'string') throw new Error('--target <W>x<H>@<dpr> is required (there is no default: the real window is not known)');
  const target = parseTarget(targetRaw);
  const panelsRaw = flags.get('panels');
  const panels = typeof panelsRaw === 'string' ? panelsRaw.split(',').map((s) => s.trim()).filter(Boolean) : [];
  for (const k of panels) if (!/^(F\d{1,2}|[A-Za-z0-9]|Escape|Tab)$/.test(k)) throw new Error(`--panels key '${k}' is not a key name (F1..F12, a letter or a digit)`);
  const armsRaw = flags.get('arms');
  const arms = typeof armsRaw === 'string' ? parseArms(armsRaw) : [...ARM_IDS];
  const perArm = int('per-arm', MIN_SESSIONS_PER_ARM, 1);
  const slices = int('slices', DEFAULT_LADDER_SLICES, MIN_SESSIONS_PER_ARM);
  assertFloorSupport(slices, 1); // the fewest rows a launch can have (a headed arm without panels has the canvas rung only): the noise floor needs enough distinct base splits even then
  const label = typeof flags.get('label') === 'string' ? (flags.get('label') as string) : `ladder-${scenario}-${now().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}`;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(label)) throw new Error(`--label must be letters, digits, . _ - only, got '${label}'`);
  return {
    scenario, target, panels, arms, perArm, slices,
    sliceMs: int('slice-ms', DEFAULT_LADDER_SLICE_MS, 500), settleMs: int('settle-ms', DEFAULT_LADDER_SETTLE_MS, 0), seed: int('seed', DEFAULT_LADDER_SEED, 0),
    label, runsDir: typeof flags.get('runs-dir') === 'string' ? resolve(flags.get('runs-dir') as string) : DEFAULT_RUNS_DIR,
    json: flags.get('json') === true, attended: flags.get('attended') === true,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The run: orchestration over injected deps (the tests drive it with a fake manager and fake launches)

/** What one launch's measurement needs of the tool's real parts; the CLI wires the browser, the tests wire fakes. */
export interface LadderDeps {
  loadScenario: (name: string) => PerfScenario;
  runLive: (fn: (pre: PreflightResult) => Promise<number>) => Promise<number>;
  ctlEnv: CtlEnv;
  /** Ask the manager for a launch (default: the BrowserCtl file protocol over `ctlEnv.dir`). */
  requestLaunch: (spec: ArmDef['launch']) => Promise<CtlReply>;
  /** What the browser the job was given IS (headless or headed, its DPR): read from a blank page, no world. Used only without browser control. */
  observeCurrent: () => Promise<ObservedLaunch>;
  /** One launch: connect, measure the refresh on a blank page, log in, run the scenario and the ladder. `refusedByBrowser` is a reason to refuse after the browser is seen (DPR, hidden window). */
  runLaunch: (p: PlannedLaunch, arm: ArmDef, pre: PreflightResult, scenario: PerfScenario, restart: LaunchResult['restart']) => Promise<LaunchResult>;
  now: () => Date;
  log: (s: string) => void;
}

export interface LadderOutcome { result: LadderResult | null; exitCode: number }

export async function runLadder(opts: LadderOptions, deps: LadderDeps): Promise<LadderOutcome> {
  let scenario: PerfScenario;
  try { scenario = deps.loadScenario(opts.scenario); } catch (e) { deps.log(`[perf-ladder] ${(e as Error).message}`); return { result: null, exitCode: EXIT_USAGE }; }
  let outcome: LadderOutcome = { result: null, exitCode: EXIT_PREFLIGHT_SKIP };
  const code = await deps.runLive(async (pre) => { outcome = await ladderBody(opts, deps, scenario, pre); return outcome.exitCode; });
  return { result: code === outcome.exitCode ? outcome.result : null, exitCode: code };
}

async function ladderBody(opts: LadderOptions, deps: LadderDeps, scenario: PerfScenario, pre: PreflightResult): Promise<LadderOutcome> {
  const env = deps.ctlEnv;
  const arms = armDefs(opts.target, env.caps);
  const plan = planLaunches(opts.arms, opts.perArm);
  const launches: LaunchResult[] = [];
  const refusals: Refusal[] = [];
  let current: ObservedLaunch | null = null;
  let currentUsed = false;
  deps.log(`[perf-ladder] ${scenario.name}: target ${targetText(opts.target)}, arms ${opts.arms.join(',')}, ${opts.perArm} launch(es) per arm, order ${plan.map((p) => arms[p.arm].letter).join(' ')}${opts.perArm < MIN_SESSIONS_PER_ARM ? `; ${opts.perArm} per arm gives spreads only, no confidence interval across launches` : ''}`);
  for (const p of plan) {
    const arm = arms[p.arm];
    const refuse = (reason: string): void => {
      deps.log(`[perf-ladder] launch ${p.index + 1} (arm ${arm.letter} ${arm.id}): REFUSED: ${reason}`);
      launches.push({ index: p.index, arm: p.arm, seq: p.seq, status: 'refused', reason });
      refusals.push({ scope: 'launch', arm: p.arm, launch: p.index, reason });
    };
    let restart: LaunchResult['restart'] = null;
    if (env.dir === null) {
      // Only the current launch exists. It is the arm whose mode and DPR match it, and it can run once: a repeat would need a restart.
      current ??= await deps.observeCurrent();
      const match = armOfObserved(current, arms);
      if (match !== p.arm) { refuse(`no browser control (SIM_BROWSER_CTL unset); the browser this job has is ${current.mode} at DPR ${current.dpr}${match ? `, which is arm ${arms[match].letter} ${match}` : ', which matches no arm'}`); continue; }
      if (currentUsed) { refuse('no browser control (SIM_BROWSER_CTL unset): a repeat launch would need a restart, and only the one launch the job was given exists'); continue; }
      currentUsed = true;
    } else {
      const why = launchRefusal(arm.launch, env);
      if (why) { refuse(why); continue; }
      try {
        const reply = await deps.requestLaunch(arm.launch);
        restart = { pid: reply.pid, renderer: reply.renderer, flags: reply.flags, wiped: typeof reply.wiped === 'boolean' ? reply.wiped : null };
        deps.log(`[perf-ladder] launch ${p.index + 1} (arm ${arm.letter} ${arm.id}): the manager started ${JSON.stringify(reply.launch)} (pid ${reply.pid}, ${reply.renderer})`);
      } catch (e) {
        refuse(e instanceof CtlError ? `the manager did not start the launch (${e.kind}): ${e.message}` : `the restart request failed: ${(e as Error).message}`);
        continue;
      }
    }
    let result: LaunchResult;
    try { result = await deps.runLaunch(p, arm, pre, scenario, restart); } catch (e) {
      deps.log(`[perf-ladder] launch ${p.index + 1} failed: ${(e as Error).stack ?? String(e)}`);
      result = { index: p.index, arm: p.arm, seq: p.seq, status: 'failed', reason: (e as Error).message, restart };
    }
    launches.push(result);
    if (result.status !== 'ok') refusals.push({ scope: 'launch', arm: p.arm, launch: p.index, reason: `${result.status}: ${result.reason ?? 'no reason recorded'}` });
    for (const g of result.analysis?.rungs ?? []) if (g.refused) refusals.push({ scope: 'rung', arm: p.arm, launch: p.index, rung: g.name, reason: g.reason ?? 'refused' });
    if (result.status === 'ok' && result.observed) for (const n of stepsNotApplicable(result.observed.mode, opts.panels)) refusals.push({ scope: 'step', arm: p.arm, launch: p.index, rung: n.step, reason: `not applicable: ${n.reason}` });
  }
  for (const id of opts.arms) if (!launches.some((l) => l.arm === id && l.status === 'ok')) refusals.push({ scope: 'arm', arm: id, reason: `no launch of arm ${arms[id].letter} ${id} produced numbers` });
  const summaries = opts.arms.map((id) => summarizeArm(id, launches));
  // From the launches that completed, not from --per-arm: an arm that lost a launch to a refusal has fewer than the plan said, and its comparisons have no CI.
  const spreadsOnly = summaries.some((s) => s.launches > 0 && s.launches < MIN_SESSIONS_PER_ARM);
  const result: LadderResult = {
    schema: LADDER_SCHEMA, kind: 'ladder', label: opts.label, scenario: scenario.name, at: deps.now().toISOString(), target: opts.target, panels: opts.panels,
    options: { arms: opts.arms, perArm: opts.perArm, slices: opts.slices, sliceMs: opts.sliceMs, settleMs: opts.settleMs, seed: opts.seed },
    spreadsOnly, browserControl: { available: env.dir !== null, caps: [...env.caps] },
    launches, arms: summaries, comparisons: compareAllArms(summaries.filter((s) => s.launches > 0), opts.seed), refusals, notes: LADDER_NOTES,
  };
  const dir = join(opts.runsDir, opts.label);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'ladder.json'), JSON.stringify(result, null, 2) + '\n');
  writeFileSync(join(dir, 'ladder.md'), formatLadderMd(result));
  deps.log(`[perf-ladder] wrote ${join(dir, 'ladder.json')} and ladder.md`);
  const anyRefused = refusals.some((r) => r.scope !== 'step');
  return { result, exitCode: anyRefused || !launches.some((l) => l.status === 'ok') ? EXIT_REFUSED : 0 };
}

// ---------------------------------------------------------------------------------------------------------------------
// The real wiring

async function ladderUrl(pins: PerfScenario['pins']): Promise<string> {
  const { gameUrl, paramArgs, withToolDiagnostics } = await import('./lib/game-session.ts');
  const base = gameUrl({ role: 'perf', cb: 'perf-ladder', params: [] });
  const params = withToolDiagnostics(base, [['debug', '1'], ['degmul', String(pins.degmul)], ['renderAdapt', String(pins.renderAdapt)], ...paramArgs(process.argv.slice(2))]);
  return gameUrl({ role: 'perf', cb: 'perf-ladder', params });
}

/** Open the given browser on a blank page, read what it is and the display's refresh interval, and close it. No world. */
async function probeBlank(mode: 'headless' | 'headed' | null): Promise<{ observed: ObservedLaunch; refreshMs: number | null; visibility: string }> {
  const { openSession, sessionArgs } = await import('./lib/game-session.ts');
  const { browser, page } = await openSession({ ...sessionArgs(), timing: true, ...(mode === 'headless' ? { viewport: LIVE_VIEWPORT } : {}) });
  try {
    await page.goto('about:blank');
    const ua = (await page.evaluate('navigator.userAgent')) as string;
    const dpr = (await page.evaluate('window.devicePixelRatio')) as number;
    const probe = (await page.evaluate(refreshProbeJs(BLANK_PROBE_MS))) as { intervals: number[]; visibility: string };
    return { observed: { mode: /Headless/i.test(ua) ? 'headless' : 'headed', dpr }, refreshMs: refreshFromIntervals(probe.intervals), visibility: probe.visibility };
  } finally { await browser.close().catch(() => undefined); }
}

interface RealCtx { opts: LadderOptions; deps: PerfAblateDeps; log: (s: string) => void }

async function runRealLaunch(ctx: RealCtx, p: PlannedLaunch, arm: ArmDef, pre: PreflightResult, scenario: PerfScenario, restart: LaunchResult['restart']): Promise<LaunchResult> {
  const { opts, deps, log } = ctx;
  const base: LaunchResult = { index: p.index, arm: p.arm, seq: p.seq, status: 'ok', restart };
  const fail = (status: 'refused' | 'failed', reason: string, extra: Partial<LaunchResult> = {}): LaunchResult => { log(`[perf-ladder] launch ${p.index + 1}: ${status.toUpperCase()}: ${reason}`); return { ...base, status, reason, ...extra }; };
  // 1. A blank page first: the display's refresh interval, before the world loads and before any rung touches the window.
  const blank = await probeBlank(arm.launch.mode);
  const observed = blank.observed;
  const blankWhy = blankRefusal(arm, observed, blank.visibility, blank.refreshMs);
  if (blankWhy !== null || blank.refreshMs === null) return fail('refused', blankWhy ?? 'no refresh read', { observed });
  const refreshMs = blank.refreshMs;
  log(`[perf-ladder] launch ${p.index + 1}: ${observed.mode} at DPR ${observed.dpr}, refresh ${refreshMs.toFixed(2)} ms (${(1000 / refreshMs).toFixed(1)} Hz) on a blank page`);
  // 2. The world.
  const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('./lib/game-session.ts');
  const url = await ladderUrl(scenario.pins);
  const { needsLocalOnly } = await import('./lib/perf-scenario.ts');
  if (needsLocalOnly(scenario)) { const { assertLocalCrowdTarget } = await import('./lib/crowd-spawn.ts'); assertLocalCrowdTarget(url); }
  let entered: Awaited<ReturnType<typeof enterWorld>> | null = null;
  try {
    entered = await enterWorld({ url, role: 'perf', cb: 'perf-ladder', needsStaff: true, timing: true, ...(observed.mode === 'headless' ? { viewport: LIVE_VIEWPORT } : {}), ...sessionArgs() });
    const { browser, page } = entered;
    closeOwnPageWithBrowser(browser, page);
    const perfPage: PerfPage = { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) };
    const rendererAtLogin = await readRenderer(perfPage);
    log(`[perf-ladder] renderer ${rendererAtLogin.gpu} (${rendererAtLogin.software ? 'SOFTWARE' : 'hardware'}), canvas ${rendererAtLogin.canvas.width}x${rendererAtLogin.canvas.height}, dpr ${rendererAtLogin.dpr}`);
    const softWhy = worldRefusal({ mode: observed.mode, visibility: 'visible', software: rendererAtLogin.software, gpu: rendererAtLogin.gpu });
    if (softWhy) return fail('refused', softWhy, { observed });
    let went;
    try { went = await deps.goto(perfPage, scenario); } catch (e) { if (e instanceof CrowdSpawnError) return fail('refused', `the scenario's spawn step failed: ${e.message}`, { observed }); throw e; }
    if (!went.arrived || !went.report) return fail('refused', gotoFailureText(went), { observed });
    const pinWhy = pinRefusal(went.report);
    if (pinWhy) return fail('refused', pinWhy, { observed });
    // 3. The base state every rung reverts to, read in the settled scenario; the rows are built from it.
    const cdp = await page.context().newCDPSession(page);
    const browserApi: LadderBrowser = {
      mode: observed.mode,
      cdp: async (method, params) => (await cdp.send(method as never, params as never)) as unknown as Record<string, unknown>,
      press: (key) => page.keyboard.press(key),
      wait: (ms) => page.waitForTimeout(ms),
      // The launch's own viewport is Playwright's (openSession set it): a rung's override is cleared on the ladder's session and this puts the launch's back.
      ...(observed.mode === 'headless' ? { restoreViewport: (width: number, height: number) => page.setViewportSize({ width, height }) } : {}),
    };
    const st = await readState(perfPage);
    const hiddenWhy = worldRefusal({ mode: observed.mode, visibility: st.visibility, software: false, gpu: rendererAtLogin.gpu });
    if (hiddenWhy) return fail('refused', hiddenWhy, { observed });
    const renderer = await readRenderer(perfPage);
    const baseState: BaseState = { innerWidth: st.innerWidth, innerHeight: st.innerHeight, dpr: st.dpr, ratio: renderer.pixelRatio ?? st.dpr, panelsOpen: st.panelsOpen, panelIds: st.panelIds };
    const shownBase = { innerWidth: baseState.innerWidth, innerHeight: baseState.innerHeight, dpr: baseState.dpr, ratio: baseState.ratio, panelsOpen: baseState.panelsOpen, panelIds: baseState.panelIds };
    if (observed.mode === 'headed') {
      const win = (await browserApi.cdp('Browser.getWindowForTarget')) as { bounds: BaseState['bounds'] };
      baseState.bounds = win.bounds;
    }
    const steps = buildSteps({ browser: browserApi, target: opts.target, base: baseState, panelKeys: opts.panels });
    const rows = buildRungRows(steps, opts.target, baseState, st.buffer ?? [renderer.canvas.width, renderer.canvas.height]);
    // 4. The measurement: perf-ablate's session over the rungs.
    const dir = join(opts.runsDir, opts.label);
    const launchLabel = `launch-${p.index + 1}-${arm.id}`;
    const aopts: AblateOptions = {
      scenario: scenario.name, ablate: rows.map((r) => r.name), slices: opts.slices, sliceMs: opts.sliceMs, settleMs: opts.settleMs, seed: opts.seed, label: launchLabel, runsDir: dir, json: false,
      settlePopulation: false, refusalDrop: true, attended: opts.attended, rows, refreshMs,
      sliceProbe: async (pg: PerfPage) => pg.evaluate('document.visibilityState'),
    };
    // perf-ablate logs why a run stopped (a rung's revert that left the browser changed ends the run); keep those lines to put the reason on the launch.
    const lines: string[] = [];
    const ablateDeps: PerfAblateDeps = { ...deps, log: (s: string) => { lines.push(s); deps.log(s); } };
    const out = await ablateOnSession(aopts, ablateDeps, scenario, pre, { page: perfPage, close: async () => undefined }, { rendererAtLogin, report: went.report });
    const recFile = join(dir, launchLabel, 'records.json');
    if (!out.result || !existsSync(recFile)) {
      const why = scheduleFailureReason(lines);
      return fail('failed', `the measurement ended without a result (exit ${out.exitCode})${why ? `: ${why}` : ''}`, { observed, baseState: shownBase, exitCode: out.exitCode });
    }
    const records = JSON.parse(readFileSync(recFile, 'utf8')) as SliceRecord[];
    const hiddenWhy2 = hiddenSliceRefusal(observed.mode, records);
    if (hiddenWhy2) return fail('refused', hiddenWhy2, { observed, baseState: shownBase, exitCode: out.exitCode });
    const refused: Record<string, { reason?: string }> = {};
    for (const [n, r] of Object.entries(out.result.ablations)) if (r.refused) refused[n] = { reason: `${r.reason ?? 'refused'}` };
    const analysis = analyzeLadder(records, rows, refused, { cycles: opts.slices, refreshMs, seed: opts.seed });
    const crowdBad = out.result.crowd && !out.result.crowd.stationary ? `the crowd was not stationary: ${out.result.crowd.reasons.join('; ')}` : null;
    if (!out.result.pinsHeldAtEnd) return fail('failed', 'a scenario pin no longer held at the end of the launch: the numbers are not trustworthy', { observed, baseState: shownBase, analysis, exitCode: out.exitCode });
    if (crowdBad) return fail('failed', crowdBad, { observed, baseState: shownBase, analysis, exitCode: out.exitCode });
    return { ...base, observed, baseState: shownBase, analysis, exitCode: out.exitCode };
  } finally {
    try { if (deps.cleanup && entered) { const pg = entered.page; await deps.cleanup({ evaluate: (js: string) => pg.evaluate(js), waitForTimeout: (ms: number) => pg.waitForTimeout(ms) }, scenario); } } catch (e) { log(`[perf-ladder] cleanup failed: ${(e as Error).message}`); }
    try { await entered?.browser.close().catch(() => undefined); } finally { await deps.closeOwnPages(); }
  }
}

export function defaultLadderDeps(opts: LadderOptions, log: (s: string) => void, argv: string[] = process.argv.slice(2)): LadderDeps {
  const env = ctlEnv();
  const abl = defaultDeps(log, { argv, attended: opts.attended });
  let ctl: BrowserCtl | null = null;
  const ctx: RealCtx = { opts, deps: abl, log };
  return {
    loadScenario: abl.loadScenario, runLive: abl.runLive, ctlEnv: env,
    requestLaunch: async (spec) => { ctl ??= new BrowserCtl(env.dir as string, { waitS: env.waitS }); return ctl.request(spec); },
    observeCurrent: async () => (await probeBlank(null)).observed,
    runLaunch: (p, arm, pre, scenario, restart) => runRealLaunch(ctx, p, arm, pre, scenario, restart),
    now: () => new Date(), log,
  };
}

export function formatLadderSummary(r: LadderResult): string[] {
  return formatLadderMd(r).split('\n');
}

export async function main(argv: string[], deps?: LadderDeps): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  let opts: LadderOptions;
  try { opts = parseLadderArgs(argv); } catch (e) {
    log(`[perf-ladder] ${(e as Error).message}`);
    log('usage: perf-ladder --scenario <name> --target <W>x<H>@<dpr> [--panels F12,F8] [--arms headless,headed,headed-dsf] [--per-arm 3] [--slices 4] [--slice-ms 4000] [--runs-dir D] [--label L] [--attended] [--json]');
    return EXIT_USAGE;
  }
  if (!opts.attended) { const bad = idleOverrideProblem(); if (bad) { log(`[perf-ladder] ${bad}`); return EXIT_USAGE; } }
  const { result, exitCode } = await runLadder(opts, deps ?? defaultLadderDeps(opts, log, argv));
  if (result) { if (opts.json) console.log(JSON.stringify(result, null, 2)); else for (const l of formatLadderSummary(result)) console.log(l); }
  return exitCode;
}

// Run only as the entry point: the tests import parseLadderArgs / runLadder.
if (process.argv[1] && /perf-ladder\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[perf-ladder] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    if (code === EXIT_PREFLIGHT_ERROR || code === EXIT_PREFLIGHT_SKIP || code === EXIT_USAGE) process.exit(code);
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}

