/**
 * Distance rule P7, particles, allocation: the adopter's walk and acgl2's layout with the character anchor (banded draw, banded shared distance, banded per-particle level) allocate nothing
 * per frame once warm, with the camera swinging on its boom and the emitters standing inside the bands. Measured with tests/_harness/allocProbe.ts, positive control in the same test.
 * Its own file on purpose: the probe shares V8's type feedback with whatever ran before it in the worker. (`SpellEffects.update`, the simulation's own step, is not what this feature changes.)
 */
import { describe, expect, it } from 'vitest';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { particleWorld } from './_harness/fxParticleWorld.ts';

describe('the anchored particle layout allocates nothing per frame at steady state', () => {
  for (const inLandCell of [false, true]) it(`4 emitters in the draw band, level band and shared band${inLandCell ? ', in a land cell (the cell band)' : ''}, the camera on a 10 m boom turning: under the probe ceiling, with a positive control`, () => {
    // 62 m: the draw band; 24 m: the level band; 17 m and 19 m with a 15 m particle distance: the shared band; one at a level edge.
    const E = [[100 + 62, 3, 100], [100 + 24, 3, 100 + 3], [100 + 17, 3, 100 - 2], [100 + 40, 3, 100 + 5]] as const;
    const w = particleWorld(E, { inLandCell, maxDist: 45, particleDistance2dSq: 15 * 15, info: { offsetDir: { x: 1, y: 0, z: 0.3 }, minOffset: 0, maxOffset: 12 } });
    const char: [number, number, number] = [100, 3, 100];
    let n = 0;
    const cam: [number, number, number] = [0, 0, 0];
    const once = (): void => {
      const yaw = (++n % 72) * 5 * (Math.PI / 180);
      cam[0] = char[0] - Math.sin(yaw) * 10; cam[1] = 4.5; cam[2] = char[2] - Math.cos(yaw) * 10;
      w.lay(char, cam);
    };
    for (let i = 0; i < 8; i++) w.step(char, [char[0], 4.5, char[2] - 10]);
    expect(w.p.stats.emitters).toBe(4);
    expect(w.p.stats.instances).toBeGreaterThan(0);
    const got = allocPerFrame(once, { frames: 2000, warmup: 20000 });
    console.log(`anchored particle layout: ${describeAlloc(got)}`);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeGreaterThan(-1);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(8);
    const ctl = positiveControl();
    expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
  }, 300_000);
});
