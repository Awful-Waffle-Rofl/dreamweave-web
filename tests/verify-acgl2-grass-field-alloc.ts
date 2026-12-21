/**
 * Passive grass window: GrassField.update allocates nothing once warm, whether it returns early (same cell) or repacks (a new cell every call). Its own file: an alloc probe run after
 * other tests of a worker reads their megamorphic cost (see verify-acgl2-detail-fade-alloc.ts).
 */
import { describe, expect, it } from 'vitest';
import { GrassField } from '../packages/acgl2/src/grass/GrassField.js';
import { allocPerFrame, describeAlloc, positiveControl, CONTROL_MIN_BYTES_PER_FRAME } from './_harness/allocProbe.ts';
import { FakeSrc, block } from './_harness/grassFixtures.ts';

describe('GrassField: allocation', () => {
  it('update() allocates nothing, both when it early-outs and when it repacks every call; the positive control reads far above', () => {
    const src = new FakeSrc();
    const TABLE = Float32Array.from({ length: 256 }, (_, i) => i);
    for (let bx = 8; bx < 12; bx++) for (let by = 8; by < 12; by++) src.put(bx, by, block((c, r) => c + r, (c, r) => ((c + r) % 5) << 2, TABLE));
    const f = new GrassField();
    const base = 9 * 8 * 24;
    const steady = (): void => { f.update(base + 12, base + 12, src); };
    let k = 0;
    const moving = (): void => { k++; f.update(base + (k % 40) * 24 + 1, base + ((k >> 3) % 40) * 24 + 1, src); };
    for (const [name, step] of [['same cell', steady], ['new cell every call', moving]] as const) {
      const res = allocPerFrame(step, { frames: 2000 });
      expect(res.bytesPerFrame, `${name}: ${describeAlloc(res)}`).toBeLessThan(res.noiseFloor + 1);
    }
    const before = f.rebuilds;
    for (let i = 0; i < 20; i++) moving();
    expect(f.rebuilds - before).toBeGreaterThan(10); // the moving loop really repacks
    const control = positiveControl();
    expect(control.bytesPerFrame, describeAlloc(control)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
  }, 120_000);
});
