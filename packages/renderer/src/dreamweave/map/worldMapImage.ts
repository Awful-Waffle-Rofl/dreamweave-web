/**
 * DreamWeave world map image store: one shared, reference-counted holder of the baked map pictures
 * (worldMapFormat.ts) for every MapView (the panel's and the pop-out's).
 *
 * Lifecycle: the first acquire() fetches `<base>/worldmap/v1/pointer.json`, validates it against DAT_PINS and
 * loads the 1020 px overview. The 4080 px full picture loads only while some view says it needs it
 * (setNeedsFull), and its bitmap is closed after FULL_IDLE_MS with no view needing it. The last release()
 * starts a KEEP_ALIVE_MS timer; when it fires with no view back, everything is closed and the store returns to
 * 'idle' (a reopen inside that window reuses the decoded pictures with no fetch or decode). dispose() closes
 * everything at once. Every failure (404, bad JSON, pin mismatch, decode error)
 * ends in 'unavailable' with the reason kept in `reason`; nothing here throws to a caller.
 */
import { DAT_PINS } from '../files/pins.ts';
import { EDGE_FIXED_BAKE, imageUrl, parseWorldMapPointer, pointerUrl, type WorldMapPointer } from './worldMapFormat.ts';
import { repairEdgeStrips } from './worldMapEdge.ts';

export type WorldMapImageState = 'idle' | 'loading' | 'ready' | 'unavailable';
export type WorldMapLevel = 'overview' | 'full';

/** The full bitmap is closed this long after the last view stopped needing it. */
export const FULL_IDLE_MS = 60_000;
/** After the last release() the pointer and overview stay decoded this long, so reopening the map is instant. */
export const KEEP_ALIVE_MS = 300_000;
/** retry() restarts an unavailable store at most this often. */
export const RETRY_MIN_MS = 30_000;

export interface WorldMapImageDeps {
  /** The directory ABOVE worldmap/v1/ (worldMapBaseUrl(RuntimeConfig.worldMapUrl)); default '/' (same origin). */
  baseUrl: string;
  fetchFn: (url: string, init?: { cache?: 'no-cache' | 'default'; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; text(): Promise<string>; blob(): Promise<Blob> }>;
  decode: (blob: Blob) => Promise<ImageBitmap>;
  /** Approximately repairs the edge strip of a picture baked before EDGE_FIXED_BAKE (only a re-bake is exact); must return the bitmap itself when it cannot. */
  repairEdges: (bm: ImageBitmap) => Promise<ImageBitmap>;
  pins: { cell: string; portal: string };
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (h: unknown) => void;
  log: (msg: string) => void;
  now: () => number;
}

function defaultDeps(): WorldMapImageDeps {
  return {
    baseUrl: '/',
    fetchFn: (url, init) => fetch(url, init),
    decode: (blob) => createImageBitmap(blob),
    repairEdges: (bm) => repairEdgeStrips(bm),
    pins: { cell: DAT_PINS.cell!.sha256, portal: DAT_PINS.portal!.sha256 },
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    log: (msg) => console.warn(`[worldmap] ${msg}`),
    now: () => performance.now(),
  };
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class WorldMapImageStore {
  private deps: WorldMapImageDeps;
  private refs = 0;
  private gen = 0;
  private st: WorldMapImageState = 'idle';
  private why = '';
  private pointer: WorldMapPointer | null = null;
  private overview: ImageBitmap | null = null;
  private full: ImageBitmap | null = null;
  private fullLoading = false;
  /** The full picture failed to load this generation: keep the overview and do not retry on every draw. */
  private fullFailed = false;
  private abort: AbortController | null = null;
  private lastRetryAt = -Infinity;
  private needFull = new Set<object>();
  private idleTimer: unknown = null;
  private keepAliveTimer: unknown = null;
  private listeners = new Set<() => void>();

  constructor(deps: Partial<WorldMapImageDeps> = {}) {
    this.deps = { ...defaultDeps(), ...deps };
  }

  /** Change the injected pieces (the base URL once RuntimeConfig is read; tests). Takes effect on the next load. */
  configure(deps: Partial<WorldMapImageDeps>): void {
    const baseChanged = deps.baseUrl !== undefined && deps.baseUrl !== this.deps.baseUrl;
    this.deps = { ...this.deps, ...deps };
    // A warm store holds pictures of the OLD base: drop them (and reload when a view is still open).
    if (baseChanged && this.st !== 'idle') {
      if (this.refs === 0) this.dispose(); else this.start();
    }
  }

  get state(): WorldMapImageState { return this.st; }
  /** Why the store is 'unavailable' (for logs); '' otherwise. */
  get reason(): string { return this.why; }
  get refCount(): number { return this.refs; }
  get listenerCount(): number { return this.listeners.size; }

  /** A change event: an image landed or was released, or the state changed. Returns the unsubscribe. */
  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  acquire(): void {
    this.refs++;
    if (this.refs !== 1) return;
    this.clearKeepAlive();
    // 'ready' / 'loading' (kept warm): reuse what is there. 'idle' / 'unavailable': load, so a reopen after a failure retries.
    if (this.st === 'idle' || this.st === 'unavailable') this.start();
  }

  release(): void {
    if (this.refs === 0) return;
    this.refs--;
    if (this.refs !== 0) return;
    // A failed store holds nothing worth keeping: drop it so the next open retries as before.
    if (this.st === 'unavailable') this.dispose(); else this.startKeepAlive();
  }

  /** Close everything now and return to 'idle', whatever the keep-alive says (a base URL change; tests). */
  dispose(): void {
    this.clearKeepAlive();
    this.stop();
  }

  private startKeepAlive(): void {
    this.clearKeepAlive();
    this.keepAliveTimer = this.deps.setTimer(() => {
      this.keepAliveTimer = null;
      if (this.refs === 0) this.stop();
    }, KEEP_ALIVE_MS);
  }

  private clearKeepAlive(): void {
    if (this.keepAliveTimer !== null) { this.deps.clearTimer(this.keepAliveTimer); this.keepAliveTimer = null; }
  }

  /**
   * Try again after 'unavailable' (the UI's "Map unavailable" retry): restarts the load, at most once per
   * RETRY_MIN_MS. Returns whether it restarted.
   */
  retry(): boolean {
    if (this.st !== 'unavailable' || this.refs === 0) return false;
    const t = this.deps.now();
    if (t - this.lastRetryAt < RETRY_MIN_MS) return false;
    this.lastRetryAt = t;
    this.start();
    return true;
  }

  /** The best bitmap for a level: the full one when asked for it and loaded, else the overview, else null. */
  bitmapFor(level: WorldMapLevel): ImageBitmap | null {
    if (level === 'full' && this.full) return this.full;
    return this.overview;
  }

  hasFull(): boolean { return this.full !== null; }

  /** A view says whether it currently needs the full picture. Loads it on need; closes it after FULL_IDLE_MS of none. */
  setNeedsFull(owner: object, needs: boolean): void {
    if (needs) this.needFull.add(owner); else this.needFull.delete(owner);
    this.syncFull();
  }

  private emit(): void {
    for (const fn of [...this.listeners]) {
      try { fn(); } catch (e) { this.deps.log(`listener threw: ${errText(e)}`); }
    }
  }

  private fail(gen: number, reason: string): void {
    if (gen !== this.gen) return;
    this.why = reason;
    this.st = 'unavailable';
    this.deps.log(`unavailable: ${reason}`);
    this.closeBitmaps();
    this.emit();
    if (this.refs === 0) this.dispose(); // failed while kept warm with no view: nothing to keep
  }

  private closeBitmaps(): void {
    this.overview?.close();
    this.full?.close();
    this.overview = null;
    this.full = null;
    this.fullLoading = false;
    this.clearIdle();
  }

  private clearIdle(): void {
    if (this.idleTimer !== null) { this.deps.clearTimer(this.idleTimer); this.idleTimer = null; }
  }

  private stop(): void {
    this.gen++;
    this.abort?.abort();
    this.abort = null;
    this.fullFailed = false;
    this.closeBitmaps();
    this.pointer = null;
    this.st = 'idle';
    this.why = '';
    this.emit();
  }

  private start(): void {
    const gen = ++this.gen;
    this.abort?.abort();
    this.abort = new AbortController();
    this.fullFailed = false;
    this.st = 'loading';
    this.why = '';
    this.emit();
    void this.loadOverview(gen);
  }

  private async fetchBitmap(url: string, pointer: WorldMapPointer): Promise<ImageBitmap> {
    const r = await this.deps.fetchFn(url, { signal: this.abort?.signal });
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
    const bm = await this.deps.decode(await r.blob());
    if (pointer.bake >= EDGE_FIXED_BAKE) return bm;
    try {
      return await this.deps.repairEdges(bm);
    } catch (e) {
      this.deps.log(`edge repair skipped: ${errText(e)}`);
      return bm; // cosmetic only: show the picture as baked
    }
  }

  private async loadOverview(gen: number): Promise<void> {
    try {
      const base = this.deps.baseUrl;
      const r = await this.deps.fetchFn(pointerUrl(base), { cache: 'no-cache', signal: this.abort?.signal });
      if (!r.ok) throw new Error(`pointer: HTTP ${r.status}`);
      const pointer = parseWorldMapPointer(await r.text(), this.deps.pins);
      if (gen !== this.gen) return;
      this.pointer = pointer;
      const bm = await this.fetchBitmap(imageUrl(pointer.overview.hash, base), pointer);
      if (gen !== this.gen) { bm.close(); return; }
      this.overview = bm;
      this.st = 'ready';
      this.emit();
      this.syncFull();
    } catch (e) {
      this.fail(gen, errText(e));
    }
  }

  private syncFull(): void {
    if (this.st !== 'ready' || !this.pointer) return;
    if (this.needFull.size > 0) {
      this.clearIdle();
      if (!this.full && !this.fullLoading && !this.fullFailed) void this.loadFull(this.gen, this.pointer);
    } else if (this.full && this.idleTimer === null) {
      this.idleTimer = this.deps.setTimer(() => {
        this.idleTimer = null;
        if (this.needFull.size === 0 && this.full) {
          this.full.close();
          this.full = null;
          this.emit();
        }
      }, FULL_IDLE_MS);
    }
  }

  private async loadFull(gen: number, pointer: WorldMapPointer): Promise<void> {
    this.fullLoading = true;
    try {
      const bm = await this.fetchBitmap(imageUrl(pointer.full.hash, this.deps.baseUrl), pointer);
      if (gen !== this.gen) { bm.close(); return; }
      this.fullLoading = false;
      this.full = bm;
      this.emit();
      this.syncFull(); // nobody may need it any more: start the idle clock
    } catch (e) {
      // The overview stays: only the pointer and the overview are fatal.
      if (gen !== this.gen) return;
      this.fullLoading = false;
      this.fullFailed = true;
      this.deps.log(`full image unavailable: ${errText(e)}`);
    }
  }
}

/** The one store every MapView shares. */
export const worldMapImage = new WorldMapImageStore();
