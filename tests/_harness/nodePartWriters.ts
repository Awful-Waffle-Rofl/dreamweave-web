import { hasElidedParts } from '../../packages/renderer/src/models/ElidedParts.ts';
import { linkedRecord } from '../../packages/renderer/src/models/PartRecordLink.ts';

/**
 * Fixture-only: the node-side part writers (the retired models/ObjectTranslucency.ts and the setPartMaterialValue of models/PartMaterialState.ts, copied from their last
 * production revision, three-free). Production no longer writes a part state through a scene node: the host writes the record (models/HeldCopyState, the record's own setters).
 * The acgl2 feed tests build a record, link a fixture node to it (`recordFromRoot`) and drive the state through these, so their expected values stay the ones the old writers
 * produced; the feed they exercise reads only the record.
 */
interface Node { name: string; parent: Node | null; children: Node[]; userData: Record<string, unknown> }

export const PHYSICS_STATE_KEY = 'acPhysicsState';
const STATE_CLOAKED = 0x100000;
/** The part's CPhysicsObj is Cloaked (a `part_N` node's owner is its parent group). */
function ownerCloaked(part: Node): boolean {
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
export function objectParts(root: Node): Node[] {
  const parts = root.children.filter(c => /^part_\d+$/.test(c.name));
  // An object whose every part is dormant (ElidedParts) still has parts: none draws, so there is nothing to write to,
  // and it must not fall back to treating the whole root (held items included) as its one part.
  return parts.length > 0 || hasElidedParts(root) ? parts : [root];
}

/** The object's part `index` (a direct `part_N` child), or null. */
export function objectPart(root: Node, index: number): Node | null {
  const name = `part_${index >>> 0}`;
  for (const c of root.children) if (c.name === name) return c;
  return null;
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
export function setPartTranslucency(part: Node, value: number): void {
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
  if (t === 1) rec.setPart(i, live ? rec.translucencyQ[i] : 0, true, lum, dif);
  else rec.setPart(i, Math.round(t * 1e6), false, lum, dif);
}

/**
 * CPhysicsObj::SetTranslucencyInternal @ 0050f960: clamp to the object's translucencyOriginal, remember it as the object's translucency (the record's `liveTranslucency`:
 * what a root with no `part_N` child is drawn at) and set every part. Returns the value used. A root with no record link keeps nothing.
 */
export function setObjectTranslucency(root: Node, value: number): number {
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
export function setServerTranslucency(root: Node, value: number): void {
  const t = Math.max(0, Math.min(1, value));
  const rec = linkedRecord(root);
  if (rec !== undefined) rec.translucencyOriginal = t;
  setObjectTranslucency(root, t);
}

/** Part `part` of a linked root exists as a slot of its record (a built node is a live slot). Values already in the slot stay. Allocates nothing once the arrays hold it. */
export function recordPart(part: Node): void {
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
export function refreshRecord(root: Node): void {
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

/**
 * CPhysicsPart::SetLuminosity @ 0050e5f0 / SetDiffusion on one part (a PhysicsScript hook): the part's `luminous` / `diffuse` in its object's record (C1b-3f-3), which acgl2 draws
 * the part with. Retail's part draws every degrade level through one CMaterial, so the value is the part's, not a level's: nothing is written on a material. An unlinked part
 * (a clone, a preview figure), or a root that is itself a bare mesh (no `part_N` name, so no slot), writes nothing. Allocates nothing.
 */
export function setPartMaterialValue(kind: 'luminous' | 'diffuse', part: Node, value: number): void {
  const parent = part.parent;
  if (parent === null) return;
  const rec = linkedRecord(parent);
  if (rec === undefined) return;
  const i = partIndexOf(part.name);
  if (i < 0) return;
  const live = i < rec.partCount;
  const lum = live ? rec.luminous[i] : NaN, dif = live ? rec.diffuse[i] : NaN;
  rec.setPart(i, live ? rec.translucencyQ[i] : 0, live && rec.partHidden[i] !== 0, kind === 'luminous' ? value : lum, kind === 'diffuse' ? value : dif);
}

