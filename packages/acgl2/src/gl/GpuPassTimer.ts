/**
 * The per-pass GPU timer (U0b, kept when the Ultra look was withdrawn): one EXT_disjoint_timer_query_webgl2 TIME_ELAPSED query around each acgl2 pass (the shadow pass, sky pass 0, opaque, sky pass 1, alpha, the
 * post chain's resolve, each post stage and its composite, the deferred markers), read a few frames late. Three-free and host-free.
 *
 * OFF IS FREE. A timer that is not enabled issues no GL call at all (no query object, no extension lookup, no `getParameter`): `begin`, `end`, `beginFrame`, `frameBegin` and `frameEnd` return
 * on one boolean. It is enabled by a host or tool (`setEnabled(true)`), never by a player setting, and returns false (with `why`) when the context has no extension.
 *
 * ONE TIME_ELAPSED QUERY CAN BE ACTIVE AT A TIME (WebGL: a second `beginQuery` of the same target raises INVALID_OPERATION). So passes never nest: a `begin` while a query is active is counted in
 * `stats.nested` and its time belongs to the OUTER pass (its `end` is matched and ignored). A pass that throws between `begin` and `end` must still call `end` (the callers use try/finally); a
 * query left active by a caller that did not is ended at the next frame boundary and counted in `stats.abandoned`.
 *
 * Frames. A frame is one slot of the ring. Its owner is `beginFrame()` (acgl2's own frame start) or, when the host brackets the whole frame, `frameBegin()` ... `frameEnd()`. The slot is either a
 * PASSES frame (one query per pass) or a FRAME frame (one query across the whole bracket, the whole-frame reference: the per-pass sum must be close to it and below it); `mode` picks which per
 * frame: `passes`, `frame`, or `alternate` (even frames passes, odd frames frame: on a frozen frame the two readings are comparable). A frame whose slot found the ring full is NOT timed (counted
 * in `stats.dropped`), never queued past the ring.
 *
 * Reading. Results are read `poll()` time, oldest frame first, only once the frame's last query is available (WebGL never makes a result available inside the task that issued it: a tool
 * that runs frames in one synchronous task must size the ring for all of them with `setCapacity` and read after the task ends). The disjoint flag is read before any result is consumed; a
 * disjoint event marks every frame still in flight bad and those frames are dropped (`stats.disjoint`), never reported. Reading the flag clears it.
 *
 * What the per-pass sum leaves out. The host's whole-frame query starts at `frameBegin()`, which `drawAcgl2Frame` calls right before the main clear and AFTER `post.begin` (its target setup), and ends
 * after the overlay hook. The clear, the host's own work around the passes (the shadow wrapper outside `drawShadowCasters`, `invalidateGlState`), the overlay, and the state setup and blits between
 * post stages belong to no pass, so "whole frame minus per-pass sum" is the UNATTRIBUTED share (a lower bound: `post.begin` is outside both). A caller that does not bracket the frame (`beginFrame()` only)
 * gets per-pass records but no meaningful whole-frame reading: its FRAME query would span the gap between frames; use `gpuFrameBegin` / `gpuFrameEnd` for that.
 *
 * Results. `latest()` is the newest completed record, `drain(out)` moves every completed record since the last drain. A record carries `ms` per pass name (a pass run twice in a frame adds up),
 * `sumMs` (their sum) and, for a FRAME frame, `frameMs`. A key that was not timed is absent, never 0.
 */

import { linkInFlight } from './LinkQueue.js';

/** The pass names acgl2 times. A post stage is `post.<stage id>`. */
export const GPU_PASS = {
  shadow: 'shadow',
  sky0: 'sky0',
  opaque: 'opaque',
  sky1: 'sky1',
  alpha: 'alpha',
  markers: 'markers',
  postResolve: 'post.resolve',
  postComposite: 'post.composite',
} as const;

/** `post.<id>`: the pass name of one post stage. */
export function postPassName(stageId: string): string { return `post.${stageId}`; }

/** The groups the CPU clock adds a bracket's time into (`cpuMs`, this order): the sky's two passes are one, and every `post.*` pass is `post`. */
export const CPU_PASS_NAMES = ['shadow', 'sky', 'opaque', 'alpha', 'markers', 'post'] as const;

/** The `CPU_PASS_NAMES` index of a pass name, or -1. No allocation. */
export function cpuPassOf(name: string): number {
  switch (name) {
    case GPU_PASS.shadow: return 0;
    case GPU_PASS.sky0: case GPU_PASS.sky1: return 1;
    case GPU_PASS.opaque: return 2;
    case GPU_PASS.alpha: return 3;
    case GPU_PASS.markers: return 4;
    default: return name.startsWith('post.') ? 5 : -1;
  }
}

export type GpuTimerMode = 'passes' | 'frame' | 'alternate';

export interface GpuPassRecord {
  /** The frame number (counts every frame the timer saw while enabled, timed or not). */
  readonly frame: number;
  readonly kind: 'passes' | 'frame';
  /** ms per pass name; only the passes timed this frame. A FRAME frame has none. */
  readonly ms: Readonly<Record<string, number>>;
  /** The sum of `ms`. */
  readonly sumMs: number;
  /** A FRAME frame: the whole-frame TIME_ELAPSED, ms. Null for a PASSES frame. */
  readonly frameMs: number | null;
}

export interface GpuTimerStats {
  enabled: boolean;
  /** The context has EXT_disjoint_timer_query_webgl2 (known once `setEnabled(true)` has asked). */
  available: boolean;
  /** Why it is not available / enabled ('' when it is). */
  why: string;
  mode: GpuTimerMode;
  capacity: number;
  /** Frames the timer saw while on (the frame number the next record would carry, minus 1), timed or not. */
  seen: number;
  /** Frames that were opened in a ring slot. */
  frames: number;
  /** Frames completed and reported. */
  completed: number;
  /** TIME_ELAPSED queries issued. */
  queries: number;
  /** Frames dropped because a disjoint event overlapped them. */
  disjoint: number;
  /** Frames dropped because the driver refused a query call or a result read failed. */
  failed: number;
  /** Frames not timed because the ring was full. */
  dropped: number;
  /** A begin while a query was active (time attributed to the outer pass). */
  nested: number;
  /** A query still active at a frame boundary (the caller did not end it). */
  abandoned: number;
  /** In flight right now. */
  inflight: number;
  /** Query objects held (in flight + free). */
  pool: number;
}

/** The slice of the WebGL2 context the timer uses (the real one satisfies it; the unit tests give a fake). */
export interface TimerGl {
  getExtension(name: string): unknown;
  createQuery(): WebGLQuery | null;
  deleteQuery(q: WebGLQuery | null): void;
  beginQuery(target: number, q: WebGLQuery): void;
  endQuery(target: number): void;
  getQueryParameter(q: WebGLQuery, pname: number): unknown;
  getParameter(pname: number): unknown;
  readonly QUERY_RESULT: number;
  readonly QUERY_RESULT_AVAILABLE: number;
}

interface TimerExt { readonly TIME_ELAPSED_EXT: number; readonly GPU_DISJOINT_EXT: number }

interface Slot {
  frame: number;
  kind: 'passes' | 'frame';
  hosted: boolean;
  /** Parallel arrays: the pass name and the query of each timed pass (a FRAME frame: one entry, name ''). */
  names: string[];
  queries: WebGLQuery[];
  bad: boolean;
  /** `bad` because a disjoint event overlapped the frame (the rest of the bad frames failed in the driver: a refused begin or end, a failed read). */
  disj?: boolean;
}

const NONE = 0, PASS = 1, FRAME = 2;
/** The completed records kept for `drain` (the oldest go when nobody reads). */
const MAX_DONE = 1024;
/** Frames in flight by default: results are a few frames late, so a handful is plenty for a frame loop that returns to the browser every frame. */
export const GPU_TIMER_DEFAULT_CAPACITY = 8;

export class GpuPassTimer {
  private readonly gl: TimerGl;
  private ext: TimerExt | null = null;
  private asked = false;
  private why = '';
  private on = false;
  /** The last `setEnabled` ask: a context restore turns the timer back on when it was on (`restore`). */
  private wanted = false;
  private mode: GpuTimerMode = 'passes';
  private capacity = GPU_TIMER_DEFAULT_CAPACITY;
  private slot: Slot | null = null;
  private active = NONE;
  /** Begins ignored on purpose (nested, or inside a FRAME frame, or with no frame open): their ends are ignored too. */
  private skip = 0;
  /** The host's `frameBegin` found the ring full: the `beginFrame` that follows in the same frame must not open (and count) a second, dropped frame. Cleared at `frameEnd` and the next `frameBegin`. */
  private hostedDropped = false;
  private frameNo = 0;
  private readonly inflight: Slot[] = [];
  private readonly free: WebGLQuery[] = [];
  private done: GpuPassRecord[] = [];
  private last: GpuPassRecord | null = null;
  private pool = 0;
  private readonly st = { frames: 0, completed: 0, queries: 0, disjoint: 0, failed: 0, dropped: 0, nested: 0, abandoned: 0 };

  constructor(gl: TimerGl) { this.gl = gl; }

  /** The number of the newest host-bracketed frame (`frameBegin`) that got a slot: the `frame` of the records it gives. */
  private hostNo = 0;
  get hostFrame(): number { return this.hostNo; }
  /** Told each completed record as it is read, so a reader that wants them all loses none to `latest()`. A sink that throws is dropped: this runs inside a draw. */
  sink: ((rec: GpuPassRecord) => void) | null = null;

  // ---- the CPU time at the same brackets (DreamWeave `/perfview record`) -----------------------------------------------------------------------------

  /** While set, `begin` / `end` also add the main thread's ms into `cpuMs`, whether or not the GPU timer is on or the extension exists. Null = not timed. */
  cpuClock: (() => number) | null = null;
  /** ms per `CPU_PASS_NAMES` group since the reader last zeroed it. */
  readonly cpuMs = new Float64Array(CPU_PASS_NAMES.length);
  private cpuDepth = 0;
  private cpuPass = -1;
  /** A typed-array slot: a double kept in a field would be boxed. */
  private readonly cpuStart = new Float64Array(1);

  /** Set or clear the CPU clock (between frames): the sums and any open bracket are forgotten. */
  setCpuClock(clock: (() => number) | null): void {
    this.cpuClock = clock;
    this.cpuDepth = 0;
    this.cpuPass = -1;
    this.cpuMs.fill(0);
  }

  private cpuBegin(name: string): void {
    if (this.cpuDepth++ > 0) return; // nested: the outer pass's time, as on the GPU side
    this.cpuPass = cpuPassOf(name);
    if (this.cpuPass >= 0) this.cpuStart[0] = this.cpuClock!();
  }

  /** Take `ms` just spent out of the open bracket's CPU time (the reader counts it elsewhere): the pass's start moves on by it. Nothing when no pass is open. */
  cpuExclude(ms: number): void {
    if (this.cpuPass >= 0) this.cpuStart[0] += ms;
  }

  private cpuEnd(): void {
    if (this.cpuDepth === 0 || --this.cpuDepth > 0) return;
    if (this.cpuPass >= 0) this.cpuMs[this.cpuPass] += this.cpuClock!() - this.cpuStart[0];
    this.cpuPass = -1;
  }

  /** Whether the timer is on. A timer that is off issues no GL call. */
  get enabled(): boolean { return this.on; }

  /** Whether the context has the extension; false before the first `setEnabled(true)` asked. */
  get available(): boolean { return this.ext !== null; }

  /**
   * Turn the timer on or off. On: asks the context for the extension once (the only extension lookup); returns false, with `stats().why`, when it is missing. Off: ends a query that is
   * active, gives every query back and forgets the frames in flight (the completed records stay for `drain`).
   */
  setEnabled(on: boolean): boolean {
    this.wanted = on;
    if (on === this.on) return this.on;
    if (!on) { this.abort(); this.on = false; return false; }
    if (!this.asked) {
      this.asked = true;
      try {
        const ext = this.gl.getExtension('EXT_disjoint_timer_query_webgl2') as TimerExt | null;
        if (ext && typeof ext.TIME_ELAPSED_EXT === 'number' && typeof ext.GPU_DISJOINT_EXT === 'number') this.ext = ext;
        else this.why = 'no EXT_disjoint_timer_query_webgl2 on this context';
      } catch (e) { this.why = `the extension lookup threw: ${e instanceof Error ? e.message : String(e)}`; }
    }
    if (this.ext === null) return false;
    this.on = true;
    this.why = '';
    return true;
  }

  setMode(m: GpuTimerMode): void { this.mode = m; }

  /**
   * Frames that may be in flight (at least 1). A frame loop that returns to the browser every frame needs a few; a tool that runs N frames in ONE synchronous task needs N (a result
   * is never available inside the task that issued the query), plus margin.
   */
  setCapacity(frames: number): void { this.capacity = Math.max(1, Math.floor(frames)); }

  // ---- the frame ---------------------------------------------------------------------------------------------------------------------------------

  /** The host's frame start (before the frame's clear): opens the frame and, in a FRAME frame, starts the whole-frame query. Pair with `frameEnd`. */
  frameBegin(): void {
    if (!this.on) return;
    this.closeSlot();
    this.openSlot(true);
    this.hostedDropped = this.slot === null;
    if (this.slot !== null) this.hostNo = this.frameNo;
  }

  /** The host's frame end: ends the whole-frame query and closes the frame. Idempotent. */
  frameEnd(): void {
    if (!this.on) return;
    this.hostedDropped = false;
    this.closeSlot();
  }

  /** acgl2's frame start (`Acgl2.beginFrame`): opens the frame unless the host's `frameBegin` already did. */
  beginFrame(): void {
    if (!this.on) return;
    if ((this.slot !== null && this.slot.hosted) || this.hostedDropped) return;
    this.closeSlot();
    this.openSlot(false);
  }

  private openSlot(hosted: boolean): void {
    this.poll();
    const n = ++this.frameNo;
    if (this.inflight.length >= this.capacity) { this.st.dropped++; this.slot = null; return; }
    const kind: 'passes' | 'frame' = this.mode === 'frame' || (this.mode === 'alternate' && (n & 1) === 1) ? 'frame' : 'passes';
    this.slot = { frame: n, kind, hosted, names: [], queries: [], bad: false };
    this.st.frames++;
    if (kind === 'frame') this.start(FRAME, '');
  }

  /** A reader asking between frames: an open frame nobody brackets (`beginFrame()` only) is over, so its last frame is readable instead of waiting for the next `beginFrame`. */
  private closeUnhosted(): void {
    if (this.on && this.slot !== null && !this.slot.hosted) this.closeSlot();
  }

  private closeSlot(): void {
    if (this.active !== NONE) {
      if (this.active === PASS) this.st.abandoned++;
      this.stop();
    }
    this.skip = 0;
    const s = this.slot;
    this.slot = null;
    if (s === null) return;
    if (s.queries.length === 0) return;
    this.inflight.push(s);
  }

  // ---- the passes --------------------------------------------------------------------------------------------------------------------------------

  /** Start timing the pass `name`. Pair with `end` (in a finally). Ignored while another pass is being timed (nested: attributed to the outer one) and inside a FRAME frame. */
  begin(name: string): void {
    if (this.cpuClock !== null) this.cpuBegin(name);
    if (!this.on) return;
    const s = this.slot;
    if (s === null || s.kind === 'frame') { this.skip++; return; }
    if (this.active !== NONE) { this.st.nested++; this.skip++; return; }
    this.start(PASS, name);
  }

  end(): void {
    if (this.cpuClock !== null) this.cpuEnd();
    if (!this.on) return;
    if (this.skip > 0) { this.skip--; return; }
    if (this.active === PASS) this.stop();
  }

  private start(kind: number, name: string): void {
    const s = this.slot;
    if (s === null) return;
    const gl = this.gl, ext = this.ext!;
    const q = this.free.pop() ?? this.make();
    if (q === null) { this.skip += kind === PASS ? 1 : 0; s.bad = true; return; }
    try { gl.beginQuery(ext.TIME_ELAPSED_EXT, q); } catch { this.free.push(q); s.bad = true; if (kind === PASS) this.skip++; return; }
    s.names.push(name);
    s.queries.push(q);
    this.st.queries++;
    this.active = kind;
  }

  private stop(): void {
    try { this.gl.endQuery(this.ext!.TIME_ELAPSED_EXT); } catch { if (this.slot !== null) this.slot.bad = true; }
    this.active = NONE;
  }

  private make(): WebGLQuery | null {
    let q: WebGLQuery | null = null;
    try { q = this.gl.createQuery(); } catch { q = null; }
    if (q !== null) this.pool++;
    return q;
  }

  // ---- results -----------------------------------------------------------------------------------------------------------------------------------

  /** Read every frame whose last query has landed, oldest first. Called when a frame opens; a tool calls it after its task ended. */
  poll(): void {
    if (!this.on || this.inflight.length === 0 || linkInFlight(this.gl as unknown as WebGL2RenderingContext)) return; // a result read asks the context: the frames are read after the link
    const gl = this.gl, ext = this.ext!;
    let flagRead = false;
    while (this.inflight.length > 0) {
      const s = this.inflight[0];
      const lastQ = s.queries[s.queries.length - 1];
      let avail = false;
      try { avail = gl.getQueryParameter(lastQ, gl.QUERY_RESULT_AVAILABLE) === true; } catch { s.bad = true; avail = true; }
      if (!avail) break;
      if (!flagRead) {
        flagRead = true;
        let disjoint = true;
        try { disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT) === true; } catch { disjoint = true; }
        // Reading the flag clears it, so every frame still in flight is marked now: one that has not landed yet would otherwise report a result the event overlapped.
        if (disjoint) for (const x of this.inflight) { x.bad = true; x.disj = true; }
      }
      this.inflight.shift();
      if (s.bad) { if (s.disj) this.st.disjoint++; else this.st.failed++; this.release(s); continue; }
      let ok = true;
      const ms: Record<string, number> = {};
      let sum = 0, frameMs: number | null = null;
      for (let i = 0; i < s.queries.length; i++) {
        let v = NaN;
        try { v = Number(gl.getQueryParameter(s.queries[i], gl.QUERY_RESULT)) / 1e6; } catch { ok = false; break; }
        if (!Number.isFinite(v) || v < 0) { ok = false; break; }
        if (s.kind === 'frame') frameMs = v;
        else { ms[s.names[i]] = (ms[s.names[i]] ?? 0) + v; sum += v; }
      }
      this.release(s);
      if (!ok) { this.st.failed++; continue; }
      const rec: GpuPassRecord = { frame: s.frame, kind: s.kind, ms, sumMs: sum, frameMs };
      this.done.push(rec);
      if (this.done.length > MAX_DONE) this.done.splice(0, this.done.length - MAX_DONE);
      this.last = rec;
      this.st.completed++;
      if (this.sink !== null) { try { this.sink(rec); } catch { this.sink = null; } }
    }
  }

  private release(s: Slot): void {
    for (const q of s.queries) this.free.push(q);
    s.queries.length = 0;
  }

  /** The newest completed record, or null while none has landed (or the timer was never on). Polls first. */
  latest(): GpuPassRecord | null {
    this.closeUnhosted();
    this.poll();
    return this.last;
  }

  /** Move every completed record since the last drain into `out` (oldest first); returns how many. Polls first. */
  drain(out: GpuPassRecord[]): number {
    this.closeUnhosted();
    this.poll();
    const n = this.done.length;
    for (let i = 0; i < n; i++) out.push(this.done[i]);
    this.done = [];
    return n;
  }

  stats(): GpuTimerStats {
    return {
      enabled: this.on, available: this.ext !== null, why: this.why, mode: this.mode, capacity: this.capacity,
      seen: this.frameNo, frames: this.st.frames, completed: this.st.completed, queries: this.st.queries, disjoint: this.st.disjoint, failed: this.st.failed, dropped: this.st.dropped, nested: this.st.nested, abandoned: this.st.abandoned,
      inflight: this.inflight.length, pool: this.pool,
    };
  }

  // ---- lifecycle ---------------------------------------------------------------------------------------------------------------------------------

  /** End what is active and give every query back; the frames in flight are forgotten (the records already completed stay). */
  private abort(): void {
    try { if (this.active !== NONE) this.stop(); } catch { /* a lost context ignores it */ }
    this.active = NONE; this.skip = 0;
    if (this.slot !== null) { this.release(this.slot); this.slot = null; }
    for (const s of this.inflight) this.release(s);
    this.inflight.length = 0;
    try { for (const q of this.free) this.gl.deleteQuery(q); } catch { /* a lost context ignores it */ }
    this.free.length = 0;
    this.pool = 0;
  }

  /** The context was lost: every query object is gone. Forget them (no delete); the timer stays as asked and works again after the restore. */
  contextLost(): void {
    this.active = NONE; this.skip = 0;
    this.slot = null;
    this.inflight.length = 0;
    this.free.length = 0;
    this.pool = 0;
    // The new context has its own extension object.
    this.ext = null; this.asked = false;
    if (this.on) { this.on = false; this.why = 'the context was lost'; }
  }

  /** The context came back: ask for the extension again and, when the timer was on before the loss, turn it back on. Returns whether it is on. */
  restore(): boolean {
    if (!this.wanted) return false;
    this.on = false;
    return this.setEnabled(true);
  }

  dispose(): void { this.abort(); this.on = false; this.done = []; this.last = null; }
}
