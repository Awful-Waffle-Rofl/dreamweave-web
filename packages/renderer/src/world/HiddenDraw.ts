import * as THREE from 'three';
import { heldCopiesUnder, heldCopyGuidAt } from '../models/WieldedItemVisual.js';

/**
 * What PhysicsState Hidden (0x4000) does to the drawing of an object, as the retail client does it
 * (decomp build 11.4186, cited `Name @ addr`):
 *
 *  - A Hidden-only object is DRAWN. Nothing in the draw path reads 0x4000; it is frozen instead
 *    (`CPhysicsObj::UpdatePositionInternal @ 00512c30` skips `CPartArray::Update @ 00517db0` and the physics step).
 *  - `CPhysicsObj::set_hidden @ 00514c60` gives only its CHILDREN (the items it holds) the NoDraw state and
 *    `CPartArray::SetNoDrawInternal @ 00518300`; `set_parent @ 00515a90` does the same to a child attached to a Hidden
 *    parent, and `unset_parent @ 00513470` / `unparent_children @ 005134e0` / `set_hidden(0)` undo it.
 *    A child's own children are not touched.
 *  - NoDraw (`set_nodraw @ 0050fca0`) no-draws the object's OWN parts and does not reach children. three cannot do
 *    that part by part: a held copy hangs under its holder's part mesh, and `visible = false` on a node hides its
 *    descendants. A NoDraw object therefore still hides its whole root, held copies included (ServerObjectManager.applyVisibility).
 *
 * Here a held item is a copy of its mesh hung on the holder's part (`wielded_*`, WieldedItemVisual). A Hidden holder's
 * DIRECT copies are hidden with `visible = false` (an item held by one of them goes with it: a deviation, no state ACE
 * sends gives a Hidden holder a nested item) and flagged, because three's raycast does not look at `visible`.
 */

/** userData flag on a held copy that a Hidden holder hid. */
export const HELD_HIDDEN_BY_HOLDER_KEY = 'acHeldHiddenByHolder';
/** userData flag on an object root: this module has hidden (or is tracking) held copies of it. */
export const HIDDEN_DRAW_ACTIVE_KEY = 'acHiddenDrawActive';

const NO_COPIES: THREE.Object3D[] = [];

/** The held copies hung directly on `root`'s own parts: its children, not their children (heldCopyGuidAt names a parent copy). */
export function directHeldCopies(root: THREE.Object3D): THREE.Object3D[] {
  const all = heldCopiesUnder(root);
  if (all.length === 0) return NO_COPIES;
  return all.filter((c) => !heldCopyGuidAt(c.parent, root));
}

/**
 * Bring the held copies of one object in line with its Hidden bit: hidden while it is set, drawn again when it clears.
 * The clear is UNCONDITIONAL, as retail's: `set_hidden(0)` @ 00514c60 clears the NoDraw state and `SetNoDrawInternal(0)` of
 * every child whatever hid it (a copy a script's NoDraw hook had hidden is drawn again too). On a holder that was never
 * Hidden this module touches no copy.
 * Idempotent, two reads for an object that never was Hidden. Call it whenever the state, the copies or the frame change
 * (ServerObjectManager does, every frame): a copy attached while the holder is Hidden (set_parent @ 00515a90) is hidden
 * on the next call.
 */
export function syncHeldCopiesForHidden(root: THREE.Object3D, hidden: boolean): void {
  const ud = root.userData;
  const active = ud[HIDDEN_DRAW_ACTIVE_KEY] === true;
  if (!hidden && !active) return;
  if (typeof root.traverse !== 'function') return; // a bare stand-in node (a test double) holds no copies
  for (const c of directHeldCopies(root)) {
    if (hidden) {
      c.visible = false;
      c.userData[HELD_HIDDEN_BY_HOLDER_KEY] = true;
    } else {
      c.visible = true;
      delete c.userData[HELD_HIDDEN_BY_HOLDER_KEY];
    }
  }
  if (hidden) ud[HIDDEN_DRAW_ACTIVE_KEY] = true;
  else delete ud[HIDDEN_DRAW_ACTIVE_KEY];
}

/** Whether a raycast hit lies under a held copy a Hidden holder hid (retail's select pass cannot find a no-draw part: CPhysicsPart::Draw @ 0050d7a0). */
export function hitUnderHiddenCopy(hit: THREE.Object3D, root: THREE.Object3D): boolean {
  for (let n: THREE.Object3D | null = hit; n && n !== root; n = n.parent) {
    if (n.userData?.[HELD_HIDDEN_BY_HOLDER_KEY] === true) return true;
  }
  return false;
}

/** The first intersection (nearest first) that is not under a hidden held copy, or undefined. */
export function firstDrawnHit<T extends { object: THREE.Object3D }>(hits: readonly T[], root: THREE.Object3D): T | undefined {
  for (const h of hits) if (!hitUnderHiddenCopy(h.object, root)) return h;
  return undefined;
}
