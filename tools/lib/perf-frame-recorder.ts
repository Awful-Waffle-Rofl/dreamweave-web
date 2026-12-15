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
 * `gpuSplit` (a frame field beside cost and context; ms; absent when unmeasured, never 0): where the GPU time of one frame went, from EXT_disjoint_timer_query TIMESTAMP queries (queryCounterEXT) stamped
 * on the GPU timeline alongside the whole-frame TIME_ELAPSED query, which is unchanged. Stamps: T0 at `sceneManager.render` entry; S0 at the first and S1 at the last real `shadowMap.render` call (one with
 * a non-empty light list while shadowMap.enabled; three's own empty or disabled calls inside renderer.render are ignored); F at the first `renderer.renderBufferDirect` outside the shadow window after S1
 * (or the first one at all when the frame has no shadow call); E at `sceneManager.render` exit. pre = S0 - T0, shadow = S1 - S0, gap = F - S1 (T0 when no shadow call), main = E - F, so pre + shadow +
 * gap + main = E - T0. Each stamp is taken when the GPU REACHES that command, so a span includes time the GPU waited for the CPU to submit the next command: `gap` is the idle stretch while the CPU
 * does the world render's scene walk (projectObject, sort) between the shadow pass and the first main draw; other hooks' `before` passes that draw between them (the water mirror) also land in it.
 * Only installed when the extension has queryCounterEXT and TIMESTAMP_EXT reports counter bits; `context.gpuSplitTimer` says whether it did and `context.gpuSplitWhy` names the first missing piece (no-extension, no-queryCounterEXT, no-TIMESTAMP_EXT, counter-bits-N, probe-threw, or ok). Costs 5 to 8 stamps and one wrapper on renderBufferDirect.
 *
 * Flush options (a discriminator for the GPU timer, off by default): `installFrameRecorderTask({ flushAtBegin: true })` calls gl.flush() right after the whole-frame query begins, and
 * `{ flushAfterShadow: true }` calls it after every real shadowMap.render call (so after the last one of the frame). Both are recorded in `context.flushAtBegin` / `flushAfterShadow`.
 * The TIME_ELAPSED query counts GPU time between its begin and end as the GPU executes them, so when the command buffer reaches the GPU early the query also counts the GPU idling
 * while the CPU feeds it; a flush at the begin pins the start to the frame's start in every arm, whatever the draw count.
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
/**
 * acgl2 (the three-free WebGL2 renderer, the only world renderer): its own CPU time is ASSUMED to be outside `renderer.render` (to confirm when the page side lands), in which case `render.submit` cannot see it. `render.acgl2` (ms) is
 * `__ac.acgl2.frameMs` (beginFrame + drawOpaque + drawAlpha of the last frame), present on a frame only when the page offers `__ac.acgl2` with a finite `frameMs`; a page without acgl2
 * omits the key (never 0). Like `gpuMs` it is OPTIONAL and not a phase: it is not part of `work`, and consumers take its series over the frames that carry it (seriesOfFrames, meanCost).
 * Its draw and GL-call counts ride in `context` as `acgl2Draws` / `acgl2GlCalls` (counts, never cost).
 */
export const ACGL2_KEY = 'render.acgl2';
/** Every key a frame's `context` may hold: counts and state, never cost. */
export const CONTEXT_KEYS = ['drawCalls', 'drawCallsTotal', 'triangles', 'degMul', 'acgl2Draws', 'acgl2GlCalls'] as const;

/** One frame's GPU timeline split (ms, from timestamp queries; see the header): pre + shadow + gap + main = the span from sceneManager.render entry to exit. */
export interface GpuSplit { pre: number; shadow: number; gap: number; main: number }
export const GPU_SPLIT_KEYS = ['pre', 'shadow', 'gap', 'main'] as const;

export interface RecordedFrame {
  /** ms only. */
  cost: Record<string, number>;
  /** The GPU timeline split of the frame; absent when the stamps are unavailable (no queryCounterEXT, a disjoint GPU, results not landed). Never 0 for "unavailable". */
  gpuSplit?: GpuSplit;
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
export interface FrameRecorderOptions {
  /** gl.flush() right after the whole-frame TIME_ELAPSED query begins (see the header). */
  flushAtBegin?: boolean;
  /** gl.flush() after every real shadowMap.render call. */
  flushAfterShadow?: boolean;
}

export function installFrameRecorderTask(opts: FrameRecorderOptions = {}): string {
  return `(() => {
    if (window.__perfRec) return false;
    const ac = window.__ac; const fp = ac && ac.framePhases; const sm = ac && ac.sceneManager;
    if (!fp) throw new Error('perf-frame-recorder: window.__ac.framePhases is missing (no diagnostics build?)');
    if (!fp.enabled) throw new Error('perf-frame-recorder: FramePhaseTimer is disabled, so every phase would record 0 ms; load the page with ?diag=1');
    if (!sm || !sm.renderer) throw new Error('perf-frame-recorder: window.__ac.sceneManager has no renderer yet');
    const scene = sm.scene || null; const renderer = sm.renderer; // C14z: the world has no scene graph, so render.matrix (scene.updateMatrixWorld time) stays 0 on a build without one
    const PHASES = ${JSON.stringify([...FRAME_PHASES])};
    const ROUTINE_KEYS = ${JSON.stringify([...ROUTINE_COST_KEYS])};
    const AP_KEYS = ${JSON.stringify([...AP_COST_KEYS])};
    const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
    const rec = { frames: [], saved: [], depth: 0, matrix: 0, submit: 0, rafMs: 0, rafLast: -1, lastBegin: -1, calls: 0, callsTotal: 0, tris: 0, stop: false,
      gl: null, ext: null, pending: [], slot: { issued: 0, done: 0, ms: 0, bad: false, ts: null, tsBad: false, split: null }, tsOk: false, tsWhy: '', tsPending: [], cur: null, sd: 0, flushBegin: ${opts.flushAtBegin === true}, flushShadow: ${opts.flushAfterShadow === true} };
    try { rec.gl = renderer.getContext ? renderer.getContext() : null; rec.ext = rec.gl ? rec.gl.getExtension('EXT_disjoint_timer_query_webgl2') : null; } catch (e) { rec.gl = null; rec.ext = null; }
    // Timestamp stamps need queryCounterEXT and a TIMESTAMP counter of at least one bit; without them the split is simply never recorded.
    // tsWhy says which of the four conditions failed (context.gpuSplitWhy), so a live run that finds no split can name the missing piece.
    try {
      if (!rec.ext) rec.tsWhy = 'no-extension';
      else if (typeof rec.ext.queryCounterEXT !== 'function') rec.tsWhy = 'no-queryCounterEXT';
      else if (rec.ext.TIMESTAMP_EXT === undefined) rec.tsWhy = 'no-TIMESTAMP_EXT';
      else { const bits = rec.gl.getQuery(rec.ext.TIMESTAMP_EXT, rec.ext.QUERY_COUNTER_BITS_EXT); rec.tsWhy = bits > 0 ? 'ok' : 'counter-bits-' + bits; }
      rec.tsOk = rec.tsWhy === 'ok';
    } catch (e) { rec.tsOk = false; rec.tsWhy = 'probe-threw'; }
    const TS_KEYS = ['T0', 'S0', 'S1', 'Fc', 'F', 'E'];
    const stamp = (cur, key) => {
      if (!cur || cur.bad) return; let q = null;
      try { q = rec.gl.createQuery(); rec.ext.queryCounterEXT(q, rec.ext.TIMESTAMP_EXT); } catch (e) { try { if (q) rec.gl.deleteQuery(q); } catch (e2) {} cur.bad = true; return; }
      if (cur[key]) { try { rec.gl.deleteQuery(cur[key]); } catch (e) {} }
      cur[key] = q;
    };
    const dropStamps = (cur) => { if (!cur) return; for (const k of TS_KEYS) if (cur[k]) { try { rec.gl.deleteQuery(cur[k]); } catch (e) {} cur[k] = null; } };
    // The GPU timer drain (gfx-ab's): a finished query adds its time to its frame's slot unless the GPU was disjoint (then the frame's time is unavailable).
    const drain = () => {
      const gl = rec.gl; const ext = rec.ext; if (!gl || !ext || (rec.pending.length === 0 && rec.tsPending.length === 0)) return;
      let disjoint = false; try { disjoint = !!gl.getParameter(ext.GPU_DISJOINT_EXT); } catch (e) { disjoint = true; }
      // Reading the disjoint flag CLEARS it, so a query that is still in flight now would otherwise land later with a result the disjoint event overlapped (undefined, often 0):
      // every pending query is marked bad here, landed or not, and is deleted when it lands.
      if (disjoint) { for (const p of rec.pending) p.slot.bad = true; for (const s of rec.tsPending) s.tsBad = true; }
      rec.pending = rec.pending.filter((p) => {
        if (!gl.getQueryParameter(p.q, gl.QUERY_RESULT_AVAILABLE)) return true;
        if (disjoint) p.slot.bad = true; else { p.slot.ms += gl.getQueryParameter(p.q, gl.QUERY_RESULT) / 1e6; p.slot.done++; }
        gl.deleteQuery(p.q); return false;
      });
      // The split stamps of a frame: read only when every one has landed; a bad or disjoint frame is released without a split.
      rec.tsPending = rec.tsPending.filter((slot) => {
        const cur = slot.ts; if (!cur) return false;
        for (const k of TS_KEYS) if (cur[k] && !gl.getQueryParameter(cur[k], gl.QUERY_RESULT_AVAILABLE)) return true;
        if (!slot.tsBad && !cur.bad && cur.T0 && cur.E) {
          const t = {}; for (const k of TS_KEYS) if (cur[k]) t[k] = gl.getQueryParameter(cur[k], gl.QUERY_RESULT) / 1e6;
          const hasS = t.S0 !== undefined && t.S1 !== undefined; const base = hasS ? t.S1 : t.T0; const fx = hasS ? t.F : (t.F !== undefined ? t.F : t.Fc);
          const ms = (x) => Math.max(0, x);
          slot.split = { pre: hasS ? ms(t.S0 - t.T0) : 0, shadow: hasS ? ms(t.S1 - t.S0) : 0, gap: ms((fx !== undefined ? fx : t.E) - base), main: fx !== undefined ? ms(t.E - fx) : 0 };
        }
        dropStamps(cur); return false;
      });
    };
    rec.drain = drain;
    const unwind = () => { for (let i = rec.saved.length - 1; i >= 0; i--) { const s = rec.saved[i]; if (s.own) s.obj[s.key] = s.fn; else delete s.obj[s.key]; } rec.saved.length = 0; };
    try {
    const wrap = (obj, key, make) => { const e = { obj, key, own: own(obj, key), fn: obj[key] }; obj[key] = make(obj[key]); rec.saved.push(e); };
    if (scene) wrap(scene, 'updateMatrixWorld', (orig) => function () {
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
        gdepth++; let q = null; let cur = null;
        try { q = rec.gl.createQuery(); rec.gl.beginQuery(rec.ext.TIME_ELAPSED_EXT, q); } catch (e) { try { if (q) rec.gl.deleteQuery(q); } catch (e2) {} q = null; }
        if (q && rec.flushBegin) { try { rec.gl.flush(); } catch (e) {} }
        if (rec.tsOk) { cur = rec.cur = { bad: false }; stamp(cur, 'T0'); }
        try { return orig.apply(this, arguments); }
        finally {
          if (cur) {
            stamp(cur, 'E'); rec.cur = null; rec.sd = 0;
            // A second sceneManager.render in one frame cannot be split (one slot per frame): both are released, the frame has no split.
            if (rec.slot.ts) { rec.slot.tsBad = true; dropStamps(cur); } else { rec.slot.ts = cur; rec.tsPending.push(rec.slot); }
          }
          if (q) { try { rec.gl.endQuery(rec.ext.TIME_ELAPSED_EXT); rec.slot.issued++; rec.pending.push({ q, slot: rec.slot }); } catch (e) { rec.slot.bad = true; try { rec.gl.deleteQuery(q); } catch (e2) {} } }
          gdepth--;
        }
      });
      if (rec.tsOk || rec.flushShadow) {
        // The shadow window: the real passes only. three itself calls shadowMap.render inside every renderer.render(): with the carrier's empty light list, or while disabled, it returns at once.
        const smap = renderer.shadowMap;
        if (smap && typeof smap.render === 'function') wrap(smap, 'render', (orig) => function (lights) {
          const cur = rec.cur;
          if (rec.stop || !lights || lights.length === 0 || smap.enabled === false) return orig.apply(this, arguments);
          const stamped = !!cur && rec.tsOk;
          if (stamped) { if (!cur.S0) stamp(cur, 'S0'); rec.sd++; }
          try { return orig.apply(this, arguments); }
          finally {
            if (stamped) { rec.sd--; stamp(cur, 'S1'); }
            if (rec.flushShadow) { try { rec.gl.flush(); } catch (e) {} }
          }
        });
      }
      if (rec.tsOk) {
        // The first draw after the shadow window (before any shadow pass: a candidate, used only when the frame has no shadow pass).
        if (typeof renderer.renderBufferDirect === 'function') wrap(renderer, 'renderBufferDirect', (orig) => function () {
          const cur = rec.cur;
          if (cur && rec.sd === 0 && !cur.F) { if (!cur.S1) { if (!cur.Fc) stamp(cur, 'Fc'); } else stamp(cur, 'F'); }
          return orig.apply(this, arguments);
        });
      }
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
      f.gpu = rec.slot; rec.slot = { issued: 0, done: 0, ms: 0, bad: false, ts: null, tsBad: false, split: null }; rec.callsTotal = 0;
      const dm = ac.degradeLod && ac.degradeLod.controller && ac.degradeLod.controller.degMul; if (typeof dm === 'number') f.context.degMul = dm;
      // acgl2: its own CPU time (absent from a page without the contract, never 0) and its draw / GL-call counts as context.
      const g2 = ac.acgl2;
      if (g2 && typeof g2.frameMs === 'number' && Number.isFinite(g2.frameMs)) {
        f.cost['render.acgl2'] = g2.frameMs;
        const st = g2.stats;
        if (st && typeof st.draws === 'number' && Number.isFinite(st.draws)) f.context.acgl2Draws = st.draws;
        if (st && typeof st.glCalls === 'number' && Number.isFinite(st.glCalls)) f.context.acgl2GlCalls = st.glCalls;
      }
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
    ctx.gpuTimer = !!rec.ext; ctx.gpuSplitTimer = !!rec.tsOk; ctx.gpuSplitWhy = rec.tsWhy || 'unknown'; ctx.flushAtBegin = rec.flushBegin; ctx.flushAfterShadow = rec.flushShadow;
    try { const m = ac.serverObjectManager && ac.serverObjectManager.getAllObjects(); if (m) ctx.serverObjects = m.size; } catch (e) {}
    try { const c = ac.contentSize; if (c) ctx.contentSize = { ...c }; } catch (e) {}
    // gpuMs only on a frame whose every query landed undisturbed; the internal slot never leaves the page.
    const frames = rec.frames.slice().map((f) => {
      const g = f.gpu; const cost = { ...f.cost };
      if (g && g.issued > 0 && g.done === g.issued && !g.bad) cost.gpuMs = g.ms;
      const fr = { cost, context: { ...f.context } };
      if (g && g.split && !g.tsBad) fr.gpuSplit = { pre: g.split.pre, shadow: g.split.shadow, gap: g.split.gap, main: g.split.main };
      return fr;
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
    try { for (const s of rec.tsPending) { const c = s.ts; if (c) for (const k of ['T0', 'S0', 'S1', 'Fc', 'F', 'E']) if (c[k]) rec.gl.deleteQuery(c[k]); } if (rec.cur) for (const k of ['T0', 'S0', 'S1', 'Fc', 'F', 'E']) if (rec.cur[k]) rec.gl.deleteQuery(rec.cur[k]); } catch (e) {}
    rec.tsPending = []; rec.cur = null;
    rec.stop = true; delete window.__perfRec; return true;
  })()`;
}

/** The ms-only part of a frame, for stats and ledgers: throws when a cost key is unknown or not a finite ms number. */
export function costOf(f: RecordedFrame): Record<string, number> {
  for (const [k, v] of Object.entries(f.cost)) {
    if (!COST_KEYS.includes(k) && !EXTRA_COST_KEYS.includes(k) && k !== ACGL2_KEY) throw new Error(`cost key '${k}' is not a ms key (counts belong under context)`);
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`cost key '${k}' is not a finite ms number`);
  }
  return f.cost;
}

/** Mean ms per frame for one cost key. `gpuMs` and `render.acgl2` are the keys a frame may lack: the mean is over the frames that HAVE it, and is null (never 0) when none does. */
export function meanCost(frames: RecordedFrame[], key: string): number | null {
  if (key === GPU_KEY || key === ACGL2_KEY) {
    const have = frames.filter((f) => typeof f.cost[key] === 'number');
    return have.length ? have.reduce((a, f) => a + (f.cost[key] as number), 0) / have.length : null;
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

/** The mean and the median of each GPU split part over the frames that carry one, and how many do; null when none does (unavailable, never 0). */
export function gpuSplitSummary(frames: readonly RecordedFrame[]): { n: number; frames: number; mean: GpuSplit; median: GpuSplit } | null {
  const have = frames.map((f) => f.gpuSplit).filter((x): x is GpuSplit => !!x);
  if (have.length === 0) return null;
  const med = (v: number[]): number => { const a = [...v].sort((x, y) => x - y); const m = a.length >> 1; return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };
  const part = (f: (s: GpuSplit) => number): { mean: number; median: number } => { const v = have.map(f); return { mean: v.reduce((a, b) => a + b, 0) / v.length, median: med(v) }; };
  const parts = { pre: part((s) => s.pre), shadow: part((s) => s.shadow), gap: part((s) => s.gap), main: part((s) => s.main) };
  return {
    n: have.length, frames: frames.length,
    mean: { pre: parts.pre.mean, shadow: parts.shadow.mean, gap: parts.gap.mean, main: parts.main.mean },
    median: { pre: parts.pre.median, shadow: parts.shadow.median, gap: parts.gap.median, main: parts.main.median },
  };
}
