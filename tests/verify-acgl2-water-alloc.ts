/**
 * The Enhanced water allocates nothing per frame once its field has settled: `Acgl2.beginFrame` (the water frame, the field drain, the dirty-row check, the camera transform, the Water
 * block write) and `drawOpaque` (the pipeline swap into the land table) with `FrameInput.water` on, and the host's record-to-input copy, all with the frame input and the camera reused.
 *
 * Measured with tests/_harness/allocProbe.ts (a window a GC ran inside is discarded, the empty-body noise is subtracted, and the positive control runs through the same machinery). Its own file
 * on purpose: the probe still shares V8's type feedback with whatever ran before it in the worker (see tests/verify-acgl2-options-alloc.ts), so this file does nothing else, and warms the path up first.
 */
import { describe, expect, it } from 'vitest';
import { Acgl2, type FrameInput } from '../packages/acgl2/src/index.js';
import { idOf } from '../packages/acgl2/src/water/WaterField.js';
import { createWaterRecord } from '../packages/world-geom/src/records/water.js';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';
import { cameraRecordOf } from './_harness/cameraRecordOf.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';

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

      // allocProbe, not a hand-rolled young-generation delta: it discards any window a GC ran inside (a scavenge in the control window read 25904 B instead of ~1 MB in CI run 50777044378), subtracts
      // the empty-body noise, and the positive control runs through the same machinery.
      const steady = allocPerFrame(once, { frames: 2000, warmup: 20_000 });
      expect(steady.bytesPerFrame, describeAlloc(steady)).toBeGreaterThan(-1);
      expect(steady.bytesPerFrame, describeAlloc(steady)).toBeLessThan(5); // one 16-byte allocation per frame would read 16
      const ctl = positiveControl();
      expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME); // the probe sees allocation
      expect(r.a.waterDrawing).toBe(true); // still drawing at the end: the loop did not turn the water off
    } finally {
      r.fake.setQuiet(false);
    }
  }, 120_000);
});
