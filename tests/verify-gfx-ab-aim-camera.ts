/**
 * C13b review F2 (#677): the gfx-ab capture's AIM_CAMERA_JS aims the world camera at a scene's hfov through the camera RECORD.
 *
 * The world camera is the record alone (the three camera is gone: SceneManager has no `camera`), so the page script is handed no camera and aims the record: its lens, and the pose the
 * az / alt look gives (the quaternion three's `lookAt` made, up = +Y). The page script runs against a REAL SceneManager here, so a regression fails on what the world draw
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

describe('AIM_CAMERA_JS against a real SceneManager (the lens and the pose live in the camera record)', () => {
  function world() {
    const sm = new SceneManager();
    sm.resize(1600, 900);
    sm.publishCameraPose(10, 20, 30, { x: 0, y: 0, z: 0, w: 1 });
    return sm;
  }
  const dir = (sm: SceneManager) => sm.cameraRecord.directionInto({ x: 0, y: 0, z: 0 });
  /** The unit direction an az / alt look names (the script's own lookAt target offset). */
  const lookDir = (az: number, alt: number) => { const D = Math.PI / 180; return { x: Math.sin(az * D) * Math.cos(alt * D), y: Math.sin(alt * D), z: Math.cos(az * D) * Math.cos(alt * D) }; };

  it('the aimed hfov reaches the record, and the pose looks along the az / alt direction', () => {
    const sm = world();
    const want = vfovFor(75, 1600, 900);
    const undo = aimCamera(undefined, { az: 90, alt: 0, hfov: 75 }, 1600, 900, sm);
    expect(sm.cameraRecord.fovDeg).toBeCloseTo(want, 9);
    expect(sm.cameraRecord.projection[5]).toBeCloseTo(1 / Math.tan((want * Math.PI) / 360), 9); // the projection the readers use carries it
    for (const [az, alt] of [[90, 0], [0, 10], [135, 20], [250, -35]] as const) {
      const u = aimCamera(undefined, { az, alt, hfov: 75 }, 1600, 900, sm);
      const d = dir(sm), w = lookDir(az, alt);
      expect([d.x, d.y, d.z].map((v, i) => Math.abs(v - [w.x, w.y, w.z][i]) < 1e-9)).toEqual([true, true, true]);
      u();
    }
    undo();
  });

  it('a later publish of the same pose keeps the aimed fov (nothing overwrites it from the game lens)', () => {
    const sm = world();
    const want = vfovFor(60, 1600, 900);
    const undo = aimCamera(undefined, { az: 0, alt: 10, hfov: 60 }, 1600, 900, sm);
    const r = sm.cameraRecord;
    sm.publishCameraPose(r.pos[0], r.pos[1], r.pos[2], { x: r.quat[0], y: r.quat[1], z: r.quat[2], w: r.quat[3] });
    expect(r.fovDeg).toBeCloseTo(want, 9);
    undo();
  });

  it('the restore puts the saved GAME fov and the saved pose back in the record, with the other lens fields untouched', () => {
    const sm = world();
    const rec = sm.cameraRecord;
    const lens = { fov: rec.fovDeg, aspect: rec.aspect, near: rec.near, far: rec.far };
    const q = [rec.quat[0], rec.quat[1], rec.quat[2], rec.quat[3]];
    const undo = aimCamera(undefined, { az: 135, alt: 20, hfov: 50 }, 1600, 900, sm);
    expect(rec.fovDeg).not.toBeCloseTo(lens.fov, 3);
    undo();
    expect([rec.fovDeg, rec.aspect, rec.near, rec.far]).toEqual([lens.fov, lens.aspect, lens.near, lens.far]);
    expect([rec.quat[0], rec.quat[1], rec.quat[2], rec.quat[3]]).toEqual(q);
    expect([rec.pos[0], rec.pos[1], rec.pos[2]]).toEqual([10, 20, 30]);
  });

  it('a look of null aims nothing and leaves the lens alone', () => {
    const sm = world();
    const before = sm.cameraRecord.fovDeg;
    aimCamera(undefined, null, 1600, 900, sm)();
    expect(sm.cameraRecord.fovDeg).toBe(before);
  });

  it('with neither a three camera nor a record it throws instead of aiming nothing', () => {
    expect(() => aimCamera(undefined, { az: 0, alt: 0, hfov: 60 }, 1600, 900, {} as never)).toThrow();
  });
});
