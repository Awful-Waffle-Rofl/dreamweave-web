/**
 * Item popover placement: right of the anchor with a 6 px gap, flip left on right-edge overflow, vertical clamp into
 * the viewport, 70% height cap.
 */
import { describe, expect, it } from 'vitest';
import { placePopover, type PlacementInput } from '../packages/renderer/src/dreamweave/ui/itemPopover/placement.js';

const VP = { width: 1000, height: 800 };
const anchor = (left: number, top: number, w = 32, h = 32) => ({ left, top, right: left + w, bottom: top + h });
const input = (over: Partial<PlacementInput>): PlacementInput => ({
  anchor: anchor(100, 100), popover: { width: 200, height: 300 }, viewport: VP, hudScale: 1, ...over,
});

describe('item popover placement', () => {
  it('sits right of the anchor with a 6 px gap, tops aligned', () => {
    const p = placePopover(input({}));
    expect(p).toMatchObject({ left: 138, top: 100, width: 200, height: 300, flipped: false, clipped: false, maxHeight: 560 });
  });

  it('right edge: an exact fit stays right, one pixel over flips left', () => {
    // anchor.right + 6 + 200 == 1000 exactly.
    const fit = placePopover(input({ anchor: anchor(762, 100) }));
    expect(fit.flipped).toBe(false);
    expect(fit.left).toBe(800);
    expect(fit.left + fit.width).toBe(1000);
    const over = placePopover(input({ anchor: anchor(763, 100) }));
    expect(over.flipped).toBe(true);
    expect(over.left).toBe(763 - 6 - 200);
  });

  it('flip puts the popover left of the anchor with the same 6 px gap', () => {
    const p = placePopover(input({ anchor: anchor(900, 100) }));
    expect(p.flipped).toBe(true);
    expect(p.left + p.width).toBe(900 - 6);
  });

  it('flipped popover that still does not fit on the left clamps to x = 0', () => {
    const p = placePopover(input({ anchor: anchor(150, 100), viewport: { width: 300, height: 800 } }));
    expect(p.flipped).toBe(true);
    expect(p.left).toBe(0);
  });

  it('left clamp upper bound: an anchor partly off the right edge never puts the popover past the viewport', () => {
    // Anchor starts at 950 on a 1000 wide viewport; flipped left = 950 - 6 - 200 = 744, fits. Make it overflow:
    const p = placePopover(input({ anchor: anchor(1100, 100), viewport: { width: 1000, height: 800 } }));
    // flipped left = 1100 - 6 - 200 = 894; 894 + 200 > 1000, so the upper bound pulls it to 800.
    expect(p.flipped).toBe(true);
    expect(p.left).toBe(800);
    expect(p.left + p.width).toBeLessThanOrEqual(1000);
  });

  it('vertical: an exact bottom fit does not move; one pixel over clamps up', () => {
    const fit = placePopover(input({ anchor: anchor(100, 500) })); // 500 + 300 == 800
    expect(fit.top).toBe(500);
    const over = placePopover(input({ anchor: anchor(100, 501) }));
    expect(over.top).toBe(500);
  });

  it('top clamp: an anchor above the viewport pulls the popover down to 0', () => {
    expect(placePopover(input({ anchor: anchor(100, -40) })).top).toBe(0);
    expect(placePopover(input({ anchor: anchor(100, 0) })).top).toBe(0);
  });

  it('bottom clamp: an anchor near the bottom edge lifts the popover so its bottom meets the viewport', () => {
    const p = placePopover(input({ anchor: anchor(100, 790) }));
    expect(p.top + p.height).toBe(800);
  });

  it('a popover taller than the cap is capped at 70% of the viewport and flagged clipped', () => {
    const p = placePopover(input({ popover: { width: 200, height: 900 }, anchor: anchor(100, 700) }));
    expect(p.maxHeight).toBe(560);
    expect(p.height).toBe(560);
    expect(p.clipped).toBe(true);
    expect(p.top).toBe(800 - 560); // clamped using the capped height
  });

  it('height exactly at the cap is not clipped; one pixel over is', () => {
    expect(placePopover(input({ popover: { width: 200, height: 560 } })).clipped).toBe(false);
    expect(placePopover(input({ popover: { width: 200, height: 561 } })).clipped).toBe(true);
  });

  it('HUD scale multiplies the popover size and the gap', () => {
    const p = placePopover(input({ hudScale: 2, popover: { width: 100, height: 100 } }));
    expect(p).toMatchObject({ left: 132 + 12, width: 200, height: 200 });
    // scaled height crosses the cap: 300 * 2 = 600 > 560
    expect(placePopover(input({ hudScale: 2 })).clipped).toBe(true);
  });

  it('a bad scale falls back to 1', () => {
    for (const s of [0, -1, NaN]) expect(placePopover(input({ hudScale: s })).width).toBe(200);
  });
});
