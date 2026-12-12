import type * as THREE from 'three';
import type { Acgl2Roots } from './install.js';

/** What the world owns that acgl2 draws or three's sky pre-pass keeps (main.ts supplies each as a getter, so it is read fresh every frame). */
export interface Acgl2RootSources {
  /** The retail sky objects root and the optional group of its objects (both direct scene children). */
  skyObject(): THREE.Object3D;
  skyObjectsGroup(): THREE.Object3D | null;
  /** The Enhanced Veil's root in the scene (a plain Object3D, depthTest off), or null. */
  veil(): THREE.Object3D | null;
  /** Append every terrain pool mesh (base, then overlays) to `out`. */
  appendTerrainMeshes(out: THREE.Object3D[]): void;
  /** The pooled building meshes. */
  buildingMeshes(): Iterable<THREE.Object3D>;
  /** The pooled scenery and statics meshes and the portal punch groups main.ts tracks. */
  portedMeshes(): Iterable<THREE.Object3D>;
}

/**
 * The two root lists the host frame needs, in reused arrays (valid until the next call, which is how the frame reads them):
 *   sky:    drawn alone by the pre-pass. The cloud-detail and sky-detail layers work in place on the retail sky meshes, so they are
 *           under `skyObject` / `skyObjectsGroup`; the Veil is its own scene child and is listed here.
 *   ported: hidden from three's main pass because acgl2 draws them: terrain, building, scenery and statics pools and the punch groups.
 *           A DOORWAY QUERY note: the punch group's occlusion-query proxy (doorwayRectCull) cannot run while the group is hidden, so
 *           the query rule is inactive while acgl2 draws; acgl2 draws every punch.
 */
export function createAcgl2Roots(src: Acgl2RootSources): Acgl2Roots {
  const sky: THREE.Object3D[] = [];
  const ported: THREE.Object3D[] = [];
  return {
    sky() {
      sky.length = 0;
      sky.push(src.skyObject());
      const group = src.skyObjectsGroup();
      if (group) sky.push(group);
      const veil = src.veil();
      if (veil) sky.push(veil);
      return sky;
    },
    ported() {
      ported.length = 0;
      src.appendTerrainMeshes(ported);
      for (const m of src.buildingMeshes()) ported.push(m);
      for (const m of src.portedMeshes()) ported.push(m);
      return ported;
    },
  };
}
