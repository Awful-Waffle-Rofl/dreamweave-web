import type * as THREE from 'three';

/**
 * Recompute a pool geometry's bounding box and sphere from its current position attribute.
 *
 * Every write path of a terrain pool mesh calls this: BaseTerrainPool and OverlayMergePool only ever change a mesh by building a
 * whole new geometry (never an in-place edit of positions, indices or draw ranges), and each adopts it through one method that ends here.
 * A fresh BufferGeometry has no bounds and three would compute them lazily on first use, but a stale sphere would hide visible ground
 * once frustum culling is on, so the pools never rely on that: the bounds are set when the geometry is, and a test reads them
 * straight off the geometry.
 */
export function refreshPoolBounds(geom: THREE.BufferGeometry): void {
  geom.boundingBox = null;
  geom.boundingSphere = null;
  geom.computeBoundingBox();
  geom.computeBoundingSphere();
}
