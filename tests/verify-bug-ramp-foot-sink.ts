/**
 * BUG.ramp-foot-sink - a step down a steep ramp near its foot dropped the feet
 * into the stone, and the body could not walk back up (a player reported a foot
 * stuck in a ramp during a fight, 2026-12-26).
 *
 * The body stood at the ramp's centre height and stepped down more than the
 * 5 cm floor-search slack. DungeonCollision.getBodyFloorHeight then ignored
 * the ramp under the body's centre and took the step-down contact: the feet
 * sphere resting on the lower floor's edge, up to 0.9 m under the ramp. Past
 * the sphere's own radius under it the ramp counts as a roof, so the body
 * could not walk back up. Retail rests a step down on the polygon's plane
 * (CPolygon::adjust_sphere_to_plane @ 00538210), so an edge below never wins
 * over the ramp.
 *
 * Behavioral: the shipped DungeonCollision, stepPlayerMovement and the dungeon
 * floor follow (dungeonBodyGroundY) in main.ts's frame order, on a synthetic
 * ramp and on the Holtburg academy's 42 degree ramp (needs DAT files).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { makePlane, type PhysicsPolygon } from '@ac/shared';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import { dungeonBodyGroundY, floorSearchFromY } from '../packages/renderer/src/world/outdoorGround.js';
import { stepPlayerMovement, type MovementServices } from '../packages/renderer/src/player/OutdoorMovement.js';
import { openDat, dataPath } from './_harness/dat.js';

type V = [number, number, number];

function poly(...points: V[]): PhysicsPolygon {
  const vertices = points.map(([x, y, z]) => ({ x, y, z }));
  return { vertices, plane: makePlane(vertices), numPts: vertices.length };
}

/** A level floor (normal +Z) over [x0, x1] x [-4, 4] at height z. */
const floor = (x0: number, x1: number, z: number) => poly([x0, -4, z], [x1, -4, z], [x1, 4, z], [x0, 4, z]);

/** A collision world holding `polys` (AC axes) in one BSP leaf. */
function collider(polys: PhysicsPolygon[]): DungeonCollision {
  const physicsPolygons = new Map<number, unknown>();
  const vertices = new Map<number, unknown>();
  let vi = 0;
  polys.forEach((p, pi) => {
    const ids: number[] = [];
    for (const v of p.vertices) { vertices.set(vi, { origin: v, normal: { x: 0, y: 0, z: 1 }, uvs: [] }); ids.push(vi++); }
    physicsPolygons.set(pi, { vertexIndices: ids, numVertices: ids.length, stippling: 0, sidesType: 0, portalIndex: -1, polyId: pi });
  });
  const gfx = {
    physicsBSP: { rootNode: { type: 'LEAF', solid: 0, sphere: { origin: { x: 0, y: 0, z: 0 }, radius: 100 }, inPolys: [...physicsPolygons.keys()] } },
    physicsPolygons,
    vertexArray: { vertices },
  };
  const dc = new DungeonCollision();
  dc.addGfxObjCollision(1, gfx as never, { x: 0, y: 0, z: 0 }, { w: 1, x: 0, y: 0, z: 0 }, 0, 0);
  return dc;
}

/** Setup 0x02000001's StepDownHeight: what main.ts passes for a human. */
const STEP_DOWN = 1.5;

interface Body { x: number; z: number; y: number }

/** One main.ts dungeon frame: the collided horizontal move, then the floor follow. */
function walker(dc: DungeonCollision) {
  const services = {
    dungeonCollision: dc, outdoorCollision: dc,
    terrain: { getHeightAt: () => null, getTriangleNormalAt: () => null, isWalkable: () => true },
    water: { blockWaterTypeAt: () => null },
    creatureObstacles: null, defaultPlayerRadius: dc.playerRadius, edgeSlide: true, stepDownHeight: STEP_DOWN,
    dungeonGroundAt: (x: number, z: number, fromY: number) => dc.getFloorHeight(x, z, fromY, Infinity),
    slide: { slidingNormal: null },
  } as unknown as MovementServices;
  return (body: Body, dx: number): Body => {
    const r = stepPlayerMovement(
      { x: body.x, z: body.z, floorY: body.y, inDungeon: true, airborne: false, jumpVelocityX: 0, jumpVelocityZ: 0 },
      dx, 0, 1 / 60, services);
    const from = floorSearchFromY(null, body.y, dc.lastStepUp);
    const y = dungeonBodyGroundY(dc, null, 0, STEP_DOWN, body.x, body.z, r.x, r.z, from, body.y);
    return { x: r.x, z: r.z, y };
  };
}

/** The academy stair ramp's slope. */
const SLOPE = Math.tan((42 * Math.PI) / 180);
/** A floor west of x 0 and a 42 degree ramp rising east from it. */
const rampWorld = () => collider([floor(-8, 0, 0), poly([0, -4, 0], [6, -4, 6 * SLOPE], [6, 4, 6 * SLOPE], [0, 4, 0])]);
const rampHeight = (x: number): number => Math.max(0, x * SLOPE);

describe('BUG.ramp-foot-sink - a step down near a ramp foot keeps the feet on the ramp', () => {
  it('the lower floor edge under the ramp is not the ground while the ramp is above it', () => {
    const dc = rampWorld();
    // One 0.1 m step down the ramp, x 0.5 (feet at the centre height there) to x 0.4.
    const y = dc.getBodyFloorHeight(0.4, 0, rampHeight(0.5), STEP_DOWN)!;
    expect(y).toBeGreaterThanOrEqual(rampHeight(0.4) - 1e-6);
  });

  it('and the body can still walk back up from there', () => {
    const dc = rampWorld();
    const feet = dc.getBodyFloorHeight(0.4, 0, rampHeight(0.5), STEP_DOWN)!;
    const [dx] = dc.getAdjustedMovement({ x: 0.4, y: feet, z: 0 }, 0.07, 0);
    expect(dx).toBeCloseTo(0.07, 6);
  });

  it('walking down frame by frame never puts the feet under the ramp, and walking back climbs it', () => {
    const step = walker(rampWorld());
    let body: Body = { x: 3, z: 0, y: rampHeight(3) };
    let deepest = 0;
    while (body.x > 0.4) {
      body = step(body, -0.1);
      deepest = Math.max(deepest, rampHeight(body.x) - body.y);
    }
    expect(deepest).toBeLessThan(0.01);
    for (let i = 0; i < 30; i++) body = step(body, 0.07);
    expect(body.x).toBeGreaterThan(2);
    expect(body.y).toBeGreaterThanOrEqual(rampHeight(body.x) - 0.01);
  });
});

describe('BUG.ramp-foot-sink controls - the rule never holds a body up', () => {
  /** The upper floor ends at x 0, `drop` m over the lower floor that runs under it. */
  const ledge = (drop: number) => collider([floor(-6, 0, drop), floor(-6, 6, 0)]);

  for (const drop of [1, 3]) {
    it(`the floor follow past a ${drop} m ledge lands on the lower floor`, () => {
      // The follow alone: a precipice would hold a walking body on the higher ledge.
      const dc = ledge(drop);
      let y = drop;
      for (let i = 0; i < 20; i++) {
        const x = -0.5 + i * 0.1;
        y = dungeonBodyGroundY(dc, null, 0, STEP_DOWN, x, 0, x + 0.1, 0, y, y);
      }
      expect(y).toBeCloseTo(0, 6);
    });
  }

  it('a body walking off a 1 m ledge (within step-down reach) ends on the lower floor', () => {
    const step = walker(ledge(1));
    let body: Body = { x: -0.5, z: 0, y: 1 };
    for (let i = 0; i < 20; i++) body = step(body, 0.1);
    expect(body.x).toBeGreaterThan(1);
    expect(body.y).toBeCloseTo(0, 6);
  });

  it('walking down stairs steps down every tread to the bottom', () => {
    const riser = (x: number, top: number) => poly([x, -4, top - 0.25], [x, 4, top - 0.25], [x, 4, top], [x, -4, top]);
    const step = walker(collider([
      floor(-4, 0, 0.75), floor(0, 0.4, 0.5), floor(0.4, 0.8, 0.25), floor(0.8, 6, 0),
      riser(0, 0.75), riser(0.4, 0.5), riser(0.8, 0.25),
    ]));
    let body: Body = { x: -0.5, z: 0, y: 0.75 };
    const heights = [body.y];
    for (let i = 0; i < 25; i++) { body = step(body, 0.1); heights.push(body.y); }
    expect(body.x).toBeGreaterThan(1.5);
    expect(body.y).toBeCloseTo(0, 6);
    for (let i = 1; i < heights.length; i++) expect(heights[i]).toBeLessThanOrEqual(heights[i - 1] + 1e-6);
  });

  it('a floor overhead, above the search height, is never taken', () => {
    const dc = collider([floor(-4, 4, 0), floor(-4, 4, 1.2)]);
    expect(dc.getBodyFloorHeight(0, 0, 0, STEP_DOWN)).toBeCloseTo(0, 6);
  });
});

const PORTAL = dataPath('dat/client_portal.dat');
const CELL = dataPath('dat/client_cell_1.dat');
const datPresent = existsSync(PORTAL) && existsSync(CELL);

describe.skipIf(!datPresent)('BUG.ramp-foot-sink - the Holtburg academy ramp 0x86020328 (needs DAT files)', () => {
  const BX = 0x86 * 192;
  const BY = 0x02 * 192;
  const Z = BY - 70;
  /** The ramp's foot: z 9 west of it, rising 0.9 per metre to z 12. */
  const FOOT = BX + 61.67;
  const rampZ = (x: number): number => (x <= FOOT ? 9 : Math.min(12, 9 + (x - FOOT) * 0.9));
  let dc: DungeonCollision;

  beforeAll(async () => {
    const { EnvCellRenderer } = await import('../packages/renderer/src/world/EnvCellRenderer.js');
    const { SetupModelRenderer } = await import('../packages/renderer/src/models/SetupModelRenderer.js');
    const { ModelRenderer } = await import('../packages/renderer/src/models/ModelRenderer.js');
    const { MaterialFactory } = await import('../packages/renderer/src/models/MaterialFactory.js');
    const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
    const portalDb = openDat(PORTAL);
    const cellDb = openDat(CELL);
    const materials = new MaterialFactory(portalDb, new TextureManager(portalDb));
    const models = new ModelRenderer(portalDb, materials);
    const env = new EnvCellRenderer(portalDb, cellDb, materials, new SetupModelRenderer(portalDb, models), models);
    dc = new DungeonCollision();
    for (let c = 0x100; c <= 0x3ff; c++) {
      const cellId = (0x86020000 | c) >>> 0;
      const coll = env.getCellCollisionData(cellId);
      if (coll) dc.addCell(cellId, coll.cellStruct, coll.position);
    }
  }, 120_000);

  it('one step down near the foot keeps the feet on the ramp', () => {
    const x = FOOT + 0.43;
    const y = dc.getBodyFloorHeight(x, Z, rampZ(x + 0.1), STEP_DOWN)!;
    expect(y).toBeGreaterThanOrEqual(rampZ(x) - 0.01);
  });

  it('walking down the ramp never puts the feet under it, and walking back climbs it', () => {
    const step = walker(dc);
    let body: Body = { x: BX + 64.6, z: Z, y: rampZ(BX + 64.6) };
    let deepest = 0;
    while (body.x > FOOT + 0.43) {
      body = step(body, -0.1);
      deepest = Math.max(deepest, rampZ(body.x) - body.y);
    }
    expect(deepest).toBeLessThan(0.01);
    for (let i = 0; i < 20; i++) body = step(body, 0.07);
    expect(body.x).toBeGreaterThan(FOOT + 1.5);
    expect(body.y).toBeGreaterThanOrEqual(rampZ(body.x) - 0.01);
  });

  it('control: stepping off the floor into the stair shaft 0x860202C4 still drops to the z -6 floor', () => {
    let y = 0;
    for (let x = BX + 124; x < BX + 127; x += 0.1) {
      y = dungeonBodyGroundY(dc, null, 0x8602ffff, STEP_DOWN, x, BY - 130, x + 0.1, BY - 130, y, y);
    }
    expect(y).toBeCloseTo(-6, 3);
  });
});
