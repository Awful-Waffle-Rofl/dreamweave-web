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
 *
 * Usage: await page.evaluate(installFrameRecorderTask()); ... await page.evaluate(readFrameRecorderTask()) ...; await page.evaluate(uninstallFrameRecorderTask()).
 */
import { FRAME_PHASES } from '../../packages/renderer/src/telemetry/MainThreadCost.ts';

export const RENDER_SPLIT_KEYS = ['render.matrix', 'render.submit'] as const;
export const INTERVAL_KEYS = ['rafIntervalMs', 'frameIntervalMs'] as const;
/** Every key a frame's `cost` may hold, all in ms. */
export const COST_KEYS: readonly string[] = [...FRAME_PHASES, ...RENDER_SPLIT_KEYS, ...INTERVAL_KEYS];
/** Every key a frame's `context` may hold: counts and state, never cost. */
export const CONTEXT_KEYS = ['drawCalls', 'triangles', 'degMul'] as const;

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
    const ac = window.__ac; const fp = ac.framePhases; const sm = ac.sceneManager; const scene = sm.scene; const renderer = sm.renderer;
    const PHASES = ${JSON.stringify([...FRAME_PHASES])};
    const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
    const rec = { frames: [], saved: [], depth: 0, matrix: 0, submit: 0, rafMs: 0, rafLast: -1, lastBegin: -1, calls: 0, tris: 0, stop: false };
    const wrap = (obj, key, make) => { rec.saved.push({ obj, key, own: own(obj, key), fn: obj[key] }); obj[key] = make(obj[key]); };
    wrap(scene, 'updateMatrixWorld', (orig) => function () {
      if (rec.depth === 0) return orig.apply(this, arguments);
      const t = performance.now(); const r = orig.apply(this, arguments); rec.matrix += performance.now() - t; return r;
    });
    wrap(renderer, 'render', (orig) => function () {
      rec.depth++; const t = performance.now();
      try { return orig.apply(this, arguments); }
      finally {
        const d = performance.now() - t; rec.depth--; rec.submit += d;
        const info = renderer.info && renderer.info.render; if (info) { rec.calls = info.calls; rec.tris = info.triangles; }
      }
    });
    const cut = () => {
      const f = { cost: {}, context: {} };
      for (let i = 0; i < PHASES.length; i++) f.cost[PHASES[i]] = fp.frameMs[i];
      f.cost['render.matrix'] = rec.matrix; f.cost['render.submit'] = Math.max(0, rec.submit - rec.matrix);
      f.cost.rafIntervalMs = rec.rafMs;
      const now = performance.now(); f.cost.frameIntervalMs = rec.lastBegin >= 0 ? now - rec.lastBegin : 0; rec.lastBegin = now;
      f.context.drawCalls = rec.calls; f.context.triangles = rec.tris;
      const dm = ac.degradeLod && ac.degradeLod.controller && ac.degradeLod.controller.degMul; if (typeof dm === 'number') f.context.degMul = dm;
      return f;
    };
    wrap(fp, 'begin', (orig) => function () {
      if (rec.started) rec.frames.push(cut()); else { rec.started = true; rec.lastBegin = performance.now(); }
      rec.matrix = 0; rec.submit = 0;
      return orig.apply(this, arguments);
    });
    requestAnimationFrame(function tick(t) {
      if (rec.stop) return;
      if (rec.rafLast >= 0) rec.rafMs = t - rec.rafLast; rec.rafLast = t; requestAnimationFrame(tick);
    });
    window.__perfRec = rec;
    return true;
  })()`;
}

/** Page task: the recording so far ({ schema, frames, context }); the first frame (no previous begin) is not in it. */
export function readFrameRecorderTask(): string {
  return `(() => {
    const rec = window.__perfRec; if (!rec) return null; const ac = window.__ac; const ctx = {};
    try { const m = ac.serverObjectManager && ac.serverObjectManager.getAllObjects(); if (m) ctx.serverObjects = m.size; } catch (e) {}
    try { const c = ac.contentSize; if (c) ctx.contentSize = { ...c }; } catch (e) {}
    return { schema: 1, frames: rec.frames.slice(), context: ctx };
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
    rec.stop = true; delete window.__perfRec; return true;
  })()`;
}

/** The ms-only part of a frame, for stats and ledgers: throws when a cost key is unknown or not a finite ms number. */
export function costOf(f: RecordedFrame): Record<string, number> {
  for (const [k, v] of Object.entries(f.cost)) {
    if (!COST_KEYS.includes(k)) throw new Error(`cost key '${k}' is not a ms key (counts belong under context)`);
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`cost key '${k}' is not a finite ms number`);
  }
  return f.cost;
}

/** Mean ms per frame for one cost key. */
export function meanCost(frames: RecordedFrame[], key: string): number {
  return frames.length ? frames.reduce((a, f) => a + (f.cost[key] ?? 0), 0) / frames.length : 0;
}
