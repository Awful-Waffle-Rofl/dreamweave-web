/**
 * The radar's dungeon map: the UB Dungeon Maps model (ui/maps/dungeonMapModel.ts) drawn under the radar dots.
 *
 * Built for per-frame use, so its cost follows what is in view, never the dungeon's size:
 *  - every cell's geometry is baked once into a few Path2D objects (landblock metres): one fill path for
 *    its floor, one for its stairs, one stroke path for its full walls, one for its thin walls (inner and
 *    ramped). A standing polygon is the segment between its two farthest points (the model's `a` / `b`),
 *    so an angled wall keeps its true angle;
 *  - cells sit in a 24 m grid by bounds, and a draw visits only the buckets the view's bounding circle
 *    touches, then drops the cells the (rotated) view square does not reach;
 *  - a draw sets ONE canvas transform (translate to the centre, scale, rotate, translate to the player),
 *    so no point is projected in JS, and allocates nothing (reused lists, a frame stamp instead of a Set).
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

const BUCKET = 24;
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

interface Entry {
  cell: DungeonMapCell;
  ground: Path2DLike | null;
  stairs: Path2DLike | null;
  walls: Path2DLike | null;
  thin: Path2DLike | null;
  /** The cell's bounding circle (landblock metres): centre and radius. */
  cx: number; cy: number; r: number;
  /** Index of the cell's layer in `layerList` (resolved once, at bake time). */
  slot: number;
  /** Draw number that last collected it (dedupes a cell that sits in several buckets). */
  stamp: number;
}

export class DungeonRadarLayer {
  readonly landblock: number;
  /** Cells examined by the last draw's bucket walk (a perf probe for tests). */
  lastExamined = 0;

  private readonly gx0: number;
  private readonly gy0: number;
  private readonly cols: number;
  private readonly rows: number;
  private readonly buckets: Entry[][];
  private readonly layerList: number[];
  /** Per layer slot: the entries collected this draw (lengths reset, arrays reused). */
  private readonly visible: Entry[][];
  private frame = 0;
  /** Tint-dependent state, recomputed only when the draw z changes (a standing player never recomputes). */
  private lastPz = Number.NaN;
  private readonly shown: boolean[];
  private readonly floorCss: string[];
  private readonly stairsCss: string[];
  private readonly wallCss: string[];
  /** How many times the tint state was recomputed (a perf probe for tests). */
  tintRecomputes = 0;

  private cellIter: Iterator<DungeonMapCell> | null;
  private readonly layerSlot: Map<number, number>;

  /**
   * `deferBake` leaves the cells unbaked: the caller runs `bakeStep` until it returns true (the radar bakes a big dungeon in
   * time slices). A layer is not meant to be drawn before that; without `deferBake` the constructor bakes everything.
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
    this.gx0 = Math.floor(map.minX / BUCKET);
    this.gy0 = Math.floor(map.minY / BUCKET);
    this.cols = Math.max(1, Math.floor(map.maxX / BUCKET) - this.gx0 + 1);
    this.rows = Math.max(1, Math.floor(map.maxY / BUCKET) - this.gy0 + 1);
    this.buckets = Array.from({ length: this.cols * this.rows }, () => []);
    this.cellIter = map.cells.values();
    if (!deferBake) this.bakeStep(() => Infinity);
  }

  /**
   * Bakes cells (Path2D geometry and bucket entry) until none is left or `timeRemaining()` falls to SLICE_MIN_REMAINING_MS,
   * at least one per call, so a call overruns its budget by at most one cell. True when every cell is baked.
   */
  bakeStep(timeRemaining: () => number): boolean {
    const it = this.cellIter;
    if (!it) return true;
    for (;;) {
      const n = it.next();
      if (n.done) { this.cellIter = null; return true; }
      const cell = n.value;
      const e = this.bake(cell, this.makePath, this.layerSlot.get(cell.layer)!);
      const bx0 = Math.floor(cell.minX / BUCKET) - this.gx0; const bx1 = Math.floor(cell.maxX / BUCKET) - this.gx0;
      const by0 = Math.floor(cell.minY / BUCKET) - this.gy0; const by1 = Math.floor(cell.maxY / BUCKET) - this.gy0;
      for (let by = by0; by <= by1; by++) for (let bx = bx0; bx <= bx1; bx++) this.buckets[by * this.cols + bx]!.push(e);
      if (timeRemaining() <= SLICE_MIN_REMAINING_MS) return false;
    }
  }

  private bake(cell: DungeonMapCell, makePath: () => Path2DLike, slot: number): Entry {
    const e: Entry = {
      cell, slot, ground: null, stairs: null, walls: null, thin: null,
      cx: (cell.minX + cell.maxX) / 2, cy: (cell.minY + cell.maxY) / 2,
      r: Math.hypot(cell.maxX - cell.minX, cell.maxY - cell.minY) / 2, stamp: 0,
    };
    for (const p of cell.polys) {
      const pts = p.pts;
      if (p.kind === 'floor' || p.kind === 'stairs') {
        const path = p.kind === 'floor' ? (e.ground ??= makePath()) : (e.stairs ??= makePath());
        for (let i = 0; i < pts.length; i += 2) { if (i === 0) path.moveTo(pts[0]!, pts[1]!); else path.lineTo(pts[i]!, pts[i + 1]!); }
        path.closePath();
      } else {
        const path = p.kind === 'wall' ? (e.walls ??= makePath()) : (e.thin ??= makePath());
        path.moveTo(pts[p.a]!, pts[p.a + 1]!);
        path.lineTo(pts[p.b]!, pts[p.b + 1]!);
      }
    }
    return e;
  }

  /**
   * Draws the map for `view`; the caller's transform, styles and line width come back exactly (the draw is
   * wrapped in save / restore, and touches nothing when no cell is in view). Returns the number of cells
   * drawn (those in view on a shown layer).
   */
  draw(ctx: CanvasRenderingContext2D, view: DungeonRadarView): number {
    const { px, py, pz, headingRad, ppm, half, dpr } = view;
    const stamp = ++this.frame;
    const cos = Math.cos(headingRad); const sin = Math.sin(headingRad);
    const reachM = half / ppm; // the square's half side, metres
    const circle = reachM * Math.SQRT2; // its bounding circle: any heading
    const slotCount = this.layerList.length;
    for (let i = 0; i < slotCount; i++) this.visible[i]!.length = 0;
    // Hidden layers are never collected.
    if (pz !== this.lastPz) this.retint(pz);
    const shown = this.shown;

    // Buckets the bounding circle touches.
    const bx0 = Math.max(0, Math.floor((px - circle) / BUCKET) - this.gx0);
    const bx1 = Math.min(this.cols - 1, Math.floor((px + circle) / BUCKET) - this.gx0);
    const by0 = Math.max(0, Math.floor((py - circle) / BUCKET) - this.gy0);
    const by1 = Math.min(this.rows - 1, Math.floor((py + circle) / BUCKET) - this.gy0);
    let examined = 0; let drawn = 0;
    for (let by = by0; by <= by1; by++) {
      for (let bx = bx0; bx <= bx1; bx++) {
        const list = this.buckets[by * this.cols + bx]!;
        for (let i = 0; i < list.length; i++) {
          const e = list[i]!;
          if (e.stamp === stamp) continue;
          e.stamp = stamp;
          examined++;
          const slot = e.slot;
          if (!shown[slot]) continue;
          // The cell's bounding circle against the view square in the player's frame (north up: screen x is
          // east-ish, screen y south-ish; |rx|, |rz| bound it for any heading).
          const dx = e.cx - px; const dy = e.cy - py;
          const rx = dx * cos - dy * sin;
          const rz = -dx * sin - dy * cos;
          if (Math.abs(rx) > reachM + e.r || Math.abs(rz) > reachM + e.r) continue;
          this.visible[slot]!.push(e);
          drawn++;
        }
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
      for (let i = 0; i < list.length; i++) { const p = list[i]!.ground; if (p) ctx.fill(p as unknown as Path2D); }
      ctx.fillStyle = this.stairsCss[slot]!;
      for (let i = 0; i < list.length; i++) { const p = list[i]!.stairs; if (p) ctx.fill(p as unknown as Path2D); }
      ctx.strokeStyle = this.wallCss[slot]!; // full and thin walls share a colour
      ctx.lineWidth = thinW;
      for (let i = 0; i < list.length; i++) { const p = list[i]!.thin; if (p) ctx.stroke(p as unknown as Path2D); }
      ctx.lineWidth = wallW;
      for (let i = 0; i < list.length; i++) { const p = list[i]!.walls; if (p) ctx.stroke(p as unknown as Path2D); }
    }
    ctx.restore();
    return drawn;
  }

  /** Per layer slot: whether `layerTint` shows it at draw z `z`, and its three colours (strings built here, not per frame). */
  private retint(z: number): void {
    this.lastPz = z;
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
