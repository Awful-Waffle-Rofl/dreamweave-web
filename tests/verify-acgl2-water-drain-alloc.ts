/**
 * What the water op queue costs WHILE DRAINING (the other water alloc tests measure only the idle steady state, where `drain` returns at once). The queue's own work per op is `addBlock` ->
 * `enqueue` (the op object, the map entry, the array slot) -> `unit()` -> the field call. The field's ingest is not the queue's and allocates ~8 KB per block (measured while writing this test: a
 * bare WaterField `addBlock` + `settle` costs thousands of bytes), which would bury the queue's few dozen bytes, so the field's three entry points are stubbed to no-ops on this instance and
 * what is left is the queue. The golden is the PRE-CHANGE queue (WaterSystem at ed0a3af98: a `known` map, an op pushed per call, a head index), modelled below line for line and driven by the same loop, so the test says what the new queue costs beyond what the old one already did. A control that adds a known ~330 bytes per op shows the probe sees allocation.
 *
 * Its own file on purpose, like the other alloc tests: young-generation deltas in a shared worker carry the allocations of whatever ran before. Chunks are small and the MEDIAN chunk is taken,
 * because a scavenge inside a chunk makes its delta wrong (negative or short) and a median ignores a few of those.
 */
import { getHeapSpaceStatistics } from 'node:v8';
import { describe, expect, it } from 'vitest';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.js';
import { idOf } from '../packages/acgl2/src/water/WaterField.js';
import { WaterSystem } from '../packages/acgl2/src/water/WaterSystem.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

/** The queue as it was before coalescing (WaterSystem.addBlock / removeBlock / unit at ed0a3af98), with the field call stubbed. */
class OldQueue {
  private readonly known = new Map<number, ArrayLike<number>>();
  private queue: Array<{ readonly kind: 'add' | 'remove'; readonly id: number; readonly terrain?: ArrayLike<number> }> = [];
  private queueHead = 0;
  applied = 0;
  addBlock(landblockId: number, terrain: ArrayLike<number>): void {
    const id = idOf((landblockId >>> 24) & 0xff, (landblockId >>> 16) & 0xff);
    this.known.set(id, terrain);
    this.queue.push({ kind: 'add', id, terrain });
  }
  removeBlock(landblockId: number): void {
    const id = idOf((landblockId >>> 24) & 0xff, (landblockId >>> 16) & 0xff);
    if (!this.known.delete(id)) return;
    this.queue.push({ kind: 'remove', id });
  }
  drainAll(): void {
    while (this.queueHead < this.queue.length) {
      this.queueHead++;
      if (this.queueHead === this.queue.length) { this.queue.length = 0; this.queueHead = 0; }
      this.applied++;
    }
  }
}

describe('the water op queue allocates a bounded few objects per op while draining', () => {
  it('a replace-add and a remove-add drained at once cost no more than the pre-change queue plus 64 bytes per iteration; a control that adds ~330 bytes per op is seen', () => {
    const fake = createFakeGl();
    const sys = new WaterSystem(fake.gl, new GlStateCache(fake.gl), () => 0, 1e9);
    const f = sys.field as unknown as { addBlock: () => void; removeBlock: () => void; step: () => boolean };
    let ingests = 0;
    f.addBlock = () => { ingests++; }; f.removeBlock = () => { ingests++; }; f.step = () => false;
    const ids = Array.from({ length: 144 }, (_, i) => idOf(10 + (i % 12), 10 + Math.floor(i / 12)));
    const terrain = new Array(81).fill(0);
    for (const id of ids) sys.addBlock(id, terrain);
    sys.drainAll();

    const old = new OldQueue();
    for (const id of ids) old.addBlock(id, terrain);
    old.drainAll();
    let k = 0, keep: unknown = null;
    const runSys = (n: number): void => { for (let i = 0; i < n; i++) { const id = ids[k++ % ids.length]; if (k % 3 === 0) sys.removeBlock(id); sys.addBlock(id, terrain); sys.drainAll(); } };
    const runOld = (n: number): void => { for (let i = 0; i < n; i++) { const id = ids[k++ % ids.length]; if (k % 3 === 0) old.removeBlock(id); old.addBlock(id, terrain); old.drainAll(); } };
    const runCtl = (n: number): void => { for (let i = 0; i < n; i++) { const id = ids[k++ % ids.length]; if (k % 3 === 0) sys.removeBlock(id); sys.addBlock(id, terrain); sys.drainAll(); keep = new Array(40).fill(i); } };
    const runNone = (n: number): void => { for (let i = 0; i < n; i++) { k++; } };
    const OPS = 2000, CHUNKS = 15;
    for (let w = 0; w < 6; w++) { runSys(OPS); runOld(OPS); runCtl(OPS); runNone(OPS); } // warm up the JIT
    const before = ingests;
    runSys(OPS);
    expect(ingests - before).toBeGreaterThanOrEqual(OPS); // every op reached the field call: the loop drains what it queues
    const young = (): number => getHeapSpaceStatistics().find((x) => x.space_name === 'new_space')!.space_used_size;
    const chunk = (fn: (n: number) => void): number => { const b = young(); fn(OPS); return young() - b; };
    const med = (xs: number[]): number => { const v = xs.filter((x) => x >= 0).sort((a, b) => a - b); return v[Math.floor(v.length / 2)] / OPS; };
    const d: { none: number[]; sys: number[]; old: number[]; ctl: number[] } = { none: [], sys: [], old: [], ctl: [] };
    for (let c = 0; c < CHUNKS; c++) { d.none.push(chunk(runNone)); d.sys.push(chunk(runSys)); d.old.push(chunk(runOld)); d.ctl.push(chunk(runCtl)); }
    void keep;
    const perNone = med(d.none), perSys = med(d.sys), perOld = med(d.old), perCtl = med(d.ctl);
    console.log(`water queue alloc per op while draining: empty loop ${perNone.toFixed(0)} B, pre-change queue ${perOld.toFixed(0)} B, queue ${perSys.toFixed(0)} B, control ${perCtl.toFixed(0)} B`);
    expect(perSys - perOld).toBeLessThan(64);
    expect(perOld - perNone).toBeGreaterThan(8); // the model allocates (its op objects): the golden is not an empty loop
    expect(perCtl - perSys).toBeGreaterThan(250);
  });
});
