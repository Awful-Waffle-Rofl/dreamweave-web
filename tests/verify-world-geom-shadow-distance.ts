/**
 * Shadow distance (the fix for "a building's shadow is cut off about halfway at 25-40 m"): what the cascade fit COVERS, on known inputs.
 *
 * The map is the bounding sphere of the view-frustum slice out to the reach; before the change that reach was 18 m (a 2048 map), so a house 25-40 m away fell half inside it and its shadow ended at the
 * map's hard edge. These tests build the FrameInput's view and projection by hand (the same builder as verify-world-geom-shadow-fit.ts), fit, and ask the fit's own map matrix where known
 * world points land: no source text is read. Every case is run against the legacy fit too, so the test fails if the shipped fit stops reaching what the old one missed.
 */
import { describe, expect, it } from 'vitest';
import {
  NearCascadeFit, SH_BIAS_REF_TEXEL_M, SH_CASTER_HEIGHT_M, SH_DEFAULT_FIT, SH_DEPTH_BIAS_M, SH_LEGACY_FIT, SH_NEAR_MAP_SIZE, SH_PULLBACK_M, SH_PULLBACK_MAX_M, SH_REACH_M, shadowPullback,
} from '@ac/world-geom/shadowFit.js';
import { allocPerFrame, describeAlloc } from './_harness/allocProbe.ts';
import { SHADOW_COVER_TERMS, shadowCoverPrepare, shadowWholeIn, shadowWholeInMap } from '../packages/acgl2/src/draw/ShadowCoverage.js';
import { ShadowRecord } from '@ac/world-geom/records/shadow.js';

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

const LENS = { fov: 60, aspect: 16 / 9, near: 0.1, far: 4000 };
const SUNS: number[][] = [[0.5, 0.55, 0.3], [-0.6, 0.35, 0.5], [0.2, 0.9, -0.1], [0.8, 0.25, -0.5]];

describe('shadow distance: the map holds the whole frustum slice out to the reach', () => {
  it('the four far corners and the four edge midpoints of the slice, at every yaw and sun, are inside the map and ', () => {
    for (const sun of SUNS) {
      for (let k = 0; k < 8; k++) {
        const pose: Pose = { ...LENS, pos: [43210.5 + k * 3.3, 28 + k, 9876.75 - k * 1.7], yaw: k * 0.8, pitch: -0.15 - k * 0.02 };
        const { view, proj } = matrices(pose);
        const fit = new NearCascadeFit();
        expect(fit.fit(view, proj, pose.pos, sun)).toBe(true);
        const th = Math.tan((LENS.fov * Math.PI) / 360), tw = th * LENS.aspect, d = SH_REACH_M;
        for (const [sx, sy] of [[1, 1], [-1, 1], [1, -1], [-1, -1], [0, 1], [0, -1], [1, 0], [-1, 0], [0, 0]]) {
          const c = inMap(fit, worldOf(view, sx * tw * d, sy * th * d, d));
          expect(covered(c), `sun ${sun} yaw ${pose.yaw} corner ${sx},${sy}: u ${c.u.toFixed(3)} v ${c.v.toFixed(3)} w ${c.w.toFixed(3)}`).toBe(true);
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
    for (const [x, depth] of [[20, 40], [-20, 40], [30, 45], [-30, 45]]) {
      const house = worldOf(view, x, -2, depth);
      expect(covered(inMap(legacy, house)), `legacy covers (${x}, ${depth})`).toBe(false);
      expect(covered(inMap(shipped, house)), `shipped covers (${x}, ${depth})`).toBe(true);
    }
  });

  it('the world size of a map texel at the default fit stays fine enough for a building edge, and the legacy fit was finer only because it reached so little', () => {
    const { view, proj } = matrices({ ...LENS, pos: [0, 0, 0], yaw: 0, pitch: 0 });
    const shipped = new NearCascadeFit(), legacy = new NearCascadeFit(SH_LEGACY_FIT);
    shipped.fit(view, proj, [0, 0, 0], SUNS[0]); legacy.fit(view, proj, [0, 0, 0], SUNS[0]);
    expect(shipped.size).toBe(SH_NEAR_MAP_SIZE);
    expect(shipped.texel).toBeLessThan(0.05); // under 5 cm per texel
    expect(legacy.texel).toBeLessThan(shipped.texel);
    expect(shipped.texel).toBeCloseTo((2 * shipped.radius) / shipped.size, 12);
  });

  it('the reach is clamped by the lens: a far plane inside the reach shrinks the slice, and the map still holds it', () => {
    const pose: Pose = { ...LENS, far: 30, pos: [5, 5, 5], yaw: 1, pitch: 0 };
    const { view, proj } = matrices(pose);
    const fit = new NearCascadeFit();
    fit.fit(view, proj, pose.pos, SUNS[0]);
    const th = Math.tan((LENS.fov * Math.PI) / 360), tw = th * LENS.aspect;
    expect(covered(inMap(fit, worldOf(view, tw * 30, th * 30, 30)))).toBe(true);
    expect(fit.centerDepth).toBeLessThanOrEqual(30 + 1e-9);
  });

  it('a larger reach does not change the texel snap: the centre still moves in whole texels', () => {
    const fit = new NearCascadeFit();
    for (let i = 0; i < 6; i++) {
      const pose: Pose = { ...LENS, pos: [43200 + i * 0.137, 10 + i * 0.05, 9870 - i * 0.311], yaw: i * 0.29, pitch: -0.2 };
      const { view, proj } = matrices(pose);
      fit.fit(view, proj, pose.pos, [0.4, 0.7, -0.3]);
      for (const axis of [fit.r, fit.u]) {
        const a = fit.anchor; // whole texels of the grid, which is anchored at a world point near the view
        const q = ((fit.center[0] - a[0]) * axis[0] + (fit.center[1] - a[1]) * axis[1] + (fit.center[2] - a[2]) * axis[2]) / fit.texel;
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

  it('the new per-frame pieces allocate nothing: shadowPullback and the whole-object test on arrays (0 bytes a frame; the pass loop itself is pinned in verify-acgl2-shadow-whole-objects.ts)', () => {
    const fit = new NearCascadeFit();
    const { view, proj } = matrices({ ...LENS, pos: [43210.5, 28, 9876.75], yaw: 0.7, pitch: -0.2 });
    fit.fit(view, proj, [43210.5, 28, 9876.75], [0.3, 0.8, 0.2]);
    const sink = new Float64Array(2); // a captured `let` holding a fraction would itself box a number per store, and the probe would measure the test
    let i = 0;
    const pull = (): void => { sink[0] += shadowPullback(0.05 + (i++ % 90) * 0.01, SH_CASTER_HEIGHT_M); };
    pull();
    const a = allocPerFrame(pull, {});
    expect(Math.abs(a.bytesPerFrame), describeAlloc(a)).toBeLessThan(1);
    const N = 64, X = new Float64Array(N), Y = new Float64Array(N), Z = new Float64Array(N), R = new Float32Array(N).fill(8), H = new Float32Array(N).fill(6);
    for (let k = 0; k < N; k++) { X[k] = fit.center[0] + (k - 32); Y[k] = fit.center[1]; Z[k] = fit.center[2]; }
    const terms = new Float64Array(SHADOW_COVER_TERMS);
    const whole = (): void => { shadowCoverPrepare(fit.map, terms); for (let k = 0; k < N; k++) if (shadowWholeIn(terms, X, Y, Z, R, H, k)) sink[1]++; };
    whole();
    const b = allocPerFrame(whole, {});
    expect(Math.abs(b.bytesPerFrame), describeAlloc(b)).toBeLessThan(1);
    expect(sink[1]).toBeGreaterThan(0);
    expect(shadowWholeInMap(fit.map, fit.center[0], fit.center[1], fit.center[2], 8, 6)).toBe(true); // the loose-number form answers as the array form does
  });

  it('the fit allocates no more than before the change (the legacy fit is the baseline: readProjLens boxes 16 bytes a call on a finite far plane, measured on node 22, in the code this branch started from)', () => {
    const pose: Pose = { ...LENS, pos: [43210.5, 28, 9876.75], yaw: 0.7, pitch: -0.2 };
    const { view, proj } = matrices(pose);
    const sun = new Float64Array([0.3, 0.8, 0.2]);
    const bytes = (fit: NearCascadeFit): number => { const step = (): void => { fit.fit(view, proj, pose.pos, sun); }; step(); return allocPerFrame(step, {}).bytesPerFrame; };
    const legacy = bytes(new NearCascadeFit(SH_LEGACY_FIT)), shipped = bytes(new NearCascadeFit());
    expect(shipped).toBeLessThanOrEqual(legacy + 1);
  });
});

describe('F1: a building facing the sun keeps its whole shadow (the depth range reaches past the centre by the pullback again)', () => {
  /** A camera at ground + 1.8 m looking along `yaw`; a 10 m building 10 m ahead (sphere radius 8 about its base), a sun at `el` degrees whose azimuth is `az` degrees from the view's. */
  function wholeAhead(el: number, az: number, yaw: number, height = 10, ahead = 10): boolean {
    const pos = [43210.5, 28, 9876.75];
    const { view, proj } = matrices({ ...LENS, pos, yaw, pitch: 0 });
    const f = [-view[2], -view[6], -view[10]];
    const fl = Math.hypot(f[0], f[2]);
    const fx = f[0] / fl, fz = f[2] / fl;
    const a = (az * Math.PI) / 180, e = (el * Math.PI) / 180;
    const sun = [Math.cos(e) * (fx * Math.cos(a) - fz * Math.sin(a)), Math.sin(e), Math.cos(e) * (fx * Math.sin(a) + fz * Math.cos(a))];
    const fit = new NearCascadeFit();
    expect(fit.fit(view, proj, pos, sun)).toBe(true);
    return shadowWholeInMap(fit.map, pos[0] + fx * ahead, pos[1] - 1.8, pos[2] + fz * ahead, height * 0.8, height);
  }

  it('a 10 m building 10 m ahead is whole at 15, 30 and 45 degrees of sun, with the sun in front of and behind the view, at several yaws', () => {
    for (const el of [15, 30, 45]) for (const az of [0, 180]) for (const yaw of [0, 0.7, 1.9, 3.1, 4.4]) expect(wholeAhead(el, az, yaw), `sun ${el} deg, azimuth ${az}, yaw ${yaw}`).toBe(true);
  });

  it('the depth range is the pullback past the centre as well as before it (2 * half + pullback + tail), the legacy range is unchanged', () => {
    const { view, proj } = matrices({ ...LENS, pos: [43210.5, 28, 9876.75], yaw: 0.4, pitch: -0.1 });
    for (const sun of [[0.9, 0.26, 0.3], [0.3, 0.8, 0.2]]) {
      const grown = new NearCascadeFit(), legacy = new NearCascadeFit(SH_LEGACY_FIT);
      grown.fit(view, proj, [43210.5, 28, 9876.75], sun); legacy.fit(view, proj, [43210.5, 28, 9876.75], sun);
      expect(grown.depthRange).toBeCloseTo(2 * grown.radius + 2 * grown.pullback, 6);
      expect(legacy.depthRange).toBeCloseTo(2 * legacy.radius + SH_PULLBACK_M, 6);
    }
  });
});

describe('F4: the depth bias follows the texel', () => {
  it('the default fit publishes SH_DEPTH_BIAS_M scaled by texel / the reference texel over the depth range; the legacy fit keeps the constant', () => {
    const { view, proj } = matrices({ ...LENS, pos: [43210.5, 28, 9876.75], yaw: 0.4, pitch: -0.1 });
    const grown = new NearCascadeFit({ softM: 0 }), legacy = new NearCascadeFit(SH_LEGACY_FIT); // softM 0: the texel rule alone (the soft filter's own extra bias is in verify-acgl2-shadow-soft.ts)
    const a = new ShadowRecord(), b = new ShadowRecord();
    grown.fit(view, proj, [43210.5, 28, 9876.75], [0.3, 0.4, 0.2]); grown.publishMap(a, 1);
    legacy.fit(view, proj, [43210.5, 28, 9876.75], [0.3, 0.4, 0.2]); legacy.publishMap(b, 1);
    expect(a.bias).toBeCloseTo((SH_DEPTH_BIAS_M * (grown.texel / SH_BIAS_REF_TEXEL_M)) / grown.depthRange, 12);
    expect(b.bias).toBeCloseTo(SH_DEPTH_BIAS_M / legacy.depthRange, 12);
    expect(a.bias * grown.depthRange).toBeGreaterThan(SH_DEPTH_BIAS_M); // in metres the grown fit's bias is larger than the legacy one's: its texel is coarser than the reference
  });

  it('wide fields of view grow the texel (the slice sphere widens with the lens): the bias grows with it, never staying at the narrow-lens value', () => {
    const texelBias = (fov: number): number => {
      const { view, proj } = matrices({ ...LENS, fov, pos: [43210.5, 28, 9876.75], yaw: 0, pitch: 0 });
      const f = new NearCascadeFit(), r = new ShadowRecord();
      f.fit(view, proj, [43210.5, 28, 9876.75], [0.3, 0.6, 0.2]); f.publishMap(r, 1);
      return r.bias * f.depthRange;
    };
    expect(texelBias(100)).toBeGreaterThan(texelBias(40));
  });
});

describe('F5: the fit follows a smaller map', () => {
  it('with sizeCap the texel, snap and published size use the cap, and without it the wanted size', () => {
    const { view, proj } = matrices({ ...LENS, pos: [43210.5, 28, 9876.75], yaw: 0.4, pitch: -0.1 });
    const f = new NearCascadeFit();
    f.fit(view, proj, [43210.5, 28, 9876.75], [0.3, 0.6, 0.2]);
    const full = f.texel;
    f.sizeCap = 2048;
    f.fit(view, proj, [43210.5, 28, 9876.75], [0.3, 0.6, 0.2]);
    const r = new ShadowRecord(); f.publishMap(r, 1);
    expect(f.texel).toBeCloseTo(full * (SH_NEAR_MAP_SIZE / 2048), 9);
    expect(r.size).toBe(2048);
  });
});
