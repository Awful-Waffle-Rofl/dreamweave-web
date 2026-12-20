/**
 * acgl2 bump from albedo and specular (F1b of the Ultra tier, the `bump` effect; shaders/bump.ts). The path is pinned link by link:
 *   1. OFF = TODAY: with `bump` absent (or `pixelLight` off) every scene program of every Ultra key combination is byte for byte what F1a built (sha256 goldens: the pixelLight and pixelLight+linearLight families taken from F1a's tip
 *      before this change; base, linearTex and linearLight from the earlier goldens), so Classic..High and every Ultra combination without `bump` cannot change by a pixel; with it on only the land, mesh and cell programs change
 *      (never the water land programs) and the lighting inside them is F1a's text;
 *   2. the math, the shipped GLSL evaluated numerically and pinned to the JS mirror: the cotangent frame and the surface-gradient forms agree and are metric (a known slope gives the analytic normal), a flat texture gives the
 *      geometric normal exactly, a mirrored uv gives the same normal, the slope is limited, the fades fall to 0, roughness follows the albedo and is capped so a retail texture is never wet, specular anti-aliasing widens the lobe;
 *   3. the programs: the tap block sits before the first discard (every derivative in uniform flow), mesh and cell take exactly two extra taps of the colour array and land none, the pass-0 / emissive gate, the strength literal;
 *   4. the runtime: `FrameInput.bump` builds the bump set in the background, swaps once, follows a strength change, drops back to per-pixel lighting without the bump when its variants fail to link, and a frame that never asks compiles nothing;
 *   5. the host: the effect and the debug strength reach `FrameInput.bump`.
 * Real GL: `tools/acgl2-gl-smoke.ts` runs the bump programs (link, multidraw, a flat texture drawn equal to F1a's pixel) in its both-keys block.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { GLSL_BP_MATH, GLSL_BP_SURFACE_LIGHT, GLSL_BP_SURFACE_LIGHT_LINEAR, BUMP, bumpOn, bumpOnLand, glslBpCellSpecular, glslBpDisp, glslBpSpecular as glslBpSpecularText, bumpHeightLiteral, quantizeBumpStrength } from '../packages/acgl2/src/shaders/bump.js';
import {
  blinn, coTangent, fadeDist, fadeLod, heightGrad, luma, sunSpec, tapLod, tapStep, norm3, normalFromScreenGradient, normalFromUvGradient, normalVariance, pixelArea, shininess, smoothness, specularOfLight, specularStrength, tilt, type V3,
} from '../packages/acgl2/src/shaders/bumpMirror.js';
import { GLSL_PX_SURFACE_LIGHT, GLSL_PX_SURFACE_LIGHT_LINEAR } from '../packages/acgl2/src/shaders/pixelLight.js';
import { fadeProgramSources, grassProgramSources, programSources, swayProgramSources, waterLevel2ProgramSources, waterProgramSources, type ProgramSource, type ShaderParams } from '../packages/acgl2/src/shaders/index.js';
import { linearizeProgram } from '../packages/acgl2/src/shaders/linearLight.js';
import { createBumpRecord, bumpRecord } from '../packages/world-geom/src/records/bump.js';
import { GFX_DEBUG_TOOLS, GFX_FEATURES, installEnhancedGraphics, type GfxDebugTools, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS, type GfxController, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { NULL_ENV } from '../packages/renderer/src/dreamweave/gfx/env.js';
import type { WorldCanvas } from '../packages/renderer/src/scene/WorldCanvas.ts';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';
import { BumpHost, bumpChosen, installBump } from '../packages/renderer/src/dreamweave/acgl2/bumpHost.ts';
import { cameraRecordOf } from './_harness/cameraRecordOf.ts';
import { glslFunction, type GVal } from './_harness/glslEval.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';

const norm = (s: string): string => s.replace(/\s+/g, ' ');
/** The relief height literal the shader text carries for a strength (what a program built at that strength contains). */
const bumpLiteralOf = (strength: number): string => bumpHeightLiteral({ partsPerRow: 1, surfacesPerRow: 1, pixelLight: true, bump: strength });
const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const close = (got: ArrayLike<number>, want: ArrayLike<number>, digits = 6): void => { for (let i = 0; i < want.length; i++) expect(got[i]).toBeCloseTo(want[i], digits); };

// ---- 1. off = today ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

type Hashes = Record<string, { vertex: string; fragment: string }>;
function programHashes(tags: ReadonlyArray<readonly [string, Partial<ShaderParams>]>, extra: Partial<ShaderParams> = {}): Hashes {
  const out: Hashes = {};
  const add = (tag: string, list: ProgramSource[]): void => { for (const p of list) out[`${tag}/${p.name}`] = { vertex: sha(p.vertex), fragment: sha(p.fragment) }; };
  for (const [tag, base] of tags) {
    const p: ShaderParams = { partsPerRow: 256, surfacesPerRow: 512, ...base, ...extra };
    add(tag, programSources({ ...p, multiDraw: true }));
    add(tag, fadeProgramSources(p, true, true));
    add(tag, swayProgramSources(p, { single: true, multi: true, fadeSingle: true, fadeMulti: true }));
    add(tag, waterProgramSources(p));
    add(tag, waterLevel2ProgramSources(p));
    if (!tag.startsWith('pixelLight')) { const grass = grassProgramSources(['grass', 'grassBlade', 'grassCard', 'grassShell']); add(tag, tag === 'linearLight' ? grass.map(linearizeProgram) : grass); } // F3: the grass programs take no ShaderParams (the golden of the earlier families carries them)
  }
  return out;
}
const EARLIER_TAGS = [['base', {}], ['linearTex', { linearTex: true }], ['linearLight', { linearLight: true }]] as const;
const PX_TAGS = [['pixelLight', { pixelLight: true }], ['pixelLight+linearLight', { pixelLight: true, linearLight: true }]] as const;
const GOLDEN_EARLIER = JSON.parse(readFileSync(new URL('./_harness/acgl2PixelLightOffGolden.json', import.meta.url), 'utf8')) as Hashes;
const GOLDEN_PX = JSON.parse(readFileSync(new URL('./_harness/acgl2BumpOffGolden.json', import.meta.url), 'utf8')) as Hashes;

describe('off = today: every program without `bump` is byte for byte what F1a built', () => {
  it('the new golden covers the pixelLight and pixelLight+linearLight families (54 programs), the old one the rest', () => {
    expect(Object.keys(GOLDEN_PX)).toHaveLength(54);
    expect(Object.keys(programHashes(PX_TAGS))).toEqual(Object.keys(GOLDEN_PX));
  });
  it('bump absent: every program of the per-pixel families hashes to the golden taken from F1a before this change', () => {
    expect(programHashes(PX_TAGS)).toEqual(GOLDEN_PX);
  });
  it('bump on WITHOUT pixelLight changes nothing anywhere: the earlier families and the lone linearLight family hash to their goldens', () => {
    expect(programHashes(EARLIER_TAGS, { bump: 1 })).toEqual(GOLDEN_EARLIER);
  });
  it('bump on with pixelLight: only the land, mesh and cell programs change (positive control: the golden can fail), the water land programs and everything else stay', () => {
    const on = programHashes(PX_TAGS, { bump: 1 });
    const changed = Object.keys(GOLDEN_PX).filter((k) => JSON.stringify(on[k]) !== JSON.stringify(GOLDEN_PX[k]));
    expect(changed.length).toBeGreaterThan(0);
    for (const k of changed) expect(k.split('/')[1], k).toMatch(/^(land|mesh|cell)/);
    for (const k of Object.keys(GOLDEN_PX)) if (!/\/(land|mesh|cell)/.test(k) || /\/landWater/.test(k)) expect(on[k], k).toEqual(GOLDEN_PX[k]);
    for (const k of Object.keys(GOLDEN_PX)) if (/\/(land|mesh|cell)/.test(k) && !/\/landWater/.test(k)) expect(changed, k).toContain(k);
    // the vertex stages are not touched at all
    for (const k of Object.keys(GOLDEN_PX)) expect(on[k].vertex, k).toBe(GOLDEN_PX[k].vertex);
  });
  it('a strength of 0 still changes the programs (the specular is on), and the strength is the only difference between two strengths', () => {
    const one = programHashes([PX_TAGS[1]], { bump: 1 }), zero = programHashes([PX_TAGS[1]], { bump: 0 }), two = programHashes([PX_TAGS[1]], { bump: 2 });
    expect(one['pixelLight+linearLight/mesh']).not.toEqual(zero['pixelLight+linearLight/mesh']);
    expect(one['pixelLight+linearLight/mesh']).not.toEqual(two['pixelLight+linearLight/mesh']);
    expect(zero['pixelLight+linearLight/mesh']).not.toEqual(GOLDEN_PX['pixelLight+linearLight/mesh']);
  });
  it('bumpOn needs the per-pixel lighting and a finite non-negative strength; the water land programs never take it', () => {
    const p: ShaderParams = { partsPerRow: 1, surfacesPerRow: 1 };
    expect(bumpOn({ ...p, bump: 1 })).toBe(false);
    expect(bumpOn({ ...p, pixelLight: true })).toBe(false);
    expect(bumpOn({ ...p, pixelLight: true, bump: 0 })).toBe(true);
    expect(bumpOn({ ...p, pixelLight: true, bump: Number.NaN })).toBe(false);
    expect(bumpOn({ ...p, pixelLight: true, bump: -1 })).toBe(false);
    expect(bumpOnLand({ ...p, pixelLight: true, bump: 1, water: true })).toBe(false);
    expect(bumpOnLand({ ...p, pixelLight: true, bump: 1 })).toBe(true);
  });
  it('the strength grid: a value is clamped to 0..8 on a 0.05 grid, a non-number is the default', () => {
    expect(quantizeBumpStrength(1)).toBe(1);
    expect(quantizeBumpStrength(2.02)).toBe(2);
    expect(quantizeBumpStrength(-3)).toBe(0);
    expect(quantizeBumpStrength(99)).toBe(8);
    expect(quantizeBumpStrength(Number.NaN)).toBe(BUMP.defaultStrength);
  });
});

// ---- 2. the math -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** One function of a GLSL chunk by name (the chunk is a sequence of top-level functions, each ending at a line holding `}`). */
function fnText(chunk: string, name: string): string {
  const at = chunk.search(new RegExp(`^(float|vec3) ${name}\\(`, 'm'));
  if (at < 0) throw new Error(`no function ${name}`);
  return chunk.slice(at, chunk.indexOf('\n}\n', at) + 3);
}
const ev = (name: string, fns: Record<string, (...a: GVal[]) => GVal> = {}) => glslFunction(fnText(GLSL_BP_MATH, name), { fns });
const bpLuma = ev('bpLuma');
const bpCoT = ev('bpCoT');
const bpArea = ev('bpArea');
const bpTilt = ev('bpTilt');
const bpNormalScreen = ev('bpNormalScreen', { bpTilt: (n, g, s) => bpTilt(n, g, s), bpArea: (n, a, b) => bpArea(n, a, b) });
const bpFadeDist = ev('bpFadeDist');
const bpFadeLod = ev('bpFadeLod');
const bpSmoothness = ev('bpSmoothness', { bpLuma: (c) => bpLuma(c) });
const bpVariance = ev('bpVariance');
const bpShininess = ev('bpShininess');
const bpKs = ev('bpKs');
const bpBlinn = ev('bpBlinn');
const bpSunSpec = ev('bpSunSpec', { bpBlinn: (gn, n, l, v, shin) => bpBlinn(gn, n, l, v, shin) });
const bpLod = ev('bpLod');
const bpTapStep = ev('bpTapStep');
const bpHeightGrad = ev('bpHeightGrad');

// A tilted, mirrored and distant-ish surface of world normals and pixel footprints.
const SURFACES: Array<{ name: string; n: V3; dpx: V3; dpy: V3 }> = [
  { name: 'ground, looking down', n: [0, 1, 0], dpx: [0.01, 0, 0], dpy: [0, 0, 0.02] },
  { name: 'ground, mirrored screen y', n: [0, 1, 0], dpx: [0.01, 0, 0], dpy: [0, 0, -0.02] },
  { name: 'a wall, oblique', n: norm3([1, 0.2, 0.3]), dpx: [0.004, 0.011, -0.012], dpy: [-0.006, 0.014, 0.001] },
  { name: 'a steep slope far away', n: norm3([0.3, 0.9, -0.2]), dpx: [0.2, 0.01, 0.0], dpy: [0.02, -0.15, 0.3] },
];

describe('the cotangent frame and the surface gradient, shipped GLSL evaluated', () => {
  it('the GLSL equals the JS mirror for every function the bump uses', () => {
    for (const s of SURFACES) {
      close(bpCoT(s.n, s.dpx, s.dpy, 0.3, -0.7) as number[], coTangent(s.n, s.dpx, s.dpy, 0.3, -0.7), 9);
      expect(bpArea(s.n, s.dpx, s.dpy)).toBeCloseTo(pixelArea(s.n, s.dpx, s.dpy), 12);
      for (const [hx, hy] of [[0, 0], [0.004, -0.002], [-0.01, 0.03]]) close(bpNormalScreen(s.n, s.dpx, s.dpy, hx, hy) as number[], normalFromScreenGradient(s.n, s.dpx, s.dpy, hx, hy), 9);
    }
    for (const d of [0, 10, 25, 40, 60, 100]) expect(bpFadeDist(d)).toBeCloseTo(fadeDist(d), 12);
    for (const l of [0, 2, 3, 4, 5, 8]) expect(bpFadeLod(l)).toBeCloseTo(fadeLod(l), 12);
    for (const c of [[0.5, 0.5, 0.5], [0.8, 0.8, 0.82], [0.4, 0.25, 0.1], [0.05, 0.05, 0.05], [0.9, 0.2, 0.2]] as V3[]) {
      expect(bpSmoothness(c)).toBeCloseTo(smoothness(c), 12);
      expect(bpLuma(c)).toBeCloseTo(luma(c), 12);
    }
    for (const sm of [0, 0.3, 1]) { expect(bpKs(sm)).toBeCloseTo(specularStrength(sm), 12); for (const v of [0, 0.05, 0.18]) expect(bpShininess(sm, v)).toBeCloseTo(shininess(sm, v), 9); }
    expect(bpVariance([0.1, 0, 0], [0, 0.2, 0])).toBeCloseTo(normalVariance([0.1, 0, 0], [0, 0.2, 0]), 12);
    const gn: V3 = [0, 1, 0], n = norm3([0.2, 0.95, 0.1]), l = norm3([0.3, 0.8, 0.2]), v = norm3([-0.2, 0.7, 0.4]);
    for (const shin of [1, 6, 20]) expect(bpBlinn(gn, n, l, v, shin)).toBeCloseTo(blinn(gn, n, l, v, shin), 9);
  });
  it('a FLAT texture (zero height gradient) gives the geometric normal exactly, on every surface and in both forms', () => {
    for (const s of SURFACES) {
      close(bpNormalScreen(s.n, s.dpx, s.dpy, 0, 0) as number[], s.n, 12);
      close(normalFromUvGradient(s.n, s.dpx, s.dpy, 0.5, 0.1, -0.2, 0.9, 0, 0), s.n, 12);
      close(normalFromScreenGradient(s.n, s.dpx, s.dpy, 0, 0), s.n, 12);
    }
    // control: a gradient moves it
    expect(normalFromScreenGradient(SURFACES[0].n, SURFACES[0].dpx, SURFACES[0].dpy, 0.001, 0)).not.toEqual(SURFACES[0].n);
  });
  it('the tap block assembly (F5): the height gradient per uv unit is metric whatever the mip, the texture size and the axis, against an analytic luma ramp', () => {
    const bk = BUMP.heightM; // metres per unit of luma
    // A ramp that rises `rise` luma per BASE texel along an axis of `sz` texels: per uv unit it rises rise * sz, so the gradient in metres per uv unit is rise * sz * bk, at every mip (a tap one mip texel away sees 2^lod texels of the ramp).
    for (const [sz, lod, rise] of [[256, 0, 0.25], [256, 2, 0.25], [64, 0, 0.1], [64, 3, 0.1], [1024, 1, 0.01]] as const) {
      const stp = tapStep(lod, sz);
      expect(bpTapStep(lod, sz)).toBeCloseTo(stp, 12);
      const l0 = 0.3, lt = l0 + rise * 2 ** lod; // one mip texel along
      const want = rise * sz * bk;
      expect(heightGrad(l0, lt, stp, bk)).toBeCloseTo(want, 12);
      expect(bpHeightGrad(l0, lt, stp, bk)).toBeCloseTo(want, 12);
    }
    // an anisotropic texture takes each axis' own size (the v tap steps by 1 / sz.y)
    expect(heightGrad(0, 0.1 * 2, tapStep(1, 64), bk)).toBeCloseTo(0.1 * 64 * bk, 12);
    expect(heightGrad(0, 0.1 * 2, tapStep(1, 256), bk)).toBeCloseTo(0.1 * 256 * bk, 12);
    // the mip level of a footprint: the larger side in texels, never below the base level
    for (const [a, b] of [[0.4, 0.2], [3, 9], [8, 2], [0.01, 0.02]]) { expect(bpLod(a, b)).toBeCloseTo(tapLod(a, b), 12); }
    expect(tapLod(8, 2)).toBeCloseTo(3, 12);
    expect(tapLod(0.4, 0.2)).toBe(0);
  });
  it('the sun specular scales by the part material\'s diffuse like the diffuse sun term (F1): 0 diffuse is exactly 0, half is half', () => {
    const gn: V3 = [0, 1, 0], n: V3 = norm3([0.1, 0.99, 0.05]), l: V3 = norm3([0.2, 0.9, 0.1]), v: V3 = norm3([-0.2, 0.8, 0.3]);
    const full = bpSunSpec(gn, n, l, v, 0.05, 12, 1, 1) as number;
    expect(full).toBeGreaterThan(0.001); // control: the glint exists
    expect(bpSunSpec(gn, n, l, v, 0.05, 12, 1, 0)).toBe(0);
    expect(bpSunSpec(gn, n, l, v, 0.05, 12, 1, 0.5) as number).toBeCloseTo(full * 0.5, 12);
    expect(bpSunSpec(gn, n, l, v, 0.05, 12, 0.25, 1) as number).toBeCloseTo(full * 0.25, 12);
    expect(sunSpec(gn, n, l, v, 0.05, 12, 0.25, 0.5)).toBeCloseTo(full * 0.125, 12);
    for (const linear of [false, true]) expect(norm(glslBpSpecularText(linear))).toContain('bpSunSpec(gn, n, u_sunDir.xyz, v, ks, shin, g_bpVis, dif)');
  });
  it('the slope is METRIC: a height field with a known slope on the ground plane gives the analytic normal (-dh/dx, 1, -dh/dz), however the pixels and the uv are laid out', () => {
    // ground y = h(x, z) = ax x + az z. Screen x moves along +x by 0.01 m, screen y along +z by 0.02 m: hx = ax * 0.01, hy = az * 0.02.
    const ax = 0.3, az = -0.2;
    const n: V3 = [0, 1, 0];
    const want = norm3([-ax, 1, -az]);
    close(normalFromScreenGradient(n, [0.01, 0, 0], [0, 0, 0.02], ax * 0.01, az * 0.02), want, 9);
    // the same field through a uv mapping: u = 3 x, v = -5 z (a mirrored v), so hu = dh/du = ax / 3 and hv = az / -5; the screen derivatives of u, v are 3 * 0.01 and -5 * 0.02
    close(normalFromUvGradient(n, [0.01, 0, 0], [0, 0, 0.02], 3 * 0.01, 0, 0, -5 * 0.02, ax / 3, az / -5), want, 9);
    // a rotated mapping and a different pixel footprint: the world normal is the same
    const dpx: V3 = [0.004, 0, 0.003], dpy: V3 = [-0.006, 0, 0.008];
    // u = x + z, v = x - z: du/dx = 1, du/dz = 1, dv/dx = 1, dv/dz = -1; hu, hv from h = ax x + az z: x = (u + v) / 2, z = (u - v) / 2 -> hu = (ax + az) / 2, hv = (ax - az) / 2
    const du = (p: V3): number => p[0] + p[2], dv = (p: V3): number => p[0] - p[2];
    close(normalFromUvGradient(n, dpx, dpy, du(dpx), du(dpy), dv(dpx), dv(dpy), (ax + az) / 2, (ax - az) / 2), want, 9);
  });
  it('the cotangent frame and the screen-derivative form are the same normal when the screen derivative of the height comes from the uv gradient (the two surfaces of the shader)', () => {
    for (const s of SURFACES) {
      const dux = 0.8, duy = -0.3, dvx = 0.2, dvy = 1.1, hu = 0.004, hv = -0.007;
      const hx = hu * dux + hv * dvx, hy = hu * duy + hv * dvy;
      close(normalFromUvGradient(s.n, s.dpx, s.dpy, dux, duy, dvx, dvy, hu, hv), normalFromScreenGradient(s.n, s.dpx, s.dpy, hx, hy), 9);
    }
  });
  it('a mirrored uv (its u axis flipped, the height field the same) gives the same normal: the sign of the pixel area is handled', () => {
    const n: V3 = [0, 1, 0], dpx: V3 = [0.01, 0, 0], dpy: V3 = [0, 0, 0.02];
    const a = normalFromUvGradient(n, dpx, dpy, 0.4, 0, 0, 0.9, 0.01, 0.02);
    const b = normalFromUvGradient(n, dpx, dpy, -0.4, 0, 0, 0.9, -0.01, 0.02); // u -> -u: the same field has hu -> -hu
    close(a, b, 12);
  });
  it('the slope is limited (BUMP.maxSlope): a hard edge cannot stand the surface on end, a gentle one is untouched, and a degenerate pixel keeps the normal', () => {
    const n: V3 = [0, 1, 0];
    const steep = normalFromScreenGradient(n, [0.01, 0, 0], [0, 0, 0.02], 5, 0);
    expect(Math.hypot(steep[0], steep[2]) / steep[1]).toBeCloseTo(BUMP.maxSlope, 6);
    const gentle = normalFromScreenGradient(n, [0.01, 0, 0], [0, 0, 0.02], 0.0005, 0);
    expect(Math.hypot(gentle[0], gentle[2]) / gentle[1]).toBeCloseTo(0.05, 6);
    expect(tilt(n, [1, 2, 3], 0)).toEqual(n);
    expect(bpTilt(n, [1, 2, 3], 0)).toEqual([0, 1, 0]);
    close(bpNormalScreen(n, [0.01, 0, 0], [0, 0, 0.02], 5, 0) as number[], steep, 9);
  });
  it('the fades: full up to the near distance and the low lod, zero from the far distance and the high lod, monotone between', () => {
    expect(fadeDist(BUMP.near)).toBe(1); expect(fadeDist(BUMP.far)).toBe(0); expect(fadeDist(1000)).toBe(0);
    expect(fadeLod(0)).toBe(1); expect(fadeLod(BUMP.lod0)).toBe(1); expect(fadeLod(BUMP.lod1)).toBe(0); expect(fadeLod(12)).toBe(0);
    let prev = 2;
    for (let d = 0; d <= 100; d += 5) { const v = fadeDist(d); expect(v).toBeLessThanOrEqual(prev); prev = v; }
    // and what that does to a normal: far terrain keeps its geometric normal exactly (k = 0 skips the tilt in the shader; here the gradient is scaled by the fade)
    const n: V3 = [0, 1, 0];
    close(normalFromScreenGradient(n, [0.01, 0, 0], [0, 0, 0.02], 0.003 * fadeDist(100), 0), n, 12);
  });
  it('the roughness follows the albedo: a bright grey is smooth, dark or saturated ones are rough; the lobe is capped (never wet)', () => {
    const grey = smoothness([0.8, 0.8, 0.82]), brown = smoothness([0.4, 0.25, 0.1]), dark = smoothness([0.05, 0.05, 0.05]), green = smoothness([0.2, 0.6, 0.15]);
    expect(grey).toBeGreaterThan(0.8);
    for (const v of [brown, dark, green]) expect(v).toBeLessThan(0.1);
    expect(shininess(1, 0)).toBeGreaterThan(shininess(0, 0));
    // caps: the sharpest lobe is about 20 and the strongest specular scale 0.06, so even a perfect mirror direction on the smoothest albedo adds at most ksSmooth * (shin + 8) / 8
    expect(shininess(1, 0)).toBeLessThan(25);
    const peak = specularStrength(1) * blinn([0, 1, 0], [0, 1, 0], [0, 1, 0], [0, 1, 0], shininess(1, 0));
    expect(peak).toBeLessThan(0.25);
    expect(specularStrength(0)).toBeLessThan(0.02);
    // a rough surface (dirt) adds almost nothing at any angle
    let worst = 0;
    for (let t = 0; t < 90; t += 5) { const a = (t * Math.PI) / 180; worst = Math.max(worst, specularOfLight([1, 1, 1], [0.4, 0.25, 0.1], [0, 1, 0], [0, 1, 0], [Math.sin(a), Math.cos(a), 0], [-Math.sin(a), Math.cos(a), 0], 0, 1)[0]); }
    expect(worst).toBeLessThan(0.03);
  });
  it('Blinn-Phong: the peak is at the mirror direction, it falls off around it, a light behind the surface adds nothing, and the geometric facing gate closes the terminator', () => {
    const gn: V3 = [0, 1, 0], v = norm3([0, 1, 1]), mirror = norm3([0, 1, -1]);
    const shin = 20;
    const at = blinn(gn, gn, mirror, v, shin);
    expect(at).toBeGreaterThan(blinn(gn, gn, norm3([0, 1, -0.2]), v, shin));
    expect(at).toBeGreaterThan(blinn(gn, gn, norm3([0.4, 1, -1]), v, shin));
    expect(blinn(gn, gn, [0, -1, 0], v, shin)).toBe(0);
    // a bumped normal that faces the light while the geometry faces away: gated to zero
    expect(blinn([0, 1, 0], norm3([1, 1, 0]), [1, -0.2, 0], v, shin)).toBe(0);
    expect(blinn(gn, gn, norm3([1, 0.02, 0]), v, shin)).toBeLessThan(0.01 * at);
  });
  it('specular anti-aliasing: a normal that turns across the pixel widens the lobe (a bigger roughness, a lower peak), capped; a flat normal adds nothing', () => {
    expect(normalVariance([0, 0, 0], [0, 0, 0])).toBe(0);
    const v1 = normalVariance([0.1, 0, 0], [0, 0.1, 0]), v2 = normalVariance([0.4, 0, 0], [0, 0.4, 0]);
    expect(v2).toBeGreaterThan(v1);
    expect(normalVariance([5, 5, 5], [5, 5, 5])).toBe(BUMP.aaKappa);
    for (const sm of [0, 0.5, 1]) { expect(shininess(sm, v1)).toBeLessThanOrEqual(shininess(sm, 0)); expect(shininess(sm, v2)).toBeLessThanOrEqual(shininess(sm, v1)); }
    const gn: V3 = [0, 1, 0], v = norm3([0, 1, 1]), mirror = norm3([0, 1, -1]);
    expect(blinn(gn, gn, mirror, v, shininess(1, v2))).toBeLessThan(blinn(gn, gn, mirror, v, shininess(1, 0)));
  });
});

// ---- 3. the programs -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

const P_BOTH: ShaderParams = { partsPerRow: 256, surfacesPerRow: 512, pixelLight: true, linearLight: true, bump: 1 };
const P_PX: ShaderParams = { partsPerRow: 256, surfacesPerRow: 512, pixelLight: true, bump: 1 };
const lists = (p: ShaderParams): ProgramSource[][] => [programSources({ ...p, multiDraw: true }), fadeProgramSources(p, true, true), swayProgramSources(p, { single: true, multi: true, fadeSingle: true, fadeMulti: true })];
const frag = (list: ProgramSource[], name: string): string => list.find((x) => x.name === name)!.fragment;
const count = (s: string, re: RegExp): number => (s.match(re) ?? []).length;

describe('the bump programs', () => {
  it('no land, mesh or cell program of any family, with or without the bump, declares a main-body variable twice (a redeclaration fails every program at link time: the merge of F1a review round did it once)', () => {
    let seen = 0, seenCell = 0;
    for (const p of [{ partsPerRow: 256, surfacesPerRow: 512 } as ShaderParams, { ...P_PX, bump: undefined }, { ...P_BOTH, bump: undefined }, P_PX, P_BOTH]) for (const list of lists(p)) for (const src of list) {
      if (!/^(mesh|cell|land)/.test(src.name) || src.name.startsWith('meshSh') || /^landWater/.test(src.name)) continue;
      seen++;
      if (/^cell/.test(src.name)) seenCell++;
      if (/^mesh/.test(src.name)) expect(src.fragment.split('bool additive =').length - 1, src.name).toBe(1);
      if (!/^land/.test(src.name)) expect(src.fragment.split('float emissive =').length - 1, src.name).toBe(1);
      if (!/^cell/.test(src.name)) expect(src.fragment.split('vec3 gn = ').length - 1, src.name).toBeLessThanOrEqual(1);
      expect(src.fragment.split('void main()').length - 1, src.name).toBe(1);
    }
    expect(seen).toBeGreaterThan(24);
    expect(seenCell).toBeGreaterThan(3);
  });
  it('every land, mesh and cell program of every variant carries the bump, keeps exactly one main, and (both keys) keeps the per-pixel linear path', () => {
    let seen = 0;
    for (const p of [P_BOTH, P_PX]) for (const list of lists(p)) for (const src of list) {
      if (!/^(mesh|cell|land)/.test(src.name) || src.name.startsWith('meshSh')) continue;
      seen++;
      expect(src.fragment, src.name).toMatch(/bp(Cell)?Specular\(/);
      expect(src.fragment.split('void main()').length - 1, src.name).toBe(1);
      expect(src.fragment, src.name).not.toContain('v_light');
    }
    expect(seen).toBeGreaterThan(24);
  });
  it('mesh and cell take EXACTLY two extra colour-array taps (the offsets along u and v), land none; the taps use the main sample\'s gradients so they read its mip', () => {
    for (const p of [P_BOTH, P_PX]) {
      const off = { ...p, bump: undefined } as ShaderParams;
      for (const name of ['mesh', 'cell', 'land']) {
        const on = frag(programSources(p), name), was = frag(programSources(off), name);
        const taps = (s: string): number => count(s, /textureGrad\(u_tex,/g);
        expect(taps(on) - taps(was), `${name} ${p.linearLight ? 'both' : 'px'}`).toBe(name === 'land' ? 0 : 2);
        expect(count(on, /textureGrad\(u_terr,/g), name).toBe(count(was, /textureGrad\(u_terr,/g));
        expect(count(on, /texture\(u_tex,/g), name).toBe(count(was, /texture\(u_tex,/g));
      }
      for (const name of ['mesh', 'cell']) expect(norm(frag(programSources(p), name))).toContain('textureGrad(u_tex, vec3(v_uv + vec2(be.x, 0.0), s0.y), gx, gy)');
    }
  });
  it('the generated mesh and cell text takes the lod, the tap step and the height gradient through the shared functions, per axis (whitespace-tolerant pins on the shader text)', () => {
    for (const p of [P_PX, P_BOTH]) for (const name of ['mesh', 'cell']) {
      const f = norm(frag(programSources(p), name));
      for (const want of [
        'bpLod(length(gx * sz), length(gy * sz))',
        'bpTapStep(lod, sz.x)', 'bpTapStep(lod, sz.y)',
        'bpHeightGrad(l0, lu, be.x, bk)', 'bpHeightGrad(l0, lv, be.y, bk)',
      ]) expect(f, `${name} ${want}`).toContain(want);
      expect(count(f, /bpTapStep\(lod,/g), name).toBe(2);
      expect(count(f, /bpHeightGrad\(l0,/g), name).toBe(2);
    }
  });
  it('the tap block comes BEFORE the first discard and the fade discard (every derivative is taken in uniform flow), and runs only for the opaque pass of a non-emissive surface', () => {
    for (const list of lists(P_BOTH)) for (const name of ['mesh', 'meshMulti', 'meshFade', 'meshSway', 'cell', 'cellFade']) {
      const f = list.find((x) => x.name === name)?.fragment;
      if (!f) continue;
      const tap = f.indexOf('bool bon = u_pass == 0 && partEmissive(s0.w, v_part.y) <= 0.001;');
      expect(tap, name).toBeGreaterThan(0);
      for (const d of ['discard', 'detailFadeDiscard(']) { const at = f.indexOf(d, f.indexOf('void main()')); if (at >= 0) expect(tap, `${name} ${d}`).toBeLessThan(at); }
      expect(f.indexOf('dFdx(v_rel)'), name).toBeGreaterThan(tap);
      expect(f.indexOf('bvar = bpVariance(dFdx(bn), dFdy(bn))'), name).toBeGreaterThan(tap);
    }
  });
  it('the specular is added where the light is summed and only under `bon`: mesh to `lit`, cell to `cellLit`, land to `pxLit`; the sun term is not in the cell', () => {
    const list = programSources({ ...P_BOTH, multiDraw: true });
    expect(norm(frag(list, 'mesh'))).toContain('if (bon) lit += bpSpecular(gn, bn, v_rel, bpDisp(texel.rgb), bvar, bdf, v_dif);');
    expect(norm(frag(list, 'cell'))).toContain('if (bon) cellLit += bpCellSpecular(gn, bn, v_rel, bpDisp(texel.rgb), bvar, bdf, v_lset, v_dif);');
    expect(norm(frag(list, 'land'))).toContain('pxLit += bpSpecular(gn, bn, v_rel, bpDisp(c), bvar, bdf, 1.0);');
    expect(frag(list, 'cell')).not.toContain('bpSunSpec(gn, n, u_sunDir.xyz'); // the function is in the math chunk, the sun's CALL is not in the cell
    expect(frag(list, 'cell')).not.toContain('u_sunDir.xyz, v, shin');
    // the light itself is F1a's, at the bumped normal
    expect(norm(frag(list, 'mesh'))).toContain('pxSurfaceLight(gn, bn, u_ambient.w, v_dif, u_look.y, v_rel)');
    expect(norm(frag(list, 'cell'))).toContain('cellLightPx(v_rel, bn, v_baked, v_lset, v_dif)');
    expect(norm(frag(list, 'land'))).toContain('pxSurfaceLight(gn, bn, 1.0, 1.0, u_look.y, v_rel)');
  });
  it('land: a block without cell layers takes the geometric normal, the composite block comes after the layers and before `texel` is formed, and the water variants are F1a\'s programs', () => {
    const land = frag(programSources(P_BOTH), 'land');
    expect(norm(land)).toContain('vec3 pxLit = pxSurfaceLight(gn, gn, 1.0, 1.0, u_look.y, v_rel);');
    const tex = land.indexOf('vec4 texel = vec4(c, 1.0);');
    expect(land.indexOf('float blx = dFdx(bl)')).toBeLessThan(tex);
    expect(land.indexOf('float blx = dFdx(bl)')).toBeGreaterThan(land.indexOf('c = mix(c, '));
    for (const w of [waterProgramSources(P_BOTH), waterLevel2ProgramSources(P_BOTH)]) for (const s of w) expect(s.fragment, s.name).not.toContain('bpSpecular');
  });
  it('the lighting inside the bump variants is F1a\'s: the visibility-keeping surface light is the F1a function plus the one assignment', () => {
    const dropVisLines = (t: string): string => t.split('\n').filter((l) => !l.includes('g_bpVis')).join('\n');
    expect(norm(dropVisLines(GLSL_BP_SURFACE_LIGHT))).toBe(norm(GLSL_PX_SURFACE_LIGHT));
    // linear: the visibility is held in a local the sun term multiplies; with that local folded back in, it is F1a's function
    const folded = dropVisLines(GLSL_BP_SURFACE_LIGHT_LINEAR).replace('  float vis = pxShadowVisibility(rel, gn);\n', '').replace('* vis;', '* pxShadowVisibility(rel, gn);');
    expect(norm(folded)).toBe(norm(GLSL_PX_SURFACE_LIGHT_LINEAR));
    // and the programs carry exactly one of them
    const f = frag(programSources(P_BOTH), 'mesh');
    expect(count(f, /vec3 pxSurfaceLight\(/g)).toBe(1);
    expect(f).toContain(GLSL_BP_SURFACE_LIGHT_LINEAR);
  });
  it('the strength is a number in the text: the relief height is heightM times the strength', () => {
    for (const s of [0, 1, 2]) expect(frag(programSources({ ...P_BOTH, bump: s }), 'mesh')).toContain(`* ${(BUMP.heightM * s).toFixed(5)};`);
  });
  it('the linear forms decode the light colour once and add a linear BRDF scalar; the display form adds display amounts', () => {
    expect(frag(programSources(P_BOTH), 'mesh')).toContain('acSRGBToLinear(u_sunColor.rgb) * bpSunSpec(');
    expect(frag(programSources(P_PX), 'mesh')).toContain('vec3 s = u_sunColor.rgb * bpSunSpec(');
    expect(glslBpCellSpecular(true)).toContain('acSRGBToLinear(l.col.rgb * (dif / max(d, 0.5)))');
    expect(glslBpCellSpecular(false)).toContain('sum += l.col.rgb * (dif / max(d, 0.5)) *');
    expect(glslBpDisp(true)).toContain('sqrt(max(c, vec3(0.0)))');
    expect(glslBpDisp(false)).toContain('return c;');
    // the cell loop is the diffuse loop's: same range, static skip and cutoff
    expect(glslBpCellSpecular(true)).toContain('if (dot(gn, ld) <= 0.0) continue;'); // F6: a light behind the surface skips the BRDF
    expect(glslBpCellSpecular(true)).toContain('dif / max(d, 0.5)'); // F11: the falloff is capped close to a lamp
    expect(glslBpCellSpecular(true).indexOf('lset >= u_lightCount.y) return vec3(0.0)')).toBeLessThan(glslBpCellSpecular(true).indexOf('bpSmoothness(albedo)')); // F6: no light set, no BRDF set-up
    for (const cond of ['l.col.w > 0.5 && !obj', 'd >= l.pos.w || d <= 0.0', 'lset < 0 || lset >= u_lightCount.y', 'idx < 0 || idx >= u_lightCount.x']) expect(glslBpCellSpecular(true)).toContain(cond);
  });
  it('the math chunk is only float and vec3 functions the evaluator ran above, in dependency order', () => {
    const order = ['bpLuma', 'bpCoT', 'bpArea', 'bpTilt', 'bpNormalScreen', 'bpFadeDist', 'bpFadeLod', 'bpSmoothness', 'bpVariance', 'bpShininess', 'bpKs', 'bpBlinn', 'bpSunSpec'].map((n) => GLSL_BP_MATH.indexOf(` ${n}(`));
    expect(order.every((x) => x > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});

// ---- 4. the runtime --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe('Acgl2 follows FrameInput.bump', () => {
  const lastSources = (r: ReturnType<typeof rig>, from: number): string[] => r.fake.shaderSources().slice(from);
  it('a frame that never asks compiles nothing, and bump asked WITHOUT pixelLight compiles nothing either (it rides on the per-pixel lighting)', () => {
    const r = rig();
    const n = r.fake.shaderSources().length;
    for (let i = 0; i < 3; i++) { r.a.beginFrame(frame([0, 0, 0])); r.a.beginFrame({ ...frame([0, 0, 0]), bump: 1 }); }
    expect(r.fake.shaderSources().length).toBe(n);
    expect(r.a.bumpActive).toBe(false);
  });
  it('asking builds the bump set in the background, keeps drawing with the old set until it has linked, then swaps once', () => {
    let done = false;
    const r = rig({}, { extensions: ['KHR_parallel_shader_compile'], completion: () => done });
    const n = r.fake.shaderSources().length;
    r.a.beginFrame({ ...frame([0, 0, 0]), pixelLight: true, bump: 1 });
    expect(lastSources(r, n).some((s) => s.includes('bpSpecular('))).toBe(true);
    expect(r.a.bumpActive).toBe(false);
    done = true;
    r.a.beginFrame({ ...frame([0, 0, 0]), pixelLight: true, bump: 1 });
    expect(r.a.pixelLightActive).toBe(true);
    expect(r.a.bumpActive).toBe(true);
    const settled = r.fake.shaderSources().length;
    for (let i = 0; i < 3; i++) r.a.beginFrame({ ...frame([0, 0, 0]), pixelLight: true, bump: 1 });
    expect(r.fake.shaderSources().length, 'staying on compiles nothing').toBe(settled);
    expect(r.a.health.ok).toBe(true);
  });
  it('pixelLight alone is the F1a programs (no bump text); bump turned on later rebuilds, turned off again returns to the F1a text', () => {
    const r = rig();
    expect(r.a.linkPixelLightNow(true)).toBeNull();
    expect(r.a.bumpActive).toBe(false);
    const n = r.fake.shaderSources().length;
    expect(r.a.linkPixelLightNow(true, 20000, 1)).toBeNull();
    expect(r.a.bumpActive).toBe(true);
    expect(r.fake.shaderSources().slice(n).some((s) => s.includes('bpSpecular('))).toBe(true);
    const m = r.fake.shaderSources().length;
    expect(r.a.linkPixelLightNow(true)).toBeNull();
    expect(r.a.bumpActive).toBe(false);
    expect(r.a.pixelLightActive).toBe(true);
    expect(r.fake.shaderSources().slice(m).some((s) => s.includes('bpSpecular('))).toBe(false);
  });
  it('F2: Ultra chosen at install (Acgl2Init.pixelLight + bump) builds the bump set directly: the first frame compiles nothing more, and the first set is the bump text', () => {
    const r = rig({ pixelLight: true, bump: 1 });
    expect(r.fake.shaderSources().some((s) => s.includes('bpSpecular(')), 'the first build carries the bump').toBe(true);
    expect(r.a.pixelLightActive).toBe(true);
    expect(r.a.bumpActive).toBe(true);
    const n = r.fake.shaderSources().length;
    for (let i = 0; i < 3; i++) r.a.beginFrame({ ...frame([0, 0, 0]), pixelLight: true, bump: 1 });
    expect(r.fake.shaderSources().length, 'asking for the same thing at the first frame builds no second standard set').toBe(n);
    // control: without Acgl2Init.bump the first frame does build one (the double compile this removes)
    const c = rig({ pixelLight: true });
    const m = c.fake.shaderSources().length;
    c.a.beginFrame({ ...frame([0, 0, 0]), pixelLight: true, bump: 1 });
    expect(c.fake.shaderSources().length).toBeGreaterThan(m);
    // the init strength rides the same grid as the frame input
    expect(rig({ pixelLight: true, bump: 1.01 }).fake.shaderSources().some((s) => s.includes(bumpLiteralOf(1)))).toBe(true);
    // bump without pixelLight at install builds nothing of either
    expect(rig({ bump: 1 }).fake.shaderSources().some((s) => s.includes('bpSpecular('))).toBe(false);
  });
  it('F3: a bump-only link failure at install drops ONLY the bump (per-pixel lighting stays, one warning), and a second failure still falls to per-vertex', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const r = rig({ pixelLight: true, bump: 1 }, { failLinkContaining: 'bpSpecular' });
      expect(r.a.health.ok).toBe(true);
      expect(r.a.pixelLightActive, 'the per-pixel programs are the ones drawing').toBe(true);
      expect(r.a.bumpActive).toBe(false);
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('bump and specular')).length).toBe(1);
      const n = r.fake.shaderSources().length;
      for (let i = 0; i < 3; i++) r.a.beginFrame({ ...frame([0, 0, 0]), pixelLight: true, bump: 1 });
      expect(r.fake.shaderSources().length, 'the latched failure is not retried every frame').toBe(n);
      expect(r.a.bumpActive).toBe(false);
      // a driver that cannot link the per-pixel text at all: both fall
      const both = rig({ pixelLight: true, bump: 1 }, { failLinkContaining: 'pxSurfaceLight' });
      expect(both.a.health.ok).toBe(true);
      expect(both.a.pixelLightActive).toBe(false);
      expect(both.a.bumpActive).toBe(false);
    } finally { warn.mockRestore(); }
  });
  it('F3: a context restore whose bump text cannot link drops only the bump', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const r = rig({ pixelLight: true, bump: 1 });
      expect(r.a.bumpActive).toBe(true);
      r.fake.setOptions({ failLinkContaining: 'bpSpecular' });
      r.a.restoreContext();
      expect(r.a.finishPrograms()).toBeNull();
      expect(r.a.health.ok).toBe(true);
      expect(r.a.pixelLightActive).toBe(true);
      expect(r.a.bumpActive).toBe(false);
    } finally { warn.mockRestore(); }
  });
  it('a change of the strength rebuilds (the number is in the text); the same strength on the 0.05 grid does not', () => {
    const r = rig();
    expect(r.a.linkPixelLightNow(true, 20000, 1)).toBeNull();
    const n = r.fake.shaderSources().length;
    expect(r.a.linkPixelLightNow(true, 20000, 1.01)).toBeNull(); // the grid rounds it back to 1
    expect(r.fake.shaderSources().length).toBe(n);
    expect(r.a.linkPixelLightNow(true, 20000, 2)).toBeNull();
    expect(r.fake.shaderSources().length).toBeGreaterThan(n);
    expect(r.fake.shaderSources().slice(n).some((s) => s.includes(`* ${(BUMP.heightM * 2).toFixed(5)};`))).toBe(true);
    expect(r.a.linkPixelLightNow(true, 20000, 0)).toBeNull();
    expect(r.a.bumpActive, 'strength 0 is still the bump programs (specular on)').toBe(true);
  });
  it('a link failure of the bump variant alone drops back to per-pixel lighting WITHOUT the bump, logs once, and leaves the renderer healthy', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const r = rig({}, { failLinkContaining: 'bpSpecular' });
      const fail = r.a.linkPixelLightNow(true, 20000, 1);
      expect(fail).not.toBeNull();
      expect(r.a.pixelLightActive, 'the per-pixel programs are in use').toBe(true);
      expect(r.a.bumpActive).toBe(false);
      expect(r.a.health.ok).toBe(true);
      const n = r.fake.shaderSources().length;
      for (let i = 0; i < 3; i++) r.a.beginFrame({ ...frame([0, 0, 0]), pixelLight: true, bump: 1 });
      expect(r.fake.shaderSources().length, 'a failure is not retried every frame').toBe(n);
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('bump and specular')).length).toBe(1);
    } finally { warn.mockRestore(); }
  });
});

// ---- 5. the host -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe('the host: the effect and the strength reach FrameInput.bump', () => {
  const ctx = (effects: Record<string, boolean>) => ({ effects }) as never;
  it('BumpHost is on only while bump AND pixelLight are in force, off when either is off or absent, and clears after the frame', () => {
    const record = createBumpRecord();
    const h = new BumpHost({ record });
    h.frame(ctx({ bump: true, pixelLight: true })); expect(record.on).toBe(true);
    h.frame(ctx({ bump: true, pixelLight: false })); expect(record.on).toBe(false);
    h.frame(ctx({ bump: false, pixelLight: true })); expect(record.on).toBe(false);
    h.frame(ctx({})); expect(record.on).toBe(false);
    h.frame(ctx({ bump: true, pixelLight: true })); h.endFrame(); expect(record.on).toBe(false);
  });
  it('BumpHost follows the CHOSEN preset like the per-pixel light does: chosen has both, in force has neither (a shed Ultra -> High) = still on; chosen lacks either = off', () => {
    const record = createBumpRecord();
    const h = new BumpHost({ record });
    h.frame(ctx({ bump: false, pixelLight: false }), { bump: true, pixelLight: true } as never); expect(record.on).toBe(true);
    h.frame(ctx({ bump: true, pixelLight: true }), { bump: true, pixelLight: false } as never); expect(record.on).toBe(false);
    h.frame(ctx({ bump: true, pixelLight: true }), { bump: false, pixelLight: true } as never); expect(record.on).toBe(false);
  });
  it('the real install: chosen Ultra, active High (shed): the record is TRUE during the draw and false after', () => {
    const host = { frameHook: null, frameShed: null } as GfxSceneHost;
    const state = { chosen: 'ultra', active: 'high', effects: { ...NO_EFFECTS }, chosenEffects: { ...NO_EFFECTS, pixelLight: true, bump: true } } as unknown as GfxState;
    const controller: GfxController = { get: () => state, subscribe: () => () => {}, setPreset: () => {}, setEffects: () => {}, shed: () => false, restore: () => false };
    const inst = installEnhancedGraphics({ sceneManager: host, controller, env: NULL_ENV, features: [installBump], debugBag: {} });
    try {
      let during = false;
      host.frameHook!({} as WorldCanvas, () => { during = bumpRecord.on; });
      expect({ during, after: bumpRecord.on }).toEqual({ during: true, after: false });
    } finally { inst.uninstall(); bumpRecord.on = false; }
  });
  it('the strength knob takes a finite non-negative number, refuses the rest, and survives the end of a frame', () => {
    const record = createBumpRecord();
    const h = new BumpHost({ record });
    expect(record.strength).toBe(1);
    expect(h.setStrength(2)).toBe(true); expect(record.strength).toBe(2);
    expect(h.setStrength(0)).toBe(true); expect(record.strength).toBe(0);
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) { expect(h.setStrength(bad)).toBe(false); expect(record.strength).toBe(0); }
    h.endFrame(); expect(record.strength).toBe(0);
  });
  it('F2: the installer keeps the CHOSEN preset\'s bump answer between frames, for the acgl2 install to read when it builds the instance', () => {
    let listener: ((e: never, env: never, chosen: { bump?: boolean }) => void) | null = null;
    installBump({ pipeline: { addFrameHook: () => {} }, state: () => ({ chosenEffects: {} }), onEffects: (fn: never) => { listener = fn; return () => {}; }, debugInfo: () => () => {}, debugValue: () => () => {} } as never);
    try {
      expect(bumpChosen.on).toBe(false);
      listener!({} as never, {} as never, { bump: true });
      expect(bumpChosen.on).toBe(true);
      listener!({} as never, {} as never, {});
      expect(bumpChosen.on).toBe(false);
    } finally { bumpChosen.on = false; }
  });
  it('the frame input carries the strength while the record is on, and undefined (off) otherwise', () => {
    const record = createBumpRecord();
    const b = new FrameInputBuilder({ camera: cameraRecordOf(), bump: record, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 });
    record.on = true; record.strength = 2; expect(b.build(true).bump).toBe(2);
    record.strength = 0; expect(b.build(true).bump).toBe(0);
    record.on = false; expect(b.build(true).bump).toBeUndefined();
  });
  it('the real install: GFX_FEATURES carries the installer, a frame with both effects writes the record during the draw and clears it after, and gfxDebug.set(bumpStrength) reaches the frame input', () => {
    expect(GFX_FEATURES).toContain(installBump);
    const host = { frameHook: null, frameShed: null } as GfxSceneHost;
    const effects = { ...NO_EFFECTS, pixelLight: true, bump: true };
    const state: GfxState = { chosen: 'low', active: 'low', effects, chosenEffects: effects };
    const controller: GfxController = { get: () => state, subscribe: () => () => {}, setPreset: () => {}, setEffects: () => {}, shed: () => false, restore: () => false };
    const bag: Record<string, unknown> = {};
    const inst = installEnhancedGraphics({ sceneManager: host, controller, env: NULL_ENV, features: [installBump], debugBag: bag });
    try {
      const builder = new FrameInputBuilder({ camera: cameraRecordOf(), degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 }); // the SHARED records
      const tools = bag[GFX_DEBUG_TOOLS] as GfxDebugTools;
      expect(tools.set('bumpStrength', 2)).toBe(true);
      expect(tools.set('bumpStrength', -1)).toBe(true); // the registry takes any finite number; the host refuses a negative strength and keeps 2
      expect(bumpRecord.strength).toBe(2);
      let during = false, input: number | undefined;
      host.frameHook!({} as WorldCanvas, () => { during = bumpRecord.on; input = builder.build(true).bump; });
      expect({ during, input, after: bumpRecord.on }).toEqual({ during: true, input: 2, after: false });
      expect(tools.info().bump).toEqual({ on: false, strength: 2, active: false });
    } finally { inst.uninstall(); bumpRecord.on = false; bumpRecord.strength = 1; }
  });
});
