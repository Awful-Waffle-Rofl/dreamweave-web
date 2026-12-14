/**
 * DreamWeave perf (dreamweave/perf/offscreenObjects.ts): the server-object roots whose light lives OUTSIDE their own subtree,
 * which the off-screen skip must never hide (its subtree scan cannot see them): a LightingOn object's lights hang under an
 * ObjectLightCarrier parented to the SCENE (effects/ObjectLights.ts), which follows the root's visibility.
 * The consumer also treats a root suppressed for the draw as drawn, so this keep is the first guard, not the only one.
 */
import type * as THREE from 'three';
import { objectLightCarrierOf } from '../../effects/ObjectLights.js';

export function offscreenHoldsLight(root: THREE.Object3D): boolean {
  return objectLightCarrierOf(root) !== undefined;
}
