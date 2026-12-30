/** DreamWeave Kill Tasks: the window and the hookups main.ts makes, driven through a real store and model. Made-up tasks only. */
import { beforeEach, describe, expect, it } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { KT_NOW, full, ktRow } from './_harness/killTasks.js';
import { createKillTasks, KT_TRACK_WAIT_MS } from '../packages/renderer/src/dreamweave/quests/killTasksWiring.js';
import { KILL_TASKS_ROOT_ID, rowsThatFit, type KillTaskDirectionsLike } from '../packages/renderer/src/dreamweave/quests/KillTasksWindow.js';
import { KillTaskStore } from '../packages/renderer/src/dreamweave/quests/killTaskStore.js';
import { KT_HIDDEN_PREFIX, loadKillTasksHidden } from '../packages/renderer/src/dreamweave/quests/killTasksStorage.js';
import type { LegBoxView } from '../packages/renderer/src/dreamweave/quests/questDirections.js';
import type { KillTaskRow } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import type { WindowSnapHooks } from '../packages/renderer/src/dreamweave/ui/snap/snapController.js';
import { heightAnchor, resolveLayout, type WindowSnap } from '../packages/renderer/src/dreamweave/ui/snap/snapModel.js';
import { ZLayer } from '../packages/renderer/src/ui/ZIndexRegistry.js';
import { KILL_TASKS_WINDOW_ID, isClientLocalWindowId, loadFloatyWindowStates, saveFloatyWindowState } from '../packages/renderer/src/ui/FloatyWindowModel.js';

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
type Deps = Parameters<typeof createKillTasks>[2];
function rig(o: { directions?: KillTaskDirectionsLike; storage?: Map<string, string>; host?: HTMLElement } & Partial<Pick<Deps, 'placeFor' | 'adjustResize' | 'keepClear' | 'snapHooks'>> = {}) {
  const clock = { ms: 1000 };
  const store = new KillTaskStore(() => KT_NOW * 1000);
  const data = o.storage ?? new Map<string, string>();
  const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); } };
  const tracker: { tracker: any } = { tracker: null };
  const calls: string[] = [];
  const who = { scope: 'acct:One' };
  const net = { sends: true };
  const icon: boolean[] = [];
  const kt = createKillTasks(doc, o.host ?? doc.body, {
    store, tracker, storage: () => storage, scope: () => who.scope, now: () => clock.ms, directions: o.directions,
    track: (id) => { calls.push(`track ${id}`); return net.sends; },
    revealQuests: () => calls.push('reveal'),
    onWantedChanged: (on) => calls.push(`wanted ${on}`),
    onIconVisible: (on) => { icon.push(on); },
    placeFor: o.placeFor, adjustResize: o.adjustResize, keepClear: o.keepClear, snapHooks: o.snapHooks,
  });
  const send = (parts: number, rows: KillTaskRow[]) => store.apply({ version: 8, kind: 'killTasks', serverNowUnix: KT_NOW, part: 0, parts, rows });
  const root = (): HTMLElement | null => doc.getElementById(KILL_TASKS_ROOT_ID);
  const frame = () => kt.update(clock.ms);
  const all = (sel: string): HTMLElement[] => Array.from(root()?.querySelectorAll<HTMLElement>(sel) ?? []);
  const control = (key: string): HTMLButtonElement | null => all(`[data-key="${key}"]`)[0] as HTMLButtonElement ?? null;
  return {
    kt, store, tracker, calls, who, clock, data, storage, net, root, frame, all, control,
    /** Every change the HUD icon was told of; it starts hidden. */
    icon,
    /** A pointer press on the x of the title bar. */
    pressClose: () => { const x = all('.dwkt-close')[0]!; for (const t of ['mousedown', 'mouseup', 'click']) x.dispatchEvent(new win.MouseEvent(t, { detail: 1, bubbles: true, cancelable: true })); },
    list: (...rows: KillTaskRow[]) => { send(1, rows); frame(); },
    change: (...rows: KillTaskRow[]) => { send(0, rows); frame(); },
    pass: (ms: number) => { clock.ms += ms; frame(); },
    click: (key: string) => { const b = control(key); if (!b) throw new Error(`no control ${key}`); b.click(); },
    /** The ids of the tasks on screen, in order. */
    shown: () => all('[data-task]').map((e) => e.dataset.task),
    text: () => root()?.textContent ?? '',
    focused: () => (doc.activeElement as HTMLElement | null)?.dataset.key ?? null,
  };
}

describe('kill tasks window: what is on screen', () => {
  it('shows the owner example as three rows and one line, and reaches an NPC in two clicks', () => {
    const d = fakeDirections();
    const r = rig({ directions: d });
    r.list(...example());
    expect(r.root()!.querySelector('.dwkt-title-text')!.textContent).toBe('Kill Tasks');
    expect(r.all('.dwkt-title button').map((b) => b.getAttribute('aria-label'))).toEqual(['Close Kill Tasks']);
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
    r.kt.endSession();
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
    expect(r.root()!.querySelector('img, b')).toBeNull();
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
    expect((r.root()!.querySelector('.dwkt-bar i') as HTMLElement).style.width).toBe('68%');
    r.change(at('A', 0, full()));
    expect(r.all('.dwkt-row')[0].className).toContain('dwkt-filled');
  });

  it('is not there without a list or without a row', () => {
    const r = rig();
    r.frame();
    expect(r.root()).toBeNull();
    r.change(at('A', 0)); // an older server never sends a list
    expect(r.kt.supported).toBe(false);
    expect(r.root()).toBeNull();
    r.list();
    expect(r.root()).toBeNull();
    r.change(at('A', 0));
    expect(r.root()).not.toBeNull();
    r.change(ktRow('A', { state: 'gone' }));
    expect(r.root()).toBeNull();
  });

  it('follows the checkbox, saved for the character', () => {
    const r = rig();
    r.list(at('A', 10));
    r.kt.setWanted(false);
    expect(r.root()).toBeNull();
    r.frame();
    expect(r.root()).toBeNull();
    const again = rig({ storage: r.data });
    again.list(at('A', 10));
    expect(again.kt.wanted).toBe(false);
    expect(again.root()).toBeNull();
    again.kt.setWanted(true);
    expect(again.root()).not.toBeNull();
  });
});

describe('kill tasks window: closed by its x, brought back by the HUD icon', () => {
  it('the x closes it at once and for good, saved for the character; the checkbox and the icon follow', () => {
    const r = rig();
    r.list(at('A', 10));
    expect(r.icon).toEqual([]);
    r.pressClose();
    expect(r.root()).toBeNull();
    expect([r.kt.wanted, r.calls, r.icon]).toEqual([false, ['wanted false'], [true]]);
    r.change(at('A', 0), at('B', 0)); // a kill and a new task open nothing
    r.pass(60_000);
    expect(r.root()).toBeNull();
    const again = rig({ storage: r.data });
    again.list(at('A', 10));
    expect(again.root()).toBeNull();
    expect(again.icon).toEqual([true]);
  });

  it('the icon brings it back where it was, and goes', () => {
    const r = rig();
    r.list(at('A', 10));
    saveFloatyWindowState(r.storage, 'acct:One', KILL_TASKS_WINDOW_ID, { x: 120, y: 130 });
    r.pressClose();
    r.kt.window.forgetPosition(); // the place is read again from what is saved
    r.kt.reopen();
    expect([r.root()!.style.left, r.root()!.style.top]).toEqual(['120px', '130px']);
    expect(r.shown()).toEqual(['A']);
    expect([r.kt.wanted, r.calls, r.icon]).toEqual([true, ['wanted false', 'wanted true'], [true, false]]);
    r.kt.reopen(); // nothing to do
    expect(r.calls).toHaveLength(2);
  });

  it('the icon is there only while there is a kill task to come back to', () => {
    const r = rig();
    r.list(at('A', 10));
    r.pressClose();
    r.change(ktRow('A', { state: 'gone' }));
    expect(r.icon).toEqual([true, false]);
    r.change(at('B', 0));
    expect(r.icon).toEqual([true, false, true]);
    r.kt.endSession();
    expect(r.icon).toEqual([true, false, true, false]);
  });

  it('follows the checkbox and a Track, and the next character has its own choice', () => {
    const r = rig();
    r.list(at('A', 10));
    r.kt.setWanted(false);
    expect([r.icon, r.calls]).toEqual([[true], []]); // the checkbox needs no telling
    r.change(at('A', 0, { asked: true }));
    expect(r.root()).not.toBeNull();
    expect(r.icon).toEqual([true, false]);
    r.pressClose();
    r.who.scope = 'acct:Two';
    r.list(at('A', 10));
    expect(r.root()).not.toBeNull();
    expect(r.icon).toEqual([true, false, true, false]);
  });

  it('ends a running route: the button that would stop it is gone', () => {
    const d = fakeDirections();
    const r = rig({ directions: d });
    r.list(at('A', 10, full()));
    r.click('go:A');
    r.pressClose();
    expect(d.active).toBeNull();
  });

  it('a press on the x never starts a drag', () => {
    const r = rig();
    r.list(at('A', 10));
    const drag = (sel: string) => {
      const before = r.root()!.style.left;
      r.root()!.querySelector(sel)!.dispatchEvent(new win.MouseEvent('mousedown', { clientX: 0, clientY: 0, bubbles: true }));
      win.dispatchEvent(new win.MouseEvent('mousemove', { clientX: 200, clientY: 200 }));
      const moved = r.root()!.style.left !== before;
      win.dispatchEvent(new win.MouseEvent('mouseup', { clientX: 200, clientY: 200 }));
      return moved;
    };
    expect(drag('.dwkt-close')).toBe(false);
    expect(drag('.dwkt-title-text')).toBe(true);
  });

  it('a redraw leaves the focus on the x', () => {
    const r = rig();
    r.list(at('A', 10));
    const x = r.all('.dwkt-close')[0]!;
    x.focus();
    r.change(at('A', 0), at('B', 0));
    expect(doc.activeElement).toBe(x);
  });
});

describe('kill tasks window: hiding, focus and redraws', () => {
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
    const body = r.root()!.querySelector('.dwkt-body') as HTMLElement;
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
    expect((r.root()!.querySelector('.dwkt-body') as HTMLElement).scrollTop).toBe(40);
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

describe('kill tasks window: size and place', () => {
  it('opens at the Quests default spot, 340 wide, and holds five rows', () => {
    const r = rig();
    r.list(...[1, 2, 3, 4, 5, 6, 7].map((n) => at(`T${n}`, n)));
    const root = r.root()!;
    expect([root.style.width, root.style.left, root.style.top, root.style.height]).toEqual(['340px', '8px', '84px', '']);
    expect(r.all('.dwkt-row')).toHaveLength(5);
  });

  it('holds as many rows as a resized window fits, at least one', () => {
    expect([rowsThatFit(0), rowsThatFit(140), rowsThatFit(200), rowsThatFit(438)]).toEqual([1, 1, 3, 10]);
    for (const [h, rows] of [[200, 3], [140, 1], [438, 7]]) {
      const r = rig();
      saveFloatyWindowState(r.storage, 'acct:One', KILL_TASKS_WINDOW_ID, { x: 10, y: 10, w: 300, h });
      r.list(...[1, 2, 3, 4, 5, 6, 7].map((n) => at(`T${n}`, n)));
      expect(r.all('.dwkt-row'), `${h}`).toHaveLength(rows);
      expect(r.root()!.style.width).toBe('300px');
      r.kt.endSession();
    }
  });

  it('a resize by the corner saves the height and changes the row count; a title drag saves no height', () => {
    const r = rig();
    r.list(...[1, 2, 3, 4, 5, 6, 7].map((n) => at(`T${n}`, n)));
    const drag = (sel: string, dx: number, dy: number) => {
      r.root()!.querySelector(sel)!.dispatchEvent(new win.MouseEvent('mousedown', { clientX: 0, clientY: 0, bubbles: true }));
      win.dispatchEvent(new win.MouseEvent('mousemove', { clientX: dx, clientY: dy }));
      win.dispatchEvent(new win.MouseEvent('mouseup', { clientX: dx, clientY: dy }));
    };
    const saved = () => loadFloatyWindowStates(r.storage, 'acct:One')[KILL_TASKS_WINDOW_ID];
    drag('.dwkt-title', 30, 40);
    expect(saved()).toMatchObject({ x: 30, y: 40 });
    expect(saved()!.h).toBeUndefined();
    drag('.dwkt-grip', 300, 200);
    r.frame();
    expect(saved()).toMatchObject({ w: 300, h: 200 });
    expect(r.all('.dwkt-row')).toHaveLength(3);
  });

  it('is our own window id, kept out of the server options', () => {
    expect(KILL_TASKS_WINDOW_ID).toBe(24);
    expect(isClientLocalWindowId(KILL_TASKS_WINDOW_ID)).toBe(true);
  });
});

describe('kill tasks window: characters and reconnects', () => {
  it('shows nothing of the last character, and keeps each one\'s hidden tasks', () => {
    const r = rig();
    r.list(at('A', 10), at('B', 20));
    r.click('hide:B');
    r.kt.endSession();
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
    r.kt.endSession();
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
    r.kt.endSession();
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

describe('kill tasks: Track in the Quest List', () => {
  const tracked = (questId: string) => ({ quest: { hasQuest: true, questId } });

  it('does what it did before on a server without kill tasks', () => {
    const r = rig();
    r.kt.track('SampleQuest');
    expect(r.calls).toEqual(['track SampleQuest', 'reveal']);
  });

  it('a kill task turns the window on and shows its row, and leaves Quests alone', () => {
    const r = rig();
    r.list(at('A', 10), ktRow('W', { state: 'onCooldown', availableAtUnix: KT_NOW + 7200 }));
    r.kt.setWanted(false);
    r.kt.track('W');
    r.frame();
    expect(r.calls).toEqual(['track W']);
    expect(r.root()).toBeNull();
    r.tracker.tracker = { quest: { hasQuest: false, questId: '' } };
    r.change(ktRow('W', { state: 'onCooldown', availableAtUnix: KT_NOW + 7200, asked: true })); // the answer: the row, marked
    expect(r.calls).toEqual(['track W', 'wanted true']);
    expect(r.kt.wanted).toBe(true);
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
    r.kt.setWanted(false);
    r.kt.track('A');
    r.pass(KT_TRACK_WAIT_MS);
    r.change(at('A', 0));
    expect(r.calls).toEqual(['track A']);
    expect(r.kt.wanted).toBe(false);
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

describe('kill tasks window: docks that grow upward', () => {
  /** A screen 1024 by 768 with the real snap resolver; `lead` is window 10, what the dock follows. */
  const dock = (snap: WindowSnap, lead: Box = { x: 600, y: 600, w: 340, h: 120 }) => {
    const resolve = (w: number, h: number) => resolveLayout(
      { windows: new Map<number, WindowSnap>([[KILL_TASKS_WINDOW_ID, snap]]) },
      new Map([[KILL_TASKS_WINDOW_ID, { w, h }], [10, { w: lead.w, h: lead.h }]]), new Map([[10, lead]]), { w: 1024, h: 768 },
    ).get(KILL_TASKS_WINDOW_ID) ?? null;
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
    r.root()!.querySelector('.dwkt-grip')!.dispatchEvent(new win.MouseEvent('mousedown', { clientX: 0, clientY: 0, bubbles: true }));
    win.dispatchEvent(new win.MouseEvent('mousemove', { clientX: 0, clientY: 200 }));
    win.dispatchEvent(new win.MouseEvent('mouseup', { clientX: 0, clientY: 200 }));
    expect(box(r)).toEqual({ top: 768 - 380, height: 380 });
  });

  it('at its smallest the list gives way, not the title bar it is dragged by', () => {
    const r = rig();
    r.list(at('A', 10));
    const title = win.getComputedStyle(r.root()!.querySelector('.dwkt-title')!);
    expect(title.flexShrink).toBe('0');
    expect(win.getComputedStyle(r.root()!.querySelector('.dwkt-body')!).flexShrink).toBe('1');
  });

  it('growing downward it stops above a window it is told to keep clear, and only one it is beside', () => {
    layOut();
    const under = dock({ to: 10, edge: 'bottom', align: 'right' }, { x: 684, y: 0, w: 340, h: 180 });
    const rows = [1, 2, 3, 4, 5].map((n) => at(`T${n}`, n));
    const r = rig({ ...under, keepClear: () => [{ x: 714, y: 420, w: 310, h: 132 }] });
    r.list(...rows);
    expect(box(r)).toEqual({ top: 180, height: 240 });
    r.kt.endSession();
    const s = rig({ ...under, keepClear: () => [{ x: 0, y: 420, w: 310, h: 132 }] });
    s.list(...rows);
    expect(box(s)).toEqual({ top: 180, height: 260 });
  });
});

describe('kill tasks window: a press and a redraw', () => {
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

  it('turns the window on, and the checkbox follows; a chat command with no click does too', () => {
    for (const click of [true, false]) {
      const r = hunting();
      r.kt.setWanted(false);
      if (click) r.kt.randomSent(true);
      r.change(pick());
      expect(r.calls, `${click}`).toEqual(['wanted true']);
      expect(r.shown()[0]).toBe('P');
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
    r.kt.setWanted(false);
    r.list(...five(), pick());
    expect(r.kt.wanted).toBe(false);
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
    r.kt.endSession(); // the two rigs share one document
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

describe('kill tasks window: a task that has to be taken from its NPC', () => {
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

describe('kill tasks window: the asked row is on screen', () => {
  const TOP = 100, HIGH = 400, PITCH = 40;
  /** happy-dom lays nothing out: each child of the body is one pitch high, moved by the body's scroll. */
  const layOut = () => {
    win.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      const parent = this.parentElement;
      // The rig's HUD is the page body: not scaled, so its rect is its layout size.
      if (this.tagName === 'BODY') return { left: 0, top: 0, width: this.offsetWidth, height: this.offsetHeight, right: this.offsetWidth, bottom: this.offsetHeight };
      const top = parent?.className === 'dwkt-body' ? TOP + Array.from(parent.children).indexOf(this) * PITCH - parent.scrollTop : TOP;
      return { left: 0, top, width: 300, height: PITCH, right: 300, bottom: top + PITCH };
    };
  };
  const body = (r: ReturnType<typeof rig>) => r.root()!.querySelector('.dwkt-body') as HTMLElement;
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

  it('in a window that was turned off', () => {
    layOut();
    const r = rig();
    r.list(...many(), again);
    r.kt.setWanted(false);
    r.change({ ...again, asked: true });
    expect(inView(r, 'R')).toBe(true);
  });
});

describe('kill tasks window: the Undo line takes the hidden row\'s place', () => {
  const tall = () => Object.defineProperty(win.HTMLElement.prototype, 'offsetHeight', { configurable: true, get(this: HTMLElement) { return this.className.includes('dwkt-row') ? 47 : 300; } });
  /** The body's lines in order: a task's id, or 'undo'. */
  const lines = (r: ReturnType<typeof rig>) => Array.from(r.root()!.querySelector('.dwkt-body')!.children)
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

describe('kill tasks window: under the game\'s panels', () => {
  const hud = () => {
    const el = doc.createElement('div');
    el.style.pointerEvents = 'none'; // the HUD layer lets the world be clicked through
    doc.body.appendChild(el);
    return el;
  };

  it('is a floaty window of the HUD layer: below every panel the player opens, and still clickable', () => {
    const host = hud();
    const r = rig({ host });
    r.list(at('A', 10));
    expect(r.root()!.parentElement).toBe(host);
    expect(r.root()!.style.pointerEvents).toBe('auto');
    // A game panel takes PANEL_BASE + 1 and up (LayoutRenderer), so this tier is under all of them and over the toolbar.
    expect(Number(r.root()!.style.zIndex)).toBe(ZLayer.PANEL_BASE);
    expect(r.root()!.dataset.dwTier).toBe('docked'); // makes way for Rynth's windows while they show
  });

  it('built while the HUD is hidden, it is placed once it can be measured', () => {
    let height = 0; // nothing in a hidden layer has a size
    Object.defineProperty(win.HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => height });
    const r = rig({ host: hud(), placeFor: (_w, h) => ({ x: 100, y: 500 - h }) });
    r.list(at('A', 10));
    expect(r.root()!.style.top).toBe('500px');
    height = 200;
    r.pass(16);
    expect(r.root()!.style.top).toBe('300px');
  });

  it('comes back after the HUD is built again', () => {
    const host = hud();
    const r = rig({ host });
    r.list(at('A', 10));
    host.innerHTML = '';
    r.pass(16);
    expect(r.root()!.parentElement).toBe(host);
    expect(r.shown()).toEqual(['A']);
  });
});

describe('kill tasks window: a HUD scaled down below 800x600', () => {
  const W = 800, H = 600, TOP = 100, PITCH = 40;
  /**
   * The HUD of an 800x600 design screen drawn at `s`: the window, the pointer and every rect are in page px, styles and
   * scrollTop in design px. happy-dom lays nothing out, so a window is as high as it is sized to or as its rows.
   */
  const hud = async (s: number) => {
    win = await loadDomWindow({ innerWidth: W * s, innerHeight: H * s });
    doc = win.document;
    const host = doc.createElement('div');
    doc.body.appendChild(host);
    const state = { shown: true };
    Object.defineProperty(host, 'offsetWidth', { configurable: true, get: () => (state.shown ? W : 0) });
    Object.defineProperty(host, 'offsetHeight', { configurable: true, get: () => (state.shown ? H : 0) });
    host.getBoundingClientRect = () => (state.shown ? { left: 0, top: 0, width: W * s, height: H * s } : { left: 0, top: 0, width: 0, height: 0 }) as DOMRect;
    Object.defineProperty(win.HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get(this: HTMLElement) {
        if (!state.shown) return 0;
        const natural = parseInt(this.style.height, 10) || 60 + PITCH * this.querySelectorAll('[data-task]').length;
        return Math.min(natural, parseInt(this.style.maxHeight, 10) || Infinity);
      },
    });
    win.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      const parent = this.parentElement;
      let left = parseInt(this.style.left, 10) || 0;
      let top = parseInt(this.style.top, 10) || 0;
      let height = this.offsetHeight;
      if (parent?.className === 'dwkt-body') { top = TOP + Array.from(parent.children).indexOf(this) * PITCH - parent.scrollTop; height = PITCH; }
      else if (this.className === 'dwkt-body') top = TOP;
      const width = parseInt(this.style.width, 10) || 300;
      return { left: left * s, top: top * s, width: width * s, height: height * s, right: (left + width) * s, bottom: (top + height) * s };
    };
    return { host: host as HTMLElement, state };
  };
  const style = (r: ReturnType<typeof rig>) => {
    const t = r.root()!.style;
    return { x: parseInt(t.left, 10), y: parseInt(t.top, 10), w: parseInt(t.width, 10) };
  };
  /** A press on `sel` at a design point, the pointer moved by (dx, dy) design px, then released. */
  const drag = (r: ReturnType<typeof rig>, s: number, sel: string, dx: number, dy: number) => {
    const from = style(r);
    const at = (x: number, y: number) => ({ clientX: (from.x + 10 + x) * s, clientY: (from.y + 5 + y) * s, bubbles: true });
    r.root()!.querySelector(sel)!.dispatchEvent(new win.MouseEvent('mousedown', at(0, 0)));
    win.dispatchEvent(new win.MouseEvent('mousemove', at(dx, dy)));
    win.dispatchEvent(new win.MouseEvent('mouseup', at(dx, dy)));
  };
  const saved = (r: ReturnType<typeof rig>) => loadFloatyWindowStates(r.storage, 'acct:One')[KILL_TASKS_WINDOW_ID];
  const five = () => [1, 2, 3, 4, 5].map((n) => at(`T${n}`, n));
  /** A character whose window is saved clear of the screen's edges, so a drag has room either way. */
  const placed = () => {
    const data = new Map<string, string>();
    saveFloatyWindowState({ getItem: (k) => data.get(k) ?? null, setItem: (k, v) => { data.set(k, v); } }, 'acct:One', KILL_TASKS_WINDOW_ID, { x: 460, y: 320 });
    return data;
  };

  it.each([1, 0.8])('at scale %s a title drag follows the pointer, by a little and to the right and bottom edges', async (s) => {
    const { host } = await hud(s);
    const r = rig({ host, storage: placed() });
    r.list(...five());
    expect(style(r)).toEqual({ x: 460, y: 320, w: 340 });
    drag(r, s, '.dwkt-title', -2, -2);
    expect(style(r)).toEqual({ x: 458, y: 318, w: 340 });
    drag(r, s, '.dwkt-title', -100, -100);
    expect(saved(r)).toMatchObject({ x: 358, y: 218, w: 340 });
    drag(r, s, '.dwkt-title', 5000, 5000);
    expect(style(r)).toEqual({ x: W - 340, y: H - 260, w: 340 });
  });

  it.each([1, 0.8])('at scale %s the corner grip sizes by what the pointer moved, down to the bottom edge', async (s) => {
    const { host } = await hud(s);
    const r = rig({ host, storage: placed() });
    r.list(...five());
    drag(r, s, '.dwkt-title', -100, -200);
    drag(r, s, '.dwkt-grip', -30, 0);
    expect(saved(r)).toMatchObject({ x: 360, y: 120, w: 310, h: 260 });
    drag(r, s, '.dwkt-grip', 0, 40);
    expect(saved(r)).toMatchObject({ w: 310, h: 300 });
    drag(r, s, '.dwkt-grip', 0, 5000);
    expect(saved(r)).toMatchObject({ y: 120, h: H - 120 });
  });

  it.each([1, 0.8])('at scale %s a window with no saved height grows as far as the design screen goes', async (s) => {
    const { host } = await hud(s);
    const r = rig({ host, storage: placed() });
    r.list(...five());
    expect(r.root()!.style.maxHeight).toBe(`${H - 320}px`);
  });

  it.each([1, 0.8])('at scale %s an asked row is scrolled to the top of the list exactly', async (s) => {
    const { host } = await hud(s);
    const r = rig({ host });
    const again = ktRow('R', { state: 'readyAgain', availableAtUnix: KT_NOW - 60 });
    r.list(...Array.from({ length: 11 }, (_, i) => at(`T${i}`, 10 + i)), again);
    r.change({ ...again, asked: true });
    const body = r.root()!.querySelector('.dwkt-body') as HTMLElement;
    body.scrollTop = 800;
    r.change({ ...again, asked: false });
    r.change({ ...again, asked: true });
    const row = r.all('[data-task="R"]')[0]!;
    expect(row.getBoundingClientRect().top).toBeCloseTo(body.getBoundingClientRect().top, 6);
    expect(body.scrollTop).toBe(Array.from(body.children).indexOf(row) * PITCH);
  });

  it('a place and a height saved on a bigger screen are brought onto the design screen, and kept as saved', async () => {
    const { host } = await hud(0.8);
    const r = rig({ host });
    saveFloatyWindowState(r.storage, 'acct:One', KILL_TASKS_WINDOW_ID, { x: 1000, y: 500, w: 340, h: 900 });
    r.list(...five());
    expect(style(r)).toEqual({ x: W - 340, y: H - 140, w: 340 });
    expect(r.root()!.style.height).toBe(`${H}px`);
    expect(saved(r)).toMatchObject({ x: 1000, y: 500, h: 900 });
  });

  it.each([1, 0.8])('at scale %s a window built while the HUD is hidden takes its saved place when shown', async (s) => {
    const { host, state } = await hud(s);
    state.shown = false;
    const r = rig({ host });
    saveFloatyWindowState(r.storage, 'acct:One', KILL_TASKS_WINDOW_ID, { x: 460, y: 440, w: 340, h: 600 });
    r.list(...five());
    state.shown = true;
    r.frame();
    expect(style(r)).toEqual({ x: 460, y: 440, w: 340 });
    expect(r.root()!.style.height).toBe('600px');
  });

  it('also when a row changes in the very frame the HUD appears', async () => {
    const { host, state } = await hud(0.8);
    state.shown = false;
    const r = rig({ host });
    saveFloatyWindowState(r.storage, 'acct:One', KILL_TASKS_WINDOW_ID, { x: 460, y: 440, w: 340, h: 600 });
    r.list(...five());
    state.shown = true;
    r.change(at('T9', 1));
    expect(style(r)).toEqual({ x: 460, y: 440, w: 340 });
    expect(r.root()!.style.height).toBe('600px');
    expect(r.shown()).toContain('T9');
  });
});
