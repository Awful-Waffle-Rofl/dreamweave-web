import { shadowRecord } from '@ac/world-geom/records/shadow.js';

/**
 * What is left of the host's sun-shadow state after the sun-shadow cutover (C7). The shadow state itself (the map, the near volume, `drawn`, the takeover predicate, the fit listener) is
 * the three-free record `@ac/world-geom/records/shadow.js`, written by dreamweave/acgl2/shadowHost.ts; three's shadow pass, its gate, its caster exclusion and its near-cascade record
 * are deleted. This module keeps only what other files still read: the three-off gate and the sun-shadow-live flag. (The cell-visibility code that once hid casters is deleted; its lists went with it.)
 */

/**
 * Whether the effects in force carry `shadows` (the High tier), set by the shadow host's effects listener (dreamweave/acgl2/shadowHost.ts) as the effects change, before the next frame.
 * Read by code that must not hide a caster while a caster pass would read its `visible` (dreamweave/world/doorwayRectCull.ts): that rule is dead under the three-off frame, see
 * `casterShadowsLive`.
 */
export const sunShadowsLive = { on: false };


/**
 * the acgl2 three-off frame (dreamweave/acgl2/install.ts): the world frame is drawn by acgl2 alone and three.js renders nothing in it. Installed by the acgl2 host (null = three
 * draws, the default); `threeOffOn()` is read by code that exists only to serve three's draw, so it can stand down: the Enhanced frame hook (no scene target, passes or composite),
 * the object batch's pre-draw walk, and the doorway cull's "three drew this wall once" rule. Callbacks, not state, so this stays a leaf module.
 */
export const threeOffGate: { active: (() => boolean) | null; frames: number } = { active: null, frames: 0 };

/** A threeOff frame was drawn (acgl2's frame, or the clear of a frame it could not draw): a world frame that never bumps three's own `info.render.frame`, so the black-frame watcher counts these. */
export function noteThreeOffFrame(): void { threeOffGate.frames++; }

/** How many threeOff frames have been drawn (see noteThreeOffFrame). */
export function threeOffFrameCount(): number { return threeOffGate.frames; }

/** Whether the frame being drawn now is one acgl2 draws alone (see `threeOffGate`). */
export function threeOffOn(): boolean { return threeOffGate.active !== null && threeOffGate.active(); }

/**
 * Whether shadow casters are live for the frame about to be drawn, by whoever draws them: three's caster pass (the effects in force carry `shadows`, `sunShadowsLive`) or, while acgl2 draws the
 * frame alone, acgl2's own near-cascade draw of the last frame (`shadowRecord.drawn`). Three's gates say nothing under threeOff: its pass does not run there.
 */
export function casterShadowsLive(): boolean { return threeOffOn() ? shadowRecord.drawn : sunShadowsLive.on; }
