/**
 * DreamWeave shared window opacity and the Quests & Pins UI Options row: the alpha rule (inactive, hover, focus, options absent),
 * the two quest windows applying it to their background only, the Chat tab labels, and the checkbox that is the window's open state.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { qpDeps } from './_harness/questsPins.js';
import { mountGameUI, stubLayoutRender, type GameUIFixture } from './_harness/gameui.js';
import { setEdition, resetEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { windowBackground, windowBackgroundAlpha } from '../packages/renderer/src/dreamweave/ui/windowOpacity.js';
import { QUESTS_PINS_ROOT_ID, QUEST_TOAST_ROOT_ID, QuestsPinsPanel, type QuestsPinsInput } from '../packages/renderer/src/dreamweave/quests/QuestsPinsPanel.js';
import { QUEST_LOG_ROOT_ID, QuestLogPanel } from '../packages/renderer/src/dreamweave/quests/QuestLogPanel.js';
import { DEFAULT_QP_UI, QP_OPTION_HINT, QP_OPTION_KEY, QP_OPTION_LABEL, questsPinsBackgroundAlpha, type QpUiState } from '../packages/renderer/src/dreamweave/quests/questsPinsModel.js';
import { buildTrackerView } from '../packages/renderer/src/dreamweave/quests/questTrackerPanelModel.js';
import { buildLogView } from '../packages/renderer/src/dreamweave/quests/questLogPanelModel.js';
import { WINDOW_OPACITY_LABELS, WINDOW_OPACITY_NOTE } from '../packages/renderer/src/ui/OptionsStrings.js';
import type { ChatOpacityOptions } from '../packages/renderer/src/ui/FloatyChatModel.js';

const SET: ChatOpacityOptions = { defaultOpacity: 0.3, activeOpacity: 0.9 };

describe('window opacity rule', () => {
  it('inactive off the window, active on hover or focus, from the two options', () => {
    expect(windowBackgroundAlpha(SET, false)).toBe(0.3);
    expect(windowBackgroundAlpha(SET, true)).toBe(0.9);
  });
  it('options absent: fully opaque either way (the window keeps its look until a slider moves)', () => {
    expect(windowBackgroundAlpha({}, false)).toBe(1);
    expect(windowBackgroundAlpha({}, true)).toBe(1);
  });
  it('only the inactive option set: active stays opaque; only the active option set lowers the inactive value to it', () => {
    expect(windowBackgroundAlpha({ defaultOpacity: 0.4 }, false)).toBe(0.4);
    expect(windowBackgroundAlpha({ defaultOpacity: 0.4 }, true)).toBe(1);
    expect(windowBackgroundAlpha({ activeOpacity: 0.6 }, false)).toBe(0.6); // retail SetActiveOpacity keeps default <= active
    expect(windowBackgroundAlpha({ activeOpacity: 0.6 }, true)).toBe(0.6);
  });
  it('values are clamped to 0..1', () => {
    expect(windowBackgroundAlpha({ defaultOpacity: -2, activeOpacity: 7 }, false)).toBe(0);
    expect(windowBackgroundAlpha({ defaultOpacity: -2, activeOpacity: 7 }, true)).toBe(1);
  });
  it('the Quests & Pins hook is the same rule and the colour keeps the shared dark olive', () => {
    expect(questsPinsBackgroundAlpha(SET, false)).toBe(0.3);
    expect(questsPinsBackgroundAlpha(SET, true)).toBe(0.9);
    expect(windowBackground(0.5)).toBe('rgba(22,20,10,0.5)');
  });
});

const alphaOf = (el: HTMLElement): number => {
  const m = /rgba\([^)]*,\s*([0-9.]+)\)/.exec(el.style.background);
  expect(m, `background "${el.style.background}"`).not.toBeNull();
  return Number(m![1]);
};
const emptyView = (): QuestsPinsInput => ({ tracker: buildTrackerView(null, false, 0), pins: { rows: [], enabled: true } });

async function makeQp(opts: () => ChatOpacityOptions, ui: QpUiState = { ...DEFAULT_QP_UI }) {
  const win = await loadDomWindow();
  const doc: Document = win.document;
  const shown: boolean[] = [];
  let saved: QpUiState = { ...ui };
  const panel = new QuestsPinsPanel(doc, doc.body, qpDeps({ windowOpacity: opts, loadUi: () => ({ ...saved }), saveUi: (s) => { saved = { ...s }; }, onIconVisible: (v) => shown.push(v) }));
  panel.update(0, 1, 0, emptyView);
  const root = (): HTMLElement => doc.getElementById(QUESTS_PINS_ROOT_ID)!;
  return { win, doc, panel, root, shown, saved: () => saved };
}

describe('Quests & Pins window background', () => {
  it('inactive on open, active on hover, back on leave', async () => {
    const { win, root } = await makeQp(() => SET);
    expect(alphaOf(root())).toBe(0.3);
    root().dispatchEvent(new win.Event('pointerenter'));
    expect(alphaOf(root())).toBe(0.9);
    root().dispatchEvent(new win.Event('pointerleave'));
    expect(alphaOf(root())).toBe(0.3);
  });
  it('focus inside the window counts, and focus moving within it does not drop it', async () => {
    const { win, root } = await makeQp(() => SET);
    root().dispatchEvent(new win.Event('focusin'));
    expect(alphaOf(root())).toBe(0.9);
    const inner = root().querySelector('button') ?? root().firstElementChild!;
    root().dispatchEvent(new win.FocusEvent('focusout', { relatedTarget: inner as Element }));
    expect(alphaOf(root())).toBe(0.9);
    root().dispatchEvent(new win.FocusEvent('focusout', { relatedTarget: null }));
    expect(alphaOf(root())).toBe(0.3);
  });
  it('hover and a redraw keep the engaged value (a redraw does not reset the background)', async () => {
    const { win, panel, root } = await makeQp(() => SET);
    root().dispatchEvent(new win.Event('pointerenter'));
    panel.update(0, 2, 0, emptyView);
    expect(alphaOf(root())).toBe(0.9);
  });
  it('a slider move reaches the open window through refreshOpacity', async () => {
    let cur: ChatOpacityOptions = {};
    const { panel, root } = await makeQp(() => cur);
    expect(alphaOf(root())).toBe(1);
    cur = { defaultOpacity: 0.5, activeOpacity: 1 };
    panel.refreshOpacity();
    expect(alphaOf(root())).toBe(0.5);
  });
  it('only the background is dimmed: the window carries no whole-element opacity, and the toast stays opaque', async () => {
    const { doc, panel, root } = await makeQp(() => SET);
    expect(root().style.opacity).toBe('');
    panel.onQuestStarted({ questId: 'x', title: 'X', levelMin: 0, kind: 'unknown' });
    const toast = doc.getElementById(QUEST_TOAST_ROOT_ID);
    expect(toast).not.toBeNull();
    expect(toast!.style.opacity).toBe('');
    expect(toast!.style.background).not.toContain('rgba(22,20,10');
  });
});

describe('Quest List window background', () => {
  async function makeLog(opts: () => ChatOpacityOptions) {
    const win = await loadDomWindow();
    const doc: Document = win.document;
    const panel = new QuestLogPanel(doc, doc.body, {
      requestPage: () => true, track: () => {}, random: () => {}, requestList: () => true, playerLevel: () => 10,
      loadPosition: () => null, savePosition: () => {}, isDisabled: () => false, windowOpacity: opts,
    });
    panel.open();
    panel.update(0, 1, () => buildLogView(null, 0), false, () => null);
    return { win, panel, root: (): HTMLElement => doc.getElementById(QUEST_LOG_ROOT_ID)! };
  }
  it('follows the same rule: inactive, hover, focus, absent options', async () => {
    const { win, root } = await makeLog(() => SET);
    expect(alphaOf(root())).toBe(0.3);
    root().dispatchEvent(new win.Event('pointerenter'));
    expect(alphaOf(root())).toBe(0.9);
    root().dispatchEvent(new win.Event('pointerleave'));
    root().dispatchEvent(new win.Event('focusin'));
    expect(alphaOf(root())).toBe(0.9);
    const bare = await makeLog(() => ({}));
    expect(alphaOf(bare.root())).toBe(1);
  });
  it('refreshOpacity repaints after a slider move and the window keeps full-opacity content', async () => {
    let cur: ChatOpacityOptions = {};
    const { panel, root } = await makeLog(() => cur);
    cur = { defaultOpacity: 0.2, activeOpacity: 1 };
    panel.refreshOpacity();
    expect(alphaOf(root())).toBe(0.2);
    expect(root().style.opacity).toBe('');
  });
});

describe('UI Options: Quests & Pins checkbox and Window opacity labels', () => {
  let H: GameUIFixture;
  const OPT_IDS = [
    0x10000208, 0x10000210, 0x10000211, 0x10000212, 0x10000213, 0x10000216, 0x10000217,
    0x10000218, 0x1000021a, 0x1000021d, 0x10000220, 0x10000221, 0x10000222, 0x1000050c,
    0x10000520, 0x10000521, 0x1000020d, 0x1000020e, 0x1000050b, 0x1000020f,
  ];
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
  beforeEach(() => { resetEdition(); });
  afterEach(() => { H.ui.setQuestsPinsWindowControl(null); resetEdition(); });

  const dw = (): void => setEdition({ edition: 'dreamweave', features: { automation: false } });
  const row = (k: string): HTMLElement | null => H.ui.optionsPanel?.querySelector(`[data-option-key="${k}"]`) ?? null;
  const openConfig = (): void => {
    if (H.ui.optionsPanelPage !== null) H.ui.toggleOptionsPanel();
    H.ui.showOptionsConfigPage(false);
  };
  const openChat = (): void => {
    H.ui.optionsTab = 'chat';
    if (!H.ui.optionsPanelVisible) H.ui.toggleOptionsPanel(); else H.ui.renderOptionsPanel();
  };

  /** A real panel wired the way main.ts wires it. */
  async function wired() {
    const win = await loadDomWindow();
    const doc: Document = win.document;
    let saved: QpUiState = { ...DEFAULT_QP_UI };
    const panel = new QuestsPinsPanel(doc, doc.body, qpDeps({
      loadUi: () => ({ ...saved }), saveUi: (s) => { saved = { ...s }; },
      onIconVisible: (v) => H.ui.questsPinsWindowChanged(!v),
    }));
    H.ui.setQuestsPinsWindowControl({ get wanted() { return panel.wanted; }, setWanted: (on: boolean) => panel.setWanted(on) });
    panel.update(0, 1, 0, emptyView);
    return { doc, panel, isOpen: () => doc.getElementById(QUESTS_PINS_ROOT_ID) !== null };
  }

  it('DreamWeave: a "Show Quests & Pins window" row with a muted (Ctrl+K) hint, ticked while the window is open', async () => {
    dw();
    await wired();
    openConfig();
    const r = row(QP_OPTION_KEY);
    expect(r).not.toBeNull();
    expect(r!.dataset.optionOn).toBe('1');
    expect(QP_OPTION_LABEL).toBe('Show Quests & Pins window');
    expect(r!.querySelector('.option-toggle-hint')!.textContent).toBe(QP_OPTION_HINT);
    expect(QP_OPTION_HINT).toBe('(Ctrl+K)');
  });
  it('unticking closes the window, ticking opens it, and the choice persists as the window state', async () => {
    dw();
    const { panel, isOpen } = await wired();
    openConfig();
    row(QP_OPTION_KEY)!.click();
    expect(isOpen()).toBe(false);
    expect(panel.uiState.closed).toBe(true);
    expect(row(QP_OPTION_KEY)!.dataset.optionOn).toBe('0');
    row(QP_OPTION_KEY)!.click();
    expect(isOpen()).toBe(true);
    expect(panel.uiState.closed).toBe(false);
    expect(row(QP_OPTION_KEY)!.dataset.optionOn).toBe('1');
  });
  it('closing with the x button (or the keybind) unticks the row while the panel is open', async () => {
    dw();
    const { doc, panel, isOpen } = await wired();
    openConfig();
    (doc.querySelector(`#${QUESTS_PINS_ROOT_ID} .dwqp-x`) as HTMLElement).click();
    expect(isOpen()).toBe(false);
    expect(row(QP_OPTION_KEY)!.dataset.optionOn).toBe('0');
    panel.toggle(); // the keybind opens it again
    expect(row(QP_OPTION_KEY)!.dataset.optionOn).toBe('1');
  });
  it('the row opens ticked or unticked from the saved window state, and is not saved in the shared options blob', async () => {
    dw();
    const { panel } = await wired();
    panel.setWanted(false);
    openConfig();
    expect(row(QP_OPTION_KEY)!.dataset.optionOn).toBe('0');
    H.ui.saveOptionsSettings?.();
    const raw = H.win.localStorage.getItem('ac_options_settings_v1');
    if (raw) expect(Object.keys(JSON.parse(raw))).not.toContain(QP_OPTION_KEY);
  });
  it('no row without a window to control (other editions)', () => {
    setEdition({ edition: 'webac', features: { automation: true } });
    openConfig();
    expect(row(QP_OPTION_KEY)).toBeNull();
  });
  it('Defaults ticks it again', async () => {
    dw();
    const { panel, isOpen } = await wired();
    panel.setWanted(false);
    openConfig();
    H.ui.applyOptionsBulk(H.ui.pickVisiblePageOptions(H.ui.optionsPageDefaults()));
    expect(isOpen()).toBe(true);
  });

  it('DreamWeave Chat tab: the two sliders read "Window opacity: inactive / active" with the note under them', () => {
    dw();
    openChat();
    const labels = [...H.ui.optionsPanel.querySelectorAll('[data-slider-label]')].map((e: Element) => (e as HTMLElement).dataset.sliderLabel);
    expect(labels).toContain(WINDOW_OPACITY_LABELS.chatInactiveOpacity);
    expect(labels).toContain(WINDOW_OPACITY_LABELS.chatActiveOpacity);
    expect(WINDOW_OPACITY_LABELS.chatInactiveOpacity).toBe('Window opacity: inactive');
    expect(WINDOW_OPACITY_LABELS.chatActiveOpacity).toBe('Window opacity: active');
    expect(labels).not.toContain('Inactive Opacity');
    expect(H.ui.optionsPanel.textContent).toContain(WINDOW_OPACITY_NOTE);
    expect(WINDOW_OPACITY_NOTE).toBe('Applies to chat, Quests & Pins and Quest List.');
  });
  it('other editions keep the DAT labels and show no note', () => {
    setEdition({ edition: 'webac', features: { automation: true } });
    openChat();
    const labels = [...H.ui.optionsPanel.querySelectorAll('[data-slider-label]')].map((e: Element) => (e as HTMLElement).dataset.sliderLabel);
    expect(labels).toContain('Inactive Opacity');
    expect(H.ui.optionsPanel.textContent).not.toContain(WINDOW_OPACITY_NOTE);
  });
  it('a slider move tells the quest windows, and windowOpacityOptions reports only the options that exist', () => {
    dw();
    let calls = 0;
    H.ui.onWindowOpacityChanged = () => { calls++; };
    H.ui.optionsSettings.chatInactiveOpacitySet = false;
    H.ui.optionsSettings.chatActiveOpacitySet = false;
    expect(H.ui.windowOpacityOptions()).toEqual({});
    H.ui.optionsSettings.chatInactiveOpacity = 30;
    H.ui.optionsSettings.chatInactiveOpacitySet = true;
    expect(H.ui.windowOpacityOptions()).toEqual({ defaultOpacity: 0.3 });
    H.ui.applyChatOpacityFromOptions();
    expect(calls).toBe(1);
    H.ui.onWindowOpacityChanged = null;
    H.ui.optionsSettings.chatInactiveOpacity = 50;
    H.ui.optionsSettings.chatInactiveOpacitySet = false;
  });
});
