/**
 * A looping DAT static's SetOmega spin, as retail applies it (three.js renderer, PhysicsScriptPlayer).
 *
 * Retail: CPhysics::UseTime @ 00509950 (the only caller) walks the static-animating objects and calls CPhysicsObj::animate_static_object @ 00513df0
 * once the object's own clock has passed MIN_QUANTUM (1/30 s); that step runs Frame::grotate @ 005357a0 with m_omegaVector itself - the call pushes the
 * vector's address with NO multiply by dt, so the angle is |omega| radians PER STEP - and a span over HUGE_QUANTUM (2 s) only resets the clock.
 * grotate composes q' = fq * q with fq = (sin(h) omega / |omega|, cos(h)), h = |omega| / 2, and ignores a vector shorter than F_EPSILON (0.0002).
 * A mover is different: CPhysicsObj::UpdatePhysicsInternal @ 00510700 grotates by omega * dt. Movers are not touched here.
 *
 * The AC quaternion (x, y, z, w) is the Y-up scene's (-x, -z, -y, w) (packages/world-geom/src/acFrame.ts). The expectation below is the AC-space
 * arithmetic written out from the decompiled grotate and mapped that way, so it does not share a line with the code under test.
 */
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import type { Animation } from '@ac/dat-parser/file-types/Animation.js';
import { AnimationHookType, type AnimationHook } from '@ac/dat-parser/file-types/AnimationHook.js';
import { PhysicsScriptPlayer } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';
import { StaticAnimationDriver, tagStaticDefaultAnimation, STATIC_ANIM_KEY } from '../packages/renderer/src/world/StaticAnimationDriver.js';
import { scriptAnchor } from '../packages/renderer/src/effects/ScriptAnchors.js';

type V3 = { x: number; y: number; z: number };

/** Frame::grotate on an AC quaternion [x, y, z, w], from the decompiled arithmetic. */
function grotate(q: number[], o: V3): number[] {
  const len = Math.hypot(o.x, o.y, o.z);
  if (!(len * len >= 0.0002 * 0.0002)) return q;
  const s = Math.sin(len / 2) / len, fx = s * o.x, fy = s * o.y, fz = s * o.z, fw = Math.cos(len / 2);
  const [qx, qy, qz, qw] = q;
  return [fw * qx + fx * qw + fy * qz - fz * qy, fw * qy + fy * qw + fz * qx - fx * qz, fw * qz + fz * qw + fx * qy - fy * qx, fw * qw - fx * qx - fy * qy - fz * qz];
}
/** The scene quaternion of an AC one: (-x, -z, -y, w). */
const scene = (q: number[]): THREE.Quaternion => new THREE.Quaternion(-q[0], -q[2], -q[1], q[3]);
const spunAfter = (n: number, o: V3): THREE.Quaternion => { let q = [0, 0, 0, 1]; for (let i = 0; i < n; i++) q = grotate(q, o); return scene(q); };
const angleOf = (q: THREE.Quaternion): number => 2 * Math.acos(Math.min(1, Math.abs(q.w)));
const same = (a: THREE.Quaternion, b: THREE.Quaternion): void => {
  expect(Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + Math.abs(a.z - b.z) + Math.abs(a.w - b.w)).toBeLessThan(1e-9);
};

const setOmega = (axis: V3): AnimationHook => ({ hookType: AnimationHookType.SetOmega, direction: 0, axis }) as unknown as AnimationHook;
const player = (): PhysicsScriptPlayer => new PhysicsScriptPlayer({ getListenerPos: () => ({ x: 0, y: 0, z: 0 }) } as never);
/** A looping static's anchor, as the StaticAnimationDriver tags it. */
function staticAnchor(): THREE.Group {
  const g = new THREE.Group();
  tagStaticDefaultAnimation(g, 0x020005ac, 0x03000751);
  return g;
}

const OMEGA: V3 = { x: 0.03, y: -0.02, z: 0.05 };

describe('SetOmega on a looping DAT static: retail step rate, angle and direction', () => {
  it('spins |omega| radians per STEP, once per MIN_QUANTUM (every second 0.02 s frame), about the AC axis mapped as an orientation is', () => {
    const p = player(), a = staticAnchor();
    p.executeHook(setOmega(OMEGA), scriptAnchor(a));
    expect(a.userData[STATIC_ANIM_KEY]).toBeDefined();
    for (let f = 1; f <= 40; f++) {
      p.update(0.02);
      same(a.quaternion, spunAfter(Math.floor(f / 2), OMEGA)); // 0.02 s, then 0.04 >= 1/30: a step on every second frame
    }
  });

  it('turns the way retail does: omega.z < 0 gives a positive scene-Y component (the old un-negated map gave a negative one)', () => {
    const p = player(), a = staticAnchor();
    p.executeHook(setOmega({ x: 0, y: 0, z: -0.0384 }), scriptAnchor(a));
    p.update(0.04);
    expect(a.quaternion.y).toBeGreaterThan(0);
    expect(a.quaternion.y).toBeCloseTo(Math.sin(0.0384 / 2), 9);
    expect(a.quaternion.x).toBe(0);
    expect(a.quaternion.z).toBe(0);
  });

  it('is fast: a one-second run at 60 Hz turns about 30 steps of |omega|, not |omega| * 1 s', () => {
    const p = player(), a = staticAnchor();
    const o = { x: 0, y: 0, z: -0.0384 };
    p.executeHook(setOmega(o), scriptAnchor(a));
    for (let f = 0; f < 60; f++) p.update(1 / 60);
    expect(angleOf(a.quaternion)).toBeCloseTo(30 * 0.0384, 6);
    expect(angleOf(a.quaternion)).toBeGreaterThan(10 * 0.0384);
  });

  it('a span over HUGE_QUANTUM only resets the clock (no spin), and the next quantum spins again', () => {
    const p = player(), a = staticAnchor();
    p.executeHook(setOmega(OMEGA), scriptAnchor(a));
    p.update(3);
    same(a.quaternion, new THREE.Quaternion());
    p.update(0.05);
    same(a.quaternion, spunAfter(1, OMEGA));
  });

  it('a vector shorter than F_EPSILON turns nothing; a zero axis stops the spin', () => {
    const p = player(), a = staticAnchor();
    p.executeHook(setOmega({ x: 0.0001, y: 0, z: 0 }), scriptAnchor(a));
    for (let f = 0; f < 10; f++) p.update(0.05);
    same(a.quaternion, new THREE.Quaternion());
    p.executeHook(setOmega(OMEGA), scriptAnchor(a));
    p.update(0.05);
    const turned = a.quaternion.clone();
    p.executeHook(setOmega({ x: 0, y: 0, z: 0 }), scriptAnchor(a));
    for (let f = 0; f < 10; f++) p.update(0.05);
    same(a.quaternion, turned);
  });

  it('a long frame is ONE step, not a catch-up: update(1.5) turns exactly one |omega|', () => {
    const p = player(), a = staticAnchor();
    p.executeHook(setOmega(OMEGA), scriptAnchor(a));
    p.update(1.5); // 45 quanta have passed, but animate_static_object runs once and sets update_time = now
    same(a.quaternion, spunAfter(1, OMEGA));
    p.update(0.5);
    same(a.quaternion, spunAfter(2, OMEGA));
  });

  it('at 144 Hz a step needs five frames (5/144 s >= 1/30 s, four are 0.0278 s): 28 steps in a second, not 144', () => {
    const p = player(), a = staticAnchor();
    p.executeHook(setOmega(OMEGA), scriptAnchor(a));
    for (let f = 0; f < 144; f++) p.update(1 / 144);
    same(a.quaternion, spunAfter(28, OMEGA)); // frames 5, 10, ... 140
  });

  it('what counts as a static is the driver\'s own test (a truthy animation id): a tag of 0 is a mover', () => {
    const p = player(), a = new THREE.Group();
    a.userData[STATIC_ANIM_KEY] = 0; // tagStaticDefaultAnimation never writes it for no animation, and the driver ignores such a node
    p.executeHook(setOmega({ x: 0, y: 0, z: 0.5 }), scriptAnchor(a));
    p.update(0.001);
    expect(angleOf(a.quaternion)).toBeCloseTo(0.5 * 0.001, 9); // omega * dt, no quantum gate
  });

  it('two statics keep their own clocks', () => {
    const p = player(), a = staticAnchor(), b = staticAnchor();
    p.executeHook(setOmega(OMEGA), scriptAnchor(a));
    p.update(0.02);
    p.executeHook(setOmega(OMEGA), scriptAnchor(b)); // b starts a frame later
    p.update(0.02); // a: 0.04 -> a step; b: 0.02 -> not yet
    same(a.quaternion, spunAfter(1, OMEGA));
    same(b.quaternion, new THREE.Quaternion());
    p.update(0.02); // a: 0.02; b: 0.04 -> its step
    same(b.quaternion, spunAfter(1, OMEGA));
    same(a.quaternion, spunAfter(1, OMEGA));
  });

  it('a MOVER keeps omega * dt every update with the old axis map (UpdatePhysicsInternal @ 00510700 is not changed here)', () => {
    const p = player(), m = new THREE.Group(); // no STATIC_ANIM_KEY
    const o = { x: 0, y: 0, z: 0.5 };
    p.executeHook(setOmega(o), scriptAnchor(m));
    p.update(0.001); // no quantum gate for a mover
    expect(angleOf(m.quaternion)).toBeCloseTo(0.5 * 0.001, 9);
    p.update(0.5);
    expect(angleOf(m.quaternion)).toBeCloseTo(0.5 * 0.501, 9);
    expect(m.quaternion.y, 'un-negated (x, z, y) axis, as before').toBeGreaterThan(0);
    const before = m.quaternion.clone();
    p.update(3); // HUGE_QUANTUM: skipped
    same(m.quaternion, before);
  });

  it('end to end through the real StaticAnimationDriver: the hook the animation fires spins the tagged group by whole steps of |omega|', () => {
    const anim = {
      id: 0x03000751, flags: 0, numParts: 1, numFrames: 8, posFrames: [],
      partFrames: Array.from({ length: 8 }, (_, f) => ({ frames: [{ origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }], hooks: f === 1 ? [setOmega({ x: 0, y: 0, z: -0.0384 })] : [] })),
    } as unknown as Animation;
    const p = player();
    const driver = new StaticAnimationDriver({ loadAnimation: (id) => (id === 0x03000751 ? anim : null), onHook: (h, anchor) => p.executeHook(h, scriptAnchor(anchor)) });
    const g = new THREE.Group(), part = new THREE.Group(); part.name = 'part_0'; g.add(part);
    tagStaticDefaultAnimation(g, 0x020005ac, 0x03000751);
    driver.attach(g);
    for (let f = 0; f < 120; f++) { driver.update(0.02); p.update(0.02); }
    const steps = angleOf(g.quaternion) / 0.0384;
    expect(Math.abs(steps - Math.round(steps)), 'a whole number of |omega| steps').toBeLessThan(1e-6);
    expect(Math.round(steps)).toBeGreaterThan(40);
    expect(g.quaternion.y).toBeGreaterThan(0);
  });
});
