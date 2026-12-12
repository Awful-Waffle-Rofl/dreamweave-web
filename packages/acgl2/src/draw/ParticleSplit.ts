/**
 * Where particle alpha record `r` (sort key `keys[r]`) goes in the world alpha list `[from, count)`: the split `at` in [from, count] minimising the records before
 * it that are nearer than the particle plus the records after it that are farther (`wk` = `World.alphaKey`, parallel to the list). Ties take the larger `at`, so a world
 * record of an equal key draws first. The key is compared as f32, as the world stores it. O(count - from), no allocation: used once per particle record per frame.
 */
export function particleSplit(r: number, from: number, count: number, keys: Float64Array, wk: Float32Array): number {
  const key = Math.fround(keys[r]);
  let cost = 0;
  for (let j = from; j < count; j++) if (wk[j] > key) cost++;
  let best = cost, at = from;
  for (let j = from; j < count; j++) {
    const v = wk[j];
    if (v < key) cost++; else if (v > key) cost--;
    if (cost <= best) { best = cost; at = j + 1; }
  }
  return at;
}

/**
 * `particleSplit` with O(1) answers for the cases that make a frame degenerate. Per frame, `prepare` builds the suffix minimum and maximum of the world keys in O(n);
 * then a particle whose key is above every remaining world key (it goes at `from`) or below every one (it goes at `count`) is placed without a scan, and only a key
 * inside the remaining range falls back to the exact scan. Particle records arrive far to near, so the common frames (all far, all near, a few in between) cost O(n + R).
 * The answers are the same as `particleSplit`'s, ties included (an equal key always takes the scan). The scratch arrays grow only when the world list does.
 */
export class ParticleSplitter {
  private sufMin = new Float32Array(1024);
  private sufMax = new Float32Array(1024);
  /** Full scans since the last `prepare` (diagnostics and tests: the degenerate frame must read 0). */
  scans = 0;

  /** Extrema for the list range `[lo, count)` (default the whole list): a later `split` must start at `from >= lo`. */
  prepare(wk: Float32Array, count: number, lo = 0): void {
    if (this.sufMin.length < count + 1) { const n = Math.max(count + 1, this.sufMin.length * 2); this.sufMin = new Float32Array(n); this.sufMax = new Float32Array(n); }
    const mn = this.sufMin, mx = this.sufMax;
    mn[count] = Infinity; mx[count] = -Infinity;
    for (let j = count - 1; j >= lo; j--) {
      const v = wk[j];
      mn[j] = v < mn[j + 1] ? v : mn[j + 1];
      mx[j] = v > mx[j + 1] ? v : mx[j + 1];
    }
    this.scans = 0;
  }

  split(r: number, from: number, count: number, keys: Float64Array, wk: Float32Array): number {
    const key = Math.fround(keys[r]);
    if (key > this.sufMax[from]) return from;
    if (key < this.sufMin[from]) return count;
    this.scans++;
    return particleSplit(r, from, count, keys, wk);
  }
}
