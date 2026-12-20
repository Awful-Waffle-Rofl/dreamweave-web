/**
 * acgl2 per-pixel lighting (F1a of the Ultra tier, the `pixelLight` effect; shaders/pixelLight.ts). The path is pinned link by link, so a link that goes missing fails here and not only in a screenshot:
 *   1. OFF = TODAY: with the flag absent every scene program's source is byte for byte what origin/main built before this feature (sha256 golden taken from the pre-change code), so Classic..High cannot change by a pixel;
 *   2. the per-fragment math, the shipped GLSL evaluated numerically: at a vertex it EQUALS the per-vertex light (exactly), inside a triangle it differs from the interpolated vertex light where the normal turns (positive control) and
 *      agrees where it does not; the ceiling clamp is its own step; the JS mirror (pixelLightMirror.ts) is pinned to the GLSL;
 *   3. the shadow coordinate per fragment: the same coordinate as the per-vertex one at a vertex, and on a flat triangle the interpolated per-vertex coordinate equals it (the map matrix is affine), while with turning normals it differs;
 *   4. the cell program: the per-fragment sum is the per-vertex sum less its clamp (same loop text), the clamp is applied once, and the mirror (cellLightMirror.ts) at a vertex equals what it did;
 *   5. the programs: every pixel variant drops the per-vertex light varyings, takes the normal, keeps exactly one `main` (so the grade twin wraps it), and the glow term reads the same normalised normal;
 *   6. the runtime: `FrameInput.pixelLight` builds the new program sets in the background (frames in between draw with the old ones), swaps them in once linked, frees the lazily built sets, survives a link failure, and a frame
 *      that never asks never compiles anything; the host rule and the frame input carry the switch.
 * Real GL: `tools/acgl2-gl-smoke.ts --pixel-light` runs the whole synthetic smoke on these programs.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { GLSL_BLOCKS, vertexLight } from '../packages/acgl2/src/shaders/common.js';
import { GLSL_CELL_LIGHT, GLSL_CELL_LIGHT_PIXEL } from '../packages/acgl2/src/shaders/cell.js';
import { gradeTwinFragment } from '../packages/acgl2/src/shaders/gradeInline.js';
import { fadeProgramSources, programSources, swayProgramSources, waterLevel2ProgramSources, waterProgramSources, type ProgramSource, type ShaderParams } from '../packages/acgl2/src/shaders/index.js';
import { GLOW_MAX } from '../packages/acgl2/src/gl/Lights.js';
import { Acgl2 } from '../packages/acgl2/src/index.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { pixelLightChosen } from '../packages/renderer/src/dreamweave/acgl2/pixelLightHost.ts';
import { GLSL_GLOW, GLSL_GLOW_TERM } from '../packages/acgl2/src/shaders/common.js';
import { grassProgramSources } from '../packages/acgl2/src/shaders/index.js';
import {
  GLSL_GLOW_LINEAR, perTermGrassProgram, perTermVertexLight, vertexLightPerTerm,
  GLSL_PX_AMBIENT, GLSL_PX_CLAMP, GLSL_PX_SHADING_NORMAL, GLSL_PX_SHADOW, GLSL_PX_SUN, GLSL_PX_SURFACE_LIGHT, GLSL_PX_SURFACE_LIGHT_LINEAR, PX_LINEAR_MARK,
} from '../packages/acgl2/src/shaders/pixelLight.js';
import { GLSL_CELL_LIGHT_PIXEL_LINEAR } from '../packages/acgl2/src/shaders/cell.js';
import { GLSL_COLOR_PATH, GLSL_DETAIL_FRAGMENT } from '../packages/acgl2/src/shaders/common.js';
import { GLSL_COLOR_PATH_LINEAR, GLSL_DETAIL_FRAGMENT_LINEAR, linearizeProgram } from '../packages/acgl2/src/shaders/linearLight.js';
import { GLSL_COLOR_PATH_PX_LINEAR, GLSL_DETAIL_FRAGMENT_PX_LINEAR } from '../packages/acgl2/src/shaders/pixelLightLinear.js';
import { linearLitColor, srgbToLinear } from '../packages/acgl2/src/shaders/linearLightMirror.js';
import {
  cellLightLinearMirror, fragmentLightLinearMirror, fragmentLightMirror, lightTerms, normalize, pixelLinearLitColor, shadowCoordMirror, shadowedMirror, sunShareMirror, vertexLightMirror, type LightFrame, type Vec3,
} from '../packages/acgl2/src/shaders/pixelLightMirror.js';
import { GLSL_SHADOW_FRAGMENT, GLSL_SHADOW_VERTEX } from '../packages/acgl2/src/shaders/shadow.js';
import { cellVertexLight } from '../packages/acgl2/src/shaders/cellLightMirror.js';
import { createPixelLightRecord, pixelLightRecord } from '../packages/world-geom/src/records/pixelLight.js';
import { GFX_DEBUG_TOOLS, GFX_FEATURES, installEnhancedGraphics, type GfxDebugTools, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS, type GfxController, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { NULL_ENV } from '../packages/renderer/src/dreamweave/gfx/env.js';
import type { WorldCanvas } from '../packages/renderer/src/scene/WorldCanvas.ts';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';
import { PixelLightHost, installPixelLight } from '../packages/renderer/src/dreamweave/acgl2/pixelLightHost.ts';
import { cameraRecordOf } from './_harness/cameraRecordOf.ts';
import { glslFunction } from './_harness/glslEval.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';

const norm = (s: string): string => s.replace(/\s+/g, ' ');
const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const close = (got: ArrayLike<number>, want: ArrayLike<number>, digits = 6): void => { for (let i = 0; i < want.length; i++) expect(got[i]).toBeCloseTo(want[i], digits); };

// ---- 1. off = today ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Every scene program of the fixed ShaderParams matrix, hashed: the same matrix the golden file was written from (origin/main, before the change). */
function programHashes(extra: Partial<ShaderParams> = {}): Record<string, { vertex: string; fragment: string }> {
  const out: Record<string, { vertex: string; fragment: string }> = {};
  const add = (tag: string, list: ProgramSource[]): void => { for (const p of list) out[`${tag}/${p.name}`] = { vertex: sha(p.vertex), fragment: sha(p.fragment) }; };
  for (const [tag, base] of [['base', {}], ['linearTex', { linearTex: true }], ['linearLight', { linearLight: true }]] as const) {
    const p: ShaderParams = { partsPerRow: 256, surfacesPerRow: 512, ...base, ...extra };
    add(tag, programSources({ ...p, multiDraw: true }));
    add(tag, fadeProgramSources(p, true, true));
    add(tag, swayProgramSources(p, { single: true, multi: true, fadeSingle: true, fadeMulti: true }));
    add(tag, waterProgramSources(p));
    add(tag, waterLevel2ProgramSources(p));
    const grass = grassProgramSources(['grass', 'grassBlade', 'grassCard', 'grassShell']); // F3: the grass programs take no ShaderParams; the linear family is U1's rewrite of them
    add(tag, tag === 'linearLight' ? grass.map(linearizeProgram) : grass);
  }
  return out;
}
const GOLDEN = JSON.parse(readFileSync(new URL('./_harness/acgl2PixelLightOffGolden.json', import.meta.url), 'utf8')) as Record<string, { vertex: string; fragment: string }>;

describe('off = today: Classic..High programs are byte for byte what they were', () => {
  it('the golden covers every program of the matrix (93), plain, fade, sway, water, the four grass styles, the linearTex measurement mode and the linearLight family of U1', () => {
    expect(Object.keys(GOLDEN)).toHaveLength(93);
    expect(Object.keys(programHashes())).toEqual(Object.keys(GOLDEN));
  });
  it('flag absent: every program source hashes to the pre-change golden (computed from origin/main before this change; the linearLight family from origin/main after U1)', () => {
    expect(programHashes()).toEqual(GOLDEN);
  });
  it('flag false: the same, exactly', () => {
    expect(programHashes({ pixelLight: false })).toEqual(GOLDEN);
  });
  it('flag on: only the land, mesh and cell families change (positive control: the golden check above can fail), every other program stays', () => {
    const on = programHashes({ pixelLight: true });
    const changed = Object.keys(GOLDEN).filter((k) => JSON.stringify(on[k]) !== JSON.stringify(GOLDEN[k]));
    expect(changed.length).toBeGreaterThan(0);
    for (const k of changed) if (k !== 'linearLight/horizon') expect(k.split('/')[1], k).toMatch(/^(land|mesh|cell)/);
    // F3: the ONE other program that moves is the horizon ring of the both-keys family (it adds decoded terms like the ground); its vertex stage only
    expect(changed).toContain('linearLight/horizon');
    expect(on['linearLight/horizon'].fragment).toBe(GOLDEN['linearLight/horizon'].fragment);
    // the shadow caster, punch, sky, particle, the grass programs and every other program are untouched
    for (const k of Object.keys(GOLDEN)) if (!/\/(land|mesh|cell)/.test(k) && k !== 'linearLight/horizon') expect(on[k], k).toEqual(GOLDEN[k]);
    // and every land / mesh / cell program changed (a variant that kept the per-vertex text would be a hole)
    for (const k of Object.keys(GOLDEN)) if (/\/(land|mesh|cell)/.test(k)) expect(changed, k).toContain(k);
  });
});

// ---- 2. the math -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

const FRAMES: Array<{ name: string; f: LightFrame; scale: number; dif: number; ceil: number }> = [
  { name: 'noon, hemi off', f: { ambient: [0.2, 0.25, 0.3], sunColor: [0.7, 0.6, 0.5], sunDir: normalize([0.3, 0.9, 0.2]), hemi: false }, scale: 1, dif: 1, ceil: 1 },
  { name: 'hemi on, object scale 1.5, part diffuse 0.4', f: { ambient: [0.3, 0.3, 0.3], sunColor: [0.5, 0.5, 0.4], sunDir: normalize([-0.5, 0.5, 0.7]), hemi: true }, scale: 1.5, dif: 0.4, ceil: 1 },
  { name: 'HDR ceiling 1.3, a bright sum', f: { ambient: [0.5, 0.5, 0.5], sunColor: [0.9, 0.9, 0.9], sunDir: normalize([0, 1, 0.1]), hemi: true }, scale: 1, dif: 1, ceil: 1.3 },
];
const NORMALS: Vec3[] = [[0, 1, 0], [0, -1, 0], [1, 0, 0], normalize([0.3, 0.6, 0.74]), normalize([-0.7, -0.2, 0.4]), normalize([0.1, 0.99, -0.2])];

const hemiSrc = GLSL_BLOCKS.slice(GLSL_BLOCKS.indexOf('vec3 hemiTint('));
const vertexLightSrc = ((): string => { const s = vertexLight('u_ambient.w', true, true); return s.slice(0, s.indexOf('vec3 vertexLight(vec3 n)')); })();
const names = (c: typeof FRAMES[number]): Record<string, number[]> => ({ u_ambient: [...Array.from(c.f.ambient), c.scale], u_sunColor: [...Array.from(c.f.sunColor), 0], u_sunDir: [...Array.from(c.f.sunDir), 0], u_look: [c.f.hemi ? 1 : 0, c.ceil, 0, 0] });
/** The shipped per-vertex light (vertexLightD) and the shipped per-fragment pieces, evaluated from their GLSL text. */
function shipped(c: typeof FRAMES[number]) {
  const nm = names(c);
  const hemi = glslFunction(hemiSrc, { names: nm });
  const sun = glslFunction(GLSL_PX_SUN, { names: nm });
  const amb = glslFunction(GLSL_PX_AMBIENT, { names: nm, fns: { hemiTint: (n) => hemi(n) } });
  const clampLight = glslFunction(GLSL_PX_CLAMP);
  const vertexD = glslFunction(vertexLightSrc, { names: nm, fns: { hemiTint: (n) => hemi(n) } });
  // the shadow term is a texture compare the evaluator cannot run: stubbed as "no shadow" (pxShadowed returns the light), its own tests are below
  const surface = glslFunction(GLSL_PX_SURFACE_LIGHT, { fns: { pxSun: (n, d) => sun(n, d), pxAmbient: (n, s) => amb(n, s), pxClampLight: (s, m) => clampLight(s, m), pxShadowed: (light) => light } });
  return { sun, amb, clampLight, vertexD, surface };
}

describe('the per-fragment light against the per-vertex light, shipped GLSL evaluated', () => {
  it('at a vertex (the fragment normal IS the vertex normal) the two are exactly equal, for every frame and normal', () => {
    for (const c of FRAMES) {
      const s = shipped(c);
      for (const n of NORMALS) {
        const vertex = s.vertexD(n, c.dif) as number[];
        const pixel = s.surface(n, n, c.scale, c.dif, c.ceil, [0, 0, 0]) as number[];
        expect(pixel, `${c.name} ${n}`).toEqual(vertex);
      }
    }
  });
  it('the JS mirror equals the GLSL text for both forms (so the mirror below tests the shipped maths)', () => {
    for (const c of FRAMES) {
      const s = shipped(c);
      for (const n of NORMALS) {
        close(vertexLightMirror(c.f, n, c.scale, c.dif, c.ceil), s.vertexD(n, c.dif) as number[]);
        close(fragmentLightMirror(c.f, n, c.scale, c.dif, c.ceil), s.surface(n, n, c.scale, c.dif, c.ceil, [0, 0, 0]) as number[]);
      }
    }
  });
  it('an interpolated, SHORTENED normal is normalised first: the light of a unit normal and of that normal scaled by 0.6 are the same', () => {
    const c = FRAMES[1];
    for (const n of NORMALS) {
      const a = fragmentLightMirror(c.f, n, c.scale, c.dif, c.ceil), b = fragmentLightMirror(c.f, [n[0] * 0.6, n[1] * 0.6, n[2] * 0.6], c.scale, c.dif, c.ceil);
      close(b, a, 12);
    }
    // control: skipping the normalise would darken it (the sun term is linear in |n|)
    const t = [0.3, 0.6, 0.74], un = normalize(t);
    expect(un[0] * c.f.sunDir[0] + un[1] * c.f.sunDir[1] + un[2] * c.f.sunDir[2]).not.toBeCloseTo((t[0] * c.f.sunDir[0] + t[1] * c.f.sunDir[1] + t[2] * c.f.sunDir[2]), 3);
  });
  it('inside a triangle: where the normal turns the per-pixel light is NOT the interpolated vertex light (the point of the feature); on a flat triangle it is', () => {
    const c = FRAMES[0];
    const interp = (vs: Vec3[], w: number[]): Vec3 => [0, 1, 2].map((k) => w[0] * vs[0][k] + w[1] * vs[1][k] + w[2] * vs[2][k]) as Vec3;
    const centre = [1 / 3, 1 / 3, 1 / 3];
    // a curved triangle: three normals fanned apart, the sun grazing one of them (the clamp at N.L = 0 is where per-vertex lighting facets)
    const fan: Vec3[] = [normalize([1, 0.2, 0]), normalize([-0.6, 0.8, 0]), normalize([0, 0.3, 1])];
    const perVertex = interp(fan.map((n) => vertexLightMirror(c.f, n, 1, 1, 1)), centre);
    const nMid: Vec3 = [0, 1, 2].map((k) => (fan[0][k] + fan[1][k] + fan[2][k]) / 3) as Vec3;
    const perPixel = fragmentLightMirror(c.f, nMid, 1, 1, 1);
    expect(Math.abs(perPixel[0] - perVertex[0]), 'curved: they differ').toBeGreaterThan(0.01);
    const flat: Vec3[] = [fan[0], fan[0], fan[0]];
    close(fragmentLightMirror(c.f, fan[0], 1, 1, 1), interp(flat.map((n) => vertexLightMirror(c.f, n, 1, 1, 1)), centre), 12);
  });
  it('the ceiling clamp is its own step: raising its argument keeps a bright sum, lowering it cuts it, and nothing else in the sum moves', () => {
    const c = FRAMES[2];
    const s = shipped(c);
    const n: Vec3 = [0, 1, 0];
    const at = (ceil: number): number[] => s.surface(n, n, c.scale, c.dif, ceil, [0, 0, 0]) as number[];
    const raw = (s.amb(n, c.scale) as number[]).map((v, k) => v + (s.sun(n, c.dif) as number[])[k]);
    expect(raw[0]).toBeGreaterThan(1.3); // the frame is bright enough to hit the ceiling
    expect(at(1.3)).toEqual([1.3, 1.3, 1.3]);
    expect(at(1)).toEqual([1, 1, 1]);
    expect(at(10)).toEqual(raw); // no ceiling: the plain sum (the linear-light path's form)
  });
  it('the F1b slot: the shading normal is the geometric normal today', () => {
    const f = glslFunction(GLSL_PX_SHADING_NORMAL);
    for (const n of NORMALS) expect(f(n)).toEqual(n);
  });
});

// ---- 3. the shadow coordinate ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe('the shadow coordinate per fragment', () => {
  // A map matrix like the host's: an arbitrary affine map (columns), the translation in the last column.
  const MAT = [0.01, 0.002, 0.0005, 0, -0.001, 0.012, 0.0003, 0, 0.0004, -0.002, 0.009, 0, 0.5, 0.5, 0.4, 1];
  const SUN: Vec3 = normalize([0.3, 0.8, 0.5]);
  const OFFSET = 0.12;
  const tri: Vec3[] = [[1, 2, 3], [4, 2.5, 3.5], [2, 6, 4]];
  const lerp = (vs: Vec3[], w: number[]): Vec3 => [0, 1, 2].map((k) => w[0] * vs[0][k] + w[1] * vs[1][k] + w[2] * vs[2][k]) as Vec3;
  it('GLSL: the fragment coordinate is the vertex coordinate\'s own expression (same offset along the sun-facing normal, same matrix)', () => {
    const v = norm(GLSL_SHADOW_VERTEX), p = norm(GLSL_PX_SHADOW);
    const body = (s: string, name: string): string => s.slice(s.indexOf(name), s.indexOf('}', s.indexOf(name)));
    expect(body(p, 'vec3 pxShadowCoord(vec3 rel, vec3 n)').replace('pxShadowCoord', 'X')).toBe(body(v, 'vec3 shadowCoord(vec3 rel, vec3 n)').replace('shadowCoord', 'X'));
  });
  it('GLSL: the compare and the filter are the existing receiver\'s lines (range test, depth bias, one hardware tap, strength mix, sun share only)', () => {
    const f = norm(GLSL_SHADOW_FRAGMENT).replace(/v_sunShare/g, 'S').replace(/v_sh/g, 'C');
    const p = norm(GLSL_PX_SHADOW).replace(/sunShare/g, 'S').replace('pxShadowCoord(rel, gn)', 'C');
    for (const line of ['c.z -= u_shA.w;', 'if (any(lessThan(c, vec3(0.0))) || any(greaterThan(c, vec3(1.0)))) return light;', 'float f = mix(1.0, texture(u_shMap, c), u_shA.y);', 'return max(light - S * (1.0 - f), vec3(0.0));']) {
      expect(f, line).toContain(line);
      expect(p, line).toContain(line);
    }
    expect(f).toContain('if (u_shA.x < 0.5) return light;');
    expect(p).toContain('if (u_shA.x < 0.5) return light;');
  });
  it('at a vertex the per-fragment coordinate is the per-vertex one', () => {
    for (const [i, p] of tri.entries()) {
      const n = normalize([[0, 1, 0], [0.4, 0.8, 0], [-0.3, 0.2, 0.9]][i]);
      expect(shadowCoordMirror(MAT, SUN, OFFSET, p, n)).toEqual(shadowCoordMirror(MAT, SUN, OFFSET, p, n));
    }
  });
  it('on a flat triangle (one normal) the interpolated vertex coordinates equal the fragment\'s: the map is affine, so moving the work to the fragment changes nothing there', () => {
    const n = normalize([0.2, 0.9, 0.3]);
    const w = [0.2, 0.5, 0.3];
    const interp = lerp(tri.map((p) => shadowCoordMirror(MAT, SUN, OFFSET, p, n)), w);
    const frag = shadowCoordMirror(MAT, SUN, OFFSET, lerp(tri, w), n);
    close(frag, interp, 12);
  });
  it('where the normals turn across the triangle the fragment coordinate differs from the interpolated one (positive control: the offset follows the per-pixel normal)', () => {
    const ns: Vec3[] = [normalize([0, 1, 0]), normalize([0.9, 0.3, 0]), normalize([0, 0.3, 0.9])];
    const w = [0.2, 0.5, 0.3];
    const interp = lerp(tri.map((p, i) => shadowCoordMirror(MAT, SUN, 1.5, p, ns[i])), w);
    const nFrag = normalize(lerp(ns, w));
    const frag = shadowCoordMirror(MAT, SUN, 1.5, lerp(tri, w), nFrag);
    expect(Math.hypot(frag[0] - interp[0], frag[1] - interp[1], frag[2] - interp[2])).toBeGreaterThan(1e-4);
  });
  it('the shadow scales the sun share only, and an out-of-map coordinate or a receiver that is off leaves the light alone', () => {
    const light: Vec3 = [0.8, 0.7, 0.6], share = sunShareMirror(FRAMES[0].f, [0, 1, 0], 1);
    const a = { on: true, strength: 0.8, bias: 0.002 };
    const full = shadowedMirror(light, share, [0.5, 0.5, 0.5], a, () => 0);
    for (let k = 0; k < 3; k++) expect(full[k]).toBeCloseTo(Math.max(light[k] - share[k] * 0.8, 0), 12);
    expect(shadowedMirror(light, share, [1.5, 0.5, 0.5], a, () => 0)).toEqual(light);
    expect(shadowedMirror(light, share, [0.5, 0.5, 0.5], { ...a, on: false }, () => 0)).toEqual(light);
    expect(shadowedMirror(light, share, [0.5, 0.5, 0.5], a, () => 1)).toEqual(light);
  });
  it('the composed surface light calls the shadow with the SUN share and the fragment position and geometric normal', () => {
    const calls: unknown[][] = [];
    const sun = glslFunction(GLSL_PX_SUN, { names: { u_sunColor: [0.5, 0.5, 0.5, 0], u_sunDir: [0, 1, 0, 0] } });
    const amb = glslFunction(GLSL_PX_AMBIENT, { names: { u_ambient: [0.1, 0.1, 0.1, 1], u_look: [0, 1, 0, 0] }, fns: { hemiTint: () => [1, 1, 1] } });
    const surface = glslFunction(GLSL_PX_SURFACE_LIGHT, { fns: { pxSun: (n, d) => sun(n, d), pxAmbient: (n, s) => amb(n, s), pxClampLight: (s, m) => glslFunction(GLSL_PX_CLAMP)(s, m), pxShadowed: (...a) => { calls.push(a); return a[0]; } } });
    surface([0, 1, 0], [0, 0.6, 0.8], 1, 1, 1, [3, 4, 5]);
    expect(calls).toHaveLength(1);
    const [light, share, rel, gn] = calls[0];
    close(light as number[], [0.1 + 0.5 * 0.6, 0.1 + 0.5 * 0.6, 0.1 + 0.5 * 0.6]); // lit with the SHADING normal (0, 0.6, 0.8): N.L = 0.6
    close(share as number[], [0.3, 0.3, 0.3]);
    expect(rel).toEqual([3, 4, 5]);
    expect(gn).toEqual([0, 1, 0]); // the offset uses the geometric normal, the shading normal is for F1b
  });
});

// ---- 4. the cell -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe('the cell program\'s per-fragment sum', () => {
  const loopOf = (s: string): string => { const n = norm(s.replace(/\/\/[^\n]*/g, '')); const at = n.indexOf('if (set >= 0 && set < u_lightCount.y) {'); return n.slice(at, n.indexOf('return', at)); };
  it('the dynamic light loop is the per-vertex loop, character for character (retail\'s col * N.L / d inside the range, the hard cutoff, static lights skipped for geometry)', () => {
    const v = loopOf(GLSL_CELL_LIGHT), p = loopOf(GLSL_CELL_LIGHT_PIXEL);
    expect(v.length).toBeGreaterThan(300);
    expect(p).toBe(v);
  });
  it('the sum has no clamp inside it; the clamp is the one pxClampLight call, with the cell\'s ceiling 1.0, taken after choosing the delayed or the full sum', () => {
    const p = norm(GLSL_CELL_LIGHT_PIXEL);
    const sum = p.slice(p.indexOf('vec3 cellLightSumPx'), p.indexOf('vec3 cellDelayedSumPx'));
    const delayed = p.slice(p.indexOf('vec3 cellDelayedSumPx'), p.indexOf('vec3 cellLightPx'));
    expect(sum).not.toContain('clamp(sum');
    expect(delayed).not.toMatch(/clamp\(cellAmbient/);
    expect(p.match(/pxClampLight\(/g)).toHaveLength(2); // its definition and its one call
    expect(p).toContain('return pxClampLight(delayed ? cellDelayedSumPx(n, dif) : cellLightSumPx(pos, n, baked, lset, dif), 1.0);');
  });
  it('the mirror evaluated at a vertex is the per-vertex light: position-agnostic, so it is also the per-fragment mirror (one dynamic light, baked colour, ambient)', () => {
    const light = { pos: [0.4, 0.1, 1.5], col: [0.5, 0.4, 0.3], range: 3, isStatic: false };
    const v = cellVertexLight([-0.2, -0.2, 0.5], [0, 0, 1], [0.1, 0, 0], [0.1, 0.1, 0.1], [light], [0], undefined, 1, 1);
    const d = Math.hypot(0.6, 0.3, 1);
    const t = (1 / d) / d;
    close(v, [0.1 + 0.1 + 0.5 * t, 0.1 + 0.4 * t, 0.1 + 0.3 * t]);
    // between two vertices the per-fragment value is evaluated, not interpolated: a point nearer the light is brighter than the vertex blend (positive control)
    const a = cellVertexLight([-0.2, -0.2, 0.5], [0, 0, 1], [0, 0, 0], [0, 0, 0], [light], [0], undefined, 1, 1);
    const b = cellVertexLight([0.2, -0.2, 0.5], [0, 0, 1], [0, 0, 0], [0, 0, 0], [light], [0], undefined, 1, 1);
    const mid = cellVertexLight([0, -0.2, 0.5], [0, 0, 1], [0, 0, 0], [0, 0, 0], [light], [0], undefined, 1, 1);
    expect(Math.abs(mid[0] - (a[0] + b[0]) / 2)).toBeGreaterThan(1e-4);
  });
});

// ---- 5. the programs ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe('the pixel variants of land, mesh and cell', () => {
  const on = (extra: Partial<ShaderParams> = {}): ProgramSource[] => [
    ...programSources({ partsPerRow: 256, surfacesPerRow: 512, pixelLight: true, multiDraw: true, ...extra }),
    ...fadeProgramSources({ partsPerRow: 256, surfacesPerRow: 512, pixelLight: true, ...extra }, true, true),
    ...swayProgramSources({ partsPerRow: 256, surfacesPerRow: 512, pixelLight: true, ...extra }, { single: true, multi: true, fadeSingle: true, fadeMulti: true }),
    ...waterProgramSources({ partsPerRow: 256, surfacesPerRow: 512, pixelLight: true, ...extra }),
    ...waterLevel2ProgramSources({ partsPerRow: 256, surfacesPerRow: 512, pixelLight: true, ...extra }),
  ].filter((p) => /^(land|mesh|cell)/.test(p.name));
  const all = on();
  it('covers the whole family: land, landWater(2), mesh and cell with their multi, fade and sway forms', () => {
    expect(all.map((p) => p.name).sort()).toEqual(['cell', 'cellFade', 'cellMulti', 'cellMultiFade', 'land', 'landWater', 'landWater2', 'mesh', 'meshFade', 'meshFadeSway', 'meshMulti', 'meshMultiFade', 'meshMultiFadeSway', 'meshMultiSway', 'meshSway'].sort());
  });
  it('no per-vertex light varying and no per-vertex shadow varying in either stage; the normal travels', () => {
    for (const p of all) {
      for (const stage of [p.vertex, p.fragment]) {
        expect(stage, p.name).not.toMatch(/\bv_light\b|\bv_sh\b|\bv_sunShare\b/);
      }
      expect(p.vertex, p.name).toMatch(/out vec3 v_nrm;/);
      expect(p.fragment, p.name).toMatch(/in vec3 v_nrm;/);
    }
  });
  it('exactly one `main` per stage, so the inline grade can wrap the fragment shader (every pixel variant)', () => {
    for (const p of all) {
      expect(p.fragment.split('void main()').length - 1, p.name).toBe(1);
      expect(() => gradeTwinFragment(p.fragment), p.name).not.toThrow();
    }
  });
  it('land and mesh light with pxSurfaceLight (shadow per fragment), the cell with cellLightPx; the glow term reads the same normalised normal', () => {
    for (const p of all) {
      const f = norm(p.fragment);
      if (p.name.startsWith('cell')) { expect(f, p.name).toContain('cellLightPx(v_rel, pxShadingNormal(gn), v_baked, v_lset, v_dif)'); continue; }
      if (p.name.startsWith('mesh')) expect(f, p.name).toContain('pxSurfaceLight(gn, pxShadingNormal(gn), u_ambient.w, v_dif, u_look.y, v_rel)');
      else expect(f, p.name).toContain('pxSurfaceLight(gn, pxShadingNormal(gn), 1.0, 1.0, u_look.y, v_rel)');
      expect(f, p.name).toMatch(/glowLight\(v_rel, gn\)/);
      expect(f, p.name).not.toContain('normalize(v_nrm))'); // no second normalise: one unit normal feeds the sum, the shadow and the glow
    }
  });
  it('the per-vertex programs keep the old forms (control): the glow call normalises its own copy and v_light is declared', () => {
    const off = programSources({ partsPerRow: 256, surfacesPerRow: 512 });
    for (const n of ['land', 'mesh']) { const p = off.find((q) => q.name === n)!; expect(norm(p.fragment), n).toContain('glowLight(v_rel, normalize(v_nrm))'); expect(p.vertex, n).toContain('out vec3 v_light;'); }
  });
  it('the cell vertex stage still passes the baked colour, the light set and the part diffuse (what the fragment sum needs)', () => {
    const cell = all.find((p) => p.name === 'cell')!;
    for (const decl of ['out vec3 v_baked;', 'flat out int v_lset;', 'flat out float v_dif;']) expect(cell.vertex).toContain(decl);
    expect(cell.vertex).toContain('v_baked = a_color.rgb;');
    expect(cell.fragment).toContain('uniform int u_pass;'); // the delayed object light reads the pass in the fragment stage now
  });
});

// ---- 6. the runtime ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe('Acgl2 follows FrameInput.pixelLight', () => {
  const lastSources = (r: ReturnType<typeof rig>, from: number): string[] => r.fake.shaderSources().slice(from);
  it('a frame that never asks compiles nothing and keeps its programs (Classic..High pay nothing)', () => {
    const r = rig();
    const n = r.fake.shaderSources().length;
    for (let i = 0; i < 3; i++) { r.a.beginFrame(frame([0, 0, 0])); r.a.beginFrame({ ...frame([0, 0, 0]), pixelLight: false }); }
    expect(r.fake.shaderSources().length).toBe(n);
    expect(r.a.pixelLightActive).toBe(false);
  });
  it('asking builds the pixel set in the background, keeps drawing with the old set until it has linked, then swaps once and frees the old programs', () => {
    let done = false;
    const r = rig({}, { extensions: ['KHR_parallel_shader_compile'], completion: () => done });
    const n = r.fake.shaderSources().length;
    const pipelinesBefore = r.a.standardPipelines();
    r.a.beginFrame({ ...frame([0, 0, 0]), pixelLight: true });
    expect(r.fake.shaderSources().length, 'the first asking frame compiles the new set').toBeGreaterThan(n);
    expect(lastSources(r, n).some((s) => s.includes('pxSurfaceLight'))).toBe(true);
    expect(r.a.pixelLightActive, 'still compiling: the old programs draw').toBe(false);
    expect(r.a.standardPipelines()).toBe(pipelinesBefore);
    const compiled = r.fake.shaderSources().length;
    r.a.beginFrame({ ...frame([0, 0, 0]), pixelLight: true });
    expect(r.a.pixelLightActive, 'a link that is not done yet changes nothing').toBe(false);
    expect(r.fake.shaderSources().length, 'and compiles nothing more').toBe(compiled);
    done = true;
    const deletedBefore = r.fake.deleted('program').length;
    r.a.beginFrame({ ...frame([0, 0, 0]), pixelLight: true });
    expect(r.a.pixelLightActive).toBe(true);
    expect(r.a.standardPipelines()).not.toBe(pipelinesBefore);
    expect(r.fake.deleted('program').length, 'the old set was freed').toBeGreaterThan(deletedBefore);
    expect(r.a.health.ok).toBe(true);
    const settled = r.fake.shaderSources().length;
    for (let i = 0; i < 3; i++) r.a.beginFrame({ ...frame([0, 0, 0]), pixelLight: true });
    expect(r.fake.shaderSources().length, 'staying on compiles nothing').toBe(settled);
  });
  it('turning it off again swaps back to the per-vertex programs: the sources compiled are exactly the ones the context started with (less its self-check)', () => {
    const r = rig();
    const original = r.fake.shaderSources().slice();
    expect(r.a.linkPixelLightNow(true)).toBeNull();
    expect(r.a.pixelLightActive).toBe(true);
    const n = r.fake.shaderSources().length;
    expect(r.a.linkPixelLightNow(false)).toBeNull();
    expect(r.a.pixelLightActive).toBe(false);
    const fresh = r.fake.shaderSources().slice(n);
    expect(fresh.some((s) => s.includes('pxSurfaceLight'))).toBe(false);
    const known = new Set(original.map(sha)); // the context's start also compiled the self-check's own program, which a swap does not
    for (const f of fresh) expect(known.has(sha(f)), f.slice(0, 80)).toBe(true);
    expect(fresh.length).toBe(original.length - 2);
  });
  it('a linearLight flip while the per-pixel set is on drops it; the per-pixel set of the NEW family (both keys) is built on the next ask, and a flip back is per-vertex gamma again', () => {
    const r = rig();
    expect(r.a.linkPixelLightNow(true)).toBeNull();
    r.a.setLinearLight(true);
    expect(r.a.pixelLightActive, 'the family changed: the per-pixel set of the old family is gone').toBe(false);
    expect(r.a.finishPrograms()).toBeNull();
    const n = r.fake.shaderSources().length;
    expect(r.a.linkPixelLightNow(true)).toBeNull();
    expect(r.a.pixelLightActive).toBe(true);
    expect(r.a.linearLight).toBe(true);
    const fresh = r.fake.shaderSources().slice(n);
    expect(fresh.some((x) => x.includes(PX_LINEAR_MARK)), 'the new per-pixel set is the one with the linear colour path').toBe(true);
    expect(fresh.some((x) => x.includes('pxSurfaceLight') && !x.includes(PX_LINEAR_MARK) && /^#version/.test(x) && x.includes('retailColorCeil')), 'and none of its lit programs is the display-domain per-pixel text').toBe(false);
    r.a.setLinearLight(false);
    expect(r.a.pixelLightActive).toBe(false);
    expect(r.a.finishPrograms()).toBeNull();
    expect(r.a.health.ok).toBe(true);
  });
  it('a per-pixel set still building when linearLight flips is discarded, never swapped in over the new family', () => {
    let done = false;
    const r = rig({}, { extensions: ['KHR_parallel_shader_compile'], completion: () => done });
    r.a.beginFrame({ ...frame([0, 0, 0]), pixelLight: true }); // building, not linked
    const deletedBefore = r.fake.deleted('program').length;
    r.a.setLinearLight(true);
    expect(r.fake.deleted('program').length, 'the in-flight set of the old family was freed').toBeGreaterThan(deletedBefore);
    done = true;
    expect(r.a.finishPrograms()).toBeNull();
    const n = r.fake.shaderSources().length;
    for (let i = 0; i < 4 && !r.a.pixelLightActive; i++) r.a.beginFrame({ ...frame([0, 0, 0]), pixelLight: true, linearLight: true });
    expect(r.a.pixelLightActive).toBe(true);
    expect(r.fake.shaderSources().slice(n).some((x) => x.includes(PX_LINEAR_MARK))).toBe(true);
  });
  it('a link failure of the pixel set keeps the per-vertex programs for good, logs once, and leaves the renderer healthy', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const r = rig({}, { failLinkContaining: 'pxSurfaceLight' });
      const before = r.a.standardPipelines();
      const fail = r.a.linkPixelLightNow(true);
      expect(fail).not.toBeNull();
      expect(r.a.pixelLightActive).toBe(false);
      expect(r.a.health.ok).toBe(true);
      expect(r.a.standardPipelines()).toBe(before);
      const n = r.fake.shaderSources().length;
      for (let i = 0; i < 3; i++) r.a.beginFrame({ ...frame([0, 0, 0]), pixelLight: true });
      expect(r.fake.shaderSources().length, 'a failure is not retried every frame').toBe(n);
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('per-pixel lighting')).length).toBe(1);
    } finally { warn.mockRestore(); }
  });
  it('the lazily built feature sets are rebuilt from the new parameters: the fade variants after a swap are the pixel ones', () => {
    const r = rig({ dynamicParts: 16 });
    expect(r.a.linkFadeProgramsNow(false)).toBeNull();
    const n = r.fake.shaderSources().length;
    expect(r.a.linkPixelLightNow(true)).toBeNull();
    const afterSwap = r.fake.shaderSources().length;
    expect(r.a.linkFadeProgramsNow(false)).toBeNull();
    const fade = r.fake.shaderSources().slice(afterSwap);
    expect(fade.length).toBeGreaterThan(0);
    expect(fade.some((s) => s.includes('detailFadeDiscard') && s.includes('pxSurfaceLight') || s.includes('detailFadeDiscard') && s.includes('cellLightPx'))).toBe(true);
    expect(fade.some((s) => s.includes('detailFadeDiscard') && s.includes('v_light'))).toBe(false);
    expect(afterSwap).toBeGreaterThan(n);
  });
});

// ---- 8. both keys: pixelLight + linearLight -----------------------------------------------------------------------------------------------------------------------------------------------------------------

/** `GLSL_COLOR_FUNCS`' `acSRGBToLinear` as a stub for the evaluator (it has no `pow`): the same function, per channel. */
const decodeV = (c: ArrayLike<number>): number[] => Array.from(c, srgbToLinear);

describe('both keys: the per-fragment terms are decoded one by one and added in linear light', () => {
  const surfaceLinear = (c: typeof FRAMES[number], vis: number) => {
    const nm = { u_sunColor: [...Array.from(c.f.sunColor), 0], u_sunDir: [...Array.from(c.f.sunDir), 0], u_ambient: [...Array.from(c.f.ambient), c.scale], u_look: [c.f.hemi ? 1 : 0, c.ceil, 0, 0] };
    const hemi = glslFunction(hemiSrc, { names: nm });
    const sun = glslFunction(GLSL_PX_SUN, { names: nm });
    const amb = glslFunction(GLSL_PX_AMBIENT, { names: nm, fns: { hemiTint: (n) => hemi(n) } });
    const clampLight = glslFunction(GLSL_PX_CLAMP);
    return glslFunction(GLSL_PX_SURFACE_LIGHT_LINEAR, { fns: {
      pxSun: (n, d) => sun(n, d), pxAmbient: (n, k) => amb(n, k), pxClampLight: (v, m) => clampLight(v, m), pxShadowVisibility: () => vis,
      acSRGBToLinear: (v) => decodeV(v as number[]),
    } });
  };
  it('the shipped GLSL equals the mirror: decode(ambient) + decode(sun) * visibility, clamped to the decoded ceiling, on every frame, normal and visibility', () => {
    for (const c of FRAMES) for (const n of NORMALS) for (const vis of [1, 0.4, 0]) {
      const got = surfaceLinear(c, vis)(n, n, c.scale, c.dif, c.ceil, [0, 0, 0]) as number[];
      const want = fragmentLightLinearMirror(c.f, n, c.scale, c.dif, c.ceil, vis);
      close(got, want, 6);
    }
  });
  it('one term decodes to exactly what decoding the finished sum gives (the U1 path), two terms add as light does and so sum to LESS than the decoded display sum', () => {
    const f: LightFrame = { ambient: [0.3, 0.3, 0.3], sunColor: [0, 0, 0], sunDir: [0, 1, 0], hemi: false };
    const n: Vec3 = [0, 1, 0];
    close(fragmentLightLinearMirror(f, n, 1, 1, 8), decodeV([0.3, 0.3, 0.3]), 9); // ambient alone: the finished display sum is the one term
    const both: LightFrame = { ...f, sunColor: [0.5, 0.5, 0.5] };
    const got = fragmentLightLinearMirror(both, n, 1, 1, 8), displaySum = decodeV([0.8, 0.8, 0.8]);
    for (let k = 0; k < 3; k++) { expect(got[k]).toBeLessThan(displaySum[k] - 0.05); expect(got[k]).toBeCloseTo(srgbToLinear(0.3) + srgbToLinear(0.5), 9); }
  });
  it('the shadow scales only the sun term: fully shadowed is the ambient alone, and it is the one clamp step that caps the sum', () => {
    const c = FRAMES[1];
    const n = normalize([0.1, 0.9, 0.3]);
    close(fragmentLightLinearMirror(c.f, n, c.scale, c.dif, 8, 0), decodeV(lightTerms(c.f, n, c.scale, c.dif).ambient), 9);
    const bright = FRAMES[2];
    const capped = fragmentLightLinearMirror(bright.f, [0, 1, 0.1], bright.scale, bright.dif, 0.6);
    for (const v of capped) expect(v).toBeCloseTo(srgbToLinear(0.6), 9); // the ceiling is the decoded display ceiling
  });
  it('the colour path: with the light already linear it is the U1 path with the one decode of the sum removed (one-term light, emissive, fog, a bright light, an emissive cap)', () => {
    const texel = [0.2, 0.5, 0.8].map(srgbToLinear) as [number, number, number];
    for (const [light, em, fog, max] of [[0.5, 0, 0, 8], [0.9, 0, 0.3, 8], [1.2, 0, 0, 1.3], [3, 0, 0, 8]] as const) {
      const display: [number, number, number] = [light, light, light], lin: [number, number, number] = [srgbToLinear(light), srgbToLinear(light), srgbToLinear(light)];
      const u1 = linearLitColor(texel, display, em, fog, [0.4, 0.4, 0.5], false, max, true);
      const px = pixelLinearLitColor(texel, lin, em, fog, [0.4, 0.4, 0.5], false, max, true);
      close(px, u1, 9);
    }
  });
  it('the emissive term is added in linear light and caps the sum at 1.0 display, like the display-domain path caps its sum', () => {
    const texel: [number, number, number] = [0.5, 0.5, 0.5];
    const got = pixelLinearLitColor(texel, [srgbToLinear(0.4), srgbToLinear(0.4), srgbToLinear(0.4)], 0.3, 0, [0, 0, 0], false, 8, false);
    for (const v of got) expect(v).toBeCloseTo(0.5 * (srgbToLinear(0.4) + srgbToLinear(0.3)), 9);
    const capped = pixelLinearLitColor(texel, [5, 5, 5], 0.3, 0, [0, 0, 0], false, 8, false);
    for (const v of capped) expect(v).toBeCloseTo(0.5 * 1, 9); // an emissive surface is held to display 1.0, decoded 1.0
  });
  it('the shipped colour-path chunk is U1\'s without the light decode: it names no decode of `light`, U1\'s does; the detail chunk forms its factor from encode(light)', () => {
    expect(GLSL_COLOR_PATH_LINEAR).toContain('acSRGBToLinear( clamp( light');
    expect(GLSL_COLOR_PATH_PX_LINEAR).not.toContain('acSRGBToLinear( clamp( light');
    expect(GLSL_COLOR_PATH_PX_LINEAR.startsWith(PX_LINEAR_MARK)).toBe(true);
    expect(GLSL_DETAIL_FRAGMENT_LINEAR).toContain('acSRGBToLinear( l )');
    expect(GLSL_DETAIL_FRAGMENT_PX_LINEAR).not.toContain('acSRGBToLinear( l )');
    expect(GLSL_DETAIL_FRAGMENT_PX_LINEAR).toContain('acLinearToSRGB( lL )');
  });
  it('the cell: the same loop as the display-domain variant, each term decoded, one clamp; the mirror adds decoded terms', () => {
    const stripDecode = (src: string): string => { // remove every `acSRGBToLinear(` call, keeping its argument: the display-domain variant is what is left
      let out = src;
      for (;;) {
        const at = out.indexOf('acSRGBToLinear(');
        if (at < 0) return out;
        let depth = 0, i = at + 'acSRGBToLinear'.length;
        for (; i < out.length; i++) { if (out[i] === '(') depth++; else if (out[i] === ')' && --depth === 0) break; }
        out = out.slice(0, at) + out.slice(at + 'acSRGBToLinear('.length, i) + out.slice(i + 1);
      }
    };
    expect(norm(stripDecode(GLSL_CELL_LIGHT_PIXEL_LINEAR))).toBe(norm(GLSL_CELL_LIGHT_PIXEL));
    expect((GLSL_CELL_LIGHT_PIXEL_LINEAR.match(/pxClampLight\(/g) ?? []).length).toBe(2); // the definition and the one call
    expect(GLSL_CELL_LIGHT_PIXEL_LINEAR).toContain('sum += acSRGBToLinear(l.col.rgb');
    close(cellLightLinearMirror([[0.2, 0.2, 0.2], [0.3, 0.3, 0.3]]), [srgbToLinear(0.2) + srgbToLinear(0.3), srgbToLinear(0.2) + srgbToLinear(0.3), srgbToLinear(0.2) + srgbToLinear(0.3)], 9);
    for (const v of cellLightLinearMirror([[1, 1, 1], [1, 1, 1]])) expect(v).toBe(1); // clamped at the cell's ceiling
  });
  const P2: ShaderParams = { partsPerRow: 256, surfacesPerRow: 512, pixelLight: true, linearLight: true };
  const fragOf = (list: ProgramSource[], name: string): string => list.find((x) => x.name === name)!.fragment;
  it('the land, mesh and cell programs of every variant take the per-pixel linear path: the marker, no gamma path, no U1 path, one main, no vertex light', () => {
    const lists = [programSources({ ...P2, multiDraw: true }), fadeProgramSources(P2, true, true), swayProgramSources(P2, { single: true, multi: true, fadeSingle: true, fadeMulti: true })];
    let seen = 0;
    for (const list of lists) for (const src of list) {
      if (!/^(mesh|cell|land)/.test(src.name) || src.name.startsWith('meshSh')) continue;
      seen++;
      expect(src.fragment, src.name).toContain(PX_LINEAR_MARK);
      expect(src.fragment, src.name).toContain(GLSL_COLOR_PATH_PX_LINEAR);
      expect(src.fragment, src.name).not.toContain(GLSL_COLOR_PATH);
      expect(src.fragment, src.name).not.toContain(GLSL_COLOR_PATH_LINEAR);
      expect(src.fragment, src.name).not.toContain('v_light');
      expect(src.fragment.split('void main()').length - 1, src.name).toBe(1);
      expect(linearizeProgram(src).fragment, `${src.name}: the U1 rewrite leaves it alone`).toBe(src.fragment);
    }
    expect(seen).toBeGreaterThan(12);
    expect(fragOf(lists[0], 'land')).toContain(GLSL_PX_SURFACE_LIGHT_LINEAR);
    expect(fragOf(lists[0], 'land')).toContain('glow = glowLightLinear(v_rel, gn);'); // review F-2: each light is decoded inside the loop
    expect(fragOf(lists[0], 'mesh')).toContain('lit += glowLightLinear(v_rel, gn);');
    expect(fragOf(lists[0], 'cell')).toContain('sum += acSRGBToLinear(l.col.rgb');
    expect(fragOf(lists[0], 'mesh')).toContain(GLSL_DETAIL_FRAGMENT_PX_LINEAR);
    expect(fragOf(lists[0], 'mesh')).not.toContain(GLSL_DETAIL_FRAGMENT);
  });
  it('programs the per-pixel family does not touch keep U1\'s path (the particle), and the water programs, which run in display space, keep the display-domain per-pixel light', () => {
    const list = programSources({ ...P2, multiDraw: true });
    expect(fragOf(list, 'particle')).toContain(GLSL_COLOR_PATH_LINEAR);
    for (const [w, name] of [[waterProgramSources(P2), 'landWater'], [waterLevel2ProgramSources(P2), 'landWater2']] as const) {
      const land = fragOf(w, name);
      expect(land).toContain(GLSL_PX_SURFACE_LIGHT);
      expect(land).not.toContain(GLSL_PX_SURFACE_LIGHT_LINEAR);
      expect(land).not.toContain(PX_LINEAR_MARK);
    }
  });
  it('linearLight alone (no pixelLight) is exactly U1\'s text: the golden above pins every program of that family', () => {
    for (const src of programSources({ partsPerRow: 256, surfacesPerRow: 512, linearLight: true, multiDraw: true })) expect(src.fragment, src.name).not.toContain(PX_LINEAR_MARK);
  });
});

describe('the host: the effect reaches FrameInput.pixelLight', () => {
  const ctx = (effects: Record<string, boolean>) => ({ effects }) as never;
  it('PixelLightHost is on while the pixelLight effect is in force, off when it is off or the key is absent, and clears after the frame', () => {
    const record = createPixelLightRecord();
    const h = new PixelLightHost({ record });
    h.frame(ctx({ pixelLight: true })); expect(record.on).toBe(true);
    h.frame(ctx({ pixelLight: false })); expect(record.on).toBe(false);
    h.frame(ctx({})); expect(record.on).toBe(false); // a partial effects table (a test double): the key is absent
    h.frame(ctx({ pixelLight: true })); h.endFrame(); expect(record.on).toBe(false);
  });
  it('a dungeon does not switch it off (the cell lights per fragment under it), unlike the hemisphere tint', () => {
    const record = createPixelLightRecord();
    const h = new PixelLightHost({ record });
    h.frame({ effects: { pixelLight: true }, env: { sealedInterior: () => true } } as never);
    expect(record.on).toBe(true);
  });
  it('the frame input carries the record as FrameInput.pixelLight', () => {
    const record = createPixelLightRecord();
    const b = new FrameInputBuilder({ camera: cameraRecordOf(), pixelLight: record, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 });
    record.on = true; expect(b.build(true).pixelLight).toBe(true);
    record.on = false; expect(b.build(true).pixelLight).toBe(false);
  });
  it('the real install: GFX_FEATURES carries the installer, and a frame with effects.pixelLight on writes the record during the draw and clears it after', () => {
    expect(GFX_FEATURES).toContain(installPixelLight);
    const host = { frameHook: null, frameShed: null } as GfxSceneHost;
    const effects = { ...NO_EFFECTS, pixelLight: true };
    const state: GfxState = { chosen: 'low', active: 'low', effects, chosenEffects: effects };
    const controller: GfxController = { get: () => state, subscribe: () => () => {}, setPreset: () => {}, setEffects: () => {}, shed: () => false, restore: () => false };
    const bag: Record<string, unknown> = {};
    const inst = installEnhancedGraphics({ sceneManager: host, controller, env: NULL_ENV, features: [installPixelLight], debugBag: bag });
    try {
      const builder = new FrameInputBuilder({ camera: cameraRecordOf(), degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 }); // the SHARED records
      let during = false, input: boolean | undefined;
      host.frameHook!({} as WorldCanvas, () => { during = pixelLightRecord.on; input = builder.build(true).pixelLight; });
      expect({ during, input, after: pixelLightRecord.on }).toEqual({ during: true, input: true, after: false });
      expect((bag[GFX_DEBUG_TOOLS] as GfxDebugTools).info().pixelLight).toEqual({ on: false, active: false });
    } finally { inst.uninstall(); pixelLightRecord.on = false; }
  });
});

// ---- 9. review round (F1a #798): shed, glow, grass and horizon, multidraw race, failures --------------------------------------------------------------------------------------------------------------

/** The sRGB encode, written independently of the shipped GLSL (a stub for the evaluator, which has no `pow`). */
const encodeV = (c: ArrayLike<number>): number[] => Array.from(c, (x) => (x <= 0.0031308 ? x * 12.92 : 1.055 * Math.pow(x, 1 / 2.4) - 0.055));

describe('review F-1: the per-pixel switch follows the CHOSEN preset, so a shed never recompiles the world', () => {
  const ctxOf = (effects: Record<string, boolean>) => ({ effects }) as never;
  it('PixelLightHost: chosen has it, in force does not (a shed Ultra -> High) = still on; chosen does not, in force does = off', () => {
    const record = createPixelLightRecord();
    const h = new PixelLightHost({ record });
    h.frame(ctxOf({ pixelLight: false }), { pixelLight: true } as never); expect(record.on).toBe(true);
    h.frame(ctxOf({ pixelLight: true }), { pixelLight: false } as never); expect(record.on).toBe(false);
    h.frame(ctxOf({ pixelLight: true })); expect(record.on).toBe(true); // no chosen table given: the in-force one (a test double)
  });
  const through = (chosenName: 'ultra' | 'high', chosenEffects: Record<string, boolean>, inForce: Record<string, boolean>): { during: boolean; input: boolean | undefined; after: boolean } => {
    const host = { frameHook: null, frameShed: null } as GfxSceneHost;
    const state = { chosen: chosenName, active: 'high', effects: { ...NO_EFFECTS, ...inForce }, chosenEffects: { ...NO_EFFECTS, ...chosenEffects } } as unknown as GfxState;
    const controller: GfxController = { get: () => state, subscribe: () => () => {}, setPreset: () => {}, setEffects: () => {}, shed: () => false, restore: () => false };
    const inst = installEnhancedGraphics({ sceneManager: host, controller, env: NULL_ENV, features: [installPixelLight], debugBag: {} });
    try {
      const builder = new FrameInputBuilder({ camera: cameraRecordOf(), degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 });
      let during = false, input: boolean | undefined;
      host.frameHook!({} as WorldCanvas, () => { during = pixelLightRecord.on; input = builder.build(true).pixelLight; });
      return { during, input, after: pixelLightRecord.on };
    } finally { inst.uninstall(); pixelLightRecord.on = false; pixelLightChosen.on = false; }
  };
  it('the real install: chosen Ultra, active High (shed): the record and FrameInput.pixelLight are TRUE during the draw, false after', () => {
    expect(through('ultra', { pixelLight: true }, { pixelLight: false })).toEqual({ during: true, input: true, after: false });
  });
  it('the real install: chosen High (no per-pixel light) stays off whatever is in force', () => {
    expect(through('high', { pixelLight: false }, { pixelLight: false })).toEqual({ during: false, input: false, after: false });
    expect(through('high', { pixelLight: false }, { pixelLight: true })).toEqual({ during: false, input: false, after: false });
  });
  it('the installer keeps the CHOSEN preset\'s answer between frames, for the acgl2 install to read when it builds the instance', () => {
    let listener: ((e: never, env: never, chosen: { pixelLight?: boolean }) => void) | null = null;
    installPixelLight({ pipeline: { addFrameHook: () => {} }, state: () => ({ chosenEffects: {} }), onEffects: (fn: never) => { listener = fn; return () => {}; }, debugInfo: () => () => {} } as never);
    try {
      expect(pixelLightChosen.on).toBe(false);
      listener!({} as never, {} as never, { pixelLight: true });
      expect(pixelLightChosen.on).toBe(true);
      listener!({} as never, {} as never, {});
      expect(pixelLightChosen.on).toBe(false);
    } finally { pixelLightChosen.on = false; }
  });
});

describe('review F-2: under both keys each glow light is decoded, then the lights are summed in linear light', () => {
  const glowTermFn = glslFunction(GLSL_GLOW_TERM, { names: {} });
  /** One loop iteration of the shipped `glowLightLinear`, evaluated: the text of its `sum += ...;` statement, with `u_glow[i]` read from a light record. */
  const iteration = (): ((sum: number[], light: { pos: number[]; col: { rgb: number[] } }, rel: number[], n: number[]) => number[]) => {
    const m = /sum \+= ([^;]+);/.exec(GLSL_GLOW_LINEAR);
    expect(m, 'the loop body adds one decoded glow term').not.toBeNull();
    const expr = m![1].replace(/u_glow\[i\]/g, 'g');
    const fn = glslFunction(`vec3 one(vec3 sum, vec3 g, vec3 rel, vec3 n) { return sum + ${expr}; }`, {
      fns: { glowTerm: (lp, lc, rel, n) => glowTermFn(lp, lc, rel, n), acSRGBToLinear: (v) => decodeV(v as number[]) },
    });
    return (sum, light, rel, n) => fn(sum, light as never, rel, n) as number[];
  };
  const L1 = { pos: [0, 2, 0, 12], col: { rgb: [0.9, 0.5, 0.2] } };
  const L2 = { pos: [1, 2, 0, 12], col: { rgb: [0.8, 0.8, 0.1] } };
  it('two lights: the sum is decode(l1) + decode(l2), and NOT decode(l1 + l2) (positive control: the two differ)', () => {
    const add = iteration();
    const rel = [0, 0, 0], n = [0, 1, 0];
    const t1 = glowTermFn(L1.pos, L1.col.rgb, rel, n) as number[], t2 = glowTermFn(L2.pos, L2.col.rgb, rel, n) as number[];
    const got = add(add([0, 0, 0], L1, rel, n), L2, rel, n);
    close(got, decodeV(t1).map((x, i) => x + decodeV(t2)[i]), 9);
    const wrong = decodeV(t1.map((x, i) => x + t2[i]));
    expect(Math.abs(got[0] - wrong[0]), 'the decode of the sum is a different number: the test can fail').toBeGreaterThan(0.01);
  });
  it('the loop is the display-domain one (same range, same early break on the live light count) and returns the sum', () => {
    expect(norm(GLSL_GLOW_LINEAR)).toContain(`for (int i = 0; i < ${GLOW_MAX}; i++) { if (i >= cnt) break;`);
    expect(norm(GLSL_GLOW_LINEAR)).toMatch(/int cnt = u_lightCount\.z;/);
    expect(norm(GLSL_GLOW_LINEAR).trim()).toMatch(/return sum; }$/);
    expect(norm(GLSL_GLOW)).toContain(`for (int i = 0; i < ${GLOW_MAX}; i++) { if (i >= cnt) break;`);
  });
  it('land and mesh call glowLightLinear under both keys (no decode wrapped around the display-domain sum), and glowLight otherwise', () => {
    const both: ShaderParams = { partsPerRow: 256, surfacesPerRow: 512, pixelLight: true, linearLight: true };
    for (const p of programSources({ ...both, multiDraw: true }).filter((x) => x.name === 'land' || x.name === 'mesh' || x.name === 'meshMulti')) {
      expect(p.fragment, p.name).toContain('glowLightLinear(v_rel,');
      expect(p.fragment, p.name).not.toMatch(/acSRGBToLinear\(\s*glowLight\(/);
      expect(p.fragment, p.name).toContain('vec3 glowLightLinear(');
    }
    for (const extra of [{}, { pixelLight: true }, { linearLight: true }] as Array<Partial<ShaderParams>>) {
      for (const p of programSources({ partsPerRow: 256, surfacesPerRow: 512, ...extra, multiDraw: true }).filter((x) => x.name === 'land' || x.name === 'mesh')) expect(p.fragment, `${p.name} ${JSON.stringify(extra)}`).not.toContain('glowLightLinear');
    }
  });
});

describe('review F-3: grass and the horizon ring add the same decoded terms as the ground, per vertex', () => {
  const FRAME = { u_sunColor: [0.9, 0.8, 0.6, 0], u_sunDir: [0, 1, 0, 0], u_ambient: [0.3, 0.35, 0.45, 1], u_look: [1, 8, 0, 0] };
  const evalLight = (ambientScale: string, hemi: boolean, hdr: boolean, n: number[], frameOverride: Partial<typeof FRAME> = {}): number[] => {
    const text = vertexLightPerTerm(ambientScale, hemi, hdr);
    const d = /vec3 vertexLightD\(vec3 n, float diffuse\) \{[\s\S]*?\n\}\n/.exec(text);
    expect(d).not.toBeNull();
    const fn = glslFunction(d![0], { names: { ...FRAME, ...frameOverride }, fns: { acSRGBToLinear: (v) => decodeV(v as number[]), acLinearToSRGB: (v) => encodeV(v as number[]), hemiTint: () => [1, 1, 1] } });
    return fn(n, 1) as number[];
  };
  it('the shipped GLSL: decode(ambient) + decode(sun), encoded back to display (so the fragment\'s one decode gives the linear sum); the per-vertex display sum differs (positive control)', () => {
    const n = [0, 1, 0];
    const got = evalLight('1.0', true, true, n);
    const want = decodeV([0.3, 0.35, 0.45]).map((a, i) => a + decodeV([0.9, 0.8, 0.6])[i]);
    close(decodeV(got), want, 6);
    const old = [0.3 + 0.9, 0.35 + 0.8, 0.45 + 0.6];
    expect(Math.abs(decodeV(got)[0] - decodeV(old)[0]), 'U1 decodes the display sum: a different number').toBeGreaterThan(0.01);
  });
  it('the ceiling is the decoded one: a bright sum is capped at decode(u_look.y) for grass and at 1 for the horizon', () => {
    const bright = { u_sunColor: [20, 20, 20, 0], u_ambient: [1, 1, 1, 1] }; // decode(20) alone is above decode(8)
    const cap = decodeV([8])[0]; // look.y = 8: the cap is decode(8) in linear light, the same cap the per-pixel fragment (GLSL_PX_SURFACE_LIGHT_LINEAR) applies
    close(decodeV(evalLight('1.0', true, true, [0, 1, 0], bright)), [cap, cap, cap], 4);
    close(decodeV(evalLight('1.0', false, false, [0, 1, 0], bright)), [1, 1, 1], 5);
  });
  it('the grass programs (all four styles) take the per-term light only through perTermGrassProgram, and the horizon only with both keys', () => {
    const styles = grassProgramSources(['grass', 'grassBlade', 'grassCard', 'grassShell']);
    expect(styles.map((s) => s.name)).toEqual(['grass', 'grassBlade', 'grassCard', 'grassShell']);
    for (const s of styles) {
      const px = perTermGrassProgram(s);
      expect(px.vertex, s.name).toContain('acLinearToSRGB');
      expect(px.vertex, s.name).not.toContain(vertexLight('1.0', true, true));
      expect(px.fragment, s.name).toBe(s.fragment); // the colour path is the one U1 gives it
      expect(s.vertex, `${s.name}: the display-domain program has no encode`).not.toContain('acLinearToSRGB');
    }
    const base: ShaderParams = { partsPerRow: 256, surfacesPerRow: 512 };
    const horizon = (p: Partial<ShaderParams>): string => programSources({ ...base, ...p }).find((x) => x.name === 'horizon')!.vertex;
    expect(horizon({ pixelLight: true, linearLight: true })).toContain('acLinearToSRGB');
    for (const p of [{}, { pixelLight: true }, { linearLight: true }] as Array<Partial<ShaderParams>>) expect(horizon(p), JSON.stringify(p)).not.toContain('acLinearToSRGB');
  });
  it('perTermVertexLight throws on a vertex source without the block it replaces (a changed lighting chunk cannot silently keep the old light)', () => {
    expect(() => perTermVertexLight('void main() {}', '1.0', true, true)).toThrow(/no vertexLight block/);
  });
  it('Acgl2: the grass family under both keys is built from the per-term programs, and Classic..High keep the display ones', () => {
    const grass = (r: ReturnType<typeof rig>): string[] => {
      const n = r.fake.shaderSources().length;
      (r.a as unknown as { grassProgs: unknown }).grassProgs = (r.a as unknown as { newSet(s: ProgramSource[]): unknown }).newSet((r.a as unknown as { grassFamily(s: ProgramSource[]): ProgramSource[] }).grassFamily(grassProgramSources(['grass'])));
      return r.fake.shaderSources().slice(n);
    };
    const both = rig({ linearLight: true, pixelLight: true });
    const u1 = rig({ linearLight: true });
    const vtx = (list: string[]): string => list.find((s) => s.includes('vertexLightD') && s.includes('layout(std140) uniform Grass'))!;
    expect(vtx(grass(u1)), 'U1 alone: the vertex stage keeps the display-domain light (no encode)').not.toContain('acLinearToSRGB');
    expect(vtx(grass(both)), 'both keys: the per-term light').toContain('acLinearToSRGB');
  });
});

describe('review F-4, F-5, F-6, F-7: multidraw while the per-pixel set builds, restore, latched failure, install', () => {
  it('F-4: multidraw switched on while the per-pixel set builds: the swap waits for the multi programs, no throw, meshMulti is bound', () => {
    let done = false;
    const r = rig({}, { extensions: ['KHR_parallel_shader_compile', 'WEBGL_multi_draw'], completion: () => done });
    r.a.beginFrame({ ...frame([0, 0, 0]), pixelLight: true }); // the per-pixel set is building, linked = no
    r.a.setExecutorOptions({ multidraw: true }); // the OLD set gains the gl_DrawID programs; programsDone is false until they are resolved
    done = true;
    expect(r.a.finishPrograms()).toBeNull();
    for (let i = 0; i < 6 && !r.a.pixelLightActive; i++) r.a.beginFrame({ ...frame([0, 0, 0]), pixelLight: true });
    expect(r.a.pixelLightActive).toBe(true);
    expect(r.a.finishPrograms()).toBeNull();
    const set = (r.a as unknown as { programs: { get(n: string): unknown } }).programs;
    expect(() => set.get('meshMulti')).not.toThrow();
    expect(() => set.get('cellMulti')).not.toThrow();
    expect(r.a.health.ok).toBe(true);
    expect(() => r.a.standardPipelines()).not.toThrow();
  });
  it('F-4: multidraw was ON when the per-pixel set started: it is built with the multi programs (no second compile at the swap)', () => {
    const r = rig({ executor: { multidraw: true } }, { extensions: ['WEBGL_multi_draw'] });
    expect(r.a.linkPixelLightNow(true)).toBeNull();
    expect(() => (r.a as unknown as { programs: { get(n: string): unknown } }).programs.get('meshMulti')).not.toThrow();
  });
  it('F-5: a context restore with per-pixel programs whose link fails falls back to per-vertex and the renderer lives; the latch holds', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const r = rig();
      expect(r.a.linkPixelLightNow(true)).toBeNull();
      expect(r.a.pixelLightActive).toBe(true);
      r.fake.setOptions({ failLinkContaining: 'pxSurfaceLight' }); // the restored context cannot link the per-pixel text
      r.a.restoreContext();
      expect(r.a.finishPrograms()).toBeNull();
      expect(r.a.health.ok).toBe(true);
      expect(r.a.pixelLightActive, 'the per-vertex programs are the ones drawing').toBe(false);
      const n = r.fake.shaderSources().length;
      for (let i = 0; i < 3; i++) r.a.beginFrame({ ...frame([0, 0, 0]), pixelLight: true });
      expect(r.fake.shaderSources().length, 'the latched failure is not retried every frame').toBe(n);
      expect(r.a.pixelLightActive).toBe(false);
    } finally { warn.mockRestore(); }
  });
  it('F-5: a restore that CAN link keeps the per-pixel programs', () => {
    const r = rig();
    expect(r.a.linkPixelLightNow(true)).toBeNull();
    r.a.restoreContext();
    expect(r.a.finishPrograms()).toBeNull();
    expect(r.a.pixelLightActive).toBe(true);
  });
  it('F-6: setLinearLight clears the latched failure: the per-pixel set of the NEW family is tried again (and a plain-text failure still cannot be retried every frame)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const r = rig({}, { failLinkContaining: 'pxSurfaceLight' });
      expect(r.a.linkPixelLightNow(true)).not.toBeNull(); // latched
      expect(r.a.linkPixelLightNow(true), 'still latched').not.toBeNull();
      r.fake.setOptions({ failLinkContaining: undefined });
      r.a.setLinearLight(true);
      expect(r.a.finishPrograms()).toBeNull();
      expect(r.a.linkPixelLightNow(true), 'the latch was dropped by the family change').toBeNull();
      expect(r.a.pixelLightActive).toBe(true);
    } finally { warn.mockRestore(); }
  });
  it('F-7: an instance built with pixelLight compiles the per-pixel text first and only that (no per-vertex land program, no second set), in the linear family too', () => {
    for (const linear of [false, true]) {
      const fake = createFakeGl({});
      const a = new Acgl2({ gl: fake.gl, pixelLight: true, ...(linear ? { linearLight: true } : {}) });
      expect(a.finishPrograms()).toBeNull();
      expect(a.pixelLightActive).toBe(true);
      const land = fake.shaderSources().filter((s) => s.includes('u_terr') && s.includes('void main'));
      expect(land.length).toBeGreaterThan(0);
      expect(fake.shaderSources().some((s) => s.includes('pxSurfaceLight'))).toBe(true);
      expect(fake.shaderSources().some((s) => s.includes('v_light') && s.includes('u_terr'))).toBe(false); // the per-vertex land program was never compiled
      expect(linear ? fake.shaderSources().some((s) => s.includes(PX_LINEAR_MARK)) : true).toBe(true);
    }
  });
  it('F-7: a link failure of an instance built with pixelLight falls back to per-vertex at finishPrograms; the renderer is healthy', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const fake = createFakeGl({ failLinkContaining: 'pxSurfaceLight' });
      const a = new Acgl2({ gl: fake.gl, pixelLight: true });
      expect(a.finishPrograms()).toBeNull();
      expect(a.health.ok).toBe(true);
      expect(a.pixelLightActive).toBe(false);
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('per-pixel lighting')).length).toBe(1);
      const n = fake.shaderSources().length;
      for (let i = 0; i < 3; i++) a.beginFrame({ ...frame([0, 0, 0]), pixelLight: true });
      expect(fake.shaderSources().length, 'a failure is not retried every frame').toBe(n);
    } finally { warn.mockRestore(); }
  });
  it('F-7: an instance built WITHOUT pixelLight is what it was (no per-pixel text anywhere)', () => {
    const fake = createFakeGl({});
    const a = new Acgl2({ gl: fake.gl });
    expect(a.finishPrograms()).toBeNull();
    expect(fake.shaderSources().some((s) => s.includes('pxSurfaceLight'))).toBe(false);
  });
});
