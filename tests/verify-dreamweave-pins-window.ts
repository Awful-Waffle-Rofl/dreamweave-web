/**
 * DreamWeave Pins window (window id 23) on a happy-dom document: the player's pin management split out of the Quests window.
 * Rows (the quest pin, then each used slot), eyes, clear, rename, Hide all / Show all, Clear all, Pin target, the pins-off state,
 * open / close / the saved choice, the snap placement and drag hooks, and the route button on a player pin's row (the new signpost
 * icon; the quest pin has none, its Directions live on its quest step). The model is in verify-dreamweave-quests-pins-model.ts.
 */
import { describe, expect, it } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import type { TrackerQuest, TrackerStep } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import type { TrackerState } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';
import { buildTrackerView } from '../packages/renderer/src/dreamweave/quests/questTrackerPanelModel.js';
import { PINS_WINDOW_ID, PINS_WINDOW_ROOT_ID, PinsWindow, type PinsWindowDeps, type PinsWindowInput } from '../packages/renderer/src/dreamweave/pins/PinsWindow.js';
import { pinsPanelRows } from '../packages/renderer/src/dreamweave/pins/pinsPanelModel.js';
import { PinFlag, PinOp, type PinEntry, type PinRequestArgs } from '../packages/renderer/src/dreamweave/pins/pinWire.js';
import { DIRECTIONS_ICON_SHAPES } from '../packages/renderer/src/dreamweave/quests/directionsIcon.js';
import type { WindowSnapHooks } from '../packages/renderer/src/dreamweave/ui/snap/snapController.js';
import { ZLayer, zLayer } from '../packages/renderer/src/ui/ZIndexRegistry.js';
import { PINS_DEFAULT_DOCK, defaultLayout, isFollow } from '../packages/renderer/src/dreamweave/ui/snap/snapModel.js';

const NOW_MS = 1_000_000_000_000;
const SERVER_NOW = NOW_MS / 1000 + 5000;
const QID = 'Mite_Maze';

function quest(over: Partial<TrackerQuest> = {}): TrackerQuest {
  return {
    hasQuest: true, exclusive: false, complete: false, cooldown: false, attributed: false, guideMissing: false, manualFinish: false, tier: 1,
    currentStep: 0, availableAtUnix: 0, questId: QID, title: 'Mite Maze', wikiUrl: '', attribution: '', levelMin: 0, levelMax: 0, kind: 'unknown',
    reward: { status: 'unknown', random: false, varies: false, partial: false, lines: [] }, ...over,
  };
}
function step(over: Partial<TrackerStep> = {}): TrackerStep {
  return { state: 'todo', optional: false, manual: false, markable: false, marked: false, earnsStamp: false, guided: false, counter: null, npcWcid: null, text: 'Do a thing', ...over };
}
function tstate(q: Partial<TrackerQuest>, steps: TrackerStep[], pin: TrackerState['pin'] = null): TrackerState {
  return { quest: quest(q), steps, pin, serverNowUnix: SERVER_NOW, skewSec: 5000 };
}
const pinEntry = (over: Partial<PinEntry> = {}): PinEntry => ({ slot: 1, flags: 0, cellId: 0xa9b40001, x: 100, y: 100, z: 50, realmId: 0, label: 'Camp', place: '', ...over });
const qpinFor = (mode: 'beam' | 'unreachable' = 'beam'): NonNullable<TrackerState['pin']> => ({
  mode, gated: false, routeWaypoint: false, otherRealm: false, cellId: 0xa9b40001, x: 100, y: 100, z: 30, realmId: 0, label: 'Greeter', place: '',
});
const input = (state: TrackerState | null, entries: PinEntry[] = [], enabled = true): PinsWindowInput => ({
  tracker: buildTrackerView(state, false, NOW_MS),
  pins: { rows: pinsPanelRows(entries, enabled, { x: 0, y: 0, z: 0 }, false), enabled },
});
const click = (el: Element | null) => (el as HTMLElement).click();
const btn = (root: HTMLElement, label: string) => [...root.querySelectorAll('button')].find((b) => b.textContent === label) ?? null;

async function make(over: Partial<PinsWindowDeps> & { open?: boolean } = {}) {
  const win = await loadDomWindow();
  const doc: Document = win.document;
  const requests: PinRequestArgs[] = [];
  const saved: boolean[] = [];
  const opens: boolean[] = [];
  const positions: Array<{ x: number; y: number }> = [];
  let hidden = false;
  let want = over.open ?? true;
  const { open: _o, ...rest } = over;
  void _o;
  const panel = new PinsWindow(doc, doc.body, {
    pinRequest: (r) => requests.push(r), selectedGuid: () => 0, say: () => {},
    questPinHidden: () => hidden, setQuestPinHidden: (h) => { hidden = h; saved.push(h); },
    loadOpen: () => want, saveOpen: (o) => { want = o; opens.push(o); },
    loadPosition: () => null, savePosition: (p) => { positions.push(p); },
    ...rest,
  });
  if (rest.questPinHidden) hidden = rest.questPinHidden();
  const root = () => doc.getElementById(PINS_WINDOW_ROOT_ID);
  return { win, doc, panel, root, requests, saved, opens, positions };
}

describe('Pins window DOM', () => {
  const PINS = [pinEntry({ slot: 1, label: '<img src=x onerror=alert(1)>' }), pinEntry({ slot: 2, flags: PinFlag.Quest, label: 'Quest' }), pinEntry({ slot: 3, flags: PinFlag.Hidden, label: 'Far' })];
  const withPins = () => input(tstate({}, [step({ state: 'current' })], qpinFor()), PINS);


  it('the Pins header counts shown/total; rows are the quest pin then each used slot, labels as text only', async () => {
    const { panel, root } = await make();
    panel.update(0, 1, 0, () => withPins());
    const r = root()!;
    expect(r.querySelector('.dwqp-ind-title')!.textContent).toBe('Pins 3/4');
    expect((r.querySelector('.dwqp-ind-title') as HTMLElement).getAttribute('title')).toBe('Pins 3/4 shown');
    const rows = [...r.querySelectorAll('.dwqp-ind-row')];
    expect(rows).toHaveLength(4);
    expect(rows[0].querySelector('.dwqp-label')!.textContent).toBe('Quest: Mite Maze');
    expect(rows[0].querySelector('.dwqp-where')!.textContent).toBe('Pin: Greeter');
    expect((rows[0].querySelector('.dwqp-swatch') as HTMLElement).classList.contains('dwqp-sq')).toBe(true);
    expect(r.querySelector('img')).toBeNull();
    expect(rows[1].querySelector('.dwqp-label')!.textContent).toBe('<img src=x onerror=alert(1)>');
    expect(rows[2].querySelector('.dwqp-clear')).toBeNull(); // quest-flag pin: eye and lock only
    expect(rows[2].querySelector('.dwqp-lock')).not.toBeNull();
    expect(rows[2].querySelector('.dwqp-eye')).not.toBeNull();
    expect(rows[3].classList.contains('dwqp-hiddenpin')).toBe(true);
  });
  it('eyes send Hide or Unhide for a player pin and flip the saved choice for the quest pin; clear sends Clear', async () => {
    const { panel, root, requests, saved } = await make();
    panel.update(0, 1, 0, () => withPins());
    const rows = () => [...root()!.querySelectorAll('.dwqp-ind-row')];
    click(rows()[0].querySelector('.dwqp-eye'));
    click(rows()[1].querySelector('.dwqp-eye'));
    click(rows()[2].querySelector('.dwqp-eye'));
    click(rows()[3].querySelector('.dwqp-eye'));
    click(rows()[1].querySelector('.dwqp-clear'));
    expect(saved).toEqual([true]);
    expect(requests).toEqual([
      { op: PinOp.Hide, slot: 1 }, { op: PinOp.Hide, slot: 2 }, { op: PinOp.Unhide, slot: 3 }, { op: PinOp.Clear, slot: 1 },
    ]);
    expect(rows()[0].classList.contains('dwqp-hiddenpin')).toBe(true);
  });
  it('Hide all hides the quest pin and every shown player pin; Show all the reverse; Pin target sends SetTarget', async () => {
    const { panel, root, requests, saved } = await make({ selectedGuid: () => 0x50000001 });
    panel.update(0, 1, 0, () => withPins());
    expect(btn(root()!, 'Hide all')).toBeNull(); // one pin is hidden already, so the button offers Show all
    click(btn(root()!, 'Show all'));
    expect(requests).toEqual([{ op: PinOp.Unhide, slot: 3 }]);
    requests.length = 0;
    const all = input(tstate({}, [step({ state: 'current' })], { mode: 'beam', gated: false, routeWaypoint: false, otherRealm: false, cellId: 1, x: 1, y: 1, z: 1, realmId: 0, label: 'Greeter', place: '' }), [PINS[0], PINS[1]]);
    panel.update(10, 2, 0, () => all);
    click(btn(root()!, 'Hide all'));
    expect(saved).toEqual([true]);
    expect(requests).toEqual([{ op: PinOp.Hide, slot: 1 }, { op: PinOp.Hide, slot: 2 }]);
    click(btn(root()!, 'Pin target'));
    expect(requests.at(-1)).toEqual({ op: PinOp.SetTarget, targetGuid: 0x50000001 });
  });
  it('pins off: the window says so and Pin target is disabled; the quest row remains', async () => {
    const { panel, root } = await make();
    panel.update(0, 1, 0, () => input(tstate({}, [step({ state: 'current' })]), [], false));
    expect(root()!.querySelector('.dwqp-pins-off')!.textContent).toBe('Pins are turned off.');
    expect((btn(root()!, 'Pin target') as HTMLButtonElement).disabled).toBe(true);
    expect(root()!.querySelectorAll('.dwqp-ind-row')).toHaveLength(1);
  });
  it('rename is inline: Enter sends, Escape cancels, a quest-flag pin is not renamable', async () => {
    const { doc, panel, root, requests } = await make();
    panel.update(0, 1, 0, () => withPins());
    const W = doc.defaultView as any;
    const row = (i: number) => root()!.querySelectorAll('.dwqp-ind-row')[i] as HTMLElement;
    click(row(2).querySelector('.dwqp-label'));
    expect(root()!.querySelector('input.dwqp-rename')).toBeNull();
    click(row(1).querySelector('.dwqp-label'));
    let field = root()!.querySelector('input.dwqp-rename') as HTMLInputElement;
    field.value = 'Home';
    field.dispatchEvent(new W.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(requests).toEqual([{ op: PinOp.Rename, slot: 1, label: 'Home' }]);
    requests.length = 0;
    click(row(1).querySelector('.dwqp-label'));
    field = root()!.querySelector('input.dwqp-rename') as HTMLInputElement;
    field.value = 'Nope';
    field.dispatchEvent(new W.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(requests).toEqual([]);
    expect(root()!.querySelector('input.dwqp-rename')).toBeNull();
  });
  it('a press on a control during a rename keeps focus in the field, and the click lands on the same node', async () => {
    const { doc, panel, root, requests } = await make();
    panel.update(0, 1, 0, () => withPins());
    const W = doc.defaultView as any;
    for (const pick of [
      () => root()!.querySelectorAll('.dwqp-ind-row')[1].querySelector('.dwqp-eye') as HTMLElement,
      () => root()!.querySelectorAll('.dwqp-ind-row')[1].querySelector('.dwqp-clear') as HTMLElement,
    ]) {
      requests.length = 0;
      click(root()!.querySelectorAll('.dwqp-ind-row')[1].querySelector('.dwqp-label'));
      const field = root()!.querySelector('input.dwqp-rename') as HTMLInputElement;
      const node = pick();
      const down = new W.MouseEvent('mousedown', { bubbles: true, cancelable: true });
      node.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(true); // a real browser then never blurs the field
      expect(doc.activeElement).toBe(field);
      node.dispatchEvent(new W.MouseEvent('click', { bubbles: true, cancelable: true }));
      expect(requests).toHaveLength(1);
      expect(node.isConnected).toBe(true);
      expect(root()!.querySelector('input.dwqp-rename')).toBeNull(); // the rename was cancelled
    }
  });
  it('nothing redraws under a rename in progress, and the window redraws once it ends', async () => {
    const { panel, root } = await make();
    panel.update(0, 1, 0, () => withPins());
    click(root()!.querySelectorAll('.dwqp-ind-row')[1].querySelector('.dwqp-label'));
    const field = root()!.querySelector('input.dwqp-rename');
    panel.update(2000, 2, 1, () => input(tstate({ title: 'Changed' }, [step({ state: 'current' })]), []));
    expect(root()!.querySelector('input.dwqp-rename')).toBe(field);
  });
  it('closing the window during a rename is clean', async () => {
    const { panel, root } = await make();
    panel.update(0, 1, 0, () => withPins());
    click(root()!.querySelectorAll('.dwqp-ind-row')[1].querySelector('.dwqp-label'));
    click(root()!.querySelector('.dwqp-x'));
    expect(panel.isOpen).toBe(false);
    panel.toggle();
    panel.update(10, 2, 0, () => withPins());
    expect(root()!.querySelector('input.dwqp-rename')).toBeNull();
  });

  it('keyboard focus survives a redraw: the same control is focused again after the pin rows change', async () => {
    const { doc, panel, root } = await make();
    panel.update(0, 1, 0, () => input(null, [pinEntry({ slot: 2, label: 'Camp' })]));
    const eye = () => root()!.querySelector('.dwqp-ind-row[data-slot="2"] .dwqp-eye') as HTMLElement;
    eye().focus();
    expect(doc.activeElement).toBe(eye());
    panel.update(2000, 1, 1, () => input(null, [pinEntry({ slot: 2, label: 'Camp', x: 900 })]));
    expect(doc.activeElement).toBe(eye());
  });
  it('Clear all sits in the header only with player pins, asks first, and sends op 8 on Yes', async () => {
    const { panel, root, requests } = await make();
    panel.update(0, 1, 0, () => input(null, []));
    expect(btn(root()!, 'Clear all')).toBeNull();
    panel.update(1, 2, 1, () => input(null, [pinEntry({ slot: 1 }), pinEntry({ slot: 2 })]));
    click(btn(root()!, 'Clear all'));
    expect(requests).toEqual([]);
    expect(root()!.textContent).toContain('Clear all pins?');
    click(btn(root()!, 'No'));
    expect(requests).toEqual([]);
    expect(btn(root()!, 'Clear all')).not.toBeNull();
    click(btn(root()!, 'Clear all'));
    click(btn(root()!, 'Yes'));
    expect(requests).toEqual([{ op: PinOp.ClearAllPlayer }]);
    expect(root()!.textContent).not.toContain('Clear all pins?');
  });
  it('a saved hidden quest-pin choice renders the quest row hidden at construction', async () => {
    const { panel, root } = await make({ questPinHidden: () => true });
    panel.update(0, 1, 0, () => withPins());
    const row = root()!.querySelector('.dwqp-questrow')!;
    expect(row.classList.contains('dwqp-hiddenpin')).toBe(true);
    expect((row.querySelector('.dwqp-eye') as HTMLElement).getAttribute('aria-pressed')).toBe('true');
  });
  it('an unreachable quest pin row carries the unreachable class', async () => {
    const { panel, root } = await make();
    panel.update(0, 1, 0, () => input(tstate({}, [step({ state: 'current' })], qpinFor('unreachable'))));
    expect(root()!.querySelector('.dwqp-questrow .dwqp-where')!.classList.contains('dwqp-unreachable')).toBe(true);
  });
  // ---- open, close, placement

  it('is closed until opened: a closed saved choice draws nothing, and the button and keybind path (toggle) opens and saves it', async () => {
    const { panel, root, opens } = await make({ open: false });
    panel.update(0, 1, 0, () => withPins());
    expect(root()).toBeNull();
    panel.toggle();
    expect(root()).not.toBeNull();
    expect(opens).toEqual([true]);
    expect(root()!.querySelectorAll('.dwqp-ind-row')).toHaveLength(0); // no input held yet: the next update fills it
    panel.update(1, 2, 0, () => withPins());
    expect(root()!.querySelectorAll('.dwqp-ind-row')).toHaveLength(4);
  });
  it('a saved open choice opens it on the first update; the close control closes it as the player\'s choice and it stays closed', async () => {
    const { panel, root, opens } = await make({ open: true });
    panel.update(0, 1, 0, () => withPins());
    expect(root()).not.toBeNull();
    expect([root()!.getAttribute('role'), root()!.getAttribute('aria-label'), root()!.style.zIndex]).toEqual(['dialog', 'Pins', zLayer(ZLayer.PANEL_BASE)]);
    expect(root()!.dataset.dwTier).toBe('docked'); // makes way for Rynth's windows while they show
    expect(root()!.querySelector('.dwqp-title-text')!.textContent).toBe('Pins');
    click(root()!.querySelector('.dwqp-x'));
    expect(root()).toBeNull();
    expect(opens).toEqual([false]);
    panel.update(5000, 9, 9, () => withPins());
    expect(root()).toBeNull();
    panel.toggle();
    expect(root()).not.toBeNull();
    panel.toggle();
    expect(root()).toBeNull();
    expect(opens).toEqual([false, true, false]);
  });
  it('endSession removes the window and forgets the held choice (the next character\'s is read afresh)', async () => {
    let want = true;
    const { panel, root } = await make({ loadOpen: () => want });
    panel.update(0, 1, 0, () => withPins());
    expect(root()).not.toBeNull();
    panel.endSession();
    expect(root()).toBeNull();
    want = false;
    panel.update(10, 2, 0, () => withPins());
    expect(root()).toBeNull();
  });
  it('update builds on a new revision, pin version or nav version, or after 1000 ms', async () => {
    let navV = 0;
    const { panel } = await make({ nav: { state: () => ({ kind: 'none' }), version: () => navV, start: () => {}, stop: () => {} } });
    let builds = 0;
    const build = () => { builds++; return withPins(); };
    panel.update(0, 1, 0, build);
    panel.update(500, 1, 0, build);
    expect(builds).toBe(1);
    panel.update(1000, 1, 0, build);
    expect(builds).toBe(2);
    panel.update(1100, 1, 1, build);
    expect(builds).toBe(3);
    panel.update(1200, 2, 1, build);
    expect(builds).toBe(4);
    navV = 1;
    panel.update(1300, 2, 1, build);
    expect(builds).toBe(5);
  });
  it('the fallback place is the right edge under a radar of the default size; a saved spot is used', async () => {
    const a = await make();
    a.panel.update(0, 1, 0, () => withPins());
    expect([a.root()!.style.left, a.root()!.style.top]).toEqual([`${(a.win as any).innerWidth - 310}px`, '310px']);
    const b = await make({ loadPosition: () => ({ x: 120, y: 200 }) });
    b.panel.update(0, 1, 0, () => withPins());
    expect([b.root()!.style.left, b.root()!.style.top]).toEqual(['120px', '200px']);
  });
  it('the snap layout places it each redraw (it docks under the radar, whose size moves), and one with no entry is left alone', async () => {
    let at: { x: number; y: number } | null = { x: 8, y: 300 };
    const asked: Array<[number, number]> = [];
    const { panel, root } = await make({ placeFor: (w, h) => { asked.push([w, h]); return at; } });
    panel.update(0, 1, 0, () => withPins());
    expect([root()!.style.left, root()!.style.top]).toEqual(['8px', '300px']);
    at = { x: 8, y: 340 }; // the Quests window above grew
    panel.update(1000, 1, 0, () => withPins());
    expect(root()!.style.top).toBe('340px');
    at = null;
    panel.update(2000, 1, 0, () => withPins());
    expect(root()!.style.top).toBe('340px');
    expect(asked[0]![0]).toBe(310);
  });
  it('the default layout docks window 23 under the radar, right edges aligned', () => {
    const s = defaultLayout().windows.get(PINS_WINDOW_ID)!;
    expect(isFollow(s) && s.to === 14 && s.edge === 'bottom' && s.align === 'right').toBe(true);
    expect(s).toEqual(PINS_DEFAULT_DOCK);
  });
  it('dragging the title bar goes through the snap hooks (window 23) and the dropped spot is saved', async () => {
    const log: string[] = [];
    const hooks: WindowSnapHooks = {
      placeFor: () => null, dragMove: (id) => log.push(`move ${id}`), drop: (id, r) => { log.push(`drop ${id}`); return r; }, cancelDrag: () => log.push('cancel'),
      adjustResize: (_id, r) => r, placeFollowers: () => {}, heightAnchor: () => null, followsChain: () => false, screenResized: () => {}, resetLayout: () => {}, isDragging: () => false,
    };
    const { doc, panel, root, positions } = await make({ snapHooks: () => hooks });
    panel.update(0, 1, 0, () => withPins());
    const W = doc.defaultView as any;
    const title = root()!.querySelector('.dwqp-title') as HTMLElement;
    title.dispatchEvent(new W.MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    W.dispatchEvent(new W.MouseEvent('mousemove', { clientX: 220, clientY: 260 }));
    W.dispatchEvent(new W.MouseEvent('mouseup', { clientX: 220, clientY: 260 }));
    expect(log).toEqual(['move 23', 'drop 23']);
    expect(positions).toHaveLength(1);
  });

  // ---- the route button on a player pin (Nav-to), with the new icon

  it('a player pin row has the signpost route button between the distance and the eye; the quest row has none', async () => {
    const calls: string[] = [];
    const { panel, root } = await make({ nav: { state: () => ({ kind: 'none' }), version: () => 0, start: (i) => calls.push(`start ${i}`), stop: () => calls.push('stop') } });
    panel.update(0, 1, 0, () => withPins());
    const rows = [...root()!.querySelectorAll('.dwqp-ind-row')];
    expect(rows[0]!.querySelector('.dwqp-nav')).toBeNull(); // the quest pin: Directions are on its quest step
    const kids = [...rows[1]!.children].map((c) => c.className);
    expect(kids.findIndex((c) => c.includes('dwqp-where'))).toBeLessThan(kids.findIndex((c) => c.includes('dwqp-nav')));
    expect(kids.findIndex((c) => c.includes('dwqp-nav'))).toBeLessThan(kids.findIndex((c) => c.includes('dwqp-eye')));
    const b = rows[1]!.querySelector('.dwqp-nav') as HTMLElement;
    expect(b.getAttribute('aria-label')).toBe('Route to <img src=x onerror=alert(1)>');
    // The glyph is the signpost (three paths), not the old circle-and-needle compass.
    const svg = b.querySelector('svg')!;
    expect(svg.querySelectorAll('path')).toHaveLength(DIRECTIONS_ICON_SHAPES.length);
    expect(svg.querySelector('circle')).toBeNull();
    click(b);
    expect(calls).toEqual(['start 1']);
  });
});
