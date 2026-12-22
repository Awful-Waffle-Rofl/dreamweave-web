/**
 * Distance rule P9: the grass with an anchor (`FrameInput.anchorChar`) costs nothing per frame beyond the frame without grass. Its own file, away from the behaviour tests (tests/verify-acgl2-grass-distance-anchor.ts).
 *
 * A PAIRED reading like tests/verify-acgl2-grass-alloc.ts, with the anchor on both sides of the pair: a whole `beginFrame` + `drawOpaque` + `drawAlpha` with grass allocates no more per frame than the same frame
 * without it, while the camera swings on its boom around the character every frame AND the character walks across 24 m cells (so the window's hysteresis band, its repack and the anchor offset all run).
 * The positive control (a Float64Array(4) per frame through the same machinery) reads far above the bound. A guard proves the frames really drew grass and really moved the window.
 */
import { describe, expect, it } from 'vitest';
import { GRASS_DEFAULTS, type GrassInput } from '../packages/acgl2/src/grass/contract.js';
import { writeAnchorRel } from '../packages/acgl2/src/anchorRel.js';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';

/** Still, walking, and still with the camera 90 m over the character (the clamp branch of the anchor offset). */
const LEGS = [{ name: 'still', moving: false, lift: 1.5 }, { name: 'walking', moving: true, lift: 1.5 }, { name: 'clamp-branch', moving: false, lift: 90 }];

describe('anchored passive grass: nothing per frame', () => {
  it('a frame with grass allocates no more than one without (paired), a still character and a walking one, the camera swinging on a 10 m boom, with a positive control', () => {
    const r = rig();
    const target = { framebuffer: null, width: 640, height: 480 } as never;
    const f = frame([30, 5, 20]);
    const char = new Float64Array([30, 3, 30]);
    const grass: GrassInput = { ...GRASS_DEFAULTS, timeSec: 0 };
    const input = { ...f, grass: null as GrassInput | null, anchorChar: char };
    let t = 0, yaw = 0;
    let walk = false, lift = 1.5; // lift: the camera's height over the character (90 m: full zoom-out pitched down, the anchor offset's clamp branch)
    const step = (): void => {
      t = (t + 0.016) % 10000; grass.timeSec = t;
      yaw = (yaw + 0.05) % (2 * Math.PI);
      if (walk) char[0] += 0.5; // crosses a 24 m cell every 48 frames: with the one cell band, the window repacks every second crossing
      f.cameraPos[0] = char[0] - Math.sin(yaw) * 10; f.cameraPos[1] = char[1] + lift; f.cameraPos[2] = char[2] - Math.cos(yaw) * 10;
      r.a.beginFrame(input); r.a.drawOpaque(target); r.a.drawAlpha(target);
    };
    r.fake.setQuiet(true);
    const off: Record<string, ReturnType<typeof allocPerFrame>> = {};
    const on: Record<string, ReturnType<typeof allocPerFrame>> = {};
    try {
      for (let i = 0; i < 8; i++) step();
      for (const leg of LEGS) { walk = leg.moving; lift = leg.lift; off[leg.name] = allocPerFrame(step, { frames: 500, warmup: 20000 }); }
    } finally { r.fake.setQuiet(false); }
    walk = false; input.grass = grass; step(); step(); step();
    r.fake.setQuiet(true);
    try {
      for (let i = 0; i < 8; i++) step();
      for (const leg of LEGS) {
        walk = leg.moving; lift = leg.lift;
        step(); // place the camera for this leg, then check which branch of the anchor placement it is in
        const g = new Float64Array(3); // a typed array like every real caller's (a plain array would add a map to writeAnchorRel's store feedback and the probe would measure that)
        expect(writeAnchorRel(char, f.cameraPos, g, 0), `${leg.name}: the anchor counts`).toBe(true);
        if (leg.lift > 50) expect(Math.hypot(g[0], g[1], g[2]), `${leg.name}: the clamp branch (offset 64 m, not the 90 m it was)`).toBeCloseTo(64, 3);
        on[leg.name] = allocPerFrame(step, { frames: 500, warmup: 20000 });
        console.log(`anchored grass ${leg.name} off: ${describeAlloc(off[leg.name])}\nanchored grass ${leg.name} on:  ${describeAlloc(on[leg.name])}`);
        expect(on[leg.name].bytesPerFrame - off[leg.name].bytesPerFrame, `${describeAlloc(on[leg.name])} vs ${describeAlloc(off[leg.name])}`).toBeLessThan(8);
        expect(r.a.grassStats?.instances ?? 0).toBeGreaterThan(0);
        expect(r.a.grassStats!.draws).toBe(1);
      }
      // the paired bound above compares with a frame without grass, which allocates far more than the grass frame does (its own books), so it cannot see a few dozen bytes: compare the clamp leg with the still leg of the same arm
      expect(on['clamp-branch'].bytesPerFrame - on['still'].bytesPerFrame, `${describeAlloc(on['clamp-branch'])} vs ${describeAlloc(on['still'])}`).toBeLessThan(8);
      expect(r.a.grassStats!.rebuilds).toBeGreaterThan(3); // the walking leg repacked the window more than once
      const ctl = positiveControl({ frames: 500 });
      expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    } finally { r.fake.setQuiet(false); }
  }, 300_000);
});
