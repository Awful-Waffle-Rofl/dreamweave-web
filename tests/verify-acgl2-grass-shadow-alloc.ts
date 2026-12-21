/**
 * Passive grass with the sun-shadow receiver (GrassInput.receiveShadow, shaders/shadow.ts GLSL_SHADOW_RECEIVE_GRASS): zero per-frame CPU allocation beyond what the same grass allocates without it.
 * Its own file, away from the behaviour tests (a shared worker's allocation noise misled V4's probe), like tests/verify-acgl2-grass-alloc.ts.
 *
 * A PAIRED reading: the same rig draws grass without the receiver, then with it and a shadow receiver set on every frame (the receiver state is written to the grass programs and the draw runs inside
 * the shadow pass's span, each frame), still and walking across 24 m cells. The positive control (a Float64Array(4) per frame) reads far above the bound, so a blind probe fails.
 */
import { describe, expect, it } from 'vitest';
import { GRASS_DEFAULTS, type GrassInput } from '../packages/acgl2/src/grass/contract.js';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';

describe('passive grass with the shadow receiver: nothing per frame', () => {
  it('a frame with the receiver and a shadow set allocates no more than the same grass without it (paired), still camera and a camera crossing cells, with a positive control', () => {
    const r = rig();
    const target = { framebuffer: null, width: 640, height: 480 } as never;
    const f = frame([30, 5, 20]);
    const grass: GrassInput = { ...GRASS_DEFAULTS, timeSec: 0, receiveShadow: false };
    const input = { ...f, grass: grass as GrassInput | null };
    const map = new Float64Array([0.01, 0, 0, 0, 0, 0.01, 0, 0, 0, 0, 0.01, 0, 0, 0, 0, 1]);
    const recv = { map, sun: [0, 1, 0], strength: 0.7, offset: 0.1, bias: 0.002 };
    let t = 0, walk = false, shadow = false;
    const step = (): void => {
      t = (t + 0.016) % 10000; grass.timeSec = t;
      if (walk) f.cameraPos[0] += 0.5;
      r.a.beginFrame(input);
      if (shadow) r.a.setShadowReceiver(recv);
      r.a.drawOpaque(target); r.a.drawAlpha(target);
    };
    // Without the receiver first (the baseline), then with it: the switch recompiles the programs, which the quiet fake cannot answer, so a few loud frames come between.
    step(); step(); step();
    r.fake.setQuiet(true);
    const off: Record<string, ReturnType<typeof allocPerFrame>> = {};
    const on: Record<string, ReturnType<typeof allocPerFrame>> = {};
    try {
      for (let i = 0; i < 8; i++) step();
      for (const moving of [false, true]) { walk = moving; off[String(moving)] = allocPerFrame(step, { frames: 500, warmup: 20000 }); }
    } finally { r.fake.setQuiet(false); }
    walk = false; shadow = true; grass.receiveShadow = true; step(); step(); step();
    r.fake.setQuiet(true);
    try {
      for (let i = 0; i < 8; i++) step();
      for (const moving of [false, true]) {
        walk = moving;
        on[String(moving)] = allocPerFrame(step, { frames: 500, warmup: 20000 });
        console.log(`grass+shadow ${moving ? 'walking' : 'still'} off: ${describeAlloc(off[String(moving)])}\ngrass+shadow ${moving ? 'walking' : 'still'} on:  ${describeAlloc(on[String(moving)])}`);
        expect(on[String(moving)].bytesPerFrame - off[String(moving)].bytesPerFrame, `${describeAlloc(on[String(moving)])} vs ${describeAlloc(off[String(moving)])}`).toBeLessThan(8);
        expect(r.a.grassStats?.instances ?? 0).toBeGreaterThan(0);
        expect(r.a.grassStats!.draws).toBe(1);
      }
      const ctl = positiveControl({ frames: 500 });
      expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    } finally { r.fake.setQuiet(false); }
  }, 300_000);
});
