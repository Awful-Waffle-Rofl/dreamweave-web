import * as THREE from 'three';
import { hasElidedParts } from './ElidedParts.js';
import { linkedRecord } from './PartRecordLink.js';

/**
 * DECOMP.transparent-tween-clobbers - an object's translucency, the way retail's CPhysicsObj / CPhysicsPart hold it. The state lives in the object's `ObjectRecord`
 * (C1b-3f-3): nothing here writes a material or a mesh flag, acgl2 draws the object from the record.
 *
 *  - CPhysicsObj::SetTranslucencyInternal @ 0050f960 clamps the value to `translucencyOriginal` (the PhysicsDesc Translucency the server sent;
 *    set_description @ :267607: the record's `translucencyOriginal`), remembers it (`liveTranslucency`) and hands it to every PART
 *    (CPartArray::SetTranslucencyInternal @ 00518340) - the object's own parts, never the objects it holds (children are SetTranslucencyHierarchical only).
 *  - CPhysicsPart::SetTranslucency @ 0050e670: 1.0 sets the part's no-draw bit (`partHidden`; the part's value is left as it is); any other value clears it
 *    and stores the value (`translucencyQ`, millionths). acgl2 then draws the part at material alpha 1 - t over the surface's own, or not at all.
 *  - CPhysicsPart::SetLuminosity / SetDiffusion @ 0050e5f0: the part's `luminous` / `diffuse` (`models/PartMaterialState.ts`).
 *
 * A part is found through its root's record link (PartRecordLink): a root with no link (a clone, a preview figure) writes nothing. Retail swaps only a part's GfxObj when
 * its look changes (CPartArray::SetPart @ 00518580), so a part's state outlives the node that was drawn for it: the slot keeps its values across a rebuild of the nodes.
 */

/**
 * userData key on an object root: its CPhysicsObj::state (PhysicsState),
 * kept current by ServerObjectManager. Only the Cloaked bit is read here.
 */
export const PHYSICS_STATE_KEY = 'acPhysicsState';

/** A node at or under a server object (a creature, the player, an item): the objects whose materials change at run time, so the ones with variants to warm. */
export function isServerObjectNode(node: THREE.Object3D): boolean {
  for (let o: THREE.Object3D | null = node; o; o = o.parent) if (o.userData[PHYSICS_STATE_KEY] !== undefined) return true;
  return false;
}

/** PhysicsState.Cloaked. */
const STATE_CLOAKED = 0x100000;

/** The part's CPhysicsObj is Cloaked (a `part_N` node's owner is its parent group). */
function ownerCloaked(part: THREE.Object3D): boolean {
  const owner = /^part_\d+$/.test(part.name) ? part.parent : part;
  const state = owner?.userData[PHYSICS_STATE_KEY] as number | undefined;
  return state !== undefined && (state & STATE_CLOAKED) !== 0;
}

/** DEFAULT_TRANSLUCENCY (globals.tsv): a part with this value draws its authored material. */
export const DEFAULT_TRANSLUCENCY = 0;

/**
 * The object's CPhysicsPart nodes: its setup group's DIRECT `part_N`
 * children (a wielded item's own `part_N` never counts). An anchor with no
 * part children (a bare mesh) is its own single part.
 */
export function objectParts(root: THREE.Object3D): THREE.Object3D[] {
  const parts = root.children.filter(c => /^part_\d+$/.test(c.name));
  // An object whose every part is dormant (ElidedParts) still has parts: none draws, so there is nothing to write to,
  // and it must not fall back to treating the whole root (held items included) as its one part.
  return parts.length > 0 || hasElidedParts(root) ? parts : [root];
}

/** The object's part `index` (a direct `part_N` child), or null. */
export function objectPart(root: THREE.Object3D, index: number): THREE.Object3D | null {
  const name = `part_${index >>> 0}`;
  for (const c of root.children) if (c.name === name) return c;
  return null;
}

/**
 * The meshes a part draws itself - not the objects attached to it (a
 * wielded item is a child CPhysicsObj on the CHILDLIST, tagged
 * `userData.wieldedGuid`).
 */
export function partMeshes(part: THREE.Object3D, out: THREE.Mesh[] = []): THREE.Mesh[] {
  const walk = (n: THREE.Object3D): void => {
    if (n !== part && n.userData.wieldedGuid !== undefined) return;
    if (n instanceof THREE.Mesh) out.push(n);
    for (const c of n.children) walk(c);
  };
  walk(part);
  return out;
}

/** The index of a `part_<digits>` node name, or -1 for any other name. A charCodeAt scan: no regex match array per call (this runs on every part write). */
export function partIndexOf(name: string): number {
  const n = name.length;
  if (n < 6 || n > 15 || name.charCodeAt(0) !== 112 || name.charCodeAt(1) !== 97 || name.charCodeAt(2) !== 114 || name.charCodeAt(3) !== 116 || name.charCodeAt(4) !== 95) return -1;
  let v = 0;
  for (let i = 5; i < n; i++) {
    const d = name.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return -1;
    v = v * 10 + d;
  }
  return v;
}

/**
 * CPhysicsPart::SetTranslucency @ 0050e670 on one part (a no-op while its object is Cloaked): the part's slot in its object's record (an object's, a held copy's).
 * `1` sets the slot's no-draw bit and leaves its stored value; any other value clears the bit and stores the value. A part of an unlinked root, or a root that is itself
 * a bare mesh (no `part_N` name, so no slot), writes nothing. Allocates nothing.
 */
export function setPartTranslucency(part: THREE.Object3D, value: number): void {
  // `physobj == NULL || (physobj->state & 0x100000) == 0`: a Cloaked object's parts keep whatever they show
  // (the object's own translucency value is still recorded by setObjectTranslucency).
  if (ownerCloaked(part)) return;
  const parent = part.parent;
  if (parent === null) return;
  const rec = linkedRecord(parent);
  if (rec === undefined) return;
  const i = partIndexOf(part.name);
  if (i < 0) return;
  const t = Math.max(0, Math.min(1, value));
  const live = i < rec.partCount;
  const lum = live ? rec.luminous[i] : NaN, dif = live ? rec.diffuse[i] : NaN;
  if (t === 1) rec.setPart(i, live ? rec.translucencyQ[i] : 0, true, false, lum, dif);
  else rec.setPart(i, Math.round(t * 1e6), false, false, lum, dif);
}

/**
 * CPhysicsObj::SetTranslucencyInternal @ 0050f960: clamp to the object's translucencyOriginal, remember it as the object's translucency (the record's `liveTranslucency`:
 * what a root with no `part_N` child is drawn at) and set every part. Returns the value used. A root with no record link keeps nothing.
 */
export function setObjectTranslucency(root: THREE.Object3D, value: number): number {
  const rec = linkedRecord(root);
  const floor = rec !== undefined ? rec.translucencyOriginal : DEFAULT_TRANSLUCENCY;
  const t = Math.max(0, Math.min(1, value < floor ? floor : value));
  if (rec !== undefined) rec.liveTranslucency = t;
  for (const part of objectParts(root)) setPartTranslucency(part, t);
  return t;
}

/**
 * The server's Translucency (set_description @ :267600): it becomes the
 * object's `translucencyOriginal` - the floor every later fade clamps to -
 * and the object's translucency.
 */
export function setServerTranslucency(root: THREE.Object3D, value: number): void {
  const t = Math.max(0, Math.min(1, value));
  const rec = linkedRecord(root);
  if (rec !== undefined) rec.translucencyOriginal = t;
  setObjectTranslucency(root, t);
}

/** Part `part` of a linked root exists as a slot of its record (a built node is a live slot). Values already in the slot stay. Allocates nothing once the arrays hold it. */
export function recordPart(part: THREE.Object3D): void {
  const parent = part.parent;
  if (parent === null) return;
  const rec = linkedRecord(parent);
  if (rec === undefined) return;
  const index = partIndexOf(part.name);
  if (index >= 0) rec.ensurePart(index);
}

/**
 * The object's part nodes into its record's slots: every `part_N` child of `root` is a live slot, the slots of parts that are gone leave the record, and a slot that stays keeps
 * its values (the node is new, the part's state is not). For the host to call once a root is built and linked, and again after the nodes were swapped. A root with no link does
 * nothing. The root's own live translucency stays too.
 */
export function refreshRecord(root: THREE.Object3D): void {
  const rec = linkedRecord(root);
  if (rec === undefined) return;
  const idx: number[] = [];
  const kids = root.children;
  for (let i = 0; i < kids.length; i++) {
    const k = partIndexOf(kids[i].name);
    if (k >= 0) idx.push(k);
  }
  rec.setLiveParts(idx);
}
