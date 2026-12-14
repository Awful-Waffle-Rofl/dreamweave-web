/**
 * A three-free world camera for tests: the same two matrices the shipped camera hands the screen-space overlays (view = three's `matrixWorldInverse`, projection = three's
 * `projectionMatrix`), built by world-geom's cameraMatrices (bit for bit three's arithmetic). `yaw` is a rotation about +Y, as `camera.rotation.y`.
 */
import { cameraProjectionInto, cameraViewMatrixInto, type CameraMatrices } from '@ac/world-geom/cameraMatrices.js';

export interface TestCameraSpec {
  fovDeg: number;
  aspect: number;
  near?: number;
  far?: number;
  /** The CORE.18 mirror on x (the shipped world camera has it). Default false. */
  mirror?: boolean;
  position?: { x: number; y: number; z: number };
  yaw?: number;
}

export interface TestCamera extends CameraMatrices {
  readonly view: Float64Array;
  readonly projection: Float64Array;
}

export function testCamera(spec: TestCameraSpec): TestCamera {
  const view = new Float64Array(16), projection = new Float64Array(16);
  const yaw = spec.yaw ?? 0;
  cameraViewMatrixInto(view, { position: spec.position ?? { x: 0, y: 0, z: 0 }, quaternion: { x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) } });
  cameraProjectionInto(projection, spec.fovDeg, spec.aspect, spec.near ?? 0.1, spec.far ?? 1000, spec.mirror ?? false);
  return { view, projection };
}
