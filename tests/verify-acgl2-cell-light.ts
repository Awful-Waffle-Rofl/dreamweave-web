/**
 * acgl2 `cell` program, CPU side (A2.0): the Lights block packer and its limits, the JS mirror of the shader's per-vertex light, and the golden
 * values that tie the mirror to retail's equation.
 *
 * GOLDEN values: `GOLDEN_HARDWARE` below is computed LIVE from `@ac/world-geom` lightingMath (`retailHardwarePointLight`, `retailLightRange`) over the grid
 * `goldenInputs()` builds. It is NOT computed from the mirror under test.
 * The mirror is what tools/lib/acgl2-smoke-page.ts computes the real-GL cell pixel from, so GLSL == mirror == retail is pinned end to end.
 */
import { describe, expect, it } from 'vitest';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.js';
import {
  LIGHTS_BYTES, LIGHTS_OFFSET, LIGHT_BYTES, LIGHT_TYPE_DIRECTIONAL, LIGHT_TYPE_POINT, LIGHT_TYPE_SPOT, LIGHT_SETS_OFFSET, LIGHT_SET_BYTES, LIGHT_SET_OBJECT_BASE, LIGHT_SET_SIZE, LightTable, LightUbo, MAX_LIGHTS, MAX_LIGHT_SETS, lightSetValue,
} from '../packages/acgl2/src/gl/Lights.js';
import { retailHardwarePointLight, retailLightRange } from '../packages/world-geom/src/lightingMath.js';
import { validatePartMeta } from '../packages/acgl2/src/gl/DataTextures.js';
import { UBO_BINDING_HIGHLIGHT, UBO_BINDING_LIGHTS } from '../packages/acgl2/src/gl/Units.js';
import { cellDelayedObjectLight, cellShade, cellVertexLight, hardwareLightTerm, type MirrorLight, type Rgb } from '../packages/acgl2/src/shaders/cellLightMirror.js';
import { GLSL_CELL_DELAYED_LIGHT } from '../packages/acgl2/src/shaders/cell.js';
import { vertexLight } from '../packages/acgl2/src/shaders/common.js';
import { glslFunction } from './_harness/glslEval.ts';
import { GLSL_BLOCKS } from '../packages/acgl2/src/shaders/common.js';
import { Acgl2 } from '../packages/acgl2/src/index.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
/** The shipped `hemiTint` with the hemisphere switch OFF (Frame.look.x = 0): what every cell golden below runs through, not a stub. */
const hemiOff = glslFunction(GLSL_BLOCKS.slice(GLSL_BLOCKS.indexOf('vec3 hemiTint(')), { names: { u_look: [0, 0, 0, 0] } });
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc } from './_harness/allocProbe.ts';

/** mulberry32: a small seeded generator, so the grid is the same on every machine. */
function seeded(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Case { vertex: Rgb; normal: Rgb; lightPos: Rgb; colour: Rgb; intensity: number; falloff: number }

/** The grid the goldens were generated from: 8 hand-picked cases (on-axis, inside 1 m, behind, at / just inside / beyond range, d = 0, 45 degrees), then 40 seeded ones. */
function goldenInputs(): Case[] {
  const edge: Array<[Rgb, Rgb, Rgb, Rgb, number, number]> = [
    [[0, 0, 0], [0, 0, 1], [0, 0, 2], [1, 0.5, 0.25], 1, 4],
    [[0, 0, 0], [0, 0, 1], [0, 0, 0.5], [0.8, 0.6, 0.4], 100, 6],
    [[0, 0, 0], [0, 0, 1], [0, 0, -2], [1, 1, 1], 1, 4],
    [[0, 0, 0], [0, 0, 1], [0, 0, 5.9], [1, 1, 1], 1, 4],
    [[0, 0, 0], [0, 0, 1], [0, 0, 6], [1, 1, 1], 1, 4],
    [[0, 0, 0], [0, 0, 1], [0, 0, 7], [1, 1, 1], 1, 4],
    [[1, 2, 3], [0, 0, 1], [1, 2, 3], [1, 1, 1], 1, 4],
    [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0.5, 0.5, 0.5], 3, 2],
  ];
  const out: Case[] = edge.map(([vertex, normal, lightPos, colour, intensity, falloff]) => ({ vertex, normal, lightPos, colour, intensity, falloff }));
  const r = seeded(20261212);
  for (let i = 0; i < 40; i++) {
    const v: Rgb = [r() * 20 - 10, r() * 20 - 10, r() * 20 - 10];
    const n0: Rgb = [r() * 2 - 1, r() * 2 - 1, r() * 2 - 1];
    const l = Math.sqrt(n0[0] * n0[0] + n0[1] * n0[1] + n0[2] * n0[2]);
    const normal: Rgb = [n0[0] / l, n0[1] / l, n0[2] / l];
    const lightPos: Rgb = [v[0] + r() * 6 - 3, v[1] + r() * 6 - 3, v[2] + r() * 6 - 3];
    out.push({ vertex: v, normal, lightPos, colour: [r(), r(), r()], intensity: 0.25 + r() * 8, falloff: 1.5 + r() * 4.5 });
  }
  return out;
}

/**
 * [range, r, g, b] per case of goldenInputs(), computed LIVE from `@ac/world-geom` lightingMath: `retailLightRange(falloff)` and
 * `retailHardwarePointLight(...)`, the retail `config_hardware_light` @ 0059ad30 equation. The test never derives these from the mirror under test.
 * (A2.0 pasted the same 48 rows as numbers while #439 was unmerged; they were checked equal to these at the switch.)
 */
const GOLDEN_HARDWARE: number[][] = goldenInputs().map((c) => {
  const t = retailHardwarePointLight(c.vertex, c.normal, c.lightPos, c.colour, c.intensity, c.falloff);
  return [retailLightRange(c.falloff), t[0], t[1], t[2]];
});

/** Build the table the way a host would for one case, then read the light back as the shader sees it. */
function viaTable(c: Case, camera: Rgb = [0, 0, 0]): { light: MirrorLight; vertex: Rgb } {
  const t = new LightTable();
  t.reset(camera);
  t.addLight(c.lightPos[0], c.lightPos[1], c.lightPos[2], c.colour[0], c.colour[1], c.colour[2], c.intensity, c.falloff, false);
  const f = new Float32Array(t.bytes.buffer, LIGHTS_OFFSET, 8);
  // vertex expressed relative to the same camera, as the vertex shader's camera-relative position is
  return { light: { pos: [f[0], f[1], f[2]], col: [f[4], f[5], f[6]], range: f[3], isStatic: f[7] > 0.5 }, vertex: [c.vertex[0] - camera[0], c.vertex[1] - camera[1], c.vertex[2] - camera[2]] };
}

describe('acgl2 cell light: the JS mirror equals the retail hardware point light (live world-geom lightingMath)', () => {
  const cases = goldenInputs();

  it('the grid and the golden table line up (48 cases, enough of them lit and enough unlit to mean something)', () => {
    expect(cases.length).toBe(48);
    expect(GOLDEN_HARDWARE.length).toBe(48);
    const lit = GOLDEN_HARDWARE.filter((g) => g[1] + g[2] + g[3] > 0).length;
    expect(lit).toBeGreaterThanOrEqual(12);
    expect(GOLDEN_HARDWARE.length - lit).toBeGreaterThanOrEqual(12);
  });

  it('range = falloff * 1.5 and the term = colour * intensity * max(0, N.L) / d inside it, nothing at or beyond it', () => {
    cases.forEach((c, i) => {
      const { light, vertex } = viaTable(c);
      const g = GOLDEN_HARDWARE[i];
      expect(light.range, `case ${i} range`).toBeCloseTo(g[0], 5); // f32 storage of the range
      // the mirror is exact in f64 over the f32-stored light: compare to the golden at f32 tolerance
      const got = hardwareLightTerm(vertex, c.normal, light);
      for (let k = 0; k < 3; k++) expect(got[k], `case ${i} ch ${k}`).toBeCloseTo(g[1 + k], Math.abs(g[1 + k]) > 10 ? 3 : 4);
    });
  });

  it('the same grid straight through the mirror with f64 inputs (no packer) matches to 1e-12 relative', () => {
    cases.forEach((c, i) => {
      const light: MirrorLight = { pos: c.lightPos, col: [c.colour[0] * c.intensity, c.colour[1] * c.intensity, c.colour[2] * c.intensity], range: c.falloff * 1.5, isStatic: false };
      const got = hardwareLightTerm(c.vertex, c.normal, light);
      for (let k = 0; k < 3; k++) {
        const want = GOLDEN_HARDWARE[i][1 + k];
        expect(Math.abs(got[k] - want), `case ${i} ch ${k}`).toBeLessThanOrEqual(1e-12 * Math.max(1, Math.abs(want)));
      }
    });
  });

  it('a far-from-origin camera does not change the term (positions are stored camera-relative in f64 before the f32 store)', () => {
    const c = cases[0];
    const far: Rgb = [16777216, 5000, -16777216];
    const shifted: Case = { ...c, vertex: [c.vertex[0] + far[0], c.vertex[1] + far[1], c.vertex[2] + far[2]], lightPos: [c.lightPos[0] + far[0], c.lightPos[1] + far[1], c.lightPos[2] + far[2]] };
    const { light, vertex } = viaTable(shifted, far);
    const got = hardwareLightTerm(vertex, c.normal, light);
    expect(got[0]).toBeCloseTo(GOLDEN_HARDWARE[0][1], 4);
    expect(got[2]).toBeCloseTo(GOLDEN_HARDWARE[0][3], 4);
  });
});

function expectClose(got: ArrayLike<number>, want: number[]): void {
  expect(got.length).toBe(want.length);
  want.forEach((w, i) => expect(got[i], `channel ${i}`).toBeCloseTo(w, 12));
}

describe('acgl2 cell light: the per-vertex sum', () => {
  const L = (pos: Rgb, col: Rgb, range: number, isStatic = false): MirrorLight => ({ pos, col, range, isStatic });
  const v: Rgb = [0, 0, 0], n: Rgb = [0, 0, 1];

  it('no set (-1 / null) = baked + ambient only, clamped to 1', () => {
    expectClose(cellVertexLight(v, n, [0.25, 0.5, 0.75], [0.2, 0.2, 0.2], [], null), [0.45, 0.7, 0.95]);
    expect(cellVertexLight(v, n, [0.9, 0.5, 0.75], [0.2, 0.2, 0.2], [], null)[0]).toBe(1);
    expect(cellVertexLight(v, n, [0, 0, 0], [0, 0, 0], [L([0, 0, 1], [1, 1, 1], 5)], [])).toEqual([0, 0, 0]);
  });

  it('CELL GEOMETRY takes the ambient times the Frame scale (SmartBox::SetWorldAmbientLight: one render ambient for walls and objects), objects too', () => {
    // golden from the live three.js program at the Holtburg inn: ambientLightColor 0.31569 x acAmbientScale 1.43866 = 0.45417 (read by tools/acgl2-live-lightdump.ts)
    const wall = cellVertexLight(v, n, [0, 0, 0], [0.31568626, 0.31568626, 0.35], [], null, undefined, 1.4386555);
    expect(wall[0]).toBeCloseTo(0.45417, 4);
    expect(wall[2]).toBeCloseTo(0.50352, 4);
    // the same ambient on an object in the cell is the same number (one ambient for both)
    const obj = cellVertexLight(v, n, [0, 0, 0], [0.31568626, 0.31568626, 0.35], [], null, { scale: 1.4386555 });
    expect(Array.from(wall)).toEqual(Array.from(obj));
    // baked colour is NOT scaled: only the ambient is
    expect(cellVertexLight(v, n, [0.25, 0.25, 0.25], [0.2, 0.2, 0.2], [], null, undefined, 2)[0]).toBeCloseTo(0.25 + 0.4, 12);
  });

  it('adds a dynamic light of the set and skips a static one (it is burned into the baked colour)', () => {
    const lights = [L([0, 0, 2], [0.5, 0.25, 0.125], 6), L([0, 0, 2], [0.5, 0.25, 0.125], 6, true)];
    const dyn = cellVertexLight(v, n, [0, 0, 0], [0.1, 0.1, 0.1], lights, [0]);
    expect(dyn[0]).toBeCloseTo(0.1 + 0.25, 12); // 0.5 * (1/2)
    expect(dyn[2]).toBeCloseTo(0.1 + 0.0625, 12);
    expect(cellVertexLight(v, n, [0, 0, 0], [0.1, 0.1, 0.1], lights, [1])).toEqual([0.1, 0.1, 0.1]);
    expect(cellVertexLight(v, n, [0, 0, 0], [0.1, 0.1, 0.1], lights, [0, 1])[0]).toBeCloseTo(0.35, 12); // static contributes nothing
  });

  it('an OBJECT in a cell (a stab) has no baked colour, takes ambient times the object scale, and reads static lights too', () => {
    const lights = [L([0, 0, 2], [0.5, 0.25, 0.125], 6, true), L([0, 0, 2], [0.5, 0.25, 0.125], 6)];
    // white baked colour must NOT reach an object (a cell mesh's white would be "fully baked"): ambient 0.2 * scale 0.5 = 0.1
    expectClose(cellVertexLight(v, n, [1, 1, 1], [0.2, 0.2, 0.2], [], null, { scale: 0.5 }), [0.1, 0.1, 0.1]);
    // the static light counts for the object (and not for the cell mesh), the dynamic one counts for both
    expect(cellVertexLight(v, n, [0, 0, 0], [0, 0, 0], lights, [0], { scale: 1 })[0]).toBeCloseTo(0.25, 12);
    expect(cellVertexLight(v, n, [0, 0, 0], [0, 0, 0], lights, [0], undefined)[0]).toBe(0);
    expect(cellVertexLight(v, n, [0, 0, 0], [0, 0, 0], lights, [0, 1], { scale: 1 })[0]).toBeCloseTo(0.5, 12);
    expect(cellVertexLight(v, n, [0, 0, 0], [0.9, 0.9, 0.9], lights, [0, 1], { scale: 1 })[0]).toBe(1); // clamps
  });

  it('the part light-set channel: a cell mesh keeps -1..191, an object is 255..447, and nothing between or beyond is accepted', () => {
    expect(lightSetValue(5, false)).toBe(5);
    expect(lightSetValue(-1, true)).toBe(LIGHT_SET_OBJECT_BASE - 1);
    expect(lightSetValue(191, true)).toBe(LIGHT_SET_OBJECT_BASE + MAX_LIGHT_SETS - 1);
    for (const ok of [-1, 0, MAX_LIGHT_SETS - 1, LIGHT_SET_OBJECT_BASE - 1, LIGHT_SET_OBJECT_BASE, LIGHT_SET_OBJECT_BASE + MAX_LIGHT_SETS - 1]) expect(() => validatePartMeta({ lightSet: ok }), `${ok}`).not.toThrow();
    for (const bad of [-2, MAX_LIGHT_SETS, LIGHT_SET_OBJECT_BASE - 2, LIGHT_SET_OBJECT_BASE + MAX_LIGHT_SETS, 1.5]) expect(() => validatePartMeta({ lightSet: bad }), `${bad}`).toThrow(/light set/);
  });

  it('a set ends at -1 or at an index past the live lights; lights not in the set never contribute', () => {
    const lights = [L([0, 0, 2], [0.2, 0, 0], 6), L([0, 0, 2], [0, 0.2, 0], 6), L([0, 0, 2], [0, 0, 0.2], 6)];
    expectClose(cellVertexLight(v, n, [0, 0, 0], [0, 0, 0], lights, [0, -1, 1]), [0.1, 0, 0]);
    expectClose(cellVertexLight(v, n, [0, 0, 0], [0, 0, 0], lights, [1, 9, 2]), [0, 0.1, 0]);
  });

  it('several lights add, then the sum clamps; the texel multiplies the CLAMPED light (retail: no 2X headroom)', () => {
    const lights = [L([0, 0, 1], [0.8, 0.8, 0.8], 5), L([0, 0, 1], [0.8, 0.8, 0.8], 5)];
    const light = cellVertexLight(v, n, [0.1, 0.1, 0.1], [0, 0, 0], lights, [0, 1]);
    expect(light).toEqual([1, 1, 1]);
    expect(cellShade([200, 100, 50], light)).toEqual([200, 100, 50]);
    expect(cellShade([200, 100, 50], [0.5, 0.5, 0.5], 0.25)).toEqual([150, 75, 37.5]);
    expect(cellShade([200, 100, 50], [0.9, 0.9, 0.9], 0.5)).toEqual([200, 100, 50]);
  });
});

describe('acgl2 Lights block (std140)', () => {
  it('is 14608 bytes: a 16 byte head, 256 two-vec4 lights, 192 sets of two ivec4, 8 glow lights, every offset on a vec4 boundary, under the guaranteed 16384', () => {
    expect(LIGHTS_BYTES).toBe(14608);
    expect(LIGHTS_OFFSET).toBe(16);
    expect(LIGHT_BYTES).toBe(32);
    expect(LIGHT_SETS_OFFSET).toBe(16 + 256 * 32);
    expect(LIGHT_SET_BYTES).toBe(32);
    expect(LIGHT_SET_SIZE).toBe(8);
    for (const o of [LIGHTS_OFFSET, LIGHT_SETS_OFFSET, LIGHT_BYTES, LIGHT_SET_BYTES]) expect(o % 16).toBe(0);
    expect(LIGHTS_BYTES).toBeLessThanOrEqual(16384);
    expect(LIGHT_SETS_OFFSET + MAX_LIGHT_SETS * LIGHT_SET_BYTES + 8 * LIGHT_BYTES).toBe(LIGHTS_BYTES); // the glow region (gl/Lights.ts) follows the sets
  });

  it('packs a light as pos-minus-camera and range, colour times intensity and the static flag, at its documented floats', () => {
    const t = new LightTable();
    t.reset([100, 200, 300]);
    expect(t.addLight(101, 203, 298, 0.5, 0.25, 1, 4, 3, false)).toBe(0);
    expect(t.addLight(100.5, 200, 300, 1, 1, 1, 0.5, 2, true)).toBe(1);
    const f = new Float32Array(t.bytes.buffer, LIGHTS_OFFSET, 16);
    expect(Array.from(f.subarray(0, 8))).toEqual([1, 3, -2, 4.5, 2, 1, 4, 0]);
    expect(Array.from(f.subarray(8, 16))).toEqual([0.5, 0, 0, 3, 0.5, 0.5, 0.5, 1]);
    expect(t.lightCount).toBe(2);
  });

  it('packs a set as 8 indices, -1 padded; skips entries that are not live lights; keeps only the first 8 of a longer one', () => {
    const t = new LightTable();
    t.reset([0, 0, 0]);
    for (let i = 0; i < 12; i++) t.addLight(i, 0, 0, 1, 1, 1, 1, 1, false);
    const i32 = new Int32Array(t.bytes.buffer);
    const setAt = (s: number): number[] => Array.from(i32.subarray((LIGHT_SETS_OFFSET + s * LIGHT_SET_BYTES) / 4, (LIGHT_SETS_OFFSET + s * LIGHT_SET_BYTES) / 4 + 8));
    expect(t.addSet([3, 1, 2], 3)).toBe(0);
    expect(setAt(0)).toEqual([3, 1, 2, -1, -1, -1, -1, -1]);
    expect(t.addSet([5, 99, -1, 7], 4)).toBe(1); // 99 is not a live light, -1 is empty
    expect(setAt(1)).toEqual([5, 7, -1, -1, -1, -1, -1, -1]);
    expect(t.addSet([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 10)).toBe(2);
    expect(setAt(2)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(t.stats.truncatedSets).toBe(1);
    expect(t.addSet([], 0)).toBe(3);
    expect(setAt(3)).toEqual([-1, -1, -1, -1, -1, -1, -1, -1]);
  });

  it('past MAX_LIGHTS and MAX_LIGHT_SETS nothing throws: the extra light / set returns -1 and is counted; reset starts clean', () => {
    const t = new LightTable();
    t.reset([0, 0, 0]);
    for (let i = 0; i < MAX_LIGHTS; i++) expect(t.addLight(i, 0, 0, 1, 1, 1, 1, 1, false)).toBe(i);
    expect(t.addLight(0, 0, 0, 1, 1, 1, 1, 1, false)).toBe(-1);
    expect(t.addLight(0, 0, 0, 1, 1, 1, 1, 1, false)).toBe(-1);
    for (let s = 0; s < MAX_LIGHT_SETS; s++) expect(t.addSet([s % MAX_LIGHTS], 1)).toBe(s);
    expect(t.addSet([0], 1)).toBe(-1);
    expect(t.stats).toEqual({ lights: MAX_LIGHTS, sets: MAX_LIGHT_SETS, unsupportedLights: 0, droppedLights: 2, droppedSets: 1, truncatedSets: 0 });
    // the last light and set that fit are intact
    const f = new Float32Array(t.bytes.buffer);
    expect(f[(LIGHTS_OFFSET + (MAX_LIGHTS - 1) * LIGHT_BYTES) / 4]).toBe(MAX_LIGHTS - 1);
    t.reset([0, 0, 0]);
    expect(t.stats).toEqual({ lights: 0, sets: 0, unsupportedLights: 0, droppedLights: 0, droppedSets: 0, truncatedSets: 0 });
  });
});

describe('acgl2 LightUbo', () => {
  function rig() {
    const fake = createFakeGl();
    const cache = new GlStateCache(fake.gl);
    return { fake, cache, ubo: new LightUbo(fake.gl, cache) };
  }

  it('starts zero-filled at the full block size (count 0: a cell program reading it before any update sees no lights)', () => {
    const r = rig();
    const bytes = r.fake.bufferBytes(r.ubo.buffer)!;
    expect(bytes.length).toBe(LIGHTS_BYTES);
    expect(bytes.every((b) => b === 0)).toBe(true);
  });

  it('uploads the head and the used lights in one bufferSubData and the used sets in a second, then binds at the Lights binding point', () => {
    const r = rig();
    const t = new LightTable();
    t.reset([0, 0, 0]);
    t.addLight(1, 2, 3, 1, 0.5, 0.25, 2, 3, false);
    t.addLight(4, 5, 6, 1, 1, 1, 1, 1, true);
    t.addSet([1, 0], 2);
    const from = r.fake.log.length;
    r.ubo.update(t);
    const subs = r.fake.since(from).filter((c) => c.name === 'bufferSubData');
    expect(subs.map((c) => [c.args[1], c.args[3], c.args[4]])).toEqual([[0, 0, LIGHTS_OFFSET + 2 * LIGHT_BYTES], [LIGHT_SETS_OFFSET, LIGHT_SETS_OFFSET, LIGHT_SET_BYTES]]);
    expect(r.fake.since(from).filter((c) => c.name === 'bindBufferBase').map((c) => c.args[1])).toEqual([UBO_BINDING_LIGHTS]);
    const bytes = r.fake.bufferBytes(r.ubo.buffer)!;
    const i32 = new Int32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
    const f32 = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
    expect([i32[0], i32[1]]).toEqual([2, 1]); // 2 lights, 1 set
    expect(Array.from(f32.subarray(4, 12))).toEqual([1, 2, 3, 4.5, 2, 1, 0.5, 0]);
    expect(Array.from(i32.subarray(LIGHT_SETS_OFFSET / 4, LIGHT_SETS_OFFSET / 4 + 8))).toEqual([1, 0, -1, -1, -1, -1, -1, -1]);
    // no sets: one call
    t.reset([0, 0, 0]);
    const again = r.fake.log.length;
    r.ubo.update(t);
    expect(r.fake.count('bufferSubData', again)).toBe(1);
    expect(r.fake.count('bindBufferBase', again)).toBe(0); // the cache skips the repeat bind
    expect(new Int32Array(r.fake.bufferBytes(r.ubo.buffer)!.buffer, r.fake.bufferBytes(r.ubo.buffer)!.byteOffset, 2)[0]).toBe(0);
  });

  it('the draw path binds the Lights block (Acgl2 owns one, bound by drawList and the world lists)', () => {
    const fake = createFakeGl();
    const a = new Acgl2({ gl: fake.gl, selfCheck: false });
    expect(a.lights).not.toBeNull();
    expect(a.finishPrograms()).toBeNull();
    a.cache.invalidate();
    const from = fake.log.length;
    a.drawList(new Int32Array(0), 0);
    const binds = fake.since(from).filter((c) => c.name === 'bindBufferBase').map((c) => c.args[1]);
    expect(binds).toEqual([0, UBO_BINDING_LIGHTS, UBO_BINDING_HIGHLIGHT]); // Frame, Lights, and the hover highlight's block (gl/Highlight.ts), in the order the draw paths bind them
  });
});

describe('acgl2 Lights: the per-frame path allocates nothing once warm', () => {
  it('reset + 64 lights + 16 sets + update, repeated, allocates 0 bytes a frame (allocProbe: GC windows discarded, noise floor reported); the probe sees an allocation when one is added', () => {
    const fake = createFakeGl();
    const cache = new GlStateCache(fake.gl);
    const ubo = new LightUbo(fake.gl, cache);
    const t = new LightTable();
    const camera = [10, 20, 30];
    const ids = [0, 1, 2, 3, 4, 5, 6, 7];
    const once = (): void => {
      t.reset(camera);
      for (let i = 0; i < 64; i++) t.addLight(i, 2, 3, 1, 0.5, 0.25, 2, 3, (i & 7) === 0);
      for (let s = 0; s < 16; s++) t.addSet(ids, 8);
      ubo.update(t);
    };
    for (let i = 0; i < 5; i++) once();
    fake.setQuiet(true); // the fake itself then allocates nothing per GL call
    try {
      const r = allocPerFrame(once, {});
      expect(r.dirty, describeAlloc(r)).toBeLessThan(30);
      expect(Math.abs(r.bytesPerFrame), describeAlloc(r)).toBeLessThan(1); // one 16-byte box a frame reads 16
      // The positive control: the same frame with one object allocated per frame, through the same probe.
      let keep: unknown = null;
      const control = allocPerFrame(() => { once(); keep = { a: t.lightCount, b: () => keep }; }, {});
      void keep;
      expect(control.bytesPerFrame, describeAlloc(control)).toBeGreaterThan(48); // an object plus a closure: 96 measured
    } finally {
      fake.setQuiet(false);
    }
  }, 60_000);
});

describe('acgl2 Lights: only point lights are implemented (F4)', () => {
  it('a directional, a spot or an unknown type is refused and counted, never added as a point light', () => {
    const t = new LightTable();
    t.reset([0, 0, 0]);
    expect(LIGHT_TYPE_POINT).toBe(0);
    expect(LIGHT_TYPE_DIRECTIONAL).toBe(1);
    expect(LIGHT_TYPE_SPOT).toBe(2);
    expect(t.addLight(1, 2, 3, 1, 1, 1, 1, 3, false)).toBe(0); // default type = point
    expect(t.addLight(1, 2, 3, 1, 1, 1, 1, 3, false, LIGHT_TYPE_POINT)).toBe(1);
    expect(t.addLight(1, 2, 3, 1, 1, 1, 1, 3, false, LIGHT_TYPE_DIRECTIONAL)).toBe(-1);
    expect(t.addLight(1, 2, 3, 1, 1, 1, 1, 3, false, LIGHT_TYPE_SPOT)).toBe(-1);
    expect(t.addLight(1, 2, 3, 1, 1, 1, 1, 3, false, 7)).toBe(-1);
    expect(t.lightCount).toBe(2);
    expect(t.stats.unsupportedLights).toBe(3);
    expect(t.stats.droppedLights).toBe(0); // not the same thing as a full table
    t.reset([0, 0, 0]);
    expect(t.stats.unsupportedLights).toBe(0);
  });
});

describe('acgl2 Lights: the camera is the beginFrame camera (F5) and survives a context restore (F6)', () => {
  const view = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const proj = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, -1, 0, 0, -1, 0]);
  const frameAt = (cam: number[]) => ({
    view, proj, cameraPos: new Float64Array(cam),
    env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null },
    degMul: 0, outputSrgb: true, frameNo: 1,
  });
  function rig() {
    const fake = createFakeGl();
    const a = new Acgl2({ gl: fake.gl });
    a.finishPrograms();
    return { fake, a };
  }
  const lightFloats = (fake: ReturnType<typeof createFakeGl>, a: Acgl2): number[] => {
    const b = fake.bufferBytes(a.lights!.buffer)!;
    return Array.from(new Float32Array(b.buffer, b.byteOffset + LIGHTS_OFFSET, 8));
  };
  const head = (fake: ReturnType<typeof createFakeGl>, a: Acgl2): number[] => {
    const b = fake.bufferBytes(a.lights!.buffer)!;
    return Array.from(new Int32Array(b.buffer, b.byteOffset, 2));
  };

  it('beginLights() resets the table with the camera beginFrame was given; updateLights() uploads it', () => {
    const { fake, a } = rig();
    expect(() => a.beginLights()).toThrow(/acgl2/); // no frame yet: there is no camera to take
    a.beginFrame(frameAt([100, 200, 300]));
    a.beginLights();
    expect(Array.from(a.lightTable.camera)).toEqual([100, 200, 300]);
    a.lightTable.addLight(101, 198, 300, 0.5, 0.5, 0.5, 2, 3, false);
    a.updateLights();
    expect(lightFloats(fake, a)).toEqual([1, -2, 0, 4.5, 1, 1, 1, 0]); // position minus the BEGINFRAME camera
    expect(head(fake, a)).toEqual([1, 0]);
    // next frame, another camera: beginLights follows it
    a.beginFrame(frameAt([-5, 0, 0]));
    a.beginLights();
    a.lightTable.addLight(0, 0, 0, 1, 1, 1, 1, 1, false);
    a.updateLights();
    expect(lightFloats(fake, a).slice(0, 3)).toEqual([5, 0, 0]);
  });

  it('updateLights() refuses a table that was reset with some other camera (every light would be shifted)', () => {
    const { a } = rig();
    a.beginFrame(frameAt([100, 200, 300]));
    a.lightTable.reset([100, 200, 301]);
    expect(() => a.updateLights()).toThrow(/camera/);
    a.lightTable.reset([0, 0, 0]);
    expect(() => a.updateLights()).toThrow(/camera/);
    a.beginLights();
    expect(() => a.updateLights()).not.toThrow();
  });

  it('after restoreContext the new Lights buffer holds the last frame\'s lights and sets without another update (the CPU table survives the loss)', () => {
    const { fake, a } = rig();
    a.beginFrame(frameAt([10, 0, 0]));
    a.beginLights();
    a.lightTable.addLight(11, 0, 0, 1, 0.5, 0.25, 2, 2, false);
    a.lightTable.addLight(12, 0, 0, 1, 1, 1, 1, 1, true);
    a.lightTable.addSet([1, 0], 2);
    a.updateLights();
    const old = a.lights!.buffer;
    a.restoreContext();
    expect(a.lights!.buffer).not.toBe(old);
    expect(head(fake, a)).toEqual([2, 1]);
    expect(lightFloats(fake, a)).toEqual([1, 0, 0, 3, 2, 1, 0.5, 0]);
    const b = fake.bufferBytes(a.lights!.buffer)!;
    expect(Array.from(new Int32Array(b.buffer, b.byteOffset + LIGHT_SETS_OFFSET, 3))).toEqual([1, 0, -1]);
  });

  it('a restore before any light was ever added leaves an empty block (count 0), not garbage', () => {
    const { fake, a } = rig();
    a.restoreContext();
    expect(head(fake, a)).toEqual([0, 0]);
  });
});

describe('cell program: an object\'s delayed (clip / alpha) batch takes the landscape pass light, ambient + sun (retail FlushAlphaList after DrawCells restored useSunlightSet(1))', () => {
  const rnd = seeded(0x5eed);
  const cases = Array.from({ length: 64 }, () => {
    const n = [rnd() * 2 - 1, rnd() * 2 - 1, rnd() * 2 - 1]; const nl = Math.hypot(n[0], n[1], n[2]) || 1;
    const d = [rnd() * 2 - 1, rnd() * 2 - 1, rnd() * 2 - 1]; const dl = Math.hypot(d[0], d[1], d[2]) || 1;
    return { n: n.map((v) => v / nl), sunDir: d.map((v) => v / dl), amb: [rnd() * 0.5, rnd() * 0.5, rnd() * 0.5], scale: 0.5 + rnd(), sun: [rnd(), rnd(), rnd()], dif: rnd() };
  });

  it('the GLSL function equals the JS mirror (the GL smoke computes its expected pixel from the mirror)', () => {
    for (const c of cases) {
      const ambient = [c.amb[0], c.amb[1], c.amb[2], c.scale];
      const glsl = glslFunction(GLSL_CELL_DELAYED_LIGHT, { names: { u_sunColor: [...c.sun, 0], u_sunDir: [...c.sunDir, 0] }, fns: { cellAmbient: () => [ambient[0] * ambient[3], ambient[1] * ambient[3], ambient[2] * ambient[3]], hemiTint: (n) => hemiOff(n) } }); // the REAL hemiTint from the shipped GLSL with Frame.look.x = 0 (hemi off)
      const got = glsl(c.n, c.dif) as number[];
      const want = cellDelayedObjectLight(c.n, c.amb, c.scale, c.sun, c.sunDir, c.dif);
      for (let k = 0; k < 3; k++) expect(got[k]).toBeCloseTo(want[k], 9);
    }
  });

  it('it is the mesh program\'s landscape-pass object light (vertexLightD: ambient * Frame.ambient.w + sun * N.L * diffuse), not the cell light set', () => {
    const src = vertexLight('u_ambient.w');
    const meshFn = src.slice(0, src.indexOf('vec3 vertexLight(vec3 n)'));
    let differs = 0;
    for (const c of cases) {
      const ambient = [c.amb[0], c.amb[1], c.amb[2], c.scale];
      const mesh = glslFunction(meshFn, { names: { u_ambient: ambient, u_sunColor: [...c.sun, 0], u_sunDir: [...c.sunDir, 0] }, fns: { hemiTint: (n) => hemiOff(n) } })(c.n, c.dif) as number[]; // the real hemiTint, hemi off
      const mine = cellDelayedObjectLight(c.n, c.amb, c.scale, c.sun, c.sunDir, c.dif);
      for (let k = 0; k < 3; k++) expect(mine[k]).toBeCloseTo(mesh[k], 9);
      // control: the same object read through its light set with one strong point light differs
      const lit = cellVertexLight([0, 0, 0], c.n, [0, 0, 0], c.amb, [{ pos: [c.n[0], c.n[1], c.n[2]], col: [1, 1, 1], range: 3, isStatic: true }], [0], { scale: c.scale });
      if (Math.abs(lit[0] - mine[0]) > 0.05) differs++;
    }
    expect(differs, 'control: the point-lit reading differs from the delayed one in most cases').toBeGreaterThan(32);
  });
});
