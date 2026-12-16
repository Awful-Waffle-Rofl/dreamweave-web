/** Column-major 4x4 helpers on typed arrays (f64), allocation free. */

/** out = a * b (column-major). `out` may not alias a or b. */
export function mul4(out: Float64Array, a: ArrayLike<number>, b: ArrayLike<number>): Float64Array {
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

/** Length of column `c` (xyz) of an affine matrix: the part's scale along that axis. */
export function colLen(m: ArrayLike<number>, c: number): number {
  const o = c * 4;
  return Math.hypot(m[o], m[o + 1], m[o + 2]);
}
