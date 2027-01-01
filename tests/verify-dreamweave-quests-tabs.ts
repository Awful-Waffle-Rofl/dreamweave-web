/**
 * DreamWeave Quests window: the tab row (Quest, Kill tasks, Stamps), the remembered tab, and how the window holds another
 * tab's body (mounted once, never detached while it stays on screen, its scroll kept). Made-up tab bodies only.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { qpDeps } from './_harness/questsPins.js';
import { QUESTS_PINS_ROOT_ID, QuestsPinsPanel, type QuestsPinsDeps, type QuestsPinsInput } from '../packages/renderer/src/dreamweave/quests/QuestsPinsPanel.js';
import { DEFAULT_QP_UI, parseQpUi, type QpUiState } from '../packages/renderer/src/dreamweave/quests/questsPinsModel.js';
import { buildTrackerView } from '../packages/renderer/src/dreamweave/quests/questTrackerPanelModel.js';
import type { TrackerState } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';
import type { QpTabBody } from '../packages/renderer/src/dreamweave/quests/qpTab.js';
import type { WindowSnapHooks } from '../packages/renderer/src/dreamweave/ui/snap/snapController.js';
import { capHeight, keepClearOnPage } from '../packages/renderer/src/dreamweave/ui/snap/snapHeight.js';
import { QUESTS_KEEP_CLEAR_IDS } from '../packages/renderer/src/dreamweave/ui/snap/keepClearIds.js';
import { MAIN_CHAT_WINDOW_ID } from '../packages/renderer/src/ui/FloatyChatModel.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
let win: any;
let doc: Document;
beforeEach(async () => { win = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 }); doc = win.document; });

const questInput = (title = 'Mite Maze'): QuestsPinsInput => {
  const state: TrackerState = {
    quest: {
      hasQuest: true, exclusive: false, complete: false, cooldown: false, attributed: false, guideMissing: false, manualFinish: false, tier: 1,
      currentStep: 0, availableAtUnix: 0, questId: 'q', title, wikiUrl: '', attribution: '', levelMin: 0, levelMax: 0, kind: 'unknown',
      reward: { status: 'unknown', random: false, varies: false, partial: false, lines: [] },
    },
    steps: [{ state: 'current', optional: false, manual: false, markable: false, marked: false, earnsStamp: false, guided: false, counter: null, npcWcid: null, text: 'Find the lever' }],
    pin: null, serverNowUnix: 1000, skewSec: 0,
  };
  return { tracker: buildTrackerView(state, false, 1_000_000), pins: { rows: [], enabled: false } };
};

function fakeTab(label: string, over: Partial<{ available: boolean; count: number; dot: boolean }> = {}) {
  const t = {
    available: true, count: 0, dot: false, ...over,
    mounts: 0, unmounts: 0, updates: 0, redrawn: false, body: null as HTMLElement | null,
    mount(body: HTMLElement) {
      if (!body.isConnected) throw new Error('mounted out of the page');
      if (body.childNodes.length) throw new Error('mounted a used element');
      t.mounts++;
      t.body = body;
      const line = doc.createElement('button');
      line.textContent = `${label} body`;
      body.appendChild(line);
    },
    unmount() { t.unmounts++; t.body = null; },
    update() { t.updates++; const r = t.redrawn; t.redrawn = false; return r; },
  };
  return t satisfies QpTabBody;
}

function make(o: { ui?: Partial<QpUiState>; deps?: Partial<QuestsPinsDeps>; kt?: Parameters<typeof fakeTab>[1]; st?: Parameters<typeof fakeTab>[1] } = {}) {
  const kt = fakeTab('hunts', o.kt);
  const st = fakeTab('stamps', o.st);
  const saves: QpUiState[] = [];
  let ui: QpUiState = { ...DEFAULT_QP_UI, heightRev: 1, ...o.ui };
  let closes = 0;
  let geometry: { x?: number; y?: number; w?: number; h?: number } | null = null;
  const panel = new QuestsPinsPanel(doc, doc.body, qpDeps({
    loadUi: () => ({ ...ui }), saveUi: (s) => { ui = { ...s }; saves.push({ ...s }); },
    loadGeometry: () => geometry, saveGeometry: (g) => { geometry = g; },
    tabs: () => ({ killTasks: kt, stamps: st }),
    closed: () => { closes++; },
    ...o.deps,
  }));
  let now = 0;
  let title = 'Mite Maze';
  let revision = 1;
  const frame = (ms = 16): void => { now += ms; panel.update(now, revision, 0, () => questInput(title)); };
  const root = () => doc.getElementById(QUESTS_PINS_ROOT_ID) as HTMLElement | null;
  const tabs = () => Array.from(root()?.querySelectorAll<HTMLButtonElement>('.dwqp-tab') ?? []);
  const tab = (id: string) => root()!.querySelector(`.dwqp-tab[data-tab="${id}"]`) as HTMLButtonElement;
  const names = () => tabs().map((b) => b.querySelector('.dwqp-tab-name')!.textContent);
  const pressed = () => tabs().filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.dataset.tab);
  const counts = () => tabs().map((b) => b.querySelector('.dwqp-tab-count')!.textContent);
  const dots = () => tabs().map((b) => !(b.querySelector('.dwqp-tab-dot') as HTMLElement).hidden);
  const body = () => root()!.querySelector('.dwqp-body') as HTMLElement;
  const fold = () => (root()!.querySelector('.dwqp-fold') as HTMLElement).click();
  return {
    panel, kt, st, saves, frame, root, tabs, tab, names, pressed, counts, dots, body, fold,
    ui: () => ui, closes: () => closes,
    setGeometry: (g: typeof geometry) => { geometry = g; },
    retitle: (t: string) => { title = t; revision++; },
  };
}
const click = (el: Element, detail = 1) => el.dispatchEvent(new win.MouseEvent('click', { bubbles: true, detail }));

describe('the tab row', () => {
  it('lists Quest, Kill tasks and Stamps in that order, with the count and the dot of each', () => {
    const r = make({ kt: { count: 7, dot: true }, st: { dot: true } });
    r.frame();
    expect(r.names()).toEqual(['Quest', 'Kill tasks', 'Stamps']);
    expect(r.pressed()).toEqual(['quest']);
    expect(r.counts()).toEqual(['', '7', '']);
    expect(r.dots()).toEqual([false, true, true]);
    expect(Array.from(r.root()!.children, (c) => (c as HTMLElement).className.split(' ')[0])).toEqual(['dwqp-title', 'dwqp-tabs', 'dwqp-body', 'dwqp-grip']);
    r.kt.count = 0;
    r.kt.dot = false;
    r.frame();
    expect(r.counts()).toEqual(['', '', '']);
    expect(r.dots()).toEqual([false, false, true]);
  });

  it('is not there with only Quest: no tabs at all, or none of them available', () => {
    for (const deps of [{ tabs: undefined }, {}]) {
      const r = make({ deps, kt: { available: false }, st: { available: false } });
      r.frame();
      expect(r.root()!.querySelector('.dwqp-tabs')).toBeNull();
      expect(Array.from(r.root()!.children, (c) => (c as HTMLElement).className)).toEqual(['dwqp-title', 'dwqp-body', 'dwqp-grip']);
      r.panel.endSession();
    }
  });

  it('lists only the tabs that are available, and takes one up or drops it at the next frame', () => {
    const r = make({ st: { available: false } });
    r.frame();
    expect(r.names()).toEqual(['Quest', 'Kill tasks']);
    const kills = r.tab('killTasks');
    r.st.available = true;
    r.frame();
    expect(r.names()).toEqual(['Quest', 'Kill tasks', 'Stamps']);
    expect(r.tab('killTasks')).toBe(kills); // a button that stays is never replaced
    r.st.available = false;
    r.kt.available = false;
    r.frame();
    expect(r.root()!.querySelector('.dwqp-tabs')).toBeNull();
  });

  it('every tab body is asked once a frame, open or closed', () => {
    const r = make({ ui: { closed: true } });
    r.frame();
    r.frame();
    expect(r.root()).toBeNull();
    expect([r.kt.updates, r.st.updates]).toEqual([2, 2]);
    expect([r.kt.mounts, r.st.mounts]).toEqual([0, 0]);
  });
});

describe('the chosen tab', () => {
  it('a press saves it and shows that body; Quest comes back as it was', () => {
    const r = make();
    r.frame();
    const questText = r.body().textContent;
    click(r.tab('killTasks'));
    expect(r.ui().tab).toBe('killTasks');
    expect(r.pressed()).toEqual(['killTasks']);
    expect(r.body().textContent).toBe('hunts body');
    expect(r.body().classList.contains('dwqp-tabbody')).toBe(true);
    expect(r.panel.shownTab).toBe('killTasks');
    click(r.tab('stamps'));
    expect([r.kt.unmounts, r.st.mounts, r.body().textContent]).toEqual([1, 1, 'stamps body']);
    click(r.tab('quest'));
    expect(r.ui().tab).toBe('quest');
    expect(r.body().textContent).toBe(questText);
    expect(r.root()!.querySelectorAll('.dwqp-body')).toHaveLength(1);
  });

  it('a press on a tab button lands though its number and dot change under it', () => {
    const r = make({ kt: { count: 2 } });
    r.frame();
    const b = r.tab('killTasks');
    const watch = new win.MutationObserver(() => {});
    watch.observe(b.parentElement!, { childList: true });
    b.dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true }));
    r.kt.count = 3;
    r.kt.dot = true;
    r.retitle('Other');
    r.frame();
    expect(watch.takeRecords()).toEqual([]); // no button of the row left the page, not even for a moment
    watch.disconnect();
    expect(r.tab('killTasks')).toBe(b);
    b.dispatchEvent(new win.MouseEvent('mouseup', { bubbles: true }));
    click(b);
    expect([r.ui().tab, r.counts()[1]]).toEqual(['killTasks', '3']);
  });

  it('a pointer press leaves no focus, a keyboard press keeps it', () => {
    const r = make();
    r.frame();
    r.tab('killTasks').focus();
    click(r.tab('killTasks'), 1);
    expect(r.root()!.contains(doc.activeElement)).toBe(false);
    r.tab('stamps').focus();
    click(r.tab('stamps'), 0);
    expect(doc.activeElement).toBe(r.tab('stamps'));
    r.kt.count = 3;
    r.retitle('Other');
    r.frame();
    expect(doc.activeElement).toBe(r.tab('stamps'));
  });

  it('is shown again on a new window, and arriving late it takes over without ever having been overwritten', () => {
    const r = make({ ui: { tab: 'killTasks' }, kt: { available: false }, st: { available: false } });
    r.frame();
    expect(r.panel.shownTab).toBe('quest');
    expect(r.body().textContent).toContain('Find the lever');
    r.st.available = true; // the ladder arrives first
    r.frame();
    expect(r.pressed()).toEqual(['quest']);
    r.kt.available = true; // then the kill task list
    r.frame();
    expect(r.pressed()).toEqual(['killTasks']);
    expect(r.body().textContent).toBe('hunts body');
    expect(r.saves).toEqual([]);
    r.kt.available = false; // turned off on the server
    r.frame();
    expect(r.pressed()).toEqual(['quest']);
    expect([r.kt.unmounts, r.ui().tab, r.saves]).toEqual([1, 'killTasks', []]);
  });

  it('is kept over a fold, and folded there is no row and no body', () => {
    const r = make({ ui: { tab: 'stamps' } });
    r.frame();
    r.fold();
    expect(r.root()!.querySelector('.dwqp-tabs, .dwqp-body')).toBeNull();
    expect(r.root()!.querySelector('.dwqp-title-text')!.textContent).toContain('Mite Maze');
    expect([r.st.unmounts, r.panel.shownTab]).toEqual([1, null]);
    r.fold();
    expect([r.st.mounts, r.pressed(), r.panel.shownTab]).toEqual([2, ['stamps'], 'stamps']);
  });

  it('showTab opens a closed window on it, unfolds it for Kill tasks and Stamps, not for Quest, and saves the choice', () => {
    const r = make({ ui: { closed: true, collapsed: true } });
    r.frame();
    expect(r.panel.shownTab).toBeNull();
    r.panel.showTab('quest');
    expect([r.ui().closed, r.ui().collapsed, r.ui().tab, r.panel.shownTab]).toEqual([false, true, 'quest', null]);
    expect(r.root()!.querySelector('.dwqp-body')).toBeNull();
    r.panel.showTab('killTasks');
    expect([r.ui().collapsed, r.ui().tab, r.panel.shownTab]).toEqual([false, 'killTasks', 'killTasks']);
    expect(r.body().textContent).toBe('hunts body');
    r.panel.userClose();
    r.panel.showTab('stamps');
    expect([r.ui().closed, r.body().textContent]).toEqual([false, 'stamps body']);
  });

  it('showTab before the first frame draws nothing wrong and shows the tab once the window has its content', () => {
    const r = make({ ui: { closed: true } });
    r.panel.showTab('killTasks');
    expect([r.ui().tab, r.ui().closed]).toEqual(['killTasks', false]);
    r.frame();
    expect(r.body().textContent).toBe('hunts body');
  });

  it('is parsed with care: anything else reads Quest', () => {
    expect(DEFAULT_QP_UI.tab).toBe('quest');
    for (const tab of ['quest', 'killTasks', 'stamps']) expect(parseQpUi(JSON.stringify({ tab })).tab).toBe(tab);
    for (const raw of [null, '{', '{}', '{"tab":3}', '{"tab":"pins"}']) expect(parseQpUi(raw).tab, `${raw}`).toBe('quest');
  });
});

describe('a tab body on screen', () => {
  it('stays the same element, never detached, while the title, the counts and the tab set change around it', () => {
    const r = make({ ui: { tab: 'killTasks' }, st: { available: false } });
    r.frame();
    const root = r.root()!;
    const body = r.body();
    const seen = new win.MutationObserver(() => {});
    seen.observe(root, { childList: true });
    r.retitle('Another Quest');
    r.kt.count = 4;
    r.st.available = true;
    r.frame();
    r.st.available = false;
    r.frame();
    r.st.available = true;
    r.kt.dot = true;
    r.frame(2000);
    const removed = (seen.takeRecords() as Array<{ removedNodes: ArrayLike<Node> }>).flatMap((m) => Array.from(m.removedNodes));
    seen.disconnect();
    expect(removed.length).toBeGreaterThan(0); // the title was replaced, so the watcher sees
    expect(removed).not.toContain(body);
    expect(r.body()).toBe(body);
    expect([r.kt.mounts, r.kt.unmounts]).toEqual([1, 0]);
    expect(r.counts()).toEqual(['', '4', '']);
  });

  it('keeps each tab\'s scroll until the window closes', () => {
    const r = make();
    r.frame();
    r.body().scrollTop = 10;
    click(r.tab('killTasks'));
    r.body().scrollTop = 50;
    click(r.tab('stamps'));
    expect(r.body().scrollTop).toBe(0);
    click(r.tab('killTasks'));
    expect(r.body().scrollTop).toBe(50);
    click(r.tab('quest'));
    expect(r.body().scrollTop).toBe(10);
    r.fold();
    r.fold();
    expect(r.body().scrollTop).toBe(10);
    click(r.tab('killTasks'));
    expect(r.body().scrollTop).toBe(50);
    r.panel.userClose();
    r.panel.reopen();
    expect(r.body().scrollTop).toBe(0);
  });

  it('is unmounted by a close and by the session end, and closed() hears the player closing only', () => {
    const r = make({ ui: { tab: 'killTasks' } });
    r.frame();
    click(r.tab('quest'));
    click(r.tab('killTasks'));
    r.fold();
    r.fold();
    expect(r.closes()).toBe(0);
    (r.root()!.querySelector('.dwqp-x') as HTMLElement).click();
    expect([r.closes(), r.kt.body]).toEqual([1, null]);
    r.panel.toggle();
    r.panel.toggle();
    expect(r.closes()).toBe(2);
    r.panel.reopen();
    r.panel.setWanted(false);
    expect(r.closes()).toBe(3);
    r.panel.reopen();
    r.panel.endSession();
    expect([r.closes(), r.kt.body]).toEqual([3, null]);
  });
});

describe('the window\'s height with a tab', () => {
  const hooks = { heightAnchor: () => ({ top: 84 }), followsChain: () => false, isDragging: () => false, dragMove: () => null, drop: () => {} } as unknown as WindowSnapHooks;

  it('unsized, on Kill tasks and Stamps it stops above the windows to keep clear; on Quest it is not held', () => {
    const r = make({ deps: { keepClear: () => [{ x: 0, y: 500, w: 410, h: 200 }], placeFor: () => ({ x: 8, y: 84 }), snapHooks: () => hooks } });
    r.frame();
    expect(r.root()!.style.maxHeight).toBe('');
    click(r.tab('killTasks'));
    expect(r.root()!.style.maxHeight).toBe('416px');
    click(r.tab('stamps'));
    expect(r.root()!.style.maxHeight).toBe('416px');
    click(r.tab('quest'));
    expect(r.root()!.style.maxHeight).toBe('');
    click(r.tab('killTasks'));
    r.fold();
    expect(r.root()!.style.maxHeight).toBe('');
  });

  it('is capped again after the snap layout placed it', () => {
    let top = 500;
    const r = make({ ui: { tab: 'killTasks' }, deps: { keepClear: () => [{ x: 0, y: top, w: 410, h: 200 }], placeFor: () => ({ x: 8, y: 84 }), snapHooks: () => hooks } });
    r.frame();
    top = 400;
    r.panel.markPlaced();
    r.frame();
    expect(r.root()!.style.maxHeight).toBe('316px');
  });

  it('sized, the tab body scrolls and nothing caps the window; sizedHeight is the saved height', () => {
    const r = make({ ui: { tab: 'killTasks' }, deps: { keepClear: () => [{ x: 0, y: 500, w: 410, h: 200 }] } });
    r.setGeometry({ x: 8, y: 84, w: 340, h: 600 });
    expect(r.panel.sizedHeight).toBe(600);
    r.frame();
    expect([r.root()!.style.height, r.root()!.style.maxHeight, r.root()!.classList.contains('dwqp-sized')]).toEqual(['600px', '', true]);
    r.fold();
    expect(r.panel.sizedHeight).toBe(600);
    r.fold();
    r.setGeometry({ x: 8, y: 84, w: 340 });
    r.panel.resetSize();
    expect(r.panel.sizedHeight).toBeNull();
    expect(r.root()!.style.height).toBe('');
  });

  it('under a scaled HUD the windows to keep clear are converted to page px: a chat at design y 400 is at 320', () => {
    const root = doc.createElement('div');
    root.style.left = '8px';
    root.style.top = '84px';
    const rects = new Map([[MAIN_CHAT_WINDOW_ID, { x: 0, y: 400, w: 600, h: 200 }]]);
    capHeight({ root, windowId: 1, w: 340, minH: 140, screenH: () => 600, keepClear: () => keepClearOnPage(rects, QUESTS_KEEP_CLEAR_IDS, { x: 0.8, y: 0.8 }) });
    expect(root.style.maxHeight).toBe('236px');
    expect(keepClearOnPage(rects, QUESTS_KEEP_CLEAR_IDS, { x: 0.8, y: 0.8 })).toEqual([{ id: MAIN_CHAT_WINDOW_ID, x: 0, y: 320, w: 480, h: 160 }]);
  });

  it('never goes under 140 px, however little room there is below', () => {
    const low = { heightAnchor: () => ({ top: 700 }), followsChain: () => false, isDragging: () => false, dragMove: () => null, drop: () => {} } as unknown as WindowSnapHooks;
    const r = make({ ui: { tab: 'killTasks' }, deps: { placeFor: () => ({ x: 8, y: 700 }), snapHooks: () => low } });
    r.frame();
    expect(win.innerHeight).toBe(768);
    expect(r.root()!.style.maxHeight).toBe('140px');
  });

  it('a press on the resize corner that never moves sizes nothing and saves nothing', () => {
    let saves = 0;
    const r = make({ ui: { tab: 'killTasks' }, deps: { saveGeometry: () => { saves++; } } });
    r.frame();
    const grip = r.root()!.querySelector('.dwqp-grip')!;
    grip.dispatchEvent(new win.MouseEvent('mousedown', { clientX: 5, clientY: 5, bubbles: true }));
    win.dispatchEvent(new win.MouseEvent('mouseup', { clientX: 5, clientY: 5 }));
    grip.dispatchEvent(new win.MouseEvent('mousedown', { clientX: 5, clientY: 5, bubbles: true }));
    win.dispatchEvent(new win.MouseEvent('mousemove', { clientX: 5, clientY: 5 })); // a move event that goes nowhere
    win.dispatchEvent(new win.MouseEvent('mouseup', { clientX: 5, clientY: 5 }));
    expect([r.panel.sizedHeight, saves, r.root()!.style.height, r.root()!.classList.contains('dwqp-sized')]).toEqual([null, 0, '', false]);
  });

  it('a fold and an unfold keep the scroll of a sized window, read before the height goes', () => {
    const r = make({ ui: { tab: 'killTasks' } });
    r.setGeometry({ x: 8, y: 84, w: 340, h: 300 });
    r.frame();
    const root = r.root()!;
    expect(root.style.height).toBe('300px');
    // As a browser: with no height on the window the body grows to its content and the scroll is clamped to 0.
    let scroll = 50;
    Object.defineProperty(r.body(), 'scrollTop', { configurable: true, get: () => (root.style.height ? scroll : 0), set: (v: number) => { scroll = v; } });
    r.fold();
    r.fold();
    expect(r.body().scrollTop).toBe(50);
  });

  it('a resize by the corner sets sizedHeight at once', () => {
    const r = make({ ui: { tab: 'killTasks' } });
    r.frame();
    expect(r.panel.sizedHeight).toBeNull();
    r.root()!.querySelector('.dwqp-grip')!.dispatchEvent(new win.MouseEvent('mousedown', { clientX: 0, clientY: 0, bubbles: true }));
    win.dispatchEvent(new win.MouseEvent('mousemove', { clientX: 0, clientY: 300 }));
    win.dispatchEvent(new win.MouseEvent('mouseup', { clientX: 0, clientY: 300 }));
    expect(r.panel.sizedHeight).toBe(300);
  });

  it('places itself again when the tab says it redrew', () => {
    let resized = 0;
    let h = 100;
    const had = Object.getOwnPropertyDescriptor(win.HTMLElement.prototype, 'offsetHeight');
    Object.defineProperty(win.HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => h });
    try {
      const r = make({ ui: { tab: 'killTasks' }, deps: { resized: () => { resized++; } } });
      r.frame();
      resized = 0;
      h = 140;
      r.frame();
      expect(resized).toBe(0);
      r.kt.redrawn = true;
      r.frame();
      expect(resized).toBe(1);
      h = 180; // a press in the body changed its content
      click(r.body().querySelector('button')!);
      expect(resized).toBe(2);
    } finally {
      if (had) Object.defineProperty(win.HTMLElement.prototype, 'offsetHeight', had); else delete win.HTMLElement.prototype.offsetHeight;
    }
  });
});

describe('what the window reports as the player\'s own opening (guides in the game)', () => {
  it('says nothing when the client opens it, and names the window or the Kill tasks tab the player asked for', () => {
    const opened: string[] = [];
    const r = make({ deps: { playerOpened: (w) => opened.push(w) } });
    r.frame(); // the window the client opens by itself
    r.panel.showTab('killTasks'); // also the client's own: a marked kill task row
    r.panel.showTab('quest');
    expect(opened).toEqual([]);
    click(r.tab('killTasks'));
    expect(opened).toEqual(['killTasks']);
    click(r.tab('quest'));
    r.panel.toggle(); // closes
    r.panel.toggle();
    expect(opened).toEqual(['killTasks', 'quests']);
    r.panel.userClose();
    r.panel.reopen();
    r.panel.reopen(); // already open
    expect(opened).toEqual(['killTasks', 'quests', 'quests']);
  });
});
