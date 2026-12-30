/**
 * DreamWeave front door: the character preview kit. A live 3D paper doll on a
 * caller-supplied canvas, running in a DOM page before the game engine
 * exists, fed piece by piece from the hosted character-creation set.
 *
 * The doll is drawn by acgl2 (stage.ts): a standalone instance on a hidden GL canvas of
 * its own, one creature view on it, drawn offscreen and read back into YOUR canvas as 2D
 * pixels (so the canvas is a plain 2D one: the kit never takes a GL context on it). The kit owns
 * everything it draws with: that stage, its own resident DAT (figure.ts), the fetcher
 * (fetcher.ts), the gmCG3DView camera / light / idle animation from the exported Chargen*
 * modules, and the input (drag to rotate, wheel to zoom). `dispose()` frees only what it created.
 * API: ./README.md. There is no other renderer: a stage that cannot start leaves the doll absent
 * ('unavailable').
 *
 * The DOM / GPU edges are injectable (the stage, animation frames, ResizeObserver,
 * devicePixelRatio) so the lifecycle is testable without WebGL.
 */
import type { AppearanceInfo } from '@ac/shared';
import {
  APPEARANCE_INITIAL_HEADING, CHARGEN_VIEW_LIGHT_DIRECTION, CHARGEN_VIEW_LIGHT_INTENSITY,
  appearanceZoomedInCamera, appearanceZoomedOutCamera,
} from '../../../ui/ChargenAppearanceView.js';
import type { AcVec3 } from '../../../ui/CreatureViewCamera.js';
import { ChargenViewAnimator } from '../../../ui/ChargenViewAnimation.js';
import { blankViewCanvas, type CreatureView } from '../../acgl2/creatureViews.js';
import { ChargenSetFetcher, type FetchFn } from './fetcher.js';
import { PreviewFigures, type CharacterLook, type LookOwner } from './figure.js';
import { createPreviewEffects, type EmitterStart, type PreviewEffects } from './effects.js';
import { figureSwatchData, resolveSwatches, type SwatchRef } from './swatches.js';
import { PreviewController, type AppearanceDelta, type ControllerEnv, type LookOptions, type PreviewStatus, type ShowResult, type ShownFigure, type StatusListener } from './controller.js';
import type { LocalPortalLike } from './localPortal.js';
import { doorLinks, type DoorLease, type DoorLinks } from '../doorLinks.js';
import { createStandaloneStage, type PreviewStage, type StageFactory } from './stage.js';

/** The effects-only frame cap: ~30 fps (two 60 Hz frames, with slack for frame timing jitter). */
export const EFFECTS_FRAME_MS = 1000 / 30 - 2;

export interface FrameScheduler {
  request(cb: (now: number) => void): number;
  cancel(handle: number): void;
}

/** The slice of ChargenViewAnimator the kit drives (a test passes a fake through `createAnimator`). */
export interface PreviewAnimator {
  bindHeritage(heritage: number): void;
  /** The sequence's current part frames (AC axes: what the view poses its figure with), or empty with nothing on the sequence. */
  frames(): ArrayLike<unknown>;
  start(): boolean;
  stop(): boolean;
  update(dt: number): boolean;
  readonly playing: boolean;
  readonly currentMode: 'idle' | 'rest' | null;
  dispose(): void;
}

/** If the view's animation could not start (its file not resident yet), try again this often, this many times. */
export const ANIMATION_RETRY_MS = 500;
export const ANIMATION_RETRIES = 20;

type ResizeObserverCtor = new (cb: (entries: ReadonlyArray<ResizeObserverEntry>) => void) => { observe(t: Element): void; disconnect(): void };

export interface PreviewOptions {
  /** Where `chargen/v1/` is served (runtime config). Default: same origin, `/`. */
  baseUrl?: string;
  /** Share one fetcher (and its caches) between several previews. */
  fetcher?: ChargenSetFetcher;
  /** Injected for tests / probes. */
  fetch?: FetchFn;
  /** Attach drag-to-rotate and wheel-to-zoom on the canvas. Default true. */
  input?: boolean;
  /** Start zoomed in on the face (true) or on the full body (false, default). */
  zoomedIn?: boolean;
  /** Controller timers and the intent policy (tests). */
  env?: ControllerEnv;
  /** The acgl2 stage behind the doll (default: a standalone instance on a hidden GL canvas, stage.ts). Rejecting = no WebGL: the kit is inert and 'unavailable'. */
  createStage?: StageFactory;
  /** Animation frames (default requestAnimationFrame). */
  frames?: FrameScheduler;
  /** ResizeObserver (default the global one; null = none). */
  ResizeObserver?: ResizeObserverCtor | null;
  /** devicePixelRatio (default window.devicePixelRatio). */
  devicePixelRatio?: () => number;
  /** The view's animator over the kit's DAT (default ChargenViewAnimator). */
  createAnimator?: (figures: PreviewFigures) => PreviewAnimator;
  /** The figure's Setup DefaultScript player over the kit's DAT (default createPreviewEffects). */
  createEffects?: (figures: PreviewFigures) => PreviewEffects;
  /** The controller (default PreviewController); `show` is how a built figure reaches the view. */
  createController?: (figures: PreviewFigures, show: (f: ShownFigure) => ShowResult | void, env?: ControllerEnv) => PreviewController;
  /** The turn-taking with the world's early shader links (default: the page's). */
  links?: DoorLinks;
}

interface PreviewBase {
  /** Turn the figure by `deltaRad` (positive = clockwise seen from above). */
  rotate(deltaRad: number): void;
  /** Zoom by `step` notches: positive towards the face, negative towards the full body. */
  zoom(step: number): void;
  /**
   * Status changes ('loading' after 150 ms in flight, 'ready', 'partial', 'unavailable'). Returns the
   * unsubscribe. Without WebGL the kit is inert and every subscriber gets 'unavailable' (at once, or when the stage reports it can not start).
   */
  onStatus(cb: StatusListener): () => void;
  /** Free what the kit created (the stage and its instance, caches, listeners). Idempotent. */
  dispose(): void;
  /** Probe / dev access. */
  readonly debug: { fetcher: ChargenSetFetcher; controller: PreviewController; stage(): PreviewStage | null; /** The doll's open view (a probe's handle for timing a draw). */ view(): CreatureView | null; /** The emitters the figure's DefaultScript started. */ effectsStarted(): readonly EmitterStart[]; frames(): number; heading(): number; /** Settles once the stage is up or has failed. */ ready: Promise<void> };
}

export interface CharacterPreview extends PreviewBase {
  /** Show the creator's choices (dreamweave/onboarding creatorCharacterInfo(...).appearance). */
  setAppearance(heritage: number, gender: number, appearance: AppearanceInfo): Promise<void>;
  /** The pointer / keyboard rests on an option (null = it left): its pieces are fetched after 150 ms. */
  prefetchIntent(delta: AppearanceDelta | null): void;
  /**
   * Real colours for the creator's swatches (see ./swatches.ts): each ref's colour as `#rrggbb` from the set's palette
   * data for that heritage + sex, null where the set does not carry it. Fetches the palettes it needs. A colour the set does not carry is null; a failed fetch REJECTS (transient: ask again later).
   */
  swatchColors(heritage: number, gender: number, refs: readonly SwatchRef[]): Promise<Array<string | null>>;
}

export interface LookPreview extends PreviewBase {
  /**
   * Show a character's summary `look` (contract v1, as received) for its heritage + sex (the summary's
   * character fields). Pieces the set lacks fall back to the base figure ('partial'); null draws the default figure.
   * `{ useLocal: true }` first reads those pieces from the player's own portal.dat (only with `localPortal` given).
   */
  setLook(look: CharacterLook | null, owner: LookOwner, opts?: LookOptions): Promise<void>;
}

export interface LookPreviewOptions extends PreviewOptions {
  /** The player's own portal.dat (localPortal.ts createLocalPortal). The select doll only; absent = hosted set only. */
  localPortal?: LocalPortalLike | null;
}

/** One zoom notch, as a fraction of the full-body -> face travel. */
export const ZOOM_NOTCH = 0.25;
/** Radians of turn per CSS pixel of drag. */
export const DRAG_RADIANS_PER_PX = 0.01;
/** The canvas buffer's largest side, in device pixels. */
export const MAX_BUFFER_SIDE = 4096;
/** Above this zoom the view holds the rest pose (gmCGAppearancePage: zoomed in = StopAnimation). */
const REST_ZOOM = 0.5;

const lerp3 = (a: AcVec3, b: AcVec3, t: number): AcVec3 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));

const defaultFrames: FrameScheduler = {
  request: (cb) => requestAnimationFrame(cb),
  cancel: (h) => cancelAnimationFrame(h),
};

/** A ResizeObserverEntry's CSS content size (contentBoxSize is an array in current browsers, an object in old ones). */
function entrySize(e: ResizeObserverEntry | undefined): { w: number; h: number } | null {
  if (!e) return null;
  const box = e.contentBoxSize as unknown as ResizeObserverSize | ReadonlyArray<ResizeObserverSize> | undefined;
  const b = Array.isArray(box) ? box[0] : (box as ResizeObserverSize | undefined);
  if (b && b.inlineSize > 0 && b.blockSize > 0) return { w: b.inlineSize, h: b.blockSize };
  if (e.contentRect && e.contentRect.width > 0 && e.contentRect.height > 0) return { w: e.contentRect.width, h: e.contentRect.height };
  return null;
}

/** How often the preview looks whether the early links are done, and the fewest looks the text stays for. */
export const ASSETS_LOOK_MS = 100;
export const ASSETS_MIN_LOOKS = 3;

class PreviewView {
  readonly fetcher: ChargenSetFetcher;
  readonly figures: PreviewFigures;
  readonly controller: PreviewController;
  private readonly animator: PreviewAnimator;
  private readonly effects: PreviewEffects;
  private readonly timers: { setTimer(fn: () => void, ms: number): unknown; clearTimer(h: unknown): void };
  private animRetry: unknown = null;
  private animRetries = 0;
  private readonly frameSched: FrameScheduler | null;
  private readonly dpr: () => number;
  private heading = APPEARANCE_INITIAL_HEADING;
  private zoomT: number;
  private zoomTarget: number;
  private heritage = 1;
  /** The shown figure's ObjScale (ShownFigure.objScale): the figure is drawn at it and the camera scaled with it. */
  private objScale = 1;
  private mode: 'idle' | 'rest' | null = null;
  private raf: number | null = null;
  private last = 0;
  private dirty = true;
  /** The frame time of the last draw (the effects-only frame cap). */
  private lastDrawAt = 0;
  /** Whether the effects were live last frame (their end needs one more draw). */
  private effectsLive = false;
  private lost = false;
  private readonly links: DoorLinks;
  private readonly leases = new Set<DoorLease>();
  private readonly says = new Set<() => void>();
  private assets = false;
  /** A figure has been asked for, so there is something to say about it. */
  private asked = false;
  private assetsTimer: unknown = null;
  /** Looks at the text since there was a figure to show. */
  private looks = 0;
  /** Tells the gate that no first figure is waited for any more. */
  private figureDone: (() => void) | null = null;
  private cancelDraw: (() => void) | null = null;
  private disposed = false;
  private frameCount = 0;
  /** The canvas size the kit last set (an observed CSS size equal to it is the canvas echoing its attributes). */
  private lastBuffer: { w: number; h: number } | null = null;
  /** Set by our own resize until the next observer callback: only that callback can be the echo of it. */
  private awaitingEcho = false;
  private echoWarned = false;
  private readonly cleanups: Array<() => void> = [];
  /** The acgl2 stage and the doll's view on it (null until the stage is up, or for good when it could not start). */
  private stage: PreviewStage | null = null;
  /** Tells a stage that is still being built to give up (`dispose`). */
  private readonly stageAbort = new AbortController();
  private view: CreatureView | null = null;
  /** Whether a figure is on the view (the loop draws only then). */
  private hasFigure = false;
  /** The last figure handed to the view (a reopened view shows it again). */
  private shownFigure: ShownFigure | null = null;
  /** A figure asked for while the context was lost (or its programs were relinking): shown by `onRestored`. */
  private heldFigure: ShownFigure | null = null;
  /** Settles once the stage is up or has failed. */
  readonly ready: Promise<void>;
  /** Set when there is no WebGL (or the stage died): the kit is inert and reports 'unavailable'. */
  fatal: string | null = null;
  /** Subscribers, told once if the stage can not start or stops. */
  private readonly subs = new Set<StatusListener>();
  private readonly resident: PreviewFigures['fetcher']['resident'];

  constructor(private readonly canvas: HTMLCanvasElement, opts: PreviewOptions, local: LocalPortalLike | null = null) {
    this.fetcher = opts.fetcher ?? new ChargenSetFetcher({ baseUrl: opts.baseUrl, fetch: opts.fetch });
    this.resident = this.fetcher.resident;
    this.figures = new PreviewFigures(this.fetcher, { local, setTimer: opts.env?.setTimer, clearTimer: opts.env?.clearTimer });
    const show = (f: ShownFigure): ShowResult => this.showFigure(f);
    this.controller = opts.createController
      ? opts.createController(this.figures, show, opts.env)
      : new PreviewController(this.figures, show, opts.env, () => this.turn());
    this.links = opts.links ?? doorLinks;
    this.controller.onStatus((s) => { if (s.state === 'unavailable') this.figureDone?.(); });
    this.animator = opts.createAnimator ? opts.createAnimator(this.figures) : new ChargenViewAnimator(this.figures.db);
    this.timers = opts.env ?? { setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) };
    this.zoomT = this.zoomTarget = opts.zoomedIn ? 1 : 0;
    this.dpr = opts.devicePixelRatio ?? (() => (typeof window !== 'undefined' && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1));
    this.frameSched = opts.frames ?? (typeof requestAnimationFrame !== 'undefined' ? defaultFrames : null);
    // The figure's DefaultScript (the Umbraen smoke body and eyes): effects.ts.
    this.effects = opts.createEffects
      ? opts.createEffects(this.figures)
      : createPreviewEffects({ db: this.figures.db, setupDefaultScript: (id) => this.figures.setups.loadSetupModel(id)?.defaultScript });

    const RO = opts.ResizeObserver === undefined ? (typeof ResizeObserver !== 'undefined' ? ResizeObserver : null) : opts.ResizeObserver;
    if (RO) {
      const ro = new RO((entries) => this.resize(entries[entries.length - 1]));
      ro.observe(canvas);
      this.cleanups.push(() => ro.disconnect());
    }
    if (opts.input !== false) this.attachInput();
    this.resize();
    // The stage comes up asynchronously (the acgl2 module loads on demand); a request made meanwhile waits for it (`ready`).
    const hooks = {
      onLost: () => { this.lost = true; this.stopLoop(); },
      onRestored: () => {
        this.lost = false;
        const held = this.heldFigure;
        this.heldFigure = null;
        // Refused with no view at all: the stage did not come back, and the request was already answered as taken.
        if (held && !this.showFigure(held).ok && !this.currentView()) this.viewStopped();
        this.dirty = true; this.resize(); this.wake();
      },
      signal: this.stageAbort.signal,
      turn: () => this.turn(),
    };
    if (this.links.remaining()) this.showAssets();
    // The stage asks its context from the first call on: it is built under one lease, given back once its programs are linked and read, or it failed.
    const lease = this.turn();
    // async: a factory that throws becomes a rejection, so the lease below is given back.
    const build = async (): Promise<PreviewStage> => {
      if (this.disposed) throw new Error('closed');
      return (opts.createStage ?? createStandaloneStage)(this.figures.db, hooks);
    };
    this.ready = (lease.now ? build() : lease.granted.then(build)).then(
      (st) => {
        lease.release();
        if (this.disposed) { st.dispose(); return; }
        this.stage = st;
        this.wake();
      },
      (e: unknown) => {
        lease.release();
        if (!this.disposed) this.fail(`WebGL is not available (${e instanceof Error ? e.message : String(e)})`);
      },
    );
  }

  // -- taking turns with the world's early links (doorLinks.ts) ------------

  /** A lease that ends with the preview at the latest. */
  private turn(): DoorLease {
    const lease = this.links.lease();
    this.leases.add(lease);
    return { now: lease.now, granted: lease.granted, release: () => { this.leases.delete(lease); lease.release(); } };
  }

  /** While the stage waits for its turn behind the world's links, the figure's files are fetched already (the fetcher gives the later ask the same one). */
  fetchAhead(heritage: number, gender: number): void {
    this.ask();
    if (this.links.remaining()) void this.fetcher.pack(heritage, gender).catch(() => undefined); // the request that follows reports it
  }

  /** There is a figure to show. Without one (an account with no character) there is nothing to say. */
  private ask(): void {
    if (this.asked) return;
    this.asked = true;
    if (this.fatal === null && !this.disposed) this.figureDone = this.links.expectFigure();
    if (this.assets) this.tellAll();
  }

  /** "Loading game assets" while the door has links left, and for no less than a few looks. */
  private showAssets(): void {
    if (this.assets) return;
    this.assets = true;
    this.looks = 0;
    this.watch();
    this.tellAll();
  }

  /** Looks until the links are done: the text leaves once the door has none left, the motion starts once there are none at all. */
  private watch(): void {
    if (this.assetsTimer !== null) return;
    this.assetsTimer = this.timers.setTimer(() => {
      this.assetsTimer = null;
      if (this.disposed) return;
      if (this.assets) {
        if (this.asked) this.looks++;
        if (!this.links.remaining() && (!this.asked || this.looks >= ASSETS_MIN_LOOKS)) { this.assets = false; this.tellAll(); }
      }
      if (!this.links.linking()) {
        this.dirty = true;
        this.wake(); // the idle animation starts
        if (!this.assets) return;
      }
      this.watch();
    }, ASSETS_LOOK_MS);
  }

  private tellAll(): void { for (const say of [...this.says]) { try { say(); } catch { /* a listener's failure is its own */ } } }

  /** The stage can not start or has died: the kit is inert from now on and every subscriber hears it once. */
  private fail(reason: string): void {
    if (this.fatal !== null) return;
    this.fatal = reason;
    this.figureDone?.();
    this.stopLoop();
    // "Unavailable" is the last word: nothing of the loading text may follow it.
    this.assets = false;
    if (this.assetsTimer !== null) this.timers.clearTimer(this.assetsTimer);
    this.assetsTimer = null;
    this.controller.dispose();
    for (const cb of [...this.subs]) { try { cb({ state: 'unavailable', reason }); } catch { /* a listener's failure is its own */ } }
  }

  rotate(deltaRad: number): void {
    if (!Number.isFinite(deltaRad) || !deltaRad) return;
    this.heading = (this.heading + (deltaRad * 180) / Math.PI) % 360;
    this.dirty = true;
    this.wake();
  }

  zoom(step: number): void {
    if (!Number.isFinite(step)) return;
    this.zoomTarget = clamp01(this.zoomTarget + step * ZOOM_NOTCH);
    this.wake();
  }

  onStatus(cb: StatusListener): () => void {
    if (this.fatal) { cb({ state: 'unavailable', reason: this.fatal }); return () => undefined; }
    let last: PreviewStatus | null = null;
    const say = (): void => {
      if (this.assets && this.asked && last?.state !== 'unavailable') cb({ state: 'assets' });
      else if (last !== null) cb(last);
      else if (this.asked) cb({ state: this.hasFigure ? 'ready' : 'loading' });
    };
    const off = this.controller.onStatus((s) => { last = s; say(); });
    this.subs.add(cb);
    this.says.add(say);
    if (this.assets) say();
    return () => { off(); this.subs.delete(cb); this.says.delete(say); };
  }

  frames(): number { return this.frameCount; }

  /** The figure's current heading in degrees (positive = clockwise seen from above). */
  headingDegrees(): number { return this.heading; }

  get isDisposed(): boolean { return this.disposed; }
  currentStage(): PreviewStage | null { return this.stage; }
  currentView(): CreatureView | null { return this.view !== null && !this.view.closed ? this.view : null; }
  effectsStarted(): readonly EmitterStart[] { return this.effects.started(); }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stageAbort.abort();
    this.stopLoop();
    this.controller.dispose();
    this.subs.clear();
    for (const c of this.cleanups.splice(0)) { try { c(); } catch { /* already gone */ } }
    this.clearAnimRetry();
    if (this.assetsTimer !== null) this.timers.clearTimer(this.assetsTimer);
    this.cancelDraw?.();
    this.figureDone?.();
    for (const lease of this.leases) lease.release();
    this.leases.clear();
    this.says.clear();
    this.animator.dispose();
    this.effects.detach();
    this.effects.dispose();
    try { this.view?.close(); } catch { /* the stage is going away */ }
    this.view = null;
    this.figures.dispose();
    this.stage?.dispose();
    this.stage = null;
  }

  // -- figure -------------------------------------------------------------

  /** The doll's view, opened (or reopened after the instance closed it); null when the stage can not give one. */
  private ensureView(): CreatureView | null {
    const stage = this.stage;
    if (!stage) return null;
    if (this.view === null || this.view.closed) {
      this.view = stage.open();
      this.hasFigure = false;
      if (this.view === null) return null;
    }
    return this.view;
  }

  private showFigure(f: ShownFigure): ShowResult {
    if (this.disposed) return { ok: false, misses: [] };
    this.ask();
    // The new name is already up, so the last character must not stand under it while this one waits for the context.
    if (this.lost) { this.heldFigure = f; this.blank(); return { ok: true, misses: [] }; }
    const view = this.ensureView();
    if (!view) return { ok: false, misses: [] };
    this.resident.takeMisses();
    // The world's ObjScale (figure.ts sexObjScale), as the world sets it on the player's model, BEFORE the script starts: its emitter offsets
    // are authored for the scaled body and ride the part's unscaled frame (the Empyrean eye glow sat on the forehead of an unscaled head).
    // draw() scales the camera by the same factor, so the body frames exactly as the retail creator's camera table has it.
    const scale = f.objScale !== undefined && Number.isFinite(f.objScale) && f.objScale > 0 ? f.objScale : 1;
    // The view builds the new figure before it drops the old one, so a refused show leaves the previous figure (and its script) on the view.
    let ok = view.setFigure({ ...f.figure, objScale: scale });
    this.hasFigure = ok || (this.hasFigure && !view.closed);
    if (ok) {
      this.effects.detach(); // the old figure's script state goes with its emitters (the view's drop destroyed those)
      this.objScale = scale;
      this.shownFigure = f;
      // Best effort, item by item: an item that does not hang is simply not drawn.
      for (const h of f.held) view.attachItem(h.figure, h.location, h.placement);
      if (f.setupId) this.effects.attach(view, f.setupId);
      if (f.heritage !== this.heritage) this.mode = null;
      this.heritage = f.heritage;
      this.animator.bindHeritage(f.heritage);
      if (this.animator.currentMode === null) this.mode = null;
      this.clearAnimRetry();
      this.animRetries = 0;
      this.syncAnimation();
      this.dirty = true;
      this.wake();
    }
    // A read the view made that missed a file the set names is a coverage hole: the figure is not whole (the controller fetches it and shows once more).
    const misses = this.resident.takeMisses();
    if (ok && misses.some((m) => m.known)) ok = false;
    // While links remain the queue goes on the moment this turn ends, and a later frame would wait for one more: the picture is drawn now.
    if (ok && this.links.linking()) { this.dirty = false; this.draw(0); }
    return { ok, misses };
  }

  private blank(): void {
    this.canvas.getContext('2d')?.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }

  private syncAnimation(): void {
    const want = this.zoomT >= REST_ZOOM ? 'rest' : 'idle';
    if (want === this.mode && this.animator.currentMode !== null) return;
    if (want === 'idle' ? this.animator.start() : this.animator.stop()) { this.mode = want; this.dirty = true; this.clearAnimRetry(); return; }
    // Not startable yet (the animation's file is not resident): try again shortly, a bounded number of times.
    this.mode = null;
    if (this.animRetry === null && this.animRetries < ANIMATION_RETRIES && !this.disposed) {
      this.animRetries++;
      this.animRetry = this.timers.setTimer(() => {
        this.animRetry = null;
        if (this.disposed || !this.hasFigure) return;
        this.syncAnimation();
        this.wake();
      }, ANIMATION_RETRY_MS);
    }
  }

  private clearAnimRetry(): void {
    if (this.animRetry !== null) this.timers.clearTimer(this.animRetry);
    this.animRetry = null;
  }

  // -- loop: a frame only while something moves --------------------------

  private wake(): void {
    if (this.raf !== null || this.disposed || this.lost || this.fatal !== null || !this.stage || !this.frameSched) return;
    this.last = 0;
    this.raf = this.frameSched.request((now) => this.tick(now));
  }

  private tick(now: number): void {
    this.raf = null;
    if (this.disposed || this.lost || this.fatal !== null) return;
    const dt = this.last ? Math.min(0.1, (now - this.last) / 1000) : 0;
    this.last = now;
    // The world's programs are still linking: one picture when one is wanted, in a turn between two links at the door, and no motion.
    if (this.links.linking()) {
      if (this.links.remaining()) this.showAssets(); // the links may have been queued after this preview was made
      this.watch();
      if (this.zoomT !== this.zoomTarget) { this.zoomT = this.zoomTarget; this.dirty = true; }
      if (this.dirty) {
        this.dirty = false;
        this.lastDrawAt = now;
        this.cancelDraw?.();
        this.cancelDraw = this.links.run(() => { if (!this.disposed && !this.lost && this.fatal === null) this.draw(0); });
      }
      return;
    }
    let moving = false;
    if (this.zoomT !== this.zoomTarget) {
      this.zoomT += (this.zoomTarget - this.zoomT) * Math.min(1, dt * 10 || 0.1);
      if (Math.abs(this.zoomTarget - this.zoomT) < 1e-3) this.zoomT = this.zoomTarget;
      this.dirty = true;
      moving = true;
    }
    if (this.hasFigure) {
      this.syncAnimation();
      if (this.animator.update(dt)) this.dirty = true;
      if (this.animator.playing) moving = true;
    }
    // Live emitters keep the loop running while they last (an endless one, the Umbraen smoke, for as long as
    // the figure is up). Alone they redraw at most EFFECTS_FRAME_MS apart: a front door page left open on a
    // figure with an endless emitter need not draw at the display's full rate.
    const effectsLive = this.hasFigure && this.effects.update(dt);
    if (effectsLive) {
      moving = true;
      if (now - this.lastDrawAt >= EFFECTS_FRAME_MS) this.dirty = true;
    } else if (this.effectsLive) {
      // A finite script just ended: draw the frame without its last particles (the cap may have skipped it).
      this.dirty = true;
    }
    this.effectsLive = effectsLive;
    if (this.dirty) { this.draw(dt); this.dirty = false; this.lastDrawAt = now; }
    if (moving && this.frameSched) this.raf = this.frameSched.request((t) => this.tick(t));
  }

  private stopLoop(): void {
    if (this.raf !== null) this.frameSched?.cancel(this.raf);
    this.raf = null;
  }

  private draw(dt: number): void {
    const w = this.canvas.width, h = this.canvas.height;
    if (!w || !h || !this.hasFigure) return;
    const view = this.view;
    if (!view || view.closed) { this.viewStopped(); return; }
    const k = this.objScale;
    const at = lerp3(appearanceZoomedOutCamera(this.heritage), appearanceZoomedInCamera(this.heritage), this.zoomT);
    // The retail table's camera is for an unscaled figure: scaled about the origin with the figure, the body draws exactly as it would
    // unscaled. Only what does not scale with the figure changes: the DefaultScript's emitter offsets and sprite sizes, now in the world's proportions.
    this.camera[0] = at[0] * k; this.camera[1] = at[1] * k; this.camera[2] = at[2] * k;
    view.setCamera(this.camera);
    view.setLight(CHARGEN_VIEW_LIGHT_DIRECTION, CHARGEN_VIEW_LIGHT_INTENSITY);
    const frames = this.animator.frames();
    view.setPose(frames.length > 0 ? (frames as never) : null, this.heading);
    view.stepParticles(dt);
    if (view.draw(this.canvas)) { this.frameCount++; if (this.hasFigure) this.figureDone?.(); return; }
    // Nothing drawn: a lost context keeps the last good frame; a closed view (a fault, the instance gone) leaves the doll absent.
    if (view.closed) this.viewStopped();
  }

  private readonly camera: [number, number, number] = [0, 0, 0];

  /** The view closed under us (a fault, a failed instance): the doll is gone for this session. */
  private viewStopped(): void {
    blankViewCanvas(this.canvas);
    this.hasFigure = false;
    this.fail('The 3D view stopped working.');
  }

  /**
   * Size the canvas to its CSS box x devicePixelRatio (from the ResizeObserver entry when there
   * is one, else the canvas, else its parent), capped at MAX_BUFFER_SIDE. A canvas with no CSS size
   * takes its size from its own width / height attributes, so each resize would feed the next (x dpr per
   * round): an observed size equal to the size the kit just set is that echo, and is ignored.
   */
  private resize(entry?: ResizeObserverEntry): void {
    if (this.disposed) return;
    let css = entrySize(entry);
    if (!css && this.canvas.clientWidth > 0 && this.canvas.clientHeight > 0) css = { w: this.canvas.clientWidth, h: this.canvas.clientHeight };
    const parent = this.canvas.parentElement;
    if (!css && parent && parent.clientWidth > 0 && parent.clientHeight > 0) css = { w: parent.clientWidth, h: parent.clientHeight };
    if (!css) return;
    const dpr = this.dpr();
    // The echo of an unsized canvas arrives in the first observer callback after our own resize, reporting
    // exactly the size we set. Any other callback (a real layout change, even to that size) is honoured.
    const echo = entry !== undefined && this.awaitingEcho;
    if (entry !== undefined) this.awaitingEcho = false;
    if (echo && this.lastBuffer && dpr !== 1 && Math.round(css.w) === this.lastBuffer.w && Math.round(css.h) === this.lastBuffer.h) {
      if (!this.echoWarned) { this.echoWarned = true; console.warn('[frontdoor preview] the canvas has no CSS size: give it one (README)'); }
      return;
    }
    const w = Math.max(1, Math.min(MAX_BUFFER_SIDE, Math.round(css.w * dpr)));
    const h = Math.max(1, Math.min(MAX_BUFFER_SIDE, Math.round(css.h * dpr)));
    if (this.canvas.width === w && this.canvas.height === h) { this.lastBuffer ??= { w, h }; return; }
    // Setting the size clears the 2D canvas: the next frame redraws it.
    this.canvas.width = w;
    this.canvas.height = h;
    this.lastBuffer = { w, h };
    this.awaitingEcho = true;
    this.dirty = true;
    this.wake();
  }

  // -- input --------------------------------------------------------------

  private attachInput(): void {
    let dragId: number | null = null;
    let lastX = 0;
    if (this.canvas.style) this.canvas.style.touchAction = 'none';
    this.listen(this.canvas, 'pointerdown', (e) => {
      const p = e as PointerEvent;
      dragId = p.pointerId; lastX = p.clientX;
      try { this.canvas.setPointerCapture(p.pointerId); } catch { /* synthetic events */ }
    });
    this.listen(this.canvas, 'pointermove', (e) => {
      const p = e as PointerEvent;
      if (p.pointerId !== dragId) return;
      // Dragging right turns the figure's front towards the right: counter-clockwise seen from above, which is negative.
      this.rotate(-(p.clientX - lastX) * DRAG_RADIANS_PER_PX);
      lastX = p.clientX;
    });
    const end = (e: Event): void => { if ((e as PointerEvent).pointerId === dragId) dragId = null; };
    this.listen(this.canvas, 'pointerup', end);
    this.listen(this.canvas, 'pointercancel', end);
    this.listen(this.canvas, 'wheel', (e) => {
      const w = e as WheelEvent;
      if (!w.deltaY) return;
      w.preventDefault();
      this.zoom(w.deltaY < 0 ? 1 : -1);
    }, { passive: false });
  }

  private listen(t: EventTarget, type: string, fn: (e: Event) => void, opts?: AddEventListenerOptions): void {
    t.addEventListener(type, fn, opts);
    this.cleanups.push(() => t.removeEventListener(type, fn, opts));
  }
}

function base(v: PreviewView): PreviewBase {
  return {
    rotate: (d) => v.rotate(d),
    zoom: (s) => v.zoom(s),
    onStatus: (cb) => v.onStatus(cb),
    dispose: () => v.dispose(),
    debug: { fetcher: v.fetcher, controller: v.controller, stage: () => v.currentStage(), view: () => v.currentView(), effectsStarted: () => v.effectsStarted(), frames: () => v.frames(), heading: () => v.headingDegrees(), ready: v.ready },
  };
}

/** The creator's paper doll on `canvas` (a plain canvas: the kit draws into it as 2D pixels). Without WebGL it is inert and reports 'unavailable'. */
export function createCharacterPreview(canvas: HTMLCanvasElement, opts: PreviewOptions = {}): CharacterPreview {
  const v = new PreviewView(canvas, opts);
  return {
    ...base(v),
    setAppearance: async (h, g, a) => { v.fetchAhead(h, g); await v.ready; if (!v.fatal) await v.controller.setAppearance(h, g, a); },
    prefetchIntent: (d) => { if (!v.fatal) v.controller.prefetchIntent(d); },
    swatchColors: async (h, g, refs) => {
      await v.ready;
      if (v.fatal || v.isDisposed) return refs.map(() => null); // no WebGL, or closed: the set is not fetched, so every colour is simply absent
      await v.fetcher.pack(h, g); // a failed fetch rejects: the caller may ask again later
      return resolveSwatches(figureSwatchData(v.figures, h, g), refs);
    },
  };
}

/** A character from a server look snapshot (the character-select screen). Without WebGL it is inert ('unavailable'). */
export function createLookPreview(canvas: HTMLCanvasElement, opts: LookPreviewOptions = {}): LookPreview {
  const v = new PreviewView(canvas, opts, opts.localPortal ?? null);
  return { ...base(v), setLook: async (look, owner, o) => { v.fetchAhead(owner.heritage, owner.gender); await v.ready; if (!v.fatal) await v.controller.setLook(look, owner, o); } };
}

export type { PreviewStatus, AppearanceDelta, CharacterLook, LookOwner, LookOptions };
