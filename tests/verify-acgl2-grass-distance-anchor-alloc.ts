/**
 * Distance rule P9: the grass with an anchor (`FrameInput.anchorChar`) costs nothing per frame beyond the frame without grass. Its own file, away from the behaviour tests (tests/verify-acgl2-grass-distance-anchor.ts).
 *
 * A PAIRED reading like tests/verify-acgl2-grass-alloc.ts, with the anchor on both sides of the pair: a whole `beginFrame` + `drawOpaque` + `drawAlpha` with grass allocates no more per frame than the same frame
 * without it, while the camera swings on its boom around the character every frame AND the character walks across 24 m cells (so the window's hysteresis band, its repack and the anchor offset all run).
 * The positive control (a Float64Array(4) per frame through the same machinery) reads far above the bound. A guard proves the frames really drew grass and really moved the window.
 */
import { describe, expect, it } from 'vitest';
import { GRASS_DEFAULTS, type GrassInput } from '../packages/acgl2/src/grass/contract.js';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';

describe('anchored passive grass: nothing per frame', () => {
  it('a frame with grass allocates no more than one without (paired), a still character and a walking one, the camera swinging on a 10 m boom, with a positive control', () => {
    const r = rig();
    const target = { framebuffer: null, width: 640, height: 480 } as never;
    const f = frame([30, 5, 20]);
    const char = new Float64Array([30, 3, 30]);
    const grass: GrassInput = { ...GRASS_DEFAULTS, timeSec: 0 };
    const input = { ...f, grass: null as GrassInput | null, anchorChar: char };
    let t = 0, yaw = 0;
    let walk = false;
    const step = (): void => {
      t = (t + 0.016) % 10000; grass.timeSec = t;
      yaw = (yaw + 0.05) % (2 * Math.PI);
      if (walk) char[0] += 0.5; // crosses a 24 m cell every 48 frames: with the one cell band, the window repacks every second crossing
      f.cameraPos[0] = char[0] - Math.sin(yaw) * 10; f.cameraPos[1] = char[1] + 1.5; f.cameraPos[2] = char[2] - Math.cos(yaw) * 10;
      r.a.beginFrame(input); r.a.drawOpaque(target); r.a.drawAlpha(target);
    };
    r.fake.setQuiet(true);
    const off: Record<string, ReturnType<typeof allocPerFrame>> = {};
    const on: Record<string, ReturnType<typeof allocPerFrame>> = {};
    try {
      for (let i = 0; i < 8; i++) step();
      for (const moving of [false, true]) { walk = moving; off[String(moving)] = allocPerFrame(step, { frames: 500, warmup: 20000 }); }
    } finally { r.fake.setQuiet(false); }
    walk = false; input.grass = grass; step(); step(); step();
    r.fake.setQuiet(true);
    try {
      for (let i = 0; i < 8; i++) step();
      for (const moving of [false, true]) {
        walk = moving;
        on[String(moving)] = allocPerFrame(step, { frames: 500, warmup: 20000 });
        console.log(`anchored grass ${moving ? 'walking' : 'still'} off: ${describeAlloc(off[String(moving)])}\nanchored grass ${moving ? 'walking' : 'still'} on:  ${describeAlloc(on[String(moving)])}`);
        expect(on[String(moving)].bytesPerFrame - off[String(moving)].bytesPerFrame, `${describeAlloc(on[String(moving)])} vs ${describeAlloc(off[String(moving)])}`).toBeLessThan(8);
        expect(r.a.grassStats?.instances ?? 0).toBeGreaterThan(0);
        expect(r.a.grassStats!.draws).toBe(1);
      }
      expect(r.a.grassStats!.rebuilds).toBeGreaterThan(3); // the walking leg repacked the window more than once
      const ctl = positiveControl({ frames: 500 });
      expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    } finally { r.fake.setQuiet(false); }
  }, 300_000);
});
