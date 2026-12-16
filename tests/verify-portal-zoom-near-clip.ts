/**
 * Portal arrival zoom: the world camera's near plane scales with the FOV so the
 * floor beside the camera is not clipped (a black band at ~179 degrees).
 */
import { describe, it, expect } from 'vitest';
import { applyMatrix4Point } from '@ac/world-geom/cameraMatrices.js';
import { SceneManager, RETAIL_ZNEAR } from '../packages/renderer/src/scene/SceneManager.js';
import { nearForFovChange, ZOOM_NEAR_FLOOR } from '../packages/renderer/src/effects/PortalSpaceModel.js';

const tanHalf = (deg: number): number => Math.tan((deg * Math.PI) / 360);

describe('nearForFovChange', () => {
  it('returns the base near at equal FOVs', () => {
    expect(nearForFovChange(0.1, 70, 70)).toBeCloseTo(0.1, 12);
  });
  it('scales by tan ratio for a 179 degree zoom from 70', () => {
    const want = (0.1 * Math.tan((35 * Math.PI) / 180)) / Math.tan((89.5 * Math.PI) / 180);
    expect(Math.abs(nearForFovChange(0.1, 70, 179) - want)).toBeLessThan(1e-9);
  });
  it('clamps to the floor and never exceeds the base', () => {
    expect(nearForFovChange(0.1, 1, 179.9999999)).toBe(ZOOM_NEAR_FLOOR);
    expect(nearForFovChange(0.1, 70, 30)).toBe(0.1);
  });
});

describe('SceneManager portal zoom near plane', () => {
  /** Screen |y_ndc| of a floor point h below the camera, just past the near plane. */
  function floorNdc(sm: SceneManager, h: number): number {
    const f = 1 / tanHalf(sm.cameraRecord.fovDeg);
    return (h * f) / sm.cameraRecord.near;
  }

  it('shrinks near so floor geometry beyond it projects off-screen', () => {
    const sm = new SceneManager();
    sm.resize(1600, 900);
    const baseFov = sm.cameraRecord.fovDeg;
    sm.setViewDistanceRatio(1000);
    expect(sm.cameraRecord.fovDeg).toBeGreaterThan(170);
    expect(sm.cameraRecord.near).toBeLessThan(0.001);
    expect(floorNdc(sm, 2)).toBeGreaterThanOrEqual(1);
    // What the GPU reads: near recovered from the projection matrix (mirrorCameraX premultiplies
    // a flip of x only, so rows 2-3 and the y row are untouched), and a floor point in camera space.
    const e = sm.cameraRecord.projection;
    const matrixNear = e[14] / (e[10] - 1);
    expect(Math.abs(matrixNear - sm.cameraRecord.near) / sm.cameraRecord.near).toBeLessThan(1e-3);
    const ndc = applyMatrix4Point({ x: 0, y: 0, z: 0 }, sm.cameraRecord.projection, 0, -2, -0.01);
    expect(Math.abs(ndc.y)).toBeGreaterThanOrEqual(1);
    sm.setViewDistanceRatio(null);
    expect(sm.cameraRecord.near).toBe(RETAIL_ZNEAR);
    expect(sm.cameraRecord.near).toBe(0.1);
    expect(sm.cameraRecord.fovDeg).toBeCloseTo(baseFov, 9);
  });

  it('keeps the near scaled across a resize mid-zoom', () => {
    const sm = new SceneManager();
    sm.resize(1600, 900);
    sm.setViewDistanceRatio(1000);
    sm.resize(1000, 900);
    expect(sm.cameraRecord.near).toBeLessThan(0.001);
    expect(floorNdc(sm, 2)).toBeGreaterThanOrEqual(1);
  });
});
