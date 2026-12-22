/** The hover highlight's target choice: which found object is marked, and each case that marks nothing. */
import { describe, expect, it } from 'vitest';
import { hoverHighlightGuid } from '../packages/renderer/src/dreamweave/hover/hoverTarget.ts';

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
