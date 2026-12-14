/**
 * Animation LOD (dreamweave/perf/animLod.ts, `?animlod=<metres>`): a creature that is not engaged and is farther from the player than the lever
 * holds its pose (no sequence step, no part matrix recompose) while its body keeps interpolating; looping DAT statics past the lever hold theirs.
 *
 * Layers, each pinning what the runtime receives:
 *   1. the pure rules: the switch parser, the freeze rule with its hysteresis, the engaged test;
 *   2. freezePoseNodes / thawPoseNodes on a real three tree walked the way the scene walks it (stock walk and the creature walk);
 *   3. the real ServerObjectManager.updateAnimations with a counting entity: the freeze edge, position-only movement, every exemption, the
 *      hysteresis, the thaw frame, the engaged hold, the off switch, the frame gauges;
 *   4. the real StaticAnimationDriver on a fake Animation: the same rule for looping statics.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import * as THREE from 'three';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { StaticAnimationDriver, tagStaticDefaultAnimation } from '../packages/renderer/src/world/StaticAnimationDriver.js';
import {
  ANIM_LOD_DREAMWEAVE_DEFAULT_M, ANIM_LOD_ENGAGED_HOLD_S, ANIM_LOD_HYSTERESIS_M, animLodDistance, animLodEngaged, animLodFrozen,
  animLodDisplaced, animLodMoving, installAnimLodExempt, newMoveAnchor, animLodStats, animLodThawDistance, freezePoseNodes, isAttachedNode, makeAnimLodExempt, parseAnimLodParam, readAnimLodStats, setAnimLodOverride, thawPoseNodes,
} from '../packages/renderer/src/dreamweave/perf/animLod.js';
import { ownObjectWalk, setCreatureWalkOverride, walkOwned } from '../packages/renderer/src/dreamweave/perf/creatureWalk.js';
import { setPoseBlend } from '../packages/renderer/src/animation/AnimationPlayer.js';
import { PhysicsState, ObjectDescriptionFlag } from '@ac/shared';
import { MotionCommand } from '../packages/renderer/src/animation/MotionCommands.js';
import type { CreateObjectData } from '@ac/network';
import type { Animation } from '@ac/dat-parser/file-types/Animation.js';
import type { MotionTable, MotionData } from '@ac/dat-parser/file-types/MotionTable.js';
import { AnimatedEntity } from '../packages/renderer/src/animation/AnimatedEntity.js';
import { PhysicsScriptPlayer } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';
import { ParticleSystem, type ParticleFrameSource } from '../packages/renderer/src/effects/ParticleSystem.js';
import { scriptAnchor } from '../packages/renderer/src/effects/ScriptAnchors.js';
import { AnimationHookType } from '../packages/dat-parser/src/file-types/AnimationHook.js';
import type { ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import { attachHeldChild, WIELDED_PLACEMENT_KEY, WIELDED_SCALE_KEY, WIELDED_SETUP_KEY } from '../packages/renderer/src/models/WieldedItemVisual.js';
import { MotionManager } from '../packages/renderer/src/animation/MotionManager.js';

const LB = 0xA9B40017;
const GUID = 0x50000099;
const PLAYER = 0x50000001;
const STYLE = 0x8000003d;
const COMBAT_STYLE = 0x8000003e;
const DT = 1 / 60;

describe('parseAnimLodParam - the switch', () => {
  const base = { dreamWeave: true, urlOverrides: true };
  it('default 80 m in DreamWeave, off upstream', () => {
    expect(ANIM_LOD_DREAMWEAVE_DEFAULT_M).toBe(80);
    expect(parseAnimLodParam({ ...base, search: '' })).toBe(80);
    expect(parseAnimLodParam({ ...base, dreamWeave: false, search: '' })).toBe(0);
  });
  it('0 / off / false / no turn it off on every build, URL overrides or not', () => {
    for (const v of ['0', 'off', 'false', 'no', 'OFF']) {
      expect(parseAnimLodParam({ ...base, search: `?animlod=${v}` }), v).toBe(0);
      expect(parseAnimLodParam({ ...base, urlOverrides: false, search: `?animlod=${v}` }), v).toBe(0);
    }
  });
  it('a number sets the lever only where URL overrides are honoured', () => {
    expect(parseAnimLodParam({ ...base, search: '?animlod=40' })).toBe(40);
    expect(parseAnimLodParam({ ...base, search: '?animlod=12.5' })).toBe(12.5);
    expect(parseAnimLodParam({ ...base, urlOverrides: false, search: '?animlod=40' })).toBe(80);
    expect(parseAnimLodParam({ ...base, dreamWeave: false, urlOverrides: true, search: '?animlod=40' })).toBe(40);
  });
  it('junk falls back to the edition default', () => {
    for (const v of ['', 'abc', '-5', 'NaN', 'Infinity']) expect(parseAnimLodParam({ ...base, search: `?animlod=${v}` }), v).toBe(80);
  });
});

describe('animLodFrozen / animLodEngaged - the rules', () => {
  it('freezes strictly past the lever', () => {
    expect(animLodFrozen(false, 80 * 80, 80)).toBe(false);
    expect(animLodFrozen(false, 80.1 * 80.1, 80)).toBe(true);
    expect(animLodFrozen(false, 10 * 10, 80)).toBe(false);
  });
  it('hysteresis: once frozen it stays frozen down to lever - 5 m, then thaws', () => {
    expect(ANIM_LOD_HYSTERESIS_M).toBe(5);
    expect(animLodThawDistance(80)).toBe(75);
    expect(animLodFrozen(true, 79 * 79, 80)).toBe(true);
    expect(animLodFrozen(true, 75.1 * 75.1, 80)).toBe(true);
    expect(animLodFrozen(true, 75 * 75, 80)).toBe(false);
    expect(animLodFrozen(true, 70 * 70, 80)).toBe(false);
    // a not-frozen object does NOT freeze in the band (it would flap at the boundary otherwise)
    expect(animLodFrozen(false, 78 * 78, 80)).toBe(false);
  });
  it('a tiny lever caps the hysteresis at a quarter of it', () => {
    expect(animLodThawDistance(8)).toBe(6);
  });
  it('lever 0 (off), a negative lever and a NaN distance never freeze', () => {
    expect(animLodFrozen(false, 1e9, 0)).toBe(false);
    expect(animLodFrozen(true, 1e9, 0)).toBe(false);
    expect(animLodFrozen(false, 1e9, -3)).toBe(false);
    expect(animLodFrozen(false, NaN, 80)).toBe(false);
    expect(animLodFrozen(true, NaN, 80)).toBe(false);
  });
  it('any one engaged signal keeps an object animating', () => {
    const none = { isPlayer: false, selected: false, motionsPending: false, combatStance: false, moving: false, displaced: false };
    expect(animLodEngaged(none)).toBe(false);
    for (const k of Object.keys(none) as (keyof typeof none)[]) expect(animLodEngaged({ ...none, [k]: true }), k).toBe(true);
  });
});

describe('animLodMoving / animLodDisplaced - the pure rules of the owner ruling', () => {
  const Y0 = { w: 1, x: 0, y: 0, z: 0 };
  it('animLodMoving: locomotion (walk, run, backwards, a sidestep or a turn in motion) is moving; Ready and held postures are standing; no state is idle', () => {
    const R = MotionCommand.Ready;
    expect(animLodMoving({ forward: R, sidestep: 0, turn: 0 })).toBe(false);
    for (const f of [MotionCommand.WalkForward, MotionCommand.WalkBackwards, MotionCommand.RunForward]) expect(animLodMoving({ forward: f, sidestep: 0, turn: 0 }), String(f)).toBe(true);
    for (const f of [MotionCommand.Sitting, MotionCommand.Sleeping, MotionCommand.Crouch, MotionCommand.Hover, MotionCommand.Dead]) expect(animLodMoving({ forward: f, sidestep: 0, turn: 0 }), String(f)).toBe(false);
    expect(animLodMoving({ forward: R, sidestep: MotionCommand.SideStepRight, turn: 0 })).toBe(true);
    expect(animLodMoving({ forward: R, sidestep: 0, turn: MotionCommand.TurnRight })).toBe(true);
    expect(animLodMoving(undefined)).toBe(false);
  });

  it('animLodDisplaced: noise below 5 cm and 0.04 rad is standing; a bigger step reports once, then the anchor is there (a stop stops reporting)', () => {
    const a = newMoveAnchor({ x: 10, y: 20, z: 3 }, Y0);
    expect(animLodDisplaced(a, { x: 10.04, y: 20, z: 3 }, Y0)).toBe(false);
    expect(animLodDisplaced(a, { x: 10, y: 20, z: 3.04 }, { w: Math.cos(0.01), x: 0, y: 0, z: Math.sin(0.01) })).toBe(false);
    expect(animLodDisplaced(a, { x: 11, y: 20, z: 3 }, Y0)).toBe(true);
    expect(animLodDisplaced(a, { x: 11, y: 20, z: 3 }, Y0)).toBe(false); // it stopped there: the anchor moved with it
    expect(animLodDisplaced(a, { x: 11.04, y: 20, z: 3 }, Y0)).toBe(false);
    expect(animLodDisplaced(a, { x: 11.08, y: 20, z: 3 }, Y0)).toBe(true); // a slow walk adds up against the anchor, not against the last frame
    expect(animLodDisplaced(a, { x: 11.08, y: 20, z: 3 }, { w: Math.cos(0.5), x: 0, y: 0, z: Math.sin(0.5) })).toBe(true); // a turn alone
  });
});

describe('freezePoseNodes / thawPoseNodes', () => {
  function creatureTree() {
    const root = new THREE.Group();
    const parts: THREE.Group[] = [];
    for (let i = 0; i < 3; i++) {
      const p = new THREE.Group(); p.name = `part_${i}`;
      p.add(new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial()));
      root.add(p); parts.push(p);
    }
    return { root, parts };
  }

  it('composes every descendant once, stops recomposing it, and leaves the root alone', () => {
    const { root, parts } = creatureTree();
    parts[1].position.set(0, 2, 0); // posed, matrix not yet composed
    const nodes = freezePoseNodes(root);
    expect(nodes.length).toBe(6); // 3 parts + 3 meshes
    expect(root.matrixAutoUpdate).toBe(true);
    for (const n of nodes) expect(n.matrixAutoUpdate).toBe(false);
    expect(parts[1].matrix.elements[13]).toBe(2); // the matrix agrees with the pose it froze
    // a later write to a frozen node's local transform is NOT picked up
    parts[1].position.set(0, 9, 0);
    root.updateMatrixWorld(true);
    expect(parts[1].matrixWorld.elements[13]).toBe(2);
  });

  it('a moving root still carries the frozen parts: the world matrices follow, nothing is recomposed', () => {
    const { root, parts } = creatureTree();
    parts[0].position.set(0, 1, 0);
    root.updateMatrixWorld(true);
    freezePoseNodes(root);
    const spies = parts.map((p) => vi.spyOn(p, 'updateMatrix'));
    root.position.set(10, 0, 5);
    root.updateMatrixWorld();
    expect(parts[0].matrixWorld.elements[12]).toBe(10);
    expect(parts[0].matrixWorld.elements[13]).toBe(1);
    expect(parts[0].matrixWorld.elements[14]).toBe(5);
    for (const s of spies) expect(s).not.toHaveBeenCalled();
  });

  it('the creature walk (ownObjectWalk) honours it the same way', () => {
    const { root, parts } = creatureTree();
    ownObjectWalk(root);
    parts[0].position.set(0, 1, 0);
    root.updateMatrixWorld(true);
    freezePoseNodes(root);
    const spy = vi.spyOn(parts[0], 'updateMatrix');
    root.position.set(-4, 0, 0);
    walkOwned(root, false);
    expect(parts[0].matrixWorld.elements[12]).toBe(-4);
    expect(spy).not.toHaveBeenCalled();
  });

  it('a node added while frozen is composed like any other', () => {
    const { root } = creatureTree();
    freezePoseNodes(root);
    const held = new THREE.Group();
    held.position.set(3, 0, 0);
    root.children[0].add(held);
    root.updateMatrixWorld();
    expect(held.matrixWorld.elements[12]).toBe(3);
  });

  it('thaw hands the nodes back: the next walk recomposes the re-posed locals', () => {
    const { root, parts } = creatureTree();
    const nodes = freezePoseNodes(root);
    parts[2].position.set(0, 0, 7);
    thawPoseNodes(nodes);
    for (const n of nodes) expect(n.matrixAutoUpdate).toBe(true);
    root.updateMatrixWorld();
    expect(parts[2].matrixWorld.elements[14]).toBe(7);
  });
});

// ---- ServerObjectManager.updateAnimations ----------------------------------------------------------------------------------------

interface FakeMm {
  activeMotionTable: null; currentStyleId: number; motionsPending: boolean; isHoldingForAnimation: boolean; isPlayingAction: boolean;
  motion: number; animationPlayer: undefined; isDead: boolean; removeLinkAnimations: () => void; setForwardMotion: () => boolean;
}

function fakeEntity() {
  const calls: Array<{ dt: number }> = [];
  const mm: FakeMm = {
    activeMotionTable: null, currentStyleId: STYLE, motionsPending: false, isHoldingForAnimation: false, isPlayingAction: false,
    motion: 0, animationPlayer: undefined, isDead: false, removeLinkAnimations: () => {}, setForwardMotion: () => true,
  };
  const ent = { motionManager: mm, update: (dt: number) => { calls.push({ dt }); } };
  return { ent, mm, calls };
}

/** A creature mesh: a root, 2 parts, a surface mesh under each. */
function creatureMesh(): THREE.Group {
  const g = new THREE.Group();
  for (let i = 0; i < 2; i++) {
    const p = new THREE.Group(); p.name = `part_${i}`;
    p.add(new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial()));
    g.add(p);
  }
  return g;
}

function newManager(loadSetupModel: (id: number) => unknown = () => ({ radius: 0.5, height: 1.8, cylSpheres: [], spheres: [] })): ServerObjectManager {
  const som = new ServerObjectManager({ loadSetupModel } as never, {} as never, { add: () => {}, remove: () => {} } as never);
  (som as unknown as { buildMesh: () => THREE.Group }).buildMesh = creatureMesh;
  som.setPlayerGuid(PLAYER);
  som.setTerrainCollision({ getHeightAt: () => 10 } as never);
  return som;
}

function createAt(som: ServerObjectManager, guid: number, itemType = 0x10): void {
  som.createObject({
    guid, name: 'Far Walker', weenieClassId: 1, itemType, setupId: 0x02000001, motionTableId: 0,
    position: { landblock: LB, x: 100, y: 100, z: 10, rw: 1, rx: 0, ry: 0, rz: 0 },
    physicsState: PhysicsState.Gravity, timestamps: [1, 1, 1, 1, 1, 1, 1, 1, 1],
    subPalettes: [], textureChanges: [], animPartChanges: [], objScale: 1, useRadius: 0.6,
  } as unknown as CreateObjectData);
}

function rig(opts: { lever?: number; itemType?: number; gate?: boolean; loadSetupModel?: (id: number) => unknown } = {}) {
  setAnimLodOverride(opts.lever ?? 80);
  const som = newManager(opts.loadSetupModel);
  createAt(som, GUID, opts.itemType);
  const fake = fakeEntity();
  som.registerAnimatedEntity(GUID, fake.ent as never);
  const obj = som.getObject(GUID)!;
  const st = { d: 5 };
  som.localPlayerPosition = () => ({ x: obj.worldX + st.d, z: obj.worldZ, y: obj.worldY, radius: 0.45, height: 1.8 });
  som.activityGate = opts.gate ?? false;
  const bodyUpdate = vi.spyOn(obj.physics!, 'update');
  som.updateAnimations(DT); // one frame in range
  fake.calls.length = 0;
  bodyUpdate.mockClear();
  const run = (n: number) => { for (let i = 0; i < n; i++) som.updateAnimations(DT); };
  return { som, obj, st, run, bodyUpdate, ...fake };
}

describe('ServerObjectManager.updateAnimations - the distance freeze', () => {
  beforeEach(() => { setAnimLodOverride(null); });
  afterEach(() => { setAnimLodOverride(null); });

  it('at 80.0 m it animates every frame; at 80.1 m it does not step: no anim.update over 60 frames', () => {
    const near = rig(); near.st.d = 80; near.run(30);
    expect(near.calls.length).toBe(30);
    const far = rig(); far.st.d = 80.1; far.run(60);
    expect(far.calls.length).toBe(0);
    expect(far.obj.animLod?.frozen).toBe(true);
  });

  it('frozen keeps its position: the body still updates every frame (a standing one with no offset), and the mesh follows it', () => {
    const r = rig(); r.st.d = 120; r.run(1); r.bodyUpdate.mockClear();
    r.run(30);
    expect(r.calls.length).toBe(0);
    expect(r.bodyUpdate).toHaveBeenCalledTimes(30);
    for (const c of r.bodyUpdate.mock.calls) expect(c[1]).toBeNull(); // standing: no root motion
    // a position the server sends reaches the mesh through the body, exactly as for an animated creature
    const before = r.obj.mesh!.position.clone();
    r.obj.physics!.pos.x += 3;
    r.bodyUpdate.mockImplementation(() => {});
    (r.som as unknown as { syncBodyToMesh(o: unknown): void }).syncBodyToMesh(r.obj);
    expect(r.obj.mesh!.position.x).not.toBe(before.x);
  });

  it('the part matrices stop recomposing while frozen, and the root still moves them', () => {
    const r = rig(); r.st.d = 120; r.run(2);
    const part = r.obj.mesh!.children[0];
    expect(part.matrixAutoUpdate).toBe(false);
    expect(r.obj.mesh!.matrixAutoUpdate).toBe(true);
    const spy = vi.spyOn(part, 'updateMatrix');
    r.obj.mesh!.position.x += 5;
    r.obj.mesh!.updateMatrixWorld();
    expect(spy).not.toHaveBeenCalled();
    expect(part.matrixWorld.elements[12]).toBeCloseTo(r.obj.mesh!.position.x, 5);
  });

  it('exempt: the local player (registered as such) and the player guid never freeze', () => {
    for (const how of ['local', 'player'] as const) {
      const r = rig(); r.st.d = 500;
      if (how === 'local') r.som.registerAnimatedEntity(GUID, r.ent as never, true); else r.som.setPlayerGuid(GUID);
      r.run(10);
      expect(r.obj.animLod?.frozen ?? false, how).toBe(false);
      expect(r.obj.mesh!.children[0].matrixAutoUpdate, how).toBe(true);
    }
  });

  it('exempt: another player (ObjectDescriptionFlag.Player) never freezes', () => {
    const r = rig(); r.st.d = 200;
    r.obj.objectDescFlags |= ObjectDescriptionFlag.Player;
    r.run(10);
    expect(r.obj.animLod?.frozen).toBe(false);
    expect(r.calls.length).toBe(10);
  });

  it('exempt: the selected target keeps animating at any distance, and freezes once it is deselected', () => {
    const r = rig(); r.st.d = 200;
    let sel = GUID;
    r.som.animLodExempt = (g) => g === sel;
    r.run(10);
    expect(r.calls.length).toBe(10);
    expect(r.obj.animLod?.frozen).toBe(false);
    sel = 0;
    r.run(ANIM_LOD_ENGAGED_HOLD_S * 60 + 5); // the engaged hold has to run out first
    expect(r.obj.animLod?.frozen).toBe(true);
  });

  it('exempt: motions pending (an action, a link, a death fall, a held animation) keep it animating', () => {
    for (const key of ['motionsPending', 'isHoldingForAnimation'] as const) {
      const r = rig(); r.st.d = 200;
      r.mm[key] = true;
      r.run(10);
      expect(r.calls.length, key).toBe(10);
      expect(r.obj.animLod?.frozen, key).toBe(false);
    }
  });

  it('exempt: a combat stance keeps it animating; the NonCombat stance does not', () => {
    const c = rig(); c.st.d = 200; c.mm.currentStyleId = COMBAT_STYLE;
    c.run(10);
    expect(c.calls.length).toBe(10);
    const p = rig(); p.st.d = 200; p.mm.currentStyleId = STYLE;
    p.run(10);
    expect(p.calls.length).toBe(0);
  });

  it('exempt: a combat stance keeps it animating inside the 96 m activity gate but not beyond it; crossing back in thaws it', () => {
    const far = rig({ gate: true }); far.st.d = 200; far.mm.currentStyleId = COMBAT_STYLE;
    far.run(10);
    expect(far.obj.animLod?.frozen).toBe(true);
    expect(far.calls.length).toBe(0);
    far.st.d = 90; // inside the gate, past the 80 m lever
    far.run(1);
    expect(far.obj.animLod?.frozen).toBe(false);
    expect(far.calls.length).toBe(1);
    const near = rig({ gate: true }); near.st.d = 90; near.mm.currentStyleId = COMBAT_STYLE;
    near.run(10);
    expect(near.obj.animLod?.frozen).toBe(false);
    expect(near.calls.length).toBe(10);
  });

  it('a server motion for a frozen creature wakes it on the next frame, and the engaged hold keeps it awake after the motion ends', () => {
    const r = rig(); r.st.d = 150; r.run(5);
    expect(r.obj.animLod?.frozen).toBe(true);
    r.mm.motionsPending = true; // applyParsedMotion queued an attack
    r.run(1);
    expect(r.obj.animLod?.frozen).toBe(false);
    expect(r.calls.length).toBe(1);
    r.mm.motionsPending = false; // the swing finished
    r.calls.length = 0;
    r.run(ANIM_LOD_ENGAGED_HOLD_S * 60 - 10);
    expect(r.obj.animLod?.frozen).toBe(false); // still inside the hold: no flap between two swings
    expect(r.calls.length).toBe(ANIM_LOD_ENGAGED_HOLD_S * 60 - 10);
    r.run(20);
    expect(r.obj.animLod?.frozen).toBe(true);
  });

  it('hysteresis: frozen at 81 m it stays frozen at 77 m, thaws at 74 m, and does not freeze again at 78 m', () => {
    const r = rig(); r.st.d = 81; r.run(2);
    expect(r.obj.animLod?.frozen).toBe(true);
    r.st.d = 77; r.run(10);
    expect(r.obj.animLod?.frozen).toBe(true);
    expect(r.calls.length).toBe(0);
    r.st.d = 74; r.run(1);
    expect(r.obj.animLod?.frozen).toBe(false);
    r.st.d = 78; r.calls.length = 0; r.run(10);
    expect(r.obj.animLod?.frozen).toBe(false);
    expect(r.calls.length).toBe(10);
  });

  it('unfreeze catch-up: the thaw frame takes one ordinary step with the frame dt, and the part matrices are composed again that frame', () => {
    const r = rig(); r.st.d = 150; r.run(30);
    const part = r.obj.mesh!.children[0];
    expect(part.matrixAutoUpdate).toBe(false);
    r.st.d = 10; r.calls.length = 0;
    r.run(1);
    expect(r.calls).toEqual([{ dt: DT }]); // one step, not a burst
    expect(part.matrixAutoUpdate).toBe(true);
    // the entity's pose write on the thaw frame reaches the world matrix at the next walk
    part.position.set(0, 4, 0);
    r.obj.mesh!.updateMatrixWorld();
    expect(part.matrixWorld.elements[13]).toBeCloseTo(r.obj.mesh!.position.y + 4, 5);
  });

  it('the off switch: lever 0 never freezes, and a frozen creature thaws on its next update', () => {
    const off = rig({ lever: 0 }); off.st.d = 5000; off.run(20);
    expect(off.calls.length).toBe(20);
    expect(off.obj.animLod).toBeUndefined();
    const r = rig(); r.st.d = 300; r.run(5);
    expect(r.obj.animLod?.frozen).toBe(true);
    setAnimLodOverride(0); r.calls.length = 0;
    r.run(1);
    expect(r.obj.animLod?.frozen).toBe(false);
    expect(r.obj.mesh!.children[0].matrixAutoUpdate).toBe(true);
    expect(r.calls.length).toBe(1);
  });

  it('only creatures: a far non-creature with a motion table (a door) keeps animating', () => {
    const r = rig({ itemType: 0x0100 }); r.st.d = 500; r.run(10);
    expect(r.calls.length).toBe(10);
    expect(r.obj.animLod).toBeUndefined();
  });

  it('a rebuilt appearance is a new mesh: it is held on its own (never inherits the old mesh\'s state) and the old nodes are not touched again', () => {
    const r = rig(); r.st.d = 300; r.run(5);
    const old = r.obj.mesh!;
    expect(r.obj.animLod!.frozen).toBe(true);
    r.obj.mesh = creatureMesh();
    r.run(2); // still far: the new mesh is frozen afresh
    expect(r.obj.animLod!.frozen).toBe(true);
    expect(r.obj.mesh.children[0].matrixAutoUpdate).toBe(false);
    r.st.d = 5; // in range: thawed, and only the new mesh's nodes are handed back
    old.children[0].matrixAutoUpdate = false; // a sentinel on the old mesh
    r.run(1);
    expect(r.obj.animLod!.frozen).toBe(false);
    expect(r.obj.mesh.children[0].matrixAutoUpdate).toBe(true);
    expect(old.children[0].matrixAutoUpdate).toBe(false);
  });

  it('beyond the 96 m activity gate it stays inert as before, and its matrices freeze too', () => {
    const r = rig({ gate: true }); r.st.d = 150; r.run(10);
    expect(r.calls.length).toBe(0);
    expect(r.bodyUpdate).toHaveBeenCalledTimes(0);
    expect(r.som.inactiveLastFrame).toBe(1);
    expect(r.obj.mesh!.children[0].matrixAutoUpdate).toBe(false);
  });

  it('between the lever and 96 m (gate on) the creature is frozen but its body still updates', () => {
    const r = rig({ gate: true }); r.st.d = 90; r.run(10);
    expect(r.calls.length).toBe(0);
    expect(r.bodyUpdate).toHaveBeenCalledTimes(10);
    expect(r.som.inactiveLastFrame).toBe(0);
  });

  it('the frame gauges: frozen and animated creatures', () => {
    const r = rig(); r.st.d = 150; r.run(3);
    expect(animLodStats.frozenCreatures).toBe(1);
    expect(animLodStats.animatedCreatures).toBe(0);
    r.st.d = 5; r.run(1);
    expect(animLodStats.frozenCreatures).toBe(0);
    expect(animLodStats.animatedCreatures).toBe(1);
    const s = readAnimLodStats();
    expect(s.lever).toBe(80);
    expect(s.freezes).toBeGreaterThanOrEqual(1);
    expect(s.thaws).toBeGreaterThanOrEqual(1);
  });
});

// ---- StaticAnimationDriver --------------------------------------------------------------------------------------------------------

const ID = { w: 1, x: 0, y: 0, z: 0 };
function fakeAnim(n = 4): Animation {
  const partFrames = Array.from({ length: n }, (_, f) => ({
    frames: [{ origin: { x: 0, y: 0, z: f }, orientation: ID }, { origin: { x: 2, y: 0, z: 0 }, orientation: ID }],
    hooks: [],
  }));
  return { id: 0x03000001, flags: 0, numParts: 2, numFrames: n, posFrames: [], partFrames } as unknown as Animation;
}

function staticAt(x: number): THREE.Group {
  const g = new THREE.Group();
  for (let i = 0; i < 2; i++) { const p = new THREE.Object3D(); p.name = `part_${i}`; g.add(p); }
  tagStaticDefaultAnimation(g, 0x02000493, 0x03000001);
  g.position.set(x, 0, 0);
  g.updateMatrixWorld(true);
  return g;
}

describe('StaticAnimationDriver - the distance freeze', () => {
  beforeEach(() => { setPoseBlend(false); });
  afterEach(() => { setPoseBlend(true); setAnimLodOverride(null); });

  function rigStatic(x: number, lever = 80) {
    const view = { x: 0, y: 0, z: 0 };
    let on = lever;
    const driver = new StaticAnimationDriver({ loadAnimation: () => fakeAnim(4), lodDistance: () => on, viewer: () => view });
    const node = staticAt(x);
    driver.attach(node);
    const step = () => driver.update(1 / 30 + 1e-6);
    return { driver, node, view, step, setLever: (m: number) => { on = m; } };
  }

  it('near (79.9 m): loops as before; far (80.1 m): holds its pose and its matrices stop recomposing', () => {
    const near = rigStatic(79.9);
    near.step(); near.step();
    expect(near.node.children[0].position.y).toBe(2);
    const far = rigStatic(80.1);
    far.step();
    const held = far.node.children[0].position.y;
    far.step(); far.step();
    expect(far.node.children[0].position.y).toBe(held);
    expect(far.node.children[0].matrixAutoUpdate).toBe(false);
    expect(animLodStats.frozenStatics).toBe(1);
    expect(animLodStats.animatedStatics).toBe(0);
  });

  it('hysteresis and the thaw: resumes from the held frame, one step, matrices recomposed', () => {
    const r = rigStatic(81);
    r.step(); r.step();
    expect(r.node.children[0].matrixAutoUpdate).toBe(false);
    const held = r.node.children[0].position.y;
    r.view.x = 4; r.step(); // 77 m: still frozen
    expect(r.node.children[0].position.y).toBe(held);
    r.view.x = 7; r.step(); // 74 m: thawed, one ordinary step
    expect(r.node.children[0].matrixAutoUpdate).toBe(true);
    expect(r.node.children[0].position.y).toBe((held + 1) % 4);
    expect(animLodStats.animatedStatics).toBe(1);
  });

  it('lever 0 or no viewer never freezes, and turning the lever off thaws', () => {
    const off = rigStatic(500, 0);
    off.step(); off.step();
    expect(off.node.children[0].matrixAutoUpdate).toBe(true);
    const noView = new StaticAnimationDriver({ loadAnimation: () => fakeAnim(4), lodDistance: () => 80, viewer: () => null });
    const n = staticAt(500); noView.attach(n);
    noView.update(1 / 30 + 1e-6);
    expect(n.children[0].matrixAutoUpdate).toBe(true);
    const r = rigStatic(500);
    r.step();
    expect(r.node.children[0].matrixAutoUpdate).toBe(false);
    r.setLever(0); r.step();
    expect(r.node.children[0].matrixAutoUpdate).toBe(true);
  });

  it('an unknown position (matrixWorld never walked) never freezes; detach thaws', () => {
    const view = { x: 1000, y: 0, z: 0 }; // far from the unwalked identity matrix, so only the unknown-position rule can keep it animating
    const driver = new StaticAnimationDriver({ loadAnimation: () => fakeAnim(4), lodDistance: () => 80, viewer: () => view });
    const g = new THREE.Group();
    g.add(new THREE.Object3D(), new THREE.Object3D());
    tagStaticDefaultAnimation(g, 1, 0x03000001);
    g.position.set(500, 0, 0); // matrixWorld still identity: not walked yet
    driver.attach(g);
    driver.update(1 / 30 + 1e-6);
    expect(g.children[0].matrixAutoUpdate).toBe(true);
    g.updateMatrixWorld(true);
    view.x = 0; // and once walked, 500 m from the viewer, it freezes
    driver.update(1 / 30 + 1e-6);
    expect(g.children[0].matrixAutoUpdate).toBe(false);
    driver.detach(g);
    expect(g.children[0].matrixAutoUpdate).toBe(true);
  });
});

describe('animLodDistance - the live lever', () => {
  afterEach(() => { setAnimLodOverride(null); });
  it('an override wins; null hands it back; 0, a negative or a non-finite value is off', () => {
    setAnimLodOverride(40); expect(animLodDistance()).toBe(40);
    setAnimLodOverride(0); expect(animLodDistance()).toBe(0);
    setAnimLodOverride(-1); expect(animLodDistance()).toBe(0);
    setAnimLodOverride(NaN); expect(animLodDistance()).toBe(0);
  });
});

/**
 * The matrix work a held (frozen) subtree costs the per-frame walk. Counted on Matrix4's own methods, so the test sees the work the walk
 * does, not a stand-in. Shape: the ml-fight Setup 0x02000A95 creature (tools/bench-creature-walk.ts --census: 49 nodes, 24 groups and 25
 * identity mesh leaves).
 */
describe('held subtrees: the walk does not redo their matrices', () => {
  function creature(offsetLeaf = false): THREE.Group {
    const root = new THREE.Group();
    for (let p = 0; p < 23; p++) {
      const g = new THREE.Group();
      g.position.set(p * 0.1, 0.2, p * 0.05);
      g.quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), p * 0.1);
      root.add(g);
      for (let k = 0; k < (p === 0 ? 2 : p < 21 ? 1 : 2); k++) g.add(new THREE.Mesh());
      if (offsetLeaf && p === 5) g.children[0].position.set(0.5, 0.25, 0); // a leaf with a real local transform: it is multiplied, not copied
    }
    return root;
  }
  const work = { compose: 0, mul: 0, copy: 0 };
  beforeEach(() => {
    const oc = THREE.Matrix4.prototype.compose, om = THREE.Matrix4.prototype.multiplyMatrices, ocp = THREE.Matrix4.prototype.copy;
    vi.spyOn(THREE.Matrix4.prototype, 'compose').mockImplementation(function (this: THREE.Matrix4, ...a: Parameters<typeof oc>) { work.compose++; return oc.apply(this, a); });
    vi.spyOn(THREE.Matrix4.prototype, 'multiplyMatrices').mockImplementation(function (this: THREE.Matrix4, ...a: Parameters<typeof om>) { work.mul++; return om.apply(this, a); });
    vi.spyOn(THREE.Matrix4.prototype, 'copy').mockImplementation(function (this: THREE.Matrix4, ...a: Parameters<typeof ocp>) { work.copy++; return ocp.apply(this, a); });
    setCreatureWalkOverride(true);
  });
  afterEach(() => { vi.restoreAllMocks(); setCreatureWalkOverride(null); });
  const measure = (fn: () => void): { compose: number; mul: number; copy: number } => {
    work.compose = work.mul = work.copy = 0;
    fn();
    return { ...work };
  };
  const owned = (): THREE.Group => { const r = creature(); ownObjectWalk(r); r.updateMatrixWorld(true); return r; };
  const worlds = (r: THREE.Object3D): number[][] => { const out: number[][] = []; r.traverse((n) => out.push([...n.matrixWorld.elements])); return out; };

  it('a frozen creature whose root stands still costs the walk nothing', () => {
    const r = owned();
    freezePoseNodes(r);
    r.updateMatrixWorld(false); // the first walk after the freeze computes the root and captures it
    expect(measure(() => { for (let i = 0; i < 10; i++) r.updateMatrixWorld(false); })).toEqual({ compose: 0, mul: 0, copy: 0 });
  });

  it('an unfrozen one pays every frame (the baseline the held one is measured against)', () => {
    const r = owned();
    const w = measure(() => r.updateMatrixWorld(false));
    expect(w.compose).toBe(24);
    expect(w.mul).toBe(23);
  });

  it('a frozen creature whose root moves: one compose (the root), the part multiplies, no part recompose', () => {
    const r = owned();
    freezePoseNodes(r);
    r.updateMatrixWorld(false);
    const w = measure(() => { r.position.x += 1; r.updateMatrixWorld(false); });
    expect(w.compose).toBe(1);
    expect(w.mul).toBe(23); // one per part group; the 25 identity leaves copy their parent's world matrix
    expect(w.copy).toBeGreaterThanOrEqual(25);
  });

  it('the world matrices are the ones the stock walk gives: root moving, then still, then turning', () => {
    const held = creature(true), stock = creature(true);
    ownObjectWalk(held); held.updateMatrixWorld(true);
    freezePoseNodes(held);
    for (let f = 0; f < 6; f++) {
      for (const r of [held, stock]) { if (f < 3) r.position.x += 0.7; if (f >= 4) r.rotation.y += 0.3; }
      held.updateMatrixWorld(false); stock.updateMatrixWorld(false);
      const a = worlds(held), b = worlds(stock);
      expect(a.length).toBe(b.length);
      for (let i = 0; i < a.length; i++) for (let k = 0; k < 16; k++) expect(a[i][k]).toBeCloseTo(b[i][k], 9);
    }
  });

  it('a node added under a frozen, standing creature is placed on the next walk', () => {
    const r = owned();
    freezePoseNodes(r);
    r.updateMatrixWorld(false);
    const held = new THREE.Group(); held.position.set(3, 0, 0);
    r.children[2].add(held);
    r.updateMatrixWorld(false);
    expect(held.matrixWorld.elements[12]).toBeCloseTo(new THREE.Vector3(3, 0, 0).applyMatrix4(r.children[2].matrixWorld).x, 9);
  });

  it('the page walks a creature under a scene that hands it force every frame: a standing frozen one still costs nothing', () => {
    const scene = new THREE.Scene(); // its own compose sets matrixWorldNeedsUpdate, so three hands every child force, every frame
    const r = owned(); scene.add(r);
    freezePoseNodes(r);
    scene.updateMatrixWorld(); scene.updateMatrixWorld();
    const w = measure(() => { for (let i = 0; i < 10; i++) scene.updateMatrixWorld(); });
    expect(w.compose).toBe(10); // the scene's own, one a frame
    expect(w.mul).toBe(0);
    const unfrozen = owned(); const scene2 = new THREE.Scene(); scene2.add(unfrozen); scene2.updateMatrixWorld();
    expect(measure(() => scene2.updateMatrixWorld()).mul).toBeGreaterThan(20); // the same walk over an unfrozen one re-multiplies every part
  });

  it('a held creature follows its parent when the parent moves (the force is not trusted blindly: the parent world is compared)', () => {
    const scene = new THREE.Scene();
    const parent = new THREE.Group(); scene.add(parent);
    const r = owned(); parent.add(r);
    freezePoseNodes(r);
    scene.updateMatrixWorld(); scene.updateMatrixWorld();
    parent.position.set(40, 0, 0);
    scene.updateMatrixWorld();
    expect(r.children[4].children[0].matrixWorld.elements[12]).toBeCloseTo(40 + r.children[4].position.x, 9);
  });

  it('thawed, it composes again and the stand-still shortcut is gone', () => {
    const r = owned();
    const nodes = freezePoseNodes(r);
    r.updateMatrixWorld(false);
    thawPoseNodes(nodes, r);
    r.children[1].position.y = 5;
    const w = measure(() => r.updateMatrixWorld(false));
    expect(w.compose).toBe(24);
    expect(r.children[1].matrixWorld.elements[13]).toBeCloseTo(5, 9);
  });

  it('a frozen looping static costs the scene walk nothing while it is held, and walks again after the thaw', () => {
    setPoseBlend(false);
    const scene = new THREE.Scene();
    const node = new THREE.Group();
    for (let i = 0; i < 6; i++) { const p = new THREE.Group(); p.add(new THREE.Mesh()); node.add(p); }
    node.position.set(120, 0, 0);
    scene.add(node);
    scene.updateMatrixWorld(true);
    const view = { x: 0, y: 0, z: 0 };
    tagStaticDefaultAnimation(node, 0x02000493, 0x03000001);
    const driver = new StaticAnimationDriver({ loadAnimation: () => fakeAnim(4), lodDistance: () => 80, viewer: () => view });
    driver.attach(node);
    driver.update(1 / 30 + 1e-6); // far: frozen
    scene.updateMatrixWorld(); // settles the freeze compose
    // the scene composes itself each frame (compose 10, one copy to its own world) and hands every child force: the held static adds nothing
    expect(measure(() => { for (let i = 0; i < 10; i++) scene.updateMatrixWorld(); })).toEqual({ compose: 10, mul: 0, copy: 10 });
    expect(node.matrixWorldAutoUpdate).toBe(false);
    view.x = 120; // right beside it: thawed
    driver.update(1 / 30 + 1e-6);
    expect(node.matrixAutoUpdate).toBe(true);
    expect(node.matrixWorldAutoUpdate).toBe(true);
    expect(measure(() => scene.updateMatrixWorld()).mul).toBeGreaterThan(10);
    setPoseBlend(true);
  });
});

// ---- review F1 / F2: the engaged signals read from a REAL MotionManager --------------------------------------------------------

const NC = 0x8000003d;
const READY = 0x41000003, WALK = 0x45000005, DEAD = 0x40000011, SLASH = 0x1000005b;
const POSTURES = [0x41000013 /* Sitting */, 0x41000014 /* Sleeping */, 0x41000012 /* Crouch */];
const READY_ANIM = 0x03000a01, DEAD_ANIM = 0x03000a02, WALK_ANIM = 0x03000a03, SLASH_ANIM = 0x03000a04; // WALK_ANIM is not in the cache unless a test says: a streamed miss

function poseAnim(id: number): Animation {
  const partFrames = Array.from({ length: 4 }, (_, i) => ({ frames: [0, 1].map((p) => ({ origin: { x: i + p, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } })), hooks: [] }));
  return { id, flags: 0, numParts: 2, numFrames: 4, posFrames: [], partFrames } as unknown as Animation;
}

/** A creature table: NonCombat, Ready and Dead cycles (no link into Dead), and a Walk cycle whose animation is not resident. */
function creatureTable(): MotionTable {
  const md = (animId: number, framerate: number): MotionData =>
    ({ numAnims: 1, bitfield: 0, flags: 0, anims: [{ animId, lowFrame: 0, highFrame: -1, framerate }] }) as unknown as MotionData;
  return {
    defaultStyle: NC,
    styleDefaults: new Map([[NC, READY]]),
    cycles: new Map([
      [MotionManager.compositeKey(NC, READY), md(READY_ANIM, 10)],
      [MotionManager.compositeKey(NC, DEAD), md(DEAD_ANIM, 0)],
      [MotionManager.compositeKey(NC, WALK), md(WALK_ANIM, 10)],
      ...POSTURES.map((c): [number, MotionData] => [MotionManager.compositeKey(NC, c), md(READY_ANIM, 10)]),
    ]),
    modifiers: new Map(),
    // a swing: the link Ready -> SlashHigh (an action; the substate stays Ready)
    links: new Map([[MotionManager.compositeKey(NC, READY), new Map([[SLASH, md(SLASH_ANIM, 30)]])]]),
  } as unknown as MotionTable;
}

/** A 0xF74C movement event for `guid`: NonCombat style, one forward command (the shape of the door tests' events). */
function moveEvent(guid: number, forward: number): { guid: number; movementData: Uint8Array } {
  const buf = new Uint8Array(6 + 4 + 4 + 4);
  const v = new DataView(buf.buffer);
  v.setUint8(6, 0);
  v.setUint16(8, NC & 0xffff, true);
  v.setUint32(10, 0x1 | 0x2, true);
  v.setUint16(14, NC & 0xffff, true);
  v.setUint16(16, forward & 0xffff, true);
  return { guid, movementData: buf };
}

/** An UpdatePosition for `guid` (same landblock as createAt's), positionSequence `seq`. */
function posUpdate(guid: number, x: number, seq: number, yaw = 0, teleport = 1) {
  return { guid, flags: 0x4 /* grounded: a position with no contact is ignored */, landblock: LB, x, y: 100, z: 10, rw: Math.cos(yaw / 2), rx: 0, ry: 0, rz: Math.sin(yaw / 2),
    instanceSequence: 1, positionSequence: seq, teleportSequence: teleport, forcePositionSequence: 1 };
}

/** The rig of the tests above with a real AnimatedEntity (and so a real MotionManager) in the fake's place. */
function realRig(opts: { walkResident?: boolean; gate?: boolean } = {}) {
  setAnimLodOverride(80);
  const som = newManager();
  createAt(som, GUID, 0x10);
  const group = new THREE.Group();
  for (let i = 0; i < 2; i++) { const p = new THREE.Object3D(); p.name = `part_${i}`; group.add(p); }
  const ent = new AnimatedEntity(group, { getFileData: () => null } as never);
  const mm = ent.motionManager;
  mm.setMotionTable(creatureTable());
  const cache = (mm as unknown as { animationCache: Map<number, Animation> }).animationCache;
  cache.set(READY_ANIM, poseAnim(READY_ANIM));
  cache.set(DEAD_ANIM, poseAnim(DEAD_ANIM));
  cache.set(SLASH_ANIM, poseAnim(SLASH_ANIM));
  if (opts.walkResident) cache.set(WALK_ANIM, poseAnim(WALK_ANIM));
  expect(mm.setDefaultStance()).toBe(true);
  som.registerAnimatedEntity(GUID, ent as never);
  const obj = som.getObject(GUID)!;
  const st = { d: 150 };
  som.localPlayerPosition = () => ({ x: obj.worldX + st.d, z: obj.worldZ, y: obj.worldY, radius: 0.45, height: 1.8 });
  som.activityGate = opts.gate === true;
  const update = vi.spyOn(ent, 'update');
  const run = (n: number) => { for (let i = 0; i < n; i++) som.updateAnimations(DT); };
  run(5); // far and standing: held
  expect(obj.animLod?.frozen).toBe(true);
  update.mockClear();
  return { som, obj, mm, ent, update, run, st };
}

describe('the distance freeze against a real MotionManager (review F1, F2)', () => {
  beforeEach(() => { setAnimLodOverride(null); });
  afterEach(() => { setAnimLodOverride(null); });

  it('F1: a death with no link into Dead sets neither motionsPending nor the hold, yet it thaws and plays', () => {
    const r = realRig();
    expect(r.mm.playDeath(DEAD & 0xffff)).toBe(true);
    // The gap this guards: the death fall's chain is empty, so none of the older signals sees it.
    expect(r.mm.isDead).toBe(true);
    expect(r.mm.motionsPending).toBe(false);
    expect(r.mm.isHoldingForAnimation).toBe(false);
    r.run(1);
    expect(r.obj.animLod?.frozen).toBe(false);
    expect(r.update).toHaveBeenCalledTimes(1);
    // the Dead cycle is what the player holds
    expect(r.mm.animationPlayer.currentAnimation?.id).toBe(DEAD_ANIM);
  });

  it('N3: once the death has played (the moment of dying plus its 3 s tail) a dead creature that lingers freezes again; reviving thaws the next death too', () => {
    const r = realRig();
    r.mm.playDeath(DEAD & 0xffff);
    r.run(ANIM_LOD_ENGAGED_HOLD_S * 60 - 20);
    expect(r.obj.animLod?.frozen).toBe(false); // the death is still playing out inside the tail
    r.run(60);
    expect(r.obj.animLod?.frozen).toBe(true);
    expect(r.mm.isDead).toBe(true);
    expect(r.mm.animationPlayer.currentAnimation?.id).toBe(DEAD_ANIM); // it holds the Dead pose
    r.update.mockClear();
    r.run(60);
    expect(r.update).not.toHaveBeenCalled();
    r.mm.revive();
    r.run(1);
    r.mm.playDeath(DEAD & 0xffff); // a second death: seen again
    r.run(1);
    expect(r.obj.animLod?.frozen).toBe(false);
  });

  it('F2: a streamed animation that missed (waiting for its retry) thaws the creature, so the retry shows', () => {
    const r = realRig();
    expect(r.mm.setForwardMotion(MotionManager.compositeKey(NC, WALK))).toBe(false); // the cycle's animation is not resident
    expect(r.mm.animationMissed).toBe(true);
    expect(r.mm.motionsPending).toBe(false);
    expect(r.mm.isHoldingForAnimation).toBe(false);
    r.run(1);
    expect(r.obj.animLod?.frozen).toBe(false);
    expect(r.update).toHaveBeenCalledTimes(1);
    // the file lands: the retry puts the Walk cycle on the player, which is stepped (a frozen one would never show it)
    (r.mm as unknown as { animationCache: Map<number, Animation> }).animationCache.set(WALK_ANIM, poseAnim(WALK_ANIM));
    expect(r.mm.retryMissedAnimation()).toBe(true);
    r.run(1);
    expect(r.update).toHaveBeenCalledTimes(2);
    expect(r.mm.animationPlayer.currentAnimation?.id).toBe(WALK_ANIM);
  });

  it('a standing creature with nothing pending still freezes (the control for both)', () => {
    const r = realRig();
    r.run(30);
    expect(r.update).not.toHaveBeenCalled();
    expect(r.mm.isDead).toBe(false);
    expect(r.mm.animationMissed).toBe(false);
  });
});

// ---- review F3: what hangs under the skeleton is not frozen -----------------------------------------------------------------------

describe('freezePoseNodes leaves wielded items and attached emitters on three\'s walk (review F3)', () => {
  function tree() {
    const root = new THREE.Group();
    const parts: THREE.Group[] = [];
    for (let i = 0; i < 3; i++) {
      const p = new THREE.Group(); p.name = `part_${i}`;
      p.add(new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial()));
      root.add(p); parts.push(p);
    }
    const item = new THREE.Group(); item.name = 'wielded_1'; item.userData.wieldedGuid = 0x77;
    const itemMesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial()); itemMesh.position.set(0, 0.5, 0);
    item.add(itemMesh);
    parts[1].add(item);
    const emitter = new THREE.Group(); emitter.name = 'particles_0000abcd';
    emitter.add(new THREE.Points());
    root.add(emitter);
    return { root, parts, item, itemMesh, emitter };
  }

  it('isAttachedNode: a wielded copy (by name or by guid), an emitter, a light, a sprite; not a part or its surface mesh', () => {
    const t = tree();
    expect(isAttachedNode(t.item)).toBe(true);
    const byGuid = new THREE.Group(); byGuid.userData.wieldedGuid = 5;
    expect(isAttachedNode(byGuid)).toBe(true);
    const byName = new THREE.Group(); byName.name = 'wielded_3';
    expect(isAttachedNode(byName)).toBe(true);
    expect(isAttachedNode(t.emitter)).toBe(true);
    expect(isAttachedNode(new THREE.PointLight())).toBe(true);
    expect(isAttachedNode(new THREE.Sprite())).toBe(true);
    expect(isAttachedNode(t.parts[0])).toBe(false);
    expect(isAttachedNode(t.parts[0].children[0])).toBe(false);
  });

  it('the skeleton is held, the attachments (and what hangs under them) are not', () => {
    const t = tree();
    const nodes = freezePoseNodes(t.root);
    expect(nodes.length).toBe(6); // 3 parts + 3 surface meshes
    for (const n of [t.item, t.itemMesh, t.emitter, t.emitter.children[0]]) {
      expect(n.matrixAutoUpdate).toBe(true);
      expect(nodes).not.toContain(n);
    }
  });

  it('a held creature\'s wielded item and emitter keep following their own writes, on the stock walk and on the creature walk', () => {
    for (const owned of [false, true]) {
      setCreatureWalkOverride(owned ? true : null);
      const t = tree();
      if (owned) ownObjectWalk(t.root);
      t.parts[1].position.set(0, 2, 0);
      t.root.updateMatrixWorld(true);
      freezePoseNodes(t.root);
      t.item.position.set(3, 0, 0);       // rescaleHeldCopiesForHolder writes the held copy's local transform
      t.emitter.position.set(0, 0, 8);    // an emitter that follows a part writes its own
      t.root.updateMatrixWorld();         // the root stands still: the held-root shortcut applies on the creature walk
      expect(t.item.matrixWorld.elements[12], `owned=${owned}`).toBe(3);
      expect(t.item.matrixWorld.elements[13], `owned=${owned}`).toBe(2); // on top of its (held) holder part
      expect(t.itemMesh.matrixWorld.elements[13], `owned=${owned}`).toBe(2.5);
      expect(t.emitter.matrixWorld.elements[14], `owned=${owned}`).toBe(8);
      setCreatureWalkOverride(null);
    }
  });

  it('a held static root keeps a wielded-style or emitter child live too (world held, child not)', () => {
    const t = tree();
    t.root.updateMatrixWorld(true);
    freezePoseNodes(t.root, { self: true, world: true });
    t.emitter.position.set(0, 0, 4);
    t.root.updateMatrixWorld(true);
    expect(t.emitter.matrixWorld.elements[14]).toBe(4);
  });
});

// ---- review: the main.ts wiring ----------------------------------------------------------------------------------------------------

describe('the selected / targeted exemption: what main.ts hands the object manager', () => {
  beforeEach(() => { setAnimLodOverride(null); });
  afterEach(() => { setAnimLodOverride(null); });

  it('makeAnimLodExempt reads both getters live and never exempts guid 0', () => {
    let sel = 0, tgt = 0;
    const ex = makeAnimLodExempt(() => sel, () => tgt);
    expect(ex(0)).toBe(false);
    expect(ex(GUID)).toBe(false);
    sel = GUID; expect(ex(GUID)).toBe(true); expect(ex(GUID + 1)).toBe(false);
    sel = 0; tgt = GUID + 1; expect(ex(GUID + 1)).toBe(true); expect(ex(GUID)).toBe(false);
    sel = 0; tgt = 0; expect(ex(0)).toBe(false);
  });

  it('through the object manager: a creature the player selects or targets keeps animating at 200 m; nothing selected freezes it', () => {
    const r = rig(); r.st.d = 200;
    let sel = 0, tgt = 0;
    r.som.animLodExempt = makeAnimLodExempt(() => sel, () => tgt);
    r.run(5);
    expect(r.calls.length).toBe(0);
    expect(r.obj.animLod?.frozen).toBe(true);
    tgt = GUID; // a target change between frames
    r.run(3);
    expect(r.calls.length).toBe(3);
    expect(r.obj.animLod?.frozen).toBe(false);
  });

  it('installAnimLodExempt (the call main.ts makes) wires the live selection and a nullable target onto the object manager', () => {
    const r = rig(); r.st.d = 200;
    let sel = 0; let tgt: number | null = null;
    installAnimLodExempt(r.som, () => sel, () => tgt);
    r.run(5);
    expect(r.calls.length).toBe(0);
    expect(r.obj.animLod?.frozen).toBe(true); // no selection, no target (null): held
    sel = GUID; // the selection changes between frames: read live
    r.run(3);
    expect(r.calls.length).toBe(3);
    expect(r.obj.animLod?.frozen).toBe(false);
    sel = 0; tgt = GUID; // a target instead
    r.run(ANIM_LOD_ENGAGED_HOLD_S * 60 + 30); // tail runs out only if still held by nothing: the target keeps it live
    expect(r.obj.animLod?.frozen).toBe(false);
    tgt = null;
    r.run(ANIM_LOD_ENGAGED_HOLD_S * 60 + 30);
    expect(r.obj.animLod?.frozen).toBe(true);
    expect(r.som.animLodExempt?.(GUID)).toBe(false);
  });
});

// ---- review F5: a held creature that leaves the main loop thaws -----------------------------------------------------------------

describe('a held creature that stops being driven by the main loop is thawed (review F5)', () => {
  beforeEach(() => { setAnimLodOverride(null); });
  afterEach(() => { setAnimLodOverride(null); });

  it('picked up (wielderId set) while held: thawed, its nodes composing again', () => {
    const r = rig(); r.st.d = 150; r.run(5);
    expect(r.obj.animLod?.frozen).toBe(true);
    const part = r.obj.mesh!.getObjectByName('part_0')!;
    expect(part.matrixAutoUpdate).toBe(false);
    (r.obj as { wielderId: number }).wielderId = 0x60000001;
    r.run(1);
    expect(r.obj.animLod?.frozen).toBe(false);
    expect(part.matrixAutoUpdate).toBe(true);
  });
});

// ---- owner ruling 2026-12-10: a held creature that begins acting thaws ------------------------------------------------------------

describe('a held creature thaws when it begins acting (owner ruling 2026-12-10), against a real MotionManager', () => {
  beforeEach(() => { setAnimLodOverride(null); });
  afterEach(() => { setAnimLodOverride(null); });
  /** Runs `n` frames; true when the creature was animating (not frozen) in any of them. */
  const sawThaw = (r: ReturnType<typeof realRig>, n: number): boolean => {
    let saw = false;
    for (let i = 0; i < n; i++) { r.run(1); if (r.obj.animLod?.frozen === false) saw = true; }
    return saw;
  };

  it('idle stays held: nothing pending, nothing missed, an idle motion state, a body that stands', () => {
    const r = realRig();
    expect(r.obj.motionState?.forward).toBe(MotionCommand.Ready);
    expect(sawThaw(r, 60)).toBe(false);
    expect(r.update).not.toHaveBeenCalled();
  });

  it('N1: a held posture (Sitting, Sleeping, Crouch) is standing: a far creature holding one freezes and stays frozen', () => {
    for (const posture of POSTURES) {
      const r = realRig();
      r.som.handleMovementEvent(moveEvent(GUID, posture) as never);
      expect(r.obj.motionState?.forward, String(posture)).toBe(posture);
      expect(r.mm.motionsPending).toBe(false);
      expect(r.mm.isHoldingForAnimation).toBe(false);
      expect(r.mm.animationMissed).toBe(false);
      r.run(ANIM_LOD_ENGAGED_HOLD_S * 60 + 30); // the tail of whatever the change itself engaged runs out
      expect(r.obj.animLod?.frozen, String(posture)).toBe(true);
      r.update.mockClear();
      r.run(60);
      expect(r.update, String(posture)).not.toHaveBeenCalled();
    }
  });

  it('N2: beyond the 96 m activity gate a walk motion and a position update do not thaw it; crossing back in, it thaws only for a real move and refreezes after it', () => {
    const r = realRig({ walkResident: true, gate: true });
    r.st.d = 150;
    r.som.handleMovementEvent(moveEvent(GUID, WALK) as never);
    r.som.updatePosition({ ...posUpdate(GUID, 103, 2), flags: 0x4 } as never);
    expect(sawThaw(r, 60)).toBe(false);
    expect(r.update).not.toHaveBeenCalled();
    // it crosses back inside the gate (90 m: still past the 80 m lever) still walking: it thaws
    r.st.d = 90;
    r.run(2);
    expect(r.obj.animLod?.frozen).toBe(false);
    // it stops: the tail runs out and it refreezes
    r.som.handleMovementEvent(moveEvent(GUID, READY) as never);
    r.run(ANIM_LOD_ENGAGED_HOLD_S * 60 + 30);
    expect(r.obj.animLod?.frozen).toBe(true);
  });

  it('N2: a creature moved beyond the gate and then standing when it crosses back in has no stale displacement to report', () => {
    const r = realRig({ gate: true });
    r.st.d = 150;
    r.som.updatePosition({ ...posUpdate(GUID, 103, 2), flags: 0x4 } as never);
    r.run(30);
    expect(r.obj.animLod?.frozen).toBe(true);
    r.st.d = 90;
    expect(sawThaw(r, 60)).toBe(false);
  });

  it('a walk motion thaws it on the very next frame, with nothing else pending (only the motion state says it moves)', () => {
    const r = realRig({ walkResident: true });
    r.som.handleMovementEvent(moveEvent(GUID, WALK) as never);
    expect(r.obj.motionState?.forward).toBe(WALK);
    expect(r.mm.motionsPending).toBe(false);
    expect(r.mm.isHoldingForAnimation).toBe(false);
    expect(r.mm.animationMissed).toBe(false);
    expect(r.mm.isDead).toBe(false);
    r.run(1);
    expect(r.obj.animLod?.frozen).toBe(false);
    expect(r.update).toHaveBeenCalledTimes(1);
    expect(r.mm.animationPlayer.currentAnimation?.id).toBe(WALK_ANIM);
  });

  it('it stays thawed while it walks and for the 3 s tail after it stops, then freezes again', () => {
    const r = realRig({ walkResident: true });
    r.som.handleMovementEvent(moveEvent(GUID, WALK) as never);
    r.run(60);
    expect(r.obj.animLod?.frozen).toBe(false);
    r.som.handleMovementEvent(moveEvent(GUID, READY) as never);
    expect(r.obj.motionState?.forward).toBe(MotionCommand.Ready);
    r.run(ANIM_LOD_ENGAGED_HOLD_S * 60 - 30);
    expect(r.obj.animLod?.frozen).toBe(false);
    r.run(90);
    expect(r.obj.animLod?.frozen).toBe(true);
  });

  it('a sidestep or a turn alone (the forward motion still Ready) thaws it on the next frame', () => {
    for (const k of ['sidestep', 'turn'] as const) {
      const r = realRig();
      const st = r.obj.motionState!;
      if (k === 'sidestep') { st.sidestep = MotionCommand.SideStepRight; st.sidestepSpeed = 1; } else { st.turn = MotionCommand.TurnRight; st.turnSpeed = 1; }
      expect(st.forward, k).toBe(MotionCommand.Ready);
      expect(r.mm.motionsPending, k).toBe(false);
      r.run(1);
      expect(r.obj.animLod?.frozen, k).toBe(false);
    }
  });

  it('a server position update alone (the motion state still idle) thaws it: no frozen legs sliding', () => {
    const r = realRig();
    r.som.updatePosition(posUpdate(GUID, 103, 2) as never);
    expect(r.obj.motionState?.forward).toBe(MotionCommand.Ready);
    expect(r.mm.motionsPending).toBe(false);
    expect(sawThaw(r, 30)).toBe(true);
    expect(r.update).toHaveBeenCalled();
  });

  it('a server position update that only turns it (same spot, 40 degrees) thaws it too', () => {
    const r = realRig();
    r.som.updatePosition(posUpdate(GUID, 100, 2, 0.7) as never);
    expect(r.obj.motionState?.forward).toBe(MotionCommand.Ready);
    expect(sawThaw(r, 30)).toBe(true);
  });

  // A flier, a creature mid-jump, one on a slope the client marks ungrounded: no ground contact, no Gravity. The thaw never reads the
  // grounded flag: it reads the motion state and where the body is.
  const ungrounded = (r: ReturnType<typeof realRig>) => {
    const b = r.obj.physics!;
    b.contact = false; b.onWalkable = false; b.state &= ~PhysicsState.Gravity;
    expect(b.contact).toBe(false);
  };

  it('an ungrounded creature (a flier) whose body is moved by the server (a teleport-class position) thaws, the motion state still idle', () => {
    const r = realRig();
    ungrounded(r);
    r.som.updatePosition({ ...posUpdate(GUID, 103, 2, 0, 2), flags: 0 } as never); // a newer teleport stamp, no ground contact: taken (a teleport) and leaves it ungrounded
    expect(r.obj.motionState?.forward).toBe(MotionCommand.Ready);
    expect(r.obj.physics!.contact).toBe(false); // ungrounded when the update arrived, the first frame still sees it so
    r.run(1); // the teleport placed the body at once: the very first frame sees the move (a later frame would not do: the stock physics regrounds a sphereless body)
    expect(r.obj.animLod?.frozen).toBe(false);
  });

  it('an ungrounded creature with a moving motion state (a flier on the wing) thaws on the next frame', () => {
    const r = realRig({ walkResident: true });
    ungrounded(r);
    r.som.handleMovementEvent(moveEvent(GUID, WALK) as never);
    expect(r.obj.physics!.contact).toBe(false);
    r.run(1);
    expect(r.obj.animLod?.frozen).toBe(false);
  });

  it('an ungrounded position that retail physics ignores (MoveOrTeleport: no contact, no teleport) moves nothing, and so thaws nothing', () => {
    const r = realRig();
    ungrounded(r);
    const x0 = r.obj.physics!.pos.x;
    r.som.updatePosition({ ...posUpdate(GUID, 103, 2), flags: 0 } as never);
    expect(sawThaw(r, 30)).toBe(false);
    expect(r.obj.physics!.pos.x).toBe(x0); // the body did not move: there is nothing to animate
  });

  it('a position nudge below the standing noise (1 cm) stays held', () => {
    const r = realRig();
    r.som.updatePosition(posUpdate(GUID, 100.01, 2) as never);
    expect(sawThaw(r, 60)).toBe(false);
  });

  it('an attack arriving on the wire (a 0xF74C movement event with an action-class command), whoever the target, thaws it', () => {
    const r = realRig();
    r.som.handleMovementEvent(moveEvent(GUID, SLASH) as never);
    expect(r.mm.motionsPending).toBe(true);
    r.run(1);
    expect(r.obj.animLod?.frozen).toBe(false);
    expect(r.update).toHaveBeenCalledTimes(1);
  });

  it('an attack (an action motion queued: a swing, a cast), whoever the target, thaws it: the creature\'s own motion is the signal', () => {
    const r = realRig();
    // nothing here involves the local player: no selection, no target, the player guid is not the victim
    expect(r.mm.setForwardMotion(SLASH)).toBe(true);
    expect(r.mm.motionsPending).toBe(true);
    expect(r.obj.motionState?.forward).toBe(MotionCommand.Ready); // the swing is an action: the motion state stays idle
    r.run(1);
    expect(r.obj.animLod?.frozen).toBe(false);
    expect(r.update).toHaveBeenCalledTimes(1);
  });
});

// ---- C1b-3d-2: a held copy's emitters follow a pose composed from records, through the real manager, wield step and script player ------

describe('held copy emitters (C1b-3d-2): the record pose, against the old copy tree\'s matrixWorld', () => {
  beforeEach(() => { setAnimLodOverride(null); });
  afterEach(() => { setAnimLodOverride(null); });

  const ITEM = 0x02000777;
  const q = (x: number, y: number, z: number, angle: number) => { const n = Math.hypot(x, y, z), s = Math.sin(angle / 2) / n; return { x: x * s, y: y * s, z: z * s, w: Math.cos(angle / 2) }; };
  const frameOf = (ox: number, oy: number, oz: number, o = { x: 0, y: 0, z: 0, w: 1 }) => ({ origin: { x: ox, y: oy, z: oz }, orientation: o });
  const HOLD = frameOf(0.07, -0.02, 0.11, q(1, 0, 0, Math.PI / 2));
  const FRAME_A = [frameOf(0, 0, 0), frameOf(0.1, 0.05, 0.9, q(0, 0, 1, 0.4))];
  const FRAME_B = [frameOf(0, 0, 0), frameOf(0.5, -0.2, 0.6, q(1, 0, 0, -0.9))];
  const ITEM_FRAMES = [frameOf(0, 0, 0), frameOf(0.02, 0.4, -0.1, q(0, 1, 0, 0.8))];
  const setupOf = (frames: ReturnType<typeof frameOf>[], scale: Array<{ x: number; y: number; z: number } | undefined>, holds: Array<[number, number, ReturnType<typeof frameOf>]>) => ({
    radius: 0.5, height: 1.8, cylSpheres: [], spheres: [], parts: frames.map((_, i) => 0x01000000 + i), defaultScale: scale, parentIndex: [],
    holdingLocations: new Map(holds.map(([loc, partId, frame]) => [loc, { partId, frame }])), connectionPoints: new Map(),
    placementFrames: new Map([[0, { frames }]]),
  });
  const SETUPS = new Map<number, unknown>([
    [0x02000001, setupOf(FRAME_A, [undefined, { x: 1.5, y: 1.5, z: 1.5 }], [[1, 1, HOLD]])],
    [ITEM, setupOf(ITEM_FRAMES, [undefined, { x: 1, y: 2, z: 0.5 }], [])],
  ]);

  /** A part node posed the way applyPartTransforms poses it (AC frame, Y-up axes) with the Setup scale. */
  function pose(node: THREE.Object3D, f: ReturnType<typeof frameOf>, scale?: { x: number; y: number; z: number }): void {
    node.position.set(f.origin.x, f.origin.z, f.origin.y);
    node.quaternion.set(-f.orientation.x, -f.orientation.z, -f.orientation.y, f.orientation.w);
    if (scale) node.scale.set(scale.x, scale.z, scale.y);
  }

  const SWIRL = {
    id: 0x320002cd, emitterType: 1, particleType: 9, gfxObjId: 0, hwGfxObjId: 0x010016c8, birthrate: 1 / 6, maxParticles: 12, initialParticles: 0, totalParticles: 0, totalSeconds: 0,
    lifespan: 2, lifespanRand: 0, offsetDir: { x: 0, y: -1, z: 0 }, minOffset: 0.1, maxOffset: 0.1, a: { x: 0, y: 0.2, z: 0 }, minA: 1, maxA: 1, b: { x: 0, y: 0, z: 0 }, minB: 1, maxB: 1,
    c: { x: 0, y: -0.5, z: 0 }, minC: 1, maxC: 1, startScale: 5, finalScale: 0.1, scaleRand: 0, startTrans: 1, finalTrans: 0.4, transRand: 0, isParentLocal: 0,
  } as unknown as ParticleEmitterInfo;
  const script = (partIndex: number) => ({ id: 0x33000001, steps: [{ startTime: 0, hook: { hookType: AnimationHookType.CreateParticle, direction: 0, emitterInfoId: 0x320002cd, partIndex, offset: { origin: { x: 0, y: 0, z: 0 } }, emitterId: 0 } }] });

  function world() {
    const r = rig({ loadSetupModel: (id) => SETUPS.get(id) });
    const sources: ParticleFrameSource[] = [];
    const player = new PhysicsScriptPlayer({
      spellEffects: {
        spawnParticleEffect: (info: ParticleEmitterInfo, _p: unknown, _c: unknown, _s: unknown, _l: unknown, opts: { frameSource?: ParticleFrameSource }) => {
          sources.push(opts.frameSource!);
          return new ParticleSystem(info, 0xffffff, undefined, opts.frameSource);
        },
        removeParticleSystem: (s: ParticleSystem) => s.dispose(),
      },
      soundPlayer: { playPositionalSound: () => Promise.resolve() },
      loadEmitterInfo: () => SWIRL,
      getListenerPos: () => ({ x: 0, y: 0, z: 0 }),
    } as never);
    const holderParts = [0, 1].map((i) => r.obj.mesh!.getObjectByName(`part_${i}`)!);
    let frames = FRAME_A;
    const draw = (f: typeof FRAME_A): void => { frames = f; f.forEach((fr, i) => pose(holderParts[i], fr, i === 1 ? { x: 1.5, y: 1.5, z: 1.5 } : undefined)); };
    draw(FRAME_A);
    (r.ent as unknown as { posedFrames: () => unknown }).posedFrames = () => frames;
    // The wield step, as main.ts does it: the item's mesh at its own scale, hung on the holder's holding part at the holding frame.
    const item = new THREE.Group();
    ITEM_FRAMES.forEach((fr, i) => { const g = new THREE.Group(); g.name = `part_${i}`; pose(g, fr, i === 1 ? { x: 1, y: 2, z: 0.5 } : undefined); item.add(g); });
    item.scale.setScalar(1.3);
    item.userData[WIELDED_PLACEMENT_KEY] = 0; item.userData[WIELDED_SETUP_KEY] = ITEM; item.userData[WIELDED_SCALE_KEY] = 1.3;
    pose(item, HOLD);
    attachHeldChild(r.obj.mesh!, holderParts[1], item, 1, 0x80000099);
    const copyRec = r.obj.record!.held[0];
    return { ...r, player, sources, item, copyRec, holderParts, draw, step: (n = 1) => { r.run(n); } };
  }

  /** What the old tree's node says: matrixWorld decomposed, as makeEmitterFrameSource.getFrame did. */
  function oracle(node: THREE.Object3D): { p: THREE.Vector3; q: THREE.Quaternion } {
    node.updateWorldMatrix(true, false);
    const p = new THREE.Vector3(), qq = new THREE.Quaternion();
    node.matrixWorld.decompose(p, qq, new THREE.Vector3());
    return { p, q: qq };
  }
  function expectSource(src: ParticleFrameSource, want: { p: THREE.Vector3; q: THREE.Quaternion }, what: string): void {
    const p = new THREE.Vector3(), qq = new THREE.Quaternion();
    expect(src.getFrame(p, qq), `${what}: has a frame`).toBe(true);
    expect(p.distanceTo(want.p), `${what}: position`).toBeLessThan(1e-6);
    expect(Math.abs(Math.abs(qq.dot(want.q)) - 1), `${what}: rotation`).toBeLessThan(1e-9);
  }

  it('root and part emitters on a copy start where the old tree puts them, at the frame the holder was drawn with', () => {
    const w = world();
    w.step(2);
    w.player.play(script(0xffffffff) as never, scriptAnchor(w.item));
    w.player.play(script(1) as never, scriptAnchor(w.item));
    expect(w.sources.length).toBe(2);
    expect((w.sources[0] as { kind?: string }).kind).toBe('record');
    expect((w.sources[1] as { kind?: string }).kind).toBe('record');
    expect(w.copyRec.wantPartFrames).toBe(2);
    expectSource(w.sources[0], oracle(w.item), 'root emitter');
    expectSource(w.sources[1], oracle(w.item.getObjectByName('part_1')!), 'part emitter');
  });

  it('follows the frame drawn: through a distance freeze (no pose step) the holder\'s root moves it, and a thaw onto a new frame moves it again', () => {
    const w = world();
    w.step(2);
    w.player.play(script(0xffffffff) as never, scriptAnchor(w.item));
    w.player.play(script(1) as never, scriptAnchor(w.item));
    w.calls.length = 0;
    // frozen: far away, not engaged: the entity is not stepped, its drawn frame is the last one
    w.st.d = 120;
    w.step(3);
    expect(w.obj.animLod?.frozen).toBe(true);
    expect(w.calls.length).toBe(0);
    expectSource(w.sources[0], oracle(w.item), 'frozen, root emitter');
    expectSource(w.sources[1], oracle(w.item.getObjectByName('part_1')!), 'frozen, part emitter');
    // the holder's root moves while frozen (a server position): the copy goes with it, in the same step
    const before = new THREE.Vector3(); w.sources[0].getFrame(before, new THREE.Quaternion());
    w.obj.physics!.pos.x += 3;
    w.step(1);
    const after = new THREE.Vector3(); w.sources[0].getFrame(after, new THREE.Quaternion());
    expect(after.distanceTo(before)).toBeGreaterThan(1);
    expectSource(w.sources[0], oracle(w.item), 'frozen then moved, root emitter');
    // thawed onto another pose: the drawn frame changes, the emitter follows it
    w.st.d = 5;
    w.draw(FRAME_B);
    w.step(2);
    expect(w.obj.animLod?.frozen).toBe(false);
    expectSource(w.sources[0], oracle(w.item), 'thawed, root emitter');
    expectSource(w.sources[1], oracle(w.item.getObjectByName('part_1')!), 'thawed, part emitter');
    expect(w.sources[0].getFrame(new THREE.Vector3(), new THREE.Quaternion())).toBe(true);
  });

  it('reads nothing from the copy tree: a copy node moved by hand moves no emitter', () => {
    const w = world();
    w.step(2);
    w.player.play(script(0xffffffff) as never, scriptAnchor(w.item));
    const want = oracle(w.item);
    w.item.position.x += 40; // the old read would follow this
    w.item.updateWorldMatrix(true, false);
    w.step(2);
    expectSource(w.sources[0], want, 'node moved, emitter did not');
    expect(oracle(w.item).p.distanceTo(want.p)).toBeGreaterThan(10);
  });
});
