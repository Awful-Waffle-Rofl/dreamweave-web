import type * as THREE from 'three';
import { disposeObjectTree } from './MaterialOwnership.js';

/** What destroyDrawnTree runs for the object it destroys. */
export interface DrawnTreeRelease {
  /** Stop every script, ramp, spin, UV scroll and emitter the object owns (PhysicsScriptPlayer.stopForNode). */
  stop(anchor: THREE.Object3D): void;
  /** Take the subtree's Setup lights out of the light lists (ObjectLights.releaseObjectLightsIn). */
  releaseLights?(root: THREE.Object3D): void;
}

/**
 * FX.relog-leak - ~CPhysicsObj for a drawn tree we own outright: the local player's model. Its scripts and emitters are stopped, its Setup lights leave the light lists, it comes
 * off its parent, and its geometry and owned materials are freed (disposeObjectTree; shared MaterialFactory materials stay). The items it held are records on its object record
 * (models/HeldRecords), not nodes of this tree: the caller drops them (`dropHeldRecordsOf`) with the scripts of each.
 */
export function destroyDrawnTree(root: THREE.Object3D, hooks: DrawnTreeRelease): void {
  hooks.releaseLights?.(root);
  hooks.stop(root);
  root.parent?.remove(root);
  disposeObjectTree(root);
}
