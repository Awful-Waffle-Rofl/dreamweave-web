/**
 * DreamWeave "Quest direction marker" Options row: present in every era in the DreamWeave edition, ON by default,
 * backed by its own store and never written to the shared options save (same shape as the quick move row).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mountGameUI, stubLayoutRender, type GameUIFixture } from './_harness/gameui.js';
import { setEdition, resetEdition } from '../packages/renderer/src/dreamweave/edition.js';
import {
  QUEST_DIRECTION_OPTION_KEY, QUEST_DIRECTION_OPTION_LABEL, QUEST_DIRECTION_STORE_KEY, readQuestDirectionEnabled, resetQuestDirectionCache,
} from '../packages/renderer/src/dreamweave/quests/questDirectionSettings.js';

const OPT_IDS = [
  0x10000208, 0x10000210, 0x10000211, 0x10000212, 0x10000213, 0x10000216, 0x10000217,
  0x10000218, 0x1000021a, 0x1000021d, 0x10000220, 0x10000221, 0x10000222, 0x1000050c,
  0x10000520, 0x10000521, 0x1000020d, 0x1000020e, 0x1000050b, 0x1000020f,
];

describe('GameUI Options: quest direction marker row', () => {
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
  beforeEach(() => { resetQuestDirectionCache(); H.win.localStorage.removeItem(QUEST_DIRECTION_STORE_KEY); resetEdition(); });
  afterEach(() => { resetQuestDirectionCache(); H.win.localStorage.removeItem(QUEST_DIRECTION_STORE_KEY); resetEdition(); });

  const KEY = QUEST_DIRECTION_OPTION_KEY;
  const row = (): HTMLElement | null => H.ui.optionsPanel?.querySelector(`[data-option-key="${KEY}"]`) ?? null;
  const open = (): void => {
    if (H.ui.optionsPanelPage !== null) H.ui.toggleOptionsPanel();
    H.ui.showOptionsConfigPage(false);
  };
  const dw = (): void => setEdition({ edition: 'dreamweave', features: { automation: false } });

  it('DreamWeave edition has the row, ON by default, in the shipped words', () => {
    dw();
    open();
    expect(row()).not.toBeNull();
    expect(row()!.dataset.optionOn).toBe('1');
    expect(row()!.textContent).toContain(QUEST_DIRECTION_OPTION_LABEL);
  });
  it('present in ac1999-retail too; absent in the webac edition', () => {
    dw();
    H.ui.setOptionsEra('ac1999-retail');
    open();
    expect(row()).not.toBeNull();
    setEdition({ edition: 'webac', features: { automation: true } });
    open();
    expect(row()).toBeNull();
  });
  it('clicking writes the own store and the key never reaches the shared options save', () => {
    dw();
    open();
    row()!.click();
    expect(readQuestDirectionEnabled()).toBe(false);
    H.ui.saveOptionsSettings?.();
    const raw = H.win.localStorage.getItem('ac_options_settings_v1');
    expect(raw).not.toBeNull();
    expect(Object.keys(JSON.parse(raw!))).not.toContain(KEY);
  });
  it('Defaults restores ON', () => {
    dw();
    open();
    row()!.click();
    H.ui.applyOptionsBulk(H.ui.pickVisiblePageOptions(H.ui.optionsPageDefaults()));
    expect(readQuestDirectionEnabled()).toBe(true);
    expect(row()!.dataset.optionOn).toBe('1');
  });
});
