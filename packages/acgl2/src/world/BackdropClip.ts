/**
 * The indoor view's landscape backdrop clip (parity with pre-acgl2 build fdf0e334: backdropClip.ts, #343 / #345, and #386's skip-empty and back portals).
 *
 * An indoor frame (cell mode 1) draws the landscape, clears depth, then draws the cells over it, so a landscape pixel survives only inside the frame's OPENINGS
 * (world-geom `openingsFor`: the portals that lead outside the flood, the hole polygons and see-through surfaces of the drawn cells). Before the landscape walk lists
 * a terrain block or a part, this class tests its bound against the openings as world half-spaces (`PortalViews`, each opening padded by BACKDROP_CLIP_PAD): a bound
 * wholly outside at least one half-space of EVERY opening cannot reach a visible pixel and is not listed. Bounds that cannot be tested are listed (nothing is guessed).
 *
 * The rule, as fdf0e334 has it:
 *  - an opening-free frame is KNOWN to show no landscape when the openings were bounded (skip-empty, #386): every landscape bound is outside;
 *  - a frame whose openings cannot be bounded draws the landscape whole: the viewer's cell has no drawn mesh, no portal data (`outsidePortals` / the graph is null), or the
 *    NEAR PLANE leaves the eye's cell (a camera standing in a doorway, or within ~0.25 m of a wall, cuts it and sees the landscape where no opening is);
 *  - back portals (#386): a portal seen from its closed side whose twin the flood looked through is not an opening.
 * A terrain block is tested by sphere then by its box; a part by its sphere (a part has no box here: sphere only keeps more, never less).
 *
 * Two things past fdf0e334's rule, both set by the host on its indoor record:
 *  - `clipOtherCells` (`?indoorclipcells=`, a check fdf0e334 had and the port lost): the parts of OTHER buildings' cells, which draw with the landscape, are tested like any
 *    other landscape part (`otherCells`, `World.cullCells`);
 *  - `doorLeaves` (`?indoorclipdoors=`): an outside portal in a shut, opaque door's doorway opens only what the leaf does not cover, for a bound wholly beyond the door
 *    (world-geom backdropDoors.ts).
 *
 * Shadows are not read from the lists this clip trims (`ShadowPass.build` walks the world's casters itself), so a hidden caster still shadows the cells.
 *
 * Pure of GL and of three. The per-frame path allocates nothing once the scratch has grown (the doubles go through typed arrays, as `World.cull` does).
 */
import { BACKDROP_CLIP_PAD, DoorLeafList, MAX_DOOR_OPENINGS, OpeningList, PortalViews, openingsFor, writeFrameViewProj, type CellOpeningBoxes, type OpeningInput, type PortalGraph } from '@ac/world-geom';
import { nearPlaneInsideCell, type CellCamera } from '@ac/world-geom/records/cellVisibility.js';
import { CellIdLookup } from './ObjectLights.js';

/** What the host's indoor-view record hands over (structural: the host's `CellFrame.indoor`). */
export interface BackdropIndoorInput {
  /** The viewer's landblock key (`(bx << 8) | by`), the high 16 bits of a cell id are `blockKey`. */
  readonly blockKey: number;
  readonly viewerCell?: number;
  /** The player's own cell (full id, 0 none). `cells` is the CAMERA cell's PVS, which need not hold it (a boom in another room); the player's cell counts as a viewer cell too. */
  readonly playerCell?: number;
  readonly portalGraph?: PortalGraph | null;
  /** The outside portals of the viewer's cells; null while a cell's data is loading (the landscape then always draws). */
  readonly outsidePortals?: readonly (readonly { x: number; y: number; z: number }[])[] | null;
  /** The interior cell (full id) holding an AC world point (x, y, z), 0 for none. */
  readonly cellAt?: (acX: number, acY: number, acZ: number) => number;
  /**
   * The viewer's cell and its PVS (cell indices, low 16 bits) in the block `blockKey`: the cells of the viewer's own building, which draw after the depth clear. Any other drawn cell
   * is another building's and draws with the landscape (`isViewerCell`). Absent: every drawn cell is taken for the viewer's (a hand-built input).
   */
  readonly cells?: { has(index: number): boolean };
  /** Also test the parts of other buildings' cells (absent: yes). */
  readonly clipOtherCells?: boolean;
  /** The shut doors' leaves this frame; null or absent: every doorway is a whole opening. */
  readonly doorLeaves?: DoorLeafList | null;
}

/** The slice of a cell frame this class reads (`CellFrameInput`). */
export interface BackdropFrameInput {
  readonly mode: number;
  readonly drawn: { readonly ids: Uint32Array; readonly count: number };
  readonly rects: { readonly ids: Uint32Array; readonly vals: Float64Array; readonly count: number };
  readonly indoor?: BackdropIndoorInput | null;
}

export interface BackdropClipStats {
  /** Frames with an indoor view and the switch on: asked / openings bounded. */
  frames: number;
  framesBounded: number;
  /** Why the latest frame was not bounded ('' when it was). */
  unbounded: string;
  /** Openings of the latest bounded frame (merged), and before the merge. */
  openings: number;
  openingsRaw: number;
  /** Back portals skipped in the latest bounded frame. */
  backPortalsSkipped: number;
  /** Latest bounded frame: parts tested / hidden, terrain blocks tested / hidden. */
  partsTested: number;
  partsCulled: number;
  blocksTested: number;
  blocksCulled: number;
  /** Bounded frames with no opening at all (every landscape bound was outside). */
  framesEmpty: number;
  /** Latest bounded frame: the outside portals held by a shut door, and their uncovered strips. */
  doorOpenings: number;
  doorStrips: number;
}

export function zeroBackdropStats(): BackdropClipStats {
  return { frames: 0, framesBounded: 0, unbounded: '', openings: 0, openingsRaw: 0, backPortalsSkipped: 0, partsTested: 0, partsCulled: 0, blocksTested: 0, blocksCulled: 0, framesEmpty: 0, doorOpenings: 0, doorStrips: 0 };
}

interface CellBoxes extends CellOpeningBoxes { world: Float64Array }

export class BackdropClip {
  /** The debug switch (`Acgl2.setBackdropClip`): false draws the landscape whole, as before the port. On by default. */
  enabled = true;
  /** The `?backdropbackportals` refinement (default on). */
  backPortals = true;
  /** `?backdropskipempty` (default on): a bounded frame with no opening hides every landscape bound. Off: that frame draws the landscape whole. */
  skipEmpty = true;
  /** This frame's parts of other buildings' cells are tested too (`BackdropIndoorInput.clipOtherCells`). */
  otherCells = true;
  readonly stats: BackdropClipStats = zeroBackdropStats();

  // ---- the cells' boxes ----------------------------------------------------------------------------------------------------------------------------------
  private readonly cells = new Map<number, CellBoxes>();

  /** A cell opened: its world matrix (copied) and its cell-local hole and see-through boxes (kept, never modified). Replaces an earlier entry of the id. */
  setCell(cellId: number, world: ArrayLike<number>, holes: Float32Array | null, seeThrough: Float32Array | null): void {
    const id = cellId >>> 0;
    // A cell with no box is still HELD: the clip reasons about a cell only when acgl2 holds it (`isDrawn`), so a cell acgl2 refused or has not built is never skipped as "drawn there".
    let e = this.cells.get(id);
    if (!e) { e = { world: new Float64Array(16), holes: null, seeThrough: null }; this.cells.set(id, e); }
    for (let i = 0; i < 16; i++) e.world[i] = world[i];
    e.holes = holes; e.seeThrough = seeThrough;
  }
  dropCell(cellId: number): void { this.cells.delete(cellId >>> 0); }
  /** Cells held (loaded by acgl2), with or without boxes. */
  get cellCount(): number { return this.cells.size; }
  /** The boxes and world matrix registered for a FULL cell id, or null when acgl2 does not hold the cell (tests, diagnostics). */
  cellBoxes(cellId: number): CellOpeningBoxes | null { return this.cells.get(cellId >>> 0) ?? null; }

  // ---- the frame -----------------------------------------------------------------------------------------------------------------------------------------
  private input: BackdropIndoorInput | null = null;
  private prefix = 0;
  private floodCells = new Int32Array(32);
  private floodRects = new Float64Array(128);
  private floodN = 0;
  private readonly floodLookup = new CellIdLookup();
  private floodLow = new Int32Array(32);
  private readonly drawnLookup = new CellIdLookup();
  private drawnIds = new Int32Array(64);
  private drawnN = 0;
  /** The low 16 bits of the drawn ids of the viewer's block (the cells whose boxes open the landscape). */
  private drawnLow = new Int32Array(64);
  private drawnLowN = 0;
  private modeIndoor = false;
  // One frame's indoor data, taken with the flood and the drawn set in `setFrame`: the host mutates its record in place, and a frame whose build threw leaves the last good copies.
  private snapViewer = 0;
  private snapGraph: PortalGraph | null = null;
  private snapOutside: BackdropIndoorInput['outsidePortals'] = null;
  private snapCellAt: BackdropIndoorInput['cellAt'] = undefined;
  private readonly doorLeaves = new DoorLeafList();

  /** This frame's cell frame (called by `Acgl2.setCellFrame`, before `cull`): the flood's rectangles and drawn ids are COPIED, the host reuses its sets. */
  setFrame(frame: BackdropFrameInput): void {
    const iv = frame.indoor ?? null;
    this.modeIndoor = frame.mode === 1 && iv !== null;
    this.input = this.modeIndoor ? iv : null;
    if (!this.modeIndoor) return;
    this.otherCells = iv!.clipOtherCells !== false;
    const leaves = iv!.doorLeaves;
    if (leaves) this.doorLeaves.copyFrom(leaves); else this.doorLeaves.reset();
    this.prefix = ((iv!.blockKey & 0xffff) << 16) >>> 0;
    this.snapViewer = (iv!.viewerCell ?? 0) & 0xffff; this.snapGraph = iv!.portalGraph ?? null; this.snapOutside = iv!.outsidePortals ?? null; this.snapCellAt = iv!.cellAt;
    const nr = frame.rects.count;
    if (nr > this.floodCells.length) { let n = this.floodCells.length; while (n < nr) n *= 2; this.floodCells = new Int32Array(n); this.floodLow = new Int32Array(n); this.floodRects = new Float64Array(n * 4); }
    let k = 0;
    for (let i = 0; i < nr; i++) {
      const id = frame.rects.ids[i];
      if ((id & 0xffff0000) >>> 0 !== this.prefix) continue; // another block's cell
      this.floodCells[k] = id & 0xffff;
      this.floodLow[k] = id | 0;
      const o = i * 4, p = k * 4;
      this.floodRects[p] = frame.rects.vals[o]; this.floodRects[p + 1] = frame.rects.vals[o + 1]; this.floodRects[p + 2] = frame.rects.vals[o + 2]; this.floodRects[p + 3] = frame.rects.vals[o + 3];
      k++;
    }
    this.floodN = k;
    this.floodLookup.reset(this.floodLow, k);
    const nd = frame.drawn.count;
    if (nd > this.drawnIds.length) { let n = this.drawnIds.length; while (n < nd) n *= 2; this.drawnIds = new Int32Array(n); this.drawnLow = new Int32Array(n); }
    let dl = 0;
    for (let i = 0; i < nd; i++) { const id = frame.drawn.ids[i]; this.drawnIds[i] = id | 0; if (((id & 0xffff0000) >>> 0) === this.prefix) this.drawnLow[dl++] = id & 0xffff; }
    this.drawnLowN = dl;
    this.drawnN = nd;
    this.drawnLookup.reset(this.drawnIds, nd);
  }

  /** The host's feed went away. */
  clearFrame(): void { this.input = null; this.modeIndoor = false; this.floodN = 0; this.drawnN = 0; this.drawnLowN = 0; this.active = false; }

  // ---- per cull ------------------------------------------------------------------------------------------------------------------------------------------
  /** True while this cull's openings are bounded: `sphereOut` / `partOut` / `blockOut` then answer; false: they answer "keep". */
  active = false;
  private readonly views = new PortalViews();
  private readonly ids: number[] = [];
  private readonly viewProj = new Float64Array(16);
  private readonly eye = { x: 0, y: 0, z: 0 };
  private readonly list = new OpeningList();
  private readonly cam: { view: Float64Array; proj: Float32Array; cameraPos: Float64Array } = { view: new Float64Array(16), proj: new Float32Array(16), cameraPos: new Float64Array(3) };
  private readonly corners = new Float64Array(24);
  private readonly bound = new Float64Array(4);
  private cx: Float64Array = new Float64Array(0);
  private cy: Float64Array = new Float64Array(0);
  private cz: Float64Array = new Float64Array(0);
  private rad: Float32Array = new Float32Array(0);
  private nIds = 0;
  private empty = false;
  /** The shut-door openings of this frame (`OpeningList.doors`): the view id of the whole portal, then `doorStripN[k]` ids from `doorStripFrom[k]` for its strips. */
  private readonly doorWholeId = new Int32Array(MAX_DOOR_OPENINGS);
  private readonly doorStripFrom = new Int32Array(MAX_DOOR_OPENINGS);
  private readonly doorStripN = new Int32Array(MAX_DOOR_OPENINGS);
  private nDoors = 0;

  private readonly inputFor: { -readonly [K in keyof OpeningInput]: OpeningInput[K] };
  private readonly isFlooded = (cell: number): boolean => this.floodLookup.has((this.prefix | cell) | 0);
  private readonly isDrawn = (cell: number): boolean => this.drawnLookup.has((this.prefix | cell) | 0) && this.cells.has((this.prefix | cell) >>> 0);
  private readonly boxesOf = (cell: number): CellOpeningBoxes | null => this.cells.get((this.prefix | cell) >>> 0) ?? null;

  constructor() {
    this.inputFor = {
      graph: new Map(), viewerCell: 0, floodN: 0, floodCells: this.floodCells, floodRects: this.floodRects,
      drawnN: 0, drawnCells: this.drawnLow, flooded: this.isFlooded, drawn: this.isDrawn, boxes: this.boxesOf,
      viewProj: this.viewProj, eye: this.eye, backPortals: true, doors: this.doorLeaves,
    };
  }

  /**
   * Bound this frame's openings for `view` / `proj` / `cameraPos` (the frame input) and bind the part arrays the per-part test reads. Returns `active`. Called once per
   * `World.cull` with an indoor frame; any other frame leaves `active` false.
   */
  prepare(view: Float64Array, proj: Float32Array, cameraPos: Float64Array, cx: Float64Array, cy: Float64Array, cz: Float64Array, rad: Float32Array): boolean {
    this.active = false;
    const iv = this.input;
    if (!this.enabled || !this.modeIndoor || iv === null) return false;
    const st = this.stats;
    st.frames++;
    st.partsTested = 0; st.partsCulled = 0; st.blocksTested = 0; st.blocksCulled = 0;
    const graph = this.snapGraph, cellAt = this.snapCellAt;
    if (!graph || !this.snapOutside || !cellAt) { st.unbounded = 'no portal data'; return false; }
    // The frame's own arrays, read by reference (the check copies nothing).
    const cam: CellCamera = this.cam;
    this.cam.view = view; this.cam.proj = proj; this.cam.cameraPos = cameraPos;
    if (!nearPlaneInsideCell(cam, cellAt)) { st.unbounded = 'near plane leaves the eye cell'; return false; }
    if (this.floodN === 0) { st.unbounded = 'no flood'; return false; }
    writeFrameViewProj(view, proj, this.viewProj);
    // AC coordinates of the eye: three (X, Y, Z) = AC (x, z, y).
    this.eye.x = cameraPos[0]; this.eye.y = cameraPos[2]; this.eye.z = cameraPos[1];
    const inp = this.inputFor;
    inp.graph = graph; inp.viewerCell = this.snapViewer; inp.floodN = this.floodN; inp.floodCells = this.floodCells; inp.floodRects = this.floodRects; inp.backPortals = this.backPortals; inp.drawnN = this.drawnLowN; inp.drawnCells = this.drawnLow;
    if (!openingsFor(this.inputFor, this.list)) { st.unbounded = 'openings not bounded'; return false; }
    const n = this.list.count, door = this.list.doors, nd = door.count;
    if (n === 0 && nd === 0 && !this.skipEmpty) { st.unbounded = 'no openings (skip-empty off)'; return false; }
    st.unbounded = '';
    st.framesBounded++;
    st.openings = n; st.openingsRaw = this.list.raw; st.backPortalsSkipped = this.list.backPortalsSkipped;
    if (n === 0 && nd === 0) st.framesEmpty++;
    st.doorOpenings = nd; st.doorStrips = door.stripCount;
    const views = this.views, ids = this.ids;
    views.clear();
    ids.length = 0;
    for (let i = 0; i < n; i++) ids.push(views.addRect(this.viewProj, this.list.rects[i], BACKDROP_CLIP_PAD));
    this.nIds = n;
    this.nDoors = nd;
    for (let k = 0; k < nd; k++) {
      this.doorWholeId[k] = views.addRect(this.viewProj, door.whole[k], BACKDROP_CLIP_PAD);
      this.doorStripN[k] = door.n[k];
      for (let i = 0; i < door.n[k]; i++) { const id = views.addRect(this.viewProj, door.strips[door.from[k] + i], BACKDROP_CLIP_PAD); if (i === 0) this.doorStripFrom[k] = id; } // ids are consecutive
    }
    this.empty = n === 0 && nd === 0;
    this.cx = cx; this.cy = cy; this.cz = cz; this.rad = rad;
    this.active = true;
    return true;
  }

  /**
   * Whether this frame's eye (the frame's `cameraPos`, three axes) lies in NO interior cell: the camera is out on the street while the indoor view draws from a cell
   * (the viewer cell held by the doorway walk, BUG.outside-viewer-wall). False without an indoor frame or a cell lookup (nothing is then known about the eye).
   */
  eyeOutsideCells(cameraPos: Float64Array): boolean {
    const at = this.snapCellAt;
    return this.modeIndoor && at !== undefined && at(cameraPos[0], cameraPos[2], cameraPos[1]) === 0;
  }

  /**
   * Whether the FULL cell id `cellId` belongs to the viewer's own indoor view: in the viewer's block and in the record's `cells` (the viewer's cell and its PVS). True when the frame
   * is not an indoor view or the record carries no cell set (nothing is known, so every cell keeps drawing as the viewer's). Allocation free.
   */
  isViewerCell(cellId: number): boolean {
    const iv = this.input, cells = iv === null ? undefined : iv.cells;
    if (!this.modeIndoor || cells === undefined) return true;
    if (iv!.playerCell !== undefined && iv!.playerCell !== 0 && (iv!.playerCell | 0) === (cellId | 0)) return true;
    return ((cellId & 0xffff0000) >>> 0) === this.prefix && cells.has(cellId & 0xffff);
  }

  /** The index of the cell (a FULL id) among this frame's flooded cells, -1 when the flood did not reach it. `floodRect(k, out)` then gives its rectangle. */
  floodIndexOf(cellId: number): number {
    const id = cellId | 0;
    for (let k = 0; k < this.floodN; k++) if (this.floodLow[k] === id) return k;
    return -1;
  }

  /** The NDC rectangle (x0, y0, x1, y1) of flooded cell `k` written to `out[at .. at + 4)`. */
  floodRect(k: number, out: Float64Array, at: number): void {
    const o = k * 4, r = this.floodRects;
    out[at] = r[o]; out[at + 1] = r[o + 1]; out[at + 2] = r[o + 2]; out[at + 3] = r[o + 3];
  }

  /** The k-th merged opening of this frame (NDC; tests and diagnostics). */
  openingRect(k: number): { x0: number; y0: number; x1: number; y1: number } { return this.list.rects[k]; }

  /** Whether the part `i` (its world sphere in the arrays bound by `prepare`) lies wholly outside every opening: the landscape walk does not list it. */
  partOut(i: number): boolean {
    this.stats.partsTested++;
    const out = this.active && (this.empty || (this.views.sphereOutsideAll(this.ids, this.nIds, this.cx[i], this.cy[i], this.cz[i], this.rad[i])
      && (this.nDoors === 0 || this.doorsMissSphere(this.cx[i], this.cy[i], this.cz[i], this.rad[i]))));
    if (out) this.stats.partsCulled++;
    return out;
  }

  /** Whether the sphere shows through no shut-door opening: wholly beyond the door, none of the strips; else not the portal's rectangle. */
  private doorsMissSphere(x: number, y: number, z: number, r: number): boolean {
    const planes = this.list.doors.planes;
    for (let k = 0; k < this.nDoors; k++) {
      const o = k * 4;
      const beyond = planes[o] * x + planes[o + 1] * y + planes[o + 2] * z + planes[o + 3] > r;
      const from = beyond ? this.doorStripFrom[k] : this.doorWholeId[k], n = beyond ? this.doorStripN[k] : 1;
      for (let id = from; id < from + n; id++) if (!this.views.sphereOutside(id, x, y, z, r)) return false;
    }
    return true;
  }

  /** The same for a point cloud (`n` points): beyond the door only when every point is. */
  private doorsMissCorners(pts: Float64Array, n: number): boolean {
    const planes = this.list.doors.planes;
    for (let k = 0; k < this.nDoors; k++) {
      const o = k * 4;
      let beyond = true;
      for (let i = 0; i < n && beyond; i++) beyond = planes[o] * pts[i * 3] + planes[o + 1] * pts[i * 3 + 1] + planes[o + 2] * pts[i * 3 + 2] + planes[o + 3] > 0;
      const from = beyond ? this.doorStripFrom[k] : this.doorWholeId[k], count = beyond ? this.doorStripN[k] : 1;
      for (let id = from; id < from + count; id++) if (!this.views.cornersOutside(id, pts, n)) return false;
    }
    return true;
  }

  /** Whether the point cloud (8 world box corners of a cell mesh) lies wholly outside every opening. */
  cornersOut(pts: Float64Array): boolean {
    return this.active && (this.empty || (this.views.cornersOutsideAll(this.ids, this.nIds, pts, pts.length / 3) && (this.nDoors === 0 || this.doorsMissCorners(pts, pts.length / 3))));
  }

  /**
   * Whether a terrain block (its box: x0, z0 origin, `size` square, y from minY to maxY) lies wholly outside every opening: sphere first, then its eight corners.
   * The block's own parts are tested one by one (`partOut`); this is the terrain mesh only.
   */
  blockOut(x0: number, z0: number, size: number, minY: number, maxY: number): boolean {
    this.stats.blocksTested++;
    const out = this.active && (this.empty || this.boxCulled(x0, minY, z0, x0 + size, maxY, z0 + size));
    if (out) this.stats.blocksCulled++;
    return out;
  }

  /** Whether the axis-aligned box lies wholly outside every opening: its bounding sphere first (fdf0e334's sphere test), then its eight corners (its box test). */
  boxOut(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): boolean {
    return this.active && (this.empty || this.boxCulled(minX, minY, minZ, maxX, maxY, maxZ));
  }

  private boxCulled(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): boolean {
    const b = this.bound;
    const hx = (maxX - minX) * 0.5, hy = (maxY - minY) * 0.5, hz = (maxZ - minZ) * 0.5;
    b[0] = minX + hx; b[1] = minY + hy; b[2] = minZ + hz; b[3] = Math.sqrt(hx * hx + hy * hy + hz * hz);
    const sphereOut = this.views.sphereOutsideAll(this.ids, this.nIds, b[0], b[1], b[2], b[3]) && (this.nDoors === 0 || this.doorsMissSphere(b[0], b[1], b[2], b[3]));
    if (sphereOut) return true;
    const c = this.corners;
    for (let k = 0; k < 8; k++) { c[k * 3] = (k & 1) ? maxX : minX; c[k * 3 + 1] = (k & 2) ? maxY : minY; c[k * 3 + 2] = (k & 4) ? maxZ : minZ; }
    return this.views.cornersOutsideAll(this.ids, this.nIds, c, 8) && (this.nDoors === 0 || this.doorsMissCorners(c, 8));
  }
}
