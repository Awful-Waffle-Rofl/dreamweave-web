/**
 * The radar's dungeon map: the UB Dungeon Maps model (ui/maps/dungeonMapModel.ts) drawn under the radar dots.
 *
 * Built for per-frame use, so its cost follows what is in view, never the dungeon's size, and a frame issues a
 * handful of canvas calls, never one per cell:
 *  - geometry is baked once, merged into Path2D objects (landblock metres) per (tile, layer, kind): one fill path
 *    for floors, one for stairs, one stroke path for full walls, one for thin walls (inner and ramped). Tiles are
 *    48 m squares; each cell belongs to ONE tile, the one holding its bounds centre, and a tile's bounds are the
 *    union of its cells' bounds. A standing polygon is the segment between its two farthest points (the model's
 *    `a` / `b`), so an angled wall keeps its true angle;
 *  - a draw tests each tile's bounds against the view's bounding circle and issues at most 4 canvas calls per
 *    shown layer per tile in view (the canvas clips what falls outside the square; no per-cell test runs);
 *  - a vector draw sets ONE canvas transform (translate to the centre, scale, rotate, translate to the player),
 *    so no point is projected in JS, and allocates nothing (reused lists);
 *  - `draw` (the radar's per-frame call) does not run the vector draw each frame: it renders the map north-up into an
 *    offscreen bitmap centred on an anchor and blits that bitmap with ONE drawImage under the same one transform. The
 *    bitmap is re-rendered only when the zoom, size, dpr, shown layers or tint key change, or when the player has moved
 *    so far from the anchor that the view square could reach the bitmap's edge (BITMAP_MARGIN of slack).
 *
 * Screen convention is projectBlip's (ui/radar/RadarView.ts): dx east, dz SOUTH, heading in compass radians
 * (0 = north, clockwise). Landblock-local y is north, so dz = -(y - py).
 */
import { layerTint, SLICE_MIN_REMAINING_MS, type DungeonMap, type DungeonMapCell } from '../maps/dungeonMapModel.js';

/** The part of Path2D the layer builds with (tests inject a recorder). */
export interface Path2DLike { moveTo(x: number, y: number): void; lineTo(x: number, y: number): void; closePath(): void }

export interface DungeonRadarView {
  /** The player, landblock-local metres. */
  px: number; py: number; pz: number;
  /** Compass radians, 0 = north, clockwise. */
  headingRad: number;
  /** CSS px per metre. */
  ppm: number;
  /** Half the radar square's side, CSS px. */
  half: number;
  /** Device pixels per CSS px. */
  dpr: number;
}

/** The offscreen map bitmap: a canvas, or anything with a size and a 2D context. */
export interface BitmapLike {
  width: number;
  height: number;
  getContext(kind: '2d'): CanvasRenderingContext2D | null;
}
export type MakeBitmap = (w: number, h: number) => BitmapLike;

/** The default bitmap: an OffscreenCanvas where there is one, else a canvas element. */
export const defaultMakeBitmap: MakeBitmap = (w, h) => {
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(w, h) as unknown as BitmapLike;
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
};

/** The bitmap covers this many times the view circle's radius (the player can move (margin - 1) x the radius before a re-render). */
export const BITMAP_MARGIN = 1.25;
/** The bitmap's largest side (device px): a bigger cover is rendered at a lower resolution. */
export const BITMAP_MAX_SIDE = 2048;
/** The tint key of the bitmap: draw z in this many metres per step (stairs and ramps re-render once per step, not per frame). */
export const BITMAP_TINT_STEP_M = 0.5;

/**
 * Wall line width, in device px of the radar, when the map is rendered into the bitmap (1.5, not the vector draw's 1): the bitmap
 * is resampled when the view rotates, which softens a 1 px line, so the thin lines are drawn a little heavier there. A floor,
 * like the vector draw's: a wall wider than that in metres keeps its width. Scaled to the bitmap's own pixels when the cap lowers its resolution.
 */
export const BITMAP_WALL_WIDTH_PX = 1.5;

/** Tile side (m): cells are merged into one Path2D per tile, layer and kind. */
const TILE = 48;
/** Wall and inner-wall widths (m), floored at one device pixel. */
const WALL_W = 0.5;
const THIN_W = 0.3;

/** The map's colours (plan Global Constraints). Walls, full and thin alike, are opaque. */
export const DUNGEON_WALL_COLOR = '#a9bccf';
export const DUNGEON_FLOOR_COLOR = '#7890a8';
export const DUNGEON_FLOOR_ALPHA = 0.24;
export const DUNGEON_STAIRS_COLOR = '#9bb06e';
export const DUNGEON_STAIRS_ALPHA = 0.38;

type Rgba = readonly [number, number, number, number];
function rgba(hex: string, alpha: number): Rgba {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255, alpha];
}
const KINDS = {
  floor: rgba(DUNGEON_FLOOR_COLOR, DUNGEON_FLOOR_ALPHA),
  stairs: rgba(DUNGEON_STAIRS_COLOR, DUNGEON_STAIRS_ALPHA),
  wall: rgba(DUNGEON_WALL_COLOR, 1),
} as const;

/** A kind's colour under a layer tint: greyed or darkened as UB's layerTint says. */
function css(base: Rgba, tint: { mul: number; grey: boolean }): string {
  let [r, g, b, a] = base;
  if (tint.grey) { r = (r * 151) / 255; g = (g * 151) / 255; b = (b * 151) / 255; a = (a * 121) / 255; }
  r *= tint.mul; g *= tint.mul; b *= tint.mul;
  return `rgba(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)}, ${Math.round(a * 1000) / 1000})`;
}

/** One tile's merged geometry, per layer slot (null where the tile has none of that kind on that layer). */
interface Tile {
  /** Union of the bounds of the cells assigned to this tile (landblock metres). */
  minX: number; maxX: number; minY: number; maxY: number;
  ground: Array<Path2DLike | null>;
  stairs: Array<Path2DLike | null>;
  walls: Array<Path2DLike | null>;
  thin: Array<Path2DLike | null>;
}

export class DungeonRadarLayer {
  readonly landblock: number;
  /** Tiles examined by the last draw (a perf probe for tests). */
  lastExamined = 0;

  private readonly gx0: number;
  private readonly gy0: number;
  private readonly cols: number;
  private readonly rows: number;
  /** Tile grid, filled lazily as cells bake (null = no cell yet). */
  private readonly grid: Array<Tile | null>;
  /** The non-empty tiles, in creation order (a landblock holds a few dozen at most). */
  private readonly tiles: Tile[] = [];
  private readonly layerList: number[];
  /** Per layer slot: the tiles in view this draw (lengths reset, arrays reused). */
  private readonly visible: Tile[][];
  /** Tint-dependent state, recomputed only when the draw z changes by 0.1 m or more (a standing player never recomputes). */
  private lastPzKey = Number.NaN;
  private readonly shown: boolean[];
  private readonly floorCss: string[];
  private readonly stairsCss: string[];
  private readonly wallCss: string[];
  /** How many times the tint state was recomputed (a perf probe for tests). */
  tintRecomputes = 0;

  private cellIter: Iterator<DungeonMapCell> | null;
  private readonly layerSlot: Map<number, number>;

  // The map bitmap (see `draw`): the offscreen canvas, its 2D context and what it was rendered for.
  private bmp: BitmapLike | null = null;
  private bmpCtx: CanvasRenderingContext2D | null = null;
  /** The anchor the bitmap is centred on (landblock metres) and the metres its half side covers. */
  private bmpAx = 0;
  private bmpAy = 0;
  private bmpCoverM = 0;
  /** Bitmap px per metre (the view's device px per metre, or less when the cap lowered the resolution). */
  private bmpPpm = 1;
  private bmpPpmView = Number.NaN;
  private bmpHalfView = Number.NaN;
  private bmpDpr = Number.NaN;
  private bmpTintKey = Number.NaN;
  private bmpShownVersion = -1;
  private bmpHasContent = false;
  /** Bumped when the set of shown layers changes (a perf and correctness probe: it invalidates the bitmap). */
  private shownVersion = 0;
  /** How many times the bitmap was rendered (a perf probe for tests). */
  bitmapRenders = 0;

  /**
   * `deferBake` leaves the cells unbaked: the caller runs `bakeStep` until it returns true (the radar bakes a big dungeon
   * in time slices). A layer is not meant to be drawn before that (an unbaked layer draws by vector, uncached); without
   * `deferBake` the constructor bakes everything. `makeBitmap` makes the offscreen map bitmap (tests inject a fake).
   */
  constructor(
    private readonly map: DungeonMap,
    private readonly makePath: () => Path2DLike = () => new Path2D(),
    deferBake = false,
    private readonly makeBitmap: MakeBitmap = defaultMakeBitmap,
  ) {
    this.landblock = map.landblock;
    this.layerList = [...map.layers.keys()];
    this.layerSlot = new Map(this.layerList.map((l, i) => [l, i]));
    this.shown = this.layerList.map(() => false);
    this.floorCss = this.layerList.map(() => '');
    this.stairsCss = this.layerList.map(() => '');
    this.wallCss = this.layerList.map(() => '');
    this.visible = this.layerList.map(() => []);
    this.gx0 = Math.floor(map.minX / TILE);
    this.gy0 = Math.floor(map.minY / TILE);
    this.cols = Math.max(1, Math.floor(map.maxX / TILE) - this.gx0 + 1);
    this.rows = Math.max(1, Math.floor(map.maxY / TILE) - this.gy0 + 1);
    this.grid = new Array<Tile | null>(this.cols * this.rows).fill(null);
    this.cellIter = map.cells.values();
    if (!deferBake) this.bakeStep(() => Infinity);
  }

  /**
   * Bakes cells (their geometry appended to their tile's Path2D objects) until none is left or `timeRemaining()` falls to
   * SLICE_MIN_REMAINING_MS, at least one per call, so a call overruns its budget by at most one cell. True when every cell is baked.
   */
  bakeStep(timeRemaining: () => number): boolean {
    const it = this.cellIter;
    if (!it) return true;
    for (;;) {
      const n = it.next();
      if (n.done) { this.cellIter = null; return true; }
      this.bake(n.value);
      if (timeRemaining() <= SLICE_MIN_REMAINING_MS) return false;
    }
  }

  private bake(cell: DungeonMapCell): void {
    const slot = this.layerSlot.get(cell.layer)!;
    const tile = this.tileFor(cell);
    const makePath = this.makePath;
    for (const p of cell.polys) {
      const pts = p.pts;
      if (p.kind === 'floor' || p.kind === 'stairs') {
        const list = p.kind === 'floor' ? tile.ground : tile.stairs;
        const path = (list[slot] ??= makePath());
        for (let i = 0; i < pts.length; i += 2) { if (i === 0) path.moveTo(pts[0]!, pts[1]!); else path.lineTo(pts[i]!, pts[i + 1]!); }
        path.closePath();
      } else {
        const list = p.kind === 'wall' ? tile.walls : tile.thin;
        const path = (list[slot] ??= makePath());
        path.moveTo(pts[p.a]!, pts[p.a + 1]!);
        path.lineTo(pts[p.b]!, pts[p.b + 1]!);
      }
    }
  }

  /** The tile holding `cell`'s bounds centre, grown to include the cell's bounds. */
  private tileFor(cell: DungeonMapCell): Tile {
    const tx = Math.floor((cell.minX + cell.maxX) / 2 / TILE) - this.gx0;
    const ty = Math.floor((cell.minY + cell.maxY) / 2 / TILE) - this.gy0;
    const i = Math.min(this.rows - 1, Math.max(0, ty)) * this.cols + Math.min(this.cols - 1, Math.max(0, tx));
    let t = this.grid[i];
    if (!t) {
      const n = this.layerList.length;
      t = {
        minX: cell.minX, maxX: cell.maxX, minY: cell.minY, maxY: cell.maxY,
        ground: new Array<Path2DLike | null>(n).fill(null), stairs: new Array<Path2DLike | null>(n).fill(null),
        walls: new Array<Path2DLike | null>(n).fill(null), thin: new Array<Path2DLike | null>(n).fill(null),
      };
      this.grid[i] = t;
      this.tiles.push(t);
    } else {
      if (cell.minX < t.minX) t.minX = cell.minX;
      if (cell.maxX > t.maxX) t.maxX = cell.maxX;
      if (cell.minY < t.minY) t.minY = cell.minY;
      if (cell.maxY > t.maxY) t.maxY = cell.maxY;
    }
    return t;
  }

  /**
   * The radar's per-frame draw: blits the cached map bitmap with one drawImage (and re-renders it by vector first when the
   * zoom, size, dpr, shown layers or 0.5 m tint step changed, or the view square could now reach the bitmap's edge). The
   * caller's transform and styles come back exactly (save / restore). Returns 1 when the map was drawn, 0 when no
   * tile of a shown layer reaches the view (nothing is touched then).
   */
  draw(ctx: CanvasRenderingContext2D, view: DungeonRadarView): number {
    if (this.cellIter !== null) return this.drawVector(ctx, view); // still baking: nothing to cache yet
    const { px, py, pz, headingRad, ppm, half, dpr } = view;
    this.syncTint(pz);
    const rv = (half / ppm) * Math.SQRT2; // the view square's bounding circle (metres)
    const tintKey = Math.round(pz / BITMAP_TINT_STEP_M);
    if (
      !this.bmp || ppm !== this.bmpPpmView || half !== this.bmpHalfView || dpr !== this.bmpDpr
      || tintKey !== this.bmpTintKey || this.shownVersion !== this.bmpShownVersion
      || Math.max(Math.abs(px - this.bmpAx), Math.abs(py - this.bmpAy)) + rv > this.bmpCoverM
    ) this.renderBitmap(view, tintKey, rv);
    const bmp = this.bmp;
    if (!bmp || !this.bmpHasContent) return 0;

    // One drawImage under one transform: bitmap px (north-up, centred on the anchor) -> device px, the composition of the
    // bitmap's map-to-pixel mapping (i = hB + pB (x - ax), j = hB - pB (y - ay)) and the vector draw's map-to-device one.
    const cos = Math.cos(headingRad); const sin = Math.sin(headingRad);
    const s = ppm * dpr;
    const a = s * cos; const b = -s * sin; const c = -s * sin; const d = -s * cos;
    const pB = this.bmpPpm;
    const cover = this.bmpCoverM;
    const dx = this.bmpAx - px; const dy = this.bmpAy - py;
    ctx.save();
    ctx.setTransform(
      a / pB, b / pB, -c / pB, -d / pB,
      half * dpr + a * dx + c * dy + (c - a) * cover,
      half * dpr + b * dx + d * dy + (d - b) * cover,
    );
    ctx.drawImage(bmp as unknown as CanvasImageSource, 0, 0);
    ctx.restore();
    return 1;
  }

  /** Renders the map north-up into the bitmap, centred on the view's player, covering BITMAP_MARGIN x the view circle. */
  private renderBitmap(view: DungeonRadarView, tintKey: number, rv: number): void {
    const { px, py, pz, ppm, half, dpr } = view;
    this.bitmapRenders++;
    const wantCover = rv * BITMAP_MARGIN;
    let pB = ppm * dpr;
    let side = Math.max(1, Math.ceil(2 * wantCover * pB));
    if (side > BITMAP_MAX_SIDE) { side = BITMAP_MAX_SIDE; pB = side / (2 * wantCover); }
    if (!this.bmp) {
      this.bmp = this.makeBitmap(side, side);
      this.bmpCtx = this.bmp.getContext('2d');
    } else if (this.bmp.width !== side || this.bmp.height !== side) {
      this.bmp.width = side; this.bmp.height = side; // resizing clears and may drop the context state
    }
    this.bmpAx = px; this.bmpAy = py;
    this.bmpPpm = pB;
    this.bmpCoverM = side / 2 / pB;
    this.bmpPpmView = ppm; this.bmpHalfView = half; this.bmpDpr = dpr;
    this.bmpTintKey = tintKey; this.bmpShownVersion = this.shownVersion;
    const g = this.bmpCtx;
    this.bmpHasContent = false;
    if (!g) return;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, side, side);
    this.bmpView.px = px; this.bmpView.py = py; this.bmpView.pz = pz; this.bmpView.headingRad = 0;
    this.bmpView.ppm = pB; this.bmpView.half = side / 2; this.bmpView.dpr = 1;
    // The wall floor in BITMAP px: BITMAP_WALL_WIDTH_PX device px of the radar, whatever resolution the bitmap has.
    this.bmpHasContent = this.drawVector(g, this.bmpView, (BITMAP_WALL_WIDTH_PX * pB) / (ppm * dpr)) > 0;
  }
  private readonly bmpView: DungeonRadarView = { px: 0, py: 0, pz: 0, headingRad: 0, ppm: 1, half: 1, dpr: 1 };

  /** Frees the map bitmap (the layer stays usable: the next draw makes it again). Called when the layer is released. */
  dispose(): void {
    const b = this.bmp;
    if (b) { b.width = 0; b.height = 0; }
    this.bmp = null;
    this.bmpCtx = null;
    this.bmpPpmView = Number.NaN;
    this.bmpHasContent = false;
  }

  /** Whether the map bitmap is currently held (a probe for tests). */
  get hasBitmap(): boolean { return this.bmp !== null; }

  /**
   * Draws the map by vector for `view` (the bitmap's render source, and the unbaked-layer path); the caller's transform,
   * styles and line width come back exactly (the draw is wrapped in save / restore, and touches nothing when no tile is
   * in view). Returns the number of (tile, layer) groups drawn (tiles whose bounds reach the view circle, on a shown
   * layer); each costs at most 4 canvas calls. Lines are floored at `minLinePx` device px.
   */
  drawVector(ctx: CanvasRenderingContext2D, view: DungeonRadarView, minLinePx = 1): number {
    const { px, py, pz, headingRad, ppm, half, dpr } = view;
    const cos = Math.cos(headingRad); const sin = Math.sin(headingRad);
    const circle = (half / ppm) * Math.SQRT2; // the square's bounding circle (metres): any heading
    const circleSq = circle * circle;
    const slotCount = this.layerList.length;
    for (let i = 0; i < slotCount; i++) this.visible[i]!.length = 0;
    // Hidden layers are never collected.
    this.syncTint(pz);
    const shown = this.shown;

    let examined = 0; let drawn = 0;
    const tiles = this.tiles;
    for (let t = 0; t < tiles.length; t++) {
      const tile = tiles[t]!;
      examined++;
      // The tile's bounds against the view circle: distance from the player to the nearest point of the bounds.
      const ddx = Math.max(tile.minX - px, 0, px - tile.maxX);
      const ddy = Math.max(tile.minY - py, 0, py - tile.maxY);
      if (ddx * ddx + ddy * ddy > circleSq) continue;
      for (let slot = 0; slot < slotCount; slot++) {
        if (!shown[slot]) continue;
        if (!tile.ground[slot] && !tile.stairs[slot] && !tile.walls[slot] && !tile.thin[slot]) continue;
        this.visible[slot]!.push(tile);
        drawn++;
      }
    }
    this.lastExamined = examined;
    if (!drawn) return 0;

    // One transform: world (x east, y north, landblock metres) -> device px, as projectBlip for dz = -(y - py).
    ctx.save();
    const s = ppm * dpr;
    const a = s * cos; const b = -s * sin; const c = -s * sin; const d = -s * cos;
    ctx.setTransform(a, b, c, d, half * dpr - (a * px + c * py), half * dpr - (b * px + d * py));
    const devPx = minLinePx / s; // the floor: `minLinePx` device px (1 by default; the bitmap render asks for more)
    const wallW = Math.max(WALL_W, devPx);
    const thinW = Math.max(THIN_W, devPx);
    for (let slot = 0; slot < slotCount; slot++) {
      const list = this.visible[slot]!;
      if (!list.length) continue;
      ctx.fillStyle = this.floorCss[slot]!;
      for (let i = 0; i < list.length; i++) { const p = list[i]!.ground[slot]; if (p) ctx.fill(p as unknown as Path2D); }
      ctx.fillStyle = this.stairsCss[slot]!;
      for (let i = 0; i < list.length; i++) { const p = list[i]!.stairs[slot]; if (p) ctx.fill(p as unknown as Path2D); }
      ctx.strokeStyle = this.wallCss[slot]!; // full and thin walls share a colour
      ctx.lineWidth = thinW;
      for (let i = 0; i < list.length; i++) { const p = list[i]!.thin[slot]; if (p) ctx.stroke(p as unknown as Path2D); }
      ctx.lineWidth = wallW;
      for (let i = 0; i < list.length; i++) { const p = list[i]!.walls[slot]; if (p) ctx.stroke(p as unknown as Path2D); }
    }
    ctx.restore();
    return drawn;
  }

  /** Recomputes the tint state when the draw z moved by 0.1 m or more since the last time. */
  private syncTint(pz: number): void {
    const key = Math.round(pz * 10);
    if (key !== this.lastPzKey) this.retint(pz, key);
  }

  /**
   * Per layer slot: whether `layerTint` shows it at draw z `z`, and its three colours (strings built here, not per frame).
   * `key` is the 0.1 m quantisation of z the next draw compares against.
   */
  private retint(z: number, key: number): void {
    this.lastPzKey = key;
    this.tintRecomputes++;
    for (let i = 0; i < this.layerList.length; i++) {
      const t = layerTint(z, this.layerList[i]!, false);
      const shown = t !== 'hidden';
      if (shown !== this.shown[i]) this.shownVersion++;
      this.shown[i] = shown;
      if (t === 'hidden') continue;
      this.floorCss[i] = css(KINDS.floor, t);
      this.stairsCss[i] = css(KINDS.stairs, t);
      this.wallCss[i] = css(KINDS.wall, t);
    }
  }
}
