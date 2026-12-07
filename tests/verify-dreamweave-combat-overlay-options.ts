/**
 * DreamWeave combat overlay Options rows (Debuff icons over enemies, Floating combat text): shown on the Character tab
 * (under a "Combat Overlays" header, never on Config) in every era in the DreamWeave edition, ON by default, backed by their own store and never written to the shared options save.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mountGameUI, stubLayoutRender, type GameUIFixture } from './_harness/gameui.js';
import { setEdition, resetEdition } from '../packages/renderer/src/dreamweave/edition.js';
import {
  COMBAT_OVERLAY_STORE_KEY, COMBAT_TEXT_OPTION_KEY, DEBUFF_ICONS_OPTION_KEY, readCombatOverlayToggles,
} from '../packages/renderer/src/dreamweave/combat/combatOverlaySettings.js';

const OPT_IDS = [
  0x10000208, 0x10000210, 0x10000211, 0x10000212, 0x10000213, 0x10000216, 0x10000217,
  0x10000218, 0x1000021a, 0x1000021d, 0x10000220, 0x10000221, 0x10000222, 0x1000050c,
  0x10000520, 0x10000521, 0x1000020d, 0x1000020e, 0x1000050b, 0x1000020f,
];

describe('GameUI Options: combat overlay rows', () => {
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
  beforeEach(() => { H.win.localStorage.removeItem(COMBAT_OVERLAY_STORE_KEY); resetEdition(); });
  afterEach(() => { H.win.localStorage.removeItem(COMBAT_OVERLAY_STORE_KEY); resetEdition(); });

  const KEYS = [DEBUFF_ICONS_OPTION_KEY, COMBAT_TEXT_OPTION_KEY];
  const row = (k: string): HTMLElement | null => H.ui.optionsPanel?.querySelector(`[data-option-key="${k}"]`) ?? null;
  const open = (): void => {
    if (H.ui.optionsPanelPage !== null) H.ui.toggleOptionsPanel();
    H.ui.toggleOptionsPage('character');
  };
  const openConfig = (): void => {
    if (H.ui.optionsPanelPage !== null) H.ui.toggleOptionsPanel();
    H.ui.showOptionsConfigPage(false);
  };
  const dw = (): void => setEdition({ edition: 'dreamweave', features: { automation: false } });

  it('DreamWeave edition has both rows, ON by default', () => {
    dw();
    open();
    for (const k of KEYS) {
      expect(row(k), k).not.toBeNull();
      expect(row(k)!.dataset.optionOn, k).toBe('1');
    }
  });
  it('rows sit under a Combat Overlays header on the Character tab', () => {
    dw();
    open();
    expect(H.ui.optionsPanelPage).toBe('character');
    expect(H.ui.optionsPanel?.textContent).toContain('Combat Overlays');
  });
  it('rows are NOT on the Config tab', () => {
    dw();
    openConfig();
    expect(H.ui.optionsPanelPage).toBe('config');
    for (const k of KEYS) expect(row(k), k).toBeNull();
  });
  it('rows present in ac1999-retail too (the era Character page branch)', () => {
    dw();
    H.ui.setOptionsEra('ac1999-retail');
    open();
    expect(H.ui.optionsPanelPage).toBe('character');
    for (const k of KEYS) expect(row(k), k).not.toBeNull();
    expect(H.ui.optionsPanel?.textContent).toContain('Combat Overlays');
  });
  it('webac edition has no rows (Character tab rendered, positive control present)', () => {
    setEdition({ edition: 'webac', features: { automation: true } });
    open();
    expect(H.ui.optionsPanelPage).toBe('character');
    expect(row('showHelm'), 'positive control').not.toBeNull();
    expect(H.ui.optionsPanel?.textContent).not.toContain('Combat Overlays');
    for (const k of KEYS) expect(row(k), k).toBeNull();
  });
  it('clicking writes the combat-overlay store and the keys never reach the shared options save', () => {
    dw();
    open();
    row(DEBUFF_ICONS_OPTION_KEY)!.click();
    expect(readCombatOverlayToggles()).toEqual({ debuffIcons: false, combatText: true });
    row(COMBAT_TEXT_OPTION_KEY)!.click();
    expect(readCombatOverlayToggles()).toEqual({ debuffIcons: false, combatText: false });
    H.ui.saveOptionsSettings?.();
    const raw = H.win.localStorage.getItem('ac_options_settings_v1');
    expect(raw).not.toBeNull();
    for (const k of KEYS) expect(Object.keys(JSON.parse(raw!))).not.toContain(k);
  });
  const defaultsRestoresOn = (): void => {
    open();
    row(DEBUFF_ICONS_OPTION_KEY)!.click();
    row(COMBAT_TEXT_OPTION_KEY)!.click();
    expect(readCombatOverlayToggles()).toEqual({ debuffIcons: false, combatText: false });
    H.ui.applyOptionsBulk(H.ui.pickVisiblePageOptions(H.ui.optionsPageDefaults()));
    expect(readCombatOverlayToggles()).toEqual({ debuffIcons: true, combatText: true });
    for (const k of KEYS) expect(row(k)!.dataset.optionOn, k).toBe('1');
  };
  it('Defaults restores both ON (normal Character page)', () => {
    dw();
    defaultsRestoresOn();
  });
  it('Defaults restores both ON (ac1999-retail era Character page)', () => {
    dw();
    H.ui.setOptionsEra('ac1999-retail');
    defaultsRestoresOn();
  });
  it('Config Defaults leaves the overlay store alone and does not list the keys', () => {
    dw();
    H.win.localStorage.setItem(COMBAT_OVERLAY_STORE_KEY, JSON.stringify({ v: 1, debuffIcons: false, combatText: false }));
    openConfig();
    expect(readCombatOverlayToggles()).toEqual({ debuffIcons: false, combatText: false });
    const defaults = H.ui.optionsPageDefaults();
    for (const k of KEYS) expect(k in defaults, k).toBe(false);
    H.ui.applyOptionsBulk(H.ui.pickVisiblePageOptions(defaults));
    expect(readCombatOverlayToggles()).toEqual({ debuffIcons: false, combatText: false });
  });
});
