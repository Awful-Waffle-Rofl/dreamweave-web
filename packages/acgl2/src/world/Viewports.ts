/**
 * A second 3D viewport (A4.8): retail's `CreatureMode` - the small scene the UI draws its own objects in (the inventory paperdoll, the character
 * creation views, the examine portrait) and the portal-space tunnel. It shares the GL core (arena, texture arrays, part and surface textures,
 * executor) with the world but nothing of its culling: it holds a handful of server objects of its own, a camera, one distant light and an
 * ambient, and draws them into a rectangle of the target after the main frame.
 *
 * ---- Retail (decomp 11.4186; cite by name, see tools/acclient-decomp) -------------------------------------------------------
 *   UIViewportObject::Render @ 00695030   saves the device viewport, `SetViewport(x, y, w, h)` of the UI element, `Clear(4)` (a DEPTH-only clear:
 *                                         Clear @ 0059fd30 maps the caller's bit 4 to D3DCLEAR_ZBUFFER; no colour clear, so the scene draws over
 *                                         whatever the UI already put there), `CreatureMode::Render`, then restores the viewport.
 *   CreatureMode::Render @ 004529d0       `degrades_disabled = 1` (every object draws at its highest detail: level 0), the viewport ambient
 *                                         `m_clrAmbientLight` becomes the ONE render ambient, `useSunlightSet(1)` and zero static and dynamic lights,
 *                                         then each creature-mode light is added as a static light at an identity frame; FOV is
 *                                         `SetFOVRad(m_fFOVRadians)` or, with UseSmartboxFOV, the world's `m_fGameFOV / (aspect - 0.1)` (or
 *                                         `set_vdst(m_fViewDistFOV)` while the world's view distance is overridden); the view frame is
 *                                         `creature_view_frame`; opaque draws first, then `D3DPolyRender::FlushAlphaList`.
 *   CreatureMode::CreatureMode @ 00454390 ambient (0.3, 0.3, 0.3), `m_fFOVRadians` = 0.7853982 (pi/4, VERTICAL), no smartbox FOV.
 *   CreatureMode::AddLight @ 004555b0     a DISTANT light: colour white, `intensity` as given, falloff FLT_MAX.
 *   CreatureMode::SetCameraPosition @ 00452360 / SetCameraDirection @ 00453730: the view frame's origin, and the frame's rotation set to
 *                                         euler (0, 0, 0) then rotated by the direction (0, roll, 0 for the portal tunnel).
 *   UIElement_Viewport::SetLight @ 0046bb90: remove all lights, add one, set its direction.
 *
 * What differs here, on purpose:
 *   - The depth clear is scissored to the rect. Retail's `Clear(4)` clears the whole depth buffer (it sets a full-target viewport first) because
 *     nothing of the world follows in its frame; here the host may still draw after this, so only the rect's depth is cleared.
 *   - Retail's viewport clips by the D3D viewport; GL clips primitives to the frustum, which lands on the same rect, and the scissor makes the
 *     guarantee explicit.
 *   - No frustum test per part: a viewport holds a few objects, and they all draw.
 *
 * ---- Contract --------------------------------------------------------------------------------------------------------------
 *   const vp = acgl2.viewports.create({ rect: { x, y, width, height } });      // GL window pixels, origin bottom-left, of the target
 *   const h = vp.objects.create({ setupId });                                    // A3.2 `ServerObjects`, posed for THIS viewport
 *   vp.objects.setPose(h, entry, frames);                                       // `entry`: the object's matrix in the viewport's own space (see below)
 *   vp.setCamera([x, y, z], rollDeg);  vp.setLight(dirAc, intensity);  vp.setAmbient(0.3);  vp.setLens(...)
 *   vp.render(target, timeSec);                                                 // after the main frame; the host calls resetState around it
 *
 * The viewport's objects live in the dynamic band's rows (`world.dyn` reserves them) but are written for this viewport's own block (index 0,
 * origin 0 in viewport space), and never filed in the world, so the main frame never draws them and `drawnLastFrame` never names them. Their
 * handles are band handles. The viewport's space is the renderer's: AC (x, y, z) -> (x, z, y); `creatureEntryInto` builds an object's matrix from
 * an AC position and heading. An object handed to `setPose` by anything other than this viewport's `objects` would be written for the world.
 *
 * Allocation: `objects.setPose` allocates nothing and `render` about 69 bytes a frame once the lists are at their working size, all of it in
 * `prepareFrame` (tests/verify-acgl2-viewport-alloc.ts measures it under a ceiling).
 */
import {
  acFrameMatrixInto, cameraProjectionInto, cameraViewMatrixInto, fovForViewDistanceRatio, retailVerticalFovDeg, type CameraPose,
} from '@ac/world-geom';
import type { GlStateCache } from '../gl/GlStateCache.js';
import type { MeshArena } from '../gl/MeshArena.js';
import type { PartMatrices, SurfaceRecords } from '../gl/DataTextures.js';
import type { TextureArrays } from '../gl/TextureArrays.js';
import type { DetailTextures } from '../gl/DetailTextures.js';
import type { LightUbo } from '../gl/Lights.js';
import { FrameUbos, type FrameUboInput } from '../gl/Ubo.js';
import { TEX_UNIT_PART_UV, TEX_UNIT_PARTS, TEX_UNIT_SURFACES } from '../gl/Units.js';
import { REC_INTS, type ExecContext, type ExecPipeline, type Executor } from '../draw/Executor.js';
import { PIPE_MESH_CLIP, PIPE_MESH_OPAQUE } from '../draw/Pipelines.js';
import { PART_FADED, PART_UNDRAWN, fadedPipeline } from './PartFade.js';
import { ServerObjects, type ServerObjectBand } from './ServerObjects.js';
import type { DynamicParts, PoseFrame, SurfaceRemap } from './DynamicParts.js';
import type { ModelLib, ObjectRec } from './ModelLib.js';
import type { World } from './World.js';
import type { Particles } from '../particles/Particles.js';
import { mul4 } from './Math4.js';
import { ViewportOffscreen, imageBlend, type OffscreenView, type ViewportTarget } from './ViewportOffscreen.js';
import { MarkerPass } from './Markers.js';
import type { LinkedProgram } from '../gl/ProgramSet.js';
import { linkHoldsUploads } from '../gl/LinkQueue.js';

export type { OffscreenView, ViewportTarget } from './ViewportOffscreen.js';

/** CreatureMode::CreatureMode @ 00454390: `m_fFOVRadians`, the VERTICAL field of view of a viewport that does not use the smartbox's. */
export const CREATURE_MODE_FOV_RADIANS = 0.7853982;
/** CreatureMode::CreatureMode @ 00454390: `m_clrAmbientLight` (r = g = b). */
export const CREATURE_MODE_AMBIENT = 0.3;
/** Render::SetFOVRad @ 0054b2d0: the near plane (metres) of a CreatureMode view. */
export const CREATURE_MODE_NEAR = 0.1;
/** The far plane a viewport uses unless told otherwise (metres). Retail's value is not traced; a creature view is a few metres deep. */
export const CREATURE_MODE_FAR = 100;
/** Retail's default `m_fGameFOV` (pi/2) when the host cannot report the preference. */
export const DEFAULT_GAME_FOV_DEG = 90;
/** The block a viewport's parts are written for: index 0, origin 0. */
const VIEWPORT_BLOCK = 0;

/** An AC-frame vector (x east, y north, z up). */
export type AcVec3 = readonly [number, number, number];

/** A rectangle of the target in GL window pixels (origin bottom-left, y up). */
export interface ViewportRect { x: number; y: number; width: number; height: number }

/**
 * How a viewport picks its field of view. `fixed`: CreatureMode's own `m_fFOVRadians` (default pi/4) with the CreatureMode near plane.
 * `smartbox`: UseSmartboxFOV, the world's projection - `gameFovDeg / (aspect - 0.1)` (the preference, default 90), scaled by `viewDistanceRatio`
 * (g / v while the world's view distance is overridden, the portal zoom; null = none) with the near plane `Render::set_vdst @ 0054b240` gives.
 */
export type ViewportLens =
  | { readonly kind: 'fixed'; readonly fovRadians?: number }
  | { readonly kind: 'smartbox'; readonly gameFovDeg?: number; readonly viewDistanceRatio?: number | null };

/** The vertical field of view (degrees) and near plane a lens gives at `aspect` (width / height). */
export interface ResolvedLens { fovDeg: number; near: number }

/**
 * The retail near plane for a vertical FOV (degrees), as `Render::set_vdst @ 0054b240` sets it: with v = 1 / tan(fov / 2), znear is `baseNear`
 * while v >= 0.4 and 0.25 * v below that, so the clipped edge of a tube wall of radius R lands off screen during the exit zoom.
 */
export function nearForViewDistance(fovDeg: number, baseNear: number): number {
  const v = 1 / Math.tan((fovDeg * Math.PI) / 360);
  if (!(v > 0) || !Number.isFinite(v)) return baseNear;
  return v < 0.4 ? 0.25 * v : baseNear;
}

/** The lens for `lens` at `aspect`, written into `out` (allocation free). */
export function resolveLensInto(out: ResolvedLens, lens: ViewportLens, aspect: number): ResolvedLens {
  if (lens.kind === 'fixed') {
    out.fovDeg = ((lens.fovRadians ?? CREATURE_MODE_FOV_RADIANS) * 180) / Math.PI;
    out.near = CREATURE_MODE_NEAR;
    return out;
  }
  const base = retailVerticalFovDeg(lens.gameFovDeg ?? DEFAULT_GAME_FOV_DEG, aspect) ?? retailVerticalFovDeg(DEFAULT_GAME_FOV_DEG, aspect) ?? DEFAULT_GAME_FOV_DEG;
  const ratio = lens.viewDistanceRatio;
  const fov = ratio === null || ratio === undefined ? base : fovForViewDistanceRatio(base, ratio);
  out.fovDeg = fov;
  out.near = nearForViewDistance(fov, CREATURE_MODE_NEAR);
  return out;
}

/**
 * The camera pose of a CreatureMode view: at AC `position`, looking along AC +y level (`SetCameraDirection` of (0, 0, 0)), rolled by `rollDeg`
 * about the view axis. In the renderer's Y-up space the camera looks down its local -Z, so +y AC (= +Z here) needs a half turn about Y, and the roll is
 * a rotation about the camera's local Z after that: q = qBase * qZ(roll), as the three.js path's `camera.rotateZ` composes it.
 */
export function creatureCameraPoseInto(out: { position: { x: number; y: number; z: number }; quaternion: { x: number; y: number; z: number; w: number } },
  position: AcVec3, rollDeg: number): CameraPose {
  out.position.x = position[0]; out.position.y = position[2]; out.position.z = position[1];
  const h = (rollDeg * Math.PI) / 360, s = Math.sin(h), c = Math.cos(h);
  // (0, 1, 0, 0) * (0, 0, s, c)
  out.quaternion.x = s; out.quaternion.y = c; out.quaternion.z = 0; out.quaternion.w = 0;
  return out as CameraPose;
}

/** A vector in the renderer's own frame (Y up; AC (x, y, z) is (x, z, y) here), as `Viewport.setLookAt` takes it. */
export type RenderVec3 = readonly [number, number, number];

/**
 * The camera pose of a free look-at camera (`Viewport.setLookAt`): at `eye`, looking at `target` with +Y up, in the renderer's frame, as three's `Camera.lookAt` builds it
 * (the camera looks down its local -Z). A target on the eye gives the identity rotation; a view straight up or down is nudged as three's `Matrix4.lookAt` does.
 */
export function lookAtPoseInto(out: { position: { x: number; y: number; z: number }; quaternion: { x: number; y: number; z: number; w: number } },
  eye: RenderVec3, target: RenderVec3): CameraPose {
  let zx = eye[0] - target[0], zy = eye[1] - target[1], zz = eye[2] - target[2];
  if (zx * zx + zy * zy + zz * zz === 0) zz = 1;
  let l = Math.sqrt(zx * zx + zy * zy + zz * zz);
  zx /= l; zy /= l; zz /= l;
  // x = up (0, 1, 0) cross z
  let xx = zz, xy = 0, xz = -zx;
  if (xx * xx + xz * xz === 0) { zz += 0.0001; l = Math.sqrt(zx * zx + zy * zy + zz * zz); zx /= l; zy /= l; zz /= l; xx = zz; xz = -zx; }
  l = Math.sqrt(xx * xx + xz * xz);
  xx /= l; xz /= l;
  const yx = zy * xz - zz * xy, yy = zz * xx - zx * xz, yz = zx * xy - zy * xx;
  // Quaternion.setFromRotationMatrix of the basis (columns x, y, z).
  const m11 = xx, m21 = xy, m31 = xz, m12 = yx, m22 = yy, m32 = yz, m13 = zx, m23 = zy, m33 = zz;
  const q = out.quaternion;
  const trace = m11 + m22 + m33;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1.0);
    q.w = 0.25 / s; q.x = (m32 - m23) * s; q.y = (m13 - m31) * s; q.z = (m21 - m12) * s;
  } else if (m11 > m22 && m11 > m33) {
    const s = 2.0 * Math.sqrt(1.0 + m11 - m22 - m33);
    q.w = (m32 - m23) / s; q.x = 0.25 * s; q.y = (m12 + m21) / s; q.z = (m13 + m31) / s;
  } else if (m22 > m33) {
    const s = 2.0 * Math.sqrt(1.0 + m22 - m11 - m33);
    q.w = (m13 - m31) / s; q.x = (m12 + m21) / s; q.y = 0.25 * s; q.z = (m23 + m32) / s;
  } else {
    const s = 2.0 * Math.sqrt(1.0 + m33 - m11 - m22);
    q.w = (m21 - m12) / s; q.x = (m13 + m31) / s; q.y = (m23 + m32) / s; q.z = 0.25 * s;
  }
  out.position.x = eye[0]; out.position.y = eye[1]; out.position.z = eye[2];
  return out as CameraPose;
}

/**
 * An object's matrix for a viewport (column-major f64, Y-up): translation to the AC `position`, then the heading about the vertical.
 * Heading is `Frame::set_heading @ 00535e40`'s: degrees, 0 = AC +y, 90 = AC +x; a model faces AC +y at rest.
 */
export function creatureEntryInto(out: Float64Array, position: AcVec3, headingDeg: number): Float64Array {
  const a = (headingDeg * Math.PI) / 180, s = Math.sin(a), c = Math.cos(a);
  out[0] = c; out[1] = 0; out[2] = -s; out[3] = 0;
  out[4] = 0; out[5] = 1; out[6] = 0; out[7] = 0;
  out[8] = s; out[9] = 0; out[10] = c; out[11] = 0;
  out[12] = position[0]; out[13] = position[2]; out[14] = position[1]; out[15] = 1;
  return out;
}

const ORIGIN: AcVec3 = [0, 0, 0];

/** The unit vector from a surface TOWARD a distant light that TRAVELS along AC `direction`, in the renderer's Y-up space (the negated, normalised, axis-swapped direction). */
export function toLightInto(out: Float32Array, direction: AcVec3): Float32Array {
  const x = direction[0], y = direction[2], z = direction[1];
  const inv = 1 / Math.sqrt(x * x + y * y + z * z);
  out[0] = -x * inv; out[1] = -y * inv; out[2] = -z * inv;
  return out;
}

// ================================================================================================================ band

const ZERO_ORIGIN: ArrayLike<number> = new Float64Array(3);
const NO_REC: ObjectRec | null = null;

/**
 * The band a viewport's `ServerObjects` poses into. Rows are reserved in the world's band (`world.dyn.addObject`: the chain, flags and liveness the
 * draw reads) but never filed: `setObjectPose` here composes `entry x part frame` as `DynamicParts.setObjectPose` does and writes the part row for
 * the viewport's own block, keeping the world matrix for the draw-list fill.
 */
class ViewportBand implements ServerObjectBand {
  private readonly recs: Array<ObjectRec | null>;
  private readonly handle: Int32Array;
  private readonly first: Int32Array;
  private readonly count: Int32Array;
  private readonly posed: Uint8Array;
  private readonly worldM: Array<Float64Array | null>;
  readonly remap: Array<SurfaceRemap | null>;
  /** One past the highest slot ever used (the fill walks 0..top). */
  top = 0;
  private readonly scratchL = new Float64Array(16);
  private readonly scratchM = new Float64Array(16);
  private readonly rows = { first: 0, count: 0 };

  constructor(private readonly dyn: DynamicParts, private readonly parts: () => PartMatrices) {
    const cap = dyn.cap;
    this.recs = new Array<ObjectRec | null>(cap).fill(NO_REC);
    this.handle = new Int32Array(cap).fill(-1);
    this.first = new Int32Array(cap); this.count = new Int32Array(cap); this.posed = new Uint8Array(cap);
    this.worldM = new Array<Float64Array | null>(cap).fill(null);
    this.remap = new Array<SurfaceRemap | null>(cap).fill(null);
  }

  get cap(): number { return this.dyn.cap; }
  isLive(h: number): boolean { return this.dyn.isLive(h) && this.handle[h % this.dyn.cap] === h; }

  /** The first band row of an object and how many it has (`DynamicParts.rowsOf`, for a handle of THIS viewport only). */
  rowsOf(h: number, out: { first: number; count: number }): boolean {
    if (!this.isLive(h)) return false;
    out.first = this.first[h % this.dyn.cap]; out.count = this.count[h % this.dyn.cap];
    return true;
  }

  /**
   * Part `k` of object `h`: the matrix it was last posed with in the viewport's space (Y up, column-major f64, origin 0), as `DynamicParts.partWorldInto` gives
   * it for a world object. False for a dead handle, a `k` out of range, or an object not posed (never posed, or hidden since): a particle emitter on it holds.
   */
  partWorldInto(h: number, k: number, out: { [i: number]: number }): boolean {
    if (!this.isLive(h)) return false;
    const x = h % this.dyn.cap;
    if (this.posed[x] !== 1 || !(k >= 0 && k < this.count[x])) return false;
    const wm = this.worldM[x]!, o = k * 16;
    for (let c = 0; c < 16; c++) out[c] = wm[o + c];
    return true;
  }

  addObject(rec: ObjectRec): number {
    const h = this.dyn.addObject(rec);
    if (h < 0) return -1;
    const x = h % this.dyn.cap;
    this.dyn.rowsOf(h, this.rows);
    this.recs[x] = rec; this.handle[x] = h; this.first[x] = this.rows.first; this.count[x] = this.rows.count; this.posed[x] = 0;
    this.worldM[x] = new Float64Array(this.rows.count * 16);
    this.remap[x] = null;
    if (x + 1 > this.top) this.top = x + 1;
    return h;
  }

  removeObject(h: number): boolean {
    if (!this.isLive(h)) return false;
    const x = h % this.dyn.cap;
    this.recs[x] = NO_REC; this.handle[x] = -1; this.posed[x] = 0; this.worldM[x] = null; this.remap[x] = null;
    return this.dyn.removeObject(h);
  }

  /**
   * `DynamicParts.isFiled` (A3.3): whether a part is in a world cell list. A viewport's rows never are, so this is always false; it says nothing about
   * whether the viewport draws the object (a posed, not hidden object is drawn by every `render`).
   */
  isFiled(_h: number): boolean { return false; }

  hideObject(h: number): boolean {
    if (!this.isLive(h)) return false;
    this.posed[h % this.dyn.cap] = 0;
    return true;
  }

  setRemap(h: number, remap: SurfaceRemap | null): boolean {
    if (!this.isLive(h)) return false;
    this.remap[h % this.dyn.cap] = remap;
    return true;
  }

  setObjectPose(h: number, entry: ArrayLike<number>, frames?: ArrayLike<PoseFrame | null | undefined> | null): boolean {
    if (!this.isLive(h)) return false;
    const x = h % this.dyn.cap;
    const rec = this.recs[x]!, first = this.first[x], n = this.count[x], wm = this.worldM[x]!;
    const m = this.scratchM, parts = this.parts();
    for (let k = 0; k < n; k++) {
      const part = rec.parts[k];
      let local: ArrayLike<number> = part.local;
      if (frames) {
        const f = frames[part.index];
        if (f) local = acFrameMatrixInto(this.scratchL, f.origin, f.orientation, part.scale);
      }
      mul4(m, entry, local);
      for (let c = 0; c < 16; c++) wm[k * 16 + c] = m[c];
      parts.set(first + k, m, ZERO_ORIGIN, VIEWPORT_BLOCK);
      parts.setFadeFast(first + k, this.dyn.rowTranslucency(first + k), this.dyn.rowLuminosity(first + k), this.dyn.rowDiffuseQ(first + k)); // a value set before the first pose lands here
    }
    this.posed[x] = 1;
    return true;
  }

  /**
   * Part translucency / luminosity (A4.0), as `DynamicParts.setPartTranslucency` / `setPartLuminosity`: the band keeps the values and the
   * PART_FADED / PART_UNDRAWN flags of the rows, and this writes texel 3 of the rows the viewport placed (an unplaced row gets it at its first pose).
   * The viewport's fill reads the flags the way `World.visitPart` and `ListFill` do, so a faded object draws in the viewport as it does in the world.
   */
  setPartTranslucency(h: number, part: number, t: number): boolean {
    return this.isLive(h) && this.dyn.setPartTranslucency(h, part, t) && this.writeFade(h);
  }
  setPartLuminosity(h: number, part: number, v: number): boolean {
    return this.isLive(h) && this.dyn.setPartLuminosity(h, part, v) && this.writeFade(h);
  }
  /** `DynamicParts.setObjectNoDegrade` (A5.4). A viewport draws every object at level 0 (degrades_disabled), so the flag changes nothing here; it is kept so one `ServerObjects` API serves both bands. */
  setObjectNoDegrade(h: number, on: boolean): boolean { return this.isLive(h) && this.dyn.setObjectNoDegrade(h, on); }
  /** `DynamicParts.setObjectDoorwayExempt`: a viewport has no outdoor cull, so it only records the flag. */
  setObjectDoorwayExempt(h: number, on: boolean): boolean { return this.isLive(h) && this.dyn.setObjectDoorwayExempt(h, on); }
  /** `DynamicParts.setObjectCharacter` (M6 S1): a viewport's objects cast no shadow, so there is nothing to mark; true for a live handle, like the call it stands in for. */
  setObjectCharacter(h: number, _on: boolean): boolean { return this.isLive(h); }
  /** A viewport's rows never scroll (no shipped use: a paper doll or a preview has no script): accepted and dropped, so a `ServerObjects` over this band can be fed the same records as the world's. */
  setPartUvVelocity(h: number, _part: number, _u: number, _v: number): boolean { return this.isLive(h); }

  /**
   * Part diffuse (A4.7), as `DynamicParts.setPartDiffuse`. Retail's paper doll uses it: `gmPaperDollUI::ApplyPartSelectionLighting @ 004a3ca0` calls
   * `CPhysicsObj::SetPartLighting` (or `SetLighting` for the whole doll) on its `m_pInventoryObject` with a luminosity and a diffuse, the same
   * `CPhysicsPart::SetLighting @ 0050e400` the world's selection blink ends in.
   */
  setPartDiffuse(h: number, part: number, d: number): boolean {
    return this.isLive(h) && this.dyn.setPartDiffuse(h, part, d) && this.writeFade(h);
  }
  private writeFade(h: number): boolean {
    const x = h % this.dyn.cap, first = this.first[x], n = this.count[x], parts = this.parts();
    for (let k = 0; k < n; k++) parts.setFadeFast(first + k, this.dyn.rowTranslucency(first + k), this.dyn.rowLuminosity(first + k), this.dyn.rowDiffuseQ(first + k));
    return true;
  }

  // ---- read by the fill
  slotPosed(x: number): boolean { return this.posed[x] === 1; }
  handleOf(x: number): number { return this.handle[x]; }
  firstOf(x: number): number { return this.first[x]; }
  countOf(x: number): number { return this.count[x]; }
  worldOf(x: number): Float64Array { return this.worldM[x]!; }
  /** Live posed objects (tests). */
  get posedCount(): number { let n = 0; for (let x = 0; x < this.top; x++) if (this.posed[x] === 1) n++; return n; }
}

// ================================================================================================================ host

/** What a viewport reads of the GL core. Getters: the core replaces its arena, uniform buffers and programs on a lost context. */
export interface ViewportHost {
  readonly gl: WebGL2RenderingContext;
  readonly cache: GlStateCache;
  readonly executor: Executor;
  readonly world: World;
  readonly dyn: DynamicParts;
  readonly lib: ModelLib;
  readonly arena: MeshArena;
  readonly textures: TextureArrays;
  readonly parts: PartMatrices;
  readonly surfaces: SurfaceRecords;
  readonly detail: DetailTextures | null;
  readonly lights: LightUbo | null;
  readonly vao: WebGLVertexArrayObject | null;
  /** The linked `marker` program (replaced when the context is restored), or null while the programs are not linked: a viewport's own `MarkerPass` draws with it. */
  markerProgram(): LinkedProgram | null;
  /** The core's particle manager (A4.4), when it has one: a viewport's emitters live in a layer of it (`Viewport.particleLayer`). Optional: a host without particles leaves it out. */
  readonly particles?: Particles | null;
  /** The standard pipeline table (finishes the programs first); null when the core is unusable. */
  standardPipelines(): readonly ExecPipeline[] | null;
  /**
   * M6 sun shadow: a viewport is never shadowed (its camera is not the world's): `shadowOff` before its draws, `shadowLeave` after (`Acgl2.shadowOff` / `shadowLeave`).
   * Required, not optional: the land and mesh programs declare a `sampler2DShadow`, and a draw with nothing valid bound to its unit is a GL error (INVALID_OPERATION).
   */
  shadowOff(): void;
  shadowLeave(): void;
}

export interface ViewportInit {
  rect: ViewportRect;
  /** Colour to clear the rect to before drawing (r, g, b, a), or null / omitted for none: retail draws over what the UI put there. */
  clearColor?: readonly [number, number, number, number] | null;
  /** Draw every polygon from both sides (the portal tunnel: its walls are seen from inside). Default false. */
  cullNone?: boolean;
  /** true = the target holds display-encoded (sRGB) values (default true; see `FrameInput.outputSrgb`). */
  outputSrgb?: boolean;
  far?: number;
}

export interface ViewportDrawStats { records: number; alphaRecords: number; objects: number; parts: number }

/** Instances the staging buffer of a viewport's particle layer holds (36 B each): a creature view is a few emitters, so a fraction of the world's 16384. */
export const VIEWPORT_PARTICLE_CAPACITY = 4096;

const KEY_BUCKETS = 1 << 12;

export class Viewport {
  readonly rect: ViewportRect;
  /** The server objects of this viewport (A3.2 semantics, posed for this viewport's camera). */
  readonly objects: ServerObjects;
  private readonly band: ViewportBand;
  clearColor: readonly [number, number, number, number] | null;
  cullNone: boolean;
  outputSrgb: boolean;
  far: number;
  lens: ViewportLens = { kind: 'fixed' };
  /** A free look-at camera (`setLookAt`) in place of the AC camera of `setCamera`; null = the AC camera. */
  private look: { eye: [number, number, number]; target: [number, number, number]; fovDeg: number; near: number; far: number } | null = null;
  private markerPass: MarkerPass | null = null;
  /** CreatureMode::m_clrAmbientLight (grey). */
  ambient = CREATURE_MODE_AMBIENT;
  /** The light: AC direction it TRAVELS along, and its intensity (colour white). UIElement_Viewport::SetLight. */
  readonly lightDirection: [number, number, number] = [0.3, -1.9, 0.65];
  lightIntensity = 0;
  lightOn = false;
  readonly cameraPos: [number, number, number] = [0, 0, 0];
  rollDeg = 0;
  /** Texture LOD bias of the viewport's samples (Frame.sunColor.w); null = follow the world's last frame (`World.frameMipBias`), as the host's option sets it. */
  mipBias: number | null = null;
  /** The portal tunnel's viewport (queue mode, gl/LinkQueue.ts): once it has drawn, the shared uploads it would issue wait while a long link is in flight. */
  yieldsToLinks = false;
  private drewOnce = false;
  /** What the last `render` drew. */
  readonly drawn: ViewportDrawStats = { records: 0, alphaRecords: 0, objects: 0, parts: 0 };
  /** The Frame block of the last render, for inspection (tests). */
  readonly lastFrame = {
    view: new Float64Array(16), proj: new Float64Array(16), cameraPos: new Float64Array(3), fovDeg: 0, near: 0, aspect: 1,
    sunDir: new Float32Array(3), sunColor: new Float32Array(3), ambient: new Float32Array(3),
  };

  private ubos: FrameUbos | null = null;
  private readonly frameIn: FrameUboInput;
  private readonly pose = { position: { x: 0, y: 0, z: 0 }, quaternion: { x: 0, y: 1, z: 0, w: 0 } };
  private readonly resolved: ResolvedLens = { fovDeg: 45, near: CREATURE_MODE_NEAR };
  private readonly origins = new Float64Array(3);
  private readonly execCtx: ExecContext;
  private noCullPipelines: ExecPipeline[] | null = null;
  private noCullBase: readonly ExecPipeline[] | null = null;
  /** The table of an image target (`ViewportTarget.image`: coverage alpha, see `imagePipelinesFor`), with or without culling, and what it was made from. */
  private imageTable: ExecPipeline[] | null = null;
  private imageBase: readonly ExecPipeline[] | null = null;
  private imageCull = false;
  /** Whether the render in progress draws into an image target (`ViewportTarget.image`): read by `pipelines()`, which the particle layer calls too. */
  private imageMode = false;
  /** The pixel size of the target the render in progress draws into (the rect, or the whole image target); `prepareFrame` takes the aspect from them. */
  private renderW = 1;
  private renderH = 1;
  private off: ViewportOffscreen | null = null;

  // draw lists
  private opRec = new Int32Array(REC_INTS * 256);
  private opKey = new Int32Array(256);
  private opOrd = new Int32Array(256);
  private opN = 0;
  private tailRec = new Int32Array(REC_INTS * 64);
  private tailN = 0;
  private alRec = new Int32Array(REC_INTS * 128);
  private alDist = new Float64Array(128);
  private alOrd = new Int32Array(128);
  private alN = 0;
  private list = new Int32Array(REC_INTS * 512);
  private alphaList = new Int32Array(REC_INTS * 128);
  private disposed = false;
  private layer: Particles | null = null;
  private layerOwner: Particles | null = null;
  /** The argument of the layer's `beginFrame`, kept and rewritten each frame: a fresh literal with a double in it is a heap allocation per frame (README "Allocation rules"). `degMul` starts as a number so the field stays a double. */
  private readonly layerFrame: { cameraPos: ArrayLike<number>; degMul: number } = { cameraPos: this.cameraPos, degMul: 0.5 };

  constructor(private readonly host: ViewportHost, init: ViewportInit) {
    this.rect = { x: init.rect.x, y: init.rect.y, width: init.rect.width, height: init.rect.height };
    this.clearColor = init.clearColor ?? null;
    this.cullNone = init.cullNone ?? false;
    this.outputSrgb = init.outputSrgb ?? true;
    this.far = init.far ?? CREATURE_MODE_FAR;
    this.execCtx = { vao: null, pipelines: [], bucketTexture: (b) => host.textures.texture(b) }; // one closure, not one per frame
    this.band = new ViewportBand(host.dyn, () => host.parts);
    this.objects = new ServerObjects(this.band, host.lib);
    this.frameIn = {
      view: this.lastFrame.view, proj: this.lastFrame.proj, sunDir: this.lastFrame.sunDir, sunColor: this.lastFrame.sunColor, ambient: this.lastFrame.ambient,
      objectAmbientScale: 1, fog: null, outputSrgb: this.outputSrgb, time: 0, mipBias: 0,
    };
  }

  // ------------------------------------------------------------------------------------------------------------- setup
  /** Move or resize the rect. An empty rect (a minimised window) is refused, as `ViewportSet.create` refuses it: its aspect would be NaN or infinite. */
  setRect(rect: ViewportRect): void {
    if (!(rect.width > 0 && rect.height > 0)) throw new Error('acgl2: a viewport needs a rect with a positive width and height');
    this.rect.x = rect.x; this.rect.y = rect.y; this.rect.width = rect.width; this.rect.height = rect.height;
  }

  /** CreatureMode::SetCameraPosition + SetCameraDirection((0, roll, 0)): the camera at AC `position`, rolled about the view axis. */
  setCamera(position: AcVec3, rollDeg = 0): void {
    this.look = null;
    this.cameraPos[0] = position[0]; this.cameraPos[1] = position[1]; this.cameraPos[2] = position[2];
    this.rollDeg = rollDeg;
  }

  /**
   * A free camera: at `eye`, looking at `target`, +Y up, in the renderer's frame (a scene view's own, unlike the AC camera of `setCamera`), with the vertical `fovDeg` and the near and
   * far planes. It takes the place of `setCamera` and `setLens` until `setCamera` is called again. The projection carries the world's mirror (`cameraProjectionInto`), as every acgl2 view does: a
   * scene built for a right-handed, unmirrored view maps into this frame by negating z (`Dungeon3DView` does).
   */
  setLookAt(eye: RenderVec3, target: RenderVec3, fovDeg: number, near: number, far: number): void {
    const l = this.look ??= { eye: [0, 0, 0], target: [0, 0, 0], fovDeg: 45, near: 0.5, far: 600 };
    l.eye[0] = eye[0]; l.eye[1] = eye[1]; l.eye[2] = eye[2];
    l.target[0] = target[0]; l.target[1] = target[1]; l.target[2] = target[2];
    l.fovDeg = fovDeg; l.near = near; l.far = far;
  }

  /**
   * The viewport's own marker pass (created on first use): meshes and items the host defines as data, drawn into this viewport's target after its objects (`render`). The same
   * pass the world's markers use (`Acgl2.markers`), with its own meshes and textures; the lit shade (`MARKER_SHADE_LIT`) takes this viewport's light (`setLight`) and the pass's hemisphere.
   * A host calls `markers.begin()` and `markers.next()` per item each frame before `render`.
   */
  get markers(): MarkerPass {
    if (this.disposed) throw new Error('acgl2: viewport disposed');
    if (this.markerPass === null) {
      const h = this.host;
      this.markerPass = new MarkerPass({ gl: h.gl, cache: h.cache, executor: h.executor, program: () => h.markerProgram(), bindFrame: () => { this.ubos?.bind(); } });
      this.markerPass.active = true;
    }
    return this.markerPass;
  }

  /** UIElement_Viewport::SetLight: ONE distant light travelling along the AC `direction`, white, of `intensity`. */
  setLight(direction: AcVec3, intensity: number): void {
    this.lightDirection[0] = direction[0]; this.lightDirection[1] = direction[1]; this.lightDirection[2] = direction[2];
    this.lightIntensity = intensity; this.lightOn = true;
  }

  /** The viewport ambient (CreatureMode::m_clrAmbientLight, grey). */
  setAmbient(level: number): void { this.ambient = level; }

  setLens(lens: ViewportLens): void { this.lens = lens; }

  /** A3.1's seam: the object's surface remap, applied at the fill (the viewport keeps its own; `world.dyn.setRemap` would reach the world's). */
  setRemap(h: number, remap: SurfaceRemap | null): boolean { return this.band.setRemap(h, remap); }

  private readonly originEntry = new Float64Array(16);

  /**
   * Pose object `h` at the viewport's origin facing `headingDeg` (`creatureEntryInto`: `Frame::set_heading @ 00535e40`), with the part `frames` of its animation
   * (AC axes, indexed by Setup part, null = the rest pose). The host seam (`dreamweave/acgl2/creatureViews.ts`) uses it so the heading rule lives in one place
   * and the host bundle needs no runtime import of this package. Allocates nothing.
   */
  placeAtOrigin(h: number, headingDeg: number, frames?: ArrayLike<PoseFrame | null | undefined> | null): boolean {
    return this.objects.setPose(h, creatureEntryInto(this.originEntry, ORIGIN, headingDeg), frames);
  }

  /** Live posed objects (tests). */
  get posedObjects(): number { return this.band.posedCount; }

  /** Whether `h` is a live handle of this viewport's objects. */
  owns(h: number): boolean { return this.band.isLive(h); }

  /**
   * The particle layer of this viewport (A4.8b): the emitters of its objects. `acgl2.particles.start(info, h, ...)` with a handle of this viewport lands here
   * (`Acgl2.scopeFor`); `acgl2.particles.update(dt)` advances it, and `render` lays it out for THIS camera and draws it. Retail files a creature-mode object's
   * emitter particles in the creature cell with the object's own parts (`CPhysicsObj::AddObjectToSingleCell @ 005149e0`, `ParticleEmitter::EmitParticle @ 0051d010`
   * -> `AddPartToShadowCells @ 00510e00`; `RenderDeviceD3D::DrawObjCell @ 005a1a40` -> `DrawPartCell @ 005a07a0` walks that one list); the layer is that. Created on first
   * use; null when the core has no particle manager (no `attachDats` yet).
   */
  particleLayer(): Particles | null {
    const main = this.host.particles ?? null;
    if (main === null || this.disposed) return null;
    if (this.layer !== null && this.layerOwner === main) return this.layer;
    this.dropLayer();
    this.layerOwner = main;
    return this.layer = main.createLayer(this.band, () => this.ubos, () => this.pipelines(), VIEWPORT_PARTICLE_CAPACITY);
  }

  /** The layer if one exists (tests; `render` never creates one). */
  get particlesIfAny(): Particles | null { return this.layer; }

  private dropLayer(): void {
    if (this.layer !== null) this.layerOwner?.removeLayer(this.layer);
    this.layer = null; this.layerOwner = null;
  }

  /**
   * An offscreen target of `width` x `height` pixels for this viewport (A4.8c.1; see `ViewportOffscreen`): `vp.render(off.target)` draws the whole target, `off.read(into)`
   * copies it top row first into a buffer the caller owns, display-encoded RGBA with coverage alpha, ready for `ImageData`. The same object comes back for the same size
   * (the framebuffer and renderbuffers are kept and allocate nothing per frame); another size gives the old objects back, and a target obtained earlier then throws
   * instead of drawing into the canvas.
   */
  offscreen(width: number, height: number): OffscreenView {
    if (this.disposed) throw new Error('acgl2: viewport disposed');
    const o = this.off;
    if (o !== null && o.width === width && o.height === height) return o;
    o?.dispose(); this.off = null;
    return this.off = new ViewportOffscreen(this.host.gl, this.host.cache, width, height);
  }

  /** The context was lost and restored: the uniform objects are gone. */
  contextLost(): void { this.markerPass?.contextLost(); this.ubos = null; this.noCullPipelines = null; this.noCullBase = null; this.imageTable = null; this.imageBase = null; this.drewOnce = false; this.off?.contextLost(); }

  /** Remove every object (and the items they hold) and free the uniform objects. */
  dispose(): void {
    if (this.disposed) return;
    this.dropLayer();
    for (let x = 0; x < this.band.top; x++) { const h = this.band.handleOf(x); if (h >= 0) this.objects.remove(h); }
    this.disposed = true;
    this.markerPass?.dispose(); this.markerPass = null;
    this.off?.dispose(); this.off = null;
    this.ubos?.dispose(); this.ubos = null;
  }

  // ------------------------------------------------------------------------------------------------------------- frame
  /** Write the Frame inputs of this viewport (camera matrices, light and ambient) into `lastFrame`; `render` calls it. */
  private prepareFrame(timeSec: number, image: boolean): void {
    const f = this.lastFrame;
    const aspect = this.renderW / this.renderH;
    const look = this.look;
    const lens = look === null ? resolveLensInto(this.resolved, this.lens, aspect) : this.resolved;
    if (look !== null) { lens.fovDeg = look.fovDeg; lens.near = look.near; }
    f.fovDeg = lens.fovDeg; f.near = lens.near; f.aspect = aspect;
    const pose = look === null ? creatureCameraPoseInto(this.pose, this.cameraPos, this.rollDeg) : lookAtPoseInto(this.pose, look.eye, look.target);
    cameraViewMatrixInto(f.view, pose);
    cameraProjectionInto(f.proj, lens.fovDeg, aspect, lens.near, look === null ? this.far : look.far, true);
    f.cameraPos[0] = this.pose.position.x; f.cameraPos[1] = this.pose.position.y; f.cameraPos[2] = this.pose.position.z;
    const li = this.lightOn ? this.lightIntensity : 0;
    if (this.lightOn) toLightInto(f.sunDir, this.lightDirection); else { f.sunDir[0] = 0; f.sunDir[1] = 1; f.sunDir[2] = 0; }
    f.sunColor[0] = li; f.sunColor[1] = li; f.sunColor[2] = li;
    f.ambient[0] = this.ambient; f.ambient[1] = this.ambient; f.ambient[2] = this.ambient;
    this.frameIn.outputSrgb = image ? true : this.outputSrgb; // an image target holds display-encoded bytes whatever the viewport says
    this.frameIn.time = timeSec;
    this.frameIn.mipBias = this.mipBias ?? this.host.world.frameMipBias;
  }

  private pipelines(): readonly ExecPipeline[] | null {
    const base = this.host.standardPipelines();
    if (!base) return base;
    if (this.imageMode) return this.imagePipelinesFor(base);
    if (!this.cullNone) return base;
    if (this.noCullPipelines === null || this.noCullBase !== base) { this.noCullPipelines = base.map((p) => ({ ...p, cullBack: false })); this.noCullBase = base; }
    return this.noCullPipelines;
  }

  /**
   * The table for an image target: an image keeps COVERAGE in alpha, so a source-alpha blend gets separate alpha factors (`a + (1 - a) * dst.a`; the colour's own
   * factors would give `a * a`). Kept apart from the canvas path's table on purpose: folding both into one cache cost that path 40 B a frame
   * (tests/verify-acgl2-viewport-alloc.ts; the mechanism was not traced).
   */
  private imagePipelinesFor(base: readonly ExecPipeline[]): readonly ExecPipeline[] {
    if (this.imageTable === null || this.imageBase !== base || this.imageCull !== this.cullNone) {
      const gl = this.host.gl, cullNone = this.cullNone;
      this.imageTable = base.map((p) => {
        let q = cullNone ? { ...p, cullBack: false } : p;
        if (q.blend !== null) q = { ...q, blend: imageBlend(gl, q.blend) };
        return q;
      });
      this.imageBase = base; this.imageCull = this.cullNone;
    }
    return this.imageTable;
  }

  /**
   * Draw the viewport into `target`'s `rect`: the depth (and optionally colour) of the rect is cleared, the objects are drawn opaque first and
   * alpha back to front, and the state is left scissored OFF. The target is the host's (a framebuffer, or null for the canvas) and the rect is in
   * its pixels. Call between `renderer.resetState()` and `invalidateGlState()` as for the world's passes.
   */
  render(target: ViewportTarget, timeSec = 0): ViewportDrawStats {
    if (this.disposed) throw new Error('acgl2: viewport disposed');
    const h = this.host, cache = h.cache, gl = h.gl;
    const fb = target.framebuffer; // first: an image target rebuilds its GL objects here after a lost context, which resets the cache's shadow
    const image = target.image === true;
    this.imageMode = image;
    const pl = this.pipelines();
    if (!pl) throw new Error('acgl2: unusable (unhealthy GL core)');
    if (this.ubos === null) this.ubos = new FrameUbos(gl, cache, 1);
    const r = this.rect;
    const rx = image ? 0 : r.x, ry = image ? 0 : r.y, rw = image ? target.width! : r.width, rh = image ? target.height! : r.height;
    this.renderW = rw; this.renderH = rh;
    this.prepareFrame(timeSec, image);
    this.fill();
    // Bring the shared GPU data up to date (the same set the world's passes flush).
    cache.bindDrawFramebuffer(fb);
    // The tunnel's viewport waits with the shared uploads while a long program link is in flight (an upload then stalls the page): its own mesh and textures went up with its first drawn frame.
    const held = this.yieldsToLinks && this.drewOnce && linkHoldsUploads(h.gl);
    if (!held) { h.arena.upload(cache); h.textures.flush(); }
    h.parts.flush();
    h.surfaces.flush();
    if (!held) h.detail?.flush();
    const f = this.lastFrame, o = this.origins;
    this.ubos.update(this.frameIn, o, 1, f.cameraPos);
    cache.bindTexture2D(TEX_UNIT_PARTS, h.parts.tex.texture);
    cache.bindTexture2D(TEX_UNIT_PART_UV, h.parts.uv.texture); // read behind the part's scroll flag; a viewport row is never flagged today, but the sampler must not read another pass's texture
    cache.bindTexture2D(TEX_UNIT_SURFACES, h.surfaces.tex.texture);
    this.ubos.bind();
    h.lights?.bindEmpty(); // the viewport has its own camera and lights: the world's block (camera-relative, glow lamps included) is not its
    this.clearTarget(rx, ry, rw, rh, image);
    const ctx = this.execCtx;
    ctx.vao = h.vao; ctx.pipelines = pl;
    h.shadowOff();
    // The particle layer (A4.8b), laid out for THIS camera. Its Frame block is the one just bound, so its draws read the viewport's view, not the world's.
    const layer = this.layer !== null && this.layerOwner === (h.particles ?? null) ? this.layer : null;
    if (layer !== null) {
      const lf = this.layerFrame;
      lf.cameraPos = f.cameraPos; lf.degMul = this.layerOwner!.frameDegMul;
      layer.beginFrame(lf);
    }
    if (this.opN + this.tailN > 0) h.executor.execute(this.list, this.opN + this.tailN, ctx);
    if (layer !== null) layer.draw(0); // the particles' opaque and clip batches after the objects' own (all of one cell list in retail, depth-tested)
    if (layer !== null && layer.recordCount(1) > 0 && layer.prepareDraw(1)) this.drawAlphaWithParticles(layer, ctx);
    else if (this.alN > 0) h.executor.execute(this.alphaList, this.alN, ctx);
    const mk = this.markerPass;
    if (mk !== null) { mk.beginFrame(f.view); mk.draw(f.cameraPos); } // the viewport's own markers (a scene view's meshes), over its objects
    h.shadowLeave();
    cache.setScissorTest(false);
    this.drawn.records = this.opN + this.tailN; this.drawn.alphaRecords = this.alN;
    if (this.drawn.records + this.alN > 0) this.drewOnce = true;
    return this.drawn;
  }

  /** The viewport, the scissor and the clear of one render (the target's pixels): the rect's, or the whole image target. */
  private clearTarget(rx: number, ry: number, rw: number, rh: number, image: boolean): void {
    const h = this.host, cache = h.cache, gl = h.gl;
    cache.viewport(rx, ry, rw, rh);
    cache.setScissorTest(true);
    cache.scissorBox(rx, ry, rw, rh);
    cache.depthMask(true);
    cache.colorMask(true, true, true, true);
    let mask = gl.DEPTH_BUFFER_BIT;
    const cc = this.clearColor;
    if (cc) { gl.clearColor(cc[0], cc[1], cc[2], cc[3]); mask |= gl.COLOR_BUFFER_BIT; }
    else if (image) { gl.clearColor(0, 0, 0, 0); mask |= gl.COLOR_BUFFER_BIT; } // an image target starts transparent: what nothing covers reads alpha 0
    gl.clear(mask);
    cache.note(mask === gl.DEPTH_BUFFER_BIT ? 1 : 2);
  }

  /**
   * The alpha list with the layer's alpha records merged in by distance, back to front: each particle record (far to near, keyed by its emitter's distance from the
   * camera, `Particles.alphaKeys`) goes before the first part whose sort-centre distance is nearer, after those that are as far or farther. Retail files a
   * particle's parts in the one alpha list (`AddMeshToAlphaList @ 0059c230`) that `D3DPolyRender::FlushAlphaList` flushes at the end of `CreatureMode::Render`.
   */
  private drawAlphaWithParticles(layer: Particles, ctx: ExecContext): void {
    const ex = this.host.executor;
    const n = layer.recordCount(1), keys = layer.alphaKeys, d = this.alDist, ord = this.alOrd, total = this.alN;
    let from = 0;
    for (let r = 0; r < n; r++) {
      const k = keys[r], k2 = k * k; // alDist holds squared distances
      let at = from;
      while (at < total && d[ord[at]] >= k2) at++;
      if (at > from) { ex.execute(this.alphaList, at, ctx, from); from = at; }
      layer.drawRecords(1, r, r + 1);
    }
    if (from < total) ex.execute(this.alphaList, total, ctx, from);
  }

  // ------------------------------------------------------------------------------------------------------------- fill
  private growOp(): void {
    const n = this.opKey.length * 2;
    const r = new Int32Array(n * REC_INTS); r.set(this.opRec); this.opRec = r;
    const k = new Int32Array(n); k.set(this.opKey); this.opKey = k;
    this.opOrd = new Int32Array(n);
    this.list = new Int32Array((n + this.tailRec.length / REC_INTS) * REC_INTS);
  }
  private growTail(): void {
    const t = new Int32Array(this.tailRec.length * 2); t.set(this.tailRec); this.tailRec = t;
    this.list = new Int32Array((this.opKey.length + this.tailRec.length / REC_INTS) * REC_INTS);
  }
  private growAlpha(): void {
    const n = this.alDist.length * 2;
    const r = new Int32Array(n * REC_INTS); r.set(this.alRec); this.alRec = r;
    const d = new Float64Array(n); d.set(this.alDist); this.alDist = d;
    this.alOrd = new Int32Array(n);
    this.alphaList = new Int32Array(n * REC_INTS);
  }

  /** Walk the posed objects' parts at level 0 (CreatureMode::Render sets `degrades_disabled`) into the opaque and alpha lists. */
  private fill(): void {
    const h = this.host, w = h.world, lib = h.lib, band = this.band;
    const batches = lib.batches, meshes = lib.meshes, chains = lib.chains;
    this.opN = 0; this.tailN = 0; this.alN = 0;
    const cam = this.lastFrame.cameraPos;
    let objs = 0, nparts = 0;
    for (let x = 0; x < band.top; x++) {
      if (!band.slotPosed(x)) continue;
      objs++;
      const first = band.firstOf(x), n = band.countOf(x), wm = band.worldOf(x), rm = band.remap[x];
      for (let k = 0; k < n; k++) {
        const i = first + k;
        const chain = chains[w.chainOf[i]];
        const mi = chain.levelMesh[0];
        if (mi < 0) continue;
        const fl = w.flags[i];
        if ((fl & PART_UNDRAWN) !== 0) continue; // translucency 1: CPhysicsPart::Draw @ 0050d7a0 returns before drawing (world/PartFade.ts)
        const faded = (fl & PART_FADED) !== 0;
        const mesh = meshes[mi];
        nparts++;
        let dsq = -1;
        for (let b = mesh.batchStart; b < mesh.batchEnd; b++) {
          const p0 = batches.pipeline[b];
          // a faded part (world/PartFade.ts, as ListFill): its opaque rows move to the alpha list, its clip rows keep their clip rank; both draw with the alpha state
          const p = faded ? fadedPipeline(p0) : p0;
          let bk = batches.bucket[b], sl = batches.slot[b];
          if (rm !== null) { const j = rm.findAt(sl, k); if (j >= 0) { sl = rm.toSlot[j]; bk = rm.toBucket[j]; } }
          if (p0 === PIPE_MESH_CLIP || (p0 === PIPE_MESH_OPAQUE && !faded)) {
            if (mesh.ordered) this.pushTail(p, bk, i, sl, batches.first[b], batches.count[b]);
            else this.pushOp(p, bk, i, sl, batches.first[b], batches.count[b]);
          } else {
            if (dsq < 0) {
              const o = k * 16, sx = chain.sortX, sy = chain.sortY, sz = chain.sortZ;
              const dx = wm[o] * sx + wm[o + 4] * sy + wm[o + 8] * sz + wm[o + 12] - cam[0];
              const dy = wm[o + 1] * sx + wm[o + 5] * sy + wm[o + 9] * sz + wm[o + 13] - cam[1];
              const dz = wm[o + 2] * sx + wm[o + 6] * sy + wm[o + 10] * sz + wm[o + 14] - cam[2];
              dsq = dx * dx + dy * dy + dz * dz;
            }
            this.pushAlpha(p, bk, i, sl, batches.first[b], batches.count[b], dsq);
          }
        }
      }
    }
    this.drawn.objects = objs; this.drawn.parts = nparts;
    this.sortOpaque();
    this.sortAlpha();
  }

  private pushOp(pipeline: number, bucket: number, part: number, slot: number, first: number, count: number): void {
    if (this.opN === this.opKey.length) this.growOp();
    const o = this.opN * REC_INTS, r = this.opRec;
    r[o] = pipeline; r[o + 1] = bucket; r[o + 2] = part; r[o + 3] = slot; r[o + 4] = first; r[o + 5] = count;
    // opaque before clip (the world's ranks 2 and 4), then by texture bucket
    this.opKey[this.opN++] = (pipeline === PIPE_MESH_OPAQUE ? 0 : 1) * KEY_BUCKETS + (bucket >= KEY_BUCKETS - 1 ? KEY_BUCKETS - 1 : bucket + 1);
  }
  private pushTail(pipeline: number, bucket: number, part: number, slot: number, first: number, count: number): void {
    if ((this.tailN + 1) * REC_INTS > this.tailRec.length) this.growTail();
    const o = this.tailN++ * REC_INTS, r = this.tailRec;
    r[o] = pipeline; r[o + 1] = bucket; r[o + 2] = part; r[o + 3] = slot; r[o + 4] = first; r[o + 5] = count;
  }
  private pushAlpha(pipeline: number, bucket: number, part: number, slot: number, first: number, count: number, dist: number): void {
    if (this.alN === this.alDist.length) this.growAlpha();
    const o = this.alN * REC_INTS, r = this.alRec;
    r[o] = pipeline; r[o + 1] = bucket; r[o + 2] = part; r[o + 3] = slot; r[o + 4] = first; r[o + 5] = count;
    this.alDist[this.alN++] = dist;
  }

  /** Stable sort of the opaque records by key (insertion sort: a viewport holds a handful of objects), then the ordered tail. */
  private sortOpaque(): void {
    const n = this.opN, ord = this.opOrd, key = this.opKey;
    for (let i = 0; i < n; i++) {
      const k = key[i];
      let j = i - 1;
      while (j >= 0 && key[ord[j]] > k) { ord[j + 1] = ord[j]; j--; }
      ord[j + 1] = i;
    }
    if ((n + this.tailN) * REC_INTS > this.list.length) this.list = new Int32Array((n + this.tailN) * REC_INTS * 2);
    const src = this.opRec, dst = this.list;
    for (let i = 0; i < n; i++) { const from = ord[i] * REC_INTS, to = i * REC_INTS; for (let c = 0; c < REC_INTS; c++) dst[to + c] = src[from + c]; }
    const t = this.tailRec, base = n * REC_INTS;
    for (let i = 0, e = this.tailN * REC_INTS; i < e; i++) dst[base + i] = t[i];
  }

  /** Back to front by part distance (stable: equal distances keep insertion order). */
  private sortAlpha(): void {
    const n = this.alN, ord = this.alOrd, d = this.alDist;
    for (let i = 0; i < n; i++) {
      const k = d[i];
      let j = i - 1;
      while (j >= 0 && d[ord[j]] < k) { ord[j + 1] = ord[j]; j--; }
      ord[j + 1] = i;
    }
    const src = this.alRec, dst = this.alphaList;
    for (let i = 0; i < n; i++) { const from = ord[i] * REC_INTS, to = i * REC_INTS; for (let c = 0; c < REC_INTS; c++) dst[to + c] = src[from + c]; }
  }

  /** The records the last `render` submitted, as copies (tests): the opaque list (sorted, then the ordered tail) and the alpha list. */
  recordsForTest(): { opaque: Int32Array; alpha: Int32Array } {
    return { opaque: this.list.slice(0, (this.opN + this.tailN) * REC_INTS), alpha: this.alphaList.slice(0, this.alN * REC_INTS) };
  }
}

// ================================================================================================================ set

/** The viewports of one `Acgl2`: `create` builds one; `restore` / `dispose` follow the core. */
export class ViewportSet {
  private readonly all = new Set<Viewport>();
  constructor(private readonly host: () => ViewportHost | null) {}

  create(init: ViewportInit): Viewport {
    const h = this.host();
    if (!h) throw new Error('acgl2: attachDats first (and a non-zero dynamicParts)');
    if (!(init.rect.width > 0 && init.rect.height > 0)) throw new Error('acgl2: a viewport needs a rect with a positive width and height');
    const v = new Viewport(h, init);
    this.all.add(v);
    return v;
  }

  /** Remove a viewport made here: its objects are removed too. */
  destroy(v: Viewport): void {
    v.dispose();
    this.all.delete(v);
  }

  get count(): number { return this.all.size; }

  /** The viewport that holds the object handle `h`, or null (a world handle, or a dead one). */
  ownerOf(h: number): Viewport | null {
    for (const v of this.all) if (v.owns(h)) return v;
    return null;
  }

  /** The GL context was lost and restored. */
  contextLost(): void { for (const v of this.all) v.contextLost(); }
  dispose(): void { for (const v of this.all) v.dispose(); this.all.clear(); }
}
