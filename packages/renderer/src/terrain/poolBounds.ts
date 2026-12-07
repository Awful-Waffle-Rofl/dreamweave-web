import type * as THREE from 'three';

/**
 * Compute a pool geometry's bounding sphere (and, when `withBox`, its box) from its current position attribute.
 *
 * BaseTerrainPool and OverlayMergePool only ever change a mesh by building a whole new geometry (never an in-place edit of positions,
 * indices or draw ranges), and each adopts it through one place that ends here. A fresh BufferGeometry has null bounds, and three computes
 * the sphere lazily the first time it is needed (Frustum.intersectsObject, and the renderer's sort path even with culling off), so
 * this is NOT a correctness fix: a stale sphere cannot occur. It exists so the bounds a culling-on mesh is tested against are set when
 * the geometry is, inside the flush that builds it, and not inside the first draw. The box is read by no runtime code, so it is
 * computed only with culling on (the sweep tooling and the tests read it); with culling off the sphere is the only extra work, the
 * same pass three would run on the first draw.
 */
export function refreshPoolBounds(geom: THREE.BufferGeometry, withBox: boolean): void {
  geom.boundingBox = null;
  geom.boundingSphere = null;
  if (withBox) geom.computeBoundingBox();
  geom.computeBoundingSphere();
}
