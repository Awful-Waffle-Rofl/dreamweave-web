/**
 * The Enhanced water allocates nothing per frame once its field has settled: `Acgl2.beginFrame` (the water frame, the field drain, the dirty-row check, the camera transform, the Water
 * block write) and `drawOpaque` (the pipeline swap into the land table) with `FrameInput.water` on, and the host's record-to-input copy, all with the frame input and the camera reused.
 *
 * Its own file on purpose: young-generation deltas in a shared worker carry the allocations of whatever ran before (the V4 probe was misled that way, see
 * tests/verify-acgl2-options-alloc.ts), so this file does nothing else, and warms the path up first.
 */
import { getHeapSpaceStatistics } from 'node:v8';
import { describe, expect, it } from 'vitest';
import { Acgl2, type FrameInput } from '../packages/acgl2/src/index.js';
import { idOf } from '../packages/acgl2/src/water/WaterField.js';
import { createWaterRecord } from '../packages/world-geom/src/records/water.js';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';
import { cameraRecordOf } from './_harness/cameraRecordOf.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';

const LAKE_BYTE = 0x11 << 2; // terrain word: the type sits in bits 2-6

describe('the Enhanced water allocates nothing per frame at steady state', () => {
  it('beginFrame + drawOpaque with water on (camera moving, field idle) stay flat in the young generation; a host record-to-input copy too (positive control: one object per frame is seen)', () => {
    const r = rig();
    for (let by = 10; by < 12; by++) {
      for (let bx = 10; bx < 12; bx++) {
        const slot = r.w.addBlock(idOf(bx, by));
        r.w.setBlockTerrain(slot, { landblockId: idOf(bx, by), heights: new Array(81).fill(0), terrain: new Array(81).fill(LAKE_BYTE) });
      }
    }
    const target = { framebuffer: null, width: 640, height: 480 };
    const f: FrameInput = { ...frame([0, 0, 0]), water: { level: 1, time: 3, loadRadius: 5, skyH: new Float64Array([0.7, 0.8, 0.9]), skyZ: new Float64Array([0.1, 0.2, 0.9]), skyOk: true } };
    const cam = f.cameraPos as Float64Array;
    // the host half: the record the water hook writes, copied into the frame input the builder reuses
    const record = createWaterRecord();
    record.level = 1; record.time = 3; record.loadRadius = 5; record.skyOk = true;
    const builder = new FrameInputBuilder({ camera: cameraRecordOf(), water: record, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 });

    // warm up: the first frame builds the field, the second links the water program, the drain finishes, then the JIT tiers up
    let n = 0;
    const once = (): void => {
      cam[0] = (++n % 1000) * 0.37; cam[2] = (n % 777) * 0.11; // moving camera: the transform and the noise phase change every frame
      r.a.beginFrame(f);
      r.a.drawOpaque(target);
      builder.build(true);
    };
    for (let i = 0; i < 5; i++) once(); // the field is built and the water program linked while the fake GL still answers link queries (quiet mode skips its bookkeeping)
    expect(r.a.waterDrawing).toBe(true);
    r.fake.setQuiet(true);
    try {
      for (let i = 0; i < 40_000; i++) once();
      expect(r.a.waterDrawing).toBe(true);
      expect(r.a.waterSystem!.idle).toBe(true);
      expect(r.a.waterStats!.unitsLastFrame).toBe(0);
      expect(r.a.waterStats!.rowsUploadedLastFrame).toBe(0);

      // A scavenge inside the loop makes the delta negative: measure again, up to 6 times.
      const young = (): number => getHeapSpaceStatistics().find((x) => x.space_name === 'new_space')!.space_used_size;
      const measure = (fn: () => void): number => { let d = -1; for (let k = 0; k < 6 && d < 0; k++) { const before = young(); fn(); d = young() - before; } return d; };
      const delta = measure(() => { for (let i = 0; i < 20_000; i++) once(); });
      let keep: unknown = null;
      const control = measure(() => { for (let i = 0; i < 20_000; i++) { once(); keep = { n: i }; } });
      void keep;
      expect(delta).toBeGreaterThanOrEqual(0);
      expect(delta).toBeLessThan(100_000); // 20000 frames: one 16-byte allocation per frame would be 320 KB
      expect(control).toBeGreaterThan(delta + 400_000); // ~1 MB of {n} objects: the probe sees allocation
      expect(r.a.waterDrawing).toBe(true); // still drawing at the end: the loop did not turn the water off
    } finally {
      r.fake.setQuiet(false);
    }
  });
});
