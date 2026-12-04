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
 *  - a draw sets ONE canvas transform (translate to the centre, scale, rotate, translate to the player),
 *    so no point is projected in JS, and allocates nothing (reused lists).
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

  /**
   * `deferBake` leaves the cells unbaked: the caller runs `bakeStep` until it returns true (the radar bakes a big dungeon
   * in time slices). A layer is not meant to be drawn before that; without `deferBake` the constructor bakes everything.
   */
  constructor(private readonly map: DungeonMap, private readonly makePath: () => Path2DLike = () => new Path2D(), deferBake = false) {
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
   * Draws the map for `view`; the caller's transform, styles and line width come back exactly (the draw is
   * wrapped in save / restore, and touches nothing when no tile is in view). Returns the number of (tile, layer)
   * groups drawn (tiles whose bounds reach the view circle, on a shown layer); each costs at most 4 canvas calls.
   */
  draw(ctx: CanvasRenderingContext2D, view: DungeonRadarView): number {
    const { px, py, pz, headingRad, ppm, half, dpr } = view;
    const cos = Math.cos(headingRad); const sin = Math.sin(headingRad);
    const circle = (half / ppm) * Math.SQRT2; // the square's bounding circle (metres): any heading
    const circleSq = circle * circle;
    const slotCount = this.layerList.length;
    for (let i = 0; i < slotCount; i++) this.visible[i]!.length = 0;
    // Hidden layers are never collected.
    const key = Math.round(pz * 10);
    if (key !== this.lastPzKey) this.retint(pz, key);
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
    const devPx = 1 / s;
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

  /**
   * Per layer slot: whether `layerTint` shows it at draw z `z`, and its three colours (strings built here, not per frame).
   * `key` is the 0.1 m quantisation of z the next draw compares against.
   */
  private retint(z: number, key: number): void {
    this.lastPzKey = key;
    this.tintRecomputes++;
    for (let i = 0; i < this.layerList.length; i++) {
      const t = layerTint(z, this.layerList[i]!, false);
      this.shown[i] = t !== 'hidden';
      if (t === 'hidden') continue;
      this.floorCss[i] = css(KINDS.floor, t);
      this.stairsCss[i] = css(KINDS.stairs, t);
      this.wallCss[i] = css(KINDS.wall, t);
    }
  }
}
