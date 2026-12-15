/**
 * BUG.bunker-camera-in-head - the camera boom meets the land cells (the
 * terrain, building shells, scenery and land objects) from an env cell only
 * out through that cell's outside portals.
 *
 * Retail: SmartBox::update_viewer @ 00453ce0 sweeps the 0.3 m viewer sphere
 * (CTransition::init_object(player, 0x5c): IsViewer | PathClipped |
 * FreeRotate | PerfectClip) from the player's cell; from an env cell the pivot
 * is placed by CPhysicsObj::AdjustPosition (ACE PhysicsObj.cs:232-262). At
 * each radius step CEnvCell::find_transit_cells @ 0052c820 adds the land cells
 * (CLandCell::add_all_outside_cells) only while the sphere is within its
 * radius of an outside portal's plane (ACE EnvCell.cs:311-371), and
 * OBJECTINFO::validate_walkable @ 0050d010's IsViewer branch (ACE
 * ObjectInfo.ValidateWalkable) lets a path that began in an env cell meet the
 * terrain only on the step that crosses the terrain plane.
 *
 * Ours before: from an env cell with the pivot at or above the terrain under
 * it the whole boom swept the heightfield, and the building-shell meshes and
 * scenery cylinders always counted: at the top of the classic town bunker's
 * stairs (A9B4 0x187) and halfway up the end-of-retail drudge statue ramp
 * (A9B4 0x177) the camera sat in the player's head.
 *
 * The shipped helpers (RetailCamera viewerLandFrom / viewerBeginsIndoors,
 * TerrainCollision viewerTerrainStepCollides + its viewer sweep,
 * DungeonCollision getCameraDistance's landFrom / viewerReachesLand, and the
 * composition main.ts runs, ViewerBoom surfaceViewerDistance /
 * surfaceViewerCell) on synthetic worlds, then on the real DATs.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { Vec3 } from '@ac/world-geom/math/vec3obj.js';
import { PlainMesh, PoseNode, planeGeometry } from './_harness/plainScene.js';
import { TerrainCollision, viewerTerrainStepCollides } from '../packages/shared/src/physics/TerrainCollision.js';
import { DungeonCollision, collisionKey, distanceToPortalPolygon, portalPlaneOnly, type OutsidePortalPlane } from '../packages/renderer/src/world/DungeonCollision.js';
import { CAMERA_FAR_LIMIT, CAMERA_MAX_ELEVATION, viewerBeginsIndoors, viewerLandFrom } from '../packages/renderer/src/scene/RetailCamera.js';
import { MAX_VIEWER_PATH, surfaceViewerCell, surfaceViewerDistance, type SurfaceViewerWorld } from '../packages/renderer/src/scene/ViewerBoom.js';
import { viewerLightActive, viewerLightForFrame, viewerLightOn, writeViewerLight } from '../packages/renderer/src/effects/ViewerLight.js';
import { createSkyLightsRecord } from '../packages/world-geom/src/records/skyLight.js';
import { outsidePortalPolygons as outsidePortalPolygonsAt, type OutsidePortalCellData } from '@ac/world-geom/portalFlood.js';
import { type RetailLightingKind } from '@ac/world-geom/lightingMath.js';
import { DAT_PATHS, dataPath, openDat } from './_harness/dat.js';
import { loadCollisionMeshes, loadCollisionParts, partsOfRoots, cellGeometryGroup } from './_harness/worldGeomBoomScene.js';
import type { BoomMeshPart } from '@ac/world-geom/cameraBoom.js';

/** The outside portals as polygons of three vectors (this file's segment tests use Vector3 methods on the vertices). */
const outsidePortalPolygons = (ids: Iterable<number>, data: (id: number) => OutsidePortalCellData | null) => outsidePortalPolygonsAt(ids, data, (x, y, z) => new Vec3(x, y, z));

const R = DungeonCollision.VIEWER_SPHERE_RADIUS;

describe('viewerTerrainStepCollides (validate_walkable, IsViewer)', () => {
  it('a sphere clear of the plane never collides', () => {
    expect(viewerTerrainStepCollides(0.1, 0.4, false)).toBe(false);
    expect(viewerTerrainStepCollides(-0.0001, 0.4, false)).toBe(false); // above −F_EPSILON
  });
  it('a path that began outdoors collides whenever the sphere dips in', () => {
    expect(viewerTerrainStepCollides(-0.1, 0.2, false)).toBe(true);
    expect(viewerTerrainStepCollides(-2, -1.9, false)).toBe(true);
  });
  it('a path that began in an env cell collides only on the step that crosses the plane', () => {
    expect(viewerTerrainStepCollides(-0.1, 0.2, true)).toBe(true); // from above to under: angle 0.33
    expect(viewerTerrainStepCollides(-0.1, 0, true)).toBe(true); // angle exactly 1
    expect(viewerTerrainStepCollides(-2, -1.9, true)).toBe(false); // already under the ground
    expect(viewerTerrainStepCollides(-0.1, -0.1, true)).toBe(false); // parallel: no crossing
  });
});

describe('viewerBeginsIndoors (update_viewer + AdjustPosition)', () => {
  it('an outdoor player\'s viewer begins outdoors', () => {
    expect(viewerBeginsIndoors(0xa9b40031, 0, true)).toBe(false);
    expect(viewerBeginsIndoors(0xa9b40031, 0xa9b40185, true)).toBe(false);
  });
  it('from an env cell: the pivot\'s cell; out of every cell, a SeenOutside cell lets it outside, a sealed one keeps it', () => {
    expect(viewerBeginsIndoors(0xa9b40187, 0xa9b40188, true)).toBe(true);
    expect(viewerBeginsIndoors(0xa9b40187, 0, true)).toBe(false);
    expect(viewerBeginsIndoors(0xa9b40187, 0, false)).toBe(true);
  });
});

describe('viewerLandFrom (find_transit_cells per radius step)', () => {
  it('returns the first radius step that reaches the land cells', () => {
    const asked: number[] = [];
    expect(viewerLandFrom(2.87, R, (t) => { asked.push(t); return t > 1; })).toBeCloseTo(1.2, 9);
    expect(asked.map((t) => +t.toFixed(3))).toEqual([0, 0.3, 0.6, 0.9, 1.2]);
  });
  it('0 when the pivot already reaches them; Infinity when the boom never does; the last step is the remainder', () => {
    expect(viewerLandFrom(2.87, R, () => true)).toBe(0);
    const asked: number[] = [];
    expect(viewerLandFrom(1, R, (t) => { asked.push(t); return false; })).toBe(Infinity);
    expect(asked.map((t) => +t.toFixed(3))).toEqual([0, 0.3, 0.6, 0.9, 1]);
  });
});

// ── A synthetic surface cell under the ground (DAT-free) ─────────────────────

type V3 = [number, number, number];
const IDQ = { w: 1, x: 0, y: 0, z: 0 };
/** The room's frame: cell-local (0, 0, 0) at AC global (20, 20, 0), inside landblock (0, 0). */
const RX = 20, RY = 20;

function polyMesh(polys: V3[][]) {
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

/** The CELL BSP of a box x −5..5, y −2..2, z −1..4 (cell-local). */
function boxCellBsp() {
  const planes: [V3, number][] = [[[1, 0, 0], 5], [[-1, 0, 0], 5], [[0, 1, 0], 2], [[0, -1, 0], 2], [[0, 0, 1], 1], [[0, 0, -1], 4]];
  let node: unknown;
  for (const [[x, y, z], distance] of planes.reverse()) node = { splittingPlane: { normal: { x, y, z }, distance }, posNode: node };
  return node;
}

/** The room: floor at z 0; polygon 1, across its west end (local x −5 = global x 15), its outside portal. */
function room() {
  const m = polyMesh([
    [[-5, -2, 0], [5, -2, 0], [5, 2, 0], [-5, 2, 0]],
    [[-5, 2, 3], [-5, -2, 3], [-5, -2, 0], [-5, 2, 0]],
  ]);
  const floorOnly = new Map([[0, m.polygons.get(0)]]);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { vertexArray: m.vertexArray, polygons: m.polygons, portals: [1], physicsPolygons: floorOnly, physicsBSP: { rootNode: { ...m.leaf, inPolys: [0] } }, cellBSP: { rootNode: boxCellBsp() }, drawingBSP: null } as any;
}

const CELL = 0x00000100;

/** A 10 × 10 m wall render mesh across global AC x = `x` (THREE x), as a building shell or (in a cell group) cell geometry. */
function wallMesh(x: number, envCellId?: number): PoseNode {
  const m = new PlainMesh(planeGeometry(10, 10));
  m.setEuler(0, Math.PI / 2, 0);
  m.position.set(x, 1.5, RY);
  if (envCellId === undefined) return m;
  const g = new PoseNode();
  g.userData.envCellId = envCellId;
  g.add(m);
  return g;
}

function flatTerrain(z: number): TerrainCollision {
  const t = new TerrainCollision();
  t.setLandblock(0, 0, { heights: new Array(81).fill(z), blockX: 0, blockY: 0 });
  return t;
}

/** `sealed`: the room has no outside portal (and its cell no SeenOutside flag). */
function surfaceWorld(terrainZ: number, opts: { meshes?: PoseNode[]; sealed?: boolean } = {}): SurfaceViewerWorld & { dc: DungeonCollision } {
  const dc = new DungeonCollision();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  dc.addCell(CELL, room(), { origin: { x: RX, y: RY, z: 0 }, orientation: IDQ } as any, opts.sealed ? [] : [1]);
  loadCollisionMeshes(dc, opts.meshes ?? []);
  return { dc, collision: dc, terrain: flatTerrain(terrainZ), seenOutside: () => !opts.sealed };
}

/** The pivot 1.5 m over feet on the room floor at global AC (x, RY), THREE axes. */
const pivotAt = (x: number) => new Vec3(x, 1.5, RY);
/** The default boom: 2.75 m back along AC ±x, 0.825 m up. */
const BACK = 2.75, UP = 0.825, LEN = Math.hypot(BACK, UP);

describe('the boom from a cell under the ground (surfaceViewerDistance)', () => {
  // Terrain at z 1.4: the pivot (z 1.5) is just over it, so the pre-fix rule swept the whole heightfield.
  it('deep in the cell the terrain overhead never clips the boom (pre-fix: the camera in the head)', () => {
    const w = surfaceWorld(1.4);
    // The outdoor sweep from the same pivot meets the ground at once.
    expect(w.terrain.getCameraDistance(22, 1.5, RY, BACK, 0, LEN, UP)).toBeLessThan(0.05);
    expect(surfaceViewerDistance(w, CELL, pivotAt(22), BACK, UP, 0, LEN)).toBeCloseTo(LEN, 6);
  });

  it('out through the outside portal, the step that crosses the terrain plane meets it', () => {
    // Terrain at z 1.0, the pivot clear of it; a boom west and down leaves by the portal (x 15) and crosses the
    // ground past it: from x 16 the sphere is within its radius of the portal plane at t ≈ 0.7.
    const w = surfaceWorld(1.0);
    const d = surfaceViewerDistance(w, CELL, pivotAt(16), -BACK, -0.6, 0, Math.hypot(BACK, 0.6));
    expect(d).toBeLessThan(Math.hypot(BACK, 0.6) - 0.5);
    expect(d).toBeGreaterThan(0.7);
    // The same downward boom deeper in, east, crosses the terrain plane inside the cell: no contact.
    expect(surfaceViewerDistance(w, CELL, pivotAt(20), BACK, -0.6, 0, Math.hypot(BACK, 0.6))).toBeCloseTo(Math.hypot(BACK, 0.6), 6);
  });

  it('a building shell inside the cell is no wall to the boom; the cell\'s own geometry is', () => {
    // A shell wall 2 m west of the pivot, 3 m short of the portal.
    const shell = surfaceWorld(-10, { meshes: [wallMesh(18)] });
    expect(shell.dc.getCameraDistance(pivotAt(20), -BACK, 0, LEN, UP)).toBeLessThan(2); // the pre-fix answer
    expect(surfaceViewerDistance(shell, CELL, pivotAt(20), -BACK, UP, 0, LEN)).toBeCloseTo(LEN, 6);
    const cellWall = surfaceWorld(-10, { meshes: [wallMesh(18, CELL)] });
    const d = surfaceViewerDistance(cellWall, CELL, pivotAt(20), -BACK, UP, 0, LEN);
    expect(d).toBeGreaterThan(1.7);
    expect(d).toBeLessThan(1.8);
  });

  it('past the outside portal the shells count again', () => {
    // From x 16 the boom west leaves by the portal at x 15; a shell wall at x 14.
    const w = surfaceWorld(-10, { meshes: [wallMesh(14)] });
    const d = surfaceViewerDistance(w, CELL, pivotAt(16), -BACK, UP, 0, LEN);
    expect(d).toBeLessThan(2);
    expect(d).toBeGreaterThan(1.6);
  });

  it('a scenery cylinder inside the cell is skipped; a cell static\'s cylinder is not', () => {
    const scen = surfaceWorld(-10);
    scen.dc.addCylinderObstacle(collisionKey.scenery(0, 0, 'c', 0), 18, RY, 0.4, 0, 3);
    expect(scen.dc.getCameraDistance(pivotAt(20), -BACK, 0, LEN, UP)).toBeLessThan(1.5); // the pre-fix answer
    expect(surfaceViewerDistance(scen, CELL, pivotAt(20), -BACK, UP, 0, LEN)).toBeCloseTo(LEN, 6);
    const stat = surfaceWorld(-10);
    stat.dc.addCylinderObstacle(collisionKey.cellStatic(CELL, 0, 'c', 0), 18, RY, 0.4, 0, 3);
    expect(surfaceViewerDistance(stat, CELL, pivotAt(20), -BACK, UP, 0, LEN)).toBeLessThan(1.5);
  });

  it('outdoors nothing changes: shells, cylinders and terrain all clip', () => {
    const w = surfaceWorld(1.4, { meshes: [wallMesh(18)] });
    const outdoor = 0x00000001;
    const d = surfaceViewerDistance(w, outdoor, new Vec3(30, 1.5, RY), BACK, UP, 0, LEN);
    expect(d).toBeCloseTo(Math.min(
      w.dc.getCameraDistance(new Vec3(30, 1.5, RY), BACK, 0, LEN, UP),
      w.terrain.getCameraDistance(30, 1.5, RY, BACK, 0, LEN, UP)), 9);
    expect(d).toBeLessThan(0.05);
  });

  it('the viewer\'s cell is the camera\'s: in the cell, outdoors once out by the doorway (a sealed cell holds it)', () => {
    const w = surfaceWorld(-10);
    expect(surfaceViewerCell(w, CELL, new Vec3(18, 2, RY), pivotAt(21))).toBe(CELL);
    expect(surfaceViewerCell(w, CELL, new Vec3(13, 2, RY), pivotAt(21))).toBe(0);
    expect(surfaceViewerCell(surfaceWorld(-10, { sealed: true }), CELL, new Vec3(13, 2, RY), pivotAt(21))).toBe(CELL);
    // BUG.doorway-pvs-over-terrain - an outdoor player's camera back through the doorway is in the cell
    // (SmartBox::update_viewer @ 00453ce0: the viewer sphere's transition from the player's cell enters it);
    // a camera outdoors stays outdoors, and a sealed cell is never a viewer reached from outside.
    expect(surfaceViewerCell(w, 0x00000001, new Vec3(18, 2, RY), pivotAt(13))).toBe(CELL);
    expect(surfaceViewerCell(w, 0x00000001, new Vec3(13, 2, RY), pivotAt(12))).toBe(0x00000001);
    expect(surfaceViewerCell(surfaceWorld(-10, { sealed: true }), 0x00000001, new Vec3(18, 2, RY), pivotAt(13))).toBe(0x00000001);
  });

  // BUG.camera-door-threshold - the viewer leaves a cell only through an OUTSIDE portal (find_transit_cells), never
  // because the camera point stopped in a wall: SmartBox::update_viewer @ 00453ce0 takes sphere_path.curr_cell.
  describe('a camera in no cell keeps the cell it last occupied unless it left by an outside portal', () => {
    // The room's east wall (x 25) has no portal; the west end (x 15) is its outside portal. SeenOutside is true throughout.
    const w = () => surfaceWorld(-10);
    it('past the portal-less east wall (a wall pocket): still the room, not outdoors', () => {
      expect(surfaceViewerCell(w(), CELL, new Vec3(26, 2, RY), pivotAt(22))).toBe(CELL);
      expect(surfaceViewerCell(w(), CELL, new Vec3(30, 2, RY), pivotAt(22))).toBe(CELL);
      // ...also from the player standing at the wall, the boom clipped to its 0.5 m floor
      expect(surfaceViewerCell(w(), CELL, new Vec3(25.4, 1.9, RY), pivotAt(24.9))).toBe(CELL);
    });
    it('past the sides of the room (north / south walls) likewise', () => {
      expect(surfaceViewerCell(w(), CELL, new Vec3(20, 2, RY + 3), pivotAt(20))).toBe(CELL);
      expect(surfaceViewerCell(w(), CELL, new Vec3(20, 2, RY - 3), pivotAt(20))).toBe(CELL);
    });
    it('out the west end (the outside portal): outdoors, wherever along the boom the camera ended', () => {
      for (const x of [14.5, 13, 10]) expect(surfaceViewerCell(w(), CELL, new Vec3(x, 2, RY), pivotAt(18)), `x ${x}`).toBe(0);
    });
    it('the decision follows the path: a camera that is outdoors by the west portal is outdoors from every pivot inside', () => {
      for (const px of [16, 19, 24]) expect(surfaceViewerCell(w(), CELL, new Vec3(12, 2, RY), pivotAt(px)), `pivot ${px}`).toBe(0);
    });
    it('a path that never was in a cell (pivot and camera both far outside) keeps the player\'s cell: retail\'s failed transition', () => {
      expect(surfaceViewerCell(w(), CELL, new Vec3(40, 2, RY), pivotAt(35))).toBe(CELL);
    });
    // BUG.doorway-flash - the drawn player (the pivot) trails the body by part of an animation step, so on the frame the
    // body enters by the doorway the pivot is still just outside the portal, in no cell. update_viewer's AdjustPosition
    // of the pivot fails and the transition starts in the player's cell: from there the sphere at the pivot reaches
    // the land cells, and the camera out on the street is outdoors. The walk used to skip every sample until a first
    // cell (there was none) and answer the player's cell: one frame drawn from inside.
    it('DungeonCollision.knowsOutsidePortals: a cell registered with its portals (or sealed, none) yes; without them, or unknown, no', () => {
      expect(w().dc.knowsOutsidePortals(CELL)).toBe(true);
      expect(surfaceWorld(-10, { sealed: true }).dc.knowsOutsidePortals(CELL)).toBe(true);
      const bare = new DungeonCollision();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      bare.addCell(CELL, room(), { origin: { x: RX, y: RY, z: 0 }, orientation: IDQ } as any);
      expect(bare.knowsOutsidePortals(CELL)).toBe(false);
      expect(bare.knowsOutsidePortals(0x00000101)).toBe(false);
      // a pivot just outside such a cell keeps the player's cell (viewerReachesLandFrom would answer true for it)
      expect(bare.viewerReachesLandFrom(14.9, RY, 1.5, R, CELL)).toBe(true);
      const world = { collision: bare, seenOutside: () => true };
      expect(surfaceViewerCell(world, CELL, new Vec3(12, 2, RY), pivotAt(14.9))).toBe(CELL);
    });
    it('a pivot just outside the outside portal (in no cell) begins in the player\'s cell: a camera out on the street is outdoors', () => {
      expect(w().dc.findCellContaining(14.9, RY, 1.5)).toBe(0);
      for (const x of [14.5, 12, 10]) expect(surfaceViewerCell(w(), CELL, new Vec3(x, 2, RY), pivotAt(14.9)), `x ${x}`).toBe(0);
      // ...and a camera that the boom took back into the room is still the room's
      expect(surfaceViewerCell(w(), CELL, new Vec3(18, 2, RY), pivotAt(14.9))).toBe(CELL);
    });
  });
});

describe('viewerLightOn (SmartBox::set_viewer @ 00452c40 registers the light in the player\'s cell)', () => {
  it('on whenever the player is in an env cell: the camera\'s cell is no input', () => {
    expect(viewerLightOn(false, 0xa9b40163)).toBe(true);
    expect(viewerLightOn(false, 0xa9b40001)).toBe(false);
    expect(viewerLightOn(false, 0xa9b40031)).toBe(false);
  });
  it('always on in a dungeon, off for no cell at all', () => {
    expect(viewerLightOn(true, 0)).toBe(true);
    expect(viewerLightOn(false, 0)).toBe(false);
  });
  it('the frame\'s answer: the diagnostic override wins, else the player\'s cell and dungeon flag', () => {
    expect(viewerLightForFrame(null, false, 0xa9b40163)).toBe(true);
    expect(viewerLightForFrame(null, false, 0xa9b40031)).toBe(false);
    expect(viewerLightForFrame(null, true, 0)).toBe(true);
    expect(viewerLightForFrame(false, false, 0xa9b40163)).toBe(false);
    expect(viewerLightForFrame(true, false, 0xa9b40031)).toBe(true);
  });
});

// The viewer light is one three.js PointLight in the scene, on for a whole frame whenever the PLAYER is in an env cell, even with the
// viewer outdoors. What keeps it off the landscape pass is the material class: only the cell kinds (envcell, cellobject: PView::DrawCells'
// useSunlightSet(0) span) run the point-light loop; landscape and object materials (useSunlightSet(1): the sun alone) compile it out.

// ── The walk itself, over a fake collision world (cells are x ranges along the boom) ──

describe('surfaceViewerCell: the walk past gaps, and the paths it does not make', () => {
  const A = 0xa9b40151, B = 0xa9b40152, PLAYER = 0xa9b40153;
  /** Cells by THREE x: A [0, 3], B [3.5, 6]; a seam gap between them and nothing past 6. */
  function fake(reaches: (cell: number, x: number) => boolean, knowsPortals = true) {
    const looked: number[] = [];
    const reached: { cell: number; x: number }[] = [];
    const world = {
      seenOutside: () => true,
      collision: {
        findCellContaining: (acX: number) => { looked.push(acX); return acX >= 0 && acX <= 3 ? A : acX >= 3.5 && acX <= 6 ? B : 0; },
        viewerReachesLandFrom: (x: number, _y: number, _z: number, _r: number, cell: number) => { reached.push({ cell, x }); return reaches(cell, x); },
        knowsOutsidePortals: () => knowsPortals,
      },
    };
    return { world, looked, reached };
  }
  const v = (x: number) => new Vec3(x, 0, 0);

  it('a seam gap between two cells is walked through: the next cell it enters holds the viewer', () => {
    const f = fake(() => false);
    expect(surfaceViewerCell(f.world, PLAYER, v(7), v(1))).toBe(B);
    // The first land test: from the last point in A (the seam's first sample), with A as the cell.
    expect(f.reached[0].cell).toBe(A);
    expect(f.reached[0].x).toBeLessThanOrEqual(3);
    expect(f.reached[0].x).toBeGreaterThan(2.6);
    expect(f.reached.some((r) => r.cell === B)).toBe(true);
  });

  it('left through an outside portal at the gap: outdoors at once, whatever lies past it', () => {
    const f = fake((cell) => cell === A);
    expect(surfaceViewerCell(f.world, PLAYER, v(7), v(1))).toBe(0);
    // ...and the walk stopped there: nothing past the gap was looked up.
    expect(Math.max(...f.looked.slice(1))).toBeLessThan(3.6);
  });

  it('the cell array of the LAST cell is asked, and a portal of the next cell it enters counts at its own end', () => {
    const f = fake((cell) => cell === B); // only B has an outside portal; the camera ends past it
    expect(surfaceViewerCell(f.world, PLAYER, v(7), v(1))).toBe(0);
    expect([...new Set(f.reached.map((r) => r.cell))]).toEqual([A, B]);
  });

  it('an unset pivot (NaN) or one far from the camera is no path: the player\'s cell, no walk', () => {
    for (const pivot of [new Vec3(NaN, NaN, NaN), new Vec3(0, 0, 0)]) {
      const f = fake(() => true);
      expect(surfaceViewerCell(f.world, PLAYER, new Vec3(32500, 90, 34600), pivot)).toBe(PLAYER);
      expect(f.looked.length).toBe(1); // the camera's own lookup only
      expect(f.reached.length).toBe(0);
    }
  });

  // BUG.doorway-flash corner cases (review of #707): the pivot in no cell begins the walk in the player's cell.
  it('a pivot in no cell near the player cell\'s outside portal is outdoors at once, though the path enters cells after it', () => {
    const f = fake((cell, x) => cell === PLAYER && x < 0);
    expect(surfaceViewerCell(f.world, PLAYER, v(7), v(-0.5))).toBe(0);
    expect(f.reached[0]).toEqual({ cell: PLAYER, x: -0.5 }); // asked from the pivot, of the player's cell
    // (the old walk skipped to A and walked on: B here, as it still is when the pivot is not by the portal)
    const g = fake(() => false);
    expect(surfaceViewerCell(g.world, PLAYER, v(7), v(-0.5))).toBe(B);
    expect(g.reached[0]).toEqual({ cell: PLAYER, x: -0.5 });
  });

  it('a player cell whose portals the collision does not know keeps the old walk (no land test from it)', () => {
    // viewerReachesLandFrom answers true for a cell registered without portals: from it every pivot would be "outdoors".
    const f = fake(() => true, false);
    expect(surfaceViewerCell(f.world, PLAYER, v(-2), v(-0.5))).toBe(PLAYER);
    expect(f.reached.length).toBe(0);
    // ...and a path into a known cell still decides from that cell, as before
    const g = fake((cell) => cell === A, false);
    expect(surfaceViewerCell(g.world, PLAYER, v(7), v(-0.5))).toBe(0);
    expect(g.reached.every((r) => r.cell === A)).toBe(true);
  });

  it('the path cap is the real longest boom: the far zoom limit at the steepest elevation, plus a metre', () => {
    const longest = CAMERA_FAR_LIMIT / Math.cos(CAMERA_MAX_ELEVATION); // about 100 m
    expect(longest).toBeGreaterThan(90);
    expect(MAX_VIEWER_PATH).toBeCloseTo(longest + 1, 9);
    expect(MAX_VIEWER_PATH).toBeLessThan(longest + 2);
  });

  it('a boom at the far zoom limit and the steepest pitch is walked, not refused', () => {
    // Zoomed out to CAMERA_FAR_LIMIT of horizontal distance, then pitched to the highest elevation the rig holds: the camera
    // is 10 m behind and (10 tan(elevation)) m above the pivot, the path about 100 m: far past the 16 m an earlier cap allowed.
    const e = CAMERA_MAX_ELEVATION;
    const back = CAMERA_FAR_LIMIT, up = CAMERA_FAR_LIMIT * Math.tan(e);
    const f = fake(() => false);
    const cam = new Vec3(1 - back, up, 0);
    expect(cam.distanceTo(v(1))).toBeLessThan(MAX_VIEWER_PATH);
    // The pivot is in cell A, the path leaves it by a wall (no outside portal) and ends in no cell: the viewer keeps A.
    expect(surfaceViewerCell(f.world, PLAYER, cam, v(1))).toBe(A);
    // The whole path was walked in viewer-radius steps (nothing skipped), not rejected after the camera's own lookup.
    expect(f.looked.length).toBeGreaterThan(Math.floor(cam.distanceTo(v(1)) / DungeonCollision.VIEWER_SPHERE_RADIUS));
  });

  it('a path past the cap (a stale pivot) is refused with the camera lookup only', () => {
    const f = fake(() => false);
    expect(surfaceViewerCell(f.world, PLAYER, new Vec3(1 + MAX_VIEWER_PATH + 1, 0, 0), v(1))).toBe(PLAYER);
    expect(f.looked.length).toBe(1);
  });
});

// ── The portal polygon's inside test does not depend on its winding or its first corner ──

describe('distanceToPortalPolygon: concave polygons, either winding, a reflex first corner', () => {
  // An L in the z = 0 plane: the 2 x 2 square minus the (1..2, 1..2) corner; its reflex vertex is (1, 1).
  const L: [number, number][] = [[0, 0], [2, 0], [2, 1], [1, 1], [1, 2], [0, 2]];
  const flat = (pts: [number, number][]) => pts.flatMap(([x, y]) => [x, y, 0]);
  /** A plane whose normal came from the first three vertices (how portalPlaneOnly built it before Newell's method), whatever the corner there: the distance must hold for it too. */
  function plane(pts: [number, number][]): OutsidePortalPlane {
    const [a, b, c] = pts;
    const nz = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    const sign = nz >= 0 ? 1 : -1;
    return { nx: 0, ny: 0, nz: sign, d: 0, verts: flat(pts) };
  }
  // First vertex chosen so the reflex vertex is the SECOND one: the first three vertices turn the other way from the polygon.
  const reflexFirst: [number, number][] = [[2, 1], [1, 1], [1, 2], [0, 2], [0, 0], [2, 0]];
  const cases: [string, [number, number][]][] = [
    ['convex first corner, counter-clockwise', L],
    ['reflex first corner, counter-clockwise', reflexFirst],
    ['convex first corner, clockwise', [...L].reverse()],
    ['reflex first corner, clockwise', [...reflexFirst].reverse()],
  ];
  it('the normal the first three vertices give really is flipped for the reflex-first polygon', () => {
    expect(plane(L).nz).not.toBe(plane(reflexFirst).nz);
  });
  it('portalPlaneOnly takes the normal from every edge (Newell): the polygon\'s own winding, whichever corner comes first', () => {
    const cellStruct = (pts: [number, number][]) => ({
      polygons: new Map([[7, { vertexIndices: pts.map((_, i) => i) }]]),
      vertexArray: { vertices: new Map(pts.map(([x, y], i) => [i, { origin: { x, y, z: 0 } }])) },
    }) as any;
    for (const [pts, up] of [[L, 1], [reflexFirst, 1], [[...L].reverse(), -1], [[...reflexFirst].reverse(), -1]] as [[number, number][], number][]) {
      const pl = portalPlaneOnly(cellStruct(pts), 7)!;
      expect(pl.nz).toBeCloseTo(up, 9); // counter-clockwise from +z is +z, whichever vertex is first
      expect(pl.d).toBeCloseTo(0, 9);
    }
  });
  for (const [name, pts] of cases) {
    it(`${name}: a point over the polygon's area is its plane distance away; a point over the cut-out corner is not`, () => {
      const pl = plane(pts);
      expect(distanceToPortalPolygon(pl, 0.5, 0.5, 0.1)).toBeCloseTo(0.1, 9); // inside the long arm
      expect(distanceToPortalPolygon(pl, 1.5, 0.5, 0.1)).toBeCloseTo(0.1, 9); // inside the foot
      expect(distanceToPortalPolygon(pl, 0.5, 1.5, 0.1)).toBeCloseTo(0.1, 9); // inside the upper arm
      // Over the missing square, 0.5 m from both edges that bound it: the nearest part of the polygon is about 0.51 m away.
      expect(distanceToPortalPolygon(pl, 1.5, 1.5, 0.1)).toBeCloseTo(Math.hypot(0.5, 0.1), 9);
      // Outside altogether: the nearest edge.
      expect(distanceToPortalPolygon(pl, -0.3, 1.0, 0)).toBeCloseTo(0.3, 9);
    });
  }
});

// ── Geometry for the real-cell sweeps: a convex portal polygon (THREE vertices) against a boom path ──

type Poly = readonly Vec3[];
const polyNormal = (poly: Poly): Vec3 => {
  const n = new Vec3();
  for (let i = 0; i < poly.length; i++) n.add(new Vec3().crossVectors(poly[i], poly[(i + 1) % poly.length]));
  return n.normalize();
};
const segPointDist = (a: Vec3, b: Vec3, p: Vec3): number => {
  const ab = b.clone().sub(a);
  const t = ab.lengthSq() === 0 ? 0 : Math.max(0, Math.min(1, p.clone().sub(a).dot(ab) / ab.lengthSq()));
  return a.clone().addScaledVector(ab, t).distanceTo(p);
};
/** Distance from `p` to the polygon (its area, not its infinite plane). */
function distToPoly(poly: Poly, p: Vec3): number {
  const n = polyNormal(poly);
  const off = p.clone().sub(poly[0]).dot(n);
  const q = p.clone().addScaledVector(n, -off);
  let inside = true;
  for (let i = 0; i < poly.length && inside; i++) {
    const e = poly[(i + 1) % poly.length].clone().sub(poly[i]);
    if (new Vec3().crossVectors(e, q.clone().sub(poly[i])).dot(n) < -1e-9) inside = false;
  }
  if (inside) return Math.abs(off);
  let best = Infinity;
  for (let i = 0; i < poly.length; i++) best = Math.min(best, segPointDist(poly[i], poly[(i + 1) % poly.length], p));
  return best;
}
/** Does the segment a-b cross the polygon's area, passing from one side of its plane to the other? */
function segmentCrossesPoly(poly: Poly, a: Vec3, b: Vec3): boolean {
  const n = polyNormal(poly);
  const da = a.clone().sub(poly[0]).dot(n), db = b.clone().sub(poly[0]).dot(n);
  if (da * db >= 0) return false;
  const q = a.clone().lerp(b, da / (da - db));
  return distToPoly(poly, q) < 1e-3;
}
/** The shortest distance from the segment a-b to the polygon, sampled every 5 cm. */
function segmentPolyDist(poly: Poly, a: Vec3, b: Vec3): number {
  const steps = Math.max(1, Math.ceil(a.distanceTo(b) / 0.05));
  let best = Infinity;
  for (let i = 0; i <= steps; i++) best = Math.min(best, distToPoly(poly, a.clone().lerp(b, i / steps)));
  return best;
}

// ── The real cells (DAT) ─────────────────────────────────────────────────────

/** The block's collision world with its interiors, plus the render meshes main.ts raycasts (shells + cell meshes). */
async function cameraWorld(BX: number, BY: number, dats: { portal: string; cell: string }) {
  const { buildLandblockWorld } = await import('./_harness/a9b4-world.js');
  const base = (await buildLandblockWorld(BX, BY, { interiors: true, dats }))({ slidingNormal: null });
  const dc = base.outdoorCollision as DungeonCollision;
  const { MaterialFactory } = await import('../packages/renderer/src/models/MaterialFactory.js');
  const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
  const { ModelRenderer } = await import('../packages/renderer/src/models/ModelRenderer.js');
  const { SetupModelRenderer } = await import('../packages/renderer/src/models/SetupModelRenderer.js');
  const { EnvCellRenderer } = await import('../packages/renderer/src/world/EnvCellRenderer.js');
  const { LandblockInfo, DatReader } = await import('@ac/dat-parser');
  const portal = openDat(dats.portal);
  const cell = openDat(dats.cell);
  const mf = new MaterialFactory(portal, new TextureManager(portal));
  const mr = new ModelRenderer(portal, mf);
  const sr = new SetupModelRenderer(portal, mr);
  const env = new EnvCellRenderer(portal, cell, mf, sr, mr);
  const prefix = ((BX << 24) | (BY << 16)) >>> 0;
  const info = new LandblockInfo(new DatReader(cell.getFileData((prefix | 0xfffe) >>> 0)!));
  const objs: PoseNode[] = [];
  // As LandblockObjectStreamer places them (building pass meshes at the DAT frame; cells by createCellMesh).
  // The building shells as the collision parts the camera ray casts (CollisionPartBuilder: the building pass, what the retired three building mesh was read as).
  const buildingParts: BoomMeshPart[] = [];
  for (const b of info.buildings) {
    for (const part of env.collisionBuilder.buildingParts(b.modelId, BX * 192, BY * 192, b.frame.origin, b.frame.orientation)) buildingParts.push({ ...part, id: buildingParts.length } as BoomMeshPart);
  }
  for (let i = 0x100; i < 0x100 + info.numCells; i++) {
    const m = cellGeometryGroup(env, (prefix | i) >>> 0);
    if (m) objs.push(m);
  }
  loadCollisionParts(dc, [...buildingParts, ...partsOfRoots(objs, 'meshes')]);
  const world: SurfaceViewerWorld = {
    collision: dc, terrain: base.terrain as TerrainCollision,
    seenOutside: (id) => ((env.loadEnvCell(id)?.flags ?? 0) & 1) !== 0,
  };
  return { dc, world, env, terrain: base.terrain as TerrainCollision };
}

const CLASSIC = {
  portal: dataPath('dat/sets/classic-dereth/client_portal.dat'),
  cell: dataPath('dat/sets/classic-dereth/client_cell_1.dat'),
};

describe.skipIf(!existsSync(CLASSIC.portal) || !existsSync(CLASSIC.cell))('the classic Holtburg bunker\'s stairs (A9B4 0x187, Dark Majesty DATs)', () => {
  const OX = 0xa9 * 192, OY = 0xb4 * 192;
  let c: Awaited<ReturnType<typeof cameraWorld>>;
  beforeAll(async () => { c = await cameraWorld(0xa9, 0xb4, CLASSIC); }, 120_000);

  it('at the top of the stairs, the pivot just over the terrain, the camera stays behind the player both ways', () => {
    const feet = c.dc.getFloorHeight(OX + 108, OY + 83.5, 79)!;
    expect(feet).toBeGreaterThan(78.3);
    expect(feet).toBeLessThan(78.8);
    const cell = c.dc.findCellContaining(OX + 108, OY + 83.5, feet + 0.5);
    expect(cell).toBe(0xa9b40187);
    const pivot = new Vec3(OX + 108, feet + 1.5, OY + 83.5);
    // The pre-fix rule's preconditions: pivot at or over the terrain under it, whose sweep stops at once.
    expect(pivot.y).toBeGreaterThanOrEqual(c.terrain.getHeightAt(pivot.x, pivot.z)!);
    for (const bz of [BACK, -BACK]) {
      expect(c.terrain.getCameraDistance(pivot.x, pivot.y, pivot.z, 0, bz, LEN, UP)).toBeLessThan(0.05);
      expect(surfaceViewerDistance(c.world, cell, pivot, 0, UP, bz, LEN), `boom ${bz > 0 ? 'north' : 'south'}`).toBeGreaterThan(2.5);
    }
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal) || !existsSync(DAT_PATHS.cell))('the end-of-retail Holtburg drudge statue ramp (A9B4 0x177)', () => {
  const OX = 0xa9 * 192, OY = 0xb4 * 192;
  let c: Awaited<ReturnType<typeof cameraWorld>>;
  beforeAll(async () => { c = await cameraWorld(0xa9, 0xb4, { portal: DAT_PATHS.portal, cell: DAT_PATHS.cell }); }, 120_000);

  function onRamp(x: number) {
    const feet = c.dc.getBodyFloorHeight(OX + x, OY + 156.7, 66.3, 0.6)!;
    const cell = c.dc.findCellContaining(OX + x, OY + 156.7, feet + 0.5);
    return { feet, cell, pivot: new Vec3(OX + x, feet + 1.5, OY + 156.7) };
  }

  it('2 m down the ramp (the pivot just over the town\'s ground) the camera stays behind the player up and down the ramp', () => {
    const { feet, cell, pivot } = onRamp(64.5);
    expect(cell).toBe(0xa9b40177);
    expect(feet).toBeCloseTo(64.6, 1);
    expect(pivot.y).toBeGreaterThanOrEqual(c.terrain.getHeightAt(pivot.x, pivot.z)!);
    for (const bx of [BACK, -BACK]) {
      expect(c.terrain.getCameraDistance(pivot.x, pivot.y, pivot.z, bx, 0, LEN, UP)).toBeLessThan(0.05);
      expect(surfaceViewerDistance(c.world, cell, pivot, bx, UP, 0, LEN), `boom ${bx > 0 ? 'east' : 'west'}`).toBeGreaterThan(2.5);
    }
  });

  it('near the doorway a boom out through it still meets the pedestal\'s shell (land cells reached)', () => {
    const { cell, pivot } = onRamp(63);
    const bx = -1.94, bz = 1.94, len = Math.hypot(bx, bz, UP);
    const shellAndCells = c.dc.getCameraDistance(pivot, bx, bz, len, UP);
    const cellsOnly = c.dc.getCameraDistance(pivot, bx, bz, len, UP, Infinity);
    expect(shellAndCells).toBeLessThan(cellsOnly - 1);
    // The viewer sphere (BUG.camera-wall-clip-surface) stops no later than the ray: its 0.3 m is measured off the shell's surface.
    const d = surfaceViewerDistance(c.world, cell, pivot, bx, UP, bz, len);
    expect(d).toBeLessThanOrEqual(shellAndCells + 1e-9);
    expect(d).toBeLessThan(cellsOnly - 1);
    // Measured 2026-12-11: the ray stops at 1.0045, the sphere at 0.8436 (its 0.3 m off the shell's surface, not along the ray).
    expect(d).toBeCloseTo(0.8436, 2);
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal) || !existsSync(DAT_PATHS.cell))('BUG.camera-door-threshold - the Holtburg inn (end-of-retail A9B4, building cells 0x151-0x169)', () => {
  const OX = 0xa9 * 192, OY = 0xb4 * 192;
  let c: Awaited<ReturnType<typeof cameraWorld>>;
  let portals: Poly[] = [];
  beforeAll(async () => {
    c = await cameraWorld(0xa9, 0xb4, { portal: DAT_PATHS.portal, cell: DAT_PATHS.cell });
    const ids: number[] = [];
    for (let i = 0x151; i <= 0x169; i++) ids.push(((0xa9b4 << 16) | i) >>> 0);
    portals = outsidePortalPolygons(ids, (id) => c.env.getCellCollisionData(id))!;
  }, 120_000);

  /** A 2.9 m boom (0.3 and 0.6 up per metre) at 24 headings from a 1 m x 0.5 m grid of standing spots 0.6 m clear of the walls (about 20 000 booms). */
  function sweep(viewerOf: (cell: number, cam: Vec3, pivot: Vec3) => number) {
    let samples = 0, outdoors = 0, stray = 0, falseIn = 0, nearest = 0;
    for (const dist of [2.9]) for (const elev of [0.3, 0.6]) {
      for (let x = 98.5; x <= 118; x += 1) for (let y = 26; y <= 46; y += 0.5) {
        const z = 94.0;
        const pc = c.dc.findCellContaining(OX + x, OY + y, z + 0.4);
        if (!pc || (pc & 0xffff) < 0x100) continue;
        let clear = true;
        for (let k = 0; k < 8 && clear; k++) {
          const a = k * Math.PI / 4;
          if (!c.dc.findCellContaining(OX + x + Math.cos(a) * 0.6, OY + y + Math.sin(a) * 0.6, z + 0.4)) clear = false;
        }
        if (!clear) continue;
        for (let yaw = 0; yaw < 360; yaw += 15) {
          const a = yaw * Math.PI / 180;
          const bx = Math.cos(a) * dist, bz = Math.sin(a) * dist, by = dist * elev;
          const pivot = new Vec3(OX + x, z + 1.5, OY + y);
          const d = Math.hypot(bx, by, bz);
          const cd = surfaceViewerDistance(c.world, pc, pivot, bx, by, bz, d);
          const cam = pivot.clone().add(new Vec3(bx, by, bz).multiplyScalar(cd / d));
          samples++;
          const vc = viewerOf(pc, cam, pivot);
          // The path's closest approach to any outside portal polygon (the sphere reaches the land cells within its
          // radius of the portal plane, find_transit_cells: 0.3 m, and a sample step of slack).
          if ((vc & 0xffff) < 0x100) {
            outdoors++;
            const near = Math.min(...portals.map((p) => segmentPolyDist(p, pivot, cam)));
            if (near > R + 0.1) stray++;
            else nearest = Math.max(nearest, near);
          } else if (portals.some((p) => segmentCrossesPoly(p, pivot, cam)) && c.dc.findCellContaining(cam.x, cam.z, cam.y, pc) === 0) {
            falseIn++; // the boom went out through a doorway and ended beyond it, yet the frame is drawn indoors
          }
        }
      }
    }
    return { samples, outdoors, stray, falseIn, nearest };
  }

  it('the viewer is outdoors only when the boom passes an outside portal: never from a wall pocket', { timeout: 240_000 }, () => {
    expect(portals.length).toBe(3); // the west door, the east door, the balcony doorway
    const r = sweep((pc, cam, pivot) => surfaceViewerCell(c.world, pc, cam, pivot));
    expect(r.samples).toBeGreaterThan(5000);
    expect(r.stray).toBe(0);
    expect(r.falseIn).toBe(0);
    // the doors still work: booms out the west / east door put the viewer outdoors
    expect(r.outdoors).toBeGreaterThan(10);
  });

  it('before: the SeenOutside rule put the viewer outdoors for camera points in a wall (the sweep sees them)', { timeout: 240_000 }, () => {
    const r = sweep((pc, cam) => {
      const cell = c.dc.findCellContaining(cam.x, cam.z, cam.y, pc);
      return cell !== 0 ? cell : (c.world.seenOutside(pc) ? 0 : pc);
    });
    if (process.env.ACJS_SWEEP_PRINT === '1') process.stderr.write(`[door-threshold] old rule: ${r.outdoors} outdoors of ${r.samples}, ${r.stray} not by a portal\n`);
    expect(r.stray).toBeGreaterThan(10);
  });

  it('standing at the south wall of the side room (0x154), booming south into the wall: the viewer stays in the room', () => {
    const x = 108, y = 27.9, z = 94.0;
    const pc = c.dc.findCellContaining(OX + x, OY + y, z + 0.4);
    expect(pc & 0xffff).toBe(0x154);
    const pivot = new Vec3(OX + x, z + 1.5, OY + y);
    const d = Math.hypot(0, 0.9, 2.9);
    // The live pose measured: the camera in the wall, in no cell - where the boom's retired 0.5 m floor put it. The walk still
    // has to keep the viewer in the room for a camera there (a pose a pivot nearer the wall, or a wall the sphere does not
    // see, can still produce).
    const cd = 0.5;
    const cam = pivot.clone().add(new Vec3(0, 0.9, -2.9).multiplyScalar(cd / d));
    expect(c.dc.findCellContaining(cam.x, cam.z, cam.y, pc)).toBe(0);
    // The old rule (an uncontained camera and a SeenOutside player cell = outdoors) drew this frame outdoors.
    expect(c.world.seenOutside(pc)).toBe(true);
    expect(surfaceViewerCell(c.world, pc, cam, pivot) & 0xffff).toBe(0x154);
  });

  it('...and with no 0.5 m floor the viewer sphere stops the camera a radius off the wall, still in the room', () => {
    const x = 108, y = 27.9, z = 94.0;
    const pc = c.dc.findCellContaining(OX + x, OY + y, z + 0.4);
    const pivot = new Vec3(OX + x, z + 1.5, OY + y);
    const d = Math.hypot(0, 0.9, 2.9);
    const cd = surfaceViewerDistance(c.world, pc, pivot, 0, 0.9, -2.9, d);
    expect(cd).toBeLessThan(0.5);
    const cam = pivot.clone().add(new Vec3(0, 0.9, -2.9).multiplyScalar(cd / d));
    expect(c.dc.findCellContaining(cam.x, cam.z, cam.y, pc) & 0xffff).toBe(0x154);
    expect(surfaceViewerCell(c.world, pc, cam, pivot) & 0xffff).toBe(0x154);
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal) || !existsSync(DAT_PATHS.cell))('BUG.camera-door-threshold - a boom out through a doorway of a multi-cell room (end-of-retail A9B4 0x127 and 0x17A)', () => {
  const OX = 0xa9 * 192, OY = 0xb4 * 192;
  let c: Awaited<ReturnType<typeof cameraWorld>>;
  let portals: Poly[] = [];
  beforeAll(async () => {
    c = await cameraWorld(0xa9, 0xb4, { portal: DAT_PATHS.portal, cell: DAT_PATHS.cell });
    const ids: number[] = [];
    for (let i = 0x100; i < 0x200; i++) {
      const id = ((0xa9b4 << 16) | i) >>> 0;
      let data = null;
      try { data = c.env.getCellCollisionData(id); } catch { data = null; }
      if (data) ids.push(id);
    }
    portals = outsidePortalPolygons(ids, (id) => c.env.getCellCollisionData(id))!;
  }, 120_000);

  /**
   * Standing spots in the AC landblock frame (x, y, feet z) near the two rooms review of PR #384 found a boom could
   * leave through a doorway and still be drawn indoors: 0x127 (the house with the counter-window niche) and 0x17A.
   */
  const SPOTS = [{ x: 32501.3 - OX, y: 34694.9 - OY, z: 66.35 }, { x: 32605.9 - OX, y: 34598.2 - OY, z: 96.86 }];

  function sweep() {
    let booms = 0, crossing = 0, falseIn = 0, stray = 0;
    const failures: string[] = [];
    for (const spot of SPOTS) for (let dx = -2.5; dx <= 2.5; dx += 0.5) for (let dy = -2.5; dy <= 2.5; dy += 0.5) {
      const pc = c.dc.findCellContaining(OX + spot.x + dx, OY + spot.y + dy, spot.z + 0.4);
      if (!pc || (pc & 0xffff) < 0x100) continue;
      for (const dist of [2.9, 4.5]) for (let yaw = 0; yaw < 360; yaw += 15) {
        const a = yaw * Math.PI / 180;
        const pivot = new Vec3(OX + spot.x + dx, spot.z + 1.5, OY + spot.y + dy);
        const cam = pivot.clone().add(new Vec3(Math.cos(a) * dist, dist * 0.3, Math.sin(a) * dist));
        if (c.dc.findCellContaining(cam.x, cam.z, cam.y, pc) !== 0) continue; // a camera in a cell: no walk
        booms++;
        const viewer = surfaceViewerCell(c.world, pc, cam, pivot);
        const out = (viewer & 0xffff) < 0x100;
        if (portals.some((p) => segmentCrossesPoly(p, pivot, cam))) {
          crossing++;
          if (!out) { falseIn++; failures.push(`${(pc & 0xffff).toString(16)} at (${(spot.x + dx).toFixed(1)}, ${(spot.y + dy).toFixed(1)}) yaw ${yaw} dist ${dist}: viewer ${(viewer & 0xffff).toString(16)}`); }
        } else if (out && Math.min(...portals.map((p) => segmentPolyDist(p, pivot, cam))) > R + 0.1) {
          stray++;
        }
      }
    }
    if (process.env.ACJS_SWEEP_PRINT === '1') process.stderr.write(`[door-threshold F1] booms ${booms}, crossing a portal polygon ${crossing}, drawn indoors ${falseIn}, outdoors away from every portal ${stray}\n${failures.join('\n')}\n`);
    return { booms, crossing, falseIn, stray, failures };
  }

  /**
   * The whole block: every outside portal polygon of A9B4 (50 of them, the largest 10 m across), standing spots on a 1 m grid
   * within 6 m of each polygon's centre (over a floor, in an env cell), booms 2.9 / 4.5 / 6.0 m at 0.3 elevation every 30 degrees,
   * keeping the booms whose camera is in no cell. A boom that crosses a polygon and ends beyond it must put the viewer outdoors
   * (no false-indoor out a doorway), and an outdoor viewer must have come within the sphere's radius of a polygon (no false-outdoor).
   */
  function blockSweep() {
    const seen = new Set<string>();
    let booms = 0, crossing = 0, falseIn = 0, stray = 0;
    const failures: string[] = [];
    for (const poly of portals) {
      const ctr = poly.reduce((a, v) => a.add(v), new Vec3()).multiplyScalar(1 / poly.length);
      const gx0 = Math.round(ctr.x - OX), gy0 = Math.round(ctr.z - OY);
      for (let dx = -6; dx <= 6; dx++) for (let dy = -6; dy <= 6; dy++) {
        const sx = gx0 + dx, sy = gy0 + dy;
        const key = `${sx},${sy},${Math.round(ctr.y)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const feet = c.dc.getFloorHeight(OX + sx, OY + sy, ctr.y + 0.5);
        if (feet === null || feet === undefined || Math.abs(feet - ctr.y) > 3) continue;
        const pc = c.dc.findCellContaining(OX + sx, OY + sy, feet + 0.4);
        if (!pc || (pc & 0xffff) < 0x100) continue;
        const pivot = new Vec3(OX + sx, feet + 1.5, OY + sy);
        for (const dist of [2.9, 4.5, 6.0]) for (let yaw = 0; yaw < 360; yaw += 30) {
          const a = yaw * Math.PI / 180;
          const cam = pivot.clone().add(new Vec3(Math.cos(a) * dist, dist * 0.3, Math.sin(a) * dist));
          if (c.dc.findCellContaining(cam.x, cam.z, cam.y, pc) !== 0) continue;
          booms++;
          const out = (surfaceViewerCell(c.world, pc, cam, pivot) & 0xffff) < 0x100;
          if (portals.some((p) => segmentCrossesPoly(p, pivot, cam))) {
            crossing++;
            if (!out) {
              falseIn++;
              const trail: string[] = [];
              let held = pc;
              const n = Math.ceil(pivot.distanceTo(cam) / 0.3);
              for (let k = 1; k <= n; k++) {
                const q = pivot.clone().lerp(cam, k / n);
                const f = c.dc.findCellContaining(q.x, q.z, q.y, held);
                const tag = (f & 0xffff).toString(16);
                if (f !== 0) held = f;
                if (trail[trail.length - 1] !== tag) trail.push(tag);
              }
              const hit = portals.find((p) => segmentCrossesPoly(p, pivot, cam))!;
              failures.push(`${(pc & 0xffff).toString(16)} at (${sx}, ${sy}) yaw ${yaw} dist ${dist}: viewer ${((surfaceViewerCell(c.world, pc, cam, pivot)) & 0xffff).toString(16)}, trail ${trail.join('>')}, polygon y ${hit[0].y.toFixed(2)} x ${(hit[0].x - OX).toFixed(1)} z ${(hit[0].z - OY).toFixed(1)}, pivot y ${pivot.y.toFixed(2)}`);
            }
          } else if (out && Math.min(...portals.map((p) => segmentPolyDist(p, pivot, cam))) > R + 0.1) {
            stray++;
          }
        }
      }
    }
    if (process.env.ACJS_SWEEP_PRINT === '1') process.stderr.write(`[door-threshold block] booms ${booms}, crossing ${crossing}, drawn indoors ${falseIn}, outdoors away from every portal ${stray}\n${failures.slice(0, 20).join('\n')}\n`);
    return { booms, crossing, falseIn, stray, failures };
  }

  it('every outside portal of the block: a boom through it is outdoors, one that misses them all is not', { timeout: 240_000 }, () => {
    const r = blockSweep();
    expect(r.booms).toBeGreaterThan(2000);
    expect(r.crossing).toBeGreaterThan(100); // not a vacuous pass
    // One known residual, pinned so it cannot grow: cell 0x170's door at about (156, 16) opens onto cell 0x171, which overlaps
    // the doorstep; a boom through the door runs 0x170 > 0x171 > no cell, the walk leaves 0x171 by a wall (no outside portal
    // there) and the viewer stays in 0x171. Nine of the 2570 crossing booms; every other cell of the block has none. Testing
    // the old cell's outside portals at its last point when the held cell changes (the reviewer's cheap fix) does not reach
    // it (still 9): the door is crossed while the walk already holds 0x171, and no gap test looks at that point.
    const unexplained = r.failures.filter((f) => !f.startsWith('170 at ('));
    expect(unexplained).toEqual([]);
    expect(r.failures.length).toBeLessThanOrEqual(9);
    expect(r.stray).toBe(0);
  });

  it('a boom that crosses an outside portal polygon and ends beyond it puts the viewer outdoors', { timeout: 240_000 }, () => {
    const r = sweep();
    expect(r.booms).toBeGreaterThan(300);
    expect(r.crossing).toBeGreaterThan(20); // not a vacuous pass
    // One known residual, pinned so it cannot grow: cell 0x170's door at about (156, 16) opens onto cell 0x171, which overlaps
    // the doorstep; a boom through the door runs 0x170 > 0x171 > no cell, the walk leaves 0x171 by a wall (no outside portal
    // there) and the viewer stays in 0x171. Nine of the 2570 crossing booms; every other cell of the block has none.
    const unexplained = r.failures.filter((f) => !f.startsWith('170 at ('));
    expect(unexplained).toEqual([]);
    expect(r.failures.length).toBeLessThanOrEqual(9);
    expect(r.stray).toBe(0);
  });
});

describe('viewerLightActive (SmartBox::RenderNormalMode @ 00453aa0: useSunlightSet(1) outdoors, the pool lights only in an env cell)', () => {
  it('a cell id whose low word is below 0x100 is outdoors (sun only); an env cell is active; 0 is outdoors', () => {
    expect(viewerLightActive(0)).toBe(false);
    expect(viewerLightActive(0xa9b40000)).toBe(false);   // landblock, no cell
    expect(viewerLightActive(0xa9b400ff)).toBe(false);   // land cell 0xff
    expect(viewerLightActive(0xa9b40100)).toBe(true);    // first env cell
    expect(viewerLightActive(0x86020115)).toBe(true);    // Training Academy
    expect(viewerLightActive(0x8602ffff)).toBe(true);
  });
});

describe('main.ts writes the viewer light through writeViewerLight (the whole per-frame write)', () => {
  const P = { x: 10, y: 5, z: -3 }, V = { x: 1, y: 2, z: 3 };
  it('an outdoor cell leaves it off and an env cell (>= 0x0100) turns it on, with the pose at the player + 2 m', () => {
    const rec = createSkyLightsRecord();
    writeViewerLight(rec, P, V, null, false, 0xa9b40021);
    expect(rec.viewerOn).toBe(false);
    expect(Array.from(rec.viewer.slice(0, 3))).toEqual([10, 7, -3]);
    writeViewerLight(rec, P, V, null, false, 0xa9b40100);
    expect(rec.viewerOn).toBe(true);
  });
  it('a dungeon flag turns it on whatever the cell; the diagnostic override wins both ways; no player parks it on the viewer', () => {
    const rec = createSkyLightsRecord();
    writeViewerLight(rec, null, V, null, true, 0xa9b40021);
    expect(rec.viewerOn).toBe(true);
    expect(Array.from(rec.viewer.slice(0, 3))).toEqual([1, 2, 3]);
    writeViewerLight(rec, P, V, false, true, 0xa9b40100);
    expect(rec.viewerOn).toBe(false);
    writeViewerLight(rec, P, V, true, false, 0xa9b40021);
    expect(rec.viewerOn).toBe(true);
  });
});

// BUG.doorway-flash (owner playtest 2026-12-14) - walking into the Eastham cottage (0xCE95, doorway cell 0x105 into room 0x102)
// drew one frame of the whole interior over the landscape with the shell gone. The live walk (tools/acgl2-live-doorway-walk.ts,
// jobs 20261215072628-895cdd and 20261215073724-36030f) caught the frame: the body (the physics position, which picks
// the player's cell) had just crossed into 0x105 while the drawn player, and so the boom's pivot, trailed it by part of an
// animation step (StepSmoother) outside the portal. The camera trailed 4.1 m or 5.2 m out on the street.
describe.skipIf(!existsSync(DAT_PATHS.portal) || !existsSync(DAT_PATHS.cell))('BUG.doorway-flash - walking into the Eastham cottage (end-of-retail 0xCE95 0x105)', () => {
  const DOORWAY = 0xce950105;
  let c: Awaited<ReturnType<typeof cameraWorld>>;
  beforeAll(async () => { c = await cameraWorld(0xce, 0x95, { portal: DAT_PATHS.portal, cell: DAT_PATHS.cell }); }, 120_000);
  /** Walk-in heading (compass 315 in THREE x, z: -x, +z) and the live boom's direction from the pivot (back and up). */
  const IN = new Vec3(-1, 0, 1).normalize();
  const BOOM = new Vec3(2.9, 0.825, -2.9).normalize();
  const FEET = 21.0, PIVOT_UP = 0.5;
  const find = (v: Vec3, hint = 0) => c.dc.findCellContaining(v.x, v.z, v.y, hint) >>> 0;

  interface WalkFrame { body: number; pivotCell: number; playerCell: number; camCell: number; viewer: number }
  /**
   * The player's body walks in through the doorway 1 cm a frame from 1 m outside to 1 m inside (physics position, which
   * picks the cell: DungeonCollision.nextBodyCell as updateSurfaceCellVisibility runs it), drawn `lag` m behind it; the
   * camera trails the drawn pivot `boom` m along the live boom direction.
   */
  function walkIn(lag: number, boom: number): WalkFrame[] {
    const start = new Vec3(39642.141, FEET, 28616.959).addScaledVector(IN, -1);
    const out: WalkFrame[] = [];
    let cell = 0xce950019;
    for (let s = 0; s <= 2; s += 0.01) {
      const body = start.clone().addScaledVector(IN, s);
      const next = c.dc.nextBodyCell((cell & 0xffff) >= 0x100 ? cell : 0, body.x, body.z, FEET);
      cell = next !== 0 ? next >>> 0 : 0xce950019;
      const pivot = body.clone().addScaledVector(IN, -lag).setY(FEET + PIVOT_UP);
      const cam = pivot.clone().addScaledVector(BOOM, boom);
      out.push({ body: s, pivotCell: find(pivot, cell), playerCell: cell, camCell: find(cam, cell), viewer: surfaceViewerCell(c.world, cell, cam, pivot) >>> 0 });
    }
    return out;
  }

  it('the live flash frame: body in 0x105, pivot just outside the portal, camera 4.1 m out: drawn outdoors', () => {
    // walk9b row 28's pivot was in the cell (viewer outdoors); the flash frame's pivot trailed the body out of it.
    const body = new Vec3(39642.141, FEET, 28616.959);
    expect(c.dc.nextBodyCell(0, body.x, body.z, FEET) >>> 0).toBe(DOORWAY);
    const pivot = body.clone().addScaledVector(IN, -0.1).setY(FEET + PIVOT_UP);
    expect(find(pivot, DOORWAY)).toBe(0);
    for (const boom of [4.183, 5.225]) {
      const cam = pivot.clone().addScaledVector(BOOM, boom);
      expect(find(cam, DOORWAY), `boom ${boom}`).toBe(0);
      expect(surfaceViewerCell(c.world, DOORWAY, cam, pivot) & 0xffff, `boom ${boom}`).toBeLessThan(0x100);
    }
  });

  for (const boom of [4.183, 5.225]) {
    it(`frame by frame, boom ${boom} m, the drawn player 0 to 0.15 m behind the body: never drawn from a cell with the camera on the street`, () => {
      let entered = 0, pivotOut = 0;
      for (const lag of [0, 0.03, 0.06, 0.1, 0.13, 0.15, 0.2, 0.25, 0.28]) {
        const frames = walkIn(lag, boom);
        for (const [i, f] of frames.entries()) {
          if ((f.playerCell & 0xffff) >= 0x100) entered++;
          if ((f.playerCell & 0xffff) >= 0x100 && f.pivotCell === 0) pivotOut++;
          // the camera stays outside every cell on this walk: the frame is drawn outdoors whatever cell the body is in
          expect(f.camCell, `lag ${lag} frame ${i}`).toBe(0);
          expect(f.viewer & 0xffff, `lag ${lag} frame ${i} body ${f.body.toFixed(2)} player ${f.playerCell.toString(16)}`).toBeLessThan(0x100);
        }
      }
      // the walk did go in, and the frames that flashed (body in the cell, pivot still out) are among them
      expect(entered).toBeGreaterThan(300);
      expect(pivotOut).toBeGreaterThan(10);
    });
  }
  // The bound (review of #707): the walk reaches the land cells from the pivot only within a viewer radius (0.3 m) of the
  // doorway's portal area. The step smoother's lag is at most one step (about 0.13 m at a run), well inside it; a drawn player
  // trailing 0.4 m or more would still flash for a frame (the pre-fix behaviour), and this pins where that starts.
  it('the bound: a drawn player 0.4 m or more behind the body is past a viewer radius of the portal, and keeps the player\'s cell on the crossing frames', () => {
    for (const boom of [4.183, 5.225]) {
      for (const lag of [0.4, 0.5]) {
        const bad = walkIn(lag, boom).filter((f) => f.camCell === 0 && (f.viewer & 0xffff) >= 0x100);
        expect(bad.length, `boom ${boom} lag ${lag}`).toBeGreaterThan(0);
        // only the crossing frames: the body in the building, the pivot still out in no cell
        for (const f of bad) { expect(f.playerCell & 0xffff).toBeGreaterThanOrEqual(0x100); expect(f.pivotCell).toBe(0); }
      }
    }
  });
});
