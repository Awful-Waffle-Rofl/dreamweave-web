/**
 * BUG.framerate-invisible, DAT-free half (verify-viewport-frame.ts needs dats and is skipped in CI): the @framerate meter
 * (0x10000047) is placed right of the indicator strip, which the DAT's (0,0) would otherwise leave covered.
 * - placeFramerateMeter, the pure function.
 * - GameUI applies it after the frame's edge reflow (resizeViewportFrame), through a stand-in layout handle.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FPS_ELEMENT_ID, FPS_METER_LEFT, placeFramerateMeter } from '../packages/renderer/src/ui/FramerateMeter.js';
import { INDICATORS_STRIP_WIDTH } from '../packages/renderer/src/ui/FloatyWindowModel.js';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';

describe('placeFramerateMeter', () => {
  it('puts the meter element just right of the indicator strip', () => {
    expect(FPS_METER_LEFT).toBe(INDICATORS_STRIP_WIDTH + 2);
    const el = { style: { left: '0px' } } as unknown as HTMLElement;
    placeFramerateMeter({ elements: new Map([[FPS_ELEMENT_ID, el]]) });
    expect(Number.parseFloat(el.style.left)).toBeGreaterThanOrEqual(INDICATORS_STRIP_WIDTH);
    expect(el.style.left).toBe(`${FPS_METER_LEFT}px`);
  });

  it('sits 2 px right of the strip width it is given (the collapsed strip is 130 wide)', () => {
    const el = { style: { left: '0px' } } as unknown as HTMLElement;
    placeFramerateMeter({ elements: new Map([[FPS_ELEMENT_ID, el]]) }, 130);
    expect(el.style.left).toBe('132px');
  });

  it('sizes the element for three lines in the DreamWeave edition only, again after a reflow', () => {
    const el = { style: { left: '0px', width: '128px', height: '36px' } } as unknown as HTMLElement;
    const handle = { elements: new Map([[FPS_ELEMENT_ID, el]]) };
    placeFramerateMeter(handle, 150, false);
    expect([el.style.width, el.style.height]).toEqual(['128px', '36px']);
    for (let reflow = 0; reflow < 2; reflow++) {
      Object.assign(el.style, { width: '128px', height: '36px' });
      placeFramerateMeter(handle, 150, true);
      expect([el.style.width, el.style.height]).toEqual(['142px', '52px']);
    }
  });

  it('is a no-op when the layout has no meter element', () => {
    expect(() => placeFramerateMeter({ elements: new Map() })).not.toThrow();
  });
});

describe('GameUI places the meter after the frame reflows', () => {
  let fx: GameUIFixture;
  beforeAll(async () => { fx = await mountGameUI(); });
  afterAll(() => fx?.teardown());

  it('resizeViewportFrame reflows, then moves the meter out from under the strip', () => {
    const div = document.createElement('div');
    const calls: string[] = [];
    fx.ui.viewportFrameHandle = {
      elements: new Map([[FPS_ELEMENT_ID, div]]),
      // The reflow puts every element back at its DAT x (0 for the meter).
      resizeSubtree: () => { div.style.left = '0px'; calls.push('reflow'); },
    };
    fx.ui.resizeViewportFrame();
    expect(calls).toEqual(['reflow']);
    // The meter follows the built strip's real width (this fixture has no layout renderer, so no collapse: 150).
    expect(div.style.left).toBe(`${fx.ui.indicatorsStripWidth + 2}px`);
    fx.ui.viewportFrameHandle = null;
  });
});
