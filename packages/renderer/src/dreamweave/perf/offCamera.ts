/**
 * DreamWeave perf (off camera): the one frustum test the two off-camera switches share (offCameraPose.ts, offCameraProjectiles.ts).
 * `planes` is the world camera record's frustum (@ac/world-geom records/camera.ts `CameraRecord.frustum`): six planes, nx, ny, nz, d each, normals
 * pointing inward, in three.js world space. An all-zero record (no camera yet) puts nothing outside, so an unknown frustum reads as on camera.
 */

/**
 * The capsule `c` = [start x, y, z, end x, y, z, radius] lies wholly behind one plane. Equal ends: a sphere. The capsule is an array, not seven numbers, so the call
 * allocates nothing whether or not V8 inlines it.
 */
export function capsuleOutsideFrustum(planes: ArrayLike<number>, c: Float64Array): boolean {
  const ox = c[0], oy = c[1], oz = c[2], ex = c[3], ey = c[4], ez = c[5], r = c[6];
  for (let k = 0; k < 24; k += 4) {
    const a = planes[k], b = planes[k + 1], n = planes[k + 2], d = planes[k + 3];
    if (a * ox + b * oy + n * oz + d < -r && a * ex + b * ey + n * ez + d < -r) return true;
  }
  return false;
}
