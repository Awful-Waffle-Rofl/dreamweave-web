/**
 * acgl2 billboard degrade modes (A4.2): a part whose active degrade level is a billboard mode (2-5) is re-oriented toward the viewer every
 * frame by `World.cull`, keeping its position and scale; only billboard parts are touched; nothing allocates per frame; the dirty rows coalesce
 * with every other row write into the one upload. No dats: models are hand-built arena meshes in a synthetic ModelStore, on the fake GL.
 *
 * Reference: the three.js side of the same arithmetic, the calls `SceneryInstancePool.orientRow` makes (Matrix4.decompose, the renderer's
 * `billboardRotation` wrapper, Matrix4.compose), with the viewer heading taken from the same three places (land cell centre beyond 50 m,
 * object origin beyond the object sort distance, else the part's sort centre). Plus hand-derived golden matrices computed on paper, which
 * depend on neither renderer.
 */
import { getHeapSpaceStatistics } from 'node:v8';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  Acgl2, BatchTable, PART_CELL, PIPE_MESH_OPAQUE, World,
  type ChainRec, type FrameInput, type MeshArena, type ModelStore,
} from '../packages/acgl2/src/index.js';
import { billboardRotation, DegradeLod, type DegradeChain } from '../packages/renderer/src/models/DegradeLod.js';
import { composeInto, decomposeInto } from '../packages/acgl2/src/world/Billboard.js';
import { REC_INTS } from '../packages/acgl2/src/draw/Executor.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { blockId, makeRec, matrix } from './_harness/acgl2WorldRig.ts';

interface Rig {
  a: Acgl2;
  w: World;
  batches: BatchTable;
  meshes: Array<{ batchStart: number; batchEnd: number; ordered: boolean; cx: number; cy: number; cz: number; radius: number; lx?: number; ly?: number; lz?: number; lradius?: number; triangles: number }>;
  chains: ChainRec[];
}

function rig(dynamicParts = 0): Rig {
  const fake = createFakeGl();
  const a = new Acgl2({ gl: fake.gl, dynamicParts });
  expect(a.finishPrograms()).toBeNull();
  const batches = new BatchTable();
  const meshes: Rig['meshes'] = [];
  const chains: ChainRec[] = [];
  const store: ModelStore = { batches, meshes, chains, rebuildArena(_arena: MeshArena) { /* never a context restore here */ } };
  a.world!.store = store;
  return { a, w: a.world!, batches, meshes, chains };
}

/** One opaque one-triangle mesh whose bounding sphere is (centre, radius) in part-local render space. */
function addMesh(r: Rig, radius = 1, centre: [number, number, number] = [0, 0, 0]): number {
  const geom = {
    positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), normals: new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]),
    uvs: new Float32Array(6), indices: new Uint16Array([0, 1, 2]), surfaceIndices: [0],
  };
  const rec = r.a.arena!.add(geom, () => ({ slot: 0, list: 'opaque' as const }));
  const start = r.batches.n;
  for (const b of rec.batches) r.batches.push(PIPE_MESH_OPAQUE, 0, b.surfaceSlot, b.firstIndex, b.count);
  r.meshes.push({ batchStart: start, batchEnd: r.batches.n, ordered: false, cx: centre[0], cy: centre[1], cz: centre[2], radius, triangles: 1 });
  return r.meshes.length - 1;
}

type Level = { mode: number; ideal: number };
/** A chain with one mesh per level; `sort` is the level-0 sort centre in part-local space. */
function addChain(r: Rig, levels: Level[], mesh: number, sort: [number, number, number] = [0, 0, 0]): number {
  const degrades = levels.map((l, k) => ({ gfxObjId: 1 + k, degradeMode: l.mode, minDist: 0, idealDist: l.ideal, maxDist: l.ideal }));
  r.chains.push({
    gfxId: 0x01000000 + r.chains.length, degrades: degrades as never, levelMesh: Int32Array.from(levels.map(() => mesh)),
    sortX: sort[0], sortY: sort[1], sortZ: sort[2], boundsMesh: mesh, key: r.chains.length, refs: 0, dead: false,
  });
  return r.chains.length - 1;
}
const PLAIN: Level[] = [{ mode: 1, ideal: 1e9 }];
const always = (mode: number): Level[] => [{ mode, ideal: 1e9 }];
/** Level 0 (up to 80 m at the default Degrade Distance 50) is a plain level; beyond it the part is a billboard of `mode`. */
const nearPlainFarBillboard = (mode: number): Level[] => [{ mode: 1, ideal: 30 }, { mode, ideal: 1e9 }];

/** Column-major affine from a unit quaternion, a position and a scale (three.js, an independent maker of test matrices). */
function trs(p: [number, number, number], q: [number, number, number, number], s: [number, number, number]): Float64Array {
  const e = new THREE.Matrix4().compose(new THREE.Vector3(...p), new THREE.Quaternion(...q).normalize(), new THREE.Vector3(...s)).elements;
  return Float64Array.from(e);
}

/** A look-at view (f64) from `eye` toward `at` with a 60 degree perspective, so the target is always in view. */
function lookFrame(eye: [number, number, number], at: [number, number, number]): FrameInput {
  const z = new THREE.Vector3(eye[0] - at[0], eye[1] - at[1], eye[2] - at[2]).normalize();
  const x = new THREE.Vector3(0, 1, 0).cross(z).normalize();
  const y = new THREE.Vector3().crossVectors(z, x);
  const view = new Float64Array([
    x.x, y.x, z.x, 0, x.y, y.y, z.y, 0, x.z, y.z, z.z, 0,
    -(x.x * eye[0] + x.y * eye[1] + x.z * eye[2]), -(y.x * eye[0] + y.y * eye[1] + y.z * eye[2]), -(z.x * eye[0] + z.y * eye[1] + z.z * eye[2]), 1,
  ]);
  const f = 1 / Math.tan((60 * Math.PI) / 360), near = 0.5, far = 4000, asp = 1.5;
  const proj = new Float32Array([f / asp, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]);
  return {
    view, proj, cameraPos: new Float64Array(eye),
    env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null },
    degMul: 0, outputSrgb: true, frameNo: 1,
  };
}

const BX = 0x0a * 192, BZ = 0x0b * 192;
const BLOCK_ID = 0x0a0b0000;

/** The 12 pose floats of part `i` in the matrix texture, rebuilt as the column-major world matrix (block origin added back, f64). */
function rowMatrix(r: Rig, i: number, slot: number): Float64Array {
  const sh = r.a.parts!.tex.shadow;
  const o = i * 16;
  const bo = [r.w.blockOrigins[slot * 3], r.w.blockOrigins[slot * 3 + 1], r.w.blockOrigins[slot * 3 + 2]];
  return Float64Array.from([
    sh[o], sh[o + 4], sh[o + 8], 0, sh[o + 1], sh[o + 5], sh[o + 9], 0, sh[o + 2], sh[o + 6], sh[o + 10], 0,
    sh[o + 3] + bo[0], sh[o + 7] + bo[1], sh[o + 11] + bo[2], 1,
  ]);
}

/** Largest |difference| of the 3x3 rotation-scale block, and of the translation against the f32 block-relative store. */
function poseDiff(got: Float64Array, want: ArrayLike<number>, slot: number, w: World): { lin: number; pos: number } {
  let lin = 0;
  for (const k of [0, 1, 2, 4, 5, 6, 8, 9, 10]) lin = Math.max(lin, Math.abs(got[k] - want[k]));
  let pos = 0;
  for (let k = 0; k < 3; k++) pos = Math.max(pos, Math.abs(got[12 + k] - (Math.fround(want[12 + k] - w.blockOrigins[slot * 3 + k]) + w.blockOrigins[slot * 3 + k])));
  return { lin, pos };
}

/**
 * The three.js pose of a billboard part: SceneryInstancePool.orientRow's calls. `from` (the viewer heading source) follows the pool: the land
 * cell centre at the viewer's height beyond 50 m (CLandCell::GetViewerDistance), else the object origin beyond the object sort distance, else
 * the sort centre carried through the part matrix.
 */
function threePose(mode: number, m: Float64Array, origin: [number, number, number], sort: [number, number, number], cam: [number, number, number], objDistSq: number): Float64Array {
  const M = new THREE.Matrix4().fromArray(m as unknown as number[]);
  const p = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3();
  M.decompose(p, q, s);
  const cell = new THREE.Vector3((Math.floor(origin[0] / 24) + 0.5) * 24, cam[1], (Math.floor(origin[2] / 24) + 0.5) * 24);
  const cellDist = Math.hypot(cell.x - cam[0], cell.z - cam[2]);
  let from: THREE.Vector3;
  if (cellDist > 50) from = cell;
  else if ((origin[0] - cam[0]) ** 2 + (origin[2] - cam[2]) ** 2 >= objDistSq) from = new THREE.Vector3(...origin);
  else from = new THREE.Vector3(...sort).applyMatrix4(M);
  const bq = billboardRotation(mode, q, from, new THREE.Vector3(...cam));
  return Float64Array.from(new THREE.Matrix4().compose(p, bq, s).elements);
}

describe('acgl2 billboard parts: poses', () => {
  it('golden: a Billboard (mode 2) part with the viewer east of it faces +X (hand-derived), keeps position and scale', () => {
    // Worked on paper (render axes): part at P, viewer at P + (10, 0, 0). Heading d = P - viewer = (-1, 0, 0). x = up x d = (0, 0, 1);
    // y = d x x = (0, 1, 0); basis (x, y, d) columns = [[0, 0, -1], [0, 1, 0], [1, 0, 0]] (rows), a -90 degree turn about +Y. Scale 2 in every column.
    const r = rig();
    const slot = r.w.addBlock(BLOCK_ID);
    const c = addChain(r, always(2), addMesh(r));
    const P: [number, number, number] = [BX + 40, 7, BZ + 60];
    const i = r.w.addPart(slot, c, trs(P, [0, 0, 0, 1], [2, 2, 2]), P[0], P[1], P[2]);
    expect(r.w.isBillboardPart(i)).toBe(true);
    r.w.cull(lookFrame([P[0] + 10, P[1], P[2]], P));
    expect(r.w.isBillboardOriented(i)).toBe(true);
    const got = rowMatrix(r, i, slot);
    const want = [0, 0, 2, 0, 0, 2, 0, 0, -2, 0, 0, 0, P[0], P[1], P[2], 1];
    const d = poseDiff(got, want, slot, r.w);
    expect(d.lin).toBeLessThan(1e-6);
    expect(d.pos).toBe(0);
    // The viewer on the -Z side (the side the quad is textured for) leaves the identity orientation (scale kept).
    r.w.cull(lookFrame([P[0], P[1], P[2] - 10], P));
    const id = poseDiff(rowMatrix(r, i, slot), [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, P[0], P[1], P[2], 1], slot, r.w);
    expect(id.lin).toBeLessThan(1e-6);
  });

  it('golden: an AroundZ (mode 5) part spins about their own axis only', () => {
    // Mode 5 = AC local Z = render +Y (up): a cylindrical billboard. Part with identity rotation, viewer east: the heading projected on the plane
    // perpendicular to +Y is (-1, 0, 0), which becomes render local axis "target AC y = render Z"; axis (0,1,0) is kept; third = a x x.
    // slots for mode 5 are [1, 2, 0]: cols[1] = a = (0,1,0), cols[2] = x = (-1,0,0), cols[0] = y = a x x = (0,1,0)x(-1,0,0) = (0, 0, 1).
    // Rows of the basis [c0 c1 c2]: [[0, 0, -1], [0, 1, 0], [1, 0, 0]] - the same -90 degree turn about +Y as the full billboard, since the
    // viewer is level with the part. Raise the viewer: the axis-locked part must NOT pitch.
    const r = rig();
    const slot = r.w.addBlock(BLOCK_ID);
    const c = addChain(r, always(5), addMesh(r));
    const P: [number, number, number] = [BX + 40, 7, BZ + 60];
    const i = r.w.addPart(slot, c, trs(P, [0, 0, 0, 1], [1, 1, 1]), P[0], P[1], P[2]);
    r.w.cull(lookFrame([P[0] + 10, P[1] + 8, P[2]], P));
    const d = poseDiff(rowMatrix(r, i, slot), [0, 0, 1, 0, 0, 1, 0, 0, -1, 0, 0, 0, P[0], P[1], P[2], 1], slot, r.w);
    expect(d.lin).toBeLessThan(1e-6);
    // The same viewer height on a mode 2 part pitches it (a different matrix): the two modes are not the same pose.
    const c2 = addChain(r, always(2), addMesh(r));
    const j = r.w.addPart(slot, c2, trs([P[0] + 3, P[1], P[2]], [0, 0, 0, 1], [1, 1, 1]), P[0] + 3, P[1], P[2]);
    r.w.cull(lookFrame([P[0] + 10, P[1] + 8, P[2]], P));
    const g2 = rowMatrix(r, j, slot);
    expect(Math.abs(g2[5] - 1)).toBeGreaterThan(1e-3);
  });

  it('parity with the three.js pose over a camera grid: modes 2, 4, 5 and 3, three heading sources, a rotated and a mirrored non-uniform part, within 1e-5', () => {
    const r = rig();
    const slot = r.w.addBlock(BLOCK_ID);
    const odSq = World.objectDistance2dSq(0);
    const sortLocal: [number, number, number] = [0.3, 1.7, -0.4];
    const cases: Array<{ mode: number; m: Float64Array; origin: [number, number, number]; i: number }> = [];
    let n = 0;
    for (const mode of [2, 3, 4, 5]) {
      const mesh = addMesh(r, 2, [0, 1.5, 0.2]);
      const c = addChain(r, always(mode), mesh, sortLocal);
      for (const variant of [0, 1]) {
        const P: [number, number, number] = [BX + 70 + n * 3.1, 11 + n, BZ + 90 - n * 2.3];
        // The object origin is not the part position (a Setup part): offset it so the origin and sort-centre headings differ.
        const origin: [number, number, number] = [P[0] - 1.9, P[1] - 0.6, P[2] + 2.2];
        const m = variant === 0
          ? trs(P, [0.2, 0.5, -0.3, 0.8], [1.5, 2.2, 1.1])
          : trs(P, [-0.4, 0.1, 0.6, 0.7], [-1.3, 0.9, 1.2]); // negative x scale: the determinant is negative, three.js flips sx in decompose
        const i = r.w.addPart(slot, c, m, origin[0], origin[1], origin[2]);
        cases.push({ mode, m, origin, i });
        n++;
      }
    }
    expect(r.w.billboardParts).toBe(cases.length);
    // Distances span the three heading sources: within the 25 m object sort distance (sort centre), 25-50 m (object origin), beyond 50 m (land cell centre).
    const dists = [4, 12, 24, 31, 44, 49, 53, 75, 160, 420];
    const dirs: Array<[number, number, number]> = [[0.2, 0.1, -1], [1, 0.3, 0.2], [-0.7, 0.5, 0.6], [0.4, 0.9, -0.5], [-1, 0.05, -0.3], [0.1, 0.2, 1]];
    let compared = 0;
    const sources = new Set<string>();
    let worstLin = 0, worstPos = 0;
    for (const dist of dists) {
      for (const dir of dirs) {
        const len = Math.hypot(...dir);
        for (const cs of cases) {
          const at: [number, number, number] = [cs.m[12], cs.m[13], cs.m[14]];
          const cam: [number, number, number] = [at[0] + dir[0] / len * dist, at[1] + dir[1] / len * dist, at[2] + dir[2] / len * dist];
          r.w.cull(lookFrame(cam, at));
          expect(r.w.isBillboardOriented(cs.i)).toBe(true);
          const want = threePose(cs.mode, cs.m, cs.origin, sortLocal, cam, odSq);
          const d = poseDiff(rowMatrix(r, cs.i, slot), want, slot, r.w);
          worstLin = Math.max(worstLin, d.lin); worstPos = Math.max(worstPos, d.pos);
          const cellDist = Math.hypot((Math.floor(cs.origin[0] / 24) + 0.5) * 24 - cam[0], (Math.floor(cs.origin[2] / 24) + 0.5) * 24 - cam[2]);
          sources.add(cellDist > 50 ? 'cell' : (cs.origin[0] - cam[0]) ** 2 + (cs.origin[2] - cam[2]) ** 2 >= odSq ? 'origin' : 'center');
          compared++;
        }
      }
    }
    expect([...sources].sort()).toEqual(['cell', 'center', 'origin']);
    expect(compared).toBe(dists.length * dirs.length * cases.length);
    expect(worstLin).toBeLessThan(1e-5);
    expect(worstPos).toBe(0); // the position is the f32 store of (matrix translation - block origin): the same rounding the base placement gets
    // The pose changed from the placement (this is not an identity pass-through).
    expect(poseDiff(rowMatrix(r, cases[0].i, slot), cases[0].m, slot, r.w).lin).toBeGreaterThan(1e-3);
  });

  it('decompose / compose round-trip a rotated, scaled, mirrored matrix to the f64 base (the restore path is exact up to rounding)', () => {
    const m = trs([100.5, -3, 22], [0.3, -0.2, 0.5, 0.7], [-1.4, 2, 0.8]);
    const pos = new Float64Array(3), sc = new Float64Array(3), q = { x: 0, y: 0, z: 0, w: 1 }, out = new Float64Array(16);
    decomposeInto(m, pos, q, sc);
    composeInto(out, pos, q, sc);
    for (let k = 0; k < 16; k++) expect(Math.abs(out[k] - m[k])).toBeLessThan(1e-12);
  });
});

describe('acgl2 billboard parts: unchanged poses are not rewritten', () => {
  it('a second identical cull makes zero setPose calls and leaves every row byte-identical; moving the camera rewrites them all, a still camera again none', () => {
    const r = rig();
    const slot = r.w.addBlock(BLOCK_ID);
    const mesh = addMesh(r);
    const bb = addChain(r, always(2), mesh);
    const P: [number, number, number] = [BX + 80, 5, BZ + 80];
    const ids: number[] = [];
    for (let k = 0; k < 12; k++) ids.push(r.w.addPart(slot, bb, trs([P[0] + k * 2, P[1], P[2] + (k % 3)], [0, 0, 0, 1], [1, 1, 1]), P[0] + k * 2, P[1], P[2]));
    const f1 = lookFrame([P[0] + 10, P[1] + 3, P[2] - 100], [P[0] + 10, P[1], P[2]]);
    const calls = spyPose(r);
    r.w.cull(f1);
    expect(calls.n).toBe(ids.length);
    const rows = Float32Array.from(r.a.parts!.tex.shadow.subarray(0, 12 * 16));
    calls.n = 0;
    r.w.cull(f1);
    expect(calls.n).toBe(0);
    expect(Array.from(r.a.parts!.tex.shadow.subarray(0, 12 * 16))).toEqual(Array.from(rows));
    // The same position looking elsewhere (a turn, not a move) is still the same heading: no writes while the parts stay in view.
    const turned = lookFrame([P[0] + 10, P[1] + 3, P[2] - 100], [P[0] + 14, P[1] + 2, P[2]]);
    r.w.cull(turned);
    expect(calls.n).toBe(0);
    // A move rewrites every in-view part.
    r.w.cull(lookFrame([P[0] + 30, P[1] + 3, P[2] - 100], [P[0] + 10, P[1], P[2]]));
    expect(calls.n).toBe(ids.length);
    calls.n = 0;
    r.w.cull(lookFrame([P[0] + 30, P[1] + 3, P[2] - 100], [P[0] + 10, P[1], P[2]]));
    expect(calls.n).toBe(0);
    // A part out of view while the camera moved is posed for the NEW position when it returns (the version, not "was written once").
    r.w.cull(lookFrame([P[0] + 30, P[1] + 3, P[2] - 100], [P[0] + 400, P[1], P[2]])); // all out of view, same position
    r.w.cull(lookFrame([P[0] + 50, P[1] + 3, P[2] - 100], [P[0] + 400, P[1], P[2]])); // moved while out of view
    calls.n = 0;
    r.w.cull(lookFrame([P[0] + 50, P[1] + 3, P[2] - 100], [P[0] + 10, P[1], P[2]]));
    expect(calls.n).toBe(ids.length);
    const want = threePose(2, trs([P[0], P[1], P[2]], [0, 0, 0, 1], [1, 1, 1]), [P[0], P[1], P[2]], [0, 0, 0], [P[0] + 50, P[1] + 3, P[2] - 100], World.objectDistance2dSq(0));
    expect(poseDiff(rowMatrix(r, ids[0], slot), want, slot, r.w).lin).toBeLessThan(1e-5);
  });

  it('a level change, and a heading-source change at the same camera position, rewrite exactly the parts they affect', () => {
    const r = rig();
    const slot = r.w.addBlock(BLOCK_ID);
    const mesh = addMesh(r);
    const mixed = addChain(r, nearPlainFarBillboard(2), mesh);
    const bb = addChain(r, always(2), mesh);
    const P: [number, number, number] = [BX + 80, 5, BZ + 80];
    // Part A: a billboard at every distance, whose object origin is 3 m from its centre: the heading source (origin beyond the object sort distance, sort centre inside it) is
    // chosen by deg_mul alone at a fixed camera. Part B: plain near, billboard far.
    const A = r.w.addPart(slot, bb, trs(P, [0, 0, 0, 1], [1, 1, 1]), P[0] - 3, P[1], P[2]);
    const B = r.w.addPart(slot, mixed, trs([P[0] + 1, P[1], P[2]], [0, 0, 0, 1], [1, 1, 1]), P[0] + 1, P[1], P[2]);
    const cam: [number, number, number] = [P[0] + 40, P[1] + 1, P[2] - 4]; // 43 m horizontally from the origin of A: origin-sourced at deg_mul 0 (25 m), centre-sourced at 1 (50 m); the land cell centre is 37 m away (inside 50 m)
    const at: [number, number, number] = [P[0], P[1], P[2]];
    const calls = spyPose(r);
    r.w.cull(lookFrame(cam, at));
    expect(calls.n).toBe(1); // A only: B is at its plain level
    expect(r.w.isBillboardOriented(B)).toBe(false);
    calls.n = 0;
    r.w.cull(lookFrame(cam, at));
    expect(calls.n).toBe(0);
    const f1 = { ...lookFrame(cam, at), degMul: 1 };
    r.w.cull(f1);
    expect(calls.n).toBe(1); // A's heading source flipped: rewritten, to the new heading
    const want = threePose(2, trs(P, [0, 0, 0, 1], [1, 1, 1]), [P[0] - 3, P[1], P[2]], [0, 0, 0], cam, World.objectDistance2dSq(1));
    expect(poseDiff(rowMatrix(r, A, slot), want, slot, r.w).lin).toBeLessThan(1e-5);
    const stale = threePose(2, trs(P, [0, 0, 0, 1], [1, 1, 1]), [P[0] - 3, P[1], P[2]], [0, 0, 0], cam, World.objectDistance2dSq(0));
    expect(poseDiff(rowMatrix(r, A, slot), stale, slot, r.w).lin).toBeGreaterThan(1e-4); // the two sources really give different poses
    // A level change at the SAME camera position and deg_mul (the Degrade Distance slider): only B, which turns from plain to billboard, is written.
    calls.n = 0;
    r.w.cull({ ...f1, degradeDistance: 0 });
    expect(calls.n).toBe(1);
    expect(r.w.isBillboardOriented(B)).toBe(true);
    calls.n = 0;
    r.w.cull({ ...f1, degradeDistance: 0 });
    expect(calls.n).toBe(0);
  });
});

describe('acgl2 billboard parts: scale composition (retail T * R_draw * S) against DegradeLod', () => {
  /** DegradeLod's holder matrix for a part with `m` and one always-billboard level of `mode`, viewed from `cam`. */
  function degradeLodHolder(mode: number, m: Float64Array, origin: [number, number, number], cam: [number, number, number]): Float64Array {
    const lod = new DegradeLod(null);
    lod.controller.pin(0);
    lod.tick(1 / 60);
    const gfx = 0x01000042;
    const chain: DegradeChain = {
      infoId: 0x11000042, degrades: [{ gfxObjId: gfx, degradeMode: mode, minDist: 0, idealDist: 1e9, maxDist: 1e9 }], levelIds: [gfx], sortCenter: new THREE.Vector3(0, 0, 0),
    };
    lod.setChain(gfx, chain);
    const scene = new THREE.Scene();
    const obj = new THREE.Group();
    obj.position.set(...origin);
    const part = new THREE.Group();
    part.matrixAutoUpdate = false;
    part.matrix.copy(new THREE.Matrix4().makeTranslation(-origin[0], -origin[1], -origin[2]).multiply(new THREE.Matrix4().fromArray(m as unknown as number[])));
    obj.add(part); scene.add(obj);
    expect(lod.attachPart(part, gfx, () => new THREE.Group(), obj)).toBe(true);
    scene.updateMatrixWorld(true);
    lod.updateParts(new THREE.Vector3(...cam), scene);
    scene.updateMatrixWorld(true);
    const holder = part.children.find((c) => c.name === 'lod_0')!;
    return Float64Array.from(holder.matrixWorld.elements);
  }

  /**
   * Retail's model-to-world matrix, built from three's decompose and the renderer's billboardRotation: so this is a test of the COMPOSITION ORDER (T * R * S against
   * DegradeLod's holder order), not an independent golden for the rotation, which `verify-world-geom-billboard.ts` pins on its own.
   * CPhysicsPart::calc_draw_frame gives the draw frame (rotation, no scale), PrimD3DRender::CalcObjectMatrixInternal scales each LOCAL axis by gfxobj_scale. */
  function retailMatrix(mode: number, m: Float64Array, origin: [number, number, number], cam: [number, number, number]): Float64Array {
    const p = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3();
    new THREE.Matrix4().fromArray(m as unknown as number[]).decompose(p, q, s);
    const bq = billboardRotation(mode, q, p, new THREE.Vector3(...cam));
    const out = new THREE.Matrix4().makeRotationFromQuaternion(bq);
    const e = out.elements;
    for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) e[c * 4 + r] *= [s.x, s.y, s.z][c];
    e[12] = m[12]; e[13] = m[13]; e[14] = m[14];
    void origin;
    return Float64Array.from(e);
  }

  it('acgl2 composes T * R_billboard * S as retail does; for a truly anisotropic scale that differs from DegradeLod holder composition (pinned), for a uniform scale they agree', () => {
    const r = rig();
    const slot = r.w.addBlock(BLOCK_ID);
    const P: [number, number, number] = [BX + 70, 9, BZ + 90];
    const cam: [number, number, number] = [P[0] + 6, P[1] + 4, P[2] - 11];
    const lin = [0, 1, 2, 4, 5, 6, 8, 9, 10];
    for (const mode of [2, 4]) {
      const c = addChain(r, always(mode), addMesh(r));
      const aniso = trs(P, [0.25, 0.4, -0.2, 0.85], [1, 2, 1.5]);
      const uniform = trs([P[0] + 1, P[1], P[2]], [0.25, 0.4, -0.2, 0.85], [1.7, 1.7, 1.7]);
      const ia = r.w.addPart(slot, c, aniso, P[0], P[1], P[2]);
      const iu = r.w.addPart(slot, c, uniform, P[0] + 1, P[1], P[2]);
      r.w.cull(lookFrame(cam, P));
      expect(r.w.isBillboardOriented(ia) && r.w.isBillboardOriented(iu)).toBe(true);
      // Retail (decomp: CPhysicsPart::calc_draw_frame @ 0050dfa0 then PrimD3DRender::CalcObjectMatrixInternal @ 0059b830): acgl2 matches it for both.
      expect(poseDiff(rowMatrix(r, ia, slot), retailMatrix(mode, aniso, [P[0], P[1], P[2]], cam), slot, r.w).lin).toBeLessThan(1e-5);
      expect(poseDiff(rowMatrix(r, iu, slot), retailMatrix(mode, uniform, [P[0] + 1, P[1], P[2]], cam), slot, r.w).lin).toBeLessThan(1e-5);
      // DegradeLod's holder composition (part x R(inverse part rotation x billboard rotation)) agrees for the uniform part and diverges for the anisotropic one.
      const lu = degradeLodHolder(mode, uniform, [P[0] + 1, P[1], P[2]], cam);
      const la = degradeLodHolder(mode, aniso, [P[0], P[1], P[2]], cam);
      const got = (i: number): Float64Array => rowMatrix(r, i, slot);
      let du = 0, da = 0;
      for (const k of lin) { du = Math.max(du, Math.abs(got(iu)[k] - lu[k])); da = Math.max(da, Math.abs(got(ia)[k] - la[k])); }
      expect(du).toBeLessThan(1e-5);
      expect(da).toBeGreaterThan(1e-3);
    }
  });
});

describe('acgl2 billboard parts: where the pass does not run or reach (review round 2)', () => {
  const cellId = (bx: number, by: number, c: number): number => ((bx << 24) | (by << 16) | c) >>> 0;
  const drawnParts = (r: Rig): number[] => {
    const out: number[] = [];
    for (let k = 0; k < r.w.opaqueCount; k++) out.push(r.w.opaqueList[k * REC_INTS + 2]);
    return out;
  };

  it('a frame that draws no landscape (a dungeon view) poses no outdoor billboard part; the first landscape frame after it poses them for that frame\'s camera', () => {
    const r = rig();
    const slot = r.w.addBlock(BLOCK_ID);
    const bb = addChain(r, always(2), addMesh(r));
    const P: [number, number, number] = [BX + 80, 5, BZ + 80];
    const i = r.w.addPart(slot, bb, trs(P, [0, 0, 0, 1], [1, 1, 1]), P[0], P[1], P[2]);
    const calls = spyPose(r);
    const camA: [number, number, number] = [P[0] + 6, P[1] + 3, P[2] - 40];
    const camB: [number, number, number] = [P[0] - 30, P[1] + 3, P[2] - 25];
    r.w.setCellDraw(2, false, [], 0);
    expect(r.w.landscapeDraws).toBe(false);
    r.w.cull(lookFrame(camA, P));
    r.w.cull(lookFrame(camB, P));
    expect(calls.n).toBe(0);
    expect(r.w.isBillboardOriented(i)).toBe(false);
    r.w.clearCellDraw();
    r.w.cull(lookFrame(camB, P));
    expect(calls.n).toBe(1);
    const want = threePose(2, trs(P, [0, 0, 0, 1], [1, 1, 1]), P, [0, 0, 0], camB, World.objectDistance2dSq(0));
    expect(poseDiff(rowMatrix(r, i, slot), want, slot, r.w).lin).toBeLessThan(1e-5);
    // The landscape switched off inside an indoor view (mode 1) is the same: nothing outdoors is posed while it is off.
    r.w.setCellDraw(1, false, [], 0);
    calls.n = 0;
    r.w.cull(lookFrame(camA, P));
    expect(calls.n).toBe(0);
    r.w.setCellDraw(1, true, [], 0); // the landscape draws beside the cells again
    r.w.cull(lookFrame(camA, P));
    expect(calls.n).toBe(1);
  });

  it('an env-cell stab whose chain is a billboard level is never re-oriented: addCellPart, drawn by the cell walk with the landscape on, keeps its placed row and gets no setPose', () => {
    const r = rig();
    const slot = r.w.ensureCellBlock(blockId(0x0a, 0x0b));
    const A = cellId(0x0a, 0x0b, 0x0100);
    expect(r.w.openCell(A, slot)).toBe(true);
    const bb = addChain(r, always(2), addMesh(r));
    const P: [number, number, number] = [BX + 80, 5, BZ + 80];
    const m = trs(P, [0.2, 0.3, -0.1, 0.9], [1, 2, 1.5]);
    const i = r.w.addCellPart(A, bb, m, P[0], P[1], P[2]);
    expect(i).toBeGreaterThanOrEqual(0);
    const placed = rowMatrix(r, i, slot);
    const calls = spyPose(r);
    r.w.setCellDraw(1, true, [A], 1); // an indoor view with the landscape: the billboard pass runs, and so does the cell walk
    expect(r.w.landscapeDraws).toBe(true);
    for (const cam of [[P[0] + 6, P[1] + 3, P[2] - 40], [P[0] - 20, P[1] + 2, P[2] - 30]] as Array<[number, number, number]>) {
      r.w.cull(lookFrame(cam, P));
      expect(drawnParts(r)).toContain(i); // it IS drawn by the cell walk ...
      expect(r.w.billboardParts).toBe(0);
      expect(r.w.isBillboardPart(i)).toBe(false);
      expect(calls.n).toBe(0); // ... and never posed
      expect(Array.from(rowMatrix(r, i, slot))).toEqual(Array.from(placed));
    }
  });

  it('a dynamic-band row is never written by the billboard pass: setPose only ever sees static rows, and the band\'s own bytes are unchanged across frames that move the camera', () => {
    const r = rig(16);
    const slot = r.w.addBlock(BLOCK_ID);
    const bb = addChain(r, always(2), addMesh(r));
    const P: [number, number, number] = [BX + 80, 5, BZ + 80];
    const out = r.w.addPart(slot, bb, trs(P, [0, 0, 0, 1], [1, 1, 1]), P[0], P[1], P[2]); // an outdoor billboard part, so the pass really runs
    expect(r.w.billboardParts).toBe(1);
    expect(out).toBeGreaterThanOrEqual(r.w.dynCap);
    const h = r.w.dyn!.addObject(makeRec(7, [bb, bb]));
    expect(r.w.dyn!.setObjectPose(h, matrix(P[0] + 3, P[1], P[2] + 2))).toBe(true);
    const band = (): number[] => Array.from(r.a.parts!.tex.shadow.subarray(0, r.w.dynCap * 16));
    const before = band();
    expect(before.some((v) => v !== 0)).toBe(true); // the object's rows really were written
    const calls = spyPose(r);
    for (const cam of [[P[0] + 6, P[1] + 3, P[2] - 40], [P[0] - 30, P[1] + 3, P[2] - 25], [P[0] + 12, P[1] + 20, P[2] - 60]] as Array<[number, number, number]>) {
      r.w.cull(lookFrame(cam, P));
      expect(band()).toEqual(before);
    }
    expect(calls.n).toBeGreaterThan(0);
    expect(calls.idx.every((k) => k >= r.w.dynCap)).toBe(true);
    expect(new Set(calls.idx)).toEqual(new Set([out]));
  });
});

describe('acgl2 billboard parts: level changes, lifecycle and selection', () => {
  it('a part that is a billboard only at its far levels gets its own matrix back, exactly, when the level is plain again', () => {
    const r = rig();
    const slot = r.w.addBlock(BLOCK_ID);
    const c = addChain(r, nearPlainFarBillboard(2), addMesh(r));
    const P: [number, number, number] = [BX + 80, 5, BZ + 80];
    const base = trs(P, [0.1, 0.4, 0.2, 0.9], [1.2, 1.2, 1.2]);
    const i = r.w.addPart(slot, c, base, P[0], P[1], P[2]);
    const near: [number, number, number] = [P[0] + 3, P[1] + 1, P[2] - 6];
    const far: [number, number, number] = [P[0] + 300, P[1] + 40, P[2] - 200];
    r.w.cull(lookFrame(near, P));
    expect(r.w.pickLevel(i, near[0], near[1], near[2], 0, World.objectDistance2dSq(0))).toBe(0);
    expect(r.w.isBillboardOriented(i)).toBe(false);
    const before = Float32Array.from(r.a.parts!.tex.shadow.subarray(i * 16, i * 16 + 16));
    r.w.cull(lookFrame(far, P));
    expect(r.w.pickLevel(i, far[0], far[1], far[2], 0, World.objectDistance2dSq(0))).toBe(1);
    expect(r.w.isBillboardOriented(i)).toBe(true);
    expect(Array.from(r.a.parts!.tex.shadow.subarray(i * 16, i * 16 + 16))).not.toEqual(Array.from(before));
    r.w.cull(lookFrame(near, P));
    expect(r.w.isBillboardOriented(i)).toBe(false);
    expect(Array.from(r.a.parts!.tex.shadow.subarray(i * 16, i * 16 + 16))).toEqual(Array.from(before)); // bit-identical to the placement
  });

  it('a part outside the view is left alone; it is posed the first frame it is back in view', () => {
    const r = rig();
    const slot = r.w.addBlock(BLOCK_ID);
    const c = addChain(r, always(2), addMesh(r));
    const P: [number, number, number] = [BX + 80, 5, BZ + 80];
    const i = r.w.addPart(slot, c, trs(P, [0, 0, 0, 1], [1, 1, 1]), P[0], P[1], P[2]);
    const calls = spyPose(r);
    r.w.cull(lookFrame([P[0] + 20, P[1], P[2]], [P[0] + 400, P[1], P[2]])); // looking away from the part
    expect(calls.n).toBe(0);
    expect(r.w.isBillboardOriented(i)).toBe(false);
    r.w.cull(lookFrame([P[0] + 20, P[1], P[2]], P));
    expect(calls.n).toBe(1);
    expect(r.w.isBillboardOriented(i)).toBe(true);
  });

  it('only billboard parts are touched: plain parts keep their rows and cost no row write', () => {
    const r = rig();
    const slot = r.w.addBlock(BLOCK_ID);
    const mesh = addMesh(r);
    const plain = addChain(r, PLAIN, mesh);
    const bb = addChain(r, always(2), mesh);
    const P: [number, number, number] = [BX + 80, 5, BZ + 80];
    const ids: number[] = [];
    for (let k = 0; k < 40; k++) ids.push(r.w.addPart(slot, k % 5 === 0 ? bb : plain, trs([P[0] + k, P[1], P[2] + (k % 7)], [0, 0, 0, 1], [1, 1, 1]), P[0] + k, P[1], P[2]));
    const billboards = ids.filter((_, k) => k % 5 === 0);
    expect(r.w.billboardParts).toBe(billboards.length);
    const snap = Float32Array.from(r.a.parts!.tex.shadow.subarray(0, 40 * 16));
    const calls = spyPose(r);
    r.w.cull(lookFrame([P[0] + 20, P[1] + 2, P[2] - 120], [P[0] + 20, P[1], P[2]]));
    expect(calls.n).toBe(billboards.length);
    for (const id of ids) {
      const same = Array.from(r.a.parts!.tex.shadow.subarray(id * 16, id * 16 + 16)).every((v, k) => v === snap[id * 16 + k]);
      expect(same).toBe(!billboards.includes(id));
    }
  });

  it('the dirty rows coalesce with other per-frame row writes into contiguous upload runs (a gap makes a second run: the probe is live)', () => {
    // `billRows` = the matrix-texture rows holding one billboard part each; `writerRow` = a row another per-frame writer (PartMatrices.set) dirties.
    const scenario = (billRows: number[], writerRow: number | null): number => {
      const r = rig();
      const slot = r.w.addBlock(BLOCK_ID);
      const mesh = addMesh(r);
      const plain = addChain(r, PLAIN, mesh);
      const bb = addChain(r, always(2), mesh);
      const tex = r.a.parts!.tex;
      const perRow = tex.itemsPerRow;
      const P: [number, number, number] = [BX + 80, 5, BZ + 80];
      const at = (k: number): [number, number, number] => [P[0] + (k % 9), P[1], P[2] + (k % 5)];
      const billIdx = new Set(billRows.map((row) => row * perRow + 3));
      const total = (Math.max(...billRows, writerRow ?? 0) + 1) * perRow;
      for (let k = 0; k < total; k++) {
        const a = at(k);
        r.w.addPart(slot, billIdx.has(k) ? bb : plain, trs(a, [0, 0, 0, 1], [1, 1, 1]), a[0], a[1], a[2]);
      }
      expect(r.w.billboardParts).toBe(billRows.length);
      const f = lookFrame([P[0] + 4, P[1] + 1, P[2] - 150], [P[0] + 4, P[1], P[2]]);
      r.a.parts!.flush(); // the placement upload (a whole-texture upload)
      const org = [r.w.blockOrigins[slot * 3], r.w.blockOrigins[slot * 3 + 1], r.w.blockOrigins[slot * 3 + 2]];
      const u0 = tex.uploadCalls;
      r.w.cull(f);
      for (const row of billRows) expect(r.w.isBillboardOriented(row * perRow + 3)).toBe(true);
      if (writerRow !== null) r.a.parts!.set(writerRow * perRow + 1, trs(at(1), [0, 0, 0, 1], [1, 1, 1]), org, slot);
      r.a.parts!.flush();
      return tex.uploadCalls - u0;
    };
    expect(scenario([0], null)).toBe(1);
    expect(scenario([0, 1], null)).toBe(1); // adjacent rows: one texSubImage2D
    expect(scenario([0, 1], 2)).toBe(1); // plus another writer's row next to them: still one
    expect(scenario([0, 3], null)).toBe(2); // a gap: two runs
    expect(scenario([0, 1, 4], 2)).toBe(2); // rows 0-2 and 4
  });

  it('a freed billboard part leaves the list; its reused part index is a plain part and is never re-oriented', () => {
    const r = rig();
    const slot = r.w.addBlock(BLOCK_ID);
    const mesh = addMesh(r);
    const bb = addChain(r, always(2), mesh);
    const plain = addChain(r, PLAIN, mesh);
    const P: [number, number, number] = [BX + 80, 5, BZ + 80];
    const a = r.w.addPart(slot, bb, trs(P, [0, 0, 0, 1], [1, 1, 1]), P[0], P[1], P[2]);
    const b = r.w.addPart(slot, bb, trs([P[0] + 4, P[1], P[2]], [0, 0, 0, 1], [1, 1, 1]), P[0] + 4, P[1], P[2]);
    expect(r.w.billboardParts).toBe(2);
    r.w.clearObjects(slot);
    expect(r.w.billboardParts).toBe(0);
    expect(r.w.isBillboardPart(a) || r.w.isBillboardPart(b)).toBe(false);
    const q = r.w.addPart(slot, plain, trs(P, [0, 0, 0, 1], [1, 1, 1]), P[0], P[1], P[2]);
    expect([a, b]).toContain(q); // the index was reused
    const calls = spyPose(r);
    r.w.cull(lookFrame([P[0] + 10, P[1], P[2]], P));
    expect(calls.n).toBe(0);
    expect(r.w.isBillboardOriented(q)).toBe(false);
  });

  it('removing one of several billboard parts keeps the others tracked (swap-remove)', () => {
    const r = rig();
    const slot = r.w.addBlock(BLOCK_ID);
    const slot2 = r.w.addBlock(0x0a0c0000);
    const bb = addChain(r, always(2), addMesh(r));
    const P: [number, number, number] = [BX + 80, 5, BZ + 80];
    const keep: number[] = [];
    for (let k = 0; k < 5; k++) keep.push(r.w.addPart(slot, bb, trs([P[0] + k, P[1], P[2]], [0, 0, 0, 1], [1, 1, 1]), P[0] + k, P[1], P[2]));
    const gone: number[] = [];
    for (let k = 0; k < 3; k++) gone.push(r.w.addPart(slot2, bb, trs([P[0] + k, P[1], P[2] + 192], [0, 0, 0, 1], [1, 1, 1]), P[0] + k, P[1], P[2] + 192));
    r.w.clearObjects(slot2);
    expect(r.w.billboardParts).toBe(5);
    for (const i of keep) expect(r.w.isBillboardPart(i)).toBe(true);
    for (const i of gone) expect(r.w.isBillboardPart(i)).toBe(false);
    r.w.cull(lookFrame([P[0] + 2, P[1], P[2] - 90], [P[0] + 2, P[1], P[2]]));
    for (const i of keep) {
      const base = new Float64Array(16);
      expect(r.w.billboardBase(i, base)).toBe(true);
      expect(r.w.isBillboardOriented(i)).toBe(true);
    }
  });

  it('an env-cell part (PART_CELL) is never tracked: the cell draw path keeps its own pose', () => {
    const r = rig();
    const slot = r.w.addBlock(BLOCK_ID);
    const bb = addChain(r, always(2), addMesh(r));
    const P: [number, number, number] = [BX + 80, 5, BZ + 80];
    const i = r.w.addPart(slot, bb, trs(P, [0, 0, 0, 1], [1, 1, 1]), P[0], P[1], P[2], PART_CELL);
    expect(r.w.billboardParts).toBe(0);
    expect(r.w.isBillboardPart(i)).toBe(false);
  });

  it('a billboard part is culled on a sphere around its origin that holds every orientation of its offset mesh', () => {
    const r = rig();
    const slot = r.w.addBlock(BLOCK_ID);
    // A quad whose bounding sphere is centred 10 m above the part origin with radius 1: facing the viewer it can swing that 10 m to any side.
    const c = addChain(r, always(2), addMesh(r, 1, [0, 10, 0]));
    const P: [number, number, number] = [BX + 80, 5, BZ + 80];
    const i = r.w.addPart(slot, c, trs(P, [0, 0, 0, 1], [2, 2, 2]), P[0], P[1], P[2]);
    expect(r.w.cx[i]).toBe(P[0]); expect(r.w.cy[i]).toBe(P[1]); expect(r.w.cz[i]).toBe(P[2]);
    expect(r.w.rad[i]).toBeGreaterThanOrEqual(11 * 2 - 1e-4); // (|centre| + radius) * scale
    // A plain part of the same mesh keeps the placement sphere (centre carried through the matrix, radius * scale).
    const plain = addChain(r, PLAIN, r.meshes.length - 1);
    const j = r.w.addPart(slot, plain, trs(P, [0, 0, 0, 1], [2, 2, 2]), P[0], P[1], P[2]);
    expect(r.w.cy[j]).toBe(P[1] + 20);
    expect(r.w.rad[j]).toBe(2);
  });
});

describe('acgl2 billboard parts: per-frame allocation', () => {
  it('the billboard pass allocates nothing per frame once warm, and the probe sees an allocation when one is added', () => {
    const r = rig();
    const slot = r.w.addBlock(BLOCK_ID);
    const mesh = addMesh(r);
    const bb = addChain(r, always(4), mesh);
    const mixed = addChain(r, nearPlainFarBillboard(2), mesh);
    const P: [number, number, number] = [BX + 80, 5, BZ + 80];
    for (let k = 0; k < 60; k++) {
      const a: [number, number, number] = [P[0] + (k % 10) * 3, P[1], P[2] + Math.floor(k / 10) * 3];
      r.w.addPart(slot, k % 2 ? bb : mixed, trs(a, [0, 0.3, 0, 0.9], [1, 1.5, 1]), a[0], a[1], a[2]);
    }
    // Two camera poses per iteration alternate the heading, so the pass really recomputes (and the mixed parts flip level).
    const f1 = lookFrame([P[0] + 15, P[1] + 3, P[2] - 100], [P[0] + 15, P[1], P[2] + 6]);
    const f2 = lookFrame([P[0] - 60, P[1] + 3, P[2] - 250], [P[0] + 15, P[1], P[2] + 6]);
    for (let i = 0; i < 6; i++) { r.w.cull(f1); r.w.cull(f2); }
    let oriented = 0;
    for (let i = 0; i < r.w.partLimit; i++) if (r.w.isBillboardOriented(i)) oriented++;
    expect(oriented).toBeGreaterThan(30);

    const young = (): number => getHeapSpaceStatistics().find((x) => x.space_name === 'new_space')!.space_used_size;
    const measure = (fn: () => void): number => {
      let d = -1;
      for (let k = 0; k < 20 && d < 0; k++) { const before = young(); fn(); d = young() - before; }
      return d;
    };
    for (let i = 0; i < 20_000; i++) { r.w.cull(f1); r.w.cull(f2); } // JIT warm-up
    let keep: Float64Array | null = null;
    const control = measure(() => { for (let i = 0; i < 20_000; i++) keep = new Float64Array(4); }); // ~1.3 MB
    void keep;
    expect(control).toBeGreaterThan(800_000);
    // The positive control inside the billboard pass: the same loop with one object allocated per frame (what a per-part {x,y,z} would cost).
    let sink: Float64Array | null = null;
    const withLeak = measure(() => { for (let i = 0; i < 5_000; i++) { r.w.cull(f1); sink = new Float64Array(4); } });
    void sink;
    expect(withLeak).toBeGreaterThan(300_000); // 5000 typed arrays, ~100 B each
    const delta = measure(() => { for (let i = 0; i < 5_000; i++) { r.w.cull(f1); r.w.cull(f2); } });
    expect(delta).toBeGreaterThanOrEqual(0);
    expect(delta).toBeLessThan(100_000); // 10000 frames: one 16-byte allocation per frame would be 160 KB
  }, 120_000);
});

/** Count calls to `PartMatrices.setPose` (the billboard pass's only row write). */
function spyPose(r: Rig): { n: number; idx: number[] } {
  const parts = r.a.parts!;
  const orig = parts.setPose.bind(parts);
  const counter = { n: 0, idx: [] as number[] };
  parts.setPose = (...args: Parameters<typeof orig>): void => { counter.n++; counter.idx.push(args[0]); orig(...args); };
  return counter;
}
