/**
 * Objects whose Setup has no physics spheres keep their origin per frame.
 *
 * CPhysicsObj::UpdateObjectInternal @ 005156b0: an object without spheres
 * keeps its origin (set_frame with m_position's origin; only the orientation
 * moves). The placement path already honours this (RemotePhysics.resolvePlacement);
 * the per-frame update integrated velocity regardless, so a quest object with
 * no movement spheres and a nonzero velocity drifted / fell forever.
 * Missiles are not on this path: ServerObjectManager creates no
 * RemotePhysicsObject for a Missile object (MissilePhysics flies those).
 */
import { describe, expect, it } from 'vitest';
import { PhysicsState } from '@ac/shared';
import {
  RemotePhysicsObject, type PlacementShape, type RemotePhysicsEnv,
} from '../packages/renderer/src/world/RemotePhysics.js';

const CELL = 0x0363012f;
const START = { x: -2.261, y: -30.103, z: 40 };
const NO_SPHERES: PlacementShape = { spheres: [], stepDownHeight: 0 };
const ONE_SPHERE: PlacementShape = { spheres: [{ origin: { x: 0, y: 0, z: 0.1 }, radius: 0.1 }], stepDownHeight: 0.04 };
const env: RemotePhysicsEnv = { terrainHeight: () => null };

function body(state: number, omega = { x: 0, y: 0, z: 0 }): RemotePhysicsObject {
  return new RemotePhysicsObject({
    position: { cell: CELL, pos: { ...START }, orient: { w: 1, x: 0, y: 0, z: 0 } },
    state,
    velocity: { x: 3, y: 2, z: 1 },
    omega,
  });
}

function run(b: RemotePhysicsObject, seconds: number): void {
  const dt = 1 / 60;
  for (let t = 0; t < seconds; t += dt) b.update(dt, null, env, t);
}

describe('sphereless objects keep their origin on the per-frame path', () => {
  for (const [name, state] of [
    ['Gravity', PhysicsState.Gravity],
    ['no Gravity', 0],
  ] as const) {
    it(`a zero-sphere ${name} object with velocity stays at the server origin`, () => {
      const b = body(state);
      b.enterWorld(() => NO_SPHERES);
      run(b, 2);
      expect(b.pos.x).toBeCloseTo(START.x, 9);
      expect(b.pos.y).toBeCloseTo(START.y, 9);
      expect(b.pos.z).toBeCloseTo(START.z, 9);
    });

    it(`positive control: the same ${name} object WITH spheres still moves`, () => {
      const b = body(state);
      b.enterWorld(() => ONE_SPHERE);
      run(b, 2);
      expect(Math.hypot(b.pos.x - START.x, b.pos.y - START.y)).toBeGreaterThan(1);
    });
  }

  it('orientation still follows omega for a zero-sphere object', () => {
    const b = body(0, { x: 0, y: 0, z: 1 });
    b.enterWorld(() => NO_SPHERES);
    const ref = body(0, { x: 0, y: 0, z: 1 });
    ref.enterWorld(() => ONE_SPHERE);
    run(b, 1);
    run(ref, 1);
    expect(b.pos.z).toBeCloseTo(START.z, 9);
    expect(Math.abs(ref.orient.z)).toBeGreaterThan(0.01);
    expect(b.orient.z).toBeCloseTo(ref.orient.z, 9);
  });

  it('while the Setup is not loaded (shape null) the object moves as before', () => {
    const b = body(0);
    b.enterWorld(() => null);
    run(b, 1);
    expect(Math.hypot(b.pos.x - START.x, b.pos.y - START.y)).toBeGreaterThan(1);
  });

  // Outdoor cell with flat terrain at 0: the contact / landing state machine runs here
  // (an indoor cell keeps ground = pos.z and hides the stuck-airborne failure).
  const OUTDOOR = 0x03630020;
  const outdoorEnv: RemotePhysicsEnv = { terrainHeight: () => 0 };
  function outdoorBody(state: number, z = 50): RemotePhysicsObject {
    return new RemotePhysicsObject({
      position: { cell: OUTDOOR, pos: { x: 0, y: 0, z }, orient: { w: 1, x: 0, y: 0, z: 0 } },
      state,
      velocity: { x: 0, y: 0, z: 1 },
    });
  }
  function runIn(b: RemotePhysicsObject, e: RemotePhysicsEnv, seconds: number, t0 = 0): void {
    const dt = 1 / 60;
    for (let t = 0; t < seconds; t += dt) b.update(dt, null, e, t0 + t);
  }

  it('upward velocity does not strand a sphereless Gravity object airborne: a later server position still applies', () => {
    const b = outdoorBody(PhysicsState.Gravity);
    b.enterWorld(() => NO_SPHERES);
    runIn(b, outdoorEnv, 1);
    expect(b.contact).toBe(true);
    b.receivePosition({ cell: OUTDOOR, pos: { x: 5, y: 0, z: 50 }, orient: { w: 1, x: 0, y: 0, z: 0 }, contact: true, positionTs: 1 }, 5);
    runIn(b, outdoorEnv, 3, 1);
    expect(b.pos.x).toBeGreaterThan(4.9);
    expect(b.pos.z).toBeCloseTo(50, 6);
    expect(b.contact).toBe(true);
    expect(Math.abs(b.velocity.z)).toBeLessThan(5);
  });

  it('a server position 0.1 m away still moves a sphereless contact object there', () => {
    const b = body(0);
    b.enterWorld(() => NO_SPHERES);
    b.receivePosition({ cell: CELL, pos: { x: START.x + 0.1, y: START.y, z: START.z }, orient: { w: 1, x: 0, y: 0, z: 0 }, contact: true, positionTs: 1 }, 5);
    run(b, 2);
    expect(Math.abs(b.pos.x - (START.x + 0.1))).toBeLessThan(0.06);
    expect(b.pos.z).toBeCloseTo(START.z, 9);
  });

  it('a Hidden sphereless object keeps its origin and its contact state', () => {
    const b = outdoorBody(PhysicsState.Gravity | PhysicsState.Hidden);
    b.enterWorld(() => NO_SPHERES);
    runIn(b, outdoorEnv, 2);
    expect(b.pos.x).toBeCloseTo(0, 9);
    expect(b.pos.z).toBeCloseTo(50, 9);
    expect(b.contact).toBe(true);
  });

  it('gives up re-querying a Setup that never loads', () => {
    let calls = 0;
    const b = body(0);
    b.enterWorld(() => { calls++; return null; });
    run(b, 1);
    const early = calls;
    runIn(b, env, 1, 11);
    const afterLimit = calls;
    runIn(b, env, 1, 30);
    expect(early).toBeGreaterThan(0);
    expect(calls).toBe(afterLimit);
  });
});
