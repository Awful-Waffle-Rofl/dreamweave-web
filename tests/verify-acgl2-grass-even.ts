/**
 * Even passive grass and the gradual appearance (grass/contract.ts GRASS_DENSITY_BY_TYPE, shaders/grass.ts GLSL_GRASS_GROW).
 *
 * 1. Every green terrain type grows the same density, through the vertex table and through the shipped ground composite.
 * 2. A blade has no on / off distance: the shipped GLSL (tests/_harness/glslEval.ts) is walked in 5 cm steps over many blades. The rule it replaces is walked the same way as the control.
 * 3. The band reaches the program: GrassPass writes it into the uniform slot the shader reads (the pixels are the GL smoke's, "grass distance").
 */
import { describe, expect, it } from 'vitest';
import {
  GRASS_DEFAULTS, GRASS_DEFAULT_FADE_BAND_M, GRASS_DEFAULT_STYLE, GRASS_DENSITY_BY_TYPE, GRASS_STYLES, grassDensityOfType, grassInputForStyle, type GrassInput,
} from '../packages/acgl2/src/grass/contract.js';
import { GrassField } from '../packages/acgl2/src/grass/GrassField.js';
import { GRASS_MAX_RADIUS_M } from '../packages/acgl2/src/grass/contract.js';
import { GrassPass } from '../packages/acgl2/src/grass/GrassPass.js';
import { GLSL_GRASS_GROW, GRASS_FADE_SOLID, GRASS_U } from '../packages/acgl2/src/shaders/grass.js';
import { GLSL_GRASS_BLEND, GLSL_GRASS_COVER_GATE, GLSL_GRASS_GROUND } from '../packages/acgl2/src/shaders/grassGround.js';
import { acgl2GrassBandFromSearch, acgl2GrassRadiusFromSearch, createAcgl2Handle } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import { GrassHost } from '../packages/renderer/src/dreamweave/acgl2/grassHost.ts';
import { FakeSrc, block } from './_harness/grassFixtures.ts';
import { glslFunction } from './_harness/glslEval.ts';

const grab = (text: string, name: string): string => {
  const m = new RegExp(`(?:float|vec2) ${name}\\([^{]*\\{[\\s\\S]*?\\n\\}`).exec(text.replace(/^\s*\/\/.*$/gm, ''));
  if (!m) throw new Error(`no ${name} in the GLSL`);
  return m[0];
};

const GREEN = [1, 3, 9, 21, 28];
const density = glslFunction(grab(GLSL_GRASS_GROUND, 'grassTypeDensity'));
const cover = glslFunction(grab(GLSL_GRASS_GROUND, 'grassTypeCover'));
const gate = glslFunction(grab(GLSL_GRASS_COVER_GATE, 'grassCoverGate'));
const blend = glslFunction(grab(GLSL_GRASS_BLEND, 'grassGroundBlend'), { fns: { grassTypeDensity: density as never, grassTypeCover: cover as never } });
const keepOver = (base: number, over: number, opacity: number): number => {
  const g = blend(base, [over, 0, 0], [opacity, 0, 0], 0, [0, 0]) as unknown as [number, number];
  return g[0] * (gate(g[1]) as number);
};

const endDist = glslFunction(grab(GLSL_GRASS_GROW, 'grassEndDist'));
const growOf = glslFunction(grab(GLSL_GRASS_GROW, 'grassGrow'));
const SHIPPED = GRASS_STYLES[GRASS_DEFAULT_STYLE]!;
const R = SHIPPED.radiusM, FAR = SHIPPED.farDensity, BAND = SHIPPED.fadeBandM;
/** The blade's height weight at distance d, as the vertex stage works it out: nothing past the radius or its own end. */
const weight = (d: number, rnd: number, keep: number): number => {
  if (d >= R) return 0;
  const end = endDist(rnd, keep, FAR, R, BAND) as number;
  return d >= end ? 0 : growOf(d, end, BAND) as number;
};
/** The rule this replaces: on inside `rnd < keep * mix(1, farDensity, d / radius)`, faded over the last fadeFraction of the radius alone. */
const oldWeight = (d: number, rnd: number, keep: number): number => (d < R && rnd < keep * (1 + (FAR - 1) * d / R) ? Math.min(1, (R - d) / (R * SHIPPED.fadeFraction)) : 0);
/** The largest change of any one blade's weight over one 5 cm step of the character, over `n` blades, from outside the radius to the blade. */
const largestStep = (f: (d: number, rnd: number, keep: number) => number, n: number): number => {
  let worst = 0;
  for (let k = 0; k < n; k++) {
    const rnd = (k + 0.5) / n, keep = k % 3 === 0 ? 0.45 : 1;
    let prev = f(R + 0.05, rnd, keep);
    for (let i = Math.ceil(R / 0.05); i >= 0; i--) { const w = f(i * 0.05, rnd, keep); worst = Math.max(worst, Math.abs(w - prev)); prev = w; }
  }
  return worst;
};

describe('every green terrain type grows the same grass', () => {
  it('the vertex densities of 1, 3, 9, 21 and 28 are 1, and the brown ones are left as they were', () => {
    for (const t of GREEN) expect(grassDensityOfType(t), `type ${t}`).toBe(1);
    expect([grassDensityOfType(14), grassDensityOfType(4), grassDensityOfType(8), grassDensityOfType(29), grassDensityOfType(13)]).toEqual([0.25, 0.45, 0.15, 0, 0]);
    expect(Object.keys(GRASS_DENSITY_BY_TYPE).map(Number)).toEqual([1, 3, 4, 8, 9, 14, 21, 28]);
  });
  it('the shipped ground composite gives every green type, and every blend of two green types, the full keep', () => {
    for (const a of GREEN) for (const b of GREEN) for (const o of [0, 0.25, 0.5, 0.75, 1]) expect(keepOver(a, b, o), `${a} under ${b} at ${o}`).toBeCloseTo(1, 12);
    expect(keepOver(13, 21, 0)).toBe(0); // the control: bare rock under no grass
    expect(keepOver(13, 21, 1)).toBeCloseTo(1, 12);
  });
  it('a blend from a green type into SemiBarrenRock thins smoothly from 1 to 0.25 with no bare strip between', () => {
    for (const green of [1, 21]) for (const [base, over] of [[green, 14], [14, green]] as const) {
      let prev = keepOver(base, over, 0);
      expect(prev).toBeCloseTo(base === 14 ? 0.25 : 1, 12);
      for (let i = 1; i <= 100; i++) {
        const k = keepOver(base, over, i / 100);
        expect(k, `${base} under ${over} at ${i / 100}`).toBeGreaterThanOrEqual(0.25 - 1e-12);
        expect(Math.abs(k - prev)).toBeLessThanOrEqual(0.0075 + 1e-12);
        prev = k;
      }
      expect(prev).toBeCloseTo(over === 14 ? 0.25 : 1, 12);
    }
  });
  it('the window packs density 1 at every vertex of each green type', () => {
    for (const t of GREEN) {
      const src = new FakeSrc();
      src.put(5, 5, block(() => 0, () => t << 2));
      const f = new GrassField();
      f.update((5 * 8 + 4) * 24, (5 * 8 + 4) * 24, src);
      let full = 0;
      for (let i = 0; i < 100; i++) if (f.data[i * 4 + 1] === 1) full++;
      expect(full, `type ${t}`).toBe(81);
    }
  });
});

describe('a blade rises in over a band instead of switching on', () => {
  it('no blade changes by more than 1.5 * step / band over a 5 cm step of the character (the smoothstep\'s steepest slope); the old rule jumps by a whole blade', () => {
    const bound = 1.5 * 0.05 / BAND + 1e-6;
    expect(largestStep(weight, 600)).toBeLessThanOrEqual(bound);
    expect(largestStep(oldWeight, 600)).toBeGreaterThan(0.99); // the control: the same walk over the old rule finds the pop
  });
  it('the weight is 0 at the blade\'s own end distance and at the radius, 1 a whole band inside it, and a blade the old rule drew at a distance still is', () => {
    for (let k = 0; k < 200; k++) {
      const rnd = (k + 0.5) / 200;
      const end = endDist(rnd, 1, FAR, R, BAND) as number;
      expect(end).toBeGreaterThan(0);
      expect(end).toBeLessThanOrEqual(R);
      expect(weight(end, rnd, 1)).toBe(0);
      expect(weight(end - 0.01, rnd, 1)).toBeLessThan(0.001);
      if (end > BAND) expect(weight(end - BAND, rnd, 1)).toBeCloseTo(1, 12);
      expect(end).toBeGreaterThanOrEqual(Math.min(R, R * (1 - rnd) / (1 - FAR)));
    }
    expect(weight(R, 0.0001, 1)).toBe(0);
  });
  it('a point the keep rejects is never drawn; no thinning (farDensity 1) still ends at the radius; band 0 is a hard switch', () => {
    expect(endDist(0.5, 0.45, FAR, R, BAND)).toBe(0);
    expect(endDist(0, 0, FAR, R, BAND)).toBe(0);
    expect(endDist(0.999, 1, 1, R, BAND)).toBe(R);
    const end = endDist(0.7, 1, FAR, R, 0) as number;
    expect(end).toBeCloseTo(R * 0.3 / (1 - FAR), 9);
    expect(growOf(end - 0.01, end, 0)).toBe(1);
    expect(growOf(end + 0.01, end, 0)).toBe(0);
  });
  it('on grassland the amount of grass per m2 is what it was: height within 4 percent to 24 m, height x dither coverage within 3 percent in every 8 m ring', () => {
    const ring = (from: number, f: (d: number, rnd: number) => [number, number]): [number, number] => {
      let h = 0, area = 0, n = 0;
      for (let i = 0; i < 80; i++) {
        const d = from + (i + 0.5) / 10;
        for (let k = 0; k < 500; k++) { const [hh, c] = f(d, (k + 0.5) / 500); h += hh * d; area += hh * c * d; }
        n += 500 * d;
      }
      return [SHIPPED.density * h / n, SHIPPED.density * area / n];
    };
    const before = (d: number, rnd: number): [number, number] => { const w = oldWeight(d, rnd, 1); return w > 0 ? [1, w] : [0, 0]; };
    const after = (d: number, rnd: number): [number, number] => { const g = weight(d, rnd, 1); return [g, Math.min(1, g * GRASS_FADE_SOLID)]; };
    for (const from of [0, 8, 16, 24]) {
      const a = ring(from, before), b = ring(from, after);
      expect(Math.abs(b[1] - a[1]) / a[1], `ring ${from}: coverage ${a[1]} -> ${b[1]}`).toBeLessThan(0.03);
      if (from < 24) expect(Math.abs(b[0] - a[0]) / a[0], `ring ${from}: height ${a[0]} -> ${b[0]}`).toBeLessThan(0.04);
    }
  });
});

describe('the band reaches the program', () => {
  const staged = (input: GrassInput): number[] => {
    const src = new FakeSrc();
    src.put(5, 5, block(() => 0, () => 1 << 2));
    const pass = new GrassPass({ gl: null as never, cache: null as never, executor: null as never, field: new GrassField(), program: () => null, bindFrame: () => {} });
    pass.stage(input, [(5 * 8 + 4) * 24, 50, (5 * 8 + 4) * 24], src);
    const p = pass as unknown as { layers: Array<{ uni: Float32Array }>; layerCount: number };
    return p.layers.slice(0, p.layerCount).map((l) => l.uni[GRASS_U.band]!);
  };
  it('GrassPass writes it into u_g[3].w for today\'s blades, the shipped cards and both layers of the hybrid', () => {
    expect(GRASS_U.band).toBe(15);
    expect(staged({ ...GRASS_DEFAULTS, fadeBandM: 5, timeSec: 0 })).toEqual([5]);
    expect(staged(grassInputForStyle(GRASS_DEFAULT_STYLE, { ...GRASS_DEFAULTS, fadeBandM: 1, timeSec: 0 }))).toEqual([GRASS_DEFAULT_FADE_BAND_M]);
    expect(staged(grassInputForStyle(7, { ...GRASS_DEFAULTS, timeSec: 0 }))).toEqual([8, 8]);
    expect(staged({ ...GRASS_DEFAULTS, fadeBandM: -1, timeSec: 0 })).toEqual([0]);
  });
  it('the radius knob: ?acgl2grassradius and knobs.grassRadius override the look\'s radius, absent leaves it, and double the shipped radius fits the terrain window', () => {
    expect(['?acgl2grassradius=64', '?acgl2grassradius=2', '?acgl2grassradius=1', '?acgl2grassradius=71', '?acgl2grassradius=x', ''].map(acgl2GrassRadiusFromSearch)).toEqual([64, 2, null, null, null, null]);
    expect(createAcgl2Handle('?acgl2grassradius=64').knobs.grassRadius).toBe(64);
    const host = new GrassHost({ record: { eligible: true, effect: true, shadows: false, high: false } });
    const own = host.input(null, 1)!.radiusM;
    expect(host.input(null, 1, null, null, null, null, 2 * own)!.radiusM).toBe(2 * own);
    expect(host.input(null, 1)!.radiusM).toBe(own); // the next frame does not keep the knob's value
    expect(2 * own).toBeLessThanOrEqual(GRASS_MAX_RADIUS_M);
  });
  it('the live knob: ?acgl2grassband and knobs.grassBand override the look\'s band, and absent leaves it', () => {
    expect(['?acgl2grassband=6', '?acgl2grassband=0', '?acgl2grassband=2.5', '?acgl2grassband=99', '?acgl2grassband=x', ''].map(acgl2GrassBandFromSearch)).toEqual([6, 0, 2.5, null, null, null]);
    expect(createAcgl2Handle('?acgl2grassband=6').knobs.grassBand).toBe(6);
    const host = new GrassHost({ record: { eligible: true, effect: true, shadows: false, high: false } });
    expect(host.input(null, 1, null, null, null, 3)!.fadeBandM).toBe(3);
    expect(host.input(null, 1, null, null, null, null)!.fadeBandM).toBe(GRASS_DEFAULT_FADE_BAND_M); // the next frame does not keep the knob's value
  });
});
