/**
 * Self-test of the adaptive warm-up in tests/_harness/heapGrowth.ts: a step that allocates until a late "compile" (call 1M) and then stops must read about zero,
 * because the warm-up waits for the step to go QUIET (a steady 16 B a call is not quiet); a step that keeps allocating 8 B a call for ever must still read far
 * above the 1 MB limit the allocation tests use, and must finish (the warm-up is capped).
 */
import { describe, expect, it } from 'vitest';
import { heapGrowthBytes } from './_harness/heapGrowth.js';

const sink = globalThis as { __heapGrowthSink?: unknown };

describe('heapGrowthBytes warm-up', () => {
  it('a step that allocates 16 B a call until call 1,000,000 and then stops reads about zero', () => {
    let n = 0;
    const step = (): void => { n++; if (n < 1_000_000) sink.__heapGrowthSink = { a: n }; };
    const grew = heapGrowthBytes(step, 200000);
    expect(n).toBeGreaterThan(1_000_000 + 200000 - 1); // the window was measured after the step went quiet
    expect(grew).toBeLessThan(100_000);
  }, 120_000);

  it('a steady 8 B a call (an object on every second call) still reads above the 1 MB limit, and the warm-up ends', () => {
    let n = 0;
    const step = (): void => { n++; if ((n & 1) === 0) sink.__heapGrowthSink = { a: n }; };
    const grew = heapGrowthBytes(step, 200000);
    expect(grew).toBeGreaterThan(1_048_576);
  }, 120_000);

  it('a step that allocates nothing is measured at about zero', () => {
    let x = 0;
    const step = (): void => { x = (x + 1) & 1023; };
    expect(heapGrowthBytes(step, 200000)).toBeLessThan(100_000);
  }, 120_000);
});
