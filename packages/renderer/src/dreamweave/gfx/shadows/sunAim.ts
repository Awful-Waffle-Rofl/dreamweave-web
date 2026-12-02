/**
 * Enhanced Graphics, High: the sun light aims at the visible sun disc (owner ruling 2026-12-02, option B).
 *
 * Retail drives two separate things from the day group: the sun light (SkyTimeOfDay dir_heading / dir_pitch) and the
 * disc (the sky object 0x01001348, turned along its begin/end angle arc). Both move in the east-west plane, but the
 * light stands up to about 20 degrees higher than the disc (Sunny at t=0.70: light 62.8, disc 42.9 seen from
 * Holtburg), and between t=0.55 and 0.61 the disc is already west of the zenith while the light is still east.
 * With the shadows effect on, the world sun light (shading and shadows together) points at the disc instead.
 *
 * - The direction is the disc's own: the centre of its mesh as drawn this frame, seen from the camera. That includes
 *   the viewer-height effect (the sky object's origin sits at ground level, so a raised viewer sees it lower).
 * - Floor: the light never goes lower than min(retail elevation, SUN_AIM_FLOOR_DEG). While the disc is below that,
 *   faces keep a grazing light from the disc's side instead of being lit from below the horizon; when retail itself
 *   is lower (night), retail's elevation wins, so the aim meets retail continuously at both ends of the arc window.
 *   Outside the window (the disc hidden) the azimuth is retail's.
 * - Intensity and colour stay retail's. Only the direction changes.
 * - The aim is applied by a frame hook (installSunAim) registered right after the shadow phase and undone in its
 *   `after` (afters run in reverse, so after every later phase's). Lamps read their daylight gain from the retail
 *   light first (a brightness level, not a direction); the clouds' forward scatter, the water glint, the High mirror
 *   and the world draw see the disc. Outside an Enhanced frame (Classic, the portal-space renderer) the light is retail.
 */
import * as THREE from 'three';
import type { GfxFrameContext } from '../GfxPipeline.js';
import type { GfxRuntime } from '../runtime.js';
import { SUN_GFX_ID } from '../skydetail/index.js';

/** The lowest elevation (degrees) the aimed light takes while retail's own light is at least this high. */
export const SUN_AIM_FLOOR_DEG = 2;

const D2R = Math.PI / 180;

/** The sun disc's pivot under the sky group (SkyboxRenderer tags it `skyGfxId`), or null when the day group has none. */
export function findSunDisc(skyObjects: THREE.Object3D | null): THREE.Object3D | null {
  if (!skyObjects) return null;
  for (const c of skyObjects.children) if (c.userData?.skyGfxId === SUN_GFX_ID) return c;
  return null;
}

const _c = new THREE.Vector3();

/**
 * The unit direction from `viewer` to the centre of the disc's first mesh as drawn (its world matrix brought up to
 * date first). Written to `out`. False when the disc has no mesh or sits on the viewer.
 */
export function discDirection(disc: THREE.Object3D, viewer: THREE.Vector3, out: THREE.Vector3): boolean {
  let mesh: THREE.Mesh | null = null;
  disc.traverse((o) => { if (!mesh && (o as THREE.Mesh).isMesh) mesh = o as THREE.Mesh; });
  if (!mesh) return false;
  const m = mesh as THREE.Mesh;
  m.updateWorldMatrix(true, false);
  if (!m.geometry.boundingSphere) m.geometry.computeBoundingSphere();
  _c.copy(m.geometry.boundingSphere!.center).applyMatrix4(m.matrixWorld).sub(viewer);
  if (!(_c.lengthSq() > 0)) return false;
  out.copy(_c).normalize();
  return true;
}

/**
 * The aimed light direction (unit, toward the light; three axes x east, y up, z north) from retail's (unit) and the
 * disc's (unit, or null while the disc is hidden). Elevation max(disc, min(retail, floor)); azimuth the disc's, or
 * retail's when the disc is hidden or straight overhead. Written to `out` (may alias either input). Pure.
 */
export function aimSunDirection(retail: THREE.Vector3, disc: THREE.Vector3 | null, out: THREE.Vector3, floorDeg = SUN_AIM_FLOOR_DEG): THREE.Vector3 {
  const elOf = (v: THREE.Vector3): number => Math.asin(Math.max(-1, Math.min(1, v.y)));
  const floor = Math.min(elOf(retail), floorDeg * D2R);
  const discEl = disc ? elOf(disc) : -Infinity;
  const el = Math.max(discEl, floor);
  const useDiscAz = disc !== null && Math.hypot(disc.x, disc.z) > 1e-6;
  const az = useDiscAz ? Math.atan2(disc!.x, disc!.z) : Math.atan2(retail.x, retail.z);
  const c = Math.cos(el);
  return out.set(Math.sin(az) * c, Math.sin(el), Math.cos(az) * c);
}

const _viewer = new THREE.Vector3();
const _disc = new THREE.Vector3();

/**
 * This frame's aimed direction for a retail (unit) sun direction, written to `out`. False (out untouched) when the
 * aim does not apply: a sealed interior, or a sky with no sun disc (no day group yet, the no-DAT fallback).
 */
export function sunAimFor(ctx: Pick<GfxFrameContext, 'env' | 'camera'>, retail: THREE.Vector3, out: THREE.Vector3): boolean {
  if (ctx.env.sealedInterior()) return false;
  const disc = findSunDisc(ctx.env.skyObjects());
  if (!disc) return false;
  ctx.camera.updateMatrixWorld();
  _viewer.setFromMatrixPosition(ctx.camera.matrixWorld);
  const shown = disc.visible && discDirection(disc, _viewer, _disc);
  aimSunDirection(retail, shown ? _disc : null, out);
  return true;
}

/** What the aim hook needs from the shadow phase: this frame's decision and direction. */
export interface SunAimSource {
  /** Runs the frame's gate (idempotent by frame) and returns the aimed direction, or null when the aim is off. */
  aimed(ctx: GfxFrameContext): THREE.Vector3 | null;
}

/**
 * The world-draw half: point the sun light along the aimed direction just before the draw (same distance from its
 * target), and put back exactly the position it had afterwards.
 */
export class SunAimHook {
  private light: THREE.DirectionalLight | null = null;
  private readonly saved = new THREE.Vector3();
  private readonly offset = new THREE.Vector3();
  /** How many frames were aimed (tests, debug). */
  aimedFrames = 0;

  constructor(private readonly source: SunAimSource) {}

  before(ctx: GfxFrameContext): void {
    this.restore();
    const sun = ctx.env.sun();
    if (!sun) return;
    const dir = this.source.aimed(ctx);
    if (!dir) return;
    this.offset.subVectors(sun.position, sun.target.position);
    const len = this.offset.length();
    if (!(len > 0)) return;
    this.light = sun;
    this.saved.copy(sun.position);
    sun.position.copy(sun.target.position).addScaledVector(dir, len);
    sun.updateMatrixWorld();
    this.aimedFrames++;
  }

  after(): void { this.restore(); }

  private restore(): void {
    const l = this.light;
    if (!l) return;
    this.light = null;
    l.position.copy(this.saved);
    l.updateMatrixWorld();
  }
}

/** The frame-hook id. */
export const SUN_AIM_HOOK_ID = 'sunAim';

/** The debug switch name (`__ac.gfxDebug.set('sunAim', false)`: High with retail's light direction, shading and shadows both). */
export const SUN_AIM_DEBUG_SWITCH = 'sunAim';

/** Wire the hook for `source` on `rt` (installSunAim does this with the shadow phase installShadows made). */
export function addSunAimHook(rt: Pick<GfxRuntime, 'pipeline'>, source: SunAimSource): SunAimHook {
  const hook = new SunAimHook(source);
  rt.pipeline.addFrameHook({ id: SUN_AIM_HOOK_ID, before: (ctx) => hook.before(ctx), after: () => hook.after() });
  return hook;
}
