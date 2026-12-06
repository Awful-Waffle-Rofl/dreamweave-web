/**
 * DreamWeave perf (outdoor doorway walk; design: docs/superpowers/specs/2026-12-06-outdoor-doorway-walk-design.md):
 * the retail portal walk behind an OUTDOOR viewer's doorway, as screen rectangles per room.
 *
 * Retail draws a building's rooms for an outdoor viewer through PView::DrawPortal @ 005a5ab0 -> ConstructView
 * (CBldPortal) @ 005a59a0, which clips the doorway polygon to the view, and then floods ConstructView (CEnvCell)
 * @ 005a57b0 from the doorway's cell through the cell portals that are on screen, narrowing the view at each step
 * (the same walk scene/IndoorView.ts floodIndoorView does for a camera INSIDE a cell). Only the cells it reaches draw.
 * Our outdoor path shows every stab cell of an open gate and holds each one to the shared punch stencil bit, so a
 * wall or a piece of furniture in a room the walk would never reach still goes down the draw list and writes nothing
 * (the 169 interior objects of the Holtburg town view that reach zero pixels, 2026-12-06 visibility census).
 *
 * This file is the pure part: given a gate's seed rectangle (the bounding rectangle of its punch's on-screen
 * triangles) it walks the gate's own cells and answers the rectangle each room is seen in. dreamweave/world/
 * doorwayRectCull.ts tests walls, furniture and object parts against those rectangles instead of the union of every
 * punch. Every rectangle here is inside the seed, so the flood only ever culls more than the union does.
 *
 * Seeds. Retail enters the building through the doorway's cell. We seed every cell of the gate that has an opening
 * to the outside (a CellPortal with OtherCellId 0xFFFF) whose plane the camera is on the OUTSIDE of: the open side of
 * an outside portal is the room's, so a camera outdoors stands on its closed side by the cell's own rule, and the
 * test here is the mirror of PView::InitCell's (the camera must NOT be on the side a viewer inside the cell is on).
 * A cell whose outside portal faces away (a back door, a window on the far wall) seeds nothing.
 *
 * Walk. From each seed the walk crosses a cell portal only from its open side for the camera (the viewer's distance
 * to the portal plane against portal_side, in-plane passes: PView::InitCell @ 005a4b70, as floodIndoorView) and only
 * into a cell of the same gate's stab list (PView::add_views @ 005a5210). The portal polygon is bounded on screen and
 * intersected with the rectangle of the cell it is seen from (PView::ClipPortals @ 005a5520 -> GetClip @ 005a4320); a
 * cell seen through several portals takes the union. Differences from floodIndoorView, all of them only ever
 * growing a rectangle: the polygon is bounded and then intersected (a looser rectangle than clipping it first), and a
 * zero-area result is KEPT (a doorway or portal seen edge-on: portalClipRect drops it, but the GPU's float32 edge
 * functions may still cover a sample on it, and the cull must never hide a draw that reaches a pixel).
 */
import * as THREE from 'three';
import { cellPortalGraph, type CellPortalData, type CellPortalView, type PortalGraph } from '../../scene/IndoorView.js';

/** A screen rectangle in NDC (the same shape as doorwayRectCull.ts NdcRect; declared here so the two files do not import each other's code). */
export interface FloodRect { x0: number; y0: number; x1: number; y1: number }

/** Client F_EPSILON: a viewer this close to a portal's plane sees through it either way (PView::InitCell). */
export const FLOOD_PLANE_EPSILON = 0.0002;
/** Clip w a portal polygon is cut at (the eye); the GPU cuts at the near plane, farther out, so this only grows the rectangle. */
const FLOOD_MIN_W = 1e-5;
/** The walk's iteration bound: each push grows a rectangle, so this only guards degenerate data. */
const FLOOD_GUARD = 4096;

/** The camera, in AC world coordinates (three (X, Y, Z) = AC (x, z, y)). */
export interface FloodEye { x: number; y: number; z: number }

/** What the walk reads of a camera: its view-projection matrix elements (three's column-major) and its position. */
export interface FloodView { e: ArrayLike<number>; eye: FloodEye }

/** The switches the tests flip to prove each rule matters (production code never sets them). */
export interface FloodRules {
  /** Seed only from outside portals the camera is on the outside of (default true). */
  sideCheckSeeds?: boolean;
  /** Cross a cell portal only from its open side (default true). */
  sideCheckWalk?: boolean;
  /** Intersect each portal's rectangle with the one it is seen from (default true). */
  clip?: boolean;
}

// Eye-cut scratch (Sutherland-Hodgman at w >= FLOOD_MIN_W) for a polygon of n vertices.
let cutIn = new Float64Array(3 * 16);
let cutOut = new Float64Array(3 * 32);

/**
 * The NDC bounding rectangle of the part of a polygon (three world coordinates) in front of the eye (w >= FLOOD_MIN_W),
 * into `out`. False only when no part is in front. A zero-area result is kept.
 */
export function polygonNdcRect(e: ArrayLike<number>, verts: readonly { x: number; y: number; z: number }[], out: FloodRect): boolean {
  const n0 = verts.length;
  if (n0 < 3) return false;
  if (cutIn.length < n0 * 3) cutIn = new Float64Array(n0 * 3);
  if (cutOut.length < n0 * 6) cutOut = new Float64Array(n0 * 6);
  for (let k = 0; k < n0; k++) {
    const v = verts[k];
    cutIn[k * 3] = e[0] * v.x + e[4] * v.y + e[8] * v.z + e[12];
    cutIn[k * 3 + 1] = e[1] * v.x + e[5] * v.y + e[9] * v.z + e[13];
    cutIn[k * 3 + 2] = e[3] * v.x + e[7] * v.y + e[11] * v.z + e[15];
  }
  let n = 0;
  for (let i = 0; i < n0; i++) {
    const j = (i + 1) % n0;
    const ax = cutIn[i * 3], ay = cutIn[i * 3 + 1], aw = cutIn[i * 3 + 2];
    const bx = cutIn[j * 3], by = cutIn[j * 3 + 1], bw = cutIn[j * 3 + 2];
    const da = aw - FLOOD_MIN_W, db = bw - FLOOD_MIN_W;
    if (da >= 0) { cutOut[n * 3] = ax; cutOut[n * 3 + 1] = ay; cutOut[n * 3 + 2] = aw; n++; }
    if ((da >= 0) !== (db >= 0)) {
      const s = da / (da - db);
      cutOut[n * 3] = ax + (bx - ax) * s; cutOut[n * 3 + 1] = ay + (by - ay) * s; cutOut[n * 3 + 2] = aw + (bw - aw) * s; n++;
    }
  }
  if (n === 0) return false;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < n; i++) {
    const w = cutOut[i * 3 + 2];
    const x = cutOut[i * 3] / w, y = cutOut[i * 3 + 1] / w;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  out.x0 = x0; out.y0 = y0; out.x1 = x1; out.y1 = y1;
  return true;
}

/** Whether a cell portal can be looked through from the camera: its open side (in-plane passes); a portal with no resolved plane is open. */
export function portalOpenFrom(p: CellPortalView, eye: FloodEye): boolean {
  if (!p.plane) return true;
  const d = p.plane.nx * eye.x + p.plane.ny * eye.y + p.plane.nz * eye.z + p.plane.d;
  return p.requirePositive ? d >= -FLOOD_PLANE_EPSILON : d <= FLOOD_PLANE_EPSILON;
}

/**
 * Whether the camera is outside an OUTSIDE portal of a cell: on the side a viewer inside the cell is NOT on (in-plane
 * passes, and a portal with no resolved plane counts, so neither can hide a doorway retail shows).
 */
export function outsideFacesCamera(p: CellPortalView, eye: FloodEye): boolean {
  if (!p.plane) return true;
  const d = p.plane.nx * eye.x + p.plane.ny * eye.y + p.plane.nz * eye.z + p.plane.d;
  return p.requirePositive ? d <= FLOOD_PLANE_EPSILON : d >= -FLOOD_PLANE_EPSILON;
}

const portalRect: FloodRect = { x0: 0, y0: 0, x1: 0, y1: 0 };
const walkTodo: number[] = [];

/** `r` grown to take `o`; true when it grew. */
function grow(r: FloodRect, o: FloodRect): boolean {
  let g = false;
  if (o.x0 < r.x0) { r.x0 = o.x0; g = true; }
  if (o.y0 < r.y0) { r.y0 = o.y0; g = true; }
  if (o.x1 > r.x1) { r.x1 = o.x1; g = true; }
  if (o.y1 > r.y1) { r.y1 = o.y1; g = true; }
  return g;
}

/**
 * One gate's walk. `cells` is the gate's own stab list (cell indices); `seed` is its punch's on-screen rectangle.
 * Writes the rectangle each reached cell is seen in to `out` (cleared first; a cell takes the union of the ways it is
 * reached) and answers how many cells were seeded: 0 means the gate had no outside opening facing the camera, which
 * the caller reads as "no data for this gate" and falls back to the union.
 */
export function floodGateCells(
  graph: PortalGraph, cells: ReadonlySet<number>, seed: FloodRect, view: FloodView,
  out: Map<number, FloodRect>, rules: FloodRules = {}, entryOnly = false,
): number {
  out.clear();
  const sideSeeds = rules.sideCheckSeeds !== false, sideWalk = rules.sideCheckWalk !== false, clip = rules.clip !== false;
  walkTodo.length = 0;
  let seeded = 0;
  for (const cell of cells) {
    const portals = graph.get(cell);
    if (!portals) continue;
    let opens = false;
    for (const p of portals) {
      if (p.other !== 0xffff) continue;
      if (!sideSeeds || outsideFacesCamera(p, view.eye)) { opens = true; break; }
    }
    if (!opens) continue;
    out.set(cell, { x0: seed.x0, y0: seed.y0, x1: seed.x1, y1: seed.y1 });
    walkTodo.push(cell);
    seeded++;
  }
  // A gate whose door is closed (rule 1) keeps the cells that open onto the doorway (the doorway's own reveal, jambs and the cell's far side seen past the leaf's edge stay as they are
  // with the door open) and reaches no room beyond them.
  if (entryOnly) { walkTodo.length = 0; return seeded; }
  for (let guard = 0; walkTodo.length > 0 && guard < FLOOD_GUARD; guard++) {
    const cell = walkTodo.pop()!;
    const rect = out.get(cell)!;
    for (const p of graph.get(cell) ?? []) {
      if (p.other === 0xffff || !cells.has(p.other) || !graph.has(p.other)) continue;
      if (sideWalk && !portalOpenFrom(p, view.eye)) continue;
      const r = portalRect;
      if (p.verts.length >= 3 && polygonNdcRect(view.e, p.verts, r)) {
        if (clip) {
          // Inclusive intersection: a zero-area overlap stays (an edge-on portal).
          r.x0 = Math.max(r.x0, rect.x0); r.y0 = Math.max(r.y0, rect.y0);
          r.x1 = Math.min(r.x1, rect.x1); r.y1 = Math.min(r.y1, rect.y1);
          if (r.x0 > r.x1 || r.y0 > r.y1) continue;
        }
      } else if (p.verts.length >= 3) {
        continue; // the whole polygon is at or behind the eye
      } else {
        r.x0 = rect.x0; r.y0 = rect.y0; r.x1 = rect.x1; r.y1 = rect.y1; // no resolved polygon: open with the whole rectangle of its cell
      }
      const had = out.get(p.other);
      if (!had) {
        out.set(p.other, { x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y1 });
        walkTodo.push(p.other);
      } else if (grow(had, r)) {
        walkTodo.push(p.other);
      }
    }
  }
  return seeded;
}

/** A gate as the flood reads it. */
export interface FloodGateInput {
  /** The gate's stab list (interior cell indices). */
  cells: readonly number[];
  /** Its punch's on-screen bounding rectangle (null: no part of the punch is in front of the eye). */
  seed: FloodRect | null;
  /** Seed the cells that open onto the doorway but walk no portal beyond them (a closed door). */
  entryOnly?: boolean;
}

/** One landblock's cached graph and the cell adjacency the furniture test reads. */
export interface BlockGraph {
  graph: PortalGraph;
  /** Every cell of every gate of the block (the cells the graph covers). */
  known: ReadonlySet<number>;
  /** The cells sharing a cell portal with each cell, in either direction (an object can straddle two rooms). */
  adjacent: ReadonlyMap<number, readonly number[]>;
  /** The inputs it was built from. */
  generation: number;
  gatesRef: unknown;
}

/** What the flood answers for one landblock after `run`. */
export interface BlockFlood {
  /** Rectangles per room (one per gate walk that reached it). */
  rooms: Map<number, FloodRect[]>;
  /** Cells whose gate had no graph data or no seed: tested against the union of every punch, as before. */
  fallback: Set<number>;
  /** The cached graph, or null while a cell's data is not loaded (every cell then falls back). */
  block: BlockGraph | null;
  /** Gates walked, and gates that fell back. */
  gates: number;
  fallbackGates: number;
  /** Cells the walks reached (the union over the block's gates). */
  reached: number;
}

/** Frames between attempts to build a graph whose cell data was not loaded (as main.ts's indoor graph, 30). */
const GRAPH_RETRY_FRAMES = 30;

const EMPTY_RECTS: readonly FloodRect[] = [];

/**
 * The flood's per-landblock state: the cached portal graphs (rebuilt when the surface-cell generation or the block's
 * gate list changes) and the rooms' rectangles of the latest `run`.
 */
export class DoorwayFlood {
  rules: FloodRules = {};
  private readonly graphs = new Map<number, BlockGraph>();
  private readonly retryAt = new Map<number, number>();
  /** The results of this frame's `run`s (cleared by beginFrame); the objects are pooled across frames. */
  private readonly results = new Map<number, BlockFlood>();
  private readonly pool = new Map<number, BlockFlood>();
  private frame = 0;
  private readonly walk = new Map<number, FloodRect>();
  /** A gate's cell list as a set (the list is stable for the gate's life). */
  private readonly cellSets = new WeakMap<readonly number[], Set<number>>();
  /** Graph builds so far (a test reads it to see the cache hold). */
  builds = 0;

  /** The latest result for a landblock (undefined when it had no open gate with a seed this frame). */
  result(blockKey: number): BlockFlood | undefined { return this.results.get(blockKey); }

  /** Drop every cached graph and result. */
  clear(): void { this.graphs.clear(); this.retryAt.clear(); this.results.clear(); this.pool.clear(); }

  /** Start a frame: no block has a result until its `run`. */
  beginFrame(): void { this.results.clear(); }

  /**
   * The block's portal graph over its gate cells, cached. Null while a cell's data is not loaded (retried every
   * GRAPH_RETRY_FRAMES frames), so the caller falls back to the union.
   */
  graphFor(blockKey: number, gates: readonly { cells?: readonly number[] }[], generation: number, data: (cellId: number) => CellPortalData | null): BlockGraph | null {
    const have = this.graphs.get(blockKey);
    if (have && have.generation === generation && have.gatesRef === gates) return have;
    const due = this.retryAt.get(blockKey);
    if (due !== undefined && this.frame < due) return null;
    const known = new Set<number>();
    for (const g of gates) for (const c of g.cells ?? []) known.add(c);
    const ids: number[] = [];
    for (const c of known) ids.push(((blockKey << 16) | c) >>> 0);
    const graph = cellPortalGraph(ids, data);
    this.builds++;
    if (!graph) {
      this.graphs.delete(blockKey);
      this.retryAt.set(blockKey, this.frame + GRAPH_RETRY_FRAMES);
      return null;
    }
    this.retryAt.delete(blockKey);
    const adj = new Map<number, number[]>();
    const add = (a: number, b: number): void => {
      let l = adj.get(a);
      if (!l) { l = []; adj.set(a, l); }
      if (!l.includes(b)) l.push(b);
    };
    for (const [cell, portals] of graph) {
      for (const p of portals) {
        if (p.other === 0xffff || !known.has(p.other)) continue;
        add(cell, p.other); add(p.other, cell);
      }
    }
    const built: BlockGraph = { graph, known, adjacent: adj, generation, gatesRef: gates };
    this.graphs.set(blockKey, built);
    return built;
  }

  /**
   * One frame, one landblock: walk every gate that has a seed and collect the rooms' rectangles. `gates` are the
   * block's OPEN gates with a complete punch (the caller filters), each with its seed. A gate with no seed rectangle
   * contributes no rooms (its punch is wholly behind the eye); one whose walk seeds nothing falls back.
   */
  run(blockKey: number, gates: readonly FloodGateInput[], block: BlockGraph | null, view: FloodView): BlockFlood {
    let res = this.pool.get(blockKey);
    if (!res) { res = { rooms: new Map(), fallback: new Set(), block: null, gates: 0, fallbackGates: 0, reached: 0 }; this.pool.set(blockKey, res); }
    this.results.set(blockKey, res);
    res.rooms.clear(); res.fallback.clear(); res.block = block; res.gates = 0; res.fallbackGates = 0; res.reached = 0;
    for (const g of gates) {
      res.gates++;
      if (!block) { res.fallbackGates++; for (const c of g.cells) res.fallback.add(c); continue; }
      if (!g.seed) continue;
      let cellSet = this.cellSets.get(g.cells);
      if (!cellSet) { cellSet = new Set(g.cells); this.cellSets.set(g.cells, cellSet); }
      const seeded = floodGateCells(block.graph, cellSet, g.seed, view, this.walk, this.rules, g.entryOnly === true);
      if (seeded === 0) { res.fallbackGates++; for (const c of g.cells) res.fallback.add(c); continue; }
      for (const [cell, r] of this.walk) {
        let list = res.rooms.get(cell);
        if (!list) { list = []; res.rooms.set(cell, list); }
        list.push({ x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y1 });
      }
    }
    res.reached = res.rooms.size;
    return res;
  }

  /** Called once per frame by the cull, after the blocks are done: forgets blocks that left the registry. */
  endFrame(live: ReadonlyMap<number, unknown>): void {
    this.frame++;
    if (this.graphs.size > live.size || this.pool.size > live.size) {
      for (const k of [...this.graphs.keys()]) if (!live.has(k)) { this.graphs.delete(k); this.retryAt.delete(k); }
      for (const k of [...this.pool.keys()]) if (!live.has(k)) this.pool.delete(k);
    }
  }
}

/**
 * The rectangles a mesh in room `cell` is tested against: the room's own, plus (`withNeighbours`, for furniture and
 * object parts, which can straddle two rooms) those of the rooms sharing a cell portal with it. null = the flood has
 * no answer for the cell (fall back to the union of every punch); an empty list = the flood reaches no such room, so
 * the mesh is unseen. Writes into `into` and answers it, so a caller can reuse one array per frame.
 */
export function roomRectsFor(res: BlockFlood | undefined, cell: number, withNeighbours: boolean, into: FloodRect[]): readonly FloodRect[] | null {
  if (!res || !res.block) return null;
  const known = res.block.known;
  if (!known.has(cell) || res.fallback.has(cell)) return null;
  into.length = 0;
  for (const r of res.rooms.get(cell) ?? EMPTY_RECTS) into.push(r);
  if (withNeighbours) {
    for (const n of res.block.adjacent.get(cell) ?? []) {
      // A neighbour with no flood answer of its own (fallback) cannot be bounded: keep the mesh.
      if (res.fallback.has(n)) return null;
      for (const r of res.rooms.get(n) ?? EMPTY_RECTS) into.push(r);
    }
  }
  return into;
}

/** Whether `r` meets any rectangle of the list widened by `margin` on every side. */
export function rectMeetsAny(r: FloodRect, list: readonly FloodRect[], margin: number): boolean {
  for (let i = 0; i < list.length; i++) {
    const u = list[i];
    if (r.x1 >= u.x0 - margin && r.x0 <= u.x1 + margin && r.y1 >= u.y0 - margin && r.y0 <= u.y1 + margin) return true;
  }
  return false;
}

/** The camera's view for a flood: three's view-projection elements and its position in AC coordinates. */
export function floodViewOf(camera: THREE.Camera, viewProj: THREE.Matrix4, eyeOut: FloodEye): FloodView {
  const p = camera.matrixWorld.elements;
  eyeOut.x = p[12]; eyeOut.y = p[14]; eyeOut.z = p[13]; // three world (X, Y, Z) = AC (x, z, y)
  return { e: viewProj.elements, eye: eyeOut };
}
