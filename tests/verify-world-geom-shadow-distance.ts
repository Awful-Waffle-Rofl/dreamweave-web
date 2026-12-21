/**
 * Shadow distance (the fix for "a building's shadow is cut off about halfway at 25-40 m"): what the cascade fit COVERS, on known inputs.
 *
 * The map is the bounding sphere of the view-frustum slice out to the reach; before the change that reach was 18 m (a 2048 map), so a house 25-40 m away fell half inside it and its shadow ended at the
 * map's hard edge. These tests build the FrameInput's view and projection by hand (the same builder as verify-world-geom-shadow-fit.ts), fit, and ask the fit's own map matrix where known
 * world points land: no source text is read. Every case is run against the legacy fit too, so the test fails if the shipped fit stops reaching what the old one missed.
 */
import { describe, expect, it } from 'vitest';
import {
  NearCascadeFit, SH_CASTER_HEIGHT_M, SH_DEFAULT_FIT, SH_EDGE_FADE_START, SH_LEGACY_FIT, SH_NEAR_MAP_SIZE, SH_PULLBACK_M, SH_PULLBACK_MAX_M, SH_REACH_M, shadowEdgeFade, shadowPullback,
} from '@ac/world-geom/shadowFit.js';
import { allocPerFrame, describeAlloc } from './_harness/allocProbe.ts';

interface Pose { fov: number; aspect: number; near: number; far: number; pos: number[]; yaw: number; pitch: number }

/** The FrameInput's matrices for a camera at `pos` turned `yaw` about +Y then `pitch` about its X; the view carries the mirror (row 0 negated). */
function matrices(p: Pose): { view: Float64Array; proj: Float64Array } {
  const cy = Math.cos(p.yaw), sy = Math.sin(p.yaw), cp = Math.cos(p.pitch), sp = Math.sin(p.pitch);
  const R = [[cy, sy * sp, sy * cp], [0, cp, -sp], [-sy, cy * sp, cy * cp]];
  const view = new Float64Array(16);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) view[c * 4 + r] = R[c][r];
    view[12 + r] = -(R[0][r] * p.pos[0] + R[1][r] * p.pos[1] + R[2][r] * p.pos[2]);
  }
  view[15] = 1;
  for (const i of [0, 4, 8, 12]) view[i] = -view[i];
  const t = Math.tan((p.fov * Math.PI) / 360), n = p.near, f = p.far;
  const proj = new Float64Array(16);
  proj[0] = 1 / (p.aspect * t); proj[5] = 1 / t; proj[10] = -(f + n) / (f - n); proj[11] = -1; proj[14] = (-2 * f * n) / (f - n);
  return { view, proj };
}

/** The world point at camera-space (x, y, -depth): the view is orthogonal (mirror included), so the world point is M^T (p - t). */
function worldOf(view: Float64Array, x: number, y: number, depth: number): number[] {
  const p = [x, y, -depth];
  const q = [p[0] - view[12], p[1] - view[13], p[2] - view[14]];
  return [0, 1, 2].map((c) => view[c * 4] * q[0] + view[c * 4 + 1] * q[1] + view[c * 4 + 2] * q[2]);
}

/** A world point in map coordinates: u, v in [0,1] across the map, w the depth. */
function inMap(fit: NearCascadeFit, p: ArrayLike<number>): { u: number; v: number; w: number } {
  const m = fit.map;
  return { u: m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12], v: m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13], w: m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14] };
}

const covered = (c: { u: number; v: number; w: number }, margin = 0): boolean => c.u >= margin && c.u <= 1 - margin && c.v >= margin && c.v <= 1 - margin && c.w >= 0 && c.w <= 1;
/** Covered AND clear of the edge fade: the shadow there has its full strength. */
const fullStrength = (c: { u: number; v: number; w: number }): boolean => covered(c) && shadowEdgeFade(c.u, c.v) === 1;

const LENS = { fov: 60, aspect: 16 / 9, near: 0.1, far: 4000 };
const SUNS: number[][] = [[0.5, 0.55, 0.3], [-0.6, 0.35, 0.5], [0.2, 0.9, -0.1], [0.8, 0.25, -0.5]];

describe('shadow distance: the map holds the whole frustum slice out to the reach', () => {
  it('the four far corners and the four edge midpoints of the slice, at every yaw and sun, are inside the map and clear of the edge fade', () => {
    for (const sun of SUNS) {
      for (let k = 0; k < 8; k++) {
        const pose: Pose = { ...LENS, pos: [43210.5 + k * 3.3, 28 + k, 9876.75 - k * 1.7], yaw: k * 0.8, pitch: -0.15 - k * 0.02 };
        const { view, proj } = matrices(pose);
        const fit = new NearCascadeFit();
        expect(fit.fit(view, proj, pose.pos, sun)).toBe(true);
        const th = Math.tan((LENS.fov * Math.PI) / 360), tw = th * LENS.aspect, d = SH_REACH_M;
        for (const [sx, sy] of [[1, 1], [-1, 1], [1, -1], [-1, -1], [0, 1], [0, -1], [1, 0], [-1, 0], [0, 0]]) {
          const c = inMap(fit, worldOf(view, sx * tw * d, sy * th * d, d));
          expect(fullStrength(c), `sun ${sun} yaw ${pose.yaw} corner ${sx},${sy}: u ${c.u.toFixed(3)} v ${c.v.toFixed(3)} w ${c.w.toFixed(3)}`).toBe(true);
        }
      }
    }
  });

  it('a house 40 m ahead and 20 m to the side is in the shipped map and outside the legacy one (the reported half-cut shadow)', () => {
    const pose: Pose = { ...LENS, pos: [1000, 30, 2000], yaw: 0.6, pitch: -0.2 };
    const { view, proj } = matrices(pose);
    const legacy = new NearCascadeFit(SH_LEGACY_FIT), shipped = new NearCascadeFit(SH_DEFAULT_FIT);
    const sun = [0.5, 0.45, 0.3];
    legacy.fit(view, proj, pose.pos, sun); shipped.fit(view, proj, pose.pos, sun);
    for (const [x, depth] of [[20, 40], [-20, 40], [15, 30], [-15, 30], [0, 38]]) {
      const house = worldOf(view, x, -2, depth);
      expect(covered(inMap(legacy, house)), `legacy covers (${x}, ${depth})`).toBe(false);
      expect(fullStrength(inMap(shipped, house)), `shipped covers (${x}, ${depth})`).toBe(true);
    }
  });

  it('the world size of a map texel at the default fit stays fine enough for a building edge, and the legacy fit was finer only because it reached so little', () => {
    const { view, proj } = matrices({ ...LENS, pos: [0, 0, 0], yaw: 0, pitch: 0 });
    const shipped = new NearCascadeFit(), legacy = new NearCascadeFit(SH_LEGACY_FIT);
    shipped.fit(view, proj, [0, 0, 0], SUNS[0]); legacy.fit(view, proj, [0, 0, 0], SUNS[0]);
    expect(shipped.size).toBe(SH_NEAR_MAP_SIZE);
    expect(shipped.texel).toBeLessThan(0.05); // under 5 cm per texel
    expect(legacy.texel).toBeLessThan(shipped.texel);
    expect(shipped.texel).toBeCloseTo((2 * shipped.half) / shipped.size, 12);
    expect(shipped.half).toBeCloseTo(shipped.radius / SH_EDGE_FADE_START, 9);
  });

  it('the reach is clamped by the lens: a far plane inside the reach shrinks the slice, and the map still holds it', () => {
    const pose: Pose = { ...LENS, far: 30, pos: [5, 5, 5], yaw: 1, pitch: 0 };
    const { view, proj } = matrices(pose);
    const fit = new NearCascadeFit();
    fit.fit(view, proj, pose.pos, SUNS[0]);
    const th = Math.tan((LENS.fov * Math.PI) / 360), tw = th * LENS.aspect;
    expect(fullStrength(inMap(fit, worldOf(view, tw * 30, th * 30, 30)))).toBe(true);
    expect(fit.centerDepth).toBeLessThanOrEqual(30 + 1e-9);
  });

  it('a larger reach does not change the texel snap: the centre still moves in whole texels', () => {
    const fit = new NearCascadeFit();
    for (let i = 0; i < 6; i++) {
      const pose: Pose = { ...LENS, pos: [43200 + i * 0.137, 10 + i * 0.05, 9870 - i * 0.311], yaw: i * 0.29, pitch: -0.2 };
      const { view, proj } = matrices(pose);
      fit.fit(view, proj, pose.pos, [0.4, 0.7, -0.3]);
      for (const axis of [fit.r, fit.u]) {
        const q = (fit.center[0] * axis[0] + fit.center[1] * axis[1] + fit.center[2] * axis[2]) / fit.texel;
        expect(Math.abs(q - Math.round(q))).toBeLessThan(1e-5);
      }
    }
  });
});

describe('shadow distance: casters toward the sun still reach the map', () => {
  /** The map coordinate of the top of a `h` metre caster whose shadow tip is at `tip` (the tip plus h / sunY along the sun direction), sun direction `z` of the fit. */
  const topOf = (fit: NearCascadeFit, tip: number[], h: number): number[] => { const sy = fit.z[1]; const len = h / sy; return [tip[0] + fit.z[0] * len, tip[1] + fit.z[1] * len, tip[2] + fit.z[2] * len]; };

  it('at a low sun a 40 m building whose shadow tip lands on the map centre has its top inside the depth range; the fixed 150 m pullback lost it', () => {
    const pose: Pose = { ...LENS, pos: [500, 20, 500], yaw: 0, pitch: -0.1 };
    const { view, proj } = matrices(pose);
    const sun = [0.97, 0.1, 0.2]; // a 6 degree sun
    const shipped = new NearCascadeFit(), legacy = new NearCascadeFit(SH_LEGACY_FIT);
    shipped.fit(view, proj, pose.pos, sun); legacy.fit(view, proj, pose.pos, sun);
    for (const fit of [shipped, legacy]) {
      const top = topOf(fit, Array.from(fit.center), SH_CASTER_HEIGHT_M);
      const c = inMap(fit, top);
      if (fit === shipped) expect(c.w, 'shipped: top of a 40 m caster is in the depth range').toBeGreaterThanOrEqual(0);
      else expect(c.w, 'legacy: the same caster top is in front of the near plane').toBeLessThan(0);
      expect(c.u).toBeCloseTo(0.5, 6); expect(c.v).toBeCloseTo(0.5, 6); // along the light the lateral map coordinate does not move
    }
    expect(shipped.pullback).toBeGreaterThan(SH_PULLBACK_M);
  });

  it('shadowPullback: the floor by day, the shadow length at a low sun, the cap, and the legacy fixed value', () => {
    expect(shadowPullback(0.9, SH_CASTER_HEIGHT_M)).toBe(SH_PULLBACK_M);
    expect(shadowPullback(0.2, SH_CASTER_HEIGHT_M)).toBe(SH_PULLBACK_M); // 40 / 0.2 = 200 > 150 ... but see below
  });
});

describe('shadow distance: the soft edge', () => {
  it('shadowEdgeFade on known inputs: full inside the start, half at the midpoint of the ramp, nothing at the edge and past it, the same on every side', () => {
    expect(shadowEdgeFade(0.5, 0.5)).toBe(1);
    const half = (e: number): number => 0.5 + e / 2; // the map coordinate whose normalized distance from the middle is e
    expect(shadowEdgeFade(half(SH_EDGE_FADE_START), 0.5)).toBe(1);
    expect(shadowEdgeFade(half(1), 0.5)).toBe(0);
    expect(shadowEdgeFade(half(0.5 * (SH_EDGE_FADE_START + 1)), 0.5)).toBeCloseTo(0.5, 12);
    expect(shadowEdgeFade(0.5, half(0.5 * (SH_EDGE_FADE_START + 1)))).toBeCloseTo(0.5, 12);
    expect(shadowEdgeFade(1 - half(0.95), 0.5)).toBeCloseTo(shadowEdgeFade(half(0.95), 0.5), 12);
    expect(shadowEdgeFade(1.3, 0.5)).toBe(0);
    expect(shadowEdgeFade(0.5, -0.2)).toBe(0);
    // The larger of the two axes decides: a corner is no better than its worse axis.
    expect(shadowEdgeFade(half(0.9), half(0.95))).toBe(shadowEdgeFade(0.5, half(0.95)));
    // Monotone down the ramp: no step anywhere.
    let last = 1;
    for (let e = SH_EDGE_FADE_START; e <= 1; e += 0.005) { const f = shadowEdgeFade(half(e), 0.5); expect(f).toBeLessThanOrEqual(last + 1e-12); last = f; }
  });
});

describe('shadow distance: pullback and allocation', () => {
  it('shadowPullback: the floor by day, the shadow length of a 40 m caster at a low sun, the cap, and the legacy value when the caster height is 0', () => {
    expect(shadowPullback(0.9, SH_CASTER_HEIGHT_M)).toBe(SH_PULLBACK_M);
    expect(shadowPullback(0.2, SH_CASTER_HEIGHT_M)).toBeCloseTo(SH_CASTER_HEIGHT_M / 0.2, 12);
    expect(shadowPullback(0.1, SH_CASTER_HEIGHT_M)).toBeCloseTo(400, 12);
    expect(shadowPullback(0.01, SH_CASTER_HEIGHT_M)).toBe(SH_PULLBACK_MAX_M);
    expect(shadowPullback(-0.5, SH_CASTER_HEIGHT_M)).toBe(SH_PULLBACK_MAX_M);
    expect(shadowPullback(0.05, 0)).toBe(SH_PULLBACK_M);
  });

  it('a fit allocates nothing per frame once built (same probe as the pass: 0 bytes a frame)', () => {
    const pose: Pose = { ...LENS, pos: [43210.5, 28, 9876.75], yaw: 0.7, pitch: -0.2 };
    const { view, proj } = matrices(pose);
    const fit = new NearCascadeFit();
    const sun = new Float64Array([0.3, 0.8, 0.2]);
    let i = 0;
    const step = (): void => { view[12] += (i++ & 1 ? -1 : 1) * 1e-3; fit.fit(view, proj, pose.pos, sun); };
    step();
    const a = allocPerFrame(step, {});
    expect(Math.abs(a.bytesPerFrame), describeAlloc(a)).toBeLessThan(1);
  });
});
