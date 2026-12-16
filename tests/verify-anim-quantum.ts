/**
 * 30 Hz limb posing (H8, opt in; each test turns it on explicitly, the module default is pinned in verify-anim-every-frame-default.ts): another object's parts are recomposed at most once per 1/30 s (retail CPhysics::UseTime @ 00509950 runs update_object
 * only after MIN_QUANTUM has accumulated), and between ticks the part nodes AND the frames the acgl2 feed reads (`posedFrames`) keep the last
 * pose. Driven through AnimatedEntity with a stubbed MotionManager, so no dat is needed.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import type { Frame } from '@ac/dat-parser/file-types/Frame.js';
import { AnimatedEntity, POSE_MIN_QUANTUM, animQuantumEnabled, setAnimQuantum, animQuantumAll, setAnimQuantumAll, animQuantumBlend, setAnimQuantumBlend } from '../packages/renderer/src/animation/AnimatedEntity.js';

beforeEach(() => { setAnimQuantum(true); });
afterEach(() => { setAnimQuantum(false); setAnimQuantumAll(false); setAnimQuantumBlend(false); });

function frame(x: number): Frame {
  return { origin: { x, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } };
}

/** An entity with one part whose pose is `pose.x` (the stubbed player's current frame), counting the sequence steps. */
function rig() {
  const e = new AnimatedEntity({} as DatDatabase);
  // What the pose shows for part 0: the frames the object's record is written from (AnimatedEntity owns no node).
  const part = { get position() { return { x: e.posedFrames()[0].origin.x }; } };
  const pose = { x: 0, steps: 0, blend: 0 };
  Object.assign(e.motionManager, {
    update: () => { pose.steps++; },
    // A fresh array of fresh frames each call, like the non-blend player: the held copy must not alias it.
    getPartTransforms: () => [frame(pose.x + pose.blend)],
    // The whole keyframe: what the 30 Hz pose reads (pose.blend is the offset the blended pose adds on top of it).
    getKeyframePose: () => [frame(pose.x)],
  });
  return { e, part, pose };
}

describe('animquantum: pose recompose quantum', () => {
  it('reports its state: on (turned on by beforeEach), the own-character test knob and the blend off by default', () => {
    expect(animQuantumEnabled()).toBe(true);
    expect(animQuantumAll()).toBe(false);
    expect(animQuantumBlend()).toBe(false);
    expect(setAnimQuantum(false)).toBe(false);
    expect(animQuantumEnabled()).toBe(false);
    expect(setAnimQuantumAll(true)).toBe(true);
    expect(setAnimQuantumBlend(true)).toBe(true);
  });

  it('writes the first pose at once, then only once a quantum has accumulated', () => {
    const { e, part, pose } = rig();
    setAnimQuantum(true);
    const dt = 0.01; // a 100 fps frame: 3 frames make 0.03 < 1/30, the 4th reaches it
    pose.x = 1; e.updateQuantised(dt);
    expect(part.position.x).toBe(1);
    const written: number[] = [];
    for (let i = 2; i <= 9; i++) { pose.x = i; e.updateQuantised(dt); written.push(part.position.x); }
    // frames 2,3,4 hold pose 1; frame 5 (0.04 carried) writes pose 5; 6,7,8 hold; 9 writes 9
    expect(written).toEqual([1, 1, 1, 5, 5, 5, 5, 9]);
    expect(pose.steps).toBe(9); // the sequence itself still steps every frame
  });

  it('a frame of at least the quantum poses every call (a 30 Hz or slower frame loses nothing)', () => {
    const { e, part, pose } = rig();
    setAnimQuantum(true);
    for (let i = 1; i <= 4; i++) { pose.x = i; e.updateQuantised(POSE_MIN_QUANTUM); expect(part.position.x).toBe(i); }
  });

  it('posedFrames is the held copy, not the player live frames, and does not alias the player buffer', () => {
    const { e, pose } = rig();
    setAnimQuantum(true);
    pose.x = 1; e.updateQuantised(0.01);
    pose.x = 2; e.updateQuantised(0.01);
    expect(e.posedFrames()[0].origin.x).toBe(1); // a live read would say 2
    pose.x = 3; e.updateQuantised(0.01); e.updateQuantised(0.01); e.updateQuantised(0.01); // 0.04 carried since the write: due
    expect(e.posedFrames()[0].origin.x).toBe(3);
  });

  it('an object that drops from updateQuantised to the plain update does not leave a stale held pose', () => {
    const { e, part, pose } = rig();
    setAnimQuantum(true);
    pose.x = 1; e.updateQuantised(0.01);
    expect(e.posedFrames()[0].origin.x).toBe(1);
    pose.x = 2; e.update(0.001); // the catch-all loop: nodes pose live, far below any quantum
    expect(part.position.x).toBe(2);
    expect(e.posedFrames()[0].origin.x).toBe(2); // equals the live frames, not the held 1
    pose.x = 3; e.updateQuantised(0.001); // back on the quantised path: nothing held, so it poses at once
    expect(part.position.x).toBe(3);
  });

  it('with the knob off posedFrames is the player live frames', () => {
    const { e, pose } = rig();
    pose.x = 7;
    expect(e.posedFrames()[0].origin.x).toBe(7);
    setAnimQuantum(true);
    pose.x = 1; e.updateQuantised(0.01);
    setAnimQuantum(false);
    pose.x = 9;
    expect(e.posedFrames()[0].origin.x).toBe(9);
  });

  it('a pose held before the knob was switched off and on again is stale and is rewritten at once', () => {
    const { e, part, pose } = rig();
    setAnimQuantum(true);
    pose.x = 1; e.updateQuantised(0.01);
    setAnimQuantum(false);
    pose.x = 5; e.update(0.01); // the unquantised path poses the nodes
    expect(part.position.x).toBe(5);
    setAnimQuantum(true);
    pose.x = 6; e.updateQuantised(0.005); // far below the quantum, but the held pose is from before the switch
    expect(part.position.x).toBe(6);
    expect(e.posedFrames()[0].origin.x).toBe(6);
  });

  it('poseCurrent drops the held pose: the current sequence frame shows now and the next 30 Hz tick writes at once', () => {
    const { e, part, pose } = rig();
    setAnimQuantum(true);
    pose.x = 1; e.updateQuantised(0.01);
    pose.x = 2; e.poseCurrent();
    expect(part.position.x).toBe(2); // the held pose is gone: the live frame shows
    expect(e.posedFrames()[0].origin.x).toBe(2);
    pose.x = 4; e.updateQuantised(0.001); // nothing held after poseCurrent: posed at once
    expect(part.position.x).toBe(4);
    pose.x = 7; e.updateQuantised(0.001); // and held again from there
    expect(part.position.x).toBe(4);
  });

  it('update on an entity that is not everyFrame poses on the 30 Hz ticks; an everyFrame entity poses on every call', () => {
    const other = rig(), own = rig();
    other.e.everyFrame = false;
    expect(own.e.everyFrame).toBe(true); // the default: a new entity is the every-frame one
    const seenOther: number[] = [], seenOwn: number[] = [];
    for (let i = 1; i <= 8; i++) {
      other.pose.x = i; other.e.update(0.01); seenOther.push(other.part.position.x);
      own.pose.x = i; own.e.update(0.01); seenOwn.push(own.part.position.x);
    }
    expect(seenOther).toEqual([1, 1, 1, 1, 5, 5, 5, 5]);
    expect(seenOwn).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('?animquantum=0: nobody is quantised; ?animquantum=all: the everyFrame entity is too', () => {
    const other = rig(), own = rig();
    other.e.everyFrame = false;
    setAnimQuantum(false);
    for (let i = 1; i <= 4; i++) { other.pose.x = i; other.e.update(0.01); own.pose.x = i; own.e.update(0.01); }
    expect(other.part.position.x).toBe(4);
    expect(own.part.position.x).toBe(4);
    setAnimQuantum(true); setAnimQuantumAll(true);
    own.pose.x = 5; own.e.update(0.01); // the held pose from before the switch is stale: written at once
    own.pose.x = 6; own.e.update(0.01);
    expect(own.part.position.x).toBe(5); // held
  });

  it('the 30 Hz pose is the whole keyframe by default and the blended pose with the blend knob', () => {
    const { e, part, pose } = rig();
    pose.x = 1; pose.blend = 0.5;
    e.updateQuantised(0.01);
    expect(part.position.x).toBe(1); // keyframe, not 1.5
    expect(e.posedFrames()[0].origin.x).toBe(1);
    setAnimQuantumBlend(true);
    pose.x = 2; e.updateQuantised(0.01); // the held pose is stale after the switch: rewritten at once
    expect(part.position.x).toBe(2.5);
  });
});
