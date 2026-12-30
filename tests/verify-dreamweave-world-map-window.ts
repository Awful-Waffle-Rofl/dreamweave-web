/**
 * DreamWeave pop-out World Map window (dreamweave/map/WorldMapWindow.ts) on a real happy-dom document: open and
 * close, geometry that persists (localStorage only) and is clamped, the minimum size, town search and centring,
 * layer toggles that persist, search keys that never reach the game keymap, a close that releases the image store
 * and leaves nothing on the document, the "Map unavailable" Retry, and the Ctrl+M keybind (DreamWeave only).
 */
import { rynthWindowsUp } from '../packages/renderer/src/dreamweave/ui/rynthTiers.js';
import { ZLayer } from '../packages/renderer/src/ui/ZIndexRegistry.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DAT_ARRIVAL_COALESCE_MS, noteDatMissResolved } from '../packages/dat-parser/src/streaming/DatMiss.ts';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import { DAT_PINS } from '../packages/renderer/src/dreamweave/files/pins.ts';
import {
  WorldMapWindow, clampWorldMapGeometry, loadWorldMapSaved, resizeFromBottomRight, scaleToSlider, sliderToScale,
  worldMapStorageKey, WORLD_MAP_MIN_H, WORLD_MAP_MIN_W, type WorldMapWindowDeps,
} from '../packages/renderer/src/dreamweave/map/WorldMapWindow.ts';
import { installWorldMap, worldMapHouse, hudDesignScale, worldMapSessionEnd } from '../packages/renderer/src/dreamweave/map/worldMapHost.ts';
import { WorldMapImageStore } from '../packages/renderer/src/dreamweave/map/worldMapImage.ts';
import { imageUrl, pointerUrl, serializeWorldMapPointer, type WorldMapPointer } from '../packages/renderer/src/dreamweave/map/worldMapFormat.ts';
import { coordsToCell } from '../packages/renderer/src/dreamweave/map/mapViewModel.ts';
import { setEdition, resetEdition } from '../packages/renderer/src/dreamweave/edition.ts';
import { MAP_STORE_KEY } from '../packages/renderer/src/dreamweave/map/enhancedMapSetting.ts';
import type { LandscapeMarker } from '../packages/renderer/src/ui/maps/landscapeMapModel.ts';
import { EOR_ERA_ID } from '../packages/renderer/src/era/EraProfiles.ts';
import { dispatchGameAction, type ActionHost } from '../packages/renderer/src/input/ActionDispatch.ts';
import { routeGameKeyDown } from '../packages/renderer/src/input/GameKeyDown.ts';
import { isKeyboardField } from '../packages/renderer/src/input/BrowserDefaults.ts';
import { MapView } from '../packages/renderer/src/dreamweave/map/MapView.ts';
import { WORLD_MAP_ACTION, PINS_PANEL_ACTION, PIN_TARGET_ACTION, worldMapHiddenKeybindActions, pinsHiddenKeybindActions } from '../packages/renderer/src/input/KeybindClientActions.ts';
import { ACT } from '../packages/renderer/src/input/KeybindDefaults.ts';
import { loadEraKeybinds } from '../packages/renderer/src/input/EraKeymaps.ts';
import { GameUI } from '../packages/renderer/src/ui/GameUI.ts';
import * as pinPopover from '../packages/renderer/src/dreamweave/pins/PinPopover.ts';
import { openMapPopover } from '../packages/renderer/src/dreamweave/pins/pinMapView.ts';
import { PIN_CURSOR } from '../packages/renderer/src/dreamweave/pins/pinCursor.ts';
import { cellToScreen } from '../packages/renderer/src/dreamweave/map/mapViewModel.ts';

// The add-pin popover is the host's: here it is a spy, so a test reads the anchor and the place a map click asks for.
vi.mock('../packages/renderer/src/dreamweave/pins/PinPopover.ts', async (orig) => ({ ...(await orig<typeof import('../packages/renderer/src/dreamweave/pins/PinPopover.ts')>()), openPinPopover: vi.fn() }));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const domWindow: any = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
const DOM_GLOBALS = ['window', 'document', 'Event', 'MouseEvent', 'KeyboardEvent', 'HTMLElement'] as const;
const saved: Record<string, unknown> = {};
let prevPath2D: unknown;
beforeAll(() => {
  installDomGlobals(domWindow, DOM_GLOBALS, saved);
  const g = globalThis as Record<string, unknown>;
  prevPath2D = g.Path2D;
  g.Path2D = class { constructor(_d?: string) { /* paths are not drawn here */ } };
});
afterAll(() => {
  restoreDomGlobals(DOM_GLOBALS, saved);
  const g = globalThis as Record<string, unknown>;
  if (prevPath2D === undefined) delete g.Path2D; else g.Path2D = prevPath2D;
});

class MemStorage {
  readonly m = new Map<string, string>();
  getItem(k: string): string | null { return this.m.get(k) ?? null; }
  setItem(k: string, v: string): void { this.m.set(k, v); }
}

const H = (c: string): string => c.repeat(64);
const PINS = { cell: DAT_PINS.cell!.sha256, portal: DAT_PINS.portal!.sha256 };
const POINTER: WorldMapPointer = {
  v: 1, cell: PINS.cell, portal: PINS.portal, bake: 1,
  full: { hash: H('c'), bytes: 3_654_990, size: 4080 },
  overview: { hash: H('d'), bytes: 300_000, size: 1020 },
};
const settle = async (): Promise<void> => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

function makeStore(opts: { pointerOk: () => boolean }) {
  const requested: string[] = [];
  const store = new WorldMapImageStore({
    baseUrl: '', pins: PINS, log: () => undefined, now: () => 0,
    fetchFn: async (url) => {
      requested.push(url);
      let status = 404;
      let body = '';
      if (url === pointerUrl('')) { if (opts.pointerOk()) { status = 200; body = serializeWorldMapPointer(POINTER); } }
      else if (url === imageUrl(POINTER.overview.hash)) { status = 200; body = 'o'.repeat(1020); }
      return { ok: status === 200, status, text: async () => body, blob: async () => new Blob([body]) };
    },
    decode: async (blob) => ({ width: blob.size, close: () => undefined }) as unknown as ImageBitmap,
  });
  return { store, requested };
}

const MARKERS: LandscapeMarker[] = [
  { type: 'Town', name: 'Holtburg', ns: 42.1, ew: 33.6 },
  { type: 'Town', name: 'Hollow Reach', ns: 10, ew: 10 },
  { type: 'Town', name: 'Shoushi', ns: -27.2, ew: 7.7 },
  { type: 'Town', name: 'Hoax Hold 1', ns: 1, ew: 1 },
  { type: 'Town', name: 'Hoax Hold 2', ns: 2, ew: 2 },
  { type: 'Town', name: 'Hoax Hold 3', ns: 3, ew: 3 },
  { type: 'Town', name: 'Hoax Hold 4', ns: 4, ew: 4 },
  { type: 'Outpost', name: 'Hoax Outpost', ns: 5, ew: 5 },
  { type: 'Lifestone', name: 'Holtburg Lifestone', ns: 42, ew: 33 },
  { type: 'Portal', name: 'Hoax Portal', ns: 6, ew: 6 },
  { type: 'Dungeon', name: 'Hoax Dungeon', ns: 7, ew: 7 },
];

/** Net document listeners (type, fn identity, capture flag), so a leak or a flag mismatch shows. */
function watchDocument() {
  const doc = domWindow.document as Document;
  const live = new Map<string, number>();
  const ids = new WeakMap<object, number>();
  let n = 0;
  const key = (type: string, fn: unknown, opts: unknown): string => {
    let id = ids.get(fn as object);
    if (id === undefined) { id = ++n; ids.set(fn as object, id); }
    const cap = typeof opts === 'boolean' ? opts : !!(opts as AddEventListenerOptions | undefined)?.capture;
    return `${type}|${id}|${cap}`;
  };
  const add = doc.addEventListener.bind(doc);
  const rem = doc.removeEventListener.bind(doc);
  doc.addEventListener = ((type: string, fn: EventListener, opts?: unknown) => {
    const k = key(type, fn, opts); live.set(k, (live.get(k) ?? 0) + 1);
    add(type, fn, opts as AddEventListenerOptions);
  }) as typeof doc.addEventListener;
  doc.removeEventListener = ((type: string, fn: EventListener, opts?: unknown) => {
    const k = key(type, fn, opts); live.set(k, (live.get(k) ?? 0) - 1);
    rem(type, fn, opts as AddEventListenerOptions);
  }) as typeof doc.removeEventListener;
  return {
    outstanding: () => [...live.entries()].filter(([, c]) => c > 0).map(([k]) => k),
    restore: () => { doc.addEventListener = add as typeof doc.addEventListener; doc.removeEventListener = rem as typeof doc.removeEventListener; },
  };
}

interface Fixture {
  win: WorldMapWindow; parent: HTMLElement; storage: MemStorage; store: WorldMapImageStore; requested: string[];
  scope: { v: string }; screen: { w: number; h: number }; pointerOk: { v: boolean }; visibility: boolean[];
}

function fixture(over: Partial<WorldMapWindowDeps> = {}, init: { pointerOk?: boolean; storage?: MemStorage; scope?: string } = {}): Fixture {
  const parent = domWindow.document.createElement('div');
  domWindow.document.body.appendChild(parent);
  const storage = init.storage ?? new MemStorage();
  const pointerOk = { v: init.pointerOk ?? true };
  const { store, requested } = makeStore({ pointerOk: () => pointerOk.v });
  const scope = { v: init.scope ?? 'acct:Hero' };
  const screen = { w: 1024, h: 768 };
  const visibility: boolean[] = [];
  const win = new WorldMapWindow({
    parent, storage, scope: () => scope.v, store, screen: () => screen,
    loadMarkers: async () => MARKERS,
    viewDeps: { raf: () => 1, caf: () => undefined, dpr: 1 },
    document: domWindow.document, onVisibility: (o) => visibility.push(o),
    ...over,
  });
  return { win, parent, storage, store, requested, scope, screen, pointerOk, visibility };
}

const q = <T extends Element>(f: Fixture, sel: string): T => f.parent.querySelector(sel) as T;
function mouse(type: string, x: number, y: number, target: EventTarget = domWindow.document): void {
  target.dispatchEvent(new domWindow.MouseEvent(type, { clientX: x, clientY: y, button: 0, bubbles: true, cancelable: true }));
}
function key(target: EventTarget, type: string, code: string, init: Record<string, unknown> = {}): KeyboardEvent {
  const e = new domWindow.KeyboardEvent(type, { code, key: init.key ?? code, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(e);
  return e as KeyboardEvent;
}

let fx: Fixture | null = null;
beforeEach(() => { fx = null; });
afterEach(() => { fx?.win.dispose(); fx?.parent.remove(); resetEdition(); });

describe('open and close', () => {
  it('its own z without Rynth\'s windows, above their layer while they show', () => {
    const f = fx = fixture();
    f.win.open();
    const root = q<HTMLElement>(f, '#hud-world-map');
    const z = (): number => Number(domWindow.getComputedStyle(root).zIndex);
    expect(z()).toBe(13);
    rynthWindowsUp(domWindow.document, true);
    expect(z()).toBeGreaterThan(ZLayer.RYNTH_WINDOWS);
    rynthWindowsUp(domWindow.document, false);
    expect(z()).toBe(13);
  });

  it('opens into the parent, holds one store reference while open, and releases it on close', async () => {
    const f = fx = fixture();
    expect(f.win.isOpen).toBe(false);
    f.win.open();
    expect(f.win.isOpen).toBe(true);
    expect(f.parent.querySelector('#hud-world-map')).not.toBeNull();
    expect(f.store.refCount).toBe(1);
    expect(f.store.listenerCount).toBeGreaterThan(0);
    await settle();
    f.win.toggle();
    expect(f.win.isOpen).toBe(false);
    expect(f.parent.querySelector('#hud-world-map')).toBeNull();
    expect(f.store.refCount).toBe(0);
    expect(f.store.listenerCount).toBe(0);
    expect(f.visibility).toEqual([true, false]);
    f.win.toggle();
    expect(f.store.refCount).toBe(1);
    q<HTMLButtonElement>(f, '[data-world-map-close]').click();
    expect(f.win.isOpen).toBe(false);
    expect(f.store.refCount).toBe(0);
  });

  it('drives the view in the pop-out context and shows the sidebar controls', async () => {
    const f = fx = fixture();
    f.win.open();
    await settle();
    expect(f.win.mapView!.getContext().mode).toBe('popout');
    expect(q(f, '[data-world-map-lock]').textContent).toBe('Lock to my position');
    expect(q(f, '[data-world-map-zoom]')).not.toBeNull();
    expect(f.parent.querySelectorAll('[data-world-map-layer]').length).toBe(4);
    expect(q(f, '[data-world-map-search]')).not.toBeNull();
    expect(q(f, '[data-world-map-cursor]').textContent).toBe('-');
  });
});

describe('geometry', () => {
  it('persists only in localStorage, under dw.worldmap.window:<scope>, after a title-bar move', () => {
    const f = fx = fixture();
    f.storage.setItem(worldMapStorageKey('acct:Hero'), JSON.stringify({ x: 100, y: 80, w: 700, h: 500 }));
    f.win.open();
    expect(f.win.geometry).toEqual({ x: 100, y: 80, w: 700, h: 500 });
    const title = q(f, '[data-world-map-title]');
    mouse('pointerdown', 300, 200, title);
    mouse('pointermove', 360, 230);
    expect(f.win.geometry).toMatchObject({ x: 160, y: 110 });
    mouse('pointerup', 360, 230);
    expect(JSON.parse(f.storage.m.get('dw.worldmap.window:acct:Hero')!)).toMatchObject({ x: 160, y: 110, w: 700, h: 500 });
    expect([...f.storage.m.keys()]).toEqual(['dw.worldmap.window:acct:Hero']);
    f.win.close();
    f.win.open();
    expect(f.win.geometry).toMatchObject({ x: 160, y: 110, w: 700, h: 500 });
  });

  it('is per character: another scope has its own entry', () => {
    const f = fx = fixture();
    f.storage.setItem(worldMapStorageKey('acct:Hero'), JSON.stringify({ x: 100, y: 80, w: 700, h: 500 }));
    f.scope.v = 'acct:Other';
    f.win.open();
    expect(f.win.geometry).toMatchObject({ w: 1024, h: 724 }); // the default size, clamped to the 1024 wide screen
  });

  it('clamps a saved geometry to the viewport, and a drag cannot leave it', () => {
    const f = fx = fixture();
    f.storage.setItem(worldMapStorageKey('acct:Hero'), JSON.stringify({ x: 9000, y: 9000, w: 9000, h: 9000 }));
    f.win.open();
    expect(f.win.geometry).toEqual({ x: 0, y: 0, w: 1024, h: 768 });
    f.win.close();
    f.storage.setItem(worldMapStorageKey('acct:Hero'), JSON.stringify({ x: 500, y: 500, w: 600, h: 400 }));
    f.win.open();
    expect(f.win.geometry).toEqual({ x: 424, y: 368, w: 600, h: 400 });
    mouse('pointerdown', 10, 10, q(f, '[data-world-map-title]'));
    mouse('pointermove', 5000, 5000);
    expect(f.win.geometry).toMatchObject({ x: 424, y: 368 });
    mouse('pointermove', -5000, -5000);
    expect(f.win.geometry).toMatchObject({ x: 0, y: 0 });
    mouse('pointerup', 0, 0);
  });

  it('ignores corrupt storage', () => {
    expect(loadWorldMapSaved({ getItem: () => '{nope' }, 's')).toEqual({});
    expect(loadWorldMapSaved({ getItem: () => '[1]' }, 's')).toEqual({});
    expect(loadWorldMapSaved({ getItem: () => { throw new Error('blocked'); } }, 's')).toEqual({});
    expect(loadWorldMapSaved({ getItem: () => JSON.stringify({ x: 'a', w: 5, layers: { Town: 'no', Portal: false } }) }, 's')).toEqual({ w: 5, layers: { Portal: false } });
  });

  it('holds the minimum size 480x360 on open and while resizing from the bottom-right grip', () => {
    const f = fx = fixture();
    f.storage.setItem(worldMapStorageKey('acct:Hero'), JSON.stringify({ x: 10, y: 10, w: 100, h: 100 }));
    f.win.open();
    expect(f.win.geometry).toMatchObject({ w: WORLD_MAP_MIN_W, h: WORLD_MAP_MIN_H });
    f.win.close();
    f.storage.setItem(worldMapStorageKey('acct:Hero'), JSON.stringify({ x: 10, y: 10, w: 800, h: 600 }));
    f.win.open();
    mouse('pointerdown', 800, 600, q(f, '[data-world-map-grip]'));
    mouse('pointermove', 100, 100);
    expect(f.win.geometry).toEqual({ x: 10, y: 10, w: 480, h: 360 });
    mouse('pointermove', 5000, 5000);
    expect(f.win.geometry).toEqual({ x: 10, y: 10, w: 1014, h: 758 }); // the viewport edge
    mouse('pointerup', 0, 0);
    expect(JSON.parse(f.storage.m.get('dw.worldmap.window:acct:Hero')!)).toMatchObject({ w: 1014, h: 758 });
    // The map area follows the window (sidebar 264 + borders).
    expect(f.win.mapView!.getContext().vp.w).toBeGreaterThan(0);
  });

  it('the pure rules: the viewport wins on a screen smaller than the minimum', () => {
    expect(clampWorldMapGeometry({ w: 100, h: 100 }, 400, 300)).toMatchObject({ w: 400, h: 300, x: 0, y: 0 });
    expect(resizeFromBottomRight({ x: 10, y: 10, w: 600, h: 500 }, -999, -999, 1024, 768)).toEqual({ x: 10, y: 10, w: 480, h: 360 });
    expect(clampWorldMapGeometry({}, 1920, 1080)).toEqual({ x: 398, y: 178, w: 1124, h: 724 });
  });
});

describe('search and centring', () => {
  it('needs 2 characters, shows at most 5 towns, and a hit centres the view', async () => {
    const f = fx = fixture();
    f.win.open();
    await settle();
    const search = q<HTMLInputElement>(f, '[data-world-map-search]');
    const type = (v: string): void => { search.value = v; search.dispatchEvent(new domWindow.Event('input', { bubbles: true })); };
    const hits = (): string[] => [...f.parent.querySelectorAll('[data-world-map-hit]')].map((e) => (e as HTMLElement).dataset.worldMapHit!);
    type('h');
    expect(hits()).toEqual([]);
    type('ho');
    expect(hits().length).toBe(5); // 7 towns match "ho" (Holtburg, Hollow Reach, Shoushi, 4 Hoax Holds); capped at 5
    expect(hits()).toEqual(['Holtburg', 'Hollow Reach', 'Shoushi', 'Hoax Hold 1', 'Hoax Hold 2']);
    type('shou');
    expect(hits()).toEqual(['Shoushi']);
    type('Hoax Outpost'); // only towns are searched
    expect(hits()).toEqual([]);
    type('shou');
    const before = f.win.mapView!.getView();
    (q(f, '[data-world-map-hit]') as HTMLButtonElement).click();
    const v = f.win.mapView!.getView();
    const want = coordsToCell(7.7, -27.2);
    expect(v.cx).toBeCloseTo(want.x, 6);
    expect(v.cy).toBeCloseTo(want.y, 6);
    expect(v.s).toBeGreaterThanOrEqual(2.5);
    expect(v.s).toBeGreaterThan(before.s);
    expect(v.locked).toBe(false);
    expect(search.value).toBe('');
    expect(hits()).toEqual([]);
  });
});

describe('layers and zoom', () => {
  it('layer toggles persist with the geometry and reach the view', async () => {
    const f = fx = fixture();
    f.win.open();
    await settle();
    const view = f.win.mapView!;
    const spy = vi.spyOn(view, 'setMarkers');
    const cb = q<HTMLInputElement>(f, '[data-world-map-layer="Lifestone"]');
    cb.checked = false;
    cb.dispatchEvent(new domWindow.Event('change', { bubbles: true }));
    const sent = spy.mock.calls.at(-1)![0] as readonly LandscapeMarker[];
    expect(sent.some((m) => m.type === 'Lifestone')).toBe(false);
    expect(sent.some((m) => m.type === 'Town')).toBe(true);
    expect(sent.some((m) => m.type === 'Dungeon')).toBe(false);
    expect(JSON.parse(f.storage.m.get('dw.worldmap.window:acct:Hero')!).layers).toEqual({ Town: true, Outpost: true, Lifestone: false, Portal: true });
    f.win.close();
    f.win.open();
    expect(q<HTMLInputElement>(f, '[data-world-map-layer="Lifestone"]').checked).toBe(false);
    expect(f.win.layerState.Lifestone).toBe(false);
    expect(q<HTMLInputElement>(f, '[data-world-map-layer="Town"]').checked).toBe(true);
  });

  it('the slider is bound to the view in both directions', async () => {
    const f = fx = fixture();
    f.win.open();
    await settle();
    const slider = q<HTMLInputElement>(f, '[data-world-map-zoom]');
    slider.value = '100';
    slider.dispatchEvent(new domWindow.Event('input', { bubbles: true }));
    expect(f.win.mapView!.getView().s).toBeCloseTo(8, 6);
    f.win.mapView!.zoomOut();
    expect(Number(slider.value)).toBeLessThan(100);
    expect(scaleToSlider(sliderToScale(37))).toBe(37);
  });

  it('lock follows the player and reads You are at with the nearest town', async () => {
    const f = fx = fixture();
    f.win.setPlayerPose(coordsToCell(33.6, 42.1).x, coordsToCell(33.6, 42.1).y, 0, true); // before open: kept
    f.win.open();
    await settle();
    expect(q(f, '[data-world-map-at]').textContent).toBe('42.1N, 33.6E');
    expect(q(f, '[data-world-map-near]').textContent).toBe('Near Holtburg');
    q<HTMLButtonElement>(f, '[data-world-map-lock]').click();
    expect(f.win.mapView!.getView().locked).toBe(true);
    expect(q(f, '[data-world-map-lock]').textContent).toBe('Locked to you');
    f.win.setPlayerPose(1000, 1000, 0, false); // indoors: blank, no follow
    expect(q(f, '[data-world-map-at]').textContent).toBe('-');
    expect(q(f, '[data-world-map-near]').textContent).toBe('');
  });
});

describe('keyboard isolation of the search field', () => {
  it('typed keys stop at the field (keyup excepted): no game handler sees them, and the router answers "text"', async () => {
    const f = fx = fixture();
    f.win.open();
    await settle();
    const doc = domWindow.document as Document;
    const search = q<HTMLInputElement>(f, '[data-world-map-search]');
    search.focus();
    expect(doc.activeElement).toBe(search);
    const seen: string[] = [];
    const spy = (e: Event): void => { seen.push(e.type); };
    doc.addEventListener('keydown', spy);
    doc.addEventListener('keyup', spy);
    doc.addEventListener('keypress', spy);
    key(search, 'keydown', 'KeyW');
    key(search, 'keypress', 'KeyW');
    key(search, 'keyup', 'KeyW');
    key(search, 'keydown', 'KeyM', { ctrlKey: true });
    doc.removeEventListener('keydown', spy);
    doc.removeEventListener('keyup', spy);
    doc.removeEventListener('keypress', spy);
    // keydown and keypress stop at the field; keyup reaches the document, so a movement key released while the
    // field has focus still ends the run.
    expect(seen).toEqual(['keyup']);
    const dispatched: number[] = [];
    const route = routeGameKeyDown({ code: 'KeyW', repeat: false }, {
      textFocused: () => isKeyboardField(doc.activeElement), automationHotkey: () => false, syncMaps: () => undefined,
      resolve: () => 1, dispatch: (id) => { dispatched.push(id); return true; },
    });
    expect(route).toBe('text');
    expect(dispatched).toEqual([]);
  });

  it('Escape clears, then blurs; a press elsewhere blurs and removes the document listener', async () => {
    const w = watchDocument();
    try {
      const f = fx = fixture();
      f.win.open();
      await settle();
      const doc = domWindow.document as Document;
      const search = q<HTMLInputElement>(f, '[data-world-map-search]');
      search.focus();
      expect(w.outstanding().some((k) => k.startsWith('mousedown|') && k.endsWith('|true'))).toBe(true);
      search.value = 'ho';
      search.dispatchEvent(new domWindow.Event('input', { bubbles: true }));
      key(search, 'keydown', 'Escape', { key: 'Escape' });
      expect(search.value).toBe('');
      expect(doc.activeElement).toBe(search);
      key(search, 'keydown', 'Escape', { key: 'Escape' });
      expect(doc.activeElement).not.toBe(search);
      expect(w.outstanding()).toEqual([]);
      search.focus();
      mouse('mousedown', 5, 5, doc.body);
      expect(doc.activeElement).not.toBe(search);
      expect(w.outstanding()).toEqual([]);
    } finally { w.restore(); }
  });
});

describe('close leaves nothing behind', () => {
  it('mid-drag, mid-search and mid-load: no document listener survives, a late event does nothing, the store is released', async () => {
    const w = watchDocument();
    try {
      const f = fx = fixture();
      f.win.open(); // markers still loading
      mouse('pointerdown', 10, 10, q(f, '[data-world-map-grip]'));
      q<HTMLInputElement>(f, '[data-world-map-search]').focus();
      expect(w.outstanding().length).toBeGreaterThan(0);
      f.win.close();
      expect(w.outstanding()).toEqual([]); // every add was removed with the same type, function and capture flag
      const g = f.win.geometry;
      mouse('pointermove', 900, 900);
      mouse('pointerup', 900, 900);
      expect(f.win.geometry).toEqual(g);
      expect(f.store.refCount).toBe(0);
      expect(f.store.listenerCount).toBe(0);
      await settle(); // the marker load finishing after close must not throw or reopen anything
      expect(f.win.isOpen).toBe(false);
    } finally { w.restore(); }
  });

  it('survives open and close ten times with the count back at zero', async () => {
    const f = fx = fixture();
    for (let i = 0; i < 10; i++) { f.win.open(); await settle(); f.win.close(); }
    expect(f.store.refCount).toBe(0);
    expect(f.store.listenerCount).toBe(0);
  });
});

describe('review fixes: pose, house, close, scale', () => {
  it('opening indoors with a stored indoor pose gives outside=false: no marker, no follow, no lock', async () => {
    const f = fx = fixture();
    const poses: boolean[][] = [];
    const orig = MapView.prototype.setPlayerPose;
    const spy = vi.spyOn(MapView.prototype, 'setPlayerPose').mockImplementation(function (this: MapView, x: number, y: number, h: number, outside: boolean) {
      poses.push([outside]);
      return orig.call(this, x, y, h, outside);
    });
    try {
      f.win.setPlayerPose(1000, 1000, 0.5, false);
      f.win.open();
      await settle();
      expect(poses).toEqual([[false]]);
      expect(q(f, '[data-world-map-at]').textContent).toBe('-');
      q<HTMLButtonElement>(f, '[data-world-map-lock]').click();
      expect(f.win.mapView!.getView().locked).toBe(false); // an indoor pose cannot be locked to
      const before = f.win.mapView!.getView();
      f.win.setPlayerPose(1200, 1200, 0.5, false);
      expect(f.win.mapView!.getView()).toEqual(before); // and the view does not follow it
    } finally { spy.mockRestore(); }
  });

  it('close deactivates the view before disposing it', async () => {
    const f = fx = fixture();
    f.win.open();
    await settle();
    const order: string[] = [];
    const view = f.win.mapView!;
    const a = vi.spyOn(view, 'setActive').mockImplementation((on: boolean) => { order.push(`active:${on}`); });
    const d = vi.spyOn(view, 'dispose').mockImplementation(() => { order.push('dispose'); });
    f.win.close();
    expect(order).toEqual(['active:false', 'dispose']);
    a.mockRestore();
    d.mockRestore();
    view.dispose();
  });

  it('setPlayerPose while closed does no layout, no draw and no DOM work', () => {
    let rafs = 0;
    const f = fx = fixture({ viewDeps: { raf: () => { rafs++; return 1; }, caf: () => undefined, dpr: 1 } });
    const doc = domWindow.document as Document;
    let created = 0;
    const orig = doc.createElement.bind(doc);
    doc.createElement = ((...a: Parameters<typeof orig>) => { created++; return orig(...a); }) as typeof doc.createElement;
    const kids = f.parent.childElementCount;
    try {
      for (let i = 0; i < 50; i++) f.win.setPlayerPose(1000 + i, 1000, 0, true);
    } finally { doc.createElement = orig; }
    expect(created).toBe(0);
    expect(rafs).toBe(0);
    expect(f.parent.childElementCount).toBe(kids);
    expect(f.win.element).toBeNull();
    expect(f.win.mapView).toBeNull();
  });

  it('a null house reaches the MapView while open', async () => {
    const f = fx = fixture();
    f.win.open();
    await settle();
    const spy = vi.spyOn(f.win.mapView!, 'setHouse');
    f.win.setHouse({ cell: { x: 10.5, y: 10.5 }, iconId: 1 });
    f.win.setHouse(null);
    expect(spy.mock.calls.map((c) => c[0])).toEqual([{ cell: { x: 10.5, y: 10.5 }, iconId: 1 }, null]);
    expect(f.win.currentHouse).toBeNull();
  });

  it('a drag at HUD scale 0.5 moves the window by client px / 0.5 design px', () => {
    const f = fx = fixture({ pointerScale: () => ({ x: 0.5, y: 0.5 }) });
    f.storage.setItem(worldMapStorageKey('acct:Hero'), JSON.stringify({ x: 100, y: 100, w: 500, h: 400 }));
    f.win.open();
    mouse('pointerdown', 300, 200, q(f, '[data-world-map-title]'));
    mouse('pointermove', 330, 220);
    expect(f.win.geometry).toMatchObject({ x: 160, y: 140 });
    mouse('pointerup', 330, 220);
    mouse('pointerdown', 400, 400, q(f, '[data-world-map-grip]'));
    mouse('pointermove', 420, 410);
    expect(f.win.geometry).toMatchObject({ w: 540, h: 420 });
    mouse('pointerup', 420, 410);
  });

  it('the house label reaches the MapView', async () => {
    const seen: Array<(() => string) | undefined> = [];
    const f = fx = fixture({ houseLabel: () => 'Your House' });
    f.win.open();
    seen.push((f.win.mapView as unknown as { deps: { houseLabel?: () => string } }).deps.houseLabel);
    expect(seen[0]?.()).toBe('Your House');
  });
});

describe('Map unavailable', () => {
  it('shows the message and Retry, and Retry calls store.retry() and recovers', async () => {
    const f = fx = fixture({}, { pointerOk: false });
    f.win.open();
    await settle();
    expect(f.store.state).toBe('unavailable');
    const box = q<HTMLElement>(f, '[data-world-map-unavailable]');
    expect(box.style.display).toBe('flex');
    expect(box.textContent).toContain('Map unavailable');
    const spy = vi.spyOn(f.store, 'retry');
    f.pointerOk.v = true;
    q<HTMLButtonElement>(f, '[data-world-map-retry]').click();
    expect(spy).toHaveBeenCalledTimes(1);
    await settle();
    expect(f.store.state).toBe('ready');
    expect(box.style.display).toBe('none');
    expect(f.requested.filter((u) => u === pointerUrl('')).length).toBe(2);
  });
});

describe('host glue', () => {
  it('opens only when the enhanced map is active (DreamWeave, EoR, setting on), and closing is always allowed', async () => {
    const store = new MemStorage();
    const mk = (era: string | null) => {
      let toggle: (() => void) | null = null;
      const parent = domWindow.document.createElement('div');
      domWindow.document.body.appendChild(parent);
      const win = installWorldMap({
        parent, storage: store, scope: () => 's', screen: () => ({ w: 1024, h: 768 }), era: () => era,
        textureUrl: () => null, houseLabel: () => 'Your House', register: (fn) => { toggle = fn; },
        viewDeps: { raf: () => 1, caf: () => undefined, dpr: 1 }, document: domWindow.document,
      });
      return { win, toggle: () => toggle!(), parent };
    };
    const savedLs = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', { value: new MemStorage(), configurable: true, writable: true });
    try {
      setEdition({ edition: 'webac', features: { automation: true } });
      const a = mk(EOR_ERA_ID);
      a.toggle();
      expect(a.win.isOpen).toBe(false);
      setEdition({ edition: 'dreamweave', features: { automation: false } });
      const b = mk('ac1999');
      b.toggle();
      expect(b.win.isOpen).toBe(false);
      const c = mk(EOR_ERA_ID);
      c.toggle();
      expect(c.win.isOpen).toBe(true);
      globalThis.localStorage.setItem(MAP_STORE_KEY, JSON.stringify({ v: 1, enabled: false }));
      c.toggle(); // setting off: an open window can still be closed
      expect(c.win.isOpen).toBe(false);
      c.toggle();
      expect(c.win.isOpen).toBe(false);
      for (const x of [a, b, c]) { x.win.dispose(); x.parent.remove(); }
    } finally {
      if (savedLs) Object.defineProperty(globalThis, 'localStorage', savedLs); else delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });

  it('the house icon draws again once its texture arrives (a streamed portal.dat had no URL at the first draw)', async () => {
    const savedLs = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', { value: new MemStorage(), configurable: true, writable: true });
    const parent = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(parent);
    const frames: Array<() => void> = [];
    const canvas = domWindow.document.createElement('canvas') as HTMLCanvasElement;
    (canvas as unknown as { getContext: () => unknown }).getContext = () => new Proxy({}, { get: () => () => undefined, set: () => true });
    const asked: number[] = [];
    let url: string | null = null;
    try {
      setEdition({ edition: 'dreamweave', features: { automation: false } });
      const win = installWorldMap({
        parent, storage: new MemStorage(), scope: () => 's', screen: () => ({ w: 1024, h: 768 }), era: () => EOR_ERA_ID,
        textureUrl: (id) => { asked.push(id); return url; }, houseLabel: () => 'Your House', register: () => undefined,
        viewDeps: {
          raf: (cb) => { frames.push(cb); return frames.length; }, caf: () => undefined, dpr: 1,
          makeCanvas: () => canvas,
        },
        document: domWindow.document,
      });
      win.open();
      win.setHouse({ cell: { x: 10.5, y: 10.5 }, iconId: 0x06004d11 });
      const view = win.mapView!;
      view.setView({ cx: 10.5, cy: 10.5, s: 8, locked: false });
      const at = cellToScreen(view.getContext(), view.getView(), 10.5, 10.5);
      const move = new domWindow.Event('pointermove', { bubbles: true, cancelable: true });
      Object.assign(move, { button: 0, pointerId: 1, clientX: at.x, clientY: at.y });
      canvas.dispatchEvent(move); // hovering the house asks the host for its icon (the draw asks the same way)
      expect(asked).toContain(0x06004d11); // asked, and there was no URL yet
      const spy = vi.spyOn(win, 'setHouse');
      noteDatMissResolved(); // its file arrived
      await new Promise((r) => setTimeout(r, DAT_ARRIVAL_COALESCE_MS + 60));
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0][0]).toEqual({ cell: { x: 10.5, y: 10.5 }, iconId: 0x06004d11 });
      win.dispose();
    } finally {
      parent.remove();
      if (savedLs) Object.defineProperty(globalThis, 'localStorage', savedLs); else delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });

  it('a house maps to its outdoor cell centre in view cells (an apartment or no position to none)', () => {
    expect(worldMapHouse(4, { cell: 0xa9b40019, x: 10, y: 10 })).toBeNull();
    expect(worldMapHouse(1, null)).toBeNull();
    const h = worldMapHouse(1, { cell: 0xa9b40019, x: 10, y: 10 })!;
    expect(h.cell.x % 1).toBe(0.5);
    expect(h.cell.y % 1).toBe(0.5);
    expect(h.iconId).toBe(0x06004d11);
  });

  it('hudDesignScale is GameUI designScale: client px per design px, 1 for an unsized HUD', () => {
    expect(hudDesignScale({ offsetWidth: 800, offsetHeight: 600, getBoundingClientRect: () => ({ width: 400, height: 300 }) as DOMRect })).toEqual({ x: 0.5, y: 0.5 });
    expect(hudDesignScale({ offsetWidth: 0, offsetHeight: 0, getBoundingClientRect: () => ({ width: 0, height: 0 }) as DOMRect })).toEqual({ x: 1, y: 1 });
  });

  it('worldMapSessionEnd closes an open window and clears the house; it is safe on none and on a closed window', async () => {
    worldMapSessionEnd(null);
    const f = fx = fixture();
    f.win.setHouse({ cell: { x: 5.5, y: 5.5 }, iconId: 1 });
    f.win.open();
    await settle();
    const spy = vi.spyOn(f.win.mapView!, 'setHouse');
    worldMapSessionEnd(f.win);
    expect(f.win.isOpen).toBe(false);
    expect(f.parent.querySelector('#hud-world-map')).toBeNull();
    expect(f.store.refCount).toBe(0);
    expect(f.win.currentHouse).toBeNull();
    expect(spy).not.toHaveBeenCalled(); // already closed when the house was cleared: nothing to draw into
    worldMapSessionEnd(f.win);
    f.win.open();
    expect(f.win.currentHouse).toBeNull();
  });

  it('GameUI.toggleWorldMap calls the registered function, and does nothing without one', () => {
    const fn = vi.fn();
    const self = { worldMapToggle: null as (() => void) | null };
    expect(() => GameUI.prototype.toggleWorldMap.call(self as unknown as GameUI)).not.toThrow();
    GameUI.prototype.registerWorldMap.call(self as unknown as GameUI, fn);
    GameUI.prototype.toggleWorldMap.call(self as unknown as GameUI);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe('Ctrl+M keybind', () => {
  it('has its own id, free of the pins and spell research commands, and is hidden outside DreamWeave like the pins ones', () => {
    expect(WORLD_MAP_ACTION).toBe(0x1000f004);
    expect(new Set([WORLD_MAP_ACTION, PINS_PANEL_ACTION, PIN_TARGET_ACTION, 0x1000f001]).size).toBe(4);
    expect(worldMapHiddenKeybindActions(false)).toEqual([WORLD_MAP_ACTION]);
    expect(worldMapHiddenKeybindActions(true)).toEqual([]);
    expect(pinsHiddenKeybindActions(false)).toEqual([PINS_PANEL_ACTION, PIN_TARGET_ACTION]);
  });

  const press = (reg: ReturnType<typeof loadEraKeybinds>, code: string, ctrl: boolean, host: ActionHost) => routeGameKeyDown(
    { code, ctrlKey: ctrl, repeat: false },
    {
      textFocused: () => false, automationHotkey: () => false, syncMaps: () => undefined,
      resolve: (c) => reg.resolveOrBare(c), dispatch: (id) => dispatchGameAction(id, host),
    },
  );
  const hostSpy = () => {
    const calls: string[] = [];
    const host = {
      ui: { toggleWorldMap: () => { calls.push('toggleWorldMap'); } },
      camera: {},
      emoteMotion: () => undefined,
      selectCycle: () => { calls.push('selectCycle'); return 0; },
      selectedId: () => 0,
    } as unknown as ActionHost;
    return { host, calls };
  };

  it('DreamWeave: Ctrl+M toggles the world map and does NOT fall back to Select Next Fellow; bare M still selects', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const reg = loadEraKeybinds('eor', null);
    expect(reg.resolve('Ctrl+KeyM')).toBe(WORLD_MAP_ACTION);
    expect(reg.resolveOrBare('Ctrl+KeyM')).toBe(WORLD_MAP_ACTION);
    expect(reg.resolveOrBare('KeyM')).toBe(ACT.SelectNextFellow);
    const { host, calls } = hostSpy();
    expect(press(reg, 'KeyM', true, host)).toBe('dispatched');
    expect(calls).toEqual(['toggleWorldMap']);
    expect(reg.action(WORLD_MAP_ACTION)!.name).toBe('Show/Hide World Map');
    expect(reg.inputMapOf(WORLD_MAP_ACTION)).toBe(0x10000009);
  });

  it('other editions: no default, so the chord keeps its old meaning', () => {
    setEdition({ edition: 'webac', features: { automation: true } });
    const reg = loadEraKeybinds('eor', null);
    expect(reg.resolve('Ctrl+KeyM')).toBeNull();
    expect(reg.getMappings(WORLD_MAP_ACTION)).toEqual([null, null, null]);
  });

  it('a player with an existing save gets the new default, unless their save already binds Ctrl+M to something co-active', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const old = loadEraKeybinds('eor', null);
    const oldSave = JSON.parse(old.serialize()) as Record<string, unknown>;
    delete oldSave[String(WORLD_MAP_ACTION)];
    const withOldSave = loadEraKeybinds('eor', { getItem: () => JSON.stringify(oldSave), setItem: () => undefined });
    expect(withOldSave.resolve('Ctrl+KeyM')).toBe(WORLD_MAP_ACTION);

    const taken = { ...oldSave, [String(ACT.SelectNextFellow)]: ['Ctrl+KeyM', null, null] };
    const withTaken = loadEraKeybinds('eor', { getItem: () => JSON.stringify(taken), setItem: () => undefined });
    expect(withTaken.resolve('Ctrl+KeyM')).toBe(ACT.SelectNextFellow);
    expect(withTaken.getMappings(WORLD_MAP_ACTION)).toEqual([null, null, null]);
  });
});

describe('world pins on the pop-out map', () => {
  const clickAt = (f: Fixture, x: number, y: number): void => {
    f.win.mapView!.canvas.dispatchEvent(new domWindow.MouseEvent('click', { clientX: x, clientY: y, bubbles: true }));
  };
  const open = vi.mocked(pinPopover.openPinPopover);
  beforeEach(() => { open.mockClear(); });

  it('worldMapWindow_click_opensPopover', async () => {
    const f = fx = fixture({ pinAtCell: (gid, at) => openMapPopover(gid, at) });
    f.win.open();
    await settle();
    const view = f.win.mapView!;
    const cell = coordsToCell(33.6, 42.0);
    view.setView({ cx: cell.x, cy: cell.y, s: 8, locked: false });
    const p = cellToScreen(view.getContext(), view.getView(), cell.x, cell.y);
    clickAt(f, p.x, p.y);
    expect(open).toHaveBeenCalledTimes(1);
    const [anchor, place] = open.mock.calls[0]!;
    expect(anchor).toEqual({ left: p.x - 4, top: p.y - 4, width: 8, height: 8 });
    expect(place.label).toBe('42.0N, 33.6E');
    expect(place.northSouth).toBe(42);
    expect(place.eastWest).toBe(33.6);
  });

  it('worldMapWindow_click_admin_opensPopover', async () => {
    // The window has no teleport: a PSR's click opens the popover like any player's.
    const f = fx = fixture({ pinAtCell: (gid, at) => openMapPopover(gid, at) });
    f.win.open();
    await settle();
    clickAt(f, 300, 200);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('worldMapWindow_click_dragNoPopover', async () => {
    const f = fx = fixture({ pinAtCell: (gid, at) => openMapPopover(gid, at) });
    f.win.open();
    await settle();
    const c = f.win.mapView!.canvas;
    const fire = (type: string, x: number): void => { c.dispatchEvent(new domWindow.MouseEvent(type, { clientX: x, clientY: 200, bubbles: true })); };
    fire('pointerdown', 300); fire('pointermove', 310); fire('pointerup', 310); fire('click', 310);
    expect(open).not.toHaveBeenCalled();
  });

  it('cursor_pin_followsPinsEnabled (pop-out), whatever the teleport permission', async () => {
    const pinsOn = { v: true };
    const f = fx = fixture({ pinCursor: () => pinsOn.v });
    f.win.open();
    await settle();
    const view = f.win.mapView!;
    view.setView({ cx: 1020, cy: 1020, s: 0.34, locked: false }); // the minimum zoom: not zoomed in
    const c = view.canvas;
    c.dispatchEvent(new domWindow.Event('pointerenter'));
    expect(c.style.cursor).toBe(PIN_CURSOR);
    pinsOn.v = false;
    c.dispatchEvent(new domWindow.Event('pointerenter'));
    expect(c.style.cursor).toBe('grab');
  });

  it('cursor_zoomedPopout_showsGrab_unzoomedShowsPin_andClickStillOpens', async () => {
    const f = fx = fixture({ pinCursor: () => true, pinAtCell: (gid, at) => openMapPopover(gid, at) });
    f.win.open();
    await settle();
    const view = f.win.mapView!;
    const c = view.canvas;
    view.setView({ cx: 1020, cy: 1020, s: 0.34, locked: false }); // the minimum zoom: not zoomed in
    c.dispatchEvent(new domWindow.Event('pointerenter'));
    expect(c.style.cursor).toBe(PIN_CURSOR);
    view.setView({ cx: 1020, cy: 1020, s: 8, locked: false });
    c.dispatchEvent(new domWindow.Event('pointerenter'));
    expect(c.style.cursor).toBe('grab');
    const ev = (type: string, x: number): void => { c.dispatchEvent(new domWindow.MouseEvent(type, { clientX: x, clientY: 200, bubbles: true })); };
    ev('pointerdown', 300); ev('pointermove', 310);
    expect(c.style.cursor).toBe('grabbing');
    ev('pointerup', 310);
    expect(c.style.cursor).toBe('grab');
    vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 10_000); // past the drag's own click suppression
    clickAt(f, 300, 300);
    vi.restoreAllMocks();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('closing the window mid-drag does not leave the next open on grabbing', async () => {
    const f = fx = fixture({ pinCursor: () => true });
    f.win.open();
    await settle();
    let view = f.win.mapView!;
    view.setView({ cx: 1020, cy: 1020, s: 8, locked: false });
    const ev = (type: string, x: number): void => { view.canvas.dispatchEvent(new domWindow.MouseEvent(type, { clientX: x, clientY: 200, bubbles: true })); };
    ev('pointerdown', 300); ev('pointermove', 310);
    expect(view.canvas.style.cursor).toBe('grabbing');
    f.win.close();
    f.win.open();
    await settle();
    view = f.win.mapView!;
    view.setView({ cx: 1020, cy: 1020, s: 8, locked: false });
    view.canvas.dispatchEvent(new domWindow.Event('pointerenter'));
    expect(view.canvas.style.cursor).toBe('grab');
  });

  it('draws the host\'s pins at open and takes new ones through setPins', async () => {
    const pin = { cell: coordsToCell(33.6, 42.0), color: '#ff4a4a', label: 'Camp' };
    const f = fx = fixture({ pins: () => [pin] });
    f.win.open();
    await settle();
    const view = f.win.mapView!;
    const seen: Array<string | null> = [];
    view.callbacks.onHover = (t) => seen.push(t);
    view.setView({ cx: pin.cell.x, cy: pin.cell.y, s: 8, locked: false });
    const p = cellToScreen(view.getContext(), view.getView(), pin.cell.x, pin.cell.y);
    view.canvas.dispatchEvent(Object.assign(new domWindow.Event('pointermove'), { clientX: p.x, clientY: p.y }));
    expect(seen).toEqual(['Camp']);
    f.win.setPins([]);
    expect(seen).toEqual(['Camp', null]);
  });
});
