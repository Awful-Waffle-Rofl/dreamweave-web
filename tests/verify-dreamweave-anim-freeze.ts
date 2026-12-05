/**
 * DreamWeave perf-lab `anim-freeze-far` (dreamweave/perf/animFreeze.ts): a far, idle, still, out-of-combat creature that is not
 * our character or the selected target holds its pose; everything else keeps advancing.
 *
 * Three layers, each pinning what the runtime receives:
 *   1. the pure verdict (every exclusion alone keeps the animation running; the range edge; the URL parser; the config factory main.ts calls);
 *   2. the real ServerObjectManager.updateAnimations with a counting entity: freezes, resumes on approach and on a motion change, and the
 *      switch-off path stays byte-identical to a build with no freeze at all;
 *   3. real AnimatedEntity / MotionManager on the real human motion table (skipped without the dats): isIdleCycle / idleFreezable go
 *      false on a walk, an action, a rebind; and a frozen real entity's parts really do not move.
 */
import { describe, it, expect, vi } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { MotionManager } from '../packages/renderer/src/animation/MotionManager.js';
import { MotionCommand } from '../packages/renderer/src/animation/MotionCommands.js';
import { AnimatedEntity } from '../packages/renderer/src/animation/AnimatedEntity.js';
import {
  ANIM_FREEZE_DEFAULT_M, ANIM_FREEZE_DREAMWEAVE_DEFAULT, ANIM_FREEZE_STYLE, animFreezeConfigFor, animFreezeRangeM, animFreezeVerdict,
  type AnimFreezeSubject,
} from '../packages/renderer/src/dreamweave/perf/animFreeze.js';
import { perfSwitchOn } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';
import { PhysicsState } from '@ac/shared';
import type { CreateObjectData } from '@ac/network';
import { DAT_PATHS, openDat } from './_harness/dat.js';

const CFG = { rangeM: 20, selectedGuid: 0 };
const verdict = (s: AnimFreezeSubject, cfg: { rangeM: number; selectedGuid: number }) => animFreezeVerdict(s, cfg.rangeM, cfg.selectedGuid);
const base = (over: Partial<AnimFreezeSubject> = {}): AnimFreezeSubject => ({
  guid: 0x50000099, isCreature: true, isLocalPlayer: false, distSq: 30 * 30, idleFreezable: true, styleId: ANIM_FREEZE_STYLE, stateReady: true, stillOnGround: true, ...over,
});

describe('animFreezeVerdict - the freeze decision', () => {
  it('a far, idle, still, non-combat creature freezes', () => {
    expect(verdict(base(), CFG)).toBe('freeze');
  });
  it('only creatures freeze: a far, idle, still non-creature (a bindstone, a fountain) keeps animating', () => {
    expect(verdict(base({ isCreature: false }), CFG)).toBe('not-creature');
    expect(verdict(base({ isCreature: false, distSq: 1e6 }), CFG)).toBe('not-creature');
  });
  it('our own character never freezes, however far the camera', () => {
    expect(verdict(base({ isLocalPlayer: true, distSq: 1e6 }), CFG)).toBe('local-player');
  });
  it('the selected target never freezes; another selection does not protect it', () => {
    expect(verdict(base(), { ...CFG, selectedGuid: 0x50000099 })).toBe('selected');
    expect(verdict(base(), { ...CFG, selectedGuid: 0x50000001 })).toBe('freeze');
  });
  it('within the range it keeps animating; the range edge itself is near; just past it freezes', () => {
    expect(verdict(base({ distSq: 5 * 5 }), CFG)).toBe('near');
    expect(verdict(base({ distSq: 20 * 20 }), CFG)).toBe('near');
    expect(verdict(base({ distSq: 20.01 * 20.01 }), CFG)).toBe('freeze');
    expect(verdict(base({ distSq: 30 * 30 }), { ...CFG, rangeM: 40 })).toBe('near');
  });
  it('a NaN distance is near, never frozen', () => {
    expect(verdict(base({ distSq: NaN }), CFG)).toBe('near');
  });
  it('a combat or magic style keeps animating', () => {
    expect(verdict(base({ styleId: 0x8000003e }), CFG)).toBe('combat');
    expect(verdict(base({ styleId: 0 }), CFG)).toBe('combat');
  });
  it('anything but the plain idle cycle keeps animating (motion, action, rebuilt parts)', () => {
    expect(verdict(base({ idleFreezable: false }), CFG)).toBe('not-idle');
    expect(verdict(base({ stateReady: false }), CFG)).toBe('not-idle');
  });
  it('a creature that is moving, falling or being walked keeps animating', () => {
    expect(verdict(base({ stillOnGround: false }), CFG)).toBe('moving');
  });
});

describe('animfreeze switch, range and config', () => {
  const inputs = { dreamWeave: true, urlOverrides: true, dreamWeaveDefault: ANIM_FREEZE_DREAMWEAVE_DEFAULT };
  it('is on by default in DreamWeave, off in upstream, and ?animfreeze=0 turns it off everywhere', () => {
    expect(perfSwitchOn('animfreeze', { ...inputs, search: '' })).toBe(true);
    expect(perfSwitchOn('animfreeze', { ...inputs, dreamWeave: false, search: '' })).toBe(false);
    expect(perfSwitchOn('animfreeze', { ...inputs, search: '?animfreeze=0' })).toBe(false);
    expect(perfSwitchOn('animfreeze', { ...inputs, urlOverrides: false, search: '?animfreeze=off' })).toBe(false);
  });
  it('?animfreezem sets the range only where URL overrides are honoured, and bad values fall back to 20', () => {
    expect(ANIM_FREEZE_DEFAULT_M).toBe(20);
    expect(animFreezeRangeM('?animfreezem=35', true)).toBe(35);
    expect(animFreezeRangeM('?animfreezem=35', false)).toBe(20);
    expect(animFreezeRangeM('', true)).toBe(20);
    for (const bad of ['0', '-5', 'abc', '', 'Infinity']) expect(animFreezeRangeM(`?animfreezem=${bad}`, true)).toBe(20);
  });
  it('the config main.ts installs is null when the switch is off and carries the range and the providers when on', () => {
    const cam = () => ({ x: 1, y: 2, z: 3 }), sel = () => 7;
    expect(animFreezeConfigFor(false, '?animfreezem=35', true, cam, sel)).toBeNull();
    const c = animFreezeConfigFor(true, '?animfreezem=35', true, cam, sel)!;
    expect(c.rangeM).toBe(35);
    expect(c.camera()).toEqual({ x: 1, y: 2, z: 3 });
    expect(c.selectedGuid()).toBe(7);
    expect(animFreezeConfigFor(true, '', true, cam, sel)!.rangeM).toBe(20);
  });
});

// ---- ServerObjectManager.updateAnimations with a counting entity -------------------------------------------------------------

const STYLE = ANIM_FREEZE_STYLE;
const LB = 0xA9B40017;

/** A stand-in AnimatedEntity: counts update() calls and records their arguments; the manager reads the fields below. */
function fakeEntity(over: { idleFreezable?: boolean; styleId?: number } = {}) {
  const calls: Array<{ dt: number; hasMotion: boolean }> = [];
  const mm = { activeMotionTable: null, currentStyleId: over.styleId ?? STYLE, isPlayingAction: false, motion: 0, animationPlayer: undefined, isDead: false, removeLinkAnimations: () => {}, setForwardMotion: () => true };
  const reads = { n: 0 };
  const ent = {
    motionManager: mm,
    _idle: over.idleFreezable ?? true,
    get idleFreezable(): boolean { reads.n++; return this._idle; },
    set idleFreezable(v: boolean) { this._idle = v; },
    update: (dt: number, motion?: unknown) => { calls.push({ dt, hasMotion: motion !== undefined }); },
  };
  return { ent, mm, calls, reads };
}

function rig(config: 'off' | 'freeze' | 'never-freeze', over: { idleFreezable?: boolean; styleId?: number; itemType?: number } = {}) {
  const som = new ServerObjectManager({ loadSetupModel: () => ({ radius: 0.5, height: 1.8, cylSpheres: [], spheres: [] }) } as never, {} as never, { add: () => {}, remove: () => {} } as never);
  (som as unknown as { buildMesh: () => THREE.Group }).buildMesh = () => new THREE.Group();
  som.setPlayerGuid(0x50000001);
  som.setTerrainCollision({ getHeightAt: () => 10 } as never);
  som.localPlayerPosition = () => ({ x: 0xa9 * 192 + 100, z: 0xb4 * 192 + 110, y: 10, radius: 0.45, height: 1.8 });
  const guid = 0x50000099;
  som.createObject({
    guid, name: 'Far Idler', weenieClassId: 1, itemType: over.itemType ?? 0x10, setupId: 0x02000001, motionTableId: 0,
    position: { landblock: LB, x: 100, y: 100, z: 10, rw: 1, rx: 0, ry: 0, rz: 0 },
    physicsState: PhysicsState.Gravity, timestamps: [1, 1, 1, 1, 1, 1, 1, 1, 1],
    subPalettes: [], textureChanges: [], animPartChanges: [], objScale: 1, useRadius: 0.6,
  } as unknown as CreateObjectData);
  const fake = fakeEntity(over);
  som.registerAnimatedEntity(guid, fake.ent as never);
  const obj = som.getObject(guid)!;
  const st = { cam: { x: 0, y: 0, z: 0 }, selected: 0 };
  if (config !== 'off') {
    som.animFreeze = { rangeM: config === 'never-freeze' ? 1e9 : 20, camera: () => st.cam, selectedGuid: () => st.selected };
  }
  som.updateAnimations(1 / 60); // one frame to place the body and set worldX / Y / Z
  fake.calls.length = 0;
  /** Put the camera `d` metres from the object. */
  const camAt = (d: number) => { st.cam = { x: obj.worldX + d, y: obj.worldY, z: obj.worldZ }; };
  const run = (n: number) => { for (let i = 0; i < n; i++) som.updateAnimations(1 / 60); };
  return { som, guid, obj, st, camAt, run, ...fake };
}

describe('ServerObjectManager.updateAnimations - a far idle creature holds its pose', () => {
  it('freezes beyond the range: no AnimatedEntity.update for 60 frames', () => {
    const r = rig('freeze'); r.camAt(30); r.run(60);
    expect(r.calls.length).toBe(0);
  });
  it('inside the range the decision reads nothing else of the creature (the cheap early return)', () => {
    const r = rig('freeze'); r.camAt(5); r.reads.n = 0; r.run(30);
    expect(r.reads.n).toBe(0);
    r.camAt(30); r.run(1);
    expect(r.reads.n).toBeGreaterThan(0); // control: a far creature does read it
  });
  it('keeps animating inside the range: one update per frame', () => {
    const r = rig('freeze'); r.camAt(5); r.run(60);
    expect(r.calls.length).toBe(60);
    expect(r.calls.every((c) => c.hasMotion)).toBe(true);
  });
  it('the selected target keeps animating however far', () => {
    const r = rig('freeze'); r.camAt(30); r.st.selected = r.guid; r.run(30);
    expect(r.calls.length).toBe(30);
  });
  it('a far, idle, still NON-creature (scenery on an idle cycle) keeps one update per frame', () => {
    const r = rig('freeze', { itemType: 0x80 }); r.camAt(30); r.run(60);
    expect(r.calls.length).toBe(60);
  });
  it('a creature still interpolating toward a server position keeps animating until it arrives', () => {
    const r = rig('freeze'); r.camAt(30); r.run(5);
    expect(r.calls.length).toBe(0);
    const p = r.obj.physics!;
    expect(p.interpolating).toBe(false);
    expect(p.receivePosition({ cell: p.cell, pos: { x: p.pos.x + 3, y: p.pos.y, z: p.pos.z }, orient: { ...p.orient }, contact: true }, 10)).toBe('interpolate');
    expect(p.interpolating).toBe(true);
    r.run(1);
    expect(r.calls.length).toBe(1);
  });
  it('a combat style keeps animating', () => {
    const r = rig('freeze', { styleId: 0x8000003e }); r.camAt(30); r.run(30);
    expect(r.calls.length).toBe(30);
  });
  it('a creature that is not on the plain idle cycle keeps animating', () => {
    const r = rig('freeze', { idleFreezable: false }); r.camAt(30); r.run(30);
    expect(r.calls.length).toBe(30);
  });
  it('an object whose motion state asks for a walk, a sidestep or a turn keeps animating', () => {
    for (const patch of [{ forward: MotionCommand.WalkForward }, { sidestep: MotionCommand.SideStepRight }, { turn: MotionCommand.TurnRight }]) {
      const r = rig('freeze'); r.camAt(30);
      Object.assign(r.obj.motionState!, patch); r.run(10);
      expect(r.calls.length, JSON.stringify(patch)).toBe(10);
    }
  });
  it('a body with a velocity, an omega, no ground contact or a MoveTo in progress keeps animating', () => {
    const cases: Array<(o: ReturnType<typeof rig>) => void> = [
      (o) => { o.obj.physics!.velocity = { x: 0, y: 0.5, z: 0 }; },
      (o) => { o.obj.physics!.omega = { x: 0, y: 0, z: 1 }; },
      (o) => { o.obj.physics!.contact = false; },
      (o) => { o.obj.moveTo = { isMovingTo: () => true, useTime: () => {}, cancelMoveTo: () => {}, hitGround: () => {} } as never; },
    ];
    cases.forEach((setup, i) => {
      // One frame: an airborne body lands within it (contact true again), so only the first frame is airborne.
      const r = rig('freeze'); r.camAt(30); setup(r); r.run(1);
      expect(r.calls.length, `case ${i}`).toBe(1);
    });
  });
  it('resumes on the very next frame when the camera comes inside the range, and freezes again when it leaves', () => {
    const r = rig('freeze'); r.camAt(30); r.run(20);
    expect(r.calls.length).toBe(0);
    r.camAt(19); r.run(1);
    expect(r.calls.length).toBe(1);
    expect(r.calls[0].dt).toBe(1 / 60); // one normal step, no catch-up of the frozen time
    r.run(9);
    expect(r.calls.length).toBe(10);
    r.camAt(21); r.run(20);
    expect(r.calls.length).toBe(10);
  });
  it('resumes on the very next frame when its motion changes (the entity leaves the idle cycle)', () => {
    const r = rig('freeze'); r.camAt(30); r.run(20);
    expect(r.calls.length).toBe(0);
    r.ent.idleFreezable = false; // what MotionManager.isIdleCycle reports once a walk, action, style change or death is queued
    r.run(1);
    expect(r.calls.length).toBe(1);
  });
  it('resumes when the motion state changes from Ready', () => {
    const r = rig('freeze'); r.camAt(30); r.run(20);
    r.obj.motionState!.forward = MotionCommand.WalkForward; r.run(1);
    expect(r.calls.length).toBe(1);
  });
  it('a frozen creature is not advanced by the catch-all loop either (the entity is never updated, not even twice)', () => {
    const r = rig('freeze'); r.camAt(30); r.run(120);
    expect(r.calls.length).toBe(0);
  });
  it('an unknown camera (no frame yet) freezes nothing', () => {
    const r = rig('freeze'); r.som.animFreeze!.camera = () => null; r.run(10);
    expect(r.calls.length).toBe(10);
  });
});

describe('switch off is byte-identical to no freeze', () => {
  /** Everything an observer sees of the creature after n frames: update calls with their arguments, the body, the mesh. */
  const trace = (r: ReturnType<typeof rig>, frames: number, camD: number) => {
    r.camAt(camD);
    const out: unknown[] = [];
    for (let i = 0; i < frames; i++) {
      r.som.updateAnimations(1 / 60);
      const p = r.obj.physics!;
      out.push([r.calls.length, p.pos.x, p.pos.y, p.pos.z, p.orient.w, p.orient.z, r.obj.mesh!.position.toArray(), r.obj.mesh!.quaternion.toArray(), r.obj.worldX, r.obj.worldY, r.obj.worldZ]);
    }
    return out;
  };
  it('animFreeze null (the switch off) updates every frame whatever the distance, exactly as a range no creature is beyond', () => {
    const off = rig('off'), never = rig('never-freeze');
    const a = trace(off, 90, 500), b = trace(never, 90, 500);
    expect(off.calls.length).toBe(90);
    expect(a).toEqual(b);
    expect(off.calls).toEqual(never.calls);
  });
  it('freezing leaves the body, its placement and the mesh transform exactly as the switch off has them (only the entity update is skipped)', () => {
    const off = rig('off'), on = rig('freeze');
    const a = trace(off, 90, 40), b = trace(on, 90, 40);
    expect(off.calls.length).toBe(90);
    expect(on.calls.length).toBe(0);
    // Drop the first column (the update count): the rest must match.
    expect(b.map((x) => (x as unknown[]).slice(1))).toEqual(a.map((x) => (x as unknown[]).slice(1)));
  });
});

// ---- real AnimatedEntity / MotionManager on the human motion table -----------------------------------------------------------

const hasDat = existsSync(DAT_PATHS.portal);
describe.skipIf(!hasDat)('real motion table 0x09000001 - what freezes and what resumes', () => {
  const makeEntity = (): AnimatedEntity => {
    const group = new THREE.Group();
    for (let i = 0; i < 34; i++) { const p = new THREE.Object3D(); p.name = `part_${i}`; group.add(p); }
    const e = new AnimatedEntity(group, openDat(DAT_PATHS.portal));
    expect(e.initFromMotionTable(0x09000001)).toBe(true);
    return e;
  };
  const poseOf = (e: AnimatedEntity) => e.group.children.map((c) => [...c.position.toArray(), ...c.quaternion.toArray()]);

  it('is freezable once the idle cycle has posed the parts, and not before', () => {
    const e = makeEntity();
    expect(e.motionManager.isIdleCycle).toBe(true);
    expect(e.idleFreezable).toBe(false); // never posed: the parts still stand in the rest pose
    e.update(1 / 60);
    expect(e.idleFreezable).toBe(true);
  });
  it('a walk, then an action, leave the idle cycle at once; Ready after the walk is freezable again once the link has played', () => {
    const e = makeEntity(); e.update(1 / 60);
    const mm = e.motionManager;
    mm.setForwardMotion(MotionManager.compositeKey(mm.currentStyleId, MotionCommand.WalkForward), 1);
    expect(e.idleFreezable).toBe(false);
    for (let i = 0; i < 60; i++) e.update(1 / 60);
    expect(e.idleFreezable).toBe(false); // still walking
    mm.setForwardMotion(MotionManager.compositeKey(mm.currentStyleId, MotionCommand.Ready), 1);
    expect(e.idleFreezable).toBe(false); // the walk-to-Ready link is still playing: the pose is the link's, not the idle cycle's
    for (let i = 0; i < 600 && !e.idleFreezable; i++) e.update(1 / 60);
    expect(e.idleFreezable).toBe(true);
    mm.queueAction(MotionCommand.Wave & 0xffffffff, 1);
    expect(e.idleFreezable).toBe(false);
  });
  it('a rebind (an appearance rebuild) is not freezable until the new parts are posed', () => {
    const e = makeEntity(); e.update(1 / 60);
    expect(e.idleFreezable).toBe(true);
    const g2 = new THREE.Group();
    for (let i = 0; i < 34; i++) { const p = new THREE.Object3D(); p.name = `part_${i}`; g2.add(p); }
    e.rebind(g2);
    expect(e.idleFreezable).toBe(false);
    e.update(1 / 60);
    expect(e.idleFreezable).toBe(true);
    e.refreshParts();
    expect(e.idleFreezable).toBe(false);
  });
  it('a held node, a queued link chain, a missed animation or a paused player is not freezable', () => {
    const poke = (e: AnimatedEntity, f: (m: Record<string, unknown>) => void) => f(e.motionManager as unknown as Record<string, unknown>);
    const held = makeEntity(); held.update(1 / 60);
    poke(held, (m) => { m.held = { waited: 0 }; });
    expect(held.idleFreezable).toBe(false);
    const chained = makeEntity(); chained.update(1 / 60);
    poke(chained, (m) => { m.linkQueue = [{ data: {}, speed: 1 }]; });
    expect(chained.idleFreezable).toBe(false);
    const missed = makeEntity(); missed.update(1 / 60);
    poke(missed, (m) => { m._animationMissed = true; });
    expect(missed.idleFreezable).toBe(false);
    const paused = makeEntity(); paused.update(1 / 60);
    paused.motionManager.animationPlayer.pause();
    expect(paused.idleFreezable).toBe(false);
  });
  it('a creature that died is not freezable, during the fall or on the Dead hold', () => {
    const e = makeEntity(); e.update(1 / 60);
    expect(e.idleFreezable).toBe(true);
    expect(e.motionManager.playDeath(MotionCommand.Dead & 0xFFFF)).toBe(true);
    expect(e.motionManager.isDead).toBe(true);
    expect(e.idleFreezable).toBe(false); // the fall
    for (let i = 0; i < 900; i++) e.update(1 / 60); // 15 s: the fall is over, the Dead cycle holds
    expect(e.motionManager.isDead).toBe(true);
    expect(e.idleFreezable).toBe(false);
  });
  it('animation hooks: a frozen creature fires none, and thawing replays none (no catch-up burst)', () => {
    const rigFor = (e: AnimatedEntity) => {
      const som = new ServerObjectManager({ loadSetupModel: () => ({ radius: 0.5, height: 1.8, cylSpheres: [], spheres: [] }) } as never, {} as never, { add: () => {}, remove: () => {} } as never);
      (som as unknown as { buildMesh: () => THREE.Group }).buildMesh = () => e.group;
      som.setPlayerGuid(0x50000001);
      som.setTerrainCollision({ getHeightAt: () => 10 } as never);
      som.createObject({
        guid: 0x50000099, name: 'Hook Idler', weenieClassId: 1, itemType: 0x10, setupId: 0x02000001, motionTableId: 0,
        position: { landblock: LB, x: 100, y: 100, z: 10, rw: 1, rx: 0, ry: 0, rz: 0 },
        physicsState: PhysicsState.Gravity, timestamps: [1, 1, 1, 1, 1, 1, 1, 1, 1],
        subPalettes: [], textureChanges: [], animPartChanges: [], objScale: 1, useRadius: 0.6,
      } as unknown as CreateObjectData);
      som.registerAnimatedEntity(0x50000099, e);
      const cam = { x: 0, y: 0, z: 0 };
      som.animFreeze = { rangeM: 20, camera: () => cam, selectedGuid: () => 0 };
      const obj = som.getObject(0x50000099)!;
      const at = (d: number) => { cam.x = obj.worldX + d; cam.y = obj.worldY; cam.z = obj.worldZ; };
      return { som, at };
    };
    const counted = () => { const e = makeEntity(); const n = { hooks: 0 }; e.motionManager.onHook(() => { n.hooks++; }); return { e, n }; };
    const A = counted(), B = counted(), C = counted();
    // Control: the idle cycle really fires hooks (otherwise "0 while frozen" proves nothing).
    for (let i = 0; i < 200; i++) C.e.update(1 / 60);
    expect(C.n.hooks).toBeGreaterThan(0);
    // A (through the manager) and B (updated by hand) reach the same state, then A is frozen 4 s while B is untouched.
    const { som, at } = rigFor(A.e);
    at(5); som.updateAnimations(1 / 60);
    for (let i = 0; i < 4; i++) { som.updateAnimations(1 / 60); }
    for (let i = 0; i < 5; i++) B.e.update(1 / 60);
    A.n.hooks = 0; B.n.hooks = 0;
    at(30);
    for (let i = 0; i < 240; i++) som.updateAnimations(1 / 60);
    expect(A.n.hooks).toBe(0);
    expect(A.e.idleFreezable).toBe(true);
    // Thaw: the first frames fire what B (the same state, never frozen) fires, not 4 s of hooks.
    at(5);
    const firstThree = (): number => A.n.hooks;
    for (let i = 0; i < 3; i++) som.updateAnimations(1 / 60);
    const aFirst = firstThree();
    for (let i = 0; i < 3; i++) B.e.update(1 / 60);
    expect(aFirst).toBe(B.n.hooks);
    for (let i = 0; i < 77; i++) { som.updateAnimations(1 / 60); B.e.update(1 / 60); }
    expect(A.n.hooks).toBe(B.n.hooks);
    expect(A.n.hooks).toBeGreaterThan(0); // a whole cycle ran: the window held at least one hook, so the comparison is not vacuous
  });
  it('through the real manager, a frozen real entity holds its parts and a motion change resumes them next frame', () => {
    const som = new ServerObjectManager({ loadSetupModel: () => ({ radius: 0.5, height: 1.8, cylSpheres: [], spheres: [] }) } as never, {} as never, { add: () => {}, remove: () => {} } as never);
    const e = makeEntity();
    (som as unknown as { buildMesh: () => THREE.Group }).buildMesh = () => e.group;
    som.setPlayerGuid(0x50000001);
    som.setTerrainCollision({ getHeightAt: () => 10 } as never);
    const guid = 0x50000099;
    som.createObject({
      guid, name: 'Real Idler', weenieClassId: 1, itemType: 0x10, setupId: 0x02000001, motionTableId: 0,
      position: { landblock: LB, x: 100, y: 100, z: 10, rw: 1, rx: 0, ry: 0, rz: 0 },
      physicsState: PhysicsState.Gravity, timestamps: [1, 1, 1, 1, 1, 1, 1, 1, 1],
      subPalettes: [], textureChanges: [], animPartChanges: [], objScale: 1, useRadius: 0.6,
    } as unknown as CreateObjectData);
    som.registerAnimatedEntity(guid, e);
    const obj = som.getObject(guid)!;
    const cam = { x: 0, y: 0, z: 0 };
    som.animFreeze = { rangeM: 20, camera: () => cam, selectedGuid: () => 0 };
    for (let i = 0; i < 5; i++) som.updateAnimations(1 / 60); // pose the parts (camera at the origin: far, but the first update is the pose)
    // The camera starts far, so the frames above already froze it once posed; make sure it was posed at least once.
    expect(e.idleFreezable).toBe(true);
    cam.x = obj.worldX + 30; cam.y = obj.worldY; cam.z = obj.worldZ;
    const before = poseOf(e), frameBefore = e.motionManager.animationPlayer.currentFrameIndex;
    for (let i = 0; i < 90; i++) som.updateAnimations(1 / 60);
    expect(poseOf(e)).toEqual(before);
    expect(e.motionManager.animationPlayer.currentFrameIndex).toBe(frameBefore);
    // Come inside the range: the idle cycle advances (33 frames at 30 fps, 90 frames of 1/60 s is 45 cycle frames).
    cam.x = obj.worldX + 5;
    const thaw = vi.spyOn(e, 'update');
    som.updateAnimations(1 / 60);
    expect(thaw.mock.calls[0][0]).toBe(1 / 60); // the first frame after thawing is one normal step
    thaw.mockRestore();
    for (let i = 0; i < 19; i++) som.updateAnimations(1 / 60);
    expect(e.motionManager.animationPlayer.currentFrameIndex).not.toBe(frameBefore);
    // Far again, then a motion change while frozen resumes the entity.
    cam.x = obj.worldX + 30;
    for (let i = 0; i < 5; i++) som.updateAnimations(1 / 60);
    const spy = vi.spyOn(e, 'update');
    for (let i = 0; i < 30; i++) som.updateAnimations(1 / 60);
    expect(spy).toHaveBeenCalledTimes(0);
    // The motion change the way a server UpdateMotion makes it: the interpreted state and the sequence both leave Ready.
    e.motionManager.setForwardMotion(MotionManager.compositeKey(e.motionManager.currentStyleId, MotionCommand.WalkForward), 1);
    obj.motionState!.forward = MotionCommand.WalkForward;
    som.updateAnimations(1 / 60);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
