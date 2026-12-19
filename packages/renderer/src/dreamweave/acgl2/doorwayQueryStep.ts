/**
 * The host's per-frame step of the hidden-doorway rule (called from `updateSurfaceCellVisibility`), kept apart from main.ts so its decisions can be tested with a fake handle:
 * the book advances only on frames that are DRAWN (the background ticker steps with `draws` false, and an undrawn tick must not age answers or reopen verdicts), a canvas
 * size or pixel-ratio change resets the verdicts (not the first reading), and the rule off switches the manager off and judges nothing.
 */
import type { DoorwayQueryHandle } from './switch.js';

/** The last canvas size and pixel ratio the step saw (-1: none yet). */
export interface DoorwayQueryViewState { size: number; ratio: number }

/** Returns whether gates may be judged by the rule this frame (false: the rule is off or has no manager). `pose` is the camera pose the book is advanced with. */
export function stepDoorwayQuery(
  dq: DoorwayQueryHandle | undefined, on: boolean, dry: boolean, draws: boolean, pose: ArrayLike<number>, size: number, ratio: number, state: DoorwayQueryViewState,
): boolean {
  if (!dq || !on) { dq?.setOn(false); return false; }
  dq.setOn(true);
  dq.setDry(dry);
  if (draws) {
    if (size !== state.size || ratio !== state.ratio) { if (state.size >= 0) dq.reset(); state.size = size; state.ratio = ratio; }
    dq.begin(pose);
  }
  return true;
}
