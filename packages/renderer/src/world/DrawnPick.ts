import type * as THREE from 'three';

/**
 * Picking that tests only what is drawn.
 *
 * three's `Raycaster.intersectObject(root, true)` never reads `visible`: it raycasts every node of the tree, and a node
 * under a hidden ancestor too. Under each server-object part node, `DegradeLod` keeps the part's base GfxObj mesh HIDDEN
 * next to the `lod_<n>` mesh it draws (a head part's base 0x01000054, 35 vertices, beside its drawn level 0x01001788, 49
 * vertices), and a Hidden holder's held copies are hidden, so the stock raycast hit meshes nothing draws: an NPC's head and
 * limbs were pickable up to about 7.5 cm beyond what is drawn, and a few rays found an object where nothing is drawn.
 *
 * Retail tests only the drawn mesh: RenderDeviceD3D::DrawMesh @ 005a0860 hands the drawn CGfxObj to
 * Render::GfxObjUnderSelectionRay @ 0054c740, and CPhysicsPart::Draw @ 0050d7a0 (the select pass) is never reached for a
 * part the object no-drew.
 *
 * `intersectDrawn` is `intersectObject(root, true)` with one change: a node that is not `visible` is skipped together with
 * its whole subtree, so a mesh is tested only when it and every ancestor up to `root` are visible. Layers, the `raycast`
 * propagation stop, the result order (nearest first, stable) and the result objects are three's own. Cheaper than stock
 * too: a hidden subtree costs one flag read instead of a bounding-sphere test per mesh.
 *
 * Used by the PICKING raycasts only (ServerObjectManager.pickAtScreenPos and PickOcclusion's own-model find). The camera
 * boom and the dungeon / outdoor collision rays keep three's stock raycast: they test geometry, not what is drawn.
 */

/** Calls made (tests: how many roots a pick actually raycast). */
export const drawnPickStats = { calls: 0 };

const ascSort = (a: THREE.Intersection, b: THREE.Intersection): number => a.distance - b.distance;

function walk(o: THREE.Object3D, raycaster: THREE.Raycaster, out: THREE.Intersection[]): void {
  if (!o.visible) return;
  if (o.layers.test(raycaster.layers)) {
    // three's own `intersect`: a raycast that returns exactly false stops the descent.
    if ((o.raycast(raycaster, out) as unknown) === false) return;
  }
  const ch = o.children;
  for (let i = 0, n = ch.length; i < n; i++) walk(ch[i], raycaster, out);
}

/**
 * The hits of `raycaster` on the DRAWN meshes of `root`'s tree, nearest first. Pass `out` (cleared here) to reuse one
 * array across roots; the same array is returned.
 */
export function intersectDrawn(raycaster: THREE.Raycaster, root: THREE.Object3D, out: THREE.Intersection[] = []): THREE.Intersection[] {
  drawnPickStats.calls++;
  out.length = 0;
  walk(root, raycaster, out);
  if (out.length > 1) out.sort(ascSort);
  return out;
}
