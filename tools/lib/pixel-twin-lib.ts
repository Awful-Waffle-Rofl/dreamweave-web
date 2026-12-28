/**
 * perf-pixel-twin's page side and verdicts (tools/perf-pixel-twin.ts is the CLI). Kept apart from the live plumbing so
 * tools/perf-pixel-twin.selftest.ts can run the page tasks against a fake page in node:vm.
 *
 * THE PROOF. The three DreamWeave perf switches (acDebug.setLodFast, setParticleCull, setParticleViewFreeze) claim
 * to change cost and nothing else, so the frame they produce must be byte-identical with each of them on or off. This checks that IN THE
 * SAME FRAME: one synchronous page task runs the game loop's own frame several times per arm, with every arm seeing the same
 * world (no animation, clock, network or camera advance can happen inside one task), and reads the canvas back after each arm.
 *
 * How one frame is held still. `installTwinTask` finds the game loop's rAF callback (main.ts `animate`: the callback inside which
 * sceneManager.render runs) by wrapping requestAnimationFrame and sceneManager.render for a few real frames, then unwraps both.
 * `sampleTwinTask` then, inside ONE task (so the real loop cannot run between arms: its own render is suppressed for that tick by
 * construction, the task holds the thread):
 *   - stops performance.now and Date.now at the task's first reading, and replays one seeded Math.random stream from its start
 *     before EVERY frame, so any code reading them inside a frame reads the same values in every arm;
 *   - calls the loop callback with frameTime 0: FrameClock.next keeps its last time for a timestamp older than the last frame,
 *     so the frame's dt is exactly 0 (no animation, physics, particle or camera-smoothing advance) while the WHOLE frame runs:
 *     DegradeLod.updateParts (the lodfast path), the pools' lod, the draw through the emitter gate
 *     (its hide / show) and sceneManager.render (the shadow pass, the post effects);
 *   - swallows the loop's own requestAnimationFrame re-registration during those calls (the real loop's pending one stays: still
 *     exactly one loop);
 *   - per ARM: sets the five switches, runs `warm` frames, then one capture frame whose sceneManager.render is followed at once by
 *     readPixels of the full drawing buffer. The warm frames give every switch a fresh evaluation in the arm's own state (the
 *     lod state machine's skip cache, the suppression decision and its measure budget) and make every cadenced pass run at least
 *     once inside the arm: the far shadow cascade renders every SH_FAR_EVERY renders, so warm + 1 >= SH_FAR_EVERY guarantees the
 *     captured far map was drawn in this arm (with warm + 1 == SH_FAR_EVERY it is drawn at the same position in every arm).
 * Arms, in order: ALL (all three on), OFF (all off), LOD, PCULL, PFREEZE (each alone), GPU (all off, particle records on; reported only), INJ (all off, the nearest on-screen
 * creature hidden: the positive control, it MUST differ from OFF), ALL2 (all on again: the repeat control, it MUST equal ALL, or
 * the frame was not still and no comparison of this sample means anything).
 * The particle freeze only differs in a sample where some emitter's land cell is out of the camera frustum: judgeRun counts those samples (`freezeObserved`)
 * and a run with none is untrusted, the way a run that never saw a creature to hide is.
 * Temporal post state: the DreamWeave post stack (gfx/post: AO, bloom) keeps no history between frames (no TAA, no exposure
 * adaptation), and the comparison is of the final canvas; the ALL2 repeat is what would expose a history that leaks across arms.
 */

import { SERVER_OBJECT_RECORDS_JS } from './server-object-records.ts';

/** Creatures the positive control hides together (the nearest on screen). */
export const INJ_COUNT = 3;
/** Pixels the positive control must change to count as observed: well above the 1-LSB sky flicker seen live (about 160 px). */
export const INJ_MIN_PIXELS = 400;

/** The switch arms (lod, the particle draw cull, the particle in-view freeze), the positive control and the repeat. */
export const ARMS = ['ALL', 'OFF', 'LOD', 'PCULL', 'PFREEZE', 'GPU', 'INJ', 'ALL2'] as const;
export type Arm = typeof ARMS[number];
/** The comparisons each sample makes: [name, first arm, second arm]. */
export const COMPARISONS = [
  ['allVsOff', 'ALL', 'OFF'],
  ['lodVsOff', 'LOD', 'OFF'],
  ['pcullVsOff', 'PCULL', 'OFF'],
  ['pfreezeVsOff', 'PFREEZE', 'OFF'],
  ['gpuVsOff', 'GPU', 'OFF'],
  ['injVsOff', 'INJ', 'OFF'],
  ['repeat', 'ALL', 'ALL2'],
] as const;
export type ComparisonName = typeof COMPARISONS[number][0];
/** The comparisons that are the claim (a nonzero one is a difference the switches made). */
export const SWITCH_COMPARISONS: ComparisonName[] = ['allVsOff', 'lodVsOff', 'pcullVsOff', 'pfreezeVsOff'];
/**
 * Comparisons that are REPORTED and never judged: not in SWITCH_COMPARISONS. `gpuVsOff` is particle records on the card (on by default, `?gpuparticles=0` off; acDebug.setGpuParticles) against the
 * attribute path: the two place a particle by different arithmetic, so the bar is a small difference, not the same bytes (design 2026-12-28-gpu-particles 6.3: at most 2/255 near the
 * world origin). Every other arm holds the records off. A page built without the switch draws both alike (the arm's `gpuOn` false).
 */
export const REPORT_ONLY_COMPARISONS: ComparisonName[] = ['gpuVsOff'];

/** One comparison: differing pixels (any of the four bytes), the largest per-channel delta, the box of the differences (top-left origin, inclusive). */
export interface PixelDiff { n: number; maxD: number; bbox: [number, number, number, number] | null }

/**
 * The byte comparison, as page-side source (also run in node by the selftest). Rows come from readPixels (bottom row first): the
 * box is reported in screen orientation (y down from the top row), the way the saved PNGs show it.
 */
export const COMPARE_JS = `function twinCompare(a, b, w, h) {
  let n = 0, maxD = 0, x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let p = 0, i = 0, N = w * h; p < N; p++, i += 4) {
    if (a[i] === b[i] && a[i + 1] === b[i + 1] && a[i + 2] === b[i + 2] && a[i + 3] === b[i + 3]) continue;
    n++;
    for (let k = 0; k < 4; k++) { const d = a[i + k] > b[i + k] ? a[i + k] - b[i + k] : b[i + k] - a[i + k]; if (d > maxD) maxD = d; }
    const x = p % w, y = h - 1 - ((p / w) | 0);
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return n ? { n, maxD, bbox: [x0, y0, x1, y1] } : { n: 0, maxD: 0, bbox: null };
}`;

/** Page task, step 1: start watching for the game loop's rAF callback (the one sceneManager.render runs inside). */
export const INSTALL_TWIN_JS = `(() => {
  const ac = window.__ac, dbg = window.acDebug;
  if (!ac || !ac.sceneManager || !ac.sceneManager.renderer) return { ok: false, why: 'window.__ac.sceneManager is missing (debug=1 build?)' };
  for (const f of ['setLodFast', 'setParticleCull', 'setParticleViewFreeze']) if (!dbg || typeof dbg[f] !== 'function') return { ok: false, why: 'acDebug.' + f + ' is missing (this build predates the switch)' };
  if (window.__twin) return { ok: true, again: true };
  const sm = ac.sceneManager;
  const T = { realRaf: window.requestAnimationFrame, loop: null, seen: 0, bufs: {}, w: 0, h: 0 };
  let inCb = null;
  const hadOwn = Object.prototype.hasOwnProperty.call(sm, 'render'), prevRender = sm.render;
  window.requestAnimationFrame = function (cb) {
    return T.realRaf.call(window, function (t) { const p = inCb; inCb = cb; try { return cb(t); } finally { inCb = p; } });
  };
  sm.render = function () { if (inCb && !T.loop) T.loop = inCb; T.seen++; return prevRender.apply(this, arguments); };
  T.unhook = () => { window.requestAnimationFrame = T.realRaf; if (hadOwn) sm.render = prevRender; else delete sm.render; T.unhook = null; };
  window.__twin = T;
  return { ok: true };
})()`;

/** Page task, step 2 (after some real frames): stop watching; reports whether the loop callback was found. */
export const FINISH_INSTALL_JS = `(() => {
  const T = window.__twin; if (!T) return { found: false, seen: 0 };
  if (T.unhook) T.unhook();
  return { found: typeof T.loop === 'function', seen: T.seen };
})()`;

export interface ArmRecord {
  /** sceneManager.render calls in the capture frame (1 expected: the world draw). */
  renders: number;
  /** The switches as the page reported them after the capture frame. */
  lodOn: boolean;
  /** The particle switches as the page reported them (acDebug.setParticleCull / setParticleViewFreeze). */
  pcullOn: boolean; pfreezeOn: boolean;
  /** Particle records on the card in the capture frame (acDebug.setGpuParticles; false on a page without them) and the emitters drawn from them. */
  gpuOn: boolean; gpuEmitters: number;
  /**
   * Work the switches did in the capture frame: lod parts skipped / evaluated by the fast path.
   */
  lodSkipped: number; lodEvaluated: number;
  /** Particle work in the capture frame: emitter meshes given a draw-time sphere, emitter updates frozen for the view, and the emitters alive. */
  pcullBounded: number; pfreezeFrozen: number; pfreezeEmitters: number;
}

export interface SampleResult {
  ok: boolean; why?: string;
  w: number; h: number;
  arms: Partial<Record<Arm, ArmRecord>>;
  cmp: Partial<Record<ComparisonName, PixelDiff>>;
  /** The creature the INJ arm hid (null: none on screen, the control is not available for this sample). */
  injected: { guid: number; name: string; ndc: [number, number]; depth: number; count?: number } | null;
  /**
   * What moved while nothing should have (the stillness diagnosis): `consecutive` compares the ALL arm's last warm frame with its
   * capture frame (same switches, one dt-0 frame apart), `repeat` the ALL capture with the ALL2 capture.
   */
  drift?: { consecutive: Drift; repeat: Drift };
  /** The largest camera position/quaternion correction the camera pin made (0: the camera was already still). */
  camPinDelta?: number;
}

/** State that differs between two frames: pixels, the camera, server-object roots and parts, lights, fog, every node's world position. */
export interface Drift { pixels: number; cameraMaxDelta: number; projMaxDelta: number; rootsMoved: number; partsMoved: number; top: string[]; lightsChanged: number; fogChanged: boolean; nodes: [number, number]; nodeSumDelta: number }

export interface SampleOptions {
  /** Frames run in each arm before its capture frame. */
  warm: number;
  /** Selftest hook: a page expression `(arm) => void` called after the arm's switches are set (the fake page's bug injection). */
  armHook?: string;
}

/** Page task: one sample (every arm, every comparison). Buffers stay in window.__twin.bufs for the PNG task. */
export function sampleTwinTask(o: SampleOptions): string {
  const warm = Math.max(0, Math.floor(o.warm));
  return `(() => {
  ${COMPARE_JS}
  const T = window.__twin, ac = window.__ac, dbg = window.acDebug;
  if (!T || typeof T.loop !== 'function') return { ok: false, why: 'the game loop callback was not found (installTwinTask first)', w: 0, h: 0, arms: {}, cmp: {}, injected: null };
  ${SERVER_OBJECT_RECORDS_JS}
  const sm = ac.sceneManager, gl = sm.renderer.getContext();
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  T.w = w; T.h = h; T.bufs = {};
  const armHook = ${o.armHook ?? 'null'};
  const perf = window.performance, ownNow = Object.prototype.hasOwnProperty.call(perf, 'now') ? perf.now : null;
  const realDateNow = Date.now, realRandom = Math.random, realRaf = window.requestAnimationFrame;
  const t0 = perf.now(), d0 = Date.now();
  let seed = 0;
  const reseed = () => { seed = 0x9e3779b9; };
  const seeded = () => { seed = (seed + 0x6d2b79f5) | 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const hadOwnRender = Object.prototype.hasOwnProperty.call(sm, 'render'), prevRender = sm.render;
  let renders = 0, grab = null;
  const out = { ok: true, w, h, arms: {}, cmp: {}, injected: null, camPinDelta: 0 };
  let hidden = [];
  // The overrides the page had (null: none): put back as they were, not cleared. Reading them is not free: a no-argument call zeroes
  // the page's per-report counters (lodfast's skipped / evaluated), as every arm's reading does.
  // It sits before anything is installed (clocks, random, rAF, the render wrapper), so a throw here leaves nothing to undo.
  const prevOv = [dbg.setLodFast().override, dbg.setParticleCull().override, dbg.setParticleViewFreeze().override];
  const gpu = typeof dbg.setGpuParticles === 'function' ? dbg.setGpuParticles : null; // a build from before the switch: the GPU arm is another OFF
  const prevGpu = gpu ? gpu().override : null;
  Object.defineProperty(perf, 'now', { value: () => t0, configurable: true, writable: true });
  Date.now = () => d0; Math.random = seeded;
  try {
    // The camera pin: every world draw in the task uses the camera transform of the task's first draw. The viewer frame's easing
    // keeps the camera moving by about 1e-11..1e-9 per frame even at dt 0 (the second live run, 2026-12-08: camera matrix deltas of
    // that size between consecutive dt-0 frames, with 1-LSB sky flicker and no other state change). camPinDelta reports the
    // largest such correction the pin made.
    const rec0 = sm.cameraRecord;
    let pin = null;
    sm.render = function () {
      const c = sm.cameraRecord;
      if (c === rec0 && c.pos && c.quat) {
        if (!pin) pin = { p: Array.from(c.pos), q: Array.from(c.quat) };
        else {
          const p = Array.from(c.pos), q = Array.from(c.quat);
          for (let i = 0; i < 3; i++) out.camPinDelta = Math.max(out.camPinDelta, Math.abs(p[i] - pin.p[i]));
          for (let i = 0; i < 4; i++) out.camPinDelta = Math.max(out.camPinDelta, Math.abs(q[i] - pin.q[i]));
          sm.publishCameraPose(pin.p[0], pin.p[1], pin.p[2], { x: pin.q[0], y: pin.q[1], z: pin.q[2], w: pin.q[3] });
        }
      }
      // The positive control closes the draw gate of its creatures for the draw only: a server object is its record (C1b-3f-5), acgl2's object feed files it only while \`record.drawn\`
      // holds, and the frame step itself re-derives every record's \`drawn\` (ServerObjectManager.applyVisibility, the cell cull), so a gate closed before the frame is open again when the
      // feed runs (the second live run, 2026-12-08, on the three-era \`visible\`: hiding before the warm frames changed 0 px). The feed runs inside this render, so the gate is closed
      // around the render call and each record's own value is restored after it.
      const saved = hidden.map((rc) => rc.drawn);
      for (const rc of hidden) rc.drawn = false;
      let r;
      try { r = prevRender.apply(this, arguments); } finally { for (let i = 0; i < hidden.length; i++) hidden[i].drawn = saved[i]; }
      renders++;
      if (grab) gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, grab);
      return r;
    };
    const frame = (buf) => {
      renders = 0; grab = buf; reseed();
      window.requestAnimationFrame = () => 0; // the loop re-registers itself first thing: the real pending registration stays the only one
      try { T.loop(0); } finally { window.requestAnimationFrame = realRaf; grab = null; }
      return renders;
    };
    const pickCreature = () => {
      const som = ac.serverObjectManager; if (!som || !som.getAllObjects) return null;
      const camRec = sm.cameraRecord;
      const V = camRec.view, P = camRec.projection;
      const cands = [];
      for (const so of remoteObjects(som)) {
        const rc = so.record;
        if (!rc.drawn) continue;
        if (!((so.itemType | 0) & 0x10)) continue; // ItemType.Creature
        const x = rc.pos[0], y = rc.pos[1] + 1, z = rc.pos[2];
        const vx = V[0] * x + V[4] * y + V[8] * z + V[12], vy = V[1] * x + V[5] * y + V[9] * z + V[13], vz = V[2] * x + V[6] * y + V[10] * z + V[14];
        const cx = P[0] * vx + P[4] * vy + P[8] * vz + P[12], cy = P[1] * vx + P[5] * vy + P[9] * vz + P[13], cw = P[3] * vx + P[7] * vy + P[11] * vz + P[15];
        if (!(cw > 0.5)) continue;
        const nx = cx / cw, ny = cy / cw;
        if (Math.abs(nx) > 0.8 || Math.abs(ny) > 0.8) continue;
        const sc = rc.objScale;
        cands.push({ so, guid: so.guid >>> 0, name: String(so.name || ''), ndc: [+nx.toFixed(3), +ny.toFixed(3)], depth: +cw.toFixed(2), size: sc / cw });
      }
      // The nearest on screen, up to INJ_COUNT of them: one may stand behind a tree or another creature. (Largest-first by root
      // scale over depth was tried: it picked distant Carenzi Tramplers that changed 0 px, live 2026-12-08.)
      cands.sort((p, q) => p.depth - q.depth);
      return cands.slice(0, ${INJ_COUNT});
    };
    // A diagnosis only: a page it cannot read (a missing scene or matrix) gives no drift record, never a failed sample.
    const fingerprint = () => { try { return fingerprintOf(); } catch (e) { return null; } };
    const fingerprintOf = () => {
      const camRec = sm.cameraRecord;
      const o = { cam: Array.from(camRec.world), proj: Array.from(camRec.projection), roots: new Map(), lights: [], fog: '', nodes: 0, sum: 0 };
      const som = ac.serverObjectManager;
      // A server object is its record (C1b-3f-5): the root is record.pos; the part sum folds in the root's quaternion and scale and the part frames the host wrote (animation step
      // frames, written only for an object that something rides: partFrameSet), so an animated part that moved between two frames shows in partsMoved only where the host holds frames.
      if (som && som.getAllObjects) for (const [g, so] of som.getAllObjects()) {
        const rc = recOf(so); if (!rc) continue;
        let ps = rc.objScale * 3 + rc.quat[0] * 1.1 + rc.quat[1] * 1.3 + rc.quat[2] * 1.7 + rc.quat[3] * 1.9;
        for (let i = 0; i < rc.partCount; i++) if (rc.partFrameSet[i] === 1 && rc.partLive[i] === 1) ps += rc.partPos[i * 3] * 1.3 + rc.partPos[i * 3 + 1] * 1.7 + rc.partPos[i * 3 + 2] * 1.9 + rc.partQuat[i * 4] + rc.partQuat[i * 4 + 1] * 2 + rc.partQuat[i * 4 + 2] * 3 + rc.partQuat[i * 4 + 3] * 4;
        o.roots.set(g, [rc.pos[0], rc.pos[1], rc.pos[2], ps, String(so.name || '')]);
      }
      const f = window.__ac.skyFog; if (f && f.on) o.fog = [Array.from(f.color).join('/'), f.near, f.far].join(',');
      return o;
    };
    const drift = (a, b, pa, pb) => {
      let cm = 0, pm = 0; for (let i = 0; i < 16; i++) { cm = Math.max(cm, Math.abs(a.cam[i] - b.cam[i])); pm = Math.max(pm, Math.abs(a.proj[i] - b.proj[i])); }
      let rootsMoved = 0, partsMoved = 0; const top = [];
      for (const [g, ra] of a.roots) { const rb = b.roots.get(g); if (!rb) continue;
        const d = Math.hypot(ra[0] - rb[0], ra[1] - rb[1], ra[2] - rb[2]), dp = Math.abs(ra[3] - rb[3]);
        if (d > 1e-7) rootsMoved++; else if (dp > 1e-6) partsMoved++;
        if ((d > 1e-7 || dp > 1e-6) && top.length < 8) top.push(ra[4] + '#' + (g >>> 0).toString(16) + ' root ' + d.toExponential(2) + ' parts ' + dp.toExponential(2)); }
      let lc = 0; for (let i = 0; i < Math.max(a.lights.length, b.lights.length); i++) if (a.lights[i] !== b.lights[i]) lc++;
      return { pixels: pa && pb ? twinCompare(pa, pb, w, h).n : -1, cameraMaxDelta: cm, projMaxDelta: pm, rootsMoved, partsMoved, top, lightsChanged: lc, fogChanged: a.fog !== b.fog, nodes: [a.nodes, b.nodes], nodeSumDelta: b.sum - a.sum };
    };
    let fpWarm = null, fpAll = null, bufWarm = null;
    const ARMS = [
      ['ALL', true, true, true], ['OFF', false, false, false],
      ['LOD', true, false, false], ['PCULL', false, true, false], ['PFREEZE', false, false, true],
      ['GPU', false, false, false], ['INJ', false, false, false], ['ALL2', true, true, true],
    ];
    for (const [name, lf, pc, pf] of ARMS) {
      dbg.setLodFast(lf); dbg.setParticleCull(pc); dbg.setParticleViewFreeze(pf);
      if (gpu) gpu(name === 'GPU');
      if (armHook) armHook(name);
      if (name === 'INJ') {
        const cs = pickCreature();
        if (cs && cs.length) {
          for (const c of cs) hidden.push(c.so.record);
          out.injected = { guid: cs[0].guid, name: cs.map((c) => c.name).join(' + '), ndc: cs[0].ndc, depth: cs[0].depth, count: cs.length };
        }
      }
      try {
        for (let i = 0; i < ${warm}; i++) {
          const last = name === 'ALL' && i === ${warm} - 1;
          if (last) bufWarm = new Uint8Array(w * h * 4);
          frame(last ? bufWarm : null);
          if (last) fpWarm = fingerprint();
        }
        dbg.setLodFast(); dbg.setParticleCull(); dbg.setParticleViewFreeze(); // the counters restart: what follows is the capture frame's own work
        const buf = new Uint8Array(w * h * 4);
        const n = frame(buf);
        const lf2 = dbg.setLodFast(), pcl = dbg.setParticleCull(), pfz = dbg.setParticleViewFreeze();
        T.bufs[name] = buf;
        if (name === 'ALL') { fpAll = fingerprint(); if (fpWarm && fpAll) out.drift = { consecutive: drift(fpWarm, fpAll, bufWarm, buf) }; }
        const fp2 = name === 'ALL2' && fpAll ? fingerprint() : null;
        if (fp2) { const d = drift(fpAll, fp2, T.bufs.ALL, buf); if (out.drift) out.drift.repeat = d; else out.drift = { repeat: d }; }
        out.arms[name] = { renders: n, lodOn: !!lf2.on,
          lodSkipped: lf2.skipped | 0, lodEvaluated: lf2.evaluated | 0,
          gpuOn: gpu ? !!gpu().on : false, gpuEmitters: gpu ? ((gpu().frame || {}).gpuEmitters | 0) : 0,
          pcullOn: !!pcl.on, pfreezeOn: !!pfz.on, pcullBounded: pcl.bounded | 0, pfreezeFrozen: pfz.frozenView | 0, pfreezeEmitters: pfz.emitters | 0 };
      } finally { hidden = []; }
    }
    const PAIRS = ${JSON.stringify(COMPARISONS)};
    for (const [k, a, b] of PAIRS) if (T.bufs[a] && T.bufs[b]) out.cmp[k] = twinCompare(T.bufs[a], T.bufs[b], w, h);
    return out;
  } catch (e) {
    out.ok = false; out.why = String(e && e.stack || e); return out;
  } finally {
    hidden = [];
    // Each setter on its own: one that throws leaves the others restored.
    try { dbg.setLodFast(prevOv[0] ?? null); } catch (e) { /* reported by the next sample's install check */ }
    try { dbg.setParticleCull(prevOv[1] ?? null); } catch (e) { /* as above */ }
    try { dbg.setParticleViewFreeze(prevOv[2] ?? null); } catch (e) { /* as above */ }
    try { if (gpu) gpu(prevGpu ?? null); } catch (e) { /* as above */ }
    if (hadOwnRender) sm.render = prevRender; else delete sm.render;
    window.requestAnimationFrame = realRaf;
    if (ownNow) Object.defineProperty(perf, 'now', { value: ownNow, configurable: true, writable: true }); else delete perf.now;
    Date.now = realDateNow; Math.random = realRandom;
  }
})()`;
}

/** Page task: one kept arm buffer as a PNG data URL (flipped to screen orientation, alpha forced opaque). */
export function armPngTask(arm: Arm): string {
  return `(() => {
  const T = window.__twin; const px = T && T.bufs[${JSON.stringify(arm)}]; if (!px) return null;
  const w = T.w, h = T.h; const c = document.createElement('canvas'); c.width = w; c.height = h;
  const ctx = c.getContext('2d'); const img = ctx.createImageData(w, h);
  for (let y = 0; y < h; y++) img.data.set(px.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
  for (let i = 3; i < img.data.length; i += 4) img.data[i] = 255;
  ctx.putImageData(img, 0, 0);
  return c.toDataURL('image/png');
})()`;
}

/** Page task: a diff image of two kept arms: the second arm dimmed to a third, every differing pixel pure red. */
export function diffPngTask(a: Arm, b: Arm): string {
  return `(() => {
  const T = window.__twin; const A = T && T.bufs[${JSON.stringify(a)}], B = T && T.bufs[${JSON.stringify(b)}]; if (!A || !B) return null;
  const w = T.w, h = T.h; const c = document.createElement('canvas'); c.width = w; c.height = h;
  const ctx = c.getContext('2d'); const img = ctx.createImageData(w, h); const d = img.data;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = ((h - 1 - y) * w + x) * 4, o = (y * w + x) * 4;
    const same = A[i] === B[i] && A[i + 1] === B[i + 1] && A[i + 2] === B[i + 2] && A[i + 3] === B[i + 3];
    if (same) { d[o] = B[i] / 3; d[o + 1] = B[i + 1] / 3; d[o + 2] = B[i + 2] / 3; } else { d[o] = 255; d[o + 1] = 0; d[o + 2] = 0; }
    d[o + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return c.toDataURL('image/png');
})()`;
}

/** Page task: drop the kept buffers and the loop handle (the run is over). */
export const UNINSTALL_TWIN_JS = `(() => { const T = window.__twin; if (T && T.unhook) T.unhook(); delete window.__twin; return true; })()`;

export type FrameVerdict = 'identical' | 'differs' | 'untrusted';

export interface FrameJudgement { verdict: FrameVerdict; reasons: string[] }

export interface JudgeOptions {
  // No options now (`requireAcgl2` went with the ACGL2 arm); kept as the parameter shape judgeSample and formatSampleRow share.
  readonly _none?: never;
}

/**
 * One sample's verdict. Untrusted (the sample proves nothing either way) when: the task failed; a capture frame did not render the
 * world exactly once; the repeat control (ALL vs ALL2) differs (the frame was not still); a switch did not take the state its arm
 * asked for, or the positive control was available (a creature was on screen) but hiding
 * it changed no pixel (the capture does not see creatures). Otherwise it differs when any switch comparison has a differing pixel.
 */
export function judgeSample(s: SampleResult, o: JudgeOptions = {}): FrameJudgement {
  const reasons: string[] = [];
  if (!s.ok) return { verdict: 'untrusted', reasons: [`the sample task failed: ${s.why ?? '?'}`] };
  const want: Record<Arm, [boolean, boolean, boolean]> = {
    ALL: [true, true, true], OFF: [false, false, false],
    LOD: [true, false, false], PCULL: [false, true, false], PFREEZE: [false, false, true],
    GPU: [false, false, false], INJ: [false, false, false], ALL2: [true, true, true],
  };
  for (const arm of ARMS) {
    const r = s.arms[arm];
    if (!r) { reasons.push(`arm ${arm} has no record`); continue; }
    if (r.renders !== 1) reasons.push(`arm ${arm}: the capture frame rendered the world ${r.renders} times (1 expected)`);
    const [lf, pc, pf] = want[arm];
    if (r.lodOn !== lf || r.pcullOn !== pc || r.pfreezeOn !== pf) reasons.push(`arm ${arm}: the switches read lod ${r.lodOn} pcull ${r.pcullOn} pfreeze ${r.pfreezeOn}, the arm asked for ${lf} ${pc} ${pf}`);
    if (r.gpuOn && arm !== 'GPU') reasons.push(`arm ${arm}: particle records are on; only the GPU arm has them`);
  }
  // A PCULL arm in which no emitter mesh got a draw-time sphere (no emitter drawing, or the page opened with ?particlecull=0) cannot differ.
  if (s.arms.PCULL && s.arms.PCULL.pcullBounded === 0) reasons.push('the PCULL arm bounded no emitter mesh (no emitter drawing in the capture frame, or ?particlecull=0): it cannot differ');
  for (const [k] of COMPARISONS) if (!s.cmp[k]) reasons.push(`comparison ${k} is missing`);
  if (s.cmp.repeat && s.cmp.repeat.n > 0) reasons.push(`the repeat control differs (${s.cmp.repeat.n} px, ALL vs ALL2): the frame was not still`);
  if (s.injected && s.cmp.injVsOff && s.cmp.injVsOff.n < INJ_MIN_PIXELS) reasons.push(`the positive control was not observed: hiding ${s.injected.name || s.injected.guid} changed ${s.cmp.injVsOff.n} px (< ${INJ_MIN_PIXELS})`);
  if (reasons.length) return { verdict: 'untrusted', reasons };
  const diffs = SWITCH_COMPARISONS.filter((k) => (s.cmp[k]?.n ?? 0) > 0);
  if (diffs.length) return { verdict: 'differs', reasons: diffs.map((k) => `${k}: ${s.cmp[k]!.n} px, max delta ${s.cmp[k]!.maxD}, box ${JSON.stringify(s.cmp[k]!.bbox)}`) };
  return { verdict: 'identical', reasons: [] };
}

export const EXIT_DIFFERS = 4;
export const EXIT_UNTRUSTED = 3;

export interface RunJudgement { exitCode: number; identical: number; differs: number; untrusted: number; controlsObserved: number; freezeObserved: number; summary: string }

/**
 * The run's exit code: EXIT_DIFFERS when any trusted sample differs; else EXIT_UNTRUSTED when there are no samples, any sample was
 * untrusted, or the positive control was never observed (no sample had a creature on screen: nothing showed the capture sees them);
 * else 0.
 */
export function judgeRun(samples: SampleResult[], o: JudgeOptions = {}): RunJudgement {
  const js = samples.map((x) => judgeSample(x, o));
  const identical = js.filter((j) => j.verdict === 'identical').length;
  const differs = js.filter((j) => j.verdict === 'differs').length;
  const untrusted = js.filter((j) => j.verdict === 'untrusted').length;
  const controlsObserved = samples.filter((s) => s.ok && s.injected && (s.cmp.injVsOff?.n ?? 0) >= INJ_MIN_PIXELS).length;
  // The in-view freeze can only differ in a sample where some emitter's cell is out of view: a run in which no sample had one proves nothing about it.
  const freezeObserved = samples.filter((s) => s.ok && (s.arms.PFREEZE?.pfreezeFrozen ?? 0) > 0).length;
  let exitCode = 0;
  if (differs > 0) exitCode = EXIT_DIFFERS;
  else if (samples.length === 0 || untrusted > 0 || controlsObserved === 0 || freezeObserved === 0) exitCode = EXIT_UNTRUSTED;
  // Information only (the exit code stays byte-exact): samples whose every nonzero switch or repeat comparison is a 1-LSB change, the
  // signature of the sky flicker the first live run found in the repeat control as often as in the switch comparisons.
  const lsbOnly = samples.filter((s) => s.ok && [...SWITCH_COMPARISONS, 'repeat' as const].some((k) => (s.cmp[k]?.n ?? 0) > 0)
    && [...SWITCH_COMPARISONS, 'repeat' as const].every((k) => (s.cmp[k]?.maxD ?? 0) <= 1)).length;
  const summary = `${samples.length} samples: ${identical} identical, ${differs} differ, ${untrusted} untrusted; positive control observed in ${controlsObserved}; the particle freeze had an emitter out of view in ${freezeObserved}; ${lsbOnly} with only 1-LSB differences (switch or repeat)`;
  return { exitCode, identical, differs, untrusted, controlsObserved, freezeObserved, summary };
}

/** One table row for the terminal. */
export function formatSampleRow(i: number, yawDeg: number, s: SampleResult, o: JudgeOptions = {}): string {
  const j = judgeSample(s, o);
  const c = (k: ComparisonName): string => { const d = s.cmp[k]; return d ? (d.n ? `${d.n}px/d${d.maxD}/${d.bbox!.join(',')}` : '0') : '-'; };
  const a = s.arms.ALL;
  const work = (a ? `lod ${a.lodSkipped}/${a.lodEvaluated} pcull ${a.pcullBounded} pfrz ${a.pfreezeFrozen}/${a.pfreezeEmitters}` : '') + (s.camPinDelta ? ` pin ${s.camPinDelta.toExponential(1)}` : '');
  return `${String(i).padStart(3)} yaw ${yawDeg.toFixed(1).padStart(6)}  all ${c('allVsOff')}  lod ${c('lodVsOff')}  pcull ${c('pcullVsOff')}  pfrz ${c('pfreezeVsOff')}  gpu ${c('gpuVsOff')}${s.arms.GPU?.gpuOn ? ` (${s.arms.GPU.gpuEmitters} em)` : ' (off)'}  | inj ${s.injected ? c('injVsOff') : 'n/a'}  rep ${c('repeat')}  | ${work}  ${j.verdict.toUpperCase()}${j.reasons.length && j.verdict === 'untrusted' ? ' (' + j.reasons.join('; ') + ')' : ''}`;
}
