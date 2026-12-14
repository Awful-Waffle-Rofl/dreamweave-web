import { surfaceCellDrawn, type SurfaceCellBlock, type SurfaceView } from '../buildingGates.js';
import type { Vec3Like } from '../gatePortalPoly.js';
import { floodIndoorView, type ClipRect, type FloodView, type PortalGraph } from '../portalFlood.js';

/**
 * The cell-visibility record: the three-free data acgl2's env-cell feed (dreamweave/acgl2/cellFeed.ts) builds each frame and hands to acgl2. C2-0 holds the
 * allocation-free id and rectangle sets and the camera arrays the feed's sources read; later slices (C2-dg, C2-sf, C2-in) add the drawn, stab and pool state.
 *
 * WRITERS: `Acgl2CellFeedHub.build` / `sync` / `dropStale` / `forgetStamp` (cellFeed.ts) are the only code that mutates a CellIdSet or CellRects in production.
 * READERS: acgl2's cell frame (`setCellFrame`: `ids[0 .. count)` and `CellRects.vals`), `Acgl2CellFeedHub.lastFrame` (debug report, tests).
 * Three-free: this file imports only world-geom's portalFlood (itself three-free).
 *
 * C2-in adds the INDOOR VIEW: `IndoorViewRecord` (the viewer's block, its PVS cells, its cell and the portals of those cells) and `floodIndoorClips`, which runs the retail
 * portal flood on the camera arrays instead of a three camera. WRITER of the record: main.ts `updateIndoorView`. READERS: the feed's `indoorView` / `indoorClip` / `landscape` sources (main.ts, the acgl2 cell sources block), the shadow gate's `indoorBackdrop`
 * (env.ts), the emitter gate and the draw-state flags. C3-z removed the three-side copy of the same state (SceneManager.indoorView): this record is the only one.
 * `writeGateView` writes the building-portal gates' camera view (viewpoint and frustum) from the same arrays.
 */

/** The camera of a cell-feed frame as plain arrays, the ones `FrameInput` carries: `view` is the f64 view matrix (column-major, the AC -> Y-up mirror in its row 0), `proj` the plain perspective, `cameraPos` the f64 eye. Reused by its writer; valid for the call. */
export interface CellCamera {
  readonly view: Float64Array;
  readonly proj: Float32Array;
  readonly cameraPos: Float64Array;
}

/** A clip rectangle in NDC (x right, y up), the cell's portal-flood view (portalFlood.ts ClipRect). */
export interface CellViewRect { x0: number; y0: number; x1: number; y1: number }

/**
 * A set of cell ids that is rebuilt every frame WITHOUT allocating: the members are a typed array plus a count (iterate `ids[0 .. count)`), and
 * membership is a generation-stamped Map that is never cleared. `reset()` only bumps the generation, so a refill touches existing Map keys (no
 * table rebuild: V8's Set/Map `clear()` swaps in a fresh table and a refill past a few entries reallocates it, a few KB per busy frame).
 * Stamps of ids that left the host are dropped with `forget` (the hub does it on unload) and by an amortised sweep.
 */
export class CellIdSet {
  ids = new Uint32Array(64);
  count = 0;
  private readonly stamp = new Map<number, number>();
  private gen = 1;
  private sweepAt = 4096;

  reset(): void {
    this.gen++;
    this.count = 0;
    if (this.stamp.size > this.sweepAt) this.sweep();
  }
  add(id: number): void {
    if (this.stamp.get(id) === this.gen) return;
    this.stamp.set(id, this.gen);
    if (this.count === this.ids.length) { const g = new Uint32Array(this.ids.length * 2); g.set(this.ids); this.ids = g; }
    this.ids[this.count++] = id;
  }
  has(id: number): boolean { return this.stamp.get(id) === this.gen; }
  forget(id: number): void { this.stamp.delete(id); }
  private readonly dropOld = (g: number, id: number): void => { if (g !== this.gen) this.stamp.delete(id); };
  private sweep(): void {
    this.stamp.forEach(this.dropOld);
    this.sweepAt = Math.max(4096, this.stamp.size * 4);
  }
}

/** The flood's clip rectangles of this frame: parallel arrays (`ids[i]` has the rect `vals[4i .. 4i+4)` = x0, y0, x1, y1), `count` in use. Same no-allocation scheme as CellIdSet. */
export class CellRects {
  readonly members = new CellIdSet();
  ids = new Uint32Array(16);
  vals = new Float64Array(64);
  count = 0;
  private readonly slot = new Map<number, number>();
  reset(): void { this.members.reset(); this.count = 0; }
  set(id: number, x0: number, y0: number, x1: number, y1: number): void {
    let i: number;
    if (this.members.has(id)) i = this.slot.get(id)!;
    else {
      this.members.add(id);
      if (this.count === this.ids.length) {
        const gi = new Uint32Array(this.ids.length * 2); gi.set(this.ids); this.ids = gi;
        const gv = new Float64Array(this.vals.length * 2); gv.set(this.vals); this.vals = gv;
      }
      i = this.count++;
      this.ids[i] = id;
      this.slot.set(id, i);
    }
    const o = i * 4;
    this.vals[o] = x0; this.vals[o + 1] = y0; this.vals[o + 2] = x1; this.vals[o + 3] = y1;
  }
  /** The index of the cell's rect in `ids` / `vals`, or -1 when the cell has none this frame (it draws unclipped). */
  indexOf(id: number): number { return this.members.has(id) ? this.slot.get(id)! : -1; }
  forget(id: number): void { this.members.forget(id); this.slot.delete(id); }
}

const NO_CELLS: ReadonlySet<number> = new Set<number>();
const NO_CELL_AT = (): number => 0;

/**
 * The indoor view as the cell feed reads it: set every frame the camera stands in a surface cell that sees outside, cleared otherwise. `cells` is the viewer's cell and its PVS
 * (low 16 bits), `portalGraph` the portals of those cells (null while a cell's data is still loading), `viewerCell` the camera's cell index. The record keeps what it is given
 * (no copy): the writer hands over a set and a graph it does not mutate afterwards.
 */
export class IndoorViewRecord {
  active = false;
  blockKey = 0;
  viewerCell = 0;
  cells: ReadonlySet<number> = NO_CELLS;
  portalGraph: PortalGraph | null = null;
  /** The outside portals (OtherCellId 0xFFFF) of the viewer's cells as polygons in three world coordinates; null while a cell's data is still loading (the landscape then always draws). */
  outsidePortals: readonly (readonly Vec3Like[])[] | null = null;
  /** The interior cell (full id) holding an AC world point (x, y, z), 0 for none. */
  cellAt: (acX: number, acY: number, acZ: number) => number = NO_CELL_AT;

  set(
    blockKey: number, cells: ReadonlySet<number>, viewerCell: number, portalGraph: PortalGraph | null,
    outsidePortals: readonly (readonly Vec3Like[])[] | null, cellAt: (acX: number, acY: number, acZ: number) => number,
  ): void {
    this.active = true;
    this.blockKey = blockKey;
    this.cells = cells;
    this.viewerCell = viewerCell;
    this.portalGraph = portalGraph;
    this.outsidePortals = outsidePortals;
    this.cellAt = cellAt;
  }
  clear(): void {
    this.active = false;
    this.blockKey = 0;
    this.viewerCell = 0;
    this.cells = NO_CELLS;
    this.portalGraph = null;
    this.outsidePortals = null;
    this.cellAt = NO_CELL_AT;
  }
}

/** `proj * view` (column-major, f64) of the camera arrays: the clip transform three draws with (the AC mirror is in `view`, so the product equals three's mirrored proj times its view for a symmetric frustum). */
function writeViewProj(cam: CellCamera, o: Float64Array): void {
  const p = cam.proj, v = cam.view;
  for (let c = 0; c < 4; c++) {
    const v0 = v[c * 4], v1 = v[c * 4 + 1], v2 = v[c * 4 + 2], v3 = v[c * 4 + 3];
    for (let r = 0; r < 4; r++) o[c * 4 + r] = p[r] * v0 + p[4 + r] * v1 + p[8 + r] * v2 + p[12 + r] * v3;
  }
}

const floodViewProj = new Float64Array(16);
const floodEye = { x: 0, y: 0, z: 0 };
const floodView: FloodView = { e: floodViewProj, eye: floodEye };

/**
 * The portal flood of the indoor view from the camera arrays, into `out` (keyed by cell index, low 16 bits): PView::ConstructView as screen rectangles
 * (portalFlood.floodIndoorView). Null when the record has no portal data or its viewer cell is not in the graph, leaving `out` untouched.
 * The clip transform is `proj * view` in f64 (the arrays carry the mirror in `view`, so the product is the one three draws with); the eye is `cameraPos`
 * in AC coordinates (three (X, Y, Z) = AC (x, z, y)).
 */
export function floodIndoorClips(rec: Pick<IndoorViewRecord, 'viewerCell' | 'portalGraph'> | null, cam: CellCamera, out: Map<number, ClipRect>): Map<number, ClipRect> | null {
  if (!rec || !rec.portalGraph || !rec.portalGraph.has(rec.viewerCell)) return null;
  writeViewProj(cam, floodViewProj);
  floodEye.x = cam.cameraPos[0]; floodEye.y = cam.cameraPos[2]; floodEye.z = cam.cameraPos[1];
  return floodIndoorView(rec.viewerCell, rec.portalGraph, floodView, out);
}

const gateVp = new Float64Array(16);

/**
 * The building-portal gates' view for this frame (applySurfaceCellVisibility) from the camera arrays: the camera's position and its six frustum planes, in AC world coordinates
 * (three (X, Y, Z) = AC (x, z, y)). The CAMERA alone, as retail: PView::ConstructView (CBldPortal) @ 005a59a0 tests Render::FrameCurrent->viewer against the portal plane,
 * so a doorway's stab cells and its punch draw only from its open side for the camera. The planes are three's Frustum.setFromProjectionMatrix of `proj * view` in its order
 * (right, left, bottom, top, far, near), normalised, inward normals, each normal's y and z swapped to AC. `out` keeps its viewpoint and plane objects; its first viewpoint is set
 * and the list cut to one. (C3-z: this replaced the renderer's cameraGateView, which read a three camera and wrote the same numbers; tests/verify-acgl2-gate-view.ts pins its output.)
 */
export function writeGateView(cam: CellCamera, out: Pick<SurfaceView, 'viewpoints' | 'frustum'>): void {
  const vpt = out.viewpoints[0] ?? { x: 0, y: 0, z: 0 };
  vpt.x = cam.cameraPos[0]; vpt.y = cam.cameraPos[2]; vpt.z = cam.cameraPos[1];
  out.viewpoints.length = 0;
  out.viewpoints.push(vpt);
  writeViewProj(cam, gateVp);
  const m = gateVp;
  const m0 = m[0], m1 = m[1], m2 = m[2], m3 = m[3], m4 = m[4], m5 = m[5], m6 = m[6], m7 = m[7];
  const m8 = m[8], m9 = m[9], m10 = m[10], m11 = m[11], m12 = m[12], m13 = m[13], m14 = m[14], m15 = m[15];
  for (let i = 0; i < 6; i++) {
    let x: number, y: number, z: number, d: number;
    switch (i) {
      case 0: x = m3 - m0; y = m7 - m4; z = m11 - m8; d = m15 - m12; break; // right
      case 1: x = m3 + m0; y = m7 + m4; z = m11 + m8; d = m15 + m12; break; // left
      case 2: x = m3 + m1; y = m7 + m5; z = m11 + m9; d = m15 + m13; break; // bottom
      case 3: x = m3 - m1; y = m7 - m5; z = m11 - m9; d = m15 - m13; break; // top
      case 4: x = m3 - m2; y = m7 - m6; z = m11 - m10; d = m15 - m14; break; // far
      default: x = m3 + m2; y = m7 + m6; z = m11 + m10; d = m15 + m14; break; // near
    }
    const inv = 1 / Math.sqrt(x * x + y * y + z * z);
    const fp = out.frustum[i] ?? (out.frustum[i] = { nx: 0, ny: 0, nz: 0, d: 0 });
    fp.nx = x * inv; fp.ny = z * inv; fp.nz = y * inv; fp.d = d * inv;
  }
}

/** One surface interior cell's drawn flag: written by the surface rule (applySurfaceCellVisibility) and the streamer, read by the feed and by the objects' cell test. */
export interface SurfaceCellSlot { visible: boolean }

/** One loaded block's cells as records: the slots of the cells built so far, the building-portal stab set and the doorway gates (the rule reads all three). */
export type SurfaceBlockRecord = SurfaceCellBlock<SurfaceCellSlot>;

/**
 * The surface interior cells of the SHOWN landblocks (blockKey = (bx << 8) | by): the data the surface visibility rule writes and the cell feed reads. A block is
 * present while the streamer shows it; a cell has a slot while its mesh exists. WRITERS: LandblockObjectStreamer (blocks and slots come and go, `applyVisibility` hides slots with
 * the sealed-interior toggle), applySurfaceCellVisibility (`visible`, main.ts updateSurfaceCellVisibility), main.ts updateIndoorView (the indoor view's PVS slots).
 * READERS: the feed (`SurfaceBlockLike`), `surfaceCellDrawn` / `objectCellDrawn` (server objects' cell test), the debug probes.
 */
export class SurfaceCellRecord {
  readonly blocks = new Map<number, SurfaceBlockRecord>();
  /** Whether the cell (full id) draws: undefined when its block is not shown, false when it has no slot. */
  drawn(cellId: number): boolean | undefined { return surfaceCellDrawn(this.blocks, cellId); }
}

// ---- the landscape backdrop of the indoor view (retail PView::DrawCells' `outside_view.view_count != 0`) --------------------------------------------------------------

const vp = new Float64Array(16);
/** Five frustum planes (right, left, bottom, top, far; the near plane is left out) as nx, ny, nz, constant, normalised: three's Frustum.setFromProjectionMatrix. */
const planes = new Float64Array(20);

const rawPlanes = new Float64Array(20);

function writeFrustum(m: Float64Array): void {
  const m0 = m[0], m1 = m[1], m2 = m[2], m3 = m[3], m4 = m[4], m5 = m[5], m6 = m[6], m7 = m[7];
  const m8 = m[8], m9 = m[9], m10 = m[10], m11 = m[11], m12 = m[12], m13 = m[13], m14 = m[14], m15 = m[15];
  const raw = rawPlanes;
  raw[0] = m3 - m0; raw[1] = m7 - m4; raw[2] = m11 - m8; raw[3] = m15 - m12;
  raw[4] = m3 + m0; raw[5] = m7 + m4; raw[6] = m11 + m8; raw[7] = m15 + m12;
  raw[8] = m3 + m1; raw[9] = m7 + m5; raw[10] = m11 + m9; raw[11] = m15 + m13;
  raw[12] = m3 - m1; raw[13] = m7 - m5; raw[14] = m11 - m9; raw[15] = m15 - m13;
  raw[16] = m3 - m2; raw[17] = m7 - m6; raw[18] = m11 - m10; raw[19] = m15 - m14;
  for (let i = 0; i < 5; i++) {
    const x = raw[i * 4], y = raw[i * 4 + 1], z = raw[i * 4 + 2], d = raw[i * 4 + 3];
    const inv = 1 / Math.sqrt(x * x + y * y + z * z); // three.js Plane.normalize; Math.hypot boxes its arguments (a heap allocation per call)
    planes[i * 4] = x * inv; planes[i * 4 + 1] = y * inv; planes[i * 4 + 2] = z * inv; planes[i * 4 + 3] = d * inv;
  }
}

/** Whether a portal polygon can be on screen: false only when every vertex lies outside one of the side or far planes (the near plane is left out, as retail's GetClip bound is). */
function polygonInFrustum(poly: readonly Vec3Like[]): boolean {
  for (let i = 0; i < 5; i++) {
    const nx = planes[i * 4], ny = planes[i * 4 + 1], nz = planes[i * 4 + 2], d = planes[i * 4 + 3];
    let outside = true;
    for (const v of poly) if (nx * v.x + ny * v.y + nz * v.z + d >= 0) { outside = false; break; }
    if (outside) return false;
  }
  return true;
}

/** An outside portal of the viewer's cells is in the camera's view. */
export function outsideViewVisible(portals: readonly (readonly Vec3Like[])[], cam: CellCamera): boolean {
  writeViewProj(cam, vp);
  writeFrustum(vp);
  for (const poly of portals) if (polygonInFrustum(poly)) return true;
  return false;
}

/** How far past the near plane's rectangle (as a factor of its distance from the eye) a sample point is taken. */
export const NEAR_PLANE_MARGIN = 1.5;

/**
 * Whether the near plane stays inside the camera's own cell: nine points of the near rectangle (corners, edge midpoints, centre), pushed out by NEAR_PLANE_MARGIN, must
 * lie in the cell holding the eye. The sample directions come from the arrays: a point of the near rectangle is `(i n / p0, j n / p5, -n)` in view space (`n` from the
 * perspective's depth terms), turned to the world by the transpose of the view's rotation part (the mirror in `view` only flips the symmetric `i` set).
 */
export function nearPlaneInsideCell(cam: CellCamera, cellAt: (acX: number, acY: number, acZ: number) => number): boolean {
  const ex = cam.cameraPos[0], ey = cam.cameraPos[1], ez = cam.cameraPos[2];
  // three world (X, Y, Z) = AC (x, z, y).
  const cell = cellAt(ex, ez, ey);
  if (cell === 0) return false;
  const p = cam.proj, v = cam.view;
  const n = p[14] / (p[10] - 1);
  const sx = n / p[0], sy = n / p[5];
  for (let i = -1; i <= 1; i++) {
    for (let j = -1; j <= 1; j++) {
      const ux = i * sx, uy = j * sy, uz = -n;
      const wx = ex + NEAR_PLANE_MARGIN * (v[0] * ux + v[1] * uy + v[2] * uz);
      const wy = ey + NEAR_PLANE_MARGIN * (v[4] * ux + v[5] * uy + v[6] * uz);
      const wz = ez + NEAR_PLANE_MARGIN * (v[8] * ux + v[9] * uy + v[10] * uz);
      if (cellAt(wx, wz, wy) !== cell) return false;
    }
  }
  return true;
}

/** Whether the landscape backdrop draws this frame in the indoor view: an outside portal in view, or, in doubt, whenever the near plane leaves the eye's cell. No portal data: always. */
export function backdropVisible(rec: Pick<IndoorViewRecord, 'outsidePortals' | 'cellAt'>, cam: CellCamera): boolean {
  if (!rec.outsidePortals) return true;
  return outsideViewVisible(rec.outsidePortals, cam) || !nearPlaneInsideCell(cam, rec.cellAt);
}

// ---- the dungeon's drawn set (C2-dg) --------------------------------------------------------------------------------------------------------------------------------

/**
 * The dungeon view as the cell feed reads it. `cells` is one slot per STREAMED cell (full id): `visible` is the player's-PVS answer (DungeonRenderer.applyPortalVisibility),
 * the fallback the feed draws by when the flood rule has no answer. `drawn` is the flood rule's answer for the frame: the env cells (low 16 bits) the camera's portal flood reaches,
 * the player's own cell, and every streamed cell whose statics reach into one of those (retail draws an object in every cell it overlaps); `valid` is false while the rule has no answer.
 * WRITERS: DungeonRenderer (slots come and go with the streamed cell meshes, `visible` per frame), `computeDrawn` (called by DungeonCellFlood, once per frame on first ask).
 * READERS: the feed's dungeon source (`cells`, `drawn`), the server objects' cell test (`DungeonRenderer.isCellDrawn`), the debug probes.
 */
export class DungeonViewRecord {
  readonly cells = new Map<number, SurfaceCellSlot>();
  /** The drawn env cells (low 16 bits), rebuilt in place by `computeDrawn`; read it only while `valid`. */
  readonly drawn = new Set<number>();
  valid = false;
  // Per-compute scratch read by the visitor (a member, so the pass allocates nothing).
  private curReached: ReadonlySet<number> | null = null;
  private curKeep = 0;
  private curSpill: ((cellId: number) => readonly number[] | null) | null = null;

  /** Forget the frame's answer (the next frame computes again). */
  invalidate(): void { this.valid = false; }

  /** Whether a static of cell `id` (full id) reaches into a cell in `reached` or into `keep` (the player's cell, low 16 bits; 0 = none). */
  static reachesBySpill(spill: (cellId: number) => readonly number[] | null, id: number, reached: ReadonlySet<number>, keep: number): boolean {
    const sp = spill(id);
    if (!sp) return false;
    for (let i = 0; i < sp.length; i++) if (reached.has(sp[i]) || sp[i] === keep) return true;
    return false;
  }

  private readonly addReached = (idx: number): void => { this.drawn.add(idx); };
  private readonly addSpilled = (_s: SurfaceCellSlot, id: number): void => {
    const idx = id & 0xffff;
    if (!this.drawn.has(idx) && DungeonViewRecord.reachesBySpill(this.curSpill!, id, this.curReached!, this.curKeep)) this.drawn.add(idx);
  };

  /** Sets `drawn` to `reached` plus the player's cell plus the streamed cells whose statics spill into those; `valid` becomes true. */
  computeDrawn(reached: ReadonlySet<number>, playerCell: number, spill: (cellId: number) => readonly number[] | null): void {
    this.drawn.clear();
    reached.forEach(this.addReached);
    this.curKeep = playerCell & 0xffff;
    if (this.curKeep !== 0) this.drawn.add(this.curKeep);
    this.curReached = reached;
    this.curSpill = spill;
    this.cells.forEach(this.addSpilled);
    this.curReached = null; this.curSpill = null;
    this.valid = true;
  }
}
