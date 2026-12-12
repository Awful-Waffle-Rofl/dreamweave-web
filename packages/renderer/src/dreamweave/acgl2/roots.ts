import type * as THREE from 'three';
import type { Acgl2Roots } from './install.js';
import { STATIC_ANIM_KEY } from '../../world/StaticAnimationDriver.js';

/** What the world owns that acgl2 draws or three's sky pre-pass keeps (main.ts supplies each as a getter, so it is read fresh every frame). */
export interface Acgl2RootSources {
  /** The retail sky objects root and the optional group of its objects (both direct scene children). */
  skyObject(): THREE.Object3D;
  skyObjectsGroup(): THREE.Object3D | null;
  /** The Enhanced Veil's root in the scene (a plain Object3D, depthTest off), or null. */
  veil(): THREE.Object3D | null;
  /** The pivots of the retail sky objects, or null while three draws them (see Acgl2Roots.skyPivots). */
  skyPivots?(): readonly THREE.Object3D[] | null;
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
    skyPivots: src.skyPivots,
    ported() {
      ported.length = 0;
      src.appendTerrainMeshes(ported);
      for (const m of src.buildingMeshes()) ported.push(m);
      for (const m of src.portedMeshes()) ported.push(m);
      return ported;
    },
  };
}

/** Where the three.js drawable of an env cell lives: a surface cell by (blockKey, cell index) and a dungeon cell group by its full id. */
export interface Acgl2CellDrawableSources {
  surface(blockKey: number, index: number): THREE.Object3D | undefined;
  dungeon(cellId: number): THREE.Object3D | undefined;
  /** Whether acgl2 holds the cell (the feed hub took its load): a cell it refused stays on three. Absent: every drawn cell counts. */
  holds?(cellId: number): boolean;
}

/** Push every visible Mesh under `o` (the object itself included). Lights are not Meshes, so a DAT light riding the subtree is left alone. */
function pushMeshes(o: THREE.Object3D, out: THREE.Object3D[]): void {
  if ((o as THREE.Mesh).isMesh) { if (o.visible) out.push(o); return; }
  for (let k = 0; k < o.children.length; k++) pushMeshes(o.children[k], out);
}

/**
 * The three.js drawables of the cells acgl2 drew, for the three main pass to skip: only what acgl2 FILED (never a whole cell group).
 *   - the direct-child meshes of the cell group: the baked cell geometry (`userData.cellGeometry`) and the `envfurninst` instanced furniture pools (the
 *     non-animated stabs; an animated stab is never in a pool);
 *   - the meshes inside a per-object stab group (a non-animated stab the instancer had no model for), found by walking it, because the group itself carries
 *     the stab's DAT lights. A group tagged with a default animation is NOT touched: acgl2 does not file animated stabs, three keeps drawing them.
 * Anchors (lights, script emitters) and animated stabs are left visible. A cell with no group, or one acgl2 does not hold (`holds`), contributes nothing.
 */
export function createAcgl2CellDrawables(src: Acgl2CellDrawableSources): (frame: { readonly drawn: { readonly ids: ArrayLike<number>; readonly count: number } }, out: THREE.Object3D[]) => void {
  return (frame, out) => {
    const { ids, count } = frame.drawn;
    for (let i = 0; i < count; i++) {
      const id = ids[i];
      if (src.holds && !src.holds(id)) continue;
      const group = src.dungeon(id) ?? src.surface(id >>> 16, id & 0xffff);
      if (!group) continue;
      const kids = group.children;
      for (let k = 0; k < kids.length; k++) {
        const c = kids[k];
        if ((c as THREE.Mesh).isMesh) { if (c.visible) out.push(c); }
        else if ((c as THREE.Group).isGroup && !c.userData[STATIC_ANIM_KEY]) pushMeshes(c, out);
      }
    }
  };
}
