/**
 * DreamWeave debug (black-frame watcher, core): a ring buffer of per-frame facts, the black-frame rule and the incident store.
 *
 * Why: the owner has seen ONE fully black frame a handful of times, irregularly, and nothing is known about when. This records
 * enough around the next one to diagnose it. It never changes what the game draws: it only reads.
 *
 * This file is pure (no DOM, no GL, no three.js): the page wiring is blackFrameInstall.ts, the pixel read is blackFrameSampler.ts.
 * Off by default (`?blackframe=1` / `acDebug.blackFrame(true)`); with the switch off none of it is constructed.
 *
 * The detection rule (every number is a constant below, and the tests pin each):
 *   - a frame's brightness is the mean luminance (0..1) of a sparse grid of the canvas read AFTER the frame was composited, and
 *     the brightest sample; both arrive a few frames late (the read is a pixel-pack buffer behind a fence);
 *   - the frame is BLACK when mean < BLACK_MEAN_MAX and brightest sample < BLACK_PEAK_MAX;
 *   - it is an INCIDENT only when the canvas was visible to the player (not under the opaque portal tunnel) and the picture
 *     was bright just before: the median of the previous BASELINE_FRAMES sampled frames is at least BASELINE_MIN_LUMA (with
 *     BASELINE_MIN_VALID of them), and the sampled frame right before it was at least SUDDEN_PREV_RATIO of that median.
 *     A dark dungeon never reaches the baseline, a fade of 5+ frames has a dim last frame, and a black start has no baseline;
 *   - separately, a frame where the world draw did NOT run but something else drew into the canvas (a clear without the world)
 *     is an incident of its own kind, as are a draw that threw and a frame that ended with a render target still bound.
 *
 * What it cannot see: the canvas only. A DOM overlay that is black (the portal tunnel, a loading curtain) is not in the WebGL
 * buffer, so a black frame made of DOM never lowers the sampled luminance; the overlay events and the portal/teleport state
 * stored beside each frame are how that class is ruled in or out. A compositor stall that repeats an old frame is invisible too
 * (the frame time shows it).
 */

/** The rule's numbers. Changing one is a behaviour change of the rule: tests/verify-dreamweave-black-frame-watcher.ts pins them. */
export const BLACK_FRAME_CONFIG = {
  /** Frames kept in the ring. */
  ringFrames: 240,
  /** Frames recorded after an incident before it is frozen. */
  postFrames: 60,
  /** Incidents kept (the newest; older ones are counted in `dropped`). */
  maxIncidents: 10,
  /** Events kept (overlay show/hide, context loss, resize, visibility, gfx changes). */
  eventRing: 128,
  /** A frame is black when its mean luminance (0..1) is below this ... */
  blackMeanMax: 0.004,
  /** ... and its brightest sampled pixel is below this. */
  blackPeakMax: 0.03,
  /** The baseline is the median of the previous this-many sampled frames. */
  baselineFrames: 30,
  /** At least this many sampled frames must exist in the look-back, or there is no baseline (black at startup does not fire). */
  baselineMinValid: 20,
  /** The baseline median must be at least this (a dark dungeon or a deep night sits below it: no incident). */
  baselineMinLuma: 0.03,
  /** The sampled frame just before the black one must be at least this share of the median (a fade of 5+ frames ends dimmer). */
  suddenPrevRatio: 0.25,
  /** The just-before frame must be this close in frame numbers (a gap of unsampled frames voids the sudden test). */
  suddenPrevMaxGap: 3,
  /** After an incident the black rule stays quiet this many frames (the incident's own after-frames). */
  cooldownFrames: 60,
  /** An incident is finalised this many frames after its after-window closes, so the late luma results are in. */
  finalizeSlackFrames: 4,
} as const;

export type BlackFrameConfig = { -readonly [K in keyof typeof BLACK_FRAME_CONFIG]: number };

/** Why the world draw did not run this frame. */
export const SKIP = { none: 0, canvasHidden: 1, portalSpace: 2, noDraw: 3, contextLost: 4, threw: 5, unknown: 6 } as const;
export const SKIP_NAMES: readonly string[] = ['drawn', 'canvas-hidden', 'portal-space', 'no-draw', 'context-lost', 'threw', 'unknown'];

/** Per-frame flag bits. */
export const FF = {
  indoor: 1 << 0,
  /** The canvas size differed at this frame's draw from the last frame's end (a window resize, or a pixel-ratio step). */
  resizedBeforeDraw: 1 << 1,
  /** The canvas size changed AFTER this frame's world draw, in the same task (setSize clears the drawing buffer: the frame just drawn is discarded). */
  resizedAfterDraw: 1 << 2,
  /** The Enhanced pipeline (re)allocated its GPU targets this frame (the page's allocation counter moved; constant 0 under acgl2). New textures of any kind show in `texDelta`. */
  targetAlloc: 1 << 3,
  gfxChanged: 1 << 4,
  contextLost: 1 << 5,
  docHidden: 1 << 6,
  portalCovering: 1 << 7,
  worldHiddenByPortal: 1 << 8,
  tunnelRevealPending: 1 << 9,
  teleportBusy: 1 << 10,
  /** renderer.render() ran this frame but the world draw did not (a clear or a warm pass drew into the canvas). */
  nonWorldRender: 1 << 11,
  /** The frame ended with a render target still bound: whatever drew, drew off screen. */
  targetLeftBound: 1 << 12,
  /** The canvas was on screen for the player (not under the opaque portal tunnel, not hidden). */
  canvasVisible: 1 << 13,
  /** The sampler had no free pixel-pack slot or the context was lost: no luminance will arrive for this frame. */
  sampleSkipped: 1 << 14,
  /** Dynamic resolution's apply() ran since the last frame ended (DynamicResolution.changes moved), whether or not the canvas size changed. */
  drApplied: 1 << 15,
  /** renderer.setPixelRatio was called AFTER this frame's world draw, in the same task. It rewrites canvas.width/height even when the value is the same. */
  pixelRatioAfterDraw: 1 << 16,
} as const;
export const FF_NAMES: ReadonlyArray<[number, string]> = [
  [FF.indoor, 'indoor'], [FF.resizedBeforeDraw, 'resizedBeforeDraw'], [FF.resizedAfterDraw, 'RESIZED_AFTER_DRAW'], [FF.targetAlloc, 'targetAlloc'],
  [FF.gfxChanged, 'gfxChanged'], [FF.contextLost, 'CONTEXT_LOST'], [FF.docHidden, 'docHidden'], [FF.portalCovering, 'portalCovering'],
  [FF.worldHiddenByPortal, 'worldHiddenByPortal'], [FF.tunnelRevealPending, 'tunnelRevealPending'], [FF.teleportBusy, 'teleportBusy'],
  [FF.nonWorldRender, 'NON_WORLD_RENDER'], [FF.targetLeftBound, 'TARGET_LEFT_BOUND'], [FF.canvasVisible, 'canvasVisible'],
  [FF.sampleSkipped, 'sampleSkipped'], [FF.drApplied, 'drApplied'], [FF.pixelRatioAfterDraw, 'PIXEL_RATIO_AFTER_DRAW'],
];

export function flagNames(flags: number): string[] {
  const out: string[] = [];
  for (const [bit, name] of FF_NAMES) if (flags & bit) out.push(name);
  return out;
}

/** The facts the page wiring knows about one frame (the luminance arrives later, by frame number). One instance is reused. */
export interface FrameFacts {
  /** performance.now() at the frame's first hook. */
  t: number;
  drew: boolean;
  skip: number;
  flags: number;
  calls: number;
  triangles: number;
  canvasW: number;
  canvasH: number;
  dpr: number;
  /** Texture count delta this frame (info.memory.textures). */
  texDelta: number;
  /** TeleportAnimState value, or -1. */
  portalState: number;
  /** GfxPreset index (0 classic .. 3 high) of the ACTIVE preset, or -1 (no gfx). */
  gfxActive: number;
  /** What this frame's own watcher work cost, microseconds (set after the fact with setCost). */
  costUs: number;
  /** DynamicResolution.changes (0 with no controller) and its draw-distance step. */
  drChanges: number;
  drDistance: number;
  /** Calls to renderer.setPixelRatio so far (each one rewrites the canvas size, which clears the drawing buffer). */
  pixelRatioCalls: number;
}

export function newFrameFacts(): FrameFacts {
  return { t: 0, drew: false, skip: SKIP.none, flags: 0, calls: 0, triangles: 0, canvasW: 0, canvasH: 0, dpr: 1, texDelta: 0, portalState: -1, gfxActive: -1, costUs: 0, drChanges: 0, drDistance: 0, pixelRatioCalls: 0 };
}

export const GFX_PRESET_NAMES: readonly string[] = ['classic', 'low', 'medium', 'high'];

/** One frame as plain data (incident snapshots and exports; never built per frame). */
export interface FrameRow {
  frame: number;
  t: number;
  dt: number;
  /** Mean luminance 0..1 of the sampled grid, null while the read is still in flight or was skipped. */
  mean: number | null;
  peak: number | null;
  alpha: number | null;
  worldDrawn: boolean;
  skip: string;
  calls: number;
  triangles: number;
  canvas: string;
  dpr: number;
  texDelta: number;
  portalState: number;
  gfx: string;
  sampleCostUs: number;
  drChanges: number;
  drDistance: number;
  pixelRatioCalls: number;
  flags: string[];
}

export interface WatcherEvent { t: number; frame: number; kind: string; detail?: unknown }

export type IncidentKind = 'black-frame' | 'skipped-draw-clear' | 'draw-threw' | 'target-left-bound';

export interface Incident {
  id: number;
  kind: IncidentKind;
  /** Frame number the rule fired on. */
  frame: number;
  t: number;
  /** ISO time the incident was raised. */
  at: string;
  /** Why, in a sentence, with the numbers. */
  why: string;
  /** The median of the baseline window and the previous sampled frame (black-frame kind), else null. */
  baselineMedian: number | null;
  prevMean: number | null;
  /** Page facts at detection time (renderer, gfx, url flags, what covers the screen centre). */
  context: unknown;
  /** The ring at detection time (up to ringFrames frames, oldest first, ending with the trigger frame). */
  before: FrameRow[];
  /** The frames recorded after the trigger, up to postFrames (final once `complete`). */
  after: FrameRow[];
  complete: boolean;
  /** The events in the event ring at detection time. */
  events: WatcherEvent[];
}

export interface WatcherOptions {
  /** performance.now(). */
  now?: () => number;
  /** ISO timestamp source (tests). */
  clock?: () => Date;
  config?: Partial<BlackFrameConfig>;
  /** Page facts to snapshot into an incident (called only when one is raised). */
  context?: () => unknown;
  /** One line to the console (default console.warn). */
  warn?: (line: string) => void;
}

const NAN = Number.NaN;

/** Median of `vals[0..n)` (destroys the order). */
function medianOf(vals: Float64Array, n: number): number {
  for (let i = 1; i < n; i++) {
    const v = vals[i];
    let j = i - 1;
    while (j >= 0 && vals[j] > v) { vals[j + 1] = vals[j]; j--; }
    vals[j + 1] = v;
  }
  return n & 1 ? vals[n >> 1] : (vals[(n >> 1) - 1] + vals[n >> 1]) / 2;
}

export class BlackFrameWatcher {
  readonly config: BlackFrameConfig;
  private readonly N: number;
  private readonly now: () => number;
  private readonly clock: () => Date;
  private readonly context: () => unknown;
  private readonly warn: (line: string) => void;

  // The ring, one typed column per fact: recording a frame allocates nothing.
  private readonly frameNo: Float64Array;
  private readonly tCol: Float64Array;
  private readonly dtCol: Float32Array;
  private readonly meanCol: Float32Array;
  private readonly peakCol: Float32Array;
  private readonly alphaCol: Float32Array;
  private readonly drewCol: Uint8Array;
  private readonly skipCol: Uint8Array;
  private readonly flagsCol: Uint32Array;
  private readonly callsCol: Int32Array;
  private readonly trisCol: Int32Array;
  private readonly wCol: Int32Array;
  private readonly hCol: Int32Array;
  private readonly dprCol: Float32Array;
  private readonly texCol: Int32Array;
  private readonly portalCol: Int16Array;
  private readonly gfxCol: Int8Array;
  private readonly costCol: Float32Array;
  private readonly drCol: Int32Array;
  private readonly distCol: Int8Array;
  private readonly prCol: Int32Array;
  private readonly scratch: Float64Array;

  private frames = 0;
  /** Frames at the start of the current session: the baseline never reaches back past it (a re-enable after a disable starts clean). */
  private floor = 0;
  private lastT = NAN;
  private cooldownUntil = -1;
  private readonly eventLog: WatcherEvent[] = [];
  private readonly done: Incident[] = [];
  private readonly pending: Array<{ inc: Incident; finalizeAt: number }> = [];
  private dropped = 0;
  private nextId = 1;
  private lumaResults = 0;
  private readonly skipCounts = new Array<number>(SKIP_NAMES.length).fill(0);
  private backgroundBeats = 0;

  constructor(opts: WatcherOptions = {}) {
    this.config = { ...BLACK_FRAME_CONFIG, ...opts.config };
    const n = (this.N = Math.max(8, Math.floor(this.config.ringFrames)));
    this.now = opts.now ?? (() => performance.now());
    this.clock = opts.clock ?? (() => new Date());
    this.context = opts.context ?? (() => null);
    this.warn = opts.warn ?? ((line) => { console.warn(line); });
    this.frameNo = new Float64Array(n).fill(-1);
    this.tCol = new Float64Array(n);
    this.dtCol = new Float32Array(n);
    this.meanCol = new Float32Array(n).fill(NAN);
    this.peakCol = new Float32Array(n).fill(NAN);
    this.alphaCol = new Float32Array(n).fill(NAN);
    this.drewCol = new Uint8Array(n);
    this.skipCol = new Uint8Array(n);
    this.flagsCol = new Uint32Array(n);
    this.callsCol = new Int32Array(n);
    this.trisCol = new Int32Array(n);
    this.wCol = new Int32Array(n);
    this.hCol = new Int32Array(n);
    this.dprCol = new Float32Array(n);
    this.texCol = new Int32Array(n);
    this.portalCol = new Int16Array(n);
    this.gfxCol = new Int8Array(n);
    this.costCol = new Float32Array(n);
    this.drCol = new Int32Array(n);
    this.distCol = new Int8Array(n);
    this.prCol = new Int32Array(n);
    this.scratch = new Float64Array(Math.max(1, this.config.baselineFrames));
  }

  /** Frames recorded so far (the next frame's number minus one; frame numbers start at 1). */
  get frameCount(): number { return this.frames; }

  /** A new enable(): keep every earlier incident and the ring, but start the baseline and the frame-to-frame time clean. */
  beginSession(): void {
    this.floor = this.frames;
    this.lastT = NAN;
    this.cooldownUntil = -1;
  }

  /** A disable(): freeze every incident still collecting after-frames with the frames it has (so the export is final). */
  flushPending(): void {
    while (this.pending.length) {
      const { inc } = this.pending.shift()!;
      inc.after = this.rows(inc.frame + 1, Math.min(this.frames, inc.frame + this.config.postFrames));
      inc.complete = true;
      this.done.push(inc);
      while (this.done.length > this.config.maxIncidents) { this.done.shift(); this.dropped++; }
    }
  }

  /** A background beat (the hidden tab's no-draw step) happened: counted, never recorded as a frame. */
  noteBackgroundBeat(): void { this.backgroundBeats++; }

  /** Record one frame's facts and return its number (the key the luminance result is delivered under). Allocation-free. */
  record(f: FrameFacts): number {
    const frame = ++this.frames;
    const s = frame % this.N;
    const dt = Number.isNaN(this.lastT) ? 0 : f.t - this.lastT;
    this.lastT = f.t;
    this.frameNo[s] = frame;
    this.tCol[s] = f.t;
    this.dtCol[s] = dt;
    this.meanCol[s] = NAN;
    this.peakCol[s] = NAN;
    this.alphaCol[s] = NAN;
    this.drewCol[s] = f.drew ? 1 : 0;
    this.skipCol[s] = f.skip;
    this.flagsCol[s] = f.flags;
    this.callsCol[s] = f.calls;
    this.trisCol[s] = f.triangles;
    this.wCol[s] = f.canvasW;
    this.hCol[s] = f.canvasH;
    this.dprCol[s] = f.dpr;
    this.texCol[s] = f.texDelta;
    this.portalCol[s] = f.portalState;
    this.gfxCol[s] = f.gfxActive;
    this.costCol[s] = f.costUs;
    this.drCol[s] = f.drChanges;
    this.distCol[s] = f.drDistance;
    this.prCol[s] = f.pixelRatioCalls;
    if (f.skip >= 0 && f.skip < this.skipCounts.length) this.skipCounts[f.skip]++;
    this.finalizeDue(frame);
    const visible = (f.flags & FF.canvasVisible) !== 0;
    if (visible) {
      if (f.flags & FF.targetLeftBound) this.raise('target-left-bound', frame, 'the frame ended with a render target still bound, so what drew went off screen', null, null);
      else if (!f.drew && f.skip === SKIP.threw) this.raise('draw-threw', frame, 'the world draw threw this frame', null, null);
      else if (!f.drew && (f.flags & FF.nonWorldRender)) this.raise('skipped-draw-clear', frame, `the world draw did not run (${SKIP_NAMES[f.skip] ?? f.skip}) but renderer.render() drew into the canvas`, null, null);
    }
    return frame;
  }

  /** The luminance read for `frame` arrived (mean/peak/alpha mean, each 0..1). A frame the ring has already overwritten is ignored. */
  setLuma(frame: number, mean: number, peak: number, alpha: number): void {
    const s = frame % this.N;
    if (this.frameNo[s] !== frame) return;
    this.meanCol[s] = mean;
    this.peakCol[s] = peak;
    this.alphaCol[s] = alpha;
    this.lumaResults++;
    if (!(mean < this.config.blackMeanMax && peak < this.config.blackPeakMax)) return;
    if (!(this.flagsCol[s] & FF.canvasVisible) || !this.drewCol[s]) return;
    if (frame <= this.cooldownUntil) return;
    const c = this.config;
    // Baseline: up to baselineFrames sampled frames before this one, within the last 2x that many slots.
    let n = 0;
    let prevMean = NAN;
    let prevFrame = -1;
    const reach = Math.min(this.N - 1, c.baselineFrames * 2);
    for (let k = 1; k <= reach && n < c.baselineFrames && frame - k > this.floor; k++) {
      const i = (frame - k) % this.N;
      if (this.frameNo[i] !== frame - k) break;
      const m = this.meanCol[i];
      if (Number.isNaN(m)) continue;
      if (n === 0) { prevMean = m; prevFrame = frame - k; }
      this.scratch[n++] = m;
    }
    if (n < c.baselineMinValid) return;
    const median = medianOf(this.scratch, n);
    if (median < c.baselineMinLuma) return;
    if (frame - prevFrame > c.suddenPrevMaxGap || prevMean < median * c.suddenPrevRatio) return;
    this.raise('black-frame', frame,
      `mean luminance ${mean.toFixed(4)} (peak ${peak.toFixed(4)}) after a baseline median of ${median.toFixed(3)} over ${n} sampled frames; the frame before was ${prevMean.toFixed(3)}`,
      median, prevMean);
  }

  /** What the watcher's own work for `frame` cost, microseconds. */
  setCost(frame: number, us: number): void {
    const s = frame % this.N;
    if (this.frameNo[s] === frame) this.costCol[s] = us;
  }

  /** The frame's luminance will never arrive (no pack slot free, context lost, size changed under the read). */
  noteSampleSkipped(frame: number): void {
    const s = frame % this.N;
    if (this.frameNo[s] === frame) this.flagsCol[s] |= FF.sampleSkipped;
  }

  /** Add to the event log (overlay show/hide, context loss, resize, visibility, gfx and portal changes). Rare: allocates. */
  event(kind: string, detail?: unknown): void {
    const e: WatcherEvent = { t: this.now(), frame: this.frames, kind, ...(detail === undefined ? {} : { detail }) };
    this.eventLog.push(e);
    if (this.eventLog.length > this.config.eventRing) this.eventLog.shift();
  }

  private raise(kind: IncidentKind, frame: number, why: string, baselineMedian: number | null, prevMean: number | null): void {
    if (frame <= this.cooldownUntil) return;
    const c = this.config;
    this.cooldownUntil = frame + c.cooldownFrames;
    const id = this.nextId++;
    let context: unknown = null;
    try { context = this.context(); } catch (e) { context = { error: String(e) }; }
    const t = this.tCol[frame % this.N];
    const inc: Incident = {
      id, kind, frame, t, at: this.clock().toISOString(), why, baselineMedian, prevMean, context,
      before: this.rows(Math.max(1, frame - this.N + 1), frame), after: [], complete: false, events: this.eventLog.slice(),
    };
    this.pending.push({ inc, finalizeAt: frame + c.postFrames + c.finalizeSlackFrames });
    const last = inc.before[inc.before.length - 1];
    this.warn(`[dw-blackframe] incident #${id} ${kind} at frame ${frame} (t=${t.toFixed(0)} ms): ${why}; canvas ${last?.canvas} dpr ${last?.dpr}; flags ${last?.flags.join(',') || 'none'}`);
  }

  private finalizeDue(frame: number): void {
    while (this.pending.length && frame >= this.pending[0].finalizeAt) {
      const { inc } = this.pending.shift()!;
      inc.after = this.rows(inc.frame + 1, Math.min(frame, inc.frame + this.config.postFrames));
      inc.complete = true;
      this.done.push(inc);
      while (this.done.length > this.config.maxIncidents) { this.done.shift(); this.dropped++; }
    }
  }

  private rows(from: number, to: number): FrameRow[] {
    const out: FrameRow[] = [];
    for (let f = from; f <= to; f++) {
      const r = this.row(f);
      if (r) out.push(r);
    }
    return out;
  }

  /** One frame as plain data, or null when the ring no longer holds it. */
  row(frame: number): FrameRow | null {
    const s = frame % this.N;
    if (frame < 1 || this.frameNo[s] !== frame) return null;
    const num = (v: number): number | null => (Number.isNaN(v) ? null : Math.round(v * 10000) / 10000);
    const g = this.gfxCol[s];
    return {
      frame, t: Math.round(this.tCol[s] * 100) / 100, dt: Math.round(this.dtCol[s] * 100) / 100,
      mean: num(this.meanCol[s]), peak: num(this.peakCol[s]), alpha: num(this.alphaCol[s]),
      worldDrawn: this.drewCol[s] === 1, skip: SKIP_NAMES[this.skipCol[s]] ?? String(this.skipCol[s]),
      calls: this.callsCol[s], triangles: this.trisCol[s], canvas: `${this.wCol[s]}x${this.hCol[s]}`,
      dpr: Math.round(this.dprCol[s] * 1000) / 1000, texDelta: this.texCol[s], portalState: this.portalCol[s],
      gfx: g >= 0 ? (GFX_PRESET_NAMES[g] ?? String(g)) : 'none', sampleCostUs: Math.round(this.costCol[s] * 10) / 10,
      drChanges: this.drCol[s], drDistance: this.distCol[s], pixelRatioCalls: this.prCol[s],
      flags: flagNames(this.flagsCol[s]),
    };
  }

  /** Every incident: the frozen ones, then any still collecting its after-frames (marked `complete: false`, `after` read live). */
  incidents(): Incident[] {
    const live = this.pending.map(({ inc }) => ({ ...inc, after: this.rows(inc.frame + 1, Math.min(this.frames, inc.frame + this.config.postFrames)) }));
    return [...this.done, ...live];
  }

  /** The newest `n` frames as plain data (debug reads). */
  recent(n = 30): FrameRow[] {
    return this.rows(Math.max(1, this.frames - n + 1), this.frames);
  }

  events(): WatcherEvent[] { return this.eventLog.slice(); }

  /** Counters, and what the sampling itself cost per frame over the ring (microseconds). */
  stats(): {
    frames: number; lumaResults: number; incidents: number; pending: number; dropped: number; backgroundBeats: number;
    skips: Record<string, number>; sampleCostUs: { avg: number; p99: number; max: number; n: number };
  } {
    const costs: number[] = [];
    for (let i = 0; i < this.N; i++) if (this.frameNo[i] >= 1 && this.costCol[i] > 0) costs.push(this.costCol[i]);
    costs.sort((a, b) => a - b);
    const n = costs.length;
    const avg = n ? costs.reduce((a, b) => a + b, 0) / n : 0;
    const skips: Record<string, number> = {};
    SKIP_NAMES.forEach((name, i) => { if (this.skipCounts[i]) skips[name] = this.skipCounts[i]; });
    return {
      frames: this.frames, lumaResults: this.lumaResults, incidents: this.done.length + this.pending.length, pending: this.pending.length,
      dropped: this.dropped, backgroundBeats: this.backgroundBeats, skips,
      sampleCostUs: { avg: Math.round(avg * 10) / 10, p99: n ? Math.round(costs[Math.min(n - 1, Math.ceil(n * 0.99) - 1)] * 10) / 10 : 0, max: n ? Math.round(costs[n - 1] * 10) / 10 : 0, n },
    };
  }

  /** Drop the incidents and events (the ring and counters stay). */
  clear(): void {
    this.done.length = 0;
    this.pending.length = 0;
    this.eventLog.length = 0;
    this.dropped = 0;
  }

  /** One JSON document the owner can copy: the constants in force, the counters, the incidents and the recent events. */
  exportJson(meta?: unknown): string {
    return JSON.stringify({
      schema: 'dw-blackframe/1', exportedAt: this.clock().toISOString(), meta: meta ?? null,
      config: this.config, stats: this.stats(), incidents: this.incidents(), events: this.events(),
    });
  }
}

/** One chat/console line per incident (the `/perfview blackframes` print). */
export function incidentLines(list: readonly Incident[]): string[] {
  if (!list.length) return ['Black-frame watcher: no incidents.'];
  return list.map((i) => `#${i.id} ${i.kind} at frame ${i.frame} (${i.at}): ${i.why}${i.complete ? '' : ' [still collecting after-frames]'}`);
}
