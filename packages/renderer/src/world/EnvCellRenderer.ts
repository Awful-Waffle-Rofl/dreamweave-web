import * as THREE from 'three';
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import { DatReader } from '@ac/dat-parser/DatReader.js';
import { PortalFileType } from '@ac/dat-parser/DatFileType.js';
import { EnvCell } from '@ac/dat-parser/file-types/EnvCell.js';
import { Environment, type CellStruct } from '@ac/dat-parser/file-types/Environment.js';
import type { Frame } from '@ac/dat-parser/file-types/Frame.js';
import type { MaterialFactory } from '../models/MaterialFactory.js';
import { recordAnchorParts, type SetupModelRenderer } from '../models/SetupModelRenderer.js';
import type { SetupModel } from '@ac/dat-parser/file-types/SetupModel.js';
import { surfaceIsTextured, type ModelRenderer } from '../models/ModelRenderer.js';
import { landblockX, landblockY } from '@ac/shared';
import { tagStaticScriptAnchor } from './StaticScriptDriver.js';
import { cellStaticSpill, type Box, type SpillSources } from './cellStaticSpill.js';
import { placementFrameOf } from '../models/SetupModelGroup.js';
import { CollisionPartBuilder, type CellCollisionParts } from './CollisionPartBuilder.js';
import type { CollisionPart } from '@ac/world-geom/records/collisionParts.js';

/** Calls of staticSpillCells a cell whose data was not loaded waits before it is computed again. */
export const SPILL_RETRY_CALLS = 120;

/**
 * EnvCellRenderer: the env cells' DAT data for the host, and the script anchors of their statics. It builds NO mesh, material or light (C3-cl): acgl2 reads the
 * cell geometry, the statics standing in a cell and the cells' DAT lights from the dats itself (packages/acgl2/src/world/CellLoader.ts), and the camera ray's
 * parts come from `createCellCollisionParts`. What is left for three is a transform-only anchor per stab whose Setup has a DefaultScript (`createCellAnchors`),
 * which the script player keys its emitters on until C1b-3 re-keys it.
 */
export class EnvCellRenderer {
  private portalDb: DatDatabase;
  private cellDb: DatDatabase;
  private materialFactory: MaterialFactory;
  private setupModelRenderer: SetupModelRenderer | null;
  private modelRenderer: ModelRenderer | null;
  private envCache = new Map<number, Environment>();
  /** staticSpillCells' answers by full cell id; a number is the calls left before a cell whose data was not loaded is asked again. */
  private readonly spillCache = new Map<number, readonly number[] | number>();
  private readonly gfxBoxCache = new Map<number, Box | null>();

  constructor(
    portalDb: DatDatabase,
    cellDb: DatDatabase,
    materialFactory: MaterialFactory,
    setupModelRenderer?: SetupModelRenderer,
    modelRenderer?: ModelRenderer,
  ) {
    this.portalDb = portalDb;
    this.cellDb = cellDb;
    this.materialFactory = materialFactory;
    this.setupModelRenderer = setupModelRenderer ?? null;
    this.modelRenderer = modelRenderer ?? null;
  }

  /**
   * Load an EnvCell from cell.dat.
   */
  loadEnvCell(cellId: number): EnvCell | null {
    const data = this.cellDb.getFileData(cellId);
    if (!data) return null;
    return new EnvCell(new DatReader(data));
  }

  /**
   * The other env cells (low 16 bits) that cell `cellId`'s static objects reach into (world/cellStaticSpill.ts): retail draws an object in every cell it overlaps, so
   * the dungeon cell flood (dreamweave/perf/dungeonCellFlood.ts) also draws this cell's group when one of them is reached. Computed once per cell and cached; an
   * empty array for nearly every cell, and null (asked again after SPILL_RETRY_CALLS calls) while any file the answer needs is not loaded. Cheap per call: a Map lookup.
   */
  staticSpillCells(cellId: number): readonly number[] | null {
    const key = cellId >>> 0;
    const hit = this.spillCache.get(key);
    if (hit !== undefined) {
      if (typeof hit !== 'number') return hit;
      if (hit > 0) { this.spillCache.set(key, hit - 1); return null; }
    }
    const answer = cellStaticSpill(key, this.spillSources());
    if (answer) { this.spillCache.set(key, answer); return answer; }
    this.spillCache.set(key, SPILL_RETRY_CALLS);
    return null;
  }

  private spillSourcesCache: SpillSources | null = null;
  private spillSources(): SpillSources {
    if (this.spillSourcesCache) return this.spillSourcesCache;
    const rot = (q: { w: number; x: number; y: number; z: number }, p: { x: number; y: number; z: number }) => {
      const { w, x, y, z } = q;
      const ix = w * p.x + y * p.z - z * p.y, iy = w * p.y + z * p.x - x * p.z, iz = w * p.z + x * p.y - y * p.x, iw = -x * p.x - y * p.y - z * p.z;
      return { x: ix * w - iw * x - iy * z + iz * y, y: iy * w - iw * y - iz * x + ix * z, z: iz * w - iw * z - ix * y + iy * x };
    };
    const gfxBox = (gfxId: number): Box | null => {
      if (this.gfxBoxCache.has(gfxId)) return this.gfxBoxCache.get(gfxId) ?? null;
      const g = this.modelRenderer?.loadGfxObj(gfxId);
      let box: Box | null = null;
      if (g?.vertexArray && g.vertexArray.vertices.size > 0) {
        box = { minX: Infinity, minY: Infinity, minZ: Infinity, maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity };
        for (const v of g.vertexArray.vertices.values()) {
          const o = v.origin;
          if (o.x < box.minX) box.minX = o.x; if (o.x > box.maxX) box.maxX = o.x;
          if (o.y < box.minY) box.minY = o.y; if (o.y > box.maxY) box.maxY = o.y;
          if (o.z < box.minZ) box.minZ = o.z; if (o.z > box.maxZ) box.maxZ = o.z;
        }
      }
      // A GfxObj that is not loaded yet is not cached: the answer waits for it (null), a loaded one never changes.
      if (g) this.gfxBoxCache.set(gfxId, box);
      return box;
    };
    this.spillSourcesCache = {
      envCell: (id) => this.loadEnvCell(id),
      cellBox: (id) => {
        const d = this.getCellCollisionData(id);
        if (!d) return null;
        const b: Box = { minX: Infinity, minY: Infinity, minZ: Infinity, maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity };
        for (const v of d.cellStruct.vertexArray.vertices.values()) {
          const r = rot(d.position.orientation, v.origin);
          const x = d.position.origin.x + r.x, y = d.position.origin.y + r.y, z = d.position.origin.z + r.z;
          if (x < b.minX) b.minX = x; if (x > b.maxX) b.maxX = x;
          if (y < b.minY) b.minY = y; if (y > b.maxY) b.maxY = y;
          if (z < b.minZ) b.minZ = z; if (z > b.maxZ) b.maxZ = z;
        }
        return b.minX <= b.maxX ? b : null;
      },
      staticParts: (stabId) => {
        const highByte = (stabId >>> 24) & 0xff;
        if (highByte === PortalFileType.GraphicsObject) {
          const box = gfxBox(stabId);
          return box ? [{ box, frame: null, scale: null }] : null;
        }
        if (highByte !== PortalFileType.Setup || !this.setupModelRenderer) return [];
        const setup = this.setupModelRenderer.loadSetupModel(stabId);
        if (!setup) return null;
        const placement = placementFrameOf(setup);
        const out: { box: Box; frame: Frame | null; scale: { x: number; y: number; z: number } | null }[] = [];
        for (let gi = 0; gi < setup.parts.length; gi++) {
          const box = gfxBox(setup.parts[gi]);
          if (!box) return null;
          out.push({ box, frame: placement?.frames[gi] ?? null, scale: setup.defaultScale[gi] ?? null });
        }
        return out;
      },
    };
    return this.spillSourcesCache;
  }

  private collisionBuilderCache: CollisionPartBuilder | null = null;
  /** The three-free builder of this world's collision parts (camera boom and wall-slide fallbacks, world/CollisionPartBuilder.ts). */
  get collisionBuilder(): CollisionPartBuilder {
    return this.collisionBuilderCache ??= new CollisionPartBuilder({
      geometry: (id) => this.modelRenderer?.getGeometry(id) ?? null,
      surfaces: (id) => this.modelRenderer?.loadGfxObj(id)?.surfaces ?? null,
      textured: (surfaceId) => surfaceIsTextured(this.materialFactory.getSurface(surfaceId)),
      setup: (id) => this.setupModelRenderer?.loadSetupModel(id) ?? null,
    });
  }


  /**
   * One cell's collision parts (its own geometry, and with `statics` the objects standing in it) at the frames the cell is placed at, or null when the
   * cell does not load. What DungeonCollision's camera ray reads.
   */
  createCellCollisionParts(cellId: number, statics: boolean): CellCollisionParts | null {
    const envCell = this.loadEnvCell(cellId);
    if (!envCell) return null;
    const cellStruct = this.getCellStruct(envCell);
    if (!cellStruct) return null;
    return this.collisionBuilder.cellParts(cellId, envCell, cellStruct, (surfaceId) => surfaceIsTextured(this.materialFactory.getSurface(surfaceId)), statics);
  }

  /** A building's shell parts (the camera ray's land meshes) at its LandBlockInfo frame. */
  createBuildingCollisionParts(
    modelId: number, worldOffsetX: number, worldOffsetZ: number, origin: Frame['origin'], orientation: Frame['orientation'],
  ): CollisionPart[] {
    return this.collisionBuilder.buildingParts(modelId, worldOffsetX, worldOffsetZ, origin, orientation);
  }


  /**
   * Load an Environment from portal.dat (cached).
   */
  loadEnvironment(envId: number): Environment | null {
    const cached = this.envCache.get(envId);
    if (cached) return cached;

    const data = this.portalDb.getFileData(envId);
    if (!data) return null;

    const env = new Environment(new DatReader(data));
    this.envCache.set(envId, env);
    return env;
  }

  /**
   * Get the CellStruct for an EnvCell by looking up its environment + structure index.
   */
  getCellStruct(envCell: EnvCell): CellStruct | null {
    const env = this.loadEnvironment(envCell.environmentId);
    if (!env) return null;
    return env.cells.get(envCell.cellStructure) ?? null;
  }

  /**
   * Get collision data for a cell: CellStruct (with physicsBSP) + position Frame.
   * Used by DungeonCollision to build sphere-BSP collision trees.
   */
  getCellCollisionData(cellId: number): { cellStruct: CellStruct; position: Frame; outsidePortalPolygonIds: number[]; neighborCellIds: number[]; cellPortals: EnvCell['cellPortals'] } | null {
    const envCell = this.loadEnvCell(cellId);
    if (!envCell) return null;
    const cellStruct = this.getCellStruct(envCell);
    if (!cellStruct) return null;
    // BUG.bunker-sealed-at-ground — the portals out to the landscape (OtherCellId 0xFFFF).
    const outsidePortalPolygonIds = envCell.cellPortals.filter((p) => p.otherCellId === 0xFFFF).map((p) => p.polygonId);
    // The cells its other portals lead to (DungeonCollision.componentOf / findCellContaining).
    const neighborCellIds = envCell.cellPortals.filter((p) => p.otherCellId !== 0xFFFF)
      .map((p) => ((cellId & 0xffff0000) | p.otherCellId) >>> 0);
    // BUG.doorway-pvs-over-terrain - every portal, for the indoor view's flood (world-geom portalFlood.ts cellPortalGraph).
    return { cellStruct, position: envCell.position, outsidePortalPolygonIds, neighborCellIds, cellPortals: envCell.cellPortals };
  }

  /**
   * The script anchors of one cell's statics, in the world frame: a transform-only node per stab whose Setup has a DefaultScript (a torch flame, a brazier), at the
   * stab's exact DAT frame (what ACE's EnvCell add_obj_to_cell and the collision parts use), tagged for the StaticScriptDriver. The group carries `envCellId`
   * (what `unreachedCells.envCellOf` reads) and holds no geometry; it is empty for a cell with no scripted stab. Null when the cell's data does not load, so the
   * caller asks again. Everything the old per-cell three build made besides these is acgl2's, drawn from the dats: the cell's meshes, the stabs' parts and their
   * lights. A stab whose Setup has a DefaultAnimation keeps only its script anchor here: acgl2's cell loader files and loops the animated stab itself
   * (C3-an, `StaticAnimations.tryAddCell`), so the anchor is a script anchor only and is not animated.
   */
  createCellAnchors(cellId: number, onAnchor?: (anchor: THREE.Object3D, setup: SetupModel) => void): THREE.Group | null {
    const envCell = this.loadEnvCell(cellId);
    if (!envCell) return null;
    if (!this.getCellStruct(envCell)) return null;
    const group = new THREE.Group();
    group.name = `envcell_${cellId.toString(16).padStart(8, '0')}`;
    group.userData.envCellId = cellId >>> 0;
    group.matrixAutoUpdate = false;
    const worldOffsetX = landblockX(cellId) * 192;
    const worldOffsetZ = landblockY(cellId) * 192;
    for (const stab of envCell.staticObjects) {
      if (((stab.id >> 24) & 0xff) !== PortalFileType.Setup || !this.setupModelRenderer) continue;
      const setup = this.setupModelRenderer.loadSetupModel(stab.id);
      if (!setup?.defaultScript) continue;
      const o = stab.frame.origin, q = stab.frame.orientation;
      const anchor = new THREE.Object3D();
      anchor.name = `static_script_${(stab.id >>> 0).toString(16)}`;
      // AC Z-up -> Y-up (swap Y and Z), at the stab's exact DAT frame plus the landblock offset.
      anchor.position.set(worldOffsetX + o.x, o.z, worldOffsetZ + o.y);
      anchor.quaternion.set(-q.x, -q.z, -q.y, q.w);
      tagStaticScriptAnchor(anchor, stab.id, setup.defaultScript);
      // The script's part-attached emitters ride the part's placement, not the object origin.
      recordAnchorParts(anchor, setup);
      group.add(anchor);
      onAnchor?.(anchor, setup);
    }
    return group;
  }

  /**
   * Get the number of cached Environments.
   */
  get cacheSize(): number {
    return this.envCache.size;
  }

  /**
   * Clear all caches.
   */
  clear(): void {
    this.envCache.clear();
  }
}
