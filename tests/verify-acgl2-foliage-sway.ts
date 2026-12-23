/**
 * acgl2 foliage wind sway (V5, docs/acgl2-dropped-enhanced.md): vertex-shader sway on scenery vegetation, on while the `foliage` effect is. Each link of the path is pinned, so a link that
 * goes missing fails here and not only in a screenshot:
 *   1. the GLSL `swayCore` evaluated NUMERICALLY against golden values worked by hand from the design (roots exactly planted, tip travel, the 10000 s wrap, growth with height);
 *   2. the per-part record (`PartMatrices.setSway` / `swayOf`): flag and packed values survive a re-pose, a fade write and a release, and never disturb the UV velocity next to them;
 *   3. the LOADER consumer: `World.addObject` writes the record for a landscape object the store calls foliage, from the real entry matrix (rise and height measured in the world), and for nothing else;
 *   4. the SHADER consumers: the mesh program, its gl_DrawID variant and the shadow caster program each call `partSway` once on the camera-relative position (so a shadow cannot detach), nothing else does;
 *   5. the FRAME: the Frame block carries NOTHING for the sway (it is selected by program); the host's record reaches `FrameInput.sway`, which `Acgl2.beginFrame` turns into a program choice
 *      by V4's mechanism (own ProgramSet, the first frame draws without, a link failure turns it off); a frame with the switch off draws exactly what a world with no sway records draws;
 *   6. the host: the `foliage` effect decides, the install registers the hook.
 * The allocation claim lives in its own file (tests/verify-acgl2-foliage-sway-alloc.ts).
 */
import { describe, expect, it } from 'vitest';
import { FRAME_BYTES, FRAME_FLOATS, FRAME_OFFSET, packFrame } from '../packages/acgl2/src/gl/Ubo.js';
import { PART_SWAY_FLAG, PART_UV_FLAG, SWAY_Q_MAX, packSwayZ, swayPhase, unpackSwayZ } from '../packages/acgl2/src/gl/DataTextures.js';
import { GLSL_SWAY_CORE, SWAY_ROOT_FRACTION, SWAY_TIP_K, SWAY_TIP_MAX, partSwayFetch } from '../packages/acgl2/src/shaders/common.js';
import { createHash } from 'node:crypto';
import { preMoonBoxSky } from './_harness/preMoonBoxSky.ts';
import { preSharedLandFragment } from './_harness/preSharedLandFragment.ts';
import { fadeProgramSources, programSources, swayProgramSources } from '../packages/acgl2/src/shaders/index.js';
import { ShadowPass } from '../packages/acgl2/src/draw/ShadowPass.js';
import { makeStandardPipelines } from '../packages/acgl2/src/draw/Pipelines.js';
import type { ProgramSet } from '../packages/acgl2/src/gl/ProgramSet.js';
import { ModelLib, PIPE_MESH_CLIP, PIPE_MESH_OPAQUE, PIPE_SHADOW, type ModelStore, type ObjectRec } from '../packages/acgl2/src/index.js';
import type { FakeGlOptions } from './_harness/acgl2FakeGl.ts';
import { PART_BUILDING, PART_SCENERY } from '../packages/acgl2/src/world/PartFlags.js';
import { PASS_CLIP_A2C } from '../packages/acgl2/src/shaders/common.js';
import { createFoliageRecord, foliageRecord } from '../packages/world-geom/src/records/foliage.js';
import { GFX_DEBUG_TOOLS, GFX_FEATURES, installEnhancedGraphics, type GfxDebugTools, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS, type GfxController, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { NULL_ENV } from '../packages/renderer/src/dreamweave/gfx/env.js';
import type { WorldCanvas } from '../packages/renderer/src/scene/WorldCanvas.ts';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';
import { FoliageHost, installFoliage } from '../packages/renderer/src/dreamweave/acgl2/foliageHost.ts';
import { cameraRecordOf } from './_harness/cameraRecordOf.ts';
import { preDistanceFog } from './_harness/preDistanceFog.ts';
import { preHighlight } from './_harness/preHighlight.ts';
import { preMpaDepthCut } from './_harness/preMpaDepthCut.ts';
import { glslFunction } from './_harness/glslEval.ts';
import { addChain, addMesh, blockId, frame, makeRec, matrix, rig, type Rig } from './_harness/acgl2WorldRig.ts';
import { preSoftShadow } from './_harness/preSoftShadow.ts';

const norm = (s: string): string => s.replace(/\s+/g, ' ');
const P = { partsPerRow: 256, surfacesPerRow: 512 };
const programs = programSources({ ...P, multiDraw: true });
const byName = (n: string) => programs.find((p) => p.name === n)!;
const ALL_SWAY = { single: true, multi: true, fadeSingle: true, fadeMulti: true } as const;
const swayPrograms = swayProgramSources(P, ALL_SWAY);
const fadePrograms = fadeProgramSources(P, true, true);
const fadeByName = (n: string) => fadePrograms.find((p) => p.name === n)!;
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

  // Golden values for the base programs, `programSources({ partsPerRow: 256, surfacesPerRow: 512, multiDraw: true })`: sha256 of the vertex and fragment text, first 20 hex digits.
  // Re-derived for batch B (E5 and E14 changed the base program text again): computed from the batch B tip with ONLY V5's shader hunks reverted (git diff 2d851d1fe 3b6e21d54 -- packages/acgl2/src/shaders,
  // reverse-applied in a scratch worktree, conflicts hand-resolved to drop only the sway parameter, partSwayFetch, the sway program names and swayProgramSources), so the pin still means "V5 changed nothing in the base programs".
  const PARENT: Record<string, [string, string]> = {
    land: ['5c503aa4d6c3e7095e31', '5768dde711849af7eea9'], mesh: ['b28d797a4a4cb7d51162', 'f19b83b9937f575a3353'], punch: ['199382cd4c1f3d5e9964', '42dc6a2f60f36685da19'],
    shadow: ['3bdec531f3ef010a3c3d', '6dde971817ab7ff680e7'], cell: ['7589f563ad8b0dbbd2e4', 'bd9a838c2c631052b0d0'], particle: ['9db5afafa5b07b7e1c04', '3fbff7adba29f7a71a67'],
    sky: ['359b4351cd4d8fc3bf56', '4b50250f2e192804c58b'], horizon: ['cdef6d33c22177a74b2b', '1b9865c88692c68a2d15'], marker: ['6698ef10f1fd3e4b9ff1', '9928a0c682f7ae0671b1'],
    contact: ['f59d27daa2029ecf96ec', 'a03ca70fecf763bc6eb0'], skygrad: ['f307d110362b232b20c6', '17f94333d9313c9a51c5'], veil: ['8d23ef38d433ccec3a7b', 'e93e95c0840315462bd9'],
    veilstars: ['613098d952db626d25c7', 'cc649e4624a08bb7085d'], meshMulti: ['a29b238f6e1a15fba3a8', 'f19b83b9937f575a3353'], punchMulti: ['c07e1aaac9fce51acaaf', '42dc6a2f60f36685da19'],
    cellMulti: ['182fa09e4020bd051045', 'bd9a838c2c631052b0d0'],
  };

  it('CLASSIC RUNS TODAY\'S SHADERS: every base program (vertex and fragment, the gl_DrawID forms too) is byte-identical to origin/acgl2 before V5', () => {
    expect(programs.map((p) => p.name).sort()).toEqual(Object.keys(PARENT).sort());
    // sky: the moon box (PR #861) changed its fragment on purpose; the pin compares the fragment with those edits undone, so any other sky change still fails
    // land: the grass placement PR moved the cell-layer decode into shared GLSL (land.ts GLSL_LAND_LAYER_DECODE); same rule, tests/_harness/preSharedLandFragment.ts
    // every program also has the hover highlight PR's edits (tests/_harness/preHighlight.ts) and then the distance-rule fog PR's edits undone first (tests/_harness/preDistanceFog.ts)
    for (const p of programs) { const frag = preDistanceFog(preHighlight(preMpaDepthCut(preSoftShadow(p.fragment)))); expect([hash(preDistanceFog(preHighlight(preMpaDepthCut(p.vertex)))), hash(p.name === 'sky' ? preMoonBoxSky(frag) : p.name === 'land' ? preSharedLandFragment(frag) : frag)], p.name).toEqual(PARENT[p.name]); }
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
    // the same against V4's fade variants: the fade+sway program is the fade program plus the sway, so a fading foliage part keeps swaying and keeps fading
    for (const [variant, base] of [['meshFadeSway', 'meshFade'], ['meshMultiFadeSway', 'meshMultiFade']] as const) {
      const v = swayByName(variant), b = fadeByName(base);
      expect(v.fragment, variant).toBe(b.fragment);
      expect(callSites(v.vertex), variant).toBe(1);
      expect(callSites(b.vertex), `${base} (V4's, no sway)`).toBe(0);
      expect(b.vertex, base).not.toMatch(/partSway|g_partY|swayCore/);
      expect(v.vertex, variant).toContain('drawSlot()'); // V4's masked slot read survives
      expect(v.fragment, variant).toContain('detailFadeDiscard');
      expect(strip(v.vertex), variant).toContain('g_partY = w.y - r1.w;');
    }
  });

  it('the shadow caster has no gl_DrawID variant today; if one is added it must have a sway form too (this fails then, naming the variant)', () => {
    const multi = programs.filter((p) => p.vertex.includes('gl_DrawID')).map((p) => p.name);
    expect(multi).toEqual(['meshMulti', 'punchMulti', 'cellMulti']);
    expect(swayPrograms.map((p) => p.name).sort()).toEqual(['meshFadeSway', 'meshMultiFadeSway', 'meshMultiSway', 'meshSway', 'shadowSway']);
    expect(swayProgramSources(P, {}).length).toBe(0); // each group is built only when asked for
    expect(swayProgramSources(P, { single: true }).map((p) => p.name)).toEqual(['meshSway', 'shadowSway']);
  });

  it('u_partUv is declared exactly once per program: by partUvFetch in the mesh programs, by the sway function in the shadow caster', () => {
    for (const name of ['mesh', 'meshMulti', 'shadow', 'cell', 'cellMulti']) expect((byName(name).vertex.match(/uniform sampler2D u_partUv;/g) ?? []).length, name).toBe(Number(name !== 'shadow'));
    for (const name of ['meshSway', 'meshMultiSway', 'shadowSway', 'meshFadeSway', 'meshMultiFadeSway']) expect((swayByName(name).vertex.match(/uniform sampler2D u_partUv;/g) ?? []).length, name).toBe(1);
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

/** A rig whose landscape holds `n` scenery objects with leaves (flagged foliage when `withRecords`), the way World.addObject places them. */
function foliageScene(withRecords: boolean, fakeOpts: FakeGlOptions = {}, n = 4): Rig {
  const r = rig({}, fakeOpts);
  const slot = r.w.addBlock(blockId(0, 0));
  const m = addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP], { radius: 6 });
  const chain = addChain(r, [m]);
  (r.w.store as { isFoliage?: unknown }).isFoliage = () => withRecords;
  for (let k = 0; k < n; k++) r.w.addObject(slot, makeRec(0x02000500 + k, [chain]), matrix(20 + k * 5, 0, 50), PART_SCENERY);
  return r;
}
const TARGET = { framebuffer: null, width: 640, height: 480 } as never;
/** One frame the way the host runs it. */
function drawFrame(r: Rig, over: Record<string, unknown> = {}): void { r.a.beginFrame({ ...frame([20, 5, 30]), timeSec: 7.5, ...over }); r.a.drawOpaque(TARGET); r.a.drawAlpha(TARGET); }
const swaySet = (r: Rig): ProgramSet | null => (r.a as unknown as { swaySet: ProgramSet | null }).swaySet;
const swayHandle = (r: Rig, name: string): unknown => swaySet(r)?.programs.get(name)?.handle;
const baseHandle = (r: Rig, name: string): unknown => r.a.programs!.programs.get(name)?.handle;
const flaggedRows = (r: Rig): number[] => {
  const out: number[] = [];
  for (let i = 0; i < r.w.partLimit; i++) if (((r.a.parts!.tex.shadow[i * 16 + 12] | 0) >> 12) & PART_SWAY_FLAG) out.push(i);
  return out;
};
/** The programs a draw call actually ran with (the program current at each draw*), not merely every program touched (the shadow pass sets uniforms on all the receiver programs). */
const drawnWith = (r: Rig, from: number): Set<unknown> => {
  const out = new Set<unknown>();
  let cur: unknown = null;
  for (const c of r.fake.since(from)) { if (c.name === 'useProgram') cur = c.args[0]; else if (/^draw/.test(c.name)) out.add(cur); }
  return out;
};
const usedPrograms = (r: Rig, from: number): Set<unknown> => new Set(r.fake.since(from).filter((c) => c.name === 'useProgram').map((c) => c.args[0]));

describe('the Frame block carries nothing for the sway: the sway is selected by program', () => {
  const base = {
    view: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), proj: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    sunDir: [0, 1, 0], sunColor: [1, 1, 1], ambient: [0.1, 0.2, 0.3], objectAmbientScale: 1, fog: null, outputSrgb: true, time: 12.5,
  };
  it('FRAME_OFFSET has no sway slot, a `sway` field handed to packFrame changes no float, and no two features share a Frame float (the look vec4 keeps its slots for the other features)', () => {
    expect('sway' in FRAME_OFFSET).toBe(false);
    expect(FRAME_FLOATS).toBe(56);
    const a = new Float32Array(FRAME_FLOATS), c = new Float32Array(FRAME_FLOATS);
    packFrame(a, base); packFrame(c, { ...base, sway: true } as never);
    expect([...c]).toEqual([...a]);
    const offsets = Object.values(FRAME_OFFSET);
    expect(new Set(offsets).size).toBe(offsets.length);
    expect(FRAME_OFFSET.hemi).toBe(40);
    expect(c[FRAME_OFFSET.time]).toBe(12.5); // the clock the shader reads rides the same block
  });

  const floats = (r: Rig): Float32Array => { const b = r.fake.bufferBytes(r.a.ubos!.frameBuffer)!; return new Float32Array(b.buffer, b.byteOffset, FRAME_BYTES / 4); };
  it('Acgl2.beginFrame: FrameInput.sway leaves the uploaded block exactly as it was, and FrameInput.timeSec is the clock', () => {
    const r = rig();
    r.a.beginFrame({ ...frame([0, 0, 0]), timeSec: 3.25 });
    const off = [...floats(r)];
    r.a.beginFrame({ ...frame([0, 0, 0]), sway: true, timeSec: 3.25 });
    expect([...floats(r)]).toEqual(off);
    expect(floats(r)[FRAME_OFFSET.time]).toBe(3.25);
  });

  it('the REAL path: the host\'s record -> FrameInputBuilder -> Acgl2.beginFrame -> the sway programs in the pipeline table (remove any link and this fails), and back to today\'s when the record clears', () => {
    const record = createFoliageRecord();
    const b = new FrameInputBuilder({ camera: cameraRecordOf(), foliage: record, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1, timeSec: () => 42.5 });
    const r = foliageScene(true);
    const host = new FoliageHost({ record });
    host.frame({ effects: { foliage: true } } as never);
    const input = b.build(true);
    expect(input.sway).toBe(true);
    for (let k = 0; k < 2; k++) r.a.beginFrame({ ...frame([0, 0, 0]), sway: input.sway, timeSec: input.timeSec }); // the asking frame, then the frame the links resolve at
    expect(floats(r)[FRAME_OFFSET.time]).toBe(42.5);
    expect(r.a.standardPipelines()![PIPE_MESH_OPAQUE].program.handle).toBe(swayHandle(r, 'meshSway'));
    host.endFrame();
    expect(b.build(true).sway).toBe(false);
    r.a.beginFrame({ ...frame([0, 0, 0]), sway: b.build(true).sway });
    expect(r.a.standardPipelines()![PIPE_MESH_OPAQUE].program.handle).toBe(baseHandle(r, 'mesh'));
  });

  it('the A2C clip pipeline is built over the SWAY table: with foliage on (sway and foliageA2c) the world list draws clip surfaces with meshSway at u_pass 3, and with the sway off it draws the plain mesh program (the A2C table is keyed to the table it was derived from)', () => {
    const r = foliageScene(true);
    const target = { framebuffer: null, width: 64, height: 64, samples: 4 };
    const worldTable = (): readonly { program: { handle: unknown }; pass: number; alphaToCoverage?: boolean }[] => (r.a as unknown as { worldPipelines(std: unknown, t: unknown): never }).worldPipelines(r.a.standardPipelines(), target);
    for (let k = 0; k < 2; k++) r.a.beginFrame({ ...frame([0, 0, 0]), sway: true, foliageA2c: true }); // the asking frame, then the frame the links resolve at
    const on = worldTable();
    expect(on[PIPE_MESH_CLIP].program.handle).toBe(swayHandle(r, 'meshSway'));
    expect(on[PIPE_MESH_CLIP].pass).toBe(PASS_CLIP_A2C);
    expect(on[PIPE_MESH_CLIP].alphaToCoverage).toBe(true);
    r.a.beginFrame({ ...frame([0, 0, 0]), sway: false, foliageA2c: true });
    const off = worldTable();
    expect(off[PIPE_MESH_CLIP].program.handle).toBe(baseHandle(r, 'mesh'));
    expect(off[PIPE_MESH_CLIP].pass).toBe(PASS_CLIP_A2C);
    expect(off[PIPE_MESH_CLIP].alphaToCoverage).toBe(true);
  });

  const offRun = (withRecords: boolean) => {
    const r = foliageScene(withRecords);
    const first = r.fake.log.length;
    drawFrame(r); // the FIRST frame too: nothing of the sway was written at load, so even the load's upload is the same
    const firstCalls = r.fake.since(first).map((c) => JSON.stringify([c.name, c.args]));
    const from = r.fake.log.length;
    drawFrame(r);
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

  it('the caster pass sets u_lightVP on the program it draws with: the sway variant while the set is handed to it (a variant without the light matrix would draw every crown\'s shadow from the wrong place)', () => {
    const r = foliageScene(true);
    drawFrame(r, { sway: true }); drawFrame(r, { sway: true });
    const set = swaySet(r)!;
    expect(set).not.toBeNull();
    const sp = new ShadowPass(r.fake.gl, r.a.cache, r.a.programs!);
    const shadowS = swayHandle(r, 'shadowSway'), shadow = baseHandle(r, 'shadow');
    expect(shadowS).toBeDefined();
    sp.setSwayPrograms(set);
    let from = r.fake.log.length;
    sp.applyLight();
    expect(usedPrograms(r, from)).toEqual(new Set([shadowS]));
    sp.setSwayPrograms(null);
    from = r.fake.log.length;
    sp.applyLight();
    expect(usedPrograms(r, from)).toEqual(new Set([shadow]));
    // the receivers: the sway mesh variants take the shadow-map uniforms like the base mesh programs (setSwayPrograms resets the applied state, so a variant linked later is not skipped)
    sp.setSwayPrograms(set);
    from = r.fake.log.length;
    (sp as unknown as { enter(on: boolean): void }).enter(true);
    const got = usedPrograms(r, from);
    expect(got.has(swayHandle(r, 'meshSway')), 'meshSway receives the shadow uniforms').toBe(true);
    expect(got.has(baseHandle(r, 'mesh')), 'mesh still does').toBe(true);
  });

  it('the real frame hands the caster pass the sway set only while the sway is on and linked: its light matrix goes to the sway caster then, and to the base one before and after', () => {
    const r = foliageScene(true);
    const lightProgram = (): unknown[] => {
      const sp = (r.a as unknown as { shadowPass: ShadowPass }).shadowPass;
      const from = r.fake.log.length;
      sp.applyLight();
      return [...usedPrograms(r, from)];
    };
    drawFrame(r, { sway: true }); // the asking frame: still today's caster
    expect(lightProgram()).toEqual([baseHandle(r, 'shadow')]);
    drawFrame(r, { sway: true }); // the variants link
    expect(lightProgram()).toEqual([swayHandle(r, 'shadowSway')]);
    drawFrame(r, {});
    expect(lightProgram()).toEqual([baseHandle(r, 'shadow')]);
  });

  it('the pipeline table: meshMultiSway for every mesh pipeline while on, the fade+sway pair in the fade slots when linked (V4\'s fade program when not), cell pipelines never a sway variant (the test rig has no multidraw, so the table is built from named stand-in programs)', () => {
    const r = rig();
    const mk = (names: string[]): ProgramSet => {
      const map = new Map(names.map((n) => [n, { name: n, handle: { n } }]));
      return { programs: map, get: (n: string) => map.get(n)! } as unknown as ProgramSet;
    };
    const basePrograms = mk(['land', 'mesh', 'punch', 'shadow', 'cell', 'meshMulti', 'punchMulti', 'cellMulti']);
    const sway = mk(['meshSway', 'meshMultiSway', 'shadowSway', 'meshFadeSway', 'meshMultiFadeSway']);
    const swayNoPair = mk(['meshSway', 'meshMultiSway', 'shadowSway']);
    const fade = mk(['meshFade', 'meshMultiFade', 'cellFade', 'cellMultiFade']);
    const nameOf = (p: unknown): string | undefined => (p as { name: string } | undefined)?.name;
    const off = makeStandardPipelines(r.fake.gl, basePrograms), on = makeStandardPipelines(r.fake.gl, basePrograms, { swayPrograms: sway });
    const onFade = makeStandardPipelines(r.fake.gl, basePrograms, { fadePrograms: fade, swayPrograms: sway });
    const onNoPair = makeStandardPipelines(r.fake.gl, basePrograms, { fadePrograms: fade, swayPrograms: swayNoPair });
    const offFade = makeStandardPipelines(r.fake.gl, basePrograms, { fadePrograms: fade });
    const meshPipes = [0, 1, 2, 6, 7, 8, 9]; // PIPE_MESH_OPAQUE, _CLIP, _ALPHA, _ALPHA_ADD, _ADD_ONE, _INVALPHA, _INVALPHA_ADD
    for (const k of meshPipes) {
      expect(nameOf(off[k].programMulti), `off ${k}`).toBe('meshMulti');
      expect(nameOf(on[k].programMulti), `on ${k}`).toBe('meshMultiSway');
      expect(nameOf(on[k].program), `on ${k}`).toBe('meshSway');
      expect(nameOf(onFade[k].programFade), `fade+sway ${k}`).toBe('meshFadeSway');
      expect(nameOf(onFade[k].programMultiFade), `fade+sway multi ${k}`).toBe('meshMultiFadeSway');
      expect(nameOf(onNoPair[k].programFade), `pair not linked ${k}`).toBe('meshFade'); // a fading part is never left without a fade program
      expect(nameOf(onNoPair[k].programMultiFade), `pair not linked ${k}`).toBe('meshMultiFade');
      expect(nameOf(offFade[k].programFade), `fade only ${k}`).toBe('meshFade');
      expect(nameOf(off[k].programFade), `no fade set ${k}`).toBeUndefined();
    }
    expect(nameOf(on[PIPE_SHADOW].program)).toBe('shadowSway');
    expect(nameOf(off[PIPE_SHADOW].program)).toBe('shadow');
    for (const k of [3, 5]) expect(nameOf(on[k].programMulti), `punch ${k}`).toBe('punchMulti'); // PIPE_PUNCH, PIPE_PUNCH_MARK: never a sway variant
    for (let k = 0; k < onFade.length; k++) {
      const pl = onFade[k];
      if (nameOf(pl?.program) === 'cell') { expect(nameOf(pl.programFade) ?? 'cellFade', `cell ${k}`).toBe('cellFade'); expect(nameOf(pl.programMulti)).toBe('cellMulti'); } // PIPE_CELL itself has no fade slot (V4)
    }
  });

  it('Classic never compiles or binds a sway program: only today\'s programs are compiled, no sway set exists, and every mesh and caster pipeline holds them', () => {
    const { r } = offRun(true);
    expect(r.fake.shaderSources().some((t) => /partSway/.test(t))).toBe(false);
    expect(swaySet(r)).toBeNull();
    const pl = r.a.standardPipelines()!;
    expect(pl[PIPE_MESH_OPAQUE].program.handle).toBe(baseHandle(r, 'mesh'));
    expect(pl[PIPE_MESH_CLIP].program.handle).toBe(baseHandle(r, 'mesh'));
    expect(pl[PIPE_SHADOW].program.handle).toBe(baseHandle(r, 'shadow'));
  });

  it('the first frame with the switch on compiles the variants and draws plain; the next frame resolves them, writes the records and binds them; off returns to today\'s programs; neither change compiles twice', () => {
    const { r } = offRun(true);
    const p = r.a.parts!;
    const nSrc = r.fake.shaderSources().length;
    const mesh = baseHandle(r, 'mesh'), shadow = baseHandle(r, 'shadow');
    // frame 1: the asking frame
    r.a.invalidateGlState(); // the state cache would otherwise skip a useProgram for the program a frame ends on
    let from = r.fake.log.length;
    drawFrame(r, { sway: true });
    expect(swaySet(r)).not.toBeNull();
    expect(r.fake.shaderSources().length).toBe(nSrc + 4); // meshSway and shadowSway: a vertex and a fragment shader each
    expect(p.swayActive).toBe(false); // nothing written yet: the records wait for the first frame the variants can be bound
    expect(p.swayPending).toBeGreaterThan(0);
    const asking = drawnWith(r, from);
    expect(asking.has(mesh)).toBe(true);
    expect(asking.has(swayHandle(r, 'meshSway'))).toBe(false);
    expect(r.a.standardPipelines()![PIPE_MESH_OPAQUE].program.handle).toBe(mesh);
    // frame 2: the links resolve at the frame boundary
    r.a.invalidateGlState();
    from = r.fake.log.length;
    drawFrame(r, { sway: true });
    const meshS = swayHandle(r, 'meshSway'), shadowS = swayHandle(r, 'shadowSway');
    expect(meshS).toBeDefined();
    expect(p.swayActive).toBe(true);
    expect(p.swayPending).toBe(0);
    expect(flaggedRows(r).length).toBe(4);
    const pl = r.a.standardPipelines()!;
    for (const k of [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP]) expect(pl[k].program.handle).toBe(meshS);
    expect(pl[PIPE_SHADOW].program.handle).toBe(shadowS);
    const used = drawnWith(r, from);
    expect(used.has(meshS)).toBe(true);
    expect(used.has(mesh)).toBe(false);
    // off: today's programs, at once
    r.a.invalidateGlState();
    from = r.fake.log.length;
    drawFrame(r, { sway: false });
    expect(r.a.standardPipelines()![PIPE_MESH_OPAQUE].program.handle).toBe(mesh);
    expect(r.a.standardPipelines()![PIPE_SHADOW].program.handle).toBe(shadow);
    const usedOff = drawnWith(r, from);
    expect(usedOff.has(mesh)).toBe(true);
    expect(usedOff.has(meshS)).toBe(false);
    // on again: the variants already exist, no new compile, no wait
    r.a.invalidateGlState();
    from = r.fake.log.length;
    drawFrame(r, { sway: true });
    const usedOn = drawnWith(r, from);
    expect(usedOn.has(meshS)).toBe(true);
    expect(usedOn.has(mesh)).toBe(false);
    expect(r.fake.shaderSources().length).toBe(nSrc + 4);
  });

  it('with KHR_parallel_shader_compile the variants are not resolved until the driver says the links are complete: the frames in between draw today\'s programs, write no row and read no link status', () => {
    let done = false;
    const r = foliageScene(true, { extensions: ['KHR_parallel_shader_compile'], completion: () => done });
    drawFrame(r); // a frame before the switch: the uv texture's state is the reference
    const p = r.a.parts!;
    const rows0 = p.uv.rowCount, ups0 = p.uv.uploadCalls, reads0 = r.fake.linkStatusReads();
    const mesh = baseHandle(r, 'mesh');
    r.a.invalidateGlState();
    const from = r.fake.log.length;
    for (let k = 0; k < 4; k++) drawFrame(r, { sway: true });
    expect(r.fake.linkStatusReads()).toBe(reads0); // still pending: nothing was read
    expect(p.swayActive).toBe(false);
    expect(p.uv.rowCount).toBe(rows0);
    expect(p.uv.uploadCalls).toBe(ups0);
    expect(flaggedRows(r).length).toBe(0);
    expect(r.a.standardPipelines()![PIPE_MESH_OPAQUE].program.handle).toBe(mesh);
    const pending = drawnWith(r, from);
    expect(pending.has(mesh)).toBe(true);
    done = true;
    drawFrame(r, { sway: true });
    expect(p.swayActive).toBe(true);
    const meshS = swayHandle(r, 'meshSway');
    expect(pending.has(meshS)).toBe(false);
    expect(r.a.standardPipelines()![PIPE_MESH_OPAQUE].program.handle).toBe(meshS);
    expect(flaggedRows(r).length).toBe(4);
  });

  it('a sway variant that fails to link turns off only the sway: the renderer stays healthy and keeps drawing with today\'s programs, the failure is recorded once, and no record is written', () => {
    const r = foliageScene(true, { failLinkContaining: 'partSway' });
    const warn = console.warn; const warned: string[] = [];
    console.warn = (m: unknown): void => { warned.push(String(m)); };
    try {
      const mesh = baseHandle(r, 'mesh');
      r.a.invalidateGlState();
      const from = r.fake.log.length;
      for (let k = 0; k < 4; k++) drawFrame(r, { sway: true });
      expect(r.a.health.ok).toBe(true);
      expect(r.a.swayFailure).toMatch(/link/);
      expect(warned.length).toBe(1);
      expect(warned[0]).toContain('sway');
      expect(swaySet(r)).toBeNull();
      expect(r.a.parts!.swayActive).toBe(false);
      expect(flaggedRows(r).length).toBe(0);
      expect(r.a.standardPipelines()![PIPE_MESH_OPAQUE].program.handle).toBe(mesh);
      const used = drawnWith(r, from);
      expect(used.has(mesh)).toBe(true);
      expect(used.size).toBeGreaterThan(0);
    } finally { console.warn = warn; }
  });

  it('a link failure after the sway was in use takes the table back to today\'s programs in the same frame (the fade+sway pair failing costs the sway, never the renderer)', () => {
    const r = foliageScene(true);
    drawFrame(r, { sway: true }); drawFrame(r, { sway: true });
    expect(r.a.standardPipelines()![PIPE_MESH_OPAQUE].program.handle).toBe(swayHandle(r, 'meshSway'));
    // the pair is asked for by a frame that also wants the fade; make its link fail
    r.fake.setOptions({ failLinkContaining: 'detailFadeDiscard' });
    const warn = console.warn; console.warn = (): void => {};
    try {
      drawFrame(r, { sway: true, detailFade: true }); // compiles the pair (and V4's fade variants)
      drawFrame(r, { sway: true, detailFade: true }); // resolves: fails
    } finally { console.warn = warn; }
    expect(r.a.health.ok).toBe(true);
    expect(r.a.swayFailure).not.toBeNull();
    expect(r.a.standardPipelines()![PIPE_MESH_OPAQUE].program.handle).toBe(baseHandle(r, 'mesh'));
    expect(r.a.parts!.swayActive).toBe(true); // the records stay written (harmless to the base programs); only the programs went back
  });
});

describe('a fading foliage part keeps swaying (V4 + V5)', () => {
  const OX = 60, OZ = 60;
  const lod = (g: number, mode: number, min: number, ideal: number, max: number): never => ({ gfxObjId: g, degradeMode: mode, minDist: min, idealDist: ideal, maxDist: max }) as never;
  const NEAR: [number, number, number] = [OX, 0, OZ - 5], FAR: [number, number, number] = [OX, 0, OZ - 8];
  const at = (cam: [number, number, number], t: number, sway: boolean) => ({ ...frame(cam), degradeDistance: 0, timeSec: t, detailFade: true, sway });
  /** One scenery foliage object on a two-level chain (level 0 below 6 m, level 1 beyond): walking from 5 m to 8 m switches the level and starts the cross-fade. */
  const fadeScene = () => {
    const r = rig({ dynamicParts: 16 });
    const slot = r.w.addBlock(blockId(0, 0));
    const near = addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP], { radius: 0.5 });
    const far = addMesh(r, [PIPE_MESH_OPAQUE], { radius: 0.5, slotBase: 5 });
    const chain = addChain(r, [near, far], [lod(1, 1, 0, 6, 6), lod(2, 1, 6, 1e9, 1e9)]);
    (r.w.store as { isFoliage?: unknown }).isFoliage = () => true;
    expect(r.w.addObject(slot, makeRec(0x02000500, [chain]), matrix(OX, 0, OZ), PART_SCENERY)).toBe(1);
    return r;
  };
  const walk = (r: Rig, sway: boolean): { fading: number; used: Set<unknown> } => {
    for (const [cam, t] of [[NEAR, 0], [NEAR, 0.05]] as const) { r.a.beginFrame(at(cam, t, sway)); r.a.drawOpaque(TARGET); r.a.drawAlpha(TARGET); } // asking frame, then the frame the links resolve at
    r.a.invalidateGlState();
    const from = r.fake.log.length;
    r.a.beginFrame(at(FAR, 0.10, sway)); r.a.drawOpaque(TARGET); r.a.drawAlpha(TARGET); // level 1: the part fades
    return { fading: r.a.world!.fadingParts, used: drawnWith(r, from) };
  };
  const fadeHandle = (r: Rig, name: string): unknown => (r.a as unknown as { fadeSet: ProgramSet | null }).fadeSet?.programs.get(name)?.handle;

  it('with sway and fade both on, a fading scenery part draws with the fade+sway program, not V4\'s plain fade program', () => {
    const r = fadeScene();
    const { fading, used } = walk(r, true);
    expect(fading).toBe(1);
    const fadeS = swayHandle(r, 'meshFadeSway');
    expect(fadeS).toBeDefined();
    expect(used.has(fadeS)).toBe(true);
    expect(used.has(fadeHandle(r, 'meshFade'))).toBe(false);
    expect(r.a.standardPipelines()![PIPE_MESH_OPAQUE].programFade!.handle).toBe(fadeS);
    expect(flaggedRows(r).length).toBe(1); // and the part's record is the one the program reads
  });

  it('the fade turned on AFTER the sway: the sway stays on through the wait, and when the fade+sway pair links the table takes it (the fading part keeps swaying)', () => {
    const r = fadeScene();
    const frameNoFade = (t: number) => ({ ...frame(NEAR), degradeDistance: 0, timeSec: t, detailFade: false, sway: true });
    for (const t of [0, 0.05]) { r.a.beginFrame(frameNoFade(t)); r.a.drawOpaque(TARGET); r.a.drawAlpha(TARGET); }
    const meshS = swayHandle(r, 'meshSway');
    expect(r.a.standardPipelines()![PIPE_MESH_OPAQUE].program.handle).toBe(meshS);
    expect(swaySet(r)!.programs.has('meshFadeSway')).toBe(false); // the pair was not asked for yet
    r.a.beginFrame(at(NEAR, 0.10, true)); r.a.drawOpaque(TARGET); r.a.drawAlpha(TARGET); // the fade is asked for: both sets compile their fade variants
    expect(r.a.standardPipelines()![PIPE_MESH_OPAQUE].program.handle).toBe(meshS); // the sway did not drop while the pair links
    r.a.beginFrame(at(NEAR, 0.15, true)); r.a.drawOpaque(TARGET); r.a.drawAlpha(TARGET); // both resolve
    expect(r.a.standardPipelines()![PIPE_MESH_OPAQUE].program.handle).toBe(meshS);
    expect(r.a.standardPipelines()![PIPE_MESH_OPAQUE].programFade!.handle).toBe(swayHandle(r, 'meshFadeSway'));
    r.a.invalidateGlState();
    const from = r.fake.log.length;
    r.a.beginFrame(at(FAR, 0.20, true)); r.a.drawOpaque(TARGET); r.a.drawAlpha(TARGET);
    expect(r.a.world!.fadingParts).toBe(1);
    const used = drawnWith(r, from);
    expect(used.has(swayHandle(r, 'meshFadeSway'))).toBe(true);
    expect(used.has(fadeHandle(r, 'meshFade'))).toBe(false);
  });

  it('V4\'s fade variants were linked long before: when the sway\'s fade pair lands later, ONLY the sway\'s own link bookkeeping can move the table onto it', () => {
    const r = fadeScene();
    const fr = (cam: [number, number, number], t: number, fade: boolean, sway: boolean) => ({ ...frame(cam), degradeDistance: 0, timeSec: t, detailFade: fade, sway });
    const run = (f: ReturnType<typeof fr>): void => { r.a.beginFrame(f); r.a.drawOpaque(TARGET); r.a.drawAlpha(TARGET); };
    run(fr(NEAR, 0, true, false)); run(fr(NEAR, 0.05, true, false)); // V4's fade variants link; no sway yet
    run(fr(NEAR, 0.10, false, true)); run(fr(NEAR, 0.15, false, true)); // the sway links WITHOUT the pair (the fade was not wanted at that call)
    expect(swaySet(r)!.programs.has('meshFadeSway')).toBe(false);
    expect(r.a.standardPipelines()![PIPE_MESH_OPAQUE].programFade!.handle).toBe(fadeHandle(r, 'meshFade')); // a fading part would use V4's program for now
    run(fr(NEAR, 0.20, true, true)); // the pair is asked for (V4's variants need nothing: they are linked)
    run(fr(NEAR, 0.25, true, true)); // the pair links: the table must move onto it
    expect(r.a.standardPipelines()![PIPE_MESH_OPAQUE].programFade!.handle).toBe(swayHandle(r, 'meshFadeSway'));
    r.a.invalidateGlState();
    const from = r.fake.log.length;
    run(fr(FAR, 0.30, true, true));
    expect(r.a.world!.fadingParts).toBe(1);
    const used = drawnWith(r, from);
    expect(used.has(swayHandle(r, 'meshFadeSway'))).toBe(true);
    expect(used.has(fadeHandle(r, 'meshFade'))).toBe(false);
  });

  it('control, sway off: the same walk fades with V4\'s fade program and never touches a sway program', () => {
    const r = fadeScene();
    const { fading, used } = walk(r, false);
    expect(fading).toBe(1);
    expect(used.has(fadeHandle(r, 'meshFade'))).toBe(true);
    expect(swaySet(r)).toBeNull();
    expect(r.fake.shaderSources().some((t) => /partSway/.test(t))).toBe(false);
  });
});

describe('context loss with sway records', () => {
  it('after restoreContext the variants are built again on demand, the uv rows are re-uploaded and the same parts stay flagged with the same records, on the new program handles', () => {
    const r = foliageScene(true);
    drawFrame(r, { sway: true }); drawFrame(r, { sway: true });
    const p = r.a.parts!;
    const flagged = flaggedRows(r);
    expect(flagged.length).toBe(4);
    const rec = (i: number) => { const o = { rise: 0, height: 0, phase: 0 }; expect(p.swayOf(i, o)).toBe(true); return o; };
    const records = flagged.map(rec);
    const oldSet = swaySet(r), oldMeshS = swayHandle(r, 'meshSway'), uploads = p.uv.uploadCalls;
    r.a.restoreContext();
    expect(r.a.finishPrograms()).toBeNull();
    expect((r.a as unknown as { swayKey: number }).swayKey).toBe(0); // what the table and the caster pass use was reset with the set, not left to the next frame to notice
    expect(swaySet(r)).toBeNull(); // the new context has no sway variants...
    expect(r.a.standardPipelines()![PIPE_MESH_OPAQUE].program.handle).toBe(baseHandle(r, 'mesh')); // ...and the table is today's until they link
    drawFrame(r, { sway: true }); // asking frame: compiles
    expect(r.a.standardPipelines()![PIPE_MESH_OPAQUE].program.handle).toBe(baseHandle(r, 'mesh'));
    drawFrame(r, { sway: true }); // resolves
    expect(swaySet(r)).not.toBe(oldSet);
    expect(swayHandle(r, 'meshSway')).toBeDefined();
    expect(swayHandle(r, 'meshSway')).not.toBe(oldMeshS);
    expect(r.a.standardPipelines()![PIPE_MESH_OPAQUE].program.handle).toBe(swayHandle(r, 'meshSway'));
    expect(r.a.standardPipelines()![PIPE_SHADOW].program.handle).toBe(swayHandle(r, 'shadowSway'));
    expect(flaggedRows(r)).toEqual(flagged);
    expect(flagged.map(rec)).toEqual(records);
    expect(p.uv.uploadCalls).toBeGreaterThan(uploads); // the texture was re-created and written again from the CPU copy
  });

  it('records still pending when the context is lost stay on the CPU and are written when the switch first turns on afterwards', () => {
    const r = foliageScene(true);
    drawFrame(r); // the switch has never been on
    const p = r.a.parts!;
    const held = p.swayPending;
    expect(held).toBe(4);
    r.a.restoreContext();
    expect(r.a.finishPrograms()).toBeNull();
    expect(p.swayPending).toBe(held);
    expect(p.swayActive).toBe(false);
    drawFrame(r); // a frame with the switch off: still nothing written
    expect(flaggedRows(r).length).toBe(0);
    drawFrame(r, { sway: true }); drawFrame(r, { sway: true });
    expect(p.swayActive).toBe(true);
    expect(flaggedRows(r).length).toBe(held);
  });
});

describe('ModelLib.isFoliage memo (a "no" is only final when every part was inspected)', () => {
  const lib = (pipelines: number[], chainDead: boolean) => ({
    chains: [{ dead: chainDead, levelMesh: Int32Array.of(0), boundsMesh: 0 }],
    meshes: [{ dead: false, cell: false, batchStart: 0, batchEnd: pipelines.length }],
    batches: { pipeline: Int32Array.from(pipelines) },
  });
  const ask = (l: unknown, rec: ObjectRec): boolean => (ModelLib.prototype.isFoliage as (this: unknown, rec: ObjectRec) => boolean).call(l, rec);

  it('a part whose chain is evicted at the first call leaves the question open: the answer is not memoised, and a later call with the chain live finds the leaves', () => {
    const l = lib([PIPE_MESH_OPAQUE, PIPE_MESH_CLIP], true);
    const rec = { parts: [{ chain: 0 }] } as unknown as ObjectRec;
    expect(ask(l, rec)).toBe(false);
    expect(rec.foliage).toBeUndefined();
    l.chains[0].dead = false;
    expect(ask(l, rec)).toBe(true);
    expect(rec.foliage).toBe(true);
  });

  it('control: when every part was inspected a "no" IS remembered, and so is a "yes" found beside an evicted part', () => {
    const no = lib([PIPE_MESH_OPAQUE], false), recNo = { parts: [{ chain: 0 }] } as unknown as ObjectRec;
    expect(ask(no, recNo)).toBe(false);
    expect(recNo.foliage).toBe(false);
    no.batches.pipeline[0] = PIPE_MESH_CLIP; // the memo, not the batches, answers now
    expect(ask(no, recNo)).toBe(false);
    const yes = lib([PIPE_MESH_CLIP], false), recYes = { parts: [{ chain: 5 }, { chain: 0 }] } as unknown as ObjectRec; // chain 5 does not exist
    expect(ask(yes, recYes)).toBe(true);
    expect(recYes.foliage).toBe(true);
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
