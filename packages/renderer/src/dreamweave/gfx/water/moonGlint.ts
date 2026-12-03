/**
 * Enhanced water, Medium and High: the moon glint's per-frame inputs (owner ruling 2026-12-03, "moon sparkle").
 *
 * The moons are retail sky objects (SkyboxRenderer pivots tagged `skyGfxId`: Moon A 0x01001f67, Moon B 0x01001f6a), so
 * they exist whether or not the `skydetail` effect is on; skydetail only rebakes their disc texture and scales each disc
 * about its own centroid, which leaves the direction unchanged. They are found with skydetail's cached scan
 * (skyDetailTargets: one scan per sky build, no allocation after it), and each disc's direction is taken the way the High
 * sun aim takes the sun's (shadows/sunAim.ts discDirection: the centre of the disc as drawn, seen from the camera).
 *
 * A moon's glint colour is WATER_MOON_GLINT_SCALE times its disc's opacity (1 - the retail translucency), faded in over
 * WATER_MOON_GLINT_FADE_Y of elevation like the sun glint. It is 0 when the moon is not shown (outside its arc window,
 * or its pivot hidden), when there is no sky group, indoors, or in a sealed interior. The renderer exposes no moon phase,
 * so none is used.
 */
import * as THREE from 'three';
import { skyDetailTargets } from '../skydetail/index.js';
import { discDirection, shownUnder } from '../shadows/sunAim.js';
import { WATER_MOON_GLINT_FADE_Y, WATER_MOON_GLINT_SCALE } from './constants.js';

/** Moon A, then Moon B: the uniform slots 0 and 1. */
export const WATER_MOON_GFX_IDS: readonly [number, number] = Object.freeze([0x01001f67, 0x01001f6a]) as readonly [number, number];

/** What the writer reads (structural, so tests pass plain objects). */
export interface WaterMoonInputs {
  /** env.skyObjects(): the sky-object group, or null before the sky exists. */
  readonly skyObjects: THREE.Object3D | null;
  /** The viewer is indoors or in a sealed interior: no glint. */
  readonly indoors: boolean;
  /** The camera's world position. */
  readonly cameraX: number;
  readonly cameraY: number;
  readonly cameraZ: number;
}

/** The four moon uniform objects. */
export interface WaterMoonUniforms {
  dwWaMoonDir0: { value: THREE.Vector3 };
  dwWaMoon0: { value: THREE.Vector3 };
  dwWaMoonDir1: { value: THREE.Vector3 };
  dwWaMoon1: { value: THREE.Vector3 };
}

const _viewer = new THREE.Vector3();
const _dir = new THREE.Vector3();

/** The disc's opacity, 0..1 (its first material's; the retail sky object material carries 1 - translucency). */
function discOpacity(mesh: THREE.Mesh): number {
  const m = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
  const o = m ? m.opacity : 0;
  return o > 0 ? (o < 1 ? o : 1) : 0;
}

/** The glint factor of a moon at direction-y `y` (0 at or below the horizon, 1 from WATER_MOON_GLINT_FADE_Y up). Pure. */
export function moonGlintFade(y: number): number {
  const f = y / WATER_MOON_GLINT_FADE_Y;
  return f > 0 ? (f < 1 ? f : 1) : 0;
}

/** Write both moons' direction and glint colour. Allocates nothing after the sky group's first scan. */
export function writeWaterMoonUniforms(inp: WaterMoonInputs, u: Readonly<WaterMoonUniforms>): void {
  u.dwWaMoon0.value.set(0, 0, 0);
  u.dwWaMoon1.value.set(0, 0, 0);
  const root = inp.skyObjects;
  if (!root || inp.indoors) return;
  const moons = skyDetailTargets(root).moons;
  if (moons.length === 0) return;
  _viewer.set(inp.cameraX, inp.cameraY, inp.cameraZ);
  for (let i = 0; i < moons.length; i++) {
    const moon = moons[i];
    const slot = moon.gfxId === WATER_MOON_GFX_IDS[0] ? 0 : moon.gfxId === WATER_MOON_GFX_IDS[1] ? 1 : -1;
    if (slot < 0) continue;
    const disc = moon.disc;
    if (!shownUnder(disc, root)) continue;
    if (!discDirection(disc, _viewer, _dir)) continue;
    const k = WATER_MOON_GLINT_SCALE * moonGlintFade(_dir.y) * discOpacity(disc);
    if (!(k > 0)) continue;
    const dir = slot === 0 ? u.dwWaMoonDir0 : u.dwWaMoonDir1;
    const col = slot === 0 ? u.dwWaMoon0 : u.dwWaMoon1;
    dir.value.copy(_dir);
    col.value.set(k, k, k);
  }
}
