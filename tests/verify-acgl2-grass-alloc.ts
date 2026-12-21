/**
 * Enhanced passive grass (PoC): zero per-frame CPU work beyond a few uniform writes. Its own file, away from the behaviour tests (a shared worker's allocation noise misled V4's probe).
 *
 * A whole `beginFrame` + `drawOpaque` + `drawAlpha` with grass on allocates no more per frame than the same frame with it off (a PAIRED reading, so whatever the frame path itself costs in this
 * worker cancels), with a still camera AND with a camera that walks across 24 m cells so the terrain window repacks (the repack must allocate nothing either). The positive control
 * (a Float64Array(4) per frame through the same machinery) reads far above the bound, so a blind probe fails. A guard proves the frames really drew grass.
 */
import { describe, expect, it } from 'vitest';
import { GRASS_DEFAULTS, type GrassInput } from '../packages/acgl2/src/grass/contract.js';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';

describe('passive grass: nothing per frame', () => {
  it('a frame with grass allocates no more than one without (paired), still camera and a camera crossing cells, with a positive control', () => {
    const r = rig();
    const target = { framebuffer: null, width: 640, height: 480 } as never;
    const f = frame([30, 5, 20]);
    const grass: GrassInput = { ...GRASS_DEFAULTS, timeSec: 0 };
    const input = { ...f, grass: null as GrassInput | null };
    let t = 0;
    let walk = false;
    const step = (): void => {
      t = (t + 0.016) % 10000; grass.timeSec = t;
      if (walk) f.cameraPos[0] += 0.5; // crosses a 24 m cell every 48 frames: the window repacks
      r.a.beginFrame(input); r.a.drawOpaque(target); r.a.drawAlpha(target);
    };
    // Off first: grass is never asked, so nothing of it exists (an off phase after an on phase would free the pass and recompile it, which the quiet fake cannot answer).
    r.fake.setQuiet(true);
    const off: Record<string, ReturnType<typeof allocPerFrame>> = {};
    const on: Record<string, ReturnType<typeof allocPerFrame>> = {};
    try {
      for (let i = 0; i < 8; i++) step();
      for (const moving of [false, true]) { walk = moving; off[String(moving)] = allocPerFrame(step, { frames: 500, warmup: 20000 }); }
    } finally { r.fake.setQuiet(false); }
    // Then on: the first frames compile, link and build the pass and its buffers (real answers the quiet fake cannot give), then the quiet reading.
    walk = false; input.grass = grass; step(); step(); step();
    r.fake.setQuiet(true);
    try {
      for (let i = 0; i < 8; i++) step();
      for (const moving of [false, true]) {
        walk = moving;
        on[String(moving)] = allocPerFrame(step, { frames: 500, warmup: 20000 });
        console.log(`grass ${moving ? 'walking' : 'still'} off: ${describeAlloc(off[String(moving)])}\ngrass ${moving ? 'walking' : 'still'} on:  ${describeAlloc(on[String(moving)])}`);
        expect(on[String(moving)].bytesPerFrame - off[String(moving)].bytesPerFrame, `${describeAlloc(on[String(moving)])} vs ${describeAlloc(off[String(moving)])}`).toBeLessThan(8);
        // the frames really ran the grass path
        expect(r.a.grassStats?.instances ?? 0).toBeGreaterThan(0);
        expect(r.a.grassStats!.draws).toBe(1);
      }
      expect(r.a.grassStats!.rebuilds).toBeGreaterThan(5); // the walking leg repacked the window more than once
      const ctl = positiveControl({ frames: 500 });
      expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    } finally { r.fake.setQuiet(false); }
  }, 300_000);
});
