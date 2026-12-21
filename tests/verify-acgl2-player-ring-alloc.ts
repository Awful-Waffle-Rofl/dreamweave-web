/**
 * The player ring host allocates nothing per frame once its meshes exist (a standing frame, and a walking frame that changes the slope every frame), after the review of #839. Its own file,
 * away from the behaviour tests (allocation probes need a warm function that other tests have not shaped differently), modelled on verify-acgl2-markers-alloc.ts.
 */
import { describe, expect, it } from 'vitest';
import { PlayerRingHost, type PlayerRingEnv } from '../packages/renderer/src/dreamweave/acgl2/playerRingHost.ts';
import { MarkerRecord } from '../packages/world-geom/src/records/markers.ts';
import { ObjectRecord } from '../packages/world-geom/src/records/objectRecord.ts';
import { cameraRecordOf } from './_harness/cameraRecordOf.ts';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';

describe('the player ring allocates nothing per frame', () => {
  it('the host steady frames allocate nothing, and a tilt every frame adds nothing, with a positive control', () => {
    const rec = new MarkerRecord();
    const self = new ObjectRecord();
    self.drawn = true; self.hidden = false; self.cellId = 0; self.pos[0] = 10; self.pos[1] = 5; self.pos[2] = 20;
    const cam = cameraRecordOf({ position: [10, 7, 25] });
    const subject = { record: self, setupId: 7 };
    // Plain state in typed arrays (a captured `let` double would allocate on every store, and the test must measure the host).
    const st = new Float64Array(3); // x, gradient, toggle
    st[1] = 0.3; // a slope on purpose: the steady frame must not box the gradients (CI's V8 read 16 B/frame when they were passed to the tilt as arguments)
    const env: PlayerRingEnv = {
      markerRecord: () => rec, selfShadowSubject: () => subject, cameraRecord: () => cam,
      groundHeight: (x) => 5 + st[1] * x,
    };
    const host = new PlayerRingHost();
    const step = (): void => { rec.begin(); host.write(true, env); };
    for (let i = 0; i < 20; i++) step();
    const steady = allocPerFrame(step, { frames: 2000, warmup: 20000 });
    expect(steady.bytesPerFrame, describeAlloc(steady)).toBeGreaterThan(-1);
    expect(steady.bytesPerFrame, describeAlloc(steady)).toBeLessThan(8);
    // The player walks 0.2 m a frame (a ground lookup every frame: three env calls, whose boxed return values are the env's, not the host's).
    const walk = (): void => { self.pos[0] += 0.2; self.pos[1] = 5 + st[1] * self.pos[0]; step(); };
    // The same walk with the gradient also changing every frame (a tilt of both meshes every frame).
    const walkTilt = (): void => { st[2] = 1 - st[2]; st[1] = st[2] === 1 ? 0.5 : 0.3; walk(); };
    for (let i = 0; i < 20; i++) walkTilt();
    const t0 = host.touches; walkTilt();
    expect(host.touches).toBe(2); // sanity: it did tilt on that frame
    void t0;
    const base = allocPerFrame(walk, { frames: 2000, warmup: 20000 });
    const tilt = allocPerFrame(walkTilt, { frames: 2000, warmup: 20000 });
    expect(tilt.bytesPerFrame - base.bytesPerFrame, `${describeAlloc(tilt)} vs ${describeAlloc(base)}`).toBeLessThan(8);
    const ctl = positiveControl();
    expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
  });
});
