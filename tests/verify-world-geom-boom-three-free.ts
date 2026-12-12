/**
 * @ac/world-geom cameraBoom.ts does not touch three.js: `three` is mocked with a factory that throws, so importing it fails
 * loudly if any import path reaches three.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('three', () => { throw new Error('@ac/world-geom must not import three'); });

import { boomMeshDistance, boomRayDistance, surfaceBoomDistance, CAMERA_MIN_BOOM } from '@ac/world-geom/cameraBoom.js';
import { PICK_DOUBLE_SIDE, type PickRay } from '@ac/world-geom/pickGeom.js';

describe('world-geom cameraBoom: three-free', () => {
  it('imports without three, and runs', () => {
    const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const part = { id: 1, world: I, side: PICK_DOUBLE_SIDE, positions: new Float32Array([-1, -1, 4, 1, -1, 4, 0, 1, 4]), indices: null, landMesh: false, envCellId: -1 };
    const ray: PickRay = { origin: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 0, z: 1 }, near: 0, far: 10 };
    const none = { apart: () => false };
    expect(boomMeshDistance([part], ray, 0, none)).toBe(4);
    expect(boomRayDistance([part], [], none, { x: 0, y: 0, z: 0 }, 0, 3, 3, 0, 0, 0.5, ray)).toBeCloseTo(3, 12);
    const world = {
      collision: { getCameraDistance: () => 2, findCellContaining: () => 0, viewerReachesLand: () => true, viewerSphereContact: () => 99 },
      terrain: { getCameraDistance: () => 99 }, seenOutside: () => true,
    };
    expect(surfaceBoomDistance(world, 1, { x: 0, y: 0, z: 0 }, 0, 0.8, 2.75, 3)).toBe(2);
    expect(CAMERA_MIN_BOOM).toBe(0.05);
  });
});
