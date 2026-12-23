/**
 * The softer, smoothly moving sun shadow: the soft receiver filter (packages/acgl2/src/shaders/shadow.ts GLSL_SHADOW_SOFT, its helpers run here from the shipped GLSL text) and the sun the near
 * cascade follows (packages/world-geom/src/shadowFit.ts). The filter's edge response is composed from the shipped helpers and the hardware's linear compare fetch over a synthetic shadow map.
 */
import { describe, expect, it } from 'vitest';
import { GLSL_SHADOW_FRAGMENT, GLSL_SHADOW_SOFT } from '../packages/acgl2/src/shaders/shadow.js';
import {
  NearCascadeFit, SH_LEGACY_FIT, SH_SOFT_MAX_TEXELS, SH_SOFT_MIN_TEXELS, SH_SOFT_WIDTHS_M, SH_SUN_STEP_DEFAULT_DEG, shadowSoftTexels,
} from '../packages/world-geom/src/shadowFit.js';
import { ShadowRecord } from '../packages/world-geom/src/records/shadow.js';
import { glslFunction, type GVal } from './_harness/glslEval.ts';
import { ShadowHost } from '../packages/renderer/src/dreamweave/acgl2/shadowHost.js';
import type { FrameInput } from '../packages/acgl2/src/index.js';
import { PIPE_LAND } from '../packages/acgl2/src/index.js';
import { frame, rig } from './_harness/acgl2WorldRig.ts';

// ---- the filter, from the shipped text ----

const helper = (name: string): string => {
  const at = GLSL_SHADOW_SOFT.search(new RegExp(`^(float|vec3) ${name}\\(`, 'm'));
  expect(at, `the helper ${name} is in the shipped text`).toBeGreaterThanOrEqual(0);
  const line = GLSL_SHADOW_SOFT.slice(at);
  return line.slice(0, line.indexOf('\n'));
};
const fns: Record<string, (...a: GVal[]) => GVal> = {};
for (const n of ['shTentCdf', 'shWeights', 'shPlaces', 'shFirst', 'shTaps']) fns[n] = glslFunction(helper(n), { fns });

interface Taps { w: number[]; at: number[] }
/** One axis of the filter at sample position `p` (texels, centres on integers): the weights and the fetch places of the taps the loop runs. */
function axis(p: number, h: number): Taps {
  const i0 = fns.shFirst!(p, h) as number, n = fns.shTaps!(h) as number;
  const w = fns.shWeights!(i0 - p, h) as number[];
  const at = (fns.shPlaces!(i0 - p, h, w) as number[]).map((x) => x + i0);
  return { w: w.slice(0, n), at: at.slice(0, n) };
}
/** The hardware's LINEAR compare fetch at texel position `at` of a row of per-texel compare results. */
const fetch = (row: (i: number) => number, at: number): number => { const i = Math.floor(at), f = at - i; return row(i) * (1 - f) + row(i + 1) * f; };
const response = (row: (i: number) => number, p: number, h: number): number => { const t = axis(p, h); return t.w.reduce((s, w, k) => s + w * fetch(row, t.at[k]!), 0); };

const HALF_WIDTHS = [0.5, 0.75, 1, 1.25, 1.5, 1.5001, 1.8, 2, 2.39, 2.5];

describe('the soft shadow filter', () => {
  it('its weights sum to 1 at every sample position and half width, and every fetch stays between its own two texels', () => {
    for (const h of HALF_WIDTHS) {
      for (let k = 0; k <= 200; k++) {
        const p = 100 + k / 100, t = axis(p, h), i0 = fns.shFirst!(p, h) as number;
        expect(t.w.reduce((a, b) => a + b, 0), `h ${h} p ${p}`).toBeCloseTo(1, 9);
        t.w.forEach((w, j) => {
          expect(w).toBeGreaterThanOrEqual(-1e-12);
          if (w > 1e-9) { expect(t.at[j]!).toBeGreaterThanOrEqual(i0 + 2 * j - 1e-9); expect(t.at[j]!).toBeLessThanOrEqual(i0 + 2 * j + 1 + 1e-9); }
        });
      }
    }
  });

  it('a fully lit and a fully shadowed region read exactly as with one tap', () => {
    for (const h of HALF_WIDTHS) for (let k = 0; k <= 50; k++) {
      expect(response(() => 1, 40 + k / 50, h)).toBeCloseTo(1, 9);
      expect(response(() => 0, 40 + k / 50, h)).toBe(0);
    }
  });

  it('the edge is a smooth ramp: monotonic, with no step larger than the tent allows', () => {
    const row = (i: number): number => (i < 100 ? 1 : 0);
    for (const h of HALF_WIDTHS) {
      let prev = response(row, 96, h);
      for (let k = 1; k <= 800; k++) {
        const v = response(row, 96 + k / 100, h);
        expect(v).toBeLessThanOrEqual(prev + 1e-9);
        expect(prev - v, `h ${h} at ${96 + k / 100}`).toBeLessThanOrEqual(0.01 / h + 1e-9);
        prev = v;
      }
    }
  });

  const POSE = { view: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], proj: [1, 0, 0, 0, 0, 1.6, 0, 0, 0, 0, -1.0002, -1, 0, 0, -0.20002, 0] };
  /** The penumbra (m) of the composed filter on the map a fit publishes: where the response leaves fully lit to where it reaches fully shadowed. */
  function penumbraM(size: number, softM: number): { width: number; texel: number; half: number } {
    const fit = new NearCascadeFit({ size, softM }), rec = new ShadowRecord();
    expect(fit.fit(POSE.view, POSE.proj, [0, 2, 0], [0.6, 0.7, 0.1])).toBe(true);
    fit.publishMap(rec, 0.7);
    const row = (i: number): number => (i < 100 ? 1 : 0);
    let first = NaN, last = NaN;
    for (let k = 0; k <= 12000; k++) {
      const p = 90 + k / 600, v = response(row, p, rec.soft);
      if (Number.isNaN(first) && v < 1 - 1e-7) first = p;
      if (v > 1e-7) last = p;
    }
    return { width: (last - first) * fit.texel, texel: fit.texel, half: rec.soft };
  }

  it('the penumbra has the stated width in metres at 4096 and at the 2048 fallback', () => {
    for (const softM of [SH_SOFT_WIDTHS_M[1]!, SH_SOFT_WIDTHS_M[2]!]) {
      const a = penumbraM(4096, softM), b = penumbraM(2048, softM);
      expect(b.texel).toBeCloseTo(2 * a.texel, 9);
      expect(a.half).toBeGreaterThan(SH_SOFT_MIN_TEXELS);
      expect(a.half).toBeLessThan(SH_SOFT_MAX_TEXELS);
      expect(a.width, `4096 ${softM}`).toBeGreaterThan(softM * 0.98);
      expect(a.width).toBeLessThan(softM * 1.02);
      expect(b.width, `2048 ${softM}`).toBeGreaterThan(softM * 0.98);
      expect(b.width).toBeLessThan(softM * 1.02);
    }
  });

  it('the half width follows the texel and is clamped to what the taps cover; width 0 is one hardware tap', () => {
    expect(shadowSoftTexels(0, 0.03)).toBe(0);
    expect(shadowSoftTexels(0.14, 0.035)).toBeCloseTo(2, 12);
    expect(shadowSoftTexels(10, 0.03)).toBe(SH_SOFT_MAX_TEXELS);
    expect(shadowSoftTexels(0.001, 0.03)).toBe(SH_SOFT_MIN_TEXELS);
    const rec = new ShadowRecord(), one = new NearCascadeFit({ softM: 0 }), old = new NearCascadeFit(SH_LEGACY_FIT);
    one.fit(POSE.view, POSE.proj, [0, 2, 0], [0.6, 0.7, 0.1]); old.fit(POSE.view, POSE.proj, [0, 2, 0], [0.6, 0.7, 0.1]);
    one.publishMap(rec, 0.7);
    expect(rec.soft).toBe(0);
    // One tap keeps the single tap's own bias and normal offset.
    expect(rec.offset).toBeCloseTo(one.texel * 1.5, 12);
    expect(rec.bias * one.depthRange).toBeCloseTo(0.03 * (one.texel / 0.0205), 12);
    const soft = new NearCascadeFit({ softM: SH_SOFT_WIDTHS_M[2]! }), rec2 = new ShadowRecord();
    soft.fit(POSE.view, POSE.proj, [0, 2, 0], [0.6, 0.7, 0.1]); soft.publishMap(rec2, 0.7);
    // Shipped, the wider filter biases no more than one tap does (its taps follow the receiver's plane), so shadows stay as close to their casters.
    expect(rec2.offset).toBeCloseTo(rec.offset, 12);
    expect(rec2.bias * soft.depthRange).toBeCloseTo(rec.bias * one.depthRange, 12);
    // The debug value widens both with the half width.
    soft.softBiasPerTexel = 0.25; soft.publishMap(rec2, 0.7);
    expect(rec2.offset).toBeCloseTo(rec.offset * (1 + 0.25 * (rec2.soft - SH_SOFT_MIN_TEXELS)), 12);
    expect(rec2.bias * soft.depthRange).toBeCloseTo(rec.bias * one.depthRange * (1 + 0.25 * (rec2.soft - SH_SOFT_MIN_TEXELS)), 12);
  });

  it('the host knobs: shadowSoft picks a width, shadowSunStep the rule; other values are ignored', () => {
    const h = new ShadowHost();
    const shipped = { softM: h.fit.softM, step: h.fit.sunStepDeg };
    expect(shipped).toEqual({ softM: SH_SOFT_WIDTHS_M[2], step: SH_SUN_STEP_DEFAULT_DEG });
    for (const v of [0, 1, 2]) { h.setSoft(v); expect(h.fit.softM).toBe(SH_SOFT_WIDTHS_M[v]); }
    h.setSoft(1); h.setSoft(3); h.setSoft(1.5);
    expect(h.fit.softM).toBe(SH_SOFT_WIDTHS_M[1]);
    for (const v of [0, 0.05, -1]) { h.setSunStep(v); expect(h.fit.sunStepDeg).toBe(v); }
    h.setSoftBias(0.1); h.setSoftBias(-1); h.setSoftBias(2);
    expect(h.fit.softBiasPerTexel).toBe(0.1);
    h.setSunStep(0.02); h.setSunStep(-2); h.setSunStep(90);
    expect(h.fit.sunStepDeg).toBe(0.02);
    h.setFit(SH_LEGACY_FIT);
    expect([h.fit.softM, h.fit.sunStepDeg]).toEqual([0, -1]);
  });
});

// ---- the receiver plane and the fragment receiver, from the shipped text ----

/** The whole text of function `name` in `src` (a header at the line start to its closing brace). */
const block = (src: string, head: string): string => {
  const at = src.indexOf(`\n${head}`);
  expect(at, `${head} is in the shipped text`).toBeGreaterThanOrEqual(0);
  return src.slice(at + 1, src.indexOf('\n}', at) + 2);
};

describe('the receiver plane (shPlane, the shipped text)', () => {
  const SIZE = 2048;
  const plane = (maxSlope: number) => glslFunction(block(GLSL_SHADOW_SOFT, 'vec2 shPlane('), { names: { u_shB: [2, maxSlope], u_shMap: 0 }, fns: { textureSize: () => [SIZE, SIZE] } });
  // Screen steps that are not aligned with the map's axes, so every term of the 2 x 2 solve matters.
  const du = [0.002, -0.0004], dv = [0.0005, 0.003];
  const deriv = (a: number, b: number, k: number): number[] => [du[k]!, dv[k]!, a * du[k]! + b * dv[k]!];

  it('recovers a known plane as depth per texel', () => {
    for (const [a, b] of [[0.4, 1.3], [-0.9, 0.2], [0, -2], [1.7, 0]] as const) {
      const g = plane(1)(deriv(a, b, 0), deriv(a, b, 1)) as number[];
      expect(g[0], `a ${a}`).toBeCloseTo(a / SIZE, 12);
      expect(g[1], `b ${b}`).toBeCloseTo(b / SIZE, 12);
    }
  });

  it('clamps a grazing slope, and is flat where the derivatives are degenerate', () => {
    expect(plane(0.0001)(deriv(5, -7, 0), deriv(5, -7, 1))).toEqual([0.0001, -0.0001]);
    expect(plane(1)(deriv(1, 1, 0), deriv(1, 1, 0))).toEqual([0, 0]);
  });
});

describe('the fragment receiver (shadedLight, the shipped text)', () => {
  const run = (sunShare: number[], halfWidth: number): { light: number[]; taps: number } => {
    let taps = 0;
    const tap = (): number => { taps++; return 0; };
    const f = glslFunction(block(GLSL_SHADOW_FRAGMENT, 'vec3 shadedLight('), {
      names: { u_shA: [1, 0.5, 0, 0], u_shB: [halfWidth, 1], u_shMap: 0, v_sh: [0.5, 0.5, 0.5], v_sunShare: sunShare },
      fns: { dFdx: () => [0, 0, 0], dFdy: () => [0, 0, 0], shPlane: () => [0, 0], shSoft: tap, texture: tap },
    });
    return { light: f([0.8, 0.7, 0.6]) as number[], taps };
  };

  it('a surface with no sun share keeps its light and takes no tap, one with a share takes one and is darkened', () => {
    for (const h of [0, 2]) {
      expect(run([0, 0, 0], h)).toEqual({ light: [0.8, 0.7, 0.6], taps: 0 });
      const lit = run([0.4, 0.4, 0.4], h);
      expect(lit.taps).toBe(1);
      expect(lit.light[0]).toBeCloseTo(0.8 - 0.4 * 0.5, 12); // fully shadowed at strength 0.5
    }
  });
});

// ---- the receiver uniform, with the water land variants and Multiple Pass Alpha on ----

describe('the filter reaches every receiver that draws', () => {
  const TARGET = { framebuffer: null, width: 64, height: 64 };
  const MAP = new Float64Array([0.01, 0, 0, 0, 0, 0.01, 0, 0, 0, 0, 0.01, 0, 0, 0, 0, 1]);
  type Loc = { program: unknown; name: string };

  it('a frame without a receiver never asks for the filter\'s uniform (shadows off makes the GL calls it made before); a frame with one does', () => {
    const r = rig();
    r.a.beginFrame(frame([50, 50, -30])); r.a.beginFrame(frame([50, 50, -30]));
    const asked = (from: number): number => r.fake.since(from).filter((c) => c.name === 'getUniformLocation' && c.args[1] === 'u_shB').length;
    const written = (from: number): number => r.fake.since(from).filter((c) => c.name === 'uniform2fv' && (c.args[0] as Loc | null)?.name === 'u_shB').length;
    let from = r.fake.log.length;
    r.a.drawOpaque(TARGET); r.a.drawAlpha(TARGET);
    expect([asked(from), written(from)]).toEqual([0, 0]);
    r.a.beginFrame(frame([50, 50, -30]));
    r.a.setShadowReceiver({ map: MAP, sun: [0, 1, 0], strength: 0.7, offset: 0.1, bias: 0.002, soft: 2, slope: 0.001 });
    from = r.fake.log.length;
    r.a.drawOpaque(TARGET); r.a.drawAlpha(TARGET);
    expect(asked(from)).toBeGreaterThan(0);
    expect(written(from)).toBeGreaterThan(0);
  });
  const water = (level: number): NonNullable<FrameInput['water']> => ({ level, time: 3, loadRadius: 5, skyH: [0.7, 0.8, 0.9], skyZ: [0.1, 0.2, 0.9] });

  for (const [name, level, mpa] of [['plain', 0, false], ['water 1 and MPA', 1, true], ['water 2 and MPA', 2, true]] as const) {
    it(`${name}: each program armed with the receiver has the filter's half width, the land slot's among them`, () => {
      const r = rig();
      const f = (): FrameInput => ({ ...frame([50, 50, -30]), multiPassAlpha: mpa, ...(level > 0 ? { water: water(level) } : {}) });
      r.a.beginFrame(f()); r.a.beginFrame(f());
      if (level > 0) expect(r.a.waterDrawing).toBe(true);
      expect(r.a.options.multiPassAlpha).toBe(mpa);
      r.a.setShadowReceiver({ map: MAP, sun: [0, 1, 0], strength: 0.7, offset: 0.1, bias: 0.002, soft: 2.39, slope: 0.001 });
      let land: unknown = null;
      const exec = r.a.executor.execute.bind(r.a.executor);
      r.a.executor.execute = ((...args: unknown[]) => {
        if (land === null) { const pl = (args[2] as { pipelines: Array<{ program: { handle: unknown } }> }).pipelines[PIPE_LAND]!; r.a.executor.applyPipeline(pl as never); land = pl.program.handle; }
        return (exec as (...a: unknown[]) => unknown)(...args);
      }) as typeof r.a.executor.execute;
      const from = r.fake.log.length;
      try { r.a.drawOpaque(TARGET); } finally { r.a.executor.execute = exec as typeof r.a.executor.execute; }
      const log = r.fake.since(from);
      const on = new Set(log.filter((c) => c.name === 'uniform4fv' && (c.args[0] as Loc | null)?.name === 'u_shA' && (c.args[1] as ArrayLike<number>)[0] === 1).map((c) => (c.args[0] as Loc).program));
      const soft = new Map(log.filter((c) => c.name === 'uniform2fv' && (c.args[0] as Loc | null)?.name === 'u_shB').map((c) => [(c.args[0] as Loc).program, Array.from(c.args[1] as ArrayLike<number>)]));
      expect(on.has(land)).toBe(true);
      expect(on.size).toBeGreaterThan(0);
      for (const p of on) {
        expect(soft.get(p)![0]).toBeCloseTo(2.39, 5);
        expect(soft.get(p)![1]).toBeCloseTo(0.001, 8);
      }
    });
  }
});

// ---- the sun the near cascade follows ----

const D2R = Math.PI / 180;
/** The angle (degrees) between two unit directions, exact for small angles. */
const angleDeg = (a: ArrayLike<number>, b: ArrayLike<number>): number => (2 * Math.asin(Math.min(1, Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!) / 2))) / D2R;
/** A sun rising in the east, passing `tilt` radians off the zenith toward the north, and setting in the west: `a` is its angle along the path in degrees. */
const arc = (a: number, tilt: number): number[] => [Math.cos(a * D2R), Math.sin(a * D2R) * Math.cos(tilt), Math.sin(a * D2R) * Math.sin(tilt)];
/** One frame of the sun at the game's pace (degrees): 0.055 degrees a second at 60 fps. */
const FRAME_DEG = 0.0009;
const PROJ = [1, 0, 0, 0, 0, 1.6, 0, 0, 0, 0, -1.0002, -1, 0, 0, -0.20002, 0];
const VIEW = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

interface Track { lag: number; jump: number; basisJump: number; follows: number }
/** Drive `fit` along the sun from `from` to `to` degrees: the worst lag behind the sun, the worst jump of the held sun and of the light basis between two frames, and the number of follows. */
function track(fit: NearCascadeFit, from: number, to: number, tilt: number): Track {
  const out: Track = { lag: 0, jump: 0, basisJump: 0, follows: 0 };
  let prev: number[] | null = null;
  for (let a = from; a <= to; a += FRAME_DEG * 4) {
    const sun = arc(a, tilt);
    fit.fit(VIEW, PROJ, [0, 0, 0], sun);
    out.lag = Math.max(out.lag, angleDeg(fit.sunQ, sun));
    const now = [...fit.sunQ, ...fit.r, ...fit.u];
    if (prev) {
      out.jump = Math.max(out.jump, angleDeg(now.slice(0, 3), prev.slice(0, 3)));
      out.basisJump = Math.max(out.basisJump, angleDeg(now.slice(3, 6), prev.slice(3, 6)), angleDeg(now.slice(6, 9), prev.slice(6, 9)));
    }
    prev = now;
  }
  out.follows = fit.sunKeyChanges;
  return out;
}

/** Sunrise and dusk, mid-morning, and across the zenith where the earlier rule switched its up vector (elevation 64 degrees, |z.y| 0.9). */
const SPANS: Array<[string, number, number, number]> = [
  ['sunrise', -2, 6, 0], ['mid-morning', 30, 36, 0.2], ['the up switch', 60, 68, 0], ['the zenith', 86, 94, 0], ['the zenith, tilted', 86, 94, 0.25], ['dusk', 172, 182, 0.1],
];

describe('the sun the near cascade follows', () => {
  for (const [name, from, to, tilt] of SPANS) {
    it(`${name}: the held sun stays within the step of the sun and never jumps further`, () => {
      const t = track(new NearCascadeFit(), from, to, tilt), bound = SH_SUN_STEP_DEFAULT_DEG + FRAME_DEG * 4 + 1e-5;
      expect(t.lag).toBeLessThanOrEqual(SH_SUN_STEP_DEFAULT_DEG + 1e-5);
      expect(t.jump).toBeLessThanOrEqual(bound);
      expect(t.basisJump).toBeLessThanOrEqual(bound * 2);
      expect(t.follows).toBeGreaterThan(50); // it does follow
    });
  }

  it('control: the earlier stepped rule fails the same bounds (half-degree jumps, and a quarter turn of the grid at the up switch)', () => {
    const t = track(new NearCascadeFit(SH_LEGACY_FIT), 60, 68, 0);
    expect(t.jump).toBeGreaterThan(0.4);
    expect(t.lag).toBeGreaterThan(0.2);
    expect(t.basisJump).toBeGreaterThan(80);
  });

  it('a held step (shadowSunStep 0.05) keeps the sun within it, in fewer follows than every frame', () => {
    const held = track(new NearCascadeFit({ sunStepDeg: 0.05 }), 30, 31, 0.1), every = track(new NearCascadeFit(), 30, 31, 0.1);
    expect(held.lag).toBeLessThanOrEqual(0.05 + 1e-6);
    expect(held.jump).toBeLessThanOrEqual(0.05 + FRAME_DEG * 4 + 1e-5);
    expect(held.follows).toBeLessThan(every.follows / 5);
  });

  it('switching the rule at run time rebuilds at once', () => {
    const fit = new NearCascadeFit(), sun = arc(40.1, 0);
    fit.fit(VIEW, PROJ, [0, 0, 0], sun);
    expect(angleDeg(fit.sunQ, sun)).toBeLessThan(1e-6);
    fit.sunStepDeg = -1; fit.fit(VIEW, PROJ, [0, 0, 0], sun);
    expect(angleDeg(fit.sunQ, sun)).toBeGreaterThan(0.05); // 40.1 is snapped to the 0.25 grid
    fit.sunStepDeg = 0.02; fit.fit(VIEW, PROJ, [0, 0, 0], sun);
    expect(angleDeg(fit.sunQ, sun)).toBeLessThan(1e-6);
  });

  /** Where a world point falls inside its texel (0..1 along the map's two axes). */
  const phase = (fit: NearCascadeFit, p: readonly number[]): number[] => [0, 1].map((row) => {
    const m = fit.map, t = (m[row]! * p[0]! + m[4 + row]! * p[1]! + m[8 + row]! * p[2]! + m[12 + row]!) * fit.mapSide;
    return t - Math.floor(t);
  });
  const wrapped = (a: number[], b: number[]): number => Math.max(...a.map((v, i) => Math.min(Math.abs(v - b[i]!), 1 - Math.abs(v - b[i]!))));

  it('a follow moves a nearby point only a fraction of a texel inside the grid, kilometres from the world origin', () => {
    const cam = [31000, 40, 12000], fit = new NearCascadeFit();
    const points = [[31004, 38, 11995], [30993, 38, 11990], [31002, 45, 11988]];
    let worst = 0;
    fit.fit(VIEW, PROJ, cam, arc(40, 0.2));
    for (let k = 1; k <= 40; k++) {
      const before = points.map((p) => phase(fit, p));
      fit.fit(VIEW, PROJ, cam, arc(40 + k * 0.02, 0.2));
      expect(fit.sunKeyChanges).toBe(k + 1);
      points.forEach((p, i) => { worst = Math.max(worst, wrapped(before[i]!, phase(fit, p))); });
    }
    expect(worst).toBeLessThan(0.3);
  });

  it('turning on the spot never moves the grid: the same texel phase at every yaw', () => {
    const fit = new NearCascadeFit(), sun = arc(40, 0.2), p = [31010, 38, 11970], cam = [31000, 40, 12000];
    fit.fit(VIEW, PROJ, cam, sun);
    const first = phase(fit, p);
    for (let k = 1; k < 16; k++) {
      const c = Math.cos(k * 0.4), s = Math.sin(k * 0.4);
      fit.fit([c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1], PROJ, cam, sun);
      expect(wrapped(first, phase(fit, p)), `yaw step ${k}`).toBeLessThan(1e-4);
    }
  });

  for (const [name, sunMoves] of [['held', false], ['moving', true]] as const) {
    it(`walking 130 m at several headings with the sun ${name}: a fixed point's place in its texel moves only with the sun`, () => {
      const PER_STEP_DEG = 0.0022; // the sun per frame at the game clock
      for (const heading of [0, 0.7, 1.9, 3.6, 5.1]) {
        const fit = new NearCascadeFit(), dirX = Math.sin(heading), dirZ = Math.cos(heading);
        const points = [[31000 + dirX * 40 + 5, 38, 12000 + dirZ * 40 - 3], [31000 + dirX * 100 - 4, 41, 12000 + dirZ * 100 + 6]];
        let worst = 0, reseats = 0, last: number[] = [], lastR: number[] = [], lastAnchor: number[] = [];
        for (let k = 0; k <= 650; k++) {
          const cam = [31000 + dirX * k * 0.2, 40 + Math.sin(k / 50), 12000 + dirZ * k * 0.2];
          fit.fit(VIEW, PROJ, cam, arc(40 + (sunMoves ? k * PER_STEP_DEG : 0), 0.2));
          const now = points.flatMap((q) => phase(fit, q)), r = [...fit.r, ...fit.u], anchor = [...fit.anchor];
          if (k > 0) {
            if (anchor.some((v, i) => v !== lastAnchor[i])) reseats++;
            // The sun's own drift: (distance from the anchor) x (how far the axes turned), in texels.
            const turn = Math.max(Math.hypot(r[0]! - lastR[0]!, r[1]! - lastR[1]!, r[2]! - lastR[2]!), Math.hypot(r[3]! - lastR[3]!, r[4]! - lastR[4]!, r[5]! - lastR[5]!));
            points.forEach((q, i) => {
              // The turn swings the grid about the anchor held when it happened: on a re-seat frame that is the one from the frame before.
              const d = Math.max(...[anchor, lastAnchor].map((a) => Math.hypot(q[0]! - a[0]!, q[1]! - a[1]!, q[2]! - a[2]!)));
              const moved = wrapped(last.slice(2 * i, 2 * i + 2), now.slice(2 * i, 2 * i + 2));
              worst = Math.max(worst, moved - (d * turn) / fit.texel);
            });
          }
          last = now; lastR = r; lastAnchor = anchor;
        }
        expect(reseats, `heading ${heading}`).toBeGreaterThanOrEqual(3);
        expect(worst, `heading ${heading}`).toBeLessThan(1e-4);
      }
    });
  }

  it('the grid stays fixed to the world as the camera moves a few metres', () => {
    const fit = new NearCascadeFit(), sun = arc(40, 0.2), p = [31010, 38, 11970];
    fit.fit(VIEW, PROJ, [31000, 40, 12000], sun);
    const before = phase(fit, p);
    fit.fit(VIEW, PROJ, [31003.3, 40.2, 11993.1], sun);
    expect(wrapped(before, phase(fit, p))).toBeLessThan(1e-4);
  });
});
