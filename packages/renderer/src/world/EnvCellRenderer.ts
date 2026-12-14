import * as THREE from 'three';
import { freezeStaticTransform } from '../utils/freezeStatic.js';
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import { DatReader } from '@ac/dat-parser/DatReader.js';
import { PortalFileType } from '@ac/dat-parser/DatFileType.js';
import { EnvCell } from '@ac/dat-parser/file-types/EnvCell.js';
import { Environment, type CellStruct } from '@ac/dat-parser/file-types/Environment.js';
import type { Frame } from '@ac/dat-parser/file-types/Frame.js';
import { prepareSurfaceMesh, surfaceRenderOrder, type MaterialFactory } from '../models/MaterialFactory.js';
import { applyRetailLighting, cellObjectVariantOf, eraLightColor, retailLightRange, retailStaticLightDecay, setCellLighting, SURFACE_LUMINOSITY_KEY } from '../models/RetailLighting.js';
import { recordAnchorParts, type SetupModelRenderer } from '../models/SetupModelRenderer.js';
import { surfaceIsTextured, type ModelRenderer } from '../models/ModelRenderer.js';
import { buildCellGeometryData, HOLE_BOX_CAP, finishHoleBoxes, type CellGeometryData } from '@ac/world-geom/cellGeometry.js';
import type { SceneryInstancer, InstanceEntry } from '../terrain/SceneryInstancer.js';
import { SceneryInstancePool } from '../terrain/SceneryInstancePool.js';
import type { DegradeLod } from '../models/DegradeLod.js';
import { tagStaticScriptAnchor } from './StaticScriptDriver.js';
import { tagStaticDefaultAnimation } from './StaticAnimationDriver.js';
import { landblockX, landblockY } from '@ac/shared';
import { cellStaticSpill, type Box, type SpillSources } from './cellStaticSpill.js';
import { placementFrameOf } from '../models/SetupModelGroup.js';
import { CollisionPartBuilder, type CellCollisionParts } from './CollisionPartBuilder.js';
import type { CollisionPart } from '@ac/world-geom/records/collisionParts.js';

/** One surface batch of a cell's geometry: the merged mesh, its group's material and index range. */
export interface CellSurfaceBatch {
  mesh: THREE.Mesh;
  material: THREE.Material;
  start: number;
  count: number;
}

/**
 * PERF.cell-surface-merge — the surface batches a cell group draws, in draw
 * order within each mesh (buildCellGeometry: one mesh per renderOrder band,
 * one geometry group per batch).
 */
export function cellSurfaceBatches(cell: THREE.Object3D): CellSurfaceBatch[] {
  const out: CellSurfaceBatch[] = [];
  for (const child of cell.children) {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh || !mesh.userData.cellGeometry) continue;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const groups = mesh.geometry.groups.length > 0
      ? mesh.geometry.groups
      : [{ start: 0, count: mesh.geometry.index?.count ?? 0, materialIndex: 0 }];
    for (const g of groups) out.push({ mesh, material: mats[g.materialIndex ?? 0], start: g.start, count: g.count });
  }
  return out;
}

/** CORE.17.h.g.c.c.a — one live cell's furniture pool (cell-local matrices). */
interface CellFurniture {
  group: THREE.Group;
  pool: SceneryInstancePool;
}

const _viewerLocal = new THREE.Vector3();

/** The backdrop clip's hole-box cap and merge now live in @ac/world-geom (cellGeometry); re-exported for the existing import sites. */
export { HOLE_BOX_CAP, finishHoleBoxes };

/** Calls of staticSpillCells a cell whose data was not loaded waits before it is computed again. */
export const SPILL_RETRY_CALLS = 120;

/**
 * EnvCellRenderer — converts EnvCell dungeon geometry into Three.js objects.
 * Loads the Environment's CellStruct, builds BufferGeometry from its vertices
 * and polygons, and positions the cell using its Frame data.
 * Also renders static objects (torches, furniture, etc.) inside each cell.
 */
export class EnvCellRenderer {
  private portalDb: DatDatabase;
  private cellDb: DatDatabase;
  private materialFactory: MaterialFactory;
  private setupModelRenderer: SetupModelRenderer | null;
  private modelRenderer: ModelRenderer | null;
  private envCache = new Map<number, Environment>();
  /** PERF.1 — shared instancer for per-cell static-object (furniture)
   *  batching; optional so DAT-only tests keep working without one. */
  private instancer: SceneryInstancer | null = null;
  /** CORE.17.h.g.c.c.a — the degrade (LOD) system; null = every furniture
   *  part at level 0 (DAT-only tests). */
  private degradeLod: DegradeLod | null = null;
  /** Live per-cell furniture pools, pruned as their cells leave the scene. */
  private furniture = new Set<CellFurniture>();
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

  /** PERF.1 — wire the shared SceneryInstancer (constructed after this
   *  renderer in main.ts) so cell static objects batch per cell. */
  setInstancer(instancer: SceneryInstancer): void {
    this.instancer = instancer;
  }

  /** CORE.17.h.g.c.c.a — wire the degrade system so cell furniture (pooled
   *  batches AND the single-GfxObj fallback groups) degrades like every
   *  other CPhysicsPart. */
  setDegradeLod(lod: DegradeLod | null): void {
    this.degradeLod = lod;
  }

  /**
   * CORE.17.h.g.c.c.a — CPhysicsObj::UpdateViewerDistance for every live
   * cell's pooled furniture. Cell batches are parented under the cell group
   * (visibility = stab set + PVS + portal gating, unchanged), so their
   * matrices are cell-local and the viewer is brought into that frame
   * (EnvCell orientations are yaw-only, so local "up" is world up for the
   * billboard modes). Cells no longer under a scene are pruned; hidden cells
   * (portal-culled) are skipped until they show again — visibility is
   * applied earlier in the frame than this update, so they are current on
   * the frame they reappear.
   */
  updateFurnitureLod(viewerWorld: THREE.Vector3, cellDrawn?: (cellId: number) => boolean): void {
    if (!this.degradeLod) return;
    for (const entry of this.furniture) {
      const group = entry.group;
      let root: THREE.Object3D = group;
      let visible = group.visible;
      while (root.parent) {
        root = root.parent;
        if (!root.visible) visible = false;
      }
      if (!(root as THREE.Scene).isScene) { this.furniture.delete(entry); continue; }
      if (!visible) continue;
      // The dungeon's cell groups no longer carry the drawn set in `visible` (it lives in DungeonViewRecord): an undrawn cell's furniture is skipped here as before.
      if (cellDrawn && !cellDrawn(group.userData.envCellId as number)) continue;
      group.updateWorldMatrix(true, false);
      _viewerLocal.copy(viewerWorld);
      group.worldToLocal(_viewerLocal);
      entry.pool.updateLod(_viewerLocal);
    }
  }

  /** Debug census across the live cell pools (same shape as SceneryInstancePool.lodCensus). */
  furnitureLodCensus(): { cells: number; families: number; withChain: number; instances: number; drawn: number; byLevel: Record<number, number> } {
    const out = { cells: 0, families: 0, withChain: 0, instances: 0, drawn: 0, byLevel: {} as Record<number, number> };
    for (const entry of this.furniture) {
      const c = entry.pool.lodCensus();
      out.cells++;
      out.families += c.families; out.withChain += c.withChain;
      out.instances += c.instances; out.drawn += c.drawn;
      for (const [l, n] of Object.entries(c.byLevel)) out.byLevel[+l] = (out.byLevel[+l] ?? 0) + n;
    }
    return out;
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
   * One cell's collision parts (its own geometry, and with `statics` the objects standing in it) at the frames createCellMesh places them, or null when the
   * cell does not load. What DungeonCollision's camera ray reads in place of the cell's render meshes.
   */
  /** The geometry data createCellMesh just built, by cell, for createCellCollisionParts to take once (bounded: a cell nothing took ages out). */
  private readonly recentCellData = new Map<number, CellGeometryData>();

  createCellCollisionParts(cellId: number, statics: boolean): CellCollisionParts | null {
    const envCell = this.loadEnvCell(cellId);
    if (!envCell) return null;
    const cellStruct = this.getCellStruct(envCell);
    if (!cellStruct) return null;
    const data = this.recentCellData.get(cellId);
    this.recentCellData.delete(cellId);
    return this.collisionBuilder.cellParts(cellId, envCell, cellStruct, (surfaceId) => surfaceIsTextured(this.materialFactory.getSurface(surfaceId)), statics, data);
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
    // BUG.doorway-pvs-over-terrain — every portal, for the indoor view's flood (scene/IndoorView.ts cellPortalGraph).
    return { cellStruct, position: envCell.position, outsidePortalPolygonIds, neighborCellIds, cellPortals: envCell.cellPortals };
  }

  /**
   * Build invisible Three.js collision mesh from PHYSICS polygons.
   * Physics polygons have ramp surfaces for stairs (not individual steps)
   * and simplified walls with portal openings already excluded.
   * Positioned using the same cell Frame as the rendering mesh.
   */
  buildPhysicsCollisionMesh(cellId: number): THREE.Group | null {
    const envCell = this.loadEnvCell(cellId);
    if (!envCell) return null;
    const cellStruct = this.getCellStruct(envCell);
    if (!cellStruct || cellStruct.physicsPolygons.size === 0) return null;

    const group = new THREE.Group();
    group.name = `physcoll_${cellId.toString(16).padStart(8, '0')}`;

    const vertexMap = cellStruct.vertexArray.vertices;

    // Build geometry from physics polygons (all in one mesh)
    const posArr: number[] = [];
    const indices: number[] = [];
    const vertLookup = new Map<number, number>(); // original vertex index → buffer index
    let bufIdx = 0;

    for (const [, poly] of cellStruct.physicsPolygons) {
      const polyBufIndices: number[] = [];
      for (const vIdx of poly.vertexIndices) {
        let bi = vertLookup.get(vIdx);
        if (bi === undefined) {
          const v = vertexMap.get(vIdx);
          if (!v) continue;
          // AC Z-up → Three.js Y-up: swap Y and Z
          posArr.push(v.origin.x, v.origin.z, v.origin.y);
          bi = bufIdx++;
          vertLookup.set(vIdx, bi);
        }
        polyBufIndices.push(bi);
      }
      // Fan triangulation
      for (let i = 2; i < polyBufIndices.length; i++) {
        indices.push(polyBufIndices[0], polyBufIndices[i], polyBufIndices[i - 1]);
      }
    }

    if (indices.length === 0) return null;

    const bufferGeom = new THREE.BufferGeometry();
    bufferGeom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(posArr), 3));
    bufferGeom.setIndex(new THREE.BufferAttribute(new Uint16Array(indices), 1));
    bufferGeom.computeVertexNormals();

    // Invisible mesh — used only for raycasting, not rendering
    const material = new THREE.MeshBasicMaterial({ visible: false, side: THREE.DoubleSide });
    const mesh = new THREE.Mesh(bufferGeom, material);
    mesh.userData.physicsGeometry = true;
    group.add(mesh);

    // Position using cell Frame (same transform as rendering mesh)
    const worldOffsetX = landblockX(cellId) * 192;
    const worldOffsetZ = landblockY(cellId) * 192;
    const pos = envCell.position;
    group.position.set(
      worldOffsetX + pos.origin.x,
      pos.origin.z,
      worldOffsetZ + pos.origin.y,
    );
    group.quaternion.set(
      -pos.orientation.x,
      -pos.orientation.z,
      -pos.orientation.y,
      pos.orientation.w,
    );

    return group;
  }

  /**
   * Create Three.js geometry from a CellStruct's vertices and polygons.
   * Expands vertices by UV count (matching ACViewer's BuildUVLookup) so
   * polygons can reference specific UV sets via posUVIndices.
   */
  buildCellGeometry(cellStruct: CellStruct, surfaces: number[], portalPolygonIds?: ReadonlySet<number>, onData?: (data: CellGeometryData) => void): THREE.Group {
    const group = new THREE.Group();

    // The three-free part (vertex buffer, surface batches, hole boxes) is @ac/world-geom's buildCellGeometryData,
    // shared with the acgl2 renderer; what stays here is material and mesh construction.
    const data = buildCellGeometryData(cellStruct, surfaces, (surfaceId) => surfaceIsTextured(this.materialFactory.getSurface(surfaceId)), portalPolygonIds);
    onData?.(data);

    // PERF.cell-surface-merge (2026-11-16) — one Mesh per cell (per renderOrder
    // band) whose geometry carries one group per surface batch, instead of a
    // Mesh + BufferGeometry per batch each wrapping the cell's vertex arrays in
    // its own BufferAttributes (uploaded once per batch). Every batch keeps its
    // own material object, created in the same order as before, so three.js's
    // opaque sort (material.id first) draws exactly the same sequence; the
    // groups sit in that same order, the bounding sphere is the same (three
    // computes it from the whole position array, as it did for each batch), so
    // the transparent sort (renderOrder, z, then the push order of one
    // object's groups) is the same too. What goes: ~2.3 objects per cell for
    // three's cull / list build / matrix walk, a geometry (VAO) bind per batch
    // and the duplicate vertex buffers. tools/probe-cell-merge-ab.ts: 0 px.
    const bands = new Map<number, { indices: number[]; groups: Array<{ start: number; count: number }>; materials: THREE.Material[] }>();
    for (const { surfaceId, clampUV, bothFaces, indices } of data.batches) {
      // CORE.17.e — Material.clone() drops onBeforeCompile, so re-apply the
      // retail shading patch to the per-cell copy. CORE.17.h.g.c.b — cell
      // structure geometry is what RenderDeviceD3D::DrawEnvCell @ 0059f170
      // draws under Render::environment_detail_surface (the objects inside
      // the cell are not), so the per-cell copy carries the detail pass.
      // CORE.17.q.a — cell geometry is the 'envcell' kind: the pooled static
      // DAT lights reach it through calc_point_light (burned vertex colours),
      // the dynamic ones through the hardware path.
      const material = applyRetailLighting(this.materialFactory.getMaterial(surfaceId, undefined, undefined, undefined, false, clampUV).clone(), 'envcell', 'environment');
      // VISUAL.lifestone-crystal-glow — a burned-in mesh (`burnedInStaticLights`
      // high bit, set by D3DPolyRender::SetStaticLightingVertexColors @ 0059cfe0)
      // takes its emissive FROM THE VERTEX in RenderMeshSubset @ 0059ca10, so
      // the surface luminosity MaterialFactory put on the object material never
      // reaches cell geometry.
      if (material instanceof THREE.MeshLambertMaterial) {
        material.emissive.setScalar(0);
        delete material.userData[SURFACE_LUMINOSITY_KEY];
      }
      // VISUAL.holtburg-roof-plank — no depth bias: retail leaves
      // D3DRS_DEPTHBIAS at 0 (RenderDeviceD3D::SetDefaultD3DStates) and
      // DrawEnvCell sets none. The former slope-scaled offset (factor −2)
      // pulled a cell's sloped attic ceiling, seen at a grazing angle from
      // outside, in front of the building's own roof 0.2–0.5 m above it.
      material.side = bothFaces ? THREE.DoubleSide : THREE.FrontSide;
      // The clip band (prepareSurfaceMesh: a clip-list batch draws at CLIP_LIST_RENDER_ORDER) is per object.
      const order = surfaceRenderOrder(material);
      let band = bands.get(order);
      if (!band) { band = { indices: [], groups: [], materials: [] }; bands.set(order, band); }
      band.groups.push({ start: band.indices.length, count: indices.length });
      for (const i of indices) band.indices.push(i);
      band.materials.push(material);
    }

    // The vertex attributes are shared by every band of the cell (one upload).
    const position = new THREE.BufferAttribute(data.positions, 3);
    const normal = new THREE.BufferAttribute(data.normals, 3);
    const uv = new THREE.BufferAttribute(data.uvs, 2);
    for (const band of bands.values()) {
      const bufferGeom = new THREE.BufferGeometry();
      bufferGeom.setAttribute('position', position);
      bufferGeom.setAttribute('normal', normal);
      bufferGeom.setAttribute('uv', uv);
      bufferGeom.setIndex(new THREE.BufferAttribute(new Uint16Array(band.indices), 1));
      band.groups.forEach((g, i) => bufferGeom.addGroup(g.start, g.count, i));
      const mesh = new THREE.Mesh(bufferGeom, band.materials);
      prepareSurfaceMesh(mesh); // the clip band / alpha-ref sync (MaterialFactory)
      mesh.userData.cellGeometry = true; // tag for collision filtering
      group.add(mesh);
    }
    if (data.holeBoxes) group.userData.holeBoxes = data.holeBoxes;

    return group;
  }

  /**
   * Create a Three.js Group for a single EnvCell.
   * Positioned at the cell's world position using its Frame data.
   */
  createCellMesh(cellId: number): THREE.Group | null {
    const envCell = this.loadEnvCell(cellId);
    if (!envCell) return null;

    const cellStruct = this.getCellStruct(envCell);
    if (!cellStruct) return null;

    const group = this.buildCellGeometry(cellStruct, envCell.surfaces, new Set(envCell.cellPortals.map((p) => p.polygonId)), (data) => {
      // The camera ray's parts for this cell are built next (the streamer's setCellCollision): hand them this geometry instead of building it twice.
      this.recentCellData.delete(cellId);
      this.recentCellData.set(cellId, data);
      if (this.recentCellData.size > 128) this.recentCellData.delete(this.recentCellData.keys().next().value as number);
    });
    group.name = `envcell_${cellId.toString(16).padStart(8, '0')}`;
    // BUG.bunker-camera-in-head — interior geometry for the camera sweep (DungeonCollision.setMeshes).
    group.userData.envCellId = cellId >>> 0;

    // Position cell using its Frame + landblock world offset
    const worldOffsetX = landblockX(cellId) * 192;
    const worldOffsetZ = landblockY(cellId) * 192;

    const pos = envCell.position;
    // AC Z-up -> Three.js Y-up: swap Y and Z, add landblock offsets.
    // BUG.feet-sunk-in-cell-floor - the cell is drawn at its exact frame, as
    // retail's DrawEnvCell draws it: bodies stand on its physics floor at that
    // frame (DungeonCollision.addCell), so any drawn offset shows them sunk.
    group.position.set(
      worldOffsetX + pos.origin.x,
      pos.origin.z,                // AC z (up) -> Three.js y
      worldOffsetZ + pos.origin.y, // AC y (north) → Three.js z
    );
    group.quaternion.set(
      -pos.orientation.x,
      -pos.orientation.z,
      -pos.orientation.y,
      pos.orientation.w,
    );
    // PERF (2026-09-30): the cell is placed once. Bake its matrix and freeze
    // its own structural geometry (the children buildCellGeometry made); the
    // group keeps walking its children so the statics added below (some carry
    // animations or emitters) still update every frame.
    group.updateMatrixWorld(true);
    group.matrixAutoUpdate = false;
    for (const child of group.children) freezeStaticTransform(child);

    // Render static objects inside this cell (torches, furniture, decorations)
    // Reference: ACViewer R_EnvCell.DrawStaticObjs() — static objects use only
    // the landblock translation, NOT the cell's rotation. Since we parent them
    // under the cell group (which has the cell's rotation), we must apply the
    // inverse cell rotation to both position offsets and orientations so Three.js's
    // automatic parent rotation produces the correct world-space result.
    const cellOrigin = envCell.position.origin;
    const invCellQuat = new THREE.Quaternion(
      -pos.orientation.x,
      -pos.orientation.z,
      -pos.orientation.y,
      pos.orientation.w,
    ).invert();
    // PERF.1 (town-facing part-bucket slice) — cell static objects batch
    // into per-cell InstancedMeshes, one per (GfxObj, submesh) used in THIS
    // cell, parented under the cell group so visibility (stab set + PVS +
    // portal gating) and streaming lifecycle are untouched. The instance
    // matrices are the exact cell-local transforms the per-object path
    // applied below (same inverse-cell-rotation correction, exact DAT frame),
    // geometry/materials are the same shared templates — pixels identical.
    // Pre-fix this was the largest town-facing draw-call bucket at Holtburg
    // (~973 calls: every through-the-door-visible cottage interior drew each
    // furniture part-surface as its own Mesh).
    const furnitureEntries: InstanceEntry[] = [];
    for (const stab of envCell.staticObjects) {
      const highByte = (stab.id >> 24) & 0xff;
      // SWEEP1006B — a Setup with a DefaultAnimation loops it (CPartArray::
      // InitDefaults → CPhysics static_animating_objects): its parts move, so
      // it is built per-object, never instanced (StaticAnimationDriver).
      const defaultAnim = highByte === PortalFileType.Setup && this.setupModelRenderer
        ? (this.setupModelRenderer.loadSetupModel(stab.id)?.defaultAnimation ?? 0) : 0;
      if (!defaultAnim && this.instancer && this.instancer.hasModel(stab.id)) {
        // VISUAL.holtburg-roof-plank — at the stab's exact DAT frame (ACE
        // EnvCell: staticObj.add_obj_to_cell(this, StaticObjectFrames[i])).
        const offset = new THREE.Vector3(
          stab.frame.origin.x - cellOrigin.x,
          stab.frame.origin.z - cellOrigin.z,
          stab.frame.origin.y - cellOrigin.y,
        );
        offset.applyQuaternion(invCellQuat);
        const localQuat = invCellQuat.clone().multiply(new THREE.Quaternion(
          -stab.frame.orientation.x,
          -stab.frame.orientation.z,
          -stab.frame.orientation.y,
          stab.frame.orientation.w,
        ));
        furnitureEntries.push({
          objId: stab.id,
          matrix: new THREE.Matrix4().compose(offset, localQuat, new THREE.Vector3(1, 1, 1)),
        });
        // GAP.2 lights ride a transform-only anchor at the same local frame
        // the per-object group had, so light world positions are unchanged.
        // VISUAL.dat-static-default-scripts — so does the Setup's
        // DefaultScript (torch flames, brazier fire; StaticScriptDriver).
        if (highByte === PortalFileType.Setup && this.setupModelRenderer) {
          const setup = this.setupModelRenderer.loadSetupModel(stab.id);
          if (setup && (setup.lights.size > 0 || setup.defaultScript)) {
            const anchor = new THREE.Object3D();
            anchor.position.copy(offset);
            anchor.quaternion.copy(localQuat);
            if (setup.lights.size > 0) this.attachDatLights(anchor, setup.lights.values());
            if (setup.defaultScript) {
              tagStaticScriptAnchor(anchor, stab.id, setup.defaultScript);
              // The script's part-attached emitters ride the part's placement, not the object origin.
              recordAnchorParts(anchor, setup);
            }
            group.add(anchor);
          }
        }
        continue;
      }
      let obj: THREE.Group | null = null;
      try {
        if (highByte === PortalFileType.Setup && this.setupModelRenderer) {
          obj = this.setupModelRenderer.createSetupMesh(stab.id);
        } else if (highByte === PortalFileType.GraphicsObject && this.modelRenderer) {
          obj = this.modelRenderer.createMesh(stab.id);
          // CORE.17.h.g.c.c.a — a bare GfxObj stab is a one-part CPhysicsObj:
          // the group is both the part and the object.
          if (obj && this.degradeLod) {
            const mr = this.modelRenderer;
            this.degradeLod.attachPart(obj, stab.id, id => mr.createMesh(id), obj);
          }
        }
      } catch { /* skip unrenderable objects */ }
      if (obj) {
        // VISUAL.holtburg-roof-plank — the stab sits at its exact DAT frame
        // (ACE EnvCell add_obj_to_cell; collision already used it). The old
        // "-bbox.min.y base lift" raised pivot-centred models by up to half
        // their height — Holtburg's attic stabs 0x01000bc6 (2.6 m) and
        // 0x01000621 (0.56 m) poked through the cottage roof.
        const offset = new THREE.Vector3(
          stab.frame.origin.x - cellOrigin.x,
          stab.frame.origin.z - cellOrigin.z,
          stab.frame.origin.y - cellOrigin.y,
        );
        // Undo parent cell rotation so final world pos = worldOffset + stab.origin
        offset.applyQuaternion(invCellQuat);
        obj.position.copy(offset);

        // Object's own rotation, also corrected for parent cell rotation
        const stabQuat = new THREE.Quaternion(
          -stab.frame.orientation.x,
          -stab.frame.orientation.z,
          -stab.frame.orientation.y,
          stab.frame.orientation.w,
        );
        obj.quaternion.copy(invCellQuat.clone().multiply(stabQuat));
        // CORE.17.q.b — a cell stab is drawn by PView::DrawCells →
        // DrawObjCell @ 005a1a40 inside the useSunlightSet(0) span: no
        // sun, the pool lights through the hardware path.
        setCellLighting(obj, true);
        group.add(obj);

        // GAP.2 — DAT-driven dungeon lighting. Setup models carry a Lights
        // dict (LightInfo: viewer-space frame + _RGB color + intensity +
        // falloff + coneAngle, per ACE.DatLoader/Entity/LightInfo.cs); the
        // retail dungeons were lit exclusively by these (torch sconces,
        // braziers, lamps). Attach a THREE.PointLight per LightInfo,
        // parented to the placed object so the existing cell streaming
        // adds/removes them with their cell. Falloff maps to Three's
        // `distance` with decay=1 — the era-correct D3D fixed-function
        // linear attenuation with an absolute range, matching how the
        // retail engine consumed falloff.
        if (highByte === PortalFileType.Setup && this.setupModelRenderer) {
          const setup = this.setupModelRenderer.loadSetupModel(stab.id);
          if (setup && setup.lights.size > 0) {
            this.attachDatLights(obj, setup.lights.values());
          }
          if (setup?.defaultScript) tagStaticScriptAnchor(obj, stab.id, setup.defaultScript);
          if (defaultAnim) tagStaticDefaultAnimation(obj, stab.id, defaultAnim);
        }
      }
    }

    // PERF.1 — emit the per-cell instanced furniture batches (empty when the
    // instancer is unset or every stab fell back to the per-object path).
    // CORE.17.h.g.c.c.a — the batches are a per-cell SceneryInstancePool so
    // each family partitions into degrade levels like the landscape pools
    // (same collectSubmeshInstances matrices, same shared templates; with no
    // degrade system wired every instance stays at level 0 — the one-shot
    // buildInstances picture).
    if (this.instancer && furnitureEntries.length > 0) {
      // CORE.17.q.b — the batched stabs draw through their `cellobject`
      // variants (the same no-sun / pool-light set as the per-object path).
      const pool = new SceneryInstancePool(
        this.instancer, 'envfurninst',
        m => group.add(m), m => group.remove(m),
        // CORE.17.h.g.c.c.c — env cells: CObjCell::GetViewerDistance is 0,
        // every stab takes the per-object path.
        { materialFor: (m, g) => cellObjectVariantOf(m, g), lod: this.degradeLod, landCells: false },
      );
      pool.addBlock(cellId >>> 0, furnitureEntries);
      if (this.degradeLod) this.furniture.add({ group, pool });
    }

    return group;
  }

  /**
   * GAP.2 — DAT-driven dungeon lighting. Setup models carry a Lights dict
   * (LightInfo: viewer-space frame + _RGB color + intensity + falloff +
   * coneAngle, per ACE.DatLoader/Entity/LightInfo.cs); the retail dungeons
   * were lit exclusively by these (torch sconces, braziers, lamps). Attach a
   * THREE.PointLight per LightInfo, parented to the placed object (or its
   * transform anchor on the instanced path) so the existing cell streaming
   * adds/removes them with their cell. Falloff maps to Three's `distance`
   * with decay=1 — the era-correct D3D fixed-function linear attenuation
   * with an absolute range, matching how the retail engine consumed falloff.
   */
  private attachDatLights(
    parent: THREE.Object3D,
    lights: Iterable<{ color: number; intensity: number; falloff: number; viewerSpaceLocation: Frame }>,
  ): void {
    for (const light of lights) {
      // CORE.17.q — D3DLIGHT.Range = falloff × rangeAdjust (1.5), Diffuse =
      // raw colour bytes × intensity, attenuation 1/d
      // (PrimD3DRender::config_hardware_light @ 0059ad30; rangeAdjust =
      // acclient.exe .data @ 0x820cc4). The high byte is always FF (LightInfo.cs).
      // CORE.17.q.a — decay is the light-class channel: −intensity marks a
      // STATIC light (the burned-in calc_point_light path on env cells; the
      // hardware 1/d path on objects ignores the tag).
      const pl = new THREE.PointLight(eraLightColor(light.color), light.intensity, retailLightRange(light.falloff), retailStaticLightDecay(light.intensity));
      const lp = light.viewerSpaceLocation.origin;
      pl.position.set(lp.x, lp.z, lp.y); // AC (x,y,z) → Three (x,z,y)
      pl.userData.datLight = true;
      // Lights start DISABLED and nothing enables them since C4-lt (the pool that did is deleted; acgl2 pools its own). The retail rule they stood for was the
      // retail static list: the nearest Render::max_static_lights (40 at
      // deg_mul 0) to the player, per Render::insert_light. A cell stab is a
      // STATIC physics object, so its LightInfo is a `state & 1` light
      // (CPartArray::InitLights @ 00518c00) — CORE.17.h.g.c.c.b.
      pl.visible = false;
      parent.add(pl);
    }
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
