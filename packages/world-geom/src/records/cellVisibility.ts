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
 * portal flood on the camera arrays instead of a three camera. WRITER of the record: main.ts `updateIndoorView` (beside the SceneManager.indoorView context three's own
 * indoor draw still reads until C13). READERS: the feed's `indoorView` / `indoorClip` sources (main.ts, the acgl2 cell sources block).
 */

/** The camera of a cell-feed frame as plain arrays, the ones `FrameInput` carries: `view` is the f64 view matrix (column-major, the AC -> Y-up mirror in its row 0), `proj` the plain perspective, `cameraPos` the f64 eye. Reused by its writer; valid for the call. */
export interface CellCamera {
  readonly view: Float64Array;
  readonly proj: Float32Array;
  readonly cameraPos: Float64Array;
}

/** A clip rectangle in NDC (x right, y up), the cell's portal-flood view (scene/IndoorView.ts ClipRect). */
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

  set(blockKey: number, cells: ReadonlySet<number>, viewerCell: number, portalGraph: PortalGraph | null): void {
    this.active = true;
    this.blockKey = blockKey;
    this.cells = cells;
    this.viewerCell = viewerCell;
    this.portalGraph = portalGraph;
  }
  clear(): void {
    this.active = false;
    this.blockKey = 0;
    this.viewerCell = 0;
    this.cells = NO_CELLS;
    this.portalGraph = null;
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
  const p = cam.proj, v = cam.view, o = floodViewProj;
  for (let c = 0; c < 4; c++) {
    const v0 = v[c * 4], v1 = v[c * 4 + 1], v2 = v[c * 4 + 2], v3 = v[c * 4 + 3];
    for (let r = 0; r < 4; r++) o[c * 4 + r] = p[r] * v0 + p[4 + r] * v1 + p[8 + r] * v2 + p[12 + r] * v3;
  }
  floodEye.x = cam.cameraPos[0]; floodEye.y = cam.cameraPos[2]; floodEye.z = cam.cameraPos[1];
  return floodIndoorView(rec.viewerCell, rec.portalGraph, floodView, out);
}
