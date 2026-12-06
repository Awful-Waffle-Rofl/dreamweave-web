/**
 * DreamWeave item popover Options rows (Item details on hover toggle, Item details delay slider): present in every era
 * in the DreamWeave edition, defaults ON / 250 ms, backed by their own store and never written to the shared options save.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mountGameUI, stubLayoutRender, type GameUIFixture } from './_harness/gameui.js';
import { setEdition, resetEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { eraClientRules } from '../packages/renderer/src/era/EraFeatures.js';
import { eraProfile, EOR_ERA_ID } from '../packages/renderer/src/era/EraProfiles.js';
import {
  ITEM_POPOVER_DWELL_OPTION_KEY, ITEM_POPOVER_DWELL_OPTION_LABEL, ITEM_POPOVER_ENABLED_OPTION_KEY, ITEM_POPOVER_STORE_KEY,
  getItemPopoverSettings, readItemPopoverSettings, setItemPopoverDwellMs, setItemPopoverEnabled,
} from '../packages/renderer/src/dreamweave/ui/itemPopover/settings.js';

const OPT_IDS = [
  0x10000208, 0x10000210, 0x10000211, 0x10000212, 0x10000213, 0x10000216, 0x10000217,
  0x10000218, 0x1000021a, 0x1000021d, 0x10000220, 0x10000221, 0x10000222, 0x1000050c,
  0x10000520, 0x10000521, 0x1000020d, 0x1000020e, 0x1000050b, 0x1000020f,
];

describe('GameUI Options: item popover rows', () => {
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
  beforeEach(() => { H.win.localStorage.removeItem(ITEM_POPOVER_STORE_KEY); resetEdition(); });
  afterEach(() => { H.win.localStorage.removeItem(ITEM_POPOVER_STORE_KEY); resetEdition(); });

  const toggle = (): HTMLElement | null => H.ui.optionsPanel?.querySelector(`[data-option-key="${ITEM_POPOVER_ENABLED_OPTION_KEY}"]`) ?? null;
  const slider = (): HTMLElement | null => H.ui.optionsPanel?.querySelector(`[data-slider-label="${ITEM_POPOVER_DWELL_OPTION_LABEL}"]`) ?? null;
  const open = (): void => {
    if (H.ui.optionsPanelPage !== null) H.ui.toggleOptionsPanel();
    H.ui.showOptionsConfigPage(false);
  };
  const dw = (): void => setEdition({ edition: 'dreamweave', features: { automation: false } });
  /** Click the track at a fraction of its width (happy-dom has no layout: left = 0). */
  const clickAt = (el: HTMLElement, px: number): void => {
    el.dispatchEvent(new H.win.MouseEvent('mousedown', { clientX: px, bubbles: true }));
    H.win.document.dispatchEvent(new H.win.MouseEvent('mouseup', { bubbles: true }));
  };

  it('DreamWeave edition has both rows, toggle ON and slider at the 250 ms default', () => {
    dw();
    open();
    expect(toggle()).not.toBeNull();
    expect(toggle()!.dataset.optionOn).toBe('1');
    expect(slider()).not.toBeNull();
    // (250 - 100) / 900 of the track = 17 percent.
    expect(slider()!.dataset.sliderPos).toBe(String(Math.round(((250 - 100) / 900) * 100)));
  });
  it('rows follow the popover gate: absent under the 1999 client rules, present under end of retail', () => {
    dw();
    try {
      H.ui.setClientRules(eraClientRules(eraProfile('ac1999-retail')));
      expect(H.ui.clientProfile.appraisalText).toBe('ac1999');
      open();
      expect(toggle()).toBeNull();
      expect(slider()).toBeNull();
      H.ui.setClientRules(eraClientRules(eraProfile(EOR_ERA_ID)));
      open();
      expect(toggle()).not.toBeNull();
      expect(slider()).not.toBeNull();
    } finally { H.ui.setClientRules(eraClientRules(null)); }
  });
  it('webac edition has no rows', () => {
    setEdition({ edition: 'webac', features: { automation: true } });
    open();
    expect(toggle()).toBeNull();
    expect(slider()).toBeNull();
  });
  it('seeds the slider from the stored dwell', () => {
    dw();
    H.win.localStorage.setItem(ITEM_POPOVER_STORE_KEY, JSON.stringify({ v: 1, enabled: true, dwellMs: 1000 }));
    open();
    expect(slider()!.dataset.sliderPos).toBe('100');
  });
  it('the toggle writes the popover store and the keys never reach the shared options save', () => {
    dw();
    open();
    toggle()!.click();
    expect(readItemPopoverSettings()).toEqual({ enabled: false, dwellMs: 250 });
    clickAt(slider()!, 1000); // far right: clamps to the top of the track
    expect(readItemPopoverSettings().dwellMs).toBe(1000);
    H.ui.saveOptionsSettings?.();
    const raw = H.win.localStorage.getItem('ac_options_settings_v1');
    expect(raw).not.toBeNull();
    for (const k of [ITEM_POPOVER_ENABLED_OPTION_KEY, ITEM_POPOVER_DWELL_OPTION_KEY]) expect(Object.keys(JSON.parse(raw!))).not.toContain(k);
  });
  it('the slider writes a dwell inside 100..1000, in whole 10 ms steps', () => {
    dw();
    open();
    clickAt(slider()!, -50); // far left
    expect(readItemPopoverSettings().dwellMs).toBe(100);
    clickAt(slider()!, 60);
    const ms = readItemPopoverSettings().dwellMs;
    expect(ms).toBeGreaterThan(100);
    expect(ms).toBeLessThan(1000);
    expect(ms % 10).toBe(0);
  });
  it('blocked storage: the rows seed from the page-held value, not the defaults', () => {
    dw();
    const real = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')!;
    const blocked = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); }, removeItem() { throw new Error('blocked'); } };
    try {
      Object.defineProperty(globalThis, 'localStorage', { value: blocked, configurable: true, writable: true });
      open();
      expect(toggle()!.dataset.optionOn).toBe('1');
      toggle()!.click();
      expect(getItemPopoverSettings().enabled).toBe(false);
      open(); // reopen Options: the row must show what the popover will do
      expect(toggle()!.dataset.optionOn).toBe('0');
    } finally {
      Object.defineProperty(globalThis, 'localStorage', real);
      setItemPopoverEnabled(true); setItemPopoverDwellMs(250); // a good write clears the page-only value
    }
  });
  it('Reset restores the values the panel opened with (seed-on-open feeds the snapshot)', () => {
    dw();
    H.win.localStorage.setItem(ITEM_POPOVER_STORE_KEY, JSON.stringify({ v: 1, enabled: true, dwellMs: 400 }));
    if (H.ui.optionsPanelVisible) H.ui.toggleOptionsPanel();
    H.ui.toggleOptionsPanel(); // the footer path: opening takes the Reset snapshot
    H.ui.showOptionsConfigPage(false);
    toggle()!.click();
    clickAt(slider()!, 1000);
    expect(readItemPopoverSettings()).toEqual({ enabled: false, dwellMs: 1000 });
    H.ui.applyOptionsBulk(H.ui.pickVisiblePageOptions(H.ui.optionsSnapshot));
    expect(readItemPopoverSettings()).toEqual({ enabled: true, dwellMs: 400 });
    if (H.ui.optionsPanelVisible) H.ui.toggleOptionsPanel();
  });
  it('Defaults restores ON and 250 ms', () => {
    dw();
    open();
    toggle()!.click();
    clickAt(slider()!, 1000);
    expect(readItemPopoverSettings()).toEqual({ enabled: false, dwellMs: 1000 });
    H.ui.applyOptionsBulk(H.ui.pickVisiblePageOptions(H.ui.optionsPageDefaults()));
    expect(readItemPopoverSettings()).toEqual({ enabled: true, dwellMs: 250 });
    expect(toggle()!.dataset.optionOn).toBe('1');
  });
});
