/**
 * Distance rule P7, glow lights, allocation: `GlowIndex.fill` with the character anchor (band state, incumbent bonus, the incumbent sweep) allocates nothing per frame once warm, with lights
 * inside the edge band and around the 8th place and the camera swinging on its boom. Measured with tests/_harness/allocProbe.ts, positive control in the same test. Its own file on purpose.
 */
import { describe, expect, it } from 'vitest';
import { LightTable } from '../packages/acgl2/src/gl/Lights.js';
import { GlowIndex } from '../packages/acgl2/src/world/GlowLights.js';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';

describe('the anchored glow pick allocates nothing per frame at steady state', () => {
  it('400 lights (some in the edge band), the camera on a 10 m boom turning, the character jittering: under the probe ceiling, with a positive control', () => {
    const ix = new GlowIndex();
    const l: number[] = [];
    for (let k = 0; k < 400; k++) { const a = k * 2.399, r = 6 + (k % 97) * 1.1; l.push(1000 + Math.cos(a) * r, 5, 1000 + Math.sin(a) * r, 1, 0.5, 0.25, 4 + (k % 5)); }
    ix.setBlock(1, Float64Array.from(l));
    const t = new LightTable();
    const cam = new Float64Array(3), ch = new Float64Array(3);
    let n = 0;
    const once = (): void => {
      n++;
      const yaw = (n % 72) * 5 * (Math.PI / 180), j = (n % 7) * 0.3;
      ch[0] = 1000 + j; ch[1] = 3; ch[2] = 1000 - j;
      cam[0] = ch[0] - Math.sin(yaw) * 10; cam[1] = 4.5; cam[2] = ch[2] - Math.cos(yaw) * 10;
      t.reset(cam);
      ix.fill(t, cam, 1, ch);
    };
    for (let i = 0; i < 20; i++) once();
    expect(ix.lastPicked).toBe(8);
    const got = allocPerFrame(once, { frames: 2000, warmup: 20000 });
    console.log(`anchored glow pick: ${describeAlloc(got)}`);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeGreaterThan(-1);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(8);
    const ctl = positiveControl();
    expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
  }, 300_000);
});
