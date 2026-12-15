import type { CameraRecord } from '@ac/world-geom/records/camera.js';

/**
 * C13a - the three PerspectiveCamera of the world, fed from the camera record (@ac/world-geom records/camera.ts).
 *
 * The record is the camera: its pose, lens and matrices are written there (SceneManager) and every reader reads them there. What still reads a three camera (the raycasters, the camera tracker,
 * the indoor view's helpers, the gfx pipeline's hooks, the particle and overlay code that takes a `THREE.Camera`) is handed one, and this is the only code that
 * writes it: `feedThreeCamera` copies the record's pose, lens fields and matrices over, `feedThreeLens` the lens and the two projection matrices alone.
 *
 * There is no reverse path (C13b): the haze effect writes the far plane to the record itself, and every other lens writer (SceneManager) goes through the record too. The
 * record's lens reaches this camera at the next `feedThreeLens` / `feedThreeCamera` (SceneManager: a viewport or field-of-view change, and the frame's pose publish), and the haze
 * effect calls `feedThreeLens` itself right after its far-plane write, so a reader later in the same frame (the pin beam and nav waypoint overlays, the indoor view) is not a frame behind.
 */

/**
 * The part of a three PerspectiveCamera the bridge writes and reads (and nothing else): a plain structural type, so this file imports no three. SceneManager builds the one three camera
 * (scene/SceneManager.ts), still read by the raycasters (main.ts), the indoor view's helpers, the gfx pipeline's hooks and `unreachedEmitters.draw`; it goes with them, and the bridge with it.
 */
export interface FedCamera {
  fov: number; aspect: number; near: number; far: number;
  readonly position: { x: number; y: number; z: number; set(x: number, y: number, z: number): unknown };
  readonly quaternion: { x: number; y: number; z: number; w: number; set(x: number, y: number, z: number, w: number): unknown };
  readonly projectionMatrix: { fromArray(a: ArrayLike<number>): unknown };
  readonly projectionMatrixInverse: { fromArray(a: ArrayLike<number>): unknown };
  readonly matrixWorld: { fromArray(a: ArrayLike<number>): unknown };
  readonly matrixWorldInverse: { fromArray(a: ArrayLike<number>): unknown };
}

/** Copy the record's lens and projection matrices onto the three camera (fov, aspect, near, far, projectionMatrix, projectionMatrixInverse). */
export function feedThreeLens(camera: FedCamera, rec: CameraRecord): void {
  camera.fov = rec.fovDeg;
  camera.aspect = rec.aspect;
  camera.near = rec.near;
  camera.far = rec.far;
  camera.projectionMatrix.fromArray(rec.projection);
  camera.projectionMatrixInverse.fromArray(rec.projectionInverse);
}

/** Copy the whole record onto the three camera: the pose, the lens (`feedThreeLens`) and the world and view matrices. */
export function feedThreeCamera(camera: FedCamera, rec: CameraRecord): void {
  camera.position.set(rec.pos[0], rec.pos[1], rec.pos[2]);
  camera.quaternion.set(rec.quat[0], rec.quat[1], rec.quat[2], rec.quat[3]);
  feedThreeLens(camera, rec);
  camera.matrixWorld.fromArray(rec.world);
  camera.matrixWorldInverse.fromArray(rec.view);
}

/** Bring the record to the camera's current pose and lens, and feed the camera back from it (the constructor's first sync, before the first published pose). */
export function bindWorldCamera(camera: FedCamera, rec: CameraRecord): void {
  rec.setPose(camera.position.x, camera.position.y, camera.position.z, camera.quaternion.x, camera.quaternion.y, camera.quaternion.z, camera.quaternion.w);
  rec.setLens(camera.fov, camera.aspect, camera.near, camera.far);
  rec.update();
  feedThreeCamera(camera, rec);
}
