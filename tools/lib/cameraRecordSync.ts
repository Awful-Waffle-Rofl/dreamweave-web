/**
 * Smoke pages drive a plain camera-shaped object (position, quaternion, lens fields) and need the world camera RECORD (records/camera.ts) the host reads. `syncCameraRecord` copies the
 * camera's current pose and lens into the record and recomputes it; call it before every FrameInputBuilder build / overlay update that follows a camera move. Three-free: a three
 * PerspectiveCamera satisfies the structural type without this file importing three.
 */
import { CameraRecord } from '../../packages/world-geom/src/records/camera.js';

export interface CameraShaped {
  position: { x: number; y: number; z: number };
  quaternion: { x: number; y: number; z: number; w: number };
  fov: number; aspect: number; near: number; far: number;
}

export function syncCameraRecord(rec: CameraRecord, cam: CameraShaped): CameraRecord {
  rec.setLens(cam.fov, cam.aspect, cam.near, cam.far);
  rec.setPose(cam.position.x, cam.position.y, cam.position.z, cam.quaternion.x, cam.quaternion.y, cam.quaternion.z, cam.quaternion.w);
  rec.update();
  return rec;
}
