/**
 * Distance rule P10: the two frame-time driven systems route their steps through the adaptive gate. Real controllers, a fake clock, synthetic frame times, and a camera that
 * turns or stands still:
 *  - Adaptive Degrade (`DegMulController`, deg_mul and with it object_distance_2dsq): no step while the camera turns, one step after a 5 s hold, one step per chunk moved;
 *  - dynamic resolution's draw-distance steps (down on a CPU-bound or last-resort window, up with headroom): the same; the pixel ratio is not gated.
 * Each test pairs the gated run with an ungated control that DOES step on the same frames, so a gate that blocked everything (or a controller that never proposed) fails.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { DegMulController } from '../packages/renderer/src/models/DegradeLod.js';
import { DynamicResolution, EVAL_MS } from '../packages/renderer/src/scene/DynamicResolution.js';
import { ADAPTIVE_HOLD_MS, ADAPTIVE_TURN_QUIET_MS, AdaptiveGate } from '../packages/world-geom/src/adaptiveGate.js';

import { setRenderAdaptConfig } from '../packages/renderer/src/scene/RenderScale.js';
import { SceneManager } from '../packages/renderer/src/scene/SceneManager.js';

afterEach(() => setRenderAdaptConfig({ dynamic: false, software: false }));

const FRAME_MS = 16;
const TURN = 90; // deg/s, well over the gate's threshold

/** The camera and the character as the host sees them, one `observe` per frame. */
class Scene {
  t = 0; yaw = 0; bx = 5; by = 5; epoch = 1; active = true;
  constructor(readonly gate: AdaptiveGate) {}
  advance(ms: number, turnDegPerS: number): void {
    this.t += ms; this.yaw += turnDegPerS * ms / 1000;
    this.gate.input[0] = this.t; this.gate.input[1] = this.yaw;
    this.gate.observe(this.active, this.epoch, this.bx, this.by);
  }
}

describe('Adaptive Degrade (DegMulController) goes through the gate', () => {
  /** A controller at 4 fps (very low: every accepted candidate is a -0.15 step), gated or not. */
  function rig(gated: boolean) {
    const gate = new AdaptiveGate();
    const c = new DegMulController();
    if (gated) c.gate = gate;
    const s = new Scene(gate);
    const changes: Array<{ t: number; degMul: number; od2: number }> = [];
    let last = c.degMul;
    const frame = (turn: number, fps = 4): void => {
      s.advance(FRAME_MS, turn);
      c.tick(fps, true);
      if (c.degMul !== last) { changes.push({ t: s.t, degMul: c.degMul, od2: c.objectDistance2dSq }); last = c.degMul; }
    };
    return { c, s, gate, changes, frame, run: (ms: number, turn: number, fps = 4) => { for (const end = s.t + ms; s.t < end;) frame(turn, fps); } };
  }

  it('control: without a gate the first frame steps deg_mul down and re-derives the object sort distance (retail)', () => {
    const r = rig(false);
    const od0 = r.c.objectDistance2dSq;
    r.run(100, TURN);
    expect(r.c.degMul).toBeLessThan(-0.1);
    expect(r.c.objectDistance2dSq).not.toBe(od0);
  });

  // The two ways a tick can propose nothing: the history hysteresis drops the candidate (an ideal frame rate steps by 0, which is within 0.01 of the history), and no
  // membership weight is positive (a NaN frame rate; every real rate has one). Each must restart the hold, or a 5 s hold could be assembled from two separate stretches.
  for (const [name, interludeFps] of [['an ideal frame rate (candidate dropped as recent)', 12], ['a NaN frame rate (no weight)', NaN]] as const) {
    it(`a tick that proposes nothing restarts the hold: 4 fps for 3 s, one frame of ${name}, 4 fps again: no step at 5 s from the start`, () => {
      const control = rig(true), r = rig(true), ungated = rig(false);
      control.run(5100, 0); // control: the same run without the interlude steps at 5 s
      expect(control.changes.length, 'control: held 5 s steps').toBe(1);
      r.run(3000, 0);
      r.frame(0, interludeFps);
      r.run(4000, 0);
      expect(r.changes, 'the hold restarted at the interlude').toEqual([]);
      r.run(2000, 0);
      expect(r.changes.length, 'and commits 5 s after it').toBe(1);
      ungated.run(3000, 0);
      ungated.frame(0, interludeFps);
      expect(ungated.changes.length, 'control: ungated, the first frame stepped at once').toBeGreaterThanOrEqual(1);
    });
  }

  it('turning the camera for 12 s: no step, deg_mul and object_distance_2dsq unchanged', () => {
    const r = rig(true);
    const od0 = r.c.objectDistance2dSq;
    r.run(12_000, TURN);
    expect(r.changes).toEqual([]);
    expect(r.c.degMul).toBe(0);
    expect(r.c.objectDistance2dSq).toBe(od0);
  });

  it('standing still: nothing for 5 s, then exactly one step, then the next one a full hold later', () => {
    const r = rig(true);
    r.run(4900, 0);
    expect(r.changes).toEqual([]);
    r.run(12_000, 0);
    expect(r.changes.length).toBeGreaterThanOrEqual(2);
    const [a, b] = r.changes;
    expect(a.t).toBeGreaterThanOrEqual(ADAPTIVE_HOLD_MS);
    expect(a.t).toBeLessThanOrEqual(ADAPTIVE_HOLD_MS + 2 * FRAME_MS);
    expect(a.degMul).toBeLessThan(-0.1);
    expect(a.degMul).toBeGreaterThan(-0.2); // one -0.15 step, not several
    expect(b.t - a.t).toBeGreaterThanOrEqual(ADAPTIVE_HOLD_MS);
  });

  it('a turn then standing still: no step while turning; one step a second after the turn ends, and no second one within the hold', () => {
    const r = rig(true);
    r.run(7000, TURN);
    expect(r.changes).toEqual([]);
    const turnEnd = r.s.t;
    r.run(ADAPTIVE_HOLD_MS + 500, 0);
    expect(r.changes.length).toBe(1);
    const dt = r.changes[0].t - turnEnd;
    expect(dt).toBeGreaterThanOrEqual(ADAPTIVE_TURN_QUIET_MS);
    expect(dt).toBeLessThanOrEqual(ADAPTIVE_TURN_QUIET_MS + 2 * FRAME_MS);
  });

  it('the character moving a chunk steps it at once even mid-turn, once per move', () => {
    const r = rig(true);
    r.run(3000, TURN);
    expect(r.changes).toEqual([]);
    r.s.bx++;
    r.run(4000, TURN);
    expect(r.changes.length).toBe(1);
    expect(r.changes[0].t).toBeLessThanOrEqual(3000 + 2 * FRAME_MS);
    r.s.by--;
    r.run(1000, TURN);
    expect(r.changes.length).toBe(2);
  });

  it('no anchor (Map View, pre-login): the gated controller is frame for frame the ungated one, turning or not', () => {
    const g = rig(true), u = rig(false);
    g.s.active = false;
    const seq: number[] = [];
    for (let i = 0; i < 700; i++) {
      const turn = i % 200 < 100 ? TURN : 0;
      g.frame(turn); u.frame(turn);
      expect(g.c.degMul).toBe(u.c.degMul);
      seq.push(g.c.degMul);
    }
    expect(new Set(seq).size, 'control: the run did step').toBeGreaterThan(3);
  });
});

describe('dynamic resolution\'s draw-distance steps go through the gate', () => {
  type Model = (ratio: number, steps: number) => { cpu: number; gpu: number };
  /** A machine whose frame interval is the slower of its CPU and GPU time (not snapped to a refresh, so a fill-bound one steps down smoothly); the host reports the CPU part. */
  function rig(gated: boolean, start = 0.5) {
    const gate = new AdaptiveGate();
    const s = new Scene(gate);
    const steps: Array<{ t: number; steps: number; ratio: number }> = [];
    const ctrl: DynamicResolution = new DynamicResolution({
      max: 1, min: 0.5, start, maxDistanceSteps: 2, gate: gated ? gate : undefined,
      onChange: (ratio, st) => steps.push({ t: s.t, steps: st, ratio }),
    });
    let firstWindowAt = -1;
    const run = (ms: number, model: Model, turn: number): void => {
      for (const end = s.t + ms; s.t < end;) {
        const { cpu, gpu } = model(ctrl.ratio, ctrl.distanceSteps);
        s.advance(Math.max(cpu, gpu), turn);
        ctrl.frame(s.t, true, cpu);
        if (firstWindowAt < 0 && ctrl.lastWindowMedianMs !== null) firstWindowAt = s.t;
      }
    };
    const distanceChanges = (): number[] => { const out: number[] = []; let p = 0; for (const c of steps) { if (c.steps !== p) out.push(c.t); p = c.steps; } return out; };
    return { ctrl, s, steps, run, distanceChanges, firstWindowAt: () => firstWindowAt };
  }
  const cpuBound: Model = () => ({ cpu: 45, gpu: 10 });
  const fillBound: Model = (r) => ({ cpu: 10, gpu: 30 + 70 * r * r });
  const fast: Model = () => ({ cpu: 5, gpu: 5 });

  it('control: ungated, a CPU-bound window at the pixel floor takes a draw-distance step at the first evaluation', () => {
    const r = rig(false);
    r.run(5000, cpuBound, TURN);
    expect(r.ctrl.distanceSteps).toBeGreaterThanOrEqual(1);
    expect(r.distanceChanges()[0]).toBeLessThanOrEqual(EVAL_MS + 200);
  });

  it('CPU-bound while the camera turns for 30 s: no step down, nothing changes at all', () => {
    const r = rig(true);
    r.run(30_000, cpuBound, TURN);
    expect(r.ctrl.distanceSteps).toBe(0);
    expect(r.steps).toEqual([]);
  });

  it('CPU-bound, camera still: the first step comes once the proposal has held ADAPTIVE_HOLD_MS (evaluated every window), the next a full hold later', () => {
    const r = rig(true);
    r.run(40_000, cpuBound, 0);
    const d = r.distanceChanges();
    expect(d.length).toBe(2); // the two steps the host has room for
    expect(d[0] - r.firstWindowAt()).toBeGreaterThanOrEqual(ADAPTIVE_HOLD_MS);
    expect(d[0] - r.firstWindowAt()).toBeLessThanOrEqual(ADAPTIVE_HOLD_MS + 2 * EVAL_MS);
    expect(d[1] - d[0]).toBeGreaterThanOrEqual(ADAPTIVE_HOLD_MS);
  });

  it('a window with no distance proposal in between restarts the hold: 4.5 s CPU-bound, 6 s of an in-band (not CPU-set) machine, then 4.5 s CPU-bound again takes no step', () => {
    const r = rig(true);
    const inBand: Model = () => ({ cpu: 5, gpu: 30 }); // median 30 ms: between UP_MS and DOWN_MS, not CPU-explained: proposes nothing
    r.run(4500, cpuBound, 0);
    r.run(6000, inBand, 0);
    r.run(4500, cpuBound, 0);
    expect(r.steps).toEqual([]);
    r.run(30_000, cpuBound, 0);
    expect(r.ctrl.distanceSteps, 'control: the same machine does step once it holds').toBeGreaterThanOrEqual(1);
  });

  it('a chunk move mid-turn takes the step at the next window, once, and the turn then blocks the rest', () => {
    const r = rig(true);
    r.run(3000, cpuBound, TURN);
    expect(r.steps).toEqual([]);
    const moveAt = r.s.t;
    r.s.bx++;
    r.run(12_000, cpuBound, TURN);
    const d = r.distanceChanges();
    expect(d.length).toBe(1);
    expect(d[0] - moveAt).toBeLessThanOrEqual(EVAL_MS + 500);
  });

  it('the last-resort step (fill-bound, at the pixel floor) is gated too, while the pixel ratio steps down regardless of the turn', () => {
    const turning = rig(true, 1), ungated = rig(false, 1);
    turning.run(60_000, fillBound, TURN);
    ungated.run(60_000, fillBound, TURN);
    expect(ungated.ctrl.distanceSteps, 'control: the same machine takes distance steps when ungated').toBeGreaterThanOrEqual(1);
    expect(ungated.ctrl.ratio).toBe(0.5);
    expect(turning.ctrl.ratio, 'resolution is not a distance decision: it is not held back').toBe(0.5);
    expect(turning.ctrl.distanceSteps).toBe(0);
  });

  it('headroom restores a distance step only after the hold with the camera still; the ratio comes back during the turn', () => {
    const r = rig(true);
    r.run(40_000, cpuBound, 0); // two steps down (camera still)
    expect(r.ctrl.distanceSteps).toBe(2);
    const before = r.steps.length;
    r.run(30_000, fast, TURN);
    expect(r.ctrl.ratio, 'the pixel ratio is back at full while the camera turns').toBe(1);
    expect(r.ctrl.distanceSteps, 'the draw distance is not given back while it turns').toBe(2);
    expect(r.steps.slice(before).every((c) => c.steps === 2)).toBe(true);
    const stopAt = r.s.t;
    r.run(40_000, fast, 0);
    expect(r.ctrl.distanceSteps).toBe(0);
    const up = r.distanceChanges().filter((t) => t > stopAt);
    expect(up.length).toBe(2);
    expect(up[0] - stopAt).toBeGreaterThanOrEqual(ADAPTIVE_TURN_QUIET_MS);
  });

  it('no anchor (Map View, pre-login): the gated controller steps exactly when the ungated one does, turning or not', () => {
    const g = rig(true), u = rig(false);
    g.s.active = false;
    g.run(20_000, cpuBound, TURN); u.run(20_000, cpuBound, TURN);
    expect(g.steps).toEqual(u.steps);
    expect(g.ctrl.distanceSteps).toBeGreaterThanOrEqual(1);
  });
});

describe('the host\'s own wiring: SceneManager hands its draw-distance gate to dynamic resolution and reports the steps it takes', () => {
  /** A real SceneManager with dynamic resolution on, a CPU-bound machine at the pixel floor, and the camera turning (or not); the draw-distance steps it reported. */
  function run(turn: number, ms: number): number[] {
    setRenderAdaptConfig({ dynamic: true, software: true }); // software: starts at the floor
    const sm = new SceneManager();
    sm.renderer = { setPixelRatio: () => {}, setSize: () => {} } as never;
    sm.resize(1400, 900);
    const dyn = sm.dynamicResolution!;
    dyn.setMaxDistanceSteps(2);
    const reported: number[] = [];
    sm.onDrawDistanceSteps = (steps) => reported.push(steps);
    const g = sm.distanceStepGate;
    let t = 0, yaw = 0;
    while (t < ms) {
      t += 50; yaw += turn * 0.05;
      g.input[0] = t; g.input[1] = yaw;
      g.observe(true, 1, 5, 5);
      dyn.frame(t, true, 45);
    }
    return reported;
  }
  it('turning: the CPU-bound step is not reported; standing still it is (control, same machine)', () => {
    expect(run(TURN, 30_000)).toEqual([]);
    expect(run(0, 30_000)[0]).toBe(1);
  });
});
