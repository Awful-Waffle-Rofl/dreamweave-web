/**
 * DreamWeave window anchoring: windows docked to one whose content changes height move with it (the real Quests window, its Kill
 * tasks tab included, over a real SnapController), the default docks and their one-time move for saved layouts, the radar's default size,
 * and the radar's pin button.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { installDomGlobals, loadDomWindow, restoreDomGlobals } from './_harness/dom.js';
import { KT_NOW, ktRow } from './_harness/killTasks.js';
import { qpDeps } from './_harness/questsPins.js';
import { SnapController, type SnapControllerDeps } from '../packages/renderer/src/dreamweave/ui/snap/snapController.js';
import { docksRevStore, wireWindowSnap } from '../packages/renderer/src/dreamweave/ui/snap/wireWindowSnap.js';
import { heightAnchor, parseUiLayout, type Rect } from '../packages/renderer/src/dreamweave/ui/snap/snapModel.js';
import { QUESTS_PINS_ROOT_ID, QuestsPinsPanel, type QuestsPinsInput } from '../packages/renderer/src/dreamweave/quests/QuestsPinsPanel.js';
import type { QpUiState } from '../packages/renderer/src/dreamweave/quests/questsPinsModel.js';
import { createKillTasks } from '../packages/renderer/src/dreamweave/quests/killTasksWiring.js';
import { KillTaskStore } from '../packages/renderer/src/dreamweave/quests/killTaskStore.js';
import { buildTrackerView } from '../packages/renderer/src/dreamweave/quests/questTrackerPanelModel.js';
import type { TrackerState } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';
import { PINS_WINDOW_ROOT_ID, PINS_WINDOW_WIDTH, PinsWindow } from '../packages/renderer/src/dreamweave/pins/PinsWindow.js';
import { createRadarPinsButton, hookRadarPinsButton } from '../packages/renderer/src/dreamweave/pins/radarPinsButton.js';
import { mountDungeon3dButton } from '../packages/renderer/src/dreamweave/dungeon3d/radarButton.js';
import { RADAR_SIZE_DEFAULT } from '../packages/renderer/src/ui/radar/RadarView.js';
import { KILL_TASKS_WINDOW_ID, RADAR_WINDOW_ID, TOOLBAR_WIDTH, loadFloatyWindowStates, saveFloatyWindowState } from '../packages/renderer/src/ui/FloatyWindowModel.js';
import { keepClearOf } from '../packages/renderer/src/dreamweave/ui/snap/snapHeight.js';
import { QUESTS_KEEP_CLEAR_IDS, PINS_KEEP_CLEAR_IDS } from '../packages/renderer/src/dreamweave/ui/snap/keepClearIds.js';
import { pinsPanelRows } from '../packages/renderer/src/dreamweave/pins/pinsPanelModel.js';
import { QuestLogPanel } from '../packages/renderer/src/dreamweave/quests/QuestLogPanel.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
const S = { w: 1024, h: 768 };
const win: any = await loadDomWindow({ innerWidth: S.w, innerHeight: S.h });
const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event', 'MouseEvent'] as const;
const CHAIN_ID = 5;

const box = (el: HTMLElement): Rect => ({ x: parseInt(el.style.left, 10), y: parseInt(el.style.top, 10), w: parseInt(el.style.width, 10), h: el.offsetHeight });

/** happy-dom lays nothing out: a window's height is its content's (steps or rows), or what it is sized to, never above its maximum. */
function layOut(): () => void {
  const had = Object.getOwnPropertyDescriptor(win.HTMLElement.prototype, 'offsetHeight');
  Object.defineProperty(win.HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) {
      const natural = parseInt(this.style.height, 10) || 60 + 40 * this.querySelectorAll('[data-task], .dwqp-step, .dwqp-ind-row, .dwql-list > *').length;
      return Math.min(natural, parseInt(this.style.maxHeight, 10) || Infinity);
    },
  });
  const rect = win.HTMLElement.prototype.getBoundingClientRect;
  win.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    const [left, top, width, height] = [parseInt(this.style.left, 10) || 0, parseInt(this.style.top, 10) || 0, parseInt(this.style.width, 10) || 0, this.offsetHeight];
    return { left, top, width, height, right: left + width, bottom: top + height };
  };
  return () => {
    win.HTMLElement.prototype.getBoundingClientRect = rect;
    if (had) Object.defineProperty(win.HTMLElement.prototype, 'offsetHeight', had); else delete win.HTMLElement.prototype.offsetHeight;
  };
}

function questView(steps: number): QuestsPinsInput {
  const state: TrackerState = {
    quest: {
      hasQuest: true, exclusive: false, complete: false, cooldown: false, attributed: false, guideMissing: false, manualFinish: false, tier: 1,
      currentStep: 0, availableAtUnix: 0, questId: 'q', title: 'Q', wikiUrl: '', attribution: '', levelMin: 0, levelMax: 0, kind: 'unknown',
      reward: { status: 'unknown', random: false, varies: false, partial: false, lines: [] },
    },
    steps: Array.from({ length: steps }, (_, i) => ({ state: i === 0 ? 'current' as const : 'todo' as const, optional: false, manual: false, markable: false, marked: false, earnsStamp: false, guided: false, counter: null, npcWcid: null, text: `step ${i}` })),
    pin: null, serverNowUnix: 1000, skewSec: 0,
  };
  return { tracker: buildTrackerView(state, false, 1_000_000), pins: { rows: [], enabled: false } };
}

describe('windows docked to a window whose content changes height', () => {
  let undo = (): void => {};
  beforeAll(() => { undo = layOut(); });
  afterAll(() => undo());

  const killTasksDeps = (quests: () => QuestsPinsPanel, storage: () => Pick<Storage, 'getItem' | 'setItem'>) => ({
    tracker: { tracker: null }, track: () => true, showTab: (tab: 'quest' | 'killTasks') => quests().showTab(tab), questsHidden: () => false,
    sizedHeight: () => quests().sizedHeight, storage, scope: () => 'acct:A', now: () => 0,
  });
  const hunts = (store: KillTaskStore, n: number): void => {
    store.apply({ version: 8, kind: 'killTasks', serverNowUnix: KT_NOW, part: 0, parts: 1, rows: Array.from({ length: n }, (_, i) => ktRow(`T${i}`, { touchedAtUnix: KT_NOW - i })) });
  };

  /** Quests (21) and window 5 under it, both real DOM, the controller reading and writing them. */
  async function rig(layout: string, questsClosed = false, screen = S) {
    const doc: Document = win.document;
    doc.body.replaceChildren();
    const saves: string[] = [];
    const chain = doc.createElement('div');
    Object.assign(chain.style, { left: '0px', top: '0px', width: '100px', height: '50px' });
    doc.body.appendChild(chain);
    const elements = (): Array<[number, HTMLElement]> => ([[21, doc.getElementById(QUESTS_PINS_ROOT_ID)], [CHAIN_ID, chain]] as Array<[number, HTMLElement | null]>)
      .filter((e): e is [number, HTMLElement] => e[1] !== null);
    let placed = (): void => {};
    const deps: SnapControllerDeps = {
      screen: () => screen,
      rects: () => new Map(elements().map(([id, el]) => [id, box(el)])),
      fallback: () => null,
      applyPositions: (p) => {
        for (const [id, el] of elements()) { const at = p.get(id); if (at) { el.style.left = `${at.x}px`; el.style.top = `${at.y}px`; if (id === 21) placed(); } }
      },
      clearGeometry: () => {}, showGuides: () => {},
      save: (j) => { saves.push(j); },
      docksRev: () => 2,
    };
    const ctl = new SnapController(deps);
    let ui: QpUiState = { collapsed: false, closed: questsClosed, stepsFor: 'q', heightRev: 1, tab: 'quest' };
    const store = new KillTaskStore(() => 0);
    const quests: QuestsPinsPanel = new QuestsPinsPanel(doc, doc.body, qpDeps({
      loadUi: () => ({ ...ui }), saveUi: (u) => { ui = { ...u }; },
      tabs: () => ({ killTasks: killTasks.tab }),
      placeFor: (w, h) => ctl.placeFor(21, w, h), snapHooks: () => ctl, resized: () => ctl.placeFollowers(21),
    }));
    const killTasks = createKillTasks(doc, { store, ...killTasksDeps(() => quests, () => ({ getItem: () => null, setItem: () => {} })) });
    placed = () => quests.markPlaced();
    let rev = 0, steps = 1, now = 0;
    const frame = (ms = now): void => { now = ms; killTasks.update(ms); quests.update(ms, rev, 0, () => questView(steps)); };
    const quest = (n: number): void => { rev++; steps = n; frame(now + 2000); };
    /** The window on its Kill tasks tab with `n` hunts. */
    const tasks = (n: number): void => { hunts(store, n); quests.showTab('killTasks'); frame(); };
    quest(1);
    ctl.onLayoutLoaded(layout); // with every window on screen, so no dock is taken for an orphan
    quest(1);
    ctl.placeFollowers(21);
    frame();
    const loadSaves = saves.splice(0);
    const at = (id: number): Rect => box(elements().find((e) => e[0] === id)![1]);
    const root = (): HTMLElement => doc.getElementById(QUESTS_PINS_ROOT_ID)!;
    return { doc, ctl, quests, quest, tasks, frame, now: () => now, at, root, saves, loadSaves, chain };
  }
  const DOCKED = '{"v":1,"windows":{"21":{"h":"left","v":"top","dx":8,"dy":84},"5":{"to":"21","edge":"bottom","align":"left"}}}';
  const stacked = (r: Awaited<ReturnType<typeof rig>>) => {
    const q = r.at(21), c = r.at(CHAIN_ID);
    return [c.y - (q.y + q.h), c.x - q.x];
  };

  it('a taller quest moves the window under Quests, and saves no layout', async () => {
    const r = await rig(DOCKED);
    expect(stacked(r)).toEqual([0, 0]);
    const before = r.at(21).h;
    r.quest(4);
    expect(r.at(21).h).toBeGreaterThan(before);
    expect(stacked(r)).toEqual([0, 0]);
    r.quest(1);
    expect(stacked(r)).toEqual([0, 0]);
    expect(r.saves).toEqual([]);
  });

  it('fold and unfold move it too', async () => {
    const r = await rig(DOCKED);
    r.quest(3);
    for (let i = 0; i < 2; i++) {
      (r.doc.querySelector('.dwqp-fold') as HTMLElement).click();
      expect(stacked(r)).toEqual([0, 0]);
    }
  });

  it('a new hunt row and a tab change move the window under Quests', async () => {
    const r = await rig(DOCKED);
    r.tasks(1);
    expect(stacked(r)).toEqual([0, 0]);
    const one = r.at(21).h;
    r.tasks(3);
    expect(r.at(21).h).toBeGreaterThan(one);
    expect(stacked(r)).toEqual([0, 0]);
    r.quests.showTab('quest');
    expect(stacked(r)).toEqual([0, 0]);
  });

  it('a leader with no snap of its own still takes its follower along', async () => {
    const r = await rig('{"v":1,"windows":{"5":{"to":"21","edge":"bottom","align":"left"}}}');
    r.quest(5);
    expect(stacked(r)).toEqual([0, 0]);
  });

  it('a closed Quests window costs its follower nothing: the entry is kept and it docks when Quests opens', async () => {
    const r = await rig(DOCKED, true);
    expect(r.doc.getElementById(QUESTS_PINS_ROOT_ID)).toBeNull();
    const kept = { to: 21, edge: 'bottom', align: 'left' };
    for (const j of r.loadSaves) expect(parseUiLayout(j)!.windows.get(CHAIN_ID)).toEqual(kept);
    r.ctl.drop(14, { x: 700, y: 0, w: 310, h: 310 }, false); // any drop saves the whole layout
    expect(parseUiLayout(r.saves.at(-1)!)!.windows.get(CHAIN_ID)).toEqual(kept);
    r.quests.reopen();
    const q = r.at(21), c = r.at(CHAIN_ID);
    expect([c.x, c.y]).toEqual([q.x, q.y + q.h]);
  });

  it('a quest that advances while Quests is dragged leaves nothing behind at the drop', async () => {
    const r = await rig(DOCKED);
    const title = r.doc.querySelector('.dwqp-title') as HTMLElement;
    title.dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 20, clientY: 90 }));
    win.dispatchEvent(new win.MouseEvent('mousemove', { clientX: 320, clientY: 120, altKey: true }));
    r.quest(5);
    win.dispatchEvent(new win.MouseEvent('mouseup', { clientX: 320, clientY: 120, altKey: true }));
    expect(stacked(r)).toEqual([0, 0]);
  });

  it('a press on the title with no move takes up the new height at the next refresh', async () => {
    const r = await rig(DOCKED);
    const title = r.doc.querySelector('.dwqp-title') as HTMLElement;
    title.dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 20, clientY: 90 }));
    r.quest(5);
    win.dispatchEvent(new win.MouseEvent('mouseup', { clientX: 20, clientY: 90 }));
    r.quest(5);
    expect(stacked(r)).toEqual([0, 0]);
  });

  it('on Kill tasks, moved by its leader, it caps its height afresh for the new top', async () => {
    const r = await rig('{"v":1,"windows":{"5":{"h":"left","v":"top","dx":8,"dy":100},"21":{"to":"5","edge":"bottom","align":"left"}}}');
    r.tasks(5);
    expect(r.root().style.maxHeight).toBe(`${S.h - 150}px`);
    r.chain.style.height = '500px';
    r.ctl.placeFollowers(CHAIN_ID);
    r.frame();
    expect([r.root().style.maxHeight, r.at(21).y + r.at(21).h]).toEqual(['168px', S.h]);
  });

  it('on Kill tasks, what moves outside the layout is taken up once a second', async () => {
    const r = await rig(DOCKED);
    r.tasks(5);
    const root = r.root();
    const full = root.offsetHeight, h = win.innerHeight, t = r.now();
    try {
      win.innerHeight = 300;
      r.frame(t + 999);
      expect(root.offsetHeight).toBe(full);
      r.frame(t + 1000);
      expect(root.offsetHeight).toBeLessThan(full);
    } finally { win.innerHeight = h; }
  });

  it('a follower being dragged is left where the player holds it', async () => {
    const r = await rig(DOCKED);
    r.chain.style.left = '600px';
    r.chain.style.top = '600px';
    r.ctl.dragMove(CHAIN_ID, box(r.chain), true);
    r.quest(4);
    expect([r.chain.style.left, r.chain.style.top]).toEqual(['600px', '600px']);
  });
});

describe('default docks of a saved layout', () => {
  const layout = (windows: Record<number, unknown>) => JSON.stringify({ v: 1, windows });
  const PINS_UNDER_QUESTS = { to: '21', edge: 'bottom', align: 'left' };
  const PINS_UNDER_KT = { to: '24', edge: 'bottom', align: 'left' };
  const KT_UNDER_RADAR = { to: '14', edge: 'bottom', align: 'right' };
  const NEW_PINS = { to: 14, edge: 'bottom', align: 'right' };
  const NEW_KT = { to: 21, edge: 'bottom', align: 'left' };
  const memory = () => {
    const data = new Map<string, string>();
    return { data, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); } };
  };

  function load(json: string, storage: Pick<Storage, 'getItem' | 'setItem'>, scope = 'a:b') {
    const saves: string[] = [];
    let adopted = 0;
    const rects = new Map<number, Rect>([[14, { x: 714, y: 0, w: 310, h: 310 }], [21, { x: 8, y: 84, w: 340, h: 180 }], [23, { x: 0, y: 0, w: 310, h: 120 }], [24, { x: 0, y: 0, w: 340, h: 200 }], [8, { x: 0, y: 568, w: 410, h: 200 }]]);
    const ctl = new SnapController({
      screen: () => S, rects: () => rects, fallback: () => null, applyPositions: () => {}, clearGeometry: () => {}, showGuides: () => {},
      save: (j) => { saves.push(j); }, adoptRadarDefaultSize: () => { adopted++; },
      ...docksRevStore(() => storage, () => scope),
    });
    ctl.onLayoutLoaded(json);
    const entry = (id: number) => parseUiLayout(saves.at(-1) ?? json)!.windows.get(id);
    return { ctl, saves, entry, adopted: () => adopted };
  }

  it('Pins under Quests and Kill Tasks under the radar both take the new places, once across a reload', () => {
    const st = memory();
    const t = load(layout({ 23: PINS_UNDER_QUESTS, 24: KT_UNDER_RADAR }), st);
    expect([t.entry(23), t.entry(24), t.adopted()]).toEqual([NEW_PINS, NEW_KT, 1]);
    expect(st.data.get('dw-qp-dock-migrated:a:b')).toBe('2');
    const old = layout({ 23: PINS_UNDER_QUESTS, 24: KT_UNDER_RADAR }); // now the player's own choice
    const again = load(old, st);
    expect([again.entry(23), again.entry(24), again.adopted()]).toEqual([{ to: 21, edge: 'bottom', align: 'left' }, { to: 14, edge: 'bottom', align: 'right' }, 0]);
  });

  it('Pins under Kill Tasks moves too', () => {
    expect(load(layout({ 23: PINS_UNDER_KT }), memory()).entry(23)).toEqual(NEW_PINS);
  });

  it.each([
    [23, { to: '21', edge: 'bottom', align: 'left', o: 4 }],
    [23, { to: '21', edge: 'bottom', align: 'right' }],
    [23, { to: '8', edge: 'top', align: 'left' }],
    [24, { to: '14', edge: 'bottom', align: 'right', o: 4 }],
    [24, { to: '14', edge: 'bottom', align: 'left' }],
    [24, { h: 'right', v: 'top', dx: 0, dy: 0 }],
  ])('any other entry for %s is kept: %j', (id, entry) => {
    const t = load(layout({ [id]: entry }), memory());
    expect(t.entry(id)).toEqual(parseUiLayout(layout({ [id]: entry }))!.windows.get(id));
  });

  it.each([
    ['Quests docked under Kill Tasks', { 21: { to: '24', edge: 'bottom', align: 'left' }, 24: KT_UNDER_RADAR }],
    ['the radar docked under Pins', { 14: { to: '23', edge: 'bottom', align: 'right' }, 23: PINS_UNDER_QUESTS }],
    ['Quests docked under a Kill Tasks with no entry', { 21: { to: '24', edge: 'bottom', align: 'left' } }],
  ])('a new default that would close a loop is not taken: %s', (_name, windows) => {
    const t = load(layout(windows), memory());
    for (const [id, s] of parseUiLayout(layout(windows))!.windows) expect(t.entry(id)).toEqual(s);
  });

  it('the earlier flag value 1 runs only the new step', () => {
    const st = memory();
    st.setItem('dw-qp-dock-migrated:a:b', '1');
    const t = load(layout({ 21: { to: '8', edge: 'top', align: 'left' }, 24: KT_UNDER_RADAR }), st);
    expect(t.entry(21)).toEqual({ to: 8, edge: 'top', align: 'left' });
    expect(t.entry(24)).toEqual(NEW_KT);
  });

  it('an unreadable flag reads as none', () => {
    const st = memory();
    st.setItem('dw-qp-dock-migrated:a:b', 'yes');
    expect(load(layout({ 21: { to: '8', edge: 'top', align: 'left' } }), st).entry(21)).toEqual({ h: 'left', v: 'top', dx: 8, dy: 84 });
  });

  it('a window dropped this session is not moved', () => {
    const t = load(layout({ 23: PINS_UNDER_QUESTS }), memory(), 'other');
    t.ctl.teardown();
    t.ctl.begin();
    const st = memory();
    const saves: string[] = [];
    const rects = new Map<number, Rect>([[21, { x: 8, y: 84, w: 340, h: 180 }], [23, { x: 8, y: 264, w: 310, h: 120 }]]);
    const ctl = new SnapController({
      screen: () => S, rects: () => rects, fallback: () => null, applyPositions: () => {}, clearGeometry: () => {}, showGuides: () => {},
      save: (j) => { saves.push(j); }, ...docksRevStore(() => st, () => 'a:b'),
    });
    ctl.drop(23, { x: 8, y: 264, w: 310, h: 120 }, false); // before the layout arrives
    ctl.onLayoutLoaded(layout({ 23: PINS_UNDER_QUESTS }));
    expect(parseUiLayout(saves.at(-1)!)!.windows.get(23)).toEqual({ to: 21, edge: 'bottom', align: 'left' });
  });

  it('storage that throws migrates once per session, and again for the next one', () => {
    const t = load(layout({}), { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } });
    const old = layout({ 24: KT_UNDER_RADAR });
    t.ctl.onLayoutLoaded(old);
    expect(t.ctl.placeFor(24, 340, 200)).toEqual({ x: 684, y: 310 }); // the in-memory revision held: the entry is used as saved
    t.ctl.teardown();
    t.ctl.begin();
    t.ctl.onLayoutLoaded(old); // another character may log in next
    expect(t.ctl.placeFor(24, 340, 200)).toEqual({ x: 8, y: 264 });
  });
});

describe('the radar default size and the pin button', () => {
  const saved: Partial<Record<(typeof DOM_GLOBALS)[number], unknown>> = {};
  const realGetContext = win.HTMLCanvasElement.prototype.getContext;
  let GameUICtor: any;
  beforeAll(async () => {
    installDomGlobals(win, DOM_GLOBALS, saved);
    const ctx = () => new Proxy({} as Record<string, unknown>, { get: (t, k) => (k in t ? t[k as string] : () => undefined), set: (t, k, v) => { t[k as string] = v; return true; } });
    win.HTMLCanvasElement.prototype.getContext = function () { this.__ctx ??= ctx(); return this.__ctx; };
    GameUICtor = (await import('../packages/renderer/src/ui/GameUI.js')).GameUI;
  });
  afterAll(() => {
    win.HTMLCanvasElement.prototype.getContext = realGetContext;
    restoreDomGlobals(DOM_GLOBALS, saved);
  });

  function makeUI(geo?: { x: number; y: number; w: number; h: number }) {
    win.localStorage.clear();
    win.document.body.replaceChildren();
    const container = win.document.createElement('div');
    win.document.body.appendChild(container);
    const ui = new GameUICtor(container);
    ui.setChatHistoryScope('acct', 'A');
    ui.setServerChatWindowOptions(null);
    if (geo) ui.persistFloatyWindowGeometry(RADAR_WINDOW_ID, geo);
    ui.showGame();
    return ui;
  }
  /** The wiring main.ts makes, with a None layout reply. */
  const loadLayout = (ui: any) => wireWindowSnap({ gameUI: ui, hudContainer: ui.hudContainer, send: () => {}, log: () => {}, ...docksRevStore(() => win.localStorage, () => 'acct:A') })
    .controller.onLayoutLoaded(null);
  const pxPerMetre = (ui: any) => ui.squareRadar.side / 2 / ui.squareRadar.viewRadius;

  it('the radar default, the Pins window and the toolbar are one width', () => {
    expect([RADAR_SIZE_DEFAULT, PINS_WINDOW_WIDTH, TOOLBAR_WIDTH]).toEqual([310, 310, 310]);
    expect(makeUI().squareRadar.side).toBe(310);
  });

  it('a radar stored at 180 takes 310 once, keeping its top-right corner and the map scale', () => {
    const ui = makeUI({ x: 600, y: 20, w: 180, h: 180 });
    const scale = pxPerMetre(ui);
    loadLayout(ui);
    expect(ui.storedFloatyWindowGeometry(RADAR_WINDOW_ID)).toEqual({ x: 470, y: 20, w: 310, h: 310 });
    expect(ui.squareRadar.side).toBe(310);
    expect(ui.squareRadar.element.style.width).toBe('310px');
    expect(pxPerMetre(ui)).toBeCloseTo(scale, 9);
    ui.persistFloatyWindowGeometry(RADAR_WINDOW_ID, { x: 600, y: 20, w: 180, h: 180 }); // the player's own size now
    loadLayout(ui);
    expect(ui.storedFloatyWindowGeometry(RADAR_WINDOW_ID).w).toBe(180);
  });

  it('a radar near the left edge stops at 0, and any other size stays', () => {
    const left = makeUI({ x: 50, y: 0, w: 180, h: 180 });
    loadLayout(left);
    expect(left.storedFloatyWindowGeometry(RADAR_WINDOW_ID).x).toBe(0);
    const other = makeUI({ x: 600, y: 20, w: 200, h: 200 });
    loadLayout(other);
    expect(other.storedFloatyWindowGeometry(RADAR_WINDOW_ID)).toEqual({ x: 600, y: 20, w: 200, h: 200 });
  });

  it('after a browser resize the chat moves a frame later: the next applied position heals the Kill tasks tab at once', () => {
    const undoLayout = layOut();
    const h = win.innerHeight;
    try {
      win.innerHeight = 900;
      const ui = makeUI();
      const storage = () => win.localStorage as Storage;
      const wired = wireWindowSnap({ gameUI: ui, hudContainer: ui.hudContainer, send: () => {}, log: () => {}, ...docksRevStore(storage, () => 'acct:A') });
      let chat = { x: 0, y: 700, w: 410, h: 200 };
      win.document.getElementById(QUESTS_PINS_ROOT_ID)?.remove();
      const store = new KillTaskStore(() => 0);
      let tabUi: QpUiState = { collapsed: false, closed: false, stepsFor: '', heightRev: 1, tab: 'killTasks' };
      const quests: QuestsPinsPanel = new QuestsPinsPanel(win.document, win.document.body, qpDeps({
        loadUi: () => ({ ...tabUi }), saveUi: (u) => { tabUi = { ...u }; }, tabs: () => ({ killTasks: killTasks.tab }),
        placeFor: (w, ht) => ui.windowSnap?.placeFor(21, w, ht) ?? null, snapHooks: () => ui.windowSnap, keepClear: () => [chat],
      }));
      const killTasks = createKillTasks(win.document, {
        store, tracker: { tracker: null }, track: () => true, showTab: (tab) => quests.showTab(tab), questsHidden: () => false,
        sizedHeight: () => quests.sizedHeight, storage, scope: () => 'acct:A', now: () => 0,
      });
      ui.registerSnapPagePanel(21, () => win.document.getElementById(QUESTS_PINS_ROOT_ID), { placed: () => quests.markPlaced() });
      const frame = (ms: number): void => { killTasks.update(ms); quests.update(ms, 1, 0, () => questView(1)); };
      store.apply({ version: 8, kind: 'killTasks', serverNowUnix: KT_NOW, part: 0, parts: 1, rows: Array.from({ length: 5 }, (_, i) => ktRow(`T${i}`, { touchedAtUnix: KT_NOW - i })) });
      wired.controller.onLayoutLoaded('{"v":1,"windows":{"21":{"h":"left","v":"top","dx":8,"dy":200}}}');
      frame(0);
      const k = () => (win.document.getElementById(QUESTS_PINS_ROOT_ID) as HTMLElement).offsetHeight;
      const full = k();
      win.innerHeight = 620;
      chat = { ...chat, y: 420 };
      wired.controller.screenResized();
      frame(0);
      expect(k()).toBeLessThan(full);
      win.innerHeight = 900;
      frame(1000); // a frame before GameUI's reflow: the chat is still where the small screen had it
      expect(k()).toBeLessThan(full);
      chat = { ...chat, y: 700 };
      wired.controller.screenResized();
      frame(1000);
      expect(k()).toBe(full);
    } finally {
      win.innerHeight = h;
      undoLayout();
    }
  });

  it('a Quest List redraw that changes its height tells its followers', () => {
    const undoLayout = layOut();
    try {
      let heard = 0;
      const list = new QuestLogPanel(win.document, win.document.body, {
        requestPage: () => true, track: () => true, random: () => {}, say: () => {}, loadPosition: () => null, savePosition: () => {},
        isDisabled: () => false, resized: () => { heard++; },
      } as unknown as ConstructorParameters<typeof QuestLogPanel>[2]);
      const view = (n: number) => ({
        loaded: true, page: 0, pages: 1, pageText: '1/1', hasPrev: false, hasNext: false,
        rows: Array.from({ length: n }, (_, i) => ({ questId: `q${i}`, title: `q${i}`, name: `q${i}`, badges: [], solves: '', cooldownText: null, canTrack: false, tracked: false })),
      }) as unknown as Parameters<QuestLogPanel['render']>[0];
      list.open();
      heard = 0;
      list.render(view(3));
      expect(heard).toBe(1);
      list.render(view(3));
      expect(heard).toBe(1);
      list.render(view(1));
      expect(heard).toBe(2);
      list.close();
    } finally { undoLayout(); }
  });

  it('the pin button opens and closes the Pins window, shows its state, and survives a radar rebuild', () => {
    const ui = makeUI();
    let want = false;
    const button = createRadarPinsButton(() => pins.toggle());
    const pins: PinsWindow = new PinsWindow(win.document, ui.hudContainer, {
      pinRequest: () => {}, selectedGuid: () => 0, say: () => {}, questPinHidden: () => false, setQuestPinHidden: () => {},
      loadOpen: () => want, saveOpen: (o) => { want = o; }, loadPosition: () => null, savePosition: () => {},
      onOpenChanged: (o) => button.setOpen(o),
    });
    let three = 0;
    const mount3d = (root: HTMLElement): void => { mountDungeon3dButton(root, () => { three++; }).setVisible(true); };
    ui.onSquareRadarBuilt = mount3d; // the 3D button's handler, already there
    mount3d(ui.squareRadar.element);
    hookRadarPinsButton(ui, button, ui.squareRadar.element);
    const b = () => ui.hudContainer.querySelector('#hud-radar [data-pins-button]') as HTMLButtonElement;
    const root = () => win.document.getElementById(PINS_WINDOW_ROOT_ID) as HTMLElement | null;
    const state = () => [b().getAttribute('aria-pressed'), b().title, b().getAttribute('aria-label'), root() !== null];
    const shown = ['true', 'Hide pins', 'Hide pins', true];
    const hidden = ['false', 'Show pins', 'Show pins', false];
    pins.render({ tracker: { mode: 'empty', title: '', pinLine: null }, pins: { rows: [], enabled: true } }); // what it draws when it opens
    expect(state()).toEqual(hidden);
    expect([b().style.right, b().style.bottom, b().querySelector('svg')!.getAttribute('aria-hidden')]).toEqual(['6px', '6px', 'true']);
    const other = ui.hudContainer.querySelector('[data-dungeon3d-button]') as HTMLButtonElement;
    expect(other.style.right).toBe('37px');

    b().focus();
    b().click();
    expect(state()).toEqual(shown);
    expect(win.document.activeElement).not.toBe(b());
    expect(root()!.parentElement).toBe(ui.hudContainer);
    b().click();
    expect([...state(), three]).toEqual([...hidden, 0]);
    pins.toggle(); // the keybind
    expect(state()).toEqual(shown);
    (root()!.querySelector('.dwqp-x') as HTMLElement).click();
    expect(state()).toEqual(hidden);
    want = true; // the saved choice at login
    pins.endSession();
    pins.update(0, 1, 0, () => ({ tracker: { mode: 'empty', title: '', pinLine: null }, pins: { rows: [], enabled: true } }));
    expect(state()).toEqual(shown);
    ui.renderHUD(); // the radar and the HUD layer are built again
    expect(b()).toBeNull();
    ui.onSquareRadarBuilt(ui.squareRadar.element); // what GameUI calls for a DreamWeave radar
    expect(ui.hudContainer.querySelectorAll('#hud-radar button').length).toBe(2);
    expect(b()).not.toBeNull();
    pins.update(10, 1, 0, () => ({ tracker: { mode: 'empty', title: '', pinLine: null }, pins: { rows: [], enabled: true } }));
    expect(state()).toEqual(shown);
    pins.endSession();
    expect(state()).toEqual(hidden);
  });

  it('a press on the pin button reaches neither the radar nor the page, and starts no radar drag', () => {
    const ui = makeUI();
    const button = createRadarPinsButton(() => {});
    button.attachRadar(ui.squareRadar.element);
    const b = ui.squareRadar.element.querySelector('[data-pins-button]') as HTMLButtonElement;
    const before = ui.squareRadar.element.style.cssText;
    let heard = 0;
    ui.squareRadar.element.addEventListener('mousedown', () => { heard++; });
    ui.squareRadar.element.addEventListener('click', () => { heard++; });
    b.dispatchEvent(new win.MouseEvent('mousedown', { clientX: 5, clientY: 5, bubbles: true }));
    win.document.dispatchEvent(new win.MouseEvent('mousemove', { clientX: 105, clientY: 105, bubbles: true }));
    win.document.dispatchEvent(new win.MouseEvent('mouseup', { clientX: 105, clientY: 105, bubbles: true }));
    b.click();
    expect([heard, ui.squareRadar.element.style.cssText]).toEqual([0, before]);
  });
});

describe('the Pins window in the right column', () => {
  let undo = (): void => {};
  beforeAll(() => { undo = layOut(); });
  afterAll(() => undo());

  /** The real controller: Pins under the radar, the toolbar docked under Pins, and the panels window when it is open. */
  function column() {
    const doc: Document = win.document;
    doc.body.replaceChildren();
    const div = (at: Rect): HTMLElement => {
      const el = doc.createElement('div');
      Object.assign(el.style, { left: `${at.x}px`, top: `${at.y}px`, width: `${at.w}px`, height: `${at.h}px` });
      return el;
    };
    const radar = div({ x: 714, y: 0, w: 310, h: 310 });
    const bar = div({ x: 714, y: 668, w: 310, h: 100 });
    const panels = new Map<number, HTMLElement>();
    const elements = (): Array<[number, HTMLElement]> => {
      const pins = doc.getElementById(PINS_WINDOW_ROOT_ID);
      return [[14, radar], [10, bar], ...panels, ...(pins ? [[23, pins] as [number, HTMLElement]] : [])];
    };
    const rects = (): Map<number, Rect> => new Map(elements().map(([id, el]) => [id, { ...box(el), w: parseInt(el.style.width, 10) || 310 }]));
    const ctl = new SnapController({
      screen: () => S, rects, fallback: () => null,
      applyPositions: (p) => { for (const [id, el] of elements()) { const at = p.get(id); if (at) { el.style.left = `${at.x}px`; el.style.top = `${at.y}px`; if (id === 23) pins.markPlaced(); } } },
      clearGeometry: () => {}, showGuides: () => {}, save: () => {}, docksRev: () => 2,
    });
    const pins = new PinsWindow(doc, doc.body, {
      pinRequest: () => {}, selectedGuid: () => 0, say: () => {}, questPinHidden: () => false, setQuestPinHidden: () => {},
      loadOpen: () => true, saveOpen: () => {}, loadPosition: () => null, savePosition: () => {},
      placeFor: (w, h) => ctl.placeFor(23, w, h), snapHooks: () => ctl, resized: () => ctl.placeFollowers(23),
      keepClear: () => keepClearOf(rects(), PINS_KEEP_CLEAR_IDS),
    });
    let rev = 0;
    const rows = (n: number): number => {
      rev++;
      pins.update(rev * 2000, rev, 0, () => ({
        tracker: { mode: 'empty', title: '', pinLine: null },
        pins: { rows: pinsPanelRows(Array.from({ length: n }, (_, i) => ({ slot: i + 1, flags: 0, cellId: 0xa9b40001, x: 1, y: 1, z: 1, realmId: 0, label: `p${i}`, place: '' })), true, { x: 0, y: 0, z: 0 }, false), enabled: true },
      }));
      return doc.getElementById(PINS_WINDOW_ROOT_ID)!.offsetHeight;
    };
    return { ctl, rows, panels, div, bar, radar };
  }

  it('a window docked below Pins does not cap it, and follows it up and down', () => {
    const c = column();
    c.ctl.onLayoutLoaded('{"v":1,"windows":{"14":{"h":"right","v":"top","dx":0,"dy":0},"23":{"to":"14","edge":"bottom","align":"right"},"10":{"to":"23","edge":"bottom","align":"right"}}}');
    const heights: number[] = [];
    for (const n of [2, 6, 1, 6]) {
      heights.push(c.rows(n));
      expect(parseInt(c.bar.style.top, 10)).toBe(310 + heights.at(-1)!);
    }
    expect(heights).toEqual([140, 260, 100, 260]); // five pin slots: six asked for shows five
  });

  it('the toolbar docked under Pins is left its height at the screen bottom, not covered', () => {
    const c = column();
    c.bar.style.height = '250px';
    c.ctl.onLayoutLoaded('{"v":1,"windows":{"23":{"to":"14","edge":"bottom","align":"right"},"10":{"to":"23","edge":"bottom","align":"right"}}}');
    for (const n of [6, 1, 6]) {
      const h = c.rows(n);
      expect([h, parseInt(c.bar.style.top, 10)]).toEqual(n === 1 ? [100, 410] : [208, S.h - 250]);
    }
  });

  it('a side dock that would hold a window above the screen holds it at the top', () => {
    expect(heightAnchor({ to: 14, edge: 'left', o: -300 }, { x: 714, y: 100, w: 310, h: 310 }, S)).toEqual({ top: 0 });
  });

  it('it stops above the panels window while that is open, and grows back when it closes', () => {
    const c = column();
    c.ctl.onLayoutLoaded('{"v":1,"windows":{"23":{"to":"14","edge":"bottom","align":"right"}}}');
    expect(c.rows(6)).toBe(260);
    c.panels.set(9, c.div({ x: 714, y: 480, w: 310, h: 188 }));
    expect(c.rows(6)).toBe(170);
    c.panels.set(9, c.div({ x: 714, y: 280, w: 310, h: 388 })); // taller: it starts above Pins
    expect(c.rows(6)).toBe(120);
    c.panels.clear();
    expect(c.rows(6)).toBe(260);
    expect(QUESTS_KEEP_CLEAR_IDS).not.toContain(9);
  });

  it('growing downward it stops above the toolbar, and its followers hear of a new height only', () => {
    const doc: Document = win.document;
    doc.body.replaceChildren();
    let heard = 0;
    let top = 310;
    const pins = new PinsWindow(doc, doc.body, {
      pinRequest: () => {}, selectedGuid: () => 0, say: () => {}, questPinHidden: () => false, setQuestPinHidden: () => {},
      loadOpen: () => true, saveOpen: () => {}, loadPosition: () => null, savePosition: () => {},
      placeFor: () => ({ x: 714, y: top }), keepClear: () => [{ x: 714, y: 636, w: 310, h: 132 }], resized: () => { heard++; },
    });
    const input = () => ({ tracker: { mode: 'empty' as const, title: '', pinLine: null }, pins: { rows: [], enabled: true } });
    pins.update(0, 1, 0, input);
    const root = doc.getElementById(PINS_WINDOW_ROOT_ID)!;
    expect([root.style.pointerEvents, root.style.maxHeight, heard]).toEqual(['auto', `${636 - 310}px`, 1]);
    pins.update(2000, 1, 0, input);
    expect(heard).toBe(1);
    top = 600; // its leader grew
    pins.markPlaced();
    pins.update(2001, 1, 0, input);
    expect(root.style.maxHeight).toBe('120px');
  });
});
