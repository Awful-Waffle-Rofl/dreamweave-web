/**
 * The distant water shimmer: the level 2 ripples are noise computed per pixel, with cells of 1 m and 0.5 m. A pixel of far water covers metres of it, so the shader drew whichever ripple the pixel's centre landed on and the sea
 * sparkled when anything moved. `dwWaRipple` now fades an octave out as the pixel's footprint outgrows its cells, puts larger ripples in its place, and hands the slopes it could not show to the shading as a variance.
 *
 * Everything here runs the SHIPPED GLSL text (glslEval); the ripple of before the change (`OLD_RIPPLE`) is the control that must shimmer.
 */
import { describe, expect, it } from 'vitest';
import {
  GLSL_WATER_FRAGMENT_L2, GLSL_WA_FACET, GLSL_WA_FACET_MEAN, GLSL_WA_GLINTS, GLSL_WA_REFL_CAP, GLSL_WA_RIPPLE, GLSL_WA_RIPPLE_FAR, GLSL_WA_RIPPLE_KEEP, GLSL_WA_SCHLICK, GLSL_WA_SKY_MIX,
} from '../packages/acgl2/src/shaders/water.js';
import { WATER_LOOK2, WATER_NOISE_PERIOD_M, WATER_NOISE_SLOPE_VAR } from '../packages/acgl2/src/water/contract.js';
import { waterLevel2ProgramSources } from '../packages/acgl2/src/shaders/index.js';
import { glslFunction, type GVal } from './_harness/glslEval.ts';
import { OLD_RIPPLE } from './_harness/preRippleFilter.ts';

type V = readonly number[];
const each = (f: (x: number) => number) => (a: GVal): GVal => (typeof a === 'number' ? f(a) : (a as V).map(f));
const dot = (a: V, b: V): number => a.reduce((s, x, i) => s + x * b[i], 0);
const maths: Record<string, (...a: GVal[]) => GVal> = {
  pow: (a, b) => (a as number) ** (b as number), sqrt: each(Math.sqrt), log2: each(Math.log2), exp2: each((x) => 2 ** x),
  mod: (a, b) => each((x) => x - (b as number) * Math.floor(x / (b as number)))(a),
  normalize: (a) => { const l = Math.hypot(...(a as V)); return (a as V).map((x) => x / l); },
  reflect: (i, n) => (i as V).map((x, k) => x - 2 * dot(i as V, n as V) * (n as V)[k]),
};
const cut = (name: string): string => { const m = new RegExp(`(?:float|vec3) ${name}\\( [\\s\\S]*?\\n\\}`).exec(GLSL_WATER_FRAGMENT_L2); expect(m, `${name} is in the shipped text`).not.toBeNull(); return m![0]; };

const rip = [3.1, 5.7, 2.2, 8.9]; // the scroll lanes, changed by the wrap test
const names: Record<string, GVal> = { DW_WA_PERIOD: WATER_NOISE_PERIOD_M, u_waRip: rip };
const noised = glslFunction(cut('dwWaNoised'), { fns: { ...maths, dwWaHash: glslFunction(cut('dwWaHash')) } });
const keep = glslFunction(GLSL_WA_RIPPLE_KEEP) as (fp: number, cell: number) => number;
const far = glslFunction(GLSL_WA_RIPPLE_FAR, { names, fns: { ...maths, dwWaNoised: noised } }) as (np: V, fp: number) => V;
const ripple = glslFunction(GLSL_WA_RIPPLE, { names, fns: { ...maths, dwWaNoised: noised, dwWaRippleKeep: keep as never, dwWaRippleFar: far as never } }) as (np: V, dist: number, fp: number) => V;
const oldRipple = glslFunction(OLD_RIPPLE, { names, fns: { ...maths, dwWaNoised: noised } }) as (np: V, dist: number) => V;

/** Repeatable points on the water, metres, spread over the noise period. */
const points = (n: number): number[][] => Array.from({ length: n }, (_, i) => [((i + 0.5) * 0.7548776662 % 1) * 383, ((i + 0.5) * 0.569840291 % 1) * 383]);
const at = (p: V): number[] => [p[0] / WATER_NOISE_PERIOD_M, p[1] / WATER_NOISE_PERIOD_M];
const slope = (n: V): number[] => [-n[0] / n[1], -n[2] / n[1]];
const mean = (a: readonly number[]): number => a.reduce((s, x) => s + x, 0) / a.length;
/** The slope variance per axis of a ripple over many points. */
const shown = (f: (np: V) => V, n = 1500): number => mean(points(n).map((p) => { const s = slope(f(at(p))); return (s[0] ** 2 + s[1] ** 2) / 2; }));

const AMP = WATER_LOOK2.rippleAmp;
/** The whole slope variance per axis of the two octaves (each has slope 1 per cell of derivative: 384 / 384 and 768 * 0.5 / 384). */
const TOTAL = 2 * WATER_NOISE_SLOPE_VAR * AMP * AMP;

describe('the numbers the filter stands on', () => {
  it('WATER_NOISE_SLOPE_VAR is the variance of the shipped noise derivative', () => {
    const d = points(4000).map((p) => { const v = noised([p[0] * 1.37, p[1] * 1.37], 384) as V; return (v[1] ** 2 + v[2] ** 2) / 2; });
    expect(mean(d) / WATER_NOISE_SLOPE_VAR).toBeGreaterThan(0.93); expect(mean(d) / WATER_NOISE_SLOPE_VAR).toBeLessThan(1.07);
  });
  it('an octave is whole while the pixel is a third of its cell or less, gone once the pixel is as wide as the cell', () => {
    expect(keep(0.3, 1)).toBe(1); expect(keep(0.17, 0.5)).toBe(1);
    expect(keep(1, 1)).toBe(0); expect(keep(0.5, 0.5)).toBe(0);
    expect(keep(0.675, 1)).toBeCloseTo(0.5, 9);
  });
});

describe('near water is the old water', () => {
  it('where both octaves fit the pixel the normal is the old normal and nothing is left over', () => {
    for (const fp of [0.001, 0.05, 0.174]) for (const p of points(40)) {
      const now = ripple(at(p), 20, fp), was = oldRipple(at(p), 20);
      for (let k = 0; k < 3; k++) expect(now[k]).toBeCloseTo(was[k], 12);
      expect(now[3]).toBe(0);
    }
  });
  it('past the ripple fade (500 m) the water is flat, as before, with nothing left over', () => {
    expect(ripple(at([10, 20]), 500, 8)).toEqual([0, 1, 0, 0]);
    expect(oldRipple(at([10, 20]), 500)[1]).toBe(1);
  });
});

describe('far water does not sparkle', () => {
  // The slope a pixel shows, against the slope one third of a pixel away: a camera step far too small to see. Aliased water changes completely, filtered water barely.
  const jump = (f: (np: V) => V, fp: number): number => mean(points(600).map((p) => { const a = slope(f(at(p))), b = slope(f(at([p[0] + fp / 3, p[1]]))); return Math.hypot(a[0] - b[0], a[1] - b[1]); }));
  it.each([1.4, 3, 8])('a third of a pixel of movement at %s m per pixel changes the slope far less than the old ripples did', (fp) => {
    const was = jump((np) => oldRipple(np, 80), fp), now = jump((np) => ripple(np, 80, fp), fp);
    expect(was, 'control: the old ripples do jump').toBeGreaterThan(0.08);
    expect(now).toBeLessThan(was * 0.4);
  });
  it('the far sea is not a blank sheet: the larger ripples carry the picked share of the faded slope', () => {
    for (const fp of [1.4, 3, 8]) expect(shown((np) => ripple(np, 80, fp)) / TOTAL).toBeGreaterThan(WATER_LOOK2.rippleFar.share * 0.8);
    expect(WATER_LOOK2.rippleFar.share).toBe(0.6); // the owner's pick
  });
  it('from a camera so low that the largest ripple is under a pixel too, no ripple is drawn at all: everything goes to the shading', () => {
    for (const fp of [25.6, 60, 400]) { const n = ripple(at([31.3, 77.1]), 80, fp); expect(n.slice(0, 3)).toEqual([-0, 1, -0].map((x) => (x === 0 ? expect.closeTo(0, 12) : x))); expect(n[3] / TOTAL).toBeCloseTo(1, 9); }
  });
});

describe('no slope is lost or invented on the way out', () => {
  // The band around 0.5 m per pixel is where the far ripples start at the first octave's own cell size: the same noise added to itself would show nearly twice the variance there.
  it.each([0.2, 0.3, 0.4, 0.5, 0.6, 0.8, 1, 1.6, 3, 7, 12, 18])('shown plus left over is the whole variance at %s m per pixel', (fp) => {
    const left = ripple(at([1, 2]), 80, fp)[3];
    expect((shown((np) => ripple(np, 80, fp)) + left) / TOTAL).toBeGreaterThan(0.82);
    expect((shown((np) => ripple(np, 80, fp)) + left) / TOTAL).toBeLessThan(1.18);
  });
  it('the ripples change smoothly with the footprint, across every step of the cell ladder too', () => {
    const p = at([143.7, 58.2]);
    let last = slope(ripple(p, 80, 0.1));
    for (let fp = 0.1; fp < 30; fp *= 1.004) { const s = slope(ripple(p, 80, fp)); expect(Math.hypot(s[0] - last[0], s[1] - last[1]), `at ${fp}`).toBeLessThan(0.012); last = s; }
  });
  it('the scroll wraps without a seam in the far ripples: a whole period of octave 0 is a whole number of cells at every step', () => {
    for (const fp of [0.4, 1, 3, 6, 12]) {
      rip[0] = 0; rip[1] = 0; const a = far(at([200.3, 91.8]), fp);
      rip[0] = WATER_LOOK2.rippleLattice[0]; rip[1] = WATER_LOOK2.rippleLattice[0]; const b = far(at([200.3, 91.8]), fp);
      rip[0] = 3.1; rip[1] = 5.7;
      expect(a[0]).toBeCloseTo(b[0], 6); expect(a[1]).toBeCloseTo(b[1], 6);
    }
  });
});

describe('the brightness stays: the reflection is averaged over the slopes a pixel cannot show', () => {
  const H = [0.93, 0.84, 0.7], Z = [0.3, 0.3, 0.5];
  const skyMix = glslFunction(GLSL_WA_SKY_MIX);
  const facet = glslFunction(GLSL_WA_FACET, {
    names: { u_waSkyH: [...H, 1], u_waSkyZ: [...Z, 0] },
    fns: { ...maths, dwWaReflCap: glslFunction(GLSL_WA_REFL_CAP), dwWaSchlick: glslFunction(GLSL_WA_SCHLICK, { fns: maths }), dwWaSkyAt: (r) => skyMix(H, Z, (r as V)[1]) },
  }) as (n: V, v: V, night: number, sky: number) => V;
  const facetMean = glslFunction(GLSL_WA_FACET_MEAN, { fns: { ...maths, dwWaFacet: facet as never } }) as (own: V, n: V, v: V, lost: number, night: number, sky: number) => V;
  const unit = (v: V): V => maths.normalize(v) as V;
  it.each([[0.08, 0], [0.12, 0], [0.25, 0], [0.12, 0.7], [0.25, 1]])('eye %s above the water, night %s: the three facets give the average of 4000 real ripples', (vy, night) => {
    const v = unit([0.3, vy, 0.95]);
    // gaussian slopes of the full unresolved variance, by the inverse of a repeatable sequence (Box-Muller)
    const truth = [0, 0, 0, 0];
    const N = 4000;
    for (let i = 0; i < N; i++) {
      const u = (i + 0.5) / N, w = (i * 0.6180339887) % 1, r = Math.sqrt(-2 * Math.log(u) * TOTAL), gx = r * Math.cos(2 * Math.PI * w), gz = r * Math.sin(2 * Math.PI * w);
      facet(unit([-gx, 1, -gz]), v, night, 1).forEach((x, k) => { truth[k] += x / N; });
    }
    const flat = facet([0, 1, 0], v, night, 1), got = facetMean(flat, [0, 1, 0], v, TOTAL, night, 1);
    const miss = (a: V): number => Math.max(...truth.map((t, k) => Math.abs(a[k] - t))), tol = night > 0 ? 0.025 : 0.006;
    expect(miss(flat), 'control: the one flat facet is not the average').toBeGreaterThan(tol);
    expect(miss(got)).toBeLessThan(tol);
  });
  it('with nothing left over it is the one facet it was', () => {
    const v = unit([0, 0.2, 1]), own = facet([0, 1, 0], v, 0.5, 1);
    facetMean(own, [0, 1, 0], v, 0, 0.5, 1).forEach((x, k) => expect(x).toBeCloseTo(own[k], 12));
  });
  it('the glints keep their energy as they widen: dimmer in the middle, brighter off to the side, the old lobe with no spread', () => {
    const g = glslFunction(GLSL_WA_GLINTS, { fns: maths }) as (r: V, s: V, c: V, a: V, b: V, spread: number) => V;
    const none = [0, 1, 0, 0], ray = (deg: number): V => [Math.sin(deg * Math.PI / 180), Math.cos(deg * Math.PI / 180), 0], sun = (deg: number, spread: number): number => g(ray(deg), [0, 1, 0], [1, 1, 1], none, none, spread)[0];
    const moon = (deg: number, spread: number): number => g(ray(deg), [1, 0, 0], [0, 0, 0], [0, 1, 0, 1], none, spread)[0];
    expect(sun(5, 0)).toBeCloseTo(Math.cos(5 * Math.PI / 180) ** 200, 9); expect(moon(5, 0)).toBeCloseTo(Math.cos(5 * Math.PI / 180) ** 60, 9);
    for (const lobe of [sun, moon]) {
      expect(lobe(0, 4 * TOTAL)).toBeLessThan(lobe(0, 0) * 0.6); expect(lobe(20, 4 * TOTAL)).toBeGreaterThan(lobe(20, 0));
      const energy = (spread: number): number => { let s = 0; for (let d = 0.05; d < 90; d += 0.1) s += lobe(d, spread) * Math.sin(d * Math.PI / 180); return s; };
      expect(energy(4 * TOTAL) / energy(0)).toBeGreaterThan(0.85); expect(energy(4 * TOTAL) / energy(0)).toBeLessThan(1.15);
    }
  });
});

describe('the wiring in the shipped program', () => {
  it('retailColorWater2 hands the leftover variance on: the averaged reflection goes into the composite, and the glints get 4 times the variance', () => {
    const src = /vec3 retailColorWater2\([^)]*\)\s*\{[\s\S]*?\n\}\n/.exec(GLSL_WATER_FRAGMENT_L2)![0];
    const run = (left: number): Record<string, GVal[]> => {
      const seen: Record<string, GVal[]> = {};
      const spy = (name: string, out: GVal) => (...a: GVal[]): GVal => { seen[name] = a; return out; };
      glslFunction(src, {
        names: {
          DW_WA_PERIOD: 384, u_waMisc: [0, 2, 0, 0], u_waSun: [0, 1, 0, 0.5], u_waSunCol: [1, 1, 1, 1], u_waSkyH: [0.7, 0.8, 0.9, 1], u_waSkyZ: [0.1, 0.2, 0.9, 0], u_waMoon0: [0, 1, 0, 0], u_waMoon1: [0, 1, 0, 0],
          u_look: [0, 1, 0, 0], u_fogParams: [0, 0, 1, 0], u_waAnchor: [0, 0, 0, 0],
        },
        fns: {
          reflect: maths.reflect, dwWaRipple: spy('ripple', [0, 1, 0, left]), dwWaFacetMean: spy('mean', [0.2, 0.1, 0.05, 0.25]), dwWaGlints: spy('glints', [0.01, 0.02, 0.03]), dwWaShadeComposite: spy('composite', [0, 0, 0]),
          dwWaSkyAt: () => [0.5, 0.6, 0.7], dwWaSchlick: () => 0.1, dwWaReflCap: (s) => s, dwWaFoamWeight: () => 0, retailColorWater: () => [0, 0, 0], acFogColor: () => [0, 0, 0], acSRGBToLinear: (c) => c,
        },
      })([0.3, 0.4, 0.5], [1, 1, 1], [0, 1], [3, -4, 0], 1, 1, 2.5);
      return seen;
    };
    const far = run(0.005);
    expect(far.ripple[2], 'the footprint reaches the ripple').toBe(2.5);
    expect(far.mean[0]).toEqual([0.05, 0.06, 0.07, 0.1].map((x) => expect.closeTo(x, 12))); // the pixel's own facet, premultiplied
    expect(far.mean[3]).toBe(0.005); expect(far.mean[4]).toBe(0.5); expect(far.mean[5]).toBe(1); // variance, night, sky
    expect(far.glints[5]).toBeCloseTo(0.02, 12);
    expect(far.composite[2]).toEqual([0.8, 0.4, 0.2].map((x) => expect.closeTo(x, 12))); expect(far.composite[3]).toEqual([0.01, 0.02, 0.03]); expect(far.composite[4]).toBe(0.25);
    const close = run(0);
    expect(close.mean, 'near water takes no average').toBeUndefined();
    expect(close.glints[5]).toBe(0); expect(close.composite[2]).toEqual([0.5, 0.6, 0.7]); expect(close.composite[4]).toBeCloseTo(0.1, 12);
  });
  const frag = waterLevel2ProgramSources({ partsPerRow: 256, surfacesPerRow: 512 })[0].fragment;
  it('the land program hands over the long axis of the pixel in metres', () => {
    const call = [...frag.matchAll(/o_color = vec4\(([^;]*retailColorWater2[^;]*), 1\.0\);/g)].pop()![1];
    let fp = NaN;
    const probe = glslFunction(`float probe( vec2 dpx, vec2 dpy, float cs ) { return ${call}; }`, {
      names: { texel: [0, 0, 0], v_light: [0, 0, 0], glow: [0, 0, 0], v_fog: [0, 1], v_fogRel: [0, 0, 0, 1], v_rel: [1, 2, 3], wW: 1, v_side: 8 },
      fns: { fragFog: (x) => x, shadedLight: (x) => x, retailColorWater2: (...a) => { fp = a[6] as number; return 0; } },
    });
    probe([0.003, 0.004], [0.06, 0.08], 24); expect(fp).toBeCloseTo(0.1 * 24, 9); // dFdy longer
    probe([0.3, 0.4], [0.06, 0.08], 48); expect(fp).toBeCloseTo(0.5 * 48, 9); // dFdx longer, a coarse block's cells
  });
});
