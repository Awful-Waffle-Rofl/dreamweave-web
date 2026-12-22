/**
 * The distance anchor: one shared, character-anchored point that distance rules measure from, so a rule's answer does not flicker as the camera swings
 * or as the character steps over a landblock line. Pure, three-free and allocation-free per call (no object, array or closure is created in `update`,
 * `band` or `levelWithBand`); nothing consumes it yet.
 *
 * Coordinates are the renderer's world coordinates as the terrain streamer reads them: block x = floor(worldX / 192), block y = floor(worldZ / 192)
 * (`TerrainManager.worldToBlock` without the 8-bit mask). Positions are whole-metre-scale f64 numbers; nothing here is Float32.
 */

/** The side of a landblock, metres. */
export const ANCHOR_BLOCK_M = 192;
/** How far inside another landblock the character must be before the anchor block follows (metres, per axis). */
export const ANCHOR_HYSTERESIS_M = 48;
/** A jump of more than this many blocks (Chebyshev) is a teleport: the anchor resets at once and the epoch advances. */
export const ANCHOR_TELEPORT_BLOCKS = 2;

/** What a reader sees of an anchor. */
export interface DistanceAnchorView {
  /** False until the first `update` placed the anchor. */
  readonly placed: boolean;
  /** The anchor landblock, x and y (the y is the world z axis). */
  readonly bx: number;
  readonly by: number;
  /** Advances on the first placement and on every teleport reset; a consumer that caches per-anchor state drops it when this changes. */
  readonly epoch: number;
  /** The anchor position: the CENTRE of the anchor block, [x, 0, z] (horizontal only; y is 0). Stable while the anchor block is. Reused: copy, do not keep. */
  readonly pos: Float64Array;
  /** The anchor block as an int pair [bx, by]. Reused: copy, do not keep. */
  readonly block: Int32Array;
}

/**
 * A Schmitt trigger per axis on the landblock grid. The anchor block follows the character only once the character is more than `h` metres inside
 * another block (measured from the edge nearest the anchor), so walking back and forth over a block line moves it at most once. Two or more blocks
 * away it follows at once (the character already crossed a whole block); more than 2 blocks away is a teleport.
 */
export class BlockAnchor implements DistanceAnchorView {
  placed = false;
  bx = 0;
  by = 0;
  epoch = 0;
  /** Count of block moves that were not placements or resets (a test reads it; consumers use `epoch` and the block). */
  moves = 0;
  readonly pos = new Float64Array(3);
  readonly block = new Int32Array(2);
  private readonly h: number;

  constructor(h: number = ANCHOR_HYSTERESIS_M) { this.h = h; }

  /** Feed the character's world position once per frame. A non-finite position is ignored. */
  update(px: number, pz: number): void {
    if (!(Number.isFinite(px) && Number.isFinite(pz))) return;
    const tx = Math.floor(px / ANCHOR_BLOCK_M);
    const ty = Math.floor(pz / ANCHOR_BLOCK_M);
    if (!this.placed) { this.set(tx, ty); this.placed = true; this.epoch++; return; }
    const dx = tx - this.bx, dy = ty - this.by;
    const ax = dx < 0 ? -dx : dx, ay = dy < 0 ? -dy : dy;
    if (ax > ANCHOR_TELEPORT_BLOCKS || ay > ANCHOR_TELEPORT_BLOCKS) { this.set(tx, ty); this.epoch++; return; }
    const nx = this.axis(this.bx, tx, px), ny = this.axis(this.by, ty, pz);
    if (nx !== this.bx || ny !== this.by) { this.set(nx, ny); this.moves++; }
  }

  /** One axis: the block the anchor should have, given its block `cur`, the character's block `t` and coordinate `p`. */
  private axis(cur: number, t: number, p: number): number {
    if (t === cur) return cur;
    const d = t - cur;
    if (d > 1 || d < -1) return t;
    const depth = d > 0 ? p - t * ANCHOR_BLOCK_M : (t + 1) * ANCHOR_BLOCK_M - p;
    return depth > this.h ? t : cur;
  }

  private set(bx: number, by: number): void {
    this.bx = bx; this.by = by;
    this.block[0] = bx; this.block[1] = by;
    this.pos[0] = (bx + 0.5) * ANCHOR_BLOCK_M; this.pos[1] = 0; this.pos[2] = (by + 0.5) * ANCHOR_BLOCK_M;
  }
}

/** The shared anchor the host writes once per frame and the frame input reads. */
export const distanceAnchor = new BlockAnchor();

/** A two-threshold switch: in at `d <= rIn`, out at `d > rOut`, otherwise keeps `prevIn`. Needs `rIn <= rOut`. */
export function band(prevIn: boolean, d: number, rIn: number, rOut: number): boolean {
  if (d <= rIn) return true;
  if (d > rOut) return false;
  return prevIn;
}

/**
 * The level for distance `d`, `thresholds` ascending (level i covers [thresholds[i-1], thresholds[i]), so there are thresholds.length + 1 levels, 0 nearest).
 * Keeps `prevLevel` unless `d` is MORE than `h` past the boundary toward another level; then it moves, as far as `d` is past each boundary by more than `h`.
 * `prevLevel` outside the range is clamped; a NaN `d` keeps the (clamped) previous level.
 */
export function levelWithBand(prevLevel: number, d: number, thresholds: ArrayLike<number>, h: number): number {
  const n = thresholds.length;
  let lvl = prevLevel < 0 ? 0 : prevLevel > n ? n : prevLevel;
  while (lvl < n && d > thresholds[lvl] + h) lvl++;
  while (lvl > 0 && d < thresholds[lvl - 1] - h) lvl--;
  return lvl;
}
