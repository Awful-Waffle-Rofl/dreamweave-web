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
