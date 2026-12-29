/**
 * acgl2 Enhanced water, level 2 (E12, docs/acgl2-dropped-enhanced.md section 12): sky reflection, ripples, sun and moon glints, shore foam and depth tint on Medium and High, on top of E11's level 1.
 * Each link of the path is pinned where it can break:
 *   1. OFF = E11's look: the level 1 `landWater` text (and the plain `land` text) is byte for byte what the batch tree produced up to and including the E11 merge, i.e. with E12's shader hunks reverted (sha256 re-derived for batch B; see the comment at the pin);
 *   2. the level 2 text: its own program, a Water block that grows, a sampler for the cube, the shipped final colour driven by the water share and the fine-block flag;
 *   3. the GLSL terms EVALUATED from the shipped text against values worked by hand from the OLD formulas (95ea11c5 water/patch.ts), so a swapped constant or a lost term fails;
 *   4. the real frame path: the gate (level 2 and up only), the sky cube's life (made only while level 2 is asked for, bound for the draw, unbound then freed when it goes off), the program's own failure,
 *      the Water block's bytes, and the level 1 / off GL streams unchanged;
 *   5. the host: the sun glint, the night weight and the moons, written from the sun record and the sky discs.
 */
import { preDistanceFog } from './_harness/preDistanceFog.ts';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { PIPE_LAND, PIPE_MESH_CLIP, type FrameInput } from '../packages/acgl2/src/index.js';
import { PASS_CLIP_A2C } from '../packages/acgl2/src/shaders/common.js';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.js';
import { REC_INTS } from '../packages/acgl2/src/draw/Executor.js';
import { TEX_UNIT_WATER, WATER_SKY_CUBE_UNIT } from '../packages/acgl2/src/gl/Units.js';
import { programSources, waterLevel2ProgramSources, waterProgramSources } from '../packages/acgl2/src/shaders/index.js';
import {
  GLSL_WATER_FRAGMENT, GLSL_WATER_FRAGMENT_L2, GLSL_WA_DEPTH_TINT, GLSL_WA_FOAM_BAND, GLSL_WA_FRESNEL_MIX, GLSL_WA_GLINTS, GLSL_WA_REFL_CAP, GLSL_WA_REFL_TINT_WEIGHT, GLSL_WA_SHADE_COMPOSITE, GLSL_WA_SKY_AT,
  GLSL_WA_SKY_MIX, GLSL_WA_SCHLICK,
} from '../packages/acgl2/src/shaders/water.js';
import { WATER_BLOCK2_BYTES, WATER_BLOCK2_FLOATS, WATER_BLOCK2_OFFSET, WATER_BLOCK_BYTES, WATER_LOOK2, WATER_SKY_LOD, WATER_TIME_PERIOD_S, WATER_TINTS, srgbEncode, waterClock } from '../packages/acgl2/src/water/contract.js';
import { WaterSystem } from '../packages/acgl2/src/water/WaterSystem.js';
import { SKY_PROBE_WATER } from '../packages/acgl2/src/sky/SkyProbe.js';
import { WATER_MOON_GLINT_FADE_Y, WATER_MOON_GLINT_SCALE, createWaterRecord, waterNightness, waterRecord, glintFade } from '../packages/world-geom/src/records/water.js';
import { skyDiscDirection } from '../packages/world-geom/src/records/skyDisc.js';
import { createSkyGradientRecord } from '../packages/world-geom/src/records/skyGradient.js';
import { createSkyFogRecord } from '../packages/world-geom/src/records/skyLight.js';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';
import { WaterHost, installWater } from '../packages/renderer/src/dreamweave/acgl2/waterHost.ts';
import { cameraRecordOf } from './_harness/cameraRecordOf.ts';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { glslFunction, type GVal } from './_harness/glslEval.ts';
import { addChain, addMesh, blockId, frame, matrix, rig } from './_harness/acgl2WorldRig.ts';
import type { LayerTexMerge } from '../packages/world-geom/src/index.js';
import { preSharedLandFragment } from './_harness/preSharedLandFragment.ts';
import { preSoftShadow } from './_harness/preSoftShadow.ts';

const PARAMS = { partsPerRow: 256, surfacesPerRow: 512 };
const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const near = (got: GVal, want: readonly number[], digits = 9): void => { for (let i = 0; i < want.length; i++) expect((got as number[])[i], `channel ${i}`).toBeCloseTo(want[i], digits); };

describe('OFF = E11: the level 1 programs are byte for byte what E11 shipped', () => {
  // sha256 of the text with E12's shader hunks reverted. Re-derived for batch B (E5's HDR ceiling and E14's haze fog colour changed the land text after the first values were taken at E11's head b9b07e994): the batch B
  // tree up to and including the E11 merge (its shaders dir is the E12 merge's first parent: the E12 merge changed that dir only by E12's own hunks), run through waterProgramSources / programSources({ partsPerRow: 256, surfacesPerRow: 512 }) in a scratch worktree, never the tip's own output
  it('the landWater fragment and vertex text hash to the E11 head values, and so does the plain land program (nothing a level 2 build adds reaches level 1)', () => {
    const w = waterProgramSources(PARAMS)[0];
    expect(sha(preSharedLandFragment(preDistanceFog(preSoftShadow(w.fragment))))).toBe('9c7d694a0417c347e0b945a7e9e4dc4e73d3862692b17d064aff873be183f12a');
    expect(sha(preDistanceFog(w.vertex))).toBe('5c503aa4d6c3e7095e31b295078954b6cc4e772e2f7690c378d04ae95021e257');
    const land = programSources(PARAMS).find((s) => s.name === 'land')!;
    expect(sha(preSharedLandFragment(preDistanceFog(preSoftShadow(land.fragment))))).toBe('5768dde711849af7eea9b40f3e12d3201bdb8c5c8c7317e273102cc02622efa1');
    expect(sha(preDistanceFog(land.vertex))).toBe('5c503aa4d6c3e7095e31b295078954b6cc4e772e2f7690c378d04ae95021e257');
  });
  it('waterProgramSources still makes exactly landWater, and programSources never lists a water program', () => {
    expect(waterProgramSources(PARAMS).map((s) => s.name)).toEqual(['landWater']);
    expect(programSources(PARAMS).some((s) => s.name.startsWith('landWater'))).toBe(false);
    expect(GLSL_WATER_FRAGMENT).not.toContain('u_waSkyCube');
    expect(GLSL_WATER_FRAGMENT).not.toContain('retailColorWater2');
  });
});

describe('the level 2 program text', () => {
  const l2 = waterLevel2ProgramSources(PARAMS);
  it('is one program, landWater2, with the land vertex shader unchanged', () => {
    expect(l2.map((s) => s.name)).toEqual(['landWater2']);
    expect(l2[0].vertex).toBe(programSources(PARAMS).find((s) => s.name === 'land')!.vertex);
  });
  it('the ripple, foam scroll and pulse read the host-reduced phases (u_waRip, u_waFoam), not the wrapped water clock: no u_waMisc.x in any of those three terms', () => {
    const frag = l2[0].fragment;
    expect(frag).toContain('vec4 u_waRip;'); expect(frag).toContain('vec4 u_waFoam;');
    for (const t of ['+ u_waRip.xy,', '+ u_waRip.zw,', 'vec2( u_waFoam.x, 0.0 )', 'sin( u_waFoam.y + fn.x * 6.2832 )']) expect(frag, t).toContain(t);
    const from = frag.indexOf('float dwWaRippleKeep('), to = frag.indexOf('float dwWaFoamBand(');
    expect(from).toBeGreaterThan(-1); expect(to, 'a missing name would leave an empty slice that contains nothing').toBeGreaterThan(from);
    const ripple = frag.slice(from, to); // the keep share, the far ripples and the ripple
    expect(ripple).toContain('vec2 dwWaRippleFar('); expect(ripple).toContain('vec4 dwWaRipple(');
    const foam = frag.slice(frag.indexOf('float dwWaFoamWeight'), frag.indexOf('float dwWaFoamWeight') + 700);
    expect(ripple).not.toContain('u_waMisc'); expect(foam).not.toContain('u_waMisc');
    expect(waterProgramSources(PARAMS)[0].fragment).not.toContain('u_waRip'); // level 1 never sees it
  });
  it('declares the grown Water block and the cube sampler, depth-tints through waLayer over waLayerRaw, and writes o_color from retailColorWater2', () => {
    const f = l2[0].fragment;
    expect(f).toContain('vec4 u_waMoon1;');
    expect(f).toContain('uniform samplerCube u_waSkyCube;');
    expect(f).toContain('vec3 waLayerRaw(');
    expect(f).toContain('g_waShore = fld.g;');
    expect(f).toMatch(/o_color = vec4\(retailColorWater2\(/);
    expect(f).not.toMatch(/o_color = vec4\(retailColorWater\(/);
    // the level 1 text keeps its own block and layer sampler
    expect(GLSL_WATER_FRAGMENT).not.toContain('vec4 u_waSun;');
    expect(GLSL_WATER_FRAGMENT_L2.startsWith('layout(std140) uniform Water {')).toBe(true);
  });
  it('THE SHIPPED statement drives it: the o_color expression, evaluated, hands the water share and the fine-block flag to retailColorWater2', () => {
    const m = [...l2[0].fragment.matchAll(/o_color = vec4\(([^;]*retailColorWater2[^;]*), 1\.0\);/g)].pop() ?? null;
    expect(m, 'the variant writes o_color from one expression').not.toBeNull();
    let seen: GVal[] = [];
    const probe = glslFunction(`float probe( vec3 texel, vec3 v_light, vec3 glow, vec2 v_fog, vec4 v_fogRel, vec3 v_rel, float wW, int v_side ) { return ${m![1]}; }`, {
      names: { false: 0, true: 1, dpx: [0.1, 0], dpy: [0, 0.2], cs: 24 },
      fns: {
        fragFog: (v) => v, /* the fog stage hands the vertex factor on (the per-pixel factor is pinned by verify-acgl2-fog-anchor.ts) */ shadedLight: (c) => c, retailColorWater2: (...a) => { seen = a; return 7; } },
    });
    expect(probe([0.1, 0.2, 0.3], [0.5, 0.5, 0.5], [0, 0, 0], [0, 1], [0, 0, 0, 1], [1, 2, 3], 0.6, 8)).toBe(7);
    expect(seen[4]).toBe(0.6); // the water share
    expect(seen[5]).toBe(1); // v_side == 8: a full-resolution block draws foam
    probe([0.1, 0.2, 0.3], [0.5, 0.5, 0.5], [0, 0, 0], [0, 1], [0, 0, 0, 1], [1, 2, 3], 0.6, 4);
    expect(seen[5]).toBe(0); // a reduced block does not (the old build drew none on its coarse materials)
  });
});

describe('level 2 GLSL terms EVALUATED from the shipped text, against the old formulas worked by hand', () => {
  const pow = (a: GVal, b: GVal): GVal => (a as number) ** (b as number);
  const schlick = glslFunction(GLSL_WA_SCHLICK, { fns: { pow } });
  const skyMix = glslFunction(GLSL_WA_SKY_MIX);
  const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

  it('foam band (patch.ts:220): 0 at the edges 0.35 and 0.8, 1 at the middle 0.575, 0.7407 at 0.5', () => {
    const band = glslFunction(GLSL_WA_FOAM_BAND);
    expect(band(0.35)).toBeCloseTo(0, 9); expect(band(0.8)).toBeCloseTo(0, 9); expect(band(0.575)).toBeCloseTo(1, 9);
    expect(band(0.5)).toBeCloseTo(0.7407407, 6);
    expect(band(0.2)).toBe(0); expect(band(1)).toBe(0); // fully land and fully water have no foam: the cell grid is not needed
  });
  it('the Fresnel cap is 0.3 by day and rises by 0.35 at full night (patch.ts:171, constants.ts:16, uniforms.ts:99)', () => {
    const cap = glslFunction(GLSL_WA_REFL_CAP);
    expect(cap(1, 0)).toBeCloseTo(0.3, 9); expect(cap(1, 1)).toBeCloseTo(0.65, 9); expect(cap(1, 0.5)).toBeCloseTo(0.475, 9); expect(cap(0.1, 0)).toBeCloseTo(0.1, 9);
  });
  it('the Fresnel mix is mix(body, sky, fr) by day and darkens the body by 1 - 0.65 * night at night', () => {
    const mixFn = glslFunction(GLSL_WA_FRESNEL_MIX);
    near(mixFn([0.4, 0.5, 0.6], [0.8, 0.8, 0.8], 0.25, 0), [0.4 + 0.1, 0.5 + 0.075, 0.6 + 0.05]);
    near(mixFn([0.4, 0.5, 0.6], [0.8, 0.8, 0.8], 0.25, 1), [0.4 * 0.35 * 0.75 + 0.2, 0.5 * 0.35 * 0.75 + 0.2, 0.6 * 0.35 * 0.75 + 0.2]);
  });
  it('the reflection hue tint weight is 0.6 on the gradient and 0.2 on the real sky (constants.ts:19,28)', () => {
    const w = glslFunction(GLSL_WA_REFL_TINT_WEIGHT);
    expect(w(0)).toBeCloseTo(0.6, 9); expect(w(1)).toBeCloseTo(0.2, 9); expect(w(0.5)).toBeCloseTo(0.4, 9);
  });
  it('the glints: the sun lobe is cos^200 along the reflect vector, each moon cos^60 times its strength (patch.ts:331-333)', () => {
    const lobes = glslFunction(GLSL_WA_GLINTS, { fns: { pow, dot: (a, b) => (a as number[]).reduce((s, x, i) => s + x * (b as number[])[i], 0) } });
    const g = (...a: GVal[]): GVal => lobes(...a, 0); // no spread: every slope fits the pixel (the spread is tests/verify-acgl2-water-ripple-filter.ts)
    const dir = (deg: number): number[] => [Math.sin((deg * Math.PI) / 180), Math.cos((deg * Math.PI) / 180), 0];
    const sun = [0, 1, 0], sunCol = [0.8, 0.7, 0.6], none = [0, 1, 0, 0];
    near(g(sun, sun, sunCol, none, none), sunCol); // along the sun: its colour
    const c5 = Math.cos((5 * Math.PI) / 180);
    near(g(dir(5), sun, sunCol, none, none), sunCol.map((c) => c * c5 ** 200));
    near(g(dir(0), [1, 0, 0], [0, 0, 0], [0, 1, 0, 0.35], none), [0.35, 0.35, 0.35]); // a moon straight above: its strength on every channel
    const a30 = Math.cos((30 * Math.PI) / 180);
    near(g(dir(0), [1, 0, 0], [0, 0, 0], [dir(30)[0], dir(30)[1], 0, 0.35], [0, 1, 0, 0.1]), [0.35 * a30 ** 60 + 0.1, 0.35 * a30 ** 60 + 0.1, 0.35 * a30 ** 60 + 0.1]);
    near(g(dir(80), sun, sunCol, none, none), [0, 0, 0], 6); // far from the sun: no glint
  });
  it('the sky: the gradient at skyOn 0 (the cube is never sampled), the cube at skyOn 1, lifted to the horizon, read at the fixed level (patch.ts:162)', () => {
    const sampled: GVal[][] = [];
    const at = glslFunction(GLSL_WA_SKY_AT, { names: { u_waSkyCube: 0 }, fns: { dwWaSkyMix: (h, z, y) => skyMix(h, z, y), textureLod: (...a) => { sampled.push(a); return [0.1, 0.9, 0.5, 1]; } } });
    const H = [0.8, 0.6, 0.4], Z = [0.2, 0.2, 0.8];
    near(at([0, 0.3, 1], H, Z, 0), [lerp(0.8, 0.2, 0.5), lerp(0.6, 0.2, 0.5), lerp(0.4, 0.8, 0.5)]); // smoothstep(0, 0.6, 0.3) = 0.5
    expect(sampled).toHaveLength(0);
    near(at([0, -0.2, 1], H, Z, 1), [0.1, 0.9, 0.5]);
    expect(sampled).toHaveLength(1);
    expect((sampled[0][1] as number[])[1]).toBeCloseTo(0.0001, 9); // a ray below the horizon reads the horizon texel
    expect(sampled[0][2]).toBe(WATER_SKY_LOD);
    near(at([0, 0.3, 1], H, Z, 0.5), [lerp(lerp(0.8, 0.2, 0.5), 0.1, 0.5), lerp(lerp(0.6, 0.2, 0.5), 0.9, 0.5), lerp(lerp(0.4, 0.8, 0.5), 0.5, 0.5)]);
  });
  it('the water colour of a fragment: lit against the hue-tinted reflection, plus the glint, clamped, by the water share (patch.ts:325-334)', () => {
    const w = glslFunction(GLSL_WA_REFL_TINT_WEIGHT);
    const fres = glslFunction(GLSL_WA_FRESNEL_MIX);
    const comp = glslFunction(GLSL_WA_SHADE_COMPOSITE, { fns: { dwWaReflTintWeight: (s) => w(s), dwWaFresnelMix: (...a) => fres(...a) } });
    const lit = [0.4, 0.5, 0.6], refl = [0.7, 0.8, 0.9], glint = [0.05, 0.05, 0.05];
    /** The old formulas by hand: hue = lit / max(lit); refl *= mix(1, hue, k); d' = mix(lit, refl, fr) (+ night body); out = mix(lit, min(d' + glint, 1), weight). */
    const want = (weight: number, fr: number, night: number, skyOn: number, g = glint): number[] => {
      const k = lerp(0.6, 0.2, skyOn), mx = Math.max(...lit, 0.05);
      return lit.map((c, i) => {
        const tinted = refl[i] * lerp(1, c / mx, k);
        const body = c * (1 - (1 - 0.35) * night);
        return lerp(c, Math.min(lerp(body, tinted, fr) + g[i], 1), weight);
      });
    };
    near(comp(lit, 0.5, refl, glint, 0.2, 0, 0, 1), want(0.5, 0.2, 0, 0));
    near(comp(lit, 1, refl, glint, 0.2, 0, 1, 1), want(1, 0.2, 0, 1)); // the real sky weighs the hue tint 0.2
    near(comp(lit, 1, refl, glint, 0.3, 1, 0, 1), want(1, 0.3, 1, 0)); // night
    near(comp(lit, 0, refl, glint, 0.3, 0, 0, 1), lit); // no water share: the lit colour untouched
    near(comp(lit, 1, refl, [0.9, 0.9, 0.9], 0.3, 0, 0, 1), want(1, 0.3, 0, 0, [0.9, 0.9, 0.9])); // the clamp
    expect(Math.max(...(comp(lit, 1, refl, [0.9, 0.9, 0.9], 0.3, 0, 0, 1) as number[]))).toBe(1);
    // E5: the clamp is the frame's HDR ceiling, not a hard 1.0: with the ceiling at 1.3 a glint above 1.0 survives, capped at 1.3, and below 1.0 nothing changes
    const bloom = comp(lit, 1, refl, [0.9, 0.9, 0.9], 0.3, 0, 0, 1.3) as number[];
    expect(Math.max(...bloom)).toBeGreaterThan(1.0); expect(Math.max(...bloom)).toBeLessThanOrEqual(1.3);
    near(comp(lit, 1, refl, [3, 3, 3], 0.3, 0, 0, 1.3), [1.3, 1.3, 1.3]);
    near(comp(lit, 0.5, refl, glint, 0.2, 0, 0, 1.3), want(0.5, 0.2, 0, 0));
  });
  it('the depth tint presets are the OLD linear multipliers, sRGB-encoded for acgl2s display-space light (uniforms.ts:132: fresh, sea, running; 0x11 fresh, 0x12-0x14 sea, 0x10 running)', () => {
    const nums = (s: string): number[] => [...s.matchAll(/vec3\( ([\d.]+), ([\d.]+), ([\d.]+) \)/g)].map((m) => [Number(m[1]), Number(m[2]), Number(m[3])]).flat();
    const t = nums(GLSL_WA_DEPTH_TINT);
    const old = { running: [0.9, 0.96, 0.95], fresh: [0.8, 0.9, 0.86], sea: [0.66, 0.79, 0.9] }; // the numbers of 95ea11c5 water/uniforms.ts:132-136, typed from there
    expect(WATER_TINTS).toEqual(old);
    const enc = (a: number[]): number[] => a.map(srgbEncode);
    near(t.slice(0, 3), enc(old.running), 4); near(t.slice(3, 6), enc(old.fresh), 4); near(t.slice(6, 9), enc(old.sea), 4);
    expect(GLSL_WA_DEPTH_TINT).toContain('t == 16u'); expect(GLSL_WA_DEPTH_TINT).toContain('t == 17u');
    expect(srgbEncode(0.66)).toBeGreaterThan(0.8); // a linear 0.66 is a display 0.83: the same darkening, not the 0.66 that would be much darker in display space
  });
  it('the ripple, foam and glint constants are the old ones (patch.ts:94-110, constants.ts)', () => {
    expect(WATER_LOOK2.rippleLattice).toEqual([384, 768]); expect(WATER_LOOK2.rippleScroll).toEqual([[0.9, 0.55], [-0.7, 1.1]]);
    expect(WATER_LOOK2.rippleAmp).toBe(0.15); expect(WATER_LOOK2.rippleFade).toEqual([80, 500]);
    expect(WATER_LOOK2.foamColor).toEqual([0.92, 0.95, 0.96]); expect(WATER_LOOK2.foamLattice).toBe(192); expect(WATER_LOOK2.foamFade).toEqual([300, 450]);
    const f = GLSL_WATER_FRAGMENT_L2;
    expect(f).toContain('pow( max( dot( r, m0.xyz ), 0.0 ), 60.0 / wm )');
    expect(f).toContain('pow( max( dot( r, sunDir ), 0.0 ), 200.0 / ws )');
    expect(f).toContain('vec3( 0.92, 0.95, 0.96 ) * light');
    expect(f).toContain('smoothstep( 80.0, 500.0, dist )');
  });
  it('the sun and night weights the host writes: night by the sun height (full below 1 degree, none above 10), the glint fade over the first 0.2 of height', () => {
    expect(waterNightness(Math.sin((0.5 * Math.PI) / 180))).toBe(1);
    expect(waterNightness(Math.sin((12 * Math.PI) / 180))).toBe(0);
    const mid = (Math.sin(Math.PI / 180) + Math.sin(Math.PI / 18)) / 2;
    expect(waterNightness(mid)).toBeCloseTo(0.5, 9);
    expect(glintFade(-0.1, 0.2)).toBe(0); expect(glintFade(0.1, 0.2)).toBeCloseTo(0.5, 9); expect(glintFade(0.5, 0.2)).toBe(1);
  });
});

describe('the Water block: level 1 writes the E11 block, level 2 grows and fills it', () => {
  const mk = () => { const fake = createFakeGl(); const cache = new GlStateCache(fake.gl); const sys = new WaterSystem(fake.gl, cache, () => 0, 1e9); return { fake, sys }; };
  const input = (over: Partial<Parameters<WaterSystem['beginFrame']>[0]> = {}): Parameters<WaterSystem['beginFrame']>[0] => ({ level: 1, time: 5, loadRadius: 5, skyH: [0.7, 0.8, 0.9], skyZ: [0.1, 0.2, 0.9], ...over });
  const block = (fake: ReturnType<typeof createFakeGl>): Float32Array => {
    const bufs = fake.created('buffer');
    const b = fake.bufferBytes(bufs[bufs.length - 1])!;
    return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
  };
  it('a level 1 frame never allocates the level 2 block: the buffer stays 64 bytes and the write is 16 floats', () => {
    const { fake, sys } = mk();
    sys.beginFrame(input(), [0, 0, 0]); sys.beginFrame(input(), [0, 0, 0]);
    expect(block(fake).length).toBe(WATER_BLOCK_BYTES / 4);
    expect(fake.log.filter((c) => c.name === 'bufferData' && c.args[1] === WATER_BLOCK2_BYTES)).toEqual([]);
    expect(sys.level2).toBe(false);
  });
  it('the first level 2 frame grows the buffer once, then every level 2 member sits at its offset', () => {
    const { fake, sys } = mk();
    sys.skyOn = 1;
    const o = WATER_BLOCK2_OFFSET;
    sys.beginFrame(input({ level: 2, sunDir: [0.3, 0.8, 0.5], sunGlint: [0.5, 0.45, 0.4], night: 0.25, moonDir0: [0, 0.6, 0.8], moon0: 0.3, moonDir1: [0.6, 0.6, 0], moon1: 0.1 }), [0, 0, 0]);
    sys.beginFrame(input({ level: 2, sunDir: [0.3, 0.8, 0.5], sunGlint: [0.5, 0.45, 0.4], night: 0.25, moonDir0: [0, 0.6, 0.8], moon0: 0.3, moonDir1: [0.6, 0.6, 0], moon1: 0.1 }), [0, 0, 0]);
    expect(fake.log.filter((c) => c.name === 'bufferData' && c.args[1] === WATER_BLOCK2_BYTES)).toHaveLength(1);
    const f = block(fake);
    expect(f.length).toBe(WATER_BLOCK2_FLOATS);
    expect(sys.level2).toBe(true);
    const at = (i: number, n = 3): number[] => [...f.subarray(i, i + n)].map((v) => +v.toFixed(5));
    expect(at(o.sun)).toEqual([0.3, 0.8, 0.5]); expect(f[o.night]).toBeCloseTo(0.25, 6);
    expect(at(o.sunCol)).toEqual([0.5, 0.45, 0.4]); expect(f[o.skyOn]).toBe(1);
    expect(at(o.moon0)).toEqual([0, 0.6, 0.8]); expect(f[o.moon0 + 3]).toBeCloseTo(0.3, 6);
    expect(at(o.moon1)).toEqual([0.6, 0.6, 0]); expect(f[o.moon1 + 3]).toBeCloseTo(0.1, 6);
    expect(f[5]).toBe(2); // the active level
  });
  it('the ripple, foam and pulse phases come from the UNWRAPPED clock, each reduced to its own period (independent oracle: the old shader rates and lattices, written out)', () => {
    const { fake, sys } = mk();
    const o = WATER_BLOCK2_OFFSET;
    const rate = [0.9, 0.55, -0.7, 1.1, 0.35, 0.9], period = [384, 384, 768, 768, 192, 2 * Math.PI];
    const lanes = (t: number): number[] => { sys.beginFrame(input({ level: 2, time: waterClock(t), rawTime: t }), [0, 0, 0]); const f = block(fake); return [...f.subarray(o.rip, o.rip + 4), f[o.foam], f[o.foam + 1]]; };
    for (const t of [0, 3.7, 11999.9, 12000.1, 250000.25, 1e6 + 0.5]) {
      const got = lanes(t);
      for (let i = 0; i < 6; i++) expect(got[i], `t=${t} lane ${i}`).toBeCloseTo((((t * rate[i]) % period[i]) + period[i]) % period[i], 3);
    }
    // the host's wrapped clock is not what the phases read: time 0 with rawTime 5 gives the phase of 5
    sys.beginFrame(input({ level: 2, time: 0, rawTime: 5 }), [0, 0, 0]);
    expect(block(fake)[o.rip]).toBeCloseTo(0.9 * 5, 5);
  });
  it('CONTINUITY: every ripple, foam-scroll and pulse term advances by rate * dt across the water clock wrap (12000 s), the 192000 s common period and far beyond, modulo its own period; a build that rode the wrapped clock pops (positive control)', () => {
    const { fake, sys } = mk();
    const o = WATER_BLOCK2_OFFSET;
    const rate = [0.9, 0.55, -0.7, 1.1, 0.35, 0.9], period = [384, 384, 768, 768, 192, 2 * Math.PI];
    const read = (rawTime: number | undefined, time: number): number[] => { sys.beginFrame(input({ level: 2, time, rawTime }), [0, 0, 0]); const f = block(fake); return [...f.subarray(o.rip, o.rip + 4), f[o.foam], f[o.foam + 1]]; };
    const step = (a: number[], b: number[], i: number): number => { const d = b[i] - a[i], p = period[i]; return ((((d + p / 2) % p) + p) % p) - p / 2; }; // the advance, modulo the period
    const dt = 0.04;
    for (const t0 of [WATER_TIME_PERIOD_S - dt / 2, 2 * WATER_TIME_PERIOD_S - dt / 2, 192000 - dt / 2, 1e6 - dt / 2, 86400 * 30 - dt / 2]) {
      const a = read(t0, waterClock(t0)), b = read(t0 + dt, waterClock(t0 + dt));
      for (let i = 0; i < 6; i++) expect(step(a, b, i), `t0=${t0} lane ${i}`).toBeCloseTo(((((rate[i] * dt + period[i] / 2) % period[i]) + period[i]) % period[i]) - period[i] / 2, 3);
    }
    // positive control: with no rawTime (the wrapped clock only) the same pair straddles the wrap and jumps
    const t0 = WATER_TIME_PERIOD_S - dt / 2;
    const a = read(undefined, waterClock(t0)), b = read(undefined, waterClock(t0 + dt));
    let worst = 0; for (let i = 0; i < 6; i++) worst = Math.max(worst, Math.abs(step(a, b, i) - rate[i] * dt));
    expect(worst).toBeGreaterThan(1);
  });
  it('absent level 2 inputs read as no glint, a straight-up sun and day', () => {
    const { fake, sys } = mk();
    sys.beginFrame(input({ level: 2 }), [0, 0, 0]);
    const f = block(fake), o = WATER_BLOCK2_OFFSET;
    expect([...f.subarray(o.sun, o.sun + 4)]).toEqual([0, 1, 0, 0]);
    expect([...f.subarray(o.sunCol, o.sunCol + 4)]).toEqual([0, 0, 0, 0]);
    expect(f[o.moon0 + 3]).toBe(0); expect(f[o.moon1 + 3]).toBe(0);
  });
});

describe('Acgl2 frame path: level 2 on, level 1, and off', () => {
  const target = { framebuffer: null, width: 640, height: 480 };
  const water = (over: Partial<NonNullable<FrameInput['water']>> = {}): NonNullable<FrameInput['water']> => ({ level: 1, time: 3, loadRadius: 5, skyH: [0.7, 0.8, 0.9], skyZ: [0.1, 0.2, 0.9], skyOk: true, ...over });
  const fr = (w: NonNullable<FrameInput['water']> | undefined, extra: Partial<FrameInput> = {}): FrameInput => ({ ...frame([0, 0, 0]), water: w, ...extra });
  function landProgramOfDraw(r: ReturnType<typeof rig>): unknown {
    let seen: unknown = 'none';
    const exec = r.a.executor.execute.bind(r.a.executor);
    r.a.executor.execute = ((list: Int32Array, count: number, ctx: { pipelines: readonly { program: unknown }[] }, ...rest: unknown[]) => {
      seen = ctx.pipelines[PIPE_LAND].program;
      return (exec as (...a: unknown[]) => unknown)(list, count, ctx, ...rest);
    }) as typeof r.a.executor.execute;
    r.a.drawOpaque(target);
    r.a.executor.execute = exec as typeof r.a.executor.execute;
    return seen;
  }
  /** The program handle a ProgramSet made for `name`, found through the fake's shader sources: the Nth link of a source containing `marker`. */
  const frames = (r: ReturnType<typeof rig>, w: NonNullable<FrameInput['water']> | undefined, n: number): void => { for (let i = 0; i < n; i++) { r.a.beginFrame(fr(w)); r.a.drawOpaque(target); } };
  const hasSrc = (r: ReturnType<typeof rig>, marker: string): boolean => r.fake.shaderSources().some((s) => s.includes(marker));
  const cubeTexOf = (r: ReturnType<typeof rig>): unknown => r.a.waterSkyProbe?.texture ?? null;

  it('THE GATE: level 1 makes no probe, compiles no landWater2, binds no cube and draws landWater; level 2 does all of it', () => {
    const r1 = rig();
    frames(r1, water({ level: 1 }), 3);
    expect(r1.a.waterDrawing).toBe(true);
    expect(r1.a.waterSkyProbe).toBeNull();
    expect(r1.a.water2Drawing).toBe(false);
    expect(hasSrc(r1, 'u_waSkyCube')).toBe(false);
    expect(r1.fake.created('texture').some((t) => (t as { storage?: unknown[] | null }).storage?.[3] === 128)).toBe(false);
    const r2 = rig();
    frames(r2, water({ level: 2 }), 3);
    expect(r2.a.waterSkyProbe).not.toBeNull();
    expect(r2.a.waterSkyProbe!.size).toBe(SKY_PROBE_WATER.size);
    expect(r2.a.waterSkyProbe!.periodS).toBe(SKY_PROBE_WATER.periodS);
    expect(hasSrc(r2, 'u_waSkyCube')).toBe(true);
    expect(r2.a.water2Drawing).toBe(true);
    // level 3 (the mirror, E13) draws the level 2 look until E13 exists
    const r3 = rig();
    frames(r3, water({ level: 3 }), 3);
    expect(r3.a.water2Drawing).toBe(true);
  });
  it('level 2 draws the plain land until landWater2 has linked, then landWater2 through the table (put back after), with the cube on its unit', () => {
    const r = rig();
    const plain = r.a.standardPipelines()![PIPE_LAND].program;
    r.a.beginFrame(fr(water({ level: 2 })));
    expect(r.a.waterSkyProbe).not.toBeNull(); // made on the first level 2 frame
    expect(landProgramOfDraw(r)).toBe(plain); // landWater2 compiling: the plain land this frame
    r.a.beginFrame(fr(water({ level: 2 })));
    expect(r.a.water2Drawing).toBe(true);
    const drawn = landProgramOfDraw(r);
    expect(drawn).not.toBe(plain);
    expect(r.a.standardPipelines()![PIPE_LAND].program).toBe(plain);
    // landWater2 is a different program from landWater: the same frame at level 1 draws the other one
    r.a.beginFrame(fr(water({ level: 1 }))); r.a.beginFrame(fr(water({ level: 1 }))); // landWater compiles on the first level 1 frame and links on the second
    const l1 = landProgramOfDraw(r);
    expect(l1).not.toBe(plain); expect(l1).not.toBe(drawn);
    // the cube is bound on its unit for the level 2 draw (a fresh landWater2 compiles on the first frame and links on the second)
    r.a.beginFrame(fr(water({ level: 2 }))); r.a.beginFrame(fr(water({ level: 2 })));
    expect(r.a.water2Drawing).toBe(true);
    r.fake.log.length = 0;
    r.a.drawOpaque(target);
    const gl = r.fake.gl;
    let unit = -1; const bound: Array<[number, unknown]> = [];
    for (const c of r.fake.log) { if (c.name === 'activeTexture') unit = (c.args[0] as number) - gl.TEXTURE0; else if (c.name === 'bindTexture' && c.args[0] === gl.TEXTURE_CUBE_MAP) bound.push([unit, c.args[1]]); }
    expect(bound.some(([u, t]) => u === WATER_SKY_CUBE_UNIT && t === cubeTexOf(r))).toBe(true);
    expect(WATER_SKY_CUBE_UNIT).not.toBe(TEX_UNIT_WATER);
  });
  // ---- One water program per level: a frame compiles only the set it will draw.
  /** How many shaders were made from each water level's fragment since source number `from`. */
  const waterSources = (r: ReturnType<typeof rig>, from = 0): { l1: number; l2: number } => {
    const src = r.fake.shaderSources().slice(from);
    return { l1: src.filter((s) => s.includes('o_color = vec4(retailColorWater(')).length, l2: src.filter((s) => s.includes('o_color = vec4(retailColorWater2(')).length };
  };
  const handleOf = (r: ReturnType<typeof rig>, set: 'waterProgs' | 'water2Progs', name: string): unknown => (r.a as unknown as Record<string, { get(n: string): unknown } | null>)[set]!.get(name);
  const step = (r: ReturnType<typeof rig>, level: number): unknown => { r.a.beginFrame(fr(water({ level }))); return landProgramOfDraw(r); };
  /** A rig whose links can be held: `held.on` true = no program reports its link complete. */
  const heldRig = (extra: Parameters<typeof rig>[1] = {}): { r: ReturnType<typeof rig>; held: { on: boolean }; plain: unknown } => {
    const held = { on: false };
    const r = rig({}, { extensions: ['KHR_parallel_shader_compile'], completion: () => !held.on, ...extra });
    return { r, held, plain: r.a.standardPipelines()![PIPE_LAND].program };
  };

  it('AT LEVEL 2 NO landWater IS EVER MADE: the plain land while landWater2 links (water field on), then landWater2', () => {
    const { r, held, plain } = heldRig();
    held.on = true;
    for (let i = 0; i < 4; i++) {
      expect(step(r, 2)).toBe(plain);
      expect(r.a.waterDrawing).toBe(false);
      expect(r.a.water2Drawing).toBe(false);
    }
    expect(r.a.waterSystem).not.toBeNull();
    held.on = false;
    const drawn = step(r, 2);
    for (let i = 0; i < 3; i++) step(r, 2);
    expect(drawn).toBe(handleOf(r, 'water2Progs', 'landWater2'));
    expect(r.a.waterDrawing).toBe(true);
    expect(waterSources(r)).toEqual({ l1: 0, l2: 1 });
  });
  it('AT LEVEL 1 NO landWater2 IS EVER MADE', () => {
    const { r } = heldRig();
    for (let i = 0; i < 4; i++) step(r, 1);
    expect(step(r, 1)).toBe(handleOf(r, 'waterProgs', 'landWater'));
    expect(waterSources(r)).toEqual({ l1: 1, l2: 0 });
  });
  it('A FAILED landWater2 LINK BRINGS landWater UP: compiled only at the failure, the plain land until it links', () => {
    const { r, plain } = heldRig({ failLinkContaining: 'o_color = vec4(retailColorWater2(' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(step(r, 2)).toBe(plain);
      expect(waterSources(r)).toEqual({ l1: 0, l2: 1 });
      expect(step(r, 2)).toBe(plain); // the failure frame: landWater starts here
      expect(r.a.water2ProgramFailure).toContain('landWater2');
      expect(waterSources(r)).toEqual({ l1: 1, l2: 1 });
      expect(step(r, 2)).toBe(handleOf(r, 'waterProgs', 'landWater'));
      expect(r.a.waterDrawing).toBe(true);
      expect(r.a.water2Drawing).toBe(false);
      expect(r.a.waterProgramFailure).toBeNull();
    } finally { warn.mockRestore(); }
  });
  it('SWITCH 2 to 1: landWater is compiled then, and the plain land draws until it has linked', () => {
    const { r, held, plain } = heldRig();
    for (let i = 0; i < 3; i++) step(r, 2);
    expect(r.a.water2Drawing).toBe(true);
    held.on = true;
    for (let i = 0; i < 3; i++) {
      expect(step(r, 1)).toBe(plain);
      expect(r.a.waterDrawing).toBe(false);
    }
    expect(waterSources(r)).toEqual({ l1: 1, l2: 1 });
    held.on = false;
    expect(step(r, 1)).toBe(handleOf(r, 'waterProgs', 'landWater'));
    expect(r.a.waterDrawing).toBe(true);
  });
  it('SWITCH 1 to 2: landWater keeps drawing until landWater2 has linked', () => {
    const { r, held } = heldRig();
    for (let i = 0; i < 3; i++) step(r, 1);
    const l1 = handleOf(r, 'waterProgs', 'landWater');
    held.on = true;
    for (let i = 0; i < 3; i++) {
      expect(step(r, 2)).toBe(l1);
      expect(r.a.waterDrawing).toBe(true);
      expect(r.a.water2Drawing).toBe(false);
    }
    held.on = false;
    expect(step(r, 2)).toBe(handleOf(r, 'water2Progs', 'landWater2'));
  });
  it('a level 1 set still linking when the frame goes to level 2 is still polled, and stands in once linked', () => {
    const { r, held, plain } = heldRig();
    held.on = true;
    expect(step(r, 1)).toBe(plain);
    expect(step(r, 2)).toBe(plain);
    held.on = false;
    const drawn = step(r, 2); // landWater links in this frame, and so does landWater2
    expect(drawn).toBe(handleOf(r, 'water2Progs', 'landWater2'));
    expect((r.a as unknown as { waterProgState: string }).waterProgState).toBe('ready');
  });
  it('a context restore at level 2 compiles only landWater2 again', () => {
    const { r } = heldRig();
    for (let i = 0; i < 3; i++) step(r, 2);
    r.a.restoreContext();
    r.a.finishPrograms();
    const from = r.fake.shaderSources().length;
    for (let i = 0; i < 3; i++) step(r, 2);
    expect(r.a.water2Drawing).toBe(true);
    expect(waterSources(r, from)).toEqual({ l1: 0, l2: 1 });
  });
  it('E5 and E14 reach the water colour paths: the lit clamp, the foam clamp and the glint cap read Frame.look.y, the fog mix reads acFogColor() (no hard 1.0, no u_fogColor), at level 1 and level 2', () => {
    const slice = (src: string, from: string): string => {
      const at = src.indexOf(from);
      expect(at, from).toBeGreaterThanOrEqual(0);
      const open = src.indexOf('{', at);
      let depth = 0, i = open;
      for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) break; }
      return src.slice(at, i + 1);
    };
    const l2 = waterLevel2ProgramSources(PARAMS)[0].fragment;
    const w2 = slice(l2, 'vec3 retailColorWater2(');
    expect((w2.match(/u_look\.y/g) ?? []).length, 'lit clamp and foam clamp').toBeGreaterThanOrEqual(3); // lit, foam, and the composite call
    expect(w2).toContain('acFogColor()');
    expect(w2).not.toContain('u_fogColor');
    expect(w2).not.toMatch(/0\.0,\s*1\.0\s*\)/);
    expect(w2).toMatch(/dwWaShadeComposite\([^;]*u_look\.y \)/); // the glint cap
    expect(slice(l2, 'vec3 dwWaShadeComposite(')).not.toMatch(/vec3\(\s*1\.0\s*\)\s*\)/);
    for (const [name, frag] of [['level 1', waterProgramSources(PARAMS)[0].fragment], ['level 2 (shares it)', l2]] as const) {
      const w1 = slice(frag, 'vec3 retailColorWater(');
      expect(w1, name).toContain('u_look.y');
      expect(w1, name).toContain('acFogColor()');
      expect(w1, name).not.toContain('u_fogColor');
      expect(w1, name).not.toMatch(/0\.0,\s*1\.0\s*\)/);
    }
  });
  it('E11 x E9: with the foliage effect on and a multisampled target, the world list draws with the A2C table and its land slot is still landWater (level 1) or landWater2 (level 2), put back after', () => {
    const msTarget = { framebuffer: null, width: 640, height: 480, samples: 4 };
    const fa = (w: NonNullable<FrameInput['water']>): FrameInput => ({ ...frame([0, 0, 0]), water: w, foliageA2c: true });
    const drawn = (r: ReturnType<typeof rig>): { land: unknown; clipPass: number; table: unknown } => {
      const seen = { land: 'none' as unknown, clipPass: -1, table: null as unknown };
      const exec = r.a.executor.execute.bind(r.a.executor);
      r.a.executor.execute = ((list: Int32Array, count: number, ctx: { pipelines: readonly { program: unknown; pass: number }[] }, ...rest: unknown[]) => {
        seen.land = ctx.pipelines[PIPE_LAND].program; seen.clipPass = ctx.pipelines[PIPE_MESH_CLIP].pass; seen.table = ctx.pipelines;
        return (exec as (...a: unknown[]) => unknown)(list, count, ctx, ...rest);
      }) as typeof r.a.executor.execute;
      r.a.drawOpaque(msTarget);
      r.a.executor.execute = exec as typeof r.a.executor.execute;
      return seen;
    };
    for (const level of [1, 2]) {
      const r = rig();
      for (let i = 0; i < 4; i++) { r.a.beginFrame(fa(water({ level }))); r.a.drawOpaque(msTarget); } // compile, then link both water programs
      expect(r.a.waterDrawing).toBe(true);
      expect(r.a.water2Drawing).toBe(level === 2);
      const priv = r.a as unknown as { water2Progs: { get(n: string): unknown } | null; waterProgs: { get(n: string): unknown } };
      const want = level === 2 ? priv.water2Progs!.get('landWater2') : priv.waterProgs.get('landWater');
      const plain = r.a.standardPipelines()![PIPE_LAND].program;
      r.a.beginFrame(fa(water({ level })));
      const seen = drawn(r);
      expect(seen.table, `level ${level}: the list is drawn with the A2C copy, not the standard table`).not.toBe(r.a.standardPipelines());
      expect(seen.clipPass, 'control: this is the A2C table').toBe(PASS_CLIP_A2C);
      expect(want).toBeTruthy();
      expect(seen.land, `level ${level}: the land slot of the table the list draws with`).toBe(want);
      expect(seen.land).not.toBe(plain);
      expect(r.a.standardPipelines()![PIPE_LAND].program, 'the standard table keeps the plain land program').toBe(plain);
      // swap-out restores the table the list drew with: the CACHED A2C copy must have its plain land slot back (a swap-out on the standard table would leave the water program in it)
      expect((seen.table as { program: unknown }[])[PIPE_LAND].program, `level ${level}: the A2C table's land slot after the list`).toBe(plain);
      r.a.beginFrame({ ...frame([0, 0, 0]), foliageA2c: true }); // water off, foliage still on: the next list uses the same cached table
      const off = drawn(r);
      expect(off.table, 'the same cached A2C table').toBe(seen.table);
      expect(off.land, `level ${level}: water off draws the plain land program through the cached A2C table`).toBe(plain);
    }
  });
  it('THE CUBE LIFECYCLE: made while level 2 is asked for, then on the way down (level 1, or off) it is UNBOUND from its unit and only then deleted, the program freed, the probe off the list', () => {
    for (const down of [water({ level: 1 }), undefined]) {
      const r = rig();
      frames(r, water({ level: 2 }), 3);
      const probe = r.a.waterSkyProbe!;
      const tex = probe.texture;
      expect(tex).not.toBeNull();
      const gl = r.fake.gl;
      const from = r.fake.log.length;
      const programsBefore = r.fake.deleted('program').length;
      r.a.beginFrame(fr(down));
      const calls = r.fake.since(from);
      let unit = -1, unbind = -1, del = -1;
      calls.forEach((c, i) => {
        if (c.name === 'activeTexture') unit = (c.args[0] as number) - gl.TEXTURE0;
        else if (c.name === 'bindTexture' && c.args[0] === gl.TEXTURE_CUBE_MAP && c.args[1] === null && unit === WATER_SKY_CUBE_UNIT && unbind < 0) unbind = i;
        else if (c.name === 'deleteTexture' && c.args[0] === tex) del = i;
      });
      expect(unbind, 'the cube is unbound from its unit').toBeGreaterThanOrEqual(0);
      expect(del, 'the cube texture is deleted').toBeGreaterThanOrEqual(0);
      expect(unbind, 'unbound BEFORE it is freed').toBeLessThan(del);
      expect(probe.isDisposed).toBe(true);
      expect(r.a.waterSkyProbe).toBeNull();
      expect(r.a.water2Drawing).toBe(false);
      expect(r.fake.deleted('program').length, 'landWater2 freed').toBeGreaterThan(programsBefore);
      if (down) { frames(r, down, 1); expect(r.a.waterDrawing).toBe(true); } else expect(r.a.waterSystem).toBeNull(); // level 1 is compiled on the way down, so it draws from the next frame
    }
  });
  it('level 2 again after a trip down makes a fresh probe and program (nothing of the old one is reused)', () => {
    const r = rig();
    frames(r, water({ level: 2 }), 3);
    const first = r.a.waterSkyProbe!;
    frames(r, water({ level: 1 }), 2);
    frames(r, water({ level: 2 }), 3);
    expect(r.a.waterSkyProbe).not.toBe(first);
    expect(first.isDisposed).toBe(true);
    expect(r.a.water2Drawing).toBe(true);
  });
  it('the probe is the water probe: 128 px with mip levels, one cube made per level 2 stay (a second level 2 frame makes none)', () => {
    const r = rig();
    r.a.beginFrame(fr(water({ level: 2 })));
    const cubes = (): number => r.fake.created('texture').filter((t) => (t as { storage?: unknown[] | null }).storage?.[3] === 128).length;
    expect(cubes()).toBe(1);
    const t = r.fake.created('texture').find((t) => (t as { storage?: unknown[] | null }).storage?.[3] === 128) as unknown as { storage: unknown[] };
    expect(t.storage[1]).toBe(8); // 128 -> 1: eight levels (the old cube generated mips for a rough reflection)
    frames(r, water({ level: 2 }), 3);
    expect(cubes()).toBe(1);
  });
  it('skyOn: 0 until all six faces exist, 1 once the probe is ready, 0 again while a server environs override owns the sky', () => {
    const r = rig();
    const on = (extra: Partial<FrameInput> = {}): number => {
      r.a.beginFrame(fr(water({ level: 2 }), extra));
      // the Water block write: the last bufferSubData of a whole 32-float block (the probe makes buffers of its own, so the last buffer made is not the Water block)
      const w = r.fake.log.filter((c) => c.name === 'bufferSubData' && (c.args[2] as Float32Array).length === WATER_BLOCK2_FLOATS && c.args[4] === WATER_BLOCK2_FLOATS).pop();
      return (w!.args[2] as Float32Array)[WATER_BLOCK2_OFFSET.skyOn];
    };
    expect(on()).toBe(0);
    on(); // the probe exists
    expect(r.a.waterSkyProbe!.ready).toBe(false);
    r.a.waterSkyProbe!.state.ready = true; // all six faces drawn (F2 pins the schedule; this test pins the consumer)
    expect(on()).toBe(1);
    expect(on({ sky: { dayGroup: 0, timeOfDay: 0.5, weatherEnabled: false, playerOutside: true, fogOverrideActive: true, cloudUvTime: 0, follow: false } })).toBe(0);
  });
  it('SAMPLER WIRING: u_waSkyCube is set to the cube unit (11) on landWater2 and only there - a program whose sampler was never set would read an unbound cube (black) with no GL error', () => {
    const r = rig();
    frames(r, water({ level: 2 }), 4);
    expect(r.a.water2Drawing).toBe(true);
    const l2 = (r.a as unknown as { water2Progs: { get(n: string): { handle: unknown } } }).water2Progs.get('landWater2').handle;
    const sets = r.fake.log.filter((c) => c.name === 'uniform1i' && (c.args[0] as { name?: string } | null)?.name === 'u_waSkyCube');
    expect(sets.length).toBeGreaterThan(0);
    for (const c of sets) { expect(c.args[1]).toBe(WATER_SKY_CUBE_UNIT); expect((c.args[0] as { program: unknown }).program).toBe(l2); }
    expect(WATER_SKY_CUBE_UNIT).toBe(11);
    // control: the other sampler of the same program is set the same way, so this log does see ProgramSet's setI calls
    expect(r.fake.log.some((c) => c.name === 'uniform1i' && (c.args[0] as { name?: string } | null)?.name === 'u_waField' && c.args[1] === TEX_UNIT_WATER)).toBe(true);
  });
  it('dispose() frees every water object: landWater and landWater2, the field texture, the Water buffer and the probe cube', () => {
    const r = rig();
    frames(r, water({ level: 1 }), 2); // only a level 1 stay compiles landWater
    frames(r, water({ level: 2 }), 4);
    expect(r.a.water2Drawing).toBe(true);
    const priv = r.a as unknown as { water2Progs: { get(n: string): { handle: unknown } }; waterProgs: { get(n: string): { handle: unknown } } };
    const sys = r.a.waterSystem as unknown as { tex: unknown; ubo: unknown };
    const want = { l1: priv.waterProgs.get('landWater').handle, l2: priv.water2Progs.get('landWater2').handle, tex: sys.tex, ubo: sys.ubo, cube: cubeTexOf(r) };
    for (const [k, v] of Object.entries(want)) expect(v, k).toBeTruthy();
    r.a.dispose();
    expect(r.fake.deleted('program')).toEqual(expect.arrayContaining([want.l1, want.l2]));
    expect(r.fake.deleted('texture')).toEqual(expect.arrayContaining([want.tex, want.cube]));
    expect(r.fake.deleted('buffer')).toContain(want.ubo);
    expect(r.a.waterSkyProbe).toBeNull(); expect(r.a.waterSystem).toBeNull();
  });
  it('the cube shares its unit with the Veil cube only: both samplerCube, and no program text samples both', () => {
    expect(WATER_SKY_CUBE_UNIT).toBe(11);
    const all = [...programSources(PARAMS), ...waterProgramSources(PARAMS), ...waterLevel2ProgramSources(PARAMS)];
    for (const s of all) expect(s.fragment.includes('u_waSkyCube') && s.fragment.includes('u_veilCube'), s.name).toBe(false);
    expect(waterLevel2ProgramSources(PARAMS)[0].fragment).not.toContain('u_veilCube');
    expect(all.filter((s) => s.fragment.includes('u_waSkyCube')).map((s) => s.name)).toEqual(['landWater2']);
  });
  it('a link failure of landWater2 costs the level 2 look only: the level 1 water keeps drawing, the probe is freed, one warning', () => {
    const q = rig();
    const warn2 = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      q.a.beginFrame(fr(water({ level: 1 }))); q.a.beginFrame(fr(water({ level: 1 })));
      expect(q.a.waterDrawing).toBe(true);
      q.fake.setOptions({ failLink: true });
      q.a.beginFrame(fr(water({ level: 2 })));
      q.a.beginFrame(fr(water({ level: 2 })));
      q.fake.setOptions({ failLink: false });
      expect(q.a.water2ProgramFailure).toContain('landWater2');
      expect(q.a.waterProgramFailure).toBeNull();
      expect(q.a.waterDrawing).toBe(true);
      expect(q.a.water2Drawing).toBe(false);
      expect(q.a.waterSkyProbe).toBeNull();
      expect(warn2.mock.calls.filter((c) => String(c[0]).includes('level 2')).length).toBe(1);
      q.a.beginFrame(fr(water({ level: 2 })));
      expect(warn2.mock.calls.filter((c) => String(c[0]).includes('level 2')).length).toBe(1); // once
      expect(q.a.waterSkyProbe).toBeNull(); // it stays off
      const l1 = landProgramOfDraw(q);
      expect(l1).not.toBe(q.a.standardPipelines()![PIPE_LAND].program); // the level 1 water still draws the land
    } finally { warn2.mockRestore(); }
  });
  it('a throw while making the probe costs the level 2 look only', () => {
    const r = rig();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      r.a.beginFrame(fr(water({ level: 1 }))); r.a.beginFrame(fr(water({ level: 1 })));
      r.a.createSkyProbe = (() => { throw new Error('probeboom'); }) as typeof r.a.createSkyProbe;
      r.a.beginFrame(fr(water({ level: 2 })));
      expect(r.a.water2ProgramFailure).toContain('probeboom');
      expect(r.a.waterDrawing).toBe(true);
      expect(r.a.waterProgramFailure).toBeNull();
      expect(r.a.health.ok).toBe(true);
    } finally { warn.mockRestore(); }
  });
  it('OFF is the same GL call stream whether the water input is absent, level 0, or level 2 earlier: no cube traffic, no probe, no landWater2, nothing left behind', () => {
    const stream = (mk: (r: ReturnType<typeof rig>) => void): string[] => {
      const r = rig();
      mk(r);
      r.a.beginFrame(frame([0, 0, 0])); r.a.drawOpaque(target);
      r.fake.log.length = 0;
      r.a.invalidateGlState();
      r.a.beginFrame(frame([0, 0, 0]));
      r.a.drawOpaque(target);
      const gl = r.fake.gl;
      expect(r.fake.log.filter((c) => c.name === 'bindTexture' && c.args[0] === gl.TEXTURE_CUBE_MAP)).toEqual([]);
      expect(r.fake.names()).not.toContain('linkProgram');
      expect(r.fake.names()).not.toContain('texStorage2D');
      return r.fake.log.map((c) => `${c.name}(${c.args.map((x) => (typeof x === 'number' ? String(x) : typeof x)).join(',')})`);
    };
    const absent = stream(() => undefined);
    const wasLevel2 = stream((r) => { frames(r, water({ level: 2 }), 3); });
    const wasLevel2ThenOff = stream((r) => { frames(r, water({ level: 2 }), 3); r.a.beginFrame(fr(undefined)); r.a.drawOpaque(target); });
    expect(absent.length).toBeGreaterThan(5);
    expect(wasLevel2).toEqual(absent);
    expect(wasLevel2ThenOff).toEqual(absent);
  });
  it('LEVEL 1 is E11s stream: the same steady frame whether the instance was ever at level 2 or not (the Water block write aside: 16 floats at level 1)', () => {
    const steady = (mk: (r: ReturnType<typeof rig>) => void): string[] => {
      const r = rig();
      mk(r);
      frames(r, water({ level: 1 }), 3);
      r.fake.log.length = 0;
      r.a.invalidateGlState();
      r.a.beginFrame(fr(water({ level: 1 })));
      r.a.drawOpaque(target);
      const gl = r.fake.gl;
      expect(r.fake.log.filter((c) => c.name === 'bindTexture' && c.args[0] === gl.TEXTURE_CUBE_MAP)).toEqual([]);
      expect(r.fake.names()).not.toContain('linkProgram');
      return r.fake.log.map((c) => `${c.name}(${c.args.map((x) => (typeof x === 'number' ? String(x) : typeof x)).join(',')})`);
    };
    const never = steady(() => undefined);
    const was = steady((r) => { frames(r, water({ level: 2 }), 3); });
    expect(never.length).toBeGreaterThan(10);
    expect(was).toEqual(never);
  });
  it('a context restore clears the level 2 program (recompiled by the next level 2 frame) and keeps the probe to rebuild itself', () => {
    const r = rig();
    frames(r, water({ level: 2 }), 3);
    expect(r.a.water2Drawing).toBe(true);
    r.a.restoreContext();
    r.a.finishPrograms();
    expect(r.a.water2Drawing).toBe(false);
    frames(r, water({ level: 2 }), 3);
    expect(r.a.water2Drawing).toBe(true);
  });
});

// Multiple Pass Alpha's depth-first pass draws the whole opaque span through its own copy of the STANDARD table, and `waterSwapIn` edits only the table in force: without the land slot carried over, every
// land record drew with the plain `land` program while the water was fully set up (`water2Drawing` true). So these read the program bound at each land drawElements, on the real frame path.
describe('Acgl2 frame path: Multiple Pass Alpha (depth first) and the water - the land records draw with the program of the table in force', () => {
  const target = { framebuffer: null, width: 640, height: 480 };
  const MERGE = { terrainDesc: [{ terrainType: 1, terrainTex: { texGID: 0x05001401, texTiling: 1 } }] as LayerTexMerge['terrainDesc'], cornerTerrainMaps: [], sideTerrainMaps: [], roadMaps: [] } as LayerTexMerge;
  const water = (level: number): NonNullable<FrameInput['water']> => ({ level, time: 3, loadRadius: 5, skyH: [0.7, 0.8, 0.9], skyZ: [0.1, 0.2, 0.9], skyOk: true });
  const noCells = { mode: 1, frameNo: 1, landscape: true, drawn: { ids: new Uint32Array(0), count: 0 }, rects: { ids: new Uint32Array(0), vals: new Float64Array(0), count: 0 },
    openGate: { ids: new Uint32Array(0), count: 0 }, pool: { ids: new Uint32Array(0), count: 0 } } as never;

  /** Four terrain blocks in front of the camera and one part with a clip batch (so the clip rows' second pass runs too). */
  function world(indoorSplit: boolean) {
    const r = rig();
    r.w.setTerrainTextures({ terrainLayer: new Map(), alphaLayer: new Map() } as never, { setRow() {}, clearRow() {}, markLost() {} } as never, MERGE);
    const slots: number[] = [];
    for (const [bx, by] of [[0, 0], [1, 0], [0, 1], [1, 1]] as const) {
      const id = blockId(bx, by), slot = r.w.addBlock(id);
      r.w.setBlockTerrain(slot, { landblockId: id, heights: new Array(81).fill(0), terrain: new Array(81).fill(0) });
      slots.push(slot);
    }
    const o = (i: number, axis: number): number => (r.w as unknown as { blockOrigins: ArrayLike<number> }).blockOrigins[slots[i]! * 3 + axis]!;
    const xs = slots.map((_, i) => o(i, 0)), zs = slots.map((_, i) => o(i, 2));
    const cam: [number, number, number] = [(Math.min(...xs) + Math.max(...xs) + 192) / 2, 80, Math.min(...zs) - 150];
    const chain = addChain(r, [addMesh(r, [PIPE_MESH_CLIP], { radius: 2 })]);
    const m = matrix(cam[0], 2, Math.min(...zs) + 96);
    r.w.addPart(slots[0]!, chain, m, m[12]!, m[13]!, m[14]!);
    if (indoorSplit) r.a.setCellFrame(noCells);
    return { r, cam };
  }

  /** One frame; the program bound at each drawElements that used one of the three land programs, and where the depth clear fell. */
  function draw(t: ReturnType<typeof world>, level: number, extra: Partial<FrameInput>, indoorSplit: boolean) {
    const { r, cam } = t;
    r.a.beginFrame({ ...frame(cam), water: level > 0 ? water(level) : undefined, ...extra });
    if (indoorSplit) {
      // The rig has no env cells: force the split after the frame's CPU half, between the first land record and the rest, so each span draws land.
      Object.defineProperty(r.w, 'opaqueSplit', { value: 1, configurable: true, writable: true });
      expect([r.w.opaqueList[0], r.w.opaqueList[REC_INTS]], 'control: land on both sides of the split').toEqual([PIPE_LAND, PIPE_LAND]);
    }
    const from = r.fake.log.length;
    r.a.drawOpaque(target);
    const priv = r.a as unknown as { waterProgs: { get(n: string): { handle: unknown } } | null; water2Progs: { get(n: string): { handle: unknown } } | null };
    const names = new Map<unknown, string>([[(r.a.standardPipelines()![PIPE_LAND]!.program as unknown as { handle: unknown }).handle, 'land']]);
    if (priv.waterProgs && r.a.waterDrawing) names.set(priv.waterProgs.get('landWater').handle, 'landWater');
    if (priv.water2Progs && r.a.water2Drawing) names.set(priv.water2Progs.get('landWater2').handle, 'landWater2');
    let program: unknown = null, cleared = false;
    const spans: [string[], string[]] = [[], []];
    for (const c of r.fake.since(from)) {
      if (c.name === 'useProgram') program = c.args[0];
      else if (c.name === 'clear' && c.args[0] === r.fake.gl.DEPTH_BUFFER_BIT) cleared = true;
      else if ((c.name === 'drawElements' || c.name === 'drawElementsInstanced') && names.has(program)) spans[cleared ? 1 : 0].push(names.get(program)!);
    }
    return { spans, cleared, land: [...spans[0], ...spans[1]] };
  }

  for (const indoorSplit of [false, true]) {
    const where = indoorSplit ? 'the indoor split (both spans)' : 'the outdoor list';
    const check = (got: ReturnType<typeof draw>, want: string): void => {
      expect(got.cleared, 'control: the split was taken or not').toBe(indoorSplit);
      expect(got.spans[0].length, 'control: land drew').toBeGreaterThan(0);
      if (indoorSplit) expect(got.spans[1].length, 'control: land drew after the depth clear').toBeGreaterThan(0);
      else expect(got.land.length).toBeGreaterThanOrEqual(2);
      expect(got.land).toEqual(got.land.map(() => want));
    };
    for (const [level, want] of [[2, 'landWater2'], [1, 'landWater'], [0, 'land']] as const) {
      it(`${where}: water level ${level} draws the land with ${want}`, () => {
        const t = world(indoorSplit);
        const mpa = { multiPassAlpha: true };
        for (let i = 0; i < 4; i++) draw(t, level, mpa, indoorSplit);
        expect(t.r.a.waterDrawing).toBe(level > 0);
        expect(t.r.a.water2Drawing).toBe(level === 2);
        const before = t.r.a.multiPassAlphaStats.depthPasses;
        const got = draw(t, level, mpa, indoorSplit);
        expect(t.r.a.multiPassAlphaStats.depthPasses, 'control: the depth-first order ran (its second pass counted)').toBeGreaterThan(before);
        check(got, want);
      });
    }
    it(`${where}: water turned off after frames with it on goes back to the plain land, and back on to the water again`, () => {
      const t = world(indoorSplit);
      const mpa = { multiPassAlpha: true };
      for (let i = 0; i < 4; i++) draw(t, 2, mpa, indoorSplit);
      check(draw(t, 2, mpa, indoorSplit), 'landWater2');
      check(draw(t, 0, mpa, indoorSplit), 'land'); // the depth table still holds last frame's water entry until this frame writes it
      for (let i = 0; i < 4; i++) draw(t, 2, mpa, indoorSplit);
      check(draw(t, 2, mpa, indoorSplit), 'landWater2');
    });
    it(`${where}: with a context restore between, the land draws with the new programs`, () => {
      const t = world(indoorSplit);
      const mpa = { multiPassAlpha: true };
      for (let i = 0; i < 4; i++) draw(t, 2, mpa, indoorSplit);
      t.r.a.restoreContext();
      t.r.a.finishPrograms();
      check(draw(t, 2, mpa, indoorSplit), 'land'); // recompiling
      for (let i = 0; i < 4; i++) draw(t, 2, mpa, indoorSplit);
      check(draw(t, 2, mpa, indoorSplit), 'landWater2');
    });
  }
});

describe('the host: the sun glint, the night weight and the moons (level 2 only)', () => {
  const sun = (dir: number[], intensity = 1) => ({ sunDir: new Float64Array(dir), sunColor: new Float64Array([1, 0.9, 0.8]), sunIntensity: intensity });
  const disc = (gfxId: number, over: Record<string, unknown> = {}) => ({ gfxId, kind: 'moon' as const, index: 0, begin: 0, end: 0, cx: 0, cy: 0, cz: 0, image: null, shown: true, rotY: 0, rotZ: 0, posX: 0, posY: 100, posZ: 0, ...over });
  const mkHost = () => {
    const record = createWaterRecord();
    const gradient = createSkyGradientRecord(); gradient.bottom.set([0.8, 0.7, 0.6]); gradient.top.set([0.1, 0.2, 0.5]);
    const fog = createSkyFogRecord();
    return { record, host: new WaterHost({ record, gradient, fog }) };
  };
  const ctx = (effects: Record<string, boolean>, env: Record<string, unknown> = {}) => ({
    effects, env: { cloudTime: () => 40, terrainLoadRadius: () => 25, sealedInterior: () => false, indoorView: () => false, sun: () => null, skyDiscs: () => ({ discs: [], epoch: 0 }), ...env },
  }) as never;

  it('level 1 writes none of it (the level 2 inputs stay at their defaults); level 2 writes the sun glint by elevation, the night weight, and each shown moon', () => {
    const { record, host } = mkHost();
    const env = { sun: () => sun([0.6, 0.1, 0.79], 1), skyDiscs: () => ({ discs: [disc(0x01001f67, { posX: 10, posY: 100, posZ: 0 })], epoch: 1 }) };
    host.frame(ctx({ water: true }, env));
    expect(record.level).toBe(1);
    expect([...record.sunGlint]).toEqual([0, 0, 0]); expect(record.night).toBe(0); expect(record.moon0).toBe(0);
    host.frame(ctx({ water: true, waterdetail: true }, env));
    expect(record.level).toBe(2);
    const len = Math.hypot(0.6, 0.1, 0.79);
    expect(record.sunDir[1]).toBeCloseTo(0.1 / len, 9);
    const fade = (0.1 / len) / 0.2;
    near([...record.sunGlint], [Math.min(1, 1 * fade), Math.min(1, 0.9 * fade), Math.min(1, 0.8 * fade)]);
    expect(record.night).toBeCloseTo(waterNightness(0.1 / len), 9);
    expect(record.moon0).toBeGreaterThan(0); expect(record.moon0).toBeLessThanOrEqual(0.35);
    expect(record.moonDir0[1]).toBeGreaterThan(0.9);
    expect(record.moon1).toBe(0);
  });
  it('the record carries the UNWRAPPED cloud time next to the wrapped water clock', () => {
    const { record, host } = mkHost();
    host.frame(ctx({ water: true, waterdetail: true }, { cloudTime: () => 25000.5 }));
    expect(record.rawTime).toBe(25000.5);
    expect(record.time).toBeCloseTo(25000.5 - 2 * WATER_TIME_PERIOD_S, 9);
  });
  it('a moon glint mid-fade (elevation 0.02 / 0.1 / 0.19 of the 0.2 fade) is the old fade of its own elevation, not the saturated end: scale * glintFade(y, 0.2)', () => {
    const out = new Float64Array(3);
    let mids = 0;
    for (const posY of [2, 10, 19]) {
      const d = disc(0x01001f67, { posX: 100, posY, posZ: 0 });
      expect(skyDiscDirection(d as never, out)).toBe(true);
      const y = out[1];
      const want = WATER_MOON_GLINT_SCALE * glintFade(y, WATER_MOON_GLINT_FADE_Y);
      if (want > 0 && want < WATER_MOON_GLINT_SCALE) mids++;
      const { record, host } = mkHost();
      host.frame(ctx({ water: true, waterdetail: true }, { sun: () => sun([0, -0.3, 1], 1), skyDiscs: () => ({ discs: [d], epoch: 1 }) }));
      expect(record.moon0, `posY ${posY}`).toBeCloseTo(want, 9);
      expect(record.moonDir0[1]).toBeCloseTo(y, 9);
    }
    expect(mids).toBeGreaterThanOrEqual(2); // the picks really are mid-fade
  });
  it('indoors (a sealed interior or an indoor view): no night look and no moon glint; a hidden or below-horizon moon writes none; the sun glint is 0 under the horizon', () => {
    const { record, host } = mkHost();
    const base = { sun: () => sun([0, 0.05, 1], 1), skyDiscs: () => ({ discs: [disc(0x01001f67), disc(0x01001f6a, { shown: false })], epoch: 1 }) };
    host.frame(ctx({ water: true, waterdetail: true }, base));
    expect(record.night).toBeGreaterThan(0.5);
    expect(record.moon0).toBeGreaterThan(0); expect(record.moon1).toBe(0); // the hidden one
    host.frame(ctx({ water: true, waterdetail: true }, { ...base, sealedInterior: () => true }));
    expect(record.night).toBe(0); expect(record.moon0).toBe(0);
    host.frame(ctx({ water: true, waterdetail: true }, { ...base, indoorView: () => true }));
    expect(record.night).toBe(0); expect(record.moon0).toBe(0);
    host.frame(ctx({ water: true, waterdetail: true }, { sun: () => sun([0, -0.3, 1], 1), skyDiscs: () => ({ discs: [disc(0x01001f67, { posY: -100 })], epoch: 1 }) }));
    expect([...record.sunGlint]).toEqual([0, 0, 0]); expect(record.moon0).toBe(0);
    host.frame(ctx({ water: true, waterdetail: true }, { sun: () => null }));
    expect([...record.sunDir]).toEqual([0, 1, 0]); expect(record.night).toBe(0);
  });
  it('THE GATE on the host: `waterdetail` without `water` is level 0 and writes nothing; Medium (`water` + `waterdetail`) is level 2; High carries level 3', () => {
    const { record, host } = mkHost();
    host.frame(ctx({ waterdetail: true }));
    expect(record.level).toBe(0);
    host.frame(ctx({ water: true, waterdetail: true }));
    expect(record.level).toBe(2);
    host.frame(ctx({ water: true, waterdetail: true, watermirror: true }));
    expect(record.level).toBe(3);
    host.frame(ctx({ water: true }));
    expect(record.level).toBe(1);
  });
  it('the frame input carries the level 2 inputs only at level 2 and up, and they reach the Water block unchanged', () => {
    const record = createWaterRecord();
    record.level = 2; record.time = 3; record.loadRadius = 5; record.skyOk = true;
    record.sunDir.set([0.3, 0.8, 0.5]); record.sunGlint.set([0.5, 0.45, 0.4]); record.night = 0.25; record.moonDir0.set([0, 0.6, 0.8]); record.moon0 = 0.3; record.moonDir1.set([0.6, 0.6, 0]); record.moon1 = 0.1;
    const b = new FrameInputBuilder({ camera: cameraRecordOf(), water: record, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 });
    const w = b.build(true).water!;
    expect(w.level).toBe(2);
    expect(Array.from(w.sunDir!)).toEqual([0.3, 0.8, 0.5]); expect(Array.from(w.sunGlint!)).toEqual([0.5, 0.45, 0.4]); expect(w.night).toBe(0.25);
    expect(Array.from(w.moonDir0!)).toEqual([0, 0.6, 0.8]); expect(w.moon0).toBe(0.3); expect(Array.from(w.moonDir1!)).toEqual([0.6, 0.6, 0]); expect(w.moon1).toBe(0.1);
    const fake = createFakeGl();
    const sys = new WaterSystem(fake.gl, new GlStateCache(fake.gl), () => 0, 1e9);
    sys.skyOn = 1;
    sys.beginFrame(w, [0, 0, 0]);
    const bufs = fake.created('buffer');
    const bytes = fake.bufferBytes(bufs[bufs.length - 1])!;
    const f = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
    const o = WATER_BLOCK2_OFFSET;
    expect([...f.subarray(o.sunCol, o.sunCol + 3)].map((v) => +v.toFixed(5))).toEqual([0.5, 0.45, 0.4]);
    expect(f[o.moon0 + 3]).toBeCloseTo(0.3, 6);
    expect(f[o.night]).toBeCloseTo(0.25, 6);
    record.level = 1;
    const w1 = b.build(true).water!;
    expect(w1.level).toBe(1);
  });
});


describe('the foam strength (toned down; a peak opacity multiplier, default 0.2 picked in a live preview)', () => {
  const l2 = waterLevel2ProgramSources(PARAMS)[0].fragment;
  const shipped = (re: RegExp, what: string): RegExpMatchArray => { const m = l2.match(re); expect(m, `${what} is in the shipped level 2 fragment`).not.toBeNull(); return m!; };
  // The shipped dwWaFoamWeight, cut from the fragment itself (its noise is stubbed: a lattice value of 1 puts the break-up at full, so at the band centre with no distance fade the weight is exactly the strength).
  const weightSrc = shipped(/float dwWaFoamWeight\([\s\S]*?\n\}/, 'dwWaFoamWeight')[0];
  // The shipped foam statement of retailColorWater2: `if ( <cond> ) c = mix( c, <foam>, dwWaFoamWeight( ... ) );`, run as `if ( <cond> ) { ... }`.
  const stmt = shipped(/if \( (fine && weight[^\n]*?) \) (c = mix\([^\n]*dwWaFoamWeight[^\n]*;)/, 'the foam statement');
  const uFoam = [0, 0, 0.2, 0]; // x scroll, y pulse phase, z strength
  const names: Record<string, GVal> = { u_waFoam: uFoam, u_look: [1, 1, 1, 1] };
  const foamWeight = glslFunction(weightSrc, { names, fns: { dwWaNoised: () => [1, 0, 0], dwWaFoamBand: glslFunction(shipped(/float dwWaFoamBand\([\s\S]*?\n\}/, 'dwWaFoamBand')[0]) } });
  const step = glslFunction(`vec3 foamStep( vec3 c0, vec3 light, float weight, vec2 np, float distC, bool fine ) { vec3 c = c0; if ( ${stmt[1]} ) { ${stmt[2]} } return c; }`, { names, fns: { dwWaFoamWeight: (...a) => foamWeight(...a) } });
  const plain = [0.1, 0.2, 0.3], light = [0.8, 0.6, 0.4];
  const foamLit = WATER_LOOK2.foamColor.map((c, i) => Math.min(1, c * light[i])); // today's foam colour, clamped to the HDR ceiling (1 here)
  const at = (strength: number, weight = 0.575, dist = 0): number[] => { uFoam[2] = strength; return step(plain, light, weight, [3.3, 7.1], dist, 1) as number[]; };
  const mixTo = (k: number): number[] => plain.map((c, i) => c + (foamLit[i] - c) * k);

  it('the default is 0.2, in the look', () => { expect(WATER_LOOK2.foamStrength).toBe(0.2); });
  it('at a band-centre fragment the foam contribution scales with the strength: 0 is the plain water colour, 1 is the foam colour of before (positive control), 0.5 is half way', () => {
    near(at(0), plain); // no foam at all
    near(at(1), foamLit); // today's value: the foam colour at full weight
    near(at(0.5), mixTo(0.5));
    near(at(0.25), mixTo(0.25));
    expect(at(1)[0], 'positive control: the foam differs from the plain colour, so the zero above means something').toBeGreaterThan(plain[0] + 0.5);
  });
  it('the strength multiplies the break-up and distance fade; it does not replace them (past the fade distance nothing draws at any strength, and off the band nothing does either)', () => {
    near(at(1, 0.575, 500), plain);
    near(at(1, 0.9), plain); near(at(1, 0.2), plain);
    uFoam[2] = 0.5; expect(foamWeight(0.575, [3.3, 7.1], 0)).toBeCloseTo(0.5, 6);
    uFoam[2] = 0.3; expect(foamWeight(0.575, [3.3, 7.1], 0)).toBeCloseTo(0.3, 6);
    uFoam[2] = 0.3; expect(foamWeight(0.575, [3.3, 7.1], 375)).toBeCloseTo(0.3 * 0.5, 6); // mid fade: smoothstep(300, 450, 375) = 0.5
  });
});

describe('the foam strength lane of the Water block: the host writes the default, the frame input and the debug value override it', () => {
  const mk = () => { const fake = createFakeGl(); const sys = new WaterSystem(fake.gl, new GlStateCache(fake.gl), () => 0, 1e9); return { fake, sys }; };
  const input = (over: Partial<Parameters<WaterSystem['beginFrame']>[0]> = {}): Parameters<WaterSystem['beginFrame']>[0] => ({ level: 2, time: 5, loadRadius: 5, skyH: [0.7, 0.8, 0.9], skyZ: [0.1, 0.2, 0.9], ...over });
  const lane = (fake: ReturnType<typeof createFakeGl>): number => {
    const bufs = fake.created('buffer'); const b = fake.bufferBytes(bufs[bufs.length - 1])!;
    return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4)[WATER_BLOCK2_OFFSET.foam + 2];
  };
  it('a level 2 frame that names no strength gets the look default (0.2) in the block; an explicit strength is written as given; a negative one is the default', () => {
    const { fake, sys } = mk();
    sys.beginFrame(input(), [0, 0, 0]); expect(lane(fake)).toBeCloseTo(WATER_LOOK2.foamStrength, 6); expect(lane(fake)).toBeCloseTo(0.2, 6);
    sys.beginFrame(input({ foamStrength: 0.7 }), [0, 0, 0]); expect(lane(fake)).toBeCloseTo(0.7, 6);
    sys.beginFrame(input({ foamStrength: 0 }), [0, 0, 0]); expect(lane(fake)).toBe(0);
    sys.beginFrame(input({ foamStrength: 7 }), [0, 0, 0]); expect(lane(fake)).toBe(1); // above 1 is written as 1
    sys.beginFrame(input({ foamStrength: -1 }), [0, 0, 0]); expect(lane(fake)).toBeCloseTo(0.2, 6);
  });
  it('the other foam lanes are untouched: the scroll and pulse phases still sit at foam + 0 and foam + 1', () => {
    const { fake, sys } = mk();
    sys.beginFrame(input({ rawTime: 40 }), [0, 0, 0]);
    const bufs = fake.created('buffer'); const b = fake.bufferBytes(bufs[bufs.length - 1])!; const f = new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
    expect(f[WATER_BLOCK2_OFFSET.foam]).toBeCloseTo((40 * 0.35) % 192, 4); expect(f[WATER_BLOCK2_OFFSET.foam + 1]).toBeCloseTo((40 * 0.9) % (2 * Math.PI), 4);
  });
  it('the record starts with no override, the frame input carries it to the block, and the default flows through when there is none', () => {
    const record = createWaterRecord();
    expect(record.foamStrength).toBeLessThan(0);
    record.level = 2; record.time = 3; record.loadRadius = 5; record.skyOk = true;
    const b = new FrameInputBuilder({ camera: cameraRecordOf(), water: record, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 });
    const { fake, sys } = mk();
    sys.beginFrame(b.build(true).water!, [0, 0, 0]); expect(lane(fake)).toBeCloseTo(0.2, 6);
    record.foamStrength = 0.35;
    const w = b.build(true).water!; expect(w.foamStrength).toBeCloseTo(0.35, 9);
    sys.beginFrame(w, [0, 0, 0]); expect(lane(fake)).toBeCloseTo(0.35, 6);
  });
  const ctx = (effects: Record<string, boolean>) => ({
    effects, env: { cloudTime: () => 40, terrainLoadRadius: () => 25, sealedInterior: () => false, indoorView: () => false, sun: () => null, skyDiscs: () => ({ discs: [], epoch: 0 }) },
  }) as never;
  it('the host writes the override into the record on level 2 frames, clamps it to 0..1, drops it on a negative number, and refuses a non-finite one', () => {
    const record = createWaterRecord();
    const host = new WaterHost({ record, gradient: createSkyGradientRecord(), fog: createSkyFogRecord() });
    host.frame(ctx({ water: true, waterdetail: true })); expect(record.foamStrength).toBeLessThan(0);
    expect(host.setFoamStrength(0.3)).toBe(true); host.frame(ctx({ water: true, waterdetail: true })); expect(record.foamStrength).toBe(0.3);
    host.setFoamStrength(7); host.frame(ctx({ water: true, waterdetail: true })); expect(record.foamStrength).toBe(1);
    expect(host.setFoamStrength(Number.NaN)).toBe(false); host.frame(ctx({ water: true, waterdetail: true })); expect(record.foamStrength).toBe(1);
    host.setFoamStrength(-3); host.frame(ctx({ water: true, waterdetail: true })); expect(record.foamStrength).toBeLessThan(0);
  });
  it('the console path: installWater registers the `waterFoamStrength` debug value, and setting it reaches the record the frame input reads', () => {
    const values: Record<string, (v: number) => void> = {}; const infos: Record<string, () => unknown> = {};
    let hook: { before: (c: never) => void; after: () => void } | undefined;
    installWater({ pipeline: { addFrameHook: (h: never) => { hook = h; } }, debugInfo: (n: string, fn: () => unknown) => { infos[n] = fn; return () => {}; }, debugValue: (n: string, fn: (v: number) => void) => { values[n] = fn; return () => {}; } } as never);
    expect(typeof values.waterFoamStrength).toBe('function');
    try {
      values.waterFoamStrength(0.7);
      hook!.before(ctx({ water: true, waterdetail: true })); expect(waterRecord.foamStrength).toBeCloseTo(0.7, 9);
      expect((infos.water() as { foamStrengthOverride: number }).foamStrengthOverride).toBeCloseTo(0.7, 9);
    } finally { values.waterFoamStrength(-1); hook!.before(ctx({ water: true, waterdetail: true })); hook!.after(); }
    expect(waterRecord.foamStrength).toBeLessThan(0);
  });
});
