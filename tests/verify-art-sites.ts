// @vitest-environment happy-dom
/**
 * Sharp text and art, part A2: the art sites read the zoom rule (dreamweave/ui/art/artRendering.ts). Behaviour only:
 * the URL helper, buildTexBgStyle's output, the DOM a real GameUI builds (inventory cells, spell bar cell, item icon),
 * the page install, and the upstream edition leaving the variable alone.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';
import {
  ART_CHROME,
  ART_PIXEL,
  ART_VAR,
  artRenderingForUrl,
  installPageArtPolicy,
} from '../packages/renderer/src/dreamweave/ui/art/artRendering.js';
import { buildTexBgStyle } from '../packages/renderer/src/ui/GameUI.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';

const PNG = 'data:image/png;base64,AAA';
const JPEG = 'data:image/jpeg;base64,AAA';
const DW = { edition: 'dreamweave', features: { automation: false, telemetry: false } } as never;
const rootVar = (): string => document.documentElement.style.getPropertyValue(ART_VAR);

afterEach(() => { resetEdition(); document.documentElement.style.removeProperty(ART_VAR); });

describe('artRenderingForUrl', () => {
  it('is the chrome rule for a PNG, a null and an undefined url', () => {
    expect(artRenderingForUrl(PNG)).toBe(ART_CHROME);
    expect(artRenderingForUrl(null)).toBe(ART_CHROME);
    expect(artRenderingForUrl(undefined)).toBe(ART_CHROME);
  });
  it('leaves a JPEG backdrop to the browser default (empty string)', () => {
    expect(artRenderingForUrl(JPEG)).toBe('');
  });
});

describe('buildTexBgStyle', () => {
  it('carries the chrome rule for a PNG texture', () => {
    expect(buildTexBgStyle(PNG, 'transparent').imageRendering).toBe(ART_CHROME);
  });
  it('clears image-rendering for a JPEG texture', () => {
    expect(buildTexBgStyle(JPEG, 'transparent').imageRendering).toBe('');
  });
  it('has no image-rendering without a texture (the fallback shorthand only)', () => {
    expect(buildTexBgStyle(null, 'rgba(1,2,3,1)')).toEqual({ background: 'rgba(1,2,3,1)' });
  });
});

describe('the art sites of a real GameUI', () => {
  let fx: GameUIFixture;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ui: any;
  beforeAll(async () => {
    setEdition(DW);
    fx = await mountGameUI();
    ui = fx.ui;
    ui.getItemIconURL = () => PNG;
    ui.getUiIconURL = () => PNG;
    ui.layoutRenderer = {
      render: () => null,   // no layout: the spell bar cell builds its own recess
      renderPanel: (_id: number, parent: HTMLElement) => {
        const root = fx.win.document.createElement('div');
        parent.appendChild(root);
        const elements = new Map<number, HTMLElement>();
        for (const id of [0x100001d0, 0x100001cd, 0x100001ce, 0x100001cf]) {
          const el = fx.win.document.createElement('div');
          root.appendChild(el);
          elements.set(id, el);
        }
        return { root, elements, setText: () => {}, close: () => { root.remove(); } };
      },
    };
  });
  afterAll(() => { resetEdition(); fx?.teardown(); });

  const arts = (root: ParentNode): HTMLElement[] =>
    [...root.querySelectorAll('*')].filter((e) => (e as HTMLElement).style?.imageRendering) as HTMLElement[];

  it('an item icon is drawn with the zoom rule, not a literal pixelated', () => {
    const el = ui.buildItemIconElement(0x06001022, 32) as HTMLElement;
    expect(el.style.imageRendering).toBe(ART_PIXEL);
  });

  it('an opened inventory has art cells on the rule and none on a literal pixelated', () => {
    ui.setInventoryData([{
      id: 0x80000b01, weenieClassId: 1, name: 'Sword', value: 1, burden: 1, iconDid: 0x06001022,
      stackSize: 1, maxStackSize: 1, stackable: false, containerId: 0x50000001,
    }], [], 1, 100);
    if (!ui.inventoryPanelHandle) ui.toggleInventory(); else ui.renderInventoryPanel();
    const cell = ui.inventoryPanelHandle.elements.get(0x100001cf).querySelector('[data-ac-item-surface="pack"]') as HTMLElement;
    expect(cell).not.toBeNull();
    const found = arts(ui.inventoryPanelHandle.root);
    expect(found.length).toBeGreaterThan(0);
    expect(found.some((e) => e.style.imageRendering === ART_PIXEL)).toBe(true);
    for (const e of found) expect([ART_PIXEL, ART_CHROME]).toContain(e.style.imageRendering);
  });

  it('a spell bar cell carries the zoom rule', () => {
    const slot = fx.win.document.createElement('div') as HTMLElement;
    fx.win.document.body.appendChild(slot);
    ui.renderSpellBarSlot(slot, 0);
    expect(slot.style.imageRendering).toBe(ART_PIXEL);
    slot.remove();
  });

  it('no element of the whole HUD has a literal pixelated except a bitmap-text canvas', () => {
    for (const e of arts(fx.container)) {
      if (e.style.imageRendering !== 'pixelated') continue;
      expect(e.tagName).toBe('CANVAS');
    }
  });
});

describe('the page install', () => {
  it('in DreamWeave, a sharp-or-auto page at whole dpr 2 writes the variable on the root', () => {
    setEdition(DW);
    const had = window.devicePixelRatio;
    Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true });
    try {
      const off = installPageArtPolicy();
      expect(rootVar()).toBe('pixelated');   // the shared text setting defaults to Sharp
      off();
      expect(rootVar()).toBe('');
    } finally { Object.defineProperty(window, 'devicePixelRatio', { value: had, configurable: true }); }
  });

  it('upstream: nothing writes --dw-art-ir, whatever the ratio', () => {
    setEdition({ edition: 'webac', features: { automation: true } } as never);
    Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true });
    try {
      const off = installPageArtPolicy();
      expect(rootVar()).toBe('');
      expect(document.documentElement.getAttribute('style') ?? '').not.toContain(ART_VAR);
      off();
    } finally { Object.defineProperty(window, 'devicePixelRatio', { value: 1, configurable: true }); }
  });
});
