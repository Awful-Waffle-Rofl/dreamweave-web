/**
 * The boom worlds of worldGeomBoomScene.ts as plain data for the pure functions of @ac/world-geom cameraBoom.ts: the render
 * meshes as `BoomMeshPart`s (in the order DungeonCollision's renderMeshes holds them), the world's cylinders, and a pure
 * collision that answers getCameraDistance with boomRayDistance and everything else through the real DungeonCollision.
 */
import * as THREE from 'three';
import { boomRayDistance, type BoomApart, type BoomCollision, type BoomCylinder, type BoomMeshPart, type BoomVec3 } from '@ac/world-geom/cameraBoom.js';
import type { DungeonCollision } from '../../packages/renderer/src/world/DungeonCollision.js';
import { oldAnswer, type BoomCase, type BoomWorld } from './worldGeomBoomScene.js';
import { canon } from './worldGeomGolden.js';

/** The collision world's render parts (the plain parts the world's collision was given), in the order they were added. */
export function partsOfWorld(w: BoomWorld): BoomMeshPart[] {
  return w.parts;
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
  return {
    getCameraDistance: (pivot, bx, bz, max, by, landFrom, minBoom) => {
      // The oracle may move the collision's cell hint (scopeFor); put it back, as a real cast leaves what the next one reads.
      const saved = inner(dc).lastShellCell;
      try {
        return boomRayDistance(parts, cylinders, apartOf(dc, pivot), pivot, bx, bz, max, by, landFrom, minBoom);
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
