import type { Vec3Like } from './gatePortalPoly.js';
import { PORTAL_PLANE_EPSILON, portalClipRect, FULL_VIEW, type CellPortalView, type ClipRect, type PortalGraph } from './portalFlood.js';
import { DoorOpeningList, addDoorOpening, type DoorLeafList } from './backdropDoors.js';

/**
 * The indoor view's landscape OPENINGS (DreamWeave perf, the backdrop clip of pre-acgl2 build fdf0e334: `scene/IndoorView.ts openingsFor` and
 * `dreamweave/world/backdropClip.ts`), three-free.
 *
 * An indoor frame draws the landscape, clears depth, then draws the viewer's cells over it, so a landscape pixel survives only where no cell surface covers it:
 * through a portal that leads outside the flood (an outside portal, or one into a cell the flood did not reach), through a cell surface that blends or alpha-tests
 * (tent fabric, windows), or through a polygon the cell does not draw (an untextured filler face). These are the frame's OPENINGS, as NDC rectangles; a landscape
 * bound lying wholly outside every one of them (padded by `BACKDROP_CLIP_PAD`, tested as world half-spaces by `PortalViews`) draws nothing the final image keeps.
 *
 * `openingsFor` answers false when the openings cannot be bounded (no portal data, the viewer's cell has no drawn mesh) and the caller then draws the landscape whole.
 * The near-plane fallback (`nearPlaneInsideCell`, records/cellVisibility.ts) is the caller's check: a wall cut by the near plane shows the landscape where no opening is.
 *
 * Pure: no globals but the scratch of this module; nothing allocates per call once the scratch has grown.
 */

/** NDC every opening grows by (the doorway cull's DOORWAY_CULL_MARGIN_NDC): raster snapping, float32 against float64, MSAA sample positions. */
export const BACKDROP_CLIP_PAD = 0.02;
/** Capacity of the merged opening list: past it every opening joins one rectangle. */
export const MAX_BACKDROP_OPENINGS = 6;

/** A cell's boxes as the openings read them: its world matrix (column-major, Y up) and the two kinds of cell-local box lists (min then max, 6 numbers each). */
export interface CellOpeningBoxes {
  /** Cell-local to world, 16 numbers (CellLib.writeWorldMatrix). */
  world: ArrayLike<number>;
  /** Untextured non-portal polygons: they draw nothing, so the landscape shows through them. */
  holes: ArrayLike<number> | null;
  /** Surfaces that blend or alpha-test (tent fabric, windows): the landscape shows through them. */
  seeThrough: ArrayLike<number> | null;
}

/** What `openingsFor` reads. The flood's cells are parallel arrays (cell index in the low 16 bits; `floodRects[4k .. 4k+4)` = x0, y0, x1, y1). */
export interface OpeningInput {
  graph: PortalGraph;
  viewerCell: number;
  floodN: number;
  floodCells: ArrayLike<number>;
  floodRects: ArrayLike<number>;
  /** Whether the flood reached the cell (low 16 bits). */
  flooded(cell: number): boolean;
  /** Whether the cell has a mesh drawn this frame (low 16 bits). */
  drawn(cell: number): boolean;
  /** The viewer's cells with a mesh drawn this frame (low 16 bits): each one adds its hole and see-through boxes, flooded or not (fdf0e334 read them off every drawn inside group). */
  drawnN: number;
  drawnCells: ArrayLike<number>;
  /** The boxes of a drawn cell, or null (none known: it contributes no hole or see-through opening). */
  boxes(cell: number): CellOpeningBoxes | null;
  /** `proj * view`, column-major f64: the clip transform the frame draws with. */
  viewProj: ArrayLike<number>;
  /** The eye in AC coordinates (x, y, z). */
  eye: Vec3Like;
  /** `?backdropbackportals`: a portal seen from its closed side whose twin the flood looked through is not an opening. */
  backPortals: boolean;
  /** The shut doors' leaves (backdropDoors.ts), or null / absent: an outside portal in one of their doorways opens only what the leaf leaves uncovered. */
  doors?: DoorLeafList | null;
}

/** The openings of one frame, reused: `rects[0 .. count)` is the merged list; `raw` counts them before the merge. */
export class OpeningList {
  readonly rects: ClipRect[] = [];
  count = 0;
  raw = 0;
  /** Back portals skipped because their twin is open and flooded (a perf-ablate control counts it). */
  backPortalsSkipped = 0;
  /** The outside portals held by a shut door: NOT in `rects` (each is tested on its own, backdropDoors.ts). */
  readonly doors = new DoorOpeningList();
}

const openRects: ClipRect[] = [];
let openUsed = 0;
const nextOpening = (): ClipRect => (openRects[openUsed] ??= { x0: 0, y0: 0, x1: 0, y1: 0 }, openRects[openUsed++]);
const openTmp: ClipRect = { x0: 0, y0: 0, x1: 0, y1: 0 };
const boxCorners: Vec3Like[] = Array.from({ length: 8 }, () => ({ x: 0, y: 0, z: 0 }));
/** Corner i of a box: x from bit 0, y from bit 1, z from bit 2 (0 = min). The six faces, each in cyclic order. */
const BOX_FACES: readonly (readonly number[])[] = [[0, 2, 6, 4], [1, 3, 7, 5], [0, 1, 5, 4], [2, 3, 7, 6], [0, 1, 3, 2], [4, 5, 7, 6]];
const boxFaces: Vec3Like[][] = BOX_FACES.map((f) => f.map((i) => boxCorners[i]));

/** Merge overlapping (or touching) rectangles in place until none overlap; past MAX_BACKDROP_OPENINGS the lot becomes one. Answers the new length. */
export function mergeOpenings(r: ClipRect[], n: number): number {
  // A crowd far past the cap is one rectangle whatever the pair merging would have made of it (the union is only larger, so never less safe), and the pair scan
  // below restarts after each merge, which is cubic in n.
  let merged = n <= MAX_BACKDROP_OPENINGS * 4;
  while (merged && n > 1) {
    merged = false;
    for (let i = 0; i < n && !merged; i++) {
      for (let j = i + 1; j < n; j++) {
        const a = r[i], b = r[j];
        if (a.x0 > b.x1 || b.x0 > a.x1 || a.y0 > b.y1 || b.y0 > a.y1) continue;
        a.x0 = Math.min(a.x0, b.x0); a.y0 = Math.min(a.y0, b.y0); a.x1 = Math.max(a.x1, b.x1); a.y1 = Math.max(a.y1, b.y1);
        r[j] = r[n - 1]; r[n - 1] = b;
        n--; merged = true; break;
      }
    }
  }
  if (n > MAX_BACKDROP_OPENINGS) {
    const a = r[0];
    for (let i = 1; i < n; i++) { a.x0 = Math.min(a.x0, r[i].x0); a.y0 = Math.min(a.y0, r[i].y0); a.x1 = Math.max(a.x1, r[i].x1); a.y1 = Math.max(a.y1, r[i].y1); }
    n = 1;
  }
  return n;
}

/**
 * The NDC rectangle a box (cell-local min then max at `o`, through `world`) covers, written to `out`; false when none of it is on screen. Each of its six faces is
 * cut at the eye (portalClipRect) and the rectangles join, so a box the eye is inside or beside still gets a bound (a large one).
 */
export function boxNdcRect(b: ArrayLike<number>, o: number, world: ArrayLike<number>, viewProj: ArrayLike<number>, out: ClipRect): boolean {
  for (let i = 0; i < 8; i++) {
    const x = b[o + ((i & 1) ? 3 : 0)], y = b[o + 1 + ((i & 2) ? 3 : 0)], z = b[o + 2 + ((i & 4) ? 3 : 0)];
    const c = boxCorners[i];
    c.x = world[0] * x + world[4] * y + world[8] * z + world[12];
    c.y = world[1] * x + world[5] * y + world[9] * z + world[13];
    c.z = world[2] * x + world[6] * y + world[10] * z + world[14];
  }
  let any = false;
  for (const face of boxFaces) {
    if (!portalClipRect(face, viewProj, FULL_VIEW, openTmp)) continue;
    if (!any) { out.x0 = openTmp.x0; out.y0 = openTmp.y0; out.x1 = openTmp.x1; out.y1 = openTmp.y1; any = true; continue; }
    out.x0 = Math.min(out.x0, openTmp.x0); out.y0 = Math.min(out.y0, openTmp.y0);
    out.x1 = Math.max(out.x1, openTmp.x1); out.y1 = Math.max(out.y1, openTmp.y1);
  }
  return any;
}

/** Whether the eye (AC x, y, z) sees `q` from its open side. */
function portalOpenFor(q: CellPortalView, ex: number, ey: number, ez: number): boolean {
  if (!q.plane) return true;
  const dq = q.plane.nx * ex + q.plane.ny * ey + q.plane.nz * ez + q.plane.d;
  return q.requirePositive ? dq >= -PORTAL_PLANE_EPSILON : dq <= PORTAL_PLANE_EPSILON;
}

/**
 * Whether the portal `p` of `cell` has an open twin: the same doorway seen from `p.other`, which the eye sees from its open side. The dat names the twin exactly
 * (OtherPortalId, an index into the other cell's portal list); a graph built by hand without the link falls back to "any open portal of the other cell into this one".
 */
function hasOpenTwin(graph: PortalGraph, p: CellPortalView, cell: number, ex: number, ey: number, ez: number): boolean {
  const back = graph.get(p.other);
  if (!back) return false;
  if (p.otherPortalId !== undefined) {
    const q = back[p.otherPortalId];
    return q !== undefined && q.other === cell && portalOpenFor(q, ex, ey, ez);
  }
  for (const q of back) if (q.other === cell && portalOpenFor(q, ex, ey, ez)) return true;
  return false;
}

/**
 * This frame's landscape openings into `out` (merged). A portal of a flooded cell is NOT an opening when it leads into another flooded, drawn cell the viewer looks
 * through from its open side (that cell draws there); every other portal is, clipped to the rectangle its cell is seen in. With `backPortals`, a portal seen from its
 * closed side whose twin is open and flooded is skipped too (the doorway the flood came through, seen from the other cell). Each drawn cell of the viewer adds its hole boxes
 * and its see-through boxes (flooded or not, as fdf0e334 read them off every drawn inside group). False (and `out` untouched) when the openings cannot be bounded: the viewer's cell is not in the graph or has no drawn mesh, or a flooded
 * cell has no portal list (a portal into such a cell shows the landscape in the unclipped frame, so the frame draws it whole). With `inp.doors`, an outside portal in a shut
 * door's doorway goes to `out.doors` instead of `rects`.
 */
export function openingsFor(inp: OpeningInput, out: OpeningList): boolean {
  const graph = inp.graph, viewer = inp.viewerCell;
  if (!graph.has(viewer) || !inp.drawn(viewer)) return false;
  const ex = inp.eye.x, ey = inp.eye.y, ez = inp.eye.z;
  const vp = inp.viewProj;
  openUsed = 0;
  let skippedBack = 0;
  out.doors.reset();
  const doors = inp.doors && inp.doors.count > 0 ? inp.doors : null;
  for (let k = 0; k < inp.floodN; k++) {
    const cell = inp.floodCells[k];
    const rect = rectOf(inp.floodRects, k);
    const portals = graph.get(cell);
    if (!portals) { out.doors.reset(); return false; }
    for (const p of portals) {
      let d = 0;
      let open = true;
      if (p.plane) {
        d = p.plane.nx * ex + p.plane.ny * ey + p.plane.nz * ez + p.plane.d;
        open = p.requirePositive ? d >= -PORTAL_PLANE_EPSILON : d <= PORTAL_PLANE_EPSILON;
      }
      // The flood looked through this portal into a cell it reached: that cell's own pass draws there.
      let skip = p.other !== 0xffff && open && inp.flooded(p.other) && inp.drawn(p.other);
      // A portal of a neighbouring flooded cell that the viewer sees from its closed side is the doorway the flood came through, seen from the other cell: the viewer stands in `other`,
      // whose own portal into this cell (its twin) is open and flooded this cell. (Not for the viewer's own cell, whose closed-side portal looks out of it: nothing draws there.)
      if (!skip && inp.backPortals && cell !== viewer && inp.flooded(p.other) && inp.drawn(p.other) && inp.drawn(cell)) {
        if (hasOpenTwin(graph, p, cell, ex, ey, ez)) { skip = true; skippedBack++; }
      }
      if (skip) continue;
      // A shut door's doorway (AC eye -> the portal's Y-up frame).
      if (doors !== null && p.other === 0xffff && p.plane && Math.abs(d) > PORTAL_PLANE_EPSILON && addDoorOpening(out.doors, doors, p.verts, ex, ez, ey, vp, rect)) continue;
      const o = nextOpening();
      if (!p.plane || p.verts.length < 3 || Math.abs(d) <= PORTAL_PLANE_EPSILON) { o.x0 = rect.x0; o.y0 = rect.y0; o.x1 = rect.x1; o.y1 = rect.y1; continue; }
      if (!portalClipRect(p.verts, vp, rect, o)) openUsed--;
    }
  }
  for (let k = 0; k < inp.drawnN; k++) {
    const b = inp.boxes(inp.drawnCells[k]);
    if (!b) continue;
    const holes = b.holes;
    if (holes) for (let i = 0; i + 5 < holes.length; i += 6) { const o = nextOpening(); if (!boxNdcRect(holes, i, b.world, vp, o)) openUsed--; }
    const see = b.seeThrough;
    if (see) for (let i = 0; i + 5 < see.length; i += 6) { const o = nextOpening(); if (!boxNdcRect(see, i, b.world, vp, o)) openUsed--; }
  }
  const n = mergeOpenings(openRects, openUsed);
  for (let i = 0; i < n; i++) {
    const s = openRects[i];
    const d = out.rects[i] ??= { x0: 0, y0: 0, x1: 0, y1: 0 };
    d.x0 = s.x0; d.y0 = s.y0; d.x1 = s.x1; d.y1 = s.y1;
  }
  out.count = n;
  out.raw = openUsed;
  out.backPortalsSkipped = skippedBack;
  return true;
}

const rectScratch: ClipRect = { x0: 0, y0: 0, x1: 0, y1: 0 };
function rectOf(a: ArrayLike<number>, k: number): ClipRect {
  const o = k * 4;
  rectScratch.x0 = a[o]; rectScratch.y0 = a[o + 1]; rectScratch.x1 = a[o + 2]; rectScratch.y1 = a[o + 3];
  return rectScratch;
}

/** `proj * view` (column-major) of the camera arrays into `out`: the clip transform of the frame (the AC mirror is in `view`). */
export function writeFrameViewProj(view: ArrayLike<number>, proj: ArrayLike<number>, out: Float64Array): void {
  for (let c = 0; c < 4; c++) {
    const v0 = view[c * 4], v1 = view[c * 4 + 1], v2 = view[c * 4 + 2], v3 = view[c * 4 + 3];
    for (let r = 0; r < 4; r++) out[c * 4 + r] = proj[r] * v0 + proj[4 + r] * v1 + proj[8 + r] * v2 + proj[12 + r] * v3;
  }
}
