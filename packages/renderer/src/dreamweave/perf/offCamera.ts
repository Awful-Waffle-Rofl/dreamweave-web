/**
 * DreamWeave perf (off camera): the one frustum test the two off-camera switches share (offCameraPose.ts, offCameraProjectiles.ts).
 * `planes` is the world camera record's frustum (@ac/world-geom records/camera.ts `CameraRecord.frustum`): six planes, nx, ny, nz, d each, normals
 * pointing inward, in three.js world space. An all-zero record (no camera yet) puts nothing outside, so an unknown frustum reads as on camera.
 */

/** The capsule from (ox, oy, oz) to (ex, ey, ez) of radius `r` lies wholly behind one plane. Equal ends: a sphere. Allocates nothing. */
export function capsuleOutsideFrustum(planes: ArrayLike<number>, ox: number, oy: number, oz: number, ex: number, ey: number, ez: number, r: number): boolean {
  for (let k = 0; k < 24; k += 4) {
    const a = planes[k], b = planes[k + 1], c = planes[k + 2], d = planes[k + 3];
    if (a * ox + b * oy + c * oz + d < -r && a * ex + b * ey + c * ez + d < -r) return true;
  }
  return false;
}
