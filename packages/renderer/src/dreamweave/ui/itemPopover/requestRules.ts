/**
 * The two pure decisions main.ts makes about the popover's quiet appraisals, kept here so a test can pin them
 * (main.ts itself cannot be read by a test).
 *
 * ACE keeps ONE appraisal target per player, and the client's Examine window may re-appraise it:
 *  - `popoverMayRequest`: a popover request must not go out while an explicit Examine is awaited (its window is not up
 *    yet, so the window check alone misses that round trip) or while a creature or character Examine window is up (it
 *    re-appraises every 0.75 s and a look at another object would take its target).
 *  - `routeAppraisalReply`: where a reply goes. The QUIET mark is read first, so a popover reply never opens the Examine
 *    window; an awaited one opens it; anything else refreshes an open window in place. `sendIdentifyAction` drops the
 *    quiet mark of a guid before it marks that guid awaited, so a popover reply still in flight when the player examines
 *    the same item is the awaited reply and opens the window.
 */

export type AppraisalReplyRoute = 'quiet' | 'open' | 'refresh';

/** True when a popover appraisal of `guid` may be sent now. `awaited` is the set of explicit Examines still waiting. */
export function popoverMayRequest(_guid: number, awaited: ReadonlySet<number>, holdsTarget: boolean): boolean {
  return awaited.size === 0 && !holdsTarget;
}

/** Consumes the guid's quiet / awaited mark (exactly as the reply handler does) and says what to do with the reply. */
export function routeAppraisalReply(guid: number, quiet: Set<number>, awaited: Set<number>): AppraisalReplyRoute {
  const key = guid >>> 0;
  if (quiet.delete(key)) return 'quiet';
  if (awaited.delete(key)) return 'open';
  return 'refresh';
}
