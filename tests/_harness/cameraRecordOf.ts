/**
 * A three-free world camera record for tests (records/camera.ts), built the way SceneManager builds the shipped one: the lens from the Config field of view, the viewport and the
 * portal zoom (worldCameraLens), then a pose. `recordOfCamera` copies the pose and lens of anything camera-shaped (a test's three camera) without this file importing three.
 */
import { worldCameraLens } from '@ac/world-geom/cameraMatrices.js';
import { CameraRecord } from '@ac/world-geom/records/camera.js';

export interface CameraRecordSpec {
  /** The Config field of view preference (degrees). Default 90. */
  gameFov?: number;
  /** The viewport. Default 1600 x 900. */
  size?: [number, number];
  /** The portal zoom's view-distance ratio (null: none). */
  zoomRatio?: number | null;
  far?: number;
  position?: [number, number, number];
  /** x, y, z, w (unit). Default identity. */
  quat?: [number, number, number, number];
  /** A rotation about +Y (as `camera.rotation.y`), used when `quat` is absent. */
  yaw?: number;
}

export function cameraRecordOf(spec: CameraRecordSpec = {}): CameraRecord {
  const rec = new CameraRecord();
  const [w, h] = spec.size ?? [1600, 900];
  const aspect = w / h;
  const lens = worldCameraLens(spec.gameFov ?? 90, aspect, 0.1, spec.zoomRatio ?? null);
  if (lens === null) throw new Error('cameraRecordOf: the field of view is rejected');
  rec.setLens(lens.fovDeg, aspect, lens.near, spec.far ?? 4000);
  const p = spec.position ?? [0, 0, 0];
  const yaw = spec.yaw ?? 0;
  const q = spec.quat ?? [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)];
  rec.setPose(p[0], p[1], p[2], q[0], q[1], q[2], q[3]);
  rec.update();
  return rec;
}

/** The pose and lens of a camera-shaped object (a three PerspectiveCamera in a test that still builds one) as a record. */
export function recordOfCamera(cam: {
  position: { x: number; y: number; z: number };
  quaternion: { x: number; y: number; z: number; w: number };
  fov: number; aspect: number; near: number; far: number;
}): CameraRecord {
  const rec = new CameraRecord();
  rec.setLens(cam.fov, cam.aspect, cam.near, cam.far);
  rec.setPose(cam.position.x, cam.position.y, cam.position.z, cam.quaternion.x, cam.quaternion.y, cam.quaternion.z, cam.quaternion.w);
  rec.update();
  return rec;
}
