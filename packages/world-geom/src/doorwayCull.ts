/**
 * The outdoor doorway cull, three-free: which parts of a building's cells an OUTDOOR viewer's doorways cannot show, so acgl2 skips their draw.
 *
 * A port of the rectangle and planes stages of the pre-acgl2 client's doorway cull (fdf0e334 dreamweave/world/doorwayRectCull.ts, its #278 flood and #312 planes
 * stage). The idea is retail's: an outdoor viewer sees a building's cells only through the doorway polygons (PView::DrawPortal @ 005a5ab0 -> ConstructView
 * @ 005a59a0 -> DrawCells @ 005a4840), where the portal pass has erased the landscape's depth. A cell part outside every doorway's screen region is therefore
 * not drawn. At fdf0e334 that cut was a pure saving, because a stencil test on the punch bit clipped those parts anyway; acgl2 has no such stencil on cells, so here the
 * cull IS the clip (retail's DrawPortal parity): a part it skips would otherwise have drawn wherever the exterior shell does not occlude it (an open-sided structure, a cell
 * floor poking through terrain), and the pixel proof is the same-frame A/B (tools/acgl2-doorway-twin.ts), not an argument. This file holds the pure decision; acgl2's `World.cullCells` asks it per part, the host's cell feed builds it
 * once per frame from the gate records (records/cellVisibility.ts, buildingGates.ts).
 *
 * Per frame (`update`), from the gates whose punch is shown (`punch.visible`, written by applySurfaceCellVisibility):
 *   - the UNION of every shown punch's triangle rectangles (the punch's stencil bit is shared by every punch, so a part is tested against all of them, complete
 *     punches or not);
 *   - each shown gate with a COMPLETE punch is walked from its doorway through its own cells (doorwayFlood.ts), giving the rectangle each room is seen in;
 *   - the planes stage's openings (portalViews.ts): one per punch triangle, one per room rectangle asked for.
 * A cell is CLIPPED when a shown gate with a complete punch reaches it and no shown gate with an incomplete one does (the rule the old buildingCells clip used);
 * only a clipped cell's parts are judged, an unclipped cell draws as before.
 *
 * Per part (`cullSphere` / `cullBox`), true = the part cannot reach a pixel:
 *   stage 1  its NDC rectangle (its bound's 8 corners; none at or behind the eye) misses the union widened by `margin`, or, when the flood has an answer for its
 *            cell, misses every rectangle of its room(s). Scope false: the cell's own room (a wall); true: plus the rooms sharing a cell portal (furniture can
 *            straddle two); 'gate': every room of every gate whose stab list holds the cell (a server object's recorded cell can lag the mesh).
 *   stage 2  (`planes`) only on what stage 1 kept: its true bound against each opening as world half-spaces, padded by `margin`; it resolves a bound at or behind
 *            the eye, which stage 1 keeps.
 * A cell the flood has no answer for (the block's cell data is not loaded, no outside opening faces the camera, the camera hugs the facade) is tested against the
 * union. Every flood rectangle is inside its gate's punch rectangle, so the flood only culls more than the union does. When unsure the answer is keep.
 *
 * Coordinates: the world is the renderers' Y-up space (three (X, Y, Z) = AC (x, z, y)); `view.e` is `proj * view` column-major and `view.eye` the camera in AC
 * coordinates, as portalFlood.ts reads them.
 */
import { DoorwayFlood, rectMeetsAny, roomRectsFor, type FloodGateInput, type FloodRect } from './doorwayFlood.js';
import type { CellPortalData, FloodView } from './portalFlood.js';
import { PortalViews } from './portalViews.js';
import type { Vec3Like } from './gatePortalPoly.js';

/** Widening of each opening, NDC units (0.02 = 1% of the half-width: about 16 px at 1568 wide): raster snapping, float32 against float64, MSAA sample positions. */
export const DOORWAY_CULL_MARGIN_NDC = 0.02;
/** Clip w a punch polygon is cut at (the GPU cuts at the near plane, farther out: this only grows the rectangle). */
const PUNCH_MIN_W = 1e-5;
/** A bound corner at or under this clip w is at or behind the eye: stage 1 keeps the part. */
const BOX_MIN_W = 1e-4;

/** Which rooms a part is tested against (see the header). */
export type DoorwayScope = boolean | 'gate';

/** A gate's doorway punch as the cull reads it: shown while the gate is open, and the punch's triangles in world space (9 numbers each). */
export interface DoorwayPunch {
  visible: boolean;
  /** World triangles (x, y, z per vertex) of the punch polygons, three coordinates, f32-rounded as the punch mesh holds them. Absent: the punch cannot be read and the cull stands down. */
  tris?: Float64Array | null;
}

/** One doorway gate (buildingGates.ts BuildingGate). */
export interface DoorwayGate {
  /** The gate's stab cells (interior cell indices): what the flood walks. */
  cells?: readonly number[];
  punch?: DoorwayPunch | null;
  /** The punch covers every doorway polygon of the gate: only such a gate seeds a flood and clips its cells. */
  punchComplete?: boolean;
}

/** One landblock as the cull reads it (SurfaceCellBlock). */
export interface DoorwayBlock { gates?: readonly DoorwayGate[] }

/**
 * A gate's punch from its doorway polygons (AC world coordinates, Z up): each polygon as a triangle fan from its first vertex, the vertices in three coordinates
 * (AC (x, y, z) -> (x, z, y)) rounded to f32 as the punch mesh stores them. Null when no polygon has 3 vertices (the old createPortalPunch's answer).
 */
export function makeGatePunch(polys: readonly (readonly Vec3Like[])[] | undefined): DoorwayPunch | null {
  if (!polys) return null;
  let n = 0;
  for (const poly of polys) if (poly.length >= 3) n += poly.length - 2;
  if (n === 0) return null;
  const tris = new Float64Array(n * 9);
  let o = 0;
  for (const poly of polys) {
    if (poly.length < 3) continue;
    const a = poly[0];
    for (let i = 1; i + 1 < poly.length; i++) {
      const b = poly[i], c = poly[i + 1];
      tris[o++] = Math.fround(a.x); tris[o++] = Math.fround(a.z); tris[o++] = Math.fround(a.y);
      tris[o++] = Math.fround(b.x); tris[o++] = Math.fround(b.z); tris[o++] = Math.fround(b.y);
      tris[o++] = Math.fround(c.x); tris[o++] = Math.fround(c.z); tris[o++] = Math.fround(c.y);
    }
  }
  return { visible: false, tris };
}

/** What acgl2 asks of a frame's cull: the structural restatement of `DoorwayCull` (acgl2 never imports a class of the host's). */
export interface DoorwayJudge {
  /** Whether the cell (block key, cell index) is held to the shown doorways this frame: only its parts are judged. */
  cellClipped(blockKey: number, cell: number): boolean;
  /** `b` = x, y, z, radius of the part's world bounding sphere. True: it cannot reach a pixel. */
  cullSphere(blockKey: number, cell: number, scope: DoorwayScope, b: ArrayLike<number>): boolean;
  /** `corners` = the 8 world corners of the part's bounding box (x, y, z each), scope false. True: it cannot reach a pixel. */
  cullBox(blockKey: number, cell: number, corners: ArrayLike<number>): boolean;
}

/** A screen rectangle in NDC. */
export interface NdcRect { x0: number; y0: number; x1: number; y1: number }

/** The counters of the latest `update` (reset each frame). */
export interface DoorwayCullStats {
  /** Shown punches read, the triangle rectangles in the union, and the cells held to the doorways. */
  punches: number;
  rects: number;
  clippedCells: number;
  /** The flood's gates walked, those that fell back to the union, and the rooms it reached. */
  floodGates: number;
  floodFallbackGates: number;
  floodRooms: number;
  /** Planes stage openings held (one per punch triangle). */
  planesOpenings: number;
}

const tmpCorners = new Float64Array(24);

/** The NDC rectangle of 8 world corners into `out`; false when any corner is at or behind the eye (the box's projection is then not bounded by the corners'). */
export function doorwayBoxNdcRect(e: ArrayLike<number>, corners: ArrayLike<number>, out: NdcRect): boolean {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < 8; i++) {
    const x = corners[i * 3], y = corners[i * 3 + 1], z = corners[i * 3 + 2];
    const w = e[3] * x + e[7] * y + e[11] * z + e[15];
    if (!(w > BOX_MIN_W)) return false;
    const nx = (e[0] * x + e[4] * y + e[8] * z + e[12]) / w;
    const ny = (e[1] * x + e[5] * y + e[9] * z + e[13]) / w;
    if (nx < x0) x0 = nx;
    if (nx > x1) x1 = nx;
    if (ny < y0) y0 = ny;
    if (ny > y1) y1 = ny;
  }
  out.x0 = x0; out.y0 = y0; out.x1 = x1; out.y1 = y1;
  return true;
}

/** The NDC rectangle of a world sphere's axis box (its 8 corners) into `out`; false when a corner is at or behind the eye. */
export function sphereNdcRect(e: ArrayLike<number>, x: number, y: number, z: number, r: number, out: NdcRect): boolean {
  const c = tmpCorners;
  for (let i = 0; i < 8; i++) {
    c[i * 3] = i & 1 ? x + r : x - r;
    c[i * 3 + 1] = i & 2 ? y + r : y - r;
    c[i * 3 + 2] = i & 4 ? z + r : z - r;
  }
  return doorwayBoxNdcRect(e, c, out);
}

// Sutherland-Hodgman scratch for one triangle cut at w >= PUNCH_MIN_W (at most 4 vertices out).
const triIn = new Float64Array(12);
const triOut = new Float64Array(12);

/** The NDC bounding rectangle of a world triangle's part in front of the eye (w >= PUNCH_MIN_W), into `out`. False only when no part is in front. Zero area is kept (a doorway seen edge-on). */
export function triangleNdcRect(e: ArrayLike<number>, tris: ArrayLike<number>, t: number, out: NdcRect): boolean {
  for (let k = 0; k < 3; k++) {
    const x = tris[t + k * 3], y = tris[t + k * 3 + 1], z = tris[t + k * 3 + 2];
    triIn[k * 4] = e[0] * x + e[4] * y + e[8] * z + e[12];
    triIn[k * 4 + 1] = e[1] * x + e[5] * y + e[9] * z + e[13];
    triIn[k * 4 + 3] = e[3] * x + e[7] * y + e[11] * z + e[15];
  }
  let n = 0;
  for (let i = 0; i < 3; i++) {
    const j = (i + 1) % 3;
    const ax = triIn[i * 4], ay = triIn[i * 4 + 1], aw = triIn[i * 4 + 3];
    const bx = triIn[j * 4], by = triIn[j * 4 + 1], bw = triIn[j * 4 + 3];
    const da = aw - PUNCH_MIN_W, db = bw - PUNCH_MIN_W;
    if (da >= 0) { triOut[n * 4] = ax; triOut[n * 4 + 1] = ay; triOut[n * 4 + 3] = aw; n++; }
    if ((da >= 0) !== (db >= 0)) {
      const s = da / (da - db);
      triOut[n * 4] = ax + (bx - ax) * s; triOut[n * 4 + 1] = ay + (by - ay) * s; triOut[n * 4 + 3] = aw + (bw - aw) * s; n++;
    }
  }
  if (n === 0) return false;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < n; i++) {
    const w = triOut[i * 4 + 3];
    const x = triOut[i * 4] / w, y = triOut[i * 4 + 1] / w;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  out.x0 = x0; out.y0 = y0; out.x1 = x1; out.y1 = y1;
  return true;
}

/** Whether `r` meets any of the first `count` rectangles of the union widened by `margin` on every side. */
export function rectMeetsUnion(r: NdcRect, union: readonly NdcRect[], count: number, margin: number): boolean {
  for (let i = 0; i < count; i++) {
    const u = union[i];
    if (r.x1 >= u.x0 - margin && r.x0 <= u.x1 + margin && r.y1 >= u.y0 - margin && r.y0 <= u.y1 + margin) return true;
  }
  return false;
}

const NO_E: ArrayLike<number> = new Float64Array(16);

/** The per-frame cull. One per world: it owns the flood's cached portal graphs. */
export class DoorwayCull implements DoorwayJudge {
  /** Widening of each opening (NDC); a test may set it to probe the margin. */
  margin = DOORWAY_CULL_MARGIN_NDC;
  /** The planes stage (stage 2). Off: stage 1 only. */
  planes = true;
  /** The outdoor flood (each doorway walked through its own rooms). Off: every part is tested against the union of the shown punches alone. */
  floodOn = true;
  /** The outdoor flood's state (cached portal graphs and the latest rooms). */
  readonly flood = new DoorwayFlood();
  readonly stats: DoorwayCullStats = { punches: 0, rects: 0, clippedCells: 0, floodGates: 0, floodFallbackGates: 0, floodRooms: 0, planesOpenings: 0 };

  private e: ArrayLike<number> = NO_E;
  private readonly union: NdcRect[] = [];
  private unionN = 0;
  private readonly views = new PortalViews();
  private readonly triIds: number[] = [];
  private readonly roomIds = new Map<FloodRect, number>();
  private readonly idScratch: number[] = [];
  private readonly roomScratch: FloodRect[] = [];
  private readonly inputs: FloodGateInput[] = [];
  private readonly inputPool: FloodGateInput[] = [];
  private readonly rect: NdcRect = { x0: 0, y0: 0, x1: 0, y1: 0 };
  private readonly triRect: NdcRect = { x0: 0, y0: 0, x1: 0, y1: 0 };
  /** blockKey -> the cells held to the doorways this frame (pooled sets, cleared per update). */
  private readonly clipped = new Map<number, Set<number>>();
  private readonly clippable = new Set<number>();
  private readonly unclippable = new Set<number>();
  private ran = false;

  /** Whether the latest `update` ran to the end: false while the cull stands down (an unreadable punch), so every question answers keep. */
  get active(): boolean { return this.ran; }

  /**
   * One frame. `blocks` are the shown landblocks' gate records; `view` the camera (`e` is read in place and must stay valid until the frame's questions are asked);
   * `cellData` the cells' portal data (null while a cell is loading: its block's cells fall back to the union); `generation` the surface-cell generation (recorded by the flood's graph cache).
   * False when the cull stood down: a shown punch without readable triangles.
   */
  update(blocks: ReadonlyMap<number, DoorwayBlock>, view: FloodView, cellData: (cellId: number) => CellPortalData | null, generation: number): boolean {
    this.ran = false;
    this.e = view.e;
    const e = view.e;
    const st = this.stats;
    st.punches = 0; st.rects = 0; st.clippedCells = 0; st.floodGates = 0; st.floodFallbackGates = 0; st.floodRooms = 0; st.planesOpenings = 0;
    this.unionN = 0;
    this.views.clear(); this.triIds.length = 0; this.roomIds.clear();
    this.flood.beginFrame();
    for (const set of this.clipped.values()) set.clear();
    const eye = view.eye;
    const floodView: FloodView = { e, eye };
    const tr = this.triRect;
    for (const [blockKey, block] of blocks) {
      const gates = block.gates;
      if (!gates) continue;
      const inputs = this.inputs;
      inputs.length = 0;
      let inputCount = 0;
      const clippable = this.clippable, unclippable = this.unclippable;
      clippable.clear(); unclippable.clear();
      for (const gate of gates) {
        const punch = gate.punch;
        // A gate with no punch (no resolved doorway polygon: it is always open, and nothing shows whether it is) may show its cells whole, so they are never held to the doorways.
        if (!punch) { if (gate.cells) for (const c of gate.cells) unclippable.add(c); continue; }
        if (!punch.visible) continue;
        st.punches++;
        const tris = punch.tris;
        if (!tris) return false; // a shown punch whose geometry cannot be read: nothing is culled this frame
        const eligible = gate.punchComplete === true && gate.cells !== undefined;
        if (gate.cells) for (const c of gate.cells) (eligible ? clippable : unclippable).add(c);
        let seed: FloodRect | null = null;
        for (let t = 0; t < tris.length; t += 9) {
          if (!triangleNdcRect(e, tris, t, tr)) continue;
          const u = this.union[this.unionN++] ??= { x0: 0, y0: 0, x1: 0, y1: 0 };
          u.x0 = tr.x0; u.y0 = tr.y0; u.x1 = tr.x1; u.y1 = tr.y1;
          if (this.planes) { const id = this.views.addTriangle(e, tris, t, this.margin); if (id >= 0) this.triIds.push(id); }
          if (eligible) {
            if (!seed) seed = { x0: tr.x0, y0: tr.y0, x1: tr.x1, y1: tr.y1 };
            else {
              if (tr.x0 < seed.x0) seed.x0 = tr.x0;
              if (tr.y0 < seed.y0) seed.y0 = tr.y0;
              if (tr.x1 > seed.x1) seed.x1 = tr.x1;
              if (tr.y1 > seed.y1) seed.y1 = tr.y1;
            }
          }
        }
        if (eligible) { const input = this.inputPool[inputCount++] ??= { cells: gate.cells!, seed: null }; input.cells = gate.cells!; input.seed = seed; input.entryOnly = false; inputs.push(input); }
      }
      if (clippable.size > 0) {
        let set = this.clipped.get(blockKey);
        if (!set) { set = new Set(); this.clipped.set(blockKey, set); }
        for (const c of clippable) if (!unclippable.has(c)) { set.add(c); st.clippedCells++; }
      }
      if (this.floodOn && inputs.length > 0) {
        const graph = this.flood.graphFor(blockKey, gates, generation, cellData);
        const res = this.flood.run(blockKey, inputs, graph, floodView);
        st.floodGates += res.gates; st.floodFallbackGates += res.fallbackGates; st.floodRooms += res.reached;
      }
    }
    this.flood.endFrame(blocks);
    st.rects = this.unionN;
    st.planesOpenings = this.triIds.length;
    this.ran = true;
    return true;
  }

  cellClipped(blockKey: number, cell: number): boolean {
    if (!this.ran) return false;
    const set = this.clipped.get(blockKey);
    return set !== undefined && set.has(cell);
  }

  /** The bounding rectangle of the rooms the flood reached for this cell (its own room, every gate's walk), into `out`; false when the flood has no room for it. */
  roomBounds(blockKey: number, cell: number, out: FloodRect): boolean {
    if (!this.ran) return false;
    const list = this.flood.result(blockKey)?.rooms.get(cell);
    if (!list || list.length === 0) return false;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < list.length; i++) {
      const r = list[i];
      if (r.x0 < x0) x0 = r.x0;
      if (r.y0 < y0) y0 = r.y0;
      if (r.x1 > x1) x1 = r.x1;
      if (r.y1 > y1) y1 = r.y1;
    }
    out.x0 = x0; out.y0 = y0; out.x1 = x1; out.y1 = y1;
    return true;
  }

  cullSphere(blockKey: number, cell: number, scope: DoorwayScope, b: ArrayLike<number>): boolean {
    if (!this.ran) return false;
    const rect = this.rect;
    const bounded = sphereNdcRect(this.e, b[0], b[1], b[2], b[3], rect);
    return this.judge(blockKey, cell, scope, bounded, rect, b, null);
  }

  cullBox(blockKey: number, cell: number, corners: ArrayLike<number>): boolean {
    if (!this.ran) return false;
    const rect = this.rect;
    const bounded = doorwayBoxNdcRect(this.e, corners, rect);
    return this.judge(blockKey, cell, false, bounded, rect, null, corners);
  }

  /** Stage 1 (the union, then the room rectangles) when the bound has a rectangle, then stage 2 (the planes) on what it kept. True: hide. */
  private judge(blockKey: number, cell: number, scope: DoorwayScope, bounded: boolean, rect: NdcRect, sphere: ArrayLike<number> | null, corners: ArrayLike<number> | null): boolean {
    if (bounded) {
      if (!rectMeetsUnion(rect, this.union, this.unionN, this.margin)) return true;
      if (cell >= 0) {
        const rects = roomRectsFor(this.flood.result(blockKey), cell, scope, this.roomScratch);
        if (rects !== null && !rectMeetsAny(rect, rects, this.margin)) return true;
      }
    }
    return this.planes && this.planesCull(blockKey, cell, scope, sphere, corners);
  }

  /**
   * The planes stage's verdict: true when the bound (a world sphere, else the 8 world corners) lies fully outside every opening of the part's room rectangles (when the
   * flood has an answer for its cell) or fully outside every punch triangle of the union. Either proves no pixel of it can be written.
   */
  private planesCull(blockKey: number, cell: number, scope: DoorwayScope, sphere: ArrayLike<number> | null, corners: ArrayLike<number> | null): boolean {
    const views = this.views;
    const e = this.e;
    if (cell >= 0) {
      const rects = roomRectsFor(this.flood.result(blockKey), cell, scope, this.roomScratch);
      if (rects !== null) {
        const ids = this.idScratch;
        ids.length = 0;
        for (let i = 0; i < rects.length; i++) {
          const r = rects[i];
          let id = this.roomIds.get(r);
          if (id === undefined) { id = views.addRect(e, r, this.margin); this.roomIds.set(r, id); }
          ids.push(id);
        }
        if (sphere ? views.sphereOutsideAll(ids, ids.length, sphere[0], sphere[1], sphere[2], sphere[3]) : views.cornersOutsideAll(ids, ids.length, corners!, 8)) return true;
      }
    }
    const tri = this.triIds;
    return sphere ? views.sphereOutsideAll(tri, tri.length, sphere[0], sphere[1], sphere[2], sphere[3]) : views.cornersOutsideAll(tri, tri.length, corners!, 8);
  }
}
