/**
 * Where particle alpha record `r` (sort key `keys[r]`) goes in the world alpha list `[from, count)`: the split `at` in [from, count] minimising the records before
 * it that are nearer than the particle plus the records after it that are farther (`wk` = `World.alphaKey`, parallel to the list). Ties take the larger `at`, so a world
 * record of an equal key draws first. The key is compared as f32, as the world stores it. O(end - from), no allocation: used once per particle record per frame. `end` (default `count`) bounds the scan: every record at or after `end` is nearer than the
 * particle, so moving the split past `end` only adds inversions and the answer is never beyond it (`ParticleSplitter.split` passes the exact bound).
 */
export function particleSplit(r: number, from: number, count: number, keys: Float64Array, wk: Float32Array, end = count): number {
  const key = Math.fround(keys[r]);
  let cost = 0;
  for (let j = from; j < end; j++) if (wk[j] > key) cost++;
  let best = cost, at = from;
  for (let j = from; j < end; j++) {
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
 * The answers are the same as `particleSplit`'s, ties included (an equal key always takes the scan). A scan covers only `[from, last world record at least as far as the particle]`,
 * and the last answer is remembered (`memoKey`): one emitter's records share a key, and the record that ends a run is the first of the next. The scratch arrays grow only when the world list does.
 */
export class ParticleSplitter {
  private sufMin = new Float32Array(1024);
  private sufMax = new Float32Array(1024);
  /** Full scans since the last `prepare` (diagnostics and tests: the degenerate frame must read 0). */
  scans = 0;
  /** Elements the scans read since the last `prepare` (both passes): what the bound saves shows here, next to `scans`. */
  scanned = 0;
  /** `split` calls answered from the memo since the last `prepare`. */
  memoHits = 0;
  // The last answer: the records of one emitter share a key and the boundary record of one run is the first of the next, both asked with an unchanged `from`.
  private memoKey = NaN;
  private memoFrom = -1;
  private memoAt = 0;

  prepare(wk: Float32Array, count: number): void {
    if (this.sufMin.length < count + 1) { const n = Math.max(count + 1, this.sufMin.length * 2); this.sufMin = new Float32Array(n); this.sufMax = new Float32Array(n); }
    const mn = this.sufMin, mx = this.sufMax;
    mn[count] = Infinity; mx[count] = -Infinity;
    for (let j = count - 1; j >= 0; j--) {
      const v = wk[j];
      mn[j] = v < mn[j + 1] ? v : mn[j + 1];
      mx[j] = v > mx[j + 1] ? v : mx[j + 1];
    }
    this.scans = 0; this.scanned = 0; this.memoHits = 0;
    this.memoKey = NaN; this.memoFrom = -1;
  }

  split(r: number, from: number, count: number, keys: Float64Array, wk: Float32Array): number {
    const key = Math.fround(keys[r]);
    if (key === this.memoKey && from === this.memoFrom) { this.memoHits++; return this.memoAt; }
    let at: number;
    if (key > this.sufMax[from]) at = from;
    else if (key < this.sufMin[from]) at = count;
    else {
      // The last world record that is at least as far as the particle: past it every record is nearer, so the split is never beyond it + 1 (the scan stops there).
      // `sufMax` is non-increasing in j, so that record is found by bisection; `sufMax[from] >= key` here.
      const mx = this.sufMax;
      let lo = from, hi = count - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (mx[mid] >= key) lo = mid; else hi = mid - 1; }
      const end = lo + 1;
      this.scans++;
      this.scanned += 2 * (end - from);
      at = particleSplit(r, from, count, keys, wk, end);
    }
    this.memoKey = key; this.memoFrom = from; this.memoAt = at;
    return at;
  }
}
