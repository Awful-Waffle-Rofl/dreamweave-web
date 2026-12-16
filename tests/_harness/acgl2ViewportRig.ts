/**
 * A second-viewport rig for the @ac/acgl2 tests (A4.8): an Acgl2 on the fake GL with a hand-built model library (bare GfxObj ids, no dats), a
 * `ViewportHost` over it, and helpers that read what the viewport sent to the GL. Same shapes as tests/_harness/acgl2WorldRig.ts.
 */
import { PIPE_MESH_ALPHA, PIPE_MESH_CLIP, PIPE_MESH_OPAQUE, Viewport, buildPickGeometry, type ModelLib, type ObjectRec, type ViewportHost, type ViewportInit } from '../../packages/acgl2/src/index.js';
import { addChain, addMesh, makeRec, rig, type Rig } from './acgl2WorldRig.ts';
import type { FakeCall } from './acgl2FakeGl.ts';
import { FRAME_FLOATS } from '../../packages/acgl2/src/gl/Ubo.js';

export const OPAQUE_GFX = 0x01000001;
export const ALPHA_GFX = 0x01000002;
export const TWO_GFX = 0x01000003;
export const CLIP_GFX = 0x01000004;

export interface ViewportRig {
  r: Rig;
  host: ViewportHost;
  /** Chain and mesh indices per GfxObj id. */
  chainOf: Map<number, number>;
  make(init: ViewportInit): Viewport;
}

export function viewportRig(): ViewportRig {
  const r = rig();
  const a = r.a;
  const chainOf = new Map<number, number>();
  // OPAQUE_GFX: one opaque batch (surface slot 0). ALPHA_GFX: one alpha batch (slot 1). TWO_GFX: an alpha batch then an opaque batch (slots 2, 3).
  chainOf.set(OPAQUE_GFX, addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { slotBase: 0, bucket: 0, radius: 1 })]));
  chainOf.set(ALPHA_GFX, addChain(r, [addMesh(r, [PIPE_MESH_ALPHA], { slotBase: 1, bucket: 0, radius: 1 })]));
  chainOf.set(TWO_GFX, addChain(r, [addMesh(r, [PIPE_MESH_ALPHA, PIPE_MESH_OPAQUE], { slotBase: 2, bucket: 0, radius: 1 })]));
  chainOf.set(CLIP_GFX, addChain(r, [addMesh(r, [PIPE_MESH_CLIP], { slotBase: 4, bucket: 0, radius: 1 })]));
  const records = new Map<number, ObjectRec>();
  const lib = {
    batches: r.batches, meshes: r.meshes, chains: r.chains,
    setupOf: () => null,
    objectFor(id: number): ObjectRec | null {
      const c = chainOf.get(id);
      if (c === undefined) return null;
      let rec = records.get(id);
      if (!rec) { rec = makeRec(id, [c]); records.set(id, rec); }
      return rec;
    },
    objectForParts: () => null,
    // A5.3: the library has pick geometry (as ModelLib does), so a viewport's `objects.pick` finding nothing is down to the viewport, not the library.
    pickGeometryOf: () => buildPickGeometry({ positions: new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), indices: [0, 2, 1, 0, 3, 2] }),
  } as unknown as ModelLib;
  const host: ViewportHost = {
    gl: a.gl, cache: a.cache, executor: a.executor, world: a.world!, dyn: a.world!.dyn!, lib,
    arena: a.arena!, textures: a.textures!, parts: a.parts!, surfaces: a.surfaces!, detail: a.detail, lights: a.lights,
    get vao() { return a.arena!.vertexArray; }, standardPipelines: () => a.standardPipelines(),
    markerProgram: () => a.programs?.programs.get('marker') ?? null,
    shadowOff: () => a.shadowOff(), shadowLeave: () => a.shadowLeave(),
  };
  return { r, host, chainOf, make: (init) => new Viewport(host, init) };
}

/** The calls logged from `from`, by name. */
export const callsOf = (log: readonly FakeCall[], name: string): FakeCall[] => log.filter((c) => c.name === name);

/** The Frame block (FRAME_FLOATS floats) the last uniform upload of `log` carried: the `bufferSubData` whose data is FRAME_BYTES long. */
export function lastFrameBlock(log: readonly FakeCall[]): Float32Array | null {
  for (let i = log.length - 1; i >= 0; i--) {
    const c = log[i];
    if (c.name === 'bufferSubData' && c.args[2] instanceof Float32Array && (c.args[2] as Float32Array).length === FRAME_FLOATS) return c.args[2] as Float32Array;
  }
  return null;
}
