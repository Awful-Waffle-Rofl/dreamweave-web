/**
 * perf-trace's parts (the CLI and the live wiring: tools/perf-trace.ts; the summarizer: tools/lib/trace-summary.ts).
 *
 * What a run is: enter a perf-lab scenario with its pins, optionally move the lab toward a player's browser (a window size and pixel ratio, open panels: the ladder's own steps),
 * let it settle, record one UNTRACED window with the frame recorder (work ms, phases, rAF intervals, effective fps, slow-frame %), then one TRACED window of the same length with a
 * browser-level Chrome trace running (all processes: renderer, GPU process, viz, browser), then report both so the cost of tracing is visible and the traced numbers are not mistaken for
 * the untraced ones. The trace is read off the browser as a gzip stream (Tracing.start with transferMode ReturnAsStream, IO.read) and summarized by trace-summary.ts.
 *
 * Everything here is pure or takes its browser as an argument: the tests drive `runTrace` with a fake session and a fake CDP that serves a REAL recorded trace
 * (tests/fixtures/trace/, made by tools/gen-trace-fixture.ts).
 */
import { createWriteStream, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { FRAME_PHASES } from '../../packages/renderer/src/telemetry/MainThreadCost.ts';
import { GFX_PRESET_ORDER, type GfxPreset } from '../../packages/renderer/src/dreamweave/gfx/contract.ts';
import { TIER_ROWS } from '../../packages/renderer/src/dreamweave/gfx/qualityTiers.ts';
import { EXIT_PREFLIGHT_SKIP } from './perf-preflight.ts';
import { median } from './perf-stats.ts';
import { RENDER_SPLIT_KEYS, gpuSummary, type RecordedFrame } from './perf-frame-recorder.ts';
import { SLOW_FRAME_FACTOR, metricSeries, sliceFrameRate, usableIntervals } from './perf-ablate-lib.ts';
import { parseTarget, targetText, type Target } from './ladder-lib.ts';
import type { PerfScenario, PinReport } from './perf-scenario.ts';
import type { PreflightResult } from './perf-preflight.ts';
import { redactDeep } from './trace-redact.ts';
import { formatSummaryMd, identify, readTraceFile, summarizeTrace, type TraceEvent, type TraceSummary } from './trace-summary.ts';

export const TRACE_RUN_SCHEMA = 1;
export const EXIT_USAGE = 64;
export const EXIT_REFUSED = 3;
export const DEFAULT_RUNS_DIR = join(homedir(), 'perf-lab', 'runs');
export const DEFAULT_SECONDS = 5;
export const DEFAULT_SETTLE_MS = 3000;

/** The categories the trace records (the task's list). `disabled-by-default-v8.cpu_profiler` is what makes the per-function split possible; `devtools.timeline` carries FireAnimationFrame and GC. */
export const TRACE_CATEGORIES: readonly string[] = [
  'toplevel', 'benchmark', 'gpu', 'viz', 'cc', 'blink', 'v8', 'devtools.timeline', 'disabled-by-default-devtools.timeline', 'disabled-by-default-devtools.timeline.frame',
  'disabled-by-default-v8.cpu_profiler', 'disabled-by-default-gpu.service', 'disabled-by-default-gpu.device', 'latencyInfo', 'renderer.scheduler', 'input',
];

// ---------------------------------------------------------------------------------------------------------------------
// Arguments

export interface TraceOptions {
  scenario: string;
  /** The quality tier row to apply in full (preset and every tier row); null = the scenario's own. */
  preset: GfxPreset | null;
  target: Target | null;
  panels: string[];
  seconds: number;
  settleMs: number;
  label: string;
  runsDir: string;
  attended: boolean;
}

const VALUE_FLAGS = ['scenario', 'preset', 'target', 'panels', 'seconds', 'settle-ms', 'label', 'runs-dir', 'param', 'gpu', 'attach', 'preflight-ports'];
const BOOL_FLAGS = ['attended'];

/** Parse argv; throws a one-line message on bad input (exit 64). The flags game-session reads itself (--param, --gpu, --attach, --preflight-ports) are accepted and left alone. */
export function parseTraceArgs(argv: string[], now: () => Date = () => new Date()): TraceOptions {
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
    if (key === 'param' || key === 'preflight-ports') continue;
    flags.set(key, v);
  }
  const scenario = flags.get('scenario');
  if (typeof scenario !== 'string') throw new Error('--scenario <name> is required');
  const presetRaw = flags.get('preset');
  if (presetRaw !== undefined && !GFX_PRESET_ORDER.includes(presetRaw as GfxPreset)) throw new Error(`--preset must be one of ${GFX_PRESET_ORDER.join(', ')}, got '${String(presetRaw)}'`);
  const targetRaw = flags.get('target');
  const panelsRaw = flags.get('panels');
  const panels = typeof panelsRaw === 'string' ? panelsRaw.split(',').map((s) => s.trim()).filter(Boolean) : [];
  for (const k of panels) if (!/^(F\d{1,2}|[A-Za-z0-9]|Escape|Tab)$/.test(k)) throw new Error(`--panels key '${k}' is not a key name (F1..F12, a letter or a digit)`);
  const num = (k: string, d: number, min: number): number => {
    const raw = flags.get(k);
    if (raw === undefined) return d;
    const n = Number(raw);
    if (typeof raw !== 'string' || !Number.isFinite(n) || n < min) throw new Error(`--${k} must be a number >= ${min}, got '${String(raw)}'`);
    return n;
  };
  const label = typeof flags.get('label') === 'string' ? (flags.get('label') as string) : `trace-${scenario}-${now().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}`;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(label)) throw new Error(`--label must be letters, digits, . _ - only, got '${label}'`);
  return {
    scenario, preset: (presetRaw as GfxPreset | undefined) ?? null, target: typeof targetRaw === 'string' ? parseTarget(targetRaw) : null, panels,
    seconds: num('seconds', DEFAULT_SECONDS, 1), settleMs: num('settle-ms', DEFAULT_SETTLE_MS, 0), label,
    runsDir: typeof flags.get('runs-dir') === 'string' ? resolve(flags.get('runs-dir') as string) : DEFAULT_RUNS_DIR, attended: flags.get('attended') === true,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The quality tier

/**
 * The scenario at another tier, in full. `gotoScenarioTask` pins `scenarioTierRows(s)` = TIER_ROWS[s.preset] overlaid with s.tier, through the setters the tier buttons use after
 * `gfx.setPreset(preset, { clearOverrides: true })`. setPreset alone leaves the draw distance, degrade distance, texture rows and far-terrain row where they were
 * (qualityTiers.ts and GfxSettings.ts say so; tests/verify-perf-ablate-tiers.ts pins it), so a scenario that only changed `preset` would measure the OLD tier's rows under the new
 * preset's effects. The five rows a scenario file carries are replaced by the new tier's here; the others (textures, filtering, detail textures, Distant Trees) come from TIER_ROWS[preset] in
 * `scenarioTierRows` already, and the pin check judges them all.
 */
export function withPreset(s: PerfScenario, preset: GfxPreset | null): PerfScenario {
  if (preset === null || preset === s.preset) return s;
  const r = TIER_ROWS[preset];
  return {
    ...s, preset,
    tier: {
      landscapeDrawDistance: r.landscapeDrawDistance as number, degradeDistance: r.degradeDistance as number, adaptiveDegrade: r.adaptiveDegrade as boolean,
      adaptiveDegradeBias: r.adaptiveDegradeBias as number, farTerrainDetail: r.farTerrainDetail as number,
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Window metrics (the frame recorder's view of one window)

export interface Dist { median: number | null; mean: number | null; p95: number | null }
export interface WindowMetrics {
  frames: number;
  seconds: number;
  /** The refresh interval the slow-frame threshold derives from (ms; the blank-page read), or null. */
  refreshMs: number | null;
  slowThresholdMs: number | null;
  effectiveFps: number | null;
  slowPct: number | null;
  /** FramePhaseTimer's frameStep total (the perf lab's primary metric), ms. */
  workMs: Dist;
  rafIntervalMs: Dist;
  gpuMs: { median: number | null; measured: number; frames: number };
  /** Median ms per frame of every phase and the render split. */
  phasesMs: Record<string, number>;
  drawCallsMedian: number | null;
}

function dist(v: readonly number[]): Dist {
  if (v.length === 0) return { median: null, mean: null, p95: null };
  const s = [...v].sort((a, b) => a - b);
  return { median: median(s), mean: s.reduce((a, b) => a + b, 0) / s.length, p95: s[Math.min(s.length - 1, Math.floor((s.length - 1) * 0.95))] };
}

export function windowMetrics(frames: readonly RecordedFrame[], seconds: number, refreshMs: number | null): WindowMetrics {
  const slow = refreshMs === null ? null : SLOW_FRAME_FACTOR * refreshMs;
  const rate = slow === null ? null : sliceFrameRate(frames, slow);
  const intervals = usableIntervals(frames);
  const fps = intervals.length > 0 ? 1000 / (intervals.reduce((a, b) => a + b, 0) / intervals.length) : null;
  const phases: Record<string, number> = {};
  for (const k of [...FRAME_PHASES, ...RENDER_SPLIT_KEYS]) { const v = frames.map((f) => f.cost[k]).filter((x): x is number => typeof x === 'number'); if (v.length > 0) phases[k] = median(v); }
  const calls = frames.map((f) => f.context.drawCalls).filter((x): x is number => typeof x === 'number');
  return {
    frames: frames.length, seconds, refreshMs, slowThresholdMs: slow, effectiveFps: rate?.fps ?? fps, slowPct: rate?.slowPct ?? null,
    workMs: dist(metricSeries(frames, 'work')), rafIntervalMs: dist(intervals),
    gpuMs: { median: gpuSummary(frames).ms, measured: gpuSummary(frames).measured, frames: frames.length }, phasesMs: phases, drawCallsMedian: calls.length > 0 ? median(calls) : null,
  };
}

/** Traced minus untraced, per headline number (null where either side has none): what tracing itself cost. */
export function tracingOverhead(u: WindowMetrics, t: WindowMetrics): Record<string, number | null> {
  const d = (a: number | null, b: number | null): number | null => (a === null || b === null ? null : b - a);
  return { effectiveFps: d(u.effectiveFps, t.effectiveFps), slowPct: d(u.slowPct, t.slowPct), workMsMedian: d(u.workMs.median, t.workMs.median), rafIntervalMsMedian: d(u.rafIntervalMs.median, t.rafIntervalMs.median), gpuMsMedian: d(u.gpuMs.median, t.gpuMs.median) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Recording the trace

/** What the recorder needs of a CDP session (Playwright's CDPSession satisfies it). */
export interface TraceCdp {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  once(event: string, cb: (params: Record<string, unknown>) => void): unknown;
  /** Persistent listener (Tracing.bufferUsage); optional so a minimal fake can omit it. */
  on?(event: string, cb: (params: Record<string, unknown>) => void): unknown;
}

export interface TraceHandle {
  complete: Promise<{ stream?: string; dataLossOccurred?: boolean }>;
  /** The fullest the browser's trace buffer was reported (percent, 0-100; the protocol reports a 0..1 fraction), from Tracing.bufferUsage; null until one was reported. */
  bufferPercentFull: () => number | null;
}

/** The trace buffer asked for: recordAsMuchAsPossible keeps the whole window up to this size (the default mode stops when the buffer fills and loses the END of the window). */
export const TRACE_BUFFER_KB = 400_000;
/** How often the browser reports the buffer fill: the last report can predate the end of the window by this much, so the figure is "at least". */
export const TRACE_BUFFER_REPORT_MS = 100;

/** Start a browser-level trace of every process. The completion listener is registered BEFORE Tracing.start, so the event cannot be missed. */
export async function startTrace(cdp: TraceCdp, categories: readonly string[] = TRACE_CATEGORIES): Promise<TraceHandle> {
  const complete = new Promise<{ stream?: string; dataLossOccurred?: boolean }>((res) => { cdp.once('Tracing.tracingComplete', (p) => res({ stream: p.stream as string | undefined, dataLossOccurred: p.dataLossOccurred as boolean | undefined })); });
  let peak: number | null = null;
  cdp.on?.('Tracing.bufferUsage', (p) => { const v = typeof p.percentFull === 'number' ? p.percentFull * 100 : null;  /* percentFull is a fraction, 0..1 */ if (v !== null) peak = peak === null ? v : Math.max(peak, v); });
  await cdp.send('Tracing.start', { transferMode: 'ReturnAsStream', streamCompression: 'gzip', bufferUsageReportingInterval: TRACE_BUFFER_REPORT_MS, traceConfig: { recordMode: 'recordAsMuchAsPossible', traceBufferSizeInKb: TRACE_BUFFER_KB, includedCategories: [...categories] } });
  return { complete, bufferPercentFull: () => peak };
}

export const TRACE_END_TIMEOUT_MS = 120_000;
export const TRACE_READ_CHUNK = 1 << 20;

/** Stop the trace, read the stream into `file` (gzip as the browser wrote it) and answer its size and whether the browser reported data loss. */
export async function stopTraceToFile(cdp: TraceCdp, h: TraceHandle, file: string, timeoutMs = TRACE_END_TIMEOUT_MS): Promise<{ bytes: number; dataLossOccurred: boolean }> {
  await cdp.send('Tracing.end');
  let timer: NodeJS.Timeout | undefined;
  const done = await Promise.race([h.complete, new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`Tracing.tracingComplete did not arrive within ${timeoutMs} ms`)), timeoutMs); })]).finally(() => clearTimeout(timer));
  if (!done.stream) throw new Error('Tracing.tracingComplete carried no stream handle (transferMode ReturnAsStream was not honoured)');
  mkdirSync(resolve(file, '..'), { recursive: true });
  const out = createWriteStream(file);
  let writeError: Error | null = null;
  out.once('error', (e) => { writeError = e; });
  let bytes = 0;
  try {
    for (;;) {
      const r = (await cdp.send('IO.read', { handle: done.stream, size: TRACE_READ_CHUNK })) as { data: string; base64Encoded?: boolean; eof?: boolean };
      const buf = Buffer.from(r.data, r.base64Encoded ? 'base64' : 'utf8');
      bytes += buf.length;
      if (writeError) throw writeError;
      if (buf.length > 0 && !out.write(buf)) await new Promise<void>((res, rej) => { out.once('drain', () => res()); out.once('error', rej); });
      if (r.eof) break;
    }
  } finally {
    await cdp.send('IO.close', { handle: done.stream }).catch(() => undefined);
    await new Promise<void>((res, rej) => { if (writeError) { rej(writeError); return; } out.once('error', rej); out.end((e?: Error | null) => (e ? rej(e) : res())); });
  }
  return { bytes, dataLossOccurred: done.dataLossOccurred === true };
}

/** Why a trace file cannot answer the question, or null when it holds a renderer main thread and a GPU process main thread. */
export function traceProblem(file: string | readonly TraceEvent[]): string | null {
  const t = identify(typeof file === 'string' ? readTraceFile(file) : file);
  return t.problems.length > 0 ? `the trace lacks what the analysis needs: ${t.problems.join('; ')} (threads named: ${t.threads.map((x) => x.name).filter((v, i, a) => a.indexOf(v) === i).join(', ') || 'none'})` : null;
}

// ---------------------------------------------------------------------------------------------------------------------
// The run

/** What the browser was, for the record: the same GPU at another size or ratio is another measurement. */
export interface Environment {
  renderer: string;
  software: boolean;
  mode: 'headless' | 'headed';
  userAgent: string;
  devicePixelRatio: number;
  inner: [number, number];
  drawingBuffer: [number, number] | null;
  rendererPixelRatio: number | null;
  panelsOpen: boolean;
  panelIds: string[];
  visibility: string;
}

export interface Conditions {
  /** Whether the ladder's steps were applied and the control (drawing buffer, panels window) read what they set. */
  applied: boolean;
  steps: string[];
  reason?: string;
  /** What the steps' node hooks answered (the panels step lists, per key, what it added, replaced or did nothing to), for the record. */
  detail?: unknown;
  /** The environment read after the steps, so the record shows the size and ratio the windows really ran at. */
  after: Environment | null;
}

/** What a run needs of the live world; tools/perf-trace.ts wires the browser to it, the tests wire a fake. */
export interface TraceSession {
  /** The browser as it is (renderer string, mode, window, ratio). */
  environment(): Promise<Environment>;
  /** Put the session into the scenario and apply its pins (the scenario passed in is the preset-overridden one). */
  enterScenario(s: PerfScenario): Promise<{ arrived: boolean; report: PinReport | null; failure?: string }>;
  /** Apply --target and --panels (the ladder's steps) and verify them; a no-op answering applied=true when neither was given. */
  applyConditions(): Promise<Conditions>;
  /** Reset the frame recorder, wait `seconds`, read it. The recorder is installed on the first call. */
  recordWindow(seconds: number): Promise<RecordedFrame[]>;
  /** The browser-level CDP session for Tracing / IO. */
  traceCdp(): TraceCdp;
  /** A scenario pin read at the end (true = every pin still held). */
  pinsHeldAtEnd(): Promise<boolean>;
  /** Put back what applyConditions changed and release the recorder. Answers what could NOT be put back (empty = all restored); a throw counts as a problem too. */
  restore(): Promise<string[]>;
  wait(ms: number): Promise<void>;
  refreshMs: number | null;
}

export interface TraceDeps {
  loadScenario: (name: string) => PerfScenario;
  runLive: (fn: (pre: PreflightResult) => Promise<number>) => Promise<number>;
  /** Open the world: the browser, the login, the recorder-ready page. */
  openSession: (scenario: PerfScenario, opts: TraceOptions) => Promise<{ session: TraceSession; close: () => Promise<void> }>;
  closeOwnPages: () => Promise<void>;
  now: () => Date;
  log: (s: string) => void;
}

export interface TraceRun {
  schema: number; kind: 'perf-trace'; label: string; scenario: string; at: string;
  options: { preset: GfxPreset | null; scenarioPreset: GfxPreset; target: string | null; panels: string[]; seconds: number; settleMs: number; attended: boolean };
  preflight: PreflightResult['facts'] | null;
  environment: Environment | null;
  environmentAfterConditions: Environment | null;
  conditions: Conditions | null;
  pinsHeldAtEnd: boolean | null;
  untraced: WindowMetrics | null;
  traced: WindowMetrics | null;
  tracingOverhead: Record<string, number | null> | null;
  trace: { file: string; bytes: number; dataLossOccurred: boolean; bufferPercentFull: number | null; problem: string | null } | null;
  summary: { json: string; md: string; frames: number; refreshMs: number | null; presentSource: string; late: number; partial: number; dropped: number; unpresented: number; mainBusyMsMedian: number | null; gpuMainBusyMsMedian: number | null } | null;
  files: Record<string, number>;
  refusals: string[];
  notes: string[];
}

/** Thrown by openSession for a browser that cannot do what the run needs: the run is refused (exit 3) with this text, never crashes. */
export class TraceRefusal extends Error {}

/** After Tracing.start: let the profiler and the trace buffer warm up before the window is counted. */
export const TRACE_WARMUP_MS = 250;

export interface TraceOutcome { run: TraceRun | null; exitCode: number }

const NOTES = [
  'The "rAF callbacks (summed)" figure in the summary includes the frame recorder\'s own requestAnimationFrame callback (it runs in the same frame in both windows), so it is a little higher than the game\'s loop alone.',
  'The traced window runs with tracing on: the trace categories (v8 CPU profiler sampling, devtools.timeline, gpu, viz, cc) cost main-thread and GPU-process time, so the traced numbers are higher than the untraced ones; tracingOverhead is traced minus untraced and the untraced window is the one to quote as the cost of the scene.',
  'GPU-process time in the summary is the GPU process main and viz threads, split by the wall-clock window of each renderer frame; it is a time split, not a causal link, and it is not GPU hardware time (the frame recorder\'s gpuMs, a driver timer query, is that).',
  'The per-function split needs a build whose function names survive: a minified bundle without source maps names functions with mangled identifiers and cannot separate three.js from our code (trace a dev-server build for the split).',
];

/** The whole run against injected deps. */
export async function runTrace(opts: TraceOptions, deps: TraceDeps): Promise<TraceOutcome> {
  let scenario: PerfScenario;
  try { scenario = deps.loadScenario(opts.scenario); } catch (e) { deps.log(`[perf-trace] ${(e as Error).message}`); return { run: null, exitCode: EXIT_USAGE }; }
  const scenarioPreset = scenario.preset;
  const effective = withPreset(scenario, opts.preset);
  let outcome: TraceOutcome = { run: null, exitCode: EXIT_PREFLIGHT_SKIP };
  const code = await deps.runLive(async (pre) => { outcome = await traceBody(opts, deps, effective, scenarioPreset, pre); return outcome.exitCode; });
  return { run: code === outcome.exitCode ? outcome.run : null, exitCode: code };
}

async function traceBody(opts: TraceOptions, deps: TraceDeps, scenario: PerfScenario, scenarioPreset: GfxPreset, pre: PreflightResult): Promise<TraceOutcome> {
  const dir = join(opts.runsDir, opts.label);
  mkdirSync(dir, { recursive: true });
  const run: TraceRun = {
    schema: TRACE_RUN_SCHEMA, kind: 'perf-trace', label: opts.label, scenario: scenario.name, at: deps.now().toISOString(),
    options: { preset: opts.preset, scenarioPreset, target: opts.target ? targetText(opts.target) : null, panels: opts.panels, seconds: opts.seconds, settleMs: opts.settleMs, attended: opts.attended },
    preflight: pre.facts, environment: null, environmentAfterConditions: null, conditions: null, pinsHeldAtEnd: null, untraced: null, traced: null, tracingOverhead: null, trace: null, summary: null,
    files: {}, refusals: [], notes: [...NOTES],
  };
  const refuse = (why: string): TraceOutcome => { deps.log(`[perf-trace] REFUSED: ${why}`); run.refusals.push(why); writeRun(dir, run); return { run, exitCode: EXIT_REFUSED }; };
  let opened: { session: TraceSession; close: () => Promise<void> } | null = null;
  let outcome: TraceOutcome | undefined;
  let failure: unknown;
  try {
    opened = await deps.openSession(scenario, opts);
    outcome = await measure(opened.session);
  } catch (e) { failure = e; }
  // Put the browser back BEFORE the record is final: a revert that did not take is a result of the run, not a log line.
  let restoreProblems: string[] = [];
  try { restoreProblems = (await opened?.session.restore()) ?? []; } catch (e) { restoreProblems = [`restore threw: ${(e as Error).message}`]; }
  try { await opened?.close(); } finally { await deps.closeOwnPages(); }
  if (failure !== undefined && !(failure instanceof TraceRefusal)) throw failure;
  if (failure instanceof TraceRefusal) { deps.log(`[perf-trace] REFUSED: ${failure.message}`); run.refusals.push(failure.message); }
  if (restoreProblems.length > 0) { const why = `the browser was not restored: ${restoreProblems.join('; ')} (a later job on this browser would inherit it)`; deps.log(`[perf-trace] REFUSED: ${why}`); run.refusals.push(why); }
  if (failure instanceof TraceRefusal || restoreProblems.length > 0) { writeRun(dir, run); return { run, exitCode: EXIT_REFUSED }; }
  return outcome as TraceOutcome;

  async function measure(session: TraceSession): Promise<TraceOutcome> {
    run.environment = await session.environment();
    deps.log(`[perf-trace] ${run.environment.mode} browser, ${run.environment.renderer}${run.environment.software ? ' (SOFTWARE)' : ''}, dpr ${run.environment.devicePixelRatio}, inner ${run.environment.inner.join('x')}`);
    if (run.environment.mode === 'headed' && run.environment.visibility !== 'visible') return refuse(`hidden window: document.visibilityState was '${run.environment.visibility}' (a hidden headed window is throttled by the browser)`);
    if (run.environment.software) return refuse(`the page renders on a software rasteriser (${run.environment.renderer}): frame and GPU-process times say nothing about a real GPU`);
    const went = await session.enterScenario(scenario);
    if (!went.arrived || !went.report) return refuse(went.failure ?? 'the scenario did not arrive');
    if (!went.report.held) return refuse(`a scenario pin did not hold after the teleport: ${went.report.checks.filter((c) => !c.ok).map((c) => `${c.pin} want ${JSON.stringify(c.want)} got ${JSON.stringify(c.got)}`).join('; ')}`);
    const cond = await session.applyConditions();
    run.conditions = cond; run.environmentAfterConditions = cond.after;
    if (!cond.applied) return refuse(`the requested conditions did not take effect: ${cond.reason ?? 'no reason recorded'}`);
    deps.log(`[perf-trace] settling ${opts.settleMs} ms${cond.steps.length ? ` after: ${cond.steps.join(', ')}` : ''}`);
    await session.wait(opts.settleMs);
    // 1. the untraced window, 2. the traced window of the same length.
    run.untraced = windowMetrics(await session.recordWindow(opts.seconds), opts.seconds, session.refreshMs);
    deps.log(`[perf-trace] untraced: ${run.untraced.frames} frames, ${run.untraced.effectiveFps?.toFixed(1) ?? 'n/a'} fps, work ${run.untraced.workMs.median?.toFixed(2) ?? 'n/a'} ms`);
    const traceFile = join(dir, 'trace.json.gz');
    const cdp = session.traceCdp();
    const handle = await startTrace(cdp);
    let frames: RecordedFrame[] | undefined;
    let windowError: unknown;
    let stopped: { bytes: number; dataLossOccurred: boolean } | undefined;
    try { await session.wait(TRACE_WARMUP_MS); frames = await session.recordWindow(opts.seconds); } catch (e) { windowError = e; }
    try { stopped = await stopTraceToFile(cdp, handle, traceFile); } catch (e) { if (windowError !== undefined) deps.log(`[perf-trace] the traced window failed (${(windowError as Error).message}) and so did reading the trace: ${(e as Error).message}`); else windowError = e; }
    if (windowError !== undefined) throw windowError;
    if (!frames || !stopped) throw new Error('unreachable: the traced window gave neither frames nor a trace');
    run.traced = windowMetrics(frames, opts.seconds, session.refreshMs);
    run.tracingOverhead = tracingOverhead(run.untraced, run.traced);
    deps.log(`[perf-trace] traced: ${run.traced.frames} frames, ${run.traced.effectiveFps?.toFixed(1) ?? 'n/a'} fps, work ${run.traced.workMs.median?.toFixed(2) ?? 'n/a'} ms; trace ${stopped.bytes} bytes gzip${stopped.dataLossOccurred ? ' (the browser reported DATA LOSS)' : ''}`);
    const percentFull = handle.bufferPercentFull();
    run.trace = { file: 'trace.json.gz', bytes: stopped.bytes, dataLossOccurred: stopped.dataLossOccurred, bufferPercentFull: percentFull, problem: null };
    run.pinsHeldAtEnd = await session.pinsHeldAtEnd();
    if (percentFull !== null && percentFull >= 90) run.notes.push(`the trace buffer reached at least ${percentFull.toFixed(0)}% full: the end of the window may be cut; shorten --seconds`);
    if (stopped.dataLossOccurred) run.notes.push('the browser reported that the trace buffer overflowed (dataLossOccurred): events are missing, so the per-frame figures are incomplete; shorten --seconds');
    // Parse the trace ONCE; a trace too big or too broken to parse is a refusal that keeps the file and says how to summarize it later.
    let summary: TraceSummary;
    try {
      const events = readTraceFile(traceFile);
      const problem = traceProblem(events);
      run.trace.problem = problem;
      if (problem) return refuse(problem);
      summary = summarizeTrace(events, { source: 'trace.json.gz', ...(session.refreshMs !== null ? { refreshMs: session.refreshMs } : {}) });
    } catch (e) { return refuse(`the trace was written (trace.json.gz) but could not be summarized: ${(e as Error).message}; summarize it with tools/perf-trace-summary.ts`); }
    writeFileSync(join(dir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
    writeFileSync(join(dir, 'summary.md'), formatSummaryMd(summary));
    run.summary = headline(summary);
    if (summary.problems.length > 0) return refuse(`the trace has no usable frames: ${summary.problems.join('; ')}`);
    if (run.pinsHeldAtEnd === false) { run.refusals.push('a scenario pin no longer held at the end of the run: the numbers are not trustworthy'); }
    writeRun(dir, run);
    return { run, exitCode: run.refusals.length > 0 ? EXIT_REFUSED : 0 };
  }
}

function headline(s: TraceSummary): NonNullable<TraceRun['summary']> {
  return {
    json: 'summary.json', md: 'summary.md', frames: s.frames.count, refreshMs: s.frames.refreshMs, presentSource: s.frames.presentSource, late: s.presentation.late, partial: s.presentation.partial,
    dropped: s.presentation.dropped, unpresented: s.presentation.unpresented, mainBusyMsMedian: s.perFrame.mainBusyMs?.median ?? null, gpuMainBusyMsMedian: s.perFrame.gpuMainBusyMs?.median ?? null,
  };
}

function writeRun(dir: string, run: TraceRun): void {
  for (const f of ['trace.json.gz', 'summary.json', 'summary.md']) { const p = join(dir, f); if (existsSync(p)) run.files[f] = statSync(p).size; }
  writeFileSync(join(dir, 'trace-run.json'), JSON.stringify(redactDeep(run), null, 2) + '\n');
}

/** The lines the CLI prints at the end. */
export function formatTraceRun(r: TraceRun): string[] {
  const L: string[] = [];
  const f = (x: number | null | undefined, d = 1): string => (x === null || x === undefined ? 'n/a' : x.toFixed(d));
  L.push(`perf-trace ${r.label}: ${r.scenario}${r.options.preset ? ` at preset ${r.options.preset} (scenario's own: ${r.options.scenarioPreset})` : ` at its own preset ${r.options.scenarioPreset}`}`);
  if (r.environment) L.push(`browser: ${r.environment.mode}, ${r.environment.renderer}, dpr ${r.environment.devicePixelRatio}, inner ${r.environment.inner.join('x')}, drawing buffer ${r.environment.drawingBuffer?.join('x') ?? 'n/a'}`);
  if (r.environmentAfterConditions) L.push(`after conditions: dpr ${r.environmentAfterConditions.devicePixelRatio}, inner ${r.environmentAfterConditions.inner.join('x')}, drawing buffer ${r.environmentAfterConditions.drawingBuffer?.join('x') ?? 'n/a'}, panels [${r.environmentAfterConditions.panelIds.join(', ')}]`);
  for (const [name, w] of [['untraced', r.untraced], ['traced', r.traced]] as const) if (w) L.push(`${name}: ${w.frames} frames, ${f(w.effectiveFps)} fps, slow ${f(w.slowPct)}%, work ${f(w.workMs.median, 2)} ms (p95 ${f(w.workMs.p95, 2)}), rAF ${f(w.rafIntervalMs.median, 2)} ms, GPU timer ${f(w.gpuMs.median, 2)} ms (${w.gpuMs.measured}/${w.gpuMs.frames} frames)`);
  if (r.tracingOverhead) L.push(`tracing overhead (traced - untraced): ${Object.entries(r.tracingOverhead).map(([k, v]) => `${k} ${f(v, 2)}`).join(', ')}`);
  if (r.summary) L.push(`trace: ${r.summary.frames} frames, main busy median ${f(r.summary.mainBusyMsMedian, 2)} ms, GPU-process main busy median ${f(r.summary.gpuMainBusyMsMedian, 2)} ms, late ${r.summary.late}, partial ${r.summary.partial}, dropped ${r.summary.dropped}, unpresented ${r.summary.unpresented} (${r.summary.presentSource})`);
  for (const x of r.refusals) L.push(`REFUSED: ${x}`);
  return L;
}
