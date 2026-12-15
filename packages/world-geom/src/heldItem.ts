import { acFrameMatrixInto, mul4Into, type AcFrameQuat, type AcFrameVec3 } from './acFrame.js';

/**
 * The world matrix of an item held at a holder's holding location, three-free: holder part world matrix x holding
 * location frame x the item's own scale (and, one level down, the item part's placement frame). The three.js client
 * got this from its scene graph (`wielded_<loc>` groups under the holder's `part_<N>` node, deleted with C1b-3d-3; the
 * front door's preview figure keeps a copy of that kit in dreamweave/frontdoor/preview/heldMesh.ts); the acgl2 renderer has
 * no scene graph and calls these instead.
 *
 * Retail (CPhysicsObj::UpdateChild @ 00512d50) places a child at Frame::combine(holder part frame, holding frame):
 * frames carry no scale, so neither the holding offset nor the child is scaled by its holder; the child keeps its own
 * scale. The three.js client hangs the copy under the scaled part node, so `cancelHolderScale` divides the chain's
 * scale back out of the copy's local offset and scale. `heldItemMatrixInto` reproduces that arithmetic element for
 * element, so it covers both uses:
 *  - `holderChainScale` given: `holderPartWorld` is the part's world matrix WITH its scales (what three's `matrixWorld`
 *    holds), `holderChainScale` is the product of the scales of every node from the holder root to the part. The result
 *    equals three's `matrixWorld` of the held copy, including the skew a non-uniform chain scale puts on a rotated hold.
 *  - `holderChainScale` omitted: `holderPartWorld` is used as given and the hold frame and item scale are applied
 *    undivided, so pass the part's world matrix with its scale divided out of the basis (a rotation, translation as it
 *    is: retail's Frame::combine input). With a UNIFORM chain scale this gives the same matrix as the first use.
 *
 * Axes and scale follow acFrame.ts: frames and scales are in AC axes (Z up) and the matrices are Y-up column-major.
 */

/** A holding location's frame (SetupModel.holdingLocations[loc].frame): origin and orientation in AC axes. */
export interface HeldHoldFrame { origin: AcFrameVec3; orientation: AcFrameQuat }
/** A part's frame at a placement (getPartPlacements' `frame`): the same origin and orientation shape as a holding frame. */
export type HeldPartFrame = HeldHoldFrame;

/** Scratch for the divided hold frame: module-owned so the Into forms allocate nothing. */
const scratchOrigin: { x: number; y: number; z: number } = { x: 0, y: 0, z: 0 };
const scratchScale: { x: number; y: number; z: number } = { x: 1, y: 1, z: 1 };
const scratchLocal = new Float64Array(16);

/** The item whose scale `heldItemMatrixFromInto` reads (any object with a numeric `scale`). */
export interface HeldItemScale { readonly scale: number }
/** One reused carrier for the number form below: a double stored into it is written in place (no heap number). */
const scratchItem: { scale: number } = { scale: 1 };

/**
 * `out` = the held item's world matrix (the item's root: its parts hang below it, see `heldItemPartMatrixInto`).
 * `itemScale` is the item's own ObjScale (1 when omitted). `holderChainScale` is in AC axes, as the part scales in
 * a Setup are; a chain with a zero (or NaN) component is not divided out (three's guard, which keeps the
 * unscaled local). `out` may be `holderPartWorld`. Writes 16 elements into any writable indexable (Float64Array,
 * Float32Array, number[]) and returns it; allocates nothing.
 */
export function heldItemMatrixInto<T extends { [i: number]: number }>(
  out: T,
  holderPartWorld: ArrayLike<number>,
  hold: HeldHoldFrame,
  itemScale = 1,
  holderChainScale?: AcFrameVec3 | null,
): T {
  scratchItem.scale = itemScale;
  return heldItemMatrixFromInto(out, holderPartWorld, hold, scratchItem, holderChainScale);
}

/**
 * `heldItemMatrixInto` with the item's scale read from `item.scale` instead of passed as a number. A double argument to a call V8 does not inline is a heap number (16 B), and whether
 * it inlines depends on the caller's tier-up order, so a per-frame caller that holds the item (acgl2 `ServerObjects`) passes the item: nothing is boxed whichever way the call compiles.
 * The arithmetic is `heldItemMatrixInto`'s, element for element.
 */
export function heldItemMatrixFromInto<T extends { [i: number]: number }>(
  out: T,
  holderPartWorld: ArrayLike<number>,
  hold: HeldHoldFrame,
  item: HeldItemScale,
  holderChainScale?: AcFrameVec3 | null,
): T {
  const itemScale = item.scale;
  const c = holderChainScale;
  // three's cancelHolderScale: skipped for an all-one chain and for a chain with a zero component.
  if (c && !(c.x === 1 && c.y === 1 && c.z === 1) && c.x && c.y && c.z) {
    scratchOrigin.x = hold.origin.x / c.x;
    scratchOrigin.y = hold.origin.y / c.y;
    scratchOrigin.z = hold.origin.z / c.z;
    scratchScale.x = itemScale / c.x;
    scratchScale.y = itemScale / c.y;
    scratchScale.z = itemScale / c.z;
  } else {
    scratchOrigin.x = hold.origin.x;
    scratchOrigin.y = hold.origin.y;
    scratchOrigin.z = hold.origin.z;
    scratchScale.x = itemScale;
    scratchScale.y = itemScale;
    scratchScale.z = itemScale;
  }
  acFrameMatrixInto(scratchLocal, scratchOrigin, hold.orientation, scratchScale);
  return mul4Into(out, holderPartWorld, scratchLocal);
}

/** `heldItemMatrixInto` into a fresh Float64Array(16). Allocates; per-frame code uses the Into form. */
export function heldItemMatrix(
  holderPartWorld: ArrayLike<number>,
  hold: HeldHoldFrame,
  itemScale = 1,
  holderChainScale?: AcFrameVec3 | null,
): Float64Array {
  return heldItemMatrixInto(new Float64Array(16), holderPartWorld, hold, itemScale, holderChainScale);
}

/**
 * `out` = the world matrix of one part of a held item: the held item's root matrix (`heldItemMatrixInto`) x that part's
 * frame at the item's placement (getPartPlacements / placementFrameOf of the item's Setup, so the placement key's
 * SetPlacementFrame fallback is the caller's) with the part's default scale. Matches three's `matrixWorld` of the
 * `part_<N>` node under a `wielded_<loc>` group. `out` may be `heldRoot`. Allocates nothing.
 */
export function heldItemPartMatrixInto<T extends { [i: number]: number }>(
  out: T,
  heldRoot: ArrayLike<number>,
  partFrame: HeldPartFrame,
  partScale?: AcFrameVec3 | null,
): T {
  acFrameMatrixInto(scratchLocal, partFrame.origin, partFrame.orientation, partScale);
  return mul4Into(out, heldRoot, scratchLocal);
}
