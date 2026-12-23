/**
 * The retail 96 m physics-activity gate (dreamweave/perf/activityGate.ts; CPhysicsObj::update_object @ 00515d10): an object more than 96 m
 * from the PLAYER is not stepped: no MoveTo step, no sequence / part pose / hooks, no physics step. A received position still reaches its
 * record. Crossing back inside is one ordinary step: nothing catches up.
 *
 * Three layers, each pinning what the runtime receives:
 *   1. the pure range test and the switch parser;
 *   2. the real ServerObjectManager.updateAnimations with a counting entity and a spied body: the 95.9 / 96.0 / 96.1 m edge, the local
 *      player, the resume step, a position received while inactive, and the switch off being identical to no gate;
 *   3. a real AnimatedEntity on the real human motion table (skipped without the dats): an inactive running creature's parts hold, and the
 *      resume fires exactly what a creature that never went inactive fires (no burst of frames or hooks).
 */
import { describe, it, expect, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { MotionManager } from '../packages/renderer/src/animation/MotionManager.js';
import { MotionCommand } from '../packages/renderer/src/animation/MotionCommands.js';
import { AnimatedEntity } from '../packages/renderer/src/animation/AnimatedEntity.js';
import { ACTIVITY_GATE_DREAMWEAVE_DEFAULT, ACTIVITY_RANGE_M, installActivityGate, physicsActive } from '../packages/renderer/src/dreamweave/perf/activityGate.js';
import { MAX_PHYSICS_DISTANCE } from '../packages/renderer/src/world/RemotePhysics.js';
import { perfSwitchOn } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';
import { PhysicsState } from '@ac/shared';
import type { CreateObjectData } from '@ac/network';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { fakeSetup } from './_harness/somFixture.js';

const LB = 0xA9B40017;
const GUID = 0x50000099;
const PLAYER = 0x50000001;
const STYLE = 0x8000003d;

describe('physicsActive - the retail range test', () => {
  it('the range is retail MAX_PHYSICS_DISTANCE, 96 m', () => {
    expect(ACTIVITY_RANGE_M).toBe(96);
    expect(ACTIVITY_RANGE_M).toBe(MAX_PHYSICS_DISTANCE);
  });
  it('96.0 m is active (<=), just past it is not, inside is', () => {
    expect(physicsActive(0)).toBe(true);
    expect(physicsActive(95.9 * 95.9)).toBe(true);
    expect(physicsActive(96 * 96)).toBe(true);
    expect(physicsActive(96.1 * 96.1)).toBe(false);
    expect(physicsActive(1e9)).toBe(false);
  });
  it('a NaN distance is active: bad data never silences an object', () => {
    expect(physicsActive(NaN)).toBe(true);
  });
});

describe('?activitygate switch', () => {
  const inputs = { dreamWeave: true, urlOverrides: true, dreamWeaveDefault: ACTIVITY_GATE_DREAMWEAVE_DEFAULT };
  it('is on by default in DreamWeave, off in upstream, and ?activitygate=0 turns it off everywhere', () => {
    expect(ACTIVITY_GATE_DREAMWEAVE_DEFAULT).toBe(true);
    expect(perfSwitchOn('activitygate', { ...inputs, search: '' })).toBe(true);
    expect(perfSwitchOn('activitygate', { ...inputs, dreamWeave: false, search: '' })).toBe(false);
    expect(perfSwitchOn('activitygate', { ...inputs, search: '?activitygate=0' })).toBe(false);
    expect(perfSwitchOn('activitygate', { ...inputs, urlOverrides: false, search: '?activitygate=off' })).toBe(false);
  });
});

// ---- ServerObjectManager.updateAnimations with a counting entity -------------------------------------------------------------

/** A stand-in AnimatedEntity: counts update() calls with their arguments. */
function fakeEntity() {
  const calls: Array<{ dt: number; hasMotion: boolean }> = [];
  const mm = { activeMotionTable: null, currentStyleId: STYLE, isPlayingAction: false, motion: 0, animationPlayer: undefined, isDead: false, removeLinkAnimations: () => {}, setForwardMotion: () => true };
  const ent = { motionManager: mm, update: (dt: number, motion?: unknown) => { calls.push({ dt, hasMotion: motion !== undefined }); } };
  return { ent, calls };
}

function newManager(numParts = 1): ServerObjectManager {
  const som = new ServerObjectManager({ loadSetupModel: () => ({ ...fakeSetup(numParts), radius: 0.5, height: 1.8 }) } as never, {} as never);
  som.setPlayerGuid(PLAYER);
  som.setTerrainCollision({ getHeightAt: () => 10 } as never);
  return som;
}

function createAt(som: ServerObjectManager, guid: number, x = 100, y = 100, motionTableId = 0): void {
  som.createObject({
    guid, name: 'Far Walker', weenieClassId: 1, itemType: 0x10, setupId: 0x02000001, motionTableId,
    position: { landblock: LB, x, y, z: 10, rw: 1, rx: 0, ry: 0, rz: 0 },
    physicsState: PhysicsState.Gravity, timestamps: [1, 1, 1, 1, 1, 1, 1, 1, 1],
    subPalettes: [], textureChanges: [], animPartChanges: [], objScale: 1, useRadius: 0.6,
  } as unknown as CreateObjectData);
}

/** The player stands `d` metres east of where the object is NOW (its position when this is called; the player does not follow it). */
function playerAt(som: ServerObjectManager, obj: { worldX: number; worldY: number; worldZ: number }, st: { d: number }): void {
  const ox = obj.worldX, oy = obj.worldY, oz = obj.worldZ;
  som.localPlayerPosition = () => ({ x: ox + st.d, z: oz, y: oy, radius: 0.45, height: 1.8 });
}

function rig(gate: boolean) {
  const som = newManager();
  createAt(som, GUID);
  const fake = fakeEntity();
  som.registerAnimatedEntity(GUID, fake.ent as never);
  const obj = som.getObject(GUID)!;
  const st = { d: 5 };
  playerAt(som, obj, st);
  som.activityGate = gate;
  const bodyUpdate = vi.spyOn(obj.physics!, 'update');
  som.updateAnimations(1 / 60); // one frame inside the range
  fake.calls.length = 0;
  bodyUpdate.mockClear();
  const run = (n: number) => { for (let i = 0; i < n; i++) som.updateAnimations(1 / 60); };
  return { som, obj, st, run, bodyUpdate, ...fake };
}

describe('ServerObjectManager.updateAnimations - the 96 m activity gate', () => {
  it('at 95.9 m and 96.0 m the object is stepped every frame: one anim.update and one body.update per frame', () => {
    for (const d of [95.9, 96]) {
      const r = rig(true); r.st.d = d; r.run(30);
      expect(r.calls.length, `d=${d}`).toBe(30);
      expect(r.bodyUpdate).toHaveBeenCalledTimes(30);
      expect(r.som.inactiveLastFrame).toBe(0);
    }
  });
  it('at 96.1 m it is not stepped: no anim.update and no body.update over 60 frames, and the record does not move', () => {
    const r = rig(true); r.st.d = 96.1;
    const at = Float64Array.from(r.obj.record!.pos);
    r.run(60);
    expect(r.calls.length).toBe(0);
    expect(r.bodyUpdate).toHaveBeenCalledTimes(0);
    expect(r.som.inactiveLastFrame).toBe(1);
    expect(Array.from(r.obj.record!.pos)).toEqual(Array.from(at));
  });
  it('the distance is 3-D: 60 m east and 80 m up is 100 m, inactive; 60 m east and 70 m up is 92 m, active', () => {
    const far = rig(true); far.som.localPlayerPosition = () => ({ x: far.obj.worldX + 60, z: far.obj.worldZ, y: far.obj.worldY + 80, radius: 0.45, height: 1.8 });
    far.run(10);
    expect(far.calls.length).toBe(0);
    const near = rig(true); near.som.localPlayerPosition = () => ({ x: near.obj.worldX + 60, z: near.obj.worldZ, y: near.obj.worldY + 70, radius: 0.45, height: 1.8 });
    near.run(10);
    expect(near.calls.length).toBe(10);
  });
  it('the distance is from the PLAYER: no player position yet means nothing is gated', () => {
    const r = rig(true); r.som.localPlayerPosition = null; r.run(10);
    expect(r.calls.length).toBe(10);
    expect(r.bodyUpdate).toHaveBeenCalledTimes(10);
  });
  it('our own character is never gated, however far its stale distance reads', () => {
    for (const mark of [(som: ServerObjectManager) => som.setPlayerGuid(GUID), (som: ServerObjectManager) => som.registerAnimatedEntity(GUID, fakeEntity().ent as never, true)]) {
      const som = newManager();
      createAt(som, GUID);
      mark(som);
      const obj = som.getObject(GUID)!;
      som.activityGate = true;
      som.localPlayerPosition = () => ({ x: obj.worldX + 500, z: obj.worldZ, y: obj.worldY, radius: 0.45, height: 1.8 });
      const bodyUpdate = vi.spyOn(obj.physics!, 'update');
      for (let i = 0; i < 20; i++) som.updateAnimations(1 / 60);
      expect(bodyUpdate).toHaveBeenCalledTimes(20);
    }
  });
  it('crossing back inside resumes with one ordinary step: dt is one frame, one update, no catch-up', () => {
    const r = rig(true); r.st.d = 150; r.run(120);
    expect(r.calls.length).toBe(0);
    r.st.d = 90; r.run(1);
    expect(r.calls).toEqual([{ dt: 1 / 60, hasMotion: true }]);
    expect(r.bodyUpdate).toHaveBeenCalledTimes(1);
    expect(r.bodyUpdate.mock.calls[0][0]).toBe(1 / 60);
    r.run(9);
    expect(r.calls.length).toBe(10);
    r.st.d = 100; r.run(20);
    expect(r.calls.length).toBe(10); // and gated again
  });
  it('the catch-all loop does not advance an inactive object either: the entity is never updated, not even twice', () => {
    const r = rig(true); r.st.d = 150; r.run(120);
    expect(r.calls.length).toBe(0);
  });
  it('an inactive creature walking on its own velocity does not move; the resume covers one normal step, not the gap', () => {
    const mk = () => {
      const r = rig(true);
      r.obj.physics!.setVelocity({ x: 0, y: 3, z: 0 });
      return r;
    };
    const a = mk(), b = mk();
    a.st.d = 150;
    const y0 = a.obj.physics!.pos.y;
    a.run(120);
    expect(a.obj.physics!.pos.y).toBe(y0);
    a.st.d = 5; a.run(2);
    b.run(2); // the twin never went inactive and takes the same two frames from the same state
    expect(a.obj.physics!.pos.y).toBeGreaterThan(y0);
    expect(a.obj.physics!.pos.y).toBeCloseTo(b.obj.physics!.pos.y, 9);
  });
  it('a position received while inactive reaches the record at once (a snap, no frames needed), even when it lands inside 96 m', () => {
    const grounded = 0x4;
    const pos = (x: number, seq: number) => ({
      guid: GUID, flags: grounded, landblock: LB, x, y: 100, z: 10, rw: 1, rx: 0, ry: 0, rz: 0,
      instanceSequence: 1, positionSequence: seq, teleportSequence: 1, forcePositionSequence: 0,
    });
    const base = 0xA9 * 192;
    // Far to far.
    const far = rig(true); far.st.d = 150; far.run(5);
    far.som.updatePosition(pos(120, 2));
    expect(far.obj.record!.pos[0]).toBeCloseTo(base + 120, 4);
    expect(far.obj.worldX).toBeCloseTo(base + 120, 4);
    expect(far.calls.length).toBe(0);
    // Far (inactive, 150 m) to a spot 40 m from the player: retail MoveOrTeleport reads the cached player_distance (from where the
    // object stands, 150 m), so it snaps. Interpolating would queue a node an inactive body never steps toward.
    const jump = rig(true); jump.st.d = 150; jump.run(5);
    const x0 = jump.obj.record!.pos[0];
    jump.som.updatePosition(pos(190, 2));
    expect(x0).toBeCloseTo(base + 100, 4);
    expect(jump.obj.record!.pos[0]).toBeCloseTo(base + 190, 4);
    // Control: without the gate the same update interpolates (the record has not jumped).
    const ctl = rig(false); ctl.st.d = 150; ctl.run(5);
    ctl.som.updatePosition(pos(190, 2));
    expect(ctl.obj.record!.pos[0]).toBeCloseTo(base + 100, 4);
    ctl.run(1);
    expect(ctl.obj.record!.pos[0]).toBeGreaterThan(base + 100); // control: it is sliding toward the node
    expect(ctl.obj.record!.pos[0]).toBeLessThan(base + 110);
  });
  it('an object that snapped inside the range is active again on the very next frame', () => {
    const r = rig(true); r.st.d = 150; r.run(5);
    r.som.updatePosition({
      guid: GUID, flags: 0x4, landblock: LB, x: 190, y: 100, z: 10, rw: 1, rx: 0, ry: 0, rz: 0,
      instanceSequence: 1, positionSequence: 2, teleportSequence: 1, forcePositionSequence: 0,
    });
    r.run(1);
    expect(r.calls.length).toBe(1);
    expect(r.bodyUpdate).toHaveBeenCalledTimes(1);
  });
});

// ---- Missiles: the same gate on their own loop -------------------------------------------------------------------------------

describe('a missile past 96 m of the player is inactive too', () => {
  const MISSILE = 0x80000123;
  /** A missile flying up at 15 m/s with the player `st.d` metres east of it (measured from where it is on every frame). */
  function missileRig(gate: boolean) {
    // One collision sphere: a missile whose Setup has none is never swept at any distance.
    const setup = { ...fakeSetup(1), radius: 0.5, height: 1.8, spheres: [{ origin: { x: 0, y: 0, z: 0 }, radius: 0.2 }] };
    const som = new ServerObjectManager({ loadSetupModel: () => setup } as never, {} as never);
    som.setPlayerGuid(PLAYER);
    som.createObject({
      guid: MISSILE, name: 'Blast', weenieClassId: 1499, itemType: 0, setupId: 0x02000001, motionTableId: 0,
      position: { landblock: LB, x: 100, y: 100, z: 40, rw: 1, rx: 0, ry: 0, rz: 0 },
      velocityX: 0, velocityY: 0, velocityZ: 15,
      physicsState: PhysicsState.Missile, timestamps: [1, 1, 1, 1, 1, 1, 1, 1, 1],
      subPalettes: [], textureChanges: [], animPartChanges: [], objScale: 1, useRadius: 0,
    } as unknown as CreateObjectData);
    const body = som.getMissileBody(MISSILE)!;
    const st = { d: 5 };
    som.localPlayerPosition = () => ({ x: body.pos.x + st.d, z: body.pos.y, y: body.pos.z, radius: 0.45, height: 1.8 });
    som.activityGate = gate;
    const sweeps = { n: 0 };
    som.missileEnvironmentSweep = () => { sweeps.n++; return null; };
    const run = (n: number) => { for (let i = 0; i < n; i++) som.updateAnimations(1 / 20); };
    return { som, body, st, sweeps, run };
  }

  it('at 96.0 m it flies and is swept every frame', () => {
    const r = missileRig(true); r.st.d = 96;
    const z = r.body.pos.z;
    r.run(20);
    expect(r.sweeps.n).toBe(20);
    expect(r.body.pos.z - z).toBeCloseTo(15, 6);
  });
  it('at 96.1 m it holds its place with no sweep at all, and keeps its velocity', () => {
    const r = missileRig(true); r.st.d = 96.1;
    const at = { ...r.body.pos };
    r.run(20);
    expect(r.sweeps.n).toBe(0);
    expect(r.body.pos).toEqual(at);
    expect(r.body.vel.z).toBe(15);
  });
  it('back in range it flies on from where it stopped: one ordinary step, no catch-up', () => {
    const r = missileRig(true);
    r.som.updateAnimations(0.22); // one 0.2 s step, and 0.02 s carried to the next frame
    expect(r.body.carry).toBeCloseTo(0.02, 6);
    const z = r.body.pos.z;
    r.st.d = 200; r.run(100);
    expect(r.body.carry).toBe(0);
    r.st.d = 5; r.run(1);
    expect(r.body.pos.z - z).toBeCloseTo(15 / 20, 6);
  });
  it('the server still changes the state of, stops and removes one that is out of range', () => {
    const r = missileRig(true); r.st.d = 200;
    const at = { ...r.body.pos };
    r.run(5);
    const spent = PhysicsState.Missile | PhysicsState.Ethereal | PhysicsState.NoDraw;
    r.som.setPhysicsState(MISSILE, spent);
    r.run(5);
    expect(r.som.getMissileBody(MISSILE)!.state).toBe(spent);
    expect(r.som.getMissileBody(MISSILE)!.pos).toEqual(at);
    r.som.applyVectorUpdate(MISSILE, 0, 0, 0);
    expect(r.som.getMissileBody(MISSILE)!.vel).toEqual({ x: 0, y: 0, z: 0 });
    r.som.deleteObject(MISSILE);
    expect(r.som.getMissileBody(MISSILE)).toBeUndefined();
  });
  it('with the gate off, or no player position yet, it flies at any distance', () => {
    const off = missileRig(false); off.st.d = 200; off.run(20);
    expect(off.sweeps.n).toBe(20);
    const nobody = missileRig(true); nobody.som.localPlayerPosition = null; nobody.run(20);
    expect(nobody.sweeps.n).toBe(20);
  });
});

describe('installActivityGate - what main.ts hands the manager', () => {
  it('on: an object 96.1 m from the player is not stepped; off: the same object is stepped (the manager default is off)', () => {
    for (const [on, steps] of [[true, 0], [false, 30]] as const) {
      const som = newManager();
      createAt(som, GUID);
      const fake = fakeEntity();
      som.registerAnimatedEntity(GUID, fake.ent as never);
      const obj = som.getObject(GUID)!;
      playerAt(som, obj, { d: 96.1 });
      expect(som.activityGate).toBe(false);
      expect(installActivityGate(som, on)).toBe(on);
      expect(som.activityGate).toBe(on);
      for (let i = 0; i < 30; i++) som.updateAnimations(1 / 60);
      expect(fake.calls.length, `on=${on}`).toBe(steps);
    }
  });
});

describe('a position received with the gate on follows MoveOrTeleport @ 00516330', () => {
  const grounded = 0x4;
  const base = 0xA9 * 192;
  const pos = (x: number, seq: number) => ({
    guid: GUID, flags: grounded, landblock: LB, x, y: 100, z: 10, rw: 1, rx: 0, ry: 0, rz: 0,
    instanceSequence: 1, positionSequence: seq, teleportSequence: 1, forcePositionSequence: 0,
  });
  it('an active object (50 m) given a spot 5 m from where it stands slides there over frames: interpolate, not snap', () => {
    const r = rig(true); r.st.d = 50; r.run(2);
    r.som.updatePosition(pos(105, 2));
    expect(r.obj.record!.pos[0]).toBeCloseTo(base + 100, 4); // not placed at once
    r.run(1);
    expect(r.obj.record!.pos[0]).toBeGreaterThan(base + 100);
    expect(r.obj.record!.pos[0]).toBeLessThan(base + 105);
  });
  it('a near object (50 m from the player) given a spot 150 m from the player still interpolates: the distance is from where the body stands', () => {
    // x = 0 is 100 m west of the body, so 150 m from the player 50 m east of it; player_distance is the cached 50 m (< 96).
    const r = rig(true); r.st.d = 50; r.run(2);
    r.som.updatePosition(pos(0, 2));
    expect(r.obj.record!.pos[0]).toBeCloseTo(base + 100, 4); // not snapped to base + 0
    r.run(1);
    expect(r.obj.record!.pos[0]).toBeLessThan(base + 100);
    expect(r.obj.record!.pos[0]).toBeGreaterThan(base + 0);
  });
  it('an inactive object (150 m) given a spot 150 m from the player snaps, as before', () => {
    const r = rig(true); r.st.d = 150; r.run(2);
    r.som.updatePosition(pos(0, 2));
    expect(r.obj.record!.pos[0]).toBeCloseTo(base + 0, 4);
  });
});

describe('an object posed while inactive keeps the pose retail gives it', () => {
  const GUID3 = 0x50000003;
  const frames = [0, 1].map((i) => ({ origin: { x: 0, y: 0, z: 1 + i }, orientation: { w: 1, x: 0, y: 0, z: 0 } }));
  const desc = (seq: number) => ({ guid: GUID3, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [], visualDescSequence: seq } as never);
  it('an appearance change beyond 96 m poses the parts from the sequence at once, without stepping it', () => {
    const smr = { loadSetupModel: () => fakeSetup(2) };
    const som = new ServerObjectManager(smr as never, { loadPaletteColors: () => null } as never);
    const obj = som.createObject({
      guid: GUID3, name: 'Far Partner', weenieClassId: 1, itemType: 0x10, position: { landblock: LB, x: 100, y: 100, z: 10, rw: 1, rx: 0, ry: 0, rz: 0 }, setupId: 0x02000001,
      motionTableId: 0, iconId: 0, physicsState: 0, objectDescFlags: 0, radarColor: 0, radarBehavior: 0,
      basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [], containerId: 0,
      wielderId: 0, currentWieldedLocation: 0, parentLocation: 0, validLocations: 0, stackSize: 0,
      maxStackSize: 0, value: 0, burden: 0, uiEffects: 0, usable: 0, velocityX: 0, velocityY: 0,
      velocityZ: 0, soundTableId: 0, objScale: 1, translucency: 0, defaultScript: 0,
      defaultScriptIntensity: 1, iconOverlayId: 0, iconUnderlayId: 0,
    } as never)!;
    const animated = new AnimatedEntity({} as never);
    const steps = { n: 0 };
    animated.motionManager.update = () => { steps.n++; };
    animated.motionManager.getPartTransforms = () => frames as never;
    som.registerAnimatedEntity(GUID3, animated);
    som.activityGate = true;
    playerAt(som, obj, { d: 200 });
    const changed = vi.fn();
    som.onAppearanceChanged = changed;
    som.updateAppearance(desc(1));
    expect(changed).toHaveBeenCalledTimes(1); // the look changed (acgl2 re-dresses the model), nothing is rebuilt
    const shown = () => som.partFramesOf(GUID3)!.map((f) => f.origin.z);
    expect(shown()).toEqual([1, 2]);
    expect(steps.n).toBe(0);
    for (let i = 0; i < 10; i++) som.updateAnimations(1 / 60);
    expect(som.inactiveLastFrame).toBe(1);
    expect(steps.n).toBe(0); // and it is still not stepped
    expect(shown()).toEqual([1, 2]);
  });
});

describe('switch off is identical to no gate', () => {
  /** What an observer sees of the creature after each frame: update count, body, record. */
  const trace = (r: ReturnType<typeof rig>, frames: number, d: number) => {
    r.st.d = d;
    const out: unknown[] = [];
    for (let i = 0; i < frames; i++) {
      r.som.updateAnimations(1 / 60);
      const p = r.obj.physics!;
      out.push([r.calls.length, r.bodyUpdate.mock.calls.length, p.pos.x, p.pos.y, p.pos.z, p.orient.w, p.orient.z, Array.from(r.obj.record!.pos), Array.from(r.obj.record!.quat), r.obj.worldX, r.obj.worldZ]);
    }
    return out;
  };
  it('activityGate false steps every frame whatever the distance, exactly as the gate does for an object inside the range', () => {
    const off = rig(false), on = rig(true);
    off.obj.physics!.setVelocity({ x: 0, y: 2, z: 0 }); on.obj.physics!.setVelocity({ x: 0, y: 2, z: 0 });
    const a = trace(off, 90, 500), b = trace(on, 90, 50);
    expect(off.calls.length).toBe(90);
    expect(off.som.inactiveLastFrame).toBe(0);
    expect(a).toEqual(b);
    expect(off.calls).toEqual(on.calls);
  });
  it('the gate on, with the object beyond 96 m, differs: nothing stepped, nothing moved (control that the comparison can fail)', () => {
    const off = rig(false), on = rig(true);
    off.obj.physics!.setVelocity({ x: 0, y: 2, z: 0 }); on.obj.physics!.setVelocity({ x: 0, y: 2, z: 0 });
    const a = trace(off, 90, 500), b = trace(on, 90, 500);
    expect(a).not.toEqual(b);
    expect(on.calls.length).toBe(0);
  });
});

// ---- real AnimatedEntity / MotionManager on the human motion table -----------------------------------------------------------

const hasDat = existsSync(DAT_PATHS.portal);
describe.skipIf(!hasDat)('real motion table 0x09000001 - an inactive running creature holds its pose', () => {
  const makeEntity = (): AnimatedEntity => {
    const e = new AnimatedEntity(openDat(DAT_PATHS.portal));
    expect(e.initFromMotionTable(0x09000001)).toBe(true);
    return e;
  };
  const equalPose = (a: number[][], b: number[][]): boolean => JSON.stringify(a) === JSON.stringify(b);
  // The part frames the object's record is written from (AnimatedEntity owns no part node), copied: the player rewrites its own array on its next step.
  const poseOf = (e: AnimatedEntity) => e.posedFrames().map((f) => [f.origin.x, f.origin.y, f.origin.z, f.orientation.x, f.orientation.y, f.orientation.z, f.orientation.w]);
  /** A manager owning one running creature built on `e`, and a knob for the player's distance. */
  const world = (e: AnimatedEntity) => {
    const som = newManager();
    createAt(som, GUID);
    som.registerAnimatedEntity(GUID, e);
    const obj = som.getObject(GUID)!;
    const st = { d: 5 };
    playerAt(som, obj, st);
    som.activityGate = true;
    const mm = e.motionManager;
    mm.setForwardMotion(MotionManager.compositeKey(mm.currentStyleId, MotionCommand.RunForward), 1);
    obj.motionState!.forward = MotionCommand.RunForward;
    return { som, obj, st, e };
  };
  const counted = () => { const e = makeEntity(); const n = { hooks: 0 }; e.motionManager.onHook(() => { n.hooks++; }); return { e, n }; };

  it('an inactive running creature: parts, sequence frame and body all hold for 90 frames; reactivation is one normal step', () => {
    const w = world(makeEntity());
    for (let i = 0; i < 30; i++) w.som.updateAnimations(1 / 60);
    const warm = poseOf(w.e);
    for (let i = 0; i < 5; i++) w.som.updateAnimations(1 / 60);
    expect(poseOf(w.e)).not.toEqual(warm); // control: an active runner's parts do change from frame to frame
    w.st.d = 200;
    w.som.updateAnimations(1 / 60);
    const pose = poseOf(w.e), frame = w.e.motionManager.animationPlayer.currentFrameIndex, at = { ...w.obj.physics!.pos };
    for (let i = 0; i < 90; i++) w.som.updateAnimations(1 / 60);
    expect(poseOf(w.e)).toEqual(pose);
    expect(w.e.motionManager.animationPlayer.currentFrameIndex).toBe(frame);
    expect(w.obj.physics!.pos).toEqual(at);
    w.st.d = 5;
    const spy = vi.spyOn(w.e, 'update');
    w.som.updateAnimations(1 / 60);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toBe(1 / 60);
    // Reactivated, the creature poses again: on this frame when the pose quantum (1/30 s, the default for another creature) has accumulated, else within the next few.
    let moved = !equalPose(poseOf(w.e), pose);
    for (let i = 0; i < 4 && !moved; i++) { w.som.updateAnimations(1 / 60); moved = !equalPose(poseOf(w.e), pose); }
    expect(moved).toBe(true);
  });

  it('poseCurrent poses the parts from the sequence frame without a step, a hook or a frame change', () => {
    const { e, n } = counted();
    const frame = e.motionManager.animationPlayer.currentFrameIndex;
    e.poseCurrent();
    expect(poseOf(e).some((row) => row.some((v, i) => v !== (i === 6 ? 1 : 0)))).toBe(true); // the idle cycle's first frame is not the identity pose
    expect(e.motionManager.animationPlayer.currentFrameIndex).toBe(frame);
    expect(n.hooks).toBe(0);
    // It is the pose update(0) would give, and a rebuild (poseCurrent again) shows the same pose.
    const pose = poseOf(e);
    e.poseCurrent();
    expect(poseOf(e)).toEqual(pose);
    expect(n.hooks).toBe(0);
  });

  it('an object created beyond 96 m is posed from its default state on creation, with no hook fired and no step', () => {
    const som = newManager();
    som.setPortalDb(openDat(DAT_PATHS.portal));
    som.activityGate = true;
    som.localPlayerPosition = () => ({ x: 0xA9 * 192 + 100 + 300, z: 0xB4 * 192 + 100, y: 10, radius: 0.45, height: 1.8 });
    createAt(som, GUID, 100, 100, 0x09000001);
    const made = som.getAnimated(GUID);
    expect(made).toBeDefined();
    // The manager built its own AnimatedEntity: it shows the default state's first frame, not the identity pose.
    expect(poseOf(made!).some((row) => row.some((v, i) => v !== (i === 6 ? 1 : 0)))).toBe(true);
    const hooks = { n: 0 };
    made!.motionManager.onHook(() => { hooks.n++; });
    for (let i = 0; i < 30; i++) som.updateAnimations(1 / 60);
    expect(som.inactiveLastFrame).toBe(1);
    expect(made!.motionManager.animationPlayer.currentFrameIndex).toBe(0);
    expect(hooks.n).toBe(0);
  });

  it('reactivation fires exactly the hooks a creature that never went inactive fires: no burst of frames or hooks', () => {
    const A = counted(), B = counted(), C = counted();
    // Control: the idle cycle really fires hooks (otherwise "no burst" proves nothing).
    for (let i = 0; i < 200; i++) C.e.update(1 / 60);
    expect(C.n.hooks).toBeGreaterThan(0);
    const wa = world(A.e);
    for (let i = 0; i < 10; i++) wa.som.updateAnimations(1 / 60);
    // B (the twin) is stepped by hand through the same ten frames the manager gave A: run and idle are both in the same state.
    const wb = world(B.e);
    for (let i = 0; i < 10; i++) wb.som.updateAnimations(1 / 60);
    expect(poseOf(A.e)).toEqual(poseOf(B.e));
    // A goes inactive for 4 s; B is untouched.
    wa.st.d = 200;
    A.n.hooks = 0; B.n.hooks = 0;
    for (let i = 0; i < 240; i++) wa.som.updateAnimations(1 / 60);
    expect(A.n.hooks).toBe(0);
    // Reactivate: A and B take the same 80 frames from the same state and fire the same hooks; the pose matches.
    wa.st.d = 5;
    for (let i = 0; i < 80; i++) { wa.som.updateAnimations(1 / 60); wb.som.updateAnimations(1 / 60); }
    expect(A.n.hooks).toBe(B.n.hooks);
    expect(A.n.hooks).toBeGreaterThan(0); // the window held hooks, so the comparison is not vacuous
    expect(poseOf(A.e)).toEqual(poseOf(B.e));
    expect(wa.obj.physics!.pos).toEqual(wb.obj.physics!.pos);
  });
});
