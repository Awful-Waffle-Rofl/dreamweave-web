/**
 * A hand-built world for the @ac/acgl2 dynamic-part tests: an Acgl2 on the fake GL with a synthetic ModelStore (no dats), arena meshes of one triangle
 * per batch, chains, object records, a camera frame, and a store that counts retain / release calls. Same shapes as tests/verify-acgl2-world.ts.
 */
import { expect } from 'vitest';
import {
  Acgl2, BatchTable, PIPE_MESH_CLIP, RECOMMENDED_DYNAMIC_PARTS, PIPE_MESH_OPAQUE,
  type Acgl2Init, type ChainRec, type FrameInput, type MeshArena, type ModelStore, type ObjectRec, type SurfaceRemap, type World,
} from '../../packages/acgl2/src/index.js';
import { createFakeGl } from './acgl2FakeGl.ts';

export interface Rig {
  a: Acgl2;
  w: World;
  fake: ReturnType<typeof createFakeGl>;
  batches: BatchTable;
  meshes: Array<{ batchStart: number; batchEnd: number; ordered: boolean; cx: number; cy: number; cz: number; radius: number; triangles: number }>;
  chains: ChainRec[];
  geoms: Array<{ geom: Parameters<MeshArena['add']>[0]; resolve: (s: number) => { slot: number; list: 'opaque' | 'clip' | 'alpha' }; row: number }>;
  /** Net retainObject minus releaseObject calls, and the call counts. */
  refs: { retained: number; released: number };
}

export function rig(init: Omit<Acgl2Init, 'gl'> = {}): Rig {
  const fake = createFakeGl();
  const a = new Acgl2({ gl: fake.gl, dynamicParts: RECOMMENDED_DYNAMIC_PARTS, ...init });
  expect(a.finishPrograms()).toBeNull();
  const batches = new BatchTable();
  const meshes: Rig['meshes'] = [];
  const chains: ChainRec[] = [];
  const geoms: Rig['geoms'] = [];
  const refs = { retained: 0, released: 0 };
  const store: ModelStore = {
    batches, meshes, chains,
    retainObject() { refs.retained++; },
    releaseObject() { refs.released++; },
  };
  a.world!.store = store;
  return { a, w: a.world!, fake, batches, meshes, chains, geoms, refs };
}

/** One arena mesh whose batches are the given pipelines (one triangle each, surface slot = batch ordinal + `slotBase`). Returns the mesh index. */
export function addMesh(r: Rig, pipelines: number[], opts: { ordered?: boolean; radius?: number; bucket?: number; slotBase?: number } = {}): number {
  const n = pipelines.length;
  const slotBase = opts.slotBase ?? 0;
  const positions = new Float32Array(n * 9);
  const normals = new Float32Array(n * 9).fill(0);
  const uvs = new Float32Array(n * 6);
  const indices = new Uint16Array(n * 3);
  const surf: number[] = [];
  for (let t = 0; t < n; t++) {
    positions.set([0, 0, 0, 1, 0, 0, 0, 1, 0], t * 9);
    for (let k = 0; k < 3; k++) normals[t * 9 + k * 3 + 1] = 1;
    indices.set([t * 3, t * 3 + 1, t * 3 + 2], t * 3);
    surf.push(slotBase + t);
  }
  const geom = { positions, normals, uvs, indices, surfaceIndices: surf };
  const resolve = (s: number): { slot: number; list: 'opaque' | 'clip' | 'alpha' } => ({ slot: s, list: pipelines[s - slotBase] === PIPE_MESH_OPAQUE ? 'opaque' : pipelines[s - slotBase] === PIPE_MESH_CLIP ? 'clip' : 'alpha' });
  const rec = r.a.arena!.add(geom, resolve);
  const start = r.batches.n;
  r.geoms.push({ geom, resolve, row: start });
  for (const b of rec.batches) r.batches.push(pipelines[b.surfaceSlot - slotBase], opts.bucket ?? 0, b.surfaceSlot, b.firstIndex, b.count);
  r.meshes.push({ batchStart: start, batchEnd: r.batches.n, ordered: opts.ordered ?? false, cx: 0, cy: 0, cz: 0, radius: opts.radius ?? 1, triangles: n });
  return r.meshes.length - 1;
}

export function addChain(r: Rig, levels: number[], degrades: ChainRec['degrades'] = null): number {
  r.chains.push({ gfxId: 0x01000000 + r.chains.length, degrades, levelMesh: Int32Array.from(levels), sortX: 0, sortY: 0, sortZ: 0, boundsMesh: levels.find((l) => l >= 0) ?? 0, key: r.chains.length, refs: 0, dead: false });
  return r.chains.length - 1;
}

/** A model-library style object record: one part per chain, `local` a translation, `index` the Setup part index (default: the position). */
export function makeRec(objId: number, chains: number[], opts: { offsets?: Array<[number, number, number]>; indices?: number[]; scales?: Array<{ x: number; y: number; z: number } | null> } = {}): ObjectRec {
  return {
    objId,
    parts: chains.map((chain, k) => ({
      gfxId: 0x01000000 + chain, chain,
      local: matrix(...(opts.offsets?.[k] ?? [0, 0, 0])),
      index: opts.indices?.[k] ?? k,
      scale: opts.scales?.[k] ?? null,
    })),
    key: objId, refs: 0,
  };
}

export function matrix(x: number, y: number, z: number, s = 1): Float64Array {
  return new Float64Array([s, 0, 0, 0, 0, s, 0, 0, 0, 0, s, 0, x, y, z, 1]);
}

/** Perspective looking down +z from `cam` (view = translate(-cam)), fovY 60 deg, far 2000. */
export function frame(cam: [number, number, number], opts: { degMul?: number } = {}): FrameInput {
  const view = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -cam[0], -cam[1], -cam[2], 1]);
  view[2] = 0; view[10] = -1; view[14] = cam[2];
  const f = 1 / Math.tan((60 * Math.PI) / 360), near = 0.5, far = 2000, asp = 1.5;
  const proj = new Float32Array([f / asp, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]);
  return {
    view, proj, cameraPos: new Float64Array(cam),
    env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null },
    degMul: opts.degMul ?? 0, outputSrgb: true, frameNo: 1,
  };
}

/** Landblock id of block (bx, by). */
export const blockId = (bx: number, by: number): number => ((bx << 24) | (by << 16)) >>> 0;

/**
 * The shape every env-cell list walk must have (A2.5's `cullCells`): for each part of each cell's list, `claimPart` (draw-once), then, standing in for
 * the frustum and level tests, nothing, then `markDrawn` for the drawn bit and the remap. It returns the parts it "drew" with their remaps. `cull`
 * runs first for the stamp and the grid; the dyn frame is then re-opened and closed around the walk, which is what the real `cull` does once the
 * cell walk sits between `dyn.beginFrame()` and `dyn.endFrame()`. Bits the grid walk set in the same frame are not carried over by this helper:
 * use it for indoor-only scenes.
 */
export function walkCellsLikeA25(r: Rig, f: FrameInput, ids: ArrayLike<number>): Array<{ part: number; remap: SurfaceRemap | null }> {
  r.w.cull(f);
  r.w.dyn?.beginFrame();
  const out: Array<{ part: number; remap: SurfaceRemap | null }> = [];
  for (let k = 0; k < ids.length; k++) {
    for (let n = r.w.cellListHead(ids[k]); n >= 0; n = r.w.nodeNextAt(n)) {
      const i = r.w.nodePartAt(n);
      if (!r.w.claimPart(i)) continue;
      out.push({ part: i, remap: r.w.markDrawn(i) });
    }
  }
  r.w.dyn?.endFrame();
  return out;
}
