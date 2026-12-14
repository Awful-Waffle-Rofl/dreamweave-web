import * as THREE from 'three';

const M = new THREE.Matrix4();

/**
 * The world camera as acgl2 reads it (the `view`, `proj` and `cameraPos` of a FrameInput), written into the caller's arrays: the one place the CORE.18 mirror is moved from the
 * projection to the view. FrameInputBuilder.build and the sun-shadow fit (shadowHost.ts) both read the camera through this, so they cannot disagree.
 *
 * `view` is the f64 inverse of the camera's world matrix with row 0 negated, `proj` the camera's projection (three draws it with a clip-x reflection, scene/WorldMirror.ts mirrorCameraX)
 * with row 0 negated again, so proj * view is the same clip transform three draws with. `pos` is the camera's world position in f64 (a Float32 position loses metres far from the origin).
 * The camera's world matrix is brought current first when nothing above it will (a camera with no parent).
 */
export function readCameraFrame(camera: THREE.Camera, view: Float64Array, proj: Float32Array, pos: Float64Array): void {
  if (camera.parent === null && camera.matrixWorldAutoUpdate) camera.updateMatrixWorld();
  M.copy(camera.matrixWorld).invert();
  M.toArray(view as unknown as number[]);
  proj.set(camera.projectionMatrix.elements);
  // Move the mirror from proj to view (column-major: row 0 is elements 0, 4, 8, 12).
  for (let c = 0; c < 4; c++) { view[c * 4] = -view[c * 4]; proj[c * 4] = -proj[c * 4]; }
  const e = camera.matrixWorld.elements;
  pos[0] = e[12]; pos[1] = e[13]; pos[2] = e[14];
}
