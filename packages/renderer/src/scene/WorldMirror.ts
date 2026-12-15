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

/**
 * The slice of a three camera this module reads and writes, as a structural type: the module imports no three (C13c residual). It has no production caller (the world camera is the camera
 * record, whose projection carries the mirror); what still calls it is the tests and tools that build a three camera as a reference, and it goes with them.
 */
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

/** The slice of THREE.WebGLRenderer the culling hook wraps (structural: no three import). */
/* eslint-disable @typescript-eslint/no-explicit-any -- the draw call's three arguments are opaque here: the hook only reads `camera.userData`; the tests' fakes type them as three's own. */
export interface MirrorCullingRenderer {
  renderBufferDirect(
    camera: { userData?: Record<string, unknown> }, scene: any, geometry: any,
    material: any, object: any, group: unknown,
  ): void;
  state: { setMaterial(material: any, frontFaceCW: boolean): void };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

const CULLING_INSTALLED = Symbol('acMirrorCulling');

/**
 * three.js picks the front face per draw from the OBJECT's handedness only
 * (WebGLRenderer.renderBufferDirect: frontFaceCW = matrixWorld.determinant()
 * < 0 → state.setMaterial → gl.frontFace). A mirrored camera flips every
 * triangle's screen winding, so for draws through one the front face is
 * inverted too. Draws through any other camera (UI previews, portal space)
 * are untouched. Idempotent.
 */
export function installMirrorAwareCulling(renderer: MirrorCullingRenderer): void {
  const tagged = renderer as unknown as Record<symbol, boolean>;
  if (tagged[CULLING_INSTALLED]) return;
  tagged[CULLING_INSTALLED] = true;

  let mirrored = false;
  // BUG.chargen-preview-blank — a context restore (WebGLRenderer
  // onContextRestore → initGLContext) replaces `renderer.state` with a new
  // WebGLState. Patching only the first one left every later frame culling
  // the mirrored world's FRONT faces: after a GPU reset the chargen figure
  // and the world drew inside out (the backs of the far polygons, flat and
  // dark). Patch whichever state object is current before each draw.
  //
  // PERF.mirror-wrapper-lean (2026-11-16) — this runs on every draw (~300-600
  // a frame indoors), so it does only what it must: a state-identity compare
  // instead of a WeakSet lookup, and no bind / try-finally. `mirrored` needs
  // no reset after the draw: three calls state.setMaterial only from
  // renderBufferDirect (WebGLRenderer, three r186), which sets it first.
  const patched = new WeakSet<object>();
  let current: object | null = null;
  const patchState = (): void => {
    const state = renderer.state;
    current = state ?? null;
    if (!state || patched.has(state)) return;
    patched.add(state);
    const setMaterial = state.setMaterial.bind(state);
    state.setMaterial = (material, frontFaceCW) => {
      setMaterial(material, mirrored ? !frontFaceCW : frontFaceCW);
    };
  };
  patchState();
  const renderBufferDirect = renderer.renderBufferDirect;
  renderer.renderBufferDirect = function (camera, scene, geometry, material, object, group) {
    if (renderer.state !== current) patchState();
    mirrored = camera.userData?.[AC_MIRROR_X_KEY] === true;
    renderBufferDirect.call(renderer, camera, scene, geometry, material, object, group);
  };
}
