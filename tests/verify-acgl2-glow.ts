/**
 * acgl2 glow lights (the DreamWeave outdoor lamp / torch light): the terrain and the objects outdoors receive the nearest lamps' point light.
 *
 * Why this exists: at night the pre-acgl2 build (fdf0e334) drew a warm light pool on the ground round every lit torch, and acgl2 drew the flame over uniformly dark grass.
 * Retail lights the landscape with the sun alone, so the pool was a DreamWeave Enhanced feature (`lights`, docs/acgl2-dropped-enhanced.md section 6) that the acgl2 cutover
 * dropped. The tests below pin each link of the path the light travels, so a link that goes missing fails here and not only in a screenshot:
 *   1. the GLSL term numerically against GOLDEN values worked by hand from the pre-acgl2 formula (wrapped Lambert times a squared linear falloff, hard range cutoff);
 *   2. the CONSUMERS: `land` and `mesh` declare the Lights block, call `glowLight` per fragment and add it to the light before retail's clamp (the terrain receiving the light);
 *   3. the block's glow region (offsets, camera-relative positions, head count, upload only when used);
 *   4. the picker (nearest 8 by sphere edge, gain, range, order-independence) and the per-frame wiring in `Acgl2.beginFrame` (gain 0 = nothing, a sealed interior = nothing);
 *   5. the host's gain rule and that the frame input carries it.
 * The loader's feed (a real landblock static's Setup lights reaching the index) is pinned over the real dats in verify-acgl2-glow-dat.ts.
 */
import { describe, expect, it } from 'vitest';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.js';
import { GLOW_MAX, GLOW_OFFSET, LIGHTS_BYTES, LIGHT_BYTES, LIGHT_SETS_OFFSET, LIGHT_SET_BYTES, LightTable, LightUbo, MAX_LIGHT_SETS } from '../packages/acgl2/src/gl/Lights.js';
import { GLSL_GLOW, GLSL_GLOW_TERM, GLSL_LIGHTS_BLOCK } from '../packages/acgl2/src/shaders/common.js';
import { programSources } from '../packages/acgl2/src/shaders/index.js';
import { GLOW_FLOATS, GlowIndex, MAX_EDGE_DISTANCE, recentreLight } from '../packages/acgl2/src/world/GlowLights.js';
import { GLOW_GAIN_NIGHT, glowGain, createGlowRecord } from '../packages/world-geom/src/records/glow.js';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';
import { GlowHost } from '../packages/renderer/src/dreamweave/acgl2/glowHost.ts';
import { cameraRecordOf } from './_harness/cameraRecordOf.ts';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { glslFunction } from './_harness/glslEval.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';
import { OPAQUE_GFX, viewportRig } from './_harness/acgl2ViewportRig.ts';
import { UBO_BINDING_LIGHTS } from '../packages/acgl2/src/gl/Units.js';

const programs = programSources({ partsPerRow: 256, surfacesPerRow: 512 });
const byName = (n: string) => programs.find((p) => p.name === n)!;
const norm = (s: string): string => s.replace(/\s+/g, ' ');

describe('glow term: the shipped GLSL against hand-worked golden values', () => {
  // The pre-acgl2 build's per-pixel line: nl = clamp((N.L + 0.35) / 1.35, 0, 1), w = 1 - d / range, term = colour * nl * w * w, nothing at d >= range.
  const term = glslFunction(GLSL_GLOW_TERM);
  const at = (lightPos: number[], range: number, col: number[], rel: number[], n: number[]): number[] => term([...lightPos, range], col, rel, n) as number[];
  const close = (got: number[], want: number[]): void => { for (let i = 0; i < 3; i++) expect(got[i]).toBeCloseTo(want[i], 6); };

  it('a light straight above a facing-up fragment: 2 m of an 8 m range, w = 0.75, w^2 = 0.5625, full wrap', () => {
    close(at([0, 2, 0], 8, [1, 0.5, 0.25], [0, 0, 0], [0, 1, 0]), [0.5625, 0.28125, 0.140625]);
  });
  it('a light level with the fragment (N.L = 0): the wrap still gives 0.35 / 1.35, 3 m of 8 -> w^2 = 0.390625', () => {
    const k = (0.35 / 1.35) * 0.390625; // 0.10127314814...
    close(at([3, 0, 0], 8, [1, 1, 1], [0, 0, 0], [0, 1, 0]), [k, k, k]);
  });
  it('a light behind a facing-away fragment gives nothing, and at the range (d = range) nothing: a hard cutoff', () => {
    close(at([0, -2, 0], 8, [1, 1, 1], [0, 0, 0], [0, 1, 0]), [0, 0, 0]);
    close(at([0, 8, 0], 8, [1, 1, 1], [0, 0, 0], [0, 1, 0]), [0, 0, 0]);
    close(at([0, 9, 0], 8, [1, 1, 1], [0, 0, 0], [0, 1, 0]), [0, 0, 0]);
  });
  it('just inside the range: 7.9 of 8 -> w = 0.0125, w^2 = 0.00015625', () => {
    close(at([0, 7.9, 0], 8, [1, 1, 1], [0, 0, 0], [0, 1, 0]), [0.00015625, 0.00015625, 0.00015625]);
  });
  it('the fragment on the light (d = 0): no division blow-up, the wrap alone (0.35 / 1.35) at full w', () => {
    const k = 0.35 / 1.35;
    close(at([1, 2, 3], 8, [1, 1, 1], [1, 2, 3], [0, 1, 0]), [k, k, k]);
  });
  it('the position is relative to the fragment, both camera-relative: moving both by the same vector changes nothing', () => {
    const a = at([4, 5, 1], 9, [0.6, 0.4, 0.2], [1, 1, 1], [0, 1, 0]); // light 3 m east and 4 m up of the fragment
    const b = at([104, 205, -51], 9, [0.6, 0.4, 0.2], [101, 201, -51], [0, 1, 0]);
    close(a, b);
    expect(a[0]).toBeGreaterThan(0);
  });
});

describe('the consumers: land and mesh declare the Lights block and add the glow to the light before retail clamps it', () => {
  it('land: reads glowLight per fragment from the interpolated position and normal, and both colour paths take it', () => {
    const f = norm(byName('land').fragment);
    expect(f).toContain('uniform Lights {');
    expect(f).toContain('if (u_lightCount.z > 0) glow = glowLight(v_rel, normalize(v_nrm));');
    expect(f).toContain('retailColorCeil(texel0.rgb, shadedLight(v_light) + glow, s0.w, fragFog(v_fog, v_fogRel), false, u_look.y)'); // a block packed without cell layers
    expect(f).toContain('retailColorCeil(texel.rgb, shadedLight(v_light) + glow, 0.0, fragFog(v_fog, v_fogRel), false, u_look.y)'); // the layered terrain
    const v = norm(byName('land').vertex);
    expect(v).toContain('v_rel = rel;');
    expect(v).toContain('v_nrm = a_normal;');
  });
  it('mesh and meshMulti: the same, on the object light before the colour path', () => {
    for (const p of programSources({ partsPerRow: 256, surfacesPerRow: 512, multiDraw: true }).filter((q) => q.name === 'mesh' || q.name === 'meshMulti')) {
      const f = norm(p.fragment);
      expect(f, p.name).toContain('uniform Lights {');
      expect(f, p.name).toContain('if (u_lightCount.z > 0) lit += glowLight(v_rel, normalize(v_nrm));');
      expect(f.indexOf('lit += glowLight'), p.name).toBeGreaterThan(f.indexOf('vec3 lit = shadedLight(v_light);'));
      expect(f.indexOf('lit += glowLight'), p.name).toBeLessThan(f.indexOf('else rgb = retailColorCeil(')); // the CALL in main, not the function definition above it
      expect(norm(p.vertex), p.name).toContain('v_rel = rel;');
      expect(norm(p.vertex), p.name).toContain('v_nrm = n;');
    }
  });
  it('the loop reads the glow slots of the block, not the retail lights, and stops at the count in the head ivec4 z', () => {
    const g = norm(GLSL_GLOW);
    expect(g).toContain('int cnt = u_lightCount.z;');
    expect(g).toContain(`for (int i = 0; i < ${GLOW_MAX}; i++) {`);
    expect(g).toContain('if (i >= cnt) break;');
    expect(g).toContain('glowTerm(u_glow[i].pos, u_glow[i].col.rgb, rel, n)');
    expect(GLSL_LIGHTS_BLOCK).toContain(`Light u_glow[${GLOW_MAX}];`);
  });
});

describe('the block\'s glow region', () => {
  it('follows the sets and fits the 16384 bytes a uniform block is guaranteed', () => {
    expect(GLOW_OFFSET).toBe(LIGHT_SETS_OFFSET + MAX_LIGHT_SETS * LIGHT_SET_BYTES);
    expect(LIGHTS_BYTES).toBe(GLOW_OFFSET + GLOW_MAX * LIGHT_BYTES);
    expect(LIGHTS_BYTES).toBeLessThanOrEqual(16384);
  });
  it('addGlow stores camera-relative positions (f64 subtraction), range in w, colour, and the head z counts them; reset forgets them', () => {
    const t = new LightTable();
    t.reset([1000.5, 20, -300]);
    expect(t.addGlow(1003.5, 24, -297, 0.8, 0.4, 0.2, 9)).toBe(true);
    t.finish();
    const f = new Float32Array(t.bytes.buffer), i = new Int32Array(t.bytes.buffer);
    const o = GLOW_OFFSET >> 2;
    expect([...f.subarray(o, o + 8)]).toEqual([3, 4, 3, 9, Math.fround(0.8), Math.fround(0.4), Math.fround(0.2), 0]);
    expect([i[0], i[1], i[2]]).toEqual([0, 0, 1]);
    t.reset([0, 0, 0]);
    t.finish();
    expect(i[2]).toBe(0);
    expect(t.glowCount).toBe(0);
  });
  it('a ninth glow light is refused', () => {
    const t = new LightTable();
    t.reset([0, 0, 0]);
    for (let k = 0; k < GLOW_MAX; k++) expect(t.addGlow(k, 0, 0, 1, 1, 1, 5)).toBe(true);
    expect(t.addGlow(9, 0, 0, 1, 1, 1, 5)).toBe(false);
    expect(t.glowCount).toBe(GLOW_MAX);
  });
  it('LightUbo uploads the glow region (a third bufferSubData) only when a glow light is in use, and the head count says how many', () => {
    const fake = createFakeGl();
    const ubo = new LightUbo(fake.gl, new GlStateCache(fake.gl));
    const t = new LightTable();
    t.reset([0, 0, 0]);
    let from = fake.log.length;
    ubo.update(t);
    expect(fake.since(from).filter((c) => c.name === 'bufferSubData')).toHaveLength(1);
    t.addGlow(1, 2, 3, 1, 1, 1, 6); t.addGlow(4, 5, 6, 1, 1, 1, 6);
    from = fake.log.length;
    ubo.update(t);
    const subs = fake.since(from).filter((c) => c.name === 'bufferSubData');
    expect(subs.map((c) => [c.args[1], c.args[3], c.args[4]])).toContainEqual([GLOW_OFFSET, GLOW_OFFSET, 2 * LIGHT_BYTES]);
    const bytes = fake.bufferBytes(ubo.buffer)!;
    expect(new Int32Array(bytes.buffer, bytes.byteOffset, 4)[2]).toBe(2);
  });
});

describe('a second viewport has its own camera and lights: it never reads the world\'s glow lamps', () => {
  it('LightUbo.bindEmpty binds an all-zero block at the Lights point, and bind() puts the real one back', () => {
    const fake = createFakeGl();
    const ubo = new LightUbo(fake.gl, new GlStateCache(fake.gl));
    const t = new LightTable();
    t.reset([0, 0, 0]);
    t.addGlow(1, 2, 3, 1, 1, 1, 6);
    ubo.update(t);
    const bound = (from: number): unknown => fake.since(from).filter((c) => c.name === 'bindBufferBase' && c.args[1] === UBO_BINDING_LIGHTS).map((c) => c.args[2]).pop();
    let from = fake.log.length;
    ubo.bindEmpty();
    const empty = bound(from);
    expect(empty).toBeDefined();
    expect(empty).not.toBe(ubo.buffer);
    const bytes = fake.bufferBytes(empty)!;
    expect(bytes.length).toBe(LIGHTS_BYTES);
    expect(bytes.every((b) => b === 0)).toBe(true);
    from = fake.log.length;
    ubo.bind();
    expect(bound(from)).toBe(ubo.buffer);
  });
  it('a viewport render binds the empty block at the Lights point, after the world frame had glow lights in the real one', () => {
    const v = viewportRig();
    const a = v.r.a;
    a.glow.setBlock(1, rec(lamp(1, 1, 1)));
    a.beginFrame({ ...frame([0, 0, 0]), glowGain: 1 });
    expect(a.lightTable.glowCount).toBe(1);
    const vp = v.make({ rect: { x: 0, y: 0, width: 64, height: 64 }, clearColor: [0, 0, 0, 1], cullNone: true });
    vp.setCamera([0.24, -2.7, 0.88], 0);
    vp.setLight([0.3, -1.9, 0.65], 2);
    const h = vp.objects.create({ setupId: OPAQUE_GFX });
    expect(h).toBeGreaterThanOrEqual(0);
    const from = v.r.fake.log.length;
    vp.render({ framebuffer: null, width: 64, height: 64 }, 0);
    const last = v.r.fake.since(from).filter((c) => c.name === 'bindBufferBase' && c.args[1] === UBO_BINDING_LIGHTS).map((c) => c.args[2]).pop();
    expect(last, 'the buffer the viewport draws with at the Lights point').toBeDefined();
    expect(last).not.toBe(a.lights!.buffer);
    expect(v.r.fake.bufferBytes(last)!.every((b) => b === 0)).toBe(true);
  });
});

/** Records for `GlowIndex.setBlock`: x y z r g b range each. */
const lamp = (x: number, y: number, z: number, range = 8, rgb: [number, number, number] = [1, 0.5, 0.25]): number[] => [x, y, z, ...rgb, range];
const rec = (...lamps: number[][]): Float64Array => Float64Array.from(lamps.flat());

function pickOf(ix: GlowIndex, cam: number[], gain = 1): Array<{ pos: number[]; col: number[]; range: number }> {
  const t = new LightTable();
  t.reset(cam);
  const n = ix.fill(t, cam, gain);
  const f = new Float32Array(t.bytes.buffer);
  const out: Array<{ pos: number[]; col: number[]; range: number }> = [];
  for (let i = 0; i < n; i++) { const o = (GLOW_OFFSET >> 2) + i * 8; out.push({ pos: [f[o], f[o + 1], f[o + 2]], col: [f[o + 4], f[o + 5], f[o + 6]], range: f[o + 3] }); }
  return out;
}

describe('GlowIndex: the nearest lamps, times the frame gain', () => {
  it('picks the nearest GLOW_MAX by sphere edge, nearest first, whatever order they were added in', () => {
    const lamps = Array.from({ length: 12 }, (_, i) => lamp(10 * (i + 1), 0, 0, 5)); // at 10, 20, ... 120 m, range 5
    const a = new GlowIndex(), b = new GlowIndex();
    a.setBlock(1, rec(...lamps));
    b.setBlock(1, rec(...[...lamps].reverse()));
    const pa = pickOf(a, [0, 0, 0]), pb = pickOf(b, [0, 0, 0]);
    expect(pa.map((p) => p.pos[0])).toEqual([10, 20, 30, 40, 50, 60, 70, 80]);
    expect(pb).toEqual(pa);
  });
  it('multiplies the colour by the gain, writes positions relative to the camera, and keeps the range', () => {
    const ix = new GlowIndex();
    ix.setBlock(7, rec(lamp(105, 2, 205, 9.5, [1, 0.5, 0.25])));
    const [p] = pickOf(ix, [100, 0, 200], 0.8);
    expect(p.pos).toEqual([5, 2, 5]);
    expect(p.range).toBe(9.5);
    expect(p.col.map((c) => +c.toFixed(5))).toEqual([0.8, 0.4, 0.2]);
  });
  it('gain 0 (the effect is off, or the viewer is sealed in) picks nothing and writes nothing; the next frame with gain picks again', () => {
    const ix = new GlowIndex();
    ix.setBlock(1, rec(lamp(3, 0, 0)));
    expect(pickOf(ix, [0, 0, 0], 0)).toEqual([]);
    expect(pickOf(ix, [0, 0, 0], -1)).toEqual([]);
    expect(pickOf(ix, [0, 0, 0], 1)).toHaveLength(1);
  });
  it('a light whose sphere is farther than MAX_EDGE_DISTANCE, or with no range, is never picked; one just inside is', () => {
    const ix = new GlowIndex();
    ix.setBlock(1, rec(lamp(MAX_EDGE_DISTANCE + 8 + 1, 0, 0, 8), lamp(5, 0, 0, 0), lamp(MAX_EDGE_DISTANCE + 8 - 1, 0, 0, 8)));
    expect(pickOf(ix, [0, 0, 0]).map((p) => p.pos[0])).toEqual([MAX_EDGE_DISTANCE + 7]);
  });
  it('a block\'s lights go with the block (dropBlock / an emptied setBlock), the others stay', () => {
    const ix = new GlowIndex();
    ix.setBlock(1, rec(lamp(1, 0, 0)));
    ix.setBlock(2, rec(lamp(2, 0, 0)));
    expect(pickOf(ix, [0, 0, 0]).map((p) => p.pos[0])).toEqual([1, 2]);
    ix.dropBlock(1);
    expect(pickOf(ix, [0, 0, 0]).map((p) => p.pos[0])).toEqual([2]);
    ix.setBlock(2, null);
    expect(ix.count).toBe(0);
    expect(ix.blockCount).toBe(0);
  });
  it('the recentre rule: a lone light outside a real sorting sphere moves back over its centre, at its own height; two lights or a zero sphere keep their offsets', () => {
    const out = new Float64Array(2);
    recentreLight(-2, -2, { origin: { x: 0, y: 0 }, radius: 1 }, 1, out); // the Holtburg lamp post 0x020005D8 shape
    expect([...out]).toEqual([0, 0]);
    recentreLight(-2, -2, { origin: { x: 0, y: 0 }, radius: 1 }, 2, out);
    expect([...out]).toEqual([-2, -2]);
    recentreLight(-2, -2, { origin: { x: 0, y: 0 }, radius: 0.5 }, 1, out);
    expect([...out]).toEqual([-2, -2]);
    recentreLight(0.3, 0.2, { origin: { x: 0, y: 0 }, radius: 1 }, 1, out); // inside the sphere
    expect([...out]).toEqual([0.3, 0.2]);
  });
  it('GLOW_FLOATS is the record the loader writes: x y z r g b range', () => { expect(GLOW_FLOATS).toBe(7); });
});

describe('Acgl2.beginFrame: the frame\'s gain decides whether the block carries the glow lights the world holds', () => {
  const sunk = (r: ReturnType<typeof rig>): number => {
    const b = r.fake.bufferBytes(r.a.lights!.buffer)!;
    return new Int32Array(b.buffer, b.byteOffset, 4)[2];
  };
  it('outdoors (no cell frame): gain > 0 uploads the nearest lamps; the next frame with gain 0 uploads count 0; omitted gain leaves the block untouched', () => {
    const r = rig();
    r.a.glow.setBlock(1, rec(lamp(5, 1, 5), lamp(400, 1, 400)));
    const f = frame([0, 0, 0]);
    r.a.beginFrame({ ...f, glowGain: 0.8 });
    expect(r.a.lightTable.glowCount).toBe(1); // the far lamp (400 m, range 8) is past MAX_EDGE_DISTANCE
    expect(sunk(r)).toBe(1);
    const uploads = r.a.lights!.uploads;
    r.a.beginFrame(f); // no glowGain: the feature is off
    expect(r.a.lightTable.glowCount).toBe(0);
    expect(sunk(r)).toBe(0); // the glow of the last frame must not linger in the block
    const after = r.a.lights!.uploads;
    expect(after).toBeGreaterThan(uploads);
    r.a.beginFrame(f);
    expect(r.a.lights!.uploads).toBe(after); // nothing live, nothing to put back: no upload at all
  });
  it('the cell frame decides: a sealed interior (cell frame mode 2) carries no glow whatever the gain; mode 0 (a cell open to the landscape) and mode 1 (landscape and cells) do', () => {
    for (const [mode, want] of [[2, 0], [0, 1], [1, 1]] as const) {
      const r = rig();
      r.a.glow.setBlock(1, rec(lamp(5, 1, 5)));
      r.a.world!.setCellDraw(mode, mode !== 2, [], 0);
      r.a.beginFrame({ ...frame([0, 0, 0]), glowGain: 1 });
      expect(r.a.lightTable.glowCount, `glow lights in cell mode ${mode}`).toBe(want);
      expect(sunk(r), `head z in cell mode ${mode}`).toBe(want);
    }
  });
  it('the glow lights are the camera-relative copy of the world ones', () => {
    const r = rig();
    r.a.glow.setBlock(1, rec(lamp(105, 2, 205, 9)));
    r.a.beginFrame({ ...frame([100, 0, 200]), glowGain: 1 });
    const b = r.fake.bufferBytes(r.a.lights!.buffer)!;
    const f = new Float32Array(b.buffer, b.byteOffset, b.length / 4);
    const o = GLOW_OFFSET >> 2;
    expect([...f.subarray(o, o + 4)]).toEqual([5, 2, 5, 9]);
  });
});

describe('the host: the gain rule and the frame input', () => {
  it('glowGain: the night gain with the sun down, 0.15 of it under a full noon sun, a smoothstep between', () => {
    expect(glowGain(-0.3, 0.2)).toBeCloseTo(GLOW_GAIN_NIGHT, 9);
    expect(glowGain(0, 1)).toBeCloseTo(GLOW_GAIN_NIGHT, 9);
    expect(glowGain(1, 1)).toBeCloseTo(0.8 * 0.15, 9);
    expect(glowGain(1, 0.375)).toBeCloseTo(0.8 * (1 - 0.85 * 0.5), 9); // half the level: half the day
    // y = 0.225 is the middle of the smoothstep (0.5), at level 1: day 0.5
    expect(glowGain(0.225, 1)).toBeCloseTo(0.8 * (1 - 0.85 * 0.5), 9);
  });
  const ctx = (lights: boolean, sealed: boolean) => ({ effects: { lights }, env: { sealedInterior: () => sealed, indoorView: () => false } }) as never;
  const sky = (sunY: number, level: number) => ({ sunDir: new Float64Array([0, sunY, 0]), sunIntensity: level }) as never;
  it('GlowHost writes the daylight gain when the lights effect is on and the viewer is outdoors, 0 otherwise, and clears it after the frame', () => {
    const record = createGlowRecord();
    const h = new GlowHost({ record, lights: sky(-1, 0.1) });
    h.frame(ctx(true, false));
    expect(record.gain).toBeCloseTo(GLOW_GAIN_NIGHT, 9);
    h.frame(ctx(false, false)); // the Low tier: no `lights` effect
    expect(record.gain).toBe(0);
    h.frame(ctx(true, true)); // a sealed interior: an outdoor lamp never lights a dungeon
    expect(record.gain).toBe(0);
    h.frame(ctx(true, false));
    h.endFrame();
    expect(record.gain).toBe(0);
  });
  it('the frame input carries the record\'s gain as FrameInput.glowGain', () => {
    const record = createGlowRecord();
    const camera = cameraRecordOf();
    const b = new FrameInputBuilder({
      camera, glow: record, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1,
    });
    record.gain = 0.8;
    expect(b.build(true).glowGain).toBe(0.8);
    record.gain = 0;
    expect(b.build(true).glowGain).toBe(0);
  });
});
