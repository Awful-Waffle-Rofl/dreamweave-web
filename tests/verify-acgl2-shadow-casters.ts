/**
 * acgl2 M6 S1: shadow-caster classification (packages/acgl2/src/world/PartCaster.ts). Pure rule tables, then the World wiring on a hand-built store (no dats):
 * the part-level bits set when a row is made, the per-frame gates of the read-only `world.casters` query (posed, undrawn, faded), characters, wide parts.
 * The rule mirrored was the host's old three caster rule (gfx/shadows/casters.ts, deleted with the three shadow pass in C7); the cases here are written from that rule, not from acgl2's code.
 */
import { describe, expect, it } from 'vitest';
import { SurfaceType } from '../packages/dat-parser/src/file-types/Surface.js';
import {
  CASCADE_FAR, CASCADE_NEAR, CASTER_CLIP, CASTER_FADED, CASTER_FAR, CASTER_NEAR, SURF_CLIP, SURF_NO_CAST, SURF_OPAQUE,
  hasCutoutTexels, isTranslucentOnlyType, partCasterBits, surfaceCasterClass,
} from '../packages/acgl2/src/world/PartCaster.js';
import { PIPE_MESH_ALPHA, PIPE_MESH_OPAQUE } from '../packages/acgl2/src/index.js';
import { PART_CELL, PART_CELL_MESH } from '../packages/acgl2/src/world/PartFlags.js';
import { addChain, addMesh, blockId, makeRec, matrix, rig, type Rig } from './_harness/acgl2WorldRig.ts';

const S = SurfaceType;
const IMG = S.Base1Image;
const CLIP = S.Base1ClipMap;

describe('surface caster class (the host casterClassOf, per material)', () => {
  it('an opaque textured surface casts', () => {
    expect(surfaceCasterClass(IMG, 0, true, false)).toBe(SURF_OPAQUE);
    expect(surfaceCasterClass(0, 0, false, true)).toBe(SURF_OPAQUE); // a solid-colour surface
  });
  it('a clip-map surface casts as clip, only with a texture to test', () => {
    expect(surfaceCasterClass(CLIP, 0, true, false)).toBe(SURF_CLIP);
    expect(surfaceCasterClass(CLIP, 0, false, false)).toBe(SURF_NO_CAST); // three: alphaTest 0 and transparent -> never casts
  });
  it('additive, alpha and inverse-alpha surfaces never cast', () => {
    expect(surfaceCasterClass(IMG | S.Additive, 0, true, false)).toBe(SURF_NO_CAST); // ONE / ONE blend
    expect(surfaceCasterClass(IMG | S.Alpha | S.Additive, 0, true, false)).toBe(SURF_NO_CAST); // SRCALPHA / ONE: AdditiveBlending
    expect(surfaceCasterClass(CLIP | S.Alpha | S.Additive, 0, true, false)).toBe(SURF_NO_CAST); // additive wins over the alpha test
    expect(surfaceCasterClass(IMG | S.Alpha, 0, true, false)).toBe(SURF_NO_CAST);
    expect(surfaceCasterClass(IMG | S.InvAlpha, 0, true, false)).toBe(SURF_NO_CAST);
  });
  it('a Translucent-only surface casts from 25 percent opacity up, and not when its texture has cut-out texels', () => {
    expect(isTranslucentOnlyType(IMG | S.Translucent)).toBe(true);
    expect(isTranslucentOnlyType(IMG | S.Translucent | S.Alpha)).toBe(false);
    expect(surfaceCasterClass(IMG | S.Translucent, 0.25, true, false)).toBe(SURF_OPAQUE); // opacity 0.75, the lifestone crystal
    expect(surfaceCasterClass(IMG | S.Translucent, 0.75, true, false)).toBe(SURF_OPAQUE); // opacity 0.25 is in
    expect(surfaceCasterClass(IMG | S.Translucent, 0.76, true, false)).toBe(SURF_NO_CAST);
    expect(surfaceCasterClass(IMG | S.Translucent, 0.25, true, true)).toBe(SURF_NO_CAST);
  });
  it('a Translucent bit over another blend source is not Translucent-only', () => {
    expect(surfaceCasterClass(IMG | S.Translucent | S.Alpha, 0.1, true, false)).toBe(SURF_NO_CAST);
    expect(surfaceCasterClass(IMG | S.Translucent | S.InvAlpha, 0.1, true, false)).toBe(SURF_NO_CAST);
    // Translucent over a clip map: surfaceDrawState drops the alpha test and blends, and the clip bit keeps it out of the Translucent-only set.
    expect(surfaceCasterClass(CLIP | S.Translucent, 0.1, true, false)).toBe(SURF_NO_CAST);
  });
  it('cut-out texels: any alpha below 128 in an RGBA image; an unreadable image counts as having them', () => {
    expect(hasCutoutTexels(new Uint8Array([1, 2, 3, 255, 1, 2, 3, 128]), 2, 1)).toBe(false);
    expect(hasCutoutTexels(new Uint8Array([1, 2, 3, 255, 1, 2, 3, 127]), 2, 1)).toBe(true);
    expect(hasCutoutTexels(new Uint8Array(3), 2, 1)).toBe(true);
  });
});

describe('part caster bits (the host resolveCasters: size rule, characters, per-sub-mesh qualification)', () => {
  const all = (c: number) => (): number => c;
  it('radius: below 0.5 m never, below 1 m near only, else both', () => {
    expect(partCasterBits(1, all(SURF_OPAQUE), 0.499, false)).toBe(0);
    expect(partCasterBits(1, all(SURF_OPAQUE), 0.5, false)).toBe(CASTER_NEAR);
    expect(partCasterBits(1, all(SURF_OPAQUE), 0.999, false)).toBe(CASTER_NEAR);
    expect(partCasterBits(1, all(SURF_OPAQUE), 1.0, false)).toBe(CASTER_NEAR | CASTER_FAR);
  });
  it('a character part is near-only at any size', () => {
    expect(partCasterBits(1, all(SURF_OPAQUE), 0.01, true)).toBe(CASTER_NEAR);
    expect(partCasterBits(1, all(SURF_OPAQUE), 50, true)).toBe(CASTER_NEAR);
  });
  it('a clip batch adds CASTER_CLIP; a part that never casts has no bits at all', () => {
    expect(partCasterBits(2, (k) => (k === 0 ? SURF_OPAQUE : SURF_CLIP), 2, false)).toBe(CASTER_NEAR | CASTER_FAR | CASTER_CLIP);
    expect(partCasterBits(2, all(SURF_NO_CAST), 2, false)).toBe(0);
    expect(partCasterBits(0, all(SURF_OPAQUE), 2, false)).toBe(0);
    expect(partCasterBits(1, all(SURF_CLIP), 0.2, false)).toBe(0); // too small: not even the clip bit
  });
  it('granularity mapping: the host builds one mesh per surface, so a part with an opaque and an additive batch casts with the opaque batch', () => {
    // The part-level bits say "at least one batch casts"; the additive batch is rejected on its own by batchCaster, not by dragging the opaque one down.
    expect(partCasterBits(2, (k) => (k === 0 ? SURF_OPAQUE : SURF_NO_CAST), 2, false)).toBe(CASTER_NEAR | CASTER_FAR);
    expect(partCasterBits(2, (k) => (k === 0 ? SURF_NO_CAST : SURF_OPAQUE), 2, false)).toBe(CASTER_NEAR | CASTER_FAR);
  });
});

// ---------------------------------------------------------------------------------------------------------------------- the World wiring

/** Surface slot s of a rig mesh: 0 opaque, 1 clip, 2 additive (never casts). The rig's slots start at `slotBase` of each mesh (default 0). */
const CLASS_OF_SLOT = [SURF_OPAQUE, SURF_CLIP, SURF_NO_CAST];

function casterRig(): Rig {
  const r = rig();
  const st = r.w.store;
  // The library's own casterBits, over the rig's meshes and a per-slot class table (the pure rule is the one under test above).
  (st as { casterBits?: (chain: number, character: boolean) => number }).casterBits = (chain, character) => {
    const c = r.chains[chain];
    const m = r.meshes[c.levelMesh[0]];
    return partCasterBits(m.batchEnd - m.batchStart, (k) => CLASS_OF_SLOT[r.batches.slot[m.batchStart + k]] ?? SURF_NO_CAST, m.radius, character);
  };
  return r;
}

function collect(r: Rig, cascade: number): Array<{ row: number; flags: number }> {
  const out: Array<{ row: number; flags: number }> = [];
  r.w.casters.begin(cascade);
  for (let i = r.w.casters.next(); i >= 0; i = r.w.casters.next()) out.push({ row: i, flags: r.w.casters.flags });
  return out;
}

describe('world.casters', () => {
  it('a static part gets its bits when the row is made; near lists it, far lists it only when large enough', () => {
    const r = casterRig();
    const slot = r.w.addBlock(blockId(0, 0));
    const big = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 2 })]);
    const mid = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 0.7 })]);
    const tiny = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 0.2 })]);
    const pBig = r.w.addPart(slot, big, matrix(10, 0, 10), 10, 0, 10);
    const pMid = r.w.addPart(slot, mid, matrix(20, 0, 10), 20, 0, 10);
    const pTiny = r.w.addPart(slot, tiny, matrix(30, 0, 10), 30, 0, 10);
    expect(r.w.casterFlags[pBig]).toBe(CASTER_NEAR | CASTER_FAR);
    expect(r.w.casterFlags[pMid]).toBe(CASTER_NEAR);
    expect(r.w.casterFlags[pTiny]).toBe(0);
    expect(collect(r, CASCADE_NEAR).map((e) => e.row)).toEqual([pBig, pMid]);
    expect(collect(r, CASCADE_FAR).map((e) => e.row)).toEqual([pBig]);
  });

  it('the part-level bit follows the batches: an all-additive mesh lists nothing, a clip batch sets CASTER_CLIP', () => {
    const r = casterRig();
    const slot = r.w.addBlock(blockId(0, 0));
    // addMesh gives batch k the slot k: slot 0 opaque, 1 clip, 2 additive.
    const clipOnly = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_OPAQUE], { radius: 2 })]); // slots 0 (opaque) and 1 (clip)
    const additive = addChain(r, [addMesh(r, [PIPE_MESH_ALPHA], { radius: 2, slotBase: 2 })]); // slot 2
    const a = r.w.addPart(slot, clipOnly, matrix(10, 0, 10), 10, 0, 10);
    const b = r.w.addPart(slot, additive, matrix(20, 0, 10), 20, 0, 10);
    expect(r.w.casterFlags[a]).toBe(CASTER_NEAR | CASTER_FAR | CASTER_CLIP);
    expect(r.w.casterFlags[b]).toBe(0);
    expect(collect(r, CASCADE_NEAR)).toEqual([{ row: a, flags: CASTER_NEAR | CASTER_FAR | CASTER_CLIP }]);
  });

  it('nothing in an env cell casts: neither the cell\'s own mesh nor a stab (cellobject casters are excluded, their shadows land on floors that do not receive)', () => {
    const r = casterRig();
    const CELL = 0x0a0b0100;
    expect(r.w.openCell(CELL, r.w.ensureCellBlock(blockId(0x0a, 0x0b)))).toBe(true);
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 5 })]);
    const mesh = r.w.addCellPart(CELL, c, matrix(2000, 2, 2200), 2000, 2, 2200, PART_CELL | PART_CELL_MESH);
    const stab = r.w.addCellPart(CELL, c, matrix(2005, 2, 2200), 2005, 2, 2200, PART_CELL);
    expect(r.w.casterFlags[mesh]).toBe(0);
    expect(r.w.casterFlags[stab]).toBe(0);
    expect(collect(r, CASCADE_NEAR)).toEqual([]);
  });

  it('a dynamic part is listed only while posed; hiding the object, undrawing the part and freeing it each take it off', () => {
    const r = casterRig();
    r.w.addBlock(blockId(0, 0));
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 2 })]);
    const h = r.w.dyn!.addObject(makeRec(70, [c]));
    const o = { first: 0, count: 0 }; r.w.dyn!.rowsOf(h, o);
    expect(r.w.casterFlags[o.first]).toBe(CASTER_NEAR | CASTER_FAR);
    expect(collect(r, CASCADE_NEAR)).toEqual([]); // not posed yet
    r.w.dyn!.setObjectPose(h, matrix(50, 0, 50));
    expect(collect(r, CASCADE_NEAR).map((e) => e.row)).toEqual([o.first]);
    r.w.dyn!.setPartTranslucency(h, 0, 1); // PART_UNDRAWN: the host hides the mesh
    expect(collect(r, CASCADE_NEAR)).toEqual([]);
    r.w.dyn!.setPartTranslucency(h, 0, 0);
    expect(collect(r, CASCADE_NEAR).length).toBe(1);
    r.w.dyn!.hideObject(h);
    expect(collect(r, CASCADE_NEAR)).toEqual([]);
    r.w.dyn!.setObjectPose(h, matrix(50, 0, 50));
    expect(collect(r, CASCADE_NEAR).length).toBe(1);
    r.w.dyn!.removeObject(h);
    expect(collect(r, CASCADE_NEAR)).toEqual([]);
  });

  it('a faded part is still listed and carries CASTER_FADED (the host keeps castShadow on a mesh that fades)', () => {
    const r = casterRig();
    r.w.addBlock(blockId(0, 0));
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 2 })]);
    const h = r.w.dyn!.addObject(makeRec(70, [c]));
    r.w.dyn!.setObjectPose(h, matrix(50, 0, 50));
    r.w.dyn!.setPartTranslucency(h, 0, 0.5);
    const got = collect(r, CASCADE_NEAR);
    expect(got.length).toBe(1);
    expect(got[0].flags).toBe(CASTER_NEAR | CASTER_FAR | CASTER_FADED);
  });

  it('a character object casts near-only at any size; clearing the mark puts the size rule back', () => {
    const r = casterRig();
    r.w.addBlock(blockId(0, 0));
    const big = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 2 })]);
    const tiny = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 0.1 })]);
    const h = r.w.dyn!.addObject(makeRec(71, [big, tiny]));
    const o = { first: 0, count: 0 }; r.w.dyn!.rowsOf(h, o);
    r.w.dyn!.setObjectPose(h, matrix(50, 0, 50));
    expect(r.w.casterFlags[o.first]).toBe(CASTER_NEAR | CASTER_FAR);
    expect(r.w.casterFlags[o.first + 1]).toBe(0);
    expect(r.w.dyn!.setObjectCharacter(h, true)).toBe(true);
    expect(r.w.casterFlags[o.first]).toBe(CASTER_NEAR);
    expect(r.w.casterFlags[o.first + 1]).toBe(CASTER_NEAR);
    expect(collect(r, CASCADE_FAR)).toEqual([]);
    expect(collect(r, CASCADE_NEAR).length).toBe(2);
    r.w.dyn!.setObjectCharacter(h, false);
    expect(r.w.casterFlags[o.first + 1]).toBe(0);
    r.w.dyn!.removeObject(h);
    expect(r.w.dyn!.setObjectCharacter(h, true)).toBe(false);
  });

  it('the local player (the feed\'s self handle: a character-marked object) appears in the near cursor part by part, at any part size, while opaque AND while faded, and not while its parts are undrawn', () => {
    const r = casterRig();
    r.w.addBlock(blockId(0, 0));
    const body = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 1 })]);
    const hand = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 0.1 })]); // under the size rule: only the character mark lets it cast
    const h = r.w.dyn!.addObject(makeRec(90, [body, hand]));
    const o = { first: 0, count: 0 }; r.w.dyn!.rowsOf(h, o);
    expect(o.count).toBe(2);
    expect(r.w.dyn!.setObjectCharacter(h, true)).toBe(true); // what the feed does for the self rec and what it holds (objectFeed markCharacter)
    r.w.dyn!.setObjectPose(h, matrix(50, 0, 50));
    expect(collect(r, CASCADE_NEAR)).toEqual([{ row: o.first, flags: CASTER_NEAR }, { row: o.first + 1, flags: CASTER_NEAR }]);
    expect(collect(r, CASCADE_FAR)).toEqual([]); // a character casts in the near cascade only
    // The viewer fade of a close camera (retail's player translucency): the part is still listed, flagged FADED.
    r.w.dyn!.setPartTranslucency(h, 0, 0.5);
    expect(collect(r, CASCADE_NEAR).map((e) => [e.row, e.flags])).toEqual([[o.first, CASTER_NEAR | CASTER_FADED], [o.first + 1, CASTER_NEAR]]);
    // PART_UNDRAWN (translucency 1): the part leaves, its sibling stays.
    r.w.dyn!.setPartTranslucency(h, 0, 1);
    expect(collect(r, CASCADE_NEAR).map((e) => e.row)).toEqual([o.first + 1]);
    r.w.dyn!.setPartTranslucency(h, 0, 0);
    expect(collect(r, CASCADE_NEAR).map((e) => e.row)).toEqual([o.first, o.first + 1]);
  });

  it('a wide part (#543) is a dynamic row like any other and is listed once posed', () => {
    const r = casterRig();
    r.w.addBlock(blockId(0, 0));
    r.w.dyn!.widePartsOn = true;
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 1 })]);
    const h = r.w.dyn!.addObject(makeRec(72, [c]));
    const o = { first: 0, count: 0 }; r.w.dyn!.rowsOf(h, o);
    r.w.dyn!.setObjectPose(h, matrix(100, 40, 60, 7000));
    expect(r.w.wideCount).toBe(1);
    expect(collect(r, CASCADE_FAR).map((e) => e.row)).toEqual([o.first]);
    expect(r.w.casters.flags).toBe(0); // exhausted: the cursor's flags are cleared
  });

  it('a store with no casterBits lists nothing', () => {
    const r = rig();
    r.w.addBlock(blockId(0, 0));
    const h = r.w.dyn!.addObject(makeRec(73, [addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 2 })])]));
    r.w.dyn!.setObjectPose(h, matrix(50, 0, 50));
    expect(collect(r, CASCADE_NEAR)).toEqual([]);
  });
});
