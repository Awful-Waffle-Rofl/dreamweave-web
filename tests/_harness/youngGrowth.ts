/**
 * SUPERSEDED for new tests by tests/_harness/allocProbe.ts (bytes per frame, GC windows discarded, explicit noise floor, positive control). This probe reads
 * unreliably: a window that scavenged reads low or negative and the windowed sum is only a lower bound that moves with the GC schedule.
 *
 * Allocation probe for the per-frame paths of @ac/acgl2: growth of V8's young generation across a loop. A scavenge empties the space, so one
 * reading over a long loop that allocates a lot can read near zero (measured: a 64 B allocation per refile went unseen). The loop is therefore
 * measured in short windows and only the windows that grew are summed (a lower bound, the scheme of heapGrowth.ts): a loop that allocates in
 * every iteration grows nearly every window, while an allocation-free one grows none beyond the probe's own few KB per reading.
 * Every test that asserts "no allocation" pairs it with a positive control measured the same way, so a probe that has gone blind fails instead of passing.
 */
import { getHeapSpaceStatistics } from 'node:v8';

const young = (): number => getHeapSpaceStatistics().find((x) => x.space_name === 'new_space')!.space_used_size;

/** Bytes the young generation grew while `step` ran `iterations` times, summed over windows of `window` calls that did not hit a scavenge. */
export function youngGrowth(step: () => void, iterations: number, window = 500): number {
  let growth = 0;
  let last = young();
  for (let i = 1; i <= iterations; i++) {
    step();
    if (i % window === 0) {
      const now = young();
      if (now > last) growth += now - last;
      last = now;
    }
  }
  return growth;
}

/** The positive control: one small typed array per iteration (at least 16 bytes each). Returns the growth measured over 20000 iterations. */
export function controlGrowth(iterations = 20_000): number {
  let keep: Float64Array | null = null;
  const d = youngGrowth(() => { keep = new Float64Array(4); }, iterations);
  void keep;
  return d;
}
