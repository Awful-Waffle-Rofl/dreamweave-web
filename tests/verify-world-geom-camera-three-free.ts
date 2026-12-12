/**
 * @ac/world-geom pickGeom.ts and cameraMatrices.ts do not touch three.js: `three` is mocked with a factory that throws, so
 * importing them fails loudly if any import path reaches three.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('three', () => { throw new Error('@ac/world-geom must not import three'); });

import { cameraProjectionInto, cameraViewMatrixInto, worldCameraLens } from '@ac/world-geom/cameraMatrices.js';
import { pickParts, PICK_DOUBLE_SIDE } from '@ac/world-geom/pickGeom.js';

describe('world-geom pickGeom and cameraMatrices: three-free', () => {
  it('imports without three, and runs', () => {
    const lens = worldCameraLens(90, 16 / 9, 0.1, null)!;
    const proj = cameraProjectionInto(new Float64Array(16), lens.fovDeg, 16 / 9, lens.near, 4000);
    expect(proj[0]).toBeLessThan(0); // the CORE.18 mirror negates clip x
    const view = cameraViewMatrixInto(new Float64Array(16), { position: { x: 1, y: 2, z: 3 }, quaternion: { x: 0, y: 0, z: 0, w: 1 } });
    expect(Array.from(view).slice(12, 15)).toEqual([-1, -2, -3]);
    const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const part = { id: 7, world: I, side: PICK_DOUBLE_SIDE, positions: new Float32Array([-1, -1, 0, 1, -1, 0, 0, 1, 0]), indices: null };
    expect(pickParts({ origin: { x: 0, y: 0, z: 4 }, direction: { x: 0, y: 0, z: -1 }, near: 0, far: Infinity }, [part])).toEqual({ id: 7, distance: 4, part: 0 });
  });
});
