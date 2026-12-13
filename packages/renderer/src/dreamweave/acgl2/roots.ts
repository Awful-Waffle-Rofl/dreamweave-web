import type * as THREE from 'three';
import type { Acgl2HeldStatics, Acgl2Roots } from './install.js';
import type { SkyLayersPorted } from './skySource.js';
import { STATIC_ANIM_KEY } from '../../world/StaticAnimationDriver.js';

/** What the world owns that acgl2 draws or three's sky pre-pass keeps (main.ts supplies each as a getter, so it is read fresh every frame). */
export interface Acgl2RootSources {
  /** The retail sky objects root and the optional group of its objects (both direct scene children). */
  skyObject(): THREE.Object3D;
  skyObjectsGroup(): THREE.Object3D | null;
  /** The Enhanced Veil's root in the scene (a plain Object3D, depthTest off), or null. */
  veil(): THREE.Object3D | null;
  /** The pivots of the retail sky objects, or null while three draws them (see Acgl2Roots.skyPivots). */
  skyPivots?(ported?: Readonly<SkyLayersPorted>): readonly THREE.Object3D[] | null;
  /** Whether the sky roots hold anything three would still draw once the retail pivots and the gradient are gone: the Veil, or a script emitter under a sky anchor (M6). Absent = unknown, three keeps its pre-pass. */
  skyThreeLeft?(): boolean;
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
    veil: src.veil,
    skyThreeLeft(veilAdopted?: boolean) {
      // The Veil: three's pre-pass draws it only while it is visible (its frame hook shows the root when it stands in for the dome); acgl2 draws it itself once the adopter has taken it.
      const veil = src.veil();
      if (veil && veil.visible && veilAdopted !== true) return true;
      const group = src.skyObjectsGroup();
      if (!group) return false;
      // A sky anchor (a script carrier: rain, snow, thunder) holds three's own emitters as children; the retail pivots are visited by acgl2.
      const kids = group.children;
      for (let i = 0; i < kids.length; i++) if (kids[i].userData.skyTracked === true && kids[i].children.length > 0) return true;
      return false;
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

/** The looping-static registry the three.js driver keeps (`StaticAnimationDriver.forEachRunning`). */
export interface RunningStatics {
  forEachRunning(visit: (node: THREE.Object3D, frozen: boolean) => void): void;
}

/**
 * The three.js part meshes of every looping static (`StaticAnimationDriver`) that acgl2 holds, for three's main pass to skip (A4.3). The root group is never
 * hidden (it carries the static's DAT lights and script emitters, and a hidden owner kills its object lights); only the Meshes under it. Whether a static is held is asked
 * by Setup id and scene position (`Acgl2HeldStatics.holds`) once per object and held-set version, not per frame. The three.js driver keeps stepping the hidden
 * statics (their hooks run on them): the cost of that second step is the price of not moving the hooks into acgl2.
 */
export function createAcgl2StaticDrawables(src: RunningStatics): (held: Acgl2HeldStatics, out: THREE.Object3D[]) => void {
  const verdict = new WeakMap<THREE.Object3D, { version: number; held: boolean }>();
  let curHeld: Acgl2HeldStatics | null = null;
  let curOut: THREE.Object3D[] | null = null;
  const visit = (node: THREE.Object3D): void => {
    const held = curHeld!;
    let v = verdict.get(node);
    if (!v) { v = { version: -1, held: false }; verdict.set(node, v); }
    if (v.version !== held.version) { v.version = held.version; v.held = held.holds(node.userData.setupId as number, node.position.x, node.position.y, node.position.z); }
    if (v.held) pushMeshes(node, curOut!);
  };
  return (held, out) => {
    curHeld = held; curOut = out;
    src.forEachRunning(visit);
    curHeld = null; curOut = null;
  };
}
