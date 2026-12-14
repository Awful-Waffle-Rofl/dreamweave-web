import type * as THREE from 'three';
import { buildAppearanceOverrides } from '@ac/world-geom/appearance.js';
import { setServerTranslucency } from '../../../models/ObjectTranslucency.js';
import { heldItemPlacement, type ItemVisualDesc } from '../../../models/WieldedItemVisual.js';

/**
 * The front door's held-item mesh kit: a held item built as a three mesh and hung on the select doll's figure part as `wielded_<ParentLocation>`.
 *
 * C1b-3d-3: this is the preview's own copy of what the world used to do. The world no longer builds any held mesh (a held item is an `ObjectRecord` on its holder's record,
 * `models/HeldRecords`, drawn by acgl2 from the item's own Setup), so these helpers have exactly one user, the preview kit (`./held`, `./figure`), and go with it when C11b ports the
 * preview onto acgl2. No records are filed here: the doll has no holder record.
 */

/** The SetupModelRenderer entry point the preview's item build drives. */
export interface WieldedMeshBuilder {
  createSetupMeshWithOverrides(
    setupId: number,
    placementKey?: number,
    partChanges?: Map<number, number>,
    perPartTextureOverrides?: Map<number, Map<number, number>>,
    paletteColors?: number[],
  ): THREE.Group | null;
}

/**
 * Build the held item's mesh: its setup at its own Placement (the ParentEvent's placement, else its CreateObject's, else Resting), with its ObjDesc applied as any other
 * object's (buildAppearanceOverrides), at its own scale and translucency. Null when the setup does not build.
 */
export function buildWieldedItemMesh(
  builder: WieldedMeshBuilder,
  visual: ItemVisualDesc,
  placement: number | undefined,
  loadPaletteColors: (paletteId: number) => number[] | null | undefined,
): THREE.Group | null {
  placement = heldItemPlacement(placement, visual);
  const ov = buildAppearanceOverrides(visual, loadPaletteColors);
  const mesh = builder.createSetupMeshWithOverrides(
    visual.setupId, placement, ov.partChanges, ov.perPartTextureOverrides, ov.paletteColors,
  );
  if (mesh && visual.objScale !== 1) mesh.scale.setScalar(visual.objScale);
  const translucency = visual.translucency ?? 0;
  if (mesh && translucency > 0) setServerTranslucency(mesh, translucency);
  return mesh;
}

/**
 * Hang a held item's mesh on its holder's part as `wielded_<ParentLocation>` (stamped with the item guid). Only an earlier copy of the SAME item is replaced, anywhere under
 * `root`. The holder's chain scale is divided back out of the copy (cancelHolderScale). Returns the copies removed.
 */
export function attachHeldChild(
  root: THREE.Object3D, part: THREE.Object3D, itemMesh: THREE.Object3D, parentLocation: number, wieldedGuid: number,
): THREE.Object3D[] {
  const prior: THREE.Object3D[] = [];
  root.traverse((o) => {
    if (o !== itemMesh && o.name?.startsWith('wielded_') && o.userData?.wieldedGuid === wieldedGuid) prior.push(o);
  });
  for (const o of prior) o.parent?.remove(o);
  itemMesh.name = `wielded_${parentLocation}`;
  itemMesh.userData.wieldedGuid = wieldedGuid;
  part.add(itemMesh);
  cancelHolderScale(root, part, itemMesh);
  return prior;
}

/**
 * CPhysicsObj::UpdateChild @ 00512d50 places a child at Frame::combine(holder part frame, holding frame): frames carry no scale, so neither the holding offset nor the child is
 * scaled by its holder; the child keeps its own scale. The copy hangs under the scaled part node, so the chain's scale is divided back out of the copy's local offset and scale.
 */
export function cancelHolderScale(root: THREE.Object3D, part: THREE.Object3D, itemMesh: THREE.Object3D): void {
  let sx = 1, sy = 1, sz = 1;
  for (let n: THREE.Object3D | null = part; n; n = n.parent) {
    sx *= n.scale.x; sy *= n.scale.y; sz *= n.scale.z;
    if (n === root) break;
  }
  if ((sx === 1 && sy === 1 && sz === 1) || !sx || !sy || !sz) return;
  itemMesh.position.set(itemMesh.position.x / sx, itemMesh.position.y / sy, itemMesh.position.z / sz);
  itemMesh.scale.set(itemMesh.scale.x / sx, itemMesh.scale.y / sy, itemMesh.scale.z / sz);
}

/** The guid of the held item whose copy `hit` belongs to, below `root` (innermost first), or 0 when `hit` is the holder's own part. */
export function heldCopyGuidAt(hit: THREE.Object3D | null | undefined, root: THREE.Object3D): number {
  for (let n = hit; n && n !== root; n = n.parent) {
    const guid = n.userData?.wieldedGuid;
    if (guid && n.name?.startsWith('wielded_')) return guid;
  }
  return 0;
}

/** The held copies (`wielded_*` meshes) anywhere under `root`, optionally of one item. */
export function heldCopiesUnder(root: THREE.Object3D, wieldedGuid?: number): THREE.Object3D[] {
  const out: THREE.Object3D[] = [];
  root.traverse((o) => {
    if (o === root || !o.name?.startsWith('wielded_') || !o.userData?.wieldedGuid) return;
    if (wieldedGuid === undefined || o.userData.wieldedGuid === wieldedGuid) out.push(o);
  });
  return out;
}

/**
 * The holder's scale changed by `ratio` (new / old ObjScale): its held copies keep their own size and holding offset (cancelHolderScale), so the outermost copies are rescaled by
 * 1 / ratio; nested ones ride on them.
 */
export function rescaleHeldCopiesForHolder(root: THREE.Object3D, ratio: number): void {
  if (!(ratio > 0) || ratio === 1) return;
  for (const o of heldCopiesUnder(root)) {
    if (heldCopyGuidAt(o.parent, root)) continue;
    o.position.divideScalar(ratio);
    o.scale.divideScalar(ratio);
  }
}
