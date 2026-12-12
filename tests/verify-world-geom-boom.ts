/**
 * @ac/world-geom cameraBoom (acgl2 M6 prep): the third-person camera boom collision without three.js - the cylinder stage, the
 * hit rules, the clamp, the surface and dungeon compositions, and the mesh stage over plain parts.
 *
 * The pinned values in tests/_harness/worldGeomBoomGoldenValues.ts were recorded from the ORIGINAL three.js path
 * (DungeonCollision.getCameraDistance over a three Raycaster, surfaceViewerDistance, dungeonViewerDistance; tools/wg-boom-golden-gen.ts
 * at origin/main 917b021c), never by the code under test. Per pose: the ray stage for landFrom 0 and 2.5 with both boom floors and
 * the composed boom, as exact text (the same double, the sign of zero kept). Each pose is answered twice:
 *  - through the shipped three.js path (the mesh stage still casts three's Raycaster; the decisions and the compositions are now
 *    cameraBoom's), which must still give the recorded answer;
 *  - through the pure functions (boomRayDistance over plain parts read off the same meshes, tests/_harness/worldGeomBoomParts.ts),
 *    which must give it too, so the pure mesh stage is three's own Mesh.raycast distance for every pose.
 * The shipped answers of a world are all taken first, in the recorded order, because the collision keeps a cell hint between calls.
 *
 * Synthetic worlds always run. Real worlds (Holtburg A9B4 with every building and interior cell, the Facility Hub dungeon) need
 * the dats and skip without them.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import {
  BOOM_VIEWER_RADIUS, boomApartHitSkipped, boomCylinderBest, boomLandContactCounts, boomLandMeshSkipped, boomMeshDistance,
  boomRayAnswer, boomRayDistance, boomSphereClamp, CAMERA_MIN_BOOM, dungeonBoomDistance, surfaceBoomDistance, viewerBeginsIndoors, viewerLandFrom,
  type BoomApart, type BoomCylinder, type BoomMeshPart, type BoomSurfaceWorld,
} from '@ac/world-geom/cameraBoom.js';
import { PICK_DOUBLE_SIDE, PICK_FRONT_SIDE, type PickRay } from '@ac/world-geom/pickGeom.js';
import * as RetailCamera from '../packages/renderer/src/scene/RetailCamera.js';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import { DAT_PATHS } from './_harness/dat.js';
import { heapGrowthBytes, leastGrowth } from './_harness/heapGrowth.js';
import { buildRealDungeon, buildRealHoltburg, buildSyntheticDungeon, buildSyntheticSurface, oldAnswer, type BoomWorld } from './_harness/worldGeomBoomScene.js';
import { cylindersOfWorld, partsOfWorld, pureAnswer } from './_harness/worldGeomBoomParts.js';
import { REAL_BOOM_GOLDEN, SYNTH_BOOM_GOLDEN, type BoomSceneGolden } from './_harness/worldGeomBoomGoldenValues.js';

async function checkWorld(w: BoomWorld, golden: BoomSceneGolden): Promise<void> {
  expect(w.cases.length).toBe(golden.cases);
  expect(Object.keys(golden.answers).length).toBe(w.cases.length);
  const bad: string[] = [];
  let rayHits = 0, sphereClips = 0;
  // The shipped path first, in the recorded order.
  for (const c of w.cases) {
    const o = oldAnswer(w, c);
    if (o.line !== golden.answers[c.name]) bad.push(`shipped ${c.name}: ${o.line} != ${golden.answers[c.name]}`);
    if (o.ray < c.max) rayHits++;
    const f = Object.fromEntries(o.line.split(' ').map((t) => [t[0], Number(t.slice(2))]));
    if (f.s < f.d) sphereClips++;
  }
  expect(bad.slice(0, 8)).toEqual([]);
  expect(rayHits).toBe(golden.rayHits);
  expect(sphereClips).toBe(golden.sphereClips);
  // Then the pure functions over plain parts.
  const parts = partsOfWorld(w);
  const cyls = cylindersOfWorld(w);
  expect(parts.length).toBeGreaterThan(0);
  for (const c of w.cases) {
    const line = await pureAnswer(w, c, parts, cyls);
    if (line !== golden.answers[c.name]) bad.push(`pure ${c.name}: ${line} != ${golden.answers[c.name]}`);
  }
  expect(bad.slice(0, 8)).toEqual([]);
}

describe('@ac/world-geom cameraBoom - synthetic worlds vs the pre-extraction three.js boom', () => {
  it('surface world: every pose, the shipped path and the pure functions give the pinned answer, distance for distance', { timeout: 300000 }, async () => {
    const w = buildSyntheticSurface();
    await checkWorld(w, SYNTH_BOOM_GOLDEN.surface);
    expect(partsOfWorld(w).length).toBeGreaterThanOrEqual(19); // 10 land meshes, an instanced one of 3, and the cells' 6 meshes
    expect(cylindersOfWorld(w).length).toBe(7);
  });

  it('dungeon world: every pose, the shipped path and the pure functions give the pinned answer, distance for distance', { timeout: 300000 }, async () => {
    const w = buildSyntheticDungeon();
    await checkWorld(w, SYNTH_BOOM_GOLDEN.dungeon);
    expect(cylindersOfWorld(w).length).toBe(3);
  });

  it('positive controls: the poses meet meshes, cylinders, the clamp floor and the sphere stage', () => {
    for (const g of [SYNTH_BOOM_GOLDEN.surface, SYNTH_BOOM_GOLDEN.dungeon]) {
      expect(g.cases).toBeGreaterThanOrEqual(400);
      expect(g.rayHits).toBeGreaterThanOrEqual(g.cases * 0.2);
      expect(g.sphereClips).toBeGreaterThanOrEqual(20);
      // The land rule matters: landFrom 2.5 gives a different ray answer from landFrom 0 for a good share of the poses.
      const differs = Object.values(g.answers).filter((l) => /a:(\S+) b:(?!\1 )/.test(l)).length;
      expect(differs, 'landFrom 2.5 changes some answers').toBeGreaterThanOrEqual(3);
      // The floor: the same pose answers differently with the 0.5 m floor and CAMERA_MIN_BOOM somewhere.
      const floors = Object.values(g.answers).filter((l) => /a:(\S+) b:\S+ d:(?!\1 )/.test(l)).length;
      expect(floors, 'the boom floor changes some answers').toBeGreaterThanOrEqual(10);
    }
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal) || !existsSync(DAT_PATHS.cell))('@ac/world-geom cameraBoom - real worlds (end-of-retail DATs)', () => {
  let holtburg: BoomWorld, hub: BoomWorld;
  beforeAll(async () => {
    holtburg = await buildRealHoltburg(DAT_PATHS.portal, DAT_PATHS.cell);
    hub = await buildRealDungeon(DAT_PATHS.portal, DAT_PATHS.cell);
  }, 300_000);

  it('Holtburg A9B4: every outdoor and interior pose, shipped and pure', { timeout: 600000 }, async () => {
    expect(REAL_BOOM_GOLDEN).not.toBeNull();
    await checkWorld(holtburg, REAL_BOOM_GOLDEN!.holtburg);
    expect(REAL_BOOM_GOLDEN!.holtburg.rayHits).toBeGreaterThanOrEqual(100);
    expect(REAL_BOOM_GOLDEN!.holtburg.sphereClips).toBeGreaterThanOrEqual(20);
  });

  it('Facility Hub: every pose, shipped and pure', { timeout: 600000 }, async () => {
    expect(REAL_BOOM_GOLDEN).not.toBeNull();
    await checkWorld(hub, REAL_BOOM_GOLDEN!.hub);
    expect(REAL_BOOM_GOLDEN!.hub.rayHits).toBeGreaterThanOrEqual(50);
  });
});

// ---------------------------------------------------------------- the rules, literally

const NO_APART: BoomApart = { apart: () => false };
const ALL_APART: BoomApart = { apart: () => true };

function ray(oz: number, dz: number, far: number): PickRay {
  return { origin: { x: 0, y: 0, z: oz }, direction: { x: 0, y: 0, z: dz }, near: 0, far };
}

/** A 10 x 10 quad in the plane z = `z` (two triangles, wound so its front faces +z). */
function planePart(z: number, over: Partial<BoomMeshPart> = {}): BoomMeshPart {
  return {
    id: 0, world: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], side: PICK_DOUBLE_SIDE, indices: [0, 1, 2, 0, 2, 3],
    positions: new Float32Array([-5, -5, z, 5, -5, z, 5, 5, z, -5, 5, z]), landMesh: false, envCellId: -1, ...over,
  };
}

describe('@ac/world-geom cameraBoom - the hit rules', () => {
  it('a land contact counts once the sphere centre would be at or past landFrom', () => {
    expect(boomLandContactCounts(3, 2.5)).toBe(true);
    // the 0.0002 physics epsilon: a contact 0.0001 short of landFrom still counts, 0.0003 short does not
    expect(boomLandContactCounts(2.5 + 0.3 - 0.0001, 2.5)).toBe(true);
    expect(boomLandContactCounts(2.5 + 0.3 - 0.0003, 2.5)).toBe(false);
    expect(boomLandContactCounts(2.7, 2.5)).toBe(false);
    expect(boomLandContactCounts(100, Infinity)).toBe(false);
    expect(boomLandContactCounts(0.31, 0)).toBe(true);
    expect(boomLandContactCounts(0.2, 0)).toBe(false);
    expect(BOOM_VIEWER_RADIUS).toBe(DungeonCollision.VIEWER_SPHERE_RADIUS);
  });

  it('a land mesh is skipped only with a positive landFrom and before it; an apart source is skipped outright at landFrom 0', () => {
    expect(boomLandMeshSkipped(1, true, 0)).toBe(false);
    expect(boomLandMeshSkipped(1, true, 2.5)).toBe(true);
    expect(boomLandMeshSkipped(3, true, 2.5)).toBe(false);
    expect(boomLandMeshSkipped(1, false, 2.5)).toBe(false);
    expect(boomApartHitSkipped(100, 0)).toBe(true);
    expect(boomApartHitSkipped(1, 2.5)).toBe(true);
    expect(boomApartHitSkipped(3, 2.5)).toBe(false);
  });

  it('the answer stops a viewer radius short of the contact, never beyond maxDist, never below the floor; no contact is maxDist', () => {
    expect(boomRayAnswer(5, 3.3, 3, 0.5)).toBe(3); // nothing met inside the reach
    expect(boomRayAnswer(3.3, 3.3, 3, 0.5)).toBe(3);
    expect(boomRayAnswer(2, 3.3, 3, 0.5)).toBeCloseTo(1.7, 12);
    expect(boomRayAnswer(3.2, 3.3, 3, 0.5)).toBe(2.9000000000000004); // a contact in the last viewer radius still shortens it
    expect(boomRayAnswer(0.4, 3.3, 3, 0.5)).toBe(0.5); // the old floor
    expect(boomRayAnswer(0.32, 3.3, 3, CAMERA_MIN_BOOM)).toBe(CAMERA_MIN_BOOM); // 0.02 m of boom: the floor
    expect(boomRayAnswer(0.4, 3.3, 3, CAMERA_MIN_BOOM)).toBeCloseTo(0.1, 12);
  });

  it('a sphere contact replaces the ray only when nearer, floored, never longer', () => {
    expect(boomSphereClamp(3, 2, CAMERA_MIN_BOOM)).toBe(2);
    expect(boomSphereClamp(3, 3, CAMERA_MIN_BOOM)).toBe(3);
    expect(boomSphereClamp(3, 4, CAMERA_MIN_BOOM)).toBe(3);
    expect(boomSphereClamp(3, 0, CAMERA_MIN_BOOM)).toBe(CAMERA_MIN_BOOM);
    expect(boomSphereClamp(0.03, 0, CAMERA_MIN_BOOM)).toBe(0.03); // a contact nearer than the floor does not lift the boom past an earlier clip
  });

  it('a cylinder ahead is met at the padded disc; behind, off to the side, inside, above or below it is not', () => {
    const cyl = (over: Partial<BoomCylinder> = {}): BoomCylinder => ({ x: 0, z: 5, radius: 1, bottomY: -Infinity, topY: Infinity, inCell: false, envCellId: 0, ...over });
    const hit = (c: BoomCylinder, dirZ = 1, landFrom = 0, apart: BoomApart = NO_APART, best = 99): number => boomCylinderBest(c, 0, 1.5, 0, 0, dirZ, 1, landFrom, best, apart);
    expect(hit(cyl())).toBe(3.75); // 5 - (1 + 0.25)
    expect(hit(cyl(), -1)).toBe(99); // behind the pivot
    expect(hit(cyl({ x: 4 }))).toBe(99); // misses
    expect(hit(cyl({ z: 0.5 }))).toBe(99); // the pivot is inside the padded disc: keep the boom
    expect(hit(cyl({ bottomY: 5 }))).toBe(99); // a canopy above the pivot's height (with its 0.5 m slack)
    expect(hit(cyl({ topY: 0.5 }))).toBe(99);
    expect(hit(cyl({ bottomY: 2 }))).toBe(3.75); // within the slack
    expect(hit(cyl(), 1, 0, NO_APART, 2)).toBe(2); // a nearer contact is kept
    expect(hit(cyl(), 1, 10)).toBe(99); // a land cylinder before landFrom
    expect(hit(cyl({ inCell: true }), 1, 10)).toBe(3.75); // a cell static counts whatever landFrom says
    expect(hit(cyl({ envCellId: 7 }), 1, 0, ALL_APART)).toBe(99); // apart from the pivot's cells, outdoors-rule
    expect(hit(cyl({ envCellId: 7 }), 1, 0, NO_APART)).toBe(3.75);
    expect(hit(cyl({ envCellId: 7 }), 1, 1, ALL_APART)).toBe(3.75); // apart, but the land cells are reached (3.75 - 0.3 >= 1)
  });

  it('the mesh stage: both faces count, a grazing ray misses, the nearest accepted hit wins, landFrom and apart gate parts', () => {
    expect(boomMeshDistance([planePart(4)], ray(0, 1, 10), 0, NO_APART)).toBe(4);
    expect(boomMeshDistance([planePart(4)], ray(8, -1, 10), 0, NO_APART)).toBe(4); // from behind the plane
    expect(boomMeshDistance([planePart(4, { side: PICK_FRONT_SIDE })], ray(8, -1, 10), 0, NO_APART)).toBe(4); // the cast makes every material double sided... but a part built FRONT still culls (the caller passes DOUBLE)
    expect(boomMeshDistance([planePart(4)], { origin: { x: 0, y: 0, z: 0 }, direction: { x: 1, y: 0, z: 0 }, near: 0, far: 10 }, 0, NO_APART)).toBe(10); // parallel to the plane
    expect(boomMeshDistance([planePart(6), planePart(4)], ray(0, 1, 10), 0, NO_APART)).toBe(4);
    expect(boomMeshDistance([planePart(4)], ray(0, 1, 4), 0, NO_APART)).toBe(4); // a hit at exactly far is no hit: far is the answer
    expect(boomMeshDistance([planePart(4, { landMesh: true })], ray(0, 1, 10), 5, NO_APART)).toBe(10); // before landFrom
    expect(boomMeshDistance([planePart(4, { landMesh: true }), planePart(6.5, { landMesh: true })], ray(0, 1, 10), 5, NO_APART)).toBe(6.5); // the part's nearer hit fails the rule, a farther one would pass
    expect(boomMeshDistance([planePart(4, { envCellId: 9 })], ray(0, 1, 10), 0, ALL_APART)).toBe(10);
    expect(boomMeshDistance([planePart(4, { envCellId: 9 })], ray(0, 1, 10), 0, NO_APART)).toBe(4);
    expect(boomMeshDistance([planePart(4, { envCellId: 9 })], ray(0, 1, 10), 5, ALL_APART)).toBe(10);
  });

  it('boomRayDistance: a plane ahead stops the boom a viewer radius short; no parts and no cylinders leave maxDist; a zero boom is maxDist', () => {
    const pivot = { x: 0, y: 0, z: 0 };
    const d = (parts: BoomMeshPart[], cyls: BoomCylinder[] = [], bz = 3, max = 3): number => boomRayDistance(parts, cyls, NO_APART, pivot, 0, bz, max, 0, 0, 0.5);
    expect(d([planePart(2)])).toBeCloseTo(1.7, 12);
    expect(d([])).toBe(3);
    expect(d([planePart(2)], [], 0)).toBe(3); // zero boom vector
    expect(d([], [{ x: 0, z: 2, radius: 0.25, bottomY: -Infinity, topY: Infinity, inCell: false, envCellId: 0 }])).toBeCloseTo(1.2, 12); // 2 - 0.5 (pad) - 0.3
  });
});

describe('@ac/world-geom cameraBoom - the compositions', () => {
  const pivot = { x: 0, y: 1.5, z: 0 };
  const stub = (over: Partial<BoomSurfaceWorld['collision']> = {}, terrain = 99, seenOutside = true): BoomSurfaceWorld => ({
    collision: {
      getCameraDistance: () => 3, findCellContaining: () => 0, viewerReachesLand: () => true, viewerSphereContact: () => 99, ...over,
    },
    terrain: { getCameraDistance: () => terrain },
    seenOutside: () => seenOutside,
  });

  it('surface: the nearer of ray and terrain, then the sphere only when it is nearer, floored', () => {
    expect(surfaceBoomDistance(stub(), 1, pivot, 0, 0.8, 2.75, 3)).toBe(3);
    expect(surfaceBoomDistance(stub({}, 2), 1, pivot, 0, 0.8, 2.75, 3)).toBe(2);
    expect(surfaceBoomDistance(stub({ viewerSphereContact: () => 1.1 }), 1, pivot, 0, 0.8, 2.75, 3)).toBe(1.1);
    expect(surfaceBoomDistance(stub({ viewerSphereContact: () => 0 }), 1, pivot, 0, 0.8, 2.75, 3)).toBe(CAMERA_MIN_BOOM);
    expect(surfaceBoomDistance(stub({ getCameraDistance: () => 0 }), 1, pivot, 0, 0.8, 2.75, 3)).toBe(0); // a zero ray skips the sphere
    expect(surfaceBoomDistance(stub(), 1, pivot, 0, 0, 0, 3)).toBe(3); // a zero boom skips the sphere
  });

  it('surface from an env cell: the land cells are reached where viewerReachesLand says, and carried to the ray, the terrain and the sphere', () => {
    const seen: { ray?: number; sphere?: number | undefined; terrain?: unknown } = {};
    const w: BoomSurfaceWorld = {
      collision: {
        getCameraDistance: (_p, _bx, _bz, _m, _by, landFrom) => { seen.ray = landFrom; return 3; },
        findCellContaining: () => 0x100,
        viewerReachesLand: (_x, _y, z) => z >= 1.1, // the third argument is the render-world height
        viewerSphereContact: (_p, _dx, _dy, _dz, _l, surface) => { seen.sphere = surface?.landFrom; return 99; },
      },
      terrain: { getCameraDistance: (_a, _b, _c, _d, _e, _f, _g, viewer) => { seen.terrain = viewer && { ...viewer }; return 99; } },
      seenOutside: () => true,
    };
    surfaceBoomDistance(w, 0x100, { x: 0, y: 0, z: 0 }, 0, 2.75, 0, 3); // straight up: height = t
    expect(seen.ray).toBeCloseTo(1.2, 9); // the first 0.3 m step with height >= 1.1: t = 0.3, 0.6, 0.9, 1.2
    expect(seen.sphere).toBe(seen.ray);
    expect(seen.terrain).toEqual({ landFrom: seen.ray, beganIndoors: true });
    expect(viewerBeginsIndoors(0x100, 0, true)).toBe(false);
    expect(viewerBeginsIndoors(0x100, 0x101, true)).toBe(true);
    expect(viewerBeginsIndoors(0x100, 0, false)).toBe(true);
    expect(viewerBeginsIndoors(0x1, 0x101, false)).toBe(false);
    expect(viewerLandFrom(1, 0.3, (t) => t >= 0.85)).toBeCloseTo(0.9, 12);
    expect(viewerLandFrom(1, 0.3, () => false)).toBe(Infinity);
  });

  it('dungeon: the ray, then the sphere only when nearer', () => {
    const col = (ray: number, sphere: number) => ({ getCameraDistance: () => ray, viewerSphereContact: () => sphere });
    expect(dungeonBoomDistance(col(3, 99), pivot, 0, 0.8, 2.75, 3)).toBe(3);
    expect(dungeonBoomDistance(col(3, 1), pivot, 0, 0.8, 2.75, 3)).toBe(1);
    expect(dungeonBoomDistance(col(3, 0), pivot, 0, 0.8, 2.75, 3)).toBe(CAMERA_MIN_BOOM);
    expect(dungeonBoomDistance(col(0, 0), pivot, 0, 0.8, 2.75, 3)).toBe(0);
  });

  it('the client re-exports the very same constants and rules (RetailCamera)', () => {
    expect(RetailCamera.CAMERA_MIN_BOOM).toBe(CAMERA_MIN_BOOM);
    expect(RetailCamera.viewerBeginsIndoors).toBe(viewerBeginsIndoors);
    expect(RetailCamera.viewerLandFrom).toBe(viewerLandFrom);
  });
});

describe('@ac/world-geom cameraBoom - no per-frame allocation', () => {
  // What the three.js client runs per frame is the cylinder stage, the answer, the sphere clamp and the compositions, so those are
  // pinned at zero. boomRayDistance (the whole mesh stage in one call, for acgl2) is NOT pinned: measured on net10/V8 it grows ~170 B
  // a call, no objects, only doubles that V8 boxes when the nested calls are too big to inline; the pieces it calls each measure zero.
  it('the per-frame pieces allocate nothing (positive control: a fresh record per call does)', () => {
    const parts = [planePart(2), planePart(6, { landMesh: true })];
    const cyls: BoomCylinder[] = [{ x: 0.2, z: 4, radius: 0.5, bottomY: -Infinity, topY: Infinity, inCell: false, envCellId: 0 }];
    const pivot = { x: 0, y: 0, z: 0 };
    const ray: PickRay = { origin: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 0, z: 1 }, near: 0, far: 10 };
    boomMeshDistance(parts, ray, 0, NO_APART); // the parts' spheres are computed and stored on the first call
    const world = {
      collision: {
        getCameraDistance: () => 2,
        findCellContaining: () => 0x100, viewerReachesLand: (_x: number, _y: number, z: number) => z > 1, viewerSphereContact: () => 99,
      },
      terrain: { getCameraDistance: () => 99 },
      seenOutside: () => true,
    };
    const grew = leastGrowth(() => {
      boomCylinderBest(cyls[0], 0, 0, 0, 0, 1, 1, 0, 99, NO_APART);
      boomRayAnswer(2, 3.3, 3, 0.5);
      boomSphereClamp(3, 2, 0.05);
      boomMeshDistance(parts, ray, 0, NO_APART);
      boomMeshDistance(parts, ray, 2, NO_APART);
      surfaceBoomDistance(world, 0x100, pivot, 0, 0.5, 3, 3.5);
      surfaceBoomDistance(world, 1, pivot, 0, 0.5, 3, 3.5);
    }, 100000);
    const control = heapGrowthBytes(() => { (globalThis as { __sink?: unknown }).__sink = [{ x: 1, y: 2, z: 3 }]; }, 100000);
    expect(control).toBeGreaterThan(1_000_000);
    expect(grew).toBeLessThan(1_048_576);
  });
});
