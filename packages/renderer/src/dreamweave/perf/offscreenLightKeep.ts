/**
 * DreamWeave perf (dreamweave/perf/offscreenObjects.ts): the server-object roots whose light lives OUTSIDE their own subtree,
 * which the off-screen skip must never hide (its subtree scan cannot see them):
 *   - a LightingOn object's lights hang under an ObjectLightCarrier parented to the SCENE (effects/ObjectLights.ts), which
 *     follows the root's visibility;
 *   - a glowing wielded weapon's light is a WorldLight the lights phase offers while the holder is drawn
 *     (dreamweave/gfx/lights/weaponLights.ts).
 * Both consumers also treat a root suppressed for the draw as drawn, so this keep is the first guard, not the only one.
 */
import type * as THREE from 'three';
import { objectLightCarrierOf } from '../../effects/ObjectLights.js';
import { isWeaponGlowHolder } from '../gfx/lights/weaponLights.js';

export function offscreenHoldsLight(root: THREE.Object3D): boolean {
  return objectLightCarrierOf(root) !== undefined || isWeaponGlowHolder(root);
}
