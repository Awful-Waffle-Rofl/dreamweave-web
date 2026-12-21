// @vitest-environment happy-dom
/**
 * Text canvases report their on-screen (CSS) size through one helper (dreamweave/ui/vectorText/canvasCss.ts), so a
 * canvas whose backing store is a multiple of its CSS size lays out, hit-tests and sizes tooltips like a 1:1 one.
 *
 * Covered: the helper (dataset path, fallback, bad data); chat link clicks on a 2x-backed canvas (the click maps to
 * layout px, the reported rect is in client px); DatEditField canvases get an explicit CSS size from the datasets.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { DW_CSS_H, DW_CSS_W, textCanvasCssSize, textCanvasCssStyle, textElementCssSize } from '../packages/renderer/src/dreamweave/ui/vectorText/canvasCss.js';
import {
  installChatLinkListeners, setChatCoordClickHandler, setChatLinkRects, type ChatCoordClick,
} from '../packages/renderer/src/dreamweave/ui/chatLinkClicks.js';
import { wrapChatRun, type ChatMetrics } from '../packages/renderer/src/dreamweave/ui/chatTextLayer.js';
import { attachDatEditField, type DatEditFont } from '../packages/renderer/src/ui/DatEditField.js';

function canvas(w: number, h: number, css?: { w: string; h: string }): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  if (css) { c.dataset[DW_CSS_W] = css.w; c.dataset[DW_CSS_H] = css.h; }
  return c;
}

describe('textCanvasCssSize', () => {
  it('uses the backing size when no datasets are stamped', () => {
    expect(textCanvasCssSize(canvas(40, 12))).toEqual({ width: 40, height: 12 });
  });

  it('uses the stamped CSS size when both are set', () => {
    expect(textCanvasCssSize(canvas(80, 24, { w: '40', h: '12' }))).toEqual({ width: 40, height: 12 });
    expect(DW_CSS_W).toBe('dwCssW');
    expect(DW_CSS_H).toBe('dwCssH');
  });

  it('falls back when one is missing, empty or not a finite number', () => {
    const half = canvas(80, 24); half.dataset[DW_CSS_W] = '40';
    expect(textCanvasCssSize(half)).toEqual({ width: 80, height: 24 });
    expect(textCanvasCssSize(canvas(80, 24, { w: '', h: '' }))).toEqual({ width: 80, height: 24 });
    expect(textCanvasCssSize(canvas(80, 24, { w: 'abc', h: '12' }))).toEqual({ width: 80, height: 24 });
    expect(textCanvasCssSize(canvas(80, 24, { w: 'Infinity', h: '12' }))).toEqual({ width: 80, height: 24 });
  });
});

describe('chat link clicks on a canvas with a backing store larger than its CSS size', () => {
  afterEach(() => { setChatCoordClickHandler(null); document.body.innerHTML = ''; });

  const rig = (css: boolean) => {
    const log = document.createElement('div');
    const c = canvas(200, 40, css ? { w: '100', h: '20' } : undefined);
    log.appendChild(c);
    document.body.appendChild(log);
    // On screen the canvas is 100 x 20 CSS px at (10, 5); link rect is in layout px.
    c.getBoundingClientRect = () => ({ left: 10, top: 5, width: 100, height: 20, right: 110, bottom: 25, x: 10, y: 5, toJSON: () => ({}) });
    setChatLinkRects(c, [{ x: 10, y: 5, w: 20, h: 10, link: { kind: 'coords', start: 0, length: 4, value: '1N 1E' } }] as never);
    installChatLinkListeners(log);
    const clicks: ChatCoordClick[] = [];
    setChatCoordClickHandler((k) => clicks.push(k));
    const click = (x: number, y: number): void => {
      const ev = new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y });
      c.dispatchEvent(ev);
    };
    return { click, clicks };
  };

  it('maps the click to layout px through the CSS size and reports the rect in client px', () => {
    const { click, clicks } = rig(true);
    click(10 + 15, 5 + 8); // layout (15, 8): inside the rect
    expect(clicks).toHaveLength(1);
    expect(clicks[0]!.rect).toEqual({ left: 20, top: 10, width: 20, height: 10 });
  });

  it('a click that is only inside the rect in backing px misses', () => {
    const { click, clicks } = rig(true);
    click(10 + 40, 5 + 12); // layout (40, 12): outside; would be (80, 24) never inside, but (20,6)... guard the other axis
    expect(clicks).toHaveLength(0);
  });

  it('a click outside the rect in layout px is a miss even though it is inside in backing px', () => {
    const { click, clicks } = rig(true);
    click(16, 8); // layout (6, 3): outside x 10..30, y 5..15; read as backing px (x2) it would be (12, 6): inside
    expect(clicks).toHaveLength(0);
  });

  it('without datasets the mapping is the old backing-px one (200 px over 100 CSS px)', () => {
    const { click, clicks } = rig(false);
    click(10 + 15, 5 + 8); // backing (30, 16): outside the rect
    expect(clicks).toHaveLength(0);
    click(10 + 7, 5 + 4); // backing (14, 8): inside
    expect(clicks).toHaveLength(1);
  });
});

describe('DatEditField canvases carry an explicit CSS size', () => {
  afterEach(() => { document.body.innerHTML = ''; });

  it('takes it from the datasets, else from the backing size', () => {
    let stamp = true;
    const font: DatEditFont = {
      lineHeight: 12,
      outlinePadding: { x: 0, y: 0 },
      measureText: (t: string) => t.length * 6,
      renderTextToCanvas: (t: string) => (stamp ? canvas(t.length * 12, 24, { w: String(t.length * 6), h: '12' }) : canvas(t.length * 6, 12)),
    };
    const host = document.createElement('div');
    document.body.appendChild(host);
    const input = document.createElement('input');
    host.appendChild(input);
    const handle = attachDatEditField(input, host, { font, color: '#fff', marginLeft: 0, marginRight: 0 })!;
    input.value = 'abcd';
    let c = handle.layer.querySelector('canvas')!;
    expect(c.style.width).toBe('24px');
    expect(c.style.height).toBe('12px');
    stamp = false;
    input.value = 'abcde';
    c = handle.layer.querySelector('canvas')!;
    expect(c.style.width).toBe('30px');
    expect(c.style.height).toBe('12px');
    handle.destroy();
  });
});

describe('other readers of a text canvas size', () => {
  it('textElementCssSize: inline style first, then the canvas CSS size, 0 for a non-canvas', () => {
    const c = canvas(80, 24, { w: '40', h: '12' });
    expect(textElementCssSize(c)).toEqual({ width: 40, height: 12 });
    c.style.width = '33px';
    expect(textElementCssSize(c)).toEqual({ width: 33, height: 12 });
    expect(textElementCssSize(document.createElement('div'))).toEqual({ width: 0, height: 0 });
  });

  it('textCanvasCssStyle: the canvas style, else its CSS size in px', () => {
    const c = canvas(80, 24, { w: '40', h: '12' });
    expect(textCanvasCssStyle(c)).toEqual({ width: '40px', height: '12px' });
    c.style.width = '50px';
    expect(textCanvasCssStyle(c)).toEqual({ width: '50px', height: '12px' });
  });

  it('wrapChatRun sizes the text layer from the CSS size when the canvas has no inline size', () => {
    const c = canvas(80, 24, { w: '40', h: '12' });
    const metrics: ChatMetrics = { lineHeight: 12, measureText: (t) => t.length * 6, wrapLines: (t) => [t] };
    const wrap = wrapChatRun(c, { text: 'hi', scale: 1, wrapWidth: undefined, metrics, measureNative: () => 6 });
    const layer = wrap.querySelector('.dw-chat-tl') as HTMLElement;
    expect(layer.style.width).toBe('40px');
    expect(layer.style.height).toBe('12px');
  });
});
