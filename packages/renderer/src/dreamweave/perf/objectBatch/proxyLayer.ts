/**
 * Object batch (spike, `?objbatch=1`): the layer an eligible server-object part sits on while a BatchedMesh draws it.
 *
 * A "proxy" is the part's ordinary Mesh, left in the server object's tree so animation, degrade-level holders, the doorway
 * cull, picking and the matrix walk all keep working. While a BatchedMesh draws it, the proxy is moved OFF layer 0 onto this
 * layer, which the world camera does not render, so it is not drawn twice. Three things must still see it:
 *   - picking: `Raycaster.intersectObject` honours `layers`, so a raycaster that picks server objects enables this layer
 *     (ServerObjectManager.pickAtScreenPos does);
 *   - the sun shadow pass: three's caster renderer tests each caster's layers against the VIEWER camera, so the caster pass
 *     enables this layer on the camera for its draw (shadows/pass.ts drawCascade). The BatchedMesh itself casts no shadow;
 *   - a clone of the tree (the examine figure): Object3D.clone copies `layers`, so a clone resets them (cloneForExamine).
 * Nothing sits on this layer unless the batch is on, and the three call sites above skip their work unless `proxyLayerInUse()`.
 */
import type * as THREE from 'three';

/** Layer 0 is the world's. Nothing else in this tree uses layers 1-31 (grep `layers` in packages/renderer/src, 2026-12-05). */
export const OBJECT_BATCH_PROXY_LAYER = 5;
const PROXY_MASK = 1 << OBJECT_BATCH_PROXY_LAYER;

/** Let `raycaster` (or a camera) see proxies. Idempotent. */
export function enableProxyLayer(target: { layers: THREE.Layers }): void {
  target.layers.mask |= PROXY_MASK;
}

let users = 0;
/** A registry is alive (constructed, not disposed): parts may sit on the proxy layer. Callers outside the batch gate on `proxyLayerInUse`. */
export function acquireProxyLayer(): void { users++; }
export function releaseProxyLayer(): void { if (users > 0) users--; }
/** False with the flag off: every enable/restore of the layer elsewhere is skipped, so the off paths run no new code. */
export function proxyLayerInUse(): boolean { return users > 0; }

/** True when the object is on the proxy layer (and so is drawn by a batch, not by the camera). */
export function isProxy(o: THREE.Object3D): boolean {
  return (o.layers.mask & PROXY_MASK) !== 0;
}

/**
 * Put every proxy under `root` back on the world layer (a clone of a live tree, which carries the originals' layer mask).
 * Meshes that are not proxies are untouched.
 */
export function restoreProxyLayers(root: THREE.Object3D): void {
  root.traverse((o) => {
    if (o.layers.mask & PROXY_MASK) { o.layers.mask = (o.layers.mask & ~PROXY_MASK) | 1; }
  });
}

/** The mask a proxy mesh takes while batched: only the proxy layer. */
export const PROXY_ONLY_MASK = PROXY_MASK;
