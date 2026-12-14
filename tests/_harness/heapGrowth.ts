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

/** Calls per measurement window, and the most extra warm-up calls the adaptive warm-up may spend. */
const WINDOW = 2000;
const WARMUP_CAP = 4_000_000;
/** Windows that must agree, and how closely (bytes): the probe's own two heap reads cost about 2.5 KB. */
const AGREE_WINDOWS = 3;
const AGREE_BYTES = 8192;

/**
 * Bytes the heap GREW by across `frames` calls of `step`, summed over 2000-call windows (a window with a scavenge reads as a drop and is skipped: a lower bound).
 *
 * The warm-up is 300000 calls and then ADAPTIVE: windows run until three consecutive ones that did not scavenge agree within 8 KB, so the measurement starts only once
 * the step's allocation has settled. A fixed call count assumed the optimising compile had landed by then, and on a loaded CI runner it had not (the compile runs on a
 * background thread): unoptimised code boxes every double intermediate, and a pick probe read 406 MB against a 1 MB limit there while it read about 0 alone. A step that
 * really allocates per call settles at its own (high) level and is measured as before; the cap stops a step that never settles.
 */
export function heapGrowthBytes(step: () => void, frames: number): number {
  // Warm up first: before V8 optimises a function, its float intermediates are boxed (a HeapNumber each), which reads as an allocation.
  for (let i = 0; i < 300000; i++) step();
  let recent: number[] = [];
  let lastW = v8.getHeapStatistics().used_heap_size;
  for (let spent = 0; spent < WARMUP_CAP; spent += WINDOW) {
    for (let i = 0; i < WINDOW; i++) step();
    const nowW = v8.getHeapStatistics().used_heap_size;
    const d = nowW - lastW;
    lastW = nowW;
    if (d < 0) { recent = []; continue; } // a scavenge inside the window: no reading
    recent.push(d);
    if (recent.length > AGREE_WINDOWS) recent.shift();
    if (recent.length === AGREE_WINDOWS && Math.max(...recent) - Math.min(...recent) <= AGREE_BYTES) break;
  }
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
