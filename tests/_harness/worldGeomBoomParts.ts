/**
 * The boom worlds of worldGeomBoomScene.ts as plain data for the pure functions of @ac/world-geom cameraBoom.ts: the render
 * meshes as `BoomMeshPart`s (in the order DungeonCollision's renderMeshes holds them), the world's cylinders, and a pure
 * collision that answers getCameraDistance with boomRayDistance and everything else through the real DungeonCollision.
 */
import * as THREE from 'three';
import { PICK_DOUBLE_SIDE, type PickRay } from '@ac/world-geom/pickGeom.js';
import { boomRayDistance, type BoomApart, type BoomCollision, type BoomCylinder, type BoomMeshPart, type BoomVec3 } from '@ac/world-geom/cameraBoom.js';
import type { DungeonCollision } from '../../packages/renderer/src/world/DungeonCollision.js';
import { oldAnswer, type BoomCase, type BoomWorld } from './worldGeomBoomScene.js';
import { canon } from './worldGeomGolden.js';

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

/** The render meshes DungeonCollision.setMeshes / setDungeonGroup collected for this world, as parts. */
export function partsOfWorld(w: BoomWorld): BoomMeshPart[] {
  const out: BoomMeshPart[] = [];
  if (w.mode === 'meshes') {
    for (const obj of w.roots) {
      const land = obj.userData.envCellId === undefined;
      obj.traverse((child) => {
        if (!(child instanceof THREE.Mesh)) return;
        addParts(out, child, land, land ? -1 : (obj.userData.envCellId as number) >>> 0);
      });
    }
  } else {
    w.roots[0].traverse((child) => {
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

interface Internals {
  cylinders: Map<unknown, BoomCylinder>;
  apartScope: unknown;
  apartPivot: { x: number; y: number; z: number };
  apart(envCellId: number): boolean;
  lastShellCell: number;
}
const inner = (dc: DungeonCollision): Internals => dc as unknown as Internals;

/** The world's cylinder obstacles (DungeonCollision's own records: x, z, radius, bottomY, topY, inCell, envCellId). */
export function cylindersOfWorld(w: BoomWorld): BoomCylinder[] {
  return Array.from(inner(w.dc).cylinders.values());
}

/** The pivot's apart() answer taken from the world's own DungeonCollision (a collision-world query, outside this extraction). */
function apartOf(dc: DungeonCollision, pivot: BoomVec3): BoomApart {
  const d = inner(dc);
  d.apartScope = undefined;
  d.apartPivot.x = pivot.x; d.apartPivot.y = pivot.y; d.apartPivot.z = pivot.z;
  return { apart: (id: number): boolean => d.apart(id) };
}

/** A collision for the compositions: the ray stage is the pure one, the rest is the real DungeonCollision. */
export function pureCollision(w: BoomWorld, parts: BoomMeshPart[], cylinders: BoomCylinder[]): BoomCollision {
  const dc = w.dc;
  const scratch: PickRay = { origin: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 0, z: 0 }, near: 0, far: 0 };
  return {
    getCameraDistance: (pivot, bx, bz, max, by, landFrom, minBoom) => {
      // The oracle may move the collision's cell hint (scopeFor); put it back, as a real cast leaves what the next one reads.
      const saved = inner(dc).lastShellCell;
      try {
        return boomRayDistance(parts, cylinders, apartOf(dc, pivot), pivot, bx, bz, max, by, landFrom, minBoom, scratch);
      } finally {
        inner(dc).lastShellCell = saved;
      }
    },
    findCellContaining: (x, y, z, pref) => dc.findCellContaining(x, y, z, pref),
    viewerReachesLand: (x, y, z, r) => dc.viewerReachesLand(x, y, z, r),
    viewerSphereContact: (pivot, dx, dy, dz, limit, surface) => dc.viewerSphereContact(pivot as THREE.Vector3, dx, dy, dz, limit, surface),
  };
}

/** The old answer line, computed by the pure ray stage and the world-geom compositions (the terrain and sphere stages are the real ones). */
export async function pureAnswer(w: BoomWorld, c: BoomCase, parts: BoomMeshPart[], cylinders: BoomCylinder[]): Promise<string> {
  const { dungeonBoomDistance, surfaceBoomDistance } = await import('@ac/world-geom/cameraBoom.js');
  const col = pureCollision(w, parts, cylinders);
  const pivot = { x: c.px, y: c.py, z: c.pz };
  const ray = (landFrom: number, minBoom: number): number => col.getCameraDistance(pivot, c.bx, c.bz, c.max, c.by, landFrom, minBoom);
  const a = ray(0, 0.5), b = ray(2.5, 0.5), d = ray(0, 0.05), e = ray(2.5, 0.05);
  const s = w.kind === 'dungeon'
    ? dungeonBoomDistance(col, pivot, c.bx, c.by, c.bz, c.max)
    : surfaceBoomDistance({ collision: col, terrain: w.terrain!, seenOutside: (id) => w.seenOutside(id) }, c.cell, pivot, c.bx, c.by, c.bz, c.max);
  return `a:${canon(a)} b:${canon(b)} d:${canon(d)} e:${canon(e)} s:${canon(s)}`;
}

export { oldAnswer };
