/**
 * acgl2 H12 list fix (`World.reuseStatic`, `?acgl2listfix=1`): the TWIN. The same scene runs in two worlds, one with the knob off and one on, through the same
 * script of steps (a still camera, camera moves, a degrade-input change, spawns, despawns, a moving dynamic object), and after every frame the two worlds' lists
 * (opaque and alpha records, alpha keys, splits), list stats and visit counters must be equal. A positive control proves the knob's reuse path really ran, so
 * "equal" is not two runs of the same code.
 */
import { describe, expect, it } from 'vitest';
import { type CellFrameInput, PART_BUILDING, PART_CELL_MESH, PIPE_MESH_ALPHA, PIPE_MESH_CLIP, PIPE_MESH_OPAQUE, REC_INTS } from '../packages/acgl2/src/index.js';
import { objectKnobsFromSearch } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import { addChain, addMesh, frame, listRig, matrix, type ListRig } from './_harness/acgl2ListRig.ts';
import { makeRec } from './_harness/acgl2WorldRig.ts';

const BX = 0x0a, BY = 0x0b;
const BLOCK = (BX << 24 | BY << 16) >>> 0;
const OX = BX * 192, OZ = BY * 192;
const CAM_A: [number, number, number] = [OX + 12, 2, OZ + 1];
const CAM_B: [number, number, number] = [OX + 78, 2, OZ + 90];
const CAM_C: [number, number, number] = [OX + 80, 2, OZ + 90];
const BLOCK2 = (BX << 24 | (BY + 1) << 16) >>> 0; // a second block holding the env cell
const CELL = (BLOCK2 | 0x100 | 1) >>> 0;
const lod = (g: number, min: number, ideal: number, max: number): never => ({ gfxObjId: g, degradeMode: 1, minDist: min, idealDist: ideal, maxDist: max }) as never;

interface World2 { r: ListRig; slot: number; chain: number; dyn: number; spawned: number[] }

/** The 60 base static parts (also re-added after a despawn, so later steps run populated). */
function populate(w: World2): void {
  for (let i = 0; i < 60; i++) {
    const x = OX + 6 + (i % 8) * 20, z = OZ + 6 + Math.floor(i / 8) * 24;
    w.r.w.addPart(w.slot, w.chain, matrix(x, 2, z), x, 2, z, i % 9 === 0 ? PART_BUILDING : 0);
  }
}

function cellFrameOf(ids: number[]): CellFrameInput {
  const a = new Uint32Array(64);
  ids.forEach((x, i) => { a[i] = x; });
  const set = { ids: a, count: ids.length, has: (id: number) => ids.includes(id) };
  return { mode: 1, frameNo: 1, landscape: true, drawn: set, rects: { ids: new Uint32Array(0), vals: new Float64Array(0), count: 0 }, openGate: { ids: new Uint32Array(0), count: 0 }, pool: { ids: new Uint32Array(64), count: 0, has: () => false } };
}

function build(reuse: boolean): World2 {
  const r = listRig({ dynamicParts: 16 });
  r.w.reuseStatic = reuse;
  const slot = r.w.addBlock(BLOCK);
  const near = addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP, PIPE_MESH_ALPHA, PIPE_MESH_OPAQUE, PIPE_MESH_CLIP, PIPE_MESH_ALPHA], { bucket: 3 });
  const far = addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP, PIPE_MESH_ALPHA], { bucket: 2 });
  const chain = addChain(r, [near, far], [lod(1, 0, 40, 30), lod(2, 30, 1e9, 1e9)]);
  const w2 = { r, slot, chain, dyn: -1, spawned: [] as number[] };
  populate(w2);
  // an env cell (in its own block) with a structure and stab parts: the cell walk runs when a cell frame names it
  const z0 = OZ + 192 + 110;
  expect(r.w.openCell(CELL, r.w.ensureCellBlock(BLOCK2))).toBe(true);
  expect(r.w.addCellPart(CELL, addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_ALPHA], { bucket: 1 })]), matrix(OX + 78, 2, z0), OX + 78, 2, z0, PART_CELL_MESH)).toBeGreaterThanOrEqual(0);
  const stab = addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP, PIPE_MESH_ALPHA], { bucket: 4 });
  for (let k = 0; k < 4; k++) r.w.addCellPart(CELL, addChain(r, [stab]), matrix(OX + 70 + k * 6, 2, z0 + 3), OX + 70 + k * 6, 2, z0 + 3, 0);
  const dyn = r.w.dyn!.addObject(makeRec(90, [addChain(r, [near, far], [lod(1, 0, 40, 30), lod(2, 30, 1e9, 1e9)])]));
  return { r, slot, chain, dyn, spawned: [] };
}

function snap(r: ListRig): unknown {
  const w = r.w;
  return {
    oc: w.opaqueCount, ac: w.alphaCount, split: [w.opaqueSplit, w.alphaSplit],
    op: Array.from(w.opaqueList.subarray(0, w.opaqueCount * REC_INTS)), al: Array.from(w.alphaList.subarray(0, w.alphaCount * REC_INTS)),
    ak: Array.from(w.alphaKey.subarray(0, w.alphaCount)), ls: { ...w.listStats },
    tested: w.stats.partsTested, drawn: w.stats.partsDrawn, blocks: w.stats.blocksDrawn, cells: w.stats.cellsWalked,
  };
}

/** `knob`: set the knob of the on world before the frame (false then true flips it off and on); `cells`: a cell frame naming the env cell (true) or none (false). */
type Step = { cam: [number, number, number]; degMul?: number; spawn?: number; despawn?: boolean; knob?: boolean; cells?: boolean };

describe('acgl2 list fix: reuseStatic leaves the lists unchanged', () => {
  it('the same script of camera moves, spawns, despawns and object moves gives the same lists with the knob on and off', () => {
    const off = build(false), on = build(true);
    const script: Step[] = [
      { cam: CAM_A }, { cam: CAM_A }, { cam: CAM_A },                         // still: the on world reuses
      { cam: CAM_B }, { cam: CAM_B }, { cam: CAM_B },                         // moved: nothing may be reused from A
      { cam: CAM_A }, { cam: CAM_A },                                         // back at A: A's old visits must not count
      { cam: CAM_A, spawn: 5 }, { cam: CAM_A }, { cam: CAM_A },               // a spawn while still: the new parts are visited, the old reused
      { cam: CAM_A, despawn: true }, { cam: CAM_A }, { cam: CAM_A },          // a despawn (their rows may be reused by the next spawn)
      { cam: CAM_A, spawn: 3 }, { cam: CAM_A },                               // rows reused by new parts
      { cam: CAM_A, degMul: 0.5 }, { cam: CAM_A, degMul: 0.5 }, { cam: CAM_A }, // a degrade input moves while the camera does not
      { cam: CAM_A, cells: true }, { cam: CAM_A, cells: true }, { cam: CAM_B, cells: true }, { cam: CAM_B, cells: true }, { cam: CAM_B, cells: false }, // the cell walk runs (landscape plus the env cell), then stops
      { cam: CAM_A }, { cam: CAM_A },                                          // exact camera, reuse live again
      { cam: CAM_A, knob: false },                                             // the knob goes off in the on world ...
      { cam: CAM_B }, { cam: CAM_B },                                          // ... the camera moves while it is off ...
      { cam: CAM_A, knob: true }, { cam: CAM_A },                              // ... and goes on with the camera back at the EXACT state it had when it went off: nothing remembered may count
      { cam: CAM_C }, { cam: CAM_C }, { cam: CAM_C },                         // a small camera move
    ];
    let t = 0;
    for (const s of script) {
      for (const w of [off, on]) {
        if (s.spawn) {
          for (let k = 0; k < s.spawn; k++) {
            const x = OX + 30 + k * 7, z = OZ + 40 + t;
            w.spawned.push(w.r.w.addObject(w.slot, makeRec(200 + k, [w.chain]), matrix(x, 2, z)));
          }
        }
        if (s.despawn) { w.r.w.clearObjects(w.slot); populate(w); } // every base part was freed: add them back, their rows are reused
        if (s.cells !== undefined) { if (s.cells) w.r.a.setCellFrame(cellFrameOf([CELL])); else w.r.a.clearCellFrame(); }
        if (s.knob !== undefined && w === on) w.r.w.reuseStatic = s.knob;
        // the dynamic object moves every step (it is never reused: it is a dynamic row)
        expect(w.r.w.dyn!.setObjectPose(w.dyn, matrix(OX + 40 + t, 2, OZ + 30), null, [])).toBe(true);
        w.r.w.cull(frame(s.cam, { degMul: s.degMul }));
      }
      expect(snap(on.r)).toEqual(snap(off.r));
      t++;
    }
    // positive controls: the on world really reused visits (still frames), the off world never did, and a moved camera discards the reuse
    expect(on.r.w.reuseHits).toBeGreaterThan(100);
    expect(off.r.w.reuseHits).toBe(0);
    const hits = on.r.w.reuseHits;
    on.r.w.cull(frame(CAM_B)); // from C to B: a new camera state, so no static part's last visit counts
    expect(on.r.w.reuseHits).toBe(hits);
    on.r.w.cull(frame(CAM_B)); // the second frame at B reuses every static part it tests (the dynamic object's rows, at most 8, are always visited)
    const tested = on.r.w.stats.partsTested, reused = on.r.w.reuseHits - hits;
    expect(tested).toBeGreaterThan(0);
    expect(reused).toBeGreaterThanOrEqual(tested - 8);
    expect(reused).toBeGreaterThan(0);
  });
});

describe('acgl2 list fix: the switch', () => {
  it('is on by default and ?acgl2listfix=0 (also off, false, no) turns it off', () => {
    const on = (q: string): boolean | undefined => objectKnobsFromSearch(q).listFix;
    expect(on('')).toBe(true);
    expect(on('?acgl2listfix=1')).toBe(true);
    expect(on('?acgl2listfix=garbage')).toBe(true);
    for (const v of ['0', 'off', 'false', 'No', ' OFF ']) expect(on(`?acgl2listfix=${v}`)).toBe(false);
  });
});
