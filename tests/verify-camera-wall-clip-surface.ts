/**
 * BUG.camera-wall-clip-surface - outdoors and in a town the third-person camera sometimes ended a few centimetres off a
 * building's wall (or in a doorway's jamb, a column, a scenery cylinder) and the frame showed the void behind it. The dungeon
 * fix (verify-camera-wall-clip) swept the 0.3 m viewer sphere; this is the surface path (ViewerBoom.surfaceViewerDistance:
 * outdoor cells, surface building env cells, building shells, land objects).
 *
 * Retail sweeps the 0.3 m viewer SPHERE from the pivot to the sought position over the cell array (SmartBox::update_viewer
 * @ 00453ce0: CTransition, init_sphere(viewer_sphere), IsViewer | PathClipped | FreeRotate | PerfectClip), meeting every
 * object's part BSP and the buildings' shells alike (CPhysicsObj::FindObjCollisions @ 0050f050) with no minimum boom. The web
 * client's surface clip was a RAY over the render meshes plus the terrain (DungeonCollision.getCameraDistance), with 0.3 m
 * taken off along the ray and a 0.5 m floor, which
 *  - leaves the eye 0.3 * sin(angle) off a wall the boom runs along at a shallow angle, and does not stop at all for a boom
 *    that just misses a doorway's jamb, so the near-plane corners (0.14 - 0.25 m from the eye) cross the wall;
 *  - never saw a land object whose physics BSP has no render mesh, and padded a cylinder by 0.25 m, not the sphere's 0.3 m;
 *  - put the eye up to 0.45 m inside a wall the player stood against (the 0.5 m floor).
 *
 * The cell rule (retail's landFrom / beganIndoors scope: from an env cell the land cells count only from the step that
 * reaches an outside portal) is carried into the sweep: viewerSphereContact's `surface` option.
 *
 * The synthetic cases run on CI. The Holtburg case (A9B4, end-of-retail DATs) needs ACJS_DAT_DIR (for example
 * $HOME/ace-dats), or it is skipped and the run still prints passed.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import { makePlane, TerrainCollision, type PhysicsPolygon } from '@ac/shared';
import { DungeonCollision, collisionKey } from '../packages/renderer/src/world/DungeonCollision.js';
import { surfaceViewerDistance, type SurfaceViewerWorld } from '../packages/renderer/src/scene/ViewerBoom.js';
import { CAMERA_MIN_BOOM } from '../packages/renderer/src/scene/RetailCamera.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { clipStats } from './_harness/clipStats.js';
import { loadCollisionMeshes, loadCollisionParts, partsOfRoots, cellGeometryGroup } from './_harness/worldGeomBoomScene.js';
import type { BoomMeshPart } from '@ac/world-geom/cameraBoom.js';

type V3 = [number, number, number];
const IDQ = { w: 1, x: 0, y: 0, z: 0 };
const R = DungeonCollision.VIEWER_SPHERE_RADIUS;
const OUTDOOR = 0x00000001;
const CELL = 0x00000100;

function quad(a: V3, b: V3, c: V3, d: V3): PhysicsPolygon {
  const vertices = [a, b, c, d].map(([x, y, z]) => ({ x, y, z }));
  return { vertices, plane: makePlane(vertices), numPts: 4 };
}

/** A closed box GfxObj with a physics BSP, x in [-hx, hx], y in [-hy, hy], z in [0, h] (AC axes, part-local). */
function boxGfx(hx: number, hy: number, h: number) {
  const polys = [
    quad([hx, -hy, h], [hx, -hy, 0], [hx, hy, 0], [hx, hy, h]),
    quad([-hx, hy, h], [-hx, hy, 0], [-hx, -hy, 0], [-hx, -hy, h]),
    quad([hx, hy, h], [hx, hy, 0], [-hx, hy, 0], [-hx, hy, h]),
    quad([-hx, -hy, h], [-hx, -hy, 0], [hx, -hy, 0], [hx, -hy, h]),
    quad([-hx, -hy, h], [hx, -hy, h], [hx, hy, h], [-hx, hy, h]),
    quad([hx, -hy, 0], [-hx, -hy, 0], [-hx, hy, 0], [hx, hy, 0]),
  ];
  const physicsPolygons = new Map<number, unknown>();
  const vertices = new Map<number, unknown>();
  let vi = 0;
  polys.forEach((p, pi) => {
    const idx: number[] = [];
    for (const v of p.vertices) { vertices.set(vi, { origin: v, normal: { x: 0, y: 0, z: 1 }, uvs: [] }); idx.push(vi++); }
    physicsPolygons.set(pi, { vertexIndices: idx, numVertices: 4, stippling: 0, sidesType: 0, portalIndex: -1, polyId: pi });
  });
  return {
    physicsBSP: { rootNode: { type: 'LEAF', solid: 0, sphere: { origin: { x: 0, y: 0, z: h / 2 }, radius: Math.hypot(hx, hy, h / 2) + 0.1 }, inPolys: polys.map((_, i) => i) } },
    drawingBSP: null,
    physicsPolygons,
    vertexArray: { vertices },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}

/** The camera step's boom: back `back` m and up `up` m in the horizontal direction (dirX, dirZ) (THREE). */
function boom(dirX: number, dirZ: number, back = 2.75, up = 0.825) {
  const h = Math.hypot(dirX, dirZ);
  return { x: (dirX / h) * back, y: up, z: (dirZ / h) * back, len: Math.hypot(back, up) };
}
const B = boom(0, 1);
/** Boom metres per horizontal metre. */
const PER_METRE = B.len / 2.75;

function flatTerrain(z: number): TerrainCollision {
  const t = new TerrainCollision();
  t.setLandblock(0, 0, { heights: new Array(81).fill(z), blockX: 0, blockY: 0 });
  return t;
}

/** A surface collision world over a terrain nothing reaches (z -50) unless `terrainZ` says otherwise. */
function world(dc: DungeonCollision, terrainZ = -50, seenOutside = true): SurfaceViewerWorld {
  return { collision: dc, terrain: flatTerrain(terrainZ), seenOutside: () => seenOutside };
}

let n = 0;
/** A building shell part (physics BSP, landCell) whose centre is AC (cx, cy), floor z0, size 2hx x 2hy x h. */
const shell = (dc: DungeonCollision, cx: number, cy: number, z0: number, hx: number, hy: number, h: number): void =>
  dc.addGfxObjCollision(collisionKey.building(0, n++, 'p', 0), boxGfx(hx, hy, h), { x: cx, y: cy, z: z0 }, IDQ, 0, 0, 1, { building: true });
/** A landblock static's part BSP (a land object: physics only, no render mesh). */
const landStatic = (dc: DungeonCollision, cx: number, cy: number, z0: number, hx: number, hy: number, h: number): void =>
  dc.addGfxObjCollision(collisionKey.landblockStatic(0, n++, 'p', 0), boxGfx(hx, hy, h), { x: cx, y: cy, z: z0 }, IDQ, 0, 0);
/** An env cell static's part BSP. */
const cellStatic = (dc: DungeonCollision, cell: number, cx: number, cy: number, z0: number, hx: number, hy: number, h: number): void =>
  dc.addGfxObjCollision(collisionKey.cellStatic(cell, n++, 'p', 0), boxGfx(hx, hy, h), { x: cx, y: cy, z: z0 }, IDQ, 0, 0);
/** A render mesh wall (what the ray sees): a plane, normal along THREE x, at THREE x, over z in [zMin, zMax]. */
function wallMeshAtX(x: number, zCentre: number, width: number): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.PlaneGeometry(width, 40), new THREE.MeshBasicMaterial());
  m.rotation.y = Math.PI / 2;
  m.position.set(x, 1.5, zCentre);
  return m;
}

describe('surface: the viewer sphere meets a building shell, a doorway jamb and land objects the ray misses', () => {
  // Outdoors the pivot is at AC (50, 20, 1.5) = THREE (50, 1.5, 20); the player looks toward -z, the boom runs back along +z (AC +y).
  const pivot = new THREE.Vector3(50, 1.5, 20);
  const dist = (w: SurfaceViewerWorld, p = pivot, b = B, max = b.len, cell = OUTDOOR): number => surfaceViewerDistance(w, cell, p, b.x, b.y, b.z, max);

  it('a boom at a shallow angle to a shell wall keeps the eye a viewer radius off its plane (the ray left 0.3 * sin(angle))', () => {
    // A long wall along AC y at x = 53: a render mesh for the ray, a shell BSP for the sphere.
    const dc = new DungeonCollision();
    loadCollisionMeshes(dc, [wallMeshAtX(53, 20, 60)]);
    shell(dc, 53.1, 20, -2, 0.1, 30, 14);
    const angle = 20 * Math.PI / 180; // the boom's heading off the wall's line
    const b = { x: Math.sin(angle) * 2.75, y: 0.825, z: Math.cos(angle) * 2.75, len: 0 };
    b.len = Math.hypot(b.x, b.y, b.z);
    const ray = dc.getCameraDistance(pivot, b.x, b.z, 12, b.y);
    const swept = dist(world(dc), pivot, b, 12);
    const clearance = (d: number) => 53 - (pivot.x + (b.x / b.len) * d);
    expect(clearance(ray)).toBeLessThan(R - 0.15); // the defect: the eye is closer to the plane than the viewer sphere
    expect(clearance(swept)).toBeGreaterThanOrEqual(R - 0.02);
  });

  it('a boom that just misses a doorway jamb\'s edge stops a viewer radius short of the jamb\'s face (the ray was not stopped at all)', () => {
    // The jamb: AC x 44..50, y 22..23, 3 m tall. The boom runs along x = 50.1: 0.1 m clear of its edge.
    const dc = new DungeonCollision();
    const box = new THREE.Mesh(new THREE.BoxGeometry(6, 3, 1), new THREE.MeshBasicMaterial());
    box.position.set(47, 1.5, 22.5);
    loadCollisionMeshes(dc, [box]);
    shell(dc, 47, 22.5, 0, 3, 0.5, 3);
    const p = new THREE.Vector3(50.1, 1.5, 20);
    expect(dc.getCameraDistance(p, B.x, B.z, B.len, B.y)).toBeCloseTo(B.len, 6); // the ray misses the edge
    const swept = dist(world(dc), p);
    // The sphere centre stops 0.3 m before the face at AC y = 22: 1.7 m of horizontal boom.
    expect(swept).toBeCloseTo((22 - R - 20) * PER_METRE, 1);
    // 0.5 m clear of the edge: the sphere passes it, nothing changes.
    expect(dist(world(dc), new THREE.Vector3(50.5, 1.5, 20))).toBeCloseTo(B.len, 6);
  });

  it('a scenery cylinder 0.02 m outside the ray\'s padding (0.25) but inside the sphere\'s (0.3) stops the boom', () => {
    const dc = new DungeonCollision();
    dc.addCylinderObstacle(collisionKey.scenery(0, 0, 'c', 0), 50.67, 22.5, 0.4, 0, 3);
    expect(dc.getCameraDistance(pivot, B.x, B.z, B.len, B.y)).toBeCloseTo(B.len, 6); // the ray's 0.65 m padding misses it
    const swept = dist(world(dc));
    expect(swept).toBeLessThan(B.len - 0.3);
    // The sphere centre is 0.4 + 0.3 from the cylinder's axis when it stops.
    const eyeZ = pivot.z + (B.z / B.len) * swept;
    expect(Math.hypot(0.67, eyeZ - 22.5)).toBeCloseTo(0.4 + R, 1);
  });

  it('a land object with a physics BSP and no render mesh (a column) behind the player stops the boom a viewer radius short of its face', () => {
    const dc = new DungeonCollision();
    landStatic(dc, 50, 22.3, 0, 0.5, 0.5, 3); // its near face at AC y = 21.8
    const ray = dc.getCameraDistance(pivot, B.x, B.z, B.len, B.y);
    expect(ray).toBeCloseTo(B.len, 6); // the ray never saw it
    expect(dist(world(dc))).toBeCloseTo((21.8 - R - 20) * PER_METRE, 1);
  });

  it('the boom moving AWAY from a column the pivot touches is not stopped by it', () => {
    const dc = new DungeonCollision();
    landStatic(dc, 50, 19.7, 0, 0.5, 0.2, 3); // its face at y 19.9, 0.1 m behind the player: the sphere overlaps it, the boom runs +y, away
    expect(dist(world(dc))).toBeCloseTo(B.len, 6);
  });

  it('the 0.5 m minimum boom is gone: a render-mesh wall 0.4 m behind the pivot puts the eye where the ray puts it, not 0.1 m inside the wall', () => {
    const dc = new DungeonCollision();
    const wall = new THREE.Mesh(new THREE.PlaneGeometry(40, 40), new THREE.MeshBasicMaterial());
    wall.position.set(50, 1.5, 20.4);
    loadCollisionMeshes(dc, [wall]);
    const d = dist(world(dc));
    expect(d).toBeLessThan(0.2);
    expect(d).toBeGreaterThanOrEqual(CAMERA_MIN_BOOM);
  });

  it('a shell wall 0.33 m behind (the player\'s own standing distance) leaves the 0.05 m minimum boom, never less', () => {
    const dc = new DungeonCollision();
    shell(dc, 50, 20.43, -2, 6, 0.1, 8);
    expect(dist(world(dc))).toBeCloseTo(CAMERA_MIN_BOOM, 6);
  });

  it('a sphere contact nearer than the minimum boom never lifts the boom past an earlier (terrain) clip', () => {
    const stub = {
      collision: { getCameraDistance: () => 3, findCellContaining: () => 0, viewerReachesLand: () => true, viewerReachesLandFrom: () => true, viewerSphereContact: () => 0.01 },
      terrain: { getCameraDistance: () => 0.02 },
      seenOutside: () => true,
    } as unknown as SurfaceViewerWorld;
    expect(surfaceViewerDistance(stub, OUTDOOR, pivot, B.x, B.y, B.z, B.len)).toBeLessThanOrEqual(0.02);
    // ...while a contact under the floor with a longer ray still floors at the minimum boom.
    const longer = { ...stub, terrain: { getCameraDistance: () => 3 } } as unknown as SurfaceViewerWorld;
    expect(surfaceViewerDistance(longer, OUTDOOR, pivot, B.x, B.y, B.z, B.len)).toBeCloseTo(CAMERA_MIN_BOOM, 9);
  });

  describe('the terrain composes with the sphere: the nearer of the two', () => {
    const down = boom(0, 1, 2.75, -1.5); // a boom running down into the ground
    const downPivot = new THREE.Vector3(50, 1.5, 20);
    it('terrain nearer than a column: the terrain\'s answer', () => {
      const dc = new DungeonCollision();
      landStatic(dc, 50, 26, 0, 0.5, 0.5, 3);
      const terrainOnly = flatTerrain(0).getCameraDistance(50, 1.5, 20, down.x, down.z, down.len, down.y);
      expect(terrainOnly).toBeLessThan(down.len);
      expect(surfaceViewerDistance(world(dc, 0), OUTDOOR, downPivot, down.x, down.y, down.z, down.len)).toBeCloseTo(terrainOnly, 6);
    });
    it('a column nearer than the terrain: the sphere\'s answer', () => {
      const dc = new DungeonCollision();
      landStatic(dc, 50, 21.6, 0, 0.5, 0.5, 3); // its near face at AC y = 21.1
      const columnOnly = surfaceViewerDistance(world(dc, -50), OUTDOOR, downPivot, down.x, down.y, down.z, down.len);
      const terrainOnly = flatTerrain(0).getCameraDistance(50, 1.5, 20, down.x, down.z, down.len, down.y);
      expect(columnOnly).toBeLessThan(terrainOnly - 0.3);
      expect(surfaceViewerDistance(world(dc, 0), OUTDOOR, downPivot, down.x, down.y, down.z, down.len)).toBeCloseTo(columnOnly, 2); // bisection steps scale with the limit
    });
  });
});

// ── A synthetic surface cell with an outside portal (as verify-bug-viewer-cell-rule's), with land objects around it ──

type PolyList = V3[][];
function polyMesh(polys: PolyList) {
  const vertices = new Map<number, unknown>();
  const polygons = new Map<number, unknown>();
  let vi = 0;
  polys.forEach((p, pi) => {
    const idx: number[] = [];
    for (const [x, y, z] of p) { vertices.set(vi, { origin: { x, y, z }, normal: { x: 0, y: 0, z: 1 }, uvs: [] }); idx.push(vi++); }
    polygons.set(pi, { vertexIndices: idx, numPts: idx.length, stippling: 0, sidesType: 0, posSurface: 0, negSurface: 0, posUVIndices: [], negUVIndices: [] });
  });
  const pts = polys.flat();
  const c = pts.reduce((a, [x, y, z]) => [a[0] + x / pts.length, a[1] + y / pts.length, a[2] + z / pts.length], [0, 0, 0]);
  const r = Math.max(...pts.map(([x, y, z]) => Math.hypot(x - c[0], y - c[1], z - c[2])));
  const leaf = { type: 'LEAF', solid: 0, sphere: { origin: { x: c[0], y: c[1], z: c[2] }, radius: r }, inPolys: [...polygons.keys()] };
  return { vertexArray: { vertices }, polygons, leaf };
}

function boxCellBsp() {
  const planes: [V3, number][] = [[[1, 0, 0], 5], [[-1, 0, 0], 5], [[0, 1, 0], 2], [[0, -1, 0], 2], [[0, 0, 1], 1], [[0, 0, -1], 4]];
  let node: unknown;
  for (const [[x, y, z], distance] of planes.reverse()) node = { splittingPlane: { normal: { x, y, z }, distance }, posNode: node };
  return node;
}

/** The room: floor at z 0 (cell-local), x -5..5, y -2..2; polygon 1, across its west end (global x 15), its outside portal. */
function room() {
  const m = polyMesh([
    [[-5, -2, 0], [5, -2, 0], [5, 2, 0], [-5, 2, 0]],
    [[-5, 2, 3], [-5, -2, 3], [-5, -2, 0], [-5, 2, 0]],
  ]);
  const floorOnly = new Map([[0, m.polygons.get(0)]]);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { vertexArray: m.vertexArray, polygons: m.polygons, portals: [1], physicsPolygons: floorOnly, physicsBSP: { rootNode: { ...m.leaf, inPolys: [0] } }, cellBSP: { rootNode: boxCellBsp() }, drawingBSP: null } as any;
}

describe('surface: the cell rule (landFrom / beganIndoors / outside portal) holds in the sphere sweep', () => {
  /** The room at global x 15..25, y 18..22 (centre (20, 20)); the pivot THREE (x, 1.5, 20), floor at z 0. */
  function cellWorld(terrainZ = -50, sealed = false): { dc: DungeonCollision; w: SurfaceViewerWorld } {
    const dc = new DungeonCollision();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    dc.addCell(CELL, room(), { origin: { x: 20, y: 20, z: 0 }, orientation: IDQ } as any, sealed ? [] : [1]);
    loadCollisionMeshes(dc, []);
    return { dc, w: world(dc, terrainZ, !sealed) };
  }
  const west = boom(-1, 0);
  const east = boom(1, 0);
  const pivotAt = (x: number) => new THREE.Vector3(x, 1.5, 20);
  const run = (w: SurfaceViewerWorld, cell: number, x: number, b: ReturnType<typeof boom>): number => surfaceViewerDistance(w, cell, pivotAt(x), b.x, b.y, b.z, b.len);

  it('standing in the doorway outdoors, the boom trailing back into the building meets a cell static the ray never sees', () => {
    const { dc, w } = cellWorld();
    cellStatic(dc, CELL, 17.25, 20, 0, 0.25, 1.9, 3); // a slab across the room, its west face at x 17
    const x = 14.6;
    expect(dc.getCameraDistance(pivotAt(x), east.x, east.z, east.len, east.y)).toBeCloseTo(east.len, 6);
    expect(run(w, OUTDOOR, x, east)).toBeCloseTo((17 - R - x) * (east.len / 2.75), 1);
  });

  it('...the same standing in the cell\'s doorway (the cell is the player\'s: landFrom 0, the portal plane within the radius)', () => {
    const { dc, w } = cellWorld();
    cellStatic(dc, CELL, 17.25, 20, 0, 0.25, 1.9, 3);
    const x = 15.2;
    expect(run(w, CELL, x, east)).toBeCloseTo((17 - R - x) * (east.len / 2.75), 1);
  });

  it('deep in the cell a land object (a landblock static) between the pivot and the portal is no wall, and the terrain overhead is none either', () => {
    // The land static's east face at x 18.6, in the room's space: reached from the cell only from landFrom (the portal), never here.
    const { dc, w } = cellWorld(1.4);
    landStatic(dc, 18.5, 20, 0, 0.1, 1.9, 3);
    expect(run(w, CELL, 20, west)).toBeCloseTo(west.len, 6);
    // Outdoors the same static IS a wall: the scope is the viewer's, not the object's.
    const outdoors = cellWorld(-50);
    landStatic(outdoors.dc, 18.5, 20, 0, 0.1, 1.9, 3);
    expect(run(outdoors.w, OUTDOOR, 20, west)).toBeCloseTo((20 - 18.6 - R) * (west.len / 2.75), 1);
  });

  it('a building\'s CylSphere (an unscoped land object) counts from landFrom too: not from deep in the cell, a wall from outdoors', () => {
    const inCell = cellWorld();
    inCell.dc.addCylinderObstacle(collisionKey.building(0, n++, 'c', 0), 18.5, 20, 0.4, 0, 3);
    expect(run(inCell.w, CELL, 20, west)).toBeCloseTo(west.len, 6);
    const outdoors = cellWorld();
    outdoors.dc.addCylinderObstacle(collisionKey.building(0, n++, 'c', 0), 18.5, 20, 0.4, 0, 3);
    expect(run(outdoors.w, OUTDOOR, 20, west)).toBeLessThan(west.len - 0.3);
  });

  it('...but a cell\'s own static counts from the pivot', () => {
    const { dc, w } = cellWorld();
    cellStatic(dc, CELL, 18.5, 20, 0, 0.1, 1.9, 3);
    expect(run(w, CELL, 20, west)).toBeCloseTo((20 - 18.6 - R) * (west.len / 2.75), 1);
  });

  it('out through the outside portal the land objects count again, from the step that reaches the portal', () => {
    const { dc, w } = cellWorld();
    landStatic(dc, 13.1, 20, 0, 0.1, 1.9, 3); // east face at x 13.2, outside the portal at x 15
    const d = run(w, CELL, 16, west);
    expect(d).toBeCloseTo((16 - 13.2 - R) * (west.len / 2.75), 1);
  });

  it('indoor starts give the same answer back to back on one instance, interleaved, and on a fresh instance (no scratch carries over)', () => {
    // The cell's own static, a land static outside the portal and a building CylSphere, so the indoor scope (the pivot's group of
    // env cells), the outside-portal land reach and the apart() rule all matter. A non-zero landFrom comes from the CELL starts
    // that trail out through the portal at x 15.
    const build = (terrainZ: number) => {
      const c = cellWorld(terrainZ);
      cellStatic(c.dc, CELL, 17.25, 20, 0, 0.25, 1.9, 3);
      landStatic(c.dc, 13.1, 20, 0, 0.1, 1.9, 3);
      c.dc.addCylinderObstacle(collisionKey.building(0, n++, 'c', 0), 18.5, 22.5, 0.4, 0, 3);
      return c;
    };
    const north = boom(0, 1), south = boom(0, -1);
    type Case = { cell: number; x: number; b: ReturnType<typeof boom> };
    const cases: Case[] = [
      { cell: CELL, x: 20, b: west }, { cell: CELL, x: 16, b: west }, { cell: CELL, x: 15.2, b: east },
      { cell: OUTDOOR, x: 14.6, b: east }, { cell: CELL, x: 20, b: north }, { cell: CELL, x: 22, b: south },
      { cell: OUTDOOR, x: 20, b: west }, { cell: CELL, x: 17.5, b: east },
    ];
    for (const terrainZ of [-50, 1.4]) {
      const shared = build(terrainZ);
      const first = cases.map((c) => run(shared.w, c.cell, c.x, c.b));
      const again = cases.map((c) => run(shared.w, c.cell, c.x, c.b));
      const reversed = cases.map((_, i) => cases[cases.length - 1 - i]).map((c) => run(shared.w, c.cell, c.x, c.b)).reverse();
      const fresh = cases.map((c) => { const f = build(terrainZ); return run(f.w, c.cell, c.x, c.b); });
      expect(again, `terrain ${terrainZ}: second pass`).toEqual(first);
      expect(reversed, `terrain ${terrainZ}: reversed order`).toEqual(first);
      expect(fresh, `terrain ${terrainZ}: fresh instance per case`).toEqual(first);
      // The cases are not all alike: a test that always got the whole boom would pass this vacuously.
      expect(new Set(first.map((d) => d.toFixed(4))).size, `terrain ${terrainZ}: ${first.join(' ')}`).toBeGreaterThanOrEqual(4);
    }
  });
});

// ── The real Holtburg (A9B4), local-only ─────────────────────────────────────

describe.skipIf(!existsSync(DAT_PATHS.portal) || !existsSync(DAT_PATHS.cell))('Holtburg (A9B4, end-of-retail DATs): the eye keeps off the building shells', () => {
  const OX = 0xa9 * 192, OY = 0xb4 * 192;
  type Tri = { a: THREE.Vector3; b: THREE.Vector3; c: THREE.Vector3 };
  let dc: DungeonCollision;
  let w: SurfaceViewerWorld;
  let terrain: TerrainCollision;
  let tris: Tri[] = [];
  const grid = new Map<number, Tri[]>();
  const key = (x: number, z: number) => Math.floor(x) * 100003 + Math.floor(z);

  beforeAll(async () => {
    const { buildLandblockWorld } = await import('./_harness/a9b4-world.js');
    const base = (await buildLandblockWorld(0xa9, 0xb4, { interiors: true, dats: { portal: DAT_PATHS.portal, cell: DAT_PATHS.cell } }))({ slidingNormal: null });
    dc = base.outdoorCollision as DungeonCollision;
    const { MaterialFactory } = await import('../packages/renderer/src/models/MaterialFactory.js');
    const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
    const { ModelRenderer } = await import('../packages/renderer/src/models/ModelRenderer.js');
    const { SetupModelRenderer } = await import('../packages/renderer/src/models/SetupModelRenderer.js');
    const { EnvCellRenderer } = await import('../packages/renderer/src/world/EnvCellRenderer.js');
    const { LandblockInfo, DatReader } = await import('@ac/dat-parser');
    const portal = openDat(DAT_PATHS.portal);
    const cell = openDat(DAT_PATHS.cell);
    const mf = new MaterialFactory(portal, new TextureManager(portal));
    const mr = new ModelRenderer(portal, mf);
    const sr = new SetupModelRenderer(portal, mr);
    const env = new EnvCellRenderer(portal, cell, mf, sr, mr);
    const prefix = ((0xa9 << 24) | (0xb4 << 16)) >>> 0;
    const info = new LandblockInfo(new DatReader(cell.getFileData((prefix | 0xfffe) >>> 0)!));
    const objs: THREE.Object3D[] = [];
    // The building shells as the collision parts the camera ray casts (CollisionPartBuilder: the building pass, what the retired three building mesh was read as).
    const buildingParts: BoomMeshPart[] = [];
    for (const b of info.buildings) {
      for (const part of env.collisionBuilder.buildingParts(b.modelId, 0xa9 * 192, 0xb4 * 192, b.frame.origin, b.frame.orientation)) buildingParts.push({ ...part, id: buildingParts.length } as BoomMeshPart);
    }
    for (let i = 0x100; i < 0x100 + info.numCells; i++) {
      const m = cellGeometryGroup(env, (prefix | i) >>> 0);
      if (m) objs.push(m);
    }
    loadCollisionParts(dc, [...buildingParts, ...partsOfRoots(objs, 'meshes')]);
    terrain = base.terrain as TerrainCollision;
    w = { collision: dc, terrain, seenOutside: (id) => ((env.loadEnvCell(id)?.flags ?? 0) & 1) !== 0 };
    // The building shells (collision parts, no three mesh since the material retirement) in world space, the same independent measure.
    for (const part of buildingParts) {
      const m4 = new THREE.Matrix4().fromArray(Array.from(part.world as ArrayLike<number>));
      const pos = part.positions as ArrayLike<number>;
      const idx = part.indices as ArrayLike<number> | undefined;
      const count = idx ? idx.length : pos.length / 3;
      const at = (i: number) => { const v = idx ? idx[i] : i; return new THREE.Vector3(pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]).applyMatrix4(m4); };
      for (let i = 0; i + 2 < count; i += 3) {
        const t = { a: at(i), b: at(i + 1), c: at(i + 2) };
        tris.push(t);
        const minX = Math.min(t.a.x, t.b.x, t.c.x), maxX = Math.max(t.a.x, t.b.x, t.c.x);
        const minZ = Math.min(t.a.z, t.b.z, t.c.z), maxZ = Math.max(t.a.z, t.b.z, t.c.z);
        for (let gx = Math.floor(minX) - 1; gx <= Math.floor(maxX) + 1; gx++) for (let gz = Math.floor(minZ) - 1; gz <= Math.floor(maxZ) + 1; gz++) {
          const k = key(gx, gz);
          const l = grid.get(k); if (l) l.push(t); else grid.set(k, [t]);
        }
      }
    }
  }, 180_000);

  const tri = new THREE.Triangle();
  const closest = new THREE.Vector3();
  function wallDist(p: THREE.Vector3): number {
    let best = Infinity;
    for (let gx = -1; gx <= 1; gx++) for (let gz = -1; gz <= 1; gz++) {
      for (const t of grid.get(key(p.x + gx, p.z + gz)) ?? []) {
        tri.set(t.a, t.b, t.c);
        tri.closestPointToPoint(p, closest);
        best = Math.min(best, closest.distanceTo(p));
      }
    }
    return best;
  }

  it('over a grid of outdoor pivots and 16 headings the sphere stage keeps every eye off the shells it can see', () => {
    // Pivots 1.5 m over the ground on a 1 m grid (110 x 110 m of town), every one in the open and at least 0.45 m clear of a shell.
    let ray = 0, fixed = 0, samples = 0;
    const booms: { pivot: THREE.Vector3; b: ReturnType<typeof boom> }[] = [];
    const eyeNear = 0.238; // the near-plane corners' farthest reach from the eye (0.14 - 0.25 m over FOV 10 - 160)
    const dir = new THREE.Vector3();
    for (let gx = 40; gx <= 150; gx += 1) for (let gy = 40; gy <= 150; gy += 1) {
      const x = OX + gx + 0.5, z = OY + gy + 0.5;
      const feet = terrain.getHeightAt(x, z);
      if (feet === null) continue;
      if (dc.findCellContaining(x, z, feet + 0.5) !== 0) continue; // outdoors only
      const pivot = new THREE.Vector3(x, feet + 1.5, z);
      if (wallDist(pivot) < 0.45) continue;
      for (let h = 0; h < 16; h++) {
        const a = (h / 16) * Math.PI * 2;
        const b = boom(Math.sin(a), Math.cos(a));
        const r = Math.min(dc.getCameraDistance(pivot, b.x, b.z, b.len, b.y, 0, CAMERA_MIN_BOOM),
          w.terrain.getCameraDistance(pivot.x, pivot.y, pivot.z, b.x, b.z, b.len, b.y));
        const s = surfaceViewerDistance(w, 0xa9b40001, pivot, b.x, b.y, b.z, b.len);
        booms.push({ pivot, b });
        dir.set(b.x, b.y, b.z).normalize();
        const eyeRay = pivot.clone().addScaledVector(dir, r), eyeFix = pivot.clone().addScaledVector(dir, s);
        samples++;
        if (wallDist(eyeRay) < eyeNear) ray++;
        if (wallDist(eyeFix) < eyeNear) fixed++;
      }
    }
    // The same clips again, timed and checksummed (the checksum pins every distance: a refactor of the sweep must not move one).
    const st = clipStats('holtburg-surface', booms.length, (i) => {
      const { pivot, b } = booms[i];
      return surfaceViewerDistance(w, 0xa9b40001, pivot, b.x, b.y, b.z, b.len);
    });
    const meanMs = st.meanMs, p99Ms = st.p99Ms;
    // Golden: sha1 of every distance (9 dp). The sweep code (ViewerBoom / cameraBoom) is byte-identical to the one the old golden (d87ed2ce...) was taken with; what changed is the INPUT.
    // The old test cast against the three building mesh (17053 triangles) and filtered its pivots by that mesh; the building shells are now the collision parts the production
    // streamer builds (CollisionPartBuilder.buildingParts, 1476 triangles), which also filter the pivots (184704 pivot-headings, was 184624). Reproduced from the pre-change tree
    // (acgl2-c13c, probe run): the old test gives d87ed2ce..., and the c13c sweep over the c13c three collision world with THESE pivots gives exactly the value below.
    // The behaviour assertions after it (ray defect > 500, swept < ray / 10 against the independent shell triangles) are unchanged.
    expect(st.checksum).toBe('5a9ba2142881a44100ab6c804de01f06846e504c');
    const stats = `samples ${samples}  eyes within ${eyeNear} of a shell triangle: ray ${ray}, swept ${fixed}; per clip mean ${meanMs.toFixed(3)} ms, p99 ${p99Ms.toFixed(3)} ms`;
    process.stderr.write(`[camera-wall-clip-surface] ${stats}\n`);
    expect(samples, stats).toBeGreaterThan(100_000);
    // The defect is real on this block...
    expect(ray, stats).toBeGreaterThan(500);
    // ...and the sphere stage removes nearly all of it. What is left is a building's visual trim that sticks out of its physics
    // shell by up to ~0.3 m (a render mesh the retail client does not collide with either); measured 2026-12-11: 42 of 184624.
    expect(fixed, stats).toBeLessThan(ray / 10);
    expect(meanMs, stats).toBeLessThan(1); // measured 0.1 ms outdoors (review of #406), so a 10x regression fails
  }, 600_000);

  it('indoor starts (the player in a building cell, landFrom > 0 through the portals) are pinned by a golden taken before the allocation trim', () => {
    // Pivots on a 0.5 m grid inside the town's env cells (three floor heights), the player cell = the cell found, 8 headings; and
    // the same player cell with the pivot 1.2 m either side, which is often outdoors: the doorway cases (beganIndoors with a
    // pivot outside, apart(), reachesLandAt, the pivot's scope buffer).
    const booms: { cell: number; pivot: THREE.Vector3; b: ReturnType<typeof boom> }[] = [];
    for (let gx = 40; gx <= 150; gx += 0.5) for (let gy = 40; gy <= 150; gy += 0.5) {
      const x = OX + gx + 0.25, z = OY + gy + 0.25;
      const ground = terrain.getHeightAt(x, z);
      if (ground === null) continue;
      for (const dy of [0.6, 3.6, 6.6]) {
        const cell = dc.findCellContaining(x, z, ground + dy);
        if (cell === 0) continue;
        for (const [ox, oz] of [[0, 0], [1.2, 1.2], [-1.2, -1.2]]) {
          const pivot = new THREE.Vector3(x + ox, ground + dy + 0.9, z + oz);
          for (let h = 0; h < 8; h++) {
            const a = (h / 8) * Math.PI * 2;
            booms.push({ cell, pivot, b: boom(Math.sin(a), Math.cos(a)) });
          }
        }
      }
    }
    const st = clipStats('holtburg-indoor', booms.length, (i) => {
      const { cell, pivot, b } = booms[i];
      return surfaceViewerDistance(w, cell, pivot, b.x, b.y, b.z, b.len);
    });
    // Sensitivity: how many of these clips the indoor start changes against the same pivot started outdoors (a golden over clips
    // the player cell cannot move would pin nothing of the indoor path).
    let moved = 0;
    for (let i = 0; i < booms.length; i += 5) {
      const { cell, pivot, b } = booms[i];
      if (surfaceViewerDistance(w, cell, pivot, b.x, b.y, b.z, b.len) !== surfaceViewerDistance(w, 0xa9b40001, pivot, b.x, b.y, b.z, b.len)) moved++;
    }
    process.stderr.write(`[holtburg-indoor] clips ${booms.length}, of every 5th: ${moved} differ from an outdoor start\n`);
    expect(booms.length).toBeGreaterThan(5000);
    expect(moved).toBeGreaterThan(20); // measured 45 of 23112 at base: the indoor start moves few clips, so this golden is a tripwire, not the only cover (the synthetic cell-rule tests above are the directed ones)
    // Golden: sha1 of every distance (9 dp) from the unmodified sweep (base 2de4f3e7: 55884f7e0bd753b7ac32001f0ea011a8547582ed). RE-PINNED by C3-cl, for ONE sample of 115560: the old per-sample
    // distances (base with the three cell meshes) and these (this head) were dumped and diffed - 115559 are equal to 1e-9, and sample 73143 (cell 0xa9b40100, pivot 32540.95, 67.5, 34689.95)
    // is 0.9655 old and 0.2376 new. The cells' furniture triangles are identical in the two builds (13638 world-space triangles over the 123 cells, none differing at 1e-3). The sample is a
    // knife edge on a furniture panel's edge: moving the pivot by +1e-6 m in x gives 0.9655 and by -1e-6 gives 0.2376 on this build, so the ulp-level difference between three's transform
    // composition (old) and the plain parts' (new) decides it. The furniture now comes from the plain collision parts the camera reads in production, and the harness rebuilds the cell group.
    expect(st.checksum).toBe('d8e4af11866ac09fd131d78b1d1a7c25823f484f');
  }, 600_000);
});
