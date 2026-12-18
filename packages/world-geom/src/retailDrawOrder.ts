/**
 * The retail client's draw order for alpha and clip geometry (N4.1), three-free and allocation-free at steady state.
 *
 * three.js sorts transparent objects back to front by distance. The retail client does not: it visits land blocks, then land
 * cells, in a fixed ring order, queues every alpha / clip surface into two plain lists in the order it meets them, and draws
 * those lists at a handful of flush points. This module reproduces that order from plain inputs, so a renderer can turn the
 * result into three `renderOrder` values (or any other submission order). It draws nothing.
 *
 * Every rule below names the retail function and its address in the 11.4186 build; the rules marked UNCONFIRMED are listed in
 * the README of this package. The expected values the tests pin were traced by hand (tests/fixtures/world-geom-draw-order-golden.json).
 *
 * THE FRAME, outdoors (SmartBox::RenderNormalMode @ 00453aa0 -> LScape::draw @ 00506330):
 *   1. blocks in LScape::get_block_order @ 00504c50 order, FAR to NEAR (block_draw_list is walked from its end); a block is
 *      skipped when null or not in view;
 *   2. inside a block (RenderDeviceD3D::DrawBlock @ 005a17c0) the cells in CLandBlock::calc_sq_draw_order @ 0052f4a0 order, far
 *      to near; the Direction of the block relative to the viewer's block (LandDefs::get_dir @ 005a9aa0) picks the "closest" cell;
 *   3. before the cells draw, every in-view cell with shadow objects and more than one shadow part has its part list sorted IN
 *      PLACE by CYpt (viewer distance), descending, stable (CShadowPart::insertion_sort @ 006b5130);
 *   4. per cell: terrain (when the cell is in view), then DrawSortCell @ 0059f140: the building first (DrawBuilding @ 0059f2a0),
 *      then the cell's parts in list order (DrawObjCell @ 005a1a40 -> DrawPartCell @ 005a07a0); then FlushAlphaList(0.75) @ 0059d2e0, which only flushes when a list holds 2250 or
 *      more entries;
 *   5. FlushAlphaList(0.0) once at the end (RenderNormalMode), which always flushes.
 * A part is drawn at most once per frame stamp (DrawMeshInternal @ 0059f360), except the player's own parts.
 *
 * THE FRAME, indoors (PView::DrawCells @ 005a4840): when the camera sees outside, the landscape pass above runs first, then a
 * hard flush and a new frame stamp; then every cell of the portal list, walked from the end, draws its structure (DrawEnvCell
 * @ 0059f170; only cells with a structure), and a second walk from the end draws each cell's parts (DrawObjCellForDummies @ 005a0760,
 * which sorts them too; no structure test, so a cell without one still draws its parts). Nothing flushes inside those two passes except the final frame-end flush.
 *
 * A FLUSH draws the Clip list in insertion order, then the Alpha list in insertion order (FlushAlphaList @ 0059d2e0). Each list
 * holds 3000 entries; a surface that finds its list full is dropped, not drawn (AddMeshToAlphaList @ 0059c230).
 */

// ---- constants --------------------------------------------------------------------------------------------------------

/** Entries per list (AddMeshToAlphaList @ 0059c230 refuses at 3000; alphaedMeshListClip and alphaedMeshListAlpha are separate). */
export const ALPHA_LIST_CAPACITY = 3000;
/** The per-cell flush argument: .data 0x00820ed0 (`flush`) is the float 0.75 and nothing writes it. */
export const CELL_FLUSH_FRACTION = 0.75;
/** FlushAlphaList draws when a list count is NOT below fraction * 3000: 2250 at 0.75. */
export const CELL_FLUSH_THRESHOLD = CELL_FLUSH_FRACTION * ALPHA_LIST_CAPACITY;

/** How one surface of a part is submitted (D3DPolyRender::DrawMesh @ 0059d4a0 decides; see classifySurface). */
export const SURFACE_IMMEDIATE = 0;
export const SURFACE_ALPHA = 1;
export const SURFACE_CLIP = 2;

/** What one entry of a DrawPlan is. For queued surfaces the kind is the LIST the entry was flushed from. */
export const ENTRY_IMMEDIATE = 0;
export const ENTRY_ALPHA = 1;
export const ENTRY_CLIP = 2;
/** A land cell's terrain (RenderDeviceD3D::DrawLandCell @ 0059f120); `ids[i]` is the cell's `landId`. */
export const ENTRY_LAND = 3;

/** Why a flush segment was drawn. */
export const FLUSH_BUILDING = 0;
export const FLUSH_CELL_THRESHOLD = 1;
export const FLUSH_LANDSCAPE_END = 2;
export const FLUSH_FRAME_END = 3;

/** The Direction enum (LandDefs / CLandBlock): where a block lies relative to the viewer's block. */
export const DIR_IN_VIEWER_BLOCK = 0;
export const DIR_NORTH = 1;
export const DIR_SOUTH = 2;
export const DIR_EAST = 3;
export const DIR_WEST = 4;
export const DIR_NORTHWEST = 5;
export const DIR_SOUTHWEST = 6;
export const DIR_NORTHEAST = 7;
export const DIR_SOUTHEAST = 8;

// ---- ring order -------------------------------------------------------------------------------------------------------

// The six 8-entry tables of LScape::get_block_order and CLandBlock::calc_sq_draw_order, read from the exe's .data (the two
// copies are byte-identical). Ring i, step j, slot k: x = jx[k]*j + ix[k]*i + xoff[k] + cx, y = jy[k]*j + iy[k]*i + yoff[k] + cy.
const IX = [0, -1, 0, 1, 0, -1, 0, 1];
const IY = [1, 0, -1, 0, 1, 0, -1, 0];
const JX = [-1, 0, 1, 0, 1, 0, -1, 0];
const JY = [0, -1, 0, 1, 0, 1, 0, -1];
const XOFF = [0, 0, 0, 0, 1, 0, -1, 0];
const YOFF = [0, 0, 0, 0, 0, 1, 0, -1];

/**
 * The client's expanding-ring walk over a `side` x `side` grid, starting at (cx, cy): the start cell, then ring 1, ring 2, ...
 * up to the farthest corner, each in-bounds cell appended as `side * x + y`. Writes the NEAREST-FIRST (generation) order into
 * `out` and returns the count. Both the block order and the cell order are this walk (LScape::get_block_order @ 00504c50,
 * CLandBlock::calc_sq_draw_order @ 0052f4a0); the client draws them in reverse.
 */
function ringWalk(side: number, cx: number, cy: number, out: Int32Array): number {
  let rings: number;
  if (cy < cx) { rings = side - cy - 1; if (rings < cx) rings = cx; } else { rings = side - cx - 1; if (rings < cy) rings = cy; }
  let count = 0;
  out[count++] = side * cx + cy;
  const hi = side - 1;
  for (let i = 1; i <= rings; i++) {
    for (let j = 0; j < i; j++) {
      for (let k = 0; k < 8; k++) {
        const x = JX[k] * j + IX[k] * i + XOFF[k] + cx;
        const y = JY[k] * j + IY[k] * i + YOFF[k] + cy;
        if (x <= hi && y <= hi && x > -1 && y > -1) out[count++] = side * x + y;
      }
    }
  }
  return count;
}

function reverseInPlace(a: Int32Array, count: number): void {
  for (let i = 0, j = count - 1; i < j; i++, j--) { const t = a[i]; a[i] = a[j]; a[j] = t; }
}

/** LandDefs::get_dir @ 005a9aa0: the Direction of a block `dx` blocks east and `dy` blocks north of the viewer's block. */
export function landDefsGetDir(dx: number, dy: number): number {
  if (dx < 0) {
    if (dy < 0) return DIR_SOUTHWEST;
    return dy > 0 ? DIR_NORTHWEST : DIR_WEST;
  }
  if (dx < 1) {
    if (dy < 0) return DIR_SOUTH;
    return dy > 0 ? DIR_NORTH : DIR_IN_VIEWER_BLOCK;
  }
  if (dy < 0) return DIR_SOUTHEAST;
  return dy > 0 ? DIR_NORTHEAST : DIR_EAST;
}

/**
 * The cell a block draws LAST (the "closest" cell), as `n * x + y`, for a block in `dir` from the viewer's block
 * (CLandBlock::calc_sq_draw_order @ 0052f4a0, the switch). `viewerCellX/Y` are the viewer's cell inside its own block (0..7,
 * the low three bits of its land coordinate); they only matter for the four straight directions and the viewer's own block,
 * and are divided by 8 / n (integer) for a block that has n x n cells.
 */
export function closestCellIndex(dir: number, viewerCellX: number, viewerCellY: number, n: number): number {
  const d = Math.max(1, Math.trunc(8 / n));
  let x: number; let y: number;
  switch (dir) {
    case DIR_IN_VIEWER_BLOCK: x = Math.trunc(viewerCellX / d); y = Math.trunc(viewerCellY / d); break;
    case DIR_NORTH: x = Math.trunc(viewerCellX / d); y = 0; break;
    case DIR_SOUTH: x = Math.trunc(viewerCellX / d); y = n - 1; break;
    case DIR_EAST: x = 0; y = Math.trunc(viewerCellY / d); break;
    case DIR_WEST: x = n - 1; y = Math.trunc(viewerCellY / d); break;
    case DIR_NORTHWEST: x = n - 1; y = 0; break;
    case DIR_SOUTHWEST: x = n - 1; y = n - 1; break;
    case DIR_NORTHEAST: x = 0; y = 0; break;
    case DIR_SOUTHEAST: x = 0; y = n - 1; break;
    default: throw new RangeError(`closestCellIndex: unknown Direction ${dir}`);
  }
  return n * x + y;
}

/**
 * The order a block's land cells draw in, FAR to NEAR, as cell indices `n * x + y`, written to `out[0..n*n)` (the client's
 * draw_array read from slot 0 up). Returns the count. `out` must hold n * n entries.
 */
export function cellDrawOrder(dir: number, viewerCellX: number, viewerCellY: number, n: number, out: Int32Array): number {
  if (n === 1) { out[0] = 0; return 1; }
  const closest = closestCellIndex(dir, viewerCellX, viewerCellY, n);
  const count = ringWalk(n, Math.trunc(closest / n), closest % n, out);
  reverseInPlace(out, count);
  return count;
}

/**
 * The order the land blocks draw in, FAR to NEAR, as grid indices `width * x + y`, written to `out[0..width*width)` (the
 * client's block_draw_list walked from its end by LScape::draw). Returns the count, or 0 when the viewer's block lies outside
 * the grid (the client then re-seats the viewpoint instead of ordering).
 */
export function blockDrawOrder(width: number, viewerBlockX: number, viewerBlockY: number, out: Int32Array): number {
  if (viewerBlockX < 0 || viewerBlockY < 0 || viewerBlockX >= width || viewerBlockY >= width) return 0;
  const count = ringWalk(width, viewerBlockX, viewerBlockY, out);
  reverseInPlace(out, count);
  return count;
}

// ---- surface classification ------------------------------------------------------------------------------------------

/** The renderer state D3DPolyRender::DrawMesh @ 0059d4a0 reads for each surface. */
export interface ClassifyState {
  /** s_AlphaDelayMask (@ 00820d88). Zero disables the alpha lists entirely. */
  alphaDelayMask: number;
  /** Render::m_RenderPrefs.MultiPassAlpha. */
  multiPassAlpha: boolean;
  /** The device state byte that makes DrawMesh draw everything at once (render_device[2].FrameBufferBloomRGBAmount.r != 0). */
  immediateMode: boolean;
  /** A detail surface is set (Render::curr_detail_surface != null): such draws are never deferred. */
  detailSurfaceActive: boolean;
  /** The current material is set and its field at +8 is non-zero (the third, `alphaDelayMask & 4`, branch). */
  materialHasAlpha: boolean;
}

/**
 * Which list a surface goes to, restating the branch structure of D3DPolyRender::DrawMesh @ 0059d4a0 for a textured surface
 * with `mask` = MeshBuffer::isStippledOrAlphaedMask[surface]. UNCONFIRMED: what sets each mask bit and the run-time value of
 * s_AlphaDelayMask; the untextured-surface branch (skipNoTexture) is not modelled.
 */
export function classifySurface(mask: number, state: ClassifyState): number {
  if (state.immediateMode || state.alphaDelayMask === 0 || state.detailSurfaceActive) return SURFACE_IMMEDIATE;
  if (state.multiPassAlpha && (mask & 8) !== 0) return SURFACE_CLIP;
  if ((state.alphaDelayMask & mask) !== 0) return ((mask >> 3) & 1) !== 0 ? SURFACE_CLIP : SURFACE_ALPHA;
  if ((state.alphaDelayMask & 4) !== 0 && state.materialHasAlpha) return SURFACE_ALPHA;
  return SURFACE_IMMEDIATE;
}

// ---- inputs -----------------------------------------------------------------------------------------------------------

/** One CPhysicsPart as the order sees it. The caller has already applied the view-cone test and the part's hidden state. */
export interface DrawPart {
  /** A small non-negative integer that identifies the part for the whole frame (the once-per-frame test is keyed on it). */
  id: number;
  /** CYpt: the part's viewer distance as CObjCell / CPhysicsObj::UpdateViewerDistance leave it (see the README). Sorted descending. */
  sortKey: number;
  /** One SURFACE_* per mesh surface of the part's current degrade level, in surface order. */
  surfaces: ArrayLike<number>;
  /** IsPartOfPlayerObj: exempt from the once-per-frame test. */
  playerPart?: boolean;
}

/** One land cell (a CSortCell). */
export interface DrawCell {
  /** CLandCell::in_view != OUTSIDE. */
  inView: boolean;
  /** Reported as an ENTRY_LAND entry when the cell is in view; -1 reports nothing. */
  landId: number;
  /** num_shadow_objects != 0: the sort pass only touches such cells. */
  hasShadowObjects: boolean;
  /** The building's part, or null when the cell has none or the building's current gfxobj is null (DrawBuilding then does nothing, not even the flush). */
  building: DrawPart | null;
  /** The cell's shadow part list in its CURRENT order. Sorted in place when the cell qualifies, as the client does. */
  parts: DrawPart[];
}

/** One land block. `cells[n * x + y]`, n = Landscape.cellsPerSide; a null cell is skipped. */
export interface DrawBlock {
  /** CLandBlock::in_view != OUTSIDE. */
  inView: boolean;
  cells: ArrayLike<DrawCell | null>;
}

/** The landscape around the viewer. `blocks[width * x + y]`. */
export interface Landscape {
  /** LScape::mid_width. */
  width: number;
  /** viewer_b_xoff, viewer_b_yoff: the viewer's block in the grid. */
  viewerBlockX: number;
  viewerBlockY: number;
  /** The viewer's cell inside its block, 0..7 on each axis (the land coordinate & 7). */
  viewerCellX: number;
  viewerCellY: number;
  /** Cells per block side: 8 in the game; 8 / n must be an integer. */
  cellsPerSide: number;
  blocks: ArrayLike<DrawBlock | null>;
}

/** One entry of PView::cell_draw_list. */
export interface IndoorCell {
  /** Identifies the cell for the once-per-frame structure test; its entries report this id. Keep it apart from part ids. */
  id: number;
  /** structure->drawing_bsp != null. Gates ONLY the structure pass (DrawEnvCell); a cell without one still draws its parts in the second pass. */
  hasStructure: boolean;
  /** One SURFACE_* per surface of the cell's constructed mesh (DrawEnvCell -> DrawMesh). */
  envSurfaces: ArrayLike<number>;
  /** The cell's shadow part list in its CURRENT order; sorted in place when it holds more than one. */
  parts: DrawPart[];
  /**
   * An indoor frame with a landscape only: the cell belongs to another building than the viewer's, so it is planned with the landscape (after `drawLandscape`, before the
   * landscape's flush) instead of after it. An outdoor frame draws such a cell after the landscape with no clear between (depth-tested, so the building's own shell hides it), and so did fdf0e334's
   * indoor view; drawn after PView::DrawCells' depth clear it would paint over its shell. Absent or false: a viewer cell. Ignored when the frame has no landscape.
   */
  withLandscape?: boolean;
}

export interface PlanOptions {
  /** alwaysDrawObjects (.data 0x00820ed4, 1 in the shipped exe): draw a land cell's objects even when the cell is out of view. Default true. */
  alwaysDrawObjects?: boolean;
}

// ---- output -----------------------------------------------------------------------------------------------------------

/**
 * The result: the draw sequence and its flush segments. Reuse one instance across frames (planOutdoor and planIndoor reset it);
 * its arrays only grow.
 *
 * Entry i (0 <= i < count) is `ids[i]`, `surfaces[i]`, `kinds[i]` (an ENTRY_*): terrain, an immediate draw, or a queued surface
 * at the moment its flush draws it. `ids` mixes three id spaces: a land id for ENTRY_LAND, a DrawPart id, and an IndoorCell id
 * (structure surfaces use the same ENTRY_IMMEDIATE / ALPHA / CLIP kinds as parts), so the caller must keep part ids and
 * cell ids in disjoint ranges to tell them apart. The caller also supplies every SURFACE_* kind itself. Flush segment f (0 <= f < flushCount) is the entries [flushStart[f], flushEnd[f]), drawn
 * Clip list first, then Alpha list, because of `flushReason[f]`. Only flushes that drew something are recorded.
 */
export class DrawPlan {
  count = 0;
  ids = new Int32Array(256);
  surfaces = new Int32Array(256);
  kinds = new Uint8Array(256);
  flushCount = 0;
  flushStart = new Int32Array(16);
  flushEnd = new Int32Array(16);
  flushReason = new Uint8Array(16);
  /** Surfaces refused by a full list: they are not drawn at all this frame. */
  droppedCount = 0;
  droppedIds = new Int32Array(16);
  droppedSurfaces = new Int32Array(16);
  /**
   * `planIndoor` only: the entries from this index on belong to the viewer's own cells (planned after the landscape's flush); the entries before it are the landscape's and the
   * `withLandscape` cells'. 0 when the frame has no landscape (every entry is a viewer cell's).
   */
  cellStart = 0;

  reset(): void { this.count = 0; this.flushCount = 0; this.droppedCount = 0; this.cellStart = 0; }

  push(id: number, surface: number, kind: number): void {
    if (this.count === this.ids.length) this.growEntries();
    this.ids[this.count] = id; this.surfaces[this.count] = surface; this.kinds[this.count] = kind;
    this.count++;
  }

  recordFlush(start: number, reason: number): void {
    if (this.flushCount === this.flushStart.length) this.growFlushes();
    this.flushStart[this.flushCount] = start; this.flushEnd[this.flushCount] = this.count; this.flushReason[this.flushCount] = reason;
    this.flushCount++;
  }

  recordDrop(id: number, surface: number): void {
    if (this.droppedCount === this.droppedIds.length) {
      const ids = new Int32Array(this.droppedIds.length * 2); ids.set(this.droppedIds); this.droppedIds = ids;
      const s = new Int32Array(this.droppedSurfaces.length * 2); s.set(this.droppedSurfaces); this.droppedSurfaces = s;
    }
    this.droppedIds[this.droppedCount] = id; this.droppedSurfaces[this.droppedCount] = surface;
    this.droppedCount++;
  }

  private growEntries(): void {
    const n = this.ids.length * 2;
    const ids = new Int32Array(n); ids.set(this.ids); this.ids = ids;
    const s = new Int32Array(n); s.set(this.surfaces); this.surfaces = s;
    const k = new Uint8Array(n); k.set(this.kinds); this.kinds = k;
  }

  private growFlushes(): void {
    const n = this.flushStart.length * 2;
    const a = new Int32Array(n); a.set(this.flushStart); this.flushStart = a;
    const b = new Int32Array(n); b.set(this.flushEnd); this.flushEnd = b;
    const r = new Uint8Array(n); r.set(this.flushReason); this.flushReason = r;
  }
}

// ---- the planner ------------------------------------------------------------------------------------------------------

/**
 * CShadowPart::insertion_sort @ 006b5130, ported line for line: in place, stable, descending sortKey (the inner loop stops at
 * the first following element whose key is <= the one being placed). A NaN key compares false and so stops the shift, as in the client.
 */
export function sortShadowParts(parts: DrawPart[]): void {
  const n = parts.length;
  for (let i = n - 2; i >= 0; i--) {
    const key = parts[i];
    let k = i + 1;
    while (k <= n - 1) {
      if (parts[k].sortKey <= key.sortKey) break;
      parts[k - 1] = parts[k];
      k++;
    }
    parts[k - 1] = key;
  }
}

/**
 * Plans frames. Holds the list scratch and the once-per-frame stamps, so keep one instance and call it every frame: nothing is
 * allocated at steady state (the stamp arrays and the order buffers grow only when a larger id or grid first appears).
 */
export class RetailDrawPlanner {
  private clipIds = new Int32Array(ALPHA_LIST_CAPACITY);
  private clipSurfaces = new Int32Array(ALPHA_LIST_CAPACITY);
  private clipCount = 0;
  private alphaIds = new Int32Array(ALPHA_LIST_CAPACITY);
  private alphaSurfaces = new Int32Array(ALPHA_LIST_CAPACITY);
  private alphaCount = 0;
  private partStamp = new Uint32Array(1024);
  private envStamp = new Uint32Array(256);
  private stamp = 0;
  private blockOrder = new Int32Array(64);
  private cellOrder = new Int32Array(64);
  private alwaysDrawObjects = true;

  /** The outdoor frame (the camera is in the landscape): LScape::draw, then the frame-end flush. Resets `out`. */
  planOutdoor(landscape: Landscape, out: DrawPlan, options?: PlanOptions): void {
    this.begin(out, options);
    this.drawLandscape(landscape, out);
    this.flush(0, FLUSH_FRAME_END, out);
  }

  /**
   * The indoor frame (PView::DrawCells). `landscape` is the outside view (null when the camera sees none); `cells` is
   * PView::cell_draw_list in its own order, which the client walks from the END. Resets `out`.
   */
  planIndoor(landscape: Landscape | null, cells: readonly IndoorCell[], out: DrawPlan, options?: PlanOptions): void {
    this.begin(out, options);
    if (landscape !== null) {
      this.drawLandscape(landscape, out);
      this.drawCells(cells, 1, out); // the other buildings' cells: part of the landscape pass, so a shell in front of them hides them
      this.flush(0, FLUSH_LANDSCAPE_END, out);
      this.nextStamp();
      out.cellStart = out.count;
      this.drawCells(cells, 2, out);
    } else {
      out.cellStart = 0;
      this.drawCells(cells, 0, out);
    }
    this.flush(0, FLUSH_FRAME_END, out);
  }

  /** The two walks of PView::DrawCells over `cells` (its list is walked from the END): `which` 0 every cell, 1 the `withLandscape` ones, 2 the others. */
  private drawCells(cells: readonly IndoorCell[], which: number, out: DrawPlan): void {
    for (let i = cells.length - 1; i >= 0; i--) {
      const c = cells[i];
      if (!c.hasStructure) continue;
      if (which !== 0 && (c.withLandscape === true) !== (which === 1)) continue;
      if (this.testAndSet(this.envStamp, c.id, true)) continue;
      this.queueSurfaces(c.id, c.envSurfaces, out);
    }
    for (let i = cells.length - 1; i >= 0; i--) {
      // No structure test here: the second walk of PView::DrawCells (disassembly 005a4af0..005a4b17) goes straight to
      // DrawObjCellForDummies, so a cell without a drawing_bsp still draws its parts.
      const c = cells[i];
      if (which !== 0 && (c.withLandscape === true) !== (which === 1)) continue;
      if (c.parts.length > 1) sortShadowParts(c.parts);
      this.drawParts(c.parts, out);
    }
  }

  // -- internals --

  private begin(out: DrawPlan, options?: PlanOptions): void {
    out.reset();
    this.clipCount = 0;
    this.alphaCount = 0;
    this.alwaysDrawObjects = options?.alwaysDrawObjects ?? true;
    this.nextStamp();
  }

  private nextStamp(): void {
    this.stamp++;
    if (this.stamp >= 0xffffffff) { this.partStamp.fill(0); this.envStamp.fill(0); this.stamp = 1; }
  }

  private stampArray(arr: Uint32Array<ArrayBuffer>, id: number): Uint32Array<ArrayBuffer> {
    if (id < arr.length) return arr;
    let n = arr.length * 2;
    while (n <= id) n *= 2;
    const grown = new Uint32Array(n);
    grown.set(arr);
    return grown;
  }

  /** True when `id` was already stamped this frame; otherwise stamps it (growing the array) and returns false. */
  private testAndSet(arr: Uint32Array<ArrayBuffer>, id: number, isEnv: boolean): boolean {
    if (id < arr.length && arr[id] === this.stamp) return true;
    const grown = this.stampArray(arr, id);
    grown[id] = this.stamp;
    if (isEnv) this.envStamp = grown; else this.partStamp = grown;
    return false;
  }

  private drawLandscape(ls: Landscape, out: DrawPlan): void {
    const w = ls.width;
    if (this.blockOrder.length < w * w) this.blockOrder = new Int32Array(w * w);
    const nb = blockDrawOrder(w, ls.viewerBlockX, ls.viewerBlockY, this.blockOrder);
    for (let k = 0; k < nb; k++) {
      const idx = this.blockOrder[k];
      const block = ls.blocks[idx];
      if (block === null || block === undefined || !block.inView) continue;
      const bx = Math.trunc(idx / w);
      const by = idx - bx * w;
      this.drawBlock(ls, block, landDefsGetDir(bx - ls.viewerBlockX, by - ls.viewerBlockY), out);
    }
  }

  /** RenderDeviceD3D::DrawBlock @ 005a17c0. */
  private drawBlock(ls: Landscape, block: DrawBlock, dir: number, out: DrawPlan): void {
    const n = ls.cellsPerSide;
    if (this.cellOrder.length < n * n) this.cellOrder = new Int32Array(n * n);
    const count = cellDrawOrder(dir, ls.viewerCellX, ls.viewerCellY, n, this.cellOrder);
    for (let k = 0; k < count; k++) {
      const cell = block.cells[this.cellOrder[k]];
      if (cell !== null && cell !== undefined && cell.inView && cell.hasShadowObjects && cell.parts.length > 1) sortShadowParts(cell.parts);
    }
    for (let k = 0; k < count; k++) {
      const cell = block.cells[this.cellOrder[k]];
      if (cell === null || cell === undefined) continue;
      if (cell.inView && cell.landId >= 0) out.push(cell.landId, 0, ENTRY_LAND);
      if (this.alwaysDrawObjects || cell.inView) {
        if (cell.building !== null) {
          // DrawBuilding @ 0059f2a0: the hard flush comes BEFORE the building's own draw.
          this.flush(0, FLUSH_BUILDING, out);
          this.drawPart(cell.building, out);
        }
        this.drawParts(cell.parts, out);
        this.flush(CELL_FLUSH_FRACTION, FLUSH_CELL_THRESHOLD, out);
      }
    }
  }

  private drawParts(parts: readonly DrawPart[], out: DrawPlan): void {
    for (let i = 0; i < parts.length; i++) this.drawPart(parts[i], out);
  }

  /** CPhysicsPart::Draw @ 0050d7a0 / DrawMeshInternal @ 0059f360: once per frame stamp, then each surface immediate or queued. */
  private drawPart(part: DrawPart, out: DrawPlan): void {
    if (part.playerPart !== true && this.testAndSet(this.partStamp, part.id, false)) return;
    this.queueSurfaces(part.id, part.surfaces, out);
  }

  private queueSurfaces(id: number, surfaces: ArrayLike<number>, out: DrawPlan): void {
    for (let s = 0; s < surfaces.length; s++) {
      const kind = surfaces[s];
      if (kind === SURFACE_CLIP) {
        if (this.clipCount < ALPHA_LIST_CAPACITY) { this.clipIds[this.clipCount] = id; this.clipSurfaces[this.clipCount] = s; this.clipCount++; } else out.recordDrop(id, s);
      } else if (kind === SURFACE_ALPHA) {
        if (this.alphaCount < ALPHA_LIST_CAPACITY) { this.alphaIds[this.alphaCount] = id; this.alphaSurfaces[this.alphaCount] = s; this.alphaCount++; } else out.recordDrop(id, s);
      } else {
        out.push(id, s, ENTRY_IMMEDIATE);
      }
    }
  }

  /** D3DPolyRender::FlushAlphaList @ 0059d2e0: nothing unless a list count is not below fraction * 3000; then Clip list, then Alpha list. */
  private flush(fraction: number, reason: number, out: DrawPlan): void {
    const limit = fraction * ALPHA_LIST_CAPACITY;
    if (this.clipCount < limit && this.alphaCount < limit) return;
    const start = out.count;
    for (let i = 0; i < this.clipCount; i++) out.push(this.clipIds[i], this.clipSurfaces[i], ENTRY_CLIP);
    this.clipCount = 0;
    for (let i = 0; i < this.alphaCount; i++) out.push(this.alphaIds[i], this.alphaSurfaces[i], ENTRY_ALPHA);
    this.alphaCount = 0;
    if (out.count > start) out.recordFlush(start, reason);
  }
}
