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
  animLodStats, animLodThawDistance, freezePoseNodes, parseAnimLodParam, readAnimLodStats, setAnimLodOverride, thawPoseNodes,
} from '../packages/renderer/src/dreamweave/perf/animLod.js';
import { ownObjectWalk, setCreatureWalkOverride, walkOwned } from '../packages/renderer/src/dreamweave/perf/creatureWalk.js';
import { setPoseBlend } from '../packages/renderer/src/animation/AnimationPlayer.js';
import { PhysicsState, ObjectDescriptionFlag } from '@ac/shared';
import { MotionCommand } from '../packages/renderer/src/animation/MotionCommands.js';
import type { CreateObjectData } from '@ac/network';
import type { Animation } from '@ac/dat-parser/file-types/Animation.js';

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
    const none = { isPlayer: false, selected: false, motionsPending: false, combatStance: false };
    expect(animLodEngaged(none)).toBe(false);
    for (const k of Object.keys(none) as (keyof typeof none)[]) expect(animLodEngaged({ ...none, [k]: true }), k).toBe(true);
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

function newManager(): ServerObjectManager {
  const som = new ServerObjectManager({ loadSetupModel: () => ({ radius: 0.5, height: 1.8, cylSpheres: [], spheres: [] }) } as never, {} as never, { add: () => {}, remove: () => {} } as never);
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

function rig(opts: { lever?: number; itemType?: number; gate?: boolean } = {}) {
  setAnimLodOverride(opts.lever ?? 80);
  const som = newManager();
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

  it('frozen and moving: the motion state\'s sequence velocity and omega are its root motion (a standing one gets none), so it covers the ground an animated one does', () => {
    const r = rig(); r.st.d = 150; r.run(2);
    const table = { defaultStyle: STYLE };
    r.mm.activeMotionTable = table as never;
    const seq = { table, style: STYLE, allowsMove: true, applyState: () => {}, physics: () => ({ velocity: { x: 0, y: 4, z: 0 }, omega: { x: 0, y: 0, z: 1.5 } }) };
    (r.obj as unknown as { seqTable: unknown }).seqTable = seq;
    const seen: Array<{ origin: { x: number; y: number; z: number }; orientation: { w: number; x: number; y: number; z: number } } | null> = [];
    r.bodyUpdate.mockImplementation(((_dt: number, off: unknown) => { seen.push(off === null ? null : JSON.parse(JSON.stringify(off))); }) as never);
    // standing (Ready): no offset at all
    r.run(1);
    expect(seen[0]).toBeNull();
    // running forward: velocity * dt along the local forward axis, and the omega turns it
    r.obj.motionState = { forward: MotionCommand.RunForward, forwardSpeed: 1, sidestep: 0, sidestepSpeed: 1, turn: 0, turnSpeed: 1 };
    (seq as { allowsMove: boolean }).allowsMove = (r.som as unknown as { contactAllows(o: unknown, f: number): boolean }).contactAllows(r.obj, MotionCommand.RunForward);
    r.run(1);
    expect(seen[1]!.origin.y).toBeCloseTo(4 * DT, 9);
    expect(seen[1]!.origin.x).toBe(0);
    expect(Math.abs(seen[1]!.orientation.z)).toBeGreaterThan(0); // 1.5 rad/s turns the frame
    expect(r.calls.length).toBe(0); // and still no sequence step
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
