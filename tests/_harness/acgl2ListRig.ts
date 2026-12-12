/**
 * A hand-built acgl2 world for the list fill tests (A4.1): the fake GL context, a synthetic ModelStore whose meshes are one triangle per batch
 * (so every batch has its own firstIndex and a draw call can be traced back to a (part, surface) pair), and helpers to place parts and env cells.
 * No dats.
 */
import { expect } from 'vitest';
import {
  Acgl2, BatchTable, PIPE_MESH_ALPHA, PIPE_MESH_CLIP, PIPE_MESH_OPAQUE, REC_INTS, REC_FIRST_INDEX, REC_PART,
  type Acgl2Init, type ChainRec, type DrawTarget, type FrameInput, type MeshArena, type ModelStore, type World,
} from '../../packages/acgl2/src/index.js';
import { createFakeGl } from './acgl2FakeGl.ts';

export interface ListRig {
  a: Acgl2;
  w: World;
  fake: ReturnType<typeof createFakeGl>;
  batches: BatchTable;
  meshes: Array<{ batchStart: number; batchEnd: number; ordered: boolean; cx: number; cy: number; cz: number; radius: number; triangles: number }>;
  chains: ChainRec[];
  geoms: Array<{ geom: Parameters<MeshArena['add']>[0]; resolve: (s: number) => { slot: number; list: 'opaque' | 'clip' | 'alpha' }; row: number }>;
}

/** `init` is passed to the Acgl2 (for example `dynamicParts` to get the dynamic-part band). */
export function listRig(init: Omit<Acgl2Init, 'gl'> = {}): ListRig {
  const fake = createFakeGl();
  const a = new Acgl2({ gl: fake.gl, ...init });
  expect(a.finishPrograms()).toBeNull();
  const batches = new BatchTable();
  const meshes: ListRig['meshes'] = [];
  const chains: ChainRec[] = [];
  const geoms: ListRig['geoms'] = [];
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

/** The surface letter of a fixture string -> the pipeline its batch carries. */
export const PIPE_OF: Record<string, number> = { o: PIPE_MESH_OPAQUE, c: PIPE_MESH_CLIP, a: PIPE_MESH_ALPHA };

/** One arena mesh: `pipelines[k]` is the pipeline of batch k (one triangle per batch); `buckets[k]` (else `bucket`, else 0) its texture bucket. Returns the mesh index. */
export function addMesh(r: ListRig, pipelines: number[], opts: { ordered?: boolean; radius?: number; bucket?: number; buckets?: number[] } = {}): number {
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
  for (const b of rec.batches) r.batches.push(pipelines[b.surfaceSlot], opts.buckets?.[b.surfaceSlot] ?? opts.bucket ?? 0, b.surfaceSlot, b.firstIndex, b.count);
  r.meshes.push({ batchStart: start, batchEnd: r.batches.n, ordered: opts.ordered ?? false, cx: 0, cy: 0, cz: 0, radius: opts.radius ?? 1, triangles: n });
  return r.meshes.length - 1;
}

export function addChain(r: ListRig, levels: number[], degrades: ChainRec['degrades'] = null): number {
  r.chains.push({ gfxId: 0x01000000 + r.chains.length, degrades, levelMesh: Int32Array.from(levels), sortX: 0, sortY: 0, sortZ: 0, boundsMesh: levels.find((l) => l >= 0) ?? 0, key: r.chains.length, refs: 0, dead: false });
  return r.chains.length - 1;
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

export const TARGET: DrawTarget = { framebuffer: null, width: 64, height: 64 };

/** The `(part, firstIndex)` of record `i` of a list. */
export function recOf(list: Int32Array, i: number): { part: number; first: number } {
  return { part: list[i * REC_INTS + REC_PART], first: list[i * REC_INTS + REC_FIRST_INDEX] };
}

/**
 * Labels for the tokens a scene is compared in: `label(part, firstIndex)` -> `<kind letter><name>.<surface>`. A part registers its mesh once with
 * `register`, naming each surface by the letter of the fixture string.
 */
export class Labels {
  private readonly byKey = new Map<string, string>();
  /** Register part `part` (world index) under `name` with surface letters `surfaces` (o, a or c), using the mesh's batch rows. */
  register(r: ListRig, part: number, mesh: number, name: string | number, surfaces: string): void {
    const m = r.meshes[mesh];
    for (let k = 0; k < surfaces.length; k++) this.byKey.set(`${part}:${r.batches.first[m.batchStart + k]}`, `${surfaces[k]}${name}.${k}`);
  }
  of(part: number, first: number): string {
    const l = this.byKey.get(`${part}:${first}`);
    if (!l) throw new Error(`no label for part ${part} first ${first}`);
    return l;
  }
  /** A list's records as tokens. */
  tokens(list: Int32Array, count: number): string[] {
    const out: string[] = [];
    for (let i = 0; i < count; i++) { const { part, first } = recOf(list, i); out.push(this.of(part, first)); }
    return out;
  }
}

/**
 * What the Executor actually received: the draw calls of `drawOpaque` and then `drawAlpha`, each traced back to its (part, firstIndex) through the
 * fake context's log (the part is the last `uniform2i(u_draw)` set on the program that was in use, the first index is the draw's byte offset / 4),
 * as the labels `labels` gives them. Only plain `drawElements` (the executor's default, no coalesce, no multidraw) is understood.
 */
export function drawnTokens(r: ListRig, labels: Labels): { opaque: string[]; alpha: string[] } {
  const pass = (run: () => void): string[] => {
    r.a.invalidateGlState(); // the executor remembers the last (part, slot) it set per program: forget it so every draw's uniform is in the log
    const from = r.fake.log.length;
    run();
    const out: string[] = [];
    const lastPart = new Map<unknown, number>();
    let prog: unknown = null;
    for (const c of r.fake.log.slice(from)) {
      if (c.name === 'useProgram') prog = c.args[0];
      else if (c.name === 'uniform2i') lastPart.set(prog, c.args[1] as number);
      else if (c.name === 'drawElements') out.push(labels.of(lastPart.get(prog) ?? -1, (c.args[3] as number) / 4));
    }
    return out;
  };
  const opaque = pass(() => r.a.drawOpaque(TARGET));
  const alpha = pass(() => r.a.drawAlpha(TARGET));
  return { opaque, alpha };
}
