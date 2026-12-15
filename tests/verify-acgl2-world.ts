/**
 * @ac/acgl2 world model on the fake GL harness: cell filing (corner sphere in 4 cells, drawn once), frustum cull, retail degrade
 * level pick, list order (pipeline rank, bucket, ordered tail, back-to-front alpha), zero per-frame allocation, stats, and
 * the calls-per-draw budget. No dats: models are hand-built arena meshes registered in a synthetic ModelStore.
 */
import { getHeapSpaceStatistics } from 'node:v8';
import { describe, expect, it } from 'vitest';
import {
  Acgl2, BatchTable, DEFAULT_DEGRADE_DISTANCE, STAMP_LIMIT, PIPE_LAND, PIPE_MESH_ALPHA, PIPE_MESH_CLIP, PIPE_MESH_OPAQUE, PIPE_PUNCH, PIPE_PUNCH_MARK, REC_INTS, World,
  type ChainRec, type FrameInput, type MeshArena, type ModelStore,
} from '../packages/acgl2/src/index.js';
import { degradeLevelDerived } from '../packages/world-geom/src/index.js';
import { windDown } from '../packages/acgl2/src/world/Terrain.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

interface Rig {
  a: Acgl2;
  w: World;
  fake: ReturnType<typeof createFakeGl>;
  batches: BatchTable;
  meshes: Array<{ batchStart: number; batchEnd: number; ordered: boolean; cx: number; cy: number; cz: number; radius: number; lx?: number; ly?: number; lz?: number; lradius?: number; triangles: number }>;
  chains: ChainRec[];
  geoms: Array<{ geom: Parameters<MeshArena['add']>[0]; resolve: (s: number) => { slot: number; list: 'opaque' | 'clip' | 'alpha' }; row: number }>;
}

function rig(): Rig {
  const fake = createFakeGl();
  const a = new Acgl2({ gl: fake.gl });
  expect(a.finishPrograms()).toBeNull();
  const batches = new BatchTable();
  const meshes: Rig['meshes'] = [];
  const chains: ChainRec[] = [];
  const geoms: Rig['geoms'] = [];
  const store: ModelStore = {
    batches, meshes, chains,
    rebuildArena(arena) {
      for (const g of geoms) {
        const rec = arena.add(g.geom, g.resolve);
        rec.batches.forEach((b, k) => { batches.first[g.row + k] = b.firstIndex; batches.count[g.row + k] = b.count; });
      }
    },
  };
  a.world!.store = store;
  return { a, w: a.world!, fake, batches, meshes, chains, geoms };
}

/** One arena mesh: `surfaces` lists the pipeline of each of its batches (one triangle per batch). Returns the mesh index. */
function addMesh(r: Rig, pipelines: number[], opts: { ordered?: boolean; radius?: number; bucket?: number } = {}): number {
  const n = pipelines.length;
  const positions = new Float32Array(n * 9);
  const normals = new Float32Array(n * 9).fill(0);
  const uvs = new Float32Array(n * 6);
  const indices = new Uint16Array(n * 3);
  const surf: number[] = [];
  for (let t = 0; t < n; t++) {
    positions.set([0, 0, 0, 1, 0, 0, 0, 1, 0], t * 9);
    for (let k = 0; k < 3; k++) normals[t * 9 + k * 3 + 1] = 1;
    indices.set([t * 3, t * 3 + 1, t * 3 + 2], t * 3);
    surf.push(t);
  }
  const geom = { positions, normals, uvs, indices, surfaceIndices: surf };
  const resolve = (s: number): { slot: number; list: 'opaque' | 'clip' | 'alpha' } => ({ slot: s, list: pipelines[s] === PIPE_MESH_OPAQUE ? 'opaque' : pipelines[s] === PIPE_MESH_CLIP ? 'clip' : 'alpha' });
  const rec = r.a.arena!.add(geom, resolve);
  const start = r.batches.n;
  r.geoms.push({ geom, resolve, row: start });
  for (const b of rec.batches) r.batches.push(pipelines[b.surfaceSlot], opts.bucket ?? 0, b.surfaceSlot, b.firstIndex, b.count);
  r.meshes.push({ batchStart: start, batchEnd: r.batches.n, ordered: opts.ordered ?? false, cx: 0, cy: 0, cz: 0, radius: opts.radius ?? 1, triangles: n });
  return r.meshes.length - 1;
}

function addChain(r: Rig, levels: number[], degrades: ChainRec['degrades'] = null): number {
  r.chains.push({ gfxId: 0x01000000 + r.chains.length, degrades, levelMesh: Int32Array.from(levels), sortX: 0, sortY: 0, sortZ: 0, boundsMesh: levels.find((l) => l >= 0) ?? 0, key: r.chains.length, refs: 0, dead: false });
  return r.chains.length - 1;
}

function matrix(x: number, y: number, z: number, s = 1): Float64Array {
  return new Float64Array([s, 0, 0, 0, 0, s, 0, 0, 0, 0, s, 0, x, y, z, 1]);
}

/** Perspective looking down +z from `cam` (view = translate(-cam)), fovY 60 deg, far 2000. */
function frame(cam: [number, number, number], opts: { degMul?: number } = {}): FrameInput {
  const view = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -cam[0], -cam[1], -cam[2], 1]);
  // View space looks down -z in GL; flip z so +z world is forward: scale z by -1.
  view[2] = 0; view[10] = -1; view[14] = cam[2];
  const f = 1 / Math.tan((60 * Math.PI) / 360), near = 0.5, far = 2000, asp = 1.5;
  const proj = new Float32Array([f / asp, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]);
  return {
    view, proj, cameraPos: new Float64Array(cam),
    env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null },
    degMul: opts.degMul ?? 0, outputSrgb: true, frameNo: 1,
  };
}

function records(list: Int32Array, count: number): number[][] {
  const out: number[][] = [];
  for (let i = 0; i < count; i++) out.push(Array.from(list.subarray(i * REC_INTS, (i + 1) * REC_INTS)));
  return out;
}

describe('acgl2 world: cell filing', () => {
  it('a sphere centred on a cell corner is filed into 4 cells and drawn once', () => {
    const r = rig();
    const slot = r.w.addBlock(0x0a0b0000);
    const m = addMesh(r, [PIPE_MESH_OPAQUE]);
    const c = addChain(r, [m]);
    const ox = 0x0a * 192, oz = 0x0b * 192;
    const part = r.w.addPart(slot, c, matrix(ox + 48, 0, oz + 72), ox + 48, 0, oz + 72); // x=48, z=72: corner of cells (1..2, 2..3)
    const hit: number[] = [];
    for (let cell = 0; cell < 64; cell++) if (r.w.cellParts(slot, cell).includes(part)) hit.push(cell);
    expect(hit.sort((x, y) => x - y)).toEqual([1 * 8 + 2, 1 * 8 + 3, 2 * 8 + 2, 2 * 8 + 3]);
    r.w.cull(frame([ox + 48, 5, oz + 30]));
    expect(r.w.stats.partsTested).toBe(1);
    expect(r.w.stats.partsDrawn).toBe(1);
    expect(r.w.opaqueCount).toBe(1);
  });

  it('a sphere inside one cell is filed once; one that touches no corner region of a neighbour is not filed there', () => {
    const r = rig();
    const slot = r.w.addBlock(0x00000000);
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 2 })]);
    const p = r.w.addPart(slot, c, matrix(12, 0, 12), 12, 0, 12);
    const hit: number[] = [];
    for (let cell = 0; cell < 64; cell++) if (r.w.cellParts(slot, cell).includes(p)) hit.push(cell);
    expect(hit).toEqual([0]);
    // a diagonal-corner sphere that does not reach the diagonal cell's square is not filed there (circle vs square, not bounding box)
    const q = r.w.addPart(slot, c, matrix(24 + 1.5, 0, 24 + 1.5), 25.5, 0, 25.5); // r = 2: reaches the corner (24, 24) at distance 2.12 > 2
    const hit2: number[] = [];
    for (let cell = 0; cell < 64; cell++) if (r.w.cellParts(slot, cell).includes(q)) hit2.push(cell);
    expect(hit2.sort((x, y) => x - y)).toEqual([1, 8, 9]); // (0,1), (1,0) and (1,1); NOT the diagonal cell (0,0)
  });

  it('a part across a block edge is filed in both blocks and found from either side, whichever loaded first', () => {
    for (const order of [0, 1]) {
      const r = rig();
      const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 6 })]);
      const ids = [0x01010000, 0x02010000];
      const first = r.w.addBlock(ids[order]);
      const p = r.w.addPart(first, c, matrix(2 * 192 - 0, 0, 192 + 100), 2 * 192, 0, 192 + 100); // exactly on the x=384 edge, in block (1,1) or (2,1)
      void p;
      const second = r.w.addBlock(ids[1 - order]);
      r.w.finishBlock(second);
      const left = r.w.slotOf(ids[0]), right = r.w.slotOf(ids[1]);
      const inLeft = r.w.cellParts(left, 7 * 8 + 4).length, inRight = r.w.cellParts(right, 0 * 8 + 4).length;
      expect(inLeft).toBe(1);
      expect(inRight).toBe(1);
    }
  });

  it('removing a block frees its parts and the neighbours drop the nodes that pointed at them', () => {
    const r = rig();
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 6 })]);
    const a = r.w.addBlock(0x01010000), b = r.w.addBlock(0x02010000);
    r.w.addPart(a, c, matrix(384, 0, 292), 384, 0, 292);
    r.w.finishBlock(b);
    expect(r.w.nodeCount).toBeGreaterThan(0);
    r.w.removeBlock(0x01010000);
    expect(r.w.nodeCount).toBe(0);
    expect(r.w.liveParts).toBe(0);
    expect(r.w.slotOf(0x01010000)).toBe(-1);
  });
});

describe('acgl2 world: cull and level pick', () => {
  it('culls parts outside the frustum and counts only the tested ones', () => {
    const r = rig();
    const slot = r.w.addBlock(0x00000000);
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 1 })]);
    r.w.addPart(slot, c, matrix(96, 0, 120), 96, 0, 120); // ahead of the camera
    r.w.addPart(slot, c, matrix(96, 0, 10), 96, 0, 10);   // behind it (camera at z = 60 looking +z)
    r.w.addPart(slot, c, matrix(96, 300, 120), 96, 300, 120); // far above: outside the view
    r.w.cull(frame([96, 0, 60]));
    expect(r.w.stats.partsTested).toBeGreaterThanOrEqual(1);
    expect(r.w.stats.partsDrawn).toBe(1);
    expect(r.w.opaqueCount).toBe(1);
    expect(records(r.w.opaqueList, 1)[0][2]).toBe(0); // part 0
  });

  it('picks the degrade level by distance, with the degrade bias', () => {
    const r = rig();
    const slot = r.w.addBlock(0x00000000);
    const m0 = addMesh(r, [PIPE_MESH_OPAQUE]), m1 = addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_OPAQUE]), m2 = addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_OPAQUE, PIPE_MESH_OPAQUE]);
    const lod = (g: number, min: number, ideal: number, max: number) => ({ gfxObjId: g, degradeMode: 1, minDist: min, idealDist: ideal, maxDist: max }) as never;
    // levels end at ideal 20 / 80 / 1e9 with maxDist = ideal: the bias term vanishes for the test
    const c = addChain(r, [m0, m1, m2], [lod(1, 0, 20, 20), lod(2, 20, 80, 80), lod(3, 80, 1e9, 1e9)]);
    r.w.addPart(slot, c, matrix(96, 0, 100), 96, 0, 100, 1); // building flag: the part's own distance decides
    // distance = 640 - 50 (degrade distance) = 590 >= 80 -> level 2 (3 batches)
    r.w.cull(frame([96, 0, -540]));
    expect(r.w.opaqueCount).toBe(3);
    const r2 = rig();
    const s2 = r2.w.addBlock(0x00000000);
    const a0 = addMesh(r2, [PIPE_MESH_OPAQUE]), a1 = addMesh(r2, [PIPE_MESH_OPAQUE, PIPE_MESH_OPAQUE]);
    const cc = addChain(r2, [a0, a1], [lod(1, 0, 20, 20), lod(2, 20, 1e9, 1e9)]);
    r2.w.addPart(s2, cc, matrix(96, 0, 100), 96, 0, 100, 1);
    r2.w.cull(frame([96, 0, 60])); // dist 40 - 50 -> 0 < 20 -> level 0
    expect(r2.w.opaqueCount).toBe(1);
    r2.w.cull(frame([96, 0, 60 - 100])); // dist 140 - 50 = 90 >= 20 -> level 1
    expect(r2.w.opaqueCount).toBe(2);
  });

  it('a chain level that is INVALID draws nothing', () => {
    const r = rig();
    const slot = r.w.addBlock(0x00000000);
    const m0 = addMesh(r, [PIPE_MESH_OPAQUE]);
    const lod = (g: number, min: number, ideal: number, max: number) => ({ gfxObjId: g, degradeMode: 1, minDist: min, idealDist: ideal, maxDist: max }) as never;
    const c = addChain(r, [m0, -1], [lod(1, 0, 10, 10), lod(0, 10, 1e9, 1e9)]);
    r.w.addPart(slot, c, matrix(96, 0, 100), 96, 0, 100, 1);
    r.w.cull(frame([96, 0, -300]));
    expect(r.w.opaqueCount).toBe(0);
    expect(r.w.stats.partsDrawn).toBe(0);
  });
});

describe('acgl2 world: list order', () => {
  it('opaque list: one segment batches its immediates by pipeline rank then bucket (ordered meshes keep surface order in a tail), then the flush drains its clip entries in cell-walk order; alpha follows the walk (A4.1)', () => {
    const r = rig();
    const slot = r.w.addBlock(0x00000000);
    const mOpq1 = addMesh(r, [PIPE_MESH_OPAQUE], { bucket: 1 });
    const mOpq0 = addMesh(r, [PIPE_MESH_OPAQUE], { bucket: 0 });
    const mClip = addMesh(r, [PIPE_MESH_CLIP], { bucket: 0 });
    const mMix = addMesh(r, [PIPE_MESH_CLIP, PIPE_MESH_OPAQUE], { bucket: 0, ordered: true });
    const mAlpha = addMesh(r, [PIPE_MESH_ALPHA], { bucket: 0 });
    const cs = [mOpq1, mOpq0, mClip, mMix, mAlpha].map((m) => addChain(r, [m]));
    // alpha parts: near (z=100) and far (z=200); camera at z = 60.
    const pNear = r.w.addPart(slot, cs[4], matrix(96, 0, 100), 96, 0, 100);
    const pFar = r.w.addPart(slot, cs[4], matrix(96, 0, 170), 96, 0, 170);
    const pClip = r.w.addPart(slot, cs[2], matrix(100, 0, 90), 100, 0, 90);
    const pOpq1 = r.w.addPart(slot, cs[0], matrix(90, 0, 90), 90, 0, 90);
    const pOpq0 = r.w.addPart(slot, cs[1], matrix(92, 0, 90), 92, 0, 90);
    const pMix = r.w.addPart(slot, cs[3], matrix(94, 0, 90), 94, 0, 90);
    r.w.cull(frame([96, 3, 60]));
    const op = records(r.w.opaqueList, r.w.opaqueCount);
    // One frame-end flush, so one segment: the immediates (batched by rank then bucket; the ordered mesh's opaque surface in the tail rank), then the flush's
    // clip entries in the cell walk's order. The viewer is in cell (4, 2); pMix (x 94) is in cell (3, 3) and pClip (x 100) in cell (4, 3), both ring 1.
    // retailDrawOrder's ringWalk generates ring 1 as (4, 3) then ... (3, 3) (slots 0 and 5) and the client draws that order reversed, so (3, 3) draws first.
    expect(op.map((x) => [x[0], x[1], x[2]])).toEqual([
      [PIPE_MESH_OPAQUE, 0, pOpq0], [PIPE_MESH_OPAQUE, 1, pOpq1], [PIPE_MESH_OPAQUE, 0, pMix],
      [PIPE_MESH_CLIP, 0, pMix], [PIPE_MESH_CLIP, 0, pClip],
    ]);
    // alpha: the far cell (4, 7, ring 5) before the near one (4, 4, ring 2): far to near by cell, not by a global distance sort
    const al = records(r.w.alphaList, r.w.alphaCount);
    expect(al.map((x) => x[2])).toEqual([pFar, pNear]);
  });

  it('LAND and PUNCH records sort ahead of every mesh record', () => {
    const r = rig();
    const slot = r.w.addBlock(0x00000000);
    const m = addMesh(r, [PIPE_MESH_OPAQUE]);
    const c = addChain(r, [m]);
    const pun = r.w.addPunchMesh(0, 3);
    r.w.addPart(slot, c, matrix(96, 0, 100), 96, 0, 100, 0, pun);
    // fake a terrain mesh: current LOD with a record
    (r.w as unknown as { terrain: unknown[] }).terrain[slot] = { src: {}, meshes: new Map(), current: { rec: { firstIndex: 6, indexCount: 12 }, side: 8 } };
    r.w.cull(frame([96, 3, 60]));
    const op = records(r.w.opaqueList, r.w.opaqueCount);
    // the doorway is two passes now (the mark depth-tests it against the terrain, the erase writes the far plane under the mark): land, mark, erase, then the objects
    expect(op.map((x) => x[0])).toEqual([PIPE_LAND, PIPE_PUNCH_MARK, PIPE_PUNCH, PIPE_MESH_OPAQUE]);
    expect(op[0].slice(1)).toEqual([-1, slot, 0, 6, 12]);
    expect(op[1].slice(1)).toEqual([-1, 0, 0, 0, 3]);
    expect(op[2].slice(1)).toEqual(op[1].slice(1)); // the same range, so the erase covers exactly the pixels the mark stamped
  });
});

describe('acgl2 world: building punch side gate (retail ConstructView @ 005a59a0 returns before DrawPortalPolyInternal @ 0059bc90 on the wrong side)', () => {
  // Two doorway polygons of one building, both on the part-local plane x = 0 (normal +x): polygon 0 (indices 0..6) is portal_side 0 (the viewer must be on +x),
  // polygon 1 (indices 6..12) is portal_side 1 (the viewer must be on -x). [offset, count, nx, ny, nz, d, requirePositive]
  const SIDES = [0, 6, 1, 0, 0, 0, 1, 6, 6, 1, 0, 0, 0, 0];
  const punchRecords = (r: Rig, cam: [number, number, number], m: Float64Array, sides: number[] | null): number[][] => {
    const slot = r.w.addBlock(0x00000000);
    const mesh = addMesh(r, [PIPE_MESH_OPAQUE]);
    const c = addChain(r, [mesh]);
    const pun = r.w.addPunchMesh(100, 12, sides);
    r.w.addPart(slot, c, m, m[12], m[13], m[14], 0, pun);
    r.w.cull(frame(cam));
    return records(r.w.opaqueList, r.w.opaqueCount).filter((x) => x[0] === PIPE_PUNCH).map((x) => x.slice(1));
  };

  it('pushes only the polygons whose enterable side the camera is on', () => {
    // Part at world x = 96: its plane is x = 96. Camera at x = 116 is on +x: polygon 0 only. Camera at x = 76 is on -x: polygon 1 only.
    expect(punchRecords(rig(), [116, 3, 60], matrix(96, 0, 100), SIDES)).toEqual([[-1, 0, 0, 100, 6]]);
    expect(punchRecords(rig(), [76, 3, 60], matrix(96, 0, 100), SIDES)).toEqual([[-1, 0, 0, 106, 6]]);
  });

  it('a camera in the plane passes both sides (world-geom gateOpen\'s epsilon; retail rejects IN_PLANE on both), and a part without sides always draws its whole range', () => {
    expect(punchRecords(rig(), [96, 3, 60], matrix(96, 0, 100), SIDES)).toEqual([[-1, 0, 0, 100, 6], [-1, 0, 0, 106, 6]]);
    expect(punchRecords(rig(), [76, 3, 60], matrix(96, 0, 100), null)).toEqual([[-1, 0, 0, 100, 12]]);
  });

  it('places the plane by the part matrix: a building turned half way round faces the other way', () => {
    const turned = matrix(96, 0, 100); turned[0] = -1; turned[10] = -1; // 180 degrees about the up axis
    expect(punchRecords(rig(), [116, 3, 60], turned, SIDES)).toEqual([[-1, 0, 0, 106, 6]]);
    expect(punchRecords(rig(), [76, 3, 60], turned, SIDES)).toEqual([[-1, 0, 0, 100, 6]]);
  });

  it('every mark sorts after the terrain of EVERY block, not just its own (block A pushes its marks before block B pushes its land; a mark ranked with the land would test against partial terrain)', () => {
    const r = rig();
    const a = r.w.addBlock(0x00000000), b = r.w.addBlock(0x01000000);
    const mesh = addMesh(r, [PIPE_MESH_OPAQUE]);
    const c = addChain(r, [mesh]);
    const pun = r.w.addPunchMesh(100, 12, SIDES);
    r.w.addPart(a, c, matrix(96, 0, 100), 96, 0, 100, 0, pun); // the doorway is in block A only
    for (const s of [a, b]) (r.w as unknown as { terrain: unknown[] }).terrain[s] = { src: {}, meshes: new Map(), current: { rec: { firstIndex: 6, indexCount: 12 }, side: 8 } };
    r.w.cull(frame([192, 3, 60]));
    const kinds = records(r.w.opaqueList, r.w.opaqueCount).map((x) => x[0]);
    const lands = kinds.flatMap((k, i) => (k === PIPE_LAND ? [i] : []));
    const marks = kinds.flatMap((k, i) => (k === PIPE_PUNCH_MARK ? [i] : []));
    expect(lands.length, 'both blocks drew their terrain (the precondition: block B is in view)').toBe(2);
    expect(marks.length).toBeGreaterThan(0);
    expect(Math.max(...lands)).toBeLessThan(Math.min(...marks));
  });

  it('every doorway polygon is marked before ANY polygon is erased (the mark tests the whole landscape, a later erase never changes an earlier mark), each pair on one range', () => {
    const r = rig();
    const slot = r.w.addBlock(0x00000000);
    const mesh = addMesh(r, [PIPE_MESH_OPAQUE]);
    const c = addChain(r, [mesh]);
    const pun = r.w.addPunchMesh(100, 12, SIDES);
    r.w.addPart(slot, c, matrix(96, 0, 100), 96, 0, 100, 0, pun);
    r.w.cull(frame([96, 3, 60])); // in the plane: both polygons pass the side gate
    const passes = records(r.w.opaqueList, r.w.opaqueCount).filter((x) => x[0] === PIPE_PUNCH_MARK || x[0] === PIPE_PUNCH);
    expect(passes.map((x) => x[0])).toEqual([PIPE_PUNCH_MARK, PIPE_PUNCH_MARK, PIPE_PUNCH, PIPE_PUNCH]);
    expect(passes.slice(0, 2).map((x) => x.slice(1))).toEqual(passes.slice(2).map((x) => x.slice(1)));
  });

  it('a back-facing portal pushes no PIPE_PUNCH at all', () => {
    expect(punchRecords(rig(), [76, 3, 60], matrix(96, 0, 100), [0, 12, 1, 0, 0, 0, 1])).toEqual([]);
  });

  it('setPunchMesh: sides undefined keeps the id\'s polygons (a context restore re-points them), null clears them (a recycled id)', () => {
    const kept = rig();
    const id = kept.w.addPunchMesh(100, 12, SIDES);
    kept.w.setPunchMesh(id, 300, 12); // undefined: the same polygons at a new range
    expect(kept.w.punchSidesOf(id)).toEqual(SIDES);
    const slot = kept.w.addBlock(0x00000000);
    const mesh = addMesh(kept, [PIPE_MESH_OPAQUE]);
    const c = addChain(kept, [mesh]);
    kept.w.addPart(slot, c, matrix(96, 0, 100), 96, 0, 100, 0, id);
    kept.w.cull(frame([116, 3, 60])); // on +x: polygon 0 only, at the NEW range
    expect(records(kept.w.opaqueList, kept.w.opaqueCount).filter((x) => x[0] === PIPE_PUNCH).map((x) => x.slice(1))).toEqual([[-1, 0, 0, 300, 6]]);

    const cleared = rig();
    const id2 = cleared.w.addPunchMesh(100, 12, SIDES);
    cleared.w.setPunchMesh(id2, 300, 12, null); // null: no sides, the whole range draws from every side
    expect(cleared.w.punchSidesOf(id2)).toBeNull();
    const slot2 = cleared.w.addBlock(0x00000000);
    const mesh2 = addMesh(cleared, [PIPE_MESH_OPAQUE]);
    const c2 = addChain(cleared, [mesh2]);
    cleared.w.addPart(slot2, c2, matrix(96, 0, 100), 96, 0, 100, 0, id2);
    cleared.w.cull(frame([76, 3, 60]));
    expect(records(cleared.w.opaqueList, cleared.w.opaqueCount).filter((x) => x[0] === PIPE_PUNCH).map((x) => x.slice(1))).toEqual([[-1, 0, 0, 300, 12]]);
  });

  it('a freed part drops its placed planes (clearObjects), and the reused row starts without them', () => {
    const r = rig();
    const slot = r.w.addBlock(0x00000000);
    const mesh = addMesh(r, [PIPE_MESH_OPAQUE]);
    const c = addChain(r, [mesh]);
    const pun = r.w.addPunchMesh(100, 12, SIDES);
    const part = r.w.addPart(slot, c, matrix(96, 0, 100), 96, 0, 100, 0, pun);
    expect(r.w.punchPlanesOf(part)).toBeDefined();
    r.w.clearObjects(slot);
    expect(r.w.punchPlanesOf(part), 'the freed row keeps no planes').toBeUndefined();
    const again = r.w.addPart(slot, c, matrix(96, 0, 100), 96, 0, 100, 0); // no punch: the reused row must not inherit the old planes
    expect(again).toBe(part);
    expect(r.w.punchPlanesOf(again)).toBeUndefined();
  });
});

describe('acgl2 world: per-frame cost', () => {
  it('works without growing any pool or list once warm, and allocates nothing per frame', () => {
    const r = rig();
    const slot = r.w.addBlock(0x00000000);
    const kinds = [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP, PIPE_MESH_ALPHA];
    const m = addMesh(r, kinds, { bucket: 2 });
    const lod = (g: number, min: number, ideal: number, max: number) => ({ gfxObjId: g, degradeMode: 1, minDist: min, idealDist: ideal, maxDist: max }) as never;
    const c = addChain(r, [m, m], [lod(1, 0, 30, 30), lod(2, 30, 1e9, 1e9)]);
    for (let i = 0; i < 40; i++) r.w.addPart(slot, c, matrix(10 + (i % 8) * 20, 0, 30 + Math.floor(i / 8) * 20), 10 + (i % 8) * 20, 0, 30 + Math.floor(i / 8) * 20);
    const f = frame([96, 4, 10]);
    for (let i = 0; i < 4; i++) r.w.cull(f); // warm: lists reach working size
    const grow = r.w.growEvents;
    const lists = [r.w.opaqueList, r.w.alphaList];
    const expectedDrawn = r.w.stats.partsDrawn;
    expect(expectedDrawn).toBeGreaterThan(10);

    // Allocation is measured as growth of V8's young generation across a loop (no scavenge may intervene: the loops stay small). A
    // positive control proves the probe sees allocation at all; the probe itself allocates a few KB per reading.
    const young = (): number => getHeapSpaceStatistics().find((x) => x.space_name === 'new_space')!.space_used_size;
    // A scavenge inside the loop makes the delta negative (the young space shrank): measure again, up to 6 times.
    const measure = (fn: () => void): number => {
      let d = -1;
      for (let k = 0; k < 6 && d < 0; k++) { const before = young(); fn(); d = young() - before; }
      return d;
    };
    for (let i = 0; i < 20_000; i++) r.w.cull(f); // JIT warm-up (tier-up compiles allocate too)
    let keep: Float64Array | null = null;
    const control = measure(() => { for (let i = 0; i < 20_000; i++) keep = new Float64Array(4); }); // ~1.3 MB
    void keep;
    expect(control).toBeGreaterThan(800_000);
    const delta = measure(() => { for (let i = 0; i < 20_000; i++) r.w.cull(f); });
    expect(delta).toBeGreaterThanOrEqual(0);
    // 20000 frames: even one 16-byte allocation per frame would be 320 KB.
    expect(delta).toBeLessThan(100_000);
    expect(r.w.growEvents).toBe(grow);
    expect(r.w.opaqueList).toBe(lists[0]);
    expect(r.w.alphaList).toBe(lists[1]);
    expect(r.w.stats.partsDrawn).toBe(expectedDrawn);
  }, 60_000);

  it('beginFrame / drawOpaque / drawAlpha run the lists through the executor within the calls-per-draw budget; stats report them', () => {
    const r = rig();
    const slot = r.w.addBlock(0x00000000);
    const ms = [0, 1, 2, 3].map((b) => addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP], { bucket: b }));
    const cs = ms.map((m) => addChain(r, [m]));
    for (let i = 0; i < 300; i++) r.w.addPart(slot, cs[i % 4], matrix(6 + (i % 20) * 9, 0, 6 + Math.floor(i / 20) * 12), 0, 0, 0);
    const f = frame([96, 30, -250]);
    r.fake.log.length = 0;
    r.a.beginFrame(f);
    const target = { framebuffer: null, width: 640, height: 480 };
    r.a.drawOpaque(target);
    r.a.drawAlpha(target);
    const s = r.a.stats;
    expect(s.partsTested).toBeGreaterThan(0);
    expect(s.partsDrawn).toBeGreaterThan(0);
    expect(s.draws).toBe(r.w.opaqueCount + r.w.alphaCount);
    expect(s.draws).toBeGreaterThan(500);
    expect(s.glCalls / s.draws).toBeLessThanOrEqual(2.5);
    // a second frame with nothing new to upload costs 2 calls per draw plus a handful of state calls
    r.a.invalidateGlState();
    r.a.beginFrame(f);
    r.a.drawOpaque(target);
    r.a.drawAlpha(target);
    const s2 = r.a.stats;
    expect(s2.draws).toBe(s.draws);
    expect(s2.glCalls / s2.draws).toBeLessThanOrEqual(2.5);
    expect(s.cullMs).toBeGreaterThanOrEqual(0);
    expect(s.submitMs).toBeGreaterThanOrEqual(0);
  });

  it('the whole frame (beginFrame, drawOpaque, drawAlpha) allocates nothing once warm, and the probe sees an allocation when one is added', () => {
    const r = rig();
    const slot = r.w.addBlock(0x00000000);
    const m = addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP, PIPE_MESH_ALPHA], { bucket: 1 });
    const c = addChain(r, [m]);
    for (let i = 0; i < 40; i++) r.w.addPart(slot, c, matrix(10 + (i % 8) * 20, 0, 30 + Math.floor(i / 8) * 20), 10 + (i % 8) * 20, 0, 30 + Math.floor(i / 8) * 20);
    const f = frame([96, 4, 10]);
    const target = { framebuffer: null, width: 640, height: 480 };
    const once = (): void => { r.a.beginFrame(f); r.a.drawOpaque(target); r.a.drawAlpha(target); };
    for (let i = 0; i < 4; i++) once(); // real fake-GL frames: uploads and first binds happen here
    r.fake.setQuiet(true); // the fake itself then allocates nothing per GL call
    try {
      const young = (): number => getHeapSpaceStatistics().find((x) => x.space_name === 'new_space')!.space_used_size;
      const measure = (fn: () => void): number => {
        let d = -1;
        for (let k = 0; k < 6 && d < 0; k++) { const before = young(); fn(); d = young() - before; }
        return d;
      };
      for (let i = 0; i < 20_000; i++) once(); // JIT warm-up
      const frames = (n: number, extra?: () => void): void => { for (let i = 0; i < n; i++) { once(); if (extra) extra(); } };
      const delta = measure(() => frames(20_000));
      expect(delta).toBeGreaterThanOrEqual(0);
      expect(delta).toBeLessThan(100_000);
      // positive control: one small object per frame is visible
      let keep: unknown = null;
      const control = measure(() => frames(20_000, () => { keep = { a: r.w.opaqueCount, b: () => keep }; }));
      void keep;
      expect(control).toBeGreaterThan(500_000);
    } finally {
      r.fake.setQuiet(false);
    }
  }, 120_000);

  it('drawOpaque before beginFrame is an error, not a silent empty draw', () => {
    const r = rig();
    expect(() => r.a.drawOpaque({ framebuffer: null, width: 1, height: 1 })).toThrow(/acgl2/);
  });
});

describe('acgl2 world: terrain winding', () => {
  it('windDown makes the right-handed normal of a ground triangle point down, whichever way it came', () => {
    // x east, z north, y up: (0,0)-(1,0)-(0,1) has cross.y = uz*vx - ux*vz = 0*0 - 1*1 = -1 (already down); the reverse is +1 (up)
    const pos = new Float32Array([0, 0, 0, 24, 0, 0, 0, 0, 24, 24, 0, 24]);
    const down = new Uint16Array([0, 1, 2, 1, 3, 2]);
    windDown(pos, down);
    expect(Array.from(down)).toEqual([0, 1, 2, 1, 3, 2]);
    const up = new Uint16Array([0, 2, 1, 1, 2, 3]);
    windDown(pos, up);
    expect(Array.from(up)).toEqual([0, 1, 2, 1, 3, 2]);
    // mixed: each triangle is judged alone
    const mixed = new Uint16Array([0, 1, 2, 1, 2, 3]);
    windDown(pos, mixed);
    expect(Array.from(mixed)).toEqual([0, 1, 2, 1, 3, 2]);
  });
});

describe('acgl2 world: a reused part index starts from the default texel 3', () => {
  it('a part freed with its block and re-added does not inherit the old part\'s light set, translucency or luminosity', () => {
    const r = rig();
    const slot = r.w.addBlock(0x00000000);
    const m = addMesh(r, [PIPE_MESH_OPAQUE]);
    const c = addChain(r, [m]);
    const i = r.w.addPart(slot, c, matrix(10, 0, 40), 10, 0, 40);
    const meta = (k: number): number[] => Array.from(r.a.parts!.tex.shadow.subarray(k * 16 + 12, k * 16 + 16));
    expect(meta(i)).toEqual([slot, -1, 0, -1]);
    r.a.parts!.setLighting(i, { lightSet: 7, translucency: 0.5, luminosity: 0.25 });
    expect(meta(i)).toEqual([slot, 7, 0.5, 0.25]);
    r.w.clearObjects(slot);
    const j = r.w.addPart(slot, c, matrix(20, 0, 40), 20, 0, 40);
    expect(j).toBe(i); // the free list handed the same index back
    expect(meta(j)).toEqual([slot, -1, 0, -1]);
  });
});

describe('acgl2 world: context restore', () => {
  it('rebuilds every GPU object from the CPU records and draws the same records afterwards', () => {
    const r = rig();
    const slot = r.w.addBlock(0x00000000);
    const m = addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_ALPHA]);
    const c = addChain(r, [m]);
    for (let i = 0; i < 20; i++) r.w.addPart(slot, c, matrix(10 + i * 8, 0, 40), 10 + i * 8, 0, 40);
    const f = frame([96, 20, -250]);
    const target = { framebuffer: null, width: 64, height: 64 };
    r.a.beginFrame(f); r.a.drawOpaque(target); r.a.drawAlpha(target);
    const before = { draws: r.a.stats.draws, opaque: r.w.opaqueCount, alpha: r.w.alphaCount, buffers: r.fake.created('buffer').length };
    expect(before.draws).toBe(40);
    r.a.restoreContext();
    expect(r.a.finishPrograms()).toBeNull();
    // the arena is fresh: the store re-added the meshes, so the batch table points at the new ranges and the draw runs
    r.a.beginFrame(f); r.a.drawOpaque(target); r.a.drawAlpha(target);
    expect(r.a.stats.draws).toBe(before.draws);
    expect(r.w.opaqueCount).toBe(before.opaque);
    expect(r.w.alphaCount).toBe(before.alpha);
    expect(r.fake.created('buffer').length).toBeGreaterThan(before.buffers);
    // the draw records address ranges that exist in the NEW arena
    const maxIndex = r.a.arena!.indexCapacity;
    for (let i = 0; i < r.w.opaqueCount; i++) expect(r.w.opaqueList[i * REC_INTS + 4] + r.w.opaqueList[i * REC_INTS + 5]).toBeLessThanOrEqual(maxIndex);
    expect(r.a.arena!.meshCount).toBe(1);
  });
});

describe('acgl2 world: degrade distance and deg_mul come from the user settings', () => {
  const lod = (g: number, min: number, ideal: number, max: number) => ({ gfxObjId: g, degradeMode: 1, minDist: min, idealDist: ideal, maxDist: max }) as never;
  function twoLevels(): Rig {
    const r = rig();
    const slot = r.w.addBlock(0x00000000);
    const a0 = addMesh(r, [PIPE_MESH_OPAQUE]), a1 = addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_OPAQUE]);
    const cc = addChain(r, [a0, a1], [lod(1, 0, 20, 20), lod(2, 20, 1e9, 1e9)]);
    r.w.addPart(slot, cc, matrix(96, 0, 100), 96, 0, 100, 1); // a building part: its own distance decides
    return r;
  }

  it('FrameInput.degradeDistance moves the level boundary (default 50)', () => {
    expect(DEFAULT_DEGRADE_DISTANCE).toBe(50);
    const cam: [number, number, number] = [96, 0, -40]; // distance 140
    const r = twoLevels();
    r.w.cull(frame(cam));
    expect(r.w.opaqueCount).toBe(2); // 140 - 50 = 90 >= 20: the far level
    r.w.cull({ ...frame(cam), degradeDistance: 130 });
    expect(r.w.opaqueCount).toBe(1); // 140 - 130 = 10 < 20: the near level
    r.w.cull({ ...frame(cam), degradeDistance: 0 });
    expect(r.w.opaqueCount).toBe(2);
    r.w.cull({ ...frame(cam), degradeDistance: 50 });
    expect(r.w.opaqueCount).toBe(2); // 50 is the default
  });

  it('the object sort distance is the shared degradeLevelDerived (the three.js path), squared, for every deg_mul', () => {
    for (const p of [-1, -0.6, 0, 0.3, 1]) {
      const d = degradeLevelDerived(p).objectSortDistance;
      expect(World.objectDistance2dSq(p), `deg_mul ${p}`).toBe(d * d);
    }
  });
});

describe('acgl2 world: frame stamp and profile switches', () => {
  it('the frame stamp wraps without double-drawing or losing a part (stamps live in an Int32Array)', () => {
    const r = rig();
    const slot = r.w.addBlock(0x00000000);
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 30 })]);
    r.w.addPart(slot, c, matrix(96, 0, 120), 96, 0, 120); // a big sphere over four cells: filed four times, drawn once
    const w = r.w as unknown as { frameStamp: number; stamp: Int32Array };
    w.frameStamp = STAMP_LIMIT - 2;
    const seen: number[] = [];
    for (let i = 0; i < 6; i++) {
      r.w.cull(frame([96, 0, 60]));
      seen.push(r.w.stats.partsDrawn);
      expect(r.w.opaqueCount).toBe(1);
    }
    expect(seen).toEqual([1, 1, 1, 1, 1, 1]);
    expect(w.frameStamp).toBeLessThan(10); // it wrapped
    for (const v of w.stamp) expect(v).toBeLessThanOrEqual(w.frameStamp);
  });

  it('cullMs and submitMs are zero while profile is off, and are zeroed when it is switched off', () => {
    const r = rig();
    const slot = r.w.addBlock(0x00000000);
    r.w.addPart(slot, addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE])]), matrix(96, 0, 120), 96, 0, 120);
    const target = { framebuffer: null, width: 64, height: 64 };
    r.a.beginFrame(frame([96, 0, 60])); r.a.drawOpaque(target); r.a.drawAlpha(target);
    expect(r.a.stats.cullMs).toBe(0);
    expect(r.a.stats.submitMs).toBe(0);
    r.a.profile = true;
    r.a.beginFrame(frame([96, 0, 60])); r.a.drawOpaque(target); r.a.drawAlpha(target);
    expect(r.a.stats.cullMs).toBeGreaterThanOrEqual(0);
    r.w.stats.cullMs = 7; // stand in for a measured value
    r.a.profile = false;
    expect(r.a.stats.cullMs).toBe(0);
    expect(r.a.stats.submitMs).toBe(0);
    r.a.beginFrame(frame([96, 0, 60])); r.a.drawOpaque(target); r.a.drawAlpha(target);
    expect(r.a.stats.cullMs).toBe(0);
    expect(r.a.stats.submitMs).toBe(0);
  });
});
