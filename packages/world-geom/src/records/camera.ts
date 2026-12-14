import { cameraProjectionInverseInto, cameraProjectionInto, cameraViewMatrixInto, cameraWorldMatrixInto, frustumIntersectsSphere, frustumPlanesInto, FRUSTUM_PLANE_FLOATS } from '../cameraMatrices.js';
import { multiply } from '../math/mat4.js';
import type { CellCamera } from './cellVisibility.js';

/**
 * The world camera record (C13a): the one place the camera's pose, lens and matrices live, three-free, in the renderer's Y-up three space (the camera looks down its local -Z).
 *
 * WRITERS (the only two): the pose (`setPose`) is published once per frame by the main camera update (scene/SceneManager.ts `publishCameraPose`, called from main.ts after the
 * rig's viewer is clipped and committed), and the lens (`setLens`) by SceneManager (`applyGameFov`: the Config field of view, the viewport aspect, the portal zoom's near plane)
 * and, for the far plane alone, by the haze effect through the bridge (scene/WorldCameraBridge.ts), the one lens writer that still goes through three's `updateProjectionMatrix`.
 * Both call `update()`, which derives everything below from them with world-geom's cameraMatrices (three r186's arithmetic operation for operation, so the matrices are the
 * three.js camera's own bit for bit).
 *
 * READERS: every one reads this record, never a three camera: acgl2's frame input and cell camera (dreamweave/acgl2/frameInput.ts), the sun-shadow fit (shadowHost.ts), the outdoor
 * gates and floods (main.ts `updateSurfaceCellVisibility`, the indoor view record), the particle in-view frustum, the target indicator, the quest and combat overlays' projection and the
 * viewer's position. A three camera still exists for what three still draws (the world draw hook, the indoor view's three passes and the gfx pipeline's hooks): it is FED from this record
 * (scene/WorldCameraBridge.ts `feedThreeCamera`: pose, lens fields and the two matrices), never the other way round.
 *
 * The matrices come in two conventions, both kept current by `update()`:
 *   - three's: `world` (matrixWorld), `view` (matrixWorldInverse), `projection` (projectionMatrix WITH the CORE.18 mirror, a clip-x reflection so Dereth is not its own east-west
 *     mirror image), `projectionInverse` and `viewProj` (projection * view). f64, column-major. The record itself is a `CameraMatrices` (`view` and `projection`).
 *   - acgl2's (`cellCamera`: `view`, `proj`, `cameraPos`): the mirror moved from the projection to the view (row 0 of both negated), `proj` rounded to f32 as acgl2 reads it.
 *     proj * view is the same clip transform three draws with.
 * `frustum` holds the six planes of `viewProj` in three's `Frustum.planes` order (right, left, bottom, top, far, near), four floats each: nx, ny, nz, d (see `frustumPlanesInto`).
 *
 * No allocation after construction; `update()` is one pass over a few 4x4 matrices.
 */
export class CameraRecord {
  /** The camera's world position (three space, f64: a Float32 position loses metres far from the origin). */
  readonly pos = new Float64Array(3);
  /** The camera's orientation, x, y, z, w (unit). */
  readonly quat = new Float64Array([0, 0, 0, 1]);
  /** The vertical field of view in degrees, the viewport's aspect (width / height), and the near and far planes (metres). */
  fovDeg = 90;
  aspect = 1;
  near = 0.1;
  far = 4000;
  /** The projection carries the CORE.18 mirror: true for the world camera, always (nothing in the shipped game clears it). The host's winding gate (`FrameInputBuilder.mirrored`) still reads it, and its tests clear it. */
  mirrored = true;

  /** three's matrixWorld. */
  readonly world = new Float64Array(16);
  /** three's matrixWorldInverse (the view matrix). */
  readonly view = new Float64Array(16);
  /** three's projectionMatrix, mirror included. */
  readonly projection = new Float64Array(16);
  readonly projectionInverse = new Float64Array(16);
  /** projection * view. */
  readonly viewProj = new Float64Array(16);
  /** The view frustum's six planes of `viewProj` (see the class header). */
  readonly frustum = new Float64Array(FRUSTUM_PLANE_FLOATS);

  /** acgl2's view (the mirror moved into it) and its f32 projection. */
  private readonly acView = new Float64Array(16);
  private readonly acProj = new Float32Array(16);
  /** acgl2's reading of the camera: `view`, `proj` and `cameraPos`, the same arrays every frame (valid until the next `update`). */
  readonly cellCamera: CellCamera = { view: this.acView, proj: this.acProj, cameraPos: this.pos };

  /** Bumped by every `update()`: a cache keyed on the camera compares it. */
  serial = 0;

  private readonly poseScratch = { position: { x: 0, y: 0, z: 0 }, quaternion: { x: 0, y: 0, z: 0, w: 1 } };

  /** Write the pose: position (x, y, z) and the unit quaternion (qx, qy, qz, qw). Call `update()` after. */
  setPose(x: number, y: number, z: number, qx: number, qy: number, qz: number, qw: number): void {
    this.pos[0] = x; this.pos[1] = y; this.pos[2] = z;
    this.quat[0] = qx; this.quat[1] = qy; this.quat[2] = qz; this.quat[3] = qw;
  }

  /** Write the lens. Call `update()` after. */
  setLens(fovDeg: number, aspect: number, near: number, far: number): void {
    this.fovDeg = fovDeg; this.aspect = aspect; this.near = near; this.far = far;
  }

  /** Derive every matrix, the frustum and acgl2's view and projection from the pose and the lens. */
  update(): void {
    const p = this.poseScratch;
    p.position.x = this.pos[0]; p.position.y = this.pos[1]; p.position.z = this.pos[2];
    p.quaternion.x = this.quat[0]; p.quaternion.y = this.quat[1]; p.quaternion.z = this.quat[2]; p.quaternion.w = this.quat[3];
    cameraWorldMatrixInto(this.world, p);
    cameraViewMatrixInto(this.view, p);
    cameraProjectionInto(this.projection, this.fovDeg, this.aspect, this.near, this.far, true);
    cameraProjectionInverseInto(this.projectionInverse, this.projection);
    multiply(this.viewProj, this.projection, this.view);
    frustumPlanesInto(this.frustum, this.viewProj);
    // acgl2's pair: the mirror out of the projection (row 0 negated) and into the view (row 0 negated); the projection is rounded to f32 first, as acgl2 reads it.
    const av = this.acView, ap = this.acProj, v = this.view;
    for (let i = 0; i < 16; i++) { av[i] = v[i]; ap[i] = this.projection[i]; }
    for (let c = 0; c < 4; c++) { av[c * 4] = -av[c * 4]; ap[c * 4] = -ap[c * 4]; }
    this.serial++;
  }

  /** `out` = the camera's right (column 0 of the world matrix), up (1) or forward-back (2) axis, normalised: `Vector3.setFromMatrixColumn(matrixWorld, column).normalize()`. */
  axisInto(out: { x: number; y: number; z: number }, column: 0 | 1 | 2): typeof out {
    const o = column * 4, w = this.world;
    const x = w[o], y = w[o + 1], z = w[o + 2];
    const len = Math.sqrt(x * x + y * y + z * z) || 1;
    const inv = 1 / len;
    out.x = x * inv; out.y = y * inv; out.z = z * inv;
    return out;
  }

  /** `out` = the unit direction the camera looks along (`Camera.getWorldDirection`: the negated third column of the world matrix, normalised). */
  directionInto(out: { x: number; y: number; z: number }): typeof out {
    const w = this.world;
    const x = -w[8], y = -w[9], z = -w[10];
    const len = Math.sqrt(x * x + y * y + z * z) || 1;
    const inv = 1 / len;
    out.x = x * inv; out.y = y * inv; out.z = z * inv;
    return out;
  }

  /** A sphere (centre cx, cy, cz in three space, radius r) touches the view frustum (`Frustum.intersectsSphere`). */
  sphereInView(cx: number, cy: number, cz: number, r: number): boolean { return frustumIntersectsSphere(this.frustum, cx, cy, cz, r); }
}
