/**
 * BUG.camera-wall-clip - in a dungeon the third-person camera sometimes ended a few centimetres off a wall (or in a
 * wall piece) and the frame showed the void behind it.
 *
 * Retail sweeps the 0.3 m viewer SPHERE from the pivot to the sought position over the cell array
 * (SmartBox::update_viewer @ 00453ce0: CTransition, init_sphere(viewer_sphere), IsViewer | PathClipped |
 * PerfectClip). It meets the env cell's own BSP and every static object's part BSP alike
 * (CPhysicsObj::FindObjCollisions @ 0050f050). The web client's dungeon clip was a RAY over the cells' render
 * meshes (DungeonCollision.getCameraDistance, then 0.3 m taken off along the ray), which
 *  - measures the 0.3 m along the ray, not from the surface: a boom at a shallow angle to a wall stops with the
 *    eye 0.3 * sin(angle) off its plane, and a boom that just misses a wall's edge is not stopped at all, so the
 *    frustum's near-plane corners (up to 0.23 m from the eye at any Field of View preference, 0.16 m at the
 *    DreamWeave default 110 and a 1.91:1 window) cross the wall and the back faces beyond it are culled: void;
 *  - never saw a cell's static objects (they are no render mesh of the dungeon group: EnvCellRenderer draws them
 *    from a furniture pool), so a column or piece of furniture with a physics BSP behind the player did not clip
 *    the boom at all.
 *
 * dungeonViewerDistance (scene/ViewerBoom.ts, the dungeon camera step's own call) now also sweeps the sphere
 * (DungeonCollision.viewerSphereContact). The synthetic cases run on CI; the Facility Hub case (landblock 0x8A02,
 * end-of-retail DATs) needs ACJS_DAT_DIR=$HOME/ace-dats, or it is skipped (and the run still prints passed).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import { makePlane, type PhysicsPolygon } from '@ac/shared';
import { DungeonCollision, collisionKey } from '../packages/renderer/src/world/DungeonCollision.js';
import { dungeonViewerDistance } from '../packages/renderer/src/scene/ViewerBoom.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { clipStats } from './_harness/clipStats.js';
import { loadCollisionMeshes, cellGeometryGroup } from './_harness/worldGeomBoomScene.js';

type V3 = [number, number, number];
const IDQ = { w: 1, x: 0, y: 0, z: 0 };
const R = DungeonCollision.VIEWER_SPHERE_RADIUS;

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

/** The boom the camera step runs: back `back` m and up `up` m from the pivot, in the horizontal direction (dirX, dirZ) (THREE). */
function boom(dirX: number, dirZ: number, back = 2.75, up = 0.825) {
  const h = Math.hypot(dirX, dirZ);
  return { x: (dirX / h) * back, y: up, z: (dirZ / h) * back, len: Math.hypot(back, up) };
}

describe('synthetic dungeon: the camera boom meets a cell\'s static object and keeps the viewer sphere off a wall', () => {
  // The room: a render-mesh back wall facing -z at z = 5 (the cell's wall, all the ray knows), with a column
  // 0.5 m deep in front of it (a static: physics BSP only, the cell's furniture), at x = 0, z = 4.5 .. 5.
  // The pivot is at the origin, 1.5 m up; the player looks toward -z, so the boom runs back toward +z.
  const pivot = new THREE.Vector3(0, 1.5, 0);
  const WALL_Z = 5;
  const PILASTER_FRONT_Z = 4.5;

  function room(opts: { pilaster: boolean }): DungeonCollision {
    const c = new DungeonCollision();
    const wall = new THREE.Mesh(new THREE.PlaneGeometry(40, 40), new THREE.MeshBasicMaterial());
    wall.position.set(0, 1.5, WALL_Z);
    loadCollisionMeshes(c, [wall]);
    if (opts.pilaster) {
      // AC (x, y north, z up) = THREE (x, z, y): the box centre (0, 4.75) wide 1.24 along x, 0.5 deep along y, floor 0, 3 m tall.
      c.addGfxObjCollision(collisionKey.cellStatic(0x8a020100, 0, 'p', 0), boxGfx(0.62, 0.25, 3), { x: 0, y: (WALL_Z + PILASTER_FRONT_Z) / 2, z: 0 }, IDQ, 0, 0);
    }
    return c;
  }

  it('a static object with a physics BSP (a column) behind the player clips the boom a viewer radius short of its face, not of the wall behind it', () => {
    const c = room({ pilaster: true });
    const b = boom(0, 1);
    const d = dungeonViewerDistance(c, pivot, b.x, b.y, b.z, 6);
    // The sphere centre goes no farther than 0.3 m before the face at z = 4.5; the boom's horizontal share is 2.75 / len.
    expect(d).toBeCloseTo((PILASTER_FRONT_Z - R) * (b.len / 2.75), 1);
    const eyeZ = pivot.z + (b.z / b.len) * d;
    expect(eyeZ).toBeLessThanOrEqual(PILASTER_FRONT_Z - R + 0.02);
  });

  it('the ray alone clipped at the wall behind the column, which is how the camera ended inside it', () => {
    const c = room({ pilaster: true });
    const b = boom(0, 1);
    const ray = c.getCameraDistance(pivot, b.x, b.z, 6, b.y);
    const eyeZ = pivot.z + (b.z / b.len) * ray;
    expect(eyeZ).toBeGreaterThan(PILASTER_FRONT_Z); // inside the 0.5 m of the pilaster
  });

  it('a boom beside the column (clear of it by the sphere) still reaches the wall\'s clip', () => {
    const c = room({ pilaster: true });
    // Run the boom back along +z at x = 1.5, past the pilaster's edge (0.62) by well over the radius.
    const p = new THREE.Vector3(1.5, 1.5, 0);
    const b = boom(0, 1);
    const ray = c.getCameraDistance(p, b.x, b.z, 4, b.y);
    expect(dungeonViewerDistance(c, p, b.x, b.y, b.z, 4)).toBeCloseTo(ray, 6);
  });

  it('a request that stops short of everything is left alone', () => {
    const c = room({ pilaster: true });
    const b = boom(0, 1, 1.0, 0.3);
    expect(dungeonViewerDistance(c, pivot, b.x, b.y, b.z, b.len)).toBeCloseTo(b.len, 6);
  });

  it('a boom at a shallow angle to a wall keeps the eye a viewer radius off its plane (the ray left 0.3 * sin(angle))', () => {
    // A long wall at x = 3 along z (render mesh and physics slab), the boom running back along +z and a little toward it.
    const c = new DungeonCollision();
    const wall = new THREE.Mesh(new THREE.PlaneGeometry(60, 40), new THREE.MeshBasicMaterial());
    wall.rotation.y = Math.PI / 2; // normal along x
    wall.position.set(3, 1.5, 20);
    loadCollisionMeshes(c, [wall]);
    c.addGfxObjCollision(collisionKey.cellStatic(0x8a020100, 1, 'p', 0), boxGfx(0.1, 30, 14), { x: 3.1, y: 20, z: -2 }, IDQ, 0, 0);
    const p = new THREE.Vector3(0, 1.5, 0);
    const angle = 20 * Math.PI / 180; // the boom's heading off the wall's line
    const b = { x: Math.sin(angle) * 2.75, y: 0.825, z: Math.cos(angle) * 2.75 };
    const len = Math.hypot(b.x, b.y, b.z);
    const ray = c.getCameraDistance(p, b.x, b.z, 12, b.y);
    const swept = dungeonViewerDistance(c, p, b.x, b.y, b.z, 12);
    const clearance = (d: number) => 3 - (p.x + (b.x / len) * d); // the eye's distance to the wall's plane x = 3
    expect(clearance(ray)).toBeLessThan(R - 0.15); // the defect: the eye is closer to the plane than the viewer sphere
    expect(clearance(swept)).toBeGreaterThanOrEqual(R - 0.02);
  });

  it('a pivot already against the geometry it moves away from is not clipped to nothing', () => {
    const c = room({ pilaster: true });
    // The pivot sits 0.2 m from the pilaster face (inside the sphere's reach) and the boom runs away from it.
    const p = new THREE.Vector3(0, 1.5, PILASTER_FRONT_Z - 0.2);
    const b = boom(0, -1);
    expect(dungeonViewerDistance(c, p, b.x, b.y, b.z, 3)).toBeCloseTo(3, 6);
  });
});

describe('synthetic dungeon: the sphere stage is direction-aware at the pivot (BUG.camera-wall-clip, review F1/F2)', () => {
  // The pivot is at AC (0, 0, 1.5) = THREE (0, 1.5, 0); the boom runs back along +y AC (THREE +z) and up, retail's 2.75 / 0.825.
  const pivot = new THREE.Vector3(0, 1.5, 0);
  const B = boom(0, 1);
  const PER_METRE = B.len / 2.75; // boom metres per horizontal metre
  let n = 0;
  /** A solid slab (physics BSP only, no render mesh: a cell static the ray never sees) centred at AC (cx, cy), floor z0, size 2hx x 2hy x h. */
  const slab = (c: DungeonCollision, cx: number, cy: number, z0: number, hx: number, hy: number, h: number): void =>
    c.addGfxObjCollision(collisionKey.cellStatic(0x8a020100, n++, 'p', 0), boxGfx(hx, hy, h), { x: cx, y: cy, z: z0 }, IDQ, 0, 0);
  /** A wall slab whose face toward the pivot is `d` m behind it (AC y = d). */
  const wallAt = (c: DungeonCollision, d: number): void => slab(c, 0, d + 0.1, -1, 6, 0.1, 8);
  const dist = (c: DungeonCollision, max = 4): number => dungeonViewerDistance(c, pivot, B.x, B.y, B.z, max);

  it('a ceiling 0.2 m over the pivot, which the rising boom moves into, blocks it at once - the wall behind it does not matter', () => {
    const c = new DungeonCollision();
    slab(c, 0, 0, 1.7, 6, 6, 1); // the ceiling: bottom face 0.2 m over the pivot
    wallAt(c, 3);
    expect(dist(c)).toBeCloseTo(0.05, 6); // the minimum boom, not the 4 m request
  });

  it('...and the answer is continuous as the ceiling crosses 0.3 m from the pivot (no pop from the minimum to the whole boom)', () => {
    const out: number[] = [];
    for (let k = 0; k <= 20; k++) {
      const c = new DungeonCollision();
      slab(c, 0, 0, 1.5 + 0.25 + k * 0.01, 6, 6, 1);
      wallAt(c, 3);
      out.push(dist(c));
    }
    for (let k = 1; k < out.length; k++) expect(Math.abs(out[k] - out[k - 1]), `clearance ${(0.25 + k * 0.01).toFixed(2)}`).toBeLessThan(0.06);
    expect(Math.max(...out)).toBeLessThan(1); // never the ray's whole 4 m
    expect(out[0]).toBeCloseTo(0.05, 6);
  });

  it('a wall 0.48 m behind (the body\'s radius) puts the viewer (0.48 - 0.3) m back, not at the old 0.5 m floor inside the wall\'s reach', () => {
    const c = new DungeonCollision();
    wallAt(c, 0.48);
    expect(dist(c)).toBeCloseTo(0.18 * PER_METRE, 2);
    // With the cell's render mesh in too (the ray floors at 0.5): the nearer answer stands.
    const plane = new THREE.Mesh(new THREE.PlaneGeometry(40, 40), new THREE.MeshBasicMaterial());
    plane.position.set(0, 1.5, 0.48);
    loadCollisionMeshes(c, [plane]);
    expect(dist(c)).toBeCloseTo(0.18 * PER_METRE, 2);
  });

  it('a wall 0.33 m behind leaves the 0.05 m minimum boom, never less', () => {
    const c = new DungeonCollision();
    wallAt(c, 0.33);
    expect(dist(c)).toBeCloseTo(0.05, 6);
  });

  it('a cylinder static the boom moves AWAY from does not stop it: the wall behind is met', () => {
    const c = new DungeonCollision();
    c.addCylinderObstacle(collisionKey.cellStatic(0x8a020100, 99, 'c', 0), 0, -0.2, 0.2, -1, 4); // 0.2 m behind the player, inside the 0.5 m reach
    wallAt(c, 3);
    expect(dist(c)).toBeCloseTo((3 - 0.3) * PER_METRE, 1);
  });

  it('a Sphere static the boom moves away from does not stop it either', () => {
    const c = new DungeonCollision();
    c.addSphereObstacle(collisionKey.cellStatic(0x8a020100, 98, 's', 0), 0, 1.5, -0.2, 0.2);
    wallAt(c, 3);
    expect(dist(c)).toBeCloseTo((3 - 0.3) * PER_METRE, 1);
  });

  it('a BSP face the sphere overlaps at the pivot but is leaving does not stop it either (a floor 0.2 m under a rising boom)', () => {
    const c = new DungeonCollision();
    slab(c, 0, 0, 0.9, 6, 6, 0.4); // a table top: its top face is 0.2 m under the pivot
    wallAt(c, 3);
    expect(dist(c)).toBeCloseTo((3 - 0.3) * PER_METRE, 1);
  });
});

describe('synthetic dungeon: booms run back to back on one instance equal the same booms on fresh instances (no scratch carries over)', () => {
  let n = 0;
  const slab = (c: DungeonCollision, cx: number, cy: number, z0: number, hx: number, hy: number, h: number): void =>
    c.addGfxObjCollision(collisionKey.cellStatic(0x8a020100, n++, 'p', 0), boxGfx(hx, hy, h), { x: cx, y: cy, z: z0 }, IDQ, 0, 0);
  /** A wall behind (south), a wall to the east, a ceiling piece, a pillar (cylinder) and a Sphere static: every obstacle kind the sweep tests. */
  const build = (): DungeonCollision => {
    const c = new DungeonCollision();
    slab(c, 0, 3.1, -1, 6, 0.1, 8);
    slab(c, 3.1, 0, -1, 0.1, 6, 8);
    slab(c, -2, -1, 2.6, 1.5, 1.5, 0.5);
    c.addCylinderObstacle(collisionKey.cellStatic(0x8a020100, n++, 'c', 0), -1.6, 1.7, 0.3, -1, 4);
    c.addSphereObstacle(collisionKey.cellStatic(0x8a020100, n++, 's', 0), 1.4, 1.5, -1.2, 0.3);
    return c;
  };
  type Case = { p: THREE.Vector3; b: ReturnType<typeof boom> };
  const cases: Case[] = [
    { p: new THREE.Vector3(0, 1.5, 0), b: boom(0, 1) },
    { p: new THREE.Vector3(0, 1.5, 0), b: boom(1, 0) },
    { p: new THREE.Vector3(-0.6, 1.5, 0.4), b: boom(-1, 0) },
    { p: new THREE.Vector3(1.0, 1.5, -1.0), b: boom(0.7, 0.7) },
    { p: new THREE.Vector3(0, 1.5, 0), b: boom(0, -1) },
  ];
  const dist = (c: DungeonCollision, k: Case): number => dungeonViewerDistance(c, k.p, k.b.x, k.b.y, k.b.z, k.b.len);

  it('A, B, C, ..., A, B, C on one instance, and in reverse, equal each boom on a fresh instance; the booms differ from one another', () => {
    const fresh = cases.map((k) => dist(build(), k));
    const shared = build();
    const first = cases.map((k) => dist(shared, k));
    const again = cases.map((k) => dist(shared, k));
    const rev = [...cases].reverse().map((k) => dist(shared, k)).reverse();
    expect(first).toEqual(fresh);
    expect(again).toEqual(fresh);
    expect(rev).toEqual(fresh);
    expect(new Set(fresh.map((d) => d.toFixed(4))).size, fresh.join(' ')).toBeGreaterThanOrEqual(3);
  });

  it('the scratch sweep result is the one live result; the public sweepSphere copies it', () => {
    const c = build();
    const a = c.sweepSphere({ x: 0, y: 1.5, z: 0 }, { x: 0, y: 1.5, z: 6 }, 0.3);
    const aT = a!.t, aN = { ...a!.normal };
    const b = c.sweepSphere({ x: 0, y: 1.5, z: 0 }, { x: 6, y: 1.5, z: 0 }, 0.3);
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(a).not.toBe(b);
    expect(a!.normal).not.toBe(b!.normal);
    expect(a!.t).toBe(aT); // the second sweep did not overwrite the first result
    expect(a!.normal).toEqual(aN);
  });
});

// -- the Facility Hub (landblock 0x8A02) -------------------------------------------------------------

const HUB = 0x8a020000;

describe.skipIf(!existsSync(DAT_PATHS.cell) || !existsSync(DAT_PATHS.portal))('the Facility Hub\'s real cells (end-of-retail DATs)', () => {
  let col: DungeonCollision;
  /** The same landblock's collision with its cells' static objects left out: what the clip sees without them. */
  let colBare: DungeonCollision;
  let group: THREE.Group;
  /** Every wall triangle of the cells' render meshes (the drawn surfaces), in the world, hashed by 2 m cell for the clearance measure. */
  const grid = new Map<string, THREE.Triangle[]>();
  const GRID = 2;
  const gkey = (x: number, y: number, z: number): string => `${Math.floor(x / GRID)}:${Math.floor(y / GRID)}:${Math.floor(z / GRID)}`;
  const pivots: THREE.Vector3[] = [];
  /** Pivots on rings around the cells' static objects (the standard sample is thin there). */
  const nearStatics: THREE.Vector3[] = [];

  beforeAll(async () => {
    const { EnvCellRenderer } = await import('../packages/renderer/src/world/EnvCellRenderer.js');
    const { SetupModelRenderer } = await import('../packages/renderer/src/models/SetupModelRenderer.js');
    const { ModelRenderer } = await import('../packages/renderer/src/models/ModelRenderer.js');
    const { MaterialFactory } = await import('../packages/renderer/src/models/MaterialFactory.js');
    const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
    const { populateDungeonCollision } = await import('../packages/renderer/src/world/DungeonCollisionBuild.js');
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    const { LandblockInfo } = await import('../packages/dat-parser/src/file-types/LandblockInfo.js');
    const portalDb = openDat(DAT_PATHS.portal), cellDb = openDat(DAT_PATHS.cell);
    const mf = new MaterialFactory(portalDb, new TextureManager(portalDb));
    const mr = new ModelRenderer(portalDb, mf);
    const sr = new SetupModelRenderer(portalDb, mr);
    const env = new EnvCellRenderer(portalDb, cellDb, mf, sr, mr);
    const info = (b: number) => {
      const d = cellDb.getFileData(((b & 0xffff0000) | 0xfffe) >>> 0);
      return d ? new LandblockInfo(new DatReader(d)) : null;
    };
    const cellIds: number[] = [];
    const n = info(HUB)?.numCells ?? 0;
    for (let i = 0; i < n; i++) { const id = (HUB | (0x100 + i)) >>> 0; if (cellDb.hasFile(id)) cellIds.push(id); }
    const build = (statics: boolean): DungeonCollision => {
      const c = new DungeonCollision();
      populateDungeonCollision(c, (HUB | 0xffff) >>> 0, {
        findInteriorCells: () => cellIds,
        getCellCollisionData: (id) => env.getCellCollisionData(id),
        loadEnvCell: (id) => (statics ? env.loadEnvCell(id) : { staticObjects: [] }),
        loadSetupModel: (id) => sr.loadSetupModel(id),
        loadGfxObj: (id) => mr.loadGfxObj(id),
        loadLandblockInfo: info,
      });
      return c;
    };
    col = build(true);
    colBare = build(false);
    // The dungeon group the camera's ray sees: each cell's geometry meshes, as main.ts hands them to setDungeonGroup.
    group = new THREE.Group();
    for (const id of cellIds) { const g = cellGeometryGroup(env, id); if (g) group.add(g); }
    group.updateMatrixWorld(true);
    loadCollisionMeshes(col, [group], 'group');
    loadCollisionMeshes(colBare, [group], 'group');

    // The drawn wall surfaces, for a clearance measure that shares no code with the collision.
    const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
    group.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh || !m.userData.cellGeometry) return;
      const pos = m.geometry.getAttribute('position');
      const idx = m.geometry.getIndex();
      const count = idx ? idx.count : pos.count;
      for (let i = 0; i + 2 < count; i += 3) {
        const ia = idx ? idx.getX(i) : i, ib = idx ? idx.getX(i + 1) : i + 1, ic = idx ? idx.getX(i + 2) : i + 2;
        a.fromBufferAttribute(pos, ia).applyMatrix4(m.matrixWorld);
        b.fromBufferAttribute(pos, ib).applyMatrix4(m.matrixWorld);
        c.fromBufferAttribute(pos, ic).applyMatrix4(m.matrixWorld);
        const tri = new THREE.Triangle(a.clone(), b.clone(), c.clone());
        const lo = { x: Math.min(a.x, b.x, c.x) - 0.5, y: Math.min(a.y, b.y, c.y) - 0.5, z: Math.min(a.z, b.z, c.z) - 0.5 };
        const hi = { x: Math.max(a.x, b.x, c.x) + 0.5, y: Math.max(a.y, b.y, c.y) + 0.5, z: Math.max(a.z, b.z, c.z) + 0.5 };
        for (let x = Math.floor(lo.x / GRID); x <= Math.floor(hi.x / GRID); x++)
          for (let y = Math.floor(lo.y / GRID); y <= Math.floor(hi.y / GRID); y++)
            for (let z = Math.floor(lo.z / GRID); z <= Math.floor(hi.z / GRID); z++) {
              const k = `${x}:${y}:${z}`;
              let l = grid.get(k); if (!l) grid.set(k, l = []);
              l.push(tri);
            }
      }
    });

    // Standable pivots: a half-metre grid over the landblock, every walkable floor under a point that lies in a cell, 1.5 m up
    // (CAMERA_DEFAULT_PIVOT_Z), the pivot itself in a cell too, with 0.35 m (or more) of clearance from every wall and static
    // (a tiny move toward each of 8 headings: a polygon is met only when the move opposes its face). The body's own radius is
    // 0.48 m; the tighter poses are the ones a static or a corner decides.
    const offX = ((HUB >>> 24) & 0xff) * 192, offY = ((HUB >>> 16) & 0xff) * 192;
    const pivotOk = (p: THREE.Vector3): boolean => {
      if (col.findCellContaining(p.x, p.z, p.y - 0.6) === 0 || col.findCellContaining(p.x, p.z, p.y) === 0) return false;
      for (let k = 0; k < 8; k++) {
        const a = (k / 8) * Math.PI * 2;
        if (col.sweepSphere(p, new THREE.Vector3(p.x + Math.sin(a) * 1e-3, p.y, p.z + Math.cos(a) * 1e-3), 0.35) !== null) return false;
      }
      return true;
    };
    for (let gx = 0; gx < 192; gx += 0.5) {
      for (let gy = 0; gy < 192; gy += 0.5) {
        for (const f of col.floorPlanesAt(offX + gx, offY + gy, 0.99)) {
          const p = new THREE.Vector3(offX + gx, f.y + 1.5, offY + gy);
          if (pivotOk(p)) pivots.push(p);
        }
      }
    }
    // Pivots beside the cells' statics: a ring of 8 around each static's origin at 1.0 m and 1.6 m, on the floor under it, with the same clearance.
    let stabs = 0, withBsp = 0;
    const seen = new Set<string>();
    for (const id of cellIds) {
      for (const st of env.loadEnvCell(id)?.staticObjects ?? []) {
        stabs++;
        const hb = (st.id >>> 24) & 0xff;
        const gfxs = hb === 0x02 ? (sr.loadSetupModel(st.id)?.parts ?? []).map((g) => mr.loadGfxObj(g)) : [mr.loadGfxObj(st.id)];
        if (gfxs.some((g) => !!g?.physicsBSP && g.physicsPolygons.size > 0)) withBsp++;
        const o = st.frame.origin;
        for (const rad of [1.0, 1.6]) for (let k = 0; k < 8; k++) {
          const a = (k / 8) * Math.PI * 2;
          const gx = o.x + Math.sin(a) * rad, gy = o.y + Math.cos(a) * rad;
          const floors = col.floorPlanesAt(offX + gx, offY + gy, 0.99).filter((f) => f.y <= o.z + 0.5 && f.y > o.z - 6);
          if (floors.length === 0) continue;
          const p = new THREE.Vector3(offX + gx, floors[0].y + 1.5, offY + gy);
          const key = `${p.x.toFixed(2)}:${p.y.toFixed(2)}:${p.z.toFixed(2)}`;
          if (seen.has(key) || !pivotOk(p)) continue;
          seen.add(key);
          nearStatics.push(p);
        }
      }
    }
    console.log(`[camera-wall-clip] ${stabs} static placements, ${withBsp} with a physics BSP, ${nearStatics.length} pivots beside them`);
    // Every nth, so the 16-heading sweep stays a few thousand eyes.
    const keep = Math.max(1, Math.floor(pivots.length / 400));
    for (let i = pivots.length - 1; i >= 0; i--) if (i % keep !== 0) pivots.splice(i, 1);
  }, 300000);

  /** The distance from `p` (THREE world) to the nearest drawn wall triangle. */
  const tmp = new THREE.Vector3();
  function wallDistance(p: THREE.Vector3): number {
    let best = Infinity;
    const cx = Math.floor(p.x / GRID), cy = Math.floor(p.y / GRID), cz = Math.floor(p.z / GRID);
    for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) for (let z = cz - 1; z <= cz + 1; z++) {
      for (const t of grid.get(`${x}:${y}:${z}`) ?? []) {
        t.closestPointToPoint(p, tmp);
        best = Math.min(best, tmp.distanceTo(p));
      }
    }
    return best;
  }

  /** Retail's default boom at 16 headings about each pivot, through `clip`: the eyes it leaves. */
  function eyes(clip: (pivot: THREE.Vector3, b: ReturnType<typeof boom>) => number): THREE.Vector3[] {
    const out: THREE.Vector3[] = [];
    for (const pivot of pivots) {
      for (let k = 0; k < 16; k++) {
        const yaw = (k / 16) * Math.PI * 2;
        const b = boom(Math.sin(yaw), Math.cos(yaw));
        const d = clip(pivot, b);
        out.push(new THREE.Vector3(pivot.x + (b.x / b.len) * d, pivot.y + (b.y / b.len) * d, pivot.z + (b.z / b.len) * d));
      }
    }
    return out;
  }

  /**
   * How far the near plane's corner is from the eye: znear 0.1 (RETAIL_ZNEAR) * sqrt(1 + tan(v/2)^2 + (aspect * tan(v/2))^2), with the
   * vertical angle v = Field of View / (aspect - 0.1) (retailVerticalFovDeg). At the owner's 1.91:1 window: 0.161 m at the DreamWeave
   * default 110, 0.232 m at the largest preference (160); the eye must be at least this far off every wall. 0.238 covers both.
   */
  const NEAR_CORNER = 0.238;
  const DEFAULT_CORNER = 0.161;

  it('samples a real spread of standable pivots', () => {
    console.log(`[camera-wall-clip] ${pivots.length} pivots`);
    expect(pivots.length).toBeGreaterThan(50);
  });

  it('the dungeon clip leaves no eye outside the cells, nor within a near-plane corner of a drawn wall', () => {
    const t0 = performance.now();
    const fixed = eyes((p, b) => dungeonViewerDistance(col, p, b.x, b.y, b.z, 2.9));
    const perCall = (performance.now() - t0) / (pivots.length * 16);
    // The same clips timed and checksummed (a refactor of the sweep must not move one distance).
    const booms: { pivot: THREE.Vector3; b: ReturnType<typeof boom> }[] = [];
    for (const pivot of [...pivots, ...nearStatics]) for (let k = 0; k < 16; k++) { const yaw = (k / 16) * Math.PI * 2; booms.push({ pivot, b: boom(Math.sin(yaw), Math.cos(yaw)) }); }
    const st = clipStats('hub-dungeon', booms.length, (i) => { const { pivot, b } = booms[i]; return dungeonViewerDistance(col, pivot, b.x, b.y, b.z, 2.9); });
    // Golden: sha1 of every distance (9 dp) taken from the sweep before its allocations were trimmed (head 2de4f3e7).
    expect(st.checksum).toBe('f74c888c215cedf1ced479358a1a88d15df2d39d');
    const outside = fixed.filter((e) => col.findCellContaining(e.x, e.z, e.y) === 0).length;
    const tooClose = fixed.filter((e) => wallDistance(e) < NEAR_CORNER).length;
    console.log(`[camera-wall-clip] fixed (${perCall.toFixed(3)} ms per clip): ${fixed.length} eyes, ${outside} outside every cell, ${tooClose} within ${NEAR_CORNER.toFixed(3)} m of a wall`);
    expect(outside).toBe(0);
    expect(tooClose).toBe(0);
  });

  it('the cells\' static objects change the clip on the real geometry, and no eye ends inside a wall or a static', () => {
    let differ = 0, calls = 0;
    const eyesFixed: THREE.Vector3[] = [];
    for (const pivot of [...pivots, ...nearStatics]) {
      for (let k = 0; k < 16; k++) {
        const yaw = (k / 16) * Math.PI * 2;
        const b = boom(Math.sin(yaw), Math.cos(yaw));
        const withStatics = dungeonViewerDistance(col, pivot, b.x, b.y, b.z, 2.9);
        const bare = dungeonViewerDistance(colBare, pivot, b.x, b.y, b.z, 2.9);
        calls++;
        if (Math.abs(withStatics - bare) > 0.01) differ++;
        eyesFixed.push(new THREE.Vector3(pivot.x + (b.x / b.len) * withStatics, pivot.y + (b.y / b.len) * withStatics, pivot.z + (b.z / b.len) * withStatics));
      }
    }
    // A sphere 0.2 m around the eye meets no face it could move into, whichever way (6 axes and 4 diagonals).
    const dirs = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1], [0.7, 0, 0.7], [-0.7, 0, 0.7], [0.7, 0, -0.7], [-0.7, 0, -0.7]];
    let inSolid = 0;
    for (const e of eyesFixed) {
      for (const d of dirs) {
        if (col.sweepSphere(e, new THREE.Vector3(e.x + d[0] * 1e-3, e.y + d[1] * 1e-3, e.z + d[2] * 1e-3), 0.2, true) !== null) { inSolid++; break; }
      }
    }
    console.log(`[camera-wall-clip] statics change ${differ} of ${calls} clips; ${inSolid} eyes within 0.2 m of a face`);
    expect(differ).toBeGreaterThan(0);
    expect(inSolid).toBe(0);
  });

  it('the mesh ray alone left eyes outside the cells and inside the near-plane corner distance (the defect, on the real cells)', () => {
    const ray = eyes((p, b) => col.getCameraDistance(p, b.x, b.z, 2.9, b.y));
    const outside = ray.filter((e) => col.findCellContaining(e.x, e.z, e.y) === 0).length;
    const tooClose = ray.filter((e) => wallDistance(e) < NEAR_CORNER).length;
    const tooCloseDefault = ray.filter((e) => wallDistance(e) < DEFAULT_CORNER).length;
    const worst = ray.reduce((m, e) => Math.min(m, wallDistance(e)), Infinity);
    console.log(`[camera-wall-clip] ray only: closest eye ${worst.toFixed(3)} m off a wall; ${ray.length} eyes, ${outside} outside every cell, ${tooClose} within ${NEAR_CORNER.toFixed(3)} m of a wall, ${tooCloseDefault} within ${DEFAULT_CORNER} m`);
    expect(outside + tooClose).toBeGreaterThan(0);
  });
});
