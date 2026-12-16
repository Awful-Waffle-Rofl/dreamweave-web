/**
 * What the water op queue costs WHILE DRAINING (the other water alloc tests measure only the idle steady state, where `drain` returns at once). A block op that replaces an ingested block goes
 * through `WaterSystem.addBlock` -> queue -> `unit()` -> the field. The same ingest done straight on a WaterField is the arm with no queue, so the difference between the two is the queue's own
 * allocation per op (the op object, the map entry, the array slot), and a control arm adds a known allocation per op so the probe is seen to see.
 *
 * Its own file on purpose, like the other alloc tests: young-generation deltas in a shared worker carry the allocations of whatever ran before. Chunks are small and the MEDIAN chunk is taken,
 * because a scavenge inside a chunk makes its delta wrong (negative or short) and a median ignores a few of those.
 */
import { getHeapSpaceStatistics } from 'node:v8';
import { describe, expect, it } from 'vitest';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.js';
import { WaterField, idOf } from '../packages/acgl2/src/water/WaterField.js';
import { WaterSystem } from '../packages/acgl2/src/water/WaterSystem.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

const LAKE_BYTE = 0x11 << 2; // terrain word: the type sits in bits 2-6

describe('the water op queue allocates a bounded few objects per op while draining', () => {
  it('a replace-add drained at once costs the queue (system arm minus the bare field arm) under 160 bytes per op; a control that adds ~330 bytes per op is seen', () => {
    const fake = createFakeGl();
    const sys = new WaterSystem(fake.gl, new GlStateCache(fake.gl), () => 0, 1e9);
    const bare = new WaterField(sys.size);
    const ids = Array.from({ length: 144 }, (_, i) => idOf(10 + (i % 12), 10 + Math.floor(i / 12)));
    const terrain = new Array(81).fill(LAKE_BYTE);
    for (const id of ids) { sys.addBlock(id, terrain); bare.addBlock(id, terrain); }
    sys.drainAll(); bare.settle();
    expect(sys.idle).toBe(true);

    let k = 0, keep: unknown = null;
    const runBare = (n: number): void => { for (let i = 0; i < n; i++) { bare.addBlock(ids[k++ % ids.length], terrain); bare.settle(); } };
    const runSys = (n: number): void => { for (let i = 0; i < n; i++) { sys.addBlock(ids[k++ % ids.length], terrain); sys.drainAll(); } };
    const runCtl = (n: number): void => { for (let i = 0; i < n; i++) { bare.addBlock(ids[k++ % ids.length], terrain); bare.settle(); keep = new Array(40).fill(i); } };
    const OPS = 500, CHUNKS = 15;
    for (let w = 0; w < 6; w++) { runBare(OPS); runSys(OPS); runCtl(OPS); } // warm up the JIT and the field's own buffers
    const young = (): number => getHeapSpaceStatistics().find((x) => x.space_name === 'new_space')!.space_used_size;
    const chunk = (fn: (n: number) => void): number => { const b = young(); fn(OPS); return young() - b; };
    const med = (xs: number[]): number => { const v = xs.filter((x) => x >= 0).sort((a, b) => a - b); return v[Math.floor(v.length / 2)] / OPS; };
    const d: { bare: number[]; sys: number[]; ctl: number[] } = { bare: [], sys: [], ctl: [] };
    for (let c = 0; c < CHUNKS; c++) { d.bare.push(chunk(runBare)); d.sys.push(chunk(runSys)); d.ctl.push(chunk(runCtl)); }
    void keep;
    const perBare = med(d.bare), perSys = med(d.sys), perCtl = med(d.ctl);
    console.log(`water drain alloc per op: bare field ${perBare.toFixed(0)} B, system ${perSys.toFixed(0)} B (queue ${(perSys - perBare).toFixed(0)} B), control ${perCtl.toFixed(0)} B (+${(perCtl - perBare).toFixed(0)} B)`);
    expect(perSys - perBare).toBeLessThan(160);
    expect(perCtl - perBare).toBeGreaterThan(250);
  });
});
