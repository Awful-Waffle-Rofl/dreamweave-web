/**
 * C13a: the world camera record (@ac/world-geom records/camera.ts) against the OLD code's goldens (tests/_harness/cameraRecordGolden.ts: three's PerspectiveCamera as SceneManager
 * built it, and every reader's output) at 1e-9, for first person, third person, a boom-collision pose and portal space; and each reader (frame input and cell camera arrays,
 * the surface gate view, the flood view, the particle in-view frustum, the target indicator's axes) against the same values. `three` is mocked with a factory that throws.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('three', () => { throw new Error('the camera record must not import three'); });

import { worldCameraLens, worldToNdcInto, frustumPlanesInto, type PointOut } from '@ac/world-geom/cameraMatrices.js';
import { CameraRecord } from '@ac/world-geom/records/camera.js';
import { FrameInputBuilder, CellCameraArrays } from '../packages/renderer/src/dreamweave/acgl2/frameInput.js';
import { cameraGateView } from '../packages/renderer/src/scene/cameraGateView.js';
import { floodViewOf } from '../packages/renderer/src/dreamweave/world/doorwayFlood.js';
import { boxOutsideFrustum, landCellInView } from '../packages/renderer/src/dreamweave/perf/particleCull.js';
import { CAMERA_GOLDEN, type CameraGoldenCase } from './_harness/cameraRecordGolden.js';

const TOL = 1e-9;

function near(got: ArrayLike<number>, want: ArrayLike<number>, what: string, tol = TOL): void {
  expect(got.length, `${what} length`).toBe(want.length);
  for (let i = 0; i < want.length; i++) {
    const d = Math.abs(got[i] - want[i]);
    // Relative to the value's size, so a matrix entry of 1e4 (a view translation far from the origin) is held to 1e-9 of itself too.
    expect(d <= tol * Math.max(1, Math.abs(want[i])), `${what}[${i}]: ${got[i]} vs ${want[i]}`).toBe(true);
  }
}

/** The record as SceneManager builds it: the lens from the game settings, the far plane at retail's 4000, then the pose the golden's camera had. */
function recordFor(g: CameraGoldenCase): CameraRecord {
  const rec = new CameraRecord();
  const aspect = g.game.size[0] / g.game.size[1];
  const lens = worldCameraLens(g.game.fov, aspect, 0.1, g.game.zoomRatio)!;
  rec.setLens(lens.fovDeg, aspect, lens.near, 4000);
  rec.setPose(g.pos[0], g.pos[1], g.pos[2], g.quat[0], g.quat[1], g.quat[2], g.quat[3]);
  rec.update();
  return rec;
}

describe('the camera record equals the old three camera, per pose', () => {
  for (const g of CAMERA_GOLDEN) {
    describe(g.label, () => {
      const rec = recordFor(g);
      it('the lens', () => {
        expect(rec.fovDeg).toBeCloseTo(g.lens.fov, 9);
        expect(rec.aspect).toBeCloseTo(g.lens.aspect, 12);
        expect(rec.near).toBeCloseTo(g.lens.near, 12);
        expect(rec.far).toBe(g.lens.far);
        expect(rec.mirrored).toBe(g.lens.mirrored);
      });
      it('the world, view and projection matrices (three: matrixWorld, matrixWorldInverse, projectionMatrix, its inverse, and projection * view)', () => {
        near(rec.world, g.matrixWorld, 'world');
        near(rec.view, g.matrixWorldInverse, 'view');
        near(rec.projection, g.projectionMatrix, 'projection');
        near(rec.projectionInverse, g.projectionMatrixInverse, 'projectionInverse');
        near(rec.viewProj, g.viewProj, 'viewProj');
      });
      it('the frustum planes (updateViewFrustum)', () => {
        const flat: number[] = [];
        for (const p of g.frustum) flat.push(p[0], p[1], p[2], p[3]);
        near(rec.frustum, flat, 'frustum');
        // The helper on its own: the same six planes from the golden view-projection.
        near(frustumPlanesInto(new Float64Array(24), g.viewProj), flat, 'frustumPlanesInto');
      });
      it('acgl2 reads the golden readCameraFrame view, projection and position', () => {
        const cc = rec.cellCamera;
        near(cc.view, g.acgl2.view, 'cell view');
        // The projection is rounded to f32 as acgl2 reads it: compare to the golden's f32 values at f32 resolution.
        near(cc.proj, g.acgl2.proj, 'cell proj', 1e-6);
        near(cc.cameraPos, g.acgl2.pos, 'cell pos');
        const arrays = new CellCameraArrays().write(rec);
        expect(arrays.view).toBe(cc.view);
        expect(arrays.proj).toBe(cc.proj);
        expect(arrays.cameraPos).toBe(cc.cameraPos);
      });
      it('the frame input hands acgl2 those arrays', () => {
        const b = new FrameInputBuilder({ camera: rec, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 });
        const input = b.build(true);
        near(input.view, g.acgl2.view, 'frame view');
        near(input.proj, g.acgl2.proj, 'frame proj', 1e-6);
        near(input.cameraPos, g.acgl2.pos, 'frame pos');
        expect(b.cameraArrays().view).toBe(input.view);
      });
      it('the surface gate view (cameraGateView)', () => {
        const out = { viewpoints: [{ x: 0, y: 0, z: 0 }], frustum: [] as Array<{ nx: number; ny: number; nz: number; d: number }> };
        cameraGateView(rec, out as never);
        expect(out.viewpoints.length).toBe(1);
        near([out.viewpoints[0].x, out.viewpoints[0].y, out.viewpoints[0].z], [g.gate.eye.x, g.gate.eye.y, g.gate.eye.z], 'gate eye');
        expect(out.frustum.length).toBe(6);
        for (let i = 0; i < 6; i++) near([out.frustum[i].nx, out.frustum[i].ny, out.frustum[i].nz, out.frustum[i].d], g.gate.planes[i], `gate plane ${i}`);
      });
      it('the flood view (floodViewOf): the view-projection and the eye in AC axes', () => {
        const eye = { x: 0, y: 0, z: 0 };
        const v = floodViewOf(rec, eye);
        near(v.e, g.viewProj, 'flood viewProj');
        near([eye.x, eye.y, eye.z], [g.matrixWorld[12], g.matrixWorld[14], g.matrixWorld[13]], 'flood eye');
        expect(v.eye).toBe(eye);
      });
      it('the viewer axes, direction and the points through the view and projection (the target indicator, the listener, the overlays)', () => {
        const t = { x: 0, y: 0, z: 0 };
        near([rec.axisInto(t, 0).x, t.y, t.z], g.right, 'right');
        rec.axisInto(t, 1); near([t.x, t.y, t.z], g.up, 'up');
        rec.axisInto(t, 2); near([-t.x, -t.y, -t.z], g.forward, 'forward');
        rec.directionInto(t); near([t.x, t.y, t.z], g.worldDirection, 'direction');
        near(rec.pos, g.worldPosition, 'position');
        const p: PointOut = { x: 0, y: 0, z: 0 };
        g.points.forEach((pt, i) => {
          worldToNdcInto(p, rec, pt[0], pt[1], pt[2]);
          near([p.x, p.y, p.z], g.ndc[i].slice(1), `ndc ${i}`);
        });
      });
      it('the sphere test follows the golden frustum', () => {
        // A sphere on the camera's own axis, ahead of it, is in view; one behind it is not.
        const f = g.worldDirection;
        expect(rec.sphereInView(g.pos[0] + f[0] * 20, g.pos[1] + f[1] * 20, g.pos[2] + f[2] * 20, 1)).toBe(true);
        expect(rec.sphereInView(g.pos[0] - f[0] * 20, g.pos[1] - f[1] * 20, g.pos[2] - f[2] * 20, 1)).toBe(false);
      });
      it('the particle in-view test reads the record frustum', () => {
        const f = g.worldDirection;
        const ax = g.pos[0] + f[0] * 30, ay = g.pos[1] + f[1] * 30, az = g.pos[2] + f[2] * 30;
        expect(boxOutsideFrustum(rec.frustum, ax - 1, ay - 1, az - 1, ax + 1, ay + 1, az + 1, 0)).toBe(false);
        const bx = g.pos[0] - f[0] * 30, by = g.pos[1] - f[1] * 30, bz = g.pos[2] - f[2] * 30;
        expect(boxOutsideFrustum(rec.frustum, bx - 1, by - 1, bz - 1, bx + 1, by + 1, bz + 1, 0)).toBe(true);
        expect(landCellInView(rec.frustum, g.pos[0], g.pos[1], g.pos[2])).toBe(true);
      });
    });
  }
});

describe('the record API', () => {
  it('mirrored is a readonly constant true (C13b: the world camera is always the CORE.18 mirror; there is no unmirrored camera to refuse)', () => {
    const rec = new CameraRecord();
    expect(rec.mirrored).toBe(true);
    // @ts-expect-error mirrored is readonly: tsc fails this line if the field is ever writable again
    const write = (): void => { rec.mirrored = false; };
    void write;
    expect(rec.mirrored).toBe(true);
  });
  it('update() bumps the serial and rewrites everything from the pose and lens', () => {
    const rec = recordFor(CAMERA_GOLDEN[0]);
    const s = rec.serial;
    rec.setPose(1, 2, 3, 0, 0, 0, 1);
    rec.update();
    expect(rec.serial).toBe(s + 1);
    expect(Array.from(rec.view.slice(12, 15))).toEqual([-1, -2, -3]);
    expect(Array.from(rec.cellCamera.cameraPos)).toEqual([1, 2, 3]);
  });
  it('the aspect reaches the projection (x scale) and not the y scale', () => {
    const rec = recordFor(CAMERA_GOLDEN[0]);
    const y = rec.projection[5], x = rec.projection[0];
    rec.setLens(rec.fovDeg, rec.aspect * 2, rec.near, rec.far);
    rec.update();
    expect(rec.projection[5]).toBe(y);
    expect(Math.abs(rec.projection[0])).toBeCloseTo(Math.abs(x) / 2, 12);
  });
  it('near and far reach the depth terms of the projection', () => {
    const rec = recordFor(CAMERA_GOLDEN[0]);
    rec.setLens(rec.fovDeg, rec.aspect, 0.5, 100);
    rec.update();
    expect(rec.projection[10]).toBeCloseTo(-(100 + 0.5) / (100 - 0.5), 12);
    expect(rec.projection[14]).toBeCloseTo((-2 * 100 * 0.5) / (100 - 0.5), 12);
  });
});
