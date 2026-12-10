/**
 * DreamWeave world map canvas view and image store (dreamweave/map/MapView.ts, worldMapImage.ts): draws only when
 * dirty and once per frame, pose jitter, wheel capture, click vs drag, the click gid is the view model's, the
 * store's failure states, full-image demand and 60 s release, reference counting, and listener cleanup (tested on
 * a real happy-dom element).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import { DAT_PINS } from '../packages/renderer/src/dreamweave/files/pins.ts';
import { MapView, DRAG_START_PX, TOWN_SPRITE_PATHS, type MapViewDeps } from '../packages/renderer/src/dreamweave/map/MapView.ts';
import { FULL_IDLE_MS, KEEP_ALIVE_MS, RETRY_MIN_MS, WorldMapImageStore } from '../packages/renderer/src/dreamweave/map/worldMapImage.ts';
import { imageUrl, pointerUrl, serializeWorldMapPointer, type WorldMapPointer } from '../packages/renderer/src/dreamweave/map/worldMapFormat.ts';
import { cellToScreen, coordsToCell, screenToGid, type ViewContext } from '../packages/renderer/src/dreamweave/map/mapViewModel.ts';
import type { LandscapeMarker } from '../packages/renderer/src/ui/maps/landscapeMapModel.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const domWindow: any = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
const DOM_GLOBALS = ['window', 'document', 'Event', 'MouseEvent', 'HTMLElement'] as const;
const saved: Record<string, unknown> = {};
const path2dBuilt: Array<string | undefined> = [];
let prevPath2D: unknown;
beforeAll(() => {
  installDomGlobals(domWindow, DOM_GLOBALS, saved);
  const g = globalThis as Record<string, unknown>;
  prevPath2D = g.Path2D;
  g.Path2D = class { constructor(d?: string) { path2dBuilt.push(d); } };
});
afterAll(() => {
  restoreDomGlobals(DOM_GLOBALS, saved);
  const g = globalThis as Record<string, unknown>;
  if (prevPath2D === undefined) delete g.Path2D; else g.Path2D = prevPath2D;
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

interface FakeBitmap { width: number; close: ReturnType<typeof vi.fn> }
const OV_BODY = 'o'.repeat(1020);
const FULL_BODY = 'f'.repeat(4080);
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}
function makeStore(routes: Record<string, () => { status: number; body?: string }> = {}, gates: Record<string, Promise<void>> = {}, clock: { t: number } = { t: 0 }) {
  const requested: string[] = [];
  const inits: Array<{ url: string; signal?: AbortSignal }> = [];
  const bitmaps: FakeBitmap[] = [];
  const all: Record<string, () => { status: number; body?: string }> = {
    [pointerUrl('')]: () => ({ status: 200, body: POINTER_JSON }),
    [imageUrl(POINTER.overview.hash)]: () => ({ status: 200, body: OV_BODY }),
    [imageUrl(POINTER.full.hash)]: () => ({ status: 200, body: FULL_BODY }),
    ...routes,
  };
  const store = new WorldMapImageStore({
    baseUrl: '',
    pins: PINS,
    log: () => undefined,
    now: () => clock.t,
    fetchFn: async (url, init) => {
      requested.push(url);
      inits.push({ url, signal: init?.signal });
      const gate = gates[url] as Promise<void> | undefined;
      if (gate) await gate;
      const r = (all[url] ?? (() => ({ status: 404 })))();
      return { ok: r.status >= 200 && r.status < 300, status: r.status, text: async () => r.body ?? '', blob: async () => new Blob([r.body ?? '']) };
    },
    decode: async (blob) => {
      const b: FakeBitmap = { width: blob.size, close: vi.fn() };
      bitmaps.push(b);
      return b as unknown as ImageBitmap;
    },
  });
  return { store, requested, inits, bitmaps, imageReqs: () => requested.filter((u) => u.endsWith('.jpg')) };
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

  it('counts acquire and release; the last release closes everything after KEEP_ALIVE_MS and returns to idle', async () => {
    vi.useFakeTimers();
    try {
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
    expect(store.state).toBe('ready');
    expect(bitmaps[0]!.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(KEEP_ALIVE_MS);
    expect(store.state).toBe('idle');
    expect(bitmaps[0]!.close).toHaveBeenCalledTimes(1);
    store.release(); // an extra release is harmless
    expect(store.refCount).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('a release during a load keeps the late image until keep-alive ends, then discards it', async () => {
    vi.useFakeTimers();
    try {
    const { store, bitmaps } = makeStore();
    store.acquire();
    store.release();
    await settle();
    expect(store.state).toBe('ready');
    vi.advanceTimersByTime(KEEP_ALIVE_MS);
    expect(store.state).toBe('idle');
    expect(store.bitmapFor('overview')).toBeNull();
    for (const b of bitmaps) expect(b.close).toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
});

describe('WorldMapImageStore lifecycle', () => {
  it('an overview that lands during keep-alive lands normally, and is closed when the timer fires', async () => {
    vi.useFakeTimers();
    try {
      const gate = deferred();
      const { store, bitmaps } = makeStore({}, { [imageUrl(POINTER.overview.hash)]: gate.promise });
      store.acquire();
      await settle();
      store.release();
      gate.resolve();
      await settle();
      expect(bitmaps).toHaveLength(1);
      expect(bitmaps[0]!.close).not.toHaveBeenCalled();
      expect(store.state).toBe('ready');
      expect(store.bitmapFor('overview')).toBe(bitmaps[0]);
      vi.advanceTimersByTime(KEEP_ALIVE_MS);
      expect(bitmaps[0]!.close).toHaveBeenCalledTimes(1);
      expect(store.bitmapFor('overview')).toBeNull();
      expect(store.state).toBe('idle');
    } finally { vi.useRealTimers(); }
  });

  it('release during loading, then reacquire: the load keeps going and is reused', async () => {
    vi.useFakeTimers();
    try {
      const gate = deferred();
      const { store, bitmaps, requested } = makeStore({}, { [imageUrl(POINTER.overview.hash)]: gate.promise });
      store.acquire();
      await settle();
      store.release();
      store.acquire();
      expect(store.state).toBe('loading');
      gate.resolve();
      await settle();
      expect(store.state).toBe('ready');
      expect(bitmaps).toHaveLength(1);
      expect(requested.filter((u) => u === pointerUrl('')).length).toBe(1);
      vi.advanceTimersByTime(KEEP_ALIVE_MS * 2);
      expect(bitmaps[0]!.close).not.toHaveBeenCalled(); // the reacquire cancelled the timer
    } finally { vi.useRealTimers(); }
  });

  it('a full image that lands during keep-alive is closed when the timer fires', async () => {
    vi.useFakeTimers();
    try {
      const gate = deferred();
      const { store, bitmaps } = makeStore({}, { [imageUrl(POINTER.full.hash)]: gate.promise });
      store.acquire();
      await settle();
      store.setNeedsFull({}, true);
      await settle();
      expect(bitmaps).toHaveLength(1); // the full fetch is held open
      store.release();
      gate.resolve();
      await settle();
      expect(bitmaps).toHaveLength(2);
      expect(store.hasFull()).toBe(true);
      vi.advanceTimersByTime(KEEP_ALIVE_MS);
      expect(bitmaps[0]!.close).toHaveBeenCalledTimes(1);
      expect(bitmaps[1]!.close).toHaveBeenCalledTimes(1);
      expect(store.hasFull()).toBe(false);
      expect(store.bitmapFor('full')).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it('aborts the in-flight fetches of a generation dropped by dispose()', async () => {
    const gate = deferred();
    const { store, inits } = makeStore({}, { [imageUrl(POINTER.overview.hash)]: gate.promise });
    store.acquire();
    await settle();
    const signals = inits.map((i) => i.signal);
    expect(signals.length).toBe(2);
    expect(signals.every((sg) => sg !== undefined && !sg.aborted)).toBe(true);
    store.release();
    expect(signals.every((sg) => !sg!.aborted)).toBe(true); // kept warm
    store.dispose();
    expect(signals.every((sg) => sg!.aborted)).toBe(true);
    gate.resolve();
    await settle();
    expect(store.state).toBe('idle');
  });

  describe('keep-alive', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('a reopen inside the window reuses the pictures: no fetch, same bitmap, nothing closed', async () => {
      const { store, requested, bitmaps } = makeStore();
      store.acquire();
      await settle();
      const bm = store.bitmapFor('overview');
      const before = requested.length;
      store.release();
      expect(store.state).toBe('ready');
      vi.advanceTimersByTime(KEEP_ALIVE_MS - 1);
      store.acquire();
      expect(store.state).toBe('ready');
      expect(store.bitmapFor('overview')).toBe(bm);
      await settle();
      expect(requested.length).toBe(before);
      expect(bitmaps[0]!.close).not.toHaveBeenCalled();
      vi.advanceTimersByTime(KEEP_ALIVE_MS * 2);
      expect(store.state).toBe('ready'); // a held view keeps it
    });

    it('when the timer fires everything closes and the next acquire fetches again', async () => {
      const { store, requested, bitmaps } = makeStore();
      store.acquire();
      await settle();
      store.release();
      vi.advanceTimersByTime(KEEP_ALIVE_MS);
      expect(bitmaps[0]!.close).toHaveBeenCalledTimes(1);
      expect(store.state).toBe('idle');
      expect(store.bitmapFor('overview')).toBeNull();
      store.acquire();
      await settle();
      expect(requested.filter((u) => u === pointerUrl('')).length).toBe(2);
      expect(store.state).toBe('ready');
      expect(bitmaps).toHaveLength(2);
    });

    it('reacquire cancels the pending timer (clearTimer called, no timer left)', async () => {
      const cleared: unknown[] = [];
      const { store } = makeStore();
      store.configure({ clearTimer: (h) => { cleared.push(h); clearTimeout(h as ReturnType<typeof setTimeout>); } });
      store.acquire();
      await settle();
      store.release();
      expect(vi.getTimerCount()).toBe(1);
      store.acquire();
      expect(cleared).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('a stale timer firing while a view holds the store does nothing', async () => {
      let fire: (() => void) | null = null;
      const { store, bitmaps } = makeStore();
      store.configure({ setTimer: (fn) => { fire = fn; return 1; }, clearTimer: () => undefined });
      store.acquire();
      await settle();
      store.release();
      store.acquire();
      fire!();
      expect(store.state).toBe('ready');
      expect(bitmaps[0]!.close).not.toHaveBeenCalled();
    });

    it('release during a load that then fails: idle, nothing pending', async () => {
      const gate = deferred();
      const { store, bitmaps } = makeStore({ [imageUrl(POINTER.overview.hash)]: () => ({ status: 404 }) }, { [imageUrl(POINTER.overview.hash)]: gate.promise });
      store.acquire();
      await settle();
      store.release();
      expect(vi.getTimerCount()).toBe(1); // loading: kept warm
      gate.resolve();
      await settle();
      expect(store.state).toBe('idle');
      expect(vi.getTimerCount()).toBe(0);
      expect(bitmaps).toHaveLength(0);
    });

    it('releasing an already-unavailable store: idle, nothing pending', async () => {
      const { store } = makeStore({ [pointerUrl('')]: () => ({ status: 404 }) });
      store.acquire();
      await settle();
      expect(store.state).toBe('unavailable');
      store.release();
      expect(store.state).toBe('idle');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('acquire, dispose, acquire: the second acquire loads again', async () => {
      const { store, requested } = makeStore();
      store.acquire();
      await settle();
      store.dispose();
      expect(store.state).toBe('idle');
      store.acquire();
      await settle();
      expect(requested.filter((u) => u === pointerUrl('')).length).toBe(2);
      expect(store.state).toBe('ready');
    });

    it('reacquire after unavailable still restarts the load', async () => {
      let ok = false;
      const { store, requested } = makeStore({ [pointerUrl('')]: () => (ok ? { status: 200, body: POINTER_JSON } : { status: 404 }) });
      store.acquire();
      await settle();
      expect(store.state).toBe('unavailable');
      store.release();
      ok = true;
      store.acquire();
      await settle();
      expect(requested.filter((u) => u === pointerUrl('')).length).toBe(2);
      expect(store.state).toBe('ready');
    });
  });

  describe('timers', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('dispose() cancels the pending full-picture idle timer at once', async () => {
      const { store } = makeStore();
      store.acquire();
      await settle();
      const owner = {};
      store.setNeedsFull(owner, true);
      await settle();
      store.setNeedsFull(owner, false);
      expect(vi.getTimerCount()).toBe(1);
      store.dispose();
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it('a full image failure keeps the overview, stays ready, and is requested once', async () => {
    const clock = { t: 0 };
    const { store, bitmaps, requested } = makeStore({ [imageUrl(POINTER.full.hash)]: () => ({ status: 404 }) }, {}, clock);
    store.acquire();
    await settle();
    const owner = {};
    for (let i = 0; i < 4; i++) { store.setNeedsFull(owner, true); store.setNeedsFull(owner, false); store.setNeedsFull(owner, true); await settle(); }
    const fullReqs = (): number => requested.filter((u) => u === imageUrl(POINTER.full.hash)).length;
    expect(fullReqs()).toBe(1);
    expect(store.state).toBe('ready');
    expect(store.bitmapFor('full')).toBe(store.bitmapFor('overview'));
    expect(store.bitmapFor('overview')).not.toBeNull();
    expect(bitmaps[0]!.close).not.toHaveBeenCalled();
    // a fresh generation forgets the failure
    store.release();
    store.dispose();
    store.acquire();
    await settle();
    store.setNeedsFull(owner, true);
    await settle();
    expect(fullReqs()).toBe(2);
  });

  it('retry() restarts an unavailable store, at most once per 30 s', async () => {
    const clock = { t: 100_000 };
    const { store, requested } = makeStore({ [pointerUrl('')]: () => ({ status: 404 }) }, {}, clock);
    expect(store.retry()).toBe(false); // nothing acquired
    store.acquire();
    await settle();
    expect(store.state).toBe('unavailable');
    const pointerReqs = (): number => requested.filter((u) => u === pointerUrl('')).length;
    expect(pointerReqs()).toBe(1);
    expect(store.retry()).toBe(true);
    await settle();
    expect(pointerReqs()).toBe(2);
    expect(store.state).toBe('unavailable');
    clock.t += RETRY_MIN_MS - 1;
    expect(store.retry()).toBe(false);
    await settle();
    expect(pointerReqs()).toBe(2);
    clock.t += 1;
    expect(store.retry()).toBe(true);
    await settle();
    expect(pointerReqs()).toBe(3);
  });

  it('retry() does nothing unless unavailable', async () => {
    const { store, requested } = makeStore();
    store.acquire();
    await settle();
    expect(store.retry()).toBe(false);
    expect(requested.filter((u) => u === pointerUrl('')).length).toBe(1);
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
  const draws: unknown[][] = [];
  const transforms: number[][] = [];
  const g = new Proxy({} as Record<string, unknown>, {
    get: (t, k: string) => {
      if (k in t) return t[k];
      if (k === 'drawImage') return (...a: unknown[]) => { calls.push(k); draws.push(a); };
      if (k === 'setTransform') return (...a: number[]) => { calls.push(k); transforms.push(a); };
      return () => { calls.push(k); };
    },
    set: (t, k: string, v) => { t[k] = v; return true; },
  });
  return { g, calls, draws, transforms };
}

interface RigOpts { ctx?: ViewContext; dpr?: number; store?: WorldMapImageStore; rect?: { left: number; top: number; width: number; height: number }; deps?: Partial<MapViewDeps> }
function rig(o: RigOpts = {}) {
  const store = o.store ?? makeStore().store;
  const gfx = fakeGfx();
  const canvas = domWindow.document.createElement('canvas') as HTMLCanvasElement;
  (canvas as unknown as { getContext: () => unknown }).getContext = () => gfx.g;
  if (o.rect) (canvas as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => o.rect;
  const queue: Array<() => void> = [];
  let clock = 0;
  const view = new MapView(o.ctx ?? POPOUT, {
    store, markers: MARKERS, dpr: o.dpr ?? 1,
    ...o.deps,
    makeCanvas: () => canvas,
    now: () => clock,
    raf: (cb) => { queue.push(cb); return queue.length; },
    caf: () => { queue.length = 0; },
  });
  const flush = (): void => { const q = queue.splice(0); for (const cb of q) cb(); };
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

  it('draws a player only outdoors', () => {
    const { view, flush, gfx } = rig();
    view.setPlayerPose(1000, 1000, 0, true);
    flush();
    expect(gfx.calls).toContain('rotate'); // the pop-out's heading arrow
    gfx.calls.length = 0;
    view.setPlayerPose(1000, 1000, 0, false);
    flush();
    expect(gfx.calls).not.toContain('rotate');
  });
});

describe('MapView image drawing', () => {
  it('draws the overview at s 0.4 and the full image at s 2, and only the visible source rect', async () => {
    const { view, flush, gfx, store } = rig();
    view.setView({ cx: 1000, cy: 1000, s: 0.4, locked: false });
    flush();
    await settle();
    flush();
    const ov = store.bitmapFor('overview');
    expect(ov).not.toBeNull();
    expect(gfx.draws.at(-1)![0]).toBe(ov);
    expect(store.hasFull()).toBe(false);
    gfx.draws.length = 0;

    view.setView({ cx: 1000, cy: 1000, s: 2, locked: false });
    flush();
    await settle(); // the full image loads
    expect(store.hasFull()).toBe(true);
    flush();
    const full = store.bitmapFor('full');
    expect(full).not.toBe(ov);
    const last = gfx.draws.at(-1)!;
    expect(last[0]).toBe(full);
    expect(last).toHaveLength(9);
    // centre cell 1000 at 2 screen px per cell: the 900 x 600 viewport spans cells 775..1225 x 850..1150, which is
    // image px (2 per cell) 1550 x 1700 and a 900 x 600 window, drawn 1:1 over the whole viewport
    expect(last.slice(1)).toEqual([1550, 1700, 900, 600, 0, 0, 900, 600]);
  });

  it('while the full image is loading it draws the overview in its place', async () => {
    const { view, flush, gfx, store } = rig();
    view.setView({ cx: 1000, cy: 1000, s: 2, locked: false });
    flush();
    expect(store.state).toBe('loading');
    await settle();
    flush();
    // the store emitted when the overview landed, before the full one did
    expect(gfx.draws.length).toBeGreaterThan(0);
  });
});

describe('MapView dpr and input mapping', () => {
  it('sizes the backing store by dpr, draws in CSS px, and levels the image by dpr', async () => {
    const { view, canvas, flush, gfx, store } = rig({ dpr: 2 });
    expect(canvas.width).toBe(1800);
    expect(canvas.height).toBe(1200);
    expect(canvas.style.width).toBe('900px');
    expect(canvas.style.height).toBe('600px');
    view.setView({ cx: 1000, cy: 1000, s: 0.3, locked: false }); // 0.3 * 2 = 0.6 > 0.5: full
    flush();
    expect(gfx.transforms.at(-1)).toEqual([2, 0, 0, 2, 0, 0]);
    await settle();
    expect(store.hasFull()).toBe(true);
    // a click maps CSS px to a cell through screenToGid, not device px
    const got: Array<number | null> = [];
    view.callbacks.onClickCell = (g) => got.push(g);
    click(canvas, 300, 200);
    expect(got).toEqual([screenToGid(POPOUT, view.getView(), 300, 200)]);
    expect(got[0]).not.toBeNull();
    // at dpr 1 the same scale is still the overview
    const one = rig({ dpr: 1 });
    one.view.setView({ cx: 1000, cy: 1000, s: 0.3, locked: false });
    one.flush();
    await settle();
    expect(one.store.hasFull()).toBe(false);
  });

  it('re-reads dpr on resize', () => {
    const w = domWindow as { devicePixelRatio: number };
    const prev = w.devicePixelRatio;
    const canvas = domWindow.document.createElement('canvas') as HTMLCanvasElement;
    (canvas as unknown as { getContext: () => unknown }).getContext = () => fakeGfx().g;
    (globalThis as Record<string, unknown>).window = domWindow;
    try {
      w.devicePixelRatio = 1;
      const view = new MapView(POPOUT, { store: makeStore().store, markers: MARKERS, makeCanvas: () => canvas, raf: () => 1, caf: () => undefined });
      expect(canvas.width).toBe(900);
      w.devicePixelRatio = 2;
      view.resize(900, 600);
      expect(canvas.width).toBe(1800);
      view.dispose();
    } finally { w.devicePixelRatio = prev; }
  });

  it('maps a click through the canvas rect offset', () => {
    const { view, canvas } = rig({ rect: { left: 50, top: 20, width: 900, height: 600 } });
    const got: Array<number | null> = [];
    view.callbacks.onClickCell = (g) => got.push(g);
    click(canvas, 350, 220); // local (300, 200)
    expect(got).toEqual([screenToGid(POPOUT, view.getView(), 300, 200)]);
    expect(got[0]).not.toBe(screenToGid(POPOUT, view.getView(), 350, 220));
  });

  it('maps a click through a rect at half scale', () => {
    const { view, canvas } = rig({ rect: { left: 10, top: 0, width: 450, height: 300 } });
    const got: Array<number | null> = [];
    view.callbacks.onClickCell = (g) => got.push(g);
    click(canvas, 110, 100); // local ((110 - 10) * 2, 100 * 2) = (200, 200)
    expect(got).toEqual([screenToGid(POPOUT, view.getView(), 200, 200)]);
    expect(got[0]).not.toBe(screenToGid(POPOUT, view.getView(), 110, 100));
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

  it('a view change clears a stale hover', () => {
    const { view, canvas, flush } = rig();
    const town = coordsToCell(33.6, 42.0);
    view.setView({ cx: town.x, cy: town.y, s: 8, locked: false });
    flush();
    const texts: Array<string | null> = [];
    view.callbacks.onHover = (t) => texts.push(t);
    const tp = cellToScreen(POPOUT, view.getView(), town.x, town.y);
    move(canvas, tp.x, tp.y);
    view.zoomOut();
    expect(texts).toEqual(['Holtburg', null]);
  });

  it('the panel rescales through rescalePanel on resize, keeping z', () => {
    const panel: ViewContext = { mode: 'panel', vp: { w: 284, h: 352 }, mapW: 284 };
    const { view } = rig({ ctx: panel });
    view.zoomIn(); view.zoomIn(); view.zoomIn();
    const z0 = view.getView().s / (284 / 2040);
    view.resize(400, 400);
    expect(view.getView().s / (400 / 2040)).toBeCloseTo(z0, 9);
  });
});

describe('MapView house hover', () => {
  const ICON = {} as CanvasImageSource;
  const HOUSE_CELL = coordsToCell(33.6, 42.0); // on Holtburg's marker, so the house must win over the town
  const houseRig = (deps: Partial<MapViewDeps> = {}) => {
    const r = rig({ deps: { image: () => ICON, houseLabel: () => 'Your House', ...deps } });
    r.view.setHouse({ cell: HOUSE_CELL, iconId: 7 });
    r.view.setView({ cx: HOUSE_CELL.x, cy: HOUSE_CELL.y, s: 8, locked: false });
    r.flush();
    const texts: Array<string | null> = [];
    r.view.callbacks.onHover = (t) => texts.push(t);
    const p = cellToScreen(POPOUT, r.view.getView(), HOUSE_CELL.x, HOUSE_CELL.y);
    return { ...r, texts, p };
  };

  it('names the house within 8 px of its drawn icon, over the marker beside it, and clears off it', () => {
    const { canvas, texts, p } = houseRig();
    move(canvas, p.x + 8, p.y);
    move(canvas, p.x + 8, p.y); // unchanged: no repeat
    move(canvas, p.x + 8.5, p.y); // outside both the house's and the town's 8 px
    expect(texts).toEqual(['Your House', null]);
    move(canvas, p.x, p.y);
    move(canvas, p.x + 200, p.y + 200);
    expect(texts).toEqual(['Your House', null, 'Your House', null]);
  });

  it('is silent without the houseLabel dep, without an icon image, and where the icon is not drawn', () => {
    const none = houseRig({ houseLabel: undefined });
    move(none.canvas, none.p.x, none.p.y);
    expect(none.texts).toEqual(['Holtburg']); // the town under the house, not the house
    const noImg = houseRig({ image: () => null });
    move(noImg.canvas, noImg.p.x, noImg.p.y);
    expect(noImg.texts).toEqual(['Holtburg']);
    // The pop-out draws Outposts from s 0.6: below it the house is not drawn, so it has no tooltip.
    const far = houseRig();
    far.view.setView({ cx: HOUSE_CELL.x, cy: HOUSE_CELL.y, s: 0.5, locked: false });
    far.texts.length = 0;
    const fp = cellToScreen(POPOUT, far.view.getView(), HOUSE_CELL.x, HOUSE_CELL.y);
    move(far.canvas, fp.x, fp.y);
    expect(far.texts).not.toContain('Your House');
  });

  it('takes the tooltip away when the house goes', () => {
    const { view, canvas, texts, p } = houseRig();
    move(canvas, p.x, p.y);
    view.setHouse(null);
    expect(texts).toEqual(['Your House', null]);
  });
});

describe('MapView town sprite', () => {
  it('builds the keep icon from the mockup\'s exact three paths', () => {
    expect(TOWN_SPRITE_PATHS).toEqual({
      body: 'M2.5 15V6H4V3.5h2V6h1.2V3.5h1.6V6H10V3.5h2V6h1.5V15Z',
      door: 'M6.6 15v-3a1.4 1.4 0 0 1 2.8 0v3Z',
      pennant: 'M8 3.5V0.6l3 1.2-3 1.2',
    });
    const { view, flush } = rig();
    const town = coordsToCell(33.6, 42.0);
    view.setView({ cx: town.x, cy: town.y, s: 8, locked: false });
    flush();
    expect(path2dBuilt).toEqual([TOWN_SPRITE_PATHS.body, TOWN_SPRITE_PATHS.door, TOWN_SPRITE_PATHS.pennant]);
  });
});

describe('MapView dispose', () => {
  it('removes every listener it added, with the capture flag it added them with', () => {
    const { view, canvas, flush } = rig();
    const removed: Array<[string, unknown]> = [];
    const origRemove = canvas.removeEventListener.bind(canvas);
    (canvas as unknown as { removeEventListener: unknown }).removeEventListener = (t: string, f: EventListener, o?: unknown) => {
      removed.push([t, o]);
      origRemove(t, f, o as boolean);
    };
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

  it('unsubscribes from the store, releases it, stops drawing, ignores mutators, and drops its callbacks', () => {
    const { view, store, flush } = rig();
    expect(store.refCount).toBe(1);
    expect(store.listenerCount).toBe(1);
    const hovers: Array<string | null> = [];
    const changes: number[] = [];
    view.callbacks.onHover = (t) => hovers.push(t);
    view.callbacks.onViewChange = (v) => changes.push(v.s);
    view.zoomIn();
    expect(changes).toHaveLength(1);
    view.dispose();
    expect(store.refCount).toBe(0);
    expect(store.listenerCount).toBe(0);
    flush();
    const n = view.drawCount;
    const v0 = view.getView();
    view.zoomIn(); view.zoomOut(); view.toggleLock(); view.setView({ cx: 5, cy: 5, s: 3, locked: false });
    view.resize(100, 100); view.setMarkers([]); view.setHouse({ cell: { x: 1, y: 1 }, iconId: 1 }); view.centerOn({ x: 9, y: 9 });
    view.setPlayerPose(5, 5, 0, true); view.setActive(true);
    flush();
    expect(view.drawCount).toBe(n);
    expect(view.getView()).toBe(v0);
    expect(view.getContext().vp).toEqual({ w: 900, h: 600 });
    expect(changes).toHaveLength(1);
    expect(hovers).toEqual([]);
    expect(view.callbacks).toEqual({});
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

  describe('release across views', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('disposing the view that needed the full image lets it close after 60 s, with another view still open', async () => {
      const { store, bitmaps } = makeStore();
      const a = rig({ store });
      const b = rig({ store });
      a.view.setView({ cx: 1000, cy: 1000, s: 2, locked: false });
      b.view.setView({ cx: 1000, cy: 1000, s: 0.4, locked: false });
      a.flush(); b.flush();
      await settle();
      expect(store.hasFull()).toBe(true);
      const full = bitmaps[1]!;
      a.view.dispose();
      expect(store.refCount).toBe(1);
      await vi.advanceTimersByTimeAsync(FULL_IDLE_MS - 1);
      expect(full.close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(full.close).toHaveBeenCalledTimes(1);
      expect(store.hasFull()).toBe(false);
      b.view.dispose();
    });

    it('a view set inactive stops needing the full image and books no frames', async () => {
      const { store, bitmaps } = makeStore();
      const { view, flush, queue } = rig({ store });
      view.setView({ cx: 1000, cy: 1000, s: 2, locked: false });
      flush();
      await settle();
      expect(store.hasFull()).toBe(true);
      flush();
      view.setActive(false);
      const n = view.drawCount;
      view.zoomIn();
      expect(queue).toHaveLength(0);
      flush();
      expect(view.drawCount).toBe(n);
      await vi.advanceTimersByTimeAsync(FULL_IDLE_MS);
      expect(bitmaps[1]!.close).toHaveBeenCalledTimes(1);
      view.setActive(true);
      flush();
      expect(view.drawCount).toBe(n + 1);
    });
  });
});

describe('MapView pins', () => {
  const ICON = {} as CanvasImageSource;
  const CELL = coordsToCell(33.6, 42.0);
  const PIN_A = { cell: CELL, color: '#46e07a', label: 'Camp' };

  /** A rig whose canvas records every drawing call in order, with the fillStyle in force at each fill. */
  function orderedRig(deps: Partial<MapViewDeps> = {}) {
    const order: string[] = [];
    const style: { fillStyle: unknown } = { fillStyle: '' };
    const g = new Proxy({} as Record<string, unknown>, {
      get: (t, k: string) => {
        if (k in t) return t[k];
        if (k === 'drawImage') return (...a: unknown[]) => { if (a.length === 5) order.push(`house:${a[3]}`); };
        if (k === 'arc') return (...a: unknown[]) => { order.push(`arc:${a[2]}`); };
        if (k === 'fill') return () => { order.push(`fill:${String(t.fillStyle)}`); };
        if (k === 'moveTo') return () => { order.push('moveTo'); };
        if (k === 'stroke') return () => { order.push(`stroke:${String(t.strokeStyle)}`); };
        return () => undefined;
      },
      set: (t, k: string, v) => { t[k] = v; style.fillStyle = t.fillStyle; return true; },
    });
    const canvas = domWindow.document.createElement('canvas') as HTMLCanvasElement;
    (canvas as unknown as { getContext: () => unknown }).getContext = () => g;
    const queue: Array<() => void> = [];
    const view = new MapView(POPOUT, {
      store: makeStore().store, markers: [], dpr: 1, image: () => ICON, houseLabel: () => 'Your House', ...deps,
      makeCanvas: () => canvas, now: () => 0, raf: (cb) => { queue.push(cb); return queue.length; }, caf: () => { queue.length = 0; },
    });
    view.setHouse({ cell: { x: CELL.x + 3, y: CELL.y }, iconId: 7 });
    view.setView({ cx: CELL.x, cy: CELL.y, s: 8, locked: false });
    const flush = (): void => { const q = queue.splice(0); for (const cb of q) cb(); };
    return { view, canvas, order, flush, queue };
  }

  it('mapView_questPin_drawsGoldDiamondAndX_notACircle', () => {
    const diamond = orderedRig();
    diamond.view.setPins([{ cell: CELL, color: '#ffd24a', label: 'Greeter', kind: 'quest' }]);
    diamond.flush();
    expect(diamond.order).toContain('fill:#ffd24a');
    expect(diamond.order.some((o) => o.startsWith('arc:'))).toBe(false); // a diamond is a path, not an arc
    expect(diamond.order.filter((o) => o === 'moveTo')).toHaveLength(1);
    const x = orderedRig();
    x.view.setPins([{ cell: CELL, color: '#ffd24a', label: 'Greeter', kind: 'quest-x' }]);
    x.flush();
    expect(x.order.some((o) => o.startsWith('arc:'))).toBe(false);
    expect(x.order.some((o) => o.startsWith('fill:'))).toBe(false); // an X is stroked, never filled
    expect(x.order).toContain('stroke:#ffd24a');
    expect(x.order.filter((o) => o === 'moveTo')).toHaveLength(2);
    const dot = orderedRig();
    dot.view.setPins([PIN_A]);
    dot.flush();
    expect(dot.order.some((o) => o.startsWith('arc:'))).toBe(true);
  });

  it('mapView_setPins_drawsAfterHouse_andHoverReportsLabel', () => {
    const { view, canvas, order, flush } = orderedRig();
    view.setPins([PIN_A]);
    flush();
    const house = order.findIndex((o) => o.startsWith('house:'));
    const pinFill = order.indexOf('fill:#46e07a');
    expect(house).toBeGreaterThanOrEqual(0);
    expect(pinFill).toBeGreaterThan(house);
    const texts: Array<string | null> = [];
    view.callbacks.onHover = (t) => texts.push(t);
    const p = cellToScreen(POPOUT, view.getView(), CELL.x, CELL.y);
    move(canvas, p.x + 8, p.y);
    move(canvas, p.x + 9, p.y); // outside the 8 px
    expect(texts).toEqual(['Camp', null]);
    // taking the pins away clears a hover that was on one
    move(canvas, p.x, p.y);
    view.setPins([]);
    expect(texts).toEqual(['Camp', null, 'Camp', null]);
  });

  it('wins the hover over the house beside it, and is drawn at any zoom (never through setMarkers bands)', () => {
    const { view, canvas, order, flush } = orderedRig();
    view.setHouse({ cell: CELL, iconId: 7 });
    view.setPins([PIN_A]);
    view.setView({ cx: CELL.x, cy: CELL.y, s: 0.2, locked: false }); // far out: the Outpost band hides the house
    flush();
    expect(order).toContain('fill:#46e07a');
    view.setView({ cx: CELL.x, cy: CELL.y, s: 8, locked: false });
    const texts: Array<string | null> = [];
    view.callbacks.onHover = (t) => texts.push(t);
    const p = cellToScreen(POPOUT, view.getView(), CELL.x, CELL.y);
    move(canvas, p.x, p.y);
    expect(texts).toEqual(['Camp']);
  });

  it('onClickCell carries the click position in client px', () => {
    const { view, canvas } = rig({ rect: { left: 50, top: 20, width: 900, height: 600 } });
    const got: Array<{ gid: number | null; at: { clientX: number; clientY: number } }> = [];
    view.callbacks.onClickCell = (gid, at) => got.push({ gid, at });
    click(canvas, 350, 220);
    expect(got).toHaveLength(1);
    expect(got[0]!.at).toEqual({ clientX: 350, clientY: 220 });
    expect(got[0]!.gid).toBe(screenToGid(POPOUT, view.getView(), 300, 200));
  });
});
