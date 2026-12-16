/**
 * TEST FIXTURE (moved out of packages/renderer/src/scene/WorldMirror.ts by the picking unit): a three PerspectiveCamera that draws the (x,z,y)-built world the right way round, as the
 * world camera did before it became the camera record. The record's projection carries the CORE.18 mirror (@ac/world-geom cameraProjectionInto); what still needs a three camera with the same
 * projection is the fixtures that build a reference one (the doorway flood tests, the acgl2 smoke pages), and they call this. No production code does. The front-face culling hook that went with
 * the mirrored three camera (`installMirrorAwareCulling`) is deleted with the three renderer.
 */
import { mat4 } from '@ac/world-geom/math/index.js';

/**
 * CORE.18 — the world is built in three.js space with AC (x, y, z) → three
 * (x, z, y): three +X = AC east, three +Z = AC north, three +Y = AC up.
 * Swapping two axes is a reflection (det −1), so a right-handed three.js
 * camera drew Dereth as its east-west mirror image: facing north, east
 * objects landed on the LEFT of the screen (retail draws them on the right —
 * ACE.Entity/Position.cs GetCurrentDir is right-handed Z-up, X east, Y north).
 *
 * The fix is ONE reflection at the end of the pipeline instead of a new
 * coordinate convention in every placement path: the world camera's
 * projection negates clip-space x. Rendering a reflected scene through a
 * reflected camera is exactly the true view, so every world-space consumer
 * (terrain, GfxObj/Setup, EnvCell, scenery, object frames, collision,
 * movement, radar, sound distance) keeps its numbers. Everything that maps
 * between the screen and the world through the camera — Raycaster
 * .setFromCamera, Vector3.project/unproject, Frustum.setFromProjectionMatrix —
 * reads projectionMatrix / projectionMatrixInverse, so picking and screen
 * probes follow the mirror with no further change.
 *
 * A reflected projection also reverses the screen-space winding of every
 * triangle, so a renderer drawing through a mirrored camera inverts its
 * front-face test (installMirrorAwareCulling). The mesh builders' own winding
 * reversal (GfxObjMesh / EnvCellRenderer "Y↔Z handedness flip") stays: the
 * geometry is still the reflected world, and its faces are front-facing for
 * exactly the same triangles as before.
 */

/** scale(-1, 1, 1), column-major: the clip-space x reflection. */
const MIRROR_X = new Float64Array([-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

/** The slice of a three camera this fixture reads and writes, as a structural type (it imports no three). */
export interface MirrorableCamera {
  userData: Record<string, unknown>;
  updateProjectionMatrix(): void;
  projectionMatrix: { elements: number[] };
  projectionMatrixInverse: { copy(m: unknown): { invert(): unknown } };
}

/** userData key marking a camera whose projection carries the mirror. */
export const AC_MIRROR_X_KEY = 'acMirrorX';

/** True when `camera` draws through the CORE.18 world mirror. */
export function isMirroredCamera(camera: { userData?: Record<string, unknown> } | null | undefined): boolean {
  return !!camera && camera.userData?.[AC_MIRROR_X_KEY] === true;
}

/**
 * Make `camera` draw the (x,z,y)-built world the right way round: its
 * projection matrix — now and after every updateProjectionMatrix (resize, FOV
 * change) — is premultiplied by a clip-space x reflection (the full 4x4 product
 * with scale(-1, 1, 1), three's own arithmetic, so even the signs of zeros are
 * what `Matrix4.premultiply` left). Idempotent.
 */
export function mirrorCameraX<C extends MirrorableCamera>(camera: C): C {
  if (isMirroredCamera(camera)) return camera;
  camera.userData[AC_MIRROR_X_KEY] = true;
  const base = camera.updateProjectionMatrix;
  camera.updateProjectionMatrix = function mirroredUpdateProjectionMatrix(this: MirrorableCamera) {
    base.call(this);
    mat4.multiply(this.projectionMatrix.elements, MIRROR_X, this.projectionMatrix.elements);
    this.projectionMatrixInverse.copy(this.projectionMatrix).invert();
  };
  camera.updateProjectionMatrix();
  return camera;
}
