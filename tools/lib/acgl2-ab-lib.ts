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
}

/** The page task: one chunk = `warm` unmeasured frames then `n` measured frames of the acgl2 frame. Evaluated in the page; returns per-frame ms arrays. */
export function chunkTaskJs(arm: string, warm: number, n: number, opts: ChunkOptions = {}): string {
  if (arm !== ACGL2_ARM) throw new Error(`unknown arm '${arm}' (the only arm is '${ACGL2_ARM}')`);
  const liveTime = opts.liveTime === true, timedOnly = opts.timedOnly === true, capturePx = opts.capture === true;
  return `(() => {
  const T = window.__twin, ac = window.__ac, dbg = window.acDebug;
  if (!T || typeof T.loop !== 'function') return { ok: false, why: 'no game loop hook' };
  const sm = ac.sceneManager, gl = sm.renderer.getContext();
  const perf = window.performance, realNow = perf.now.bind(perf);
  const ownNow = Object.prototype.hasOwnProperty.call(perf, 'now') ? perf.now : null;
  const realDateNow = Date.now, realRandom = Math.random, realRaf = window.requestAnimationFrame;
  // live: the synthetic clock never goes back across chunks (FrameClock keeps its latest time); frozen: the clock is held at its start
  const adv = ${liveTime ? LIVE_FRAME_MS : 0};
  const t0 = adv > 0 ? Math.max(realNow(), window.__abSimEnd || 0) : realNow(), d0 = Date.now();
  let simNow = t0;
  let seed = 0;
  const reseed = () => { seed = 0x9e3779b9; };
  const seeded = () => { seed = (seed + 0x6d2b79f5) | 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const hadOwnRender = Object.prototype.hasOwnProperty.call(sm, 'render'), prevRender = sm.render;
  const cam0 = sm.camera; let pin = null;
  const sync1 = new Uint8Array(4);
  const out = { ok: true, arm: ${JSON.stringify(arm)}, cpu: [], total: [], enabledSeen: null };
  const pbWas = typeof dbg.setPoseBlend === 'function' ? dbg.setPoseBlend() : null;
  if (typeof dbg.setPoseBlend === 'function') dbg.setPoseBlend(true);
  const kn = ac.acgl2 && ac.acgl2.knobs ? ac.acgl2.knobs : null;
  if (kn) { kn.stopAfter = 'none'; kn.gpuProbe = 'none'; }
  Object.defineProperty(perf, 'now', { value: () => simNow, configurable: true, writable: true }); Date.now = () => d0 + (simNow - t0);
  Math.random = seeded;
  try {
    sm.render = function () {
      const c = sm.camera;
      if (c === cam0 && c.position && c.quaternion) {
        if (!pin) pin = { p: c.position.toArray(), q: c.quaternion.toArray(), s: c.scale.toArray() };
        else { c.position.fromArray(pin.p); c.quaternion.fromArray(pin.q); c.scale.fromArray(pin.s); c.updateMatrixWorld(true); }
      }
      return prevRender.apply(this, arguments);
    };
    const one = (measure) => {
      reseed();
      window.requestAnimationFrame = () => 0;
      const a = realNow();
      if (adv > 0) simNow += adv;
      try { T.loop(adv > 0 ? simNow : 0); } finally { window.requestAnimationFrame = realRaf; }
      const b = realNow();
      gl.finish();
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, sync1);
      const c = realNow();
      if (measure) { out.cpu.push(b - a); out.total.push(c - a); }
    };
    gl.finish();
    for (let i = 0; i < ${warm}; i++) one(false);
    for (let i = 0; i < ${n}; i++) one(true);
    out.enabledSeen = ac.acgl2 ? ac.acgl2.enabled === true : null;
    if (${capturePx}) {
      const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
      const grab = () => { reseed(); window.requestAnimationFrame = () => 0; try { sm.render(); } finally { window.requestAnimationFrame = realRaf; } gl.finish(); const b = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, b); return b; };
      grab();
      const a = grab(), b = grab();
      let same = true; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) { same = false; break; }
      let bin = ''; for (let i = 0; i < a.length; i += 0x8000) bin += String.fromCharCode.apply(null, a.subarray(i, i + 0x8000));
      out.capture = { w, h, same, b64: btoa(bin) };
      return out;
    }
    if (${timedOnly}) return out;
  } finally {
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
