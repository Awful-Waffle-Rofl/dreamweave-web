/**
 * DreamWeave Quests and Quest List snapping: window 21's default dock at the top-left under the HUD row (and for characters whose saved
 * layout predates it), both standalone panels registered with GameUI so they appear in the snap rects and take applied positions.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';
import { SnapController, type SnapControllerDeps } from '../packages/renderer/src/dreamweave/ui/snap/snapController.ts';
import {
  QUESTS_PINS_WINDOW_ID, SNAPPABLE_WINDOW_IDS, defaultLayout, parseUiLayout, resolveLayout, serializeUiLayout, type Rect,
} from '../packages/renderer/src/dreamweave/ui/snap/snapModel.ts';
import { PINS_WINDOW_ID, QUEST_LOG_WINDOW_ID, QUEST_TRACKER_WINDOW_ID, RETIRED_KILL_TASKS_WINDOW_ID, isClientLocalWindowId } from '../packages/renderer/src/ui/FloatyWindowModel.js';

const S = { w: 1024, h: 768 };
const CHAT: Rect = { x: 0, y: 568, w: 410, h: 200 };
const QP: Rect = { x: 500, y: 100, w: 340, h: 180 };
/** A layout saved before window 21 existed: it names other windows and never 21. */
const OLD_LAYOUT = '{"v":1,"windows":{"14":{"h":"right","v":"top","dx":0,"dy":0}}}';

/** The per-character migration revision as the host keeps it (localStorage in main.ts); shared between make() calls to model a reload. */
const newFlag = () => ({ rev: 0 });

function make(rects: Record<number, Rect>, fallbacks: Record<number, { x: number; y: number }> = {}, flag = newFlag()) {
  const saves: string[] = [];
  const applied: Array<Map<number, { x: number; y: number }>> = [];
  const deps: SnapControllerDeps = {
    screen: () => S,
    rects: () => new Map(Object.entries(rects).map(([k, v]) => [Number(k), v] as [number, Rect])),
    fallback: (id) => fallbacks[id] ?? null,
    applyPositions: (p) => { applied.push(new Map(p)); },
    clearGeometry: () => {},
    showGuides: () => {},
    save: (j) => { saves.push(j); },
    docksRev: () => flag.rev,
    markDocksRev: (rev) => { flag.rev = rev; },
  };
  return { c: new SnapController(deps), saves, applied, flag };
}

describe('window 23 (Pins) default dock', () => {
  const PINS: Rect = { x: 500, y: 400, w: 320, h: 120 };
  const RADAR: Rect = { x: S.w - 310, y: 0, w: 310, h: 310 };
  it('23 is snappable and the default layout docks it under the radar, right edges aligned', () => {
    expect(SNAPPABLE_WINDOW_IDS).toContain(PINS_WINDOW_ID);
    expect(PINS_WINDOW_ID).toBe(23);
    expect(defaultLayout().windows.get(23)).toEqual({ to: 14, edge: 'bottom', align: 'right' });
    const pos = resolveLayout(defaultLayout(), new Map([[14, { w: 310, h: 310 }], [23, { w: 310, h: 120 }]]), new Map(), S);
    expect(pos.get(23)).toEqual({ x: S.w - 310, y: 310 });
  });
  it('a saved layout from before window 23 docks it under the radar when it loads, saved once; with no radar on screen it keeps its own fallback', () => {
    const t = make({ 8: CHAT, 14: RADAR, 23: PINS });
    t.c.onLayoutLoaded(OLD_LAYOUT);
    expect(t.c.placeFor(23, 310, 120)).toEqual({ x: S.w - 310, y: 310 });
    expect(parseUiLayout(t.saves[0])!.windows.get(23)).toEqual({ to: 14, edge: 'bottom', align: 'right' });
    const closed = make({ 8: CHAT, 23: PINS });
    closed.c.onLayoutLoaded(OLD_LAYOUT);
    expect(closed.c.placeFor(23, 310, 120)).toBeNull(); // no leader on screen and no stored place: the window keeps its own fallback
  });
  it('a player who already placed 23 (a stored position) keeps it: no late default', () => {
    const t = make({ 8: CHAT, 21: QP, 23: PINS }, { 23: { x: 40, y: 50 } });
    t.c.onLayoutLoaded(OLD_LAYOUT);
    expect(parseUiLayout(t.saves[0] ?? '{"v":1,"windows":{}}')!.windows.has(23)).toBe(false);
  });
});

describe('window 21 default dock', () => {
  it('21 and 22 are snappable, and the default layout pins 21 to the top-left, 84px down (12px under the HUD icon row)', () => {
    expect(SNAPPABLE_WINDOW_IDS).toContain(QUEST_TRACKER_WINDOW_ID);
    expect(SNAPPABLE_WINDOW_IDS).toContain(QUEST_LOG_WINDOW_ID);
    expect(QUESTS_PINS_WINDOW_ID).toBe(QUEST_TRACKER_WINDOW_ID);
    expect(defaultLayout().windows.get(21)).toEqual({ h: 'left', v: 'top', dx: 8, dy: 84 });
    const sizes = new Map([[8, { w: CHAT.w, h: CHAT.h }], [21, { w: 340, h: 180 }]]);
    const pos = resolveLayout(defaultLayout(), sizes, new Map(), S);
    expect(pos.get(8)).toEqual({ x: 0, y: 568 });
    expect(pos.get(21)).toEqual({ x: 8, y: 84 });
  });
  it('a taller window keeps its top: it grows downward', () => {
    const sizes = new Map([[8, { w: CHAT.w, h: CHAT.h }], [21, { w: 340, h: 300 }]]);
    expect(resolveLayout(defaultLayout(), sizes, new Map(), S).get(21)).toEqual({ x: 8, y: 84 });
  });
  it('a character with no saved layout at all gets the default dock', () => {
    const t = make({ 8: CHAT, 21: QP });
    t.c.onLayoutLoaded(null);
    expect(parseUiLayout(t.saves[0])!.windows.get(21)).toEqual({ h: 'left', v: 'top', dx: 8, dy: 84 });
    expect(t.applied.at(-1)!.get(21)).toEqual({ x: 8, y: 84 });
  });
  it('a saved layout from before window 21 (no entry, no stored position) docks it at the new default when it loads', () => {
    const t = make({ 8: CHAT, 21: QP });
    t.c.onLayoutLoaded(OLD_LAYOUT);
    expect(t.applied.at(-1)!.get(21)).toEqual({ x: 8, y: 84 });
    expect(t.c.placeFor(21, 340, 180)).toEqual({ x: 8, y: 84 });
    // The default is saved once, so the layout carries it on every later load.
    expect(t.saves).toHaveLength(1);
    expect(parseUiLayout(t.saves[0])!.windows.get(21)).toEqual({ h: 'left', v: 'top', dx: 8, dy: 84 });
  });
  it('the dock lasts across sessions: session 2 on a taller screen still docks 21 at the top-left default', () => {
    const stored = new Map<number, { x: number; y: number }>(); // what applySnapPositions persists as floaty geometry
    let layoutJson: string | null = OLD_LAYOUT;
    const session = (screen: { w: number; h: number }, chat: Rect) => {
      const deps: SnapControllerDeps = {
        screen: () => screen,
        rects: () => new Map<number, Rect>([[8, chat], [21, QP]]),
        fallback: (id) => stored.get(id) ?? null,
        applyPositions: (p) => { for (const [id, v] of p) stored.set(id, { x: v.x, y: v.y }); },
        clearGeometry: () => {}, showGuides: () => {},
        save: (j) => { layoutJson = j; },
      };
      const c = new SnapController(deps);
      c.onLayoutLoaded(layoutJson);
      return c;
    };
    session(S, CHAT);
    expect(stored.get(21)).toEqual({ x: 8, y: 84 });
    const c2 = session({ w: 1024, h: 1000 }, { x: 0, y: 800, w: 410, h: 200 });
    expect(c2.placeFor(21, 340, 180)).toEqual({ x: 8, y: 84 });
  });
  it('a saved entry exactly equal to the OLD default dock migrates to the new default and is saved', () => {
    const t = make({ 8: CHAT, 21: QP });
    t.c.onLayoutLoaded('{"v":1,"windows":{"21":{"to":"8","edge":"top","align":"left"}}}');
    expect(t.c.placeFor(21, 340, 180)).toEqual({ x: 8, y: 84 });
    expect(t.saves).toHaveLength(1);
    expect(parseUiLayout(t.saves[0])!.windows.get(21)).toEqual({ h: 'left', v: 'top', dx: 8, dy: 84 });
  });
  it('the migration is one-shot: it fires once and sets the flag; reloading the result changes and saves nothing', () => {
    const flag = newFlag();
    const t = make({ 8: CHAT, 21: QP }, {}, flag);
    t.c.onLayoutLoaded('{"v":1,"windows":{"21":{"to":"8","edge":"top","align":"left"}}}');
    expect(t.saves).toHaveLength(1);
    expect(flag.rev).toBe(2);
    const t2 = make({ 8: CHAT, 21: QP }, {}, flag);
    t2.c.onLayoutLoaded(t.saves[0]);
    expect(t2.saves).toHaveLength(0);
    expect(t2.c.placeFor(21, 340, 180)).toEqual({ x: 8, y: 84 });
  });
  it('a player who docks it above the chat after the migration keeps it there across a reload', () => {
    const flag = newFlag();
    const t = make({ 8: CHAT, 21: QP }, {}, flag);
    t.c.onLayoutLoaded('{"v":1,"windows":{"21":{"to":"8","edge":"top","align":"left"}}}'); // migrates, flag set
    t.c.drop(21, { x: 3, y: 384, w: 340, h: 180 }, false); // drag it back onto the chat's top edge
    const saved = t.saves.at(-1)!;
    expect(parseUiLayout(saved)!.windows.get(21)).toEqual({ to: 8, edge: 'top', align: 'left' });
    const t2 = make({ 8: CHAT, 21: QP }, {}, flag);
    t2.c.onLayoutLoaded(saved);
    expect(t2.saves).toHaveLength(0);
    expect(t2.c.placeFor(21, 340, 180)).toEqual({ x: 0, y: 568 - 180 });
  });
  it('a host whose flag storage throws still migrates only once per session', () => {
    const t = make({ 8: CHAT, 21: QP });
    const c = new SnapController({
      screen: () => S, rects: () => new Map([[8, CHAT], [21, QP]]), fallback: () => null, applyPositions: () => {}, clearGeometry: () => {}, showGuides: () => {},
      save: (j) => { t.saves.push(j); }, docksRev: () => 0, markDocksRev: () => { /* storage disabled: the host swallows the failure and nothing is stored */ },
    });
    c.onLayoutLoaded('{"v":1,"windows":{"21":{"to":"8","edge":"top","align":"left"}}}'); // migrates; nothing persisted
    expect(c.placeFor(21, 340, 180)).toEqual({ x: 8, y: 84 });
    c.onLayoutLoaded('{"v":1,"windows":{"21":{"to":"8","edge":"top","align":"left"}}}'); // a later load whose entry is the player's own
    expect(c.placeFor(21, 340, 180)).toEqual({ x: 0, y: 568 - 180 }); // stays: the in-memory flag held
  });
  it('the serialized layout is exactly {v, windows}: the server rejects any other root key', () => {
    const t = make({ 8: CHAT, 21: QP });
    t.c.onLayoutLoaded('{"v":1,"windows":{"21":{"to":"8","edge":"top","align":"left"}}}');
    t.c.drop(21, { x: 3, y: 384, w: 340, h: 180 }, false);
    t.c.resetLayout();
    expect(t.saves.length).toBeGreaterThan(2);
    for (const j of [...t.saves, serializeUiLayout(defaultLayout())]) expect(Object.keys(JSON.parse(j)).sort()).toEqual(['v', 'windows']);
  });
  it('any other saved entry for 21 is kept (a changed offset, another leader, another alignment, a different screen snap)', () => {
    const kept = [
      '{"to":"8","edge":"top","align":"left","o":30}',
      '{"to":"10","edge":"top","align":"left"}',
      '{"to":"8","edge":"top","align":"right"}',
      '{"h":"left","v":"top","dx":0,"dy":0}',
    ];
    for (const w of kept) {
      const json = '{"v":1,"windows":{"21":' + w + '}}';
      const t = make({ 8: CHAT, 10: { x: 614, y: 568, w: 410, h: 200 }, 21: QP });
      t.c.onLayoutLoaded(json);
      expect(parseUiLayout(t.saves.at(-1) ?? json)!.windows.get(21)).toEqual(parseUiLayout(json)!.windows.get(21));
    }
  });
  it('a player who placed it (a stored position) keeps it where they put it', () => {
    const t = make({ 8: CHAT, 21: QP }, { 21: { x: 500, y: 100 } });
    t.c.onLayoutLoaded(OLD_LAYOUT);
    expect(t.applied.at(-1)!.has(21)).toBe(false);
    expect(t.c.placeFor(21, 340, 180)).toBeNull();
  });
  it('a layout that already has an entry for 21 is used as saved', () => {
    const t = make({ 8: CHAT, 21: QP });
    t.c.onLayoutLoaded('{"v":1,"windows":{"21":{"h":"right","v":"top","dx":10,"dy":20}}}');
    expect(t.applied.at(-1)!.get(21)).toEqual({ x: 1024 - 340 - 10, y: 20 });
  });
  it('dropping it unsnapped this session is not undone by a layout that arrives afterwards', () => {
    const t = make({ 8: CHAT, 21: QP });
    t.c.drop(21, { x: 600, y: 300, w: 340, h: 180 }, true); // Alt: no snap
    t.c.onLayoutLoaded(OLD_LAYOUT);
    expect(t.c.placeFor(21, 340, 180)).toBeNull();
  });
  it('a resize through adjustResize keeps a top-docked window on its top edge: growing taller grows downward', () => {
    const t = make({ 8: CHAT, 21: { x: 8, y: 84, w: 340, h: 180 } });
    t.c.onLayoutLoaded(OLD_LAYOUT);
    const r = t.c.adjustResize(21, { x: 8, y: 84, w: 400, h: 240 });
    expect(r).toEqual({ x: 8, y: 84, w: 400, h: 240 });
  });
});

describe('GameUI takes the two standalone panels into the snap set', () => {
  let H: GameUIFixture;
  beforeEach(async () => {
    H = await mountGameUI({ size: { innerWidth: 1024, innerHeight: 768 } });
  });
  afterEach(() => { H.teardown(); });

  it('a registered panel is in snapWindowRects while it is on the page, and gone when it closes', () => {
    const doc = H.win.document;
    let el: HTMLElement | null = null;
    H.ui.registerSnapPagePanel(21, () => el);
    expect((H.ui.snapWindowRects() as Map<number, Rect>).has(21)).toBe(false);
    const made = doc.createElement('div');
    Object.assign(made.style, { position: 'fixed', left: '30px', top: '40px', width: '340px', height: '180px' });
    doc.body.appendChild(made);
    el = made;
    expect((H.ui.snapWindowRects() as Map<number, Rect>).get(21)).toEqual({ x: 30, y: 40, w: 340, h: 180 });
    made.remove();
    expect((H.ui.snapWindowRects() as Map<number, Rect>).has(21)).toBe(false);
  });
  it('applySnapPositions moves a registered panel (clearing its right and bottom anchors) and stores the position', () => {
    const doc = H.win.document;
    const el = doc.createElement('div');
    Object.assign(el.style, { position: 'fixed', left: '0px', bottom: '220px', width: '340px', height: '180px' });
    doc.body.appendChild(el);
    H.ui.registerSnapPagePanel(21, () => el);
    H.ui.applySnapPositions(new Map([[21, { x: 0, y: 388 }]]));
    expect([el.style.left, el.style.top, el.style.bottom]).toEqual(['0px', '388px', '']);
    expect(H.ui.storedWindowPosition(21)).toEqual({ x: 0, y: 388 });
  });
  it('windows 21, 22 and 23 keep their geometry in local storage only: nothing is written to the server PlayerModule blob', () => {
    let dirty = 0;
    const d = H.ui.markChatOptionsDirty.bind(H.ui);
    H.ui.markChatOptionsDirty = () => { dirty++; d(); };
    H.ui.persistFloatyWindowGeometry(21, { x: 5, y: 6, w: 340, h: 180 });
    H.ui.persistFloatyWindowGeometry(22, { x: 7, y: 8 });
    H.ui.persistFloatyWindowGeometry(23, { x: 9, y: 10 }); // the Pins window
    expect(dirty).toBe(0);
    expect(H.ui.serverChatOptions?.chatWindows.has(21) ?? false).toBe(false);
    expect(H.ui.storedWindowPosition(21)).toEqual({ x: 5, y: 6 }); // still remembered, locally
    H.ui.persistFloatyWindowGeometry(12, { x: 1, y: 2 }); // a retail id still goes to the server copy
    expect(dirty).toBe(1);
  });
});

describe('window 24, the retired Kill Tasks window, in layouts saved by the old client', () => {
  const layout = (windows: Record<number, unknown>) => JSON.stringify({ v: 1, windows });
  const UNDER = (to: number) => ({ to: String(to), edge: 'bottom', align: 'left' });
  const RADAR: Rect = { x: S.w - 310, y: 0, w: 310, h: 310 };
  const PINS: Rect = { x: 500, y: 400, w: 310, h: 120 };
  const entries = (json: string) => [...parseUiLayout(json)!.windows];

  it('is neither snappable nor in the default layout, and its id stays ours alone', () => {
    expect(SNAPPABLE_WINDOW_IDS).not.toContain(24);
    expect(defaultLayout().windows.has(24)).toBe(false);
    expect([...defaultLayout().windows.values()].some((s) => 'to' in s && s.to === 24)).toBe(false);
    expect(RETIRED_KILL_TASKS_WINDOW_ID).toBe(24);
    expect(isClientLocalWindowId(24)).toBe(true); // old geometry never reaches the server's options
  });

  it('parses without its entry, with a dock to it moved to Quests, and with no self dock for Quests', () => {
    expect(entries(layout({ 24: UNDER(21) }))).toEqual([]);
    expect(entries(layout({ 24: { h: 'right', v: 'top', dx: 0, dy: 0 } }))).toEqual([]);
    expect(entries(layout({ 5: { to: '24', edge: 'right', align: 'top' } }))).toEqual([[5, { to: 21, edge: 'right', align: 'top' }]]);
    expect(entries(layout({ 21: UNDER(24), 24: UNDER(14) }))).toEqual([]);
    expect(serializeUiLayout(parseUiLayout(layout({ 5: UNDER(24), 21: UNDER(24), 24: UNDER(14) }))!)).not.toContain('24');
  });

  it('a window that was docked to it docks under Quests', () => {
    const t = make({ 5: PINS, 21: QP }, {}, { rev: 2 });
    t.c.onLayoutLoaded(layout({ 5: UNDER(24), 21: { h: 'left', v: 'top', dx: 8, dy: 84 }, 24: UNDER(21) }));
    expect(t.c.placeFor(5, 310, 120)).toEqual({ x: 8, y: 84 + QP.h });
  });

  it('Quests docked to it takes its default place; one with a stored spot keeps that spot', () => {
    const t = make({ 8: CHAT, 21: QP });
    t.c.onLayoutLoaded(layout({ 21: UNDER(24), 24: { h: 'left', v: 'top', dx: 8, dy: 84 } }));
    expect(t.c.placeFor(21, QP.w, QP.h)).toEqual({ x: 8, y: 84 });
    for (const json of t.saves) expect(json).not.toContain('24');
    const placed = make({ 8: CHAT, 21: QP }, { 21: { x: 40, y: 300 } });
    placed.c.onLayoutLoaded(layout({ 21: UNDER(24), 24: UNDER(21) }));
    expect(placed.c.placeFor(21, QP.w, QP.h)).toBeNull(); // no entry: the window opens at the spot the browser stored
  });

  it('the old default of Pins under it still moves to the radar', () => {
    const t = make({ 14: RADAR, 21: QP, 23: PINS });
    t.c.onLayoutLoaded(layout({ 23: UNDER(24), 24: UNDER(21) }));
    expect(t.c.placeFor(23, 310, 120)).toEqual({ x: S.w - 310, y: 310 });
  });

  it('a loop the move to Quests would close is broken, and nothing is lost', () => {
    const t = make({ 14: RADAR, 21: QP, 23: PINS }, {}, { rev: 2 });
    t.c.onLayoutLoaded(layout({ 21: UNDER(23), 23: UNDER(24), 24: { h: 'left', v: 'top', dx: 0, dy: 0 } }));
    // Quests loses its dock (it keeps the spot it has); Pins docks under it, as it was docked under the old window.
    expect(t.c.placeFor(21, QP.w, QP.h)).toBeNull();
    expect(t.c.placeFor(23, 310, 120)).toEqual({ x: QP.x, y: QP.y + QP.h });
    t.c.drop(14, RADAR, false); // any drop saves the whole layout
    const saved = parseUiLayout(t.saves.at(-1)!)!.windows;
    expect([saved.has(21), saved.get(23)]).toEqual([false, { to: 21, edge: 'bottom', align: 'left' }]);
    expect(t.saves.at(-1)).not.toContain('"24"');
  });
});
