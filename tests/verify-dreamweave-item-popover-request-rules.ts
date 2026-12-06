/**
 * The two decisions main.ts makes about popover appraisals (dreamweave/ui/itemPopover/requestRules.ts), as tables:
 * when a popover request may go out, and where an appraisal reply goes (quiet / open the Examine window / refresh it).
 * The set mutations are part of the contract: a reply consumes its own mark.
 */
import { describe, expect, it } from 'vitest';
import { popoverMayRequest, routeAppraisalReply } from '../packages/renderer/src/dreamweave/ui/itemPopover/requestRules.js';

const G = 0x80000010;

describe('popoverMayRequest', () => {
  const cases: Array<[string, number[], boolean, boolean]> = [
    ['nothing pending, no creature window', [], false, true],
    ['an Examine of the same guid is awaited', [G], false, false],
    ['an Examine of ANOTHER guid is awaited (the monster the player just right-clicked)', [0x50000099], false, false],
    ['several Examines awaited', [1, 2], false, false],
    ['a creature or character Examine window is up', [], true, false],
    ['both', [G], true, false],
  ];
  for (const [name, awaited, holds, want] of cases) {
    it(name, () => { expect(popoverMayRequest(G, new Set(awaited), holds)).toBe(want); });
  }
});

describe('routeAppraisalReply', () => {
  it('aQuietReply_isQuiet_andConsumesOnlyTheQuietMark', () => {
    const quiet = new Set([G, 5]); const awaited = new Set([7]);
    expect(routeAppraisalReply(G, quiet, awaited)).toBe('quiet');
    expect([...quiet]).toEqual([5]);
    expect([...awaited]).toEqual([7]);
  });

  it('anAwaitedReply_opensTheWindow_andConsumesTheAwaitedMark', () => {
    const quiet = new Set<number>(); const awaited = new Set([G]);
    expect(routeAppraisalReply(G, quiet, awaited)).toBe('open');
    expect(awaited.size).toBe(0);
  });

  it('anUnmarkedReply_refreshesAnOpenWindow_andConsumesNothing', () => {
    const quiet = new Set([5]); const awaited = new Set([7]);
    expect(routeAppraisalReply(G, quiet, awaited)).toBe('refresh');
    expect([...quiet]).toEqual([5]);
    expect([...awaited]).toEqual([7]);
  });

  it('thePlayerExaminesWhileAPopoverRequestIsInFlight_theReplyOpensTheWindow', () => {
    // sendIdentifyAction drops the quiet mark before it adds the awaited one, so the sets hold only the awaited mark.
    expect(routeAppraisalReply(G, new Set(), new Set([G]))).toBe('open');
  });

  it('bothMarksOnOneGuid_theQuietMarkWins_soAPopoverReplyNeverOpensExamine', () => {
    const quiet = new Set([G]); const awaited = new Set([G]);
    expect(routeAppraisalReply(G, quiet, awaited)).toBe('quiet');
    expect(quiet.size).toBe(0);
    expect(awaited.has(G)).toBe(true); // the player's own reply is still to come
  });

  it('guidsAreComparedUnsigned', () => {
    const quiet = new Set([0x80000010]);
    expect(routeAppraisalReply(0x80000010 | 0, quiet, new Set())).toBe('quiet'); // the signed form of the same guid
  });
});
