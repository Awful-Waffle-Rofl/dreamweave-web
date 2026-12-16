/**
 * The DEV grass looks (GrassInput.style) cost nothing per frame beyond the frame without grass: a PAIRED reading like tests/verify-acgl2-grass-alloc.ts (whatever the frame path itself allocates in this worker
 * cancels), with a still camera and a camera walking across 24 m cells, for a soft-edged style (3, wispy: it asks the target's sample count) and the two-draw hybrid (7), with a positive control. Its own file, away
 * from the behaviour tests.
 */
import { describe, expect, it } from 'vitest';
import { GRASS_DEFAULTS, grassInputForStyle, type GrassInput } from '../packages/acgl2/src/grass/contract.js';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';

describe('styled passive grass: nothing per frame', () => {
  for (const style of [3, 7]) {
    it(`style ${style}: a frame with grass allocates no more than one without (paired), still and walking, with a positive control`, () => {
      const r = rig();
      const target = { framebuffer: null, width: 640, height: 480 } as never;
      const f = frame([30, 5, 20]);
      const grass: GrassInput = grassInputForStyle(style, { ...GRASS_DEFAULTS, timeSec: 0 });
      const input = { ...f, grass: null as GrassInput | null };
      let t = 0;
      let walk = false;
      const step = (): void => {
        t = (t + 0.016) % 10000; grass.timeSec = t;
        if (walk) f.cameraPos[0] += 0.5; // crosses a 24 m cell every 48 frames: the window repacks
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
          console.log(`style ${style} ${moving ? 'walking' : 'still'} off: ${describeAlloc(off[String(moving)])}\nstyle ${style} ${moving ? 'walking' : 'still'} on:  ${describeAlloc(on[String(moving)])}`);
          expect(on[String(moving)].bytesPerFrame - off[String(moving)].bytesPerFrame, `${describeAlloc(on[String(moving)])} vs ${describeAlloc(off[String(moving)])}`).toBeLessThan(8);
          // the frames really ran the styled path
          expect(r.a.grassStats?.instances ?? 0).toBeGreaterThan(0);
          expect(r.a.grassStats!.style).toBe(style);
          expect(r.a.grassStats!.draws).toBe(style === 7 ? 2 : 1);
        }
        expect(r.a.grassStats!.rebuilds).toBeGreaterThan(5);
        const ctl = positiveControl({ frames: 500 });
        expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
      } finally { r.fake.setQuiet(false); }
    }, 300_000);
  }
});
