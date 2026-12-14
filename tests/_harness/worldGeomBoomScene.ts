/**
 * Worlds, camera poses and the OLD answers for the @ac/world-geom camera boom golden test (tests/verify-world-geom-boom.ts)
 * and its generator (tools/wg-boom-golden-gen.ts).
 *
 * The question: for a camera pivot and a sought boom (back and up from the pivot), how long is the clipped boom? The old
 * answer is read off the shipped three.js path: the real DungeonCollision (three Raycaster over real THREE meshes, cylinders,
 * BSP sphere sweep), the real TerrainCollision, and the real ViewerBoom compositions.
 *
 * Worlds:
 *  - synthetic surface and synthetic dungeon (always run): planes (front, back and double sided), boxes, a tetrahedron,
 *    mirrored and non-uniformly scaled roots, degenerate triangles, an InstancedMesh, env cell roots (one of them "apart"
 *    from the pivot's cell group), scenery / building / cell-static cylinders (some height limited), physics BSP boxes for
 *    the sphere stage and a hilly terrain;
 *  - real (need the dats): Holtburg A9B4 (outdoor and every interior cell pivot, with the real shells, cells, statics and
 *    scenery) and the Facility Hub dungeon (8A02).
 *
 * Each pose records, as exact text (canon: the sign of zero kept): the ray stage for landFrom 0 and 2.5 and for the two
 * boom floors, and the composed answer (surfaceViewerDistance or dungeonViewerDistance).
 *
 * This file imports nothing from the extraction: it must run at the pre-extraction commit.
 */
import * as THREE from 'three';
import { makePlane, TerrainCollision, landblockX, landblockY, type PhysicsPolygon } from '@ac/shared';
import { PICK_DOUBLE_SIDE } from '@ac/world-geom/pickGeom.js';
import { buildCellGeometryData } from '@ac/world-geom/cellGeometry.js';
import { surfaceIsTextured } from '../../packages/renderer/src/models/ModelRenderer.js';
import type { EnvCellRenderer } from '../../packages/renderer/src/world/EnvCellRenderer.js';
import type { BoomMeshPart } from '@ac/world-geom/cameraBoom.js';
import { COLLISION_BUILDING, COLLISION_CELL, collisionGroupKey } from '@ac/world-geom/records/collisionParts.js';
import { DungeonCollision, collisionKey } from '../../packages/renderer/src/world/DungeonCollision.js';
import { dungeonViewerDistance, surfaceViewerDistance, type SurfaceViewerWorld } from '../../packages/renderer/src/scene/ViewerBoom.js';
import { CAMERA_MIN_BOOM } from '../../packages/renderer/src/scene/RetailCamera.js';
import { canon } from './worldGeomGolden.js';

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One camera pose: the pivot (THREE world), the boom vector (x, y up, z), the sought length and the player's cell. */
export interface BoomCase {
  name: string;
  px: number; py: number; pz: number;
  bx: number; by: number; bz: number;
  max: number;
  cell: number;
}

export interface BoomWorld {
  name: string;
  kind: 'surface' | 'dungeon';
  dc: DungeonCollision;
  /** The render parts the collision was given (its collisionParts record holds exactly these). */
  parts: BoomMeshPart[];
  terrain: TerrainCollision | null;
  seenOutside(cellId: number): boolean;
  cases: BoomCase[];
}

function positionsOf(g: THREE.BufferGeometry): ArrayLike<number> {
  const a = g.getAttribute('position') as THREE.BufferAttribute | THREE.InterleavedBufferAttribute;
  if ((a as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute || a.itemSize !== 3 || a.normalized) {
    const out = new Float32Array(a.count * 3);
    for (let i = 0; i < a.count; i++) { out[i * 3] = a.getX(i); out[i * 3 + 1] = a.getY(i); out[i * 3 + 2] = a.getZ(i); }
    return out;
  }
  return a.array as ArrayLike<number>;
}

/** A mesh (or each instance of an InstancedMesh) as boom parts, as Mesh.raycast / InstancedMesh.raycast would test it. */
function addParts(out: BoomMeshPart[], mesh: THREE.Mesh, landMesh: boolean, envCellId: number): void {
  const g = mesh.geometry;
  if (g.drawRange.start !== 0 || g.drawRange.count !== Infinity) throw new Error('draw ranges are not modelled');
  if (Array.isArray(mesh.material)) {
    // Every material is made double sided for the cast, so groups matter only if they leave triangles out.
    const total = g.index ? g.index.count : g.getAttribute('position').count;
    const covered = g.groups.reduce((n, gr) => n + gr.count, 0);
    if (covered !== total) throw new Error('material groups that leave triangles out are not modelled');
  }
  const base = {
    id: 0, positions: positionsOf(g), indices: g.index ? (g.index.array as ArrayLike<number>) : null, side: PICK_DOUBLE_SIDE,
    sphere: g.boundingSphere ? { x: g.boundingSphere.center.x, y: g.boundingSphere.center.y, z: g.boundingSphere.center.z, r: g.boundingSphere.radius } : null,
    box: g.boundingBox ? { min: { x: g.boundingBox.min.x, y: g.boundingBox.min.y, z: g.boundingBox.min.z }, max: { x: g.boundingBox.max.x, y: g.boundingBox.max.y, z: g.boundingBox.max.z } } : null,
    landMesh, envCellId,
  };
  if ((mesh as THREE.InstancedMesh).isInstancedMesh) {
    const im = mesh as THREE.InstancedMesh;
    const local = new THREE.Matrix4();
    for (let i = 0; i < im.count; i++) {
      im.getMatrixAt(i, local);
      out.push({ ...base, id: out.length, world: Array.from(new THREE.Matrix4().multiplyMatrices(im.matrixWorld, local).elements) });
    }
  } else {
    out.push({ ...base, id: out.length, world: Array.from(mesh.matrixWorld.elements) });
  }
}

/** The render meshes the old DungeonCollision.setMeshes ('meshes': every mesh under each root) / setDungeonGroup ('group': a cell's `cellGeometry` meshes) collected, as parts. */
export function partsOfRoots(roots: readonly THREE.Object3D[], mode: 'meshes' | 'group'): BoomMeshPart[] {
  const out: BoomMeshPart[] = [];
  if (mode === 'meshes') {
    for (const obj of roots) {
      obj.updateMatrixWorld(true);
      const land = obj.userData.envCellId === undefined;
      obj.traverse((child) => {
        if (!(child instanceof THREE.Mesh)) return;
        addParts(out, child, land, land ? -1 : (obj.userData.envCellId as number) >>> 0);
      });
    }
  } else {
    roots[0].traverse((child) => {
      if (!(child instanceof THREE.Mesh && child.userData.cellGeometry)) return;
      let cell = -1;
      for (let o: THREE.Object3D | null = child; o; o = o.parent) {
        if (o.userData.envCellId !== undefined) { cell = (o.userData.envCellId as number) >>> 0; break; }
      }
      addParts(out, child, false, cell);
    });
  }
  return out;
}

/**
 * An env cell's drawn geometry as the old three cell mesh held it (EnvCellRenderer.createCellMesh before C3-cl): the cell's vertex buffer with one material group per surface
 * batch (front-face or both-face), the hole boxes on `userData`, the group at the cell's frame. The tests that measure the camera against drawn walls and the cell-centre
 * rules need it as three geometry; the renderer itself builds none now (acgl2 draws the cell), so it is rebuilt here from the same three-free data (`buildCellGeometryData`).
 */
export function cellGeometryGroup(env: EnvCellRenderer, cellId: number): THREE.Group | null {
  const envCell = env.loadEnvCell(cellId);
  if (!envCell) return null;
  const cellStruct = env.getCellStruct(envCell);
  if (!cellStruct) return null;
  const factory = (env as unknown as { materialFactory: { getSurface(id: number): unknown } }).materialFactory;
  const data = buildCellGeometryData(cellStruct, envCell.surfaces, (id) => surfaceIsTextured(factory.getSurface(id) as never), new Set(envCell.cellPortals.map((p) => p.polygonId)));
  const group = new THREE.Group();
  group.name = `envcell_${(cellId >>> 0).toString(16).padStart(8, '0')}`;
  group.userData.envCellId = cellId >>> 0;
  const index: number[] = [];
  const materials: THREE.Material[] = [];
  const geometry = new THREE.BufferGeometry();
  data.batches.forEach((b, i) => {
    geometry.addGroup(index.length, b.indices.length, i);
    for (const k of b.indices) index.push(k);
    materials.push(new THREE.MeshBasicMaterial({ side: b.bothFaces ? THREE.DoubleSide : THREE.FrontSide }));
  });
  geometry.setAttribute('position', new THREE.BufferAttribute(data.positions, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(data.normals, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(data.uvs, 2));
  geometry.setIndex(new THREE.BufferAttribute(new Uint16Array(index), 1));
  const mesh = new THREE.Mesh(geometry, materials);
  mesh.userData.cellGeometry = true;
  group.add(mesh);
  if (data.holeBoxes) group.userData.holeBoxes = data.holeBoxes;
  const pos = envCell.position;
  group.position.set(landblockX(cellId) * 192 + pos.origin.x, pos.origin.z, landblockY(cellId) * 192 + pos.origin.y);
  group.quaternion.set(-pos.orientation.x, -pos.orientation.z, -pos.orientation.y, pos.orientation.w);
  group.updateMatrixWorld(true);
  // The objects standing in the cell (the old cell mesh carried them as per-object meshes under the cell group): the plain parts the camera ray reads, as meshes at their world frames.
  const inverse = group.matrixWorld.clone().invert();
  for (const part of env.createCellCollisionParts(cellId, true)?.statics ?? []) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(Float32Array.from(part.positions as ArrayLike<number>), 3));
    if (part.indices) geo.setIndex(new THREE.BufferAttribute(Uint32Array.from(part.indices as ArrayLike<number>), 1));
    const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
    mesh.matrixAutoUpdate = false;
    mesh.matrix.copy(inverse).multiply(new THREE.Matrix4().fromArray(Array.from(part.world)));
    group.add(mesh);
  }
  group.updateMatrixWorld(true);
  return group;
}

/** File plain parts in a collision world's record: the land parts as one building group, each env cell's as a cell group. */
export function loadCollisionParts(dc: DungeonCollision, parts: readonly BoomMeshPart[]): void {
  const rec = dc.collisionParts;
  rec.clear();
  const land = parts.filter((p) => p.envCellId < 0);
  rec.setGroup(0, collisionGroupKey(COLLISION_BUILDING, 0), land);
  const byCell = new Map<number, BoomMeshPart[]>();
  for (const p of parts) if (p.envCellId >= 0) { let l = byCell.get(p.envCellId); if (!l) byCell.set(p.envCellId, l = []); l.push(p); }
  for (const [cell, list] of byCell) rec.setGroup(0, collisionGroupKey(COLLISION_CELL, 0, cell & 0xffff), list);
}

/** What the tests used to hand DungeonCollision.setMeshes / setDungeonGroup: three meshes, read as the parts the camera ray now casts. */
export function loadCollisionMeshes(dc: DungeonCollision, roots: readonly THREE.Object3D[], mode: 'meshes' | 'group' = 'meshes'): void {
  loadCollisionParts(dc, partsOfRoots(roots, mode));
}

// ---------------------------------------------------------------- geometry helpers

type V3 = [number, number, number];
const IDQ = { w: 1, x: 0, y: 0, z: 0 };
const OUTDOOR = 0x00000001;
const mat = (side: THREE.Side): THREE.Material => new THREE.MeshBasicMaterial({ side });

function planeMesh(side: THREE.Side, w: number, h: number): THREE.Mesh {
  return new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat(side));
}

function boxMesh(side: THREE.Side, w: number, h: number, d: number): THREE.Mesh {
  return new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat(side));
}

function tetraMesh(side: THREE.Side): THREE.Mesh {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 2, 0, 0, 0, 2, 0, 0, 0, 2]), 3));
  g.setIndex([0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3]);
  return new THREE.Mesh(g, mat(side));
}

/** A zero-area triangle, a collinear one, one with a repeated index, and one real triangle. */
function degenerateMesh(): THREE.Mesh {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 2, 0, 0, 0, 3, 0, 3, 0, 0, 0, 0, 3]), 3));
  g.setIndex([0, 1, 2, 3, 4, 5, 6, 6, 7, 6, 7, 8]);
  return new THREE.Mesh(g, mat(THREE.FrontSide));
}

function at(o: THREE.Object3D, x: number, y: number, z: number, ry = 0, scale?: V3, rx = 0): THREE.Object3D {
  o.position.set(x, y, z);
  o.rotation.set(rx, ry, 0);
  if (scale) o.scale.set(...scale);
  return o;
}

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

let keyN = 0;
const shell = (dc: DungeonCollision, cx: number, cy: number, z0: number, hx: number, hy: number, h: number): void =>
  dc.addGfxObjCollision(collisionKey.building(0, keyN++, 'p', 0), boxGfx(hx, hy, h), { x: cx, y: cy, z: z0 }, IDQ, 0, 0, 1, { building: true });
const landStatic = (dc: DungeonCollision, cx: number, cy: number, z0: number, hx: number, hy: number, h: number): void =>
  dc.addGfxObjCollision(collisionKey.landblockStatic(0, keyN++, 'p', 0), boxGfx(hx, hy, h), { x: cx, y: cy, z: z0 }, IDQ, 0, 0);
const cellStatic = (dc: DungeonCollision, cell: number, cx: number, cy: number, z0: number, hx: number, hy: number, h: number): void =>
  dc.addGfxObjCollision(collisionKey.cellStatic(cell, keyN++, 'p', 0), boxGfx(hx, hy, h), { x: cx, y: cy, z: z0 }, IDQ, 0, 0);

/** The synthetic worlds' env cells: 0x...0101 and 0x...0103 are in the pivot's group, 0x...0102 is apart from it. */
const CELL_A = 0xa9b40101, CELL_B = 0xa9b40102, CELL_C = 0xa9b40103;

/** DungeonCollision.apart is a private query of the collision world (the pivot's cell-group scope); the synthetic worlds fix its answer by cell. */
function setApart(dc: DungeonCollision, apartCells: readonly number[]): void {
  (dc as unknown as { apart: (id: number) => boolean }).apart = (id: number): boolean => apartCells.includes(id >>> 0);
}

// ---------------------------------------------------------------- poses

function boomOf(yaw: number, back: number, up: number): { x: number; y: number; z: number } {
  return { x: Math.sin(yaw) * back, y: up, z: Math.cos(yaw) * back };
}

interface CaseSpec {
  seed: number; count: number; centre: V3; spread: number; ys: number[]; backs: number[]; ups: number[]; maxes: Array<number | null>;
  aim: V3[]; cells: number[];
}

function caseGrid(prefix: string, s: CaseSpec): BoomCase[] {
  const rng = mulberry32(s.seed);
  const out: BoomCase[] = [];
  const pick = <T>(a: readonly T[]): T => a[Math.floor(rng() * a.length)];
  for (let i = 0; i < s.count; i++) {
    const px = s.centre[0] + (rng() - 0.5) * s.spread, pz = s.centre[2] + (rng() - 0.5) * s.spread, py = pick(s.ys);
    const back = pick(s.backs), up = pick(s.ups);
    let b: { x: number; y: number; z: number };
    if (i % 2 === 0 && s.aim.length > 0) {
      // Aimed at an object (with a little jitter) so a good share of the booms meet something.
      const t = pick(s.aim);
      const dx = t[0] - px + (rng() - 0.5) * 1.5, dz = t[2] - pz + (rng() - 0.5) * 1.5;
      const h = Math.hypot(dx, dz) || 1;
      b = { x: (dx / h) * back, y: up, z: (dz / h) * back };
    } else {
      b = boomOf(rng() * Math.PI * 2, back, up);
    }
    const sought = Math.hypot(b.x, b.y, b.z);
    const m = pick(s.maxes);
    out.push({ name: `${prefix}${i}`, px, py, pz, bx: b.x, by: b.y, bz: b.z, max: m === null ? sought : m, cell: pick(s.cells) });
  }
  return out;
}

/** Hand-placed poses every world carries: the boundary cases of the stage (a zero boom, a tiny one, no length, the floor). */
function edgeCases(prefix: string, p: V3, wallX: number, cell: number): BoomCase[] {
  const [x, y, z] = p;
  const c = (name: string, bx: number, by: number, bz: number, max: number, px = x, py = y, pz = z): BoomCase =>
    ({ name: `${prefix}${name}`, px, py, pz, bx, by, bz, max, cell });
  return [
    c('zero', 0, 0, 0, 3),
    c('tiny', 0.0004, 0, 0.0004, 3),
    c('max0', 0, 0.825, 2.75, 0),
    c('maxTiny', 0, 0.825, 2.75, 0.01),
    c('straightUp', 0, 3, 0, 3),
    c('straightDown', 0, -3, 0, 3),
    c('alongWall', 0, 0, 2.75, 8, wallX - 0.2, y, z),
    c('intoWallClose', 2, 0.1, 0, 2.2, wallX - 0.2, y, z),
    c('intoWall', 2, 0.1, 0, 2.2, wallX - 0.35, y, z),
    c('longMax', 0, 0.825, 2.75, 30),
    c('farFromAll', 0, 0.825, 2.75, 5, x + 60, y, z + 60),
  ];
}

// ---------------------------------------------------------------- synthetic worlds

function terrainHilly(): TerrainCollision {
  const t = new TerrainCollision();
  const heights: number[] = [];
  for (let i = 0; i < 81; i++) heights.push(0.5 + 3 * (1 + Math.sin(i * 0.9)) * (1 + Math.cos(i * 0.4)) / 2);
  t.setLandblock(0, 0, { heights, blockX: 0, blockY: 0 });
  return t;
}

const SURFACE_AIM: V3[] = [[96, 2, 90], [100, 2, 102], [90, 1.5, 96], [102, 1, 96], [96, 1.5, 104], [88, 1.5, 100], [94, 1, 88], [98, 5, 96], [96, 0.3, 96], [94, 1, 100], [104, 1, 92], [97, 4, 110], [93, 1.5, 93], [99, 1, 99]];

export function buildSyntheticSurface(): BoomWorld {
  keyN = 0;
  const dc = new DungeonCollision();
  const roots: THREE.Object3D[] = [];
  // Land objects (building shells and land statics: no env cell root).
  roots.push(at(planeMesh(THREE.FrontSide, 6, 6), 96, 2, 90));
  roots.push(at(planeMesh(THREE.BackSide, 6, 6), 100, 2, 102, Math.PI / 2));
  roots.push(at(boxMesh(THREE.FrontSide, 3, 3, 3), 90, 1.5, 96, 0.4));
  roots.push(at(tetraMesh(THREE.FrontSide), 102, 1, 96, 0.8, [2, 1.5, 2.5]));
  roots.push(at(boxMesh(THREE.FrontSide, 2, 2, 2), 96, 1.5, 104, 0, [-1, 1, 1]));
  roots.push(at(boxMesh(THREE.BackSide, 2, 2, 2), 88, 1.5, 100, 0.3, [1, 1, -1.3]));
  roots.push(at(boxMesh(THREE.DoubleSide, 1, 1, 1), 94, 1, 88, 0.6, [2, 0.5, 3]));
  roots.push(at(planeMesh(THREE.DoubleSide, 30, 10), 98, 5, 96, Math.PI / 2)); // a long wall along z: grazing booms
  roots.push(at(planeMesh(THREE.FrontSide, 20, 20), 96, 0.3, 96, 0, undefined, -Math.PI / 2)); // a low floor
  const deg = degenerateMesh();
  roots.push(at(deg, 94, 1, 100, 0.2, [1, 1, 1]));
  const inst = new THREE.InstancedMesh(new THREE.BoxGeometry(1.5, 1.5, 1.5), mat(THREE.FrontSide), 3);
  const m = new THREE.Matrix4();
  inst.setMatrixAt(0, m.makeTranslation(104, 1, 92));
  inst.setMatrixAt(1, m.compose(new THREE.Vector3(97, 1, 110), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.7), new THREE.Vector3(1.5, 1, 2)));
  inst.setMatrixAt(2, m.compose(new THREE.Vector3(93, 1.5, 93), new THREE.Quaternion(), new THREE.Vector3(-1, 1, 1)));
  inst.instanceMatrix.needsUpdate = true;
  roots.push(inst);
  // Interior cells: roots tagged with the env cell id, a static as a child.
  for (const [cell, x, z] of [[CELL_A, 99, 99], [CELL_B, 96, 96], [CELL_C, 91, 91]] as Array<[number, number, number]>) {
    const g = new THREE.Group();
    g.userData.envCellId = cell;
    g.add(at(boxMesh(THREE.FrontSide, 2.5, 2.5, 2.5), x, 1, z));
    g.add(at(planeMesh(THREE.BackSide, 4, 4), x + 1.5, 2, z, Math.PI / 2));
    roots.push(g);
  }
  const parts = partsOfRoots(roots, 'meshes');
  loadCollisionParts(dc, parts);
  setApart(dc, [CELL_B]);
  // Cylinders: a land tree, scenery, a building's, height-limited canopies, and cell statics (CELL_B is apart).
  dc.addCylinderObstacle(collisionKey.landblockStatic(0, 100, 'c', 0), 94, 100, 0.6);
  dc.addCylinderObstacle(collisionKey.scenery(0, 101, 'c', 0), 100, 94, 0.4);
  dc.addCylinderObstacle(collisionKey.scenery(0, 102, 'c', 0), 96, 100, 0.8, 3, 8);
  dc.addCylinderObstacle(collisionKey.building(0, 103, 'c', 0), 92, 90, 1.2, -Infinity, 2);
  dc.addCylinderObstacle(collisionKey.cellStatic(CELL_A, 104, 'c', 0), 97, 92, 0.5);
  dc.addCylinderObstacle(collisionKey.cellStatic(CELL_B, 105, 'c', 0), 95, 95, 0.5);
  dc.addCylinderObstacle(collisionKey.landblockStatic(0, 106, 'c', 0), 101, 101, 0.3, 0, 1.4);
  // Physics BSP boxes for the sphere stage.
  shell(dc, 96, 90, 0, 3, 0.2, 4);
  landStatic(dc, 90, 96, 0, 1.5, 1.5, 3);
  landStatic(dc, 100, 105, 0, 1, 1, 2);
  cellStatic(dc, CELL_A, 99, 99, 0, 1.2, 1.2, 2.5);
  const terrain = terrainHilly();
  const centre: V3 = [96, 0, 96];
  const cells = [OUTDOOR, OUTDOOR, OUTDOOR, CELL_A, 0x100, 0x101];
  const cases = [
    ...caseGrid('s', { seed: 0xb001, count: 560, centre, spread: 20, ys: [0.5, 1.5, 1.5, 3, 5, 9], backs: [0.4, 1.2, 2.75, 2.75, 6, 10], ups: [-1.5, -0.4, 0.825, 0.825, 2.5], maxes: [null, null, null, 12, 0.6], aim: SURFACE_AIM, cells }),
    ...edgeCases('se:', [96, 1.5, 96], 98, OUTDOOR),
    // The pivot inside a box and inside a cylinder's disc, and a pivot on the shell's face.
    { name: 'sIn:box', px: 90, py: 1.5, pz: 96, bx: 0, by: 0.825, bz: 2.75, max: 2.87, cell: OUTDOOR },
    { name: 'sIn:cyl', px: 94.2, py: 1.5, pz: 100, bx: 0, by: 0.825, bz: 2.75, max: 2.87, cell: OUTDOOR },
    { name: 'sIn:cylCanopyAbove', px: 96, py: 9, pz: 100, bx: 2.75, by: 0, bz: 0, max: 2.75, cell: OUTDOOR },
  ];
  return { name: 'synthetic-surface', kind: 'surface', dc, parts, terrain, seenOutside: (id) => id !== 0x101 && id !== CELL_C, cases };
}

const DUNGEON_AIM: V3[] = [[50, 1.5, 44], [56, 1.5, 50], [44, 1.5, 50], [50, 1.5, 58], [52, 1, 52], [47, 1, 47], [50, 4, 50]];

export function buildSyntheticDungeon(): BoomWorld {
  keyN = 0;
  const dc = new DungeonCollision();
  const group = new THREE.Group();
  const cellRoot = (cell: number): THREE.Group => { const g = new THREE.Group(); g.userData.envCellId = cell; group.add(g); return g; };
  const geo = (o: THREE.Mesh): THREE.Mesh => { o.userData.cellGeometry = true; return o; };
  const a = cellRoot(CELL_A), b = cellRoot(CELL_B), c = cellRoot(CELL_C);
  // A room: four walls (single sided, the cast makes them double), a floor and a ceiling.
  a.add(at(geo(planeMesh(THREE.FrontSide, 12, 6)), 50, 3, 44));
  a.add(at(geo(planeMesh(THREE.FrontSide, 12, 6)), 50, 3, 56, Math.PI));
  a.add(at(geo(planeMesh(THREE.FrontSide, 12, 6)), 44, 3, 50, Math.PI / 2));
  a.add(at(geo(planeMesh(THREE.BackSide, 12, 6)), 56, 3, 50, -Math.PI / 2));
  a.add(at(geo(planeMesh(THREE.FrontSide, 12, 12)), 50, 0, 50, 0, undefined, -Math.PI / 2));
  a.add(at(geo(planeMesh(THREE.DoubleSide, 12, 12)), 50, 5, 50, 0, undefined, Math.PI / 2));
  // A mirrored pilaster, a tetrahedron, a scaled box, in cells; CELL_B is apart from the pivot's group.
  a.add(at(geo(boxMesh(THREE.FrontSide, 1, 5, 1)), 52, 2.5, 52, 0.5, [-1, 1, 1]));
  b.add(at(geo(boxMesh(THREE.FrontSide, 2, 2, 2)), 47, 1, 47, 0.2, [1.5, 1, 1]));
  c.add(at(geo(tetraMesh(THREE.FrontSide)), 50, 0.2, 58, 0.9, [1, 1, 1]));
  // The statics of a cell are not 'cellGeometry' meshes: setDungeonGroup leaves them out.
  a.add(at(boxMesh(THREE.FrontSide, 1, 1, 1), 49, 1, 49));
  group.updateMatrixWorld(true);
  const parts = partsOfRoots([group], 'group');
  loadCollisionParts(dc, parts);
  setApart(dc, [CELL_B]);
  dc.addCylinderObstacle(collisionKey.cellStatic(CELL_A, 1, 'c', 0), 48, 52, 0.5);
  dc.addCylinderObstacle(collisionKey.cellStatic(CELL_B, 2, 'c', 0), 53, 47, 0.5);
  dc.addCylinderObstacle(collisionKey.cellStatic(CELL_C, 3, 'c', 0), 50, 54, 0.4, 0, 3);
  cellStatic(dc, CELL_A, 52, 52, 0, 0.6, 0.6, 5);
  cellStatic(dc, CELL_A, 44.2, 50, 0, 0.1, 6, 6);
  cellStatic(dc, CELL_B, 47, 47, 0, 1, 1, 2);
  const cases = [
    ...caseGrid('d', { seed: 0xb002, count: 420, centre: [50, 0, 50], spread: 9, ys: [0.4, 1.5, 1.5, 3, 4.6], backs: [0.4, 1.2, 2.75, 2.75, 6, 10], ups: [-1.5, 0.825, 0.825, 2.5], maxes: [null, null, 12, 0.6], aim: DUNGEON_AIM, cells: [CELL_A] }),
    ...edgeCases('de:', [50, 1.5, 50], 56, CELL_A),
  ];
  return { name: 'synthetic-dungeon', kind: 'dungeon', dc, parts, terrain: null, seenOutside: () => false, cases };
}

// ---------------------------------------------------------------- real worlds (dats)

/** The Holtburg block A9B4's surface world: terrain, shells, interiors, statics, scenery, and the render meshes main.ts raycasts. */
export async function buildRealHoltburg(portal: string, cell: string): Promise<BoomWorld> {
  const BX = 0xa9, BY = 0xb4;
  const { buildLandblockWorld } = await import('./a9b4-world.js');
  const base = (await buildLandblockWorld(BX, BY, { interiors: true, dats: { portal, cell } }))({ slidingNormal: null });
  const dc = base.outdoorCollision as DungeonCollision;
  const terrain = base.terrain as TerrainCollision;
  const { openDat } = await import('./dat.js');
  const { MaterialFactory } = await import('../../packages/renderer/src/models/MaterialFactory.js');
  const { TextureManager } = await import('../../packages/renderer/src/models/TextureManager.js');
  const { ModelRenderer } = await import('../../packages/renderer/src/models/ModelRenderer.js');
  const { SetupModelRenderer } = await import('../../packages/renderer/src/models/SetupModelRenderer.js');
  const { EnvCellRenderer } = await import('../../packages/renderer/src/world/EnvCellRenderer.js');
  const { LandblockInfo, DatReader } = await import('@ac/dat-parser');
  const portalDb = openDat(portal), cellDb = openDat(cell);
  const mf = new MaterialFactory(portalDb, new TextureManager(portalDb));
  const mr = new ModelRenderer(portalDb, mf);
  const sr = new SetupModelRenderer(portalDb, mr);
  const env = new EnvCellRenderer(portalDb, cellDb, mf, sr, mr);
  const prefix = ((BX << 24) | (BY << 16)) >>> 0;
  const info = new LandblockInfo(new DatReader(cellDb.getFileData((prefix | 0xfffe) >>> 0)!));
  // The camera ray's parts from the DATs (EnvCellRenderer.create*CollisionParts), as the streamer files them: building shells, then every interior cell with its statics.
  const parts: BoomMeshPart[] = [];
  for (const b of info.buildings) parts.push(...env.createBuildingCollisionParts(b.modelId, BX * 192, BY * 192, b.frame.origin, b.frame.orientation));
  for (let i = 0x100; i < 0x100 + info.numCells; i++) {
    const c = env.createCellCollisionParts((prefix | i) >>> 0, true);
    if (c?.geometry) parts.push(c.geometry);
    if (c) parts.push(...c.statics);
  }
  loadCollisionParts(dc, parts);
  const rng = mulberry32(0xa9b4);
  const cases: BoomCase[] = [];
  const BOOMS: Array<[number, number]> = [[2.75, 0.825], [5, 2.5], [1.2, 0.4], [8, -1]];
  // Outdoors: round every building.
  let n = 0;
  for (const b of info.buildings.slice(0, 26)) {
    for (const [ox, oz] of [[-5, -5], [5, -5], [-5, 5], [5, 5], [0, 8]]) {
      const x = BX * 192 + b.frame.origin.x + ox, z = BY * 192 + b.frame.origin.y + oz;
      const h = terrain.getHeightAt(x, z);
      const y = (h ?? b.frame.origin.z) + 1.5;
      for (let k = 0; k < 2; k++) {
        const [back, up] = BOOMS[Math.floor(rng() * BOOMS.length)];
        const bm = boomOf(rng() * Math.PI * 2, back, up);
        cases.push({ name: `h:out${n++}`, px: x, py: y, pz: z, bx: bm.x, by: bm.y, bz: bm.z, max: Math.hypot(bm.x, bm.y, bm.z), cell: (prefix | 0x1) >>> 0 });
      }
    }
  }
  // Indoors: a pivot in every env cell the building cells hold (about 1.5 m above the cell frame's origin).
  for (let i = 0x100; i < 0x100 + info.numCells; i++) {
    const id = (prefix | i) >>> 0;
    const ec = env.loadEnvCell(id);
    if (!ec) continue;
    const ax = BX * 192 + ec.position.origin.x, ay = BY * 192 + ec.position.origin.y, az = ec.position.origin.z + 1.5;
    const found = dc.findCellContaining(ax, ay, az, id);
    if (found === 0) continue;
    for (let k = 0; k < 3; k++) {
      const [back, up] = BOOMS[Math.floor(rng() * BOOMS.length)];
      const bm = boomOf(rng() * Math.PI * 2, back, up);
      cases.push({ name: `h:in${i.toString(16)}.${k}`, px: ax, py: az, pz: ay, bx: bm.x, by: bm.y, bz: bm.z, max: Math.hypot(bm.x, bm.y, bm.z), cell: found });
    }
  }
  const seenOutside = (id: number): boolean => ((env.loadEnvCell(id)?.flags ?? 0) & 1) !== 0;
  return { name: 'holtburg-a9b4', kind: 'surface', dc, parts, terrain, seenOutside, cases };
}

/** The Facility Hub dungeon (8A02): its cells' collision and render meshes as the camera's dungeon path sees them. */
export async function buildRealDungeon(portal: string, cell: string): Promise<BoomWorld> {
  const HUB = 0x8a020000;
  const { openDat } = await import('./dat.js');
  const { EnvCellRenderer } = await import('../../packages/renderer/src/world/EnvCellRenderer.js');
  const { SetupModelRenderer } = await import('../../packages/renderer/src/models/SetupModelRenderer.js');
  const { ModelRenderer } = await import('../../packages/renderer/src/models/ModelRenderer.js');
  const { MaterialFactory } = await import('../../packages/renderer/src/models/MaterialFactory.js');
  const { TextureManager } = await import('../../packages/renderer/src/models/TextureManager.js');
  const { populateDungeonCollision } = await import('../../packages/renderer/src/world/DungeonCollisionBuild.js');
  const { DatReader } = await import('../../packages/dat-parser/src/DatReader.js');
  const { LandblockInfo } = await import('../../packages/dat-parser/src/file-types/LandblockInfo.js');
  const portalDb = openDat(portal), cellDb = openDat(cell);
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
  const dc = new DungeonCollision();
  populateDungeonCollision(dc, (HUB | 0xffff) >>> 0, {
    findInteriorCells: () => cellIds,
    getCellCollisionData: (id) => env.getCellCollisionData(id),
    loadEnvCell: (id) => env.loadEnvCell(id),
    loadSetupModel: (id) => sr.loadSetupModel(id),
    loadGfxObj: (id) => mr.loadGfxObj(id),
    loadLandblockInfo: info,
  });
  const parts: BoomMeshPart[] = [];
  for (const id of cellIds) { const g = env.createCellCollisionParts(id, false)?.geometry; if (g) parts.push(g); }
  loadCollisionParts(dc, parts);
  const rng = mulberry32(0x8a02);
  const BOOMS: Array<[number, number]> = [[2.75, 0.825], [5, 2.5], [1.2, 0.4], [8, -1]];
  const cases: BoomCase[] = [];
  for (const id of cellIds.slice(0, 90)) {
    const ec = env.loadEnvCell(id);
    if (!ec) continue;
    const ax = (HUB >>> 24) * 192 + ec.position.origin.x, ay = ((HUB >>> 16) & 0xff) * 192 + ec.position.origin.y, az = ec.position.origin.z + 1.5;
    if (dc.findCellContaining(ax, ay, az, id) === 0) continue;
    for (let k = 0; k < 4; k++) {
      const [back, up] = BOOMS[Math.floor(rng() * BOOMS.length)];
      const bm = boomOf(rng() * Math.PI * 2, back, up);
      cases.push({ name: `hub:${(id & 0xffff).toString(16)}.${k}`, px: ax, py: az, pz: ay, bx: bm.x, by: bm.y, bz: bm.z, max: Math.hypot(bm.x, bm.y, bm.z), cell: id });
    }
  }
  return { name: 'facility-hub', kind: 'dungeon', dc, parts, terrain: null, seenOutside: () => false, cases };
}

// ---------------------------------------------------------------- the old answers

export interface OldAnswer { line: string; ray: number }

/** What the shipped code answers for one pose: the ray stage (landFrom 0 / 2.5, floors 0.5 / CAMERA_MIN_BOOM) and the composition. */
export function oldAnswer(w: BoomWorld, c: BoomCase): OldAnswer {
  const pivot = new THREE.Vector3(c.px, c.py, c.pz);
  const ray = (landFrom: number, minBoom: number): number => w.dc.getCameraDistance(pivot, c.bx, c.bz, c.max, c.by, landFrom, minBoom);
  const a = ray(0, 0.5);
  const b = ray(2.5, 0.5);
  const d = ray(0, CAMERA_MIN_BOOM);
  const e = ray(2.5, CAMERA_MIN_BOOM);
  let s: number;
  if (w.kind === 'dungeon') {
    s = dungeonViewerDistance(w.dc, pivot, c.bx, c.by, c.bz, c.max);
  } else {
    const world: SurfaceViewerWorld = { collision: w.dc, terrain: w.terrain!, seenOutside: (id) => w.seenOutside(id) };
    s = surfaceViewerDistance(world, c.cell, pivot, c.bx, c.by, c.bz, c.max);
  }
  return { line: `a:${canon(a)} b:${canon(b)} d:${canon(d)} e:${canon(e)} s:${canon(s)}`, ray: a };
}

export interface BoomSceneGolden {
  cases: number;
  /** Poses whose ray stage ended short of the sought length (the world was met). */
  rayHits: number;
  /** Poses whose composed answer is shorter than the ray (the sphere stage clipped it). */
  sphereClips: number;
  answers: Record<string, string>;
}

export function oldGolden(w: BoomWorld): BoomSceneGolden {
  const answers: Record<string, string> = {};
  let rayHits = 0, sphereClips = 0;
  for (const c of w.cases) {
    const o = oldAnswer(w, c);
    answers[c.name] = o.line;
    if (o.ray < c.max) rayHits++;
    const parts = Object.fromEntries(o.line.split(' ').map((t) => [t[0], Number(t.slice(2))]));
    if (parts.s < parts.d) sphereClips++;
  }
  return { cases: w.cases.length, rayHits, sphereClips, answers };
}

// ---------------------------------------------------------------- the render-mesh fallbacks (no BSP cells loaded)

/**
 * A world of render meshes alone, the one DungeonCollision.getAdjustedMovement and getFloorHeight answer from when no BSP cell, cylinder or
 * sphere is loaded: walls at several headings (one back-facing, one a ramp-like slab), a box, a floor, a ceiling over it and a tilted floor.
 */
export function fallbackRoots(): THREE.Object3D[] {
  const roots: THREE.Object3D[] = [];
  roots.push(at(planeMesh(THREE.DoubleSide, 10, 3), 100, 43.5, 100));
  roots.push(at(planeMesh(THREE.FrontSide, 8, 3), 112, 43.5, 100, Math.PI / 2));
  roots.push(at(planeMesh(THREE.BackSide, 8, 3), 100, 43.5, 112, Math.PI));
  roots.push(at(planeMesh(THREE.DoubleSide, 8, 3), 90, 43.5, 100, 0.6));
  roots.push(at(boxMesh(THREE.FrontSide, 2, 2, 2), 104, 43, 106, 0.3));
  const floor = planeMesh(THREE.DoubleSide, 40, 40);
  floor.geometry.rotateX(-Math.PI / 2);
  roots.push(at(floor, 100, 42, 100));
  const ceiling = planeMesh(THREE.DoubleSide, 20, 20);
  ceiling.geometry.rotateX(-Math.PI / 2);
  roots.push(at(ceiling, 100, 45, 100));
  const ramp = planeMesh(THREE.DoubleSide, 6, 6);
  ramp.geometry.rotateX(-Math.PI / 2);
  roots.push(at(ramp, 108, 43.5, 92, 0.2, undefined, 0.35));
  for (const r of roots) r.updateMatrixWorld(true);
  return roots;
}

export interface FallbackQuery { name: string; x: number; y: number; z: number; dx: number; dz: number }

/** The movement and floor queries the fallbacks are pinned on (deterministic: a seeded draw around the fixture). */
export function fallbackQueries(): FallbackQuery[] {
  const rng = mulberry32(0xfa11);
  const out: FallbackQuery[] = [];
  for (let i = 0; i < 400; i++) {
    const a = rng() * Math.PI * 2, len = 0.3 + rng() * 3;
    out.push({
      name: `f${i}`, x: 93 + rng() * 21, y: 43 + rng() * 1.5 + (i % 7 === 0 ? 0.3 : 0), z: 95 + rng() * 19,
      dx: Math.sin(a) * len, dz: Math.cos(a) * len,
    });
  }
  return out;
}

/** The fallbacks' answers as exact text: the adjusted movement and the floor height from the pose and from 3 m above it. */
export function fallbackAnswer(dc: DungeonCollision, q: FallbackQuery): string {
  const [mx, mz] = dc.getAdjustedMovement(new THREE.Vector3(q.x, q.y, q.z), q.dx, q.dz);
  const f0 = dc.getFloorHeight(q.x, q.z, q.y);
  const f1 = dc.getFloorHeight(q.x, q.z, q.y + 3);
  return `m:${canon(mx)},${canon(mz)} f:${canon(f0)} g:${canon(f1)}`;
}
