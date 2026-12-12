/**
 * Allocation probe for the per-frame paths of @ac/acgl2: growth of V8's young generation across a loop. A scavenge inside the loop shrinks the
 * space (a negative delta), so a measurement is repeated up to six times. The probe itself allocates a few KB per reading, so a loop must be long
 * enough (20000 iterations) that even one 16-byte allocation per iteration (320 KB) is far above the threshold. Every test that asserts "no
 * allocation" pairs it with `proveProbeSeesAllocation`, so a probe that has gone blind fails instead of passing.
 */
import { getHeapSpaceStatistics } from 'node:v8';

const young = (): number => getHeapSpaceStatistics().find((x) => x.space_name === 'new_space')!.space_used_size;

/** Bytes the young generation grew while `fn` ran (-1 if every attempt hit a scavenge). */
export function youngGrowth(fn: () => void): number {
  let d = -1;
  for (let k = 0; k < 6 && d < 0; k++) { const before = young(); fn(); d = young() - before; }
  return d;
}

/**
 * The positive control: a loop that allocates one small typed array per iteration (at least 16 bytes each, so 320 KB per 20000 iterations; measured
 * 0.6 to 1.3 MB). A scavenge part-way through a reading can cut it, so the best of three readings is returned.
 */
export function controlGrowth(iterations = 20_000): number {
  let keep: Float64Array | null = null;
  let best = -1;
  for (let k = 0; k < 3; k++) best = Math.max(best, youngGrowth(() => { for (let i = 0; i < iterations; i++) keep = new Float64Array(4); }));
  void keep;
  return best;
}
