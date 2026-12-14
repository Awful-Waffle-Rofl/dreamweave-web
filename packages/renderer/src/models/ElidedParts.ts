/**
 * Elided parts (DreamWeave perf, `?elideparts=`): a server object's never-drawn placeholder parts (a human's 17
 * parts of GfxObj 0x010001EC: DegradeLod.neverDrawn) are not built into the object's scene graph. three's
 * `updateMatrixWorld` walks every node under a visible root, and DegradeLod.updateParts visits every registered
 * part, so a part that can never draw still cost both, every frame.
 *
 * A placeholder is not only geometry, though. Retail keeps the CPhysicsPart whatever it draws, and the dat uses
 * the human's 17-33 as particle anchors (CreateParticle hooks name them). The part is not dropped, it is dormant:
 * SetupModelRenderer records the index here instead of building a `part_N` node. An emitter that rides a dormant part
 * of a server object, the local player or a static anchor reads its frame from the object's `ObjectRecord`
 * (`RecordEmitterFrame`: the part frames the animation step writes cover every Setup part index, built or not), so it
 * needs no node. This module is three-free: nothing here builds or poses a node.
 *
 * Only server-object meshes are built with elision: the own player's in-place transplant (main.ts
 * transplantPartChildren + PhysicsScriptPlayer.transferParts) does not carry dormant records, so that build must
 * keep `elideNeverDrawn` false.
 *
 * The same records mark a transform-only static-script anchor's off-origin parts (`recordAnchorParts`, SetupModelRenderer),
 * which is not gated by `?elideparts=`.
 *
 * The records live in a module WeakMap keyed by the root, never on `userData`: three's `Object3D.clone` serializes
 * userData through JSON, which would turn a Map into `{}`. A clone simply has no dormant parts.
 */

/** One dormant part: the GfxObj the build would have drawn for it. */
export interface ElidedPart {
  gfxObjId: number;
}

const dormant = new WeakMap<object, Map<number, ElidedPart>>();

/** Record a dormant part of `root` (SetupModelRenderer.buildSetupMesh). */
export function elidePart(root: object, index: number, part: ElidedPart): void {
  let map = dormant.get(root);
  if (!map) { map = new Map(); dormant.set(root, map); }
  map.set(index, part);
}

/** Whether `root` still holds dormant parts. */
export function hasElidedParts(root: object): boolean {
  const map = dormant.get(root);
  return map !== undefined && map.size > 0;
}

/** The part indices dormant on `root`, ascending (tests, probes). */
export function elidedPartIndices(root: object): number[] {
  const map = dormant.get(root);
  return map ? [...map.keys()].sort((a, b) => a - b) : [];
}

/** The dormant part's record, or undefined (tests, probes). */
export function elidedPartOf(root: object, index: number): ElidedPart | undefined {
  return dormant.get(root)?.get(index);
}
