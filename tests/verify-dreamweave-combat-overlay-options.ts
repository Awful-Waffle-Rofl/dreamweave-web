/**
 * DreamWeave combat overlay Options rows (Debuff icons over enemies, Floating combat text): shown on the Character tab
 * (under a "Combat Overlays" header, never on Config) in every era in the DreamWeave edition, ON by default, backed by their own store and never written to the shared options save.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountGameUI, stubLayoutRender, type GameUIFixture } from './_harness/gameui.js';
import { setEdition, resetEdition } from '../packages/renderer/src/dreamweave/edition.js';
import {
  COMBAT_OVERLAY_STORE_KEY, COMBAT_TEXT_OPTION_KEY, DEBUFF_ICONS_OPTION_KEY, HEALTH_BARS_OPTION_KEY, readCombatOverlayToggles,
  currentCombatOverlayToggles, setHealthBarsEnabled,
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
  const ALL_KEYS = [...KEYS, HEALTH_BARS_OPTION_KEY];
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
  it('the health bars row is there, OFF by default, in both Character page branches', () => {
    dw();
    for (const era of [null, 'ac1999-retail']) {
      if (era) H.ui.setOptionsEra(era);
      open();
      expect(row(HEALTH_BARS_OPTION_KEY), String(era)).not.toBeNull();
      expect(row(HEALTH_BARS_OPTION_KEY)!.dataset.optionOn, String(era)).toBe('0');
      expect(row(HEALTH_BARS_OPTION_KEY)!.textContent).toContain('Health bars over creatures');
    }
  });
  it('clicking the health bars row stores it, never in the shared save, and Defaults turns it off again', () => {
    dw();
    open();
    row(HEALTH_BARS_OPTION_KEY)!.click();
    expect(readCombatOverlayToggles()).toEqual({ debuffIcons: true, combatText: true, healthBars: true });
    H.ui.saveOptionsSettings?.();
    expect(Object.keys(JSON.parse(H.win.localStorage.getItem('ac_options_settings_v1')!))).not.toContain(HEALTH_BARS_OPTION_KEY);
    H.ui.applyOptionsBulk(H.ui.pickVisiblePageOptions(H.ui.optionsPageDefaults()));
    expect(readCombatOverlayToggles()).toEqual({ debuffIcons: true, combatText: true, healthBars: false });
    expect(row(HEALTH_BARS_OPTION_KEY)!.dataset.optionOn).toBe('0');
  });
  it('fellow vitals: the agent and the health bars ask on their own, and neither cancels the other', async () => {
    const sent: boolean[] = [];
    const was = H.ui.callbacks.onFellowshipPaneVisibility;
    H.ui.callbacks.onFellowshipPaneVisibility = (v: boolean) => sent.push(v);
    const fellowship = { fellowshipName: 'F', leaderGuid: 1, shareXP: true, evenShare: true, open: false, isLocked: false, selfGuid: 2,
      fellows: [{ guid: 1, name: 'A', level: 1, shareLoot: false }] };
    await Promise.resolve();
    H.ui.setFellowshipData(fellowship);
    sent.length = 0;
    H.ui.setFellowVitalsWanted(true, 'healthBars');
    expect(sent).toEqual([true]);
    H.ui.setFellowVitalsWanted(true); // the agent too: already on
    H.ui.setFellowVitalsWanted(false, 'healthBars'); // bars off: the agent's request stands
    expect(sent).toEqual([true]);
    H.ui.setFellowVitalsWanted(true, 'healthBars');
    H.ui.setFellowVitalsWanted(false); // the agent lets go: the bars' request stands
    expect(sent).toEqual([true]);
    H.ui.setFellowVitalsWanted(false, 'healthBars');
    expect(sent).toEqual([true, false]);
    H.ui.setFellowVitalsWanted(false, 'healthBars');
    expect(sent).toEqual([true, false]);
    H.ui.setFellowshipData(null);
    H.ui.callbacks.onFellowshipPaneVisibility = was;
  });
  it('a new world session drops the last fellowship, says and sends nothing, and the next full update asks once', async () => {
    const sent: boolean[] = [];
    const was = H.ui.callbacks.onFellowshipPaneVisibility;
    H.ui.callbacks.onFellowshipPaneVisibility = (v: boolean) => sent.push(v);
    const fellowship = { fellowshipName: 'F', leaderGuid: 1, shareXP: true, evenShare: true, open: false, isLocked: false, selfGuid: 2,
      fellows: [{ guid: 1, name: 'A', level: 1, healthCurrent: 40, healthMax: 100, shareLoot: false }] };
    await Promise.resolve();
    H.ui.setFellowVitalsWanted(true, 'healthBars');
    H.ui.setFellowshipData(fellowship);
    H.ui.selectedFellowGuid = 1;
    sent.length = 0;
    const chat = vi.spyOn(H.ui, 'addSystemMessage');
    H.ui.noteWorldSessionStart();
    expect(H.ui.fellowship).toBeNull();
    expect(H.ui.selectedFellowGuid).toBeNull();
    expect(sent).toEqual([]);
    expect(chat).not.toHaveBeenCalled();
    H.ui.applyFellowshipFullUpdate(fellowship);
    expect(sent).toEqual([true]);
    chat.mockRestore();
    H.ui.setFellowVitalsWanted(false, 'healthBars');
    H.ui.setFellowshipData(null);
    H.ui.callbacks.onFellowshipPaneVisibility = was;
  });
  it('storage blocked: the row shows what is in force on this page, not the stored default', () => {
    dw();
    const blocked = vi.spyOn(globalThis.localStorage, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    try {
      setHealthBarsEnabled(true);
      expect(readCombatOverlayToggles().healthBars, 'the write really failed').toBe(false);
      open();
      expect(row(HEALTH_BARS_OPTION_KEY)!.dataset.optionOn).toBe('1');
      row(HEALTH_BARS_OPTION_KEY)!.click(); // one click turns it off
      expect(row(HEALTH_BARS_OPTION_KEY)!.dataset.optionOn).toBe('0');
      expect(currentCombatOverlayToggles().healthBars).toBe(false);
    } finally {
      blocked.mockRestore();
      setHealthBarsEnabled(false); // a write that lands: storage is the source of truth again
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
    for (const k of ALL_KEYS) expect(row(k), k).toBeNull();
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
    for (const k of ALL_KEYS) expect(row(k), k).toBeNull();
  });
  it('clicking writes the combat-overlay store and the keys never reach the shared options save', () => {
    dw();
    open();
    row(DEBUFF_ICONS_OPTION_KEY)!.click();
    expect(readCombatOverlayToggles()).toEqual({ debuffIcons: false, combatText: true, healthBars: false });
    row(COMBAT_TEXT_OPTION_KEY)!.click();
    expect(readCombatOverlayToggles()).toEqual({ debuffIcons: false, combatText: false, healthBars: false });
    H.ui.saveOptionsSettings?.();
    const raw = H.win.localStorage.getItem('ac_options_settings_v1');
    expect(raw).not.toBeNull();
    for (const k of KEYS) expect(Object.keys(JSON.parse(raw!))).not.toContain(k);
  });
  const defaultsRestoresOn = (): void => {
    open();
    row(DEBUFF_ICONS_OPTION_KEY)!.click();
    row(COMBAT_TEXT_OPTION_KEY)!.click();
    expect(readCombatOverlayToggles()).toEqual({ debuffIcons: false, combatText: false, healthBars: false });
    H.ui.applyOptionsBulk(H.ui.pickVisiblePageOptions(H.ui.optionsPageDefaults()));
    expect(readCombatOverlayToggles()).toEqual({ debuffIcons: true, combatText: true, healthBars: false });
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
    expect(readCombatOverlayToggles()).toEqual({ debuffIcons: false, combatText: false, healthBars: false });
    const defaults = H.ui.optionsPageDefaults();
    for (const k of ALL_KEYS) expect(k in defaults, k).toBe(false);
    H.ui.applyOptionsBulk(H.ui.pickVisiblePageOptions(defaults));
    expect(readCombatOverlayToggles()).toEqual({ debuffIcons: false, combatText: false, healthBars: false });
  });
});
