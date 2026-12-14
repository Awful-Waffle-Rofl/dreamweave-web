/**
 * 30 Hz limb posing (H8, default on): the consumers of the knob. AnimatedEntity's own behaviour is pinned in verify-anim-quantum.ts; this pins what
 * ServerObjectManager does with it: every object but the local player's own character (and what that character wields) is handed to the 30 Hz
 * path, the own character keeps posing every frame (default, `=0`, and the `all` test knob), and the part frames handed to the acgl2 feed
 * (`partFramesOf`) are the entity's `posedFrames()`, never the player's live `getPartTransforms()`.
 * The entities are real AnimatedEntity objects over a stubbed MotionManager, so nothing here reads a dat.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { ObjectDescriptionFlag, PhysicsState } from '@ac/shared';
import type { CreateObjectData } from '@ac/network';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { TerrainCollision } from '../packages/shared/src/physics/TerrainCollision.js';
import { WaterMap } from '../packages/shared/src/physics/WaterMap.js';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import { AnimatedEntity, setAnimQuantum, setAnimQuantumAll, setAnimQuantumBlend } from '../packages/renderer/src/animation/AnimatedEntity.js';

const GROUND = 10;
const LB = 0xa9b40017;
const OX = 0xa9 * 192, OY = 0xb4 * 192;
const ME = 0x50000001;
const ME_R = 0.48;
const SETUP = {
  radius: 0.6165971159934998, height: 1.5295000076293945, stepUpHeight: 0.6218000054359436, stepDownHeight: 1.399999976158142,
  spheres: [{ origin: { x: 0, y: 0, z: 0.4325 }, radius: 0.436 }, { origin: { x: 0, y: 0, z: 1.09 }, radius: 0.436 }],
};

afterEach(() => { setAnimQuantum(true); setAnimQuantumAll(false); setAnimQuantumBlend(false); });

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


type Ent = { e: AnimatedEntity; part: { readonly position: { x: number } }; pose: { x: number; steps: number } };

function frame(x: number) { return { origin: { x, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }; }

/** A real entity over one part. The stubbed player reports the whole keyframe `x` and the blended pose `x + 100`. */
function entity(): Ent {
  const e = new AnimatedEntity({} as DatDatabase);
  // What the pose shows for part 0: the frames the object's record is written from (AnimatedEntity owns no node).
  const part = { get position() { return { x: e.posedFrames()[0].origin.x }; } };
  const pose = { x: 0, steps: 0 };
  // The host reads a few members the real MotionManager exposes as getters, so the whole manager is replaced (a field assignment, not Object.assign).
  Object.defineProperty(e, 'motionManager', { value: {
    activeMotionTable: null, currentStyleId: 0x8000003c, isPlayingAction: false, isChangingStyle: false, isDead: false,
    setForwardMotion: () => {}, removeLinkAnimations: () => {},
    update: () => { pose.steps++; },
    getPartTransforms: () => [frame(pose.x + 100)],
    getKeyframePose: () => [frame(pose.x)],
  } });
  return { e, part, pose };
}

/** Another creature at (50, 45) (or an item `wielderId` holds), its entity registered. */
function spawn(som: ServerObjectManager, guid: number, wielderId = 0): Ent {
  som.createObject({
    guid, name: 'Drudge Slinker', weenieClassId: 193, itemType: 0x10, setupId: 0x020007dd, motionTableId: 0, objectDescriptionFlags: 0 as ObjectDescriptionFlag,
    position: { landblock: LB, x: 50, y: 45, z: GROUND, rw: 1, rx: 0, ry: 0, rz: 0 },
    physicsState: PhysicsState.Gravity, timestamps: [1, 1, 1, 1, 1, 1, 1, 1, 1],
    subPalettes: [], textureChanges: [], animPartChanges: [], objScale: 1, useRadius: 0.6, wielderId,
  } as unknown as CreateObjectData);
  const ent = entity();
  som.registerAnimatedEntity(guid, ent.e);
  return ent;
}

/** The own character: registered as the local player, stepped by main.ts (LocalSequenceStep calls `update`), not by updateAnimations. */
function own(som: ServerObjectManager): Ent {
  const ent = entity();
  ent.e.everyFrame = false; // an entity that was not told it is ours: registering it as the local player must put it on the every-frame pose
  som.registerAnimatedEntity(ME, ent.e, true);
  som.localPlayerSequenceStepped = true;
  return ent;
}

/** `frames` frames of `dt`; the pose x is the frame number. Returns the x each part showed after each frame: the others in order, then the own character's. */
function run(som: ServerObjectManager, others: Ent[], mine: Ent | null, frames: number, dt: number): number[][] {
  const shown: number[][] = others.map(() => []);
  const ownShown: number[] = [];
  for (let i = 1; i <= frames; i++) {
    for (const t of others) t.pose.x = i;
    if (mine) { mine.pose.x = i; mine.e.update(dt); ownShown.push(mine.part.position.x); }
    som.updateAnimations(dt);
    others.forEach((t, k) => shown[k].push(t.part.position.x));
  }
  if (mine) shown.push(ownShown);
  return shown;
}

describe('30 Hz limb posing consumers (ServerObjectManager)', () => {
  const DT = 0.01; // a 100 fps frame: the 4th frame since a pose reaches 1/30 s
  const HZ30 = [1, 1, 1, 1, 5, 5, 5, 5];
  // The every-frame path shows the live (blended) pose, the stub's x + 100; the 30 Hz path shows the whole keyframe, x.
  const EVERY = [101, 102, 103, 104, 105, 106, 107, 108];

  it('default: another creature poses on the 30 Hz ticks only, the own character on every frame', () => {
    const som = rig();
    const other = spawn(som, 0x80000a01);
    const mine = own(som);
    const [shownOther, shownOwn] = run(som, [other], mine, 8, DT);
    expect(shownOther).toEqual(HZ30);
    expect(shownOwn).toEqual(EVERY);
    expect(other.pose.steps).toBe(8); // the sequence itself still steps every frame
  });

  it('?animquantum=0: both pose every frame', () => {
    const som = rig();
    setAnimQuantum(false);
    const other = spawn(som, 0x80000a02);
    const mine = own(som);
    const [shownOther, shownOwn] = run(som, [other], mine, 8, DT);
    expect(shownOther).toEqual(EVERY);
    expect(shownOwn).toEqual(EVERY);
  });

  it('?animquantum=all (the test knob): the own character poses on the 30 Hz ticks too', () => {
    const som = rig();
    setAnimQuantumAll(true);
    const other = spawn(som, 0x80000a03);
    const mine = own(som);
    const [shownOther, shownOwn] = run(som, [other], mine, 8, DT);
    expect(shownOther).toEqual(HZ30);
    expect(shownOwn).toEqual(HZ30);
  });

  it('what the own character wields poses every frame; what another creature wields poses at 30 Hz', () => {
    const som = rig();
    const mine = own(som);
    const mineItem = spawn(som, 0x80000b01, ME);
    const theirs = spawn(som, 0x80000b02, 0x80000a09);
    const [shownMine, shownTheirs] = run(som, [mineItem, theirs], mine, 8, DT);
    expect(shownMine).toEqual(EVERY);
    expect(shownTheirs).toEqual(HZ30);
  });

  it('an item picked up by the own character mid-run switches to every-frame posing, and back to 30 Hz when it is let go', () => {
    const som = rig();
    const item = spawn(som, 0x80000b03);
    const obj = som.getObject(0x80000b03)!;
    const shown: number[] = [];
    for (let i = 1; i <= 24; i++) {
      if (i === 9) obj.wielderId = ME; // wielded by us from frame 9 (a ParentEvent)
      if (i === 17) obj.wielderId = 0; // let go from frame 17
      item.pose.x = i;
      som.updateAnimations(DT);
      shown.push(item.part.position.x);
    }
    // frames 1-8: 30 Hz ticks (keyframe x); 9-16: every frame (blended x + 100); 17-24: 30 Hz again (held pose is from a different path: rewritten at once)
    expect(shown.slice(0, 8)).toEqual(HZ30);
    expect(shown.slice(8, 16)).toEqual([109, 110, 111, 112, 113, 114, 115, 116]);
    expect(shown[16]).toBe(17); // posed at once on the way back, then held
    expect(shown.slice(16, 20)).toEqual([17, 17, 17, 17]);
    expect(shown[20]).toBe(21);
  });

  it('the part frames the acgl2 feed reads are the entity posedFrames (the held keyframe), not the live blended frames', () => {
    const som = rig();
    const other = spawn(som, 0x80000a05);
    other.pose.x = 3;
    som.updateAnimations(DT);
    expect(som.partFramesOf(0x80000a05)![0].origin.x).toBe(3); // the keyframe (x), not the blended 103
    expect(som.partFramesOf(0x80000a05)).toBe(other.e.posedFrames());
  });
  // C5b: the animation step writes the part frames of an object that has a part emitter (`wantPartFrames`), from the same posed frames the acgl2 feed draws.
  it('part frames: written at the end of the animation step for an object with a part emitter, the posedFrames the feed reads; untouched without one', () => {
    const som = rig();
    const claimed = spawn(som, 0x80000c01);
    const idle = spawn(som, 0x80000c02);
    const rc = som.getObject(0x80000c01)!.record!, ri = som.getObject(0x80000c02)!.record!;
    rc.wantPartFrames = 1;
    for (let i = 1; i <= 8; i++) {
      claimed.pose.x = i; idle.pose.x = i;
      som.updateAnimations(DT);
      // the record's part 0 frame is the pose the part node shows (three x = AC origin.x), this frame, held with the 30 Hz pose
      expect(rc.partPos[0], `frame ${i}`).toBe(claimed.part.position.x);
      expect(rc.partFrameStamp).toBe((som as unknown as { animationFrame: number }).animationFrame);
      expect(rc.partFrameSet[0]).toBe(1);
    }
    expect(ri.partFrameStamp).toBe(0); // no emitter: nothing written, nothing paid
    expect(ri.partFrameSet.length).toBe(0);
  });

  it('part frames: the local player\'s record is written from its own animation when a part emitter claims it', () => {
    const som = rig();
    const mine = own(som);
    som.selfPartHost = { setupId: () => 0x02000001, placement: () => 0 };
    const self = som.records.self;
    self.wantPartFrames = 1;
    mine.pose.x = 5;
    som.updateAnimations(DT);
    expect(self.partFrameStamp).toBeGreaterThan(0);
    expect(self.partPos[0]).toBe(105); // the player is on the every-frame path: the live (blended) pose, x + 100
  });
  it('part frames: a Setup that gives no rest pose is looked up once, not every frame (an empty sentinel is cached)', () => {
    const som = rig();
    const claimed = spawn(som, 0x80000c11);
    som.getObject(0x80000c11)!.record!.wantPartFrames = 1;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const renderer = (som as any).setupModelRenderer as { loadSetupModel: (id: number) => unknown };
    const real = renderer.loadSetupModel;
    let calls = 0;
    renderer.loadSetupModel = (id: number) => { calls++; return real(id); };
    for (let i = 1; i <= 3; i++) { claimed.pose.x = i; som.updateAnimations(DT); }
    expect(calls).toBe(1);
  });
});
