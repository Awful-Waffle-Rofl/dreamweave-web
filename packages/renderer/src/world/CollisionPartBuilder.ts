import { mat4, quat, vec3 } from '@ac/world-geom/math/index.js';
import { acFrameMatrix } from '@ac/world-geom/acFrame.js';
import { getPartPlacements } from '@ac/world-geom/SetupModelGroup.js';
import { buildCellGeometryData, type CellGeometryData } from '@ac/world-geom/cellGeometry.js';
import { computePickSphere, PICK_DOUBLE_SIDE, type PickSphere } from '@ac/world-geom/pickGeom.js';
import type { CollisionPart } from '@ac/world-geom/records/collisionParts.js';
import type { CellStruct } from '@ac/dat-parser/file-types/Environment.js';
import type { EnvCell } from '@ac/dat-parser/file-types/EnvCell.js';
import { PortalFileType } from '@ac/dat-parser/DatFileType.js';
import { datMissEpoch, noDatMissSince } from '@ac/dat-parser/streaming/DatMiss.js';
import { landblockX, landblockY } from '@ac/shared';
import { LruMap } from '../utils/LruMap.js';

/**
 * The camera / wall-slide collision parts of the world, built from DAT data alone (acgl2 cutover C8a). DungeonCollision's ray stage used to cast three's
 * Raycaster over the render meshes the landscape and cell renderers built; this builds the same geometry as plain parts (records/collisionParts.ts) without
 * a scene graph: a GfxObj's triangles, a Setup's parts at their Resting placement frames, a cell's structure, each at the world matrix the renderer composed.
 *
 *  - A building shell (`buildingPass`) keeps only the triangles whose surface is textured, as ModelRenderer.createMesh's building pass drops the untextured ones
 *    (RenderDeviceD3D::DrawBuilding @ 0059f2a0 / D3DPolyRender::DrawMesh @ 0059d4a0 skip them), so the camera is not stopped by a portal face nothing draws.
 *  - Every part is double sided, as the cast made every material (the old cast flipped them for its duration).
 *  - The geometry is each GfxObj's level-0 geometry at the placement's own matrix. The old cast read the pooled instanced meshes as the degrade system had left
 *    them this frame (a far part at a lower level, or not drawn); collision no longer depends on what was drawn.
 * The matrices are composed with world-geom's three-compatible math in the same order the renderers used, so a part's world matrix is the one three held.
 */

/** What the builder reads of the loaded world (ModelRenderer, SetupModelRenderer, MaterialFactory behind these in the host). */
export interface CollisionSources {
  /** A GfxObj's geometry arrays (ModelRenderer.getGeometry): positions, triangle indices, and each triangle's surface index. */
  geometry(gfxObjId: number): { positions: Float32Array; indices: ArrayLike<number>; surfaceIndices: ArrayLike<number> } | null;
  /** A GfxObj's surface list (GfxObj.surfaces), for the building pass. */
  surfaces(gfxObjId: number): ArrayLike<number> | null;
  /** Whether a surface draws at all (surfaceIsTextured of its DAT Surface). */
  textured(surfaceId: number): boolean;
  /** A Setup, or null. */
  setup(setupId: number): Parameters<typeof getPartPlacements>[0] | null;
}

/** An object's cell-independent geometry: one GfxObj at one building-pass setting. */
interface Template { positions: Float32Array; indices: ArrayLike<number>; sphere: PickSphere }
interface PartEntry { gfxObjId: number; local: Float64Array }

const IDENTITY = mat4.identity(new Float64Array(16));
const ONE: readonly number[] = [1, 1, 1];

/** The env cell facts a cell build reads (EnvCell's fields). */
export type CellFacts = Pick<EnvCell, 'surfaces' | 'cellPortals' | 'staticObjects' | 'position'>;

export interface CellCollisionParts {
  /** The cell's own geometry (null: it draws nothing). */
  geometry: CollisionPart | null;
  /** The statics standing in the cell. */
  statics: CollisionPart[];
}

export class CollisionPartBuilder {
  private readonly templates = new LruMap<number, Template | null>(4096);
  private readonly partLists = new LruMap<number, PartEntry[] | null>(2048);

  constructor(private readonly src: CollisionSources) {}

  /** The parts of one Setup / GfxObj placed at `entry`: `parent` x `entry` x each part's local frame (a cell's group matrix, when given), multiplied left to right. */
  objectParts(
    objId: number, entry: ArrayLike<number>, opts: { buildingPass: boolean; landMesh: boolean; envCellId: number; parent?: ArrayLike<number> },
    out: CollisionPart[] = [],
  ): CollisionPart[] {
    const parts = this.partList(objId);
    if (!parts) return out;
    for (const part of parts) {
      const tpl = this.template(part.gfxObjId, opts.buildingPass);
      if (!tpl) continue;
      // Left to right, as three's matrixWorld chain multiplies a node under its parents: ((parent x entry) x part), so the rounding is the scene graph's.
      const world = new Float64Array(16);
      if (opts.parent) mat4.multiply(world, mat4.multiply(new Float64Array(16), opts.parent, entry), part.local);
      else mat4.multiply(world, entry, part.local);
      out.push({
        id: 0, world, positions: tpl.positions, indices: tpl.indices, side: PICK_DOUBLE_SIDE, sphere: tpl.sphere,
        landMesh: opts.landMesh, envCellId: opts.envCellId,
      });
    }
    return out;
  }

  /** A LandBlockInfo building's shell parts: `frame` as the AC frame the streamer places it at (world offset added), in the building pass. */
  buildingParts(modelId: number, worldOffsetX: number, worldOffsetZ: number, origin: { x: number; y: number; z: number }, orientation: { w: number; x: number; y: number; z: number }): CollisionPart[] {
    const entry = mat4.compose(new Float64Array(16), [worldOffsetX + origin.x, origin.z, worldOffsetZ + origin.y], [-orientation.x, -orientation.z, -orientation.y, orientation.w], ONE);
    return this.objectParts(modelId, entry, { buildingPass: true, landMesh: true, envCellId: -1 });
  }

  /**
   * One env cell's geometry (and, with `statics`, the objects standing in it) at the cell's frame, as EnvCellRenderer.createCellMesh placed them: the group at
   * the landblock offset + the cell frame, each static at its exact DAT frame with the group's rotation undone, so a static's world frame is its own.
   * `isTextured` is the cell pass's own (surface ids of the cell's list).
   */
  cellParts(cellId: number, cell: CellFacts, cellStruct: CellStruct, isTextured: (surfaceId: number) => boolean, statics: boolean, built?: CellGeometryData): CellCollisionParts {
    const envCellId = cellId >>> 0;
    const offX = landblockX(cellId) * 192, offZ = landblockY(cellId) * 192;
    const pos = cell.position;
    const q = [-pos.orientation.x, -pos.orientation.z, -pos.orientation.y, pos.orientation.w];
    const group = mat4.compose(new Float64Array(16), [offX + pos.origin.x, pos.origin.z, offZ + pos.origin.y], q, ONE);
    const out: CellCollisionParts = { geometry: null, statics: [] };

    // `built`: the cell mesh's own geometry data for this cell when the renderer just built it (same cell, same textured test and portal polygons).
    const data = built ?? buildCellGeometryData(cellStruct, cell.surfaces, isTextured, new Set(cell.cellPortals.map((p) => p.polygonId)));
    let n = 0;
    for (const b of data.batches) n += b.indices.length;
    if (n > 0) {
      const indices = data.positions.length / 3 > 65535 ? new Uint32Array(n) : new Uint16Array(n);
      let k = 0;
      for (const b of data.batches) for (const i of b.indices) indices[k++] = i;
      out.geometry = { id: 0, world: group, positions: data.positions, indices, side: PICK_DOUBLE_SIDE, sphere: null, landMesh: false, envCellId };
    }
    if (!statics || cell.staticObjects.length === 0) return out;

    // createCellMesh: each stab sits at offset = (stab.origin - cell.origin) in render axes, turned by the inverse of the cell's rotation, with the stab's own
    // rotation behind that inverse, so the group's rotation on top gives the stab's own world frame.
    const invQ = quat.invert([0, 0, 0, 1], q);
    const offset = [0, 0, 0], localQ = [0, 0, 0, 1];
    for (const stab of cell.staticObjects) {
      const hi = (stab.id >> 24) & 0xff;
      if (hi !== PortalFileType.Setup && hi !== PortalFileType.GraphicsObject) continue;
      vec3.applyQuaternion(offset, [stab.frame.origin.x - pos.origin.x, stab.frame.origin.z - pos.origin.z, stab.frame.origin.y - pos.origin.y], invQ);
      const so = stab.frame.orientation;
      quat.multiply(localQ, invQ, [-so.x, -so.z, -so.y, so.w]);
      const entry = mat4.compose(new Float64Array(16), offset, localQ, ONE);
      this.objectParts(stab.id, entry, { buildingPass: false, landMesh: false, envCellId, parent: group }, out.statics);
    }
    return out;
  }

  private partList(objId: number): PartEntry[] | null {
    const cached = this.partLists.get(objId);
    if (cached !== undefined) return cached;
    const epoch = datMissEpoch();
    let parts: PartEntry[] | null = null;
    const hi = (objId >>> 24) & 0xff;
    if (hi === PortalFileType.GraphicsObject) {
      parts = [{ gfxObjId: objId, local: IDENTITY }];
    } else if (hi === PortalFileType.Setup) {
      const setup = this.src.setup(objId);
      if (setup) {
        parts = [];
        for (const p of getPartPlacements(setup)) parts.push({ gfxObjId: p.gfxObjId, local: acFrameMatrix(p.frame.origin, p.frame.orientation, p.scale) });
      }
    }
    // Never cache a part list built across a streamed-DAT miss: the part would stay missing after its file lands.
    if (noDatMissSince(epoch)) this.partLists.set(objId, parts);
    return parts;
  }

  private template(gfxObjId: number, buildingPass: boolean): Template | null {
    const key = gfxObjId * 2 + (buildingPass ? 1 : 0);
    const cached = this.templates.get(key);
    if (cached !== undefined) return cached;
    const epoch = datMissEpoch();
    let tpl: Template | null = null;
    const g = this.src.geometry(gfxObjId);
    if (g && g.indices.length > 0) {
      let indices: ArrayLike<number> = g.indices;
      if (buildingPass) {
        const surfaces = this.src.surfaces(gfxObjId);
        const keep = new Map<number, boolean>();
        const kept: number[] = [];
        for (let t = 0; t < g.surfaceIndices.length; t++) {
          const surfaceId = surfaces?.[g.surfaceIndices[t]] ?? 0;
          let ok = keep.get(surfaceId);
          if (ok === undefined) { ok = this.src.textured(surfaceId); keep.set(surfaceId, ok); }
          if (ok) kept.push(g.indices[t * 3], g.indices[t * 3 + 1], g.indices[t * 3 + 2]);
        }
        indices = kept.length === g.indices.length ? g.indices : g.indices instanceof Uint32Array ? new Uint32Array(kept) : new Uint16Array(kept);
      }
      if (indices.length > 0) tpl = { positions: g.positions, indices, sphere: computePickSphere(g.positions) };
    }
    if (noDatMissSince(epoch)) this.templates.set(key, tpl);
    return tpl;
  }
}
