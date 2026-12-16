import type { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { RECORD_Q_ONE } from '@ac/world-geom/records/objectRecord.js';

/**
 * C5c: what a PhysicsScript does to the look of a HELD copy, written straight to the copy's own `ObjectRecord`. A held copy has no scene node any more (C1b-3d-3), so the writers
 * that find a part state through a three root (`models/ObjectTranslucency.ts`, `models/PartMaterialState.ts`) have nothing to act on; these are the same rules on the record, which
 * is what the acgl2 object feed reads for a copy (`partOf` / `syncPartsOf` over `hr.rc`) and writes to acgl2's part rows (`setTranslucency`, `setLuminosity`, `setDiffuse`).
 *
 *  - CPhysicsObj::SetTranslucencyInternal @ 0050f960: the value is clamped to the object's `translucencyOriginal` (the item's own PhysicsDesc Translucency, `HeldCopyInfo.translucency`), remembered
 *    as the object's translucency (`liveTranslucency`, the value a copy with no part slots draws at) and handed to every part.
 *  - CPhysicsPart::SetTranslucency @ 0050e670 (a PartTranslucency hook, or the object's value above): 1 sets the part's no-draw bit and leaves its translucency as it was; any other value
 *    clears the bit and sets the translucency (`translucencyQ`, millionths).
 *  - CPhysicsPart::SetLuminosity @ 0050e5f0 / SetDiffusion: the part's `luminous` / `diffuse` (NaN = none written), on one part or on every part.
 *
 * The slots exist only once something is written: the first write makes every Setup part of the item live (`ensureCopyParts`), each at the translucency the object had (the copy's
 * `liveTranslucency` when a script has written one, else the item's own), so a part effect never changes the rest of the item. Until then the copy has no part slots and the feed draws it at the
 * item's own translucency, as before. Three-free, allocation-free once the arrays hold the slots.
 *
 * Not ported, with the reason (each has no reader in acgl2 for ANY object, a copy or not): a texture-velocity hook (acgl2's part rows carry no UV offset; the surface's own scroll is baked
 * per model), Ethereal (a collision flag of a world object: a held copy takes no part in collision) and ReplaceObject (a tag nothing reads). SetOmega on a copy is retail's no-op:
 * `CPhysicsObj::UpdateChild @ 00512d50` re-poses a child from its parent's frame every update, so its own angular velocity never accumulates (fdf0e334's copy node spun, a defect of its tree).
 */

/** What the writers need to know of the copy's item: its Setup's part count and the item's own translucency (the floor). */
export interface HeldCopyShape {
  /** The item's Setup part count (`SetupModel.parts.length`); 0 when its Setup is not resident, which leaves the copy with no part slots. */
  partCount: number;
  /** The item's own PhysicsDesc Translucency, 0..1 (the object's `translucencyOriginal`). */
  floor: number;
  /**
   * The owner is Cloaked (PhysicsState 0x100000, the local player's or a server object's, read from its `physicsState`; never a held copy): CPhysicsPart::SetTranslucency @ 0050e670
   * leaves its parts as they are (`physobj == NULL || (physobj->state & 0x100000) == 0`), so a part write is skipped and the object's own value is still recorded. Absent = false.
   */
  cloaked?: boolean;
}

function clamp01(v: number): number { return v < 0 ? 0 : v > 1 ? 1 : v; }

/**
 * Make every Setup part of the copy live, each at the object's current translucency (`liveTranslucency` once a script wrote one, else the item's own). A no-op once the copy has slots, or when the
 * Setup's parts are not known (0): the copy then draws at its object translucency alone.
 */
export function ensureCopyParts(copy: ObjectRecord, shape: HeldCopyShape): void {
  const n = shape.partCount;
  if (copy.partCount > 0 || !(n > 0)) return;
  const live = copy.liveTranslucency;
  const base = Math.round(clamp01(live === live ? live : shape.floor) * RECORD_Q_ONE);
  for (let i = 0; i < n; i++) { copy.ensurePart(i); copy.translucencyQ[i] = base; }
  copy.touchParts();
}

/**
 * CPhysicsObj::SetTranslucencyInternal on a copy: clamp to the floor, remember, set every part. Returns the value used. A copy whose parts are not known keeps only the object value.
 */
export function setCopyObjectTranslucency(copy: ObjectRecord, value: number, shape: HeldCopyShape): number {
  const floor = shape.floor;
  const t = clamp01(value < floor ? floor : value);
  copy.liveTranslucency = t;
  if (shape.cloaked === true) return t;
  ensureCopyParts(copy, shape);
  const q = Math.round(t * RECORD_Q_ONE);
  for (let i = 0; i < copy.partCount; i++) setPartTranslucencyQ(copy, i, t, q);
  copy.touchParts();
  return t;
}

/** CPhysicsPart::SetTranslucency on part `part` of a copy (a PartTranslucency hook). A part the item does not have writes nothing. */
export function setCopyPartTranslucency(copy: ObjectRecord, part: number, value: number, shape: HeldCopyShape): void {
  if (shape.cloaked === true) return;
  ensureCopyParts(copy, shape);
  if (!(part >= 0 && part < copy.partCount) || copy.partLive[part] === 0) return;
  const t = clamp01(value);
  setPartTranslucencyQ(copy, part, t, Math.round(t * RECORD_Q_ONE));
  copy.touchParts();
}

/** The part's translucency as CPhysicsPart::SetTranslucency leaves it: 1 sets the no-draw bit and keeps the stored value; anything else clears the bit and stores the value. */
function setPartTranslucencyQ(copy: ObjectRecord, i: number, t: number, q: number): void {
  if (t === 1) { copy.partHidden[i] = 1; return; }
  copy.partHidden[i] = 0;
  copy.translucencyQ[i] = q;
}

/**
 * CPhysicsPart::SetLuminosity / SetDiffusion on a copy: `part` given, that one part; absent, every part. The value is stored as the part's own (what acgl2's part row takes), NaN never.
 */
export function setCopyPartMaterial(copy: ObjectRecord, kind: 'luminous' | 'diffuse', value: number, part: number | undefined, shape: HeldCopyShape): void {
  ensureCopyParts(copy, shape);
  const arr = kind === 'luminous' ? copy.luminous : copy.diffuse;
  const v = Math.fround(value);
  if (part !== undefined) {
    if (!(part >= 0 && part < copy.partCount) || copy.partLive[part] === 0) return;
    arr[part] = v;
  } else {
    for (let i = 0; i < copy.partCount; i++) if (copy.partLive[i] !== 0) arr[i] = v;
  }
  copy.touchParts();
}

/**
 * The server's Translucency on a SERVER object's record (set_description @ :267600): it becomes the object's `translucencyOriginal` (the floor every later fade clamps to) and its
 * translucency, handed to every part. `cloaked`: the object's PhysicsState has Cloaked, so its parts keep what they show (the value is still remembered).
 */
export function setRecordServerTranslucency(rec: ObjectRecord, value: number, cloaked: boolean): void {
  const t = clamp01(value);
  rec.translucencyOriginal = t;
  setCopyObjectTranslucency(rec, t, { partCount: rec.partCount, floor: t, cloaked });
}
