/**
 * perf-pixel-twin - the live pixel proof for the DreamWeave perf switches: creature walk, offscreen objects and lodfast change the
 * cost of a frame and nothing it shows.
 *
 *   npx tsx tools/perf-pixel-twin.ts [--scenario ml-fight-replay] [--frames 40] [--span-ms 60000] [--sweep-deg 360] [--warm 3]
 *                                    [--time-of-day 0.5] [--settle-ms 8000] [--save-every N] [--require-acgl2] [--retries N] [--label L] [--runs-dir D] [--attended] [--param k=v]
 *
 * One login, the scenario (perf-ablate's session: same URL, account, goto, pins and crowd cleanup, under the same live lock and
 * preflight, tools/lib/perf-preflight.ts runLive), then `--frames` samples spread over `--span-ms` while the character's yaw turns
 * `--sweep-deg` at a steady rate (so creatures cross the screen edges both ways). Each sample is ONE synchronous page task that runs
 * the game loop's own frame per arm with time, animation and camera held still and compares the canvases byte for byte (the
 * mechanism, every arm and every control are described in tools/lib/pixel-twin-lib.ts). `--time-of-day` overrides the scenario's
 * time pin (noon is 0.5: the sun shadows are live there; the pin check then holds the run to the override).
 *
 * Writes <runs-dir>/<label>/pixel-twin.json (every sample: per comparison differing pixels, max channel delta, box; per arm the
 * switch states and the work they did). For every sample that differs (or whose repeat control differs) it saves the arms' PNGs and
 * a diff PNG per nonzero comparison (frame-NN-<arm>.png, frame-NN-diff-<comparison>.png), and once, the first observed positive
 * control (frame-NN-diff-injVsOff.png), so the report shows what a detected difference looks like.
 *
 * Exit codes: 0 every sample identical and trusted, and the positive control observed at least once; 4 a trusted sample differs;
 * 3 untrusted (a sample's repeat control differed, a capture frame did not draw the world once, a switch did not take, the control
 * was available and unobserved, or never available; also a software rasteriser, a teleport or pin that failed, or the game loop not
 * found); 10 / 2 the preflight skipped / errored; 64 bad arguments; 75 another tool holds the account; 1 an unexpected failure.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps, preflightPortsFlag, type PerfAblateDeps } from './perf-ablate.ts';
import { EXIT_PREFLIGHT_ERROR, EXIT_PREFLIGHT_SKIP, idleOverrideProblem, type PreflightResult } from './lib/perf-preflight.ts';
import { formatRenderer, readRenderer } from './lib/perf-renderer.ts';
import { CrowdSpawnError, CrowdTargetError } from './lib/crowd-spawn.ts';
import { gotoFailureText, type PerfScenario } from './lib/perf-scenario.ts';
import type { PreparedScenario, StepSessionMarker } from './lib/perf-step-prep.ts';
import { RETRY_WAIT_MS, parseRetries, retrySummary, withProbeRetries, type AttemptRecord } from './lib/perf-pixel-retry.ts';
import {
  ARMS, COMPARISONS, EXIT_UNTRUSTED, INJ_MIN_PIXELS, FINISH_INSTALL_JS, INSTALL_TWIN_JS, SWITCH_COMPARISONS, UNINSTALL_TWIN_JS,
  armPngTask, diffPngTask, formatSampleRow, judgeRun, judgeSample, sampleTwinTask, type Arm, type SampleResult,
} from './lib/pixel-twin-lib.ts';
import { SH_FAR_EVERY } from '../packages/renderer/src/dreamweave/gfx/shadows/constants.ts';

export const EXIT_USAGE = 64;
export const DEFAULT_SCENARIO = 'ml-fight-replay';
export const DEFAULT_FRAMES = 40;
export const DEFAULT_SPAN_MS = 60_000;
export const DEFAULT_SWEEP_DEG = 360;
/** Warm frames per arm: warm + 1 renders per arm puts exactly one far-cascade render inside every arm (SH_FAR_EVERY 4). */
export const DEFAULT_WARM = SH_FAR_EVERY - 1;
export const DEFAULT_SETTLE_MS = 8000;
/** After each yaw step, the hold before the sample (the camera's easing finishes; 1.5 s sufficed live after the sweep stopped). */
export const DEFAULT_HOLD_MS = 2000;
/** The yaw sweep's step period (ms): small steps, so the turn is slow and steady between samples. */
export const SWEEP_STEP_MS = 50;

export interface TwinOptions {
  scenario: string; frames: number; spanMs: number; sweepDeg: number; warm: number; timeOfDay: number | null; settleMs: number; holdMs: number;
  label: string; runsDir: string; attended: boolean;
  /** Set by the perf-steps runner only: recorded in pixel-twin.json (top level) so a warm, reused session is visible. */
  stepSession?: StepSessionMarker;
  /** Extra attempts for a sample whose positive control could not hide its target (perf-pixel-retry.ts). */
  retries: number;
  /** Save the ALL and OFF captures and their diff for every Nth sample even when identical (0: only samples that differ): the screenshots a report shows. */
  saveEvery: number;
  /** `--require-acgl2`: a page without the acgl2 contract makes every sample untrusted (exit 3) instead of running without the ACGL2 arm. */
  requireAcgl2: boolean;
}

export function parseArgs(argv: string[], now: () => Date = () => new Date()): TwinOptions {
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`unexpected argument '${a}'`);
    const key = a.slice(2);
    if (key === 'attended' || key === 'require-acgl2') { flags.set(key, true); continue; }
    if (!['scenario', 'frames', 'span-ms', 'sweep-deg', 'warm', 'time-of-day', 'settle-ms', 'hold-ms', 'save-every', 'retries', 'label', 'runs-dir', 'param', 'attach', 'preflight-ports'].includes(key)) throw new Error(`unknown flag '${a}'`);
    const v = argv[i + 1];
    if (key === 'attach') { if (v !== undefined && !v.startsWith('--')) i++; continue; }
    if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
    i++;
    if (key === 'param' || key === 'preflight-ports') continue; // read by game-session's paramArgs / preflightPorts
    flags.set(key, v);
  }
  const int = (k: string, dflt: number, min: number): number => {
    const raw = flags.get(k);
    if (raw === undefined) return dflt;
    const n = Number(raw);
    if (typeof raw !== 'string' || !Number.isInteger(n) || n < min) throw new Error(`--${k} must be an integer >= ${min}, got '${String(raw)}'`);
    return n;
  };
  preflightPortsFlag(argv);
  const scenario = typeof flags.get('scenario') === 'string' ? (flags.get('scenario') as string) : DEFAULT_SCENARIO;
  const warm = int('warm', DEFAULT_WARM, 0);
  if (warm + 1 < SH_FAR_EVERY) throw new Error(`--warm must be at least ${SH_FAR_EVERY - 1}: the far shadow cascade renders every ${SH_FAR_EVERY} renders, and an arm with fewer would capture the previous arm's far map`);
  let timeOfDay: number | null = null;
  const tod = flags.get('time-of-day');
  if (tod !== undefined) {
    const t = Number(tod);
    if (typeof tod !== 'string' || !Number.isFinite(t) || t < 0 || t >= 1) throw new Error(`--time-of-day must be a day fraction in [0, 1), got '${String(tod)}'`);
    timeOfDay = t;
  }
  const label = typeof flags.get('label') === 'string' ? (flags.get('label') as string) : `pixel-twin-${scenario}-${now().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}`;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(label)) throw new Error(`--label must be letters, digits, . _ - only, got '${label}'`);
  const sweep = flags.get('sweep-deg');
  const sweepDeg = sweep === undefined ? DEFAULT_SWEEP_DEG : Number(sweep);
  if (!Number.isFinite(sweepDeg)) throw new Error(`--sweep-deg must be a number, got '${String(sweep)}'`);
  return {
    scenario, frames: int('frames', DEFAULT_FRAMES, 1), spanMs: int('span-ms', DEFAULT_SPAN_MS, 0), sweepDeg, warm, timeOfDay,
    settleMs: int('settle-ms', DEFAULT_SETTLE_MS, 0), holdMs: int('hold-ms', DEFAULT_HOLD_MS, 0), saveEvery: int('save-every', 0, 0), label,
    runsDir: typeof flags.get('runs-dir') === 'string' ? resolve(flags.get('runs-dir') as string) : DEFAULT_RUNS_DIR,
    attended: flags.get('attended') === true, requireAcgl2: flags.get('require-acgl2') === true,
    retries: parseRetries(typeof flags.get('retries') === 'string' ? (flags.get('retries') as string) : undefined),
  };
}

/** The scenario with the time pin overridden (the goto applies it and the pin checks hold the run to it). */
export function withTimeOfDay(s: PerfScenario, timeOfDay: number | null): PerfScenario {
  return timeOfDay === null ? s : { ...s, pins: { ...s.pins, timeOfDay } };
}

/** Page task: turn the character's yaw from `startRad` by `sweepRad` over `spanMs`, in SWEEP_STEP_MS steps (a page interval). */
export function startSweepTask(startRad: number, sweepRad: number, spanMs: number): string {
  return `(() => {
  if (window.__twinSweep) clearInterval(window.__twinSweep.id);
  const t0 = performance.now(), span = ${Math.max(1, spanMs)};
  const st = { id: 0, yaw: ${startRad} };
  st.id = setInterval(() => { const f = Math.min(1, (performance.now() - t0) / span); st.yaw = ${startRad} + ${sweepRad} * f; window.acDebug.setPlayerYaw(st.yaw); }, ${SWEEP_STEP_MS});
  window.__twinSweep = st;
  return true;
})()`;
}
const STOP_SWEEP_JS = `(() => { const s = window.__twinSweep; if (s) clearInterval(s.id); delete window.__twinSweep; return true; })()`;

/** Page tasks: turn acgl2 on once so its lazy build and its world feed's replay happen before the first sample, then put the switch back as it was. */
const PREBUILD_ACGL2_POLLS = 40;
const PREBUILD_ACGL2_FEED_MS = 6000;
const PREBUILD_ACGL2_START_JS = `(() => {
  const d = window.acDebug, ac = window.__ac;
  if (!d || typeof d.setAcgl2 !== 'function' || typeof d.acgl2Info !== 'function' || !ac || !ac.acgl2) return false;
  window.__twinAcgl2Prev = ac.acgl2.enabled === true;
  d.setAcgl2(true);
  return true;
})()`;
const PREBUILD_ACGL2_POLL_JS = `(() => { const i = window.acDebug.acgl2Info(); return !!(i && i.built && i.healthOk); })()`;
const PREBUILD_ACGL2_END_JS = `(() => { window.acDebug.setAcgl2(window.__twinAcgl2Prev === true); delete window.__twinAcgl2Prev; return true; })()`;

/**
 * acgl2 builds lazily on its first enable (a module import, then a program link and the world feed's replay): build it BEFORE sampling, or the
 * first samples' ACGL2 arm flips it on for a few frames, reads `acgl2On false` and is untrusted (the first live run, 2026-12-12, sample 0).
 * A page without `acDebug.acgl2Info` (a build before acgl2, or a fake page) skips this. The switch is put back as it was whatever happens;
 * a build that does not finish in `polls` seconds is reported and the run goes on (its ACGL2 arm then reads off, as before).
 */
export async function prebuildAcgl2(
  page: { evaluate(js: string): Promise<unknown>; waitForTimeout(ms: number): Promise<void> }, log: (s: string) => void,
  polls = PREBUILD_ACGL2_POLLS, feedMs = PREBUILD_ACGL2_FEED_MS,
): Promise<'skipped' | 'built' | 'not-built'> {
  if (!(await page.evaluate(PREBUILD_ACGL2_START_JS))) return 'skipped';
  let built = false;
  try {
    for (let i = 0; i < polls && !built; i++) { await page.waitForTimeout(1000); built = (await page.evaluate(PREBUILD_ACGL2_POLL_JS)) === true; }
  } finally {
    await page.evaluate(PREBUILD_ACGL2_END_JS);
  }
  log(`[pixel-twin] acgl2 ${built ? 'built before sampling' : `NOT built after ${polls} s (the ACGL2 arm reads off)`}`);
  if (built) await page.waitForTimeout(feedMs);
  return built ? 'built' : 'not-built';
}

interface SavedPng { frame: number; file: string }
export interface TwinResult {
  schema: 1; kind: 'pixel-twin'; label: string; scenario: string; at: string; timeOfDay: number; stepSession?: StepSessionMarker;
  options: Omit<TwinOptions, 'runsDir' | 'label' | 'stepSession'>; attended: boolean; preflight: PreflightResult;
  renderer: unknown; samples: Array<SampleResult & { i: number; yawDeg: number; atMs: number; verdict: string; reasons: string[]; attempts: number; earlierUntrusted: AttemptRecord[] }>;
  pngs: SavedPng[]; exitCode: number; summary: string;
}

const dataUrlToBytes = (u: unknown): Buffer | null => (typeof u === 'string' && u.startsWith('data:image/png;base64,') ? Buffer.from(u.slice(22), 'base64') : null);

export async function runTwin(opts: TwinOptions, deps: PerfAblateDeps): Promise<number> {
  let scenario: PerfScenario;
  try { scenario = withTimeOfDay(deps.loadScenario(opts.scenario), opts.timeOfDay); } catch (e) { deps.log(`[pixel-twin] ${(e as Error).message}`); return EXIT_USAGE; }
  return deps.runLive(async (pre) => {
    let session: Awaited<ReturnType<PerfAblateDeps['openSession']>> | null = null;
    try {
      session = await deps.openSession(scenario);
      return await twinOnSession(opts, deps, scenario, pre, session.page);
    } catch (e) {
      if (e instanceof CrowdTargetError) { deps.log(`[pixel-twin] ${scenario.name}: refused: ${e.message}`); return EXIT_UNTRUSTED; }
      throw e;
    } finally {
      try {
        if (session) await session.page.evaluate(STOP_SWEEP_JS).catch(() => undefined);
        if (session) await session.page.evaluate(UNINSTALL_TWIN_JS).catch(() => undefined);
        if (session && deps.cleanup) await deps.cleanup(session.page, scenario).catch((e: unknown) => deps.log(`[pixel-twin] crowd cleanup failed: ${(e as Error).message}`));
      } finally {
        try { await session?.close(); } finally { await deps.closeOwnPages(); }
      }
    }
  });
}

/**
 * The sampling on a session already in the world (runTwin's, and tools/perf-steps.ts's for a step). `prepared`: see ablateOnSession in perf-ablate.ts (the scenario is
 * already in place, no goto). The twin hooks and the sweep this installs are taken off again on every way out, so the next step finds a clean page.
 */
export async function twinOnSession(
  opts: TwinOptions, deps: PerfAblateDeps, scenario: PerfScenario, pre: PreflightResult, page: Awaited<ReturnType<PerfAblateDeps['openSession']>>['page'],
  prepared?: PreparedScenario, onPrepared?: (p: PreparedScenario) => void | Promise<void>,
): Promise<number> {
  try { return await twinBody(opts, deps, scenario, pre, page, prepared, onPrepared); } finally {
    await page.evaluate(STOP_SWEEP_JS).catch(() => undefined);
    await page.evaluate(UNINSTALL_TWIN_JS).catch(() => undefined);
  }
}

async function twinBody(
  opts: TwinOptions, deps: PerfAblateDeps, scenario: PerfScenario, pre: PreflightResult, page: Awaited<ReturnType<PerfAblateDeps['openSession']>>['page'],
  prepared?: PreparedScenario, onPrepared?: (p: PreparedScenario) => void | Promise<void>,
): Promise<number> {
  const log = deps.log;
  if (prepared) log(`[pixel-twin] ${scenario.name}: already prepared by the step runner (pins re-applied and held); no login read, no goto`);
  else {
    const r0 = await readRenderer(page);
    log(`[pixel-twin] renderer ${formatRenderer(r0)}`);
    if (r0.software) { log('[pixel-twin] software rasteriser: refused (attach a hardware-GPU browser)'); return EXIT_UNTRUSTED; }
    let went;
    try { went = await deps.goto(page, scenario); } catch (e) {
      if (e instanceof CrowdSpawnError) { log(`[pixel-twin] ${scenario.name}: the spawn step failed: ${e.message}`); return EXIT_UNTRUSTED; }
      throw e;
    }
    if (!went.arrived || !went.report) { log(`[pixel-twin] ${scenario.name}: ${gotoFailureText(went)}`); return EXIT_UNTRUSTED; }
    for (const c of went.report.checks.filter((x) => !x.ok)) log(`[pixel-twin] pin FAIL ${c.pin}: want ${JSON.stringify(c.want)} got ${JSON.stringify(c.got)}`);
    if (!went.report.held) { log(`[pixel-twin] ${scenario.name}: a pin did not hold`); return EXIT_UNTRUSTED; }
    if (onPrepared) await onPrepared({ rendererAtLogin: r0, report: went.report });
  }
  const renderer = await readRenderer(page);
  log(`[pixel-twin] time of day ${scenario.pins.timeOfDay}${opts.timeOfDay !== null ? ' (override)' : ' (scenario pin)'}; settling ${opts.settleMs} ms`);
  await page.waitForTimeout(opts.settleMs);
  const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
  if (!inst.ok) { log(`[pixel-twin] ${inst.why}`); return EXIT_UNTRUSTED; }
  await page.waitForTimeout(1500);
  const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean; seen: number };
  if (!fin.found) { log(`[pixel-twin] the game loop callback was not found (${fin.seen} world renders seen while watching)`); return EXIT_UNTRUSTED; }
  log(`[pixel-twin] game loop found (${fin.seen} world renders while watching)`);
  await prebuildAcgl2(page, log);
  const startYaw = 0;
  await page.evaluate(`window.acDebug.setPlayerYaw(${startYaw})`);
  await page.waitForTimeout(2500); // the camera settles on the first heading
  const dir = join(opts.runsDir, opts.label);
  mkdirSync(dir, { recursive: true });
  const task = sampleTwinTask({ warm: opts.warm });
  const samples: TwinResult['samples'] = [];
  const pngs: SavedPng[] = [];
  // The sweep is stepped: between samples the yaw turns one step at a steady rate over `ramp`, then holds for `holdMs` so the
  // camera's own easing (CameraController's viewer-frame stiffness) has finished before the sample: a sample taken while the
  // camera still eases is not a still frame (the first live run, 2026-12-08: every sample during a continuous sweep failed the
  // repeat control, every one after it passed).
  const ramp = opts.frames > 0 ? opts.spanMs / opts.frames : 0;
  const stepRad = opts.frames > 0 ? (opts.sweepDeg * Math.PI) / 180 / opts.frames : 0;
  log(`[pixel-twin] ${opts.frames} samples, yaw sweep ${opts.sweepDeg} deg in steps of ${((stepRad * 180) / Math.PI).toFixed(1)} deg (each turned over ${Math.round(ramp)} ms, then held ${opts.holdMs} ms), ${opts.warm} warm frames + 1 capture per arm, arms ${ARMS.join(' ')}`);
  log('  i     yaw  comparisons (px/max delta/box x0,y0,x1,y1 or 0)  | controls | ALL arm work  verdict');
  const t0 = Date.now();
  let savedControl = false;
  const save = async (i: number, name: string, js: string): Promise<void> => {
    const bytes = dataUrlToBytes(await page.evaluate(js));
    if (!bytes) { log(`[pixel-twin] frame ${i}: ${name} could not be encoded`); return; }
    const file = join(dir, `frame-${String(i).padStart(2, '0')}-${name}.png`);
    writeFileSync(file, bytes); pngs.push({ frame: i, file });
  };
  let skipLogged = false;
  for (let i = 0; i < opts.frames; i++) {
    const yawRad = startYaw + stepRad * i;
    if (i > 0) {
      await page.evaluate(startSweepTask(yawRad - stepRad, stepRad, ramp));
      await page.waitForTimeout(ramp + SWEEP_STEP_MS * 2);
      await page.evaluate(STOP_SWEEP_JS);
      await page.evaluate(`window.acDebug.setPlayerYaw(${yawRad})`);
    }
    await page.waitForTimeout(opts.holdMs);
    // A sample whose positive control could not hide its target is asked again (up to opts.retries more times) before it is reported untrusted: the scene at that moment may simply have had nothing for the control to hide.
    const tried = await withProbeRetries(
      async () => await page.evaluate(task) as SampleResult,
      (r) => { const v = judgeSample(r, { requireAcgl2: opts.requireAcgl2 }); return v.verdict === 'untrusted' ? v.reasons : []; },
      opts.retries, () => page.waitForTimeout(RETRY_WAIT_MS),
    );
    const s = tried.value;
    const yawDeg = (((yawRad ?? 0) * 180) / Math.PI) % 360;
    const j = judgeSample(s, { requireAcgl2: opts.requireAcgl2 });
    if (s.ok && !s.acgl2Available && !skipLogged) { skipLogged = true; log('[pixel-twin] ACGL2 arm skipped: the page has no acDebug.setAcgl2 / __ac.acgl2' + (opts.requireAcgl2 ? ' (--require-acgl2: every sample is untrusted)' : '')); }
    samples.push({ ...s, i, yawDeg, atMs: Date.now() - t0, verdict: j.verdict, reasons: j.reasons, attempts: tried.attempts, earlierUntrusted: tried.earlier });
    for (const e of tried.earlier) log(`[pixel-twin] sample ${i}: attempt ${e.attempt} untrusted (${e.reasons.join('; ')}); retrying`);
    if (tried.attempts > 1) log(`[pixel-twin] sample ${i}: ${tried.reasons.length ? 'still untrusted' : 'trusted'} after ${tried.attempts} attempts`);
    log(formatSampleRow(i, yawDeg, s, { requireAcgl2: opts.requireAcgl2 }));
    if (s.drift && ((s.drift.repeat?.pixels ?? 0) > 0 || (s.drift.consecutive?.pixels ?? 0) > 0)) for (const [k, d] of Object.entries(s.drift)) log(`      drift ${k}: ${JSON.stringify(d)}`);
    const switchDiff = SWITCH_COMPARISONS.some((k) => (s.cmp[k]?.n ?? 0) > 0);
    const repeatDiff = (s.cmp.repeat?.n ?? 0) > 0;
    if (s.ok && (switchDiff || repeatDiff)) {
      const arms = new Set<Arm>(['ALL', 'OFF']);
      for (const [k, a, b] of COMPARISONS) if ((s.cmp[k]?.n ?? 0) > 0 && k !== 'injVsOff' && k !== 'acgl2VsOff') { arms.add(a); arms.add(b); await save(i, `diff-${k}`, diffPngTask(a, b)); }
      for (const a of arms) await save(i, a, armPngTask(a));
    } else if (s.ok && opts.saveEvery > 0 && i % opts.saveEvery === 0) {
      for (const a of ['ALL', 'OFF'] as const) await save(i, a, armPngTask(a));
      await save(i, 'diff-allVsOff', diffPngTask('ALL', 'OFF'));
    }
    // Report only (acgl2VsOff is not a switch comparison: its pixel counts never change the verdict or the exit code). Two renderers differ in nearly every sample, so its PNGs follow --save-every like the ALL / OFF captures.
    if (s.ok && (s.cmp.acgl2VsOff?.n ?? 0) > 0 && opts.saveEvery > 0 && i % opts.saveEvery === 0) {
      await save(i, 'diff-acgl2VsOff', diffPngTask('ACGL2', 'OFF'));
      for (const a of ['ACGL2', 'OFF'] as const) await save(i, a, armPngTask(a));
    }
    if (s.ok && !savedControl && s.injected && (s.cmp.injVsOff?.n ?? 0) >= INJ_MIN_PIXELS) {
      savedControl = true;
      await save(i, 'diff-injVsOff', diffPngTask('INJ', 'OFF'));
    }
  }
  await page.evaluate(STOP_SWEEP_JS);
  const endPins = await deps.readPins(page, scenario);
  const run = judgeRun(samples, { requireAcgl2: opts.requireAcgl2 });
  let exitCode = run.exitCode;
  if (!endPins.held) {
    for (const c of endPins.checks.filter((x) => !x.ok)) log(`[pixel-twin] end pin FAIL ${c.pin}: want ${JSON.stringify(c.want)} got ${JSON.stringify(c.got)}`);
    if (exitCode === 0) exitCode = EXIT_UNTRUSTED;
  }
  const { label, runsDir: _r, stepSession, ...rest } = opts;
  const result: TwinResult = {
    schema: 1, kind: 'pixel-twin', label, scenario: scenario.name, at: deps.now().toISOString(), timeOfDay: scenario.pins.timeOfDay, ...(stepSession ? { stepSession } : {}),
    options: rest, attended: opts.attended, preflight: pre, renderer, samples, pngs, exitCode, summary: run.summary,
  };
  writeFileSync(join(dir, 'pixel-twin.json'), JSON.stringify(result, null, 2) + '\n');
  log(`[pixel-twin] ${run.summary}; exit ${exitCode}`);
  log(`[pixel-twin] ${retrySummary(samples.map((x) => ({ attempts: x.attempts, untrusted: x.verdict === 'untrusted' })))}`);
  for (const p of pngs) log(`[pixel-twin] png ${p.file}`);
  log(`[pixel-twin] wrote ${join(dir, 'pixel-twin.json')}`);
  return exitCode;
}

export async function main(argv: string[], deps?: PerfAblateDeps): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  let opts: TwinOptions;
  try { opts = parseArgs(argv); } catch (e) { log(`[pixel-twin] ${(e as Error).message}`); return EXIT_USAGE; }
  if (!opts.attended) { const bad = idleOverrideProblem(); if (bad) { log(`[pixel-twin] ${bad}`); return EXIT_USAGE; } }
  return runTwin(opts, deps ?? defaultDeps(log, { argv, attended: opts.attended }));
}

if (process.argv[1] && /perf-pixel-twin\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[pixel-twin] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    if (code === EXIT_PREFLIGHT_ERROR || code === EXIT_PREFLIGHT_SKIP || code === EXIT_USAGE) process.exit(code);
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
