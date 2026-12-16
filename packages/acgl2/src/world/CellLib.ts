/**
 * Cell library (M2, A2.1): env cells (interiors) as arena meshes, built ONCE per cell and shared by every placement of it.
 *
 *  - World-geom `buildCellGeometryData` is the geometry (one expanded vertex buffer, triangles in surface batches in first-use order, cell-local,
 *    Y up); the textured test is the same one a building mesh uses (an untextured surface drops its polygons: the portal openings and the filler faces).
 *  - The mesh goes through ModelLib (`addCellObject`): the same refcounted surface slots and texture-array layers every model uses, one chain of one
 *    level so `World.addPart` can take it like any part. Nothing here duplicates the surface path.
 *  - One part per cell: `matrix` is the cell's frame through world-geom `acFrameMatrix` (landblock-local, Y up; the loader adds the block offset to
 *    elements 12 and 14 exactly as it does for a static).
 *  - Winding: the same as a model's. `buildCellGeometryData` fans each polygon `(first, i, i-1)`, the order `buildGfxObjGeometry` uses, which is
 *    front-facing for an unmirrored right-handed view; the frame carries the CORE.18 mirror, so two indices are swapped per triangle (the README's
 *    winding contract). A double-sided polygon (SidesType 1) gets the arena's reversed copy.
 *  - Vertex colour: `buildCellGeometryData` provides NO baked lighting, so the vertices are white. A later step that bakes the static lights supplies
 *    colours through `MeshGeometryInput.colors`.
 *  - The outside-portal punch: the cell's portals to the landscape (`otherCellId` 0xFFFF), each polygon kept when world-geom `retailPortalPunchDrawn`
 *    admits its cell-local vertices, as a double-sided triangle-fan mesh of its own (arena range `punchFirst` / `punchCount`, the shape
 *    `World.addPunchMesh` takes). Drawn with the cell's own part matrix.
 *  - Cell meshes are drawn UNCLIPPED (retail has no clip plane; the owner's "match retail" ruling): nothing here makes a clip.
 *
 * World matrix: `writeWorldMatrix(rec, out)` COPIES `rec.matrix` into `out` and adds the cell's landblock offset (derived from the cell id). Never add the
 * offset into `rec.matrix` itself: the record is shared by every placement, so a second add would drift the cell by a block per reload.
 *
 * Punch registration: given a `PunchRegistry` (a `World`), CellLib registers each cell's punch range itself and keeps the id in `CellRec.punchId`. Ids
 * are recycled (a released cell's id is re-pointed at an empty range and reused by the next cell), so `World`'s append-only punch table is bounded by the
 * peak number of cells alive at once, not by acquire / release churn. Draw a cell part with `punch = rec.punchId`.
 *
 * Arena: CellLib has no arena of its own; it reads `lib.meshArena`. Context loss: `ModelLib.rebuildArena(arena)` THEN `CellLib.rebuild()`, which re-adds
 * the punch meshes and re-points the registered ids (`setPunchMesh`). Forgetting `rebuild()` throws on the next `acquire` / `release`.
 *
 * Lifetime: `acquire` / `release` count placements of a cell. The last release frees the chain (and with it the mesh, its batch rows, its surface
 * references and the texture layers only it used) and the punch range and id.
 */
import { DatReader } from '@ac/dat-parser/DatReader.js';
import { EnvCell } from '@ac/dat-parser/file-types/EnvCell.js';
import { Environment, type CellStruct } from '@ac/dat-parser/file-types/Environment.js';
import type { DatFileSource } from '@ac/dat-parser/RangedDat.js';
import { BLOCK_SIZE } from './World.js';
import type { CellBakeCache } from './CellBake.js';
import { acFrameMatrix, buildCellGeometryData, retailPortalPunchDrawn } from '@ac/world-geom';
import type { MeshArena, MeshGeometryInput } from '../gl/MeshArena.js';
import type { ModelLib } from './ModelLib.js';
import { doorwaySide } from './PunchSides.js';
import { readStruct, structuralMisses } from './MissGate.js';

/** What an EnvCell supplies beyond its structure. */
export interface CellSource {
  /** The cell's surface list (full 0x08...... ids). */
  surfaces: readonly number[];
  /** The cell's frame inside its landblock (AC axes). */
  position: { origin: { x: number; y: number; z: number }; orientation: { w: number; x: number; y: number; z: number } };
  /**
   * `flags` (CCellPortal flags: bit 0x2 set = portal_side 0) side-gate the outside-portal punch; a source without them punches from every side. From OUTSIDE the gate
   * never passes: every drawn outside polygon in the dats has its enterable side facing into the cell (0 of 20,638 pass for an outdoor viewer), so an outdoor
   * viewer is opened only by the building punch (`WorldLoader.punchFor`); retail's `PView::DrawCells @ 005a4840` punches a cell's outside polygons only when `outside_view` is non-empty, which `PView::ConstructView(CEnvCell*) @ 005a57b0` fills through `GetClip @ 005a4320` with the portal's portal_side.
   */
  cellPortals: ReadonlyArray<{ polygonId: number; otherCellId: number; flags?: number }>;
}

export interface CellDats {
  cell: DatFileSource;
  portal: DatFileSource;
}

/** The outside-portal id: a portal whose OtherCellId is 0xFFFF leads to the landscape. */
export const OUTSIDE_CELL = 0xffff;

/** The punch table a drawer owns (`World`): append a range, re-point one. */
export interface PunchRegistry {
  addPunchMesh(first: number, count: number, sides?: ArrayLike<number> | null): number;
  /** `sides` undefined keeps the id's side data; null clears it. */
  setPunchMesh(id: number, first: number, count: number, sides?: ArrayLike<number> | null): void;
}

export interface CellRec {
  cellId: number;
  /** Placements holding this record (`acquire` count). */
  refs: number;
  /** ModelLib chain index of the cell's mesh, to give to `World.addPart` (-1: the cell has nothing drawable; it may still carry a punch). */
  chain: number;
  /** ModelLib mesh index (-1 with `chain`). `lib.meshes[mesh].rec.batches` are the cell's draw batches, `lib.batches` rows [batchStart, batchEnd). */
  mesh: number;
  /** The cell's frame, column-major f64, Y up, landblock-local (`acFrameMatrix`). The record owns it; do not modify. */
  matrix: Float64Array;
  /** Batches in the mesh (one per distinct (surface, clamp, sidedness) the world-geom build made). */
  batches: number;
  /** Source triangles (before the arena's double-sided reversed copies). */
  triangles: number;
  /** Source triangles of double-sided polygons (each also has a reversed copy in the arena). */
  doubleSidedTriangles: number;
  /** Arena range of the outside-portal punch mesh, both windings (`World.addPunchMesh(punchFirst, punchCount)`); `punchCount` 0 = no punch. */
  punchFirst: number;
  punchCount: number;
  /** The id CellLib registered the punch under in the `PunchRegistry` (the `punch` argument of `World.addPart`); -1 = no punch, or no registry. */
  punchId: number;
  /** Punch polygons kept (those `retailPortalPunchDrawn` admitted). */
  punchPolygons: number;
  /** The full surface id of each batch ordinal. */
  surfaceIds: readonly number[];
  /** Cell-local boxes (min then max, 6 numbers each, render axes) of the untextured non-portal polygons: they draw nothing, so the landscape shows through them (the indoor backdrop clip's openings). Null: none. */
  holeBoxes: Float32Array | null;
  /** Cell-local boxes of the batches whose surface blends or alpha-tests (the delayed `clip` / `alpha` lists): the landscape shows through them. Null: none. */
  seeThroughBoxes: Float32Array | null;
}

/** Environments (the structure shared by many cells) kept for the next cell; the oldest go past this. */
const ENV_CACHE = 64;

export class CellLib {
  private readonly cells = new Map<number, CellRec>();
  /** Each punch's CPU geometry (kept for a lost context) and its current arena mesh id. */
  private readonly punchGeoms = new Map<CellRec, { geom: MeshGeometryInput; id: number }>();
  private readonly envs = new Map<number, Environment | null>();

  /** The arena the punch meshes are in; must be `lib.meshArena` (checked). */
  private arena: MeshArena;
  private readonly freePunchIds: number[] = [];
  /**
   * The static light bake (A2.3), set by the host of the cell side (`Acgl2.attachDats`): when present every cell is baked at `acquireBuilt` (keyed by its cell id) and its mesh is
   * added `recolorable`, with the cache's live colour arrays as the vertex colours; `release` drops the bake. Null = white vertices (the A2.1 behaviour).
   */
  bake: CellBakeCache | null = null;

  constructor(
    private readonly lib: ModelLib,
    private readonly dats: CellDats,
    private readonly punches: PunchRegistry | null = null,
  ) {
    this.arena = lib.meshArena;
  }

  private checkArena(): void {
    if (this.lib.meshArena !== this.arena) throw new Error('CellLib: ModelLib.rebuildArena ran without CellLib.rebuild()');
  }

  /** The world matrix of a placement: `rec.matrix` copied into `out` (16 numbers) with the cell's landblock offset added. `rec.matrix` is not touched. */
  writeWorldMatrix(rec: CellRec, out: Float64Array): Float64Array {
    out.set(rec.matrix);
    out[12] += ((rec.cellId >>> 24) & 0xff) * BLOCK_SIZE;
    out[14] += ((rec.cellId >>> 16) & 0xff) * BLOCK_SIZE;
    return out;
  }

  private registerPunch(first: number, count: number, sides: ArrayLike<number>): number {
    if (!this.punches) return -1;
    const id = this.freePunchIds.pop();
    if (id === undefined) return this.punches.addPunchMesh(first, count, sides);
    this.punches.setPunchMesh(id, first, count, sides);
    return id;
  }

  get liveCells(): number { return this.cells.size; }

  /** The live record of a cell, or undefined. */
  get(cellId: number): CellRec | undefined { return this.cells.get(cellId >>> 0); }

  /** Place one more use of cell `cellId` (0xAABBCCDD, an EnvCell id): builds it the first time. null when its dat data is missing. */
  acquire(cellId: number): CellRec | null {
    const id = cellId >>> 0;
    const have = this.cells.get(id);
    if (have) { have.refs++; return have; }
    const built = this.read(id);
    if (!built) return null;
    return this.acquireBuilt(id, built.cellStruct, built.source);
  }

  /**
   * `acquire` for a cell whose structure the caller already has (a host that parsed the EnvCell itself, or a test). `source` is read once, on the
   * first acquire of `cellId`.
   */
  acquireBuilt(cellId: number, cellStruct: CellStruct, source: CellSource): CellRec {
    this.checkArena();
    const id = cellId >>> 0;
    const have = this.cells.get(id);
    if (have) { have.refs++; return have; }

    const portalIds = new Set<number>();
    for (const p of source.cellPortals) portalIds.add(p.polygonId);
    const data = buildCellGeometryData(cellStruct, source.surfaces, (sid) => this.lib.surfaceIsTexturedId(sid), portalIds);

    // One arena mesh: the world-geom batches' triangles, two indices swapped for acgl2's winding, keyed by batch ordinal * 2 + clamp.
    const idx: number[] = [];
    const keys: number[] = [];
    const dbl: boolean[] = [];
    const surfaceIds: number[] = [];
    let doubleSidedTriangles = 0;
    data.batches.forEach((b, ordinal) => {
      surfaceIds.push(b.surfaceId);
      const key = ordinal * 2 + (b.clampUV ? 1 : 0);
      for (let t = 0; t < b.indices.length; t += 3) {
        idx.push(b.indices[t], b.indices[t + 2], b.indices[t + 1]);
        keys.push(key);
        dbl.push(b.bothFaces);
        if (b.bothFaces) doubleSidedTriangles++;
      }
    });

    let chain = -1, mesh = -1;
    if (idx.length > 0) {
      const geom: MeshGeometryInput = {
        positions: data.positions, normals: data.normals, uvs: data.uvs, indices: Uint32Array.from(idx), surfaceIndices: keys, doubleSided: dbl,
      };
      if (this.bake) {
        // Cell frame in the renderer's world: origin (x, z, y) + the landblock offset, orientation (-x, -z, -y, w) (the quaternion the three.js path places the cell group with).
        const o = source.position.origin, q = source.position.orientation;
        const res = this.bake.bake(id, {
          positions: data.positions, normals: data.normals,
          origin: [((id >>> 24) & 0xff) * BLOCK_SIZE + o.x, o.z, ((id >>> 16) & 0xff) * BLOCK_SIZE + o.y],
          orientation: [-q.x, -q.z, -q.y, q.w],
        }, { back: doubleSidedTriangles > 0 });
        geom.colors = res.colors;
        if (res.backColors) geom.backColors = res.backColors;
      }
      ({ chain, mesh } = this.lib.addCellObject(geom, surfaceIds, this.bake !== null));
    }

    const punch = this.buildPunch(cellStruct, source);
    // Taken after the mesh: its surface bindings exist (and are held by the mesh) by now.
    const seeThroughBoxes = chain >= 0 ? this.seeThroughOf(data) : null;
    const rec: CellRec = {
      cellId: id, refs: 1, chain, mesh,
      matrix: acFrameMatrix(source.position.origin, source.position.orientation, null),
      batches: data.batches.length, triangles: idx.length / 3, doubleSidedTriangles,
      punchFirst: 0, punchCount: 0, punchId: -1, punchPolygons: punch ? punch.polygons : 0,
      surfaceIds, holeBoxes: data.holeBoxes, seeThroughBoxes,
    };
    if (punch) {
      const r = this.arena.add(punch.geom, () => ({ slot: 0, list: 'opaque' }));
      rec.punchFirst = r.firstIndex; rec.punchCount = r.indexCount;
      rec.punchId = this.registerPunch(r.firstIndex, r.indexCount, punch.sides);
      this.punchGeoms.set(rec, { geom: punch.geom, id: r.id });
    }
    this.cells.set(id, rec);
    return rec;
  }

  /** The boxes of the batches whose surface is not drawn opaque (a delayed list: alpha-tested or blended), cell-local; null when none. */
  private seeThroughOf(data: { positions: Float32Array; batches: ReadonlyArray<{ surfaceId: number; clampUV: boolean; indices: number[] }> }): Float32Array | null {
    const out: number[] = [];
    for (const b of data.batches) {
      if (this.lib.surfaceBinding(b.surfaceId, b.clampUV).list === 'opaque') continue;
      let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
      for (const v of b.indices) {
        const x = data.positions[v * 3], y = data.positions[v * 3 + 1], z = data.positions[v * 3 + 2];
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (y < y0) y0 = y; if (y > y1) y1 = y;
        if (z < z0) z0 = z; if (z > z1) z1 = z;
      }
      if (x0 <= x1) out.push(x0, y0, z0, x1, y1, z1);
    }
    return out.length > 0 ? Float32Array.from(out) : null;
  }

  /** Give back one placement; the last one frees the cell's mesh, surface references and punch range. */
  release(rec: CellRec): void {
    if (rec.refs <= 0 || this.cells.get(rec.cellId) !== rec) return;
    this.checkArena();
    if (--rec.refs > 0) return;
    this.cells.delete(rec.cellId);
    this.bake?.release(rec.cellId);
    if (rec.chain >= 0) this.lib.releaseCellObject(rec.chain);
    const pun = this.punchGeoms.get(rec);
    if (pun) {
      this.arena.remove(pun.id); this.punchGeoms.delete(rec); rec.punchFirst = 0; rec.punchCount = 0;
      if (rec.punchId >= 0) { this.punches!.setPunchMesh(rec.punchId, 0, 0, null); this.freePunchIds.push(rec.punchId); rec.punchId = -1; }
    }
    rec.chain = -1; rec.mesh = -1;
  }

  /** Context restore: call after `ModelLib.rebuildArena`. Re-adds every punch mesh to the library's fresh arena, updates the records' ranges in place and re-points the registered punch ids. */
  rebuild(): void {
    const arena = this.lib.meshArena;
    this.arena = arena;
    for (const [rec, pun] of this.punchGeoms) {
      const r = arena.add(pun.geom, () => ({ slot: 0, list: 'opaque' }));
      pun.id = r.id;
      rec.punchFirst = r.firstIndex; rec.punchCount = r.indexCount;
      if (rec.punchId >= 0) this.punches!.setPunchMesh(rec.punchId, r.firstIndex, r.indexCount);
    }
  }

  // ------------------------------------------------------------------------------------------------------------------ internals

  /** Parse a cell's EnvCell and its Environment structure from the dats (nothing is built or counted): null when either is missing. */
  read(id: number): { cellStruct: CellStruct; source: EnvCell } | null {
    let ec: EnvCell;
    try {
      const d = readStruct(this.dats.cell, id);
      if (!d) return null;
      ec = new EnvCell(new DatReader(d));
    } catch { return null; }
    const env = this.environment(ec.environmentId);
    const cellStruct = env?.cells.get(ec.cellStructure);
    if (!cellStruct) return null;
    return { cellStruct, source: ec };
  }

  private environment(id: number): Environment | null {
    const have = this.envs.get(id);
    if (have !== undefined) return have;
    let env: Environment | null = null;
    const missed = structuralMisses();
    try { const d = readStruct(this.dats.portal, id); env = d ? new Environment(new DatReader(d)) : null; } catch { env = null; }
    if (structuralMisses() !== missed) return null; // the Environment is on its way (streaming): not cached as absent, the next read of a cell that uses it asks again
    if (this.envs.size >= ENV_CACHE) this.envs.delete(this.envs.keys().next().value as number);
    this.envs.set(id, env);
    return env;
  }

  /** The outside portals' polygons as a double-sided triangle-fan mesh (cell-local, Y up), or null when none is drawn. */
  private buildPunch(cellStruct: CellStruct, source: CellSource): { geom: MeshGeometryInput; polygons: number; sides: number[] } | null {
    const pos: number[] = [];
    const idx: number[] = [];
    const sides: number[] = [];
    let polygons = 0;
    for (const portal of source.cellPortals) {
      if (portal.otherCellId !== OUTSIDE_CELL) continue;
      const poly = cellStruct.polygons.get(portal.polygonId);
      if (!poly) continue;
      const vs: Array<{ x: number; y: number; z: number }> = [];
      let ok = true;
      for (const vi of poly.vertexIndices) {
        const v = cellStruct.vertexArray.vertices.get(vi & 0xffff);
        if (!v) { ok = false; break; }
        vs.push(v.origin);
      }
      if (!ok || vs.length < 3 || !retailPortalPunchDrawn(vs)) continue;
      const base = pos.length / 3;
      const off = idx.length;
      for (const v of vs) pos.push(v.x, v.z, v.y);
      for (let k = 1; k + 1 < vs.length; k++) { idx.push(base, base + k, base + k + 1); idx.push(base, base + k + 1, base + k); }
      sides.push(...doorwaySide(vs, portal.flags, off, idx.length - off));
      polygons++;
    }
    if (idx.length === 0) return null;
    const n = pos.length / 3;
    return {
      geom: { positions: Float32Array.from(pos), normals: new Float32Array(n * 3), uvs: new Float32Array(n * 2), indices: Uint32Array.from(idx), surfaceIndices: new Uint8Array(idx.length / 3) },
      polygons, sides,
    };
  }
}
