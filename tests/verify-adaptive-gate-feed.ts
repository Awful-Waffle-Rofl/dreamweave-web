/**
 * Distance rule P10, the host's feed (renderer/scene/adaptiveGateFeed.ts): the once-per-frame `feedAdaptiveGates` and `attachAdaptiveGates`, driven the way main.ts drives
 * them. A real BlockAnchor stepped by `stepDistanceAnchor`, camera orientations as quaternions, and BOTH consumers (a real `DegMulController` and a real `DynamicResolution`)
 * reacting: no anchor and Map View pass every step, a turn blocks both, a pitch is not a turn, a block change grants both a step, standing still commits both after the hold.
 * Dropping a gate from the list, or a consumer from the attach, fails these.
 */
import { describe, expect, it } from 'vitest';
import { DegMulController } from '../packages/renderer/src/models/DegradeLod.js';
import { DynamicResolution } from '../packages/renderer/src/scene/DynamicResolution.js';
import { attachAdaptiveGates, feedAdaptiveGates } from '../packages/renderer/src/scene/adaptiveGateFeed.js';
import { ADAPTIVE_HOLD_MS, AdaptiveGate } from '../packages/world-geom/src/adaptiveGate.js';
import { BlockAnchor, stepDistanceAnchor, type AnchorStepInput } from '../packages/world-geom/src/distanceAnchor.js';

const B = 192;
const FRAME_MS = 50;

/** The orientation of a camera with the given heading (about the vertical axis) and pitch (about its own x axis), degrees: q = qYaw * qPitch. */
function quat(yawDeg: number, pitchDeg: number): number[] {
  const hy = yawDeg * Math.PI / 360, hp = pitchDeg * Math.PI / 360;
  const sy = Math.sin(hy), cy = Math.cos(hy), sx = Math.sin(hp), cx = Math.cos(hp);
  return [cy * sx, sy * cx, -sy * sx, cy * cx];
}

interface Host {
  anchor: BlockAnchor; step: AnchorStepInput; degMul: DegMulController; dr: DynamicResolution;
  gates: readonly AdaptiveGate[]; drGate: AdaptiveGate;
  t: number; yaw: number; pitch: number;
  /** One host frame: advance the clock by FRAME_MS, the camera by (turn deg/s, pitch deg/s), step the anchor, feed the gates, then both consumers see the frame. */
  frame(turn: number, pitchRate?: number): void;
  run(ms: number, turn: number, pitchRate?: number): void;
  degSteps(): number[]; drSteps(): number[];
}

/** main.ts's frame order: the anchor steps, the gates are fed, then Adaptive Degrade ticks and dynamic resolution takes the frame. A CPU-bound machine at the pixel floor, so both want to step down. */
function host(): Host {
  const anchor = new BlockAnchor();
  const step: AnchorStepInput = { gameStarted: true, mapView: false, x: 5 * B + 100, feetY: 0, z: 5 * B + 100 };
  const degMul = new DegMulController();
  const drGate = new AdaptiveGate();
  const dSteps: number[] = [], rSteps: number[] = [];
  const h: Host = {
    anchor, step, degMul, drGate, t: 0, yaw: 0, pitch: 0,
    dr: new DynamicResolution({ max: 1, min: 0.5, start: 0.5, maxDistanceSteps: 2, gate: drGate, onChange: () => rSteps.push(h.t) }),
    gates: attachAdaptiveGates(degMul, drGate),
    frame(turn, pitchRate = 0) {
      h.t += FRAME_MS; h.yaw += turn * FRAME_MS / 1000; h.pitch += pitchRate * FRAME_MS / 1000;
      stepDistanceAnchor(anchor, step);
      feedAdaptiveGates(h.gates, h.t, quat(h.yaw, h.pitch), anchor);
      const before = degMul.degMul;
      degMul.tick(4, true);
      if (degMul.degMul !== before) dSteps.push(h.t);
      h.dr.frame(h.t, true, 45);
    },
    run(ms, turn, pitchRate = 0) { for (const end = h.t + ms; h.t < end;) h.frame(turn, pitchRate); },
    degSteps: () => dSteps, drSteps: () => rSteps,
  };
  return h;
}

describe('the host feed drives both gates', () => {
  it('control: standing still with an anchor, both systems step once the proposal has held ADAPTIVE_HOLD_MS (not before)', () => {
    const h = host();
    h.run(ADAPTIVE_HOLD_MS - 200, 0);
    expect(h.degSteps()).toEqual([]);
    expect(h.drSteps()).toEqual([]);
    h.run(10_000, 0);
    expect(h.degSteps()[0]).toBeGreaterThanOrEqual(ADAPTIVE_HOLD_MS);
    expect(h.drSteps()[0]).toBeGreaterThanOrEqual(ADAPTIVE_HOLD_MS);
  });

  it('no anchor (the world is not up): both systems step at their first chance, as they did without a gate', () => {
    const h = host();
    h.step.gameStarted = false;
    h.run(4000, 90);
    expect(h.anchor.placed).toBe(false);
    expect(h.degSteps().length).toBeGreaterThanOrEqual(1);
    expect(h.degSteps()[0]).toBeLessThan(200);
    expect(h.drSteps().length).toBeGreaterThanOrEqual(1);
    expect(h.drSteps()[0]).toBeLessThan(3500);
  });

  it('Map View (the anchor suspended): both systems step at their first chance, turning', () => {
    const h = host();
    h.step.mapView = true;
    h.run(4000, 90);
    expect(h.anchor.placed && h.anchor.suspended).toBe(true);
    expect(h.degSteps()[0]).toBeLessThan(200);
    expect(h.drSteps()[0]).toBeLessThan(3500);
  });

  it('closing Map View gives the anchor back: the hold applies again (a turn then blocks a step it would have taken)', () => {
    const h = host();
    h.step.mapView = true;
    h.run(1000, 90); // Degrade steps at once; the first dynamic-resolution window has not come yet
    expect(h.degSteps().length).toBeGreaterThanOrEqual(1);
    expect(h.drSteps()).toEqual([]);
    h.step.mapView = false;
    h.run(8000, 90);
    expect(h.anchor.suspended).toBe(false);
    expect(h.drSteps()).toEqual([]);
  });

  it('turning the camera 20 s: neither system steps, whatever the pixel-floor CPU-bound machine wants', () => {
    const h = host();
    h.run(20_000, 90);
    expect(h.anchor.placed && !h.anchor.suspended).toBe(true);
    expect(h.degSteps()).toEqual([]);
    expect(h.drSteps()).toEqual([]);
  });

  it('pitch-only motion (looking up and down fast) is not a turn: both step after the hold', () => {
    const h = host();
    h.run(1000, 0, 60);
    for (let i = 0; i < 100; i++) h.run(200, 0, i % 2 ? 60 : -60); // pitch ramps up and down within +-12 deg
    expect(h.degSteps().length).toBeGreaterThanOrEqual(1);
    expect(h.drSteps().length).toBeGreaterThanOrEqual(1);
  });

  it('the character crossing into another block while the camera turns: both step once at the move; the turn then blocks the rest', () => {
    const h = host();
    h.run(3000, 90);
    expect(h.degSteps()).toEqual([]);
    h.step.x = 6 * B + 100; // 100 m into the next block: past the 48 m hysteresis, the anchor follows
    h.run(6000, 90);
    expect(h.anchor.bx).toBe(6);
    expect(h.degSteps().length).toBe(1);
    expect(h.drSteps().length).toBe(1);
    expect(h.degSteps()[0]).toBeLessThanOrEqual(3200);
  });

  it('attachAdaptiveGates hands the controller its own gate and returns it with the dynamic-resolution one', () => {
    const c = new DegMulController(), g = new AdaptiveGate();
    const gates = attachAdaptiveGates(c, g);
    expect(gates.length).toBe(2);
    expect(gates).toContain(g);
    expect(c.gate).not.toBeNull();
    expect(gates).toContain(c.gate);
  });
});
