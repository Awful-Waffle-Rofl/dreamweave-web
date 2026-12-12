/**
 * @ac/acgl2 dynamic parts (A3.0): server objects the host poses per frame. Pins the band (one contiguous run of part rows per object, first fit),
 * the pose composition against independent goldens (world-geom's allocating acFrameMatrix and three's Matrix4 multiply), the cell filing (exact set,
 * re-filed only when the set changes, block loads and unloads), the draw-once stamp shared with static parts, the drawn-last-frame bitmap, the
 * surface remap as the draw list receives it, the upload stats, and zero allocation per frame once warm. No dats: hand-built models.
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { acFrameMatrix } from '../packages/world-geom/src/index.js';
import {
  MAX_DYNAMIC_RADIUS, PART_DYNAMIC, PIPE_MESH_CLIP, PIPE_MESH_OPAQUE, REC_INTS, RECOMMENDED_DYNAMIC_PARTS, SurfaceRemap, World,
  type PoseFrame,
} from '../packages/acgl2/src/index.js';
import { LISTS_PER_BLOCK } from '../packages/acgl2/src/world/DynamicParts.js';
import { addChain, addMesh, blockId, frame, makeRec, matrix, rig, type Rig } from './_harness/acgl2WorldRig.ts';
import { controlGrowth, youngGrowth } from './_harness/youngGrowth.ts';

const TARGET = { framebuffer: null, width: 640, height: 480 };

/** Cell lists (slot * 64 + cell) a sphere at (cx, cz) with radius r touches among `slots`, found by testing EVERY cell (not by the bounding box the world uses). */
function expectedLists(r: Rig, cx: number, cz: number, rad: number, blocks: Array<{ slot: number; bx: number; by: number }>): number[] {
  const out: number[] = [];
  for (const b of blocks) {
    for (let c = 0; c < 64; c++) {
      const x0 = b.bx * 192 + (c >> 3) * 24, z0 = b.by * 192 + (c & 7) * 24;
      const dx = cx < x0 ? x0 - cx : cx > x0 + 24 ? cx - x0 - 24 : 0;
      const dz = cz < z0 ? z0 - cz : cz > z0 + 24 ? cz - z0 - 24 : 0;
      if (dx * dx + dz * dz <= rad * rad) out.push(b.slot * 64 + c);
    }
  }
  void r;
  return out.sort((a, b) => a - b);
}

/** The cell lists part `i` is actually in, read from the world's lists. */
function actualLists(r: Rig, i: number): number[] {
  const out: number[] = [];
  for (let s = 0; s < r.w.blockCount; s++) for (let c = 0; c < 64; c++) if (r.w.blockKey[s] >= 0 && r.w.cellParts(s, c).includes(i)) out.push(s * 64 + c);
  return out.sort((a, b) => a - b);
}

/** The world matrix a part row holds: the three rows stored per part plus the block origin it is relative to. */
function rowMatrix(r: Rig, i: number): number[] {
  const sh = r.a.parts!.tex.shadow, o = i * 16;
  const slot = sh[o + 12];
  const bo = [r.w.blockOrigins[slot * 3], r.w.blockOrigins[slot * 3 + 1], r.w.blockOrigins[slot * 3 + 2]];
  return [sh[o], sh[o + 4], sh[o + 8], 0, sh[o + 1], sh[o + 5], sh[o + 9], 0, sh[o + 2], sh[o + 6], sh[o + 10], 0, sh[o + 3] + bo[0], sh[o + 7] + bo[1], sh[o + 11] + bo[2], 1];
}

function expectClose(actual: ArrayLike<number>, expected: ArrayLike<number>, tol = 2e-4): void {
  expect(actual.length).toBe(expected.length);
  for (let k = 0; k < expected.length; k++) expect(Math.abs(actual[k] - expected[k]), `element ${k}: ${actual[k]} vs ${expected[k]}`).toBeLessThanOrEqual(tol * Math.max(1, Math.abs(expected[k])));
}

function opaqueRecordsOf(r: Rig, part: number): number[][] {
  const out: number[][] = [];
  for (let k = 0; k < r.w.opaqueCount; k++) {
    const o = k * REC_INTS;
    if (r.w.opaqueList[o + 2] === part) out.push(Array.from(r.w.opaqueList.subarray(o, o + REC_INTS)));
  }
  return out;
}

describe('dynamic parts: the band', () => {
  it('static parts start after the band; with no band (the default of an Acgl2 and of a bare World) they start at row 0', () => {
    const r = rig();
    const slot = r.w.addBlock(blockId(0, 0));
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE])]);
    expect(r.w.dynCap).toBe(RECOMMENDED_DYNAMIC_PARTS);
    expect(r.w.addPart(slot, c, matrix(10, 0, 10), 10, 0, 10)).toBe(RECOMMENDED_DYNAMIC_PARTS);
    const none = rig({ dynamicParts: 0 });
    const s2 = none.w.addBlock(blockId(0, 0));
    const c2 = addChain(none, [addMesh(none, [PIPE_MESH_OPAQUE])]);
    expect(none.w.dyn).toBeNull();
    expect(none.w.addPart(s2, c2, matrix(10, 0, 10), 10, 0, 10)).toBe(0);
    expect(LISTS_PER_BLOCK).toBe(World.CELLS_PER_BLOCK);
  });

  it('an object takes one contiguous run, first fit lowest address, freed runs merge, a full band refuses loudly and counts it', () => {
    const r = rig({ dynamicParts: 16 });
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE])]);
    const dyn = r.w.dyn!;
    const rec5 = makeRec(1, [c, c, c, c, c]);
    const at = (h: number): { first: number; count: number } => { const o = { first: -1, count: -1 }; expect(dyn.rowsOf(h, o)).toBe(true); return o; };
    const a = dyn.addObject(rec5), b = dyn.addObject(rec5), d = dyn.addObject(rec5);
    expect([at(a).first, at(b).first, at(d).first]).toEqual([0, 5, 10]);
    expect(dyn.addObject(rec5)).toBe(-1);
    expect(dyn.stats.refused).toBe(1);
    expect(dyn.stats.bandUsed).toBe(15);
    // free the first and last: 5 + 6 rows are free but not adjacent, so a 7-part object is refused even though 11 rows are free
    expect(dyn.removeObject(a)).toBe(true); expect(dyn.removeObject(d)).toBe(true);
    expect(dyn.addObject(makeRec(2, [c, c, c, c, c, c, c]))).toBe(-1);
    expect(dyn.stats.refused).toBe(2);
    // a freed run is reused from the lowest address
    const e = dyn.addObject(rec5);
    expect(at(e).first).toBe(0);
    // freeing the middle one too leaves rows 5..9 and 10..15 adjacent: they merge, a 11-part object now fits there
    expect(dyn.removeObject(b)).toBe(true);
    expect(dyn.largestFreeRun).toBe(11);
    const big = dyn.addObject(makeRec(3, Array(11).fill(c)));
    expect(at(big).first).toBe(5);
    // static parts never take a band row, band rows never go to statics
    const slot = r.w.addBlock(blockId(0, 0));
    expect(r.w.addPart(slot, c, matrix(5, 0, 5), 5, 0, 5)).toBe(16);
    // a dead handle is refused everywhere
    expect(dyn.removeObject(big)).toBe(true);
    expect(dyn.removeObject(big)).toBe(false);
    expect(dyn.setObjectPose(big, matrix(0, 0, 0))).toBe(false);
    expect(dyn.setRemap(big, null)).toBe(false);
  });

  it('removing an object releases its rows, nodes and model references (retain and release balance)', () => {
    const r = rig();
    const slot = r.w.addBlock(blockId(0, 0));
    void slot;
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 6 })]);
    const nodes0 = r.w.nodeCount, live0 = r.w.liveParts;
    const h = r.w.dyn!.addObject(makeRec(7, [c, c, c]));
    expect(r.refs).toEqual({ retained: 3, released: 0 });
    expect(r.w.liveParts).toBe(live0 + 3);
    r.w.dyn!.setObjectPose(h, matrix(100, 0, 100));
    expect(r.w.nodeCount).toBeGreaterThan(nodes0);
    const o = { first: 0, count: 0 };
    r.w.dyn!.rowsOf(h, o);
    r.w.dyn!.removeObject(h);
    expect(r.refs).toEqual({ retained: 3, released: 3 });
    expect(r.w.nodeCount).toBe(nodes0);
    expect(r.w.liveParts).toBe(live0);
    for (let k = 0; k < 3; k++) expect(r.w.alive[o.first + k]).toBe(0);
    expect(r.w.dyn!.stats.filedNodes).toBe(0);
    expect(r.w.dyn!.stats.bandUsed).toBe(0);
  });
});

describe('dynamic parts: the pose', () => {
  it('a rest-pose dynamic part has exactly the sphere, sort centre, scale and cell set a static part placed with the same matrix has', () => {
    const r = rig();
    const s0 = r.w.addBlock(blockId(1, 1)), s1 = r.w.addBlock(blockId(2, 1));
    void s1;
    const m = addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP], { radius: 5 });
    r.meshes[m].cx = 0.5; r.meshes[m].cy = 1.5; r.meshes[m].cz = -0.25;
    const chain = addChain(r, [m]);
    r.chains[chain].sortX = 0.3; r.chains[chain].sortY = 0.7; r.chains[chain].sortZ = -0.2;
    const rot = new THREE.Matrix4().compose(new THREE.Vector3(1 * 192 + 190, 3, 1 * 192 + 60), new THREE.Quaternion().setFromEuler(new THREE.Euler(0.3, 1.1, -0.4)), new THREE.Vector3(1.5, 2, 1.5));
    const mats = [Float64Array.from(rot.elements), matrix(1 * 192 + 48, 0, 1 * 192 + 72), matrix(2 * 192, 1, 1 * 192 + 100, 3), matrix(1 * 192 + 5, 0, 1 * 192 + 5, 0.2)];
    for (const mat of mats) {
      const s = r.w.addPart(s0, chain, mat, mat[12], mat[13], mat[14]);
      const h = r.w.dyn!.addObject(makeRec(9, [chain]));
      expect(r.w.dyn!.setObjectPose(h, mat)).toBe(true);
      const o = { first: 0, count: 0 }; r.w.dyn!.rowsOf(h, o);
      const d = o.first;
      // the sphere centre and sort centre are the same arithmetic; the scale-derived values differ only by Math.hypot vs sqrt of squares in the last bit
      for (const f of ['cx', 'cy', 'cz', 'sx', 'sy', 'sz', 'ox', 'oy', 'oz'] as const) expect(r.w[f][d], f).toBe(r.w[f][s]);
      for (const f of ['rad', 'invScale'] as const) expect(Math.abs(r.w[f][d] - r.w[f][s]), f).toBeLessThanOrEqual(1e-6 * Math.abs(r.w[f][s]));
      expect(r.w.flags[d] & PART_DYNAMIC).toBe(PART_DYNAMIC);
      expect(r.w.alive[d]).toBe(1);
      expect(actualLists(r, d)).toEqual(actualLists(r, s));
      expect(actualLists(r, d).length).toBeGreaterThan(0);
      // the part-matrix row: the same world matrix (each row is relative to its own block, so compare the rebuilt world matrix)
      expectClose(rowMatrix(r, d), rowMatrix(r, s), 1e-6);
    }
  });

  it('entry x part frame equals three\'s product of the entry and world-geom\'s acFrameMatrix of the frame, with the Setup scale; frames are addressed by Setup part index', () => {
    const r = rig();
    r.w.addBlock(blockId(0, 0));
    const chain = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 1 })]);
    // a Setup of 3 parts whose part 1 has no geometry: the record holds Setup parts 0 and 2 only
    const scale2 = { x: 2, y: 0.5, z: 1.5 };
    const rec = makeRec(11, [chain, chain], { offsets: [[0, 0, 0], [0, 0, 0]], indices: [0, 2], scales: [null, scale2] });
    const h = r.w.dyn!.addObject(rec);
    const frames: PoseFrame[] = [
      { origin: { x: 1, y: 2, z: 3 }, orientation: { x: 0.1, y: 0.2, z: 0.3, w: 0.927 } },
      { origin: { x: 99, y: 99, z: 99 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }, // Setup part 1: nothing draws it, nobody may read it
      { origin: { x: -4, y: 0.5, z: 6 }, orientation: { x: -0.3, y: 0.1, z: 0.5, w: 0.8 } },
    ];
    const entry = new THREE.Matrix4().compose(new THREE.Vector3(40, 2, 60), new THREE.Quaternion().setFromEuler(new THREE.Euler(0.2, 0.9, 0.1)), new THREE.Vector3(1, 1, 1));
    r.w.dyn!.setObjectPose(h, entry.elements, frames);
    const o = { first: 0, count: 0 }; r.w.dyn!.rowsOf(h, o);
    const want = (f: PoseFrame, sc: typeof scale2 | null): number[] => new THREE.Matrix4().multiplyMatrices(entry, new THREE.Matrix4().fromArray(Array.from(acFrameMatrix(f.origin, f.orientation, sc)))).elements.slice();
    expectClose(rowMatrix(r, o.first), want(frames[0], null));
    expectClose(rowMatrix(r, o.first + 1), want(frames[2], scale2));
    // no frames: the rest pose (the record's own local, here a translation)
    const rec2 = makeRec(12, [chain], { offsets: [[3, 4, 5]] });
    const h2 = r.w.dyn!.addObject(rec2);
    r.w.dyn!.setObjectPose(h2, entry.elements);
    const o2 = { first: 0, count: 0 }; r.w.dyn!.rowsOf(h2, o2);
    expectClose(rowMatrix(r, o2.first), new THREE.Matrix4().multiplyMatrices(entry, new THREE.Matrix4().makeTranslation(3, 4, 5)).elements.slice());
    // a part whose frame is missing takes its rest pose
    r.w.dyn!.setObjectPose(h, entry.elements, [frames[0]]);
    expectClose(rowMatrix(r, o.first + 1), new THREE.Matrix4().multiplyMatrices(entry, new THREE.Matrix4().fromArray(Array.from(rec.parts[1].local))).elements.slice());
  });

  it('a pose identical to the last writes nothing: no row dirtied, nothing uploaded, nothing re-filed; a changed pose dirties exactly its own rows', () => {
    const r = rig();
    r.w.addBlock(blockId(0, 0));
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 2 })]);
    const hs: number[] = [];
    for (let k = 0; k < 100; k++) hs.push(r.w.dyn!.addObject(makeRec(20 + k, [c, c, c, c, c])));
    const entries = hs.map((_, k) => matrix(10 + (k % 20) * 8, 0, 10 + Math.floor(k / 20) * 30));
    const poseAll = (): void => { hs.forEach((h, k) => r.w.dyn!.setObjectPose(h, entries[k])); };
    const frameOnce = (): void => { r.a.beginFrame(frame([96, 30, -250])); r.a.drawOpaque(TARGET); r.a.drawAlpha(TARGET); };
    poseAll(); frameOnce();
    expect(r.w.dyn!.stats.posed).toBe(500);
    poseAll(); frameOnce();
    expect(r.w.dyn!.stats.posed).toBe(0);
    expect(r.w.dyn!.stats.skipped).toBe(500);
    expect(r.w.dyn!.stats.refiles).toBe(0);
    expect(r.a.uploadStats.partRuns).toBe(0);
    expect(r.a.uploadStats.partBytes).toBe(0);
    // object 99 (rows 495..499, texture row 1) moves: only its rows change; the upload is one row of the texture
    entries[99] = matrix(11, 0, 10);
    poseAll(); frameOnce();
    expect(r.w.dyn!.stats.posed).toBe(5);
    expect(r.a.uploadStats.partRuns).toBe(1);
    expect(r.a.uploadStats.partBytes).toBe(r.a.parts!.tex.width * 16);
  });

  it('refuses a part whose sphere is not finite or larger than MAX_DYNAMIC_RADIUS: counted, not filed, the object stays usable', () => {
    const r = rig();
    r.w.addBlock(blockId(0, 0));
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 1 })]);
    const h = r.w.dyn!.addObject(makeRec(30, [c]));
    const nodes0 = r.w.nodeCount;
    r.w.dyn!.setObjectPose(h, matrix(50, 0, 50, MAX_DYNAMIC_RADIUS * 2));
    expect(r.w.dyn!.stats.rejected).toBe(1);
    r.w.dyn!.setObjectPose(h, matrix(NaN, 0, 50));
    expect(r.w.dyn!.stats.rejected).toBe(2);
    expect(r.w.nodeCount).toBe(nodes0);
    r.w.dyn!.setObjectPose(h, matrix(50, 0, 50));
    expect(r.w.nodeCount).toBeGreaterThan(nodes0);
    expect(r.w.dyn!.stats.rejected).toBe(2);
  });
});

describe('dynamic parts: cell filing', () => {
  it('walking an object across cell and block edges files and unfiles EXACTLY the cells its sphere touches, and re-files only when that set changes', () => {
    const r = rig();
    const blocks = [0, 1, 2].map((bx) => ({ slot: r.w.addBlock(blockId(bx, 0)), bx, by: 0 }));
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 6 })]);
    const h = r.w.dyn!.addObject(makeRec(40, [c]));
    const o = { first: 0, count: 0 }; r.w.dyn!.rowsOf(h, o);
    const part = o.first;
    const f = frame([96, 30, -250]);
    const nodes0 = r.w.nodeCount;
    let prev: number[] = [];
    let changes = 0, steps = 0;
    for (let x = 3; x < 580; x += 1.7) {
      const z = 100 + 30 * Math.sin(x / 40);
      r.w.dyn!.setObjectPose(h, matrix(x, 2 + (steps % 3), z));
      r.w.cull(f); // rolls the per-frame counters
      const want = expectedLists(r, x, z, 6, blocks);
      expect(actualLists(r, part), `x=${x}`).toEqual(want);
      expect(r.w.nodeCount - nodes0, `x=${x}`).toBe(want.length);
      expect(r.w.dyn!.filedLists(part).sort((a, b) => a - b)).toEqual(want);
      const moved = JSON.stringify(want) !== JSON.stringify(prev);
      expect(r.w.dyn!.stats.refiles, `x=${x}`).toBe(moved ? 1 : 0);
      if (moved) changes++;
      prev = want; steps++;
    }
    expect(steps).toBeGreaterThan(300);
    expect(changes).toBeGreaterThan(20);
    expect(changes).toBeLessThan(steps / 2); // most steps stay inside the same set
    r.w.dyn!.hideObject(h);
    expect(r.w.nodeCount).toBe(nodes0);
    expect(actualLists(r, part)).toEqual([]);
    r.w.cull(f);
    expect(r.w.stats.partsDrawn).toBe(0);
    r.w.dyn!.setObjectPose(h, matrix(10, 2, 100)); // a hidden object is re-filed by its next pose
    expect(actualLists(r, part)).toEqual(expectedLists(r, 10, 100, 6, blocks));
  });

  it('a block loaded later files the parts that reach into it at the next cull; a block removed takes its lists and leaves no dangling node; a reused slot is bound correctly', () => {
    const r = rig();
    const a = r.w.addBlock(blockId(0, 0));
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 10 })]);
    const h = r.w.dyn!.addObject(makeRec(50, [c]));
    const o = { first: 0, count: 0 }; r.w.dyn!.rowsOf(h, o);
    const part = o.first;
    const f = frame([96, 30, -250]);
    const nodes0 = r.w.nodeCount;
    r.w.dyn!.setObjectPose(h, matrix(190, 2, 100)); // 2 m from the x=192 edge: reaches block (1,0)
    const onlyA = [{ slot: a, bx: 0, by: 0 }];
    expect(actualLists(r, part)).toEqual(expectedLists(r, 190, 100, 10, onlyA));
    const b = r.w.addBlock(blockId(1, 0));
    r.w.finishBlock(b);
    r.w.cull(f); // the stale band is re-filed here
    const both = [...onlyA, { slot: b, bx: 1, by: 0 }];
    expect(actualLists(r, part)).toEqual(expectedLists(r, 190, 100, 10, both));
    expect(r.w.nodeCount - nodes0).toBe(expectedLists(r, 190, 100, 10, both).length);
    // the object's centre moves into block b; its row is bound to b's slot
    r.w.dyn!.setObjectPose(h, matrix(195, 2, 100));
    expect(r.a.parts!.tex.shadow[part * 16 + 12]).toBe(b);
    // removing block b: its lists go (their nodes are freed with them), the part keeps only block a's cells, and the row is re-bound to a
    r.w.removeBlock(blockId(1, 0));
    r.w.cull(f);
    expect(actualLists(r, part)).toEqual(expectedLists(r, 195, 100, 10, onlyA));
    expect(r.w.dyn!.filedLists(part).sort((x, y) => x - y)).toEqual(actualLists(r, part));
    expect(r.w.nodeCount - nodes0).toBe(actualLists(r, part).length);
    expect(r.a.parts!.tex.shadow[part * 16 + 12]).toBe(a);
    expect(r.w.blockOf[part]).toBe(a);
    const w = r.w.partWorldPos(part, new Float64Array(3));
    expect([w[0], w[1], w[2]]).toEqual([195, 2, 100]);
    // a new block reuses b's slot at another place: nothing of ours is filed there, the part is not drawn from a stale list
    const d = r.w.addBlock(blockId(5, 5));
    expect(d).toBe(b);
    r.w.cull(f);
    expect(actualLists(r, part)).toEqual(expectedLists(r, 195, 100, 10, onlyA));
    r.w.removeBlock(blockId(0, 0));
    r.w.cull(f);
    expect(actualLists(r, part)).toEqual([]);
    expect(r.w.nodeCount).toBe(nodes0);
    r.w.dyn!.removeObject(h);
    expect(r.w.nodeCount).toBe(nodes0);
  });

  it('a part reaching only into a block that is not loaded is not filed, and a part posed before any block exists draws once its block loads', () => {
    const r = rig();
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 3 })]);
    const h = r.w.dyn!.addObject(makeRec(60, [c]));
    r.w.dyn!.setObjectPose(h, matrix(60, 2, 60));
    const f = frame([60, 8, -30]);
    r.w.cull(f);
    expect(r.w.stats.partsDrawn).toBe(0);
    const s = r.w.addBlock(blockId(0, 0));
    r.w.cull(f);
    expect(r.w.stats.partsDrawn).toBe(1);
    const o = { first: 0, count: 0 }; r.w.dyn!.rowsOf(h, o);
    expect(r.a.parts!.tex.shadow[o.first * 16 + 12]).toBe(s);
    expect(actualLists(r, o.first)).toEqual(expectedLists(r, 60, 60, 3, [{ slot: s, bx: 0, by: 0 }]));
  });
});

describe('dynamic parts: the frame', () => {
  it('a dynamic part on a cell corner next to a static part draws once each: the draw-once stamp is shared, every frame', () => {
    const r = rig();
    const slot = r.w.addBlock(blockId(0, 0));
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 2 })]);
    const st = r.w.addPart(slot, c, matrix(48, 0, 48), 48, 0, 48);
    const h = r.w.dyn!.addObject(makeRec(70, [c]));
    r.w.dyn!.setObjectPose(h, matrix(48, 0, 48));
    const o = { first: 0, count: 0 }; r.w.dyn!.rowsOf(h, o);
    expect(actualLists(r, o.first).length).toBe(4);
    expect(actualLists(r, st).length).toBe(4);
    const f = frame([48, 5, -30]);
    for (let k = 0; k < 3; k++) {
      r.w.cull(f);
      expect(r.w.stats.partsTested).toBe(2);
      expect(r.w.stats.partsDrawn).toBe(2);
      expect(r.w.opaqueCount).toBe(2);
      expect(opaqueRecordsOf(r, o.first).length).toBe(1);
      expect(opaqueRecordsOf(r, st).length).toBe(1);
    }
  });

  it('drawnLastFrame holds the objects whose parts the last cull drew: in view yes, behind the camera, hidden, never posed and level-less no; the array is stable', () => {
    const r = rig();
    r.w.addBlock(blockId(0, 0));
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 2 })]);
    const blind = addChain(r, [-1]); // draws nothing at any level (boundsMesh 0)
    const dyn = r.w.dyn!;
    const vis = dyn.addObject(makeRec(80, [c, c])), behind = dyn.addObject(makeRec(81, [c])), hidden = dyn.addObject(makeRec(82, [c])), never = dyn.addObject(makeRec(83, [c])), nothing = dyn.addObject(makeRec(84, [blind]));
    dyn.setObjectPose(vis, matrix(96, 2, 180));
    dyn.setObjectPose(behind, matrix(96, 2, 20));
    dyn.setObjectPose(hidden, matrix(96, 2, 175)); dyn.hideObject(hidden);
    dyn.setObjectPose(nothing, matrix(96, 2, 178));
    const bits = dyn.drawnLastFrame;
    const f = frame([96, 5, 150]);
    expect(dyn.drawnLastFrameOf(vis)).toBe(false); // no cull yet
    r.w.cull(f);
    expect(dyn.drawnLastFrame).toBe(bits);
    expect(dyn.drawnLastFrameOf(vis)).toBe(true);
    expect([behind, hidden, never, nothing].map((h) => dyn.drawnLastFrameOf(h))).toEqual([false, false, false, false]);
    expect(dyn.drawnLastFrameOf(-1)).toBe(false);
    expect(dyn.drawnLastFrameOf(1e6)).toBe(false);
    expect(r.w.stats.partsDrawn).toBe(2);
    // the camera turns to the other side: the answer follows the latest cull, not an accumulation
    r.w.cull(frame([96, 5, 20]));
    expect(dyn.drawnLastFrameOf(vis)).toBe(true); // 160 m ahead of (96,5,20) too
    dyn.setObjectPose(vis, matrix(96, 2, 10));
    r.w.cull(frame([96, 5, 150]));
    expect(dyn.drawnLastFrameOf(vis)).toBe(false);
    expect(dyn.drawnLastFrame).toBe(bits);
  });

  it('a surface remap reaches the draw list: the remapped batch carries the new slot and bucket, the others and static parts sharing the mesh do not, and clearing it restores', () => {
    const r = rig();
    const slot = r.w.addBlock(blockId(0, 0));
    const m = addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_OPAQUE], { bucket: 3, slotBase: 10, radius: 2 });
    const c = addChain(r, [m]);
    const st = r.w.addPart(slot, c, matrix(40, 0, 40), 40, 0, 40);
    const h = r.w.dyn!.addObject(makeRec(90, [c]));
    r.w.dyn!.setObjectPose(h, matrix(60, 0, 40));
    const o = { first: 0, count: 0 }; r.w.dyn!.rowsOf(h, o);
    const f = frame([50, 5, -30]);
    const slotsOf = (part: number): number[][] => opaqueRecordsOf(r, part).map((x) => [x[1], x[3]]).sort((a, b) => a[1] - b[1]);
    r.w.cull(f);
    expect(slotsOf(o.first)).toEqual([[3, 10], [3, 11]]);
    expect(r.w.dyn!.setRemap(h, new SurfaceRemap([{ from: 11, toSlot: 42, toBucket: 7 }]))).toBe(true);
    r.w.cull(f);
    expect(slotsOf(o.first)).toEqual([[3, 10], [7, 42]]);
    expect(slotsOf(st)).toEqual([[3, 10], [3, 11]]);
    expect(r.w.dyn!.setRemap(h, null)).toBe(true);
    r.w.cull(f);
    expect(slotsOf(o.first)).toEqual([[3, 10], [3, 11]]);
    // a remap does not outlive its object: the handle is reused clean
    r.w.dyn!.setRemap(h, new SurfaceRemap([{ from: 10, toSlot: 1, toBucket: 1 }]));
    r.w.dyn!.removeObject(h);
    const h2 = r.w.dyn!.addObject(makeRec(91, [c]));
    const o2 = { first: -1, count: 0 }; r.w.dyn!.rowsOf(h2, o2);
    expect(o2.first).toBe(o.first); // the rows and the object slot are reused; the handle is not (see the stale-handle test)
    expect(h2).not.toBe(h);
    r.w.dyn!.setObjectPose(h2, matrix(60, 0, 40));
    r.w.cull(f);
    expect(slotsOf(o.first)).toEqual([[3, 10], [3, 11]]);
    expect(r.w.dyn!.setRemap(99999, null)).toBe(false);
  });
});

/** A full env cell id in landblock (bx, by): `0xXXYYCCCC`. */
const cellId = (bx: number, by: number, c: number): number => ((bx << 24) | (by << 16) | c) >>> 0;

describe('dynamic parts: env cell filing', () => {
  it('an object posed with cells is filed in exactly those cell lists and not in the grid; the same cells and matrix write nothing, a new cell set re-files without a new matrix', () => {
    const r = rig();
    const slot = r.w.addBlock(blockId(1, 2));
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 2 })]);
    const h = r.w.dyn!.addObject(makeRec(80, [c, c]));
    const o = { first: 0, count: 0 }; r.w.dyn!.rowsOf(h, o);
    const A = cellId(1, 2, 0x0105), B = cellId(1, 2, 0x0106), C = cellId(1, 2, 0x0107);
    const at = matrix(1 * 192 + 30, 5, 2 * 192 + 30);
    expect(r.w.dyn!.setObjectPose(h, at, null, [A, B])).toBe(true);
    for (let k = 0; k < 2; k++) {
      const i = o.first + k;
      expect(r.w.cellListParts(A)).toContain(i);
      expect(r.w.cellListParts(B)).toContain(i);
      expect(r.w.cellListParts(C)).not.toContain(i);
      expect(actualLists(r, i)).toEqual([]); // the 24 m grid holds nothing of it
      expect(r.w.dyn!.filedLists(i)).toEqual([]);
      expect(r.w.dyn!.filedCells(i).sort()).toEqual([A | 0, B | 0].sort());
      expect(r.w.blockOf[i]).toBe(slot); // the row is bound to the cells' landblock
    }
    expect(r.w.dyn!.stats.filedNodes).toBe(4);
    // identical pose and cells (in another order): nothing happens
    r.w.dyn!.setObjectPose(h, at, null, [B, A]);
    expect(r.w.dyn!.stats.posed).toBe(0);
    r.w.dyn!.beginFrame();
    expect(r.w.dyn!.stats.posed).toBe(2);
    r.w.dyn!.endFrame();
    r.w.dyn!.setObjectPose(h, at, null, [B, A]);
    r.w.dyn!.beginFrame();
    expect(r.w.dyn!.stats).toMatchObject({ posed: 0, skipped: 2, refiles: 0 });
    r.w.dyn!.endFrame();
    // the same matrix in other cells: the filing follows, the old cell loses it
    r.w.dyn!.setObjectPose(h, at, null, [B, C]);
    r.w.dyn!.beginFrame();
    expect(r.w.dyn!.stats.refiles).toBe(2);
    r.w.dyn!.endFrame();
    for (let k = 0; k < 2; k++) {
      expect(r.w.cellListParts(A)).not.toContain(o.first + k);
      expect(r.w.cellListParts(B)).toContain(o.first + k);
      expect(r.w.cellListParts(C)).toContain(o.first + k);
    }
    expect(r.w.dyn!.stats.filedNodes).toBe(4);
  });

  it('indoors then outdoors then indoors: the grid and the cell lists hand the object over without a stray node, and removing the object frees every node', () => {
    const r = rig();
    r.w.addBlock(blockId(0, 0));
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 2 })]);
    const nodes0 = r.w.nodeCount;
    const h = r.w.dyn!.addObject(makeRec(81, [c]));
    const A = cellId(0, 0, 0x0101);
    r.w.dyn!.setObjectPose(h, matrix(50, 0, 50), null, [A]);
    expect(r.w.nodeCount).toBe(nodes0 + 1);
    r.w.dyn!.setObjectPose(h, matrix(50, 0, 50)); // out the door: same matrix, no cells
    expect(r.w.cellListParts(A)).toEqual([]);
    expect(r.w.cellListHead(A)).toBe(-1); // the emptied list is gone, not an empty entry
    expect(actualLists(r, 0).length).toBeGreaterThan(0);
    r.w.dyn!.setObjectPose(h, matrix(50, 0, 50), null, [A], 1);
    expect(actualLists(r, 0)).toEqual([]);
    expect(r.w.nodeCount).toBe(nodes0 + 1);
    // nCells caps the list: a second id past it is ignored
    r.w.dyn!.setObjectPose(h, matrix(50, 0, 50), null, [A, cellId(0, 0, 0x0102)], 1);
    expect(r.w.cellListParts(cellId(0, 0, 0x0102))).toEqual([]);
    r.w.dyn!.hideObject(h);
    expect(r.w.nodeCount).toBe(nodes0);
    expect(r.w.dyn!.filedCells(0)).toEqual([]);
    r.w.dyn!.setObjectPose(h, matrix(50, 0, 50), null, [A]); // the same cells as before the hide: it is filed again
    expect(r.w.cellListParts(A)).toEqual([0]);
    expect(r.w.nodeCount).toBe(nodes0 + 1);
    r.w.dyn!.removeObject(h);
    expect(r.w.nodeCount).toBe(nodes0);
    expect(r.w.cellListHead(A)).toBe(-1);
  });

  it('a dynamic part in a cell survives the cell closing and reopening (removeCell frees only dead parts), and is claimed once per frame when it sits in two lists', () => {
    const r = rig();
    const slot = r.w.ensureCellBlock(blockId(3, 3));
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 1 })]);
    const A = cellId(3, 3, 0x0100), B = cellId(3, 3, 0x0101);
    expect(r.w.openCell(A, slot)).toBe(true);
    const stat = r.w.addCellPart(A, c, matrix(3 * 192 + 5, 0, 3 * 192 + 5), 3 * 192 + 5, 0, 3 * 192 + 5);
    const h = r.w.dyn!.addObject(makeRec(82, [c]));
    r.w.dyn!.setObjectPose(h, matrix(3 * 192 + 6, 0, 3 * 192 + 6), null, [A, B]);
    const i = 0;
    expect(r.w.cellListParts(A).sort()).toEqual([i, stat].sort());
    r.w.cull(frame([3 * 192 + 6, 5, 3 * 192 - 30]));
    // walk both lists the way the cell path does: the dynamic row is found twice and claimed once
    let claimed = 0;
    for (const id of [A, B]) for (let n = r.w.cellListHead(id); n >= 0; n = r.w.nodeNextAt(n)) if (r.w.nodePartAt(n) === i && r.w.claimPart(i)) claimed++;
    expect(claimed).toBe(1);
    expect(r.w.removeCell(A)).toBe(true);
    expect(r.w.cellListParts(A)).toEqual([i]); // the static stab is gone, the dynamic node stays
    expect(r.w.dyn!.stats.filedNodes).toBe(2);
    expect(r.w.openCell(A, r.w.ensureCellBlock(blockId(3, 3)))).toBe(true);
    expect(r.w.cellListParts(A)).toEqual([i]);
    r.w.cull(frame([3 * 192 + 6, 5, 3 * 192 - 30])); // the cell-only block went with the cell and came back: the row is bound to the new slot
    expect(r.w.blockOf[i]).toBe(r.w.slotOf(A));
  });

  it('closing the last cell of a terrain-less block frees the grid nodes a dynamic part had in it, and the part is bound again when the block returns', () => {
    const r = rig();
    const slot = r.w.ensureCellBlock(blockId(3, 3));
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 1 })]);
    const A = cellId(3, 3, 0x0100);
    expect(r.w.openCell(A, slot)).toBe(true);
    const nodes0 = r.w.nodeCount;
    const h = r.w.dyn!.addObject(makeRec(84, [c]));
    r.w.dyn!.setObjectPose(h, matrix(3 * 192 + 6, 0, 3 * 192 + 6)); // outdoors by the host's say, over the cell-only block: filed in its grid lists
    expect(actualLists(r, 0).length).toBeGreaterThan(0);
    expect(r.w.nodeCount).toBeGreaterThan(nodes0);
    expect(r.w.removeCell(A)).toBe(true); // the block was held only by this cell: the slot is freed with it
    expect(r.w.slotOf(A)).toBe(-1);
    expect(r.w.nodeCount).toBe(nodes0);
    expect(r.w.dyn!.stats.filedNodes).toBe(0);
    const back = r.w.addBlock(blockId(3, 3));
    r.w.cull(frame([3 * 192 + 6, 5, 3 * 192 - 30]));
    expect(r.w.blockOf[0]).toBe(back);
    expect(actualLists(r, 0).length).toBeGreaterThan(0);
  });

  it('survives a block unload and reload with its cell filing untouched (the cell lists are not the grid)', () => {
    const r = rig();
    r.w.addBlock(blockId(0, 0));
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 2 })]);
    const h = r.w.dyn!.addObject(makeRec(83, [c]));
    const A = cellId(0, 0, 0x0103);
    r.w.dyn!.setObjectPose(h, matrix(50, 0, 50), null, [A]);
    r.w.removeBlock(blockId(0, 0));
    r.w.cull(frame([50, 5, -30]));
    expect(r.w.cellListParts(A)).toEqual([0]);
    expect(r.w.dyn!.filedCells(0)).toEqual([A | 0]);
    const slot = r.w.addBlock(blockId(0, 0));
    r.w.cull(frame([50, 5, -30]));
    expect(r.w.blockOf[0]).toBe(slot); // the row is re-bound to the reloaded block
    expect(r.w.cellListParts(A)).toEqual([0]);
  });
});

describe('dynamic parts: review fixes (#462)', () => {
  it('F1: a creature indoors is in drawnLastFrame and gets its remap through World.markDrawn, the entry point every list walk uses; a static part draws with no remap and sets no bit', () => {
    const r = rig();
    const slot = r.w.ensureCellBlock(blockId(4, 4));
    const m = addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_OPAQUE], { bucket: 3, slotBase: 10, radius: 1 });
    const c = addChain(r, [m]);
    const A = cellId(4, 4, 0x0100);
    expect(r.w.openCell(A, slot)).toBe(true);
    const stab = r.w.addCellPart(A, c, matrix(4 * 192 + 5, 0, 4 * 192 + 5), 4 * 192 + 5, 0, 4 * 192 + 5);
    const h = r.w.dyn!.addObject(makeRec(85, [c]));
    const other = r.w.dyn!.addObject(makeRec(86, [c]));
    r.w.dyn!.setObjectPose(h, matrix(4 * 192 + 6, 0, 4 * 192 + 6), null, [A]);
    r.w.dyn!.setObjectPose(other, matrix(4 * 192 + 7, 0, 4 * 192 + 7), null, [cellId(4, 4, 0x0101)]); // in a cell nobody walks
    r.w.dyn!.setRemap(h, new SurfaceRemap([{ from: 11, toSlot: 42, toBucket: 7 }]));
    // the REAL env-cell walk (A2.5's cullCells): a dungeon view drawing cell A only
    r.w.setCellDraw(2, false, [A], 1);
    r.w.cull(frame([4 * 192 + 6, 5, 4 * 192 - 30]));
    const o = { first: 0, count: 0 }; r.w.dyn!.rowsOf(h, o);
    const slotsOf = (part: number): number[][] => opaqueRecordsOf(r, part).map((x) => [x[1], x[3]]).sort((a, b) => a[1] - b[1]);
    expect(slotsOf(o.first)).toEqual([[3, 10], [7, 42]]); // the remapped batch carries the new slot and bucket
    expect(slotsOf(stab)).toEqual([[3, 10], [3, 11]]); // the static stab sharing the mesh does not
    expect(r.w.dyn!.drawnLastFrameOf(h)).toBe(true);
    expect(r.w.dyn!.drawnLastFrameOf(other)).toBe(false); // filed in a list the walk never reached
    expect(r.w.markDrawn(stab)).toBeNull();
    // clearing the remap restores, a part filed in two drawn cells draws once, and the bit follows the walk (not drawn when the cell is not)
    r.w.dyn!.setRemap(h, null);
    r.w.dyn!.setObjectPose(h, matrix(4 * 192 + 6, 0, 4 * 192 + 6), null, [A, cellId(4, 4, 0x0101)]);
    r.w.setCellDraw(2, false, [A, cellId(4, 4, 0x0101)], 2);
    r.w.cull(frame([4 * 192 + 6, 5, 4 * 192 - 30]));
    expect(slotsOf(o.first)).toEqual([[3, 10], [3, 11]]);
    expect(r.w.dyn!.drawnLastFrameOf(other)).toBe(true); // now its cell is drawn too
    r.w.setCellDraw(2, false, [], 0);
    r.w.cull(frame([4 * 192 + 6, 5, 4 * 192 - 30]));
    expect(r.w.dyn!.drawnLastFrameOf(h)).toBe(false);
  });

  it('G1: the drawn bitmap is indexed by slot (handle % cap) and agrees with drawnLastFrameOf for a handle of the third generation; G2: a removed object\'s bit does not read as drawn for the next object in the slot', () => {
    const r = rig();
    r.w.addBlock(blockId(0, 0));
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 2 })]);
    const cap = r.w.dyn!.cap;
    let h = r.w.dyn!.addObject(makeRec(70, [c]));
    r.w.dyn!.removeObject(h);
    h = r.w.dyn!.addObject(makeRec(71, [c]));
    r.w.dyn!.removeObject(h);
    h = r.w.dyn!.addObject(makeRec(72, [c])); // the same slot, third generation
    expect(h).toBe(2 * cap);
    r.w.dyn!.setObjectPose(h, matrix(10, 0, 10));
    r.w.cull(frame([10, 5, -30]));
    const x = h % cap;
    expect((r.w.dyn!.drawnLastFrame[x >> 5] & (1 << (x & 31))) !== 0).toBe(true);
    expect(r.w.dyn!.drawnLastFrameOf(h)).toBe(true);
    // G2: remove it and add another object: the bit it earned is gone before any cull
    expect(r.w.dyn!.removeObject(h)).toBe(true);
    const next = r.w.dyn!.addObject(makeRec(73, [c]));
    expect(next % cap).toBe(x);
    expect(r.w.dyn!.drawnLastFrameOf(next)).toBe(false);
    r.w.dyn!.setObjectPose(next, matrix(10, 0, 10));
    r.w.cull(frame([10, 5, -30]));
    expect(r.w.dyn!.drawnLastFrameOf(next)).toBe(true);
  });

  it('G1: handles stay below 2^31: the reuse count wraps after floor(2^31 / cap) reuses of a slot, and the object of the wrapped handle is live', () => {
    const r = rig();
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 1 })]);
    const rec = makeRec(74, [c]);
    const cap = r.w.dyn!.cap;
    const reuses = Math.floor(0x7fffffff / cap) + 3;
    let max = 0, h = -1;
    for (let k = 0; k < reuses; k++) {
      h = r.w.dyn!.addObject(rec);
      if (h > max) max = h;
      r.w.dyn!.removeObject(h);
    }
    h = r.w.dyn!.addObject(rec);
    expect(max).toBeLessThan(0x7fffffff);
    expect(h).toBeGreaterThanOrEqual(0);
    expect(h).toBeLessThan(0x7fffffff);
    expect(r.w.dyn!.isLive(h)).toBe(true);
  });

  it('G3: a creature that leaves every cell gets the no-light-set value back on its rows', () => {
    const r = rig();
    const slot = r.w.ensureCellBlock(blockId(6, 6));
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 1 })]);
    const A = cellId(6, 6, 0x0100);
    expect(r.w.openCell(A, slot)).toBe(true);
    const h = r.w.dyn!.addObject(makeRec(75, [c]));
    r.w.dyn!.setObjectPose(h, matrix(6 * 192 + 6, 0, 6 * 192 + 6), null, [A]);
    r.w.setCellDraw(2, false, [A], 1);
    r.w.cull(frame([6 * 192 + 6, 5, 6 * 192 - 30]));
    const o = { first: 0, count: 0 }; r.w.dyn!.rowsOf(h, o);
    const sh = r.a.parts!.tex.shadow;
    expect(sh[o.first * 16 + 13]).toBeGreaterThanOrEqual(255); // the cell walk marked it an object of a cell's light set
    r.w.dyn!.setObjectPose(h, matrix(6 * 192 + 6, 0, 6 * 192 + 6)); // out the door
    expect(sh[o.first * 16 + 13]).toBe(-1);
  });

  it('F2: a cell named twice is filed once, one pose with [A, A] then [A] leaves no stranded node, and [A, A] is not the same set as [A, B]', () => {
    const r = rig();
    r.w.addBlock(blockId(0, 0));
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 1 })]);
    const nodes0 = r.w.nodeCount;
    const h = r.w.dyn!.addObject(makeRec(87, [c]));
    const A = cellId(0, 0, 0x0105), B = cellId(0, 0, 0x0106);
    r.w.dyn!.setObjectPose(h, matrix(50, 0, 50), null, [A, A]);
    expect(r.w.nodeCount).toBe(nodes0 + 1);
    expect(r.w.dyn!.filedCells(0)).toEqual([A | 0]);
    r.w.dyn!.beginFrame(); r.w.dyn!.endFrame(); // roll the per-frame counters
    r.w.dyn!.setObjectPose(h, matrix(50, 0, 50), null, [A]); // same set: nothing to do
    r.w.dyn!.beginFrame();
    expect(r.w.dyn!.stats.posed).toBe(0);
    r.w.dyn!.endFrame();
    r.w.dyn!.setObjectPose(h, matrix(50, 0, 50), null, [A, A]); // and naming it twice is the same set too
    r.w.dyn!.beginFrame();
    expect(r.w.dyn!.stats).toMatchObject({ posed: 0, skipped: 1 });
    r.w.dyn!.endFrame();
    r.w.dyn!.setObjectPose(h, matrix(50, 0, 50), null, [A, A]);
    r.w.dyn!.setObjectPose(h, matrix(50, 0, 50), null, [A, B]); // a real change that a count-only compare would miss
    expect(r.w.cellListParts(B)).toEqual([0]);
    expect(r.w.nodeCount).toBe(nodes0 + 2);
    r.w.dyn!.setObjectPose(h, matrix(50, 0, 50), null, [B, B, B, A, A]);
    expect(r.w.nodeCount).toBe(nodes0 + 2);
    r.w.dyn!.removeObject(h);
    expect(r.w.nodeCount).toBe(nodes0);
    expect(r.w.cellListParts(A)).toEqual([]);
    expect(r.w.cellListParts(B)).toEqual([]);
  });

  it('F3: the row binds to the first named cell whose landblock has a slot, not only the first named cell', () => {
    const r = rig();
    r.w.addBlock(blockId(0, 0)); // so the cell block's slot is not the default 0 a never-written row would also read
    const slot = r.w.ensureCellBlock(blockId(5, 5));
    expect(slot).not.toBe(0);
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 1 })]);
    const A = cellId(5, 5, 0x0100), gone = cellId(9, 9, 0x0100);
    expect(r.w.openCell(A, slot)).toBe(true);
    const h = r.w.dyn!.addObject(makeRec(88, [c]));
    // the sphere centre is inside no loaded block, and the first named cell's landblock has no slot
    r.w.dyn!.setObjectPose(h, matrix(-500, 0, -500), null, [gone, A]);
    expect(r.w.blockOf[0]).toBe(slot);
    expect(r.a.parts!.tex.shadow[0 * 16 + 12]).toBe(slot); // what the shader receives
    expect(r.w.cellListParts(A)).toEqual([0]);
  });

  it('F4: a part-texture upload goes to the part texture when the cache believes it is bound but another unit is active (a bind on another unit left it active)', () => {
    const r = rig();
    r.w.addBlock(blockId(0, 0));
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 1 })]);
    const h = r.w.dyn!.addObject(makeRec(89, [c]));
    r.w.dyn!.setObjectPose(h, matrix(10, 0, 10));
    r.a.beginFrame(frame([10, 5, -30])); r.a.drawOpaque(TARGET); // binds the part texture on its unit, then the other tables on theirs: the last unit bound is active
    const tex = r.a.parts!.tex.texture as unknown as (typeof r.fake.textures)[number];
    const before = tex.uploads.length;
    r.a.cache.bindTexture2D(7, r.fake.gl.createTexture()); // another unit is now the active one, tracked by the cache
    r.w.dyn!.setObjectPose(h, matrix(11, 0, 10));
    r.a.parts!.flush(); // the cache's shadow says the part texture is already on its unit, so bindTexture2D does nothing: the flush must activate the unit itself
    expect(tex.uploads.length).toBe(before + 1);
    expect(tex.uploads.at(-1)!.y).toBe(0);
  });

  it('F5: a band size that is not a finite number >= 0 throws instead of corrupting the part index space', () => {
    for (const bad of [NaN, Infinity, -1, -Infinity, '16' as unknown as number]) expect(() => rig({ dynamicParts: bad }), String(bad)).toThrow(/dynamicParts/);
    expect(() => rig({ dynamicParts: 0 })).not.toThrow();
    expect(() => rig({ dynamicParts: 16.9 })).not.toThrow();
  });

  it('F6: a handle kept past removeObject is refused by every call, whatever object took the slot since', () => {
    const r = rig();
    r.w.addBlock(blockId(0, 0));
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 1 })]);
    const old = r.w.dyn!.addObject(makeRec(60, [c]));
    expect(r.w.dyn!.removeObject(old)).toBe(true);
    const fresh = r.w.dyn!.addObject(makeRec(61, [c]));
    expect(fresh).not.toBe(old);
    const o = { first: -1, count: 0 };
    expect(r.w.dyn!.rowsOf(fresh, o)).toBe(true);
    r.w.dyn!.setObjectPose(fresh, matrix(30, 0, 30));
    expect(r.w.dyn!.isLive(old)).toBe(false);
    expect(r.w.dyn!.setObjectPose(old, matrix(90, 0, 90))).toBe(false);
    expect(r.w.dyn!.hideObject(old)).toBe(false);
    expect(r.w.dyn!.setRemap(old, null)).toBe(false);
    expect(r.w.dyn!.rowsOf(old, { first: 0, count: 0 })).toBe(false);
    expect(r.w.dyn!.drawnLastFrameOf(old)).toBe(false);
    expect(r.w.dyn!.removeObject(old)).toBe(false);
    expect(r.w.dyn!.isLive(fresh)).toBe(true); // the new object was not touched by any of it
    expectClose(rowMatrix(r, o.first), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 30, 0, 30, 1]);
    for (const bad of [-1, 1.5, NaN, 1e9]) expect(r.w.dyn!.isLive(bad)).toBe(false);
  });
});

describe('dynamic parts: upload stats', () => {
  it('100 moving objects of 5 parts dirty 2 adjacent rows of the part texture: one upload run; the same count of movers scattered through the texture takes one run each', () => {
    const r = rig();
    r.w.addBlock(blockId(0, 0));
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 2 })]);
    const hs: number[] = [];
    for (let k = 0; k < 100; k++) hs.push(r.w.dyn!.addObject(makeRec(100 + k, [c, c, c, c, c])));
    const move = (dx: number): void => hs.forEach((h, k) => r.w.dyn!.setObjectPose(h, matrix(10 + (k % 20) * 8 + dx, 0, 10 + Math.floor(k / 20) * 30)));
    const frameOnce = (): void => { r.a.beginFrame(frame([96, 30, -250])); r.a.drawOpaque(TARGET); r.a.drawAlpha(TARGET); };
    move(0); frameOnce();
    expect(r.a.uploadStats.partRuns).toBe(1); // the whole texture, once
    expect(r.a.parts!.tex.frameFullUploads).toBe(1);
    const rowBytes = r.a.parts!.tex.width * 16;
    for (let step = 1; step <= 3; step++) {
      move(step * 0.5); frameOnce();
      expect(r.w.dyn!.stats.posed).toBe(500);
      expect(r.a.uploadStats.partRuns).toBe(1);
      expect(r.a.uploadStats.partBytes).toBe(2 * rowBytes); // rows 0 and 1 hold parts 0..499 (256 a row)
      expect(r.a.parts!.tex.frameFullUploads).toBe(0);
    }
    // churn: free every third object and add new ones; first fit keeps them inside the band's low rows
    for (let k = 0; k < 100; k += 3) r.w.dyn!.removeObject(hs[k]);
    for (let k = 0; k < 34; k++) hs[k * 3 < 100 ? k * 3 : 0] = r.w.dyn!.addObject(makeRec(300 + k, [c, c, c, c, c]));
    const max = { first: 0, count: 0 };
    let top = 0;
    for (const h of hs) if (r.w.dyn!.rowsOf(h, max)) top = Math.max(top, max.first + max.count);
    expect(top).toBeLessThanOrEqual(500);
    // positive control: the same number of movers one per 600 parts (every third texture row) is 100 runs, so the metric can see fragmentation
    const scattered = rig();
    const base = scattered.w.dynCap;
    for (let k = 0; k < 100; k++) scattered.a.parts!.set(base + k * 600, matrix(k, 0, 0), [0, 0, 0], 0);
    scattered.a.parts!.flush(); // the first flush is the whole-texture upload
    scattered.a.parts!.tex.resetFrameStats();
    for (let k = 0; k < 100; k++) scattered.a.parts!.set(base + k * 600, matrix(k + 1, 0, 0), [0, 0, 0], 0);
    scattered.a.parts!.flush();
    expect(scattered.a.parts!.tex.frameRuns).toBe(100);
    expect(scattered.a.parts!.tex.frameBytes).toBe(100 * scattered.a.parts!.tex.width * 16);
  });

  it('the part rows the uploads cover are the band rows the objects own (what the GPU receives)', () => {
    const r = rig();
    r.w.addBlock(blockId(0, 0));
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 2 })]);
    const hs = [0, 1, 2].map((k) => r.w.dyn!.addObject(makeRec(400 + k, [c, c, c, c, c, c, c, c, c, c])));
    const frameOnce = (): void => { r.a.beginFrame(frame([96, 30, -250])); r.a.drawOpaque(TARGET); };
    hs.forEach((h, k) => r.w.dyn!.setObjectPose(h, matrix(10 + k * 20, 0, 30)));
    frameOnce();
    const tex = r.a.parts!.tex.texture as unknown as (typeof r.fake.textures)[number];
    expect(tex).toBeTruthy();
    const mark = tex!.uploads.length;
    hs.forEach((h, k) => r.w.dyn!.setObjectPose(h, matrix(11 + k * 20, 0, 30)));
    frameOnce();
    const sent = tex!.uploads.slice(mark);
    expect(sent.length).toBe(1);
    expect(sent[0].y).toBe(0);
    expect(sent[0].h).toBe(1); // 30 parts, all inside texture row 0
    const o = { first: 0, count: 0 }; r.w.dyn!.rowsOf(hs[2], o);
    expect(o.first + o.count).toBe(30);
    expectClose(rowMatrix(r, o.first), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 51, 0, 30, 1]);
  });
});

describe('dynamic parts: no allocation per frame', () => {
  it('posing 30 objects (rest and animated) across cell and block edges, then cull and draw, allocates nothing once warm; the probe sees an allocation when one is added', () => {
    const r = rig();
    [0, 1, 2].forEach((bx) => r.w.addBlock(blockId(bx, 0)));
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP], { radius: 3 })]);
    const hs: number[] = [];
    for (let k = 0; k < 30; k++) hs.push(r.w.dyn!.addObject(makeRec(500 + k, [c, c, c, c], { indices: [0, 1, 2, 3], scales: [null, { x: 1, y: 1, z: 1.2 }, null, null] })));
    type MutFrame = { origin: { x: number; y: number; z: number }; orientation: { x: number; y: number; z: number; w: number } };
    const frames: MutFrame[] = [0, 1, 2, 3].map((k) => ({ origin: { x: k, y: 0, z: 0.5 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }));
    const entry = new Float64Array(16);
    entry[0] = entry[5] = entry[10] = entry[15] = 1;
    let t = 0;
    const f = frame([288, 30, -120]);
    const cellsA = new Uint32Array([cellId(1, 0, 0x0105), cellId(1, 0, 0x0106)]), cellsB = new Uint32Array([cellId(2, 0, 0x0107)]);
    const once = (): void => {
      t++;
      for (let k = 0; k < hs.length; k++) {
        entry[12] = 5 + ((t * 0.9 + k * 17) % 570); entry[13] = 1; entry[14] = 20 + k * 5; // in place: a fresh matrix per pose would be the test's own allocation
        const a = t * 0.01 + k;
        const fr = frames[k & 3];
        fr.orientation.z = Math.sin(a) * 0.3; fr.orientation.w = Math.sqrt(1 - fr.orientation.z * fr.orientation.z);
        r.w.dyn!.setObjectPose(hs[k], entry, k & 1 ? frames : null, k % 5 === 0 ? (t & 64 ? cellsA : cellsB) : null); // every fifth object is indoors, and changes cells every 64 frames
      }
      r.a.beginFrame(f); r.a.drawOpaque(TARGET); r.a.drawAlpha(TARGET);
    };
    try {
      for (let i = 0; i < 4; i++) once(); // real fake-GL frames first: uploads and first binds happen here (a quiet fake from frame 0 never keeps a texture, so every frame re-uploads)
      r.fake.setQuiet(true);
      for (let i = 0; i < 6000; i++) once(); // JIT warm-up; node pool, lists and per-part records reach their working size
      expect(r.w.dyn!.stats.refiles).toBeGreaterThanOrEqual(0);
      const growth = r.w.growEvents;
      const delta = youngGrowth(once, 6000);
      expect(delta).toBeGreaterThanOrEqual(0);
      expect(delta).toBeLessThan(100_000);
      expect(r.w.growEvents).toBe(growth);
      // positive control 1: the probe measures a known allocation
      expect(controlGrowth()).toBeGreaterThan(250_000);
      // positive control 2: one 32-float scratch allocated per frame inside this very loop is visible
      let keep: Float64Array | null = null;
      const control = youngGrowth(() => { once(); keep = new Float64Array(32); }, 6000);
      void keep;
      expect(control).toBeGreaterThan(250_000);
      expect(r.w.dyn!.stats.posed).toBe(30 * 4); // every part really moved in that loop: the zero is not an idle loop's
    } finally {
      r.fake.setQuiet(false);
    }
  }, 180_000);
});

describe('dynamic parts: through the Acgl2 facade', () => {
  it('addDynamicObject needs the model library, an unhealthy or band-less world refuses clearly', () => {
    const r = rig({ dynamicParts: 0 });
    expect(() => r.a.addDynamicObject(0x02000001)).toThrow(/acgl2/);
    expect(r.a.uploadStats).toEqual({ partBytes: 0, partRuns: 0, partFullUploads: 0 });
  });
});
