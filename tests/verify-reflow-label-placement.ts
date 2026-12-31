/**
 * A label sits at pixel offsets computed from its element's width when it is
 * drawn (UIElement_Text::CalcJustification @ 00467260). A reflow that resizes
 * the element (UIElement::UpdateForParentSizeChange @ 00462640) has to move
 * it, or the text stays where the old width put it: the floaty vitals'
 * numbers slid to the end of a widened bar, and a window title ran under the
 * close button.
 */
// @vitest-environment happy-dom
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync } from 'node:fs';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import {
  parseLayoutDesc, parseMasterProperty, setMasterPropertyTypes,
  type ElementDesc, type LayoutDescData,
} from '../packages/dat-parser/src/file-types/LayoutDesc.js';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { LayoutRenderer, type LayoutHandle } from '../packages/renderer/src/ui/LayoutRenderer.js';

/** 10 px glyphs, 16 px tall. */
const FONT = {
  isReady: true,
  needsRebuild: false,
  lineHeight: 16,
  outlinePadding: { x: 0, y: 0 },
  measureText: (t: string) => t.length * 10,
  renderTextToCanvas: (t: string) => {
    const c = document.createElement('canvas');
    c.width = t.length * 10;
    c.height = 16;
    return c;
  },
} as never;

const canvasOf = (handle: LayoutHandle, id: number): HTMLCanvasElement =>
  handle.elements.get(id)!.querySelector<HTMLCanvasElement>(':scope > .layout-text > canvas')!;

/** Where the drawn text sits against where a centred label of its element's CURRENT width belongs. */
function centring(handle: LayoutHandle, id: number, text: string): { left: number; expected: number; width: number } {
  const width = parseFloat(handle.elements.get(id)!.style.width);
  return {
    left: parseFloat(canvasOf(handle, id).style.left),
    expected: (width >> 1) - ((text.length * 10) >> 1),
    width,
  };
}

/** Centred to within retail's two integer halvings plus its default margins. */
function expectCentred(handle: LayoutHandle, id: number, text: string): void {
  const c = centring(handle, id, text);
  expect(Math.abs(c.left - c.expected), `text at ${c.left} in a ${c.width} px element`).toBeLessThanOrEqual(2);
}

function desc(id: number, x: number, width: number, extra: Partial<ElementDesc> = {}): ElementDesc {
  return {
    elementId: id, type: 0, x, y: 0, width, height: 26, zLevel: 0, uiReadOrder: 0,
    leftEdge: 1, topEdge: 1, rightEdge: 1, bottomEdge: 2, incorporationFlags: 0x1f,
    baseElement: 0, baseLayoutId: 0, defaultState: 0, passToChildren: false,
    properties: new Map(), media: [], states: new Map(), children: new Map(), ...extra,
  } as unknown as ElementDesc;
}

describe('a reflowed label stays justified (synthetic layout)', () => {
  const ROOT = 1;
  const TEXT = 2;
  const LAYOUT = 0x21000999;

  function render(extra: Partial<ElementDesc> = {}): { handle: LayoutHandle; host: HTMLElement } {
    const r = new LayoutRenderer({ getFileData: () => null } as unknown as DatDatabase, {} as never, FONT);
    const root = desc(ROOT, 0, 400, { children: new Map([[TEXT, desc(TEXT, 0, 400, { rightEdge: 1, ...extra })]]) });
    const layout = { id: LAYOUT, width: 400, height: 26, elements: new Map([[ROOT, root]]) } as unknown as LayoutDescData;
    (r as unknown as { layoutCache: Map<number, LayoutDescData> }).layoutCache.set(LAYOUT, layout);
    const host = document.createElement('div');
    return { handle: r.render(LAYOUT, host, { subtreeElementId: ROOT })!, host };
  }

  it('widening and narrowing the window moves the drawn text with its element', () => {
    const { handle } = render();
    handle.setText(TEXT, '499/499');
    expectCentred(handle, TEXT, '499/499');
    for (const w of [700, 1200, 360, 460]) {
      handle.resizeSubtree!(w, 26);
      expect(parseFloat(handle.elements.get(TEXT)!.style.width)).toBe(w);
      expectCentred(handle, TEXT, '499/499');
    }
  });

  it('moves the text drawn on the resized subtree root itself', () => {
    const { handle } = render();
    handle.setText(ROOT, 'Apple');
    handle.resizeSubtree!(700, 26);
    expectCentred(handle, ROOT, 'Apple');
  });

  /** A label with the p199 "..." trailer: what it draws depends on its width. */
  const truncating = () => render({ properties: new Map([[199, { valueString: { stringId: 1 } }]]) as never });
  const LONG = 'A title far longer than a narrow box';

  it('cuts a truncating label again when its width changes', () => {
    const { handle } = truncating();
    handle.setText(TEXT, LONG);
    expect(canvasOf(handle, TEXT).dataset.acFullText).toBeUndefined();
    handle.resizeSubtree!(150, 26);
    expect(canvasOf(handle, TEXT).dataset.acFullText).toBe(LONG);
    expect(canvasOf(handle, TEXT).width).toBeLessThanOrEqual(150);
    handle.resizeSubtree!(600, 26);
    expect(canvasOf(handle, TEXT).dataset.acFullText).toBeUndefined();
    expectCentred(handle, TEXT, LONG);
  });

  it('keeps the drawn canvas of a truncating label when only the height changes', () => {
    const { handle } = truncating();
    handle.setText(TEXT, LONG);
    const drawn = canvasOf(handle, TEXT);
    const top = drawn.style.top;
    handle.resizeElement!(TEXT, 400, 60);
    expect(canvasOf(handle, TEXT)).toBe(drawn);
    expect(drawn.style.top).not.toBe(top);
  });

  for (const [kind, make] of [['plain', () => render()], ['truncating', truncating]] as const) {
    it(`leaves a label built by hand over a ${kind} element alone`, () => {
      const { handle } = make();
      handle.setText(TEXT, 'OLD');
      const el = handle.elements.get(TEXT)!;
      el.querySelector(':scope > .layout-text')!.remove();
      // The shape GameUI builds: its own .layout-text wrapper with a rendered canvas inside.
      const byHand = document.createElement('div');
      byHand.className = 'layout-text';
      byHand.appendChild(document.createElement('canvas'));
      el.appendChild(byHand);
      handle.resizeSubtree!(150, 26);
      expect([...el.querySelectorAll(':scope > .layout-text')]).toEqual([byHand]);
    });
  }

  it('resizeElement moves the text of the element it resizes', () => {
    const { handle } = render();
    handle.setText(TEXT, 'Apple');
    handle.resizeElement!(TEXT, 100, 26);
    expectCentred(handle, TEXT, 'Apple');
  });
});

const HAVE_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.local);

describe.skipIf(!HAVE_DATS)('a reflowed label stays justified (DAT layouts)', () => {
  let renderer: LayoutRenderer;
  beforeAll(() => {
    const portal = openDat(DAT_PATHS.portal);
    const lang = openDat(DAT_PATHS.local);
    setMasterPropertyTypes(parseMasterProperty(portal.getReader(0x39000001)));
    expect(parseLayoutDesc(new DatReader(lang.getFileData(0x21000075)!))).toBeTruthy();
    renderer = new LayoutRenderer(lang, { getTextureDataURL: () => null, getTextureDataURLWithAlpha: () => null } as never, FONT);
  });

  const VITAL_TEXTS = [0x100000eb, 0x100000ed, 0x100000ef];

  for (const [name, layoutId, rootId, authored, widths] of [
    ['side by side', 0x21000075, 0x100006d4, 460, [700, 1200, 360, 460]],
    ['stacked', 0x2100006c, 0x100005f9, 160, [360, 460, 610, 160]],
  ] as const) {
    it(`vitals numbers stay centred on their bars, ${name}`, () => {
      const handle = renderer.render(layoutId, document.createElement('div'), { subtreeElementId: rootId })!;
      for (const id of VITAL_TEXTS) handle.setText(id, '499/499');
      const seen = new Set<number>();
      for (const w of [authored, ...widths]) {
        handle.resizeSubtree!(w, name === 'stacked' ? 58 : 26);
        for (const id of VITAL_TEXTS) expectCentred(handle, id, '499/499');
        seen.add(parseFloat(handle.elements.get(VITAL_TEXTS[0])!.style.width));
      }
      // The bars really did change width, so the check above could have failed.
      expect(seen.size).toBeGreaterThan(2);
    });
  }

  it("the assess window's title stays centred at 310, 400 and 600 wide, whenever it was set", () => {
    const TITLE = 0x1000012d;
    const title = 'Full Bag of Green Garnet';
    const handle = renderer.render(0x2100006b, document.createElement('div'), { subtreeElementId: 0x100005f2 })!;
    handle.setText(TITLE, title);
    const height = 400;
    const seen = new Set<number>();
    for (const w of [600, 310, 400, 600]) {
      handle.resizeSubtree!(w, height);
      expectCentred(handle, TITLE, title);
      seen.add(parseFloat(handle.elements.get(TITLE)!.style.width));
    }
    expect(seen.size).toBeGreaterThan(2);
  });
});
