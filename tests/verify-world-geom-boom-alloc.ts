/**
 * @ac/world-geom cameraBoom: what the three.js client runs per frame allocates nothing (the cylinder stage, the answer and sphere clamps, the mesh stage over a
 * plain ray, both compositions). A positive control (a fresh record per call) proves the probe sees allocation at all.
 *
 * Its own file on purpose: heap growth of a double-returning function depends on whether V8 inlines it, and a file that has already fed the same functions
 * many shapes of input (tests/verify-world-geom-boom.ts) measures the boxing of their doubles, not the code. Fresh and monomorphic, every piece measures zero.
 * boomRayDistance (the whole pure mesh stage in one call, for acgl2, not called by the client) is deliberately NOT pinned: measured on net10 it grows about
 * 170 B a call, no objects, only doubles V8 boxes across calls too big to inline, and every piece it calls measures zero on its own.
 */
import { describe, expect, it } from 'vitest';
import {
  boomCylinderBest, boomMeshDistance, boomRayAnswer, boomSphereClamp, surfaceBoomDistance, type BoomApart, type BoomCylinder, type BoomMeshPart,
} from '@ac/world-geom/cameraBoom.js';
import { PICK_DOUBLE_SIDE, type PickRay } from '@ac/world-geom/pickGeom.js';
import { heapGrowthBytes, leastGrowth } from './_harness/heapGrowth.js';

const NO_APART: BoomApart = { apart: () => false };
function planePart(z: number, over: Partial<BoomMeshPart> = {}): BoomMeshPart {
  return {
    id: 0, world: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], side: PICK_DOUBLE_SIDE, indices: [0, 1, 2, 0, 2, 3],
    positions: new Float32Array([-5, -5, z, 5, -5, z, 5, 5, z, -5, 5, z]), landMesh: false, envCellId: -1, ...over,
  };
}

describe('@ac/world-geom cameraBoom - no per-frame allocation', () => {
  const LIMIT = 1_048_576;
  const parts = [planePart(2), planePart(6, { landMesh: true })];
  const cyl: BoomCylinder = { x: 0.2, z: 4, radius: 0.5, bottomY: -Infinity, topY: Infinity, inCell: false, envCellId: 0 };
  const pivot = { x: 0, y: 0, z: 0 };
  const ray: PickRay = { origin: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 0, z: 1 }, near: 0, far: 10 };
  const world = {
    collision: {
      getCameraDistance: () => 2,
      findCellContaining: () => 0x100, viewerReachesLand: (_x: number, _y: number, z: number) => z > 1, viewerSphereContact: () => 99,
    },
    terrain: { getCameraDistance: () => 99 },
    seenOutside: () => true,
  };

  it('the probe sees allocation (positive control: a fresh record per call)', () => {
    const control = heapGrowthBytes(() => { (globalThis as { __sink?: unknown }).__sink = [{ x: 1, y: 2, z: 3 }]; }, 100000);
    expect(control).toBeGreaterThan(1_000_000);
  });

  const pieces: Array<[string, () => void]> = [
    ['the cylinder stage', () => { boomCylinderBest(cyl, 0, 0, 0, 0, 1, 1, 0, 99, NO_APART); }],
    ['the answer clamp', () => { boomRayAnswer(2, 3.3, 3, 0.5); }],
    ['the sphere clamp', () => { boomSphereClamp(3, 2, 0.05); }],
    ['the mesh stage over a ray', () => { boomMeshDistance(parts, ray, 0, NO_APART); }],
    ['the mesh stage over a ray, land gated', () => { boomMeshDistance(parts, ray, 2, NO_APART); }],
    ['the surface composition from an env cell', () => { surfaceBoomDistance(world, 0x100, pivot, 0, 0.5, 3, 3.5); }],
    ['the surface composition outdoors', () => { surfaceBoomDistance(world, 1, pivot, 0, 0.5, 3, 3.5); }],
  ];
  for (const [name, fn] of pieces) {
    it(`${name} allocates nothing`, () => {
      fn(); // the parts' spheres are computed and stored on the first call
      expect(leastGrowth(fn, 100000)).toBeLessThan(LIMIT);
    });
  }
});
