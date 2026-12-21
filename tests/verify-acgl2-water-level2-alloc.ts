/**
 * The Enhanced water at LEVEL 2 (E12) allocates nothing per frame once its field has settled and its sky probe exists: the host's level 2 writer (`WaterHost.frame`: sun, night, moons from the sky
 * disc record, through the real `createGfxWorldEnv` getters over a sky stub whose doubles change every frame), the record-to-input copy, `Acgl2.beginFrame` (the water frame, the probe's life, the level 2 Water block write) and `drawOpaque` (the program swap, the cube bind), with the
 * frame input and the camera reused. The probe's own face draws are F2's (its allocation test is verify-acgl2-sky-probe-alloc); no sky is drawn here.
 *
 * Measured with tests/_harness/allocProbe.ts (a window a GC ran inside is discarded, the empty-body noise is subtracted, and the positive control runs through the same machinery). Its own file
 * on purpose: the probe still shares V8's type feedback with whatever ran before it in the worker (see tests/verify-acgl2-options-alloc.ts), so this file does nothing else, and warms the path up first.
 */
import { describe, expect, it } from 'vitest';
import { type FrameInput } from '../packages/acgl2/src/index.js';
import { idOf } from '../packages/acgl2/src/water/WaterField.js';
import { createWaterRecord } from '../packages/world-geom/src/records/water.js';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';
import { WaterHost } from '../packages/renderer/src/dreamweave/acgl2/waterHost.ts';
import { createGfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.ts';
import { createSkyGradientRecord } from '../packages/world-geom/src/records/skyGradient.js';
import { createSkyFogRecord } from '../packages/world-geom/src/records/skyLight.js';
import { cameraRecordOf } from './_harness/cameraRecordOf.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';

const LAKE_BYTE = 0x11 << 2; // terrain word: the type sits in bits 2-6

describe('the Enhanced water level 2 allocates nothing per frame at steady state', () => {
  it('host writer + record copy + beginFrame + drawOpaque at level 2 (camera moving, field idle, probe made) stay flat in the young generation (positive control: one object per frame is seen)', () => {
    const r = rig();
    for (let by = 10; by < 12; by++) {
      for (let bx = 10; bx < 12; bx++) {
        const slot = r.w.addBlock(idOf(bx, by));
        r.w.setBlockTerrain(slot, { landblockId: idOf(bx, by), heights: new Array(81).fill(0), terrain: new Array(81).fill(LAKE_BYTE) });
      }
    }
    const target = { framebuffer: null, width: 640, height: 480 };
    const cam = new Float64Array(3);
    // the host half: the real WaterHost writing the shared record from a stub context (the sun, two moon discs), then the builder copying it into the frame input
    const record = createWaterRecord();
    const gradient = createSkyGradientRecord(); gradient.bottom.set([0.8, 0.7, 0.6]); gradient.top.set([0.1, 0.2, 0.5]);
    const host = new WaterHost({ record, gradient, fog: createSkyFogRecord() });
    // The REAL env (renderer gfx/env.ts `createGfxWorldEnv`) over a sky stub shaped like SkyboxRenderer: `cloudTime` is a getter over a field the sky writes every frame (a fractional double, past the 12000 s water
    // clock wrap), the sun record's and the moon discs' doubles move every frame, and every one of them comes back through the env's own getters. Constants and small integers (Smis) in a stub cannot show a boxed
    // double on this path; these are Double-representation fields from the start (initialised fractional), so the per-frame stores below are in place.
    const sunRec = { sunDir: new Float64Array([0.3, 0.12, 0.9]), sunColor: new Float64Array([1, 0.9, 0.8]), sunIntensity: 0.75 };
    const disc = (gfxId: number, x: number, y: number, z: number) => ({ gfxId, kind: 'moon' as const, index: 0, begin: 0, end: 0, cx: 0, cy: 0, cz: 0, image: null, shown: true, rotY: 0, rotZ: 0, posX: x, posY: y, posZ: z });
    const moonA = disc(0x01001f67, 100.5, 4.5, 20.5), moonB = disc(0x01001f6a, 80.5, 6.5, 0.5);
    const sky = { cloudUvTime: 20000.123, lights: sunRec, discs: { discs: [moonA, moonB], epoch: 1 }, isSealedInterior: false, get cloudTime(): number { return this.cloudUvTime; } };
    const terr = { getLoadedMeshes: () => new Map(), getLoadRadius: () => 5 };
    const env = createGfxWorldEnv({ skybox: sky as never, setupModels: { loadSetupModel: () => null }, serverObjects: () => null, equipment: () => null, terrain: () => terr as never });
    const ctx = { effects: { water: true, waterdetail: true }, env } as never;
    const builder = new FrameInputBuilder({ camera: cameraRecordOf(), water: record, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 });
    const f: FrameInput = { ...frame([0, 0, 0]) };

    let n = 0;
    let stage = 15; // bit 0 host, 1 builder, 2 beginFrame, 3 drawOpaque (0 = only the test's own input writes): all four in the real run; one at a time to attribute a failure
    const once = (): void => {
      cam[0] = (++n % 1000) * 0.37; cam[2] = (n % 777) * 0.11; // moving camera
      sky.cloudUvTime = 20000.123 + n * 0.016667; // a fresh non-integer double every frame
      sunRec.sunIntensity = 0.7 + (n % 100) * 0.003; sunRec.sunDir[1] = 0.05 + (n % 50) * 0.003; sunRec.sunDir[0] = 0.3 + (n % 31) * 0.01; // the sun inside its glint fade, moving
      moonA.posX = 100.5 + (n % 17) * 0.31; moonA.posY = 4.5 + (n % 23) * 0.47; moonA.posZ = 20.5 + (n % 13) * 0.29; moonB.posX = 80.5 + (n % 19) * 0.27; moonB.posY = 6.5 + (n % 29) * 0.41; moonB.posZ = 0.5 + (n % 11) * 0.33; // both moons mid-fade, moving
      if (stage & 1) host.frame(ctx);
      if (stage & 2) { const built = builder.build(true); (f as { water?: FrameInput['water'] }).water = built.water; }
      (f.cameraPos as Float64Array)[0] = cam[0]; (f.cameraPos as Float64Array)[2] = cam[2];
      if (stage & 4) r.a.beginFrame(f);
      if (stage & 8) r.a.drawOpaque(target);
    };
    for (let i = 0; i < 6; i++) once(); // field built, both programs linked, the probe made, while the fake GL still answers link queries
    expect(r.a.waterDrawing).toBe(true);
    expect(r.a.water2Drawing).toBe(true);
    expect(r.a.waterSkyProbe).not.toBeNull();
    r.fake.setQuiet(true);
    try {
      for (let i = 0; i < 40_000; i++) once();
      expect(r.a.water2Drawing).toBe(true);
      expect(r.a.waterSystem!.idle).toBe(true);
      expect(r.a.waterStats!.unitsLastFrame).toBe(0);
      // allocProbe, not a hand-rolled young-generation delta (see verify-acgl2-water-alloc.ts: a scavenge in the control window read 25904 B instead of ~735 KB in CI run 50777044378): it discards any window a GC
      // ran inside, subtracts the empty-body noise, and the positive control runs through the same machinery.
      // The control for the test's OWN input writes (the sky stub's doubles change every frame): the same loop with no code under test (stage 0). It reads about 16 B a frame on this runtime (the stores into
      // the stub), measured, not assumed; the code under test must add less than 5 B a frame on top of it (the old 100 KB over 20000 frames).
      const opts = { frames: 2000, warmup: 20_000 };
      stage = 0;
      const baseline = allocPerFrame(once, opts);
      stage = 15;
      const gross = allocPerFrame(once, opts);
      const delta = gross.bytesPerFrame - baseline.bytesPerFrame;
      // the baseline must read what it is documented to (the stub's own stores, about 16 B a frame): a baseline that read high would let a negative delta hide a leak in the code under test
      expect(Math.abs(baseline.bytesPerFrame - 16), describeAlloc(baseline)).toBeLessThan(8);
      if (delta >= 5) { // attribute it: each stage alone (beginFrame and drawOpaque need the frame input the first two built, so the builder always ran once above)
        const parts: string[] = [];
        for (const [name, bits] of [['inputs-only', 0], ['host', 1], ['builder', 2], ['beginFrame', 4], ['drawOpaque', 8]] as const) {
          stage = bits;
          parts.push(`${name}=${allocPerFrame(once, opts).bytesPerFrame.toFixed(2)}`);
        }
        stage = 15;
        throw new Error(`level 2 frame path allocated ${delta.toFixed(2)} B/frame over the inputs-only baseline (gross ${describeAlloc(gross)}; baseline ${describeAlloc(baseline)}); by stage alone: ${parts.join(' ')}`);
      }
      expect(delta, `${describeAlloc(gross)} vs inputs-only ${describeAlloc(baseline)}`).toBeLessThan(5); // one 16-byte allocation per frame would read 16 on top of the baseline
      const ctl = positiveControl();
      expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME); // the probe sees allocation
      expect(r.a.water2Drawing).toBe(true); // still drawing at level 2 at the end
    } finally {
      r.fake.setQuiet(false);
    }
  }, 120_000);
});
