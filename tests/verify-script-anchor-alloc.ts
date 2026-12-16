/**
 * C1b-3b: the script player's per-frame sweep of anchor records (`born`: the epoch each anchor had when the player first held state for it, so a record handed back to its
 * pool is stopped) allocates nothing. 200 anchors the player holds a flag for (suspended), no scripts: the frame is the player's own `update` with nothing queued, which is
 * the sweep alone. Modelled on verify-acgl2-markers-alloc.ts (own file: allocation probes want a warm function and no neighbours).
 */
import { describe, expect, it } from 'vitest';
import { PhysicsScriptPlayer } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';
import { ObjectRecordStore } from '@ac/world-geom/records/objectRecord.js';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';

describe('the script player\'s anchor sweep allocates nothing per frame', () => {
  it('update() over 200 held anchor records, steady: under the probe ceiling, with a positive control', () => {
    const player = new PhysicsScriptPlayer({
      spellEffects: {} as never, soundPlayer: {} as never, loadEmitterInfo: () => null, getListenerPos: () => ({ x: 0, y: 0, z: 0 }),
    });
    const store = new ObjectRecordStore();
    for (let g = 1; g <= 200; g++) player.setAnchorSuspended(store.acquire(g), true);
    const step = (): void => player.update(1 / 60);
    for (let i = 0; i < 8; i++) step();
    const got = allocPerFrame(step, { frames: 2000, warmup: 20000 });
    console.log(`PhysicsScriptPlayer.update sweep: ${describeAlloc(got)}`);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeGreaterThan(-1);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(8);
    const ctl = positiveControl();
    expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
  });
});
