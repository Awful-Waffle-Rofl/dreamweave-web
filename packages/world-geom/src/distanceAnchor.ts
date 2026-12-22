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
  /** False until the first `update` placed the anchor, and again after `reset`. */
  readonly placed: boolean;
  /** The anchor landblock, x and y (the y is the world z axis). In a dungeon the host feeds the stream-offset frame (as the terrain streamer reads it), so these are not global landblock ids. */
  readonly bx: number;
  readonly by: number;
  /** Advances on the first placement, on every teleport reset and on `reset`; a consumer that caches per-anchor state drops it when this changes. */
  readonly epoch: number;
  /** True while a mode that follows the camera (Map View) is on: readers treat the anchor as absent. The anchor itself keeps tracking. */
  readonly suspended: boolean;
  /** The anchor position: the CENTRE of the anchor block, [x, 0, z] (horizontal only; y is 0). Stable while the anchor block is. Reused: copy, do not keep. */
  readonly pos: Float64Array;
  /** The anchor block as an int pair [bx, by]. Reused: copy, do not keep. */
  readonly block: Int32Array;
  /** The character position as of the last update, [x, feet y, z]: exact, it moves every frame (unlike `pos`). Reused: copy, do not keep. */
  readonly char: Float64Array;
}

/**
 * A Schmitt trigger per axis on the landblock grid. The anchor block follows the character only once the character is more than `h` metres inside
 * another block (measured from the edge nearest the anchor), so walking back and forth over a block line moves it at most once. Two or more blocks
 * away it follows at once (the character already crossed a whole block); more than 2 blocks away is a teleport.
 */
export class BlockAnchor implements DistanceAnchorView {
  private _placed = false;
  private _bx = 0;
  private _by = 0;
  private _epoch = 0;
  private _moves = 0;
  /** Set by the host while Map View is on (`stepDistanceAnchor`); a reader that honours it sees no anchor. Tracking goes on, so closing the view needs no epoch bump unless the character teleported meanwhile. */
  suspended = false;
  readonly pos = new Float64Array(3);
  readonly block = new Int32Array(2);
  readonly char = new Float64Array(3);
  private readonly h: number;

  constructor(h: number = ANCHOR_HYSTERESIS_M) { this.h = h; }

  get placed(): boolean { return this._placed; }
  get bx(): number { return this._bx; }
  get by(): number { return this._by; }
  get epoch(): number { return this._epoch; }
  /** Count of block moves that were not placements or resets (a test reads it; consumers use `epoch` and the block). */
  get moves(): number { return this._moves; }

  /** Feed the character's world position once per frame (`feetY` is its feet height). A non-finite position is ignored. */
  update(px: number, pz: number, feetY = 0): void {
    if (!(Number.isFinite(px) && Number.isFinite(pz))) return;
    this.char[0] = px; this.char[1] = Number.isFinite(feetY) ? feetY : 0; this.char[2] = pz;
    const tx = Math.floor(px / ANCHOR_BLOCK_M);
    const ty = Math.floor(pz / ANCHOR_BLOCK_M);
    if (!this._placed) { this.set(tx, ty); this._placed = true; this._epoch++; return; }
    const dx = tx - this._bx, dy = ty - this._by;
    const ax = dx < 0 ? -dx : dx, ay = dy < 0 ? -dy : dy;
    if (ax > ANCHOR_TELEPORT_BLOCKS || ay > ANCHOR_TELEPORT_BLOCKS) { this.set(tx, ty); this._epoch++; return; }
    const nx = this.axis(this._bx, tx, px), ny = this.axis(this._by, ty, pz);
    if (nx !== this._bx || ny !== this._by) { this.set(nx, ny); this._moves++; }
  }

  /** Back to unplaced (logout, teardown): readers fall back to the camera, and the next placement is a new epoch. A reset of an unplaced anchor changes nothing. */
  reset(): void {
    if (!this._placed) return;
    this._placed = false;
    this._epoch++;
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
    this._bx = bx; this._by = by;
    this.block[0] = bx; this.block[1] = by;
    this.pos[0] = (bx + 0.5) * ANCHOR_BLOCK_M; this.pos[1] = 0; this.pos[2] = (by + 0.5) * ANCHOR_BLOCK_M;
  }
}

/** What the host knows each frame. */
export interface AnchorStepInput {
  /** The world is up (false at the pre-world screens and after logout). */
  gameStarted: boolean;
  /** Map View is on: the view follows the camera, so readers get no anchor. */
  mapView: boolean;
  x: number;
  feetY: number;
  z: number;
}

/**
 * The host's once-per-frame step, before the terrain streams: with the world down the anchor is reset (readers fall back to the camera); otherwise the
 * suspension follows Map View and the anchor tracks the character, so a Map View that closes again restores the anchor without an epoch bump unless the
 * character moved more than 2 blocks meanwhile.
 */
export function stepDistanceAnchor(anchor: BlockAnchor, s: AnchorStepInput): void {
  if (!s.gameStarted) { anchor.suspended = false; anchor.reset(); return; }
  anchor.suspended = s.mapView;
  anchor.update(s.x, s.z, s.feetY);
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
 * `prevLevel` outside the range is clamped and a fractional one rounded; a NaN `prevLevel` means no history (the plain rule, a distance equal to a threshold taking the farther level);
 * a NaN `d` keeps the (clamped) previous level.
 */
export function levelWithBand(prevLevel: number, d: number, thresholds: ArrayLike<number>, h: number): number {
  const n = thresholds.length;
  let lvl = prevLevel !== prevLevel ? -1 : prevLevel < 0 ? 0 : prevLevel > n ? n : Math.round(prevLevel); // NaN: start from the raw level below
  if (lvl < 0) {
    lvl = 0;
    while (lvl < n && d >= thresholds[lvl]) lvl++; // no history: the plain threshold rule
    return lvl;
  }
  while (lvl < n && d > thresholds[lvl] + h) lvl++;
  while (lvl > 0 && d < thresholds[lvl - 1] - h) lvl--;
  return lvl;
}
