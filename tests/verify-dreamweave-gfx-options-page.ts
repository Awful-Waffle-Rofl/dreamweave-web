/**
 * DreamWeave graphics tiers in the real GameUI Options panel (happy-dom, no dats): the URL gate decides whether the
 * tier buttons or the retail layout shows, and the slow prompt's no-persist opener leaves the saved Options tab alone.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mountGameUI, stubLayoutRender, type GameUIFixture } from './_harness/gameui.js';
import { setEdition, resetEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { createGfxSettings } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { configString } from '../packages/renderer/src/ui/OptionsStrings.js';
import { TEXT_MODE_HINT, TEXT_MODE_STORAGE_KEY, textModeStore } from '../packages/renderer/src/dreamweave/ui/vectorText/textMode.js';

const gate = vi.hoisted(() => ({ open: true }));
vi.mock('../packages/renderer/src/dreamweave/gfx/GfxSettings.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../packages/renderer/src/dreamweave/gfx/GfxSettings.js')>();
  return { ...orig, gfxUiEnabled: (u: string | URL | null | undefined) => (gate.open ? orig.gfxUiEnabled(u) : false) };
});

const OPT_IDS = [
  0x10000208, 0x10000210, 0x10000211, 0x10000212, 0x10000213, 0x10000216, 0x10000217,
  0x10000218, 0x1000021a, 0x1000021d, 0x10000220, 0x10000221, 0x10000222, 0x1000050c,
  0x10000520, 0x10000521, 0x1000020d, 0x1000020e, 0x1000050b, 0x1000020f,
];

describe('GameUI Options: tier buttons gate and no-persist config opener', () => {
  let H: GameUIFixture;
  beforeAll(async () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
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
    H.ui.setGfxController(createGfxSettings({ storage: null }), () => false);
  });
  afterAll(() => { H.teardown(); resetEdition(); });

  const hasTiers = (): boolean => !!H.ui.optionsPanel?.querySelector('[data-dw-gfx-tiers]');
  const savedTab = (): unknown => {
    const raw = H.win.localStorage.getItem('ac_options_settings_v1');
    return raw ? JSON.parse(raw).optionsTab : undefined;
  };

  it('gate closed: the retail Graphics layout shows, no tier buttons', () => {
    gate.open = false;
    H.ui.showOptionsConfigPage(false);
    expect(H.ui.optionsPanelPage).toBe('config');
    expect(hasTiers()).toBe(false);
    expect(H.ui.optionsPanel?.querySelector('[data-dw-text-modes]')).toBeNull();   // the Text and art row belongs to the DreamWeave layout
    H.ui.toggleOptionsPanel();
    expect(H.ui.optionsPanelPage).toBeNull();
  });
  it('gate open: one Text and art: Sharp / Classic / Auto row sits after the tier rows, lit on Sharp, and a click stores the choice', () => {
    gate.open = true;
    H.ui.showOptionsConfigPage(false);
    const panel = H.ui.optionsPanel!;
    const groups = panel.querySelectorAll('[data-dw-text-modes]');
    expect(groups).toHaveLength(1);
    const group = groups[0] as HTMLElement;
    const before = (a: Node, b: Node): boolean => !!(a.compareDocumentPosition(b) & 4);
    expect(before(panel.querySelector('[data-dw-gfx-tiers]')!, group)).toBe(true);
    expect(before(panel.querySelector('[data-option-key="landscapeTextureDetail"]')!, group)).toBe(true);
    expect(group.closest('.dw-text-mode-wrap')?.textContent).toContain(TEXT_MODE_HINT);
    expect(group.closest('.dw-text-mode-wrap')?.querySelector('.dw-text-mode-label')?.textContent).toBe('Text and art:');
    const btn = (m: string) => group.querySelector(`button[data-text-mode="${m}"]`) as HTMLButtonElement;
    expect(btn('sharp').getAttribute('aria-pressed')).toBe('true');
    try {
      btn('classic').click();
      expect(textModeStore().get()).toBe('classic');
      expect(H.win.localStorage.getItem(TEXT_MODE_STORAGE_KEY)).toBe('classic');
      expect(btn('classic').getAttribute('aria-pressed')).toBe('true');
    } finally {
      textModeStore().set('sharp');
    }
    H.ui.toggleOptionsPanel();
  });
  it('gate open: the tier buttons show', () => {
    gate.open = true;
    H.ui.showOptionsConfigPage(false);
    expect(hasTiers()).toBe(true);
    H.ui.toggleOptionsPanel();
  });
  it('gate open: Full Screen, Sync, Screen Brightness and Multiple Pass Alpha sit above the tier buttons, then a gap, then the tier rows', () => {
    gate.open = true;
    H.ui.showOptionsConfigPage(false);
    const panel = H.ui.optionsPanel!;
    const tiers = panel.querySelector('[data-dw-gfx-tiers]')!;
    const row = (k: string): Element => panel.querySelector(`[data-option-key="${k}"]`)!;
    const before = (a: Node, b: Node): boolean => !!(a.compareDocumentPosition(b) & 4);
    const top = ['fullScreen', 'syncWithRefreshRate', 'screenBrightness', 'multiPassAlpha'].map(row);
    for (const el of top) expect(el).toBeTruthy();
    for (let i = 1; i < top.length; i++) expect(before(top[i - 1], top[i])).toBe(true);
    // The display rows follow the section header, and the light gap sits right after Multiple Pass Alpha,
    // ahead of the tier buttons.
    // The display rows come directly under the Graphics Options header.
    const gfxHeader = [...panel.querySelectorAll('.options-section-header')]
      .find((h) => h.querySelector(`[data-ac-run-text="${configString('graphicsSection')}"]`));
    expect(gfxHeader).toBeTruthy();
    expect(top[0].previousElementSibling).toBe(gfxHeader);
    const gap = panel.querySelector('.options-gap')!;
    expect(gap).toBeTruthy();
    expect(top[3].nextElementSibling).toBe(gap);
    expect(before(gap, tiers)).toBe(true);
    const landscape = row('landscapeTextureDetail');
    expect(landscape).toBeTruthy();
    expect(before(tiers, landscape)).toBe(true);
    H.ui.toggleOptionsPanel();
  });
  it('showOptionsConfigPage(false) opens Config without saving the tab; the default path saves it', () => {
    H.win.localStorage.clear();
    H.ui.optionsSettings.optionsTab = 'gameplay';
    H.ui.showOptionsConfigPage(false);
    expect(H.ui.optionsPanelPage).toBe('config');
    expect(savedTab()).toBeUndefined();
    expect(H.ui.optionsSettings.optionsTab).toBe('gameplay');
    H.ui.toggleOptionsPanel();
    H.ui.showOptionsConfigPage();
    expect(savedTab()).toBe('config');
    H.ui.toggleOptionsPanel();
  });
  it('the Distant Trees box is listed in the tier rows; a click, a bulk apply and opening the page all reach the host', () => {
    gate.open = true;
    const seen: unknown[] = [];
    H.ui.setUIHost({ setFarScenery: (v: unknown) => { seen.push(v); return true; } });
    H.ui.optionsSettings.farScenery = false;
    H.ui.showOptionsConfigPage(false);
    const row = () => H.ui.optionsPanel!.querySelector('[data-option-key="farScenery"]') as HTMLElement;
    expect(row()).toBeTruthy();
    expect(row().querySelector('[data-ac-run-text="Distant Trees"]')).toBeTruthy();
    expect(seen.at(-1)).toBe(false); // opening applies the stored value
    H.ui.applyOptionsBulk({ farScenery: true }, false);
    expect(H.ui.optionsSettings.farScenery).toBe(true);
    expect(seen.at(-1)).toBe(true);
    H.ui.applyOptionsBulk({ farScenery: false }, false);
    expect(seen.at(-1)).toBe(false);
    H.ui.toggleOptionsPanel();
    gate.open = false;
    H.ui.showOptionsConfigPage(false);
    expect(row()).toBeNull(); // the retail page has no such row
    H.ui.toggleOptionsPanel();
    gate.open = true;
  });
  it('the Distant Terrain Detail row is listed in the tier rows, shows the stored value, and a bulk apply reaches the host', () => {
    gate.open = true;
    const seen: unknown[] = [];
    H.ui.setUIHost({ setFarTerrainDetail: (v: unknown) => { seen.push(v); return true; } });
    H.ui.optionsSettings.farTerrainDetail = 0;
    H.ui.showOptionsConfigPage(false);
    const row = H.ui.optionsPanel!.querySelector('[data-option-key="farTerrainDetail"]') as HTMLElement | null;
    expect(row).toBeTruthy();
    expect(row!.dataset.optionValue).toBe('Retail');
    expect(seen.at(-1)).toBe(0); // opening applies the stored value
    H.ui.applyOptionsBulk({ farTerrainDetail: 2 }, false);
    expect(H.ui.optionsSettings.farTerrainDetail).toBe(2);
    expect(seen.at(-1)).toBe(2);
    H.ui.toggleOptionsPanel();
    H.ui.showOptionsConfigPage(false);
    const row2 = H.ui.optionsPanel!.querySelector('[data-option-key="farTerrainDetail"]') as HTMLElement;
    expect(row2.dataset.optionValue).toBe(configString('high'));
    H.ui.toggleOptionsPanel();
    H.ui.optionsSettings.farTerrainDetail = 0;
  });
});
