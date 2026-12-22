/**
 * Distance rule P8, the fit half: the sun-shadow map is fitted to the part of the view that lies within 64 + 5 m of the CHARACTER (world-geom `charRegionSphere`, `NearCascadeFit.fit`'s `char` argument), not to
 * the camera's 64 m slice. The chase camera sits on a boom up to 10 m behind the character, so the camera slice reached only ~54 m past the character and moved with the boom.
 *
 *   1. a yaw sweep (character fixed, camera on a 2.9 m and a 10 m boom, 0..355 degrees in 5 degree steps, three suns): the fitted radius and texel never change, so the map's density does not depend on which way the player faces;
 *   2. the map holds every point of the view that is within 69 m of the character, at every yaw (and a deliberately too-short region does not: the control that the check can fail);
 *   3. the numbers against the camera slice (texel and radius at both booms) and a frame with no anchor: the camera slice exactly as before;
 *   4. the host: the anchor present and not suspended fits the region, Map View (suspended) and an unplaced anchor keep the camera slice;
 *   5. no more allocation than the camera-slice fit.
 */
import { describe, expect, it } from 'vitest';
import { NearCascadeFit, SH_CASTER_BAND_M, SH_REACH_M, SH_REGION_STEP_M, sliceSphere, charRegionSphere, type RegionQuery } from '@ac/world-geom/shadowFit.js';
import { ShadowRecord } from '@ac/world-geom/records/shadow.js';
import { BlockAnchor, stepDistanceAnchor } from '@ac/world-geom/distanceAnchor.js';
import { SHADOW_CASTER_IN_M, SHADOW_CASTER_OUT_M } from '../packages/acgl2/src/draw/ShadowCoverage.js';
import { ShadowHost } from '../packages/renderer/src/dreamweave/acgl2/shadowHost.ts';
import type { GfxFrameContext } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.ts';
import { NO_EFFECTS } from '../packages/renderer/src/dreamweave/gfx/contract.ts';
import { NULL_ENV } from '../packages/renderer/src/dreamweave/gfx/env.ts';
import { createSkyLightsRecord, setSunDir } from '@ac/world-geom/records/skyLight.js';
import { chaseCam, type Cam } from './_harness/chaseCam.ts';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';

const LENS = { fov: 60, aspect: 16 / 9, near: 0.1, far: 4000 };
const CHAR = [43210.5, 30, 9876.75];
const SUNS: number[][] = [[0.5, 0.55, 0.3], [-0.6, 0.35, 0.5], [0.2, 0.9, -0.1]];
const RANGE = SH_REACH_M + SH_CASTER_BAND_M;
const chase = (yawDeg: number, boom: number, lens = LENS): Cam => chaseCam(CHAR, yawDeg, boom, lens);
const dot = (a: number[], b: number[]): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = (v: number[]): number[] => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };

/** World points of the view within `range` of the character: rays across the view (including the edges), steps from 0.5 m out to where each ray leaves the ball. Computed from the camera's own basis, not from the fit. */
function regionPoints(c: Cam, range: number): number[][] {
  const out: number[][] = [];
  const q = [CHAR[0] - c.pos[0], CHAR[1] - c.pos[1], CHAR[2] - c.pos[2]];
  const qq = dot(q, q);
  for (let i = 0; i <= 20; i++) {
    for (let j = 0; j <= 20; j++) {
      const sx = (-1 + i / 10) * c.tx, sy = (-1 + j / 10) * c.ty;
      const d = norm([c.f[0] + c.r[0] * sx + c.u[0] * sy, c.f[1] + c.r[1] * sx + c.u[1] * sy, c.f[2] + c.r[2] * sx + c.u[2] * sy]);
      const b = dot(d, q), disc = b * b - qq + range * range;
      if (disc < 0) continue;
      const tMax = b + Math.sqrt(disc);
      if (tMax <= 0.5) continue;
      for (let s = 0; s <= 8; s++) { const t = 0.5 + ((tMax - 0.5) * s) / 8; out.push([c.pos[0] + d[0] * t, c.pos[1] + d[1] * t, c.pos[2] + d[2] * t]); }
    }
  }
  return out;
}

const inMap = (m: ArrayLike<number>, p: number[]): { u: number; v: number; w: number } => ({
  u: m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12], v: m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13], w: m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
});
const covered = (c: { u: number; v: number; w: number }): boolean => c.u >= 0 && c.u <= 1 && c.v >= 0 && c.v <= 1 && c.w >= 0 && c.w <= 1;

function fitAt(yaw: number, boom: number, sun: number[], char: number[] | null, opts: Partial<ConstructorParameters<typeof NearCascadeFit>[0]> = {}): NearCascadeFit {
  const cam = chase(yaw, boom);
  const fit = new NearCascadeFit(opts);
  expect(fit.fit(cam.view, cam.proj, cam.pos, sun, char)).toBe(true);
  return fit;
}

describe('the numbers the fit and the casters share', () => {
  it('the caster band is 64 in, 69 out in both packages, and the anchored fit reaches the out distance', () => {
    expect([SHADOW_CASTER_IN_M, SHADOW_CASTER_OUT_M]).toEqual([SH_REACH_M, SH_REACH_M + SH_CASTER_BAND_M]);
    expect(RANGE).toBe(69);
  });
});

describe('the anchored fit does not depend on the yaw', () => {
  for (const boom of [2.9, 10]) {
    it(`boom ${boom} m: radius, texel, depth range and the centre's offset from the character are the same at every yaw and sun`, () => {
      for (const sun of SUNS) {
        const ref = fitAt(0, boom, sun, CHAR);
        expect(ref.anchored).toBe(true);
        for (let yaw = 0; yaw < 360; yaw += 5) {
          const f = fitAt(yaw, boom, sun, CHAR);
          expect(f.anchored, `yaw ${yaw}`).toBe(true);
          expect(f.radius, `radius at yaw ${yaw}`).toBe(ref.radius);
          expect(f.texel, `texel at yaw ${yaw}`).toBe(ref.texel);
          expect(f.depthRange, `depth range at yaw ${yaw}`).toBe(ref.depthRange);
          // The centre's horizontal distance from the character: the region rotates about the character, to within the texel snap.
          const dc = Math.hypot(f.center[0] - CHAR[0], f.center[2] - CHAR[2]), dr = Math.hypot(ref.center[0] - CHAR[0], ref.center[2] - CHAR[2]);
          expect(Math.abs(dc - dr), `centre distance at yaw ${yaw}`).toBeLessThan(2 * f.texel);
        }
      }
    });

    it(`boom ${boom} m: the map holds every point of the view within 69 m of the character, at every yaw and sun`, () => {
      let tested = 0;
      for (const sun of SUNS) {
        for (let yaw = 0; yaw < 360; yaw += 5) {
          const cam = chase(yaw, boom);
          const fit = fitAt(yaw, boom, sun, CHAR);
          for (const p of regionPoints(cam, RANGE)) { tested++; expect(covered(inMap(fit.map, p)), `yaw ${yaw}, point ${p.map((v) => v.toFixed(1)).join(',')}`).toBe(true); }
        }
      }
      expect(tested).toBeGreaterThan(100_000); // the check looked at a real number of points
    });
  }

  it('control: a region reaching only 40 m does NOT hold the 69 m points, so the coverage check above can fail', () => {
    const cam = chase(0, 10);
    const fit = fitAt(0, 10, SUNS[0], CHAR, { reachM: 35 - SH_CASTER_BAND_M });
    expect(fit.anchored).toBe(true);
    const missed = regionPoints(cam, RANGE).filter((p) => !covered(inMap(fit.map, p))).length;
    expect(missed).toBeGreaterThan(100);
  });
});

describe('what the character region costs against the camera slice', () => {
  it('the texel is no coarser than the camera slice at a 2.9 m and a 10 m boom (and the radius, texel and slice are reported)', () => {
    const rows: string[] = [];
    for (const lens of [LENS, { fov: 75, aspect: 21 / 9, near: 0.1, far: 4000 }]) {
      for (const boom of [2.9, 10]) {
        const cam = chase(0, boom, lens);
        const old = new NearCascadeFit(); expect(old.fit(cam.view, cam.proj, cam.pos, SUNS[0])).toBe(true);
        const nu = new NearCascadeFit(); expect(nu.fit(cam.view, cam.proj, cam.pos, SUNS[0], CHAR)).toBe(true);
        rows.push(`fov ${lens.fov} aspect ${lens.aspect.toFixed(2)} boom ${boom}: camera slice radius ${old.radius.toFixed(2)} m texel ${(old.texel * 100).toFixed(2)} cm | character region radius ${nu.radius.toFixed(2)} m texel ${(nu.texel * 100).toFixed(2)} cm (${((nu.texel / old.texel - 1) * 100).toFixed(1)}%)`);
        expect(nu.texel).toBeLessThanOrEqual(old.texel);
        expect(nu.radius).toBeGreaterThan(30); // a sphere that holds a 69 m ball's frustum part is not tiny
      }
    }
    console.log(`[shadow-fit numbers]\n${rows.join('\n')}`);
  });

  it('a boom change moves the radius only by the region itself (a longer boom puts the camera farther back, so the region is longer)', () => {
    const r29 = fitAt(0, 2.9, SUNS[0], CHAR).radius, r10 = fitAt(0, 10, SUNS[0], CHAR).radius;
    expect(r10).toBeGreaterThanOrEqual(r29);
    expect(r10 - r29).toBeLessThan(15);
  });

  it('the radius is a multiple of the step, so a small pitch change does not change the texel', () => {
    const f = fitAt(40, 10, SUNS[0], CHAR);
    expect(f.radius / SH_REGION_STEP_M).toBeCloseTo(Math.round(f.radius / SH_REGION_STEP_M), 9);
  });
});

describe('no anchor: the camera slice exactly as before', () => {
  it('a null, missing or non-finite character gives the slice sphere of the lens, anchored false', () => {
    const cam = chase(33, 10);
    const base = new NearCascadeFit(); expect(base.fit(cam.view, cam.proj, cam.pos, SUNS[0])).toBe(true);
    const ts = LENS.fov, t = Math.tan((ts * Math.PI) / 360);
    const sp = sliceSphere(t * t * (1 + LENS.aspect * LENS.aspect), LENS.near, SH_REACH_M, { centerDepth: 0, radius: 0 });
    expect(base.anchored).toBe(false);
    expect(base.radius).toBeCloseTo(sp.radius, 6);
    expect(base.centerDepth).toBeCloseTo(sp.centerDepth, 6);
    for (const char of [null, [NaN, 0, 0]]) {
      const f = new NearCascadeFit(); expect(f.fit(cam.view, cam.proj, cam.pos, SUNS[0], char)).toBe(true);
      expect(f.anchored).toBe(false);
      expect(Array.from(f.map)).toEqual(Array.from(base.map));
    }
  });

  it('a character the view cannot see at all (the ball is behind the camera) falls back to the slice', () => {
    const cam = chase(0, 10);
    const far = [CHAR[0] - cam.f[0] * 500, CHAR[1], CHAR[2] - cam.f[2] * 500];
    const f = new NearCascadeFit(); expect(f.fit(cam.view, cam.proj, cam.pos, SUNS[0], far)).toBe(true);
    expect(f.anchored).toBe(false);
  });

  it('charRegionSphere on its own: a degenerate projection or an empty range is refused and touches nothing', () => {
    const cam = chase(0, 10);
    const io: RegionQuery = { rangeM: 0, farDepth: 100, centerDepth: -7, radius: -7 };
    expect(charRegionSphere(cam.view, cam.proj, cam.pos, CHAR, io)).toBe(false);
    io.rangeM = 69; io.farDepth = 0;
    expect(charRegionSphere(cam.view, cam.proj, cam.pos, CHAR, io)).toBe(false);
    expect([io.centerDepth, io.radius]).toEqual([-7, -7]);
  });
});

describe('the host fits the region only while the anchor is on', () => {
  const sun = createSkyLightsRecord(); sun.sunIntensity = 1; setSunDir(sun, 0.6, 0.8, 0);
  const cam = chase(20, 10);
  const camRec = { cellCamera: { view: cam.view, proj: cam.proj, cameraPos: Float64Array.from(cam.pos) } } as never;
  const ctx = (frame: number): GfxFrameContext => ({ renderer: {} as never, effects: { ...NO_EFFECTS, shadows: true }, env: { ...NULL_ENV, sun: () => sun, cameraRecord: () => camRec }, frame });
  const hostWith = (anchor: BlockAnchor): { host: ShadowHost; rec: ShadowRecord } => {
    const rec = new ShadowRecord(); rec.takeover = () => true;
    return { host: new ShadowHost({ record: rec, anchor }), rec };
  };

  it('an anchor at the character: the report says anchored and the record holds the map; unplaced: camera slice; Map View (suspended): camera slice; both give different fits', () => {
    const placed = new BlockAnchor(); stepDistanceAnchor(placed, { gameStarted: true, mapView: false, x: CHAR[0], z: CHAR[2], feetY: CHAR[1] });
    const a = hostWith(placed); a.host.frame(ctx(1));
    expect([a.rec.valid, a.host.report().anchored]).toEqual([true, true]);
    const unplaced = hostWith(new BlockAnchor()); unplaced.host.frame(ctx(1));
    expect([unplaced.rec.valid, unplaced.host.report().anchored]).toEqual([true, false]);
    const mapView = new BlockAnchor(); stepDistanceAnchor(mapView, { gameStarted: true, mapView: true, x: CHAR[0], z: CHAR[2], feetY: CHAR[1] });
    const m = hostWith(mapView); m.host.frame(ctx(1));
    expect([m.rec.valid, m.host.report().anchored]).toEqual([true, false]);
    expect(m.host.report().radius).toBe(unplaced.host.report().radius);
    expect(a.host.report().radius).not.toBe(unplaced.host.report().radius);
  });

  it('the record carries the fit\'s choice to acgl2 (charAnchored), and the shadowCharAnchor debug switch off puts the camera slice back', () => {
    const placed = new BlockAnchor(); stepDistanceAnchor(placed, { gameStarted: true, mapView: false, x: CHAR[0], z: CHAR[2], feetY: CHAR[1] });
    const a = hostWith(placed);
    a.host.frame(ctx(1));
    expect([a.rec.charAnchored, a.host.report().anchored]).toEqual([true, true]);
    a.host.charAnchorDebug = false; a.host.frame(ctx(2));
    expect([a.rec.charAnchored, a.host.report().anchored]).toEqual([false, false]);
    a.host.charAnchorDebug = true; a.host.frame(ctx(3));
    expect(a.rec.charAnchored).toBe(true);
    a.rec.reset();
    expect(a.rec.charAnchored).toBe(false);
  });

  it('the legacy fit (whole-object rule off) keeps the camera slice even with the anchor on', () => {
    const placed = new BlockAnchor(); stepDistanceAnchor(placed, { gameStarted: true, mapView: false, x: CHAR[0], z: CHAR[2], feetY: CHAR[1] });
    const a = hostWith(placed); a.host.fit.wholeObjects = false; a.host.frame(ctx(1));
    expect(a.host.report().anchored).toBe(false);
  });
});

describe('allocation', () => {
  it('the anchored fit allocates no more than the camera-slice fit (that one boxes 16 B a call on a finite far plane, measured before this change)', () => {
    const cam = chase(77, 10);
    const sun = new Float64Array([0.3, 0.8, 0.2]);
    const bytes = (char: number[] | null): number => { const fit = new NearCascadeFit(); const step = (): void => { fit.fit(cam.view, cam.proj, cam.pos, sun, char); }; step(); return allocPerFrame(step, {}).bytesPerFrame; };
    const slice = bytes(null), anchored = bytes(CHAR);
    expect(anchored, `anchored ${anchored} B/frame against the slice's ${slice}`).toBeLessThanOrEqual(slice + 1);
    const ctl = positiveControl();
    expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME); // the probe sees allocation
  });
});
