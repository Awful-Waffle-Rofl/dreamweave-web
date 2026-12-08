/**
 * Perf-lab frame recorder: a page task (installed through CDP / page.evaluate, like tools/lib/inline-ab.ts) that records, per
 * frame, every FRAME_PHASES ms, the split of `render` into `render.matrix` and `render.submit`, the rAF interval and the
 * begin-to-begin frame interval, plus the draw / triangle counts and deg_mul as CONTEXT.
 *
 * Owner rule: counts are never evidence of cost. A frame therefore has two disjoint maps:
 *   - `cost`:    ms only (phase names, render.matrix, render.submit, rafIntervalMs, frameIntervalMs);
 *   - `context`: counts and state (drawCalls, triangles, degMul).
 * Nothing in `context` may be read as a cost; perf-stats / the ledger take cost keys only (costOf below).
 *
 * How a frame is cut: FramePhaseTimer.begin is wrapped. When the next frame begins, the previous frame's phase array is complete,
 * so it is snapshotted there (no dependence on where a rAF callback runs relative to frameStep).
 * `render.matrix` = time inside scene.updateMatrixWorld while renderer.render runs (three calls it from render); `render.submit` =
 * renderer.render time minus that. Both wrap the instance: install records whether the method was an own property and uninstall
 * puts exactly that back (restores the saved function, or deletes the own property when there was none).
 * Install throws (before wrapping anything; a failure part-way unwinds what it wrapped) when FramePhaseTimer is disabled: DreamWeave
 * builds it off without ?diag=1, and every phase would then record 0 ms.
 * `render.submit` is ALL renderer.render time in the frame (the main pass plus any mirror / post / composite renders), less the
 * matrix time inside them; `drawCalls` / `triangles` are renderer.info as read after the LAST render call of the frame, never a cost: with the gfx pipeline's or the indoor
 * view's autoReset off that counter is cumulative since the world render reset it, so it is the frame's world + post count; the shadow pass's own draws (the `dwShadow.carrier` render, 71 to 320 a
 * frame on the outdoor frames measured, autoReset on) come BEFORE the world render, which resets the counter, so they are not in it; in a frame whose calls all reset it, only the last call's.
 * `drawCallsTotal` is the frame's draw calls summed over its outermost render calls (the main pass, the mirror, the post and composite passes), so a frame that draws the scene
 * twice counts twice; a count, so context. Each call adds what IT drew: `info.render.calls` read after the call while three's autoReset was on (it resets at the start of a call),
 * and the rise of the counter over the call while autoReset was off (then the counter is cumulative: summing the reads counted the early draws again for every later call, 5x to 20x
 * on a pipeline frame). Measured live with tools/perf-drawcall-probe.ts (real WebGL draws counted at the context): an outdoor pipeline frame is 2 scene renders (shadow carrier, world) plus
 * 19 post render calls (an empty depth resolve and 18 one-draw passes, the last to the canvas), the old sum read 10074 against a true 592 (589 plain draws + 3 multi-draw calls), the new sum 592; an indoor frame 1462 against 246, the new sum 246. A render call nested inside another one keeps only what the outer call's counter still holds after
 * the inner one reset it (autoReset on).
 *
 * `gpuMs` (cost, ms) is the frame's GPU time by the gfx-ab method (tools/gfx-ab.ts INSTALL_RECORDER_JS): one EXT_disjoint_timer_query_webgl2 TIME_ELAPSED query
 * around the whole `sceneManager.render()` (the scene pass plus every pipeline pass), read back a few frames later and attached to its frame. It is ABSENT
 * from a frame whose time is unavailable, never 0: no extension, no `sceneManager.render`, a disjoint result (the GPU was reset or throttled mid-query), or a
 * result that has not landed by the time the recording is read. `context.gpuTimer` says whether the extension exists at all. A reader must treat a missing key
 * as "not measured" (meanCost answers null for it, not 0).
 *
 * Auto-play Phase 0 (EXTRA_COST_KEYS below): a frame also carries `routine.<part>` (the routine tick's split, from framePhases.routineMs) and `ap:<span>` (the span sums
 * from `__ac.apSpans`, which exists only on a `?diag=1` page), each only when the page has its source. The ap sums are read AND reset at every frame cut.
 *
 * Usage: await page.evaluate(installFrameRecorderTask()); ... await page.evaluate(readFrameRecorderTask()) ...; await page.evaluate(uninstallFrameRecorderTask()).
 */
import { FRAME_PHASES, ROUTINE_PHASES } from '../../packages/renderer/src/telemetry/MainThreadCost.ts';
import { AP_SPAN_NAMES } from '../../packages/renderer/src/dreamweave/autoplay/apSpans.ts';

export const RENDER_SPLIT_KEYS = ['render.matrix', 'render.submit'] as const;
export const INTERVAL_KEYS = ['rafIntervalMs', 'frameIntervalMs'] as const;
/** The GPU time key: present only on a frame whose timer result landed (see the header); never 0 for "unavailable". */
export const GPU_KEY = 'gpuMs';
/** Every key a frame's `cost` may hold, all in ms (`gpuMs` only when measured). */
export const COST_KEYS: readonly string[] = [...FRAME_PHASES, ...RENDER_SPLIT_KEYS, ...INTERVAL_KEYS, GPU_KEY];
/**
 * Auto-play Phase 0 cost keys (ms), additional to COST_KEYS and present on a frame only when the page offers them: `routine.<part>` is the routine
 * engine's tick split by ROUTINE_PHASES (`__ac.framePhases.routineMs`; the parts sum to the frame's `routine` phase, so they are NOT added to the
 * phases), and `ap:<span>` is the sum of that span's calls since the previous frame began (`__ac.apSpans`, `?diag=1` pages only; spans nest, so they
 * are not added to each other either). COST_KEYS is unchanged: no existing consumer sees a new key unless the page sends one.
 */
export const ROUTINE_COST_KEYS: readonly string[] = ROUTINE_PHASES.map((p) => `routine.${p}`);
export const AP_COST_KEYS: readonly string[] = [...AP_SPAN_NAMES];
export const EXTRA_COST_KEYS: readonly string[] = [...ROUTINE_COST_KEYS, ...AP_COST_KEYS];
/** Every key a frame's `context` may hold: counts and state, never cost. */
export const CONTEXT_KEYS = ['drawCalls', 'drawCallsTotal', 'triangles', 'degMul'] as const;

export interface RecordedFrame {
  /** ms only. */
  cost: Record<string, number>;
  /** counts / state only: never evidence of cost. */
  context: Partial<Record<(typeof CONTEXT_KEYS)[number], number>>;
}

export interface FrameRecording {
  schema: 1;
  frames: RecordedFrame[];
  /** Once-per-recording counts (server objects, contentSize), read at read time. Context only. */
  context: Record<string, unknown>;
}

/** Page task: install the recorder (idempotent: a second install is a no-op). Returns true when it installed now. */
export function installFrameRecorderTask(): string {
  return `(() => {
    if (window.__perfRec) return false;
    const ac = window.__ac; const fp = ac && ac.framePhases; const sm = ac && ac.sceneManager;
    if (!fp) throw new Error('perf-frame-recorder: window.__ac.framePhases is missing (no diagnostics build?)');
    if (!fp.enabled) throw new Error('perf-frame-recorder: FramePhaseTimer is disabled, so every phase would record 0 ms; load the page with ?diag=1');
    if (!sm || !sm.scene || !sm.renderer) throw new Error('perf-frame-recorder: window.__ac.sceneManager has no scene / renderer yet');
    const scene = sm.scene; const renderer = sm.renderer;
    const PHASES = ${JSON.stringify([...FRAME_PHASES])};
    const ROUTINE_KEYS = ${JSON.stringify([...ROUTINE_COST_KEYS])};
    const AP_KEYS = ${JSON.stringify([...AP_COST_KEYS])};
    const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
    const rec = { frames: [], saved: [], depth: 0, matrix: 0, submit: 0, rafMs: 0, rafLast: -1, lastBegin: -1, calls: 0, callsTotal: 0, tris: 0, stop: false,
      gl: null, ext: null, pending: [], slot: { issued: 0, done: 0, ms: 0, bad: false } };
    try { rec.gl = renderer.getContext ? renderer.getContext() : null; rec.ext = rec.gl ? rec.gl.getExtension('EXT_disjoint_timer_query_webgl2') : null; } catch (e) { rec.gl = null; rec.ext = null; }
    // The GPU timer drain (gfx-ab's): a finished query adds its time to its frame's slot unless the GPU was disjoint (then the frame's time is unavailable).
    const drain = () => {
      const gl = rec.gl; const ext = rec.ext; if (!gl || !ext || rec.pending.length === 0) return;
      let disjoint = false; try { disjoint = !!gl.getParameter(ext.GPU_DISJOINT_EXT); } catch (e) { disjoint = true; }
      // Reading the disjoint flag CLEARS it, so a query that is still in flight now would otherwise land later with a result the disjoint event overlapped (undefined, often 0):
      // every pending query is marked bad here, landed or not, and is deleted when it lands.
      if (disjoint) for (const p of rec.pending) p.slot.bad = true;
      rec.pending = rec.pending.filter((p) => {
        if (!gl.getQueryParameter(p.q, gl.QUERY_RESULT_AVAILABLE)) return true;
        if (disjoint) p.slot.bad = true; else { p.slot.ms += gl.getQueryParameter(p.q, gl.QUERY_RESULT) / 1e6; p.slot.done++; }
        gl.deleteQuery(p.q); return false;
      });
    };
    rec.drain = drain;
    const unwind = () => { for (let i = rec.saved.length - 1; i >= 0; i--) { const s = rec.saved[i]; if (s.own) s.obj[s.key] = s.fn; else delete s.obj[s.key]; } rec.saved.length = 0; };
    try {
    const wrap = (obj, key, make) => { const e = { obj, key, own: own(obj, key), fn: obj[key] }; obj[key] = make(obj[key]); rec.saved.push(e); };
    wrap(scene, 'updateMatrixWorld', (orig) => function () {
      if (rec.depth === 0) return orig.apply(this, arguments);
      const t = performance.now(); const r = orig.apply(this, arguments); rec.matrix += performance.now() - t; return r;
    });
    wrap(renderer, 'render', (orig) => function () {
      // three resets renderer.info at the START of a render call only while info.autoReset is on (the default). The gfx pipeline's post passes and the indoor view's passes run with it OFF,
      // and then info.render.calls is CUMULATIVE since the last reset: this call's own draws are what it added, so the frame total sums increments, not reads (summing the reads counts
      // the early draws again for every later call: 20x on a frame of 20 render calls). Read the flag and the counter BEFORE the call, as the call itself reads the flag first.
      const inf0 = renderer.info; const autoReset = !inf0 || inf0.autoReset !== false; const calls0 = inf0 && inf0.render ? inf0.render.calls : 0;
      rec.depth++; const t = performance.now();
      try { return orig.apply(this, arguments); }
      finally {
        const d = performance.now() - t; rec.depth--; rec.submit += d;
        const info = renderer.info && renderer.info.render; if (info) { rec.calls = info.calls; rec.tris = info.triangles; if (rec.depth === 0) rec.callsTotal += autoReset ? info.calls : info.calls - calls0; }
      }
    });
    if (rec.ext && typeof sm.render === 'function') {
      // One TIME_ELAPSED query at a time: a nested sm.render() passes straight through. Whole sm.render(), as gfx-ab times it.
      let gdepth = 0;
      wrap(sm, 'render', (orig) => function () {
        if (rec.stop || gdepth > 0) return orig.apply(this, arguments);
        gdepth++; let q = null;
        try { q = rec.gl.createQuery(); rec.gl.beginQuery(rec.ext.TIME_ELAPSED_EXT, q); } catch (e) { try { if (q) rec.gl.deleteQuery(q); } catch (e2) {} q = null; }
        try { return orig.apply(this, arguments); }
        finally {
          if (q) { try { rec.gl.endQuery(rec.ext.TIME_ELAPSED_EXT); rec.slot.issued++; rec.pending.push({ q, slot: rec.slot }); } catch (e) { rec.slot.bad = true; try { rec.gl.deleteQuery(q); } catch (e2) {} } }
          gdepth--;
        }
      });
    }
    const cut = () => {
      const f = { cost: {}, context: {} };
      for (let i = 0; i < PHASES.length; i++) f.cost[PHASES[i]] = fp.frameMs[i];
      f.cost['render.matrix'] = rec.matrix; f.cost['render.submit'] = Math.max(0, rec.submit - rec.matrix);
      // Auto-play Phase 0: the routine parts (still this frame's: begin() resets them after this cut) and the ap:* sums since the last cut, when the page has them.
      const rm = fp.routineMs; if (rm) for (let i = 0; i < ROUTINE_KEYS.length; i++) f.cost[ROUTINE_KEYS[i]] = rm[i] || 0;
      const aps = ac.apSpans; if (aps && typeof aps.takeFrame === 'function') { const sums = aps.takeFrame(); for (let i = 0; i < AP_KEYS.length; i++) f.cost[AP_KEYS[i]] = sums[i] || 0; }
      f.cost.rafIntervalMs = rec.rafMs;
      const now = performance.now(); f.cost.frameIntervalMs = rec.lastBegin >= 0 ? now - rec.lastBegin : 0; rec.lastBegin = now;
      f.context.drawCalls = rec.calls; f.context.drawCallsTotal = rec.callsTotal; f.context.triangles = rec.tris;
      f.gpu = rec.slot; rec.slot = { issued: 0, done: 0, ms: 0, bad: false }; rec.callsTotal = 0;
      const dm = ac.degradeLod && ac.degradeLod.controller && ac.degradeLod.controller.degMul; if (typeof dm === 'number') f.context.degMul = dm;
      return f;
    };
    wrap(fp, 'begin', (orig) => function () {
      rec.drain();
      if (rec.started) rec.frames.push(cut()); else { rec.started = true; rec.lastBegin = performance.now(); if (ac.apSpans && typeof ac.apSpans.takeFrame === 'function') ac.apSpans.takeFrame(); }
      rec.matrix = 0; rec.submit = 0;
      return orig.apply(this, arguments);
    });
    requestAnimationFrame(function tick(t) {
      if (rec.stop) return;
      if (rec.rafLast >= 0) rec.rafMs = t - rec.rafLast; rec.rafLast = t; requestAnimationFrame(tick);
    });
    window.__perfRec = rec;
    return true;
    } catch (e) { rec.stop = true; unwind(); throw e; }
  })()`;
}

/** Page task: the recording so far ({ schema, frames, context }); the first frame (no previous begin) is not in it. */
export function readFrameRecorderTask(): string {
  return `(() => {
    const rec = window.__perfRec; if (!rec) return null; const ac = window.__ac; const ctx = {};
    rec.drain();
    ctx.gpuTimer = !!rec.ext;
    try { const m = ac.serverObjectManager && ac.serverObjectManager.getAllObjects(); if (m) ctx.serverObjects = m.size; } catch (e) {}
    try { const c = ac.contentSize; if (c) ctx.contentSize = { ...c }; } catch (e) {}
    // gpuMs only on a frame whose every query landed undisturbed; the internal slot never leaves the page.
    const frames = rec.frames.slice().map((f) => {
      const g = f.gpu; const cost = { ...f.cost };
      if (g && g.issued > 0 && g.done === g.issued && !g.bad) cost.gpuMs = g.ms;
      return { cost, context: { ...f.context } };
    });
    return { schema: 1, frames, context: ctx };
  })()`;
}

/** Page task: drop the frames recorded so far, keep recording (a settle period before the timed window). */
export function resetFrameRecorderTask(): string {
  return `(() => { const rec = window.__perfRec; if (!rec) return false; rec.frames.length = 0; return true; })()`;
}

/** Page task: put every wrapped method back exactly as it was (the saved function, or no own property when there was none) and stop. */
export function uninstallFrameRecorderTask(): string {
  return `(() => {
    const rec = window.__perfRec; if (!rec) return false;
    for (let i = rec.saved.length - 1; i >= 0; i--) { const s = rec.saved[i]; if (s.own) s.obj[s.key] = s.fn; else delete s.obj[s.key]; }
    // Queries still in flight: release them (their frames are not read again).
    try { for (const p of rec.pending) rec.gl.deleteQuery(p.q); } catch (e) {}
    rec.pending = [];
    rec.stop = true; delete window.__perfRec; return true;
  })()`;
}

/** The ms-only part of a frame, for stats and ledgers: throws when a cost key is unknown or not a finite ms number. */
export function costOf(f: RecordedFrame): Record<string, number> {
  for (const [k, v] of Object.entries(f.cost)) {
    if (!COST_KEYS.includes(k) && !EXTRA_COST_KEYS.includes(k)) throw new Error(`cost key '${k}' is not a ms key (counts belong under context)`);
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`cost key '${k}' is not a finite ms number`);
  }
  return f.cost;
}

/** Mean ms per frame for one cost key. `gpuMs` is the one key a frame may lack: the mean is over the frames that HAVE it, and is null (never 0) when none does. */
export function meanCost(frames: RecordedFrame[], key: string): number | null {
  if (key === GPU_KEY) {
    const have = frames.filter((f) => typeof f.cost[GPU_KEY] === 'number');
    return have.length ? have.reduce((a, f) => a + (f.cost[GPU_KEY] as number), 0) / have.length : null;
  }
  return frames.length ? frames.reduce((a, f) => a + (f.cost[key] ?? 0), 0) / frames.length : 0;
}

/** The GPU time of a set of frames: the median over the frames that carry `gpuMs`, how many do, and how many there are. `ms` is null when none carries it (unavailable, never 0). */
export function gpuSummary(frames: readonly RecordedFrame[]): { ms: number | null; measured: number; frames: number } {
  const v = frames.map((f) => f.cost[GPU_KEY]).filter((x): x is number => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
  if (v.length === 0) return { ms: null, measured: 0, frames: frames.length };
  const mid = v.length >> 1;
  return { ms: v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2, measured: v.length, frames: frames.length };
}
