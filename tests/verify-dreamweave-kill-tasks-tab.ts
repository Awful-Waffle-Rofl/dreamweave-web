/**
 * DreamWeave Kill Tasks: the Quests window's Kill tasks tab and the hookups main.ts makes, driven through the real window,
 * store and model. Made-up tasks only.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { KT_NOW, full, ktRow } from './_harness/killTasks.js';
import { qpDeps } from './_harness/questsPins.js';
import { createKillTasks, KT_TRACK_WAIT_MS } from '../packages/renderer/src/dreamweave/quests/killTasksWiring.js';
import { KT_EMPTY_TEXT, rowsThatFit, type KillTaskDirectionsLike } from '../packages/renderer/src/dreamweave/quests/KillTasksTab.js';
import { QUESTS_PINS_ROOT_ID, QuestsPinsPanel, type QuestsPinsDeps, type QuestsPinsInput } from '../packages/renderer/src/dreamweave/quests/QuestsPinsPanel.js';
import { DEFAULT_QP_UI, parseQpUi } from '../packages/renderer/src/dreamweave/quests/questsPinsModel.js';
import { buildTrackerView } from '../packages/renderer/src/dreamweave/quests/questTrackerPanelModel.js';
import { KillTaskStore } from '../packages/renderer/src/dreamweave/quests/killTaskStore.js';
import { KT_HIDDEN_PREFIX, loadKillTasksHidden } from '../packages/renderer/src/dreamweave/quests/killTasksStorage.js';
import type { LegBoxView } from '../packages/renderer/src/dreamweave/quests/questDirections.js';
import type { KillTaskRow } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import type { WindowSnapHooks } from '../packages/renderer/src/dreamweave/ui/snap/snapController.js';
import { heightAnchor, resolveLayout, type WindowSnap } from '../packages/renderer/src/dreamweave/ui/snap/snapModel.js';
import { QUEST_TRACKER_WINDOW_ID, loadFloatyWindowStates, saveFloatyWindowState } from '../packages/renderer/src/ui/FloatyWindowModel.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
let win: any;
let doc: Document;
beforeEach(async () => { win = await loadDomWindow(); doc = win.document; });

const at = (id: string, ago: number, over: Partial<KillTaskRow> = {}) => ktRow(id, { touchedAtUnix: KT_NOW - ago, ...over });
/** 8 taken, 5 of them full. */
const example = () => [at('A', 10), at('B', 20), at('C', 30), at('D', 40, full()), at('E', 50, full()), at('F', 60, full()), at('G', 70, full()), at('H', 80, full())];

function fakeDirections() {
  const d = {
    active: null as string | null, box: null as LegBoxView | null, ver: 0, toggled: [] as string[],
    version: () => d.ver,
    activeId: () => d.active,
    legs: () => d.box,
    stops: 0,
    stop: () => { d.stops++; d.active = null; d.box = null; d.ver++; },
    toggle: (id: string) => {
      d.toggled.push(id);
      d.active = d.active === id ? null : id;
      d.box = d.active ? { kind: 'route', rows: [{ label: 'a', text: 'Walk to the gate', distance: '120 m', title: 'Walk', state: 'current', locked: false }] } : null;
      d.ver++;
    },
  };
  return d;
}

type Box = { x: number; y: number; w: number; h: number };
const noQuest = (): QuestsPinsInput => ({ tracker: buildTrackerView(null, false, KT_NOW * 1000), pins: { rows: [], enabled: false } });
/** The window and the tab wired as main.ts wires them. The character's saved tab is Kill tasks, so its rows are on screen. */
function rig(o: { directions?: KillTaskDirectionsLike; storage?: Map<string, string>; stamps?: boolean } & Partial<Pick<QuestsPinsDeps, 'placeFor' | 'adjustResize' | 'keepClear' | 'snapHooks'>> = {}) {
  const clock = { ms: 1000 };
  const store = new KillTaskStore(() => KT_NOW * 1000);
  const data = o.storage ?? new Map<string, string>();
  const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); } };
  const tracker: { tracker: any } = { tracker: null };
  /** The Track requests, and 'reveal' for each time the Quest tab was asked for. */
  const calls: string[] = [];
  /** Each time the Kill tasks tab was asked for. */
  const hunts: string[] = [];
  const who = { scope: 'acct:One' };
  const net = { sends: true };
  const uiKey = (): string => `dw-quest-tracker-ui:${who.scope}`;
  const geometry = () => loadFloatyWindowStates(storage, who.scope)[QUEST_TRACKER_WINDOW_ID] ?? null;
  const stampsTab = { available: true, count: 0, dot: false, mount: () => {}, unmount: () => {}, update: () => false };
  const panel: QuestsPinsPanel = new QuestsPinsPanel(doc, doc.body, qpDeps({
    loadUi: () => (data.has(uiKey()) ? parseQpUi(data.get(uiKey())) : { ...DEFAULT_QP_UI, heightRev: 1, tab: 'killTasks' }),
    saveUi: (u) => { storage.setItem(uiKey(), JSON.stringify(u)); },
    loadGeometry: geometry,
    saveGeometry: (g) => saveFloatyWindowState(storage, who.scope, QUEST_TRACKER_WINDOW_ID, { ...geometry(), ...g }),
    tabs: () => (o.stamps ? { killTasks: kt.tab, stamps: stampsTab } : { killTasks: kt.tab }),
    closed: () => o.directions?.stop(),
    placeFor: o.placeFor, adjustResize: o.adjustResize, keepClear: o.keepClear, snapHooks: o.snapHooks,
  }));
  const kt = createKillTasks(doc, {
    store, tracker, storage: () => storage, scope: () => who.scope, now: () => clock.ms, directions: o.directions,
    track: (id) => { calls.push(`track ${id}`); return net.sends; },
    showTab: (tab) => { if (tab === 'quest') calls.push('reveal'); else hunts.push(tab); panel.showTab(tab); },
    questsHidden: () => panel.uiState.closed || panel.uiState.collapsed,
    sizedHeight: () => panel.sizedHeight,
  });
  const send = (parts: number, rows: KillTaskRow[]) => store.apply({ version: 8, kind: 'killTasks', serverNowUnix: KT_NOW, part: 0, parts, rows });
  const root = (): HTMLElement | null => doc.getElementById(QUESTS_PINS_ROOT_ID);
  const body = (): HTMLElement | null => root()?.querySelector<HTMLElement>('.dwkt-body') ?? null;
  const frame = (): void => { kt.update(clock.ms); panel.update(clock.ms, 1, 0, noQuest); };
  const all = (sel: string): HTMLElement[] => Array.from(body()?.querySelectorAll<HTMLElement>(sel) ?? []);
  const control = (key: string): HTMLButtonElement | null => all(`[data-key="${key}"]`)[0] as HTMLButtonElement ?? null;
  return {
    kt, panel, store, tracker, calls, hunts, who, clock, data, storage, net, root, body, frame, all, control,
    list: (...rows: KillTaskRow[]) => { send(1, rows); frame(); },
    change: (...rows: KillTaskRow[]) => { send(0, rows); frame(); },
    pass: (ms: number) => { clock.ms += ms; frame(); },
    click: (key: string) => { const b = control(key); if (!b) throw new Error(`no control ${key}`); b.click(); },
    /** The world session ends, in main.ts's order. */
    end: () => { panel.endSession(); kt.endSession(); },
    /** The player closes the Quests window by its x. */
    close: () => { (root()!.querySelector('.dwqp-x') as HTMLElement).click(); },
    /** The Kill tasks tab's number and whether its gold dot shows. */
    label: (): [string, boolean] => {
      const b = root()!.querySelector('.dwqp-tab[data-tab="killTasks"]')!;
      return [b.querySelector('.dwqp-tab-count')!.textContent!, !(b.querySelector('.dwqp-tab-dot') as HTMLElement).hidden];
    },
    /** The ids of the tasks on screen, in order. */
    shown: () => all('[data-task]').map((e) => e.dataset.task),
    text: () => body()?.textContent ?? '',
    focused: () => (doc.activeElement as HTMLElement | null)?.dataset.key ?? null,
  };
}

describe('kill tasks tab: what is on screen', () => {
  it('shows the owner example as three rows and one line, and reaches an NPC in two clicks', () => {
    const d = fakeDirections();
    const r = rig({ directions: d });
    r.list(...example());
    r.frame();
    expect(r.label()).toEqual(['3', true]); // in progress; the five ready to turn in are the dot
    expect(r.shown()).toEqual(['A', 'B', 'C']);
    expect(r.control('ready')!.textContent).toBe('5 ready to turn inShow');
    expect(r.control('ready')!.getAttribute('aria-expanded')).toBe('false');
    expect(r.all('.dwkt-go')).toHaveLength(0);
    expect(r.control('more')).toBeNull();
    r.click('ready');
    expect(r.control('ready')!.getAttribute('aria-expanded')).toBe('true');
    expect(r.shown()).toEqual(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']);
    expect(r.control('go:E')!.textContent).toBe('Hunter E');
    r.click('go:E');
    expect(d.toggled).toEqual(['E']);
    expect(r.control('go:E')!.textContent).toBe('Stop directions to Hunter E');
    expect(r.all('[data-task="E"] .dwkt-leg-text').map((e) => e.textContent)).toEqual(['Walk to the gate']);
    expect(r.control('go:D')!.textContent).toBe('Hunter D');
    r.click('go:E');
    expect(r.control('go:E')!.textContent).toBe('Hunter E');
    expect(r.all('.dwkt-leg')).toHaveLength(0);
  });

  it('needs one click with one task ready', () => {
    const d = fakeDirections();
    const r = rig({ directions: d });
    r.list(at('A', 10), at('B', 20, full()));
    expect(r.text()).toContain('Ready to turn in');
    expect(r.control('ready')).toBeNull();
    r.click('go:B');
    expect(d.toggled).toEqual(['B']);
  });

  it('shows NPC names as plain text without directions, or with no way there', () => {
    const r = rig();
    r.list(at('B', 20, full()));
    expect(r.text()).toContain('Hunter B');
    expect(r.control('go:B')).toBeNull();
    r.end();
    const s = rig({ directions: fakeDirections() });
    s.who.scope = 'acct:Two';
    s.list(at('C', 20, { ...full(), directions: false }), at('D', 30, { ...full(), npc: '', text: 'Give the trophies to the collector.' }));
    expect(s.text()).toContain('Hunter C'); // nothing in progress, so the ready list is open
    expect(s.text()).toContain('Give the trophies to the collector.');
    expect(s.all('.dwkt-go')).toHaveLength(0);
  });

  it('shows a refusal under the NPC, whose button still reads the name', () => {
    const d = fakeDirections();
    const r = rig({ directions: d });
    r.list(at('B', 20, full()));
    d.active = 'B';
    d.box = { kind: 'note', text: 'No route from here.' };
    d.ver++;
    r.frame();
    expect(r.control('go:B')!.textContent).toBe('Hunter B');
    expect(r.all('.dwkt-legs-note')[0].textContent).toBe('No route from here.');
  });

  it('names an NPC on a task not taken and on one ready again, never on one in progress or waiting', () => {
    const r = rig({ directions: fakeDirections() });
    r.list(at('A', 10), ktRow('N', { state: 'notTaken', touchedAtUnix: 0 }), ktRow('W', { state: 'onCooldown', availableAtUnix: KT_NOW + 7200 }),
      ktRow('R', { state: 'readyAgain', availableAtUnix: KT_NOW - 60 }), ktRow('T', { state: 'turnedIn', availableAtUnix: KT_NOW + 72000 }));
    r.change(ktRow('N', { state: 'notTaken', touchedAtUnix: 0 }));
    r.kt.model.show('N');
    r.frame();
    expect(r.text()).toContain('Not taken yet');
    expect(r.control('go:N')!.textContent).toBe('Hunter N');
    expect(r.control('go:A')).toBeNull();
    expect(r.text()).not.toContain('Hunter A');
    expect(r.text()).toContain('Turned in, again in 20h');
    expect(r.control('more')!.textContent).toBe('1 ready to take again, 1 timer');
    r.click('more');
    expect(r.control('more')!.textContent).toBe('Show less');
    expect(r.control('go:R')!.textContent).toBe('Hunter R');
    expect(r.control('go:W')).toBeNull();
    expect(r.text()).not.toContain('Hunter W');
    expect(r.text()).toContain('2h left');
  });

  it('shows server text as text, with the whole of it as a tooltip', () => {
    const r = rig({ directions: fakeDirections() });
    const evil = '<img src=x onerror="boom()">';
    r.list(at('A', 10, { title: evil, npc: '', counters: [{ have: 1, need: 5, label: evil }, { have: 2, need: 5, label: '<b>b</b>' }] }),
      at('B', 20, { ...full(), title: evil, npc: '<i>npc</i>' }));
    expect(r.body()!.querySelector('img, b')).toBeNull();
    expect(r.all('i').every((i) => i.parentElement!.className === 'dwkt-bar')).toBe(true);
    expect(r.text()).toContain(evil);
    expect(r.control('go:B')!.textContent).toBe('<i>npc</i>');
    expect(r.control('go:B')!.title).toBe('<i>npc</i>');
    expect(r.all('.dwkt-name')[0].title).toBe(evil);
    expect(r.control('hide:A')!.getAttribute('aria-label')).toBe(`Hide ${evil}`);
  });

  it('draws the count and the bar, gold while it has just filled', () => {
    const r = rig();
    r.list(at('A', 10, { counters: [{ have: 34, need: 50, label: 'Sample Beast' }] }));
    expect(r.all('.dwkt-count')[0].textContent).toBe('34 / 50');
    expect((r.body()!.querySelector('.dwkt-bar i') as HTMLElement).style.width).toBe('68%');
    r.change(at('A', 0, full()));
    expect(r.all('.dwkt-row')[0].className).toContain('dwkt-filled');
  });

  it('is not listed without a list, and says so with a list and no row', () => {
    const r = rig();
    r.frame();
    expect(r.body()).toBeNull();
    r.change(at('A', 0)); // an older server never sends a list
    expect([r.kt.supported, r.kt.tab.available]).toEqual([false, false]);
    expect(r.root()!.querySelector('.dwqp-tabs')).toBeNull();
    r.list();
    expect(r.text()).toBe(KT_EMPTY_TEXT);
    expect(KT_EMPTY_TEXT).toBe('No kill tasks yet.');
    r.change(at('A', 0));
    expect(r.shown()).toEqual(['A']);
    expect(r.text()).not.toContain(KT_EMPTY_TEXT);
    r.change(ktRow('A', { state: 'gone' }));
    expect(r.text()).toBe(KT_EMPTY_TEXT);
  });

  it('counts the hunts in progress, under "more" included, without the hidden and the ready ones', () => {
    const r = rig();
    r.list(...[1, 2, 3, 4, 5, 6, 7].map((n) => at(`T${n}`, n)), at('R', 1, full()), ktRow('W', { state: 'onCooldown', availableAtUnix: KT_NOW + 7200 }));
    r.frame();
    expect(r.all('.dwkt-row')).toHaveLength(5);
    expect(r.control('more')!.textContent).toBe('2 more, 1 timer');
    expect(r.label()).toEqual(['7', true]);
    r.click('hide:T1');
    r.frame();
    expect(r.label()).toEqual(['6', true]);
    r.change(at('R', 1, { state: 'gone' }), at('T2', 0, full())); // gold first, in its slot: neither in progress nor in the ready line
    r.frame();
    expect(r.label()).toEqual(['5', false]);
    r.pass(5000);
    r.frame();
    expect(r.label()).toEqual(['5', true]);
  });
});

describe('kill tasks: the Quests window closed or on another tab', () => {
  it('a kill or a new task opens nothing and changes no tab', () => {
    const r = rig();
    r.list(at('A', 10));
    r.panel.showTab('quest');
    r.change(at('A', 0), at('B', 0));
    r.pass(60_000);
    expect(r.panel.shownTab).toBe('quest');
    r.close();
    r.change(at('C', 0));
    r.pass(60_000);
    expect(r.root()).toBeNull();
    const again = rig({ storage: r.data });
    again.list(at('A', 10));
    expect(again.root()).toBeNull();
  });

  it('closing the window ends a running route; another tab or a fold does not', () => {
    const d = fakeDirections();
    const r = rig({ directions: d });
    r.list(at('A', 10, full()));
    r.click('go:A');
    r.panel.showTab('quest');
    r.frame();
    (r.root()!.querySelector('.dwqp-fold') as HTMLElement).click();
    r.frame();
    (r.root()!.querySelector('.dwqp-fold') as HTMLElement).click();
    r.panel.showTab('killTasks');
    expect([d.active, d.stops]).toEqual(['A', 0]);
    expect(r.control('go:A')!.textContent).toBe('Stop directions to Hunter A');
    r.close();
    expect([d.active, d.stops]).toEqual([null, 1]);
  });
});

describe('kill tasks tab: hiding, focus and redraws', () => {
  it('hides the row pressed and no other; Undo brings it back where it was and takes the focus there', () => {
    const r = rig();
    r.list(at('A', 10), at('B', 20), at('C', 30));
    r.control('hide:B')!.focus();
    r.click('hide:B');
    expect(r.shown()).toEqual(['A', 'C']);
    expect(r.text()).toContain('Hidden: Hunt B');
    expect(r.control('undo')!.textContent).toBe('Undo');
    expect(r.focused()).toBe('undo');
    expect(loadKillTasksHidden(r.storage, 'acct:One').map((h) => h.id)).toEqual(['B']);
    r.click('undo');
    expect(r.shown()).toEqual(['A', 'B', 'C']);
    expect(r.text()).not.toContain('Hidden:');
    expect(r.focused()).toBe('hide:B');
    expect(loadKillTasksHidden(r.storage, 'acct:One')).toEqual([]);
  });

  it('shows a hidden task again from the more part', () => {
    const r = rig();
    r.list(at('A', 10), at('B', 20));
    r.click('hide:B');
    r.pass(6000);
    expect(r.control('undo')).toBeNull();
    r.click('more');
    expect(r.control('show:B')!.getAttribute('aria-label')).toBe('Show Hunt B');
    r.control('show:B')!.focus();
    r.click('show:B');
    expect(r.shown()).toEqual(['B', 'A']);
    expect(r.focused()).toBe('hide:B');
  });

  it('keeps no focus after a pointer click', () => {
    const r = rig();
    r.list(at('A', 10), at('B', 20));
    const x = r.control('hide:B')!;
    x.focus();
    x.dispatchEvent(new win.MouseEvent('click', { detail: 1, bubbles: true }));
    expect(r.shown()).toEqual(['A']);
    expect(r.root()!.contains(doc.activeElement)).toBe(false);
  });

  it('keeps focus and scroll over a count update', () => {
    const r = rig();
    r.list(at('A', 10), at('B', 20), at('C', 30));
    const body = r.body()!;
    r.control('hide:C')!.focus();
    body.scrollTop = 40;
    const swap = body.replaceChildren.bind(body);
    body.replaceChildren = (...nodes) => { body.scrollTop = 0; swap(...nodes); };
    const before = r.control('hide:C');
    r.change(at('C', 0, { counters: [{ have: 11, need: 50, label: 'Sample Beast' }] }));
    expect(r.text()).toContain('11 / 50');
    expect(r.control('hide:C')).not.toBe(before); // it was redrawn
    expect(r.focused()).toBe('hide:C');
    expect(doc.activeElement).toBe(r.control('hide:C'));
    expect(r.body()!.scrollTop).toBe(40);
  });

  it('keeps focus on the ready line when it opens and when its count changes', () => {
    const r = rig();
    r.list(at('A', 10), at('B', 20, full()), at('C', 30, full()));
    r.control('ready')!.focus();
    r.click('ready');
    expect(r.focused()).toBe('ready');
    r.change(at('D', 0, full()));
    expect(r.control('ready')!.textContent).toContain('3 ready');
    expect(r.focused()).toBe('ready');
  });

  it('moves focus to the neighbour when the focused row goes', () => {
    const r = rig();
    r.list(at('A', 10), at('B', 20), at('C', 30));
    r.control('hide:B')!.focus();
    r.change(ktRow('B', { state: 'gone' }));
    expect(r.focused()).toBe('hide:C');
    r.change(ktRow('C', { state: 'gone' }));
    expect(r.focused()).toBe('hide:A');
  });

  it('follows a row that moves to another part of the window', () => {
    const r = rig({ directions: fakeDirections() });
    r.list(at('A', 10), at('B', 20));
    r.control('hide:B')!.focus();
    r.change(at('B', 0, full()));
    r.pass(5000);
    expect(r.focused()).toBe('go:B');
  });

  it('redraws only when the view or the route changed', () => {
    const d = fakeDirections();
    const r = rig({ directions: d });
    r.list(at('A', 10, full()));
    const node = r.control('go:A');
    r.pass(16);
    r.pass(1000);
    expect(r.control('go:A')).toBe(node);
    d.ver++;
    r.frame();
    expect(r.control('go:A')).not.toBe(node);
  });
});

describe('kill tasks tab: how many rows', () => {
  const seven = () => [1, 2, 3, 4, 5, 6, 7].map((n) => at(`T${n}`, n));
  const many = () => Array.from({ length: 15 }, (_, i) => at(`T${i}`, 10 + i));

  it('holds five rows in a window that fits its content, the rest under "2 more"', () => {
    const r = rig();
    r.list(...seven());
    expect(r.all('.dwkt-row')).toHaveLength(5);
    expect(r.control('more')!.textContent).toBe('2 more');
    expect(r.root()!.style.height).toBe('');
  });

  it('holds more in a window the player made taller, and never fewer than five', () => {
    expect([rowsThatFit(0), rowsThatFit(140), rowsThatFit(232), rowsThatFit(470)]).toEqual([1, 1, 3, 10]);
    for (const [h, rows] of [[140, 5], [200, 5], [470, 10], [600, 13]] as const) {
      const r = rig();
      saveFloatyWindowState(r.storage, 'acct:One', QUEST_TRACKER_WINDOW_ID, { x: 10, y: 10, w: 300, h });
      r.list(...many());
      expect(r.all('.dwkt-row'), `${h}`).toHaveLength(rows);
      expect(r.root()!.style.width).toBe('300px');
      r.end();
    }
  });

  it('a resize by the corner changes the row count', () => {
    const r = rig();
    r.list(...many());
    expect(r.all('.dwkt-row')).toHaveLength(5);
    r.root()!.querySelector('.dwqp-grip')!.dispatchEvent(new win.MouseEvent('mousedown', { clientX: 0, clientY: 0, bubbles: true }));
    win.dispatchEvent(new win.MouseEvent('mousemove', { clientX: 0, clientY: 470 }));
    win.dispatchEvent(new win.MouseEvent('mouseup', { clientX: 0, clientY: 470 }));
    r.frame();
    expect(loadFloatyWindowStates(r.storage, 'acct:One')[QUEST_TRACKER_WINDOW_ID]).toMatchObject({ h: 470 });
    expect(r.all('.dwkt-row')).toHaveLength(10);
  });
});

describe('kill tasks tab: characters and reconnects', () => {
  it('shows nothing of the last character, and keeps each one\'s hidden tasks', () => {
    const r = rig();
    r.list(at('A', 10), at('B', 20));
    r.click('hide:B');
    r.end();
    expect(r.root()).toBeNull();
    r.store.clear();
    r.who.scope = 'acct:Two';
    r.list(at('A', 10), at('B', 20));
    expect(r.shown()).toEqual(['A', 'B']);
    expect(r.control('undo')).toBeNull();
    r.store.clear();
    r.who.scope = 'acct:One';
    r.list(at('A', 10), at('B', 20));
    expect(r.shown()).toEqual(['A']);
    expect(r.data.has(`${KT_HIDDEN_PREFIX}acct:Two`)).toBe(false);
  });

  it('gives the next character its own order and its own open choices', () => {
    const r = rig();
    const rows = [at('A', 10), at('B', 20), at('C', 30, full()), at('D', 40, full())];
    r.list(...rows);
    r.change(at('N', 0));
    r.change(at('A', 0)); // a shown row does not move: N stays above A
    r.click('ready');
    expect(r.shown()).toEqual(['N', 'A', 'B', 'C', 'D']);
    r.end();
    r.store.clear();
    r.who.scope = 'acct:Two';
    r.list(at('A', 1), at('B', 20), at('C', 30, full()), at('D', 40, full()), at('N', 5));
    expect(r.shown()).toEqual(['A', 'N', 'B']);
    expect(r.control('ready')!.getAttribute('aria-expanded')).toBe('false');
  });

  it('keeps the row order over a reconnect of the same character', () => {
    const r = rig();
    const rows = [at('A', 10), at('B', 20), at('C', 30)];
    r.list(...rows);
    r.change(at('C', 0));
    r.change(at('N', 0));
    expect(r.shown()).toEqual(['N', 'A', 'B', 'C']);
    r.end();
    r.store.clear();
    r.list(...rows, at('N', 5));
    expect(r.shown()).toEqual(['N', 'A', 'B', 'C']);
  });

  it('reads damaged saved choices as none', () => {
    for (const bad of ['{', '3', '{"a":1}', '[1,null,{"id":5}]']) {
      expect(loadKillTasksHidden({ getItem: () => bad, setItem: () => {} }, 'x'), bad).toEqual([]);
    }
  });
});

describe('kill tasks: a refused Track from the Quests window itself (the pop-up, the Just started row)', () => {
  it('opens nothing and keeps the remembered tab, a known task or not', () => {
    for (const supported of [true, false]) {
      const r = rig();
      if (supported) r.list(at('A', 10));
      else r.frame();
      r.close();
      r.hunts.length = 0;
      r.calls.length = 0;
      r.net.sends = false;
      expect(r.kt.trackFromWindow('SampleQuest'), String(supported)).toBe(false);
      r.frame();
      expect(r.calls, String(supported)).toEqual(['track SampleQuest']);
      expect(r.hunts).toEqual([]);
      expect(r.root()).toBeNull();
      expect(r.panel.uiState).toMatchObject({ closed: true, tab: 'killTasks' });
      r.end();
      r.data.clear();
    }
  });
  it('sent, it behaves as the Track in the Quest List does', () => {
    const r = rig();
    r.list(at('A', 10));
    expect(r.kt.trackFromWindow('SampleQuest')).toBe(true);
    r.pass(KT_TRACK_WAIT_MS);
    expect(r.calls).toEqual(['track SampleQuest', 'reveal']);
  });
});

describe('kill tasks: Track in the Quest List', () => {
  const tracked = (questId: string) => ({ quest: { hasQuest: true, questId } });

  it('does what it did before on a server without kill tasks', () => {
    const r = rig();
    r.kt.track('SampleQuest');
    expect(r.calls).toEqual(['track SampleQuest', 'reveal']);
  });

  it('a kill task opens the Quests window on Kill tasks with its row, and asks for no quest', () => {
    const r = rig();
    r.list(at('A', 10), ktRow('W', { state: 'onCooldown', availableAtUnix: KT_NOW + 7200 }));
    r.close();
    r.kt.track('W');
    r.frame();
    expect(r.calls).toEqual(['track W']);
    expect(r.root()).toBeNull();
    r.tracker.tracker = { quest: { hasQuest: false, questId: '' } };
    r.change(ktRow('W', { state: 'onCooldown', availableAtUnix: KT_NOW + 7200, asked: true })); // the answer: the row, marked
    expect([r.calls, r.hunts, r.panel.shownTab]).toEqual([['track W'], ['killTasks'], 'killTasks']);
    r.frame();
    expect(r.control('more')!.getAttribute('aria-expanded')).toBe('true');
    expect(r.shown()).toContain('W');
  });

  it('a kill task not taken arrives as a new row', () => {
    const r = rig();
    r.list();
    r.kt.track('N');
    r.change(ktRow('N', { state: 'notTaken', touchedAtUnix: 0, asked: true }));
    expect(r.shown()).toEqual(['N']);
    expect(r.calls).toEqual(['track N']);
  });

  it('a quest reveals Quests when the tracker says so', () => {
    const r = rig();
    r.list(at('A', 10));
    r.tracker.tracker = tracked('Old');
    r.kt.track('SampleQuest');
    r.frame();
    expect(r.calls).toEqual(['track SampleQuest']);
    r.tracker.tracker = tracked('Old');
    r.frame();
    r.tracker.tracker = tracked('SampleQuest');
    r.frame();
    expect(r.calls).toEqual(['track SampleQuest', 'reveal']);
  });

  it('stops waiting, so a kill much later opens nothing', () => {
    const r = rig();
    r.list(at('A', 10));
    r.close();
    r.kt.track('A');
    r.pass(KT_TRACK_WAIT_MS);
    r.change(at('A', 0));
    expect([r.calls, r.hunts]).toEqual([['track A'], []]);
    expect(r.root()).toBeNull();
  });

  it('a Track that did not go out reveals only for what is no known kill task', () => {
    const r = rig();
    r.list(at('A', 10));
    r.net.sends = false;
    r.kt.track('A');
    r.kt.track('SampleQuest');
    expect(r.calls).toEqual(['track A', 'track SampleQuest', 'reveal']);
  });
});

describe('kill tasks tab: docks that grow upward', () => {
  /** A screen 1024 by 768 with the real snap resolver; `lead` is window 10, what the dock follows. */
  const dock = (snap: WindowSnap, lead: Box = { x: 600, y: 600, w: 340, h: 120 }) => {
    const resolve = (w: number, h: number) => resolveLayout(
      { windows: new Map<number, WindowSnap>([[QUEST_TRACKER_WINDOW_ID, snap]]) },
      new Map([[QUEST_TRACKER_WINDOW_ID, { w, h }], [10, { w: lead.w, h: lead.h }]]), new Map([[10, lead]]), { w: 1024, h: 768 },
    ).get(QUEST_TRACKER_WINDOW_ID) ?? null;
    const hooks = { heightAnchor: () => heightAnchor(snap, lead, { w: 1024, h: 768 }), followsChain: () => false, isDragging: () => false };
    return { placeFor: resolve, adjustResize: (b: Box) => ({ ...b, ...resolve(b.w, b.h) }), snapHooks: () => hooks as unknown as WindowSnapHooks };
  };
  /** happy-dom lays nothing out: the window's height is its rows', or what it is sized to, and never above its maximum. */
  const layOut = () => {
    Object.defineProperty(win.HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get(this: HTMLElement) {
        const natural = parseInt(this.style.height, 10) || 60 + 40 * this.querySelectorAll('[data-task]').length;
        return Math.min(natural, parseInt(this.style.maxHeight, 10) || Infinity);
      },
    });
    win.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      const [left, top, width, height] = [parseInt(this.style.left, 10), parseInt(this.style.top, 10), parseInt(this.style.width, 10), this.offsetHeight];
      return { left, top, width, height, right: left + width, bottom: top + height };
    };
  };
  const box = (r: ReturnType<typeof rig>) => ({ top: parseInt(r.root()!.style.top, 10), height: r.root()!.offsetHeight });

  it.each([
    ['the bottom edge of the screen', { h: 'right', v: 'bottom', dx: 0, dy: 0 } as WindowSnap, 768],
    ['the top of another window near the screen\'s bottom', { to: 10, edge: 'top', align: 'right' } as WindowSnap, 700],
    ['the side of another window, bottoms aligned', { to: 10, edge: 'left', align: 'bottom' } as WindowSnap, 720],
  ])('snapped to %s it grows with its rows', (name, snap, bottom) => {
    layOut();
    const r = rig(dock(snap, name.startsWith('the top') ? { x: 600, y: 700, w: 340, h: 60 } : undefined));
    r.list(at('A', 10));
    expect(box(r)).toEqual({ top: bottom - 100, height: 100 });
    r.list(...[1, 2, 3, 4, 5].map((n) => at(`T${n}`, n)));
    expect(box(r)).toEqual({ top: bottom - 260, height: 260 });
  });

  it('snapped to the bottom edge it can be made taller by its corner', () => {
    layOut();
    const r = rig(dock({ h: 'right', v: 'bottom', dx: 0, dy: 0 }));
    r.list(at('A', 10), at('B', 20), at('C', 30));
    r.root()!.querySelector('.dwqp-grip')!.dispatchEvent(new win.MouseEvent('mousedown', { clientX: 0, clientY: 0, bubbles: true }));
    win.dispatchEvent(new win.MouseEvent('mousemove', { clientX: 0, clientY: 200 }));
    win.dispatchEvent(new win.MouseEvent('mouseup', { clientX: 0, clientY: 200 }));
    expect(box(r)).toEqual({ top: 768 - 380, height: 380 });
  });

  it('at its smallest the list gives way and scrolls, not the tab row over it', () => {
    const r = rig();
    r.list(at('A', 10));
    const list = win.getComputedStyle(r.body()!);
    expect([list.minHeight, list.overflowY]).toEqual(['0', 'auto']);
    expect(win.getComputedStyle(r.root()!.querySelector('.dwqp-tabs')!).flexShrink).toBe('0');
  });

  it('growing downward it stops above a window it is told to keep clear, and only one it is beside', () => {
    layOut();
    const under = dock({ to: 10, edge: 'bottom', align: 'right' }, { x: 684, y: 0, w: 340, h: 180 });
    const rows = [1, 2, 3, 4, 5].map((n) => at(`T${n}`, n));
    const r = rig({ ...under, keepClear: () => [{ x: 714, y: 420, w: 310, h: 132 }] });
    r.list(...rows);
    expect(box(r)).toEqual({ top: 180, height: 240 });
    r.end();
    const s = rig({ ...under, keepClear: () => [{ x: 0, y: 420, w: 310, h: 132 }] });
    s.list(...rows);
    expect(box(s)).toEqual({ top: 180, height: 260 });
  });
});

describe('kill tasks tab: a press and a redraw', () => {
  it('a redraw between mouse down and mouse up does not lose the click', () => {
    const r = rig();
    r.list(at('A', 10), at('B', 20));
    const x = r.control('hide:B')!;
    x.dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true }));
    r.change(at('A', 0, { counters: [{ have: 11, need: 50, label: 'Sample Beast' }] }));
    expect(x.isConnected).toBe(true);
    expect(r.text()).not.toContain('11 / 50');
    x.dispatchEvent(new win.MouseEvent('mouseup', { bubbles: true }));
    x.dispatchEvent(new win.MouseEvent('click', { detail: 1, bubbles: true }));
    expect(r.shown()).toEqual(['A']);
    expect(r.text()).toContain('11 / 50');
  });

  it('a count, the tab row or the title changing under a press does not lose the click', () => {
    const r = rig();
    r.list(at('A', 10), at('B', 20));
    const body = r.body()!;
    const watch = new win.MutationObserver(() => {});
    watch.observe(r.root()!, { childList: true });
    const x = r.control('hide:B')!;
    x.dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true }));
    r.change(at('C', 0), at('D', 0, full())); // the tab's number and dot change
    r.frame();
    expect(r.label()).toEqual(['3', true]);
    r.pass(1000);
    const removed = (watch.takeRecords() as Array<{ removedNodes: ArrayLike<Node> }>).flatMap((m) => Array.from(m.removedNodes));
    watch.disconnect();
    // A pressed control that leaves the page, even for a moment, gets no click in a browser.
    expect(removed.length).toBeGreaterThan(0);
    expect(removed).not.toContain(body);
    expect(x.isConnected).toBe(true);
    x.dispatchEvent(new win.MouseEvent('mouseup', { bubbles: true }));
    x.dispatchEvent(new win.MouseEvent('click', { detail: 1, bubbles: true }));
    expect(r.shown()).toEqual(['C', 'A', 'D']);
    expect(r.text()).not.toContain('Hunt B (');
    expect(r.text()).toContain('Hidden: Hunt B');
  });

  it('a press let go somewhere else holds nothing up', () => {
    const r = rig();
    r.list(at('A', 10));
    r.control('hide:A')!.dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true }));
    win.dispatchEvent(new win.Event('blur'));
    r.change(at('A', 0, { counters: [{ have: 11, need: 50, label: 'Sample Beast' }] }));
    expect(r.text()).toContain('11 / 50');
  });
});

describe('kill tasks: a Track with no answer', () => {
  it('opens Quests when the wait ends, as before kill tasks', () => {
    const r = rig();
    r.list(at('A', 10));
    r.kt.track('SampleQuest');
    r.pass(KT_TRACK_WAIT_MS - 1);
    expect(r.calls).toEqual(['track SampleQuest']);
    r.pass(1);
    r.pass(KT_TRACK_WAIT_MS);
    expect(r.calls).toEqual(['track SampleQuest', 'reveal']);
  });

  it('but not when the server answered with another quest (a refused Track)', () => {
    const r = rig();
    r.list(at('A', 10));
    r.kt.track('SampleQuest');
    r.tracker.tracker = { quest: { hasQuest: true, questId: 'Old' } };
    r.pass(KT_TRACK_WAIT_MS);
    expect(r.calls).toEqual(['track SampleQuest']);
  });
});

describe('kill tasks: a row the server marks as asked for', () => {
  const tracked = (questId: string) => ({ quest: { hasQuest: true, questId } });
  const pick = (over: Partial<KillTaskRow> = {}) => ktRow('P', { state: 'notTaken', touchedAtUnix: 0, counters: [{ have: 0, need: 50, label: 'Sample Beast' }], asked: true, ...over });
  const five = () => ['A', 'B', 'C', 'D', 'E'].map((id, i) => at(id, 10 + i));
  const hunting = () => {
    const r = rig();
    r.tracker.tracker = tracked('Main');
    r.list(...five());
    return r;
  };

  it('a Random pick of a kill task goes to the top of Kill Tasks and leaves Quests as it was', () => {
    const r = hunting();
    r.kt.randomSent(true);
    r.change(pick());
    expect(r.shown()).toEqual(['P', 'A', 'B', 'C', 'D']);
    r.pass(KT_TRACK_WAIT_MS * 2);
    expect(r.calls).toEqual([]);
  });

  it('opens a closed Quests window on Kill tasks; a chat command with no click does too', () => {
    for (const click of [true, false]) {
      const r = hunting();
      r.close();
      if (click) r.kt.randomSent(true);
      r.change(pick());
      r.frame();
      expect([r.calls, r.hunts, r.panel.shownTab], `${click}`).toEqual([[], ['killTasks'], 'killTasks']);
      expect(r.shown()[0]).toBe('P');
      r.end(); // the two rigs share one document
    }
  });

  it('brings a hidden task back', () => {
    const r = hunting();
    r.click('hide:C');
    r.kt.randomSent(true);
    r.change(at('C', 12, { asked: true }));
    expect(r.shown()[0]).toBe('C');
    expect(loadKillTasksHidden(r.storage, 'acct:One')).toEqual([]);
  });

  it('acts once: hidden again, the same row without the mark stays hidden, and the store never keeps the mark', () => {
    const r = hunting();
    r.change(pick());
    expect(r.store.rows.get('P')).not.toHaveProperty('asked');
    r.click('hide:P');
    r.pass(16);
    r.change(pick({ asked: false }));
    r.pass(16);
    expect(r.shown()).not.toContain('P');
  });

  it('a mark in a whole list is no request', () => {
    const r = hunting();
    r.close();
    r.list(...five(), pick());
    expect([r.root(), r.hunts]).toEqual([null, []]);
    expect(r.store.rows.get('P')).not.toHaveProperty('asked');
  });

  it('a Random pick of a main quest opens Quests, once', () => {
    const r = hunting();
    r.kt.randomSent(true);
    r.pass(16);
    r.tracker.tracker = tracked('Other');
    r.pass(16);
    r.pass(KT_TRACK_WAIT_MS);
    expect(r.calls).toEqual(['reveal']);
  });

  it('the tracker unchanged before the row, or after it, is not the answer', () => {
    for (const trackerFirst of [true, false]) {
      const r = hunting();
      r.kt.randomSent(true);
      if (trackerFirst) { r.tracker.tracker = tracked('Main'); r.pass(16); expect(r.calls).toEqual([]); }
      r.change(pick());
      if (!trackerFirst) { r.tracker.tracker = tracked('Main'); r.pass(16); }
      r.pass(KT_TRACK_WAIT_MS);
      expect(r.calls, `${trackerFirst}`).toEqual([]);
      expect(r.shown()[0]).toBe('P');
    }
  });

  it('a kill for another task in between is not the answer, and silence opens Quests after 5 s', () => {
    const r = hunting();
    r.kt.randomSent(true);
    r.change(at('B', 0));
    r.pass(KT_TRACK_WAIT_MS - 1);
    expect(r.calls).toEqual([]);
    r.pass(1);
    r.pass(KT_TRACK_WAIT_MS);
    expect(r.calls).toEqual(['reveal']);
  });

  it('an unchanged tracker and no row (nothing to pick) opens nothing', () => {
    const r = hunting();
    r.kt.randomSent(true);
    r.pass(16);
    r.tracker.tracker = tracked('Main');
    r.pass(KT_TRACK_WAIT_MS);
    r.pass(KT_TRACK_WAIT_MS);
    expect(r.calls).toEqual([]);
  });

  it('two presses answered by one row open nothing; a press after an answered one still needs its own answer', () => {
    const r = hunting();
    r.kt.randomSent(true);
    r.kt.randomSent(true);
    r.change(pick());
    r.pass(KT_TRACK_WAIT_MS);
    expect(r.calls).toEqual([]);
    r.kt.randomSent(true);
    r.change(pick({ id: 'Q' }));
    r.kt.randomSent(true);
    r.pass(KT_TRACK_WAIT_MS);
    expect(r.calls).toEqual(['reveal']);
  });

  it('two Randoms inside the 5 s: a kill task then a quest still opens Quests, two kill tasks do not', () => {
    const r = hunting();
    r.kt.randomSent(true);
    r.pass(100);
    r.kt.randomSent(true);
    r.change(pick());
    expect(r.calls).toEqual([]);
    r.tracker.tracker = tracked('Other');
    r.pass(16);
    expect(r.calls).toEqual(['reveal']);
    r.end(); // the two rigs share one document
    const s = hunting();
    s.kt.randomSent(true);
    s.kt.randomSent(true);
    s.change(pick());
    s.change(ktRow('P', { state: 'gone' }), pick({ id: 'Q' })); // the server drops the untaken earlier pick
    s.pass(KT_TRACK_WAIT_MS);
    expect(s.calls).toEqual([]);
    expect(s.shown()[0]).toBe('Q');
  });

  it('a second Random that did not go out leaves the first one waiting; a lone one opens Quests', () => {
    const r = hunting();
    r.kt.randomSent(true);
    r.kt.randomSent(false);
    expect(r.calls).toEqual([]);
    r.change(pick());
    r.pass(KT_TRACK_WAIT_MS);
    expect(r.calls).toEqual([]);
    r.kt.randomSent(false);
    expect(r.calls).toEqual(['reveal']);
  });

  it('on a server without kill tasks a Random opens Quests at once, as before', () => {
    const r = rig();
    r.kt.randomSent(true);
    r.kt.randomSent(false);
    expect(r.calls).toEqual(['reveal', 'reveal']);
  });
});

describe('kill tasks tab: a task that has to be taken from its NPC', () => {
  const NEW_COUNT = 'Talk to the NPC to start a new count:';
  const again = ktRow('R', { state: 'readyAgain', availableAtUnix: KT_NOW - 60, counters: [{ have: 50, need: 50, label: 'Sample Beast' }] });
  const untaken = ktRow('N', { state: 'notTaken', touchedAtUnix: 0, counters: [{ have: 0, need: 50, label: 'Sample Beast' }], asked: true });
  const open = () => {
    const d = fakeDirections();
    const r = rig({ directions: d });
    r.list(at('A', 10), at('B', 20), ktRow('W', { state: 'onCooldown', availableAtUnix: KT_NOW + 7200 }), again);
    r.change(untaken);
    r.click('more');
    return { r, d };
  };
  /** The row's parts in reading order, each with its words. */
  const parts = (r: ReturnType<typeof rig>, id: string) => Array.from(r.all(`[data-task="${id}"]`)[0]!.children).map((e) => e.textContent).filter((t) => t !== '' && t !== '\u00d7');

  it('says so on its own line above the NPC link, with no count and no bar', () => {
    const { r } = open();
    expect(parts(r, 'R')).toEqual(['Hunt R', 'Ready again', NEW_COUNT, 'Hunter R']);
    expect(parts(r, 'N')).toEqual(['Hunt N', 'Not taken yet. Talk to the NPC to start the count:', 'Hunter N']);
    for (const id of ['R', 'N']) {
      expect(r.control(`go:${id}`)!.textContent).toBe(`Hunter ${id}`);
      expect(r.all(`[data-task="${id}"] .dwkt-bar, [data-task="${id}"] .dwkt-count`)).toHaveLength(0);
    }
  });

  it('keeps the words above the button while the route runs', () => {
    const { r } = open();
    r.click('go:R');
    expect(parts(r, 'R').slice(0, 4)).toEqual(['Hunt R', 'Ready again', NEW_COUNT, 'Stop directions to Hunter R']);
  });

  it('counts them on the closed line, in the green of the notes, and lists them above the timers', () => {
    const { r } = open();
    expect(r.all('.dwkt-head').map((e) => e.textContent)).toEqual(['Ready to take again', 'Timers']);
    r.click('more');
    expect(r.control('more')!.textContent).toBe('1 ready to take again, 1 timer');
    expect(r.all('.dwkt-more .dwkt-ok').map((e) => e.textContent)).toEqual(['1 ready to take again']);
  });

  it('the words go when the NPC gives the new count, and the count starts at nothing', () => {
    const { r } = open();
    expect(parts(r, 'R')).toContain(NEW_COUNT);
    r.change({ ...again, state: 'inProgress', touchedAtUnix: KT_NOW, counters: [{ have: 0, need: 50, label: 'Sample Beast' }] });
    expect(r.all('[data-task="R"] .dwkt-count').map((e) => e.textContent)).toEqual(['0 / 50']);
    expect(r.all('[data-task="R"]')[0]!.textContent).not.toContain('Talk to');
    expect(r.all('.dwkt-head').map((e) => e.textContent)).not.toContain('Ready to take again');
  });
});

describe('kill tasks tab: the asked row is on screen', () => {
  const TOP = 100, HIGH = 400, PITCH = 40;
  /** happy-dom lays nothing out: each child of the body is one pitch high, moved by the body's scroll. */
  const layOut = () => {
    win.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      const parent = this.parentElement;
      const top = parent?.classList.contains('dwkt-body') ? TOP + Array.from(parent.children).indexOf(this) * PITCH - parent.scrollTop : TOP;
      return { left: 0, top, width: 300, height: PITCH, right: 300, bottom: top + PITCH };
    };
  };
  const body = (r: ReturnType<typeof rig>) => r.body()!;
  const inView = (r: ReturnType<typeof rig>, id: string) => {
    const at = r.all(`[data-task="${id}"]`)[0]!.getBoundingClientRect().top - TOP;
    return at >= 0 && at + PITCH <= HIGH;
  };
  const many = () => Array.from({ length: 11 }, (_, i) => at(`T${i}`, 10 + i));
  const again = ktRow('R', { state: 'readyAgain', availableAtUnix: KT_NOW - 60 });

  it('under "more", which opens for it', () => {
    layOut();
    const r = rig();
    r.list(...many(), again);
    r.change({ ...again, asked: true });
    expect(r.control('more')!.getAttribute('aria-expanded')).toBe('true');
    expect(inView(r, 'R')).toBe(true);
  });

  it('at the top, when the list was scrolled down, and also when nothing but the mark is new', () => {
    layOut();
    const r = rig();
    r.list(...many());
    r.click('more');
    body(r).scrollTop = 300;
    r.change(ktRow('P', { state: 'notTaken', touchedAtUnix: 0, asked: true }));
    expect(inView(r, 'P')).toBe(true);
    body(r).scrollTop = 300;
    r.change(at('T0', 10, { asked: true }));
    expect(inView(r, 'T0')).toBe(true);
  });

  it('asked while a press holds the redraw: brought into view after the release', () => {
    layOut();
    const r = rig();
    r.list(...many());
    body(r).dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true }));
    r.change(ktRow('P', { state: 'notTaken', touchedAtUnix: 0, asked: true }));
    body(r).scrollTop = 300;
    r.pass(16);
    expect(body(r).scrollTop).toBe(300);
    win.dispatchEvent(new win.MouseEvent('mouseup', { bubbles: true }));
    r.pass(16);
    expect(r.all('[data-task="P"]')).toHaveLength(1);
    expect(inView(r, 'P')).toBe(true);
  });

  it('once: the list then stays where the player scrolls it', () => {
    layOut();
    const r = rig();
    r.list(...many(), again);
    r.change({ ...again, asked: true });
    body(r).scrollTop = 120;
    r.pass(16);
    r.change(at('T1', 0));
    expect(body(r).scrollTop).toBe(120);
  });

  it('in a window that was closed, and from the Quest tab, at the top of the list exactly', () => {
    layOut();
    for (const away of ['closed', 'quest'] as const) {
      const r = rig();
      r.list(...many(), again);
      if (away === 'closed') r.close(); else r.panel.showTab('quest');
      r.change({ ...again, asked: true });
      r.frame();
      expect(inView(r, 'R'), away).toBe(true);
      expect(r.all('[data-task="R"]')[0]!.getBoundingClientRect().top, away).toBe(body(r).getBoundingClientRect().top);
      r.end();
    }
  });
});

describe('kill tasks tab: the Undo line takes the hidden row\'s place', () => {
  const tall = () => Object.defineProperty(win.HTMLElement.prototype, 'offsetHeight', { configurable: true, get(this: HTMLElement) { return this.className.includes('dwkt-row') ? 47 : 300; } });
  /** The body's lines in order: a task's id, or 'undo'. */
  const lines = (r: ReturnType<typeof rig>) => Array.from(r.body()!.children)
    .map((e) => (e as HTMLElement).dataset.task ?? (e.querySelector('[data-key="undo"]') ? 'undo' : null)).filter(Boolean);

  it('where the row was, as high as the row, so nothing below comes up under the pointer', () => {
    tall();
    const r = rig();
    r.list(at('A', 10), at('B', 20), at('C', 30));
    r.click('hide:B');
    expect(lines(r)).toEqual(['A', 'undo', 'C']);
    expect((r.control('undo')!.parentElement as HTMLElement).style.minHeight).toBe('47px');
    r.click('undo');
    expect(lines(r)).toEqual(['A', 'B', 'C']);
  });

  it('under "more" for a row hidden there', () => {
    const r = rig();
    r.list(...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => at(`T${n}`, n)));
    r.click('more');
    r.click('hide:T7');
    expect(lines(r)).toEqual(['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'undo', 'T8']);
    expect(r.all('.dwkt-head').map((e) => e.textContent)).toEqual(['Also in progress', 'Hidden by you']);
  });

  it('under "more" also when it was the only one there', () => {
    const r = rig();
    r.list(...[1, 2, 3, 4, 5, 6].map((n) => at(`T${n}`, n)));
    r.click('more');
    r.click('hide:T6');
    expect(lines(r)).toEqual(['T1', 'T2', 'T3', 'T4', 'T5', 'undo']);
    expect(r.all('.dwkt-head').map((e) => e.textContent)).toEqual(['Also in progress', 'Hidden by you']);
  });
});

describe('kill tasks: where a Track or a Random lands', () => {
  const FROM = ['closed', 'folded', 'quest', 'killTasks', 'stamps'] as const;
  const tracked = (questId: string) => ({ quest: { hasQuest: true, questId } });
  const from = (state: (typeof FROM)[number]) => {
    const r = rig({ stamps: true });
    r.tracker.tracker = tracked('Main');
    r.list(at('A', 10), at('B', 20));
    if (state === 'closed') r.close();
    else if (state === 'folded') (r.root()!.querySelector('.dwqp-fold') as HTMLElement).click();
    else r.panel.showTab(state);
    r.frame();
    return r;
  };
  const pick = () => ktRow('P', { state: 'notTaken', touchedAtUnix: 0, asked: true });

  it.each(FROM)('a kill task, from %s: the window opens unfolded on Kill tasks with the row', (state) => {
    for (const how of ['track', 'random', 'chat command'] as const) {
      const r = from(state);
      if (how === 'track') r.kt.track('P');
      if (how === 'random') r.kt.randomSent(true);
      r.change(pick());
      r.frame();
      expect([r.panel.shownTab, r.panel.uiState.closed, r.panel.uiState.collapsed], how).toEqual(['killTasks', false, false]);
      expect(r.shown()[0], how).toBe('P');
      r.pass(KT_TRACK_WAIT_MS);
      expect(r.calls.filter((c) => c === 'reveal'), how).toEqual([]);
      r.end();
    }
  });

  it.each(FROM)('a quest, from %s: the Quest tab, the window opened but not unfolded', (state) => {
    for (const how of ['track', 'random'] as const) {
      const r = from(state);
      if (how === 'track') r.kt.track('Other'); else r.kt.randomSent(true);
      r.tracker.tracker = tracked('Other');
      r.pass(16);
      const folded = state === 'folded';
      expect([r.panel.shownTab, r.panel.uiState.closed, r.panel.uiState.collapsed, r.panel.uiState.tab], how).toEqual([folded ? null : 'quest', false, folded, 'quest']);
      expect(r.root(), how).not.toBeNull();
      r.end();
    }
  });
});

describe('kill tasks: the first list since hunts moved into the Quests window', () => {
  const UI = 'dw-quest-tracker-ui:acct:One';
  const FLAG = 'dw-qp-kill-tab:acct:One';
  const data = (ui: Record<string, unknown> | null, more: Record<string, string> = {}) =>
    new Map<string, string>([...(ui ? [[UI, JSON.stringify({ heightRev: 1, tab: 'quest', ...ui })] as [string, string]] : []), ...Object.entries(more)]);

  it.each([['closed', { closed: true }], ['folded', { collapsed: true }]] as const)('opens a %s Quests window on the hunts, once', (_name, ui) => {
    const storage = data(ui);
    const r = rig({ storage });
    r.frame();
    expect([r.panel.shownTab, storage.has(FLAG)]).toEqual([null, false]);
    r.list(at('A', 10));
    r.frame();
    expect([r.panel.shownTab, r.panel.uiState.closed, r.panel.uiState.collapsed, r.shown()]).toEqual(['killTasks', false, false, ['A']]);
    expect(storage.get(FLAG)).toBe('1');
    r.close();
    r.end();
    r.store.clear();
    r.list(at('A', 10)); // a reconnect
    expect(r.root()).toBeNull();
    const again = rig({ storage }); // the next visit
    again.list(at('A', 10));
    expect(again.root()).toBeNull();
  });

  it('never for a player who had Kill Tasks closed, nor without hunts, and then never later either', () => {
    for (const [name, more, rows] of [['closed by its x', { 'dw-kill-tasks-closed:acct:One': '1' }, [at('A', 10)]], ['no hunts', {}, []]] as const) {
      const storage = data({ closed: true }, more);
      const r = rig({ storage });
      r.list(...rows);
      r.frame();
      expect([r.root(), storage.get(FLAG)], name).toEqual([null, '1']);
      storage.delete('dw-kill-tasks-closed:acct:One');
      const again = rig({ storage });
      again.list(at('A', 10));
      expect(again.root(), name).toBeNull();
    }
  });

  it('leaves an open Quests window as it is, and one closed later stays closed', () => {
    const storage = data(null);
    storage.set(UI, JSON.stringify({ heightRev: 1, tab: 'quest' }));
    const r = rig({ storage });
    r.list(at('A', 10));
    r.frame();
    expect([r.panel.shownTab, r.hunts, storage.get(FLAG)]).toEqual(['quest', [], '1']);
    r.close();
    const again = rig({ storage });
    again.list(at('A', 10));
    expect(again.root()).toBeNull();
  });

  it('is asked for each character, and a server without kill tasks writes nothing', () => {
    const storage = data({ closed: true });
    storage.set('dw-quest-tracker-ui:acct:Two', JSON.stringify({ closed: true, heightRev: 1 }));
    const r = rig({ storage });
    r.change(at('A', 10)); // no list: an older server
    expect([r.root(), storage.has(FLAG)]).toEqual([null, false]);
    r.list(at('A', 10));
    expect(r.panel.shownTab).toBe('killTasks');
    r.end();
    r.store.clear();
    r.who.scope = 'acct:Two';
    r.list(at('A', 10));
    r.frame();
    expect([r.panel.shownTab, storage.get('dw-qp-kill-tab:acct:Two')]).toEqual(['killTasks', '1']);
  });
});
