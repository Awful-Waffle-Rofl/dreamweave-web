/**
 * DreamWeave "Reset window layout" restores default SIZES too: the real GameUI HUD, the real snap wiring and the real
 * Quests, Quest List and Kill Tasks windows. The layout renderer is a stub that records resizeSubtree.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';
import { KT_NOW, ktRow } from './_harness/killTasks.js';
import { qpDeps } from './_harness/questsPins.js';
import { setEdition, resetEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { wireWindowSnap } from '../packages/renderer/src/dreamweave/ui/snap/wireWindowSnap.js';
import { QUESTS_PINS_ROOT_ID, QuestsPinsPanel } from '../packages/renderer/src/dreamweave/quests/QuestsPinsPanel.js';
import { QP_WIDTH_DEFAULT } from '../packages/renderer/src/dreamweave/quests/questsPinsModel.js';
import { createKillTasks } from '../packages/renderer/src/dreamweave/quests/killTasksWiring.js';
import { KILL_TASKS_ROOT_ID } from '../packages/renderer/src/dreamweave/quests/KillTasksWindow.js';
import { KillTaskStore } from '../packages/renderer/src/dreamweave/quests/killTaskStore.js';
import { QUEST_LOG_ROOT_ID, QuestLogPanel } from '../packages/renderer/src/dreamweave/quests/QuestLogPanel.js';
import { buildTrackerView } from '../packages/renderer/src/dreamweave/quests/questTrackerPanelModel.js';
import type { TrackerState } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';
import { FLOATY_CHAT_WINDOWS, MAIN_CHAT_WINDOW, loadFloatyChatStates, saveFloatyChatState } from '../packages/renderer/src/ui/FloatyChatModel.js';
import {
  KILL_TASKS_WINDOW_ID, loadFloatyWindowStates, saveFloatyWindowState,
} from '../packages/renderer/src/ui/FloatyWindowModel.js';
import { MAIN_FLOATY_DEF } from '../packages/renderer/src/dreamweave/ui/chatTabs/popout.js';
import { loadChatTabsRecord } from '../packages/renderer/src/dreamweave/ui/chatTabs/model.js';
import { LayoutRenderer } from '../packages/renderer/src/ui/LayoutRenderer.js';
import { PANELS_WINDOW } from '../packages/renderer/src/ui/PanelsWindow.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
const SCOPE = 'acct:A';
/** Window ids: floaty chat 2, main chat 8, panels 9, toolbar 10, stacked vitals 11, side vitals 17, power bar 13, radar 14, Quests 21, Quest List 22, Kill Tasks 24. */
const SIZED = [2, 3, 8, 9, 10, 11, 17, 13, 14, 15, 21, 22, 24];

describe('window layout reset restores default sizes', () => {
  let H: GameUIFixture;
  let realCtx: any;

  beforeEach(async () => {
    H = await mountGameUI({ size: { innerWidth: 1280, innerHeight: 900 }, callbacks: { onSaveChatWindowOptions: () => {} } });
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    realCtx = H.win.HTMLCanvasElement.prototype.getContext;
    H.win.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, { get: () => () => ({ width: 0 }) });
  });
  afterEach(() => {
    H.win.HTMLCanvasElement.prototype.getContext = realCtx;
    H.teardown();
    resetEdition();
  });

  const stubRenderer = () => {
    const make = (_id: number, parent: HTMLElement) => {
      const root = H.win.document.createElement('div') as any;
      parent.appendChild(root);
      const els = new Map<number, any>();
      const get = (id: number) => { let e = els.get(id); if (!e) { e = H.win.document.createElement('div'); root.appendChild(e); els.set(id, e); } return e; };
      return {
        root, elements: { get, set: () => {} },
        resizeSubtree: () => {}, setText: () => {}, setInteractive: () => {}, setVisible: () => {}, setState: () => {},
        setFill: () => {}, setPalette: () => {}, setTexture: () => {}, onClick: () => {},
        setScrollable: () => ({ contentEl: root, setPosition() {}, scrollToBottom() {}, appendContent() {} }),
        close: () => { root.remove(); }, destroy: () => { root.remove(); },
      };
    };
    return { render: make, renderPanel: make, getTextureDataURLWithAlpha: () => null };
  };

  const local = () => loadFloatyWindowStates(H.win.localStorage, SCOPE) as Record<number, any>;
  const chatStored = () => loadFloatyChatStates(H.win.localStorage, SCOPE) as Record<number, any>;

  /** Stores a size the player chose for every kind of window, then builds the HUD and the three DOM windows from it. */
  function rig(opts: { sideBySide?: boolean; folded?: boolean } = {}) {
    const ui = H.ui;
    const doc = H.win.document;
    ui.getTexURL = () => null;
    ui.layoutRenderer = stubRenderer();
    ui.setChatHistoryScope('acct', 'A');
    {
      const put = (id: number, s: Record<string, number>) => saveFloatyWindowState(H.win.localStorage, SCOPE, id, s);
      put(8, { x: 0, y: 500, w: 600, h: 300 });
      put(9, { x: 900, y: 0, w: 310, h: 700 });
      put(10, { x: 970, y: 700, w: 310, h: 132 });
      put(11, { x: 0, y: 0, w: 400, h: 58 });
      put(13, { x: 95, y: 400, w: 300, h: 25 });
      put(14, { x: 700, y: 10, w: 200, h: 200 });
      put(21, { x: 8, y: 84, w: 420, h: 400 });
      put(22, { x: 300, y: 100, w: 500, h: 500 });
      put(24, { x: 8, y: 500, w: 420, h: 400 });
      saveFloatyChatState(H.win.localStorage, SCOPE, 1, { open: true, x: 100, y: 100, w: 500, h: 300 });
      saveFloatyChatState(H.win.localStorage, SCOPE, 2, { open: false, x: 100, y: 200, w: 400, h: 200 });
    }
    ui.setServerChatWindowOptions({
      chatWindows: new Map([
        [8, { x: 0, y: 500, w: 600, h: 300 }], [10, { x: 970, y: 700, w: 310, h: 132 }], [14, { x: 700, y: 10, w: 200, h: 200 }],
        [2, { x: 100, y: 100, w: 500, h: 300, visible: true }], [9, { x: 900, y: 0, w: 310, h: 700 }],
      ]),
    });
    if (opts.sideBySide) {
      ui.optionsSettings.sideBySideVitals = true;
      saveFloatyWindowState(H.win.localStorage, SCOPE, 17, { x: 0, y: 0, w: 900, h: 26 });
    }
    ui.showGame();
    ui.renderPowerBar(); // built on the first charge
    const storage = () => H.win.localStorage;
    const qpGeo = () => local()[21] ?? null;
    const quests = new QuestsPinsPanel(doc, doc.body, qpDeps({
      loadUi: () => ({ collapsed: opts.folded ?? false, closed: false, stepsFor: 'q', heightRev: 1, tab: 'quest' }),
      loadGeometry: qpGeo,
      saveGeometry: (g) => saveFloatyWindowState(storage(), SCOPE, 21, { ...qpGeo(), ...g }),
    }));
    const store = new KillTaskStore(() => 0);
    const kill = createKillTasks(doc, doc.body, {
      store, tracker: { tracker: null }, track: () => true, revealQuests: () => {}, storage, scope: () => SCOPE, now: () => 0,
    });
    store.apply({ version: 8, kind: 'killTasks', serverNowUnix: KT_NOW, part: 0, parts: 1, rows: [ktRow('T0', { touchedAtUnix: KT_NOW })] });
    const log = new QuestLogPanel(doc, doc.body, {
      randomFiltered: () => false, supportsRandomFiltered: () => false,
      requestPage: () => true, track: () => {}, random: () => {}, requestList: () => true, playerLevel: () => 50,
      loadPosition: () => (local()[22]?.x === undefined ? null : { x: local()[22].x, y: local()[22].y }),
      loadSize: () => (local()[22]?.w === undefined ? null : { w: local()[22].w, h: local()[22].h }),
      savePosition: () => {}, isDisabled: () => false,
    });
    ui.registerSnapPagePanel(21, () => doc.getElementById(QUESTS_PINS_ROOT_ID), { resetSize: () => quests.resetSize() });
    ui.registerSnapPagePanel(22, () => doc.getElementById(QUEST_LOG_ROOT_ID), { forgotten: () => log.forgetPosition(), resetSize: () => log.resetSize() });
    ui.registerSnapPagePanel(KILL_TASKS_WINDOW_ID, () => doc.getElementById(KILL_TASKS_ROOT_ID), {
      placed: () => kill.window.markPlaced(), forgotten: () => kill.window.forgetPosition(), resetSize: () => kill.window.resetSize(),
    });
    const state: TrackerState = {
      quest: {
        hasQuest: true, exclusive: false, complete: false, cooldown: false, attributed: false, guideMissing: false, manualFinish: false, tier: 1,
        currentStep: 0, availableAtUnix: 0, questId: 'q', title: 'Q', wikiUrl: '', attribution: '', levelMin: 0, levelMax: 0, kind: 'unknown',
        reward: { status: 'unknown', random: false, varies: false, partial: false, lines: [] },
      },
      steps: [{ state: 'current', optional: false, manual: false, markable: false, marked: false, earnsStamp: false, guided: false, counter: null, npcWcid: null, text: 'step' }],
      pin: null, serverNowUnix: 1000, skewSec: 0,
    };
    quests.update(0, 1, 0, () => ({ tracker: buildTrackerView(state, false, 1_000_000), pins: { rows: [], enabled: false } }));
    kill.update(0);
    const wiring = wireWindowSnap({ gameUI: ui, hudContainer: ui.hudContainer, send: () => {}, log: () => {} });
    wiring.controller.onLayoutLoaded(null);
    return { ui, doc, quests, kill, log, wiring, reset: () => wiring.controller.resetLayout() };
  }

  const el = (id: string) => H.win.document.getElementById(id) as any;
  const size = (e: any) => [e.style.width, e.style.height];
  const chatPanel = (i: number) => H.win.document.querySelector(`[data-floaty-chat="${i}"]`) as any;
  const noStoredSize = () => {
    for (const id of SIZED) {
      expect([id, local()[id]?.w, local()[id]?.h]).toEqual([id, undefined, undefined]);
      const live = H.ui.serverChatOptions?.chatWindows.get(id);
      expect([id, live?.w, live?.h]).toEqual([id, undefined, undefined]);
      expect([id, H.ui.floatyWindowGeometry.get(id)?.w, H.ui.floatyWindowGeometry.get(id)?.h]).toEqual([id, undefined, undefined]);
    }
    for (const i of [1, 2]) expect([chatStored()[i]?.w, chatStored()[i]?.h]).toEqual([undefined, undefined]);
  };

  function defaults(r: ReturnType<typeof rig>): void {
    const ui = r.ui;
    const def = FLOATY_CHAT_WINDOWS[0].defaultRect;
    expect(size(chatPanel(1))).toEqual([`${def.w}px`, `${def.h}px`]);
    expect([ui.mainChatRect().w, ui.mainChatRect().h]).toEqual([MAIN_CHAT_WINDOW.width, MAIN_CHAT_WINDOW.height]);
    expect(size(el('hud-toolbar-window'))).toEqual(['310px', '100px']);
    expect(el('hud-toolbar-viewport').style.height).toBe('90px');
    expect(size(el('hud-vitals'))).toEqual(['160px', '58px']);
    expect(el('hud-power-bar').style.width).toBe(`${ui.hudLogicalWidth() - 190}px`);
    expect(ui.squareRadar.side).toBe(310);
    expect(ui.squareRadar.element.style.width).toBe('310px');
    expect(size(el(QUESTS_PINS_ROOT_ID))).toEqual([`${QP_WIDTH_DEFAULT}px`, '']);
    expect(el(QUESTS_PINS_ROOT_ID).classList.contains('dwqp-sized')).toBe(false);
    expect(size(el(KILL_TASKS_ROOT_ID))).toEqual([`${QP_WIDTH_DEFAULT}px`, '']);
  }

  it('resizes every window now, puts it at its default place, and stores no size', () => {
    const r = rig();
    r.log.open();
    expect(r.ui.squareRadar.side).toBe(200);
    expect(size(el(KILL_TASKS_ROOT_ID))).toEqual(['420px', '400px']);
    expect(el(QUEST_LOG_ROOT_ID).classList.contains('dwql-sized')).toBe(true);
    // The same HUD with nothing stored is what "default" means.
    r.reset();
    defaults(r);
    const logRoot = el(QUEST_LOG_ROOT_ID);
    expect([logRoot.style.width, logRoot.style.height, logRoot.style.left, logRoot.style.top, logRoot.style.marginLeft]).toEqual(['', '', '', '', '']);
    expect(logRoot.classList.contains('dwql-sized')).toBe(false);
    noStoredSize();
    // Positions were resolved with the new sizes: the radar is flush to the top right.
    const radar = r.ui.snapWindowRects().get(14)!;
    expect([radar.x + radar.w, radar.y]).toEqual([r.ui.hudScreen().w, 0]);
  });

  it('stays default after the HUD is built again from storage', () => {
    const r = rig();
    r.reset();
    const server = r.ui.serverChatOptions;
    r.ui.setServerChatWindowOptions(server);
    r.ui.showGame();
    r.ui.renderPowerBar();
    expect([r.ui.mainChatRect().w, r.ui.mainChatRect().h]).toEqual([MAIN_CHAT_WINDOW.width, MAIN_CHAT_WINDOW.height]);
    const def = FLOATY_CHAT_WINDOWS[0].defaultRect;
    expect(size(chatPanel(1))).toEqual([`${def.w}px`, `${def.h}px`]);
    expect(size(el('hud-toolbar-window'))).toEqual(['310px', '100px']);
    expect(size(el('hud-vitals'))).toEqual(['160px', '58px']);
    expect(el('hud-power-bar').style.width).toBe(`${r.ui.hudLogicalWidth() - 190}px`);
    expect(r.ui.squareRadar.side).toBe(310);
  });

  it('a maximised main chat comes back not maximised, at the default size', () => {
    const r = rig();
    r.ui.handleMainChatMaximize();
    expect(r.ui.mainChatMaximize.maximized).toBe(true);
    r.reset();
    expect(r.ui.mainChatMaximize.maximized).toBe(false);
    expect([r.ui.mainChatRect().w, r.ui.mainChatRect().h]).toEqual([MAIN_CHAT_WINDOW.width, MAIN_CHAT_WINDOW.height]);
  });

  it('a window closed during the reset opens at its default size', () => {
    const r = rig();
    r.kill.window.close();
    r.reset();
    r.log.open();
    expect(el(QUEST_LOG_ROOT_ID).classList.contains('dwql-sized')).toBe(false);
    r.kill.update(0);
    expect(size(el(KILL_TASKS_ROOT_ID))).toEqual([`${QP_WIDTH_DEFAULT}px`, '']);
    const def = FLOATY_CHAT_WINDOWS[1].defaultRect;
    expect(size(chatPanel(2))).toEqual([`${def.w}px`, `${def.h}px`]);
    expect(chatPanel(2).style.display).toBe('none');
  });

  it('a popped-out Main chat goes back to its default size and place, still popped out', () => {
    const r = rig();
    expect(r.ui.popOutChatTab('main')).toBe(true);
    const panel = chatPanel(0);
    Object.assign(panel.style, { left: '600px', top: '300px', width: '600px', height: '400px' });
    r.ui.persistFloatyChatState(0);
    const mainRect = () => r.ui.chatTabsState.tabs.find((t: any) => t.id === 'main').rect;
    const record = () => loadChatTabsRecord(H.win.localStorage, SCOPE).mainRect;
    expect([mainRect(), record()]).toEqual([{ x: 600, y: 300, w: 600, h: 400 }, { x: 600, y: 300, w: 600, h: 400 }]);
    r.reset();
    const d = MAIN_FLOATY_DEF.defaultRect;
    expect([panel.style.left, panel.style.top, panel.style.width, panel.style.height]).toEqual([`${d.x}px`, `${d.y}px`, `${d.w}px`, `${d.h}px`]);
    expect([mainRect(), record()]).toEqual([d, d]);
    expect(r.ui.isChatTabPoppedOut('main')).toBe(true);
    expect(panel.style.display).toBe('');
  });

  it('the side by side vitals bar goes back to its own default width', () => {
    const r = rig({ sideBySide: true });
    expect(el('hud-vitals').style.width).toBe('900px');
    r.reset();
    expect(size(el('hud-vitals'))).toEqual(['460px', '26px']);
    expect(local()[17]?.w).toBeUndefined();
  });

  it('a save carries no DreamWeave-only window, moved here or already stored, and keeps their local places', () => {
    const r = rig();
    r.ui.applySnapPositions(new Map([[21, { x: 40, y: 50 }], [24, { x: 60, y: 300 }]]));
    r.ui.serverChatOptions.chatWindows.set(23, { x: 5, y: 6 });
    expect([...r.ui.floatyWindowGeometry.keys()]).toEqual(expect.arrayContaining([21, 24]));
    const windows = r.ui.buildChatWindowOptionsData().chatWindows;
    expect([...windows.keys()].filter((id) => id >= 21 && id <= 24)).toEqual([]);
    expect([windows.get(8)?.x, windows.get(10)?.h, windows.get(14)?.w, windows.get(2)?.w]).toEqual([0, 132, 200, 500]);
    expect(r.ui.storedWindowPosition(21)).toEqual({ x: 40, y: 50 });
    expect(r.ui.storedWindowPosition(24)).toEqual({ x: 60, y: 300 });
    expect([local()[21]?.x, local()[24]?.x]).toEqual([40, 60]);
  });

  it('keeps folded Quests, chat names, filters and opacity, radar zoom and the UI lock', () => {
    const r = rig({ folded: true });
    r.ui.floatyChatInstances[0].setTitle('Loot');
    const kept = () => ({
      title: chatStored()[1]?.title,
      settings: JSON.stringify(r.ui.optionsSettings),
      tabs: (r.ui.chatTabsState?.tabs ?? []).map(({ rect: _geometry, ...tab }: any) => tab), // the rect is the size being reset
      radar: r.ui.squareRadar.viewRadius / r.ui.squareRadar.side,
      locked: LayoutRenderer.isUILocked(),
      folded: r.quests.uiState.collapsed,
    });
    const before = kept();
    expect([before.title, before.folded]).toEqual(['Loot', true]);
    r.reset();
    expect(kept()).toEqual(before);
  });

  it('keeps which windows are open, chat text and typed input', () => {
    const r = rig();
    const entry = r.doc.getElementById('chat-input') as any;
    expect(entry).toBeTruthy();
    entry.value = 'half a sentence';
    const log1 = r.ui.floatyChatInstances[0].logEl;
    log1.textContent = 'kept line';
    r.reset();
    expect(chatPanel(1).style.display).toBe('');
    expect(chatPanel(2).style.display).toBe('none');
    expect(r.ui.floatyChatInstances[0].logEl).toBe(log1);
    expect(log1.textContent).toBe('kept line');
    expect(r.doc.getElementById('chat-input')).toBe(entry);
    expect(entry.value).toBe('half a sentence');
  });

  it('an open panel in the panels window is redrawn at the default height', () => {
    const r = rig();
    r.ui.optionsPanelVisible = true;
    r.ui.renderOptionsPanel();
    const frame = () => (r.doc.querySelector('[data-panels-window-frame]') as any).parentElement;
    expect(frame().style.height).toBe('700px');
    r.reset();
    expect(frame().style.height).toBe(`${PANELS_WINDOW.height}px`);
    expect(r.ui.optionsPanelVisible).toBe(true);
  });

  it('the dock migration still forgets only the Kill Tasks position', () => {
    const r = rig();
    r.ui.resetSnapWindowGeometry([KILL_TASKS_WINDOW_ID]);
    expect(local()[24].x).toBeUndefined();
    expect([local()[24].w, local()[24].h]).toEqual([420, 400]);
    expect(size(el(KILL_TASKS_ROOT_ID))).toEqual(['420px', '400px']);
  });
});
