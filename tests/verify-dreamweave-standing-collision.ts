/**
 * `?crowdshapes` (dreamweave/world/standingCollision.ts): a remote mover borrows its neighbours' standing shapes for its move
 * instead of registering them in the collider, and its floor search looks only at objects with a physics BSP. Neither may
 * change any result, so the main test runs two managers over the same seeded crowd, one on each path, and compares every
 * body exactly after every frame.
 *
 * CROWD_SHAPES_LONG=1 runs many more seeds and frames. The Holtburg case needs the DATs.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { ItemType, makePlane, ObjectDescriptionFlag, PhysicsState, type PhysicsPolygon } from '@ac/shared';
import { TerrainCollision } from '../packages/shared/src/physics/TerrainCollision.js';
import { WaterMap } from '../packages/shared/src/physics/WaterMap.js';
import { DungeonCollision, type CylinderObstacle, type SphereObstacle } from '../packages/renderer/src/world/DungeonCollision.js';
import { remoteTransition, type RemoteTransitionWorld } from '../packages/renderer/src/world/RemoteTransition.js';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import type { ObjectPhysicsModel } from '../packages/renderer/src/world/ObjectCollision.js';
import { installCrowdShapes } from '../packages/renderer/src/dreamweave/world/standingCollision.js';
import type { CreateObjectData } from '@ac/network';
import type { UpdatePositionData } from '../packages/renderer/src/network/ServerMessageHandler.js';
import { DAT_PATHS } from './_harness/dat.js';
import { fakeSetup } from './_harness/somFixture.js';

const LONG = process.env.CROWD_SHAPES_LONG === '1';

// The teleports below make the manager log every position correction.
beforeAll(() => {
  for (const level of ['log', 'info', 'debug'] as const) vi.spyOn(console, level).mockImplementation(() => {});
});

const BX = 0xa9, BY = 0xb4;
const OX = BX * 192, OY = BY * 192;
const GROUND = 10;
/** The synthetic dungeon: one box cell above the landblock, floor at DZ. */
const DCELL = 0xa9b40100;
const DX = 40, DY = 150, DZ = 60, DHALF = 14;
const ME = 0x50000001;
const DT_CHOICES = [1 / 27, 1 / 40, 1 / 60, 1 / 80];

// ── Shapes ───────────────────────────────────────────────────────────────

const at = (x: number, y: number, z: number) => ({ x, y, z });
type Cyl = [number, number, number, number, number]; // x, y, z, radius, height
type Sph = [number, number, number, number]; // x, y, z, radius
interface Shape { radius: number; height: number; cyl: Cyl[]; sph: Sph[] }

const TWO: Sph[] = [[0, 0, 0.43, 0.436], [0, 0, 1.09, 0.436]];
/** Setup ids. Movers need spheres; an object with cylinders is collided by those, not its spheres. */
const SHAPES: Record<number, Shape> = {
  0x02000a01: { radius: 0.62, height: 1.53, cyl: [], sph: TWO },
  0x02000a02: { radius: 0.8, height: 1.5, cyl: [], sph: [[0.1, 0.4, 0.6, 0.65]] }, // one sphere, off axis
  0x02000a03: { radius: 0.6, height: 1.8, cyl: [[0.3, 0.2, 0, 0.5, 1.8]], sph: TWO }, // off-axis cylinder AND spheres
  0x02000a04: { radius: 0.7, height: 2, cyl: [[0.5, 0, 0, 0.3, 1.5], [-0.4, 0.3, 0.2, 0.35, 0.4]], sph: [[0, 0, 0.5, 0.4], [0, 0, 1.2, 0.4]] },
  0x02000a05: { radius: 0.7, height: 0.3, cyl: [[0, 0, 0, 0.7, 0.3]], sph: [[0, 0, 0.3, 0.25]] }, // low enough to step onto
  0x02000a06: { radius: 4.6, height: 3, cyl: [[0.6, -0.5, 0, 1.4, 3]], sph: [] }, // wider than a grid cell: every query returns it
};
const MOVER_SETUPS = [0x02000a01, 0x02000a01, 0x02000a01, 0x02000a02, 0x02000a03, 0x02000a04, 0x02000a05];
const DOOR = 0x02000a10; // a BSP wall: collided by its parts, registered
const SLAB = 0x02000a11; // a BSP platform: the floor search's object
const LATE = 0x02000a12; // its model is not there at first
const WIDE = 0x02000a13; // a BSP platform wider than a grid cell: it is in the grid's `large` list

type V = [number, number, number];
function quad(v: V[]): PhysicsPolygon {
  const vertices = v.map(([x, y, z]) => ({ x, y, z }));
  return { vertices, plane: makePlane(vertices), numPts: 4 };
}
function gfx(polys: PhysicsPolygon[]) {
  const physicsPolygons = new Map<number, unknown>();
  const vertices = new Map<number, unknown>();
  let vi = 0;
  polys.forEach((p, pi) => {
    const ids: number[] = [];
    for (const v of p.vertices) { vertices.set(vi, { origin: v, normal: { x: 0, y: 0, z: 1 }, uvs: [] }); ids.push(vi++); }
    physicsPolygons.set(pi, { vertexIndices: ids, numVertices: ids.length, stippling: 0, sidesType: 0, portalIndex: -1, polyId: pi });
  });
  const radius = Math.max(...polys.flatMap((p) => p.vertices).map((v) => Math.hypot(v.x, v.y, v.z))) + 1;
  return {
    physicsBSP: { rootNode: { type: 'LEAF', solid: 0, sphere: { origin: { x: 0, y: 0, z: 0 }, radius }, inPolys: [...physicsPolygons.keys()] } },
    physicsPolygons,
    vertexArray: { vertices },
  } as never;
}
/** A wall in the plane x = 0 facing -x, 4 m wide, 2 m tall; and its back. */
const DOOR_GFX = gfx([
  quad([[0, 2, 0], [0, -2, 0], [0, -2, 2], [0, 2, 2]]),
  quad([[0.1, -2, 0], [0.1, 2, 0], [0.1, 2, 2], [0.1, -2, 2]]),
]);
/** A 5 m square top 0.3 m up. */
const SLAB_GFX = gfx([quad([[-2.5, -2.5, 0.3], [2.5, -2.5, 0.3], [2.5, 2.5, 0.3], [-2.5, 2.5, 0.3]])]);

/** One object per id, as main.ts caches them: a standing shape is rebuilt only when the model it was built from changes. */
const MODELS = new Map<number, ObjectPhysicsModel>();
function model(id: number): ObjectPhysicsModel {
  let m = MODELS.get(id);
  if (!m) MODELS.set(id, (m = buildModel(id)));
  return m;
}
function buildModel(id: number): ObjectPhysicsModel {
  const identity = { origin: at(0, 0, 0), orientation: { w: 1, x: 0, y: 0, z: 0 } };
  if (id === DOOR || id === SLAB || id === WIDE) {
    return {
      parts: [{ gfx: id === DOOR ? DOOR_GFX : SLAB_GFX, frame: identity }], hasPhysicsBSP: true,
      cylSpheres: [], spheres: [], sortingSphere: { origin: at(0, 0, 0), radius: 4 },
    };
  }
  const s = SHAPES[id] ?? SHAPES[0x02000a01];
  return {
    parts: [], hasPhysicsBSP: false,
    cylSpheres: s.cyl.map(([x, y, z, radius, height]) => ({ origin: at(x, y, z), radius, height })),
    spheres: s.sph.map(([x, y, z, radius]) => ({ origin: at(x, y, z), radius })),
    sortingSphere: { origin: at(0, 0, 0), radius: s.radius },
  };
}
function setup(id: number): unknown {
  if (id === DOOR) return { ...fakeSetup(1), radius: 0.4, height: 2 };
  if (id === SLAB) return { ...fakeSetup(1), radius: 0.4, height: 0.3 };
  if (id === WIDE) return { ...fakeSetup(1), radius: 6, height: 0.3 };
  const s = SHAPES[id] ?? SHAPES[0x02000a01];
  return {
    ...fakeSetup(1), radius: s.radius, height: s.height, stepUpHeight: 0.62, stepDownHeight: 1.4,
    spheres: s.sph.map(([x, y, z, radius]) => ({ origin: at(x, y, z), radius })),
    cylSpheres: s.cyl.map(([x, y, z, radius, height]) => ({ origin: at(x, y, z), radius, height })),
  };
}

// ── The world ────────────────────────────────────────────────────────────

function mulberry(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function terrain(): TerrainCollision {
  const t = new TerrainCollision();
  const h: number[] = [];
  // Flat up to y 120, then a slope.
  for (let col = 0; col < 9; col++) for (let row = 0; row < 9; row++) h.push(GROUND + Math.max(0, row - 5) * 9);
  t.setLandblock(BX, BY, { heights: h, blockX: BX, blockY: BY });
  return t;
}

function box(): unknown {
  const floor: V[] = [[-DHALF, -DHALF, 0], [DHALF, -DHALF, 0], [DHALF, DHALF, 0], [-DHALF, DHALF, 0]];
  const wall: V[] = [[6, DHALF, 3], [6, -DHALF, 3], [6, -DHALF, 0], [6, DHALF, 0]];
  const g = gfx([quad(floor), quad(wall)]) as unknown as { physicsPolygons: Map<number, unknown>; vertexArray: unknown; physicsBSP: unknown };
  const planes: [V, number][] = [
    [[1, 0, 0], DHALF], [[-1, 0, 0], DHALF], [[0, 1, 0], DHALF], [[0, -1, 0], DHALF], [[0, 0, 1], 1], [[0, 0, -1], 6],
  ];
  let node: unknown;
  for (const [[x, y, z], distance] of planes.reverse()) node = { splittingPlane: { normal: { x, y, z }, distance }, posNode: node };
  return { vertexArray: g.vertexArray, polygons: g.physicsPolygons, portals: [], physicsPolygons: g.physicsPolygons, physicsBSP: g.physicsBSP, cellBSP: { rootNode: node }, drawingBSP: null };
}

function worlds(): RemoteTransitionWorld {
  const water = new WaterMap();
  water.setLandblock(BX, BY, new Array(256).fill(1));
  const outdoor = new DungeonCollision();
  // Trees, boulders, a kerb and stairs in the outdoor crowd's way.
  outdoor.addCylinderObstacle('sc:tree', OX + 82, OY + 84, 0.8, GROUND, GROUND + 5);
  outdoor.addCylinderObstacle('sc:kerb', OX + 96, OY + 90, 1.6, GROUND, GROUND + 0.3);
  outdoor.addSphereObstacle('sc:boulder', OX + 90, GROUND + 0.6, OY + 100, 1.1);
  for (let i = 0; i < 4; i++) {
    const x = OX + 100 + i * 0.7, z = GROUND + (i + 1) * 0.25;
    outdoor.addGfxObjCollision(`st:step${i}`, gfx([
      quad([[x - OX, 70, z], [x - OX + 0.7, 70, z], [x - OX + 0.7, 82, z], [x - OX, 82, z]]),
    ]), { x: OX, y: OY, z: 0 }, { w: 1, x: 0, y: 0, z: 0 }, 0, 0);
  }
  const dungeon = new DungeonCollision();
  dungeon.addCell(DCELL, box() as never, { origin: { x: DX, y: DY, z: DZ }, orientation: { w: 1, x: 0, y: 0, z: 0 } } as never);
  return { outdoor, dungeon, terrain: terrain(), water, waterDepthAt: () => 0 };
}

interface Body { heading: number; turn: number; speed: number; dungeon: boolean }

interface Rig {
  som: ServerObjectManager;
  world: RemoteTransitionWorld;
  bodies: Map<number, Body>;
  /** Fired from inside updateAnimations, by the mover named: a change in the middle of a frame. */
  midFrame: Map<number, () => void>;
  lateReady: boolean;
  dt: number;
}

interface SpawnOpts {
  setupId: number; x: number; y: number; z?: number; state?: number; flags?: number; itemType?: number; scale?: number;
  dungeon?: boolean; speed?: number; heading?: number; turn?: number; instance?: number;
}

function spawn(r: Rig, guid: number, o: SpawnOpts): void {
  const z = o.dungeon ? DZ : (o.z ?? GROUND);
  const lc = o.dungeon ? DCELL : ((0xa9b40000 | (Math.floor(o.x / 24) * 8 + Math.floor(o.y / 24) + 1)) >>> 0);
  const heading = o.heading ?? 0;
  r.som.createObject({
    guid, name: 'crowd', weenieClassId: 1, itemType: o.itemType ?? ItemType.Creature, setupId: o.setupId, motionTableId: 0,
    objectDescriptionFlags: o.flags ?? 0, objectDescFlags: o.flags ?? 0,
    position: { landblock: lc, x: o.x, y: o.y, z, rw: Math.cos(heading / 2), rx: 0, ry: 0, rz: Math.sin(heading / 2) },
    physicsState: o.state ?? PhysicsState.Gravity, timestamps: [1, 1, 1, 1, 1, 1, 1, 1, o.instance ?? 1],
    subPalettes: [], textureChanges: [], animPartChanges: [], objScale: o.scale ?? 1, useRadius: 0.6,
  } as unknown as CreateObjectData);
  if (!o.speed && !o.turn) return;
  const b: Body = { heading, turn: o.turn ?? 0, speed: o.speed ?? 0, dungeon: !!o.dungeon };
  r.bodies.set(guid, b);
  r.som.registerAnimatedEntity(guid, {
    // isDead: a landing or a jump asks the sequence nothing (there is none to play).
    motionManager: { activeMotionTable: null, currentStyleId: 0, isDead: true, getPartTransforms: () => null, getKeyframeTransforms: () => null },
    update: (dt: number, motion?: { frame: { origin: unknown; orientation: unknown } }) => {
      r.midFrame.get(guid)?.();
      if (!motion) return;
      motion.frame.origin = { x: 0, y: b.speed * dt, z: 0 };
      motion.frame.orientation = { w: Math.cos((b.turn * dt) / 2), x: 0, y: 0, z: Math.sin((b.turn * dt) / 2) };
    },
  } as never);
}

interface Scene { n: number; spread: number; frames: number; seed: number; minObjects?: number }

function rig(scene: Scene, on: boolean, world = worlds()): Rig {
  const rand = mulberry(scene.seed);
  const r: Rig = { som: null as never, world, bodies: new Map(), midFrame: new Map(), lateReady: false, dt: 1 / 60 };
  r.som = new ServerObjectManager({ loadSetupModel: setup } as never, {} as never);
  r.som.setPlayerGuid(ME);
  r.som.setTerrainCollision(world.terrain as never);
  r.som.localPlayerPosition = () => ({ x: OX + 90, z: OY + 90, y: GROUND, radius: 0.68, height: 1.8, bodySpheres: { radius: 0.48, heights: [0.475, 1.35] } });
  r.som.objectPhysics = (id) => (id === LATE && !r.lateReady ? null : model(id === LATE ? 0x02000a01 : id));
  r.som.remoteTransitionWorld = world;
  if (scene.minObjects !== undefined) r.som.objectGridMinObjects = scene.minObjects;
  installCrowdShapes(r.som, on);

  for (let i = 0; i < scene.n; i++) {
    const roll = rand();
    const dungeon = i % 9 === 8;
    const kind = i % 17;
    let state: number = PhysicsState.Gravity;
    let flags = 0;
    if (kind === 3 || kind === 4) flags = ObjectDescriptionFlag.Player;
    if (kind === 5) flags = ObjectDescriptionFlag.Player | ObjectDescriptionFlag.PlayerKiller;
    if (kind === 6) flags = ObjectDescriptionFlag.Player | ObjectDescriptionFlag.PkLiteStatus;
    if (kind === 7) state |= PhysicsState.Ethereal;
    if (kind === 9) state |= PhysicsState.Static;
    const scale = i % 13 === 2 ? 0.3 : i % 23 === 4 ? 2.2 : i % 47 === 9 ? 6 : 0.8 + roll * 0.5;
    const x = dungeon ? DX - 6 + rand() * 11 : 90 + (rand() - 0.5) * scene.spread;
    const y = dungeon ? DY - 6 + rand() * 12 : (i % 11 === 6 ? 124 : 90) + (rand() - 0.5) * scene.spread;
    spawn(r, 0x80001000 + i, {
      setupId: i === 5 ? 0x02000a06 : i % 19 === 11 ? LATE : MOVER_SETUPS[i % MOVER_SETUPS.length], x, y, state, flags, scale, dungeon,
      speed: i % 7 === 6 ? 0 : 1 + rand() * 3.5, heading: rand() * Math.PI * 2, turn: (rand() - 0.5) * 2,
    });
  }
  // A door across the crowd, a second one that is open, a platform, and an item that only has shapes.
  spawn(r, 0x70000001, { setupId: DOOR, x: 93, y: 88, state: PhysicsState.HasPhysicsBSP | PhysicsState.Static, itemType: ItemType.Misc });
  spawn(r, 0x70000002, { setupId: DOOR, x: 86, y: 93, state: PhysicsState.HasPhysicsBSP | PhysicsState.Ethereal, itemType: ItemType.Misc });
  spawn(r, 0x70000003, { setupId: SLAB, x: 88, y: 86, state: PhysicsState.HasPhysicsBSP | PhysicsState.Static, itemType: ItemType.Misc });
  spawn(r, 0x70000004, { setupId: 0x02000a02, x: 92, y: 95, state: PhysicsState.Static, itemType: ItemType.Misc });
  // Creatures that turn on the spot, their shapes off their axis: only the turn moves what they are collided by.
  for (let i = 0; i < 6 && scene.n > 0; i++) {
    spawn(r, 0x60000000 + i, { setupId: [0x02000a02, 0x02000a03, 0x02000a04][i % 3], x: 87 + (i % 3) * 2.5, y: 87.5 + Math.floor(i / 3) * 4, turn: 2.5 });
  }
  return r;
}

/** The changes a live world makes, at seeded moments; the same for both rigs. */
function events(r: Rig, f: number, scene: Scene): void {
  const rand = mulberry(scene.seed * 7919 + f);
  const pick = (): number => 0x80001000 + Math.floor(rand() * scene.n);
  const some = pick();
  const obj = r.som.getObject(some);
  const teleport = (guid: number, x: number, y: number): void => {
    const o = r.som.getObject(guid);
    if (!o || r.bodies.get(guid)?.dungeon) return;
    r.som.updatePosition({
      guid, flags: 0x4, landblock: (0xa9b40000 | (Math.floor(x / 24) * 8 + Math.floor(y / 24) + 1)) >>> 0, x, y, z: GROUND, rw: Math.cos(f), rx: 0, ry: 0, rz: Math.sin(f),
      positionSequence: 1 + f, teleportSequence: 1 + f,
    } as unknown as UpdatePositionData);
  };
  if (f === 20) r.lateReady = true;
  if (f % 7 === 3 && obj) r.som.setObjectScale(some, 0.6 + rand());
  if (f % 11 === 5) teleport(pick(), 90 + rand() * 4, 90 + rand() * 4);
  if (f % 13 === 6) r.som.deleteObject(pick());
  if (f % 17 === 8) {
    const guid = pick();
    r.som.deleteObject(guid);
    spawn(r, guid, { setupId: MOVER_SETUPS[f % MOVER_SETUPS.length], x: 89 + rand() * 3, y: 89 + rand() * 3, speed: 2, heading: rand() * 6 });
  }
  if (f % 29 === 9) spawn(r, 0x80005000 + f, { setupId: 0x02000a01, x: 90 + rand() * 5, y: 90 + rand() * 5, speed: 3, heading: rand() * 6 });
  if (f === 31) r.som.pickupEvent(pick(), 5000);
  if (f === 37) r.som.parentEvent(pick(), pick(), 1, 5001);
  // The second door: closed, then open again. A creature that gains a physics BSP state but has no BSP model.
  if (f % 40 === 15) r.som.setPhysicsState(0x70000002, PhysicsState.HasPhysicsBSP);
  if (f % 40 === 35) r.som.setPhysicsState(0x70000002, PhysicsState.HasPhysicsBSP | PhysicsState.Ethereal);
  if (f % 23 === 12 && obj) r.som.setPhysicsState(some, obj.physicsState ^ PhysicsState.Ethereal);
  // In the middle of a frame, from a mover's own sequence step: the platform loses and regains its BSP, a creature is
  // placed, one is removed, the door changes.
  r.midFrame.clear();
  const movers = [...r.bodies.keys()].filter((g) => r.som.getObject(g));
  const by = movers[Math.floor(rand() * movers.length)];
  const other = pick();
  const when = f % 10;
  if (when === 1) r.midFrame.set(by, () => r.som.setPhysicsState(0x70000003, PhysicsState.Static));
  if (when === 4) r.midFrame.set(by, () => r.som.setPhysicsState(0x70000003, PhysicsState.HasPhysicsBSP | PhysicsState.Static));
  if (when === 6 && other !== by) r.midFrame.set(by, () => teleport(other, 88 + (f % 3), 87));
  if (when === 8 && f % 30 === 8 && other !== by) r.midFrame.set(by, () => r.som.deleteObject(other));
}

const exact = (v: number): number => v + 0; // -0 as 0

function snapshot(r: Rig): unknown[] {
  const out: unknown[] = [r.som.transitionStats.runs, r.som.transitionStats.blocked];
  for (const guid of [...r.bodies.keys(), 0x70000001, 0x70000003].sort((a, b) => a - b)) {
    const o = r.som.getObject(guid);
    const b = o?.physics;
    if (!b) { out.push(guid, null); continue; }
    const n = o.transitionSlide?.slidingNormal as { x: number; z: number } | null | undefined;
    out.push(guid, exact(b.pos.x), exact(b.pos.y), exact(b.pos.z), b.cell, b.contact, b.onWalkable,
      exact(b.orient.w), exact(b.orient.z), n ? exact(n.x) : null, n ? exact(n.z) : null);
  }
  return out;
}

interface Seen { blocked: number; slides: number; raised: number; pairs: number; door: number; dungeon: number; lends: number }

/** Nothing is left lent, and the same cells, cylinders and spheres stay registered in both colliders. */
function expectSameRegistered(on: Rig, off: Rig, label: string): void {
  const counts = (r: Rig): number[] => [r.world.outdoor, r.world.dungeon!].flatMap((c) => [c.cellCount, c.cylinderCount, c.sphereCount]);
  expect(counts(on), `registered after ${label}`).toEqual(counts(off));
  for (const c of [on.world.outdoor, on.world.dungeon!]) expect(c.guests).toBeNull();
}

/** Run both paths over `scene` in lockstep, comparing after every frame; what the lent path met. */
function compare(scene: Scene, flip = false): Seen {
  const off = rig(scene, false);
  const on = rig(scene, true);
  const seen: Seen = { blocked: 0, slides: 0, raised: 0, pairs: 0, door: 0, dungeon: 0, lends: 0 };
  const rand = mulberry(scene.seed + 99);
  for (let f = 0; f < scene.frames; f++) {
    const dt = DT_CHOICES[(scene.seed + Math.floor(f / 30)) % DT_CHOICES.length] * (0.9 + rand() * 0.2);
    if (flip) installCrowdShapes(on.som, f % 3 !== 0);
    for (const r of [off, on]) { events(r, f, scene); r.som.updateAnimations(dt); }
    expect(snapshot(on), `frame ${f} of seed ${scene.seed}`).toEqual(snapshot(off));
    expectSameRegistered(on, off, `frame ${f} of seed ${scene.seed}`);
    const creatures = [...on.bodies.keys()].map((g) => on.som.getObject(g)).filter((o) => !!o?.physics);
    for (const o of creatures) {
      const p = o!.physics!.pos;
      if (o!.transitionSlide?.slidingNormal) seen.slides++;
      if (p.z > GROUND + 0.1 && p.y < OY + 115) seen.raised++;
      if (Math.abs(p.x - (OX + 93)) < 0.7 && Math.abs(p.y - (OY + 88)) < 2) seen.door++;
      if (on.bodies.get(o!.guid)!.dungeon) seen.dungeon++;
      let near = 0;
      for (const q of creatures) if (q !== o && Math.hypot(q!.physics!.pos.x - p.x, q!.physics!.pos.y - p.y) < 0.95) near++;
      if (near >= 2) seen.pairs++;
    }
  }
  expect(off.som.crowdLender.lends).toBe(0);
  seen.blocked = on.som.transitionStats.blocked;
  seen.lends = on.som.crowdLender.lends;
  return seen;
}

describe('lent shapes give the registered path\'s results, exactly', () => {
  const scenes: Scene[] = [
    { n: 70, spread: 26, frames: 180, seed: 1 }, // the grid
    { n: 16, spread: 8, frames: 180, seed: 2 }, // under the grid's object count
    { n: 130, spread: 14, frames: 60, seed: 3 }, // packed
    { n: 60, spread: 90, frames: 90, seed: 4 }, // sparse
  ];
  if (LONG) {
    for (let seed = 10; seed < 70; seed++) {
      scenes.push({ n: 5 + ((seed * 37) % 196), spread: 6 + ((seed * 13) % 60), frames: 400, seed, ...(seed % 3 === 0 ? { minObjects: 0 } : {}) });
    }
  }
  it.each(scenes)('seed $seed: $n movers over $spread m', (scene) => {
    const seen = compare(scene);
    // Not a pass over nothing. (The long run's random scenes include a handful of creatures with nothing to meet.)
    if (scene.seed >= 10) return;
    expect(seen.lends).toBeGreaterThan(100);
    expect(seen.blocked).toBeGreaterThan(20);
    expect(seen.slides).toBeGreaterThan(0);
    expect(seen.dungeon).toBeGreaterThan(0);
    if (scene.seed === 1) {
      expect(seen.raised).toBeGreaterThan(0);
      expect(seen.pairs).toBeGreaterThan(0);
      expect(seen.door).toBeGreaterThan(0);
    }
  }, 600_000);

  it('the switch flipped between frames changes nothing', () => {
    expect(compare({ n: 60, spread: 18, frames: 90, seed: 5 }, true).lends).toBeGreaterThan(100);
  });
});

describe('the floor search over the floor-capable objects only', () => {
  it('gains, losses, placements and removals in mid-frame answer as the whole search does, in the same order', () => {
    const r = rig({ n: 60, spread: 30, frames: 0, seed: 6 }, true);
    r.som.updateAnimations(1 / 60);
    const mover = r.som.getObject(0x80001000)!;
    const ask = (): number[][] => [true, false].map((on) => {
      installCrowdShapes(r.som, on);
      return r.som.floorBlockersFor(mover, OX + 90, OY + 90, 8).map((b) => b.guid);
    });
    const same = (label: string, has: number[]): void => {
      const [on, off] = ask();
      expect(on, label).toEqual(off);
      expect([...on].sort(), label).toEqual([...has, BIG].sort());
    };
    const DOOR1 = 0x70000001, OPEN = 0x70000002, SLAB1 = 0x70000003, ITEM = 0x70000004, FAR = 0x70000005;
    const place = (guid: number, x: number, y: number, seq: number): void => r.som.updatePosition({
      guid, flags: 0x4, landblock: (0xa9b40000 | (Math.floor(x / 24) * 8 + Math.floor(y / 24) + 1)) >>> 0, x, y, z: GROUND,
      rw: 1, rx: 0, ry: 0, rz: 0, positionSequence: seq, teleportSequence: seq,
    } as unknown as UpdatePositionData);
    const BIG = 0x70000006;
    spawn(r, BIG, { setupId: WIDE, x: 92, y: 86, state: PhysicsState.HasPhysicsBSP | PhysicsState.Static, itemType: ItemType.Misc });
    // A second door far outside the query's cells, in the grid since the frame began.
    spawn(r, FAR, { setupId: DOOR, x: 30, y: 30, state: PhysicsState.HasPhysicsBSP | PhysicsState.Static, itemType: ItemType.Misc });
    r.som.updateAnimations(1 / 60);
    r.som.setPhysicsState(OPEN, PhysicsState.HasPhysicsBSP);
    same('at first', [DOOR1, OPEN, SLAB1]);
    r.som.setPhysicsState(SLAB1, PhysicsState.Static);
    same('a BSP lost', [DOOR1, OPEN]);
    r.som.setPhysicsState(ITEM, PhysicsState.Static | PhysicsState.HasPhysicsBSP);
    same('a BSP gained', [DOOR1, OPEN, ITEM]);
    place(OPEN, 91, 91, 9);
    same('placed', [DOOR1, OPEN, ITEM]);
    place(FAR, 89, 89, 10);
    same('placed from outside the query\'s cells', [DOOR1, OPEN, ITEM, FAR]);
    r.som.deleteObject(DOOR1);
    const [on, off] = ask();
    expect(on).toEqual(off);
  });
});

describe('the lent list is seen by a remote move and by nothing else', () => {
  const shape = { radius: 0.62, height: 1.53, stepUpHeight: 0.62, stepDownHeight: 1.4, sphereRadius: 0.436, headSphereRadius: 0.436, sphereHeights: [0.43, 1.09] as [number, number] };
  const lentSphere = (x: number, y: number, z: number, radius: number): SphereObstacle =>
    ({ x, y, z, radius, landCell: false, envCellId: 0, seq: 0, gridCells: [] });
  const lentCylinder = (x: number, z: number, radius: number, bottomY: number, topY: number): CylinderObstacle =>
    ({ x, z, radius, bottomY, topY, inCell: false, landCell: false, envCellId: 0, seq: 0, gridCells: [] });
  const bare = (): RemoteTransitionWorld => {
    const water = new WaterMap();
    water.setLandblock(BX, BY, new Array(256).fill(1));
    return { outdoor: new DungeonCollision(), dungeon: null, terrain: terrain(), water, waterDepthAt: () => 0 };
  };
  const move = (w: RemoteTransitionWorld, obstacles: Parameters<typeof remoteTransition>[1]['obstacles']) => remoteTransition(w, {
    shape, cell: 0xa9b40012, from: { x: OX + 40, y: OY + 40, z: GROUND }, to: { x: OX + 40.3, y: OY + 40 }, airborne: false, edgeSlide: false,
    slide: { slidingNormal: null }, obstacles, wantGround: true,
  })!;

  it('a creature on open ground, with nothing else registered, is stopped by its lent neighbours', () => {
    for (const lent of [
      { cylinders: [lentCylinder(OX + 41, OY + 40, 0.5, GROUND, GROUND + 2)], spheres: [] },
      { cylinders: [], spheres: [lentSphere(OX + 41, GROUND + 0.43, OY + 40, 0.5)] },
    ]) {
      const w = bare();
      expect(w.outdoor.hasCells).toBe(false);
      const r = move(w, (collider) => {
        const c = collider as DungeonCollision;
        c.guests = lent;
        expect(c.hasCells).toBe(true);
        return () => { c.guests = null; };
      });
      expect(r.blocked).toBe(true);
      expect(r.x).toBeLessThan(OX + 40.3 - 0.05);
    }
  });

  it('the step down and the landing search on open ground read a lone lent cylinder or sphere', () => {
    interface Private {
      obstacleStepDownLift(x: number, z: number, y: number, path: { walkInterp: number; walkableAllowance: number }): number | null;
      obstacleLandings(x: number, z: number, y: number, stepDown: number, fromY: number, out: unknown[]): void;
    }
    for (const lent of [
      { cylinders: [lentCylinder(OX + 40, OY + 40, 0.5, GROUND, GROUND + 0.3)], spheres: [] },
      { cylinders: [], spheres: [lentSphere(OX + 40, GROUND, OY + 40, 0.4)] },
    ]) {
      const c = new DungeonCollision();
      const lift = (): number | null => (c as unknown as Private).obstacleStepDownLift(OX + 40, OY + 40, GROUND + 0.45, { walkInterp: 1, walkableAllowance: 0.66 });
      const landings = (): unknown[] => {
        const out: unknown[] = [];
        (c as unknown as Private).obstacleLandings(OX + 40, OY + 40, GROUND + 0.5, 1.4, GROUND + 5, out);
        return out;
      };
      expect(lift()).toBe(0);
      expect(landings()).toHaveLength(0);
      c.guests = lent;
      expect(lift()).toBeGreaterThan(0);
      expect(landings()).toHaveLength(1);
    }
  });

  it('the camera, overlap and floor queries of a collider do not read it', () => {
    const c = new DungeonCollision();
    c.guests = { cylinders: [lentCylinder(OX + 41, OY + 40, 0.5, GROUND, GROUND + 2)], spheres: [lentSphere(OX + 41, GROUND + 0.5, OY + 40, 0.5)] };
    expect(c.spheresOverlap([{ x: OX + 41, y: OY + 40, z: GROUND + 0.5, radius: 0.4 }])).toBe(false);
    expect(c.sweepSphere({ x: OX + 39, y: OY + 40, z: GROUND + 0.5 }, { x: OX + 43, y: OY + 40, z: GROUND + 0.5 }, 0.3)).toBeNull();
    expect(c.getFloorHeight(OX + 41, OY + 40, GROUND + 3)).toBeNull();
    expect(c.floorBelow(OX + 41, OY + 40, GROUND + 3)).toBeNull();
  });

  it('is taken back after a move that throws, and none is left after any move', () => {
    const r = rig({ n: 40, spread: 10, frames: 0, seed: 7 }, true);
    r.som.updateAnimations(1 / 60);
    let lentSeen = 0;
    const world = r.world;
    const real = world.terrain;
    r.som.remoteTransitionWorld = {
      ...world,
      // The movement step asks the terrain whether a destination is walkable, while the list is lent.
      terrain: Object.assign(Object.create(real) as typeof real, {
        isWalkable: (x: number, z: number) => {
          if (world.outdoor.guests) { lentSeen++; throw new Error('mid-move'); }
          return real.isWalkable(x, z);
        },
      }),
    };
    expect(() => r.som.updateAnimations(1 / 60)).toThrow('mid-move');
    expect(lentSeen).toBe(1);
    expect(world.outdoor.guests).toBeNull();
    expect(world.dungeon!.guests).toBeNull();
    expect(world.outdoor.sphereCount).toBe(1); // the boulder: nothing left registered either
  });

  it('a blip placement still finds its neighbours with the switch on (it asks an overlap query, which reads no lent list)', () => {
    const r = rig({ n: 40, spread: 10, frames: 0, seed: 8 }, true);
    r.som.updateAnimations(1 / 60);
    const a = r.som.getObject(0x80001000)!, b = r.som.getObject(0x80001001)!;
    const probe = r.som.placementProbe(a, { cell: a.physics!.cell, pos: a.physics!.pos, orient: a.physics!.orient }, 4)!;
    expect(probe.bodyFree(b.physics!.pos.x, b.physics!.pos.y)).toBe(false);
    probe.done();
  });
});

describe('a lent shape is the registered one, whatever changed since it was built', () => {
  /** What moverObstacles gives the collider, in order, on either path. */
  function shapes(r: Rig, mover: unknown, lend: boolean, x: number, z: number): { cylinders: unknown[]; spheres: unknown[] } {
    type Undo = () => void;
    const som = r.som as unknown as { moverObstacles(m: unknown, me: null, reach: number, lend: boolean): (c: DungeonCollision, x: number, z: number, range: number) => Undo };
    const c = new DungeonCollision();
    const release = som.moverObstacles(mover, null, 10, lend)(c, x, z, 15);
    const registered = c as unknown as { cylinders: Map<unknown, CylinderObstacle>; spheres: Map<unknown, SphereObstacle> };
    const from = lend ? (c.guests ?? { cylinders: [], spheres: [] }) : { cylinders: [...registered.cylinders.values()], spheres: [...registered.spheres.values()] };
    const out = {
      cylinders: from.cylinders.map((e) => [e.x, e.z, e.radius, e.bottomY, e.topY, e.inCell, e.landCell, e.envCellId].map((v) => Number(v) + 0)),
      spheres: from.spheres.map((e) => [e.x, e.y, e.z, e.radius, e.landCell, e.envCellId].map((v) => Number(v) + 0)),
    };
    release();
    expect(c.guests).toBeNull();
    expect([c.cylinderCount, c.sphereCount]).toEqual([0, 0]);
    return out;
  }

  const OFF_AXIS = [0x02000a02, 0x02000a03, 0x02000a04];

  it.each([21, 22, 23])('seed %i: full rotations, one input changed at a time', (seed) => {
    const rand = mulberry(seed);
    const r = rig({ n: 0, spread: 0, frames: 0, seed, minObjects: 1e9 }, true);
    for (let i = 0; i < 12; i++) spawn(r, 0x80002000 + i, { setupId: OFF_AXIS[i % 3], x: 89 + rand() * 2, y: 89 + rand() * 2 });
    const mover = r.som.getObject(0x80002000)!;
    const others = Array.from({ length: 11 }, (_, i) => r.som.getObject(0x80002001 + i)!);
    for (const o of others) {
      const q = [rand() - 0.5, rand() - 0.5, rand() - 0.5, rand() - 0.5];
      const len = Math.hypot(...q);
      o.record!.quat.set(q.map((v) => v / len));
      o.record!.objScale = 0.5 + rand();
    }
    const check = (label: string): unknown => {
      const registered = shapes(r, mover, false, OX + 90, OY + 90);
      expect(shapes(r, mover, true, OX + 90, OY + 90), label).toEqual(registered);
      expect(registered.cylinders.length + registered.spheres.length, label).toBeGreaterThan(8);
      return registered;
    };
    let last = check('at first');
    const changes: [string, (o: ReturnType<typeof r.som.getObject> & object) => void][] = [
      ['worldX', (o) => { o.worldX += 0.17; }],
      ['worldY', (o) => { o.worldY += 0.23; }],
      ['worldZ', (o) => { o.worldZ += 0.19; }],
      ['quat x', (o) => { o.record!.quat[0] += 0.31; }],
      ['quat y', (o) => { o.record!.quat[1] += 0.29; }],
      ['quat z', (o) => { o.record!.quat[2] += 0.27; }],
      ['quat w', (o) => { o.record!.quat[3] += 0.33; }],
      ['scale', (o) => { o.record!.objScale *= 1.3; }],
      ['setupId', (o) => { o.setupId = OFF_AXIS[(OFF_AXIS.indexOf(o.setupId) + 1) % 3]; }],
    ];
    for (let round = 0; round < 2; round++) {
      for (const [label, change] of changes) {
        for (const o of others) change(o);
        const now = check(`${label} changed`);
        expect(now, `${label} matters`).not.toEqual(last);
        last = now;
      }
    }
  });
});

describe('both paths ask one neighbour test', () => {
  const neighbours = (r: Rig, lend: boolean, mover: unknown): number => {
    type Undo = () => void;
    const som = r.som as unknown as { moverObstacles(m: unknown, me: null, reach: number, lend: boolean): (c: DungeonCollision, x: number, z: number, range: number) => Undo };
    const c = new DungeonCollision();
    const release = som.moverObstacles(mover, null, 10, lend)(c, OX + 90, OY + 90, 15);
    const n = c.cellCount + c.cylinderCount + c.sphereCount + (c.guests ? c.guests.cylinders.length + c.guests.spheres.length : 0);
    release();
    return n;
  };
  const pair = (): Rig => {
    const r = rig({ n: 0, spread: 0, frames: 0, seed: 31, minObjects: 1e9 }, true);
    // The rig's own doors, platform and item are not this test's.
    for (const guid of [0x70000001, 0x70000002, 0x70000003, 0x70000004]) r.som.deleteObject(guid);
    spawn(r, 0x80003000, { setupId: 0x02000a01, x: 90, y: 90 });
    return r;
  };

  it('a projectile that has a body is no neighbour (a VectorUpdate on an object that gained Missile)', () => {
    const r = pair();
    spawn(r, 0x80003001, { setupId: 0x02000a01, x: 91, y: 90 });
    const mover = r.som.getObject(0x80003000)!;
    for (const lend of [false, true]) expect(neighbours(r, lend, mover)).toBe(2);
    r.som.setPhysicsState(0x80003001, PhysicsState.Gravity | PhysicsState.Missile);
    expect(r.som.applyVectorUpdate(0x80003001, 1, 0, 0)).toBe(true);
    expect(r.som.isProjectile(0x80003001)).toBe(true);
    expect(r.som.getObject(0x80003001)!.physics!.inCell).toBe(true);
    for (const lend of [false, true]) expect(neighbours(r, lend, mover), `lend ${lend}`).toBe(0);
  });

  it('a creature with no blocking radius is no neighbour, even with a physics BSP', () => {
    const r = pair();
    spawn(r, 0x80003002, { setupId: DOOR, x: 91, y: 90, state: PhysicsState.HasPhysicsBSP | PhysicsState.Static });
    expect(r.som.getObject(0x80003002)!.blockRadius).toBe(0);
    for (const lend of [false, true]) expect(neighbours(r, lend, r.som.getObject(0x80003000)!), `lend ${lend}`).toBe(0);
  });
});

describe('the lender holds no removed object', () => {
  it('its candidate list is empty after an object is removed and after clear()', () => {
    const r = rig({ n: 60, spread: 12, frames: 0, seed: 32 }, true);
    r.som.updateAnimations(1 / 60);
    const lender = r.som.crowdLender;
    expect(lender.candidates.length).toBeGreaterThan(0);
    r.som.deleteObject(0x80001000);
    expect(lender.candidates).toHaveLength(0);
    r.som.updateAnimations(1 / 60);
    expect(lender.candidates.length).toBeGreaterThan(0);
    r.som.clear();
    expect(lender.candidates).toHaveLength(0);
  });
});

describe('airborne and edge-slide movers', () => {
  const LEDGE = GROUND + 3;
  it('jumpers and creatures crowding the edge of a ledge end every frame where the registered path puts them', () => {
    const make = (on: boolean): Rig => {
      const world = worlds();
      // A 10 m square top 3 m up: its edges drop further than any step down.
      world.outdoor.addGfxObjCollision('st:ledge', gfx([quad([[125, 40, 3], [135, 40, 3], [135, 50, 3], [125, 50, 3]])]),
        { x: OX, y: OY, z: GROUND }, { w: 1, x: 0, y: 0, z: 0 }, 0, 0);
      const r = rig({ n: 0, spread: 0, frames: 0, seed: 33, minObjects: 0 }, on, world);
      const rand = mulberry(34);
      for (let i = 0; i < 24; i++) {
        const state = PhysicsState.Gravity | (i % 2 === 0 ? PhysicsState.EdgeSlide : 0);
        const x = 127.5 + (i % 6) * 1.0 + rand() * 0.2, y = 42.5 + Math.floor(i / 6) * 1.5;
        spawn(r, 0x80004000 + i, {
          setupId: 0x02000a01, x, y, z: LEDGE + 0.05, state, speed: 1 + rand() * 2,
          heading: Math.atan2(-(x - 130), y - 45), turn: (rand() - 0.5) * 0.6,
        });
      }
      for (let i = 0; i < 24; i++) spawn(r, 0x80004100 + i, { setupId: MOVER_SETUPS[i % 4], x: 88 + rand() * 4, y: 88 + rand() * 4, speed: 2, heading: rand() * 6 });
      return r;
    };
    const off = make(false), on = make(true);
    const met = { airborne: 0, airborneBlocked: 0, edge: 0, edgeBlocked: 0, heldOnLedge: 0 };
    type Transition = (obj: { guid: number; physics: { state: number; pos: { z: number } } }, to: unknown, opts: { airborne: boolean }) => { blocked: boolean } | null;
    const som = on.som as unknown as { transitionFor: Transition };
    const real = som.transitionFor.bind(on.som);
    som.transitionFor = (obj, to, opts) => {
      const out = real(obj, to, opts);
      if (!out) return out;
      if (opts.airborne) { met.airborne++; if (out.blocked) met.airborneBlocked++; }
      if (obj.physics.state & PhysicsState.EdgeSlide) {
        met.edge++;
        if (out.blocked) { met.edgeBlocked++; if (obj.physics.pos.z > LEDGE - 0.1) met.heldOnLedge++; }
      }
      return out;
    };
    const rand = mulberry(35);
    for (let f = 0; f < 180; f++) {
      if (f % 12 === 6) {
        const jumpers = [...on.bodies.keys()].filter(() => rand() < 0.25);
        for (const r of [off, on]) {
          for (const guid of jumpers) {
            const body = r.som.getObject(guid)!.physics!;
            if (!body.contact) continue;
            body.contact = false; body.onWalkable = false; body.calcAcceleration();
            body.setVelocity({ x: (guid % 5) - 2, y: (guid % 3) - 1, z: 4 });
          }
        }
      }
      for (const r of [off, on]) r.som.updateAnimations(1 / 60);
      expect(snapshot(on), `frame ${f}`).toEqual(snapshot(off));
      expectSameRegistered(on, off, `frame ${f}`);
    }
    expect(met.airborne).toBeGreaterThan(100);
    expect(met.airborneBlocked).toBeGreaterThan(10);
    expect(met.edge).toBeGreaterThan(100);
    expect(met.edgeBlocked).toBeGreaterThan(10);
    expect(met.heldOnLedge).toBeGreaterThan(0);
    expect(on.som.crowdLender.lends).toBeGreaterThan(100);
  });
});

const dats = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);

describe.skipIf(!dats)('lent shapes in Holtburg\'s real collision world', () => {
  it('60 creatures among its buildings and stairs end every frame where the registered path puts them', async () => {
    const { buildLandblockWorld } = await import('./_harness/a9b4-world.js');
    const s = (await buildLandblockWorld(BX, BY, { interiors: true }))({ slidingNormal: null });
    const world: RemoteTransitionWorld = { outdoor: s.outdoorCollision as DungeonCollision, dungeon: null, terrain: s.terrain, water: s.water, waterDepthAt: () => 0 };
    const make = (on: boolean): Rig => {
      const r = rig({ n: 0, spread: 0, frames: 0, seed: 9 }, on, world);
      // Our character stands on Holtburg's ground: from the synthetic height every creature is past the 96 m transition range.
      const ground = s.terrain.getHeightAt(OX + 90, OY + 40)!;
      r.som.localPlayerPosition = () => ({ x: OX + 90, z: OY + 40, y: ground, radius: 0.68, height: 1.8, bodySpheres: { radius: 0.48, heights: [0.475, 1.35] } });
      const rand = mulberry(11);
      for (let i = 0; i < 60; i++) {
        const x = 75 + rand() * 20, y = 15 + rand() * 20;
        spawn(r, 0x80001000 + i, {
          setupId: MOVER_SETUPS[i % MOVER_SETUPS.length], x, y, z: s.terrain.getHeightAt(OX + x, OY + y)!,
          speed: 2 + rand() * 2, heading: rand() * 6, turn: (rand() - 0.5) * 2,
        });
      }
      return r;
    };
    const off = make(false), on = make(true);
    for (let f = 0; f < 120; f++) {
      off.som.updateAnimations(1 / 60);
      on.som.updateAnimations(1 / 60);
      expect(snapshot(on), `frame ${f}`).toEqual(snapshot(off));
    }
    expect(on.som.crowdLender.lends).toBeGreaterThan(1000);
    expect(on.som.transitionStats.blocked).toBeGreaterThan(100);
  }, 600_000);
});
