/**
 * Camera residual (C13c): the camera rig, the boom helper and the camera controller no longer use three, and behave exactly as they did.
 *
 * The expected values are the BASE sha's (origin/acgl2 149b270d, three Vector3 / Quaternion in the rig, a three PerspectiveCamera under the controller), recorded by running the
 * same scripted sequences (tests/_harness/cameraResidualDriver.ts) there; every number is compared exactly (toBe), so one reordered operation in the rig, the quaternion blend or the
 * controller's step fails here. three is mocked to throw: none of the files under test may load it.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('three', () => { throw new Error('three must not be loaded by the camera rig, controller or boom helper'); });

import { Vec3 } from '../packages/world-geom/src/math/vec3obj.js';
import { CameraController } from '../packages/renderer/src/scene/CameraController.js';
import { CameraPose } from '../packages/renderer/src/scene/CameraPose.js';
import { runBoomSequence, runControllerSequence, runRigSequence, runSurfaceBoomSequence } from './_harness/cameraResidualDriver.js';
import { BOOM_GOLDEN, CONTROLLER_GOLDEN, RIG_GOLDEN, SURFACE_BOOM_GOLDEN } from './_harness/cameraResidualGolden.js';

const vec = (x: number, y: number, z: number): Vec3 => new Vec3(x, y, z);

describe('RetailCameraRig over 240 scripted updates (eye, target, quaternion, boom length)', () => {
  const got = runRigSequence(vec);
  it('has the golden step count and exercises the clipped boom, the snap and the reset', () => {
    expect(got.length).toBe(RIG_GOLDEN.length);
    expect(new Set(got.map((s) => s.boomLength / s.sweepLength)).size).toBeGreaterThan(3);
  });
  it('every step matches the base sha exactly', () => {
    for (let i = 0; i < RIG_GOLDEN.length; i++) {
      const want = RIG_GOLDEN[i]!, have = got[i]!;
      for (const k of ['targetPosition', 'targetQuaternion', 'soughtPosition', 'soughtQuaternion', 'frameForward', 'sweep', 'eye', 'flags'] as const) {
        expect(have[k], `step ${i} ${k}`).toEqual(want[k]);
      }
      expect(have.sweepLength, `step ${i} sweepLength`).toBe(want.sweepLength);
      expect(have.boomLength, `step ${i} boomLength`).toBe(want.boomLength);
    }
  });
});

describe('dungeonViewerDistance over a scripted pivot walk', () => {
  it('matches the base sha exactly', () => {
    expect(runBoomSequence(vec)).toEqual(BOOM_GOLDEN);
  });
});

describe('surfaceViewerDistance over a scripted walk (outdoor and indoor cells, land reach, terrain and sphere clips)', () => {
  it('matches the base sha exactly', () => {
    expect(runSurfaceBoomSequence(vec)).toEqual(SURFACE_BOOM_GOLDEN);
    expect(new Set(SURFACE_BOOM_GOLDEN).size).toBeGreaterThan(30);
  });
});

describe('CameraController over a 330-frame scripted session (own pose: position, applied yaw / pitch, zoom)', () => {
  const got = runControllerSequence(() => new CameraController());
  it('every frame matches the base sha exactly', () => {
    expect(got.length).toBe(CONTROLLER_GOLDEN.length);
    for (let i = 0; i < CONTROLLER_GOLDEN.length; i++) {
      const want = CONTROLLER_GOLDEN[i]!, have = got[i]!;
      expect(have.position, `frame ${i} position`).toEqual(want.position);
      expect(have.rotation, `frame ${i} rotation`).toEqual(want.rotation);
      expect([have.yaw, have.playerYaw, have.pitch, have.distance, ...have.boom], `frame ${i} state`).toEqual([want.yaw, want.playerYaw, want.pitch, want.distance, ...want.boom]);
    }
  });
  it('drags the pitch to its limit at BOTH ends and holds it there, and the sign of zero is part of the golden', () => {
    const pitches = got.slice(284).map((g) => g.pitch);
    const hi = Math.max(...pitches), lo = Math.min(...pitches);
    expect(hi).toBeGreaterThan(lo);
    expect(pitches.filter((p) => p === hi).length).toBeGreaterThanOrEqual(3);
    expect(pitches.filter((p) => p === lo).length).toBeGreaterThanOrEqual(3);
    expect(RIG_GOLDEN.some((s) => [...s.frameForward, ...s.sweep, ...s.eye].some((v) => Object.is(v, -0)))).toBe(true);
  });
  it('actually moves, turns and zooms (the script is not a no-op)', () => {
    expect(new Set(got.map((s) => s.position.join())).size).toBeGreaterThan(100);
    expect(new Set(got.map((s) => s.yaw)).size).toBeGreaterThan(20);
    expect(new Set(got.map((s) => s.distance)).size).toBeGreaterThan(3);
  });
  it('a controller built over a pose of its own moves that pose, not a shared object', () => {
    const pose = new CameraPose();
    const cc = new CameraController(pose);
    cc.setPosition(1, 2, 3);
    expect([pose.position.x, pose.position.y, pose.position.z]).toEqual([1, 2, 3]);
    expect(cc.camera).toBe(pose);
  });
});
