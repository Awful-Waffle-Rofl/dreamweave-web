/**
 * Chrome trace summarizer (CLI: tools/perf-trace-summary.ts; recorder: tools/perf-trace.ts).
 *
 * The question it answers (analysis report 2026-12-11): the web client spends about 10 us of main-thread CPU per draw call against 1-2 us for the retail client, and on some
 * machines frames miss vsync while main-thread work is well under 16.7 ms. So per frame it splits
 *   (a) the renderer main thread's time by JS function: three.js, our code, other libraries, GC, WebGL bindings, other browser bindings, native "(program)" time;
 *   (b) the GPU process's main thread and the viz compositor thread: busy ms and the events that fill it;
 *   (c) presentation: which frames were presented a vsync or more late, and what was busy just before.
 *
 * Input: a Chrome JSON trace (a bare event array or `{ traceEvents }`, optionally gzip), recorded with the categories in tools/lib/perf-trace-lib.ts. Nothing here is a model of
 * Chrome: every measure reads events the trace actually carries and the summary lists, per measure, the event names it used and how many of them the trace held
 * (`namesUsed`), so a Chrome version that renames an event shows up as a zero count, never as a silent zero cost.
 *
 * What each measure is built from (names as found in a real Chromium 148 trace, tests/fixtures/trace/):
 *   - Threads and processes: `M` events `process_name` / `thread_name` (Renderer / CrRendererMain / Compositor, GPU Process / CrGpuMain / VizCompositorThread, Browser / CrBrowserMain).
 *   - Frames: one frame per `FireAnimationFrame` (`X`, devtools.timeline) on the renderer main thread. A frame's window runs from the start of the task that holds it to the start of
 *     the next frame's task. Lifecycle and commit work after the callback is in the same window.
 *   - Busy time of a thread: the union of its top-level task events (`ThreadControllerImpl::RunTask`, `X`, toplevel), clipped to the window; a thread with none falls back to its
 *     outermost `X` events.
 *   - JS by function: the V8 CPU profile (`Profile` / `ProfileChunk`, `P`, disabled-by-default-v8.cpu_profiler) on the renderer main thread. A sample's weight is the gap to the next
 *     sample; the sample lands in the frame whose window holds its timestamp. Frames whose window starts before the profile did are left out of the profile figures.
 *   - GC: `MinorGC` / `MajorGC` (`X`, devtools.timeline,v8) on the renderer main thread, clipped to the window; the profile's own "(garbage collector)" samples are the `gc` bucket.
 *   - Presentation: `PipelineReporter` (async b/e on the renderer's Compositor thread; `args.frame_reporter` on the begin event) spans one begin-frame to its presentation. Each BeginFrame
 *     has two, a FORKED one (compositor-only update) and the main-frame one; a frame's callback belongs to the latest main-frame reporter that began at or before it, and that reporter's
 *     end is the frame's presented time (measured to coincide with `Display::FrameDisplayed`). LATE: presented more than 1.5 refresh intervals after the previous frame.
 *     PARTIAL / DROPPED: the reporter's own state (`STATE_PRESENTED_PARTIAL`: shown without the main thread's update; `STATE_DROPPED`). UNPRESENTED: no reporter or a state that presents
 *     nothing (the first and last frames of the trace are excused). Without `PipelineReporter` events the fallback is the first `Display::FrameDisplayed` after the callback, marked
 *     approximate. `AnimationFrame::Presentation` is NOT used: its instant lands before the callback of the same begin-frame ends (measured), so it cannot be that frame's present.
 *   - GPU-process events: `X` events on CrGpuMain and VizCompositorThread; their SELF time (the event less its children) is summed by name; the task wrappers are reported apart.
 *
 * Not modelled: GPU hardware time (a driver query, not a trace event: tools/lib/perf-frame-recorder.ts `gpuMs` is that), and any causal link from a main-thread frame to the
 * GPU-process work that drew it. GPU-process time is attributed to the frame whose wall-clock window holds it, which is a time split, not a cause.
 */
import { redactDeep, redactText } from './trace-redact.ts';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { median } from './perf-stats.ts';
import { isWebGlApiName } from './webgl-api-names.ts';

export const SUMMARY_SCHEMA = 1;

export interface TraceEvent {
  ph: string; name: string; cat?: string; pid: number; tid: number; ts: number; dur?: number; tdur?: number;
  id?: string | number; id2?: { local?: string; global?: string }; s?: string;
  args?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading

/** Parse a trace buffer: gzip is detected by its magic bytes; the JSON is a bare array (a trailing comma and a missing `]` are tolerated, as Chrome's own writer leaves them) or `{ traceEvents }`. */
export function parseTraceBuffer(buf: Buffer): TraceEvent[] {
  const raw = buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b ? gunzipSync(buf) : buf;
  let text = raw.toString('utf8').trim();
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch (e) {
    if (!text.startsWith('[')) throw new Error(`trace is not JSON: ${(e as Error).message}`);
    text = text.replace(/,\s*$/, '');
    if (!text.endsWith(']')) text += ']';
    parsed = JSON.parse(text);
  }
  const events = Array.isArray(parsed) ? parsed : (parsed as { traceEvents?: unknown }).traceEvents;
  if (!Array.isArray(events)) throw new Error('trace has no event array (neither a bare array nor { traceEvents })');
  return events as TraceEvent[];
}

export function readTraceFile(path: string): TraceEvent[] { return parseTraceBuffer(readFileSync(path)); }

// ---------------------------------------------------------------------------------------------------------------------
// Processes and threads

export interface ThreadRef { pid: number; tid: number; name: string; process: string }
export interface Topology {
  processes: Array<{ pid: number; name: string }>;
  rendererMain: ThreadRef | null;
  rendererCompositor: ThreadRef | null;
  gpuMain: ThreadRef | null;
  viz: ThreadRef | null;
  browserMain: ThreadRef | null;
  /** Every thread the trace names, for the report. */
  threads: ThreadRef[];
  problems: string[];
}

export const THREAD = { rendererMain: 'CrRendererMain', compositor: 'Compositor', gpuMain: 'CrGpuMain', viz: 'VizCompositorThread', browserMain: 'CrBrowserMain' } as const;
export const FRAME_EVENT = 'FireAnimationFrame';

/** Identify the processes and threads from the `M` metadata. With several renderer processes the one that fired the most animation frames is the game's. */
export function identify(events: readonly TraceEvent[]): Topology {
  const procName = new Map<number, string>();
  const threadName = new Map<string, ThreadRef>();
  const frames = new Map<string, number>();
  for (const e of events) {
    if (e.ph === 'M') {
      const n = (e.args as { name?: unknown } | undefined)?.name;
      if (typeof n !== 'string') continue;
      if (e.name === 'process_name') procName.set(e.pid, n);
      else if (e.name === 'thread_name') threadName.set(`${e.pid}:${e.tid}`, { pid: e.pid, tid: e.tid, name: n, process: '' });
    } else if (e.ph === 'X' && e.name === FRAME_EVENT) {
      const k = `${e.pid}:${e.tid}`;
      frames.set(k, (frames.get(k) ?? 0) + 1);
    }
  }
  const threads = [...threadName.values()].map((t) => ({ ...t, process: procName.get(t.pid) ?? '' }));
  const named = (thread: string, processRe?: RegExp): ThreadRef[] => threads.filter((t) => t.name === thread && (!processRe || processRe.test(t.process)));
  const problems: string[] = [];
  const mains = named(THREAD.rendererMain);
  const rendererMain = [...mains].sort((a, b) => (frames.get(`${b.pid}:${b.tid}`) ?? 0) - (frames.get(`${a.pid}:${a.tid}`) ?? 0))[0] ?? null;
  if (!rendererMain) problems.push(`no thread named ${THREAD.rendererMain} (a renderer process main thread)`);
  const gpuMain = named(THREAD.gpuMain)[0] ?? null;
  if (!gpuMain) problems.push(`no thread named ${THREAD.gpuMain} (the GPU process main thread)`);
  return {
    processes: [...procName].map(([pid, name]) => ({ pid, name })),
    rendererMain,
    rendererCompositor: rendererMain ? threads.find((t) => t.pid === rendererMain.pid && t.name === THREAD.compositor) ?? null : null,
    gpuMain,
    viz: gpuMain ? threads.find((t) => t.pid === gpuMain.pid && t.name === THREAD.viz) ?? null : null,
    browserMain: named(THREAD.browserMain)[0] ?? null,
    threads, problems,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Intervals

export type Interval = [number, number];

export function unionIntervals(iv: Interval[]): Interval[] {
  const s = iv.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out: Interval[] = [];
  for (const [a, b] of s) { const last = out[out.length - 1]; if (last && a <= last[1]) last[1] = Math.max(last[1], b); else out.push([a, b]); }
  return out;
}

/** Microseconds of a union (sorted, disjoint) inside [a, b). */
export function overlapUs(u: readonly Interval[], a: number, b: number): number {
  let lo = 0, hi = u.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (u[m][1] <= a) lo = m + 1; else hi = m; }
  let sum = 0;
  for (let i = lo; i < u.length && u[i][0] < b; i++) sum += Math.min(u[i][1], b) - Math.max(u[i][0], a);
  return sum;
}

export const TASK_EVENT = 'ThreadControllerImpl::RunTask';
/** The main thread's task for one vsync: every requestAnimationFrame callback of the page runs inside one of these (a real trace has one FireAnimationFrame event PER CALLBACK). */
export const BEGIN_MAIN_FRAME_EVENT = 'ProxyMain::BeginMainFrame';

function xEventsByThread(events: readonly TraceEvent[]): Map<string, TraceEvent[]> {
  const by = new Map<string, TraceEvent[]>();
  for (const e of events) {
    if (e.ph !== 'X' || typeof e.dur !== 'number') continue;
    const k = `${e.pid}:${e.tid}`;
    let a = by.get(k); if (!a) by.set(k, a = []);
    a.push(e);
  }
  for (const a of by.values()) a.sort((x, y) => x.ts - y.ts || (y.dur as number) - (x.dur as number));
  return by;
}

/** The thread's busy intervals: top-level tasks, else the outermost events. `source` says which. */
export function busyIntervals(xs: readonly TraceEvent[]): { union: Interval[]; source: string } {
  const tasks = xs.filter((e) => e.name === TASK_EVENT);
  if (tasks.length > 0) return { union: unionIntervals(tasks.map((e) => [e.ts, e.ts + (e.dur as number)])), source: TASK_EVENT };
  return { union: unionIntervals(xs.map((e) => [e.ts, e.ts + (e.dur as number)])), source: 'outermost X events (no top-level task events on the thread)' };
}

export interface SelfTime { ev: TraceEvent; selfUs: number }

/** The self time of every X event of one thread (its duration less its children's), by stack discipline. `xs` must be sorted by ts, longer first. */
export function selfTimes(xs: readonly TraceEvent[]): SelfTime[] {
  const out: SelfTime[] = [];
  const stack: Array<{ ev: TraceEvent; end: number; child: number }> = [];
  const pop = (): void => { const t = stack.pop() as { ev: TraceEvent; end: number; child: number }; out.push({ ev: t.ev, selfUs: Math.max(0, (t.ev.dur as number) - t.child) }); };
  for (const e of xs) {
    while (stack.length > 0 && stack[stack.length - 1].end <= e.ts) pop();
    const top = stack[stack.length - 1];
    const end = e.ts + (e.dur as number);
    if (top) top.child += Math.min(end, top.end) - e.ts;
    stack.push({ ev: e, end, child: 0 });
  }
  while (stack.length > 0) pop();
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// V8 CPU profile

export interface CallFrame { functionName: string; url?: string; scriptId?: number | string; lineNumber?: number; columnNumber?: number; codeType?: string }

export type Bucket = 'three' | 'threeByName' | 'ours' | 'otherLib' | 'webgl' | 'nativeApi' | 'program' | 'gc' | 'idle' | 'root';
export const BUCKETS: readonly Bucket[] = ['three', 'threeByName', 'ours', 'otherLib', 'webgl', 'nativeApi', 'program', 'gc'];
export const BUCKET_TEXT: Record<Bucket, string> = {
  three: 'three.js', threeByName: 'three.js, by method name (minified single chunk: a guess from the name)', ours: 'our code', otherLib: 'other libraries (node_modules)', webgl: 'WebGL bindings (gl.* called from JS)', nativeApi: 'other browser bindings (no script)',
  program: '(program): native code outside any JS frame', gc: 'GC ("(garbage collector)" samples)', idle: '(idle)', root: '(root)',
};

const THREE_RE = /(?:^|[\\/])three(?:[\\/]|\.(?:core\.|module\.)?m?js|-[A-Za-z0-9_]{6,}\.m?js)/i;
const NODE_MODULES_RE = /[\\/]node_modules[\\/]/;
/** A bundled build's entry chunk: three.js and our code share it, so the url cannot tell them apart. */
const BUNDLE_RE = /[\\/](?:assets[\\/])?(?:index|main|app|bundle)[-.]?[\w-]*\.m?js/i;
/**
 * three.js method names that are distinctive (minification renames classes and free functions, but not the methods of a class, so these keep their names in a bundle). Used ONLY for a frame
 * in a bundle chunk with no source map, and reported in its own bucket: a method of our own with one of these names would be counted as three.js. tests/verify-perf-trace.ts checks that every
 * name here is a method of a three class prototype.
 */
export const THREE_METHOD_NAMES: ReadonlySet<string> = new Set([
  // methods of a three.js class prototype (checked against the installed three in the tests). Plain names that our own code could also define (compose, decompose, updateMatrix) are left out: nothing guards the other direction.
  'updateMatrixWorld', 'updateWorldMatrix', 'multiplyMatrices', 'applyMatrix4', 'setFromProjectionMatrix', 'intersectsObject', 'intersectsSphere',
  // assigned in WebGLRenderer's constructor, so not on the prototype: seen with this name in a real trace of the game (tests/fixtures/trace/edge-game-3cb-slice)
  'renderBufferDirect',
]);

/** The bucket of a profile frame. `file` is the original source file when a source map resolved one (else the script url is used). */
export function classifyCallFrame(cf: CallFrame, file?: string | null): Bucket {
  const n = cf.functionName;
  if (n === '(idle)') return 'idle';
  if (n === '(root)') return 'root';
  if (n === '(program)') return 'program';
  if (n === '(garbage collector)') return 'gc';
  const url = cf.url ?? '';
  const noScript = url === '' && (cf.scriptId === undefined || Number(cf.scriptId) === 0);
  if (noScript) return isWebGlApiName(n) ? 'webgl' : 'nativeApi';
  const where = file ?? url;
  if (THREE_RE.test(where)) return 'three';
  if (NODE_MODULES_RE.test(where)) return 'otherLib';
  if (!file && BUNDLE_RE.test(where) && THREE_METHOD_NAMES.has(n.slice(n.lastIndexOf('.') + 1))) return 'threeByName';
  return 'ours';
}

interface ProfileNode { id: number; callFrame: CallFrame }
interface Sample { t: number; node: number; weightUs: number }

/** The renderer main thread's CPU-profile samples (all profiles on that thread), with the node table. */
export function readProfileSamples(events: readonly TraceEvent[], main: ThreadRef): { samples: Sample[]; nodes: Map<number, CallFrame>; startUs: number | null } {
  const profiles = new Map<string, { startUs: number; nodes: Map<number, CallFrame>; chunks: Array<{ ts: number; samples: number[]; deltas: number[] }> }>();
  // The `Profile` event is written on the profiled thread; its chunks are written by the profiler's own thread (v8:ProfEvntProc), so a chunk is matched to its profile by pid and id.
  const key = (e: TraceEvent): string => `${e.pid}:${String(e.id ?? e.id2?.local ?? '')}`;
  for (const e of events) {
    if (e.ph !== 'P' || e.pid !== main.pid) continue;
    if (e.name === 'Profile') {
      if (e.tid !== main.tid) continue;
      const st = (e.args?.data as { startTime?: number } | undefined)?.startTime;
      profiles.set(key(e), { startUs: typeof st === 'number' ? st : e.ts, nodes: new Map(), chunks: [] });
    } else if (e.name === 'ProfileChunk') {
      const p = profiles.get(key(e));
      if (!p) continue;
      const data = e.args?.data as { cpuProfile?: { nodes?: ProfileNode[]; samples?: number[] }; timeDeltas?: number[] } | undefined;
      for (const n of data?.cpuProfile?.nodes ?? []) p.nodes.set(n.id, n.callFrame);
      p.chunks.push({ ts: e.ts, samples: data?.cpuProfile?.samples ?? [], deltas: data?.timeDeltas ?? [] });
    }
  }
  const samples: Sample[] = [];
  const nodes = new Map<number, CallFrame>();
  let startUs: number | null = null;
  let nextOffset = 0;
  for (const p of profiles.values()) {
    // Node ids are per profile; with one profile per thread (what a trace run starts) they are unique. A second profile is offset so its ids cannot collide.
    const offset = nextOffset;
    for (const [id, cf] of p.nodes) { nodes.set(id + offset, cf); nextOffset = Math.max(nextOffset, id + offset + 1); }
    startUs = startUs === null ? p.startUs : Math.min(startUs, p.startUs);
    let t = p.startUs;
    const mine: Sample[] = [];
    for (const c of [...p.chunks].sort((a, b) => a.ts - b.ts)) {
      for (let i = 0; i < c.samples.length; i++) {
        t = Math.max(t, t + (c.deltas[i] ?? 0));
        mine.push({ t, node: c.samples[i] + offset, weightUs: 0 });
      }
    }
    for (let i = 0; i < mine.length; i++) mine[i].weightUs = i + 1 < mine.length ? mine[i + 1].t - mine[i].t : 0;
    const fin = mine.slice(0, -1).map((s) => s.weightUs).sort((a, b) => a - b);
    if (mine.length > 0) mine[mine.length - 1].weightUs = fin.length ? fin[fin.length >> 1] : 0;
    samples.push(...mine);
  }
  samples.sort((a, b) => a.t - b.t);
  return { samples, nodes, startUs };
}

// ---------------------------------------------------------------------------------------------------------------------
// Frames

export interface FrameRow {
  index: number;
  /** Window start (us, trace clock) and length (ms). */
  startUs: number;
  windowMs: number;
  /** The frame's `FireAnimationFrame` callbacks' own time, summed (a page with several requestAnimationFrame users runs several callbacks in one frame). */
  rafMs: number;
  /** How many `FireAnimationFrame` callbacks ran in this frame. */
  callbacks: number;
  /** Renderer main thread busy within the window. */
  mainBusyMs: number;
  /** MinorGC + MajorGC within the window. */
  gcMs: number;
  /** False when the window starts before the CPU profile did: no profile figures for the frame. */
  profiled: boolean;
  /** Profile ms by bucket (non-idle samples), only when profiled. */
  jsMs: Partial<Record<Bucket, number>>;
  gpuMainBusyMs: number;
  vizBusyMs: number;
  /** Frame start to its presented time, ms; null when no presentation was found. */
  presentLatencyMs: number | null;
  /** Gap to the previous frame's presented time, ms. */
  presentGapMs: number | null;
  presentedUs: number | null;
  status: 'ok' | 'late' | 'partial' | 'dropped' | 'unpresented';
  /** For a late or unpresented frame: what was busy over [earlier of previous present and this frame's start, this frame's present (or the window end)]. */
  precededBy?: { cause: 'main' | 'gpu' | 'both' | 'neither'; mainBusyMs: number; gpuBusyMs: number; vizBusyMs: number; spanMs: number };
}

export const LATE_FACTOR = 1.5;
/** A late frame's cause: a thread busy for at least this share of the span before the present is "busy". */
export const BUSY_SHARE = 0.5;
/** The last frames of a trace may not have been presented yet: they are excused from `unpresented`. */
export const TAIL_EXCUSED_FRAMES = 3;
export const HEAD_EXCUSED_FRAMES = 1;

export interface SummaryOptions {
  /** Pin the refresh interval (ms); else the 10th percentile of the presented gaps, as the lab's own derivation (perf-ablate-lib FRAME_RATE_REFRESH_PCT). */
  refreshMs?: number;
  topFunctions?: number;
  topGpuEvents?: number;
  /** Original source file for a call frame (from a source map), used for bucketing and keys. */
  resolveFile?: (cf: CallFrame) => string | null;
  source?: string;
}

export interface Stat { n: number; mean: number; median: number; p95: number; max: number }

export function statOf(v: readonly number[]): Stat | null {
  if (v.length === 0) return null;
  const s = [...v].sort((a, b) => a - b);
  const q = (p: number): number => { const x = (s.length - 1) * p; const lo = Math.floor(x); return s[lo] + (s[Math.min(s.length - 1, lo + 1)] - s[lo]) * (x - lo); };
  return { n: s.length, mean: s.reduce((a, b) => a + b, 0) / s.length, median: median(s), p95: q(0.95), max: s[s.length - 1] };
}

export interface FunctionRow { name: string; url: string; line: number | null; column: number | null; file: string | null; bucket: Bucket; selfMs: number; msPerFrame: number; share: number }
export interface GpuEventRow { name: string; cat: string; selfMs: number; totalMs: number; calls: number; selfMsPerFrame: number }
export interface ThreadReport { thread: string; busySource: string; busyMsPerFrame: Stat | null; busyShareOfWindow: number | null; topEvents: GpuEventRow[]; taskWrapperSelfMsPerFrame: number }

export interface NamesUsed { measure: string; names: string[]; found: Record<string, number> }

export interface TraceSummary {
  schema: number;
  source: string | null;
  events: number;
  traceMs: number;
  topology: Topology;
  problems: string[];
  frames: {
    count: number; callbackCount: number; profiledCount: number; refreshMs: number | null; refreshSource: 'override' | 'derived (p10 of presented gaps)' | 'none';
    presentSource: 'PipelineReporter end (main-frame reporter)' | 'Display::FrameDisplayed after the callback (approximate)' | 'none';
    effectiveFps: number | null;
  };
  perFrame: Record<string, Stat | null>;
  buckets: Array<{ bucket: Bucket; text: string; msPerFrame: number; share: number }>;
  /** The innermost main-thread trace event covering each `(program)` sample, by share of that bucket's time: what the trace shows the thread was inside. */
  programUnder: Array<{ name: string; msPerFrame: number; share: number }>;
  jsSampledMsPerFrame: number | null;
  functions: FunctionRow[];
  gpu: { main: ThreadReport | null; viz: ThreadReport | null };
  presentation: {
    late: number; partial: number; dropped: number; unpresented: number; presented: number; lateShare: number | null;
    causes: Record<'main' | 'gpu' | 'both' | 'neither', number>;
    pipelineReporterStates: Record<string, number>;
    frameDisplayed: { count: number; intervalMs: Stat | null; overThreshold: number } | null;
    missed: Array<{ index: number; status: string; presentGapMs: number | null; missedVsyncs: number | null; cause: string | null; mainBusyMs: number | null; gpuBusyMs: number | null; vizBusyMs: number | null; rafMs: number; atMs: number }>;
  };
  frameRows: FrameRow[];
  namesUsed: NamesUsed[];
  notes: string[];
}

const GC_EVENTS = ['MinorGC', 'MajorGC'];
const WRAPPER_EVENTS = new Set([TASK_EVENT, 'RunTask', 'ThreadPool_RunTask', 'GPUTask']);

function bsearch(a: readonly number[], x: number): number { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] <= x) lo = m + 1; else hi = m; } return lo; }

/** Build every number the summary holds from a parsed trace. */
export function summarizeTrace(events: readonly TraceEvent[], opts: SummaryOptions = {}): TraceSummary {
  // Every string in the answer is redacted (credential query parameters in the page and script urls a trace holds): the summary is shared, the raw trace is local lab output.
  return redactDeep(summarizeTraceRaw(events, opts));
}

function summarizeTraceRaw(events: readonly TraceEvent[], opts: SummaryOptions = {}): TraceSummary {
  const topology = identify(events);
  const notes: string[] = [];
  const nameCounts = new Map<string, number>();
  let tMin = Infinity, tMax = -Infinity;
  for (const e of events) {
    nameCounts.set(`${e.ph}|${e.name}`, (nameCounts.get(`${e.ph}|${e.name}`) ?? 0) + 1);
    if (e.ph !== 'M' && e.ts > 0) { tMin = Math.min(tMin, e.ts); tMax = Math.max(tMax, e.ts + (e.dur ?? 0)); }
  }
  const namesUsed: NamesUsed[] = [];
  const use = (measure: string, pairs: Array<[string, string]>): void => {
    const found: Record<string, number> = {};
    for (const [ph, name] of pairs) found[`${name} (${ph})`] = nameCounts.get(`${ph}|${name}`) ?? 0;
    namesUsed.push({ measure, names: pairs.map(([, n]) => n), found });
  };
  const empty = (): TraceSummary => ({
    schema: SUMMARY_SCHEMA, source: opts.source ?? null, events: events.length, traceMs: Number.isFinite(tMin) ? (tMax - tMin) / 1000 : 0, topology, problems: [...topology.problems],
    frames: { count: 0, callbackCount: 0, profiledCount: 0, refreshMs: null, refreshSource: 'none', presentSource: 'none', effectiveFps: null }, perFrame: {}, buckets: [], programUnder: [], jsSampledMsPerFrame: null, functions: [],
    gpu: { main: null, viz: null },
    presentation: { late: 0, partial: 0, dropped: 0, unpresented: 0, presented: 0, lateShare: null, causes: { main: 0, gpu: 0, both: 0, neither: 0 }, pipelineReporterStates: {}, frameDisplayed: null, missed: [] },
    frameRows: [], namesUsed, notes,
  });
  use('thread and process identity', [['M', 'process_name'], ['M', 'thread_name']]);
  const main = topology.rendererMain;
  if (!main) return empty();
  const by = xEventsByThread(events);
  const mainXs = by.get(`${main.pid}:${main.tid}`) ?? [];
  const callbacks = mainXs.filter((e) => e.name === FRAME_EVENT);
  // One FireAnimationFrame event is written per requestAnimationFrame CALLBACK, so a page with three callbacks (the game's loop, the frame recorder, a library) has three per vsync (measured:
  // a real trace had 662 for 222 frames). A frame is the group of callbacks that ran in the same BeginMainFrame task (else, the same top-level task, else the callback alone).
  const beginFrames = mainXs.filter((e) => e.name === BEGIN_MAIN_FRAME_EVENT);
  const beginStarts = beginFrames.map((e) => e.ts);
  const tasksForGrouping = busyIntervals(mainXs).union;
  const taskTs = tasksForGrouping.map((t) => t[0]);
  const groupKey = (cb: TraceEvent): string => {
    const bi = bsearch(beginStarts, cb.ts) - 1;
    if (bi >= 0 && beginFrames[bi].ts + (beginFrames[bi].dur as number) >= cb.ts + (cb.dur as number)) return `b${beginFrames[bi].ts}`;
    const ti = bsearch(taskTs, cb.ts) - 1;
    if (ti >= 0 && tasksForGrouping[ti][1] >= cb.ts) return `t${tasksForGrouping[ti][0]}`;
    return `c${cb.ts}`;
  };
  const groups: TraceEvent[][] = [];
  const groupAt = new Map<string, TraceEvent[]>();
  for (const cb of callbacks) {
    const k = groupKey(cb);
    let g = groupAt.get(k);
    if (!g) { g = []; groupAt.set(k, g); groups.push(g); }
    g.push(cb);
  }
  // A frame, as one event: it starts with its first callback and ends with its last; `callbackMs` is the callbacks' own time summed.
  const fafs: TraceEvent[] = groups.map((g) => ({ ...g[0], dur: g[g.length - 1].ts + (g[g.length - 1].dur as number) - g[0].ts, args: { callbacks: g.length, callbackMs: g.reduce((a, e) => a + (e.dur as number), 0) / 1000 } }));
  use('frame delimiter', [['X', FRAME_EVENT], ['X', BEGIN_MAIN_FRAME_EVENT]]);
  if (callbacks.length === 0) { const s = empty(); s.problems.push(`no ${FRAME_EVENT} events on the renderer main thread: no frames to delimit (was the page animating, and devtools.timeline recorded?)`); return s; }

  // Busy time per thread.
  const mainBusy = busyIntervals(mainXs);
  const gpuXs = topology.gpuMain ? by.get(`${topology.gpuMain.pid}:${topology.gpuMain.tid}`) ?? [] : [];
  const vizXs = topology.viz ? by.get(`${topology.viz.pid}:${topology.viz.tid}`) ?? [] : [];
  const gpuBusy = busyIntervals(gpuXs);
  const vizBusy = busyIntervals(vizXs);
  use('thread busy time', [['X', TASK_EVENT]]);

  // Frame windows: from the top-level task holding the callback to the next frame's task.
  const taskStarts = mainBusy.union;
  const taskStartTs = taskStarts.map((t) => t[0]);
  const frameStart = fafs.map((f) => {
    const i = bsearch(taskStartTs, f.ts) - 1;
    return i >= 0 && taskStarts[i][1] >= f.ts ? taskStarts[i][0] : f.ts;
  });
  const lastEnd = (() => { const f = fafs[fafs.length - 1]; const i = bsearch(taskStartTs, f.ts) - 1; return i >= 0 && taskStarts[i][1] >= f.ts + (f.dur as number) ? taskStarts[i][1] : f.ts + (f.dur as number); })();
  const windows: Interval[] = fafs.map((_, i) => [frameStart[i], i + 1 < fafs.length ? frameStart[i + 1] : lastEnd]);

  // GC events, clipped.
  const gcUnion = unionIntervals(mainXs.filter((e) => GC_EVENTS.includes(e.name)).map((e) => [e.ts, e.ts + (e.dur as number)]));
  use('GC', GC_EVENTS.map((n) => ['X', n] as [string, string]));

  // Profile samples per frame.
  const prof = readProfileSamples(events, main);
  use('JS by function (CPU profile)', [['P', 'Profile'], ['P', 'ProfileChunk']]);
  const starts = windows.map((w) => w[0]);
  const rows: FrameRow[] = windows.map(([a, b], i) => ({
    index: i, startUs: a, windowMs: (b - a) / 1000, rafMs: (fafs[i].args as { callbackMs: number }).callbackMs, callbacks: (fafs[i].args as { callbacks: number }).callbacks,
    mainBusyMs: overlapUs(mainBusy.union, a, b) / 1000, gcMs: overlapUs(gcUnion, a, b) / 1000,
    profiled: prof.startUs !== null && a >= prof.startUs, jsMs: {},
    gpuMainBusyMs: overlapUs(gpuBusy.union, a, b) / 1000, vizBusyMs: overlapUs(vizBusy.union, a, b) / 1000,
    presentLatencyMs: null, presentGapMs: null, presentedUs: null, status: 'ok',
  }));
  const fnAcc = new Map<string, FunctionRow>();
  const bucketMs: Record<string, number> = {};
  let sampledMs = 0, profiledFrames = 0;
  const profilesInPid = events.filter((e) => e.ph === 'P' && e.name === 'Profile' && e.pid === main.pid).length;
  if (profilesInPid > 1) notes.push(`${profilesInPid} CPU profiles exist in the renderer process (web workers also profile): only chunks whose pid and id match the Profile on CrRendererMain are used, but ids are not known to be unique per process, so check the per-function split against a single-profile trace`);
  if (prof.samples.length === 0) notes.push('no V8 CPU-profile samples on the renderer main thread: the per-function split is empty (was disabled-by-default-v8.cpu_profiler recorded?)');
  // What the main thread was inside when a `(program)` sample was taken: the innermost trace event (an X event on the main thread) that covers the sample time. This is evidence from the
  // trace, not an interpretation of what V8 means by (program).
  const open: TraceEvent[] = [];
  let nextEvent = 0;
  const programMs = new Map<string, number>();
  for (const s of prof.samples) {
    while (nextEvent < mainXs.length && mainXs[nextEvent].ts <= s.t) open.push(mainXs[nextEvent++]);
    while (open.length > 0 && open[open.length - 1].ts + (open[open.length - 1].dur as number) < s.t) open.pop();
    const fi = bsearch(starts, s.t) - 1;
    if (fi < 0 || s.t >= windows[fi][1] || !rows[fi].profiled) continue;
    const cf = prof.nodes.get(s.node);
    if (!cf) continue;
    const file = opts.resolveFile ? opts.resolveFile(cf) : null;
    const bucket = classifyCallFrame(cf, file);
    if (bucket === 'idle' || bucket === 'root') continue;
    const ms = s.weightUs / 1000;
    if (bucket === 'program') { let k = open.length - 1; while (k >= 0 && open[k].ts + (open[k].dur as number) < s.t) k--; const nm = k >= 0 ? open[k].name : '(no trace event covers the sample)'; programMs.set(nm, (programMs.get(nm) ?? 0) + ms); }
    rows[fi].jsMs[bucket] = (rows[fi].jsMs[bucket] ?? 0) + ms;
    bucketMs[bucket] = (bucketMs[bucket] ?? 0) + ms;
    sampledMs += ms;
    const k = `${cf.functionName}|${cf.url ?? ''}|${cf.lineNumber ?? ''}|${cf.columnNumber ?? ''}|${file ?? ''}`;
    let r = fnAcc.get(k);
    if (!r) fnAcc.set(k, r = { name: cf.functionName || '(anonymous)', url: cf.url ?? '', line: cf.lineNumber ?? null, column: cf.columnNumber ?? null, file: file ?? null, bucket, selfMs: 0, msPerFrame: 0, share: 0 });
    r.selfMs += ms;
  }
  profiledFrames = rows.filter((r) => r.profiled).length;
  const denom = Math.max(1, profiledFrames);
  const functions = [...fnAcc.values()].sort((a, b) => b.selfMs - a.selfMs).slice(0, opts.topFunctions ?? 40).map((r) => ({ ...r, msPerFrame: r.selfMs / denom, share: sampledMs > 0 ? r.selfMs / sampledMs : 0 }));
  const programUnder = [...programMs].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([name, ms]) => ({ name, msPerFrame: ms / denom, share: (bucketMs.program ?? 0) > 0 ? ms / (bucketMs.program ?? 1) : 0 }));
  const buckets = BUCKETS.map((b) => ({ bucket: b, text: BUCKET_TEXT[b], msPerFrame: (bucketMs[b] ?? 0) / denom, share: sampledMs > 0 ? (bucketMs[b] ?? 0) / sampledMs : 0 }));
  // A bundle that holds everything cannot separate three from our code without maps.
  const byUrl = new Map<string, number>();
  for (const r of fnAcc.values()) if (r.url && r.bucket === 'ours' && !r.file) byUrl.set(r.url, (byUrl.get(r.url) ?? 0) + r.selfMs);
  for (const [u, ms] of byUrl) if (sampledMs > 0 && ms / sampledMs > 0.3 && BUNDLE_RE.test(u)) notes.push(`${(100 * ms / sampledMs).toFixed(0)}% of sampled JS is in one script (${u}); if that is a bundle, three.js and our code cannot be told apart there (no source-map resolution is built; trace a dev-server build for the split): the "our code" bucket then includes three.js`);

  // Presentation. The compositor frame reporter (`PipelineReporter`, async b/e on the renderer's Compositor thread, `args.frame_reporter` on the begin event) spans one begin-frame to
  // its presentation. Each BeginFrame yields two: a FORKED one (the compositor-only update, always short) and the main-frame one; only the latter carries the main thread's output.
  // A frame's callback belongs to the latest main-frame reporter that began at or before it, and its end is when that output reached the screen (it matches Display::FrameDisplayed).
  const reporterEvents = events.filter((e) => e.name === 'PipelineReporter' && (e.ph === 'b' || e.ph === 'e') && e.pid === main.pid).sort((a, b) => a.ts - b.ts);
  use('presentation (per frame)', [['b', 'PipelineReporter'], ['e', 'PipelineReporter']]);
  interface Reporter { b: number; e: number; state: string; seq: number | null }
  const reporters: Reporter[] = [];
  const openRep = new Map<string, TraceEvent[]>();
  for (const e of reporterEvents) {
    const k = `${e.id2?.local ?? e.id2?.global ?? e.id ?? ''}`;
    if (e.ph === 'b') { const a = openRep.get(k); if (a) a.push(e); else openRep.set(k, [e]); continue; }
    const bEv = openRep.get(k)?.pop();
    const fr = bEv?.args?.frame_reporter as { state?: string; frame_type?: string; frame_sequence?: number } | undefined;
    if (bEv && fr && fr.frame_type !== 'FORKED') reporters.push({ b: bEv.ts, e: e.ts, state: fr.state ?? '(no state)', seq: typeof fr.frame_sequence === 'number' ? fr.frame_sequence : null });
  }
  reporters.sort((a, b) => a.b - b.b);
  const repStarts = reporters.map((r) => r.b);
  const displayed = events.filter((e) => e.name === 'Display::FrameDisplayed' && e.ph === 'I').map((e) => e.ts).sort((a, b) => a - b);
  use('presentation (display)', [['I', 'Display::FrameDisplayed']]);
  const PRESENTED = new Set(['STATE_PRESENTED_ALL', 'STATE_PRESENTED_PARTIAL']);
  let presentSource: TraceSummary['frames']['presentSource'] = 'none';
  const state: Array<string | null> = rows.map(() => null);
  if (reporters.length > 0) {
    presentSource = 'PipelineReporter end (main-frame reporter)';
    for (let i = 0; i < rows.length; i++) {
      const ri = bsearch(repStarts, fafs[i].ts) - 1;
      const rep = ri >= 0 ? reporters[ri] : undefined;
      if (!rep || fafs[i].ts > rep.e) continue;
      state[i] = rep.state;
      if (PRESENTED.has(rep.state)) rows[i].presentedUs = rep.e;
    }
  } else if (displayed.length > 0) {
    for (let i = 0; i < rows.length; i++) { const t = displayed[bsearch(displayed, fafs[i].ts + (fafs[i].dur as number))]; if (t !== undefined) rows[i].presentedUs = t; }
    presentSource = 'Display::FrameDisplayed after the callback (approximate)';
    notes.push('the trace has no PipelineReporter events: presented times are the first Display::FrameDisplayed after each callback, which can pair a frame with a later frame\'s present');
  } else notes.push('the trace has neither PipelineReporter nor Display::FrameDisplayed events: no presentation analysis');
  let prevPresent: number | null = null;
  const gaps: number[] = [];
  for (const r of rows) {
    if (r.presentedUs === null) continue;
    r.presentLatencyMs = (r.presentedUs - fafs[r.index].ts) / 1000;
    if (prevPresent !== null) { r.presentGapMs = (r.presentedUs - prevPresent) / 1000; if (r.presentGapMs > 0) gaps.push(r.presentGapMs); }
    prevPresent = r.presentedUs;
  }
  const sortedGaps = [...gaps].sort((a, b) => a - b);
  const refreshMs = opts.refreshMs ?? (sortedGaps.length > 0 ? sortedGaps[Math.floor((sortedGaps.length - 1) * 0.1)] : null);
  const refreshSource: TraceSummary['frames']['refreshSource'] = opts.refreshMs !== undefined ? 'override' : refreshMs !== null ? 'derived (p10 of presented gaps)' : 'none';
  const pause = (a: number, b: number): { m: number; g: number; v: number; span: number } => ({ m: overlapUs(mainBusy.union, a, b) / 1000, g: overlapUs(gpuBusy.union, a, b) / 1000, v: overlapUs(vizBusy.union, a, b) / 1000, span: (b - a) / 1000 });
  const causes = { main: 0, gpu: 0, both: 0, neither: 0 };
  const missed: TraceSummary['presentation']['missed'] = [];
  const t0 = rows[0].startUs;
  let prevPresentUs: number | null = null;
  for (const r of rows) {
    let status: FrameRow['status'] = 'ok';
    const st = state[r.index];
    if (st === 'STATE_DROPPED') status = 'dropped';
    else if (r.presentedUs === null) { if (presentSource !== 'none' && r.index >= HEAD_EXCUSED_FRAMES && r.index < rows.length - TAIL_EXCUSED_FRAMES) status = 'unpresented'; }
    else if (refreshMs !== null && r.presentGapMs !== null && r.presentGapMs > LATE_FACTOR * refreshMs) status = 'late';
    else if (st === 'STATE_PRESENTED_PARTIAL') status = 'partial';
    r.status = status;
    if (status !== 'ok') {
      const from = Math.min(prevPresentUs ?? r.startUs, r.startUs);
      const to = r.presentedUs ?? windows[r.index][1];
      const p = pause(from, to);
      const busyM = p.m / p.span >= BUSY_SHARE, busyG = (p.g / p.span >= BUSY_SHARE) || (p.v / p.span >= BUSY_SHARE);
      const cause = busyM && busyG ? 'both' : busyM ? 'main' : busyG ? 'gpu' : 'neither';
      r.precededBy = { cause, mainBusyMs: p.m, gpuBusyMs: p.g, vizBusyMs: p.v, spanMs: p.span };
      causes[cause]++;
      missed.push({
        index: r.index, status, presentGapMs: r.presentGapMs, missedVsyncs: r.presentGapMs !== null && refreshMs !== null ? Math.max(0, Math.round(r.presentGapMs / refreshMs) - 1) : null,
        cause, mainBusyMs: p.m, gpuBusyMs: p.g, vizBusyMs: p.v, rafMs: r.rafMs, atMs: (r.startUs - t0) / 1000,
      });
    }
    if (r.presentedUs !== null) prevPresentUs = r.presentedUs;
  }

  // PipelineReporter states (the compositor's own account of each frame).
  const states: Record<string, number> = {};
  for (const r of reporters) states[r.state] = (states[r.state] ?? 0) + 1;
  let frameDisplayed: TraceSummary['presentation']['frameDisplayed'] = null;
  if (displayed.length > 0) {
    const d: number[] = []; for (let i = 1; i < displayed.length; i++) d.push((displayed[i] - displayed[i - 1]) / 1000);
    frameDisplayed = { count: displayed.length, intervalMs: statOf(d), overThreshold: refreshMs === null ? 0 : d.filter((x) => x > LATE_FACTOR * refreshMs).length };
  }

  // GPU process threads.
  const reportThread = (ref: ThreadRef | null, xs: readonly TraceEvent[], busy: { source: string }, key: 'gpuMainBusyMs' | 'vizBusyMs'): ThreadReport | null => {
    if (!ref) return null;
    const self = selfTimes(xs);
    const acc = new Map<string, GpuEventRow>();
    let wrapper = 0;
    const lastStart = windows[windows.length - 1][1];
    for (const s of self) {
      if (s.ev.ts < windows[0][0] || s.ev.ts >= lastStart) continue;
      if (WRAPPER_EVENTS.has(s.ev.name)) { wrapper += s.selfUs; continue; }
      let r = acc.get(s.ev.name);
      if (!r) acc.set(s.ev.name, r = { name: s.ev.name, cat: s.ev.cat ?? '', selfMs: 0, totalMs: 0, calls: 0, selfMsPerFrame: 0 });
      r.selfMs += s.selfUs / 1000; r.totalMs += (s.ev.dur as number) / 1000; r.calls++;
    }
    const top = [...acc.values()].sort((a, b) => b.selfMs - a.selfMs).slice(0, opts.topGpuEvents ?? 20).map((r) => ({ ...r, selfMsPerFrame: r.selfMs / rows.length }));
    const totalWindow = windows[windows.length - 1][1] - windows[0][0];
    const busyUs = rows.reduce((a, r) => a + r[key] * 1000, 0);
    return { thread: `${ref.process} / ${ref.name}`, busySource: busy.source, busyMsPerFrame: statOf(rows.map((r) => r[key])), busyShareOfWindow: totalWindow > 0 ? busyUs / totalWindow : null, topEvents: top, taskWrapperSelfMsPerFrame: wrapper / 1000 / rows.length };
  };
  const gpu = { main: reportThread(topology.gpuMain, gpuXs, gpuBusy, 'gpuMainBusyMs'), viz: reportThread(topology.viz, vizXs, vizBusy, 'vizBusyMs') };
  use('GPU process events', [['X', TASK_EVENT]]);

  const stat = (f: (r: FrameRow) => number | null, only?: (r: FrameRow) => boolean): Stat | null => statOf(rows.filter((r) => !only || only(r)).map(f).filter((x): x is number => x !== null));
  const perFrame: Record<string, Stat | null> = {
    windowMs: stat((r) => r.windowMs), rafMs: stat((r) => r.rafMs), mainBusyMs: stat((r) => r.mainBusyMs), gcMs: stat((r) => r.gcMs),
    gpuMainBusyMs: stat((r) => r.gpuMainBusyMs), vizBusyMs: stat((r) => r.vizBusyMs), presentLatencyMs: stat((r) => r.presentLatencyMs), presentGapMs: stat((r) => r.presentGapMs),
    jsSampledMs: stat((r) => Object.values(r.jsMs).reduce((a, b) => a + b, 0), (r) => r.profiled),
  };
  for (const b of BUCKETS) perFrame[`js.${b}Ms`] = stat((r) => r.jsMs[b] ?? 0, (r) => r.profiled);
  const presented = rows.filter((r) => r.presentedUs !== null).length;
  const count = (st: FrameRow['status']): number => rows.filter((r) => r.status === st).length;
  const late = count('late'), partial = count('partial'), dropped = count('dropped'), unpresented = count('unpresented');
  const spanUs = rows.length > 1 ? windows[windows.length - 1][1] - windows[0][0] : 0;
  return {
    schema: SUMMARY_SCHEMA, source: opts.source ?? null, events: events.length, traceMs: (tMax - tMin) / 1000, topology, problems: [...topology.problems],
    frames: { count: rows.length, callbackCount: callbacks.length, profiledCount: profiledFrames, refreshMs, refreshSource, presentSource, effectiveFps: spanUs > 0 ? (rows.length * 1e6) / spanUs : null },
    perFrame, buckets, programUnder, jsSampledMsPerFrame: profiledFrames > 0 ? sampledMs / profiledFrames : null, functions, gpu,
    presentation: { late, partial, dropped, unpresented, presented, lateShare: rows.length > 0 ? (late + partial + dropped + unpresented) / rows.length : null, causes, pipelineReporterStates: states, frameDisplayed, missed },
    frameRows: rows, namesUsed, notes,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Report

const f1 = (x: number | null | undefined, d = 2): string => (x === null || x === undefined || !Number.isFinite(x) ? 'n/a' : x.toFixed(d));
const statCell = (s: Stat | null): string => (s ? `${f1(s.median)} | ${f1(s.p95)} | ${f1(s.mean)} | ${f1(s.max)}` : 'n/a | n/a | n/a | n/a');
const esc = (s: string): string => s.replace(/\|/g, '\\|');

export function formatSummaryMd(s: TraceSummary): string {
  const L: string[] = [];
  L.push(`# Trace summary${s.source ? `: ${s.source}` : ''}`, '');
  L.push(`${s.events} events over ${f1(s.traceMs, 0)} ms. Renderer main: ${s.topology.rendererMain ? `pid ${s.topology.rendererMain.pid}` : 'NOT FOUND'}; GPU process main: ${s.topology.gpuMain ? `pid ${s.topology.gpuMain.pid}` : 'NOT FOUND'}; viz thread: ${s.topology.viz ? 'found' : 'not found'}.`, '');
  for (const p of s.problems) L.push(`**PROBLEM: ${p}**`, '');
  if (s.frames.count === 0) return redactText(`${L.join('\n')}\n`);
  L.push('## Frames', '');
  L.push(`${s.frames.count} frames (the ${s.frames.callbackCount} ${FRAME_EVENT} callbacks grouped by the ${BEGIN_MAIN_FRAME_EVENT} task that ran them), ${s.frames.profiledCount} inside the CPU profile; effective ${f1(s.frames.effectiveFps, 1)} fps over the trace. Refresh interval ${f1(s.frames.refreshMs)} ms (${s.frames.refreshSource}); presentation from ${s.frames.presentSource}.`, '');
  L.push('| per frame (ms) | median | p95 | mean | max |', '|---|---|---|---|---|');
  const label: Record<string, string> = {
    windowMs: 'frame window (callback start to next)', rafMs: 'rAF callbacks (summed)', mainBusyMs: 'renderer main thread busy', gcMs: 'GC (MinorGC + MajorGC)',
    gpuMainBusyMs: 'GPU process main thread busy', vizBusyMs: 'viz compositor thread busy', presentLatencyMs: 'callback start to presented', presentGapMs: 'gap to previous presented frame', jsSampledMs: 'JS profile, non-idle samples',
  };
  for (const [k, v] of Object.entries(s.perFrame)) L.push(`| ${label[k] ?? (k.startsWith('js.') ? `profile: ${BUCKET_TEXT[k.slice(3, -2) as Bucket] ?? k}` : k)} | ${statCell(v)} |`);
  L.push('');
  L.push('## Main-thread time by bucket (CPU profile self time, ms per profiled frame)', '');
  L.push('| bucket | ms/frame | share of sampled JS |', '|---|---|---|');
  for (const b of s.buckets) L.push(`| ${b.text} | ${f1(b.msPerFrame)} | ${f1(100 * b.share, 1)}% |`);
  L.push('', `Sampled non-idle time: ${f1(s.jsSampledMsPerFrame)} ms/frame (the renderer main thread was busy ${f1(s.perFrame.mainBusyMs?.mean)} ms/frame on average; the difference is task time outside any sampled stack, such as style, layout, paint and commit).`, '');
  const prog = s.buckets.find((b) => b.bucket === 'program');
  if (s.programUnder.length > 0 && prog && prog.msPerFrame > 0) {
    L.push('', `(program) is ${f1(prog.msPerFrame)} ms/frame. What the trace shows the main thread inside at those samples (the innermost trace event covering each sample; nothing is inferred beyond that): ${s.programUnder.map((u) => `${u.name} ${f1(100 * u.share, 0)}%`).join(', ')}.`);
  }
  const byName = s.buckets.find((b) => b.bucket === 'threeByName');
  if (byName && byName.msPerFrame > 0) L.push('', `"three.js, by method name" is ${f1(byName.msPerFrame)} ms/frame: frames in a bundled chunk whose function name is one of ${THREE_METHOD_NAMES.size} distinctive three.js method names. A minified bundle also renames three.js's free functions and classes, so three.js time under mangled names is still in "our code".`);
  L.push(`## Top ${s.functions.length} functions by self time`, '');
  L.push('| ms/frame | share | bucket | function | script:line |', '|---|---|---|---|---|');
  for (const f of s.functions) L.push(`| ${f1(f.msPerFrame, 3)} | ${f1(100 * f.share, 1)}% | ${f.bucket} | ${esc(f.name)} | ${esc(f.file ?? (f.url || '(no script)'))}${f.line !== null ? `:${f.line + 1}` : ''} |`);
  L.push('');
  for (const [title, t] of [['GPU process main thread', s.gpu.main], ['Viz compositor thread', s.gpu.viz]] as const) {
    L.push(`## ${title}`, '');
    if (!t) { L.push('thread not found in the trace.', ''); continue; }
    L.push(`${t.thread}. Busy ${f1(t.busyMsPerFrame?.median)} ms/frame median (p95 ${f1(t.busyMsPerFrame?.p95)}), ${f1(t.busyShareOfWindow === null ? null : 100 * t.busyShareOfWindow, 1)}% of wall time; busy = ${t.busySource}. Task-wrapper self time ${f1(t.taskWrapperSelfMsPerFrame, 3)} ms/frame.`, '');
    L.push('| self ms/frame | total ms (incl. children) | calls | event | category |', '|---|---|---|---|---|');
    for (const e of t.topEvents) L.push(`| ${f1(e.selfMsPerFrame, 3)} | ${f1(e.totalMs, 1)} | ${e.calls} | ${esc(e.name)} | ${esc(e.cat)} |`);
    L.push('');
  }
  const p = s.presentation;
  L.push('## Presentation', '');
  L.push(`${p.presented} of ${s.frames.count} frames have a presented time. LATE (presented more than ${LATE_FACTOR} refresh intervals after the previous frame): ${p.late}. PARTIAL (presented without the main thread's update): ${p.partial}. DROPPED (compositor state STATE_DROPPED): ${p.dropped}. UNPRESENTED (no presented time, first and last frames excused): ${p.unpresented}. Missed total ${f1(100 * (p.lateShare ?? 0), 1)}% of frames.`, '');
  L.push(`What preceded the missed frames (busy = at least ${BUSY_SHARE * 100}% of the span from the previous present, or this frame's start, to its present): main thread only ${p.causes.main}, GPU process or viz only ${p.causes.gpu}, both ${p.causes.both}, neither ${p.causes.neither}.`, '');
  L.push(`Compositor frame states (PipelineReporter, one per reported frame): ${Object.entries(p.pipelineReporterStates).map(([k, v]) => `${k} ${v}`).join(', ') || 'none in the trace'}.`);
  if (p.frameDisplayed) L.push(``, `Display::FrameDisplayed: ${p.frameDisplayed.count} instants, interval median ${f1(p.frameDisplayed.intervalMs?.median)} ms, p95 ${f1(p.frameDisplayed.intervalMs?.p95)} ms, ${p.frameDisplayed.overThreshold} over ${LATE_FACTOR} x refresh.`);
  L.push('');
  if (p.missed.length > 0) {
    L.push('| frame | at ms | status | gap ms | vsyncs missed | main busy ms | GPU main ms | viz ms | rAF ms | preceded by |', '|---|---|---|---|---|---|---|---|---|---|');
    for (const m of p.missed.slice(0, 60)) L.push(`| ${m.index} | ${f1(m.atMs, 0)} | ${m.status} | ${f1(m.presentGapMs)} | ${m.missedVsyncs ?? 'n/a'} | ${f1(m.mainBusyMs)} | ${f1(m.gpuBusyMs)} | ${f1(m.vizBusyMs)} | ${f1(m.rafMs)} | ${m.cause} |`);
    if (p.missed.length > 60) L.push('', `(${p.missed.length - 60} more in summary.json)`);
    L.push('');
  }
  L.push('## Event names used', '');
  L.push('Every measure above reads only these events; a count of 0 means this trace did not carry the event and the measure it feeds is empty.', '');
  for (const n of s.namesUsed) L.push(`- ${n.measure}: ${Object.entries(n.found).map(([k, v]) => `${k} x${v}`).join(', ')}`);
  if (s.notes.length > 0) { L.push('', '## Notes', ''); for (const n of s.notes) L.push(`- ${n}`); }
  return redactText(`${L.join('\n')}\n`);
}
