/**
 * DreamWeave world map canvas view and image store (dreamweave/map/MapView.ts, worldMapImage.ts): draws only when
 * dirty and once per frame, pose jitter, wheel capture, click vs drag, the click gid is the view model's, the
 * store's failure states, full-image demand and 60 s release, reference counting, and listener cleanup (tested on
 * a real happy-dom element).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import { DAT_PINS } from '../packages/renderer/src/dreamweave/files/pins.ts';
import { MapView, DRAG_START_PX } from '../packages/renderer/src/dreamweave/map/MapView.ts';
import { FULL_IDLE_MS, WorldMapImageStore } from '../packages/renderer/src/dreamweave/map/worldMapImage.ts';
import { imageUrl, pointerUrl, serializeWorldMapPointer, type WorldMapPointer } from '../packages/renderer/src/dreamweave/map/worldMapFormat.ts';
import { cellToScreen, coordsToCell, screenToGid, type ViewContext } from '../packages/renderer/src/dreamweave/map/mapViewModel.ts';
import type { LandscapeMarker } from '../packages/renderer/src/ui/maps/landscapeMapModel.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const domWindow: any = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
const DOM_GLOBALS = ['window', 'document', 'Event', 'MouseEvent', 'HTMLElement'] as const;
const saved: Record<string, unknown> = {};
let hadPath2D = true;
beforeAll(() => {
  installDomGlobals(domWindow, DOM_GLOBALS, saved);
  hadPath2D = typeof (globalThis as Record<string, unknown>).Path2D !== 'undefined';
  if (!hadPath2D) (globalThis as Record<string, unknown>).Path2D = class { constructor(public d?: string) {} };
});
afterAll(() => {
  restoreDomGlobals(DOM_GLOBALS, saved);
  if (!hadPath2D) delete (globalThis as Record<string, unknown>).Path2D;
});

const H = (c: string): string => c.repeat(64);
const PINS = { cell: DAT_PINS.cell!.sha256, portal: DAT_PINS.portal!.sha256 };
const POINTER: WorldMapPointer = {
  v: 1, cell: PINS.cell, portal: PINS.portal, bake: 1,
  full: { hash: H('c'), bytes: 3_654_990, size: 4080 },
  overview: { hash: H('d'), bytes: 300_000, size: 1020 },
};
const POINTER_JSON = serializeWorldMapPointer(POINTER);
const settle = async (): Promise<void> => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

interface FakeBitmap { tag: string; close: ReturnType<typeof vi.fn> }
function makeStore(routes: Record<string, () => { status: number; body?: string }> = {}) {
  const requested: string[] = [];
  const bitmaps: FakeBitmap[] = [];
  const all: Record<string, () => { status: number; body?: string }> = {
    [pointerUrl('')]: () => ({ status: 200, body: POINTER_JSON }),
    [imageUrl(POINTER.overview.hash)]: () => ({ status: 200, body: 'ov' }),
    [imageUrl(POINTER.full.hash)]: () => ({ status: 200, body: 'fu' }),
    ...routes,
  };
  const store = new WorldMapImageStore({
    baseUrl: '',
    pins: PINS,
    log: () => undefined,
    fetchFn: async (url) => {
      requested.push(url);
      const r = (all[url] ?? (() => ({ status: 404 })))();
      return { ok: r.status >= 200 && r.status < 300, status: r.status, text: async () => r.body ?? '', blob: async () => new Blob([r.body ?? '']) };
    },
    decode: async (blob) => {
      const b: FakeBitmap = { tag: String(blob.size), close: vi.fn() };
      bitmaps.push(b);
      return b as unknown as ImageBitmap;
    },
  });
  return { store, requested, bitmaps, imageReqs: () => requested.filter((u) => u.endsWith('.jpg')) };
}

describe('WorldMapImageStore', () => {
  it('loads the overview first and not the full image', async () => {
    const { store, imageReqs } = makeStore();
    store.acquire();
    expect(store.state).toBe('loading');
    await settle();
    expect(store.state).toBe('ready');
    expect(imageReqs()).toEqual([imageUrl(POINTER.overview.hash)]);
    expect(store.bitmapFor('full')).toBe(store.bitmapFor('overview'));
  });

  it('goes unavailable on a 404 pointer, without throwing', async () => {
    const { store } = makeStore({ [pointerUrl('')]: () => ({ status: 404 }) });
    store.acquire();
    await settle();
    expect(store.state).toBe('unavailable');
    expect(store.reason).toContain('404');
    expect(store.bitmapFor('overview')).toBeNull();
  });

  it('goes unavailable on bad JSON', async () => {
    const { store } = makeStore({ [pointerUrl('')]: () => ({ status: 200, body: '{nope' }) });
    store.acquire();
    await settle();
    expect(store.state).toBe('unavailable');
    expect(store.reason).toContain('not JSON');
  });

  it('goes unavailable on a pin mismatch', async () => {
    const other = serializeWorldMapPointer({ ...POINTER, cell: H('9') });
    const { store, imageReqs } = makeStore({ [pointerUrl('')]: () => ({ status: 200, body: other }) });
    store.acquire();
    await settle();
    expect(store.state).toBe('unavailable');
    expect(store.reason).toContain('cell.dat');
    expect(imageReqs()).toEqual([]);
  });

  it('goes unavailable on a decode error and on a missing overview image', async () => {
    const miss = makeStore({ [imageUrl(POINTER.overview.hash)]: () => ({ status: 404 }) });
    miss.store.acquire();
    await settle();
    expect(miss.store.state).toBe('unavailable');

    const bad = new WorldMapImageStore({
      pins: PINS, log: () => undefined,
      fetchFn: async (url) => ({ ok: true, status: 200, text: async () => POINTER_JSON, blob: async () => new Blob([url]) }),
      decode: async () => { throw new Error('decode boom'); },
    });
    bad.acquire();
    await settle();
    expect(bad.state).toBe('unavailable');
    expect(bad.reason).toContain('decode boom');
  });

  it('requests the full image only when a view needs it, and keeps listeners informed', async () => {
    const { store, imageReqs } = makeStore();
    let changes = 0;
    store.onChange(() => { changes++; });
    store.acquire();
    await settle();
    const owner = {};
    store.setNeedsFull(owner, false);
    await settle();
    expect(imageReqs()).toHaveLength(1);
    const before = changes;
    store.setNeedsFull(owner, true);
    await settle();
    expect(imageReqs()).toEqual([imageUrl(POINTER.overview.hash), imageUrl(POINTER.full.hash)]);
    expect(store.hasFull()).toBe(true);
    expect(changes).toBeGreaterThan(before);
    store.setNeedsFull(owner, true); // no second fetch
    await settle();
    expect(imageReqs()).toHaveLength(2);
  });

  describe('full image release', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('closes the full bitmap after 60 s with no need, and not before', async () => {
      const { store, bitmaps } = makeStore();
      store.acquire();
      await settle();
      const owner = {};
      store.setNeedsFull(owner, true);
      await settle();
      const full = bitmaps[1]!;
      store.setNeedsFull(owner, false);
      await vi.advanceTimersByTimeAsync(FULL_IDLE_MS - 1);
      expect(full.close).not.toHaveBeenCalled();
      expect(store.hasFull()).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(full.close).toHaveBeenCalledTimes(1);
      expect(store.hasFull()).toBe(false);
      expect(store.state).toBe('ready');
      expect(bitmaps[0]!.close).not.toHaveBeenCalled();
    });

    it('a need arriving inside the window cancels the release', async () => {
      const { store, bitmaps } = makeStore();
      store.acquire();
      await settle();
      const owner = {};
      store.setNeedsFull(owner, true);
      await settle();
      store.setNeedsFull(owner, false);
      await vi.advanceTimersByTimeAsync(FULL_IDLE_MS - 1000);
      store.setNeedsFull(owner, true);
      await vi.advanceTimersByTimeAsync(FULL_IDLE_MS * 2);
      expect(bitmaps[1]!.close).not.toHaveBeenCalled();
      expect(store.hasFull()).toBe(true);
    });
  });

  it('counts acquire and release; the last release closes everything and returns to idle', async () => {
    const { store, bitmaps } = makeStore();
    store.acquire();
    store.acquire();
    await settle();
    expect(store.refCount).toBe(2);
    store.release();
    expect(store.refCount).toBe(1);
    expect(store.state).toBe('ready');
    expect(bitmaps[0]!.close).not.toHaveBeenCalled();
    store.release();
    expect(store.refCount).toBe(0);
    expect(store.state).toBe('idle');
    expect(bitmaps[0]!.close).toHaveBeenCalledTimes(1);
    store.release(); // an extra release is harmless
    expect(store.refCount).toBe(0);
  });

  it('a release during a load discards the late image', async () => {
    const { store, bitmaps } = makeStore();
    store.acquire();
    store.release();
    await settle();
    expect(store.state).toBe('idle');
    expect(store.bitmapFor('overview')).toBeNull();
    for (const b of bitmaps) expect(b.close).toHaveBeenCalled();
  });
});

// ---- MapView ----

const MARKERS: LandscapeMarker[] = [
  { type: 'Town', name: 'Holtburg', ns: 42.0, ew: 33.6 },
  { type: 'Outpost', name: 'Fort Test', ns: 40.0, ew: 30.0 },
];
const POPOUT: ViewContext = { mode: 'popout', vp: { w: 900, h: 600 } };

function fakeGfx() {
  const calls: string[] = [];
  const g = new Proxy({} as Record<string, unknown>, {
    get: (t, k: string) => (k in t ? t[k] : (...a: unknown[]) => { calls.push(`${k}`); void a; }),
    set: (t, k: string, v) => { t[k] = v; return true; },
  });
  return { g, calls };
}

function rig(ctx: ViewContext = POPOUT, stateOf: 'ready' | 'idle' = 'ready') {
  const { store } = makeStore();
  const gfx = fakeGfx();
  const canvas = domWindow.document.createElement('canvas') as HTMLCanvasElement;
  (canvas as unknown as { getContext: () => unknown }).getContext = () => gfx.g;
  const queue: Array<() => void> = [];
  let clock = 0;
  const view = new MapView(ctx, {
    store, markers: MARKERS, dpr: 1,
    makeCanvas: () => canvas,
    now: () => clock,
    raf: (cb) => { queue.push(cb); return queue.length; },
    caf: () => { queue.length = 0; },
  });
  const flush = (): void => { const q = queue.splice(0); for (const cb of q) cb(); };
  void stateOf;
  return { view, canvas, store, gfx, queue, flush, setClock: (t: number) => { clock = t; } };
}

function fire(canvas: HTMLCanvasElement, type: string, props: Record<string, unknown> = {}): Event {
  const e = new domWindow.Event(type, { bubbles: true, cancelable: true }) as Event;
  Object.assign(e, { button: 0, pointerId: 1, ...props });
  canvas.dispatchEvent(e);
  return e;
}
const move = (c: HTMLCanvasElement, x: number, y: number) => fire(c, 'pointermove', { clientX: x, clientY: y });
const down = (c: HTMLCanvasElement, x: number, y: number) => fire(c, 'pointerdown', { clientX: x, clientY: y });
const up = (c: HTMLCanvasElement, x: number, y: number) => fire(c, 'pointerup', { clientX: x, clientY: y });
const click = (c: HTMLCanvasElement, x: number, y: number) => fire(c, 'click', { clientX: x, clientY: y });

describe('MapView drawing cadence', () => {
  it('draws nothing across 100 idle frames', () => {
    const { view, flush } = rig();
    flush();
    const n = view.drawCount;
    expect(n).toBe(1);
    for (let i = 0; i < 100; i++) flush();
    expect(view.drawCount).toBe(n);
  });

  it('draws exactly once for a burst of changes', () => {
    const { view, flush, queue } = rig();
    flush();
    const n = view.drawCount;
    view.zoomIn(); view.zoomOut(); view.zoomIn();
    view.setPlayerPose(1000, 1000, 1, true);
    view.setHouse(null);
    view.resize(800, 500);
    expect(queue.length).toBe(1);
    flush();
    expect(view.drawCount).toBe(n + 1);
    flush();
    expect(view.drawCount).toBe(n + 1);
  });

  it('an image landing from the store redraws once', async () => {
    const { view, flush, store } = rig();
    flush();
    const n = view.drawCount;
    await settle();
    flush();
    expect(store.state).toBe('ready');
    expect(view.drawCount).toBe(n + 1);
  });

  it('pose jitter below 0.5 px and 1 degree draws nothing; more draws once', () => {
    const { view, flush } = rig();
    view.setView({ cx: 1000, cy: 1000, s: 2, locked: false });
    view.setPlayerPose(1000, 1000, 0, true);
    flush();
    const n = view.drawCount;
    view.setPlayerPose(1000.1, 1000.1, 0.005, true); // 0.28 px, 0.29 deg
    flush();
    expect(view.drawCount).toBe(n);
    // repeated sub-threshold nudges must not drift past the threshold unseen: compared with the accepted pose
    view.setPlayerPose(1000.2, 1000, 0.01, true); // 0.4 px from the accepted pose
    flush();
    expect(view.drawCount).toBe(n);
    view.setPlayerPose(1000.3, 1000, 0, true); // 0.6 px
    flush();
    expect(view.drawCount).toBe(n + 1);
    view.setPlayerPose(1000.3, 1000, (1.5 * Math.PI) / 180, true); // 1.5 degrees
    flush();
    expect(view.drawCount).toBe(n + 2);
    view.setPlayerPose(1000.3, 1000, (1.5 * Math.PI) / 180, false); // went indoors
    flush();
    expect(view.drawCount).toBe(n + 3);
  });

  it('indoors: follow is suspended and locking is refused', () => {
    const { view, flush } = rig();
    view.setView({ cx: 1000, cy: 1000, s: 2, locked: false });
    view.setPlayerPose(1000, 1000, 0, true);
    view.toggleLock();
    expect(view.getView().locked).toBe(true);
    view.setPlayerPose(1100, 1000, 0, true);
    expect(view.getView().cx).toBe(1100);
    view.setPlayerPose(1300, 1000, 0, false);
    expect(view.getView().cx).toBe(1100);
    flush();
    view.toggleLock(); // unlock works
    expect(view.getView().locked).toBe(false);
    view.toggleLock(); // lock refused indoors
    expect(view.getView().locked).toBe(false);
  });

  it('draws the image and a player only outdoors', () => {
    const { view, flush, gfx, store } = rig();
    void store;
    view.setPlayerPose(1000, 1000, 0, true);
    flush();
    expect(gfx.calls).toContain('rotate'); // the pop-out's heading arrow
    gfx.calls.length = 0;
    view.setPlayerPose(1000, 1000, 0, false);
    flush();
    expect(gfx.calls).not.toContain('rotate');
  });
});

describe('MapView input', () => {
  it('cancels the wheel so the camera does not zoom, and zooms the map', () => {
    const { view, canvas } = rig();
    const s0 = view.getView().s;
    const e = fire(canvas, 'wheel', { deltaX: 0, deltaY: -100, deltaMode: 0, wheelDeltaY: 120, clientX: 450, clientY: 300 });
    expect(e.defaultPrevented).toBe(true);
    expect(view.getView().s).toBeGreaterThan(s0);
    const down1 = fire(canvas, 'wheel', { deltaX: 0, deltaY: 100, deltaMode: 0, wheelDeltaY: -120, clientX: 450, clientY: 300 });
    expect(down1.defaultPrevented).toBe(true);
    expect(view.getView().s).toBeCloseTo(s0, 9);
  });

  it('a 2 px move is still a click and its gid is the view model\'s', () => {
    const { view, canvas } = rig();
    const clicks: Array<number | null> = [];
    view.callbacks.onClickCell = (g) => clicks.push(g);
    down(canvas, 300, 200); move(canvas, 302, 200); up(canvas, 302, 200); click(canvas, 302, 200);
    expect(clicks).toHaveLength(1);
    expect(clicks[0]).not.toBeNull();
    expect(clicks[0]).toBe(screenToGid(POPOUT, view.getView(), 302, 200));
  });

  it('a 4 px drag pans, suppresses the following click, and the next click works', () => {
    const { view, canvas, setClock } = rig();
    expect(DRAG_START_PX).toBe(3);
    const clicks: Array<number | null> = [];
    const views: number[] = [];
    view.callbacks.onClickCell = (g) => clicks.push(g);
    view.callbacks.onViewChange = (v) => views.push(v.cx);
    const cx0 = view.getView().cx;
    down(canvas, 300, 200); move(canvas, 304, 200); up(canvas, 304, 200); click(canvas, 304, 200);
    expect(clicks).toHaveLength(0);
    expect(view.getView().cx).toBeLessThan(cx0); // dragged right: the map follows the pointer
    expect(views.length).toBeGreaterThan(0);
    setClock(1000);
    click(canvas, 304, 200);
    expect(clicks).toHaveLength(1);
  });

  it('reports hover text: a town by name, others with their kind, null off a marker', () => {
    const { view, canvas, flush } = rig();
    const town = coordsToCell(33.6, 42.0);
    const post = coordsToCell(30.0, 40.0);
    view.setView({ cx: (town.x + post.x) / 2, cy: (town.y + post.y) / 2, s: 8, locked: false });
    flush();
    const texts: Array<string | null> = [];
    view.callbacks.onHover = (t) => texts.push(t);
    const tp = cellToScreen(POPOUT, view.getView(), town.x, town.y);
    const op = cellToScreen(POPOUT, view.getView(), post.x, post.y);
    move(canvas, tp.x, tp.y);
    move(canvas, tp.x, tp.y); // unchanged: no repeat
    move(canvas, op.x, op.y);
    move(canvas, 5, 5);
    expect(texts).toEqual(['Holtburg', 'Fort Test (Outpost)', null]);
  });

  it('the panel rescales through rescalePanel on resize, keeping z', () => {
    const panel: ViewContext = { mode: 'panel', vp: { w: 284, h: 352 }, mapW: 284 };
    const { view } = rig(panel);
    view.zoomIn(); view.zoomIn(); view.zoomIn();
    const z0 = view.getView().s / (284 / 2040);
    view.resize(400, 400);
    expect(view.getView().s / (400 / 2040)).toBeCloseTo(z0, 9);
  });
});

describe('MapView dispose', () => {
  it('removes every listener it added, with the capture flag it added them with', () => {
    const { view, canvas, flush } = rig();
    const added: Array<[string, unknown]> = [];
    const removed: Array<[string, unknown]> = [];
    // The listeners were attached at construction: observe the removals, and check behaviour after.
    const origRemove = canvas.removeEventListener.bind(canvas);
    (canvas as unknown as { removeEventListener: unknown }).removeEventListener = (t: string, f: EventListener, o?: unknown) => {
      removed.push([t, o]);
      origRemove(t, f, o as boolean);
    };
    void added;
    const clicks: Array<number | null> = [];
    view.callbacks.onClickCell = (g) => clicks.push(g);
    click(canvas, 100, 100);
    expect(clicks).toHaveLength(1);
    flush();
    view.dispose();
    const wheel = removed.find(([t]) => t === 'wheel');
    expect(wheel).toBeDefined();
    expect((wheel![1] as { passive?: boolean }).passive).toBe(false);
    expect(removed.map(([t]) => t).sort()).toEqual(['click', 'pointercancel', 'pointerdown', 'pointerleave', 'pointermove', 'pointerup', 'wheel']);
    const e = fire(canvas, 'wheel', { deltaX: 0, deltaY: -100, deltaMode: 0, wheelDeltaY: 120, clientX: 1, clientY: 1 });
    expect(e.defaultPrevented).toBe(false);
    click(canvas, 100, 100);
    down(canvas, 1, 1); move(canvas, 50, 50);
    expect(clicks).toHaveLength(1);
    expect(view.getView().cx).toBe(1020);
  });

  it('releases the store and stops drawing', async () => {
    const { view, store, flush } = rig();
    expect(store.refCount).toBe(1);
    view.zoomIn();
    view.dispose();
    expect(store.refCount).toBe(0);
    flush();
    const n = view.drawCount;
    view.zoomIn();
    view.setPlayerPose(5, 5, 0, true);
    flush();
    expect(view.drawCount).toBe(n);
    view.dispose(); // idempotent
    expect(store.refCount).toBe(0);
  });
});

describe('MapView full image demand', () => {
  it('asks the store for the full image only when imageLevel needs it', async () => {
    const { view, store, flush } = rig();
    const seen: boolean[] = [];
    const orig = store.setNeedsFull.bind(store);
    store.setNeedsFull = (o, n) => { seen.push(n); orig(o, n); };
    view.setView({ cx: 1000, cy: 1000, s: 0.4, locked: false }); // 0.4 * dpr 1 <= 0.5: overview
    flush();
    view.setView({ cx: 1000, cy: 1000, s: 2, locked: false });
    flush();
    expect(seen).toEqual([false, true]);
    await settle();
    expect(store.hasFull()).toBe(true);
    view.dispose();
  });
});
