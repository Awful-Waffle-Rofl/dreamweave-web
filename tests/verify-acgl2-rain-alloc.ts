/**
 * Falling rain drops allocate nothing per frame (its own file, away from the behaviour tests: a shared worker's allocation noise misleads the probe).
 * A whole frame with the drops on allocates no more than a frame with them off that draws the same sky objects (a PAIRED reading), with a still camera and a walking one. The off arm is the day group whose
 * sheets are fully translucent: drawing the sheets costs the quiet fake several hundred bytes a frame, which would hide the drops' own cost under it.
 * The positive control reads far above the bound, and a guard proves the frames really drew drops.
 */
import { describe, expect, it } from 'vitest';
import { RAIN_DEFAULTS, type RainInput } from '../packages/acgl2/src/rain/contract.js';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { rainRig } from './_harness/acgl2RainRig.ts';

describe('rain drops: nothing per frame', () => {
  it('a frame with the drops allocates no more than one without (paired), still and walking, with a positive control', () => {
    const t = rainRig();
    const { r, sky, target } = t;
    const input = t.frameWith({ rain: null as RainInput | null });
    t.input.dayGroup = 3;
    let time = 0;
    let walk = false;
    const step = (): void => {
      time = (time + 0.016) % 10000; input.timeSec = time;
      if (walk) input.cameraPos[0] += 0.5;
      r.a.beginFrame(input);
      r.a.drawSky(target, 0); r.a.drawOpaque(target); r.a.drawSky(target, 1); r.a.drawAlpha(target);
    };
    for (let i = 0; i < 3; i++) step(); // real frames first: what a frame makes once (textures, pipelines) cannot be made on the quiet fake, and would be retried every frame
    r.fake.setQuiet(true);
    const off: Record<string, ReturnType<typeof allocPerFrame>> = {};
    try {
      for (let i = 0; i < 8; i++) step();
      for (const moving of [false, true]) { walk = moving; off[String(moving)] = allocPerFrame(step, { frames: 500, warmup: 20000 }); }
      expect(sky.stats.drawn[1]).toBe(1); // the off arm drew the other weather object alone, as the on arm will
    } finally { r.fake.setQuiet(false); }
    t.input.dayGroup = 0;
    r.a.invalidateGlState(); // the quiet fake tracked no program binds: forget ours before real frames
    walk = false; input.rain = RAIN_DEFAULTS; step(); step(); step();
    r.fake.setQuiet(true);
    try {
      for (let i = 0; i < 8; i++) step();
      for (const moving of [false, true]) {
        walk = moving;
        const on = allocPerFrame(step, { frames: 500, warmup: 20000 });
        console.log(`rain ${moving ? 'walking' : 'still'} off: ${describeAlloc(off[String(moving)]!)}\nrain ${moving ? 'walking' : 'still'} on:  ${describeAlloc(on)}`);
        expect(on.bytesPerFrame - off[String(moving)]!.bytesPerFrame, `${describeAlloc(on)} vs ${describeAlloc(off[String(moving)]!)}`).toBeLessThan(8);
        expect(r.a.rainStats).toEqual({ drops: 6000, draws: 1, amount: 1, replacing: true });
        expect(sky.stats.drawn[1]).toBe(1);
      }
      const ctl = positiveControl({ frames: 500 });
      expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    } finally { r.fake.setQuiet(false); }
  }, 300_000);
});
