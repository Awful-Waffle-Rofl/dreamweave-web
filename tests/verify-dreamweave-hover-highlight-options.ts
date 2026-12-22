/**
 * DreamWeave "Highlight objects under the mouse" Options row: DreamWeave edition only, shows the value in force
 * (on for Low/Medium/High, off for Classic until chosen), a click stores an explicit choice in its own store and never
 * reaches the shared options save.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mountGameUI, stubLayoutRender, type GameUIFixture } from './_harness/gameui.js';
import { setEdition, resetEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { createGfxSettings } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import {
  HOVER_HIGHLIGHT_OPTION_KEY, HOVER_HIGHLIGHT_OPTION_LABEL, HOVER_HIGHLIGHT_STORE_KEY, isHoverHighlightEnabled, readHoverHighlightSettings, resetHoverHighlightMemory,
} from '../packages/renderer/src/dreamweave/hover/hoverHighlightSettings.js';

const OPT_IDS = [
  0x10000208, 0x10000210, 0x10000211, 0x10000212, 0x10000213, 0x10000216, 0x10000217,
  0x10000218, 0x1000021a, 0x1000021d, 0x10000220, 0x10000221, 0x10000222, 0x1000050c,
  0x10000520, 0x10000521, 0x1000020d, 0x1000020e, 0x1000050b, 0x1000020f,
];

describe('GameUI Options: hover highlight row', () => {
  let H: GameUIFixture;
  beforeAll(async () => {
    H = await mountGameUI();
    const doc = H.win.document;
    H.ui.layoutRenderer = {
      renderPanel: (_id: number, parent: HTMLElement) => {
        const root = doc.createElement('div');
        parent.appendChild(root);
        const elements = new Map<number, HTMLElement>();
        for (const id of OPT_IDS) { const el = doc.createElement('div'); root.appendChild(el); elements.set(id, el); }
        return {
          root, elements, setState: () => {}, setText: () => {}, setInteractive: () => {}, setVisible: () => {},
          setTexture: () => {}, onClick: () => {}, close: () => { root.remove(); },
        };
      },
      render: stubLayoutRender(H.win.document),
    };
  });
  afterAll(() => { H.teardown(); resetEdition(); });
  const clean = (): void => { resetHoverHighlightMemory(); H.win.localStorage.removeItem(HOVER_HIGHLIGHT_STORE_KEY); resetEdition(); H.ui.setGfxController(null); };
  beforeEach(clean);
  afterEach(clean);

  const KEY = HOVER_HIGHLIGHT_OPTION_KEY;
  const row = (): HTMLElement | null => H.ui.optionsPanel?.querySelector(`[data-option-key="${KEY}"]`) ?? null;
  const open = (): void => {
    if (H.ui.optionsPanelPage !== null) H.ui.toggleOptionsPanel();
    H.ui.showOptionsConfigPage(false);
  };
  const dw = (): void => setEdition({ edition: 'dreamweave', features: { automation: false } });
  const withPreset = (p: 'classic' | 'low' | 'medium' | 'high'): void => {
    const c = createGfxSettings({ storage: null });
    c.setPreset(p, { persist: false });
    H.ui.setGfxController(c, () => false);
  };

  it('DreamWeave edition has the row in the shipped words; the webac edition does not', () => {
    dw(); withPreset('high'); open();
    expect(row()).not.toBeNull();
    expect(row()!.textContent).toContain('Highlight objects under the mouse');
    expect(HOVER_HIGHLIGHT_OPTION_LABEL).toBe('Highlight objects under the mouse');
    setEdition({ edition: 'webac', features: { automation: true } });
    open();
    expect(row()).toBeNull();
  });
  it('the row shows the effective value: on under Low, Medium and High, off under Classic', () => {
    for (const [p, on] of [['classic', '0'], ['low', '1'], ['medium', '1'], ['high', '1']] as const) {
      clean(); dw(); withPreset(p); open();
      expect(row()!.dataset.optionOn, p).toBe(on);
    }
  });
  it('clicking stores an explicit choice that wins on the next open, and the key never reaches the shared options save', () => {
    dw(); withPreset('high'); open();
    row()!.click();
    expect(readHoverHighlightSettings()).toMatchObject({ explicit: true, style: 0 });
    expect(isHoverHighlightEnabled('high')).toBe(false);
    open();
    expect(row()!.dataset.optionOn).toBe('0');
    H.ui.saveOptionsSettings?.();
    const raw = H.win.localStorage.getItem('ac_options_settings_v1');
    expect(raw).not.toBeNull();
    expect(Object.keys(JSON.parse(raw!))).not.toContain(KEY);
  });
  it('turning it on under Classic is an explicit choice that holds', () => {
    dw(); withPreset('classic'); open();
    row()!.click();
    expect(readHoverHighlightSettings()).toMatchObject({ explicit: true, style: 1 });
    expect(isHoverHighlightEnabled('classic')).toBe(true);
  });
});
