/**
 * Distance rule (fog), allocation: the per-frame Frame.fogOrigin upload allocates nothing. Two probes, both through tests/_harness/allocProbe.ts with its positive control through the same machinery:
 *   1. the host-side packing alone (`writeAnchorRel` + `packFrame` into reused arrays, a camera swinging on its boom every frame): absolute, must read under 5 bytes a frame;
 *   2. the real `World.updateUniforms` with the origin OFF (Classic, the baseline: today's upload allocates nothing) and ON: both must read under 5 bytes a frame.
 * Its own file on purpose: the probe shares V8's type feedback with whatever ran before it in the worker.
 */
import { describe, expect, it } from 'vitest';
import { packFrame, FRAME_FLOATS, type FrameUboInput } from '../packages/acgl2/src/gl/Ubo.js';
import { writeAnchorRel } from '../packages/acgl2/src/anchorRel.js';
import { frame, rig } from './_harness/acgl2WorldRig.ts';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';

describe('the fog origin upload allocates nothing per frame', () => {
  it('writeAnchorRel + packFrame with the camera swinging on its boom: flat in the young generation (positive control: one Float64Array a frame is seen)', () => {
    const out = new Float32Array(FRAME_FLOATS);
    const origin = new Float64Array(4);
    const cam = new Float64Array([5000, 36, 7200]);
    const char = new Float64Array([5002.5, 31.5, 7204]);
    const input: FrameUboInput = { view: new Float64Array(16), proj: new Float32Array(16), sunDir: new Float32Array(3), sunColor: new Float32Array(3), ambient: new Float32Array(3), objectAmbientScale: 1, fog: { color: new Float32Array(3), near: 150, far: 2400 }, outputSrgb: true, time: 0, fogOrigin: origin };
    let n = 0, on = 0;
    const once = (): void => {
      const yaw = (++n % 72) * 5 * (Math.PI / 180);
      cam[0] = char[0] - Math.sin(yaw) * 10; cam[2] = char[2] - Math.cos(yaw) * 10;
      origin[3] = writeAnchorRel(char, cam, origin, 0) ? 1 : 0;
      on += origin[3];
      packFrame(out, input);
    };
    const steady = allocPerFrame(once, { frames: 2000, warmup: 20_000 });
    expect(on, 'control: the origin really was on while measured').toBeGreaterThan(1000);
    expect(out[44 + 3], 'and it reached the block').toBe(1);
    expect(steady.bytesPerFrame, describeAlloc(steady)).toBeGreaterThan(-1);
    expect(steady.bytesPerFrame, describeAlloc(steady)).toBeLessThan(5);
    // the clamp branch (the character about 90 m below the camera: full zoom-out pitched down), same machinery
    char[1] = cam[1] - 90;
    on = 0;
    const clamped = allocPerFrame(once, { frames: 2000, warmup: 20_000 });
    expect(on, 'control: the clamp branch really ran with the origin on').toBeGreaterThan(1000);
    expect(Math.hypot(origin[0], origin[1], origin[2]), 'and the offset was clamped to 64 m').toBeCloseTo(64, 3);
    expect(clamped.bytesPerFrame, `clamp branch ${describeAlloc(clamped)}`).toBeGreaterThan(-1);
    expect(clamped.bytesPerFrame, `clamp branch ${describeAlloc(clamped)}`).toBeLessThan(5);
    const ctl = positiveControl();
    expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
  });

  it('World.updateUniforms with the origin on allocates nothing, with it on or off (Classic)', () => {
    const r = rig();
    const f = frame([5000, 36, 7200]);
    f.env.fog = { color: new Float32Array([0.5, 0.5, 0.6]), near: 150, far: 2400 };
    f.anchorChar = new Float64Array([5002.5, 31.5, 7204]);
    const cam = f.cameraPos as Float64Array;
    let n = 0;
    const once = (): void => {
      const yaw = (++n % 72) * 5 * (Math.PI / 180);
      cam[0] = 5002.5 - Math.sin(yaw) * 10; cam[2] = 7204 - Math.cos(yaw) * 10;
      r.w.updateUniforms(f);
    };
    r.fake.setQuiet(true);
    try {
      f.fogFromCharacter = false;
      const off = allocPerFrame(once, { frames: 1000, warmup: 20_000 });
      f.fogFromCharacter = true;
      const on = allocPerFrame(once, { frames: 1000, warmup: 20_000 });
      expect(off.bytesPerFrame, `off (Classic) ${describeAlloc(off)}`).toBeLessThan(5); // the baseline: today's upload allocates nothing, so an absolute bound is meaningful
      expect(on.bytesPerFrame, `on ${describeAlloc(on)} | off ${describeAlloc(off)}`).toBeLessThan(5);
      // the clamp branch: the character about 90 m below the camera (full zoom-out pitched down)
      (f.anchorChar as Float64Array)[1] = (f.cameraPos as Float64Array)[1] - 90;
      const g = new Float64Array(3); // a typed array like every real caller's: a plain array here would add a map to writeAnchorRel's store feedback and the probe would measure that
      once();
      writeAnchorRel(f.anchorChar, f.cameraPos, g, 0);
      expect(Math.hypot(g[0], g[1], g[2]), 'the probe really is in the clamp branch (offset 64 m, not the 90 m it was)').toBeCloseTo(64, 3);
      const clamped = allocPerFrame(once, { frames: 1000, warmup: 20_000 });
      expect(clamped.bytesPerFrame, `clamp branch ${describeAlloc(clamped)}`).toBeLessThan(5);
      const ctl = positiveControl();
      expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    } finally { r.fake.setQuiet(false); }
  });
});
