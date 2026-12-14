import type * as THREE from 'three';
import type { CameraRecord } from '@ac/world-geom/records/camera.js';
import { AC_MIRROR_X_KEY } from './WorldMirror.js';

/**
 * C13a - the three PerspectiveCamera of the world, fed from the camera record (@ac/world-geom records/camera.ts).
 *
 * The record is the camera: its pose, lens and matrices are written there (SceneManager) and every reader reads them there. What still draws with three (the world draw hook,
 * the indoor view's passes, the gfx pipeline's hooks, the particle and overlay code that takes a `THREE.Camera`) is handed a three camera, and this is the only code that
 * writes it: `feedThreeCamera` copies the record's pose, lens fields and matrices over, `feedThreeLens` the lens and the two projection matrices alone.
 *
 * ONE reverse path remains, on purpose: the haze effect (dreamweave/gfx/haze/index.ts `setPlane`) moves the far plane by writing `camera.far` and calling
 * `camera.updateProjectionMatrix()`. The camera's `updateProjectionMatrix` is replaced here by one that takes the camera's four lens fields into the record, derives the
 * mirrored projection from them (the record's, not three's) and feeds the lens back. Every other lens writer (SceneManager) goes through the record directly.
 * When haze writes `CameraRecord.far` itself this method and the reverse read go away.
 */

/** Copy the record's lens and projection matrices onto the three camera (fov, aspect, near, far, projectionMatrix, projectionMatrixInverse). */
export function feedThreeLens(camera: THREE.PerspectiveCamera, rec: CameraRecord): void {
  camera.fov = rec.fovDeg;
  camera.aspect = rec.aspect;
  camera.near = rec.near;
  camera.far = rec.far;
  camera.projectionMatrix.fromArray(rec.projection);
  camera.projectionMatrixInverse.fromArray(rec.projectionInverse);
}

/** Copy the whole record onto the three camera: the pose, the lens (`feedThreeLens`) and the world and view matrices. */
export function feedThreeCamera(camera: THREE.PerspectiveCamera, rec: CameraRecord): void {
  camera.position.set(rec.pos[0], rec.pos[1], rec.pos[2]);
  camera.quaternion.set(rec.quat[0], rec.quat[1], rec.quat[2], rec.quat[3]);
  feedThreeLens(camera, rec);
  camera.matrixWorld.fromArray(rec.world);
  camera.matrixWorldInverse.fromArray(rec.view);
}

/**
 * Make `camera` the world camera of `rec`: flag it as drawing through the CORE.18 mirror (`installMirrorAwareCulling` flips the front face for a flagged camera), take over its
 * `updateProjectionMatrix` (see the header), and bring the record to the camera's current pose and lens. Idempotent.
 */
export function bindWorldCamera(camera: THREE.PerspectiveCamera, rec: CameraRecord): void {
  if (camera.userData[AC_MIRROR_X_KEY] === true) return;
  camera.userData[AC_MIRROR_X_KEY] = true;
  camera.updateProjectionMatrix = function recordProjection(this: THREE.PerspectiveCamera): void {
    rec.setLens(this.fov, this.aspect, this.near, this.far);
    rec.update();
    feedThreeLens(this, rec);
  };
  rec.setPose(camera.position.x, camera.position.y, camera.position.z, camera.quaternion.x, camera.quaternion.y, camera.quaternion.z, camera.quaternion.w);
  camera.updateProjectionMatrix();
  feedThreeCamera(camera, rec);
}
