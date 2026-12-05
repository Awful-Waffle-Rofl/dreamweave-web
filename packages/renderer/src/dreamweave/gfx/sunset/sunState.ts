/**
 * Enhanced sunset: where the sun is, from the disc's own arc, including the stretch after the disc has hidden.
 *
 * Retail turns the sun's pivot along begin/end angles only inside its arc window (t 0.16..0.94 on the sun) and
 * hides it outside; the pivot then keeps whatever angle it last had. So the elevation is never read from the
 * pivot's held rotation. It is worked out from the day fraction and the arc (the pivot's skyArcAngles tag), and
 * the arc is extended SUNSET_EXTRAPOLATE_T past either edge so the sun keeps sinking after the disc is hidden.
 * Inside the window the result is the drawn disc's own direction (sunAim's discDirection). Beyond the extension
 * the arc reads as down (elevation -90, arc false). The azimuth is the disc direction's horizontal part.
 */
import * as THREE from 'three';
import type { GfxWorldEnv } from '../env.js';
import { findSunDisc } from '../shadows/sunAim.js';

/** Day fraction past either window edge over which the arc is extrapolated; beyond it the arc reads as down. */
export const SUNSET_EXTRAPOLATE_T = 0.04;

const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;

export interface SunsetSun {
  /** Degrees above the horizon (-90 with no arc). */
  elevationDeg: number;
  /** Unit horizontal direction toward the sun (y 0); the last good one while the sun is straight overhead. */
  readonly azimuth: THREE.Vector3;
  /** There is a sun arc to read (not sealed, not Always Daylight, a sun disc with a real arc, t within reach). */
  arc: boolean;
  /** t is outside the disc's arc window (the disc is hidden and the angle is extrapolated). */
  extrapolated: boolean;
}

export function createSunsetSun(): SunsetSun {
  return { elevationDeg: -90, azimuth: new THREE.Vector3(0, 0, 1), arc: false, extrapolated: false };
}

/** Unclamped lerp of the arc angle; null past SUNSET_EXTRAPOLATE_T beyond the window, or for a window or angles that are not an arc. */
export function sunArcAngle(t: number, window: readonly [number, number], angles: readonly [number, number]): number | null {
  const bt = window[0];
  const et = window[1];
  if (!(et > bt)) return null;
  if (angles[0] === 0 && angles[1] === 0) return null;
  if (t < bt - SUNSET_EXTRAPOLATE_T || t > et + SUNSET_EXTRAPOLATE_T) return null;
  const p = (t - bt) / (et - bt);
  return angles[0] + (angles[1] - angles[0]) * p;
}

const _inv = new THREE.Matrix4();
const _rel = new THREE.Matrix4();
const _local = new THREE.Matrix4();
const _world = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _c = new THREE.Vector3();

/**
 * Direction from `viewer` to the disc's bounding-sphere centre with the pivot at `angleDeg` about its z, using the pivot's position and scale and its current parent and child transforms. Refreshes the matrixWorld caches of the whole chain but changes no transform.
 */
export function sunArcDirection(pivot: THREE.Object3D, disc: THREE.Mesh, angleDeg: number, viewer: THREE.Vector3, out: THREE.Vector3): boolean {
  pivot.updateWorldMatrix(true, false);
  disc.updateWorldMatrix(true, false);
  _rel.multiplyMatrices(_inv.copy(pivot.matrixWorld).invert(), disc.matrixWorld);
  _local.compose(pivot.position, _q.setFromEuler(_e.set(0, 0, angleDeg * D2R)), pivot.scale);
  _world.copy(pivot.parent ? pivot.parent.matrixWorld : _inv.identity()).multiply(_local).multiply(_rel);
  if (!disc.geometry.boundingSphere) disc.geometry.computeBoundingSphere();
  _c.copy(disc.geometry.boundingSphere!.center).applyMatrix4(_world).sub(viewer);
  if (!(_c.lengthSq() > 0)) return false;
  out.copy(_c).normalize();
  return true;
}

const _dir = new THREE.Vector3();

/**
 * The sun for this frame, written to `out`. No arc (arc false, elevation -90) when sealed, under Always Daylight,
 * with no sun disc, no arc tags, or t beyond the extrapolation reach.
 */
export function sunsetSun(env: Pick<GfxWorldEnv, 'sealedInterior' | 'alwaysDaylight' | 'skyObjects' | 'timeOfDay'>, viewer: THREE.Vector3, out: SunsetSun): SunsetSun {
  out.arc = false;
  out.extrapolated = false;
  out.elevationDeg = -90;
  if (env.sealedInterior() || env.alwaysDaylight()) return out;
  const root = env.skyObjects();
  const disc = findSunDisc(root);
  if (!disc || !root) return out;
  let pivot: THREE.Object3D = disc;
  while (pivot.parent && pivot.parent !== root) pivot = pivot.parent;
  const window = pivot.userData.skyArcWindow as readonly [number, number] | undefined;
  const angles = pivot.userData.skyArcAngles as readonly [number, number] | undefined;
  if (!window || !angles) return out;
  const t = env.timeOfDay();
  const angle = sunArcAngle(t, window, angles);
  if (angle === null) return out;
  if (!sunArcDirection(pivot, disc, angle, viewer, _dir)) return out;
  out.arc = true;
  out.extrapolated = t < window[0] || t > window[1];
  out.elevationDeg = Math.asin(Math.max(-1, Math.min(1, _dir.y))) * R2D;
  const h = Math.hypot(_dir.x, _dir.z);
  if (h > 1e-6) out.azimuth.set(_dir.x / h, 0, _dir.z / h);
  return out;
}
