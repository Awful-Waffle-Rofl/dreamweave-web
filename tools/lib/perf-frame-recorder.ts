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
 * `gpuMs` (cost, ms) is the frame's GPU time by the method the removed gfx-ab frame recorder used: one EXT_disjoint_timer_query_webgl2 TIME_ELAPSED query
 * around the whole `sceneManager.render()` (the scene pass plus every pipeline pass), read back a few frames later and attached to its frame. It is ABSENT
 * from a frame whose time is unavailable, never 0: no extension, no `sceneManager.render`, a disjoint result (the GPU was reset or throttled mid-query), or a
 * result that has not landed by the time the recording is read. `context.gpuTimer` says whether the extension exists at all. A reader must treat a missing key
 * as "not measured" (meanCost answers null for it, not 0).
 *
 * Auto-play Phase 0 (EXTRA_COST_KEYS below): a frame also carries `routine.<part>` (the routine tick's split, from framePhases.routineMs) and `ap:<span>` (the span sums
 * from `__ac.apSpans`, which exists only on a `?diag=1` page), each only when the page has its source. The ap sums are read AND reset at every frame cut.
 * `gpuPass` (a frame field beside cost and context; ms per acgl2 pass; absent when unmeasured, never 0): when the page has the acgl2 per-pass GPU timer (`__ac.acgl2.gpuPass`, U0b) the recorder turns it on in
 * 'alternate' mode instead of issuing its own whole-frame query (only one TIME_ELAPSED query can be active at a time, so the two cannot coexist). Frames then alternate: one carries `gpuPass` (one TIME_ELAPSED
 * query per pass: shadow, sky0, opaque, sky1, alpha, post.resolve, each post stage, post.composite, markers), the next carries `cost.gpuMs` (one query across the whole frame, clear to overlay), so a frame has one or the other.
 * Results arrive a few frames late and are attached to the frame by the timer's frame number; a frame the timer did not report (disjoint, ring full) has neither. `context.gpuPassTimer` says whether the timer ran
 * and `context.gpuPassWhy` why not. The pre-acgl2 `gpuSplit` (TIMESTAMP stamps around three's shadowMap.render and renderBufferDirect) was removed in U0b: TIMESTAMP counter bits are 0 on Edge/ANGLE (every recorded
 * run read gpuSplitWhy 'counter-bits-0') and acgl2 never calls either method, so it could not have measured anything.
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

export interface RecordedFrame {
  /** ms only. */
  cost: Record<string, number>;
  /** ms per acgl2 pass of the frame, from the per-pass GPU timer; absent when unmeasured (no timer, no extension, a disjoint frame, results not landed, or a whole-frame frame of the alternation). Never 0 for "unavailable". */
  gpuPass?: Record<string, number>;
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
  /** gl.flush() right after the whole-frame TIME_ELAPSED query begins (see the header; the legacy method only, a page with the per-pass timer does not use it). */
  flushAtBegin?: boolean;
  /** gl.flush() after every real shadowMap.render call. DEAD under acgl2 (it never calls shadowMap.render); kept for the three-era options record. */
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
      gl: null, ext: null, pending: [], slot: { issued: 0, done: 0, ms: 0, bad: false, lo: 0 }, gp: null, gpOn: false, gpWhy: 'no per-pass timer on this page', gpRecs: [], gpSeen: 0, flushBegin: ${opts.flushAtBegin === true}, flushShadow: ${opts.flushAfterShadow === true} };
    try { rec.gl = renderer.getContext ? renderer.getContext() : null; rec.ext = rec.gl ? rec.gl.getExtension('EXT_disjoint_timer_query_webgl2') : null; } catch (e) { rec.gl = null; rec.ext = null; }
    // acgl2's per-pass timer owns the one active TIME_ELAPSED query when the page has it: the legacy whole-sm.render query below is then not installed (rec.ext = null) and the frames alternate
    // between per-pass records and whole-frame records of the timer itself (see the header).
    try {
      const gp = ac.acgl2 && ac.acgl2.gpuPass;
      if (gp && typeof gp.enable === 'function') {
        rec.gp = gp; rec.gpOn = gp.enable(true, { mode: 'alternate', capacity: 64 }) === true;
        let why = ''; try { why = String(gp.stats().why || ''); } catch (e) {}
        rec.gpWhy = rec.gpOn ? 'ok' : (why || 'unavailable');
        if (rec.gpOn) rec.ext = null;
      }
    } catch (e) { rec.gpOn = false; rec.gpWhy = 'probe-threw'; }
    // The GPU timer drain (gfx-ab's): a finished query adds its time to its frame's slot unless the GPU was disjoint (then the frame's time is unavailable).
    const drain = () => {
      const gl = rec.gl; const ext = rec.ext; if (!gl || !ext || rec.pending.length === 0) return;
      let disjoint = false; try { disjoint = !!gl.getParameter(ext.GPU_DISJOINT_EXT); } catch (e) { disjoint = true; }
      // Reading the disjoint flag CLEARS it, so a query that is still in flight now would otherwise land later with a result the disjoint event overlapped (undefined, often 0):
      // every pending query is marked bad here, landed or not, and is deleted when it lands.
      if (disjoint) { for (const p of rec.pending) p.slot.bad = true; }
      rec.pending = rec.pending.filter((p) => {
        if (!gl.getQueryParameter(p.q, gl.QUERY_RESULT_AVAILABLE)) return true;
        if (disjoint) p.slot.bad = true; else { p.slot.ms += gl.getQueryParameter(p.q, gl.QUERY_RESULT) / 1e6; p.slot.done++; }
        gl.deleteQuery(p.q); return false;
      });
    };
    // The per-pass timer's records: taken from the page handle (draining it), kept until the frames they belong to are read.
    const drainPass = () => { if (!rec.gpOn) return; try { const d = rec.gp.drain(); for (let i = 0; i < d.length; i++) rec.gpRecs.push(d[i]); } catch (e) {} };
    rec.drain = () => { drain(); drainPass(); };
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
        gdepth++; let q = null;
        try { q = rec.gl.createQuery(); rec.gl.beginQuery(rec.ext.TIME_ELAPSED_EXT, q); } catch (e) { try { if (q) rec.gl.deleteQuery(q); } catch (e2) {} q = null; }
        if (q && rec.flushBegin) { try { rec.gl.flush(); } catch (e) {} }
        try { return orig.apply(this, arguments); }
        finally {
          if (q) { try { rec.gl.endQuery(rec.ext.TIME_ELAPSED_EXT); rec.slot.issued++; rec.pending.push({ q, slot: rec.slot }); } catch (e) { rec.slot.bad = true; try { rec.gl.deleteQuery(q); } catch (e2) {} } }
          gdepth--;
        }
      });
      if (rec.flushShadow) {
        // The flush after a real shadow pass (three-era; acgl2 never calls shadowMap.render, so this never fires there).
        const smap = renderer.shadowMap;
        if (smap && typeof smap.render === 'function') wrap(smap, 'render', (orig) => function (lights) {
          if (rec.stop || !lights || lights.length === 0 || smap.enabled === false) return orig.apply(this, arguments);
          try { return orig.apply(this, arguments); }
          finally { try { rec.gl.flush(); } catch (e) {} }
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
      f.gpu = rec.slot; rec.slot = { issued: 0, done: 0, ms: 0, bad: false, lo: 0 }; rec.callsTotal = 0;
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
      // The per-pass timer's frame counter: the frames it saw between two begins are this recorded frame's (a frame acgl2 did not draw adds none, so it gets no per-pass reading).
      let seen = 0; if (rec.gpOn) { try { seen = rec.gp.stats().seen; } catch (e) { seen = 0; } }
      if (rec.started) { rec.slot.hi = seen; rec.frames.push(cut()); } else { rec.started = true; rec.lastBegin = performance.now(); if (ac.apSpans && typeof ac.apSpans.takeFrame === 'function') ac.apSpans.takeFrame(); }
      rec.slot.lo = seen; rec.matrix = 0; rec.submit = 0;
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
    ctx.gpuTimer = !!rec.ext || !!rec.gpOn; ctx.gpuPassTimer = !!rec.gpOn; ctx.gpuPassWhy = rec.gpWhy; ctx.flushAtBegin = rec.flushBegin; ctx.flushAfterShadow = rec.flushShadow;
    try { const m = ac.serverObjectManager && ac.serverObjectManager.getAllObjects(); if (m) ctx.serverObjects = m.size; } catch (e) {}
    try { const c = ac.contentSize; if (c) ctx.contentSize = { ...c }; } catch (e) {}
    // gpuMs only on a frame whose every query landed undisturbed; the internal slot never leaves the page.
    const frames = rec.frames.slice().map((f) => {
      const g = f.gpu; const cost = { ...f.cost };
      if (g && g.issued > 0 && g.done === g.issued && !g.bad) cost.gpuMs = g.ms;
      const fr = { cost, context: { ...f.context } };
      // The per-pass timer's reading of this frame: the records whose frame number lies in (lo, hi]; exactly one record is this frame's, anything else (none: not drawn by acgl2 or not landed; more: ambiguous) is unmeasured.
      if (g && rec.gpOn && g.hi === g.lo + 1) {
        const mine = rec.gpRecs.filter((r) => r.frame === g.hi);
        if (mine.length === 1) { if (mine[0].kind === 'frame') cost.gpuMs = mine[0].frameMs; else fr.gpuPass = { ...mine[0].ms }; }
      }
      return fr;
    });
    return { schema: 1, frames, context: ctx };
  })()`;
}

/** Page task: drop the frames recorded so far, keep recording (a settle period before the timed window). */
export function resetFrameRecorderTask(): string {
  return `(() => { const rec = window.__perfRec; if (!rec) return false; rec.frames.length = 0; rec.gpRecs.length = 0; return true; })()`;
}

/** Page task: put every wrapped method back exactly as it was (the saved function, or no own property when there was none) and stop. */
export function uninstallFrameRecorderTask(): string {
  return `(() => {
    const rec = window.__perfRec; if (!rec) return false;
    for (let i = rec.saved.length - 1; i >= 0; i--) { const s = rec.saved[i]; if (s.own) s.obj[s.key] = s.fn; else delete s.obj[s.key]; }
    // Queries still in flight: release them (their frames are not read again).
    try { for (const p of rec.pending) rec.gl.deleteQuery(p.q); } catch (e) {}
    rec.pending = [];
    // The per-pass timer goes back off (its queries are released with it).
    try { if (rec.gpOn) rec.gp.enable(false); } catch (e) {}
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

/** The per-pass GPU time of a set of frames: per pass the median over the frames that carry `gpuPass` and carry that pass, and how many; null when no frame carries one (unavailable, never 0). */
export function gpuPassSummary(frames: readonly RecordedFrame[]): { n: number; frames: number; median: Record<string, number>; counts: Record<string, number> } | null {
  const have = frames.map((f) => f.gpuPass).filter((x): x is Record<string, number> => !!x);
  if (have.length === 0) return null;
  const med = (v: number[]): number => { const a = [...v].sort((x, y) => x - y); const m = a.length >> 1; return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };
  const names = [...new Set(have.flatMap((h) => Object.keys(h)))];
  const median: Record<string, number> = {}, counts: Record<string, number> = {};
  for (const n of names) { const v = have.filter((h) => n in h).map((h) => h[n]); median[n] = med(v); counts[n] = v.length; }
  return { n: have.length, frames: frames.length, median, counts };
}
