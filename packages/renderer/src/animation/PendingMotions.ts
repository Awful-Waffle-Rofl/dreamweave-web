/**
 * The retail motion-table manager's pending-motion list and the rule that
 * collapses a re-pressed substate onto the one already on its way.
 *
 * `MotionTableManager::add_to_queue @ 0051bfe0` appends an entry (the motion,
 * the number of animation nodes it put on the sequence) at the TAIL of
 * `pending_animations` and then runs `remove_redundant_links @ 0051bf20`
 * (`MotionTableManager::initialize_state @ 0051c030` does the same). An entry
 * leaves the HEAD once that many nodes have finished (`AnimationDone @
 * 0051bce0`, `CheckForCompletedMotions @ 0051be00`).
 *
 * The rule, read from the decomp: take the newest entry that still has nodes;
 * walk back from it looking for an EARLIER entry with the same motion (and, for
 * a substate, nodes still outstanding) with nothing in between that blocks;
 * when one is found `truncate_animation_list @ 0051bca0` zeroes every entry
 * after it and `CSequence::remove_link_animations @ 00524be0` deletes that many
 * link nodes from just before the cyclic tail. Press, release and press again
 * while the start link still plays therefore leaves `start link -> run cycle`:
 * the stop link and the second start link are never played.
 *
 * This file is only the rule on a list of {motion, nodes}; MotionManager owns
 * the list's contents (its playing chain and its queue) and applies the result.
 */

/** One pending entry: the motion (a full MotionCommand, class bits included) and the nodes still outstanding. */
export interface PendingEntry { motion: number; nodes: number }

const CLASS_STYLE = 0x80000000;
const CLASS_SUBSTATE = 0x40000000;
const CLASS_MODIFIER = 0x20000000;
const CLASS_ACTION = 0x10000000;

/**
 * `MotionTableManager::remove_redundant_links @ 0051bf20` on `pending` (oldest
 * first, the entry just added last): the index of the earlier entry whose
 * links are kept (everything after it is truncated), or -1 when nothing is
 * redundant.
 *
 *  - The walk starts at the newest entry with nodes (an entry with none, such
 *    as a same-substate speed change, is looked through).
 *  - A style motion matches an earlier entry of the same style, whatever its
 *    node count, unless a substate, modifier or action with nodes lies between
 *    (the 0x70000000 test).
 *  - A plain substate (substate bit, no modifier bit) matches an earlier entry
 *    of the same motion that still has nodes, unless a style, modifier or
 *    action with nodes lies between (the 0xb0000000 test). Substates between
 *    are fine, which is what lets Ready sit between two Runs.
 *  - Anything else (an action, or a substate carrying the modifier bit such as
 *    a turn or a sidestep) takes the first branch and, not being a style,
 *    never matches.
 */
export function redundantLinkMatch(pending: readonly PendingEntry[]): number {
  let i = pending.length - 1;
  while (i >= 0 && pending[i].nodes === 0) i--;
  if (i < 0) return -1;
  const motion = pending[i].motion >>> 0;
  if ((motion & CLASS_SUBSTATE) === 0 || (motion & CLASS_MODIFIER) !== 0) {
    if ((motion & CLASS_STYLE) === 0) return -1;
    for (let j = i - 1; j >= 0; j--) {
      const e = pending[j];
      if ((e.motion >>> 0) === motion) return j;
      if (e.nodes !== 0 && ((e.motion >>> 0) & 0x70000000) !== 0) return -1;
    }
    return -1;
  }
  for (let j = i - 1; j >= 0; j--) {
    const e = pending[j];
    if ((e.motion >>> 0) === motion && e.nodes !== 0) return j;
    if (e.nodes !== 0 && ((e.motion >>> 0) & (CLASS_STYLE | CLASS_MODIFIER | CLASS_ACTION)) !== 0) return -1;
  }
  return -1;
}

/**
 * `MotionTableManager::truncate_animation_list @ 0051bca0`: zero the nodes of
 * every entry after `keep` (the tail first, back to but not including `keep`)
 * and return how many nodes that took off the list, the count
 * `CSequence::remove_link_animations` is then asked to delete.
 *
 * MotionManager does not call this: it keeps no per-entry counter, it drops the
 * queued substate entries after the match instead (removeRedundantLinks). It is
 * the port of 0051bca0 itself, pinned by the rule's tests.
 */
export function truncatePending(pending: PendingEntry[], keep: number): number {
  let removed = 0;
  for (let j = pending.length - 1; j > keep; j--) {
    removed += pending[j].nodes;
    pending[j].nodes = 0;
  }
  return removed;
}
