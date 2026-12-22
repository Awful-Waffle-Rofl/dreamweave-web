/**
 * Which object the hover highlight marks: the hover find's result (main.ts `findUnderRay`) reduced to a guid. Pure, so a test drives every exclusion.
 *
 * The find already applies retail's UI-hidden rule (acgl2FindUnderRay: a nearest object that is UI-hidden is NOTHING found), so a hidden object arrives here as null.
 * A held item of another creature is a ServerObject like any other and counts as itself.
 */
export type HoverFound = { readonly guid: number } | { readonly ownGuid: number } | null | undefined;

export interface HoverTargetContext {
  /** The camera is in mouse-look: the pointer is steering, not pointing. */
  mouseLooking: boolean;
  /** The 3D view has a pointer (it left the canvas otherwise). */
  hasPointer: boolean;
}

/** The guid to highlight, or 0: nothing found, our own body (or the item in our hand), mouse-look, or no pointer. */
export function hoverHighlightGuid(found: HoverFound, ctx: HoverTargetContext): number {
  if (found === null || found === undefined || !ctx.hasPointer || ctx.mouseLooking) return 0;
  if ('ownGuid' in found) return 0;
  return found.guid;
}

/**
 * The record's guid for THIS frame, a pure function of this frame (no earlier guid goes in, so none can go stale). `requested` is whether the per-frame find was asked
 * for at all (the pointer is in the view); `found` is what the find returned, null when it did not run (no game, no renderer, no object manager). No request is 0.
 */
export function hoverGuidFor(requested: boolean, found: HoverFound, ctx: HoverTargetContext): number {
  return requested ? hoverHighlightGuid(found, ctx) : 0;
}
