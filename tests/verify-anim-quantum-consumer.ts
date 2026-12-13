/**
 * H8 `?animquantum`: the consumers of the knob. AnimatedEntity's own behaviour is pinned in verify-anim-quantum.ts; this pins what
 * ServerObjectManager does with it: a remote object's step goes through `updateQuantised` when the knob is on (and `update` when off), and the
 * part frames handed to the acgl2 feed (`partFramesOf`) are the entity's `posedFrames()`, never the player's live `getPartTransforms()`.
 * The entity is a stub that records which step it was given, so nothing here reads a dat.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { ObjectDescriptionFlag, PhysicsState } from '@ac/shared';
import type { CreateObjectData } from '@ac/network';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { TerrainCollision } from '../packages/shared/src/physics/TerrainCollision.js';
import { WaterMap } from '../packages/shared/src/physics/WaterMap.js';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import { setAnimQuantum } from '../packages/renderer/src/animation/AnimatedEntity.js';

const GROUND = 10;
const LB = 0xa9b40017;
const OX = 0xa9 * 192, OY = 0xb4 * 192;
const ME = 0x50000001;
const ME_R = 0.48;
const SETUP = {
  radius: 0.6165971159934998, height: 1.5295000076293945, stepUpHeight: 0.6218000054359436, stepDownHeight: 1.399999976158142,
  spheres: [{ origin: { x: 0, y: 0, z: 0.4325 }, radius: 0.436 }, { origin: { x: 0, y: 0, z: 1.09 }, radius: 0.436 }],
};

afterEach(() => { setAnimQuantum(false); });

function rig(): ServerObjectManager {
  const t = new TerrainCollision();
  t.setLandblock(0xa9, 0xb4, { heights: new Array(81).fill(GROUND), blockX: 0xa9, blockY: 0xb4 });
  const w = new WaterMap();
  w.setLandblock(0xa9, 0xb4, new Array(256).fill(1));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const som = new ServerObjectManager({ loadSetupModel: () => ({ ...SETUP, cylSpheres: [] }) } as any, {} as any, { add: () => {}, remove: () => {} } as any);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (som as any).buildMesh = () => new THREE.Group();
  som.setPlayerGuid(ME);
  som.setTerrainCollision(t as never);
  som.localPlayerPosition = () => ({ x: 50, z: 50, y: GROUND, radius: ME_R, height: 1.8, bodySpheres: { radius: ME_R, heights: [0.475, 1.35] } });
  som.objectPhysics = () => ({
    parts: [], hasPhysicsBSP: false, cylSpheres: [], spheres: SETUP.spheres, sortingSphere: { origin: { x: 0, y: 0, z: 0 }, radius: 1 },
  });
  som.remoteTransitionWorld = { outdoor: new DungeonCollision(), dungeon: null, terrain: t, water: w, waterDepthAt: () => 0 };
  return som;
}

const LIVE = [{ origin: { x: 1, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }];
const HELD = [{ origin: { x: 2, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }];

/** A remote creature at (50, 45) whose entity records which step it was given. */
function spawn(som: ServerObjectManager, guid: number) {
  som.createObject({
    guid, name: 'Drudge Slinker', weenieClassId: 193, itemType: 0x10, setupId: 0x020007dd, motionTableId: 0, objectDescriptionFlags: 0 as ObjectDescriptionFlag,
    position: { landblock: LB, x: 50, y: 45, z: GROUND, rw: 1, rx: 0, ry: 0, rz: 0 },
    physicsState: PhysicsState.Gravity, timestamps: [1, 1, 1, 1, 1, 1, 1, 1, 1],
    subPalettes: [], textureChanges: [], animPartChanges: [], objScale: 1, useRadius: 0.6,
  } as unknown as CreateObjectData);
  const calls = { update: 0, quantised: 0 };
  const mm = {
    activeMotionTable: null, currentStyleId: 0x8000003c, isPlayingAction: false, isChangingStyle: false, isDead: false,
    setForwardMotion: () => {}, removeLinkAnimations: () => {}, getPartTransforms: () => LIVE,
  };
  som.registerAnimatedEntity(guid, {
    motionManager: mm,
    update: () => { calls.update++; },
    updateQuantised: () => { calls.quantised++; },
    posedFrames: () => HELD,
  } as never);
  return calls;
}

describe('animquantum consumers (ServerObjectManager)', () => {
  it('knob off: a remote object steps through update, never updateQuantised', () => {
    const som = rig();
    const calls = spawn(som, 0x80000a01);
    som.updateAnimations(1 / 60);
    expect(calls).toEqual({ update: 1, quantised: 0 });
  });

  it('knob on: a remote object steps through updateQuantised, never update', () => {
    const som = rig();
    const calls = spawn(som, 0x80000a02);
    setAnimQuantum(true);
    som.updateAnimations(1 / 60);
    som.updateAnimations(1 / 60);
    expect(calls).toEqual({ update: 0, quantised: 2 });
  });

  it('the part frames the acgl2 feed reads are the entity posedFrames, not the player live frames', () => {
    const som = rig();
    spawn(som, 0x80000a03);
    expect(som.partFramesOf(0x80000a03)).toBe(HELD);
    expect(som.partFramesOf(0x80000a03)).not.toBe(LIVE);
  });
});
