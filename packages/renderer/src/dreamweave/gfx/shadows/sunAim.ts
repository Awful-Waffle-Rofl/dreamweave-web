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
 * - Only while the disc is shown. A hidden disc (outside its arc window) or the Always Daylight option (retail's light
 *   is then GetLighting(0.5) whatever the clock, the disc is not) leaves the retail light alone.
 * - Floor: while the disc is shown below the horizon the light never goes lower than min(retail, SUN_AIM_FLOOR_DEG),
 *   so faces keep a grazing light from the disc's side instead of being lit from below. At the start of the window
 *   that is retail's own elevation (0.9 deg); at its end retail is still a few degrees up, so the aim ramps back to
 *   retail over the last SUN_AIM_END_RAMP of the window (sunAimWeight) instead of stepping when the disc hides.
 * - Intensity and colour stay retail's. Only the direction changes.
 * - The aim is applied by a frame hook (installSunAim) registered right after the shadow phase and undone in its
 *   `after` (afters run in reverse, so after every later phase's). Lamps read their daylight gain from the retail
 *   light first (a brightness level, not a direction); the clouds' forward scatter, the water glint, the High mirror
 *   and the world draw see the disc. Outside an Enhanced frame (Classic, the portal-space renderer) the light is retail.
 */
import * as THREE from 'three';
import type { GfxFrameContext } from '../GfxPipeline.js';
import type { GfxRuntime } from '../runtime.js';
import { skyDetailTargets } from '../skydetail/targets.js';

/** The lowest elevation (degrees) the aimed light takes while retail's own light is at least this high. */
export const SUN_AIM_FLOOR_DEG = 2;
/** The fraction of a day over which the aim hands back to retail before the disc's arc window ends. */
export const SUN_AIM_END_RAMP = 0.02;

const D2R = Math.PI / 180;

/** The sun disc's textured mesh (skydetail's scan, cached per sky build), or null when the day group has none. */
export function findSunDisc(skyObjects: THREE.Object3D | null): THREE.Mesh | null {
  return skyDetailTargets(skyObjects).suns[0]?.mesh ?? null;
}

/** The mesh and every ancestor up to and including `root` are visible (SkyboxRenderer hides the pivot out of its window). */
export function shownUnder(mesh: THREE.Object3D, root: THREE.Object3D): boolean {
  for (let o: THREE.Object3D | null = mesh; o; o = o.parent) {
    if (!o.visible) return false;
    if (o === root) return true;
  }
  return false;
}

const _c = new THREE.Vector3();

/**
 * The unit direction from `viewer` to the centre of the disc mesh as drawn (its world matrix brought up to date
 * first). Written to `out`. False when the disc sits on the viewer.
 */
export function discDirection(mesh: THREE.Mesh, viewer: THREE.Vector3, out: THREE.Vector3): boolean {
  mesh.updateWorldMatrix(true, false);
  if (!mesh.geometry.boundingSphere) mesh.geometry.computeBoundingSphere();
  _c.copy(mesh.geometry.boundingSphere!.center).applyMatrix4(mesh.matrixWorld).sub(viewer);
  if (!(_c.lengthSq() > 0)) return false;
  out.copy(_c).normalize();
  return true;
}

/**
 * How much of the aim applies at `timeOfDay` for a disc whose arc window is `[begin, end]`: 1 inside it, easing to 0
 * over its last SUN_AIM_END_RAMP. A window of [0, 0] (always shown) is 1. Pure.
 */
export function sunAimWeight(timeOfDay: number, window: readonly [number, number] | undefined): number {
  if (!window) return 1;
  const end = window[1];
  if (!(end > window[0])) return 1;
  const x = Math.max(0, Math.min(1, (end - timeOfDay) / SUN_AIM_END_RAMP));
  return x * x * (3 - 2 * x);
}

/**
 * The aimed light direction (unit, toward the light; three axes x east, y up, z north) from retail's (unit) and the
 * shown disc's (unit). Elevation max(disc, min(retail, floor)); azimuth the disc's, or retail's when the disc is
 * straight overhead. Written to `out` (may alias either input). Pure.
 */
export function aimSunDirection(retail: THREE.Vector3, disc: THREE.Vector3, out: THREE.Vector3, floorDeg = SUN_AIM_FLOOR_DEG): THREE.Vector3 {
  const elOf = (v: THREE.Vector3): number => Math.asin(Math.max(-1, Math.min(1, v.y)));
  const floor = Math.min(elOf(retail), floorDeg * D2R);
  const el = Math.max(elOf(disc), floor);
  const az = Math.hypot(disc.x, disc.z) > 1e-6 ? Math.atan2(disc.x, disc.z) : Math.atan2(retail.x, retail.z);
  const c = Math.cos(el);
  return out.set(Math.sin(az) * c, Math.sin(el), Math.cos(az) * c);
}

/** `retail` moved `w` of the way to `aimed` (both unit), renormalized, into `out` (may alias either). Pure. */
export function blendAim(retail: THREE.Vector3, aimed: THREE.Vector3, w: number, out: THREE.Vector3): THREE.Vector3 {
  if (w >= 1) return out.copy(aimed);
  if (w <= 0) return out.copy(retail);
  return out.lerpVectors(retail, aimed, w).normalize();
}

const _viewer = new THREE.Vector3();
const _disc = new THREE.Vector3();

/**
 * This frame's aim for a retail (unit) sun direction: the fully aimed direction written to `aimed`, and the weight
 * it applies with (sunAimWeight; 0 = retail, `aimed` untouched). 0 in a sealed interior, under Always Daylight, with
 * no sun disc (no day group yet, the no-DAT fallback) or with the disc hidden.
 */
export function sunAimFor(ctx: Pick<GfxFrameContext, 'env' | 'camera'>, retail: THREE.Vector3, aimed: THREE.Vector3): number {
  const env = ctx.env;
  if (env.sealedInterior() || env.alwaysDaylight()) return 0;
  const root = env.skyObjects();
  const disc = findSunDisc(root);
  if (!disc || !root || !shownUnder(disc, root)) return 0;
  let pivot: THREE.Object3D = disc;
  while (pivot.parent && pivot.parent !== root) pivot = pivot.parent;
  const w = sunAimWeight(env.timeOfDay(), pivot.userData.skyArcWindow as readonly [number, number] | undefined);
  if (!(w > 0)) return 0;
  ctx.camera.updateMatrixWorld();
  _viewer.setFromMatrixPosition(ctx.camera.matrixWorld);
  if (!discDirection(disc, _viewer, _disc)) return 0;
  aimSunDirection(retail, _disc, aimed);
  return w;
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
