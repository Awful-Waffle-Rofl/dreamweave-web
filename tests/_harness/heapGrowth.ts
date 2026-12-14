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
const WARMUP_CAP = 1_000_000;
/** Windows that must agree, and how small their growth must be (bytes): the probe's own two heap reads cost about 2.5 KB. */
const AGREE_WINDOWS = 3;
const AGREE_BYTES = 8192;

/**
 * Bytes the heap GREW by across `frames` calls of `step`, summed over 2000-call windows (a window with a scavenge reads as a drop and is skipped: a lower bound).
 *
 * The warm-up is 300000 calls and then ADAPTIVE: windows run until three consecutive ones that did not scavenge ALL read under 8 KB, i.e. the step has gone quiet,
 * or until 1M more calls have run. A fixed call count assumed the optimising compile had landed by then, and on a loaded CI runner it may not have (the compile
 * runs on a background thread): unoptimised code boxes every double intermediate. The exit is deliberately "quiet", not "steady": a step that boxes 16 B a call
 * until its compile lands is steady (about 32 KB a window) well before it goes quiet, and must keep warming. A step that really allocates per call never goes
 * quiet, so it spends the cap and is then measured as before (it reads high); the cap bounds the time a never-quiet step costs.
 */
export function heapGrowthBytes(step: () => void, frames: number): number {
  // Warm up first: before V8 optimises a function, its float intermediates are boxed (a HeapNumber each), which reads as an allocation.
  for (let i = 0; i < 300000; i++) step();
  let quiet = 0;
  let lastW = v8.getHeapStatistics().used_heap_size;
  for (let spent = 0; spent < WARMUP_CAP && quiet < AGREE_WINDOWS; spent += WINDOW) {
    for (let i = 0; i < WINDOW; i++) step();
    const nowW = v8.getHeapStatistics().used_heap_size;
    const d = nowW - lastW;
    lastW = nowW;
    if (d < 0) { quiet = 0; continue; } // a scavenge inside the window: no reading
    quiet = d <= AGREE_BYTES ? quiet + 1 : 0;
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
