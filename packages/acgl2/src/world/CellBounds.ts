/**
 * Real bounds for the landscape's 24 m cell lists (`World.cellBounds`, host switch `?cellbounds`). Per cell list (`slot * 64 + cell`) and per block, one world
 * axis box holding the cull sphere of every part filed there. `World.cullLandscape` skips a cell or block whose box is wholly outside one frustum plane: every
 * sphere in it then fails its own test, so the draw lists are the ones the walk without bounds makes. It is an EXTRA test after today's padded sphere, never a
 * replacement: that sphere also rejects cells holding a part that reaches past it, and the lists stay as they were.
 *
 * Invariant: a box holds every filed sphere at all times. Filing and posing only grow it. A part leaving a list marks it loose (it may be larger than needed),
 * and `tidy` shrinks the loose boxes of a block every `BOUND_TIDY_FRAMES`th frame. Allocates nothing after construction.
 */

/** Cell lists per block (`World`'s; a test pins the two equal). */
export const BOUND_LISTS_PER_BLOCK = 64;
const CELLS = BOUND_LISTS_PER_BLOCK;
/** Metres added to every face: covers the float32 rounding of a stored face (0.004 m steps at the far edge of the map) and of the plane arithmetic. */
export const BOUND_MARGIN = 0.01;
/** A loose block is shrunk on one frame in this many (a power of two): a creature's limb crossing a cell edge every frame then costs a re-walk rarely. */
export const BOUND_TIDY_FRAMES = 16;

export class CellBounds {
  /** x0, y0, z0, x1, y1, z1 per cell list, and per block slot. An empty box has its minimum above its maximum. */
  readonly cell: Float32Array;
  readonly block: Float32Array;
  private readonly looseCell: Uint8Array;
  /** 1 = some cell of this block is loose. */
  readonly loose: Uint8Array;

  constructor(blocks: number) {
    this.cell = new Float32Array(blocks * CELLS * 6);
    this.block = new Float32Array(blocks * 6);
    this.looseCell = new Uint8Array(blocks * CELLS);
    this.loose = new Uint8Array(blocks);
  }

  /** Every list of block `slot` is empty. */
  clearBlock(slot: number): void {
    for (let h = slot * CELLS, end = h + CELLS; h < end; h++) { empty(this.cell, h * 6); this.looseCell[h] = 0; }
    empty(this.block, slot * 6);
    this.loose[slot] = 0;
  }

  /** Part `i` is filed in list `h`, at its sphere as it is now. A sphere that is not finite makes the box hold everything (its own test passes it). */
  grow(h: number, i: number, cx: Float64Array, cy: Float64Array, cz: Float64Array, rad: Float32Array): void {
    const r = rad[i] + BOUND_MARGIN, x = cx[i], y = cy[i], z = cz[i];
    let x0 = x - r, y0 = y - r, z0 = z - r, x1 = x + r, y1 = y + r, z1 = z + r;
    const s = x + y + z + r;
    if (s - s !== 0) { x0 = y0 = z0 = -Infinity; x1 = y1 = z1 = Infinity; }
    const c = this.cell, o = h * 6;
    if (x0 < c[o]) c[o] = x0;
    if (y0 < c[o + 1]) c[o + 1] = y0;
    if (z0 < c[o + 2]) c[o + 2] = z0;
    if (x1 > c[o + 3]) c[o + 3] = x1;
    if (y1 > c[o + 4]) c[o + 4] = y1;
    if (z1 > c[o + 5]) c[o + 5] = z1;
    const b = this.block, q = (h >> 6) * 6;
    if (x0 < b[q]) b[q] = x0;
    if (y0 < b[q + 1]) b[q + 1] = y0;
    if (z0 < b[q + 2]) b[q + 2] = z0;
    if (x1 > b[q + 3]) b[q + 3] = x1;
    if (y1 > b[q + 4]) b[q + 4] = y1;
    if (z1 > b[q + 5]) b[q + 5] = z1;
  }

  /** A part left list `h`. */
  loosen(h: number): void { this.looseCell[h] = 1; this.loose[h >> 6] = 1; }

  /** Fit block `slot`'s loose cell boxes, and the block's box, to the lists as they are (`head`, `part`, `next`: `World`'s list pool). */
  tidy(slot: number, head: Int32Array, part: Int32Array, next: Int32Array, cx: Float64Array, cy: Float64Array, cz: Float64Array, rad: Float32Array): void {
    this.loose[slot] = 0;
    const c = this.cell, b = this.block, q = slot * 6;
    empty(b, q);
    for (let h = slot * CELLS, end = h + CELLS; h < end; h++) {
      const o = h * 6;
      if (this.looseCell[h] !== 0) {
        this.looseCell[h] = 0;
        empty(c, o);
        for (let n = head[h]; n >= 0; n = next[n]) this.grow(h, part[n], cx, cy, cz, rad);
      }
      for (let k = 0; k < 3; k++) {
        if (c[o + k] < b[q + k]) b[q + k] = c[o + k];
        if (c[o + 3 + k] > b[q + 3 + k]) b[q + 3 + k] = c[o + 3 + k];
      }
    }
  }
}

function empty(b: Float32Array, o: number): void {
  b[o] = Infinity; b[o + 1] = Infinity; b[o + 2] = Infinity;
  b[o + 3] = -Infinity; b[o + 4] = -Infinity; b[o + 5] = -Infinity;
}

/** True when the box at `b[o..o + 6)` is wholly outside one of the six planes of `p` (`Frustum.planes`): no sphere inside it passes `Frustum.sphereVisible`. */
export function boxOut(b: Float32Array, o: number, p: Float64Array): boolean {
  for (let k = 0; k < 24; k += 4) {
    const x = p[k], y = p[k + 1], z = p[k + 2];
    if (x * b[x >= 0 ? o + 3 : o] + y * b[y >= 0 ? o + 4 : o + 1] + z * b[z >= 0 ? o + 5 : o + 2] + p[k + 3] < 0) return true;
  }
  return false;
}
