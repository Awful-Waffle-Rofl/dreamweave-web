/**
 * Falling rain drops allocate nothing per frame. Its own file: it turns V8's inlining off, the stand-in for "not inlined" (README "Allocation rules"), so a double handed over as a call argument or
 * return is boxed in every run instead of depending on what the JIT chose, and V8 keeps the code it compiled that way.
 *
 * Two readings. A whole frame with the drops on against the same frame with them off and the same sky objects drawn (PAIRED: the off arm hides the sheets by hand, as drawing them costs the quiet fake
 * several hundred bytes a frame), with a still camera and a walking one; and the drops' own two steps alone. The rain is at half opacity, so its amount is not a small integer. The positive control
 * reads far above the bounds, and a guard proves the frames really drew drops.
 */
import * as v8 from 'node:v8';
import { describe, expect, it } from 'vitest';
import { CASTER_FAR, CASTER_NEAR, PART_BUILDING, PIPE_MESH_OPAQUE, SURF_OPAQUE } from '../packages/acgl2/src/index.js';
import { RAIN_DEFAULTS, type RainInput } from '../packages/acgl2/src/rain/contract.js';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { rainRig } from './_harness/acgl2RainRig.ts';
import { addChain, addMesh, blockId, matrix } from './_harness/acgl2WorldRig.ts';

v8.setFlagsFromString('--no-turbo-inlining');

describe('rain drops: nothing per frame', () => {
  it('a frame with the drops allocates no more than one without (paired), and the drops\' own steps nothing, with a positive control', () => {
    const t = rainRig();
    const { r, sky, target } = t;
    const input = t.frameWith({ rain: null as RainInput | null });
    t.input.dayGroup = 2;
    let time = 0;
    let walk = false;
    const step = (): void => {
      time = (time + 0.016) % 10000; input.timeSec = time;
      if (walk) input.cameraPos[0] += 0.5;
      r.a.beginFrame(input);
      r.a.drawSky(target, 0); r.a.drawOpaque(target); r.a.drawSky(target, 1); r.a.drawAlpha(target);
    };
    for (let i = 0; i < 3; i++) step(); // real frames first: what a frame makes once (textures, pipelines) cannot be made on the quiet fake, and would be retried every frame
    sky.hideRainSheets = true; // no frame without `rain` and without a pass writes this
    r.fake.setQuiet(true);
    const off: Record<string, ReturnType<typeof allocPerFrame>> = {};
    try {
      for (let i = 0; i < 8; i++) step();
      for (const moving of [false, true]) { walk = moving; off[String(moving)] = allocPerFrame(step, { frames: 500, warmup: 20000 }); }
      expect(sky.stats.drawn[1]).toBe(1); // the off arm drew the other weather object alone, as the on arm will
    } finally { r.fake.setQuiet(false); }
    r.a.invalidateGlState(); // the quiet fake tracked no program binds: forget ours before real frames
    walk = false; input.rain = RAIN_DEFAULTS; step(); step(); step();
    r.fake.setQuiet(true);
    try {
      for (let i = 0; i < 8; i++) step();
      for (const moving of [false, true]) {
        walk = moving;
        // Walking redraws the roof cover every 20th frame, so that path needs far more frames to tier up (node 22: 1 KB a redraw after 20000 frames, nothing after 100000).
        const on = allocPerFrame(step, { frames: 500, warmup: moving ? 100_000 : 20000 });
        console.log(`rain ${moving ? 'walking' : 'still'} off: ${describeAlloc(off[String(moving)]!)}\nrain ${moving ? 'walking' : 'still'} on:  ${describeAlloc(on)}`);
        expect(on.bytesPerFrame - off[String(moving)]!.bytesPerFrame, `${describeAlloc(on)} vs ${describeAlloc(off[String(moving)]!)}`).toBeLessThan(8);
        expect(r.a.rainStats).toEqual({ drops: 3000, draws: 1, amount: 0.5, replacing: true, coverRecords: 0, coverDraws: expect.any(Number) });
        expect(sky.stats.drawn[1]).toBe(1);
      }
      const a = r.a as unknown as { world: unknown; rainFrame(f: unknown, w: unknown): void; rainDraw(t: unknown): number };
      for (const [name, fn] of [['stage', () => { a.rainFrame(input, a.world); }], ['draw', () => { a.rainDraw(target); }]] as const) {
        const own = allocPerFrame(fn, { frames: 2000, warmup: 20000 });
        expect(own.bytesPerFrame, `${name}: ${describeAlloc(own)}`).toBeLessThan(1);
      }
      expect(r.a.rainStats).toMatchObject({ drops: 3000, draws: 1 });
      const ctl = positiveControl({ frames: 500 });
      expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    } finally { r.fake.setQuiet(false); }
  }, 300_000);

  it('the roof cover allocates nothing over 200 warm frames, a redraw every 10th included', () => {
    const t = rainRig();
    const { r, target } = t;
    const chain = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 3, slotBase: 100 })]);
    const store = r.w.store as { casterBits?: () => number; batchCaster?: () => number };
    store.casterBits = () => CASTER_NEAR | CASTER_FAR;
    store.batchCaster = () => SURF_OPAQUE;
    const slot = r.w.addBlock(blockId(0, 0));
    for (let k = 0; k < 20; k++) r.w.addPart(slot, chain, matrix(90 + k, 50, 100), 90 + k, 50, 100, PART_BUILDING);
    const input = t.frameWith({ rain: RAIN_DEFAULTS });
    const a = r.a as unknown as { world: unknown; frameCamera: Float64Array; rainFrame(f: unknown, w: unknown): void };
    const n = new Int32Array(1);
    const step = (): void => {
      input.cameraPos[0] = a.frameCamera[0] = (n[0]! / 10 & 1) === 0 ? 100 : 110; // a whole step, past the hold, every 10th frame
      n[0] = n[0]! + 1;
      a.rainFrame(input, a.world);
    };
    for (let i = 0; i < 3; i++) { r.a.beginFrame(input); r.a.drawSky(target, 0); r.a.drawOpaque(target); r.a.drawSky(target, 1); r.a.drawAlpha(target); }
    for (let i = 0; i < 40; i++) step();
    r.fake.setQuiet(true);
    try {
      // The redraw path runs on every 10th call only, so it takes ten times the warm-up to tier it up as far as a per-frame one (README "Allocation rules").
      for (let i = 0; i < 200_000; i++) step(); // warmed here, so that the draws counted below are those of the probed calls alone
      const before = r.a.rainStats!.coverDraws, from = n[0]!;
      const own = allocPerFrame(step, { frames: 200, warmup: 0 });
      const steps = n[0]! - from, drew = r.a.rainStats!.coverDraws - before;
      expect(steps).toBeGreaterThanOrEqual(200 * 15); // 15 clean windows at least
      expect(Math.abs(drew - steps / 10), `${drew} draws in ${steps} probed frames`).toBeLessThanOrEqual(1); // one in ten of the probed frames drew
      console.log(`rain cover: ${describeAlloc(own)}`);
      expect(own.bytesPerFrame, describeAlloc(own)).toBeLessThan(1);
      const ctl = positiveControl({ frames: 200 });
      expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    } finally { r.fake.setQuiet(false); }
    expect(r.a.rainStats!.coverRecords).toBe(20);
  }, 300_000);
});
