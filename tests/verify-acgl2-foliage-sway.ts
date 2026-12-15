/**
 * acgl2 foliage wind sway (V5, docs/acgl2-dropped-enhanced.md): vertex-shader sway on scenery vegetation, on while the `foliage` effect is. Each link of the path is pinned, so a link that
 * goes missing fails here and not only in a screenshot:
 *   1. the GLSL `swayCore` evaluated NUMERICALLY against golden values worked by hand from the design (roots exactly planted, tip travel, the 10000 s wrap, growth with height);
 *   2. the per-part record (`PartMatrices.setSway` / `swayOf`): flag and packed values survive a re-pose, a fade write and a release, and never disturb the UV velocity next to them;
 *   3. the LOADER consumer: `World.addObject` writes the record for a landscape object the store calls foliage, from the real entry matrix (rise and height measured in the world), and for nothing else;
 *   4. the SHADER consumers: the mesh program, its gl_DrawID variant and the shadow caster program each call `partSway` once on the camera-relative position (so a shadow cannot detach), nothing else does;
 *   5. the FRAME: `FrameInput.sway` reaches Frame.look.w through the real `Acgl2.beginFrame`, the host's record reaches `FrameInput.sway`, off is the block that was always written, and
 *      a frame with the switch off draws exactly what a world with no sway records draws (the fake GL's call log);
 *   6. the host: the `foliage` effect decides, the install registers the hook.
 * The allocation claim lives in its own file (tests/verify-acgl2-foliage-sway-alloc.ts).
 */
import { describe, expect, it } from 'vitest';
import { FRAME_BYTES, FRAME_FLOATS, FRAME_OFFSET, packFrame } from '../packages/acgl2/src/gl/Ubo.js';
import { PART_SWAY_FLAG, PART_UV_FLAG, SWAY_Q_MAX, packSwayZ, swayPhase, unpackSwayZ } from '../packages/acgl2/src/gl/DataTextures.js';
import { GLSL_SWAY_CORE, SWAY_ROOT_FRACTION, SWAY_TIP_K, SWAY_TIP_MAX, partSwayFetch } from '../packages/acgl2/src/shaders/common.js';
import { createHash } from 'node:crypto';
import { programSources, swayMultiProgramSources, swayProgramSources } from '../packages/acgl2/src/shaders/index.js';
import { ShadowPass } from '../packages/acgl2/src/draw/ShadowPass.js';
import { makeStandardPipelines } from '../packages/acgl2/src/draw/Pipelines.js';
import type { ProgramSet } from '../packages/acgl2/src/gl/ProgramSet.js';
import { PIPE_MESH_CLIP, PIPE_MESH_OPAQUE, PIPE_SHADOW, type ModelStore, type ObjectRec } from '../packages/acgl2/src/index.js';
import { PART_BUILDING, PART_SCENERY } from '../packages/acgl2/src/world/PartFlags.js';
import { createFoliageRecord, foliageRecord } from '../packages/world-geom/src/records/foliage.js';
import { GFX_DEBUG_TOOLS, GFX_FEATURES, installEnhancedGraphics, type GfxDebugTools, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS, type GfxController, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { NULL_ENV } from '../packages/renderer/src/dreamweave/gfx/env.js';
import type { WorldCanvas } from '../packages/renderer/src/scene/WorldCanvas.ts';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';
import { FoliageHost, installFoliage } from '../packages/renderer/src/dreamweave/acgl2/foliageHost.ts';
import { cameraRecordOf } from './_harness/cameraRecordOf.ts';
import { glslFunction } from './_harness/glslEval.ts';
import { addChain, addMesh, blockId, frame, makeRec, matrix, rig, type Rig } from './_harness/acgl2WorldRig.ts';

const norm = (s: string): string => s.replace(/\s+/g, ' ');
const P = { partsPerRow: 256, surfacesPerRow: 512 };
const programs = programSources({ ...P, multiDraw: true });
const byName = (n: string) => programs.find((p) => p.name === n)!;
const swayPrograms = [...swayProgramSources(P), ...swayMultiProgramSources(P)];
const swayByName = (n: string) => swayPrograms.find((p) => p.name === n)!;

// ---------------------------------------------------------------------------------------------------------------------------- 1. the math

const core = glslFunction(GLSL_SWAY_CORE);
const sway = (h: number, height: number, phase: number, t: number): number[] => core(h, height, phase, t) as number[];

describe('swayCore: the shipped GLSL against hand-worked values', () => {
  it('roots and the foot of the trunk are EXACTLY planted: the lowest tenth of the object (and anything below its base) moves by 0 whatever the clock and phase', () => {
    for (const t of [0, 0.37, 1.1, 2.5, 7.77, 9999.9]) for (const ph of [0, 0.3, 0.9]) {
      for (const h of [-2, 0, 0.5, 1.0]) expect(sway(h, 10, ph, t).map((v) => v + 0), `h=${h} t=${t} ph=${ph}`).toEqual([0, 0, 0]); // + 0 folds a -0 (a product with a zero bend) into +0: planted either way
    }
    expect(SWAY_ROOT_FRACTION).toBe(0.1);
  });

  it('hand value: at the tip of a 10 m tree (tip travel 0.45 m, the cap), t = 0 and phase 0 the gust terms are 0 and the cross sway is 1, so d = wind * 0.30 + perp * 0.35 = (0.03, 0.46)', () => {
    // wind = (0.8, 0.6), perp = (-0.6, 0.8): x = 0.8 * 0.3 - 0.6 * 0.35 = 0.03; z = 0.6 * 0.3 + 0.8 * 0.35 = 0.46. tip = min(0.045 * 10, 0.45) = 0.45, bend = 1 at h = height.
    const o = sway(10, 10, 0, 0);
    expect(o[0]).toBeCloseTo(0.03 * 0.45, 6);
    expect(o[1]).toBe(0);
    expect(o[2]).toBeCloseTo(0.46 * 0.45, 6);
  });

  it('hand value: a 2 m bush, same instant: tip travel 0.045 * 2 = 0.09 m', () => {
    const o = sway(2, 2, 0, 0);
    expect(o[0]).toBeCloseTo(0.03 * 0.09, 6);
    expect(o[2]).toBeCloseTo(0.46 * 0.09, 6);
  });

  it('the tip travel is capped at 0.45 m however tall the object is (a 100 m object moves no more than a 10 m one at its tip)', () => {
    const tall = sway(100, 100, 0, 0), small = sway(10, 10, 0, 0);
    for (let k = 0; k < 3; k++) expect(tall[k]).toBeCloseTo(small[k], 6); // both at bend 1 with the 0.45 cap
    expect(SWAY_TIP_K).toBe(0.045);
    expect(SWAY_TIP_MAX).toBe(0.45);
  });

  it('the displacement grows with the height above the base: at a fixed instant its length never decreases up the object, and the crown moves more than the middle', () => {
    for (const t of [0.4, 1.3, 3.1, 6.6]) {
      let prev = -1;
      for (let k = 0; k <= 12; k++) {
        const o = sway(k, 10, 0.2, t);
        const len = Math.hypot(o[0], o[2]);
        expect(len, `t=${t} h=${k}`).toBeGreaterThanOrEqual(prev - 1e-12);
        prev = len;
      }
      expect(Math.hypot(...(sway(10, 10, 0.2, t) as [number, number, number]))).toBeGreaterThan(3 * Math.hypot(...(sway(5, 10, 0.2, t) as [number, number, number])));
    }
  });

  it('bend is quadratic in the height above the root band: halfway up the sway-able span (h = 0.55 H) it is a quarter of the tip\'s', () => {
    const tip = sway(10, 10, 0.1, 2.2), mid = sway(5.5, 10, 0.1, 2.2);
    expect(mid[0] / tip[0]).toBeCloseTo(0.25, 6);
    expect(mid[2] / tip[2]).toBeCloseTo(0.25, 6);
  });

  it('horizontal only: the vertical component is 0 everywhere', () => {
    for (const t of [0, 1, 2.2, 5.5]) expect(sway(8, 10, 0.4, t)[1]).toBe(0);
  });

  it('it moves: the tip is not at the same offset a second later (and phases differ: two neighbours are not in step)', () => {
    expect(sway(10, 10, 0.2, 0)).not.toEqual(sway(10, 10, 0.2, 1));
    expect(sway(10, 10, 0.2, 3)).not.toEqual(sway(10, 10, 0.7, 3));
  });

  it('every period divides the clock wrap (10000 s): the motion at t and at t + 10000 is the same, so the wrap is invisible', () => {
    for (const t of [0, 0.7, 3.33, 4.99]) {
      const a = sway(10, 10, 0.31, t), b = sway(10, 10, 0.31, t + 10000);
      for (let k = 0; k < 3; k++) expect(b[k]).toBeCloseTo(a[k], 6);
    }
  });

  it('the structure: the clock is the 5 s, 2 s and 4 s sines (0.2, 0.5, 0.25 cycles a second), each dividing the wrap', () => {
    for (const f of [0.2, 0.5, 0.25]) expect(Number.isInteger(f * 10000)).toBe(true);
    const t = norm(GLSL_SWAY_CORE);
    expect(t).toContain('fract(t * 0.2)');
    expect(t).toContain('fract(t * 0.5)');
    expect(t).toContain('fract(t * 0.25)');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------- 2. the record

describe('the per-part sway record', () => {
  const scene = () => {
    const r = rig();
    const slot = r.w.addBlock(blockId(0, 0));
    const chain = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 3 })]);
    r.a.parts!.activateSway(); // the records are kept aside until the switch first turns on: these tests are about the written record
    return { r, slot, chain };
  };
  const swayOf = (r: Rig, i: number): { rise: number; height: number; phase: number } | null => { const o = { rise: 0, height: 0, phase: 0 }; return r.a.parts!.swayOf(i, o) ? o : null; };

  it('packSwayZ / unpackSwayZ round-trip to the quanta (rise 1/32 m, height 1/16 m), clamp at the field limits and stay below 2^24', () => {
    const o = { rise: 0, height: 0 };
    unpackSwayZ(packSwayZ(3.5, 12.25), o);
    expect(o).toEqual({ rise: 3.5, height: 12.25 });
    unpackSwayZ(packSwayZ(-0.5, 0.0625), o);
    expect(o).toEqual({ rise: -0.5, height: 0.0625 });
    unpackSwayZ(packSwayZ(1e6, 1e6), o);
    expect(o.rise).toBe(SWAY_Q_MAX / 32 - 64);
    expect(o.height).toBe(SWAY_Q_MAX / 16);
    expect(packSwayZ(1e6, 1e6)).toBeLessThan(2 ** 24);
    expect(Number.isInteger(packSwayZ(1.2345, 6.789))).toBe(true);
  });

  it('swayPhase is a fixed hash in [0, 1): the same place gives the same phase, neighbours differ', () => {
    expect(swayPhase(101.5, -33.25)).toBe(swayPhase(101.5, -33.25));
    const seen = new Set<number>();
    for (let k = 0; k < 50; k++) { const p = swayPhase(100 + k * 1.7, 40 - k * 0.9); expect(p).toBeGreaterThanOrEqual(0); expect(p).toBeLessThan(1); seen.add(p); }
    expect(seen.size).toBeGreaterThan(40);
  });

  it('setSway flags the row and stores the record; a re-pose, a fade write and a UV velocity keep it; a release clears it and a reused row starts without it', () => {
    const { r } = scene();
    const p = r.a.parts!;
    p.set(7, new Float64Array(matrix(1, 2, 3)), [0, 0, 0], 0);
    expect(swayOf(r, 7)).toBeNull();
    p.setSway(7, 1.5, 9, 0.25);
    expect(swayOf(r, 7)).toEqual({ rise: 1.5, height: 9, phase: 0.25 });
    p.setPose(7, new Float64Array(matrix(5, 6, 7)), [0, 0, 0], 0);
    expect(swayOf(r, 7)).toEqual({ rise: 1.5, height: 9, phase: 0.25 });
    p.setFadeFast(7, 0.5, 0.25, 40);
    expect(swayOf(r, 7)).toEqual({ rise: 1.5, height: 9, phase: 0.25 });
    p.setUvVelocityFast(7, 0.03, 0.02);
    const v = { u: 0, v: 0 };
    p.uvVelocityOf(7, v);
    expect(v).toEqual({ u: Math.fround(0.03), v: Math.fround(0.02) });
    expect(swayOf(r, 7)).toEqual({ rise: 1.5, height: 9, phase: 0.25 }); // the velocity write did not touch zw
    p.setUvVelocityFast(7, 0, 0);
    expect(swayOf(r, 7)).not.toBeNull(); // clearing the scroll keeps the sway flag
    p.release(7);
    p.set(7, new Float64Array(matrix(1, 2, 3)), [0, 0, 0], 0);
    expect(swayOf(r, 7)).toBeNull();
    p.uvVelocityOf(7, v);
    expect(v).toEqual({ u: 0, v: 0 });
  });

  it('a sway-only row does not inherit a stale UV velocity from a reused index (xy are zeroed), and the scroll flag stays clear', () => {
    const { r } = scene();
    const p = r.a.parts!;
    p.set(9, new Float64Array(matrix(1, 2, 3)), [0, 0, 0], 0);
    p.setUvVelocityFast(9, 0.5, 0.5);
    p.release(9);
    p.set(9, new Float64Array(matrix(1, 2, 3)), [0, 0, 0], 0);
    p.setSway(9, 0, 4, 0.5);
    const us = p.uv.shadow;
    expect([us[36], us[37]]).toEqual([0, 0]);
    const x = p.tex.shadow[9 * 16 + 12] | 0;
    expect((x >> 12) & PART_UV_FLAG).toBe(0);
    expect((x >> 12) & PART_SWAY_FLAG).toBe(PART_SWAY_FLAG);
  });

  it('an unplaced row is ignored, and the flag bit leaves the block index and diffuse fields intact (the largest x is below 2^24)', () => {
    const { r } = scene();
    const p = r.a.parts!;
    p.setSway(11, 0, 1, 0);
    expect(swayOf(r, 11)).toBeNull();
    p.set(12, new Float64Array(matrix(1, 2, 3)), [0, 0, 0], 5);
    p.setFadeFast(12, 0, -1, 255);
    p.setUvVelocityFast(12, 0.1, 0.1);
    p.setSway(12, 0, 1, 0);
    const x = p.tex.shadow[12 * 16 + 12] | 0;
    expect(x & 4095).toBe(5);
    expect((x >> 12) & 255).toBe(255);
    expect(x).toBeLessThan(2 ** 24);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------- 3. the loader consumer

describe('World.addObject writes the sway record for landscape foliage, from the real entry matrix', () => {
  const scene = (foliage: (rec: ObjectRec) => boolean, activated = true) => {
    const r = rig();
    const slot = r.w.addBlock(blockId(0, 0));
    if (activated) r.a.parts!.activateSway(); // the records are kept aside until the switch first turns on (the deferral tests below pass false)
    const m = addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP], { radius: 6 });
    Object.assign(r.meshes[m], { bx0: -2, by0: 0, bz0: -2, bx1: 2, by1: 8, bz1: 2 }); // a tree's box: 8 m tall
    const chain = addChain(r, [m]);
    (r.w.store as ModelStore & { isFoliage?: (rec: ObjectRec) => boolean }).isFoliage = foliage;
    return { r, slot, chain };
  };
  const rows = (r: Rig): number[] => {
    const out: number[] = [];
    for (let i = 0; i < r.w.partLimit; i++) if (((r.a.parts!.tex.shadow[i * 16 + 12] | 0) >> 12) & PART_SWAY_FLAG) out.push(i);
    return out;
  };
  const swayOf = (r: Rig, i: number) => { const o = { rise: 0, height: 0, phase: 0 }; return r.a.parts!.swayOf(i, o) ? o : null; };

  it('scenery foliage: every part is flagged, rise = the part origin\'s height above the entry origin, height = the highest box corner, the phase a hash of the entry\'s place', () => {
    const { r, slot, chain } = scene(() => true);
    // two parts: a trunk at the origin and a crown 5 m up; the object stands 3 m up the world (entry y = 3) and is scaled 1.5
    const rec = makeRec(0x02000500, [chain, chain], { offsets: [[0, 0, 0], [0, 5, 0]] });
    const entry = matrix(40, 3, 70, 1.5);
    expect(r.w.addObject(slot, rec, entry, PART_SCENERY)).toBe(2);
    const flagged = rows(r);
    expect(flagged.length).toBe(2);
    const a = swayOf(r, flagged[0])!, b = swayOf(r, flagged[1])!;
    const rises = [a.rise, b.rise].sort((x, y) => x - y);
    expect(rises).toEqual([0, 7.5]); // 0 and 5 * 1.5
    // the crown's box tops out at (5 + 8) * 1.5 = 19.5 m above the base; quantised to 1/16 m
    expect(a.height).toBe(19.5);
    expect(b.height).toBe(19.5);
    expect(a.phase).toBe(b.phase);
    expect(a.phase).toBe(Math.fround(swayPhase(40, 70)));
  });

  it('only SCENERY sways: a landblock static (flags 0) with leaves and a building are never flagged (World.addObject: flags & PART_SCENERY)', () => {
    const { r, slot, chain } = scene(() => true);
    r.w.addObject(slot, makeRec(1, [chain]), matrix(10, 0, 10), 0);
    expect(rows(r).length).toBe(0);
    r.w.addObject(slot, makeRec(2, [chain]), matrix(30, 0, 10), PART_BUILDING);
    expect(rows(r).length).toBe(0);
    r.w.addObject(slot, makeRec(3, [chain]), matrix(50, 0, 10), PART_SCENERY);
    expect(rows(r).length).toBe(1);
  });

  it('DEFERRED: until the switch first turns on the records are kept aside (no flag, no UV texel written, the texture never grown); activateSway writes them all, and later objects write at once', () => {
    const { r, slot, chain } = scene(() => true, false);
    const p = r.a.parts!;
    const none = scene(() => false, false); // the same objects in a world whose store knows no foliage
    expect(p.swayActive).toBe(false);
    for (const w of [{ r, slot, chain }, none]) { w.r.w.addObject(w.slot, makeRec(1, [w.chain]), matrix(10, 0, 10), PART_SCENERY); w.r.w.addObject(w.slot, makeRec(2, [w.chain]), matrix(30, 0, 10), PART_SCENERY); }
    expect(rows(r).length).toBe(0);
    expect(p.swayPending).toBeGreaterThan(0);
    // nothing reached the UV texture: same rows, same dirty state, no upload, as a world that never heard of sway
    expect(p.uv.rowCount).toBe(none.r.a.parts!.uv.rowCount);
    p.flush(); none.r.a.parts!.flush();
    expect(p.uv.uploadCalls).toBe(none.r.a.parts!.uv.uploadCalls);
    const held = p.swayPending;
    p.activateSway();
    expect(p.swayActive).toBe(true);
    expect(p.swayPending).toBe(0);
    expect(rows(r).length).toBe(held);
    expect(swayOf(r, rows(r)[0])!.height).toBeGreaterThan(0);
    r.w.addObject(slot, makeRec(3, [chain]), matrix(50, 0, 10), PART_SCENERY);
    expect(rows(r).length).toBe(held + 1); // written as it comes from now on
  });

  it('a part released before the switch first turns on leaves no record behind: its reused row starts without one', () => {
    const { r, slot, chain } = scene(() => true, false);
    const p = r.a.parts!;
    r.w.addObject(slot, makeRec(1, [chain]), matrix(10, 0, 10), PART_SCENERY);
    const held = p.swayPending;
    expect(held).toBeGreaterThan(0);
    for (let i = 0; i < r.w.partLimit; i++) p.release(i);
    expect(p.swayPending).toBe(0);
    p.activateSway();
    expect(rows(r).length).toBe(0);
  });

  it('an object the store does not call foliage, or a store with no isFoliage, flags nothing', () => {
    const a = scene(() => false);
    a.r.w.addObject(a.slot, makeRec(1, [a.chain]), matrix(10, 0, 10), PART_SCENERY);
    expect(rows(a.r).length).toBe(0);
    const b = scene(() => true);
    delete (b.r.w.store as { isFoliage?: unknown }).isFoliage;
    b.r.w.addObject(b.slot, makeRec(1, [b.chain]), matrix(10, 0, 10), PART_SCENERY);
    expect(rows(b.r).length).toBe(0);
  });

  it('a part with no box is judged by its sphere (the test stores): height = centre + radius above the base', () => {
    const r = rig();
    const slot = r.w.addBlock(blockId(0, 0));
    const chain = addChain(r, [addMesh(r, [PIPE_MESH_CLIP], { radius: 3 })]);
    r.a.parts!.activateSway();
    (r.w.store as { isFoliage?: unknown }).isFoliage = () => true;
    r.w.addObject(slot, makeRec(1, [chain]), matrix(10, 2, 10), PART_SCENERY);
    const i = rows(r)[0];
    expect(swayOf(r, i)!.height).toBe(3);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------- 4. the shader consumers

describe('the shader consumers: who displaces by partSway', () => {
  const callSites = (src: string): number => (norm(src).match(/rel \+= partSway\(\);/g) ?? []).length;
  const hash = (t: string): string => createHash('sha256').update(t).digest('hex').slice(0, 20);

  // Golden values taken from origin/acgl2 cbfa0f639 (the parent, before any sway code), `programSources({ partsPerRow: 256, surfacesPerRow: 512, multiDraw: true })`: sha256 of the vertex and
  // fragment text, first 20 hex digits. The base programs (what Classic and every switch-off frame draws with) must stay these exact bytes.
  const PARENT: Record<string, [string, string]> = {
    land: ['e7405bc1da5af88a3adf', '364476203b2bf558ab67'], mesh: ['ba39c27ea6bc5c3a3a9b', '1cd1956e59d74b2634bd'], punch: ['199382cd4c1f3d5e9964', '42dc6a2f60f36685da19'],
    shadow: ['3bdec531f3ef010a3c3d', '6dde971817ab7ff680e7'], cell: ['1798519af206cc25cc3a', 'f8506a0803d8a8b1a9d8'], particle: ['9db5afafa5b07b7e1c04', 'a5d3e69d45e64d3b0f80'],
    sky: ['359b4351cd4d8fc3bf56', '4b50250f2e192804c58b'], horizon: ['cdef6d33c22177a74b2b', '1b9865c88692c68a2d15'], marker: ['6698ef10f1fd3e4b9ff1', '9928a0c682f7ae0671b1'],
    skygrad: ['f307d110362b232b20c6', '17f94333d9313c9a51c5'], veil: ['8d23ef38d433ccec3a7b', 'e93e95c0840315462bd9'], veilstars: ['613098d952db626d25c7', 'cc649e4624a08bb7085d'],
    meshMulti: ['f99d0d67d4b01c34196d', '1cd1956e59d74b2634bd'], punchMulti: ['c07e1aaac9fce51acaaf', '42dc6a2f60f36685da19'], cellMulti: ['99dbe778b6f9ac09cf93', 'f8506a0803d8a8b1a9d8'],
  };

  it('CLASSIC RUNS TODAY\'S SHADERS: every base program (vertex and fragment, the gl_DrawID forms too) is byte-identical to origin/acgl2 before V5', () => {
    expect(programs.map((p) => p.name).sort()).toEqual(Object.keys(PARENT).sort());
    for (const p of programs) expect([hash(p.vertex), hash(p.fragment)], p.name).toEqual(PARENT[p.name]);
  });

  it('no base program mentions the sway: no partSway, no g_partY, no sway record read', () => {
    for (const p of programs) expect(p.vertex, p.name).not.toMatch(/partSway|g_partY|swayCore/);
  });

  it('the sway variants (mesh, its gl_DrawID form and the shadow caster) displace the camera-relative position ONCE, before the position is projected', () => {
    for (const name of ['meshSway', 'meshMultiSway']) {
      const v = norm(swayByName(name).vertex);
      expect(callSites(v), name).toBe(1);
      expect(v, name).toMatch(/vec3 rel = partToCameraRel\(a_pos, a_normal, n\); rel \+= partSway\(\);[^}]*gl_Position = u_viewProj \* vec4\(rel, 1\.0\);/);
      expect(v, name).toContain('v_sh = shadowCoord(rel, n);'); // the receiver samples the map at the displaced position
    }
    const s = norm(swayByName('shadowSway').vertex);
    expect(callSites(s)).toBe(1);
    expect(s).toMatch(/vec3 rel = partToCameraRel\(a_pos, a_normal, n\); rel \+= partSway\(\);[^}]*gl_Position = u_lightVP \* vec4\(rel, 1\.0\);/);
  });

  it('the variants are the base program plus the sway and nothing else: removing the sway lines gives the base text back', () => {
    const strip = (t: string): string => t.replace(/uniform sampler2D u_partUv;\n(?=vec3 swayCore|vec3 partSway)/, '');
    for (const [variant, base] of [['meshSway', 'mesh'], ['meshMultiSway', 'meshMulti'], ['shadowSway', 'shadow']] as const) {
      const v = swayByName(variant), b = byName(base);
      expect(v.fragment, variant).toBe(b.fragment);
      expect(callSites(v.vertex), variant).toBe(1);
      expect(norm(v.vertex).length, variant).toBeGreaterThan(norm(b.vertex).length);
      expect(strip(v.vertex), variant).toContain('g_partY = w.y - r1.w;');
    }
  });

  it('the shadow caster has no gl_DrawID variant today; if one is added it must have a sway form too (this fails then, naming the variant)', () => {
    const multi = programs.filter((p) => p.vertex.includes('gl_DrawID')).map((p) => p.name);
    expect(multi).toEqual(['meshMulti', 'punchMulti', 'cellMulti']);
    expect(swayPrograms.map((p) => p.name).sort()).toEqual(['meshMultiSway', 'meshSway', 'shadowSway']);
  });

  it('u_partUv is declared exactly once per program: by partUvFetch in the mesh programs, by the sway function in the shadow caster', () => {
    for (const name of ['mesh', 'meshMulti', 'shadow', 'cell', 'cellMulti']) expect((byName(name).vertex.match(/uniform sampler2D u_partUv;/g) ?? []).length, name).toBe(Number(name !== 'shadow'));
    for (const name of ['meshSway', 'meshMultiSway', 'shadowSway']) expect((swayByName(name).vertex.match(/uniform sampler2D u_partUv;/g) ?? []).length, name).toBe(1);
    expect(partSwayFetch(P, true)).toContain('uniform sampler2D u_partUv;');
    expect(partSwayFetch(P, false)).not.toContain('uniform sampler2D');
  });

  it('partSway reads the record where the loader wrote it: the texel-3 sway bit (21) and the UV texel\'s zw; the root band is an early-out before the sines', () => {
    const t = norm(partSwayFetch(P, false));
    expect(t).not.toContain('u_look'); // the variant is bound only while the switch is on: no per-vertex switch test
    expect(t).toContain('if (((int(g_partMeta.x + 0.5) >> 21) & 1) == 0) return vec3(0.0);');
    expect(t).toContain('texelFetch(u_partUv, ivec2(g_part % 1024, g_part / 1024), 0)');
    expect(t).toContain('float h = g_partY + rise; if (h < 0.10 * height) return vec3(0.0);');
    expect(t.indexOf('if (h < 0.10 * height)')).toBeLessThan(t.indexOf('return swayCore(')); // the early-out precedes the sines
    expect(t).toContain('return swayCore(h, height, s.w, u_fogParams.w);'); // the clock is Frame.fogParams.w = FrameInput.timeSec
    expect(PART_SWAY_FLAG).toBe(1 << (21 - 12)); // bit 21 of x is bit 9 of the hi field
  });

  it('the UV scroll flag test is today\'s text (a sway-only row has zero velocity in its texel, so reading it scrolls nothing)', () => {
    for (const name of ['mesh', 'cell']) expect(norm(byName(name).vertex)).toContain('if ((int(g_partMeta.x + 0.5) >> 20) == 0) return vec2(0.0);');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------- 5. the frame

describe('the Frame block carries the switch', () => {
  const base = {
    view: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), proj: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    sunDir: [0, 1, 0], sunColor: [1, 1, 1], ambient: [0.1, 0.2, 0.3], objectAmbientScale: 1, fog: null, outputSrgb: true, time: 12.5,
  };
  it('look.w is float 43; on writes 1; omitted and false write the same block as before the feature existed (0); nothing else moves', () => {
    expect(FRAME_OFFSET.sway).toBe(43);
    expect(FRAME_FLOATS).toBe(44);
    const a = new Float32Array(FRAME_FLOATS), b = new Float32Array(FRAME_FLOATS), c = new Float32Array(FRAME_FLOATS);
    packFrame(a, base); packFrame(b, { ...base, sway: false }); packFrame(c, { ...base, sway: true });
    expect([...a]).toEqual([...b]);
    expect(a[43]).toBe(0);
    expect(c[43]).toBe(1);
    // slot map of the Frame look vec4 (floats 40..43): x hemi (E4), y E5 HDR ceiling, z E14 haze, w V5 sway. Sway writes ONLY float 43: 40..42 are the other features' slots.
    for (const i of [40, 41, 42]) expect(c[i], `float ${i}`).toBe(a[i]);
    expect(FRAME_OFFSET.sway).toBeGreaterThan(40 + 2);
    expect(FRAME_OFFSET.sway).toBe(FRAME_FLOATS - 1);
    expect(FRAME_OFFSET.hemi).toBe(40); // untouched by sway
    expect([...c].filter((v, i) => v !== a[i]).length).toBe(1);
    expect(c[FRAME_OFFSET.time]).toBe(12.5); // the clock the shader reads rides the same block
  });

  const floats = (r: Rig): Float32Array => { const b = r.fake.bufferBytes(r.a.ubos!.frameBuffer)!; return new Float32Array(b.buffer, b.byteOffset, FRAME_BYTES / 4); };
  it('Acgl2.beginFrame: FrameInput.sway reaches the uploaded block (look.w), and FrameInput.timeSec the clock; omitted is off', () => {
    const r = rig();
    r.a.beginFrame({ ...frame([0, 0, 0]), sway: true, timeSec: 3.25 });
    expect(floats(r)[FRAME_OFFSET.sway]).toBe(1);
    expect(floats(r)[FRAME_OFFSET.time]).toBe(3.25);
    r.a.beginFrame(frame([0, 0, 0]));
    expect(floats(r)[FRAME_OFFSET.sway]).toBe(0);
  });

  it('the REAL path: the host\'s record -> FrameInputBuilder -> Acgl2.beginFrame -> Frame.look.w (remove any link and this fails)', () => {
    const record = createFoliageRecord();
    const b = new FrameInputBuilder({ camera: cameraRecordOf(), foliage: record, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1, timeSec: () => 42.5 });
    const r = rig();
    const host = new FoliageHost({ record });
    host.frame({ effects: { foliage: true } } as never);
    const input = b.build(true);
    expect(input.sway).toBe(true);
    r.a.beginFrame({ ...frame([0, 0, 0]), sway: input.sway, timeSec: input.timeSec });
    expect(floats(r)[FRAME_OFFSET.sway]).toBe(1);
    expect(floats(r)[FRAME_OFFSET.time]).toBe(42.5);
    host.endFrame();
    expect(b.build(true).sway).toBe(false);
  });

  const offRun = (withRecords: boolean) => {
    const r = rig();
    const slot = r.w.addBlock(blockId(0, 0));
    const m = addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP], { radius: 6 });
    const chain = addChain(r, [m]);
    (r.w.store as { isFoliage?: unknown }).isFoliage = () => withRecords;
    for (let k = 0; k < 4; k++) r.w.addObject(slot, makeRec(0x02000500 + k, [chain]), matrix(20 + k * 5, 0, 50), PART_SCENERY);
    const target = { framebuffer: null, width: 640, height: 480 } as never;
    const draw = (): void => { r.a.beginFrame({ ...frame([20, 5, 30]), timeSec: 7.5 }); r.a.drawOpaque(target); r.a.drawAlpha(target); };
    const first = r.fake.log.length;
    draw(); // the FIRST frame too: nothing of the sway was written at load, so even the load's upload is the same
    const firstCalls = r.fake.since(first).map((c) => JSON.stringify([c.name, c.args]));
    const from = r.fake.log.length;
    draw();
    return { r, firstCalls, calls: r.fake.since(from).map((c) => JSON.stringify([c.name, c.args])), block: [...floats(r)] };
  };

  it('OFF = TODAY on the real frame path: a world whose scenery has leaves, loaded and drawn with the switch never on, issues the same GL calls as a world with no leaves (from the very first frame: no uv upload, no growth) and the same Frame block', () => {
    const off = offRun(false), on = offRun(true);
    expect(on.firstCalls).toEqual(off.firstCalls);
    expect(on.calls).toEqual(off.calls);
    expect(on.block).toEqual(off.block);
    expect(on.calls.length).toBeGreaterThan(10); // a real frame, not an empty comparison
    expect(on.r.a.parts!.uv.rowCount).toBe(off.r.a.parts!.uv.rowCount);
    expect(on.r.a.parts!.uv.uploadCalls).toBe(off.r.a.parts!.uv.uploadCalls);
    expect(on.r.a.parts!.swayPending).toBeGreaterThan(0); // the records ARE kept (the test is not comparing two empty worlds)
    expect(on.r.a.parts!.swayActive).toBe(false);
  });

  const handles = (r: Rig, names: string[]): Array<unknown> => names.map((n) => r.a.programs!.programs.get(n)?.handle);
  const usedPrograms = (r: Rig, from: number): Set<unknown> => new Set(r.fake.since(from).filter((c) => c.name === 'useProgram').map((c) => c.args[0]));
  /** The programs a draw call actually ran with (the program current at each draw*), not merely every program touched (the shadow pass sets uniforms on all the receiver programs). */
  const drawnWith = (r: Rig, from: number): Set<unknown> => {
    const out = new Set<unknown>();
    let cur: unknown = null;
    for (const c of r.fake.since(from)) { if (c.name === 'useProgram') cur = c.args[0]; else if (/^draw/.test(c.name)) out.add(cur); }
    return out;
  };

  it('the caster pass sets u_lightVP on the program it draws with: the sway variant while the switch is on (a variant without the light matrix would draw every crown\'s shadow from the wrong place)', () => {
    const r = rig();
    r.a.beginFrame({ ...frame([0, 0, 0]), sway: true });
    const sp = new ShadowPass(r.fake.gl, r.a.cache, r.a.programs!);
    const [shadowS, shadow] = handles(r, ['shadowSway', 'shadow']);
    expect(shadowS).toBeDefined();
    sp.setSway(true);
    let from = r.fake.log.length;
    sp.applyLight();
    expect(usedPrograms(r, from)).toEqual(new Set([shadowS]));
    sp.setSway(false);
    from = r.fake.log.length;
    sp.applyLight();
    expect(usedPrograms(r, from)).toEqual(new Set([shadow]));
    // the receivers: the sway mesh variants take the shadow-map uniforms like the base mesh programs (setSway resets the applied state, so a variant compiled later is not skipped)
    sp.setSway(true);
    from = r.fake.log.length;
    (sp as unknown as { enter(on: boolean): void }).enter(true);
    const got = usedPrograms(r, from);
    expect(got.has(handles(r, ['meshSway'])[0]), 'meshSway receives the shadow uniforms').toBe(true);
    expect(got.has(handles(r, ['mesh'])[0]), 'mesh still does').toBe(true);
  });

  it('the gl_DrawID forms: the standard pipeline table holds meshMultiSway for every mesh pipeline while on and meshMulti while off (the test rig has no multidraw, so the table is built from named stand-in programs)', () => {
    const r = rig();
    const names = ['land', 'mesh', 'punch', 'shadow', 'cell', 'meshMulti', 'punchMulti', 'cellMulti', 'meshSway', 'meshMultiSway', 'shadowSway'];
    const map = new Map(names.map((n) => [n, { name: n, handle: { n } }]));
    const stub = { programs: map, get: (n: string) => map.get(n)! } as unknown as ProgramSet;
    const on = makeStandardPipelines(r.fake.gl, stub, true), off = makeStandardPipelines(r.fake.gl, stub, false);
    const meshPipes = [0, 1, 2, 6, 7, 8, 9]; // PIPE_MESH_OPAQUE, _CLIP, _ALPHA, _ALPHA_ADD, _ADD_ONE, _INVALPHA, _INVALPHA_ADD
    for (const k of meshPipes) {
      expect((off[k].programMulti as unknown as { name: string }).name, `off ${k}`).toBe('meshMulti');
      expect((on[k].programMulti as unknown as { name: string }).name, `on ${k}`).toBe('meshMultiSway');
      expect((on[k].program as unknown as { name: string }).name, `on ${k}`).toBe('meshSway');
    }
    expect((on[PIPE_SHADOW].program as unknown as { name: string }).name).toBe('shadowSway');
    expect((off[PIPE_SHADOW].program as unknown as { name: string }).name).toBe('shadow');
    for (const k of [3, 5]) expect((on[k].programMulti as unknown as { name: string }).name, `punch ${k}`).toBe('punchMulti'); // PIPE_PUNCH, PIPE_PUNCH_MARK: never a sway variant
  });

  it('Classic never compiles or binds a sway program: only today\'s programs are compiled, and every mesh and caster pipeline holds them', () => {
    const { r } = offRun(true);
    expect(r.fake.shaderSources().some((t) => /partSway/.test(t))).toBe(false);
    expect(r.a.programs!.programs.has('meshSway')).toBe(false);
    const pl = r.a.standardPipelines()!;
    const [mesh, shadow] = handles(r, ['mesh', 'shadow']);
    expect(pl[PIPE_MESH_OPAQUE].program.handle).toBe(mesh);
    expect(pl[PIPE_MESH_CLIP].program.handle).toBe(mesh);
    expect(pl[PIPE_SHADOW].program.handle).toBe(shadow);
  });

  it('the first frame with the switch on writes the records and compiles the sway variants; while on, the mesh and caster pipelines hold them; off again returns to today\'s programs, and neither change compiles twice', () => {
    const { r } = offRun(true);
    const p = r.a.parts!;
    const target = { framebuffer: null, width: 640, height: 480 } as never;
    const draw = (sway: boolean): void => { r.a.beginFrame({ ...frame([20, 5, 30]), timeSec: 7.5, sway }); r.a.drawOpaque(target); r.a.drawAlpha(target); };
    const nSrc = r.fake.shaderSources().length;
    const fromFirst = r.fake.log.length;
    draw(true);
    const usedFirst = drawnWith(r, fromFirst);
    expect(p.swayActive).toBe(true);
    expect(p.swayPending).toBe(0);
    expect(r.fake.shaderSources().length).toBe(nSrc + 4); // meshSway and shadowSway: a vertex and a fragment shader each
    const pl = r.a.standardPipelines()!;
    const [meshS, shadowS, mesh, shadow] = handles(r, ['meshSway', 'shadowSway', 'mesh', 'shadow']);
    expect(meshS).toBeDefined();
    for (const k of [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP]) expect(pl[k].program.handle).toBe(meshS);
    expect(pl[PIPE_SHADOW].program.handle).toBe(shadowS);
    expect(usedFirst.has(meshS)).toBe(true);
    expect(usedFirst.has(mesh)).toBe(false);
    // the draws in the frame that switches (a program change is always a useProgram, whatever the cache kept from the frame before)
    let from = r.fake.log.length;
    draw(false);
    const plOff = r.a.standardPipelines()!;
    expect(plOff[PIPE_MESH_OPAQUE].program.handle).toBe(mesh);
    expect(plOff[PIPE_SHADOW].program.handle).toBe(shadow);
    const usedOff = drawnWith(r, from);
    expect(usedOff.has(mesh)).toBe(true);
    expect(usedOff.has(meshS)).toBe(false);
    from = r.fake.log.length;
    draw(true);
    const usedOn = drawnWith(r, from);
    expect(usedOn.has(meshS)).toBe(true);
    expect(usedOn.has(mesh)).toBe(false);
    expect(r.fake.shaderSources().length).toBe(nSrc + 4); // on again: the variants already exist
    expect(r.a.standardPipelines()![PIPE_MESH_OPAQUE].program.handle).toBe(meshS);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------- 6. the host

describe('the host: the switch rule and the install', () => {
  it('FoliageHost follows the foliage effect and clears after the frame', () => {
    const record = createFoliageRecord();
    const h = new FoliageHost({ record });
    h.frame({ effects: { foliage: true } } as never); expect(record.on).toBe(true);
    h.frame({ effects: { foliage: false } } as never); expect(record.on).toBe(false);
    h.frame({ effects: { foliage: true } } as never); h.endFrame(); expect(record.on).toBe(false);
  });
  it('the frame input carries the record as FrameInput.sway', () => {
    const record = createFoliageRecord();
    const b = new FrameInputBuilder({ camera: cameraRecordOf(), foliage: record, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 });
    record.on = true; expect(b.build(true).sway).toBe(true);
    record.on = false; expect(b.build(true).sway).toBe(false);
  });

  /** Install on a stub controller, run ONE frame through the scene host's frame hook, and read the record inside the draw and after it. */
  const frameWith = (foliage: boolean): { during: boolean; input: boolean | undefined; after: boolean; info: unknown } => {
    const host = { frameHook: null, frameShed: null } as GfxSceneHost;
    const effects = { ...NO_EFFECTS, foliage };
    const state: GfxState = { chosen: 'low', active: 'low', effects, chosenEffects: effects };
    const controller: GfxController = { get: () => state, subscribe: () => () => {}, setPreset: () => {}, setEffects: () => {}, shed: () => false, restore: () => false };
    const bag: Record<string, unknown> = {};
    const inst = installEnhancedGraphics({ sceneManager: host, controller, env: { ...NULL_ENV }, features: [installFoliage], debugBag: bag });
    try {
      const builder = new FrameInputBuilder({ camera: cameraRecordOf(), degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 }); // the SHARED records
      let during = false, input: boolean | undefined;
      expect(host.frameHook, 'a non-classic state attaches the frame hook').not.toBeNull();
      host.frameHook!({} as WorldCanvas, () => { during = foliageRecord.on; input = builder.build(true).sway; });
      return { during, input, after: foliageRecord.on, info: (bag[GFX_DEBUG_TOOLS] as GfxDebugTools).info().foliage };
    } finally { inst.uninstall(); foliageRecord.on = false; }
  };
  it('GFX_FEATURES contains installFoliage (identity, not just the length)', () => { expect(GFX_FEATURES).toContain(installFoliage); });
  it('effects.foliage on: the record is on during the draw, FrameInput.sway carries it, and the frame clears it', () => {
    expect(frameWith(true)).toEqual({ during: true, input: true, after: false, info: { on: false } });
  });
  it('effects.foliage off (Classic is NO_EFFECTS): off during the draw', () => {
    expect(frameWith(false).during).toBe(false);
    expect(frameWith(false).input).toBe(false);
    expect(NO_EFFECTS.foliage).toBe(false);
  });
});
