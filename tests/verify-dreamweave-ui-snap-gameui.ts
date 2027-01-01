/**
 * DreamWeave UI window snapping, task B3: the GameUI and SquareRadar hook sites. Every test drives the real
 * GameUI (happy-dom, tests/_harness/gameui.ts) or the real SquareRadar with a fake `WindowSnapHooks` and
 * asserts on the calls the hooks receive and on the DOM / stored geometry the window ends up with.
 * The contract under test (snapController.ts): a drag that called dragMove ends with exactly one of drop
 * (the window moved) or cancelDrag.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mountGameUI, stubLayoutRender, type GameUIFixture } from './_harness/gameui.js';
import { setEdition, resetEdition } from '../packages/renderer/src/dreamweave/edition.js';
import type { WindowSnapHooks } from '../packages/renderer/src/dreamweave/ui/snap/snapController.js';
import type { Rect } from '../packages/renderer/src/dreamweave/ui/snap/snapModel.js';
import { CHAT_TAB_STRIP_HEIGHT } from '../packages/renderer/src/dreamweave/ui/chatTabs/strip.js';
import { createSnapGuides } from '../packages/renderer/src/dreamweave/ui/snap/snapGuides.js';
import { UI_LAYOUT_RESET_LABEL } from '../packages/renderer/src/dreamweave/ui/snap/snapLabels.js';
import { SquareRadar, type SquareRadarDeps } from '../packages/renderer/src/ui/radar/SquareRadar.js';
import { wireWindowSnap } from '../packages/renderer/src/dreamweave/ui/snap/wireWindowSnap.js';
import { ZLayer } from '../packages/renderer/src/ui/ZIndexRegistry.js';
import { beginSnapDrag } from '../packages/renderer/src/dreamweave/ui/snap/snapDrag.js';
import { TOOLBAR_DEFAULT_ANCHOR, POWERBAR_DEFAULT_POS } from '../packages/renderer/src/ui/FloatyWindowModel.js';

const ROOT = 0x10000610;

interface Calls {
  dragMove: Array<[number, Rect, boolean]>;
  drop: Array<[number, Rect, boolean]>;
  cancel: number[];
  resize: Array<[number, Rect]>;
  screenResized: number;
  reset: number;
}

function fakeHooks(over: Partial<WindowSnapHooks> = {}): { hooks: WindowSnapHooks; calls: Calls } {
  const calls: Calls = { dragMove: [], drop: [], cancel: [], resize: [], screenResized: 0, reset: 0 };
  const hooks: WindowSnapHooks = {
    placeFor: () => null,
    dragMove: (id, r, alt) => { calls.dragMove.push([id, { ...r }, alt]); },
    drop: (id, r, alt) => { calls.drop.push([id, { ...r }, alt]); return { ...r }; },
    cancelDrag: (id) => { calls.cancel.push(id); },
    adjustResize: (id, r) => { calls.resize.push([id, { ...r }]); return { ...r }; },
    placeFollowers: () => {}, heightAnchor: () => null, followsChain: () => false,
    screenResized: () => { calls.screenResized++; },
    resetLayout: () => { calls.reset++; },
    isDragging: () => false,
    ...over,
  };
  return { hooks, calls };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

describe('DreamWeave UI snap: GameUI hook sites', () => {
  let H: GameUIFixture;
  let dragHost: Any;
  beforeEach(async () => {
    H = await mountGameUI({ size: { innerWidth: 1024, innerHeight: 768 } });
    dragHost = H.ui.hudContainer;
  });
  afterEach(() => { H.teardown(); resetEdition(); });

  const mouse = (type: string, x: number, y: number, extra: Record<string, unknown> = {}): Event =>
    new H.win.MouseEvent(type, { clientX: x, clientY: y, bubbles: true, cancelable: true, ...extra });

  /** A 150x30 window at (100,0) wired through the real wireFloatyWindowBorders with one Dragbar. */
  function moveRig(windowId = 12): { container: Any; bar: Any } {
    const doc = H.win.document;
    const container = doc.createElement('div');
    Object.assign(container.style, { position: 'absolute', left: '100px', top: '0px', width: '150px', height: '30px' });
    dragHost.appendChild(container);
    const bar = doc.createElement('div');
    container.appendChild(bar);
    H.ui.wireFloatyWindowBorders({
      handle: { elements: new Map([[1, bar]]), descs: new Map([[ROOT, { properties: new Map() }], [1, { type: 2 }]]) },
      container, windowId, rootElId: ROOT, defaultW: 150, defaultH: 30,
    });
    return { container, bar };
  }

  it('drop is called once with the Alt state, its rect is applied to the DOM and is what gets persisted', () => {
    const { hooks, calls } = fakeHooks({ drop: (id, r, alt) => { calls.drop.push([id, { ...r }, alt]); return { x: 874, y: 0, w: 150, h: 30 }; } });
    H.ui.windowSnap = hooks;
    const { container, bar } = moveRig();
    bar.dispatchEvent(mouse('mousedown', 500, 400));
    H.win.document.dispatchEvent(mouse('mousemove', 560, 400));
    H.win.document.dispatchEvent(mouse('mouseup', 560, 400, { altKey: true }));
    expect(calls.drop).toHaveLength(1);
    expect(calls.drop[0][0]).toBe(12);
    expect(calls.drop[0][2]).toBe(true);
    expect(calls.drop[0][1]).toEqual({ x: 160, y: 0, w: 150, h: 30 });
    expect(calls.cancel).toEqual([]);
    expect(container.style.left).toBe('874px');
    expect(H.ui.getFloatyWindowGeometry(12).x).toBe(874);
  });

  it('dragMove runs on every mousemove after the clamp, with that move\'s Alt state', () => {
    const { hooks, calls } = fakeHooks();
    H.ui.windowSnap = hooks;
    const { bar } = moveRig();
    bar.dispatchEvent(mouse('mousedown', 500, 400));
    H.win.document.dispatchEvent(mouse('mousemove', 520, 400));
    H.win.document.dispatchEvent(mouse('mousemove', 99999, 400, { altKey: true }));
    expect(calls.dragMove.map((c) => [c[0], c[1].x, c[2]])).toEqual([[12, 120, false], [12, 1024 - 150, true]]);
    H.win.document.dispatchEvent(mouse('mouseup', 99999, 400));
  });

  it('a press with no move calls neither drop nor cancelDrag, and saves nothing', () => {
    const { hooks, calls } = fakeHooks();
    H.ui.windowSnap = hooks;
    const { container, bar } = moveRig();
    bar.dispatchEvent(mouse('mousedown', 500, 400));
    H.win.document.dispatchEvent(mouse('mouseup', 500, 400));
    expect(calls.drop).toHaveLength(0);
    expect(calls.cancel).toEqual([]);
    expect(container.style.left).toBe('100px');
    expect(H.ui.getFloatyWindowGeometry(12).x).toBeUndefined();
  });

  it('mouseup after a move that nets to no move calls cancelDrag once and drop never', () => {
    const { hooks, calls } = fakeHooks();
    H.ui.windowSnap = hooks;
    const { bar } = moveRig();
    bar.dispatchEvent(mouse('mousedown', 500, 400));
    H.win.document.dispatchEvent(mouse('mousemove', 560, 400));
    H.win.document.dispatchEvent(mouse('mousemove', 500, 400));
    H.win.document.dispatchEvent(mouse('mouseup', 500, 400));
    expect(calls.dragMove).toHaveLength(2);
    expect(calls.drop).toHaveLength(0);
    expect(calls.cancel).toEqual([12]);
  });

  it('window blur mid-drag ends it with cancelDrag, puts the window back, and a later mouseup does nothing', () => {
    const { hooks, calls } = fakeHooks();
    H.ui.windowSnap = hooks;
    const { container, bar } = moveRig();
    bar.dispatchEvent(mouse('mousedown', 500, 400));
    H.win.document.dispatchEvent(mouse('mousemove', 560, 450));
    expect(container.style.left).toBe('160px');
    H.win.dispatchEvent(new H.win.Event('blur'));
    expect(calls.cancel).toEqual([12]);
    expect(container.style.left).toBe('100px');
    expect(container.style.top).toBe('0px');
    H.win.document.dispatchEvent(mouse('mousemove', 700, 450));
    H.win.document.dispatchEvent(mouse('mouseup', 700, 450));
    expect(calls.drop).toHaveLength(0);
    expect(calls.cancel).toEqual([12]);
    expect(calls.dragMove).toHaveLength(1);
    expect(H.ui.getFloatyWindowGeometry(12).x).toBeUndefined();
  });

  it('a blur of an element (a field losing focus) does not end the drag', () => {
    const { hooks, calls } = fakeHooks();
    H.ui.windowSnap = hooks;
    const { bar } = moveRig();
    const input = H.win.document.createElement('input');
    dragHost.appendChild(input);
    bar.dispatchEvent(mouse('mousedown', 500, 400));
    H.win.document.dispatchEvent(mouse('mousemove', 560, 400));
    input.dispatchEvent(new H.win.Event('blur'));
    expect(calls.cancel).toEqual([]);
    H.win.document.dispatchEvent(mouse('mouseup', 560, 400));
    expect(calls.drop).toHaveLength(1);
  });

  it('pointercancel and lostpointercapture end the drag with cancelDrag', () => {
    for (const type of ['pointercancel', 'lostpointercapture']) {
      const { hooks, calls } = fakeHooks();
      H.ui.windowSnap = hooks;
      const { container, bar } = moveRig();
      bar.dispatchEvent(mouse('mousedown', 500, 400));
      H.win.document.dispatchEvent(mouse('mousemove', 560, 400));
      H.win.document.dispatchEvent(new H.win.Event(type, { bubbles: true }));
      expect(calls.cancel, type).toEqual([12]);
      expect(container.style.left, type).toBe('100px');
      H.win.document.dispatchEvent(mouse('mouseup', 560, 400));
      expect(calls.drop, type).toHaveLength(0);
      container.remove();
    }
  });

  it('a window removed mid-drag ends with cancelDrag at the mouseup, with no drop and nothing saved', () => {
    const { hooks, calls } = fakeHooks();
    H.ui.windowSnap = hooks;
    const { container, bar } = moveRig();
    bar.dispatchEvent(mouse('mousedown', 500, 400));
    H.win.document.dispatchEvent(mouse('mousemove', 560, 400));
    container.remove();
    H.win.document.dispatchEvent(mouse('mouseup', 560, 400));
    expect(calls.drop).toHaveLength(0);
    expect(calls.cancel).toEqual([12]);
    expect(H.ui.getFloatyWindowGeometry(12).x).toBeUndefined();
  });

  it('blur after the browser shrank mid-drag leaves the window on the new screen', () => {
    const { hooks, calls } = fakeHooks();
    H.ui.windowSnap = hooks;
    const { container, bar } = moveRig();
    H.ui.indicatorsContainer = container;
    container.style.left = '900px';
    bar.dispatchEvent(mouse('mousedown', 500, 400));
    H.win.document.dispatchEvent(mouse('mousemove', 520, 400));
    H.win.innerWidth = 900;
    H.win.dispatchEvent(new H.win.Event('blur'));
    expect(calls.cancel).toEqual([12]);
    expect(calls.screenResized).toBe(1);
    expect(H.ui.hudLogicalWidth()).toBe(900);
    expect(parseInt(container.style.left, 10)).toBeLessThanOrEqual(900 - 150);
    expect(parseInt(container.style.left, 10)).toBeGreaterThanOrEqual(0);
  });

  it('a window that cannot snap (the examine window, 7) never reaches the hooks', () => {
    const { hooks, calls } = fakeHooks();
    H.ui.windowSnap = hooks;
    const { container, bar } = moveRig(7);
    bar.dispatchEvent(mouse('mousedown', 500, 400));
    H.win.document.dispatchEvent(mouse('mousemove', 560, 400));
    H.win.document.dispatchEvent(mouse('mouseup', 560, 400));
    expect(calls.dragMove).toHaveLength(0);
    expect(calls.drop).toHaveLength(0);
    expect(calls.cancel).toEqual([]);
    expect(container.style.left).toBe('160px');
    expect(H.ui.getFloatyWindowGeometry(7).x).toBe(160);
  });

  it('with no hooks attached a drag behaves as before (moves, persists, no listener left on blur)', () => {
    expect(H.ui.windowSnap).toBeNull();
    const { container, bar } = moveRig();
    bar.dispatchEvent(mouse('mousedown', 500, 400));
    H.win.document.dispatchEvent(mouse('mousemove', 560, 400));
    H.win.dispatchEvent(new H.win.Event('blur'));
    expect(container.style.left).toBe('160px');
    H.win.document.dispatchEvent(mouse('mouseup', 560, 400));
    expect(H.ui.getFloatyWindowGeometry(12).x).toBe(160);
  });

  /** A window resizable by its right edge (a type-9 Resizebar), 100..400 wide, 20..200 tall. */
  function resizeRig(windowId = 14): { container: Any; bar: Any } {
    const doc = H.win.document;
    const container = doc.createElement('div');
    Object.assign(container.style, { position: 'absolute', left: '100px', top: '50px', width: '150px', height: '60px' });
    dragHost.appendChild(container);
    const bar = doc.createElement('div');
    container.appendChild(bar);
    const props = (o: Record<number, number>) => new Map(Object.entries(o).map(([k, v]) => [Number(k), { valueInt: v }]));
    H.ui.wireFloatyWindowBorders({
      handle: {
        elements: new Map([[1, bar]]),
        descs: new Map([
          [ROOT, { properties: props({ 63: 100, 61: 400, 62: 20, 60: 200 }) }],
          [1, { type: 9, properties: new Map([[44, { valueBool: true }]]) }],
        ]),
      },
      container, windowId, rootElId: ROOT, defaultW: 150, defaultH: 60,
    });
    return { container, bar };
  }

  it('resize calls adjustResize on every move and on mouseup, and the adjusted rect is what is persisted', () => {
    const { hooks, calls } = fakeHooks({ adjustResize: (id, r) => { calls.resize.push([id, { ...r }]); return { ...r, x: 107 }; } });
    H.ui.windowSnap = hooks;
    const { container, bar } = resizeRig();
    bar.dispatchEvent(mouse('mousedown', 250, 80));
    H.win.document.dispatchEvent(mouse('mousemove', 270, 80));
    H.win.document.dispatchEvent(mouse('mousemove', 290, 80));
    H.win.document.dispatchEvent(mouse('mouseup', 290, 80));
    expect(calls.resize.map((c) => [c[0], c[1].w])).toEqual([[14, 170], [14, 190], [14, 190]]);
    expect(container.style.left).toBe('107px');
    expect(container.style.width).toBe('190px');
    const g = H.ui.getFloatyWindowGeometry(14);
    expect(g).toMatchObject({ x: 107, w: 190 });
  });

  it('resize with no hooks, or on a window that cannot snap, never calls them', () => {
    const { hooks, calls } = fakeHooks();
    H.ui.windowSnap = hooks;
    const { container, bar } = resizeRig(7);
    bar.dispatchEvent(mouse('mousedown', 250, 80));
    H.win.document.dispatchEvent(mouse('mousemove', 270, 80));
    H.win.document.dispatchEvent(mouse('mouseup', 270, 80));
    expect(calls.resize).toHaveLength(0);
    expect(container.style.width).toBe('170px');
  });

  it('getFloatyWindowGeometry takes x/y from placeFor over a different stored x/y', () => {
    H.ui.persistFloatyWindowGeometry(12, { x: 300, y: 300 });
    expect(H.ui.getFloatyWindowGeometry(12)).toMatchObject({ x: 300, y: 300 });
    const { hooks } = fakeHooks({ placeFor: (id) => (id === 12 ? { x: 10, y: 20 } : null) });
    H.ui.windowSnap = hooks;
    expect(H.ui.getFloatyWindowGeometry(12)).toMatchObject({ x: 10, y: 20 });
    expect(H.ui.getFloatyWindowGeometry(13)).toEqual({});
  });

  it('Review Focus 4: reclamp skips the window under drag, and moves one that is not', async () => {
    const strip = H.win.document.createElement('div');
    Object.assign(strip.style, { position: 'absolute', left: '500px', top: '300px', width: '150px', height: '30px' });
    dragHost.appendChild(strip);
    H.ui.indicatorsContainer = strip;
    let dragging = true;
    const { hooks, calls } = fakeHooks({
      placeFor: (id) => (id === 12 ? { x: 10, y: 20 } : null),
      isDragging: (id) => dragging && id === 12,
    });
    H.ui.windowSnap = hooks;
    H.win.dispatchEvent(new H.win.Event('resize'));
    await new Promise((r) => setTimeout(r, 60));
    expect(calls.screenResized).toBe(1);
    expect([strip.style.left, strip.style.top]).toEqual(['500px', '300px']);
    // Positive control: the same resize does re-place the window once it is not being dragged.
    dragging = false;
    H.win.dispatchEvent(new H.win.Event('resize'));
    await new Promise((r) => setTimeout(r, 60));
    expect([strip.style.left, strip.style.top]).toEqual(['10px', '20px']);
  });

  it('the vitals re-anchor prefers placeFor and skips a vitals window under drag', () => {
    const el = H.win.document.createElement('div');
    Object.assign(el.style, { position: 'absolute', left: '400px', top: '300px', width: '200px', height: '58px' });
    dragHost.appendChild(el);
    H.ui.vitalsContainer = el;
    const vitalsId = H.ui.optionOn('sideBySideVitals') ? 17 : 11;
    let dragging = true;
    H.ui.windowSnap = fakeHooks({
      placeFor: (id) => (id === vitalsId ? { x: 30, y: 40 } : null),
      isDragging: (id) => dragging && id === vitalsId,
    }).hooks;
    H.ui.reanchorVitalsCluster();
    expect([el.style.left, el.style.top]).toEqual(['400px', '300px']);
    dragging = false;
    H.ui.reanchorVitalsCluster();
    expect([el.style.left, el.style.top]).toEqual(['30px', '40px']);
  });

  it('snapWindowRects lists only visible windows, under their ids', () => {
    const doc = H.win.document;
    const mk = (id: string, left: number, top: number, w: number, h: number, display = '') => {
      const el = doc.createElement('div');
      if (id) el.id = id;
      Object.assign(el.style, { position: 'absolute', left: `${left}px`, top: `${top}px`, width: `${w}px`, height: `${h}px`, display });
      dragHost.appendChild(el);
      return el;
    };
    H.ui.indicatorsContainer = mk('', 5, 6, 150, 30);
    H.ui.powerBarContainer = mk('', 7, 8, 100, 25, 'none');
    mk('hud-toolbar-window', 200, 300, 310, 100);
    const rects: Map<number, Rect> = H.ui.snapWindowRects();
    expect(rects.get(12)).toEqual({ x: 5, y: 6, w: 150, h: 30 });
    expect(rects.get(10)).toEqual({ x: 200, y: 300, w: 310, h: 100 });
    expect(rects.has(13)).toBe(false);
    expect(rects.has(14)).toBe(false);
  });

  it('applySnapPositions moves the window and writes the position back to the stored geometry', () => {
    const strip = H.win.document.createElement('div');
    Object.assign(strip.style, { position: 'absolute', left: '5px', top: '6px', width: '150px', height: '30px' });
    dragHost.appendChild(strip);
    H.ui.indicatorsContainer = strip;
    H.ui.applySnapPositions(new Map([[12, { x: 874, y: 0 }]]));
    expect([strip.style.left, strip.style.top]).toEqual(['874px', '0px']);
    expect(H.ui.storedWindowPosition(12)).toEqual({ x: 874, y: 0 });
    expect(H.ui.storedWindowPosition(13)).toBeNull();
  });

  it('applySnapPositions keeps the main chat (8) below the chat tab strip, as the reclamp does; with tabs off it takes y 0', () => {
    const chat = H.win.document.createElement('div');
    Object.assign(chat.style, { position: 'absolute', left: '0px', top: '400px', width: '410px', height: '100px' });
    dragHost.appendChild(chat);
    H.ui.chatContainer = chat;
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    H.ui.chatTabsFlag = true;
    H.ui.applySnapPositions(new Map([[8, { x: 0, y: 0 }]]));
    expect(chat.style.top).toBe(`${CHAT_TAB_STRIP_HEIGHT}px`);
    // DreamWeave: a docked window is placed by its dock; nothing is written to the stored geometry.
    expect(H.ui.storedWindowPosition(8)).toBeNull();
    H.ui.chatTabsFlag = false;
    H.ui.applySnapPositions(new Map([[8, { x: 0, y: 0 }]]));
    expect(chat.style.top).toBe('0px');
    // A snapped bottom-left chat (y = screen - h) is untouched by the clamp.
    H.ui.chatTabsFlag = true;
    H.ui.applySnapPositions(new Map([[8, { x: 0, y: 668 }]]));
    expect(chat.style.top).toBe('668px');
  });

  it('storedWindowPosition ignores the snap overlay, so the controller\'s fallback cannot loop', () => {
    H.ui.persistFloatyWindowGeometry(12, { x: 300, y: 310 });
    H.ui.windowSnap = fakeHooks({ placeFor: () => ({ x: 1, y: 2 }) }).hooks;
    expect(H.ui.storedWindowPosition(12)).toEqual({ x: 300, y: 310 });
  });

  it('hudScreen is the HUD design size', () => {
    expect(H.ui.hudScreen()).toEqual({ w: H.ui.hudLogicalWidth(), h: H.ui.hudLogicalHeight() });
  });

  it('resetSnapWindowGeometry([10]) drops the stored x/y and puts the toolbar at the authored default anchor', () => {
    const el = H.win.document.createElement('div');
    el.id = 'hud-toolbar-window';
    Object.assign(el.style, { position: 'absolute', left: '300px', top: '200px', width: '310px', height: '100px' });
    dragHost.appendChild(el);
    H.ui.persistFloatyWindowGeometry(10, { x: 300, y: 200 });
    expect(H.ui.getFloatyWindowGeometry(10)).toMatchObject({ x: 300, y: 200 });
    H.ui.resetSnapWindowGeometry([10]);
    const g = H.ui.getFloatyWindowGeometry(10);
    expect(g.x).toBeUndefined();
    expect(g.y).toBeUndefined();
    expect([el.style.left, el.style.top, el.style.right, el.style.bottom])
      .toEqual(['', '', TOOLBAR_DEFAULT_ANCHOR.right, TOOLBAR_DEFAULT_ANCHOR.bottom]);
    expect(H.ui.storedWindowPosition(10)).toBeNull();
  });

  it('resetSnapWindowGeometry([13]) puts the power bar at the authored default position', () => {
    const el = H.win.document.createElement('div');
    Object.assign(el.style, { position: 'absolute', left: '300px', top: '200px', width: '610px', height: '25px' });
    dragHost.appendChild(el);
    H.ui.powerBarContainer = el;
    H.ui.persistFloatyWindowGeometry(13, { x: 300, y: 200 });
    H.ui.resetSnapWindowGeometry([13]);
    expect([el.style.left, el.style.top]).toEqual([`${POWERBAR_DEFAULT_POS.x}px`, `${POWERBAR_DEFAULT_POS.y}px`]);
    expect(H.ui.storedWindowPosition(13)).toBeNull();
  });

  /** Counts the geometry writes applySnapPositions makes (each one also dirties the options blob). */
  function spyPersists(): { geometry: number; dirty: number; chat: number[] } {
    const n = { geometry: 0, dirty: 0, chat: [] as number[] };
    const g = H.ui.persistFloatyWindowGeometry.bind(H.ui);
    H.ui.persistFloatyWindowGeometry = (...a: unknown[]) => { n.geometry++; return g(...a); };
    const d = H.ui.markChatOptionsDirty.bind(H.ui);
    H.ui.markChatOptionsDirty = () => { n.dirty++; d(); };
    const c = H.ui.persistFloatyChatState.bind(H.ui);
    H.ui.persistFloatyChatState = (i: number) => { n.chat.push(i); c(i); };
    return n;
  }

  it('applySnapPositions: a call that changes nothing writes nothing (the controller runs it on every browser resize)', () => {
    const strip = H.win.document.createElement('div');
    Object.assign(strip.style, { position: 'absolute', left: '5px', top: '6px', width: '150px', height: '30px' });
    dragHost.appendChild(strip);
    H.ui.indicatorsContainer = strip;
    H.ui.applySnapPositions(new Map([[12, { x: 40, y: 50 }]]));
    const n = spyPersists();
    H.ui.applySnapPositions(new Map([[12, { x: 40, y: 50 }]]));
    expect([n.geometry, n.dirty, n.chat.length]).toEqual([0, 0, 0]);
    expect([strip.style.left, strip.style.top]).toEqual(['40px', '50px']);
  });

  it('applySnapPositions: the square radar persists once for a new position, never for a repeat, and still moves', () => {
    const proto = H.win.HTMLCanvasElement.prototype;
    const realCtx = proto.getContext;
    proto.getContext = () => new Proxy({}, { get: () => () => ({ width: 0 }) });
    try {
      H.ui.showGame();
      expect(H.ui.squareRadar).toBeTruthy();
      const root = H.ui.squareRadar.element;
      expect(root.isConnected).toBe(true);
      const n = spyPersists();
      H.ui.applySnapPositions(new Map([[14, { x: 700, y: 20 }]]));
      expect(n.geometry).toBe(1);
      expect(H.ui.storedWindowPosition(14)).toEqual({ x: 700, y: 20 });
      expect([root.style.left, root.style.top]).toEqual(['700px', '20px']);
      const dirtyAfterFirst = n.dirty;
      H.ui.applySnapPositions(new Map([[14, { x: 700, y: 20 }]]));
      expect(n.geometry).toBe(1);
      expect(n.dirty).toBe(dirtyAfterFirst);
      // The repeat still applies the geometry: a radar knocked elsewhere is put back.
      root.style.left = '5px';
      H.ui.applySnapPositions(new Map([[14, { x: 700, y: 20 }]]));
      expect(root.style.left).toBe('700px');
      expect(n.geometry).toBe(1);
    } finally { proto.getContext = realCtx; }
  });

  it('the DreamWeave Options block has a Reset row that calls resetLayout', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    H.ui.getTexURL = () => null;
    H.ui.layoutRenderer = {
      renderPanel: (_id: number, parent: Any) => {
        const root = H.win.document.createElement('div');
        parent.appendChild(root);
        const els = new Map<number, Any>();
        return {
          root,
          elements: {
            get: (id: number) => { let e = els.get(id); if (!e) { e = H.win.document.createElement('div'); root.appendChild(e); els.set(id, e); } return e; },
            set: () => {},
          },
          setState: () => {}, setText: () => {}, setInteractive: () => {}, setVisible: () => {}, setTexture: () => {}, onClick: () => {}, close: () => { root.remove(); },
        };
      },
      render: stubLayoutRender(H.win.document),
    };
    const { hooks, calls } = fakeHooks();
    H.ui.windowSnap = hooks;
    H.ui.optionsTab = 'config';
    H.ui.renderOptionsPanel();
    const rows = Array.from(H.ui.optionsPanel.querySelectorAll('.option-action-row')) as Any[];
    const row = rows.find((r) => (r.textContent ?? '').includes(UI_LAYOUT_RESET_LABEL) || r.querySelector(`[title="${UI_LAYOUT_RESET_LABEL}"]`));
    expect(row, `rows: ${rows.map((r) => r.textContent).join('|')}`).toBeTruthy();
    row.dispatchEvent(new H.win.Event('click', { bubbles: true }));
    expect(calls.reset).toBe(1);
  });
});

describe('DreamWeave UI snap: floaty chat title drag', () => {
  let H: GameUIFixture;
  beforeEach(async () => {
    H = await mountGameUI({ size: { innerWidth: 1024, innerHeight: 768 } });
    const doc = H.win.document;
    const makeHandle = (parent: Any) => {
      const root = doc.createElement('div');
      parent.appendChild(root);
      const els = new Map<number, Any>();
      const get = (id: number) => {
        let el = els.get(id);
        if (!el) { el = doc.createElement('div'); el.setAttribute('data-element-id', `0x${id.toString(16)}`); root.appendChild(el); els.set(id, el); }
        return el;
      };
      return {
        root, elements: { get, set: () => {} },
        setText: () => {}, setInteractive: () => {}, setVisible: () => {}, setState: () => {},
        setFill: () => {}, setPalette: () => {}, setTexture: () => {},
        setScrollable: () => ({ contentEl: root, setPosition() {}, scrollToBottom() {}, appendContent() {} }),
        close: () => { root.remove(); }, destroy: () => { root.remove(); },
      };
    };
    H.ui.getTexURL = (id: number) => `tex:0x${id.toString(16)}`;
    H.ui.layoutRenderer = {
      render: (_l: number, parent: Any) => makeHandle(parent),
      renderPanel: (_l: number, parent: Any) => makeHandle(parent),
      getTextureDataURLWithAlpha: () => null,
    };
    H.ui.setChatHistoryScope('acct', 'TestChar');
    H.ui.renderHUD();
    H.ui.toggleFloatyChatWindow(1, true);
  });
  afterEach(() => H.teardown());

  const mouse = (type: string, x: number, y: number, extra: Record<string, unknown> = {}): Event =>
    new H.win.MouseEvent(type, { clientX: x, clientY: y, bubbles: true, cancelable: true, ...extra });
  const titleBar = (): Any => H.win.document.querySelector('[data-floaty-chat="1"] [data-element-id="0x10000529"]');
  const panel = (): Any => H.win.document.querySelector('[data-floaty-chat="1"]');

  it('drag: dragMove per move, one drop at mouseup with Alt, its rect applied and persisted under window 2', () => {
    const { hooks, calls } = fakeHooks({ drop: (id, r, alt) => { calls.drop.push([id, { ...r }, alt]); return { x: 300, y: 400, w: r.w, h: r.h }; } });
    H.ui.windowSnap = hooks;
    expect(titleBar()).toBeTruthy();
    titleBar().dispatchEvent(mouse('mousedown', 100, 100));
    H.win.document.dispatchEvent(mouse('mousemove', 140, 160));
    H.win.document.dispatchEvent(mouse('mouseup', 140, 160, { altKey: true }));
    expect(calls.dragMove).toHaveLength(1);
    expect(calls.dragMove[0][0]).toBe(2);
    expect(calls.drop).toHaveLength(1);
    expect(calls.drop[0][2]).toBe(true);
    expect(calls.cancel).toEqual([]);
    expect([panel().style.left, panel().style.top]).toEqual(['300px', '400px']);
    expect(H.ui.serverChatOptions.chatWindows.get(2)).toMatchObject({ x: 300, y: 400 });
  });

  it('drag: blur cancels, restores the position, and the later mouseup drops nothing', () => {
    const { hooks, calls } = fakeHooks();
    H.ui.windowSnap = hooks;
    const x0 = panel().style.left, y0 = panel().style.top;
    titleBar().dispatchEvent(mouse('mousedown', 100, 100));
    H.win.document.dispatchEvent(mouse('mousemove', 140, 160));
    expect(panel().style.left).not.toBe(x0);
    H.win.dispatchEvent(new H.win.Event('blur'));
    H.win.document.dispatchEvent(mouse('mouseup', 140, 160));
    expect(calls.cancel).toEqual([2]);
    expect(calls.drop).toHaveLength(0);
    expect([panel().style.left, panel().style.top]).toEqual([x0, y0]);
  });

  it('drag: blur after the browser shrank mid-drag leaves the chat window on the new screen', () => {
    const { hooks, calls } = fakeHooks();
    H.ui.windowSnap = hooks;
    panel().style.left = '900px';
    titleBar().dispatchEvent(mouse('mousedown', 100, 100));
    H.win.document.dispatchEvent(mouse('mousemove', 120, 100));
    H.win.innerWidth = 900;
    H.win.dispatchEvent(new H.win.Event('blur'));
    expect(calls.cancel).toEqual([2]);
    expect(calls.screenResized).toBe(1);
    const w = parseInt(panel().style.width, 10);
    expect(parseInt(panel().style.left, 10)).toBeLessThanOrEqual(900 - w);
  });

  it('applySnapPositions on a chat window goes through the chat persist path, once, and not again for a repeat', () => {
    const chat: number[] = [];
    const orig = H.ui.persistFloatyChatState.bind(H.ui);
    H.ui.persistFloatyChatState = (i: number) => { chat.push(i); orig(i); };
    H.ui.applySnapPositions(new Map([[2, { x: 300, y: 400 }]]));
    expect(chat).toEqual([1]);
    expect([panel().style.left, panel().style.top]).toEqual(['300px', '400px']);
    expect(H.ui.serverChatOptions.chatWindows.get(2)).toMatchObject({ x: 300, y: 400 });
    expect(H.ui.storedWindowPosition(2)).toEqual({ x: 300, y: 400 });
    H.ui.applySnapPositions(new Map([[2, { x: 300, y: 400 }]]));
    expect(chat).toEqual([1]);
  });

  /** Real controller wired to the real GameUI, main chat bottom-left with window 2 stuck to its top edge. */
  function wireMainChatLayout() {
    const sent: Uint8Array[] = [];
    const wire = wireWindowSnap({ gameUI: H.ui, hudContainer: H.ui.hudContainer, send: (b) => { sent.push(b); }, log: () => {} });
    expect(H.ui.chatContainer).toBeTruthy();
    wire.controller.onLayoutLoaded('{"v":1,"windows":{"8":{"h":"left","v":"bottom","dx":0,"dy":0},"2":{"to":"8","edge":"top","align":"left"}}}');
    return { wire, sent };
  }

  it('I2: growing main chat through its resize border moves the window stuck to its top edge', () => {
    const { wire } = wireMainChatLayout();
    const chat = H.ui.chatContainer;
    const y0 = parseInt(panel().style.top, 10);
    const h0 = H.ui.mainChatRect().h;
    expect(y0).toBe(H.ui.mainChatRect().y - parseInt(panel().style.height, 10));
    const bar = H.win.document.createElement('div');
    chat.appendChild(bar);
    H.ui.wireFloatyWindowBorders({
      handle: {
        elements: new Map([[1, bar]]),
        descs: new Map([
          [ROOT, { properties: new Map([[63, { valueInt: 100 }], [61, { valueInt: 900 }], [62, { valueInt: 50 }], [60, { valueInt: 400 }]]) }],
          [1, { type: 9, properties: new Map([[45, { valueBool: true }]]) }],
        ]),
      },
      container: chat, windowId: 8, rootElId: ROOT, defaultW: 410, defaultH: h0,
    });
    bar.dispatchEvent(mouse('mousedown', 100, 600));
    H.win.document.dispatchEvent(mouse('mousemove', 100, 500));
    H.win.document.dispatchEvent(mouse('mouseup', 100, 500));
    expect(H.ui.mainChatRect().h).toBe(h0 + 100);
    expect(parseInt(panel().style.top, 10)).toBe(y0 - 100);
    wire.teardown();
  });

  it('I2: maximizing and restoring main chat moves the window stuck to it and leaves the stored y as it was', () => {
    const { wire } = wireMainChatLayout();
    const persisted: Array<[number, unknown]> = [];
    const orig = H.ui.persistFloatyWindowGeometry.bind(H.ui);
    H.ui.persistFloatyWindowGeometry = (id: number, st: unknown) => { persisted.push([id, st]); orig(id, st); };
    const y0 = parseInt(panel().style.top, 10);
    const chatY0 = H.ui.mainChatRect().y;
    H.ui.handleMainChatMaximize();
    expect(H.ui.mainChatRect().y).toBeLessThan(chatY0);
    expect(parseInt(panel().style.top, 10)).toBeLessThan(y0);
    H.ui.handleMainChatMaximize();
    expect(H.ui.mainChatRect().y).toBe(chatY0);
    expect(parseInt(panel().style.top, 10)).toBe(y0);
    // main chat's own geometry is written by the existing maximize path only (once per toggle), never by the snap hook
    expect(persisted.filter(([id]) => id === 8)).toHaveLength(2);
    expect(H.ui.storedWindowPosition(8)?.y).toBe(chatY0);
    wire.teardown();
  });

  it('drag: a move that nets to none cancels; with no hooks the drag still moves and persists', () => {
    const { hooks, calls } = fakeHooks();
    H.ui.windowSnap = hooks;
    titleBar().dispatchEvent(mouse('mousedown', 100, 100));
    H.win.document.dispatchEvent(mouse('mousemove', 140, 160));
    H.win.document.dispatchEvent(mouse('mousemove', 100, 100));
    H.win.document.dispatchEvent(mouse('mouseup', 100, 100));
    expect(calls.drop).toHaveLength(0);
    expect(calls.cancel).toEqual([2]);
    H.ui.windowSnap = null;
    const x0 = parseInt(panel().style.left, 10);
    titleBar().dispatchEvent(mouse('mousedown', 100, 100));
    H.win.document.dispatchEvent(mouse('mousemove', 140, 100));
    H.win.document.dispatchEvent(mouse('mouseup', 140, 100));
    expect(parseInt(panel().style.left, 10)).toBe(x0 + 40);
    expect(H.ui.serverChatOptions.chatWindows.get(2)).toMatchObject({ x: x0 + 40 });
  });
});

describe('createSnapGuides', () => {
  let H: GameUIFixture;
  beforeEach(async () => { H = await mountGameUI({ size: { innerWidth: 1024, innerHeight: 768 } }); });
  afterEach(() => H.teardown());

  it('show adds one non-interactive line per guide, and clear removes them', () => {
    const host = H.win.document.createElement('div');
    const g = createSnapGuides(host);
    g.show([{ x: 1021, y: 0, w: 3, h: 768 }]);
    expect(host.children).toHaveLength(1);
    const line = host.children[0] as Any;
    expect(line.style.left).toBe('1021px');
    expect(line.style.width).toBe('3px');
    expect(line.style.pointerEvents).toBe('none');
    expect(line.style.zIndex).toBe(String(ZLayer.TOOLTIP));
    g.show([{ x: 0, y: 0, w: 3, h: 768 }, { x: 0, y: 765, w: 1024, h: 3 }]);
    expect(host.children).toHaveLength(2);
    g.clear();
    expect(host.children).toHaveLength(0);
  });
});

describe('beginSnapDrag', () => {
  it('returns null without hooks or for a window that cannot snap', () => {
    expect(beginSnapDrag(null, 12)).toBeNull();
    expect(beginSnapDrag(fakeHooks().hooks, 7)).toBeNull();
    expect(beginSnapDrag(fakeHooks().hooks, 20)).toBeNull();
  });

  it('ends exactly once: a second end or a cancel after the end reaches no hook', () => {
    const { hooks, calls } = fakeHooks();
    const d = beginSnapDrag(hooks, 14)!;
    d.move({ x: 1, y: 2, w: 3, h: 4 }, false);
    expect(d.end({ x: 1, y: 2, w: 3, h: 4 }, false, true)).toEqual({ x: 1, y: 2, w: 3, h: 4 });
    expect(d.end({ x: 9, y: 9, w: 3, h: 4 }, false, true)).toBeNull();
    d.cancel();
    expect(calls.drop).toHaveLength(1);
    expect(calls.cancel).toEqual([]);
  });
});

describe('SquareRadar hook sites', () => {
  const SCREEN = { w: 1280, h: 800 };
  let H: GameUIFixture;
  let radars: SquareRadar[] = [];
  beforeEach(async () => { H = await mountGameUI({ size: { innerWidth: 1280, innerHeight: 800 } }); });
  afterEach(() => { for (const r of radars) r.dispose(); radars = []; H.teardown(); });

  function build(over: Partial<SquareRadarDeps> = {}) {
    const store = new Map<string, string>();
    const saved: Array<Record<string, number | undefined>> = [];
    const host = H.win.document.createElement('div');
    H.win.document.body.appendChild(host);
    const canvasCtx = new Proxy({}, { get: () => () => ({ width: 0 }) });
    const radar = new SquareRadar(host, {
      storage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); }, clear: () => store.clear(), key: () => null, length: 0 } as Storage,
      loadGeometry: () => ({ x: 1000, y: 50, w: 180 }),
      saveGeometry: (s) => { saved.push({ ...s }); },
      isLocked: () => false, toggleLock: () => {}, onSelect: () => {}, onHover: () => {},
      makeCanvas: (w, h) => ({ width: w, height: h, getContext: () => canvasCtx }) as unknown as HTMLCanvasElement,
      screen: () => SCREEN,
      ...over,
    });
    radars.push(radar);
    return { radar, host, saved };
  }
  const mouse = (type: string, x: number, y: number, extra: Record<string, unknown> = {}): Event =>
    new H.win.MouseEvent(type, { clientX: x, clientY: y, bubbles: true, cancelable: true, ...extra });

  it('exposes its root element', () => {
    const { radar } = build();
    expect(radar.element).toBe(radar.root);
  });

  it('move: dragMove per mousemove, drop once on mouseup, the dropped rect is applied and saved', () => {
    const { hooks, calls } = fakeHooks({ drop: (id, r, alt) => { calls.drop.push([id, { ...r }, alt]); return { x: 1100, y: 0, w: 180, h: 180 }; } });
    const { radar, saved } = build({ snapDrag: () => beginSnapDrag(hooks, 14) });
    radar.moveButton.dispatchEvent(mouse('mousedown', 500, 300));
    H.win.document.dispatchEvent(mouse('mousemove', 480, 310));
    H.win.document.dispatchEvent(mouse('mouseup', 480, 310, { altKey: true }));
    expect(calls.dragMove).toHaveLength(1);
    expect(calls.dragMove[0][0]).toBe(14);
    expect(calls.dragMove[0][1]).toEqual({ x: 980, y: 60, w: 180, h: 180 });
    expect(calls.drop).toHaveLength(1);
    expect(calls.drop[0][2]).toBe(true);
    expect(calls.cancel).toEqual([]);
    expect(radar.root.style.left).toBe('1100px');
    expect(radar.root.style.top).toBe('0px');
    expect(saved[saved.length - 1]).toMatchObject({ x: 1100, y: 0 });
  });

  it('move: a press with no move calls no hook; a move that nets to none cancels', () => {
    const { hooks, calls } = fakeHooks();
    const { radar } = build({ snapDrag: () => beginSnapDrag(hooks, 14) });
    radar.moveButton.dispatchEvent(mouse('mousedown', 500, 300));
    H.win.document.dispatchEvent(mouse('mouseup', 500, 300));
    expect(calls.drop).toHaveLength(0);
    expect(calls.cancel).toEqual([]);
    radar.moveButton.dispatchEvent(mouse('mousedown', 500, 300));
    H.win.document.dispatchEvent(mouse('mousemove', 520, 300));
    H.win.document.dispatchEvent(mouse('mousemove', 500, 300));
    H.win.document.dispatchEvent(mouse('mouseup', 500, 300));
    expect(calls.drop).toHaveLength(0);
    expect(calls.cancel).toEqual([14]);
  });

  it('move: blur and dispose mid-drag cancel the drag, and blur puts the radar back', () => {
    const { hooks, calls } = fakeHooks();
    const { radar } = build({ snapDrag: () => beginSnapDrag(hooks, 14) });
    radar.moveButton.dispatchEvent(mouse('mousedown', 500, 300));
    H.win.document.dispatchEvent(mouse('mousemove', 460, 330));
    expect(radar.root.style.left).toBe('960px');
    H.win.dispatchEvent(new H.win.Event('blur'));
    expect(calls.cancel).toEqual([14]);
    expect(radar.root.style.left).toBe('1000px');
    expect(radar.root.style.top).toBe('50px');
    H.win.document.dispatchEvent(mouse('mouseup', 460, 330));
    expect(calls.drop).toHaveLength(0);
    radar.moveButton.dispatchEvent(mouse('mousedown', 500, 300));
    H.win.document.dispatchEvent(mouse('mousemove', 460, 330));
    radar.dispose();
    expect(calls.cancel).toEqual([14, 14]);
  });

  it('resize: onResize runs on every move and on mouseup, and its rect is saved', () => {
    const seen: Rect[] = [];
    const { radar, saved } = build({ onResize: (r) => { seen.push({ ...r }); return { ...r, x: r.x - 3 }; } });
    radar.grip.dispatchEvent(mouse('mousedown', 500, 300));
    H.win.document.dispatchEvent(mouse('mousemove', 480, 300));
    H.win.document.dispatchEvent(mouse('mouseup', 480, 300));
    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatchObject({ w: 200, h: 200 });
    expect(radar.root.style.left).toBe(`${seen[1].x - 3}px`);
    expect(saved[saved.length - 1]).toMatchObject({ x: seen[1].x - 3, w: 200 });
  });

  it('resize: an onResize that answers null (snapping off) leaves the plain resize untouched', () => {
    const plain = build();
    plain.radar.grip.dispatchEvent(mouse('mousedown', 500, 300));
    H.win.document.dispatchEvent(mouse('mousemove', 480, 300));
    H.win.document.dispatchEvent(mouse('mouseup', 480, 300));
    const off = build({ onResize: () => null });
    off.radar.grip.dispatchEvent(mouse('mousedown', 500, 300));
    H.win.document.dispatchEvent(mouse('mousemove', 480, 300));
    H.win.document.dispatchEvent(mouse('mouseup', 480, 300));
    expect(off.radar.root.style.left).toBe(plain.radar.root.style.left);
    expect(off.radar.root.style.top).toBe(plain.radar.root.style.top);
    expect(off.saved).toEqual(plain.saved);
  });

  it('move: an abort reports onDragAborted so the owner can re-place the radar', () => {
    const { hooks } = fakeHooks();
    let aborted = 0;
    const { radar } = build({ snapDrag: () => beginSnapDrag(hooks, 14), onDragAborted: () => { aborted++; } });
    radar.moveButton.dispatchEvent(mouse('mousedown', 500, 300));
    H.win.document.dispatchEvent(mouse('mousemove', 460, 330));
    H.win.dispatchEvent(new H.win.Event('blur'));
    expect(aborted).toBe(1);
  });

  it('GameUI radar: blur after the browser shrank mid-drag leaves the radar on the new screen', () => {
    const proto = H.win.HTMLCanvasElement.prototype;
    const realCtx = proto.getContext;
    proto.getContext = () => new Proxy({}, { get: () => () => ({ width: 0 }) });
    try {
      const ui: Any = H.ui;
      ui.showGame();
      const radar = ui.squareRadar;
      const { hooks, calls } = fakeHooks();
      ui.windowSnap = hooks;
      ui.persistFloatyWindowGeometry(14, { x: 1100, y: 40, w: 150, h: 150 });
      radar.applyGeometry();
      expect(radar.root.style.left).toBe('1100px');
      radar.moveButton.dispatchEvent(mouse('mousedown', 500, 300));
      H.win.document.dispatchEvent(mouse('mousemove', 480, 300));
      H.win.innerWidth = 900;
      H.win.dispatchEvent(new H.win.Event('blur'));
      expect(calls.cancel).toEqual([14]);
      expect(parseInt(radar.root.style.left, 10)).toBeLessThanOrEqual(900 - 150);
    } finally { proto.getContext = realCtx; }
  });

  it('I3: a radar drag that spans the session end changes nothing in the next session', () => {
    const proto = H.win.HTMLCanvasElement.prototype;
    const realCtx = proto.getContext;
    proto.getContext = () => new Proxy({}, { get: () => () => ({ width: 0 }) });
    try {
      const ui: Any = H.ui;
      ui.showGame();
      const sent: Uint8Array[] = [];
      const wire = wireWindowSnap({ gameUI: ui, hudContainer: ui.hudContainer, send: (b) => { sent.push(b); }, log: () => {} });
      const TOP_RIGHT = '{"v":1,"windows":{"14":{"h":"right","v":"top","dx":0,"dy":0}}}';
      wire.controller.onLayoutLoaded(TOP_RIGHT); // character A
      const radar = ui.squareRadar;
      radar.moveButton.dispatchEvent(mouse('mousedown', 500, 300));
      H.win.document.dispatchEvent(mouse('mousemove', 300, 400));
      wire.teardown(); // the connection drops mid-drag
      H.win.document.dispatchEvent(mouse('mouseup', 300, 400));
      sent.length = 0;
      wire.onPlayerDescription(); // character B
      wire.controller.onLayoutLoaded(TOP_RIGHT);
      const side = radar.side;
      expect(wire.controller.placeFor(14, side, side)).toEqual({ x: ui.hudLogicalWidth() - side, y: 0 });
      const saves = sent.filter((b) => new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(0, true) === 0x44570011);
      expect(saves).toHaveLength(0);
      wire.teardown();
    } finally { proto.getContext = realCtx; }
  });

  it('with none of the snap deps, move and resize behave as before', () => {
    const { radar, saved } = build();
    radar.moveButton.dispatchEvent(mouse('mousedown', 500, 300));
    H.win.document.dispatchEvent(mouse('mousemove', 480, 310));
    H.win.dispatchEvent(new H.win.Event('blur'));
    H.win.document.dispatchEvent(mouse('mouseup', 480, 310));
    expect(radar.root.style.left).toBe('980px');
    expect(saved[saved.length - 1]).toMatchObject({ x: 980, y: 60 });
  });
});
