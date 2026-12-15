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
import { runBoomSequence, runControllerSequence, runRigSequence } from './_harness/cameraResidualDriver.js';
import { BOOM_GOLDEN, CONTROLLER_GOLDEN, RIG_GOLDEN } from './_harness/cameraResidualGolden.js';

const vec = (x: number, y: number, z: number): Vec3 => new Vec3(x, y, z);
/** The goldens went through JSON, which writes -0 as 0: compare with the sign of zero erased (every other bit is compared exactly). */
const nz = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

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
        expect(nz(have[k]), `step ${i} ${k}`).toEqual(want[k]);
      }
      expect(have.sweepLength, `step ${i} sweepLength`).toBe(want.sweepLength);
      expect(have.boomLength, `step ${i} boomLength`).toBe(want.boomLength);
    }
  });
});

describe('dungeonViewerDistance over a scripted pivot walk', () => {
  it('matches the base sha exactly', () => {
    expect(nz(runBoomSequence(vec))).toEqual(BOOM_GOLDEN);
  });
});

describe('CameraController over a 300-frame scripted session (own pose: position, applied yaw / pitch, zoom)', () => {
  const got = runControllerSequence(() => new CameraController());
  it('every frame matches the base sha exactly', () => {
    expect(got.length).toBe(CONTROLLER_GOLDEN.length);
    for (let i = 0; i < CONTROLLER_GOLDEN.length; i++) {
      const want = CONTROLLER_GOLDEN[i]!, have = got[i]!;
      expect(nz(have.position), `frame ${i} position`).toEqual(want.position);
      expect(nz(have.rotation), `frame ${i} rotation`).toEqual(want.rotation);
      expect(nz([have.yaw, have.playerYaw, have.pitch, have.distance, ...have.boom]), `frame ${i} state`).toEqual([want.yaw, want.playerYaw, want.pitch, want.distance, ...want.boom]);
    }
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
