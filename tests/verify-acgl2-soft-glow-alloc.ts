/**
 * Soft glow edges allocate nothing per frame: the whole frame path with the effect on (the depth snapshot, the live vector written to every program bound, the marker decal draw) once the snapshot
 * texture and the meshes exist. Its own file, away from the behaviour tests (allocation probes need a quiet fake GL and a warm function), modelled on verify-acgl2-markers-alloc.ts.
 */
import { describe, expect, it } from 'vitest';
import * as v8 from 'node:v8';
import { MARKER_BLEND_ADDITIVE } from '../packages/acgl2/src/world/Markers.ts';
import { SOFT_DECAL } from '../packages/acgl2/src/draw/Pipelines.ts';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';

describe('the soft glow frame allocates nothing per frame once the snapshot exists', () => {
  it('drawAlpha with a live snapshot and a decal marker adds under the probe ceiling over the same frame with the effect off, with a positive control', () => {
    // Worst case on every machine (as verify-acgl2-player-ring-alloc.ts): no inlining, so a double passed to a call is boxed wherever it is passed.
    v8.setFlagsFromString('--no-turbo-inlining');
    try {
      const r = rig();
      (r.fake.gl as unknown as { getError: () => number }).getError = () => r.fake.gl.NO_ERROR; // the fake's getError returns undefined, which the first-blit check would read as a refusal
      const m = r.a.markers!;
      m.defineMesh(1, [0, 0, 5, 1, 0, 5, 0, 0, 6], [0, 1, 2]);
      const target = { framebuffer: null, width: 640, height: 480 };
      const f = frame([0, 0, 0]);
      const queue = (): void => { m.begin(); const it = m.next(); it.mesh = 1; it.blend = MARKER_BLEND_ADDITIVE; it.soft = SOFT_DECAL; m.active = true; };
      // Both frame objects have ONE shape (the host's frame input always carries `softGlow`, 0 when off): two shapes through beginFrame read 48 B/frame high on the one that differs, whatever it holds.
      const fOff = { ...f, softGlow: 0 };
      const fOn = { ...f, softGlow: 0.6 };
      const stepOn = (): void => { r.a.beginFrame(fOn); queue(); r.a.drawOpaque(target); r.a.drawAlpha(target); };
      const stepOff = (): void => { r.a.beginFrame(fOff); queue(); r.a.drawOpaque(target); r.a.drawAlpha(target); };
      for (let i = 0; i < 5; i++) stepOn(); // compiles and binds the soft variants, then allocates the snapshot texture
      expect(r.a.softGlowStats.captures).toBeGreaterThan(0);
      r.fake.setQuiet(true);
      for (let i = 0; i < 8; i++) { stepOn(); stepOff(); }
      const off = allocPerFrame(stepOff, { frames: 1500, warmup: 15000 });
      const on = allocPerFrame(stepOn, { frames: 1500, warmup: 15000 });
      console.log(`soft glow on: ${describeAlloc(on)}; off: ${describeAlloc(off)}`);
      expect(on.bytesPerFrame - off.bytesPerFrame, `on ${describeAlloc(on)} vs off ${describeAlloc(off)}`).toBeLessThan(8);
      const ctl = positiveControl();
      expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
      r.fake.setQuiet(false);
    } finally { v8.setFlagsFromString('--turbo-inlining'); }
  });
});
