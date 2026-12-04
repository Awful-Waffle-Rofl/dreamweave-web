/**
 * The REAL perf-lab frame recorder (tools/lib/perf-frame-recorder.ts: its page tasks, evaluated in a vm sandbox) driven frame by frame against a fake
 * `window.__ac` (FramePhaseTimer-shaped phase array, scene, renderer). Test data for anything that reads a recording therefore has the recorder's own
 * output shape (cost keys, render split, context keys), never hand-built frames: CLAUDE.md "toolchain-generated test data" rule.
 *
 * Used by tools/perf-ab.selftest.ts (the calibration) and tests/verify-perf-ab.ts.
 */
import vm from 'node:vm';
import { FRAME_PHASES } from '../../packages/renderer/src/telemetry/MainThreadCost.ts';
import {
  installFrameRecorderTask, readFrameRecorderTask, resetFrameRecorderTask, type RecordedFrame,
} from '../../tools/lib/perf-frame-recorder.ts';

/** render takes half the work, the rest spreads over the other phases: only the SUM is the metric, the split is for the shape. */
const WEIGHTS = (() => {
  const w = FRAME_PHASES.map((p) => (p === 'render' ? 8 : 1));
  const t = w.reduce((a, b) => a + b, 0);
  return w.map((x) => x / t);
})();

export function makeRig() {
  const frameMs = new Float64Array(FRAME_PHASES.length);
  const fp = { enabled: true, frameMs, begin(): void { /* the recorder wraps this */ } };
  const scene = { updateMatrixWorld(): void { /* */ } };
  const renderer = { render(): void { scene.updateMatrixWorld(); }, info: { render: { calls: 120, triangles: 40_000 } } };
  const ac = { framePhases: fp, sceneManager: { scene, renderer }, degradeLod: { controller: { degMul: 1 } }, serverObjectManager: { getAllObjects: () => new Map([[1, 1], [2, 2]]) }, contentSize: { objects: 2 } };
  const ctx = vm.createContext({ window: { __ac: ac }, performance, requestAnimationFrame: () => 0 });
  const run = (js: string): unknown => vm.runInContext(js, ctx);
  if (run(installFrameRecorderTask()) !== true) throw new Error('recorder did not install');
  return {
    /** One recorded session of `n` frames whose per-frame work ms is `work(i)`. */
    session(n: number, work: (i: number) => number): RecordedFrame[] {
      const set = (i: number): void => { for (let p = 0; p < FRAME_PHASES.length; p++) frameMs[p] = work(Math.min(i, n - 1)) * WEIGHTS[p]; };
      // A frame is cut when the NEXT one begins: a warm frame first, then a reset, so every session records exactly n frames whatever ran before it.
      run(resetFrameRecorderTask());
      set(0); fp.begin(); renderer.render();
      run(resetFrameRecorderTask());
      for (let i = 0; i < n; i++) { set(i); fp.begin(); renderer.render(); }
      const rec = run(readFrameRecorderTask()) as { frames: RecordedFrame[] };
      return rec.frames;
    },
  };
}
