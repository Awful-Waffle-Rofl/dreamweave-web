/**
 * Enhanced Graphics far haze, fog reach math (dreamweave/gfx/haze/fogReach): the per-tier fog end, how far the
 * loaded terrain actually reaches, the scaled fog start, the camera far plane, the eased fog end and the shared far state.
 */
import { describe, expect, it } from 'vitest';
import { FogEase, HAZE_FOG_TARGET_M, MARGIN_M, effectiveFogEnd, farPlaneFor, farState, scaledFogNear } from '../packages/renderer/src/dreamweave/gfx/haze/fogReach.js';

describe('fog reach math', () => {
  it('pins the tier targets and margin', () => {
    expect(HAZE_FOG_TARGET_M).toEqual({ low: 3000, medium: 4500, high: 6000 });
    expect(MARGIN_M).toBe(192);
  });
  it.each([
    [3000, 8, null, 2400],
    [6000, 15, 6384, 6000],
    [6000, 15, null, 2688],
    [6000, 25, null, 4608],
    [4500, 3, null, 2400],
  ])('effectiveFogEnd target %i, draw distance %i, ring %s -> %i', (target, drawDistanceBlocks, ringOuterM, expected) => {
    expect(effectiveFogEnd({ retailFar: 2400, target, drawDistanceBlocks, ringOuterM })).toBe(expected);
  });
  it('ring edge has no retail floor: ring 2000 -> 1808', () => {
    expect(effectiveFogEnd({ retailFar: 2400, target: 6000, drawDistanceBlocks: 15, ringOuterM: 2000 })).toBe(1808);
  });
  it('retail-floor ruling: without a ring, haze never shortens the retail fog', () => {
    expect(effectiveFogEnd({ retailFar: 4000, target: 3000, drawDistanceBlocks: 25, ringOuterM: null })).toBe(4000);
  });
  it('scales the fog start with the fog end', () => {
    expect(scaledFogNear(150, 2400, 6000)).toBe(375);
  });
  it('keeps the far plane at least 4000 and past the fog end', () => {
    expect(farPlaneFor(2400)).toBe(4000);
    expect(farPlaneFor(6000)).toBe(6192);
  });
  it('FogEase moves linearly and clamps at the target', () => {
    const e = new FogEase(1.0);
    e.snap(2400);
    e.set(6000);
    expect(e.step(0.5)).toBe(4200);
    expect(e.step(0.6)).toBe(6000);
    expect(e.value).toBe(6000);
  });
  it('FogEase ignores dt of 0, negative or NaN', () => {
    for (const dt of [0, -0.1, NaN]) {
      const e = new FogEase(1.0);
      e.snap(2400);
      e.set(6000);
      expect(e.step(dt)).toBe(2400);
    }
  });
  it('FogEase with seconds 0 jumps to the target', () => {
    const e = new FogEase(0);
    e.set(6000);
    expect(e.step(0.1)).toBe(6000);
  });
  it('FogEase eases from 2400 on a first set without snap', () => {
    const e = new FogEase(1.0);
    e.set(6000);
    expect(e.step(0.5)).toBe(4200);
  });
  it('farState starts with no ring and the retail Sunny fog end', () => {
    expect(farState).toEqual({ ringOuterM: null, fogEndM: 2400 });
  });
});
