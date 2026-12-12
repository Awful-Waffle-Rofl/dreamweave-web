/**
 * A heap-growth probe for "allocates nothing per call" tests of pure functions (the allocation-free Into forms of
 * @ac/world-geom). It reads V8's used heap, so it sees every allocation (arrays, objects, boxed floats), unlike
 * allocCounter.ts, which counts three.js math objects only. Pair a probe of the function under test with a positive
 * control that allocates one 16-element array per call: the control must read well above zero, or the probe is blind.
 *
 * Not yet shared with tests/verify-rend-per-frame-allocations.ts, which keeps its own private `heapGrowthBytes` (same window
 * scheme, but no warm-up and no min-of-3, and its limits are calibrated to that: 8 B/frame over 40000 frames). Moving it here
 * changes what its numbers mean, so it needs a re-measure; keep the two window schemes in step until then.
 */
import * as v8 from 'node:v8';

/** Bytes the heap GREW by across `frames` calls of `step`, summed over 2000-call windows (a window with a scavenge reads as a drop and is skipped: a lower bound). */
export function heapGrowthBytes(step: () => void, frames: number): number {
  // Warm up first: before V8 optimises a function, its float intermediates are boxed (a HeapNumber each), which reads as an allocation.
  for (let i = 0; i < 300000; i++) step();
  let growth = 0;
  let last = v8.getHeapStatistics().used_heap_size;
  for (let i = 1; i <= frames; i++) {
    step();
    if (i % 2000 === 0) {
      const now = v8.getHeapStatistics().used_heap_size;
      if (now > last) growth += now - last;
      last = now;
    }
  }
  return growth;
}

/** The smallest of three probe runs: a collection or a probe-side allocation inflates one run, a per-call allocation inflates all three. */
export const leastGrowth = (step: () => void, frames: number): number =>
  Math.min(heapGrowthBytes(step, frames), heapGrowthBytes(step, frames), heapGrowthBytes(step, frames));
