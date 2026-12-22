/**
 * The acgl2 chunk task and the small statistics the three-free verify (tools/acgl2-verify-ab.ts) shares: the pure parts, so
 * tests/verify-acgl2-verify-ab.ts can pin them.
 *
 * Why it exists: the live page is locked to the display (60 fps), so perf-ablate's per-frame numbers cannot show a throughput or GPU
 * difference, and its GPU timer includes the idle wait. The chunk task runs the game loop's own frame back to back in ONE synchronous
 * page task (time, Math.random and the camera held still, like the pixel twin) and times every frame twice: CPU (the loop returns) and
 * total (after a 1x1 readPixels, which cannot return before the frame is finished). Chunks are interleaved by the caller, in the order
 * `armOrder` gives, and the result is read as a PAIRED per-rep difference.
 *
 * acgl2 is the only renderer, so there is one arm: `acgl2-threeoff`, the frame as the page runs it (three draws nothing). The earlier
 * three-vs-acgl2 arms, their knobs and the A/B tool were removed with the hybrid frame (C0).
 */
import { CAMERA_STATE_JS } from './camera-state.ts';

/** The one arm: acgl2 draws the whole world frame and three renders nothing (the page's default; the arm sets no switch). */
export const ACGL2_ARM = 'acgl2-threeoff';

/** Live time's step per frame (ms): 60 fps. */
export const LIVE_FRAME_MS = 1000 / 60;

/**
 * The arm order of one rep: a Williams design (a balanced Latin square). Over n consecutive reps (n = number of arms, even) every arm
 * sits in every position exactly once AND follows every other arm exactly once, so neither a drift within a rep nor what the previous
 * arm leaves behind (a warm GPU, a grown heap) can favour one arm. For an odd n the same square is run forward, then reversed, over
 * 2n reps. (A plain rotate-and-reverse looks balanced but locks parity: with 6 arms, arms 0, 2, 4 only ever run in even positions.)
 */
export function armOrder(rep: number, arms: readonly string[]): string[] {
  const n = arms.length;
  if (n <= 1) return [...arms];
  const row = rep % n;
  const seq: number[] = [0];
  for (let j = 1; j < n; j++) seq.push(j % 2 === 1 ? (j + 1) / 2 : n - j / 2);
  const order = seq.map((v) => arms[(v + row) % n]);
  const cycle = Math.floor(rep / n);
  return n % 2 === 1 && cycle % 2 === 1 ? order.reverse() : order;
}

export interface ChunkOptions {
  /**
   * Live time: the page clock advances `LIVE_FRAME_MS` per frame (a synthetic clock carried across chunks in `window.__abSimEnd`, read by `performance.now`, `Date.now` and handed to the loop
   * as its frame time), so animation steps as it does in play. FrameClock keeps its last frame time, so a loop called with a constant time (0) steps nothing whatever the clock does. Default
   * (frozen): the clock is held still and the loop gets frame time 0, which repeats the frame exactly.
   */
  readonly liveTime?: boolean;
  /** Return right after the timed frames (the capture, when asked for, comes first). The timings of such a chunk are the usual ones. */
  readonly timedOnly?: boolean;
  /**
   * The pixel twin's capture (tools/acgl2-verify-ab.ts --mode pixels): after the timed frames, render the SAME frozen state (clock, Math.random and camera pinned, as the timed frames) and read the whole drawing
   * buffer back (`out.capture`: width, height, base64 of the RGBA bytes in GL order, and `same` = two consecutive renders read byte-identical, the determinism control). The first render after the loop is
   * discarded (state settling), the second is the capture, the third the control.
   */
  readonly capture?: boolean;
  /**
   * With `capture`: after the base capture, render the SAME frozen state twice more inside the same task, once with the pinned clock shifted by `NOISE_CLOCK_SHIFT_MS` and once with the Math.random stream seeded differently,
   * and report how many pixels each changed (`out.variants`: counts over the per-channel thresholds, no pixel data). Inside one task the world state is identical, so any difference is the clock's or the random stream's own reach
   * into the frame: the way to tell a time-driven shader or a random-driven effect from state that drifts between logins (tools/acgl2-verify-ab.ts --mode noise).
   */
  readonly variants?: boolean;
  /**
   * With `capture`: instead of the usual base capture, take one frame per effect vector in this list, all inside THIS task: for each vector `window.__ac.gfx.setEffects(vec)` runs synchronously,
   * `warm` unmeasured frames follow, and the frame is read back (`out.seq[i]`: width, height, the effects in force as read back, base64 of the RGBA bytes). The clock, `Math.random` and the camera are pinned
   * once for the whole task, so the frames differ only by the vectors (and by whatever the pins do not reach). The effects present at the task start are put back when the task ends.
   */
  readonly captureSeq?: ReadonlyArray<Record<string, boolean>>;
  /** With `capture`: the per-channel threshold of the repeat control's count (`out.capture.repeatOver`: pixels whose largest channel delta between the two consecutive renders of the frozen state exceeds it). Default 16. */
  readonly repeatThreshold?: number;
  /** Pin the frozen clock (performance.now) and wall clock (Date.now) to these values instead of the page's own readings at the task start (frozen time only). */
  readonly clockMs?: number;
  readonly dateMs?: number;
  /** Set `acgl2.knobs.post` (the post chain's diagnostics switch) to this for the whole chunk, then put the old value back. The chain-tax arms (tools/lib/chain-tax.ts). */
  readonly postKnob?: 'none' | 'target' | 'identity' | 'depth';
  /** Time every measured frame on the GPU too (EXT_disjoint_timer_query_webgl2, one TIME_ELAPSED query around the game loop's frame) and report `out.gpu` (ms per frame; null = no extension or a disjoint chunk), plus `out.post` (what the post chain actually ran in the last frame). */
  readonly gpuTimer?: boolean;
  /**
   * U0b: turn acgl2's per-pass GPU timer on (`__ac.acgl2.gpuPass.enable(true, this)`) before the warm frames and leave it on: the chunk runs in ONE task and WebGL never makes a query result available
   * inside the task that issued it, so the tool drains the records in a LATER evaluate (`GPU_DRAIN_JS`). `capacity` must cover the warm and the measured frames. The result carries `gpu: { seen0, seen1 }`,
   * the timer's frame count before the first and after the last measured frame, so the tool keeps exactly the records of the measured frames. Absent: the timer is not touched.
   */
  readonly gpuPass?: { readonly mode: 'passes' | 'frame' | 'alternate'; readonly capacity: number };
}

/** Page expression: every per-pass record that has landed since the last drain (`__ac.acgl2.gpuPass.drain()`), plus the timer's stats. Run it in a task AFTER the chunk's. */
export const GPU_DRAIN_JS = `(() => {
  const gp = window.__ac && window.__ac.acgl2 && window.__ac.acgl2.gpuPass;
  if (!gp) return { ok: false, why: 'window.__ac.acgl2.gpuPass is missing' };
  return { ok: true, records: gp.drain(), stats: gp.stats() };
})()`;

/** How far the clock variant shifts the pinned clock (ms): two minutes, enough to move any time-driven shader term by a whole period of the slow ones. */
export const NOISE_CLOCK_SHIFT_MS = 123_457;
/** Per-channel delta thresholds the in-page variant statistic counts over (a pixel counts when its largest RGBA channel delta exceeds the threshold). */
export const NOISE_THRESHOLDS: readonly number[] = [0, 4, 8, 16, 32, 64];

/** The page task: one chunk = `warm` unmeasured frames then `n` measured frames of the acgl2 frame. Evaluated in the page; returns per-frame ms arrays. */
export function chunkTaskJs(arm: string, warm: number, n: number, opts: ChunkOptions = {}): string {
  if (arm !== ACGL2_ARM) throw new Error(`unknown arm '${arm}' (the only arm is '${ACGL2_ARM}')`);
  const repeatThr = opts.repeatThreshold ?? 16, variantsPx = opts.variants === true, clockPin = opts.clockMs, datePin = opts.dateMs;
  const seqVecs = opts.captureSeq === undefined ? null : JSON.stringify(opts.captureSeq);
  const postKnob = opts.postKnob === undefined ? null : JSON.stringify(opts.postKnob), gpuTimer = opts.gpuTimer === true;
  if (gpuTimer && opts.capture === true) throw new Error('chunkTaskJs: gpuTimer and capture cannot be combined (the capture frames would run inside no timer window and the stash would leak)');
  if (gpuTimer && opts.gpuPass !== undefined) throw new Error('chunkTaskJs: gpuTimer and gpuPass cannot be combined (both open TIME_ELAPSED queries around the same frames: only one timer may run in a chunk)');
  const liveTime = opts.liveTime === true, timedOnly = opts.timedOnly === true, capturePx = opts.capture === true;
  const seqBlock = seqVecs === null ? '' : `
      const seqList = ${seqVecs};
        const g = ac.gfx;
        if (!g || typeof g.setEffects !== 'function') return { ok: false, why: 'window.__ac.gfx is missing' };
        const fx0 = { ...g.get().effects };
        out.seq = [];
        try {
          for (const vec of seqList) {
            g.setEffects(vec, { persist: false });
            const inForce = { ...g.get().effects };
            for (let i = 0; i < ${warm}; i++) one(false);
            grab();
            const f = grab();
            let sb = ''; for (let i = 0; i < f.length; i += 0x8000) sb += String.fromCharCode.apply(null, f.subarray(i, i + 0x8000));
            out.seq.push({ w, h, effects: inForce, effectsAfter: { ...g.get().effects }, b64: btoa(sb) });
          }
        } finally { g.setEffects(fx0, { persist: false }); }
        return out;
      `;
  return `(() => {
  const T = window.__twin, ac = window.__ac, dbg = window.acDebug;
  if (!T || typeof T.loop !== 'function') return { ok: false, why: 'no game loop hook' };
  const sm = ac.sceneManager, gl = sm.renderer.getContext();
  const perf = window.performance, realNow = perf.now.bind(perf);
  const ownNow = Object.prototype.hasOwnProperty.call(perf, 'now') ? perf.now : null;
  const realDateNow = Date.now, realRandom = Math.random, realRaf = window.requestAnimationFrame;
  // live: the synthetic clock never goes back across chunks (FrameClock keeps its latest time); frozen: the clock is held at its start
  const adv = ${liveTime ? LIVE_FRAME_MS : 0};
  const t0 = ${clockPin !== undefined && !liveTime ? String(clockPin) : 'null'} ?? (adv > 0 ? Math.max(realNow(), window.__abSimEnd || 0) : realNow()), d0 = ${datePin !== undefined && !liveTime ? String(datePin) : 'null'} ?? Date.now();
  let simNow = t0;
  let seed = 0, seedBase = 0x9e3779b9;
  const reseed = () => { seed = seedBase; };
  const seeded = () => { seed = (seed + 0x6d2b79f5) | 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const hadOwnRender = Object.prototype.hasOwnProperty.call(sm, 'render'), prevRender = sm.render;
  ${CAMERA_STATE_JS}
  const cam0 = camState.id(sm); let pin = null;
  const sync1 = new Uint8Array(4);
  const out = { ok: true, arm: ${JSON.stringify(arm)}, cpu: [], total: [] };
  // Every refusal comes BEFORE the first mutation of the page (pose blend, knobs, the GPU timer), so a refused chunk leaves nothing behind.
  const kn = ac.acgl2 && ac.acgl2.knobs ? ac.acgl2.knobs : null;
  if (${postKnob} !== null && !kn) return { ok: false, why: 'no acgl2 knobs (postKnob needs them)' };
  const tq = ${gpuTimer} ? gl.getExtension('EXT_disjoint_timer_query_webgl2') : null;
  if (${gpuTimer} && !tq) return { ok: false, why: 'no EXT_disjoint_timer_query_webgl2' };
  const gpuOpt = ${JSON.stringify(opts.gpuPass ?? null)};
  const gp = gpuOpt && ac.acgl2 ? ac.acgl2.gpuPass : null;
  if (gpuOpt && !gp) return { ok: false, why: 'window.__ac.acgl2.gpuPass is missing (a build without the per-pass GPU timer)' };
  const pbWas = typeof dbg.setPoseBlend === 'function' ? dbg.setPoseBlend() : null;
  if (typeof dbg.setPoseBlend === 'function') dbg.setPoseBlend(true);
  const stop0 = kn ? kn.stopAfter : undefined, probe0 = kn ? kn.gpuProbe : undefined;
  if (kn) { kn.stopAfter = 'none'; kn.gpuProbe = 'none'; }
  const post0 = kn ? kn.post : undefined;
  if (${postKnob} !== null) kn.post = ${postKnob};
  const queries = []; let stashed = false;
  const inst0 = ${gpuTimer} && ac.acgl2 && ac.acgl2.debugInstance ? ac.acgl2.debugInstance() : null;
  const framesBefore = inst0 && inst0.post ? inst0.post.info().frames : null;
  // The per-pass timer is switched on after the mutations above, so a timer that cannot be switched on is undone like any other failure (below): the knobs and pose blend are put back and the timer is never left on.
  // It stays on after a good chunk (the records are drained by a LATER evaluate); a chunk that fails for any reason switches it off again.
  let gpuOn = false, gpuFailed = false;
  Object.defineProperty(perf, 'now', { value: () => simNow, configurable: true, writable: true }); Date.now = () => d0 + (simNow - t0);
  Math.random = seeded;
  try {
    if (gpuOpt) {
      if (!gp.enable(true, gpuOpt)) {
        if (kn) { kn.stopAfter = stop0; kn.gpuProbe = probe0; }
        return { ok: false, why: 'the per-pass GPU timer is unavailable: ' + gp.stats().why };
      }
      gpuOn = true;
      gp.drain();
    }
    sm.render = function () {
      // The camera is the record on an acgl2 build and the three camera on the pinned fdf0e334 reference: camState reads and restores either (tools/lib/camera-state.ts).
      const c = camState.id(sm);
      if (c && c === cam0) {
        if (!pin) pin = camState.read(sm);
        else camState.apply(sm, pin);
      }
      return prevRender.apply(this, arguments);
    };
    const one = (measure) => {
      reseed();
      window.requestAnimationFrame = () => 0;
      let q = null;
      // flush right after begin (perf-frame-recorder's flushAtBegin): without it the commands queued since the last submit are not in the query's window, and the GPU idle before the frame can count.
      if (tq && measure) { q = gl.createQuery(); queries.push(q); gl.beginQuery(tq.TIME_ELAPSED_EXT, q); gl.flush(); }
      const a = realNow();
      if (adv > 0) simNow += adv;
      try { T.loop(adv > 0 ? simNow : 0); } finally { window.requestAnimationFrame = realRaf; if (q) gl.endQuery(tq.TIME_ELAPSED_EXT); }
      const b = realNow();
      gl.finish();
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, sync1);
      const c = realNow();
      if (measure) { out.cpu.push(b - a); out.total.push(c - a); }
    };
    gl.finish();
    for (let i = 0; i < ${warm}; i++) one(false);
    const seen0 = gp ? gp.stats().seen : 0;
    for (let i = 0; i < ${n}; i++) one(true);
    if (gp) out.gpu = { seen0, seen1: gp.stats().seen };
    if (${capturePx}) {
      const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
      const grab = () => { reseed(); window.requestAnimationFrame = () => 0; try { sm.render(); } finally { window.requestAnimationFrame = realRaf; } gl.finish(); const b = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, b); return b; };
      ${seqBlock}
      grab();
      const a = grab(), b = grab();
      let same = true; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) { same = false; break; }
      let bin = ''; for (let i = 0; i < a.length; i += 0x8000) bin += String.fromCharCode.apply(null, a.subarray(i, i + 0x8000));
      let repeatOver = 0; for (let i = 0; i < a.length; i += 4) if (Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]), Math.abs(a[i + 3] - b[i + 3])) > ${repeatThr}) repeatOver++;
      out.capture = { w, h, same, repeatOver, b64: btoa(bin) };
      if (${variantsPx}) {
        // Same task, same world state: only the clock (shifted) or the Math.random stream changes between these renders.
        const stat = (x) => { const ths = ${JSON.stringify(NOISE_THRESHOLDS)}, n = ths.map(() => 0); let maxD = 0; for (let i = 0; i < a.length; i += 4) { const d = Math.max(Math.abs(a[i] - x[i]), Math.abs(a[i + 1] - x[i + 1]), Math.abs(a[i + 2] - x[i + 2]), Math.abs(a[i + 3] - x[i + 3])); if (d > maxD) maxD = d; for (let k = 0; k < ths.length; k++) if (d > ths[k]) n[k]++; } return { thresholds: ths, n, maxD }; };
        simNow += ${NOISE_CLOCK_SHIFT_MS}; grab(); const bc = grab(); simNow -= ${NOISE_CLOCK_SHIFT_MS};
        seedBase = 0x2545f491; grab(); const bs2 = grab(); seedBase = 0x9e3779b9;
        out.variants = { w, h, clock: stat(bc), seed: stat(bs2) };
      }
      return out;
    }
    if (tq) {
      gl.finish();
      // A WebGL query's result only becomes available in a LATER task (spec): reading it here returns 0. The queries are stashed and readGpuQueriesJs reads them in the next task.
      window.__chainQueries = { gl, tq, queries }; stashed = true;
      const inst = ac.acgl2 && ac.acgl2.debugInstance && ac.acgl2.debugInstance(), pc = inst && inst.post;
      out.post = pc ? { info: pc.info(), gradeInline: pc.gradeInline ? pc.gradeInline() : null, knob: kn ? kn.post : null, framesBefore } : null;
    }
    if (${timedOnly}) return out;
  } catch (e) {
    gpuFailed = true; throw e;
  } finally {
    if (gpuOn && gpuFailed) { try { gp.enable(false); } catch (e) {} }
    if (tq && !stashed) { for (const q of queries) { try { gl.deleteQuery(q); } catch (e) {} } } // a throw before the stash: nothing reads these
    if (${postKnob} !== null && kn) kn.post = post0;
    if (typeof dbg.setPoseBlend === 'function' && pbWas !== null) dbg.setPoseBlend(pbWas);
    if (hadOwnRender) sm.render = prevRender; else delete sm.render;
    if (adv > 0) window.__abSimEnd = simNow;
    if (ownNow) Object.defineProperty(perf, 'now', { value: ownNow, configurable: true, writable: true }); else delete perf.now;
    Date.now = realDateNow; Math.random = realRandom; window.requestAnimationFrame = realRaf;
  }
  return out;
})()`;
}

/** One measured chunk as the tool stores it. */
export interface ChunkRecord { rep: number; arm: string; cpu: number[]; total: number[] }

export function mean(xs: readonly number[]): number {
  return xs.length === 0 ? NaN : xs.reduce((a, b) => a + b, 0) / xs.length;
}

export function sampleSd(xs: readonly number[]): number {
  if (xs.length < 2) return NaN;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) * (b - m), 0) / (xs.length - 1));
}

/** One-sided 95% critical values of Student's t for 1..30 degrees of freedom (standard table). */
const T95_ONE_SIDED = [
  6.3138, 2.9200, 2.3534, 2.1318, 2.0150, 1.9432, 1.8946, 1.8595, 1.8331, 1.8125,
  1.7959, 1.7823, 1.7709, 1.7613, 1.7531, 1.7459, 1.7396, 1.7341, 1.7291, 1.7247,
  1.7207, 1.7171, 1.7139, 1.7109, 1.7081, 1.7056, 1.7033, 1.7011, 1.6991, 1.6973,
];

/**
 * The one-sided 95% t quantile (P(T <= t) = 0.95) for `df` degrees of freedom: the table up to 30, then the Cornish-Fisher expansion
 * around the normal quantile 1.6449 (error under 0.001 from df 31 up). NaN for df < 1.
 */
export function tCritical95(df: number): number {
  if (!(df >= 1)) return NaN;
  const d = Math.floor(df);
  if (d <= 30) return T95_ONE_SIDED[d - 1];
  const z = 1.6448536269514722;
  return z + (z ** 3 + z) / (4 * d) + (5 * z ** 5 + 16 * z ** 3 + 3 * z) / (96 * d * d);
}

/** The page task that follows a `gpuTimer` chunk: read the stashed per-frame TIME_ELAPSED results (ms), or null when the GPU was disjoint or a result never landed. Waits up to 2 s for them to become available. */
export const readGpuQueriesJs = (): string => `(async () => {
  const s = window.__chainQueries; if (!s) return { ok: false, why: 'no stashed queries' };
  const { gl, tq, queries } = s; delete window.__chainQueries;
  const t0 = performance.now();
  while (queries.length && !gl.getQueryParameter(queries[queries.length - 1], gl.QUERY_RESULT_AVAILABLE) && performance.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 5));
  const disjoint = !!gl.getParameter(tq.GPU_DISJOINT_EXT);
  const ok = queries.every((q) => gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE));
  const gpu = disjoint || !ok ? null : queries.map((q) => gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6);
  for (const q of queries) gl.deleteQuery(q);
  return { ok: true, gpu, disjoint, landed: ok };
})()`;
