/** The hover highlight's target choice: which found object is marked, and each case that marks nothing. */
import { describe, expect, it } from 'vitest';
import { hoverGuidFor, hoverHighlightGuid } from '../packages/renderer/src/dreamweave/hover/hoverTarget.ts';

const ok = { mouseLooking: false, hasPointer: true };

describe('hoverHighlightGuid', () => {
  it('a found server object is its guid', () => { expect(hoverHighlightGuid({ guid: 0x50000123 }, ok)).toBe(0x50000123); });
  it('a held item of another creature counts (the find names the item itself)', () => { expect(hoverHighlightGuid({ guid: 0x80000777 }, ok)).toBe(0x80000777); });
  it('nothing found is 0 (null and undefined)', () => {
    expect(hoverHighlightGuid(null, ok)).toBe(0);
    expect(hoverHighlightGuid(undefined, ok)).toBe(0);
  });
  it('an OwnFind (the player, or the item in its hand) is 0', () => {
    expect(hoverHighlightGuid({ ownGuid: 0x50000001 }, ok)).toBe(0);
    expect(hoverHighlightGuid({ ownGuid: 0x80000009 }, ok)).toBe(0);
  });
  it('mouse-look is 0 even over an object', () => { expect(hoverHighlightGuid({ guid: 5 }, { mouseLooking: true, hasPointer: true })).toBe(0); });
  it('no pointer is 0 even with a stale find', () => { expect(hoverHighlightGuid({ guid: 5 }, { mouseLooking: false, hasPointer: false })).toBe(0); });
});

describe('hoverGuidFor (the guid written each frame)', () => {
  it('a request with a found object is its guid', () => { expect(hoverGuidFor(true, { guid: 0x50000123 }, ok)).toBe(0x50000123); });
  it('no request (the pointer is gone) is 0 even when a find is handed in', () => { expect(hoverGuidFor(false, { guid: 0x50000123 }, ok)).toBe(0); });
  it('a request whose find did not run (no game, no renderer, no object manager: found null) is 0', () => { expect(hoverGuidFor(true, null, ok)).toBe(0); });
  it('a stale guid cannot survive: the same static object marks on one frame and nothing on the next frame without a request', () => {
    const lifestone = { guid: 0x70000077 };
    expect(hoverGuidFor(true, lifestone, ok)).toBe(lifestone.guid);
    expect(hoverGuidFor(false, null, ok)).toBe(0); // logout leaves the pointer, but the find no longer runs
    expect(hoverGuidFor(true, null, ok)).toBe(0);
  });
  it('an OwnFind, mouse-look and no pointer are 0 through it too', () => {
    expect(hoverGuidFor(true, { ownGuid: 1 }, ok)).toBe(0);
    expect(hoverGuidFor(true, { guid: 5 }, { mouseLooking: true, hasPointer: true })).toBe(0);
    expect(hoverGuidFor(true, { guid: 5 }, { mouseLooking: false, hasPointer: false })).toBe(0);
  });
});
