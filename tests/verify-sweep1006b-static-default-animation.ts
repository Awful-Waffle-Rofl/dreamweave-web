/**
 * SWEEP1006B.world-objects.dat-static-objects-dungeon-building (C3-z) - the StaticAnimationDriver, three-free.
 *
 * DAT statics (EnvCell stabs, landblock objects, scenery) loop their Setup's DefaultAnimation as every retail static CPhysicsObj does (CPhysicsObj::InitDefaults @ 005139d0,
 * CPhysics::UseTime @ 00509950 -> animate_static_object @ 00513df0: CPartArray::Update(dt), the parts posed, process_hooks; a step longer than HUGE_QUANTUM only resets the
 * clock). acgl2 draws and steps the animated statics (tests/verify-acgl2-static-anim*.ts); this driver runs what acgl2 does not: the animation's HOOKS, on a record, and the
 * part frames a part-attached emitter rides.
 *
 * The old three-node driver was proven by these same retail rules (loop at 30 fps from frame 0, hooks fired as frames are stepped over, HUGE_QUANTUM reset, streamed-miss
 * arrival, detach); each of them is kept below on records. This file imports no three.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Animation } from '@ac/dat-parser/file-types/Animation.js';
import type { AnimationHook } from '@ac/dat-parser/file-types/AnimationHook.js';
import { AnimationHookType } from '@ac/dat-parser/file-types/AnimationHook.js';
import { ObjectRecordStore, type ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { setPoseBlend } from '../packages/world-geom/src/AnimationPlayer.js';
import { HUGE_QUANTUM, StaticAnimationDriver } from '../packages/renderer/src/world/StaticAnimationDriver.js';
import { StaticAnchorRecords } from '../packages/renderer/src/world/StaticAnchorRecords.js';
import { makeRecordEmitterFrameSource } from '../packages/renderer/src/effects/RecordEmitterFrame.js';
import { setStaticPartFramePublisher } from '../packages/renderer/src/models/PartRecordLink.js';

const ID = { w: 1, x: 0, y: 0, z: 0 };
const SOUND = AnimationHookType.SoundTweaked;
const POSE = [10, 20, 30, 0, 0, 0, 1, 1];

/** A 2-part, `n`-frame animation: part 0 rises 1 m (AC z) per frame; frame 1 carries `hook`. */
function fakeAnim(n = 4, hook: number | null = AnimationHookType.CreateParticle): Animation {
  const partFrames = Array.from({ length: n }, (_, f) => ({
    frames: [{ origin: { x: 0, y: 0, z: f }, orientation: ID }, { origin: { x: 2, y: 0, z: 0 }, orientation: ID }],
    hooks: f === 1 && hook !== null ? [{ hookType: hook, direction: 0, axis: { x: 0, y: 0, z: 1 } } as unknown as AnimationHook] : [],
  }));
  return { id: 0x03000001, flags: 0, numParts: 2, numFrames: n, posFrames: [], partFrames } as unknown as Animation;
}

/** A script anchor's record, as StaticAnchorRecords makes one. */
function anchorRecord(): ObjectRecord {
  const store = new ObjectRecordStore();
  const rec = store.acquire(1);
  rec.pos[0] = 10; rec.pos[1] = 20; rec.pos[2] = 30;
  rec.quat[3] = 1; rec.objScale = 1;
  return rec;
}
const yOf = (rec: ObjectRecord, part: number): number => {
  const p = { x: 0, y: 0, z: 0 }, q = { x: 0, y: 0, z: 0, w: 1 };
  rec.partWorldFrameInto(part, p, q);
  return p.y - 20; // the root's y is 20
};

describe('StaticAnimationDriver (records)', () => {
  afterEach(() => { setPoseBlend(true); });

  it('a static with a script anchor starts at frame 0 when added and loops at 30 fps (the part frames an emitter rides)', () => {
    setPoseBlend(false); // the loop is read off the parts: the whole keyframe, so with the keyframe pose blend off
    const anim = fakeAnim(4, null);
    const driver = new StaticAnimationDriver({ loadAnimation: (id) => (id === 0x03000001 ? anim : null) });
    const rec = anchorRecord();
    rec.wantPartFrames = 1;
    const h = driver.add({ animId: 0x03000001, anchor: rec, pose: POSE, setup: null });
    expect(driver.count).toBe(1);
    expect(driver.isAnimating(rec)).toBe(true);
    driver.update(1 / 30 + 1e-6);
    expect(yOf(rec, 0)).toBe(1); // AC z -> scene y
    driver.update(2 / 30);
    expect(yOf(rec, 0)).toBe(3);
    driver.update(1 / 30); // wraps back to frame 0
    expect(yOf(rec, 0)).toBe(0);
    driver.remove(h);
    expect(driver.count).toBe(0);
    expect(driver.isAnimating(rec)).toBe(false);
  });

  it('part frames are written only while an emitter wants them (wantPartFrames)', () => {
    setPoseBlend(false);
    const driver = new StaticAnimationDriver({ loadAnimation: () => fakeAnim(4, null) });
    const rec = anchorRecord();
    driver.add({ animId: 0x03000001, anchor: rec, pose: POSE, setup: null });
    driver.update(1 / 30 + 1e-6);
    expect(rec.partFrameStamp).toBe(0);
    rec.wantPartFrames = 1;
    driver.update(1 / 30 + 1e-6);
    expect(rec.partFrameStamp).toBeGreaterThan(0);
  });

  it('fires the animation hooks on the static\'s record (process_hooks)', () => {
    const onHook = vi.fn();
    const driver = new StaticAnimationDriver({ loadAnimation: () => fakeAnim(4), onHook });
    const rec = anchorRecord();
    driver.add({ animId: 0x03000001, anchor: rec, pose: POSE, setup: null });
    driver.update(2 / 30 + 1e-6); // steps over frames 0 and 1
    expect(onHook).toHaveBeenCalledTimes(1);
    expect(onHook.mock.calls[0][0].hookType).toBe(AnimationHookType.CreateParticle);
    expect(onHook.mock.calls[0][1]).toBe(rec);
  });

  it('SetOmega is not forwarded (acgl2 spins the statics it holds; the script player\'s omega is a mover\'s)', () => {
    const onHook = vi.fn();
    const driver = new StaticAnimationDriver({ loadAnimation: () => fakeAnim(4, AnimationHookType.SetOmega), onHook });
    driver.add({ animId: 0x03000001, anchor: anchorRecord(), pose: POSE, setup: null });
    driver.update(2 / 30 + 1e-6);
    expect(onHook).not.toHaveBeenCalled();
  });

  it('TransparentPart is not forwarded either (acgl2 ramps the translucency of the part it draws)', () => {
    const onHook = vi.fn();
    const driver = new StaticAnimationDriver({ loadAnimation: () => fakeAnim(4, AnimationHookType.TransparentPart), onHook });
    driver.add({ animId: 0x03000001, anchor: anchorRecord(), pose: POSE, setup: null });
    driver.update(2 / 30 + 1e-6);
    expect(onHook).not.toHaveBeenCalled();
  });

  describe('an emitter that starts on a part (the publisher)', () => {
    afterEach(() => { setStaticPartFramePublisher(null); setPoseBlend(true); });
    const ANCHOR = () => ({ position: { x: 10, y: 20, z: 30 }, quaternion: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1 } });

    it('reads the part frames the static stands at NOW on its first read, not the rest frames or a frame late (it starts after this frame\'s step, claiming frames nobody wrote yet)', () => {
      setPoseBlend(false);
      const records = new StaticAnchorRecords();
      const driver = new StaticAnimationDriver({ loadAnimation: () => fakeAnim(4, null) });
      records.installPublisher((r) => driver.publish(r));
      const anchor = ANCHOR();
      const rec = records.link(anchor, null);
      driver.add({ animId: 0x03000001, anchor: rec, pose: POSE, setup: null });
      driver.update(1 / 30 + 1e-6); // frame 1
      driver.update(1 / 30); // frame 2: nothing wanted the part frames, so none were written
      expect(rec.partFrameStamp).toBe(0);
      // an emitter born AFTER the driver's step (a script step with a start time, run by the script player) claims the frames and reads at once
      const src = makeRecordEmitterFrameSource(anchor, rec, { x: 0, y: 0, z: 0 }, 0);
      expect(rec.wantPartFrames).toBe(1);
      const p = { x: 0, y: 0, z: 0 }, q = { x: 0, y: 0, z: 0, w: 1 };
      expect(src.getFrame(p, q)).toBe(true);
      expect(p.y - 20, 'part 0 rises 1 m (AC z -> scene y) per frame: frame 2').toBe(2);
      expect(rec.partFrameStamp).toBeGreaterThan(0);
      src.release!();
    });

    it('publish is false for a record no looping static runs on (a foreign record, or one whose static is gone)', () => {
      const driver = new StaticAnimationDriver({ loadAnimation: () => fakeAnim(4, null) });
      const rec = anchorRecord();
      expect(driver.publish(rec)).toBe(false);
      const h = driver.add({ animId: 0x03000001, anchor: rec, pose: POSE, setup: null });
      expect(driver.publish(rec)).toBe(true);
      driver.remove(h);
      expect(driver.publish(rec)).toBe(false);
    });
  });

  it('a step longer than HUGE_QUANTUM does not advance (no hook); remove stops the static', () => {
    const onHook = vi.fn();
    const driver = new StaticAnimationDriver({ loadAnimation: () => fakeAnim(4), onHook });
    const rec = anchorRecord();
    const h = driver.add({ animId: 0x03000001, anchor: rec, pose: POSE, setup: null });
    driver.update(HUGE_QUANTUM + 0.5);
    expect(onHook).not.toHaveBeenCalled();
    driver.remove(h);
    driver.update(2 / 30 + 1e-6);
    expect(onHook).not.toHaveBeenCalled();
  });

  it('the record going back to its store (the anchor unlinked) ends the loop without a remove', () => {
    const onHook = vi.fn();
    const records = new StaticAnchorRecords();
    const anchor = { position: { x: 1, y: 2, z: 3 }, quaternion: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1 } };
    const rec = records.link(anchor, null);
    const driver = new StaticAnimationDriver({ loadAnimation: () => fakeAnim(4), onHook });
    driver.add({ animId: 0x03000001, anchor: rec, pose: POSE, setup: null });
    records.unlink(anchor);
    driver.update(2 / 30 + 1e-6);
    expect(onHook).not.toHaveBeenCalled();
    expect(driver.count).toBe(0);
  });

  describe('a static with no script anchor', () => {
    const plain = () => {
      const records = new StaticAnchorRecords();
      return { records, deps: { acquirePlain: (pose: ArrayLike<number>, setup: never) => records.acquirePlain(pose, setup), releasePlain: (r: ObjectRecord) => { records.releasePlain(r); } } };
    };

    it('runs only when its animation has a sound hook, on a node-less record at its pose; remove releases the record', () => {
      const { records, deps } = plain();
      const onHook = vi.fn();
      const driver = new StaticAnimationDriver({ loadAnimation: () => fakeAnim(4, SOUND), onHook, ...deps });
      const h = driver.add({ animId: 0x03000001, anchor: null, pose: POSE, setup: null });
      expect(records.plainSize).toBe(1);
      expect(driver.count).toBe(1);
      driver.update(2 / 30 + 1e-6);
      expect(onHook).toHaveBeenCalledTimes(1);
      const rec = onHook.mock.calls[0][1] as ObjectRecord;
      expect([rec.pos[0], rec.pos[1], rec.pos[2]]).toEqual([10, 20, 30]);
      driver.remove(h);
      expect(records.plainSize).toBe(0);
      expect(records.store.size).toBe(0);
    });

    it('costs nothing when the animation has no sound hook (acgl2 steps it): no record, no step', () => {
      const { records, deps } = plain();
      const onHook = vi.fn();
      for (const hook of [null, AnimationHookType.CreateParticle, AnimationHookType.TransparentPart]) {
        const driver = new StaticAnimationDriver({ loadAnimation: () => fakeAnim(4, hook), onHook, ...deps });
        driver.add({ animId: 0x03000001, anchor: null, pose: POSE, setup: null });
        driver.update(2 / 30 + 1e-6);
        expect(driver.count).toBe(0);
      }
      expect(records.plainSize).toBe(0);
      expect(onHook).not.toHaveBeenCalled();
    });

    it('without an acquirePlain dep nothing runs (a host that wants no node-less records)', () => {
      const driver = new StaticAnimationDriver({ loadAnimation: () => fakeAnim(4, SOUND) });
      driver.add({ animId: 0x03000001, anchor: null, pose: POSE, setup: null });
      expect(driver.count).toBe(0);
    });
  });

  // STATIC.anim-retry-cap - a streamed miss waits for the file's arrival however long it takes (the old 600-update cap gave up after ~10-20 s).
  it('an animation not readable yet (streamed DAT miss) starts once it arrives, even after 1000 updates', async () => {
    let ready = false;
    let arrive!: () => void;
    const animationPending = vi.fn((): Promise<void> | null => new Promise<void>((r) => { arrive = r; }));
    const driver = new StaticAnimationDriver({ loadAnimation: () => (ready ? fakeAnim(4) : null), animationPending });
    const rec = anchorRecord();
    driver.add({ animId: 0x03000001, anchor: rec, pose: POSE, setup: null });
    expect(driver.count).toBe(0);
    for (let i = 0; i < 1000; i++) driver.update(1 / 60);
    expect(driver.count).toBe(0);
    expect(animationPending).toHaveBeenCalledTimes(1); // waits, does not poll
    ready = true;
    arrive();
    await new Promise<void>((r) => setTimeout(r, 0));
    driver.update(1 / 60);
    expect(driver.count).toBe(1);
    expect(driver.isAnimating(rec)).toBe(true);
  });

  it('an animation known absent (no arrival to wait for) is given up at once; remove drops a waiting one', async () => {
    const loadAnimation = vi.fn(() => null);
    const driver = new StaticAnimationDriver({ loadAnimation, animationPending: () => null });
    driver.add({ animId: 0x03000001, anchor: anchorRecord(), pose: POSE, setup: null });
    for (let i = 0; i < 5; i++) driver.update(1 / 60);
    expect(loadAnimation).toHaveBeenCalledTimes(1);

    let arrive!: () => void;
    const ready = { v: false };
    const d2 = new StaticAnimationDriver({ loadAnimation: () => (ready.v ? fakeAnim(4) : null), animationPending: () => new Promise<void>((r) => { arrive = r; }) });
    const waiting = anchorRecord();
    const h = d2.add({ animId: 0x03000001, anchor: waiting, pose: POSE, setup: null });
    d2.remove(h);
    ready.v = true;
    arrive();
    await new Promise<void>((r) => setTimeout(r, 0));
    d2.update(1 / 60);
    expect(d2.isAnimating(waiting)).toBe(false);
    expect(d2.count).toBe(0);
  });

  it('an animation with no frames never runs', () => {
    const driver = new StaticAnimationDriver({ loadAnimation: () => fakeAnim(0) });
    driver.add({ animId: 0x03000001, anchor: anchorRecord(), pose: POSE, setup: null });
    expect(driver.count).toBe(0);
  });
});
