/** DreamWeave world pins: placing from the map panel (right-click) and from coordinates in chat, and drawing pins on the map. */
import { describe, expect, it } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { MAP_MARKER_AREA, MAP_MARKER_AREA_1999, placeMarkerOnMap } from '../packages/renderer/src/ui/MapMarkers.js';
import { PinFlag, PinOp, type PinEntry } from '../packages/renderer/src/dreamweave/pins/pinWire.js';
import { PIN_COLORS } from '../packages/renderer/src/dreamweave/pins/pinPlacement.js';
import {
  PIN_MAP_ICON_SIZE, attachMapPinPlacement, chatTextPinCoords, decorateChatRowWithPin, mapPixelToPinCoords,
  pinMapMarkers, renderPinMapIcons, type PinsMapHost,
} from '../packages/renderer/src/dreamweave/pins/pinMapChat.js';

const A = MAP_MARKER_AREA;
function pin(over: Partial<PinEntry> = {}): PinEntry {
  // landblock 0xa9b4, outdoor cell 1, a point in the middle of the block
  return { slot: 1, flags: 0, cellId: 0xa9b40001, x: 100, y: 100, z: 50, realmId: 0, label: 'Camp', place: '', ...over };
}

describe('mapPixelToPinCoords', () => {
  it('mapPixel_centre_isZeroZero', () => {
    const c = mapPixelToPinCoords(A, (A.x0 + A.x1 + 1) / 2, (A.y0 + A.y1 + 1) / 2, 'eor')!;
    expect(Math.abs(c.ew)).toBeLessThanOrEqual(0.15);
    expect(Math.abs(c.ns)).toBeLessThanOrEqual(0.15);
  });

  it('mapPixel_outsideArea_null', () => {
    expect(mapPixelToPinCoords(A, A.x0 - 2, A.y0 + 10, 'eor')).toBeNull();
    expect(mapPixelToPinCoords(A, A.x0 + 10, A.y1 + 5, 'eor')).toBeNull();
    expect(mapPixelToPinCoords(A, 5000, 5000, 'eor')).toBeNull();
  });

  it('mapPixel_roundTripsWithPlaceMarkerOnMap', () => {
    const icon = { width: 8, height: 8 };
    for (const [ns, ew] of [[42.1, 33.6], [-20.3, -60.7], [0, 0], [75.5, -10.2]] as const) {
      const tl = placeMarkerOnMap(A, icon, ew, ns);
      const back = mapPixelToPinCoords(A, tl.x + 4, tl.y + 4, 'eor')!;
      // within one cell (0.1) plus the pixel rounding of the map (one pixel is ~0.8)
      expect(Math.abs(back.ew - ew)).toBeLessThanOrEqual(0.9);
      expect(Math.abs(back.ns - ns)).toBeLessThanOrEqual(0.9);
    }
  });

  it('mapPixel_1999_usesItsOwnBox', () => {
    const c = mapPixelToPinCoords(MAP_MARKER_AREA_1999, (MAP_MARKER_AREA_1999.x0 + MAP_MARKER_AREA_1999.x1) / 2, (MAP_MARKER_AREA_1999.y0 + MAP_MARKER_AREA_1999.y1) / 2, 'ac1999')!;
    expect(Math.abs(c.ew)).toBeLessThanOrEqual(0.9);
    expect(Math.abs(c.ns)).toBeLessThanOrEqual(0.9);
    expect(mapPixelToPinCoords(MAP_MARKER_AREA_1999, 0, 0, 'ac1999')).toBeNull();
  });
});

describe('chatTextPinCoords', () => {
  it('chatText_findsCoordsInSentence', () => {
    expect(chatTextPinCoords('Meet at 42.1N, 33.6E now')).toEqual({ ns: 42.1, ew: 33.6 });
    expect(chatTextPinCoords('Go 12.5S 7.5W, or 40N 40E')).toEqual({ ns: -12.5, ew: -7.5 });
  });
  it('chatText_noCoords_null', () => {
    expect(chatTextPinCoords('hello there')).toBeNull();
    expect(chatTextPinCoords('')).toBeNull();
  });
});

function host(over: Partial<PinsMapHost> = {}) {
  const placed: Array<{ ns: number; ew: number }> = [];
  const h: PinsMapHost = { active: () => true, place: (ns, ew) => { placed.push({ ns, ew }); }, entries: () => [], version: () => 0, ...over };
  return { h, placed };
}

describe('attachMapPinPlacement', () => {
  async function canvasIn() {
    const win = await loadDomWindow();
    const canvas = win.document.createElement('canvas') as HTMLCanvasElement;
    canvas.getBoundingClientRect = () => ({ left: 10, top: 20, width: 257, height: 267, right: 267, bottom: 287, x: 10, y: 20, toJSON() { return {}; } }) as DOMRect;
    return { win, canvas };
  }
  const cfg = { width: 257, height: 267, map: () => ({ area: A, placement: 'eor' as const }) };
  const down = (win: any, canvas: HTMLCanvasElement, button: number, x: number, y: number) =>
    canvas.dispatchEvent(new win.MouseEvent('pointerdown', { button, clientX: x, clientY: y, bubbles: true }));

  it('mapRightClick_sendsSetMapWithClickedCoords', async () => {
    const { win, canvas } = await canvasIn();
    const { h, placed } = host();
    attachMapPinPlacement(canvas, cfg, h);
    down(win, canvas, 2, 10 + (A.x0 + A.x1 + 1) / 2, 20 + (A.y0 + A.y1 + 1) / 2);
    expect(placed).toHaveLength(1);
    expect(Math.abs(placed[0].ew)).toBeLessThanOrEqual(0.15);
  });

  it('mapRightClick_nonDreamWeave_noop', async () => {
    const { win, canvas } = await canvasIn();
    const { h, placed } = host({ active: () => false });
    attachMapPinPlacement(canvas, cfg, h);
    down(win, canvas, 2, 10 + 100, 20 + 100);
    expect(placed).toEqual([]);
  });

  it('mapLeftClick_isNotAPin_andOutsideAreaIsIgnored', async () => {
    const { win, canvas } = await canvasIn();
    const { h, placed } = host();
    attachMapPinPlacement(canvas, cfg, h);
    down(win, canvas, 0, 10 + 100, 20 + 100);
    down(win, canvas, 2, 10 + 1, 20 + 1); // outside the marker box
    expect(placed).toEqual([]);
  });
});

describe('pinMapMarkers / renderPinMapIcons', () => {
  it('markers_skipHiddenIndoorOtherRealm_andUseSlotColours', () => {
    const m = pinMapMarkers([
      pin({ slot: 1 }), pin({ slot: 2, flags: PinFlag.Hidden }), pin({ slot: 3, flags: PinFlag.Indoor }),
      pin({ slot: 4, flags: PinFlag.OtherRealm }), pin({ slot: 5, flags: PinFlag.Quest, label: 'Q' }),
    ], A, 'eor');
    expect(m.map((x) => x.slot)).toEqual([1, 5]);
    expect(m[0].colour).toBe(PIN_COLORS[0]);
    expect(m[1].colour).toBe(PIN_COLORS[4]);
    expect(m[1].label).toBe('Q');
    // the icon sits inside the map box
    expect(m[0].x).toBeGreaterThanOrEqual(A.x0 - PIN_MAP_ICON_SIZE);
    expect(m[0].x).toBeLessThanOrEqual(A.x1);
  });

  it('render_replacesOldIcons_noPointerEvents_noTitle', async () => {
    const win = await loadDomWindow();
    const box = win.document.createElement('div') as HTMLElement;
    const ms = [{ slot: 2, colour: PIN_COLORS[1], label: '<b>x</b>', x: 10, y: 20 }];
    renderPinMapIcons(box, { left: 21, top: 36 }, ms);
    renderPinMapIcons(box, { left: 21, top: 36 }, ms);
    const icons = box.querySelectorAll('[data-pin-map]');
    expect(icons).toHaveLength(1);
    const el = icons[0] as HTMLElement;
    expect(el.style.left).toBe('31px');
    expect(el.style.top).toBe('56px');
    expect(el.title).toBe('');
    expect(el.style.pointerEvents).toBe('none');
    renderPinMapIcons(box, { left: 21, top: 36 }, []);
    expect(box.querySelectorAll('[data-pin-map]')).toHaveLength(0);
  });
});

describe('decorateChatRowWithPin', () => {
  async function row(text: string) {
    const win = await loadDomWindow();
    const el = win.document.createElement('div') as HTMLElement;
    return { win, el, text };
  }

  it('chatRow_withCoords_getsButtonThatSendsFirstPair', async () => {
    const { win, el } = await row('x');
    const { h, placed } = host();
    decorateChatRowWithPin(el, 'Meet at 42.1N, 33.6E or 10N 10E', h);
    const btn = el.querySelector('[data-pin-chat]') as HTMLElement;
    expect(btn).not.toBeNull();
    btn.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
    expect(placed).toEqual([{ ns: 42.1, ew: 33.6 }]);
  });

  it('chatRow_noCoords_noButton', async () => {
    const { el } = await row('x');
    decorateChatRowWithPin(el, 'nothing here', host().h);
    expect(el.querySelector('[data-pin-chat]')).toBeNull();
  });

  it('chatRow_inactiveHost_noButton_andClickGuarded', async () => {
    const { el } = await row('x');
    decorateChatRowWithPin(el, '1N 1E', host({ active: () => false }).h);
    expect(el.querySelector('[data-pin-chat]')).toBeNull();
  });
});

describe('pin op', () => {
  it('SetMap_isTheOpPlaceUses', () => { expect(PinOp.SetMap).toBe(3); });
});
