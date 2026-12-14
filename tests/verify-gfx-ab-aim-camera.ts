/**
 * C13b review F2 (#677): the gfx-ab capture's AIM_CAMERA_JS aims the world camera at a scene's hfov through the camera RECORD.
 *
 * Since C13a the three camera is only FED from the record (SceneManager.publishCameraPose -> feedThreeCamera), and C13b deleted the updateProjectionMatrix shim that used to carry a
 * direct `camera.fov` write back to the record. So a fov written to the three camera alone is overwritten by the very publish that follows it: the aimed view drew at the game fov, and
 * the restore (also a three-camera write) was a no-op. The page script runs against a REAL SceneManager here, so a regression to a three-camera write fails on what the world draw
 * (and every reader of the record) receives, not on a stub.
 */
import { describe, it, expect } from 'vitest';
import { runInNewContext } from 'node:vm';
import { SceneManager } from '../packages/renderer/src/scene/SceneManager.js';
import { AIM_CAMERA_JS } from '../tools/lib/gfx-ab-lib.ts';

type Aim = (cam: unknown, look: unknown, w: number, h: number, sm?: unknown) => () => void;
const aimCamera = runInNewContext(`${AIM_CAMERA_JS}; aimCamera`, { Math }) as Aim;

/** The vertical fov that gives `hfov` over a w x h frame (what the script computes). */
const vfovFor = (hfov: number, w: number, h: number): number => (2 * Math.atan(Math.tan((hfov * Math.PI) / 360) * h / w) * 180) / Math.PI;

describe('AIM_CAMERA_JS against a real SceneManager (the lens lives in the camera record)', () => {
  function world() {
    const sm = new SceneManager();
    sm.resize(1600, 900);
    sm.camera.position.set(10, 20, 30);
    sm.publishCameraPose(10, 20, 30, sm.camera.quaternion);
    return sm;
  }

  it('the aimed hfov reaches the record, and the three camera the publish fed from it', () => {
    const sm = world();
    const want = vfovFor(75, 1600, 900);
    const undo = aimCamera(sm.camera, { az: 90, alt: 0, hfov: 75 }, 1600, 900, sm);
    expect(sm.cameraRecord.fovDeg).toBeCloseTo(want, 9);
    expect(sm.camera.fov).toBeCloseTo(want, 9); // fed from the record by publishCameraPose
    expect(sm.camera.projectionMatrix.elements[5]).toBeCloseTo(1 / Math.tan((want * Math.PI) / 360), 9); // the projection the readers use carries it
    undo();
  });

  it('a later publish of the same pose keeps the aimed fov (nothing overwrites it from the game lens)', () => {
    const sm = world();
    const want = vfovFor(60, 1600, 900);
    const undo = aimCamera(sm.camera, { az: 0, alt: 10, hfov: 60 }, 1600, 900, sm);
    sm.publishCameraPose(sm.camera.position.x, sm.camera.position.y, sm.camera.position.z, sm.camera.quaternion);
    expect(sm.cameraRecord.fovDeg).toBeCloseTo(want, 9);
    expect(sm.camera.fov).toBeCloseTo(want, 9);
    undo();
  });

  it('the restore puts the saved GAME fov back in the record and on the fed camera, with the pose and the other lens fields untouched', () => {
    const sm = world();
    const rec = sm.cameraRecord;
    const lens = { fov: rec.fovDeg, aspect: rec.aspect, near: rec.near, far: rec.far };
    const q = sm.camera.quaternion.clone();
    const undo = aimCamera(sm.camera, { az: 135, alt: 20, hfov: 50 }, 1600, 900, sm);
    expect(rec.fovDeg).not.toBeCloseTo(lens.fov, 3);
    undo();
    expect([rec.fovDeg, rec.aspect, rec.near, rec.far]).toEqual([lens.fov, lens.aspect, lens.near, lens.far]);
    expect(sm.camera.fov).toBe(lens.fov);
    expect(sm.camera.quaternion.angleTo(q)).toBeLessThan(1e-9);
    expect([rec.quat[0], rec.quat[1], rec.quat[2], rec.quat[3]]).toEqual([q.x, q.y, q.z, q.w]);
  });

  it('a look of null aims nothing and leaves the lens alone', () => {
    const sm = world();
    const before = sm.cameraRecord.fovDeg;
    aimCamera(sm.camera, null, 1600, 900, sm)();
    expect(sm.cameraRecord.fovDeg).toBe(before);
  });
});
