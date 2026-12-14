import * as THREE from 'three';
import { CELL_LIGHTING_KEY, setCellLighting } from './RetailLighting.js';
import { disposeObjectTree } from './MaterialOwnership.js';

/**
 * In-place part transplant for a live setup Group (three; deleted with the world mesh build in C1b-3e). Moved unchanged from
 * AppearanceOverrides.ts (C1b-2a), whose three-free ObjDesc derivation now lives in @ac/world-geom (appearance.ts).
 *
 * BUG.own-objdescevent-dropped - the local player's own ObjDescEvent needs an in-place part transplant so the live player Group (animation bindings,
 * wielded attachments, collision references) survives the appearance rebuild.
 */

const PART_NAME_RE = /^part_\d+$/;

/**
 * The replaced parts' GPU resources, by the ownership rule (MaterialOwnership.
 * disposeObjectTree): geometry and owned material copies go, a shared
 * MaterialFactory material stays — every other object drawing that surface
 * still uses it (PERF.override-material-share made palette-swapped materials
 * shared; this disposed them, and cached plain ones, outright).
 */
function disposeSubtree(root: THREE.Object3D): void {
  disposeObjectTree(root);
}

/** A held item (or the debug attach) hung on a part, not the part's own geometry. */
function isPartAttachment(o: THREE.Object3D): boolean {
  return o.name.startsWith('wielded_') || o.name === 'acDebug_attached';
}

/**
 * Replace a live setup Group's `part_N` children with freshly built ones,
 * in place — the Group identity (scene membership, world transform, name,
 * external references) is preserved.
 *
 * Per part:
 *  - the old part's animated pose (position/quaternion) is copied onto the
 *    new part so the current animation frame doesn't visibly pop — the next
 *    AnimatedEntity.update() overwrites it anyway;
 *  - `wielded_*` attachment children (weapons/shields parented to hand/bone
 *    parts by attachWieldedToPlayer) are re-parented onto the new part with
 *    their local transforms intact BEFORE the old part is disposed;
 *  - the old part's own meshes are removed from the group and disposed.
 *
 * Parts present only in the new build are added; old parts with no new
 * counterpart (a part that failed to build) are removed and disposed.
 *
 * FX.player-transplant-kills-part-emitters — the new parts join the
 * group's current draw pass (setCellLighting, forced: the group's flag is
 * unchanged), and the replaced `[old, new]` part pairs are returned so the
 * caller hands them to PhysicsScriptPlayer.transferParts (the emitters, UV
 * scroll and script values the old parts carried).
 */
export function transplantPartChildren(group: THREE.Object3D, newParts: THREE.Object3D): Array<[THREE.Object3D, THREE.Object3D]> {
  const pairs: Array<[THREE.Object3D, THREE.Object3D]> = [];
  const oldByName = new Map<string, THREE.Object3D>();
  for (const child of group.children) {
    if (PART_NAME_RE.test(child.name)) oldByName.set(child.name, child);
  }

  // newParts.children mutates as we re-parent — snapshot first.
  for (const np of [...newParts.children]) {
    if (!PART_NAME_RE.test(np.name)) continue;
    const old = oldByName.get(np.name);
    if (old) {
      np.position.copy(old.position);
      np.quaternion.copy(old.quaternion);
      // Rescue attachments before disposing the old part. add() re-parents
      // and keeps the child's local transform, which is exactly right — the
      // holdingLocation frame is expressed in part-local space.
      for (const att of [...old.children]) {
        if (isPartAttachment(att)) np.add(att);
      }
      oldByName.delete(np.name);
      group.remove(old);
      disposeSubtree(old);
      pairs.push([old, np]);
    }
    group.add(np);
  }

  // Parts with no replacement in the new build. A setup's part count never
  // changes, so an absent part is one whose streamed files were not resident
  // when the rebuild ran. One that still holds an item (a wielded weapon on
  // the hand) stays until a rebuild brings its replacement, which rescues the
  // item above: disposing it took the item with it (a wand wielded at login
  // vanished on a cold streamed start, playwebac.com 2026-10-08).
  for (const old of oldByName.values()) {
    if (old.children.some(isPartAttachment)) continue;
    group.remove(old);
    disposeSubtree(old);
  }

  // CORE.17.q.b — the parts draw in the pass the object's cell decides.
  const inCell = group.userData[CELL_LIGHTING_KEY] as boolean | undefined;
  if (inCell !== undefined) setCellLighting(group, inCell, true);
  return pairs;
}
