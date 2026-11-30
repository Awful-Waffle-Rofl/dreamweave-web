/**
 * BUG.loom-invisible-floor - the Loom (DreamWeave realm 2 over Portal Space,
 * landblock 0x526A) has two 10 x 10 m holes in its floor: cells 0x526A0296
 * and 0x526A02AC are open cells with no physics polygons at all, over the
 * rooms 6 m below. The server covers each with four invisible plates: server
 * objects of the LiveOp wall's Setup 0x02000C2E (two 6 m physics-BSP panels),
 * rotated 90 degrees about X and scaled 0.9167 so they lie flat on the floor
 * (ACE Content/realms/loom.sql, weenie 1000060). Retail walks on them.
 *
 * The web client registered server objects only inside the movement step's
 * own sweep (OutdoorMovement withCreatures) and removed them before the
 * frame's floor follow (main.ts bodyGroundY), so the follow found no floor
 * over the hole and the body dropped into 0x526A01E9 below (seen live on
 * stage, 2026-11-29). dungeonBodyGroundY runs the follow with the objects
 * near the move registered (withObjectsNearMove), as retail's step down is
 * part of the same transition (CTransition::step_down -> CheckOtherCells).
 *
 * The first block builds the same shape from synthetic polygons (no DATs);
 * the second replays the Loom itself from the DAT files.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync } from 'node:fs';
import { makePlane, PhysicsState } from '@ac/shared';
import type { PhysicsPolygon } from '@ac/shared';
import { DungeonCollision } from '@ac/renderer/world/DungeonCollision.js';
import { dungeonBodyGroundY, withObjectsNearMove, floorSearchFromY } from '@ac/renderer/world/outdoorGround.js';
import { addCreatureObstacles, type CreatureBlocker } from '@ac/renderer/world/CreatureCollision.js';
import type { ObjectPhysicsModel } from '@ac/renderer/world/ObjectCollision.js';
import { stepPlayerMovement, type MovementCreatureObstacles } from '@ac/renderer/player/OutdoorMovement.js';
import { openDat, DAT_PATHS } from './_harness/dat.js';

type V = [number, number, number];

function quad(v0: V, v1: V, v2: V, v3: V): PhysicsPolygon {
  const vertices = [v0, v1, v2, v3].map(([x, y, z]) => ({ x, y, z }));
  return { vertices, plane: makePlane(vertices), numPts: 4 };
}
/** A floor (normal +Z) over [x0, x1] x [y0, y1] at height z. */
const floor = (x0: number, x1: number, y0: number, y1: number, z: number) => quad([x0, y0, z], [x1, y0, z], [x1, y1, z], [x0, y1, z]);

/** A GfxObj-shaped physics source holding `polys` in one leaf (addGfxObjCollision input). */
function gfx(polys: PhysicsPolygon[]) {
  const physicsPolygons = new Map<number, unknown>();
  const vertices = new Map<number, unknown>();
  let vi = 0;
  polys.forEach((p, pi) => {
    const ids: number[] = [];
    for (const v of p.vertices) { vertices.set(vi, { origin: v, normal: { x: 0, y: 0, z: 1 }, uvs: [] }); ids.push(vi++); }
    physicsPolygons.set(pi, { vertexIndices: ids, numVertices: ids.length, stippling: 0, sidesType: 0, portalIndex: -1, polyId: pi });
  });
  return {
    physicsBSP: { rootNode: { type: 'LEAF', solid: 0, sphere: { origin: { x: 0, y: 0, z: 0 }, radius: 100 }, inPolys: [...physicsPolygons.keys()] } },
    physicsPolygons,
    vertexArray: { vertices },
  } as never;
}

const IDENTITY = { w: 1, x: 0, y: 0, z: 0 };

/** The movement services' creatureObstacles (main.ts) over a fixed set of objects. */
function registrar(blockers: CreatureBlocker[], physics: (setupId: number) => ObjectPhysicsModel | null): MovementCreatureObstacles & { calls: number } {
  const fn = ((collider, x, z, range) => {
    fn.calls++;
    const near = blockers.filter((b) => Math.hypot(b.worldX - x, b.worldZ - z) <= range);
    const collision = collider as DungeonCollision;
    const keys = addCreatureObstacles(collision, near, physics);
    return () => { for (const k of keys) collision.removeKey(k); };
  }) as MovementCreatureObstacles & { calls: number };
  fn.calls = 0;
  return fn;
}

describe('BUG.loom-invisible-floor - a floor that is a server object (synthetic)', () => {
  // A room floor at z 0 over x 0..20 with a hole at x 8..12, and a lower floor at z -3 under it all.
  const dc = new DungeonCollision();
  dc.addGfxObjCollision(1, gfx([floor(0, 8, -5, 5, 0), floor(12, 20, -5, 5, 0), floor(0, 20, -5, 5, -3)]), { x: 0, y: 0, z: 0 }, IDENTITY, 0, 0);
  // The plate: one flat walkable quad 0.1 m thick, as a server object's part BSP.
  const plateModel: ObjectPhysicsModel = {
    parts: [{ gfx: gfx([floor(-2.5, 2.5, -5, 5, 0.1)]), frame: { origin: { x: 0, y: 0, z: 0 }, orientation: IDENTITY } }],
    hasPhysicsBSP: true, cylSpheres: [], spheres: [], sortingSphere: { origin: { x: 0, y: 0, z: 0 }, radius: 6 },
  };
  const plate: CreatureBlocker = {
    guid: 0x7526af90, worldX: 10, worldY: 0, worldZ: 0, collisionRadius: 0, setupId: 0x02000c2e,
    quat: IDENTITY, scale: 1, physicsState: PhysicsState.HasPhysicsBSP | PhysicsState.ReportCollisions | PhysicsState.IgnoreCollisions,
  };
  const physics = (id: number) => (id === 0x02000c2e ? plateModel : null);
  const STEP_DOWN = 0.6;

  /** Walk the body along +x from x 6 to x 10 (over the hole) in 0.2 m frames; the ground of every frame. */
  function walk(objects: MovementCreatureObstacles | null): number[] {
    const ys: number[] = [];
    let y = 0;
    for (let x = 6; x < 10 - 1e-9; x += 0.2) {
      y = dungeonBodyGroundY(dc, objects, 0, STEP_DOWN, x, 0, x + 0.2, 0, y, y);
      ys.push(y);
    }
    return ys;
  }

  it('without the object the floor follow over the hole drops to the floor below', () => {
    expect(walk(null).at(-1)).toBeCloseTo(-3, 3);
  });

  it('with the object near the move the body stays on its walkable top', () => {
    const objects = registrar([plate], physics);
    const ys = walk(objects);
    expect(objects.calls).toBe(ys.length);
    for (const y of ys) expect(y).toBeGreaterThanOrEqual(-1e-6);
    expect(ys.at(-1)).toBeCloseTo(0.1, 3);
  });

  it('the objects are taken out again after the query, even when it throws', () => {
    const objects = registrar([plate], physics);
    expect(withObjectsNearMove(objects, dc, 10, 0, 10, 0, () => dc.getBodyFloorHeight(10, 0, 0.1, STEP_DOWN))).toBeCloseTo(0.1, 3);
    expect(dc.getBodyFloorHeight(10, 0, 0.1, STEP_DOWN)).toBeCloseTo(-3, 3);
    expect(() => withObjectsNearMove(objects, dc, 10, 0, 10, 0, () => { throw new Error('boom'); })).toThrow('boom');
    expect(dc.getBodyFloorHeight(10, 0, 0.1, STEP_DOWN)).toBeCloseTo(-3, 3);
  });

  it('the objects are registered around the destination, out to the obstacle range plus the move', () => {
    const seen: Array<{ x: number; z: number; range: number }> = [];
    const spy: MovementCreatureObstacles = (_c, x, z, range) => { seen.push({ x, z, range }); return () => {}; };
    withObjectsNearMove(spy, dc, 0, 0, 3, 4, () => 0);
    expect(seen).toEqual([{ x: 3, z: 4, range: 15 + 5 }]);
  });
});

const PORTAL = DAT_PATHS.portal;
const CELL = DAT_PATHS.cell;
const datPresent = existsSync(PORTAL) && existsSync(CELL);

describe.skipIf(!datPresent)('BUG.loom-invisible-floor - the Loom, 0x526A (needs DAT files)', () => {
  const BX = 0x52 * 192;
  const BY = 0x6a * 192;
  const LB = 0x526a0000;
  const STEP_DOWN = 0.6;
  let dc: DungeonCollision;
  let objects: MovementCreatureObstacles & { calls: number };
  let plates: CreatureBlocker[];

  beforeAll(async () => {
    const { EnvCellRenderer } = await import('../packages/renderer/src/world/EnvCellRenderer.js');
    const { SetupModelRenderer } = await import('../packages/renderer/src/models/SetupModelRenderer.js');
    const { ModelRenderer } = await import('../packages/renderer/src/models/ModelRenderer.js');
    const { MaterialFactory } = await import('../packages/renderer/src/models/MaterialFactory.js');
    const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
    const { resolveObjectPhysics } = await import('../packages/renderer/src/world/ObjectCollision.js');
    const portalDb = openDat(PORTAL);
    const cellDb = openDat(CELL);
    const materialFactory = new MaterialFactory(portalDb, new TextureManager(portalDb));
    const modelRenderer = new ModelRenderer(portalDb, materialFactory);
    const setupRenderer = new SetupModelRenderer(portalDb, modelRenderer);
    const envRenderer = new EnvCellRenderer(portalDb, cellDb, materialFactory, setupRenderer, modelRenderer);
    dc = new DungeonCollision();
    for (let c = 0x100; c <= 0x3ff; c++) {
      const cellId = (LB | c) >>> 0;
      const coll = envRenderer.getCellCollisionData(cellId);
      if (coll) dc.addCell(cellId, coll.cellStruct, coll.position);
    }
    // The eight plates of ACE Content/realms/loom.sql (weenie 1000060): Setup 0x02000C2E, DefaultScale 0.9167,
    // rotated +90 degrees about X (W = X = 0.707107), the PhysicsState the server sends (0x10018).
    const at: Array<[number, number]> = [
      [227.70925, -60.001], [227.70925, -54.4988], [234.5825, -60.001], [234.5825, -54.4988],
      [247.70925, -80.001], [247.70925, -74.4988], [254.5825, -80.001], [254.5825, -74.4988],
    ];
    plates = at.map(([x, y], i) => ({
      guid: 0x7526af90 + i, worldX: BX + x, worldY: -23.954165, worldZ: BY + y, collisionRadius: 0, setupId: 0x02000c2e,
      quat: { w: 0.707107, x: 0.707107, y: 0, z: 0 }, scale: 0.9167,
      physicsState: PhysicsState.HasPhysicsBSP | PhysicsState.ReportCollisions | PhysicsState.IgnoreCollisions,
    }));
    const sources = { loadSetupModel: (id: number) => setupRenderer.loadSetupModel(id), loadGfxObj: (id: number) => modelRenderer.loadGfxObj(id) };
    objects = registrar(plates, (id) => resolveObjectPhysics(id, sources));
  }, 120_000);

  it('the holes are open: no cell floor in 0x526A0296 / 0x526A02AC, the room 6 m below under them', () => {
    expect(dc.findCellContaining(BX + 230, BY - 60, -23.5, LB | 0xffff)).toBe(0x526a0296);
    expect(dc.getFloorHeight(BX + 230, BY - 60, -24)).toBeNull();
    expect(dc.getFloorHeight(BX + 250, BY - 80, -24)).toBeNull();
    expect(dc.getFloorHeight(BX + 230, BY - 60, -24, Infinity)).toBeCloseTo(-30, 1);
  });

  /**
   * A keyed walk from (x, y0) toward (x, y1) on the -24 floor, as the frame loop runs it: the movement step
   * (stepPlayerMovement, with the objects as its creatureObstacles) and then the floor follow, searching from the
   * last ground plus the step's lift (floorSearchFromY). `objects` = what the floor follow sees.
   */
  function walk(follow: MovementCreatureObstacles | null, x: number, y0: number, y1: number): number[] {
    const services = {
      dungeonCollision: dc, outdoorCollision: dc,
      terrain: { getHeightAt: () => null, getTriangleNormalAt: () => null, isWalkable: () => true },
      water: { blockWaterTypeAt: () => null },
      creatureObstacles: objects, defaultPlayerRadius: dc.playerRadius, edgeSlide: true, stepDownHeight: STEP_DOWN,
    } as never;
    const ys: number[] = [];
    let ax = BX + x;
    let az = BY + y0;
    let g = -24;
    const dir = Math.sign(y1 - y0);
    for (let i = 0; i < 400 && (az - (BY + y1)) * dir < 0; i++) {
      const r = stepPlayerMovement({ x: ax, z: az, floorY: g, inDungeon: true, airborne: false, jumpVelocityX: 0, jumpVelocityZ: 0 }, 0, 0.1 * dir, 1 / 30, services);
      g = dungeonBodyGroundY(dc, follow, LB | 0xffff, STEP_DOWN, ax, az, r.x, r.z, floorSearchFromY(null, g, dc.lastStepUp), g);
      ax = r.x;
      az = r.z;
      ys.push(g);
    }
    expect((az - (BY + y1)) * dir).toBeGreaterThanOrEqual(0); // the walk got there
    return ys;
  }

  it('without the plates in the floor follow a walk south from 0x526A0295 into the hole falls to the room below (the live failure)', () => {
    expect(walk(null, 232, -50, -62).at(-1)).toBeCloseTo(-30, 1);
  });

  it('with the plates the walk across both holes stays on the Loom floor, on the plates\' tops', () => {
    for (const [x, y0, y1] of [[232, -50, -68], [228, -50, -68], [252, -70, -88], [248, -88, -70]] as const) {
      for (const g of walk(objects, x, y0, y1)) {
        expect(g).toBeGreaterThan(-24.01);
        expect(g).toBeLessThan(-23.8);
      }
    }
  });

  it('the plates are only registered for the query: the collision world holds none of them after it', () => {
    walk(objects, 232, -50, -62);
    expect(dc.getBodyFloorHeight(BX + 232, BY - 60, -23.86, STEP_DOWN)).toBeNull();
  });
});
