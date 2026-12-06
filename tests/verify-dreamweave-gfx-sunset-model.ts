/**
 * Sunset model (Enhanced graphics effect): the S(e) strength curve, the weather and override factors, and the colour derivation
 * from the live retail sun, fog and ambient, including all 20 retail day groups from the DAT.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import * as THREE from 'three';
import { existsSync } from 'node:fs';
import { dataPath, openDat } from './_harness/dat.js';
import { mathObjectsMadeBy } from './_harness/allocCounter.js';
import { BLOOM_SKY_CEILING } from '../packages/renderer/src/dreamweave/gfx/post/bloom.js';
import { SkyboxRenderer } from '../packages/renderer/src/effects/SkyboxRenderer.js';
import {
  createSunsetColours, deriveSunsetColours, overrideFactor, sunsetLuma, sunsetStrength, weatherFactor,
} from '../packages/renderer/src/dreamweave/gfx/sunset/model.js';
import { SUNSET_FOG_PULL, SUNSET_MAX_LUMA } from '../packages/renderer/src/dreamweave/gfx/sunset/tuning.js';

describe('sunset model: S(e)', () => {
  it('pins the spec breakpoints and smoothstep midpoints', () => {
    for (const e of [90, 20, 12]) expect(sunsetStrength(e)).toBe(0);
    expect(sunsetStrength(6)).toBeCloseTo(0.35, 12);
    expect(sunsetStrength(0)).toBeCloseTo(0.7, 12);
    expect(sunsetStrength(-5)).toBeCloseTo(0.85, 12);
    for (const e of [-10, -14, -18]) expect(sunsetStrength(e)).toBe(1);
    expect(sunsetStrength(-22)).toBeCloseTo(0.5, 12);
    for (const e of [-26, -40, -90]) expect(sunsetStrength(e)).toBe(0);
    for (const e of [NaN, Infinity, -Infinity]) expect(sunsetStrength(e)).toBe(0);
  });
  it('rises monotonically from 12 to -10, falls from -18 to -26, with no step over 0.002 per 0.01 deg', () => {
    let prev = sunsetStrength(14);
    for (let i = 0; i <= 4400; i++) {
      const e = 14 - i * 0.01;
      const s = sunsetStrength(e);
      expect(Math.abs(s - prev)).toBeLessThan(0.002);
      if (e > -10) expect(s).toBeGreaterThanOrEqual(prev - 1e-12);
      if (e < -18) expect(s).toBeLessThanOrEqual(prev + 1e-12);
      prev = s;
    }
  });
});

describe('sunset model: weather and override', () => {
  it('W by day-group name', () => {
    expect(['Sunny', 'Clear', 'Cloudy', 'Rainy', 'Unknown', ''].map(weatherFactor)).toEqual([1, 1, 0.35, 0.35, 1, 1]);
  });
  it('override scales by 1 - transition, 0 at and past 1, 1 without one', () => {
    expect([overrideFactor(false, 0.7), overrideFactor(true, 0), overrideFactor(true, 0.5), overrideFactor(true, 1), overrideFactor(true, 1.2)]).toEqual([1, 1, 0.5, 0, 0]);
  });
});

const raw = (hex: number) => new THREE.Color().setRGB(((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255);

describe('sunset model: colours', () => {
  const out = createSunsetColours();
  it('at S = 0 the glow is the saturated sun; at S = 1 it is pulled SUNSET_FOG_PULL toward the fog', () => {
    // Cloudy 0.90: sun ff96a0, fog 5a3c3c, ambient c864ff
    deriveSunsetColours({ sun: raw(0xff96a0), fog: raw(0x5a3c3c), ambient: raw(0xc864ff) }, 0, out);
    const g0 = out.glow.clone();
    deriveSunsetColours({ sun: raw(0xff96a0), fog: raw(0x5a3c3c), ambient: raw(0xc864ff) }, 1, out);
    const want = g0.clone().lerp(raw(0x5a3c3c), SUNSET_FOG_PULL);
    expect(out.glow.r).toBeCloseTo(want.r, 9); expect(out.glow.g).toBeCloseTo(want.g, 9); expect(out.glow.b).toBeCloseTo(want.b, 9);
    // the S = 0 glow is the saturated sun: more chroma than the sun
    const sun = raw(0xff96a0);
    expect(Math.max(g0.r, g0.g, g0.b) - Math.min(g0.r, g0.g, g0.b)).toBeGreaterThan(Math.max(sun.r, sun.g, sun.b) - Math.min(sun.r, sun.g, sun.b));
  });
  it('golden g0, upper and belt for sun ff96a0 / fog 5a3c3c / ambient c864ff, hand-computed from the formulas', () => {
    // l = 0.2126 r + 0.7152 g + 0.0722 b = 0.6786078431372549 (sun luma)
    // g0 = clamp01(l + (c - l) * 1.4) = [1 (1.1250 clamped), 0.552086274509804, 0.6069882352941176]; at S = 0 the glow is g0 (luma 0.65, under the cap)
    // upper = g0 lerp ambient(c864ff = [0.784313.., 0.392156.., 1]) by 0.6; belt = same by 0.5 (both luma < 1, so the cap leaves them)
    deriveSunsetColours({ sun: raw(0xff96a0), fog: raw(0x5a3c3c), ambient: raw(0xc864ff) }, 0, out);
    const near = (c: THREE.Color, want: readonly number[]) => { expect(c.r).toBeCloseTo(want[0], 9); expect(c.g).toBeCloseTo(want[1], 9); expect(c.b).toBeCloseTo(want[2], 9); };
    near(out.glow, [1, 0.552086274509804, 0.6069882352941176]);
    near(out.upper, [0.8705882352941177, 0.45612862745098043, 0.8427952941176471]);
    near(out.belt, [0.892156862745098, 0.472121568627451, 0.8034941176470588]);
  });
  it('fogPull = 1 at s = 1 puts the glow exactly on the fog colour (fog already under the luma cap)', () => {
    const fog = raw(0x5a3c3c);
    expect(sunsetLuma(fog)).toBeLessThan(SUNSET_MAX_LUMA);
    deriveSunsetColours({ sun: raw(0xff96a0), fog, ambient: raw(0xc864ff) }, 1, out, 1);
    expect(out.glow.r).toBeCloseTo(fog.r, 12); expect(out.glow.g).toBeCloseTo(fog.g, 12); expect(out.glow.b).toBeCloseTo(fog.b, 12);
  });
  it('tint and upperTint have max channel 1 (a tint only darkens); every colour finite, in [0, 1], luma <= SUNSET_MAX_LUMA < BLOOM_SKY_CEILING', () => {
    expect(SUNSET_MAX_LUMA).toBeLessThan(BLOOM_SKY_CEILING);
    for (const [sun, fog, amb] of [[0xffffff, 0xffffff, 0xffffff], [0xffff96, 0x5a3c3c, 0xc8b4ff], [0xe1cca0, 0x5a3c3c, 0xc864ff], [0xffb9b4, 0x5a3c3c, 0xc864ff]] as const) {
      for (const s of [0, 0.35, 0.7, 1]) {
        expect(deriveSunsetColours({ sun: raw(sun), fog: raw(fog), ambient: raw(amb) }, s, out)).toBe(true);
        for (const c of [out.glow, out.upper, out.belt, out.tint, out.upperTint]) {
          for (const v of [c.r, c.g, c.b]) { expect(Number.isFinite(v)).toBe(true); expect(v).toBeGreaterThanOrEqual(0); expect(v).toBeLessThanOrEqual(1); }
        }
        for (const c of [out.glow, out.upper, out.belt]) expect(sunsetLuma(c)).toBeLessThanOrEqual(SUNSET_MAX_LUMA + 1e-9);
        expect(Math.max(out.tint.r, out.tint.g, out.tint.b)).toBeCloseTo(1, 9);
        expect(Math.max(out.upperTint.r, out.upperTint.g, out.upperTint.b)).toBeCloseTo(1, 9);
      }
    }
  });
  it('the luma cap holds for inputs above 1 (bytes never reach it), with an uncapped control', () => {
    const big = new THREE.Color(2, 2, 2);
    expect(deriveSunsetColours({ sun: big, fog: big, ambient: big }, 1, out)).toBe(true);
    // Control: the uncapped colours exceed the cap (the model clamps the saturated sun to 1, so the ambient above 1 drives the mix).
    const uncapped = (a: THREE.Color, b: THREE.Color, t: number): number => sunsetLuma(a.clone().lerp(b, t));
    const g0 = new THREE.Color(1, 1, 1);   // the clamp01'd saturated sun
    expect(uncapped(g0, big, 0.6)).toBeGreaterThan(SUNSET_MAX_LUMA);   // upper before the cap
    expect(uncapped(g0, big, 0.5)).toBeGreaterThan(SUNSET_MAX_LUMA);   // belt before the cap
    expect(sunsetLuma(out.upper)).toBeCloseTo(SUNSET_MAX_LUMA, 9);
    expect(sunsetLuma(out.belt)).toBeCloseTo(SUNSET_MAX_LUMA, 9);
    expect(sunsetLuma(out.glow)).toBeLessThanOrEqual(SUNSET_MAX_LUMA + 1e-9);
    // The cap keeps the hue: channel ratios stay equal for a grey input.
    expect(out.upper.r).toBeCloseTo(out.upper.g, 9);
  });
  it('a non-finite input returns false and zeroes every output', () => {
    deriveSunsetColours({ sun: raw(0xff96a0), fog: raw(0x5a3c3c), ambient: raw(0xc864ff) }, 1, out);
    expect(deriveSunsetColours({ sun: new THREE.Color(NaN, 0, 0), fog: raw(0x5a3c3c), ambient: raw(0xc864ff) }, 1, out)).toBe(false);
    expect([out.glow, out.upper, out.belt, out.tint, out.upperTint].every((c) => c.r === 0 && c.g === 0 && c.b === 0)).toBe(true);
  });
  it('dawn colours are cooler than dusk: Sunny 0.21 (sun fad797, fog 3c3c50, amb bebeff) vs Sunny 0.90 (ffff96, 5a3c3c, c8b4ff)', () => {
    deriveSunsetColours({ sun: raw(0xfad797), fog: raw(0x3c3c50), ambient: raw(0xbebeff) }, 1, out); const dawn = out.glow.clone();
    deriveSunsetColours({ sun: raw(0xffff96), fog: raw(0x5a3c3c), ambient: raw(0xc8b4ff) }, 1, out);
    expect(dawn.b / dawn.r).toBeGreaterThan(out.glow.b / out.glow.r);
  });
  it('allocates no Color/Vector3/Matrix4 over 100 calls', () => {
    const inp = { sun: raw(0xff96a0), fog: raw(0x5a3c3c), ambient: raw(0xc864ff) };
    deriveSunsetColours(inp, 1, out);
    const made = mathObjectsMadeBy(() => { for (let i = 0; i < 100; i++) deriveSunsetColours(inp, (i % 11) / 10, out); });
    expect(made).toEqual({ vector3: 0, color: 0, matrix4: 0 });
  });
});

const datPath = dataPath('dat/client_portal.dat');
describe.skipIf(!existsSync(datPath))('sunset model: all 20 retail day groups', () => {
  let sb: SkyboxRenderer;
  beforeAll(async () => {
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    const { RegionDesc } = await import('../packages/dat-parser/src/file-types/RegionDesc.js');
    const rd = new RegionDesc(new DatReader(openDat(datPath).getFileData(0x13000000)!));
    sb = new SkyboxRenderer(rd.skyInfo, rd.gameTime);
  });
  const inputsAt = (group: number, t: number) => {
    sb.pinDayGroup(group);
    sb.updateTimeOfDay(t);
    return { sun: sb.directionalLight.color.clone(), fog: sb.horizonColor.clone(), ambient: sb.ambient.color.clone() };
  };
  it('dusk 0.80..0.96 and dawn 0.14..0.30 (step 0.01), S in {0, 0.35, 0.7, 1}: finite, in [0, 1], under the luma cap', () => {
    const out = createSunsetColours();
    let n = 0;
    for (let g = 0; g < 20; g++) {
      const ts = [...Array.from({ length: 17 }, (_, i) => 0.80 + i * 0.01), ...Array.from({ length: 17 }, (_, i) => 0.14 + i * 0.01)];
      for (const t of ts) {
        const inp = inputsAt(g, t);
        for (const s of [0, 0.35, 0.7, 1]) {
          expect(deriveSunsetColours(inp, s, out)).toBe(true);
          for (const c of [out.glow, out.upper, out.belt, out.tint, out.upperTint]) {
            for (const v of [c.r, c.g, c.b]) { expect(Number.isFinite(v)).toBe(true); expect(v).toBeGreaterThanOrEqual(0); expect(v).toBeLessThanOrEqual(1); }
          }
          for (const c of [out.glow, out.upper, out.belt]) expect(sunsetLuma(c)).toBeLessThanOrEqual(SUNSET_MAX_LUMA + 1e-9);
          n++;
        }
      }
    }
    expect(n).toBe(20 * 34 * 4);
  });
  it('hue sanity at t 0.88, S = 1 (the raw S Task 4 passes; W is applied afterwards): Sunny #0 glow is gold (g > b); Cloudy #12 glow is red-dominant', () => {
    expect(sb.dayGroups[0].name).toBe('Sunny');
    expect(sb.dayGroups[12].name).toBe('Cloudy');
    const out = createSunsetColours();
    // Sunny #0 glow  = (0.6980, 0.6326, 0.4321): r > g > b, gold
    deriveSunsetColours(inputsAt(0, 0.88), 1, out);
    expect(out.glow.g).toBeGreaterThan(out.glow.b);
    // Cloudy #12 glow = (0.7412, 0.5233, 0.4872): sun ffd0d3 pulled toward the sandy fog c7b6a8 leaves it red-dominant (salmon), not b >= g pink
    deriveSunsetColours(inputsAt(12, 0.88), 1, out);
    expect(out.glow.r).toBeGreaterThan(out.glow.g);
    expect(out.glow.r).toBeGreaterThan(out.glow.b);
  });
});
