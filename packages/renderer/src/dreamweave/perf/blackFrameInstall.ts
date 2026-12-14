/**
 * DreamWeave debug (black-frame watcher): the page wiring. Off unless `?blackframe=1` (perfSwitch.ts `blackFrameOn`) or
 * `acDebug.blackFrame(true)`; main.ts constructs a `BlackFrameControl` only behind DW_DIAG_BUILD, and `enable()` is the ONLY
 * thing that installs anything.
 *
 * What enable() does: it shadows `sceneManager.render` and `sceneManager.skipDraw` with instance wrappers (disable() deletes
 * them again), adds listeners (canvas context loss/restore, window resize, document visibility) and a MutationObserver for
 * full-screen overlays. Nothing is patched in SceneManager, GfxPipeline or main.ts's frame loop, so with the switch off there is no
 * hook, no branch and no allocation: the code is not even running.
 *
 * Per frame (when on): the render wrapper notes whether the world draw ran (three's `info.render.frame` moved) and which skip
 * path was taken, then schedules ONE microtask. That microtask runs when the rAF callback has returned, after everything
 * else in the frame (dynamic resolution's pixel-ratio step included) and before the browser composites, so the canvas holds the
 * frame exactly as it would be presented. It records the facts and queues this frame's read (blackFrameSampler.ts). The finished
 * reads are collected at the START of the NEXT frame (before that frame's draw), so the read-back never waits on commands the
 * game has just queued. It reads state and never writes to the renderer, the scene or the canvas; the only GL state it touches
 * is the pixel-pack buffer binding, restored to null. The one other hook is an observer on `renderer.setPixelRatio` (it counts
 * the call and notes one made after the draw, then calls straight through: it never changes when or whether the ratio is applied).
 *
 * A throw inside the watcher never reaches the game: it is logged as an event, and after MAX_CONSECUTIVE_ERRORS frames in a row
 * with an error the watcher switches itself off and says so once.
 *
 * A frame the world did not draw and the tab's background beat (the hidden tab's no-draw step) are told apart by what
 * `skipDraw` is called for: the beat is counted and not recorded as a frame.
 */
import { BlackFrameWatcher, FF, SKIP, newFrameFacts, incidentLines, type FrameFacts, type Incident, type FrameRow, type WatcherEvent, type WatcherOptions } from './blackFrameWatcher.js';
import { PboRowSampler, type SamplerGL } from './blackFrameSampler.js';
import { acgl2FrameCount } from '../acgl2/frameCount.js';
import { OverlayWatcher, describeElement, type OverlayEnv } from './blackFrameOverlays.js';

/** The world canvas parts the wiring reads (structural: scene/WorldCanvas.ts satisfies it). */
export interface BlackFrameRenderer {
  readonly domElement: { width: number; height: number; style?: { visibility?: string }; addEventListener(t: string, fn: () => void): void; removeEventListener(t: string, fn: () => void): void };
  getPixelRatio(): number;
  /** Observed (wrapped) while the watcher is on; always called straight through. */
  setPixelRatio(value: number): void;
  /** Absent on the world canvas (it is always the canvas, never a render target). */
  getRenderTarget?(): unknown;
  getContext(): SamplerGL;
  /** Absent on the world canvas: three draws nothing there, so there are no counters; the facts read zeros. */
  readonly info?: { readonly render: { readonly calls: number; readonly triangles: number; readonly frame: number }; readonly memory: { readonly textures: number } };
}

/** The SceneManager parts the wiring shadows and reads. */
export interface BlackFrameSceneHost {
  render(): void;
  skipDraw(): void;
  readonly renderer: BlackFrameRenderer | null;
  readonly indoorView: unknown;
  /** Read only (the counters and the current step); null until the first window is set. */
  readonly dynamicResolution?: {
    readonly changes: number; readonly sheds: number; readonly restores: number;
    readonly ratio: number; readonly distanceSteps: number; readonly atRatioFloor: boolean;
  } | null;
}

/** Page state the wiring cannot get from the scene host. Every method is a plain read. */
export interface BlackFramePage {
  worldHiddenByPortalSpace(): boolean;
  portalSpaceCovering(): boolean;
  portalTunnelRevealPending(): boolean;
  teleportBusy(): boolean;
  /** TeleportAnimState, or -1. */
  portalState(): number;
  /** The Enhanced Graphics controller once it exists (null before, or outside the DreamWeave edition). */
  gfx(): { subscribe(fn: (s: { chosen: string; active: string }) => void): () => void; get(): { chosen: string; active: string } } | null;
  /** The Enhanced pipeline's target-allocation counter: constant 0 now (GfxPipeline owns no GPU targets under acgl2). */
  gfxAllocEpoch(): number;
  /** Extra context for an incident (build id, renderer name, flags), without any credentials. */
  extraContext?(): unknown;
}

export interface BlackFrameEnv {
  now(): number;
  /** queueMicrotask. */
  microtask(fn: () => void): void;
  win: { addEventListener(t: string, fn: () => void): void; removeEventListener(t: string, fn: () => void): void; innerWidth: number; innerHeight: number };
  doc: {
    readonly visibilityState: string;
    addEventListener(t: string, fn: () => void): void;
    removeEventListener(t: string, fn: () => void): void;
    elementsFromPoint?(x: number, y: number): unknown[];
  } & OverlayEnv['doc'];
  overlay: Pick<OverlayEnv, 'MutationObserver' | 'getComputedStyle'>;
  warn?: WatcherOptions['warn'];
  clock?: WatcherOptions['clock'];
}

/** Frames in a row with a watcher error after which it switches itself off. */
export const MAX_CONSECUTIVE_ERRORS = 5;

export const GFX_PRESET_CODE: Readonly<Record<string, number>> = { classic: 0, low: 1, medium: 2, high: 3 };

/** What acDebug and `__ac.blackFrame` expose. */
export interface BlackFrameControl {
  readonly on: boolean;
  /** Install the hooks and start recording. Returns false when there is no renderer or it is already on. */
  enable(): boolean;
  /** Remove every hook. The incidents recorded so far stay readable. */
  disable(): void;
  incidents(): Incident[];
  /** One JSON document: the constants in force, counters, incidents, events. */
  exportJson(): string;
  stats(): ReturnType<BlackFrameWatcher['stats']> | null;
  recent(n?: number): FrameRow[];
  events(): WatcherEvent[];
  summaryLines(): string[];
  clear(): void;
}

interface Session {
  /** Page facts for an incident raised while this session is on. */
  context(): unknown;
  /** Remove every hook, free the GL objects, stop the observers. */
  stop(): void;
}

export function createBlackFrameControl(host: BlackFrameSceneHost, page: BlackFramePage, env: BlackFrameEnv): BlackFrameControl {
  let session: Session | null = null;
  /** ONE watcher for the life of the page: enable() after disable() continues it, so earlier incidents are never lost. */
  let watcher: BlackFrameWatcher | null = null;
  let sessionContext: (() => unknown) | null = null;

  const control: BlackFrameControl = {
    get on() { return session !== null; },
    enable() {
      if (session) return false;
      const renderer = host.renderer;
      if (!renderer) return false;
      if (!watcher) watcher = new BlackFrameWatcher({ now: env.now, clock: env.clock, warn: env.warn, context: () => sessionContext?.() ?? null });
      watcher.beginSession();
      session = start(host, renderer, page, env, watcher, () => control.disable());
      sessionContext = session.context;
      return true;
    },
    disable() {
      const s = session;
      session = null;
      sessionContext = null;
      if (!s) return;
      s.stop();
      watcher?.event('watcher-off');
      watcher?.flushPending();
    },
    incidents: () => watcher?.incidents() ?? [],
    exportJson: () => (watcher ?? new BlackFrameWatcher()).exportJson(page.extraContext?.()),
    stats: () => watcher?.stats() ?? null,
    recent: (n) => watcher?.recent(n) ?? [],
    events: () => watcher?.events() ?? [],
    summaryLines: () => {
      const s = watcher?.stats();
      const head = `Black-frame watcher ${session ? 'on' : 'off'}: ${s ? `${s.frames} frames, ${s.lumaResults} sampled, ${s.incidents} incident(s)` : 'never ran (open the page with ?blackframe=1)'}.`;
      return [head, ...(watcher ? incidentLines(watcher.incidents()) : [])];
    },
    clear: () => { watcher?.clear(); },
  };
  return control;
}

const NO_INFO = { render: { calls: 0, triangles: 0, frame: 0 }, memory: { textures: 0 } } as const;

function start(host: BlackFrameSceneHost, renderer: BlackFrameRenderer, page: BlackFramePage, env: BlackFrameEnv, watcher: BlackFrameWatcher, selfDisable: () => void): Session {
  const undo: Array<() => void> = [];
  const canvas = renderer.domElement;
  const gl = renderer.getContext();
  const info = renderer.info ?? NO_INFO;
  const facts: FrameFacts = newFrameFacts();

  const warn = env.warn ?? ((line: string) => { console.warn(line); });
  const overlays = new OverlayWatcher(
    { doc: env.doc, MutationObserver: env.overlay.MutationObserver, getComputedStyle: env.overlay.getComputedStyle, viewport: () => ({ w: env.win.innerWidth, h: env.win.innerHeight }) },
    (kind, detail) => watcher.event(kind, detail),
  );

  // Calls to renderer.setPixelRatio (observed below). Each one rewrites canvas.width/height, which clears the drawing buffer.
  let prCalls = 0;
  const context = (): unknown => {
    const cx = env.win.innerWidth / 2, cy = env.win.innerHeight / 2;
    let covering: string[] = [];
    try { covering = (env.doc.elementsFromPoint?.(cx, cy) ?? []).slice(0, 5).map(describeElement); } catch { /* none */ }
    const g = page.gfx()?.get();
    const dr = host.dynamicResolution;
    return {
      canvas: { width: canvas.width, height: canvas.height, drawingBuffer: `${gl.drawingBufferWidth}x${gl.drawingBufferHeight}`, pixelRatio: renderer.getPixelRatio(), contextLost: gl.isContextLost() },
      gfx: g ? { chosen: g.chosen, active: g.active } : null,
      visibility: env.doc.visibilityState,
      atScreenCentre: covering,
      overlays: overlays.shown(),
      portal: { covering: page.portalSpaceCovering(), worldHidden: page.worldHiddenByPortalSpace(), revealPending: page.portalTunnelRevealPending(), state: page.portalState() },
      dynamicResolution: dr ? { changes: dr.changes, sheds: dr.sheds, restores: dr.restores, ratio: dr.ratio, distanceSteps: dr.distanceSteps, atRatioFloor: dr.atRatioFloor } : null,
      pixelRatioCalls: prCalls,
      page: page.extraContext?.() ?? null,
    };
  };

  /** A fresh sampler (also after a context restore: the dead context's buffers are useless). */
  const makeSampler = (): PboRowSampler => {
    const s: PboRowSampler = new PboRowSampler(
      gl,
      (frame) => watcher.setLuma(frame, s.mean, s.peak, s.alpha),
      (frame) => watcher.noteSampleSkipped(frame),
    );
    return s;
  };
  let sampler = makeSampler();

  // ---- per-frame accumulators (the render wrapper fills them, the microtask consumes them) ----
  let open = false;
  let endScheduled = false;
  /** Doubles live in a typed array, not in closure variables: a closure `let` holding a double is re-boxed (allocated) on every store. */
  const clock = new Float64Array(3);
  let drew = false;
  let skip: number = SKIP.none;
  let threw = false;
  let wBegin = 0, hBegin = 0;
  let wAfterDraw = -1, hAfterDraw = -1;
  let lastEndW = -1, lastEndH = -1;
  let lastRenderFrame = info.render.frame;
  let lastTextures = info.memory.textures;
  let lastEpoch = page.gfxAllocEpoch();
  let lastDrChanges = host.dynamicResolution ? host.dynamicResolution.changes : 0;
  let prAfterDraw = false;
  let stopped = false;
  let errStreak = 0;
  let failedThisFrame = false;
  let errorWarned = false;
  let lastPortalState = page.portalState();
  let lastPortalBits = -1;
  let gfxActive = -1;
  let gfxDirty = false;
  let ctxEvent = false;
  let inRender = false;
  let skippedInRender = false;
  let gfxUnsub: (() => void) | null = null;

  const portalBits = (): number =>
    (page.portalSpaceCovering() ? 1 : 0) | (page.worldHiddenByPortalSpace() ? 2 : 0) | (page.portalTunnelRevealPending() ? 4 : 0) | (page.teleportBusy() ? 8 : 0);

  /** A watcher error: logged as an event, the pack binding restored, and after MAX_CONSECUTIVE_ERRORS frames in a row the watcher goes off. Never rethrown. */
  const fail = (where: string, e: unknown): void => {
    failedThisFrame = true;
    errStreak++;
    try { gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null); } catch { /* the context is gone */ }
    try { watcher.event('watcher-error', { where, error: String(e), streak: errStreak }); } catch { /* nothing more to do */ }
    if (!errorWarned) { errorWarned = true; try { warn(`[dw-blackframe] watcher error in ${where}: ${String(e)} (it keeps running; it switches itself off after ${MAX_CONSECUTIVE_ERRORS} frames in a row with an error)`); } catch { /* none */ } }
    if (errStreak >= MAX_CONSECUTIVE_ERRORS) {
      try { warn(`[dw-blackframe] switched off after ${errStreak} consecutive frames with a watcher error (last: ${String(e)}); the incidents so far stay readable`); } catch { /* none */ }
      selfDisable();
    }
  };

  const beginFrame = (): void => {
    if (open || stopped) return;
    open = true;
    clock[0] = env.now();
    drew = false;
    skip = SKIP.unknown;
    threw = false;
    wBegin = canvas.width;
    hBegin = canvas.height;
    wAfterDraw = -1;
    hAfterDraw = -1;
    prAfterDraw = false;
    if (!endScheduled) { endScheduled = true; env.microtask(endFrame); }
    // Collect the finished reads BEFORE this frame's draw: the commands the game queues next are not in the queue yet, so a
    // read that has to wait for the GPU waits for nothing of ours.
    clock[2] = 0;
    try { sampler.poll(); clock[2] = (env.now() - clock[0]) * 1000; } catch (e) { fail('poll', e); }
  };

  const endFrame = (): void => {
    endScheduled = false;
    if (!open) return;
    open = false;
    if (stopped) return;
    try {
      endFrameBody();
      if (!failedThisFrame) errStreak = 0;
    } catch (e) {
      fail('endFrame', e);
    }
    failedThisFrame = false;
  };

  const endFrameBody = (): void => {
    clock[1] = env.now();
    if (gfxUnsub === null) {
      const g = page.gfx();
      if (g) {
        gfxActive = GFX_PRESET_CODE[g.get().active] ?? -1;
        gfxUnsub = g.subscribe((s) => {
          gfxActive = GFX_PRESET_CODE[s.active] ?? -1;
          gfxDirty = true;
          watcher.event('gfx', { chosen: s.chosen, active: s.active });
        });
        undo.push(gfxUnsub);
      }
    }
    const w = canvas.width, h = canvas.height;
    let flags = 0;
    if (host.indoorView) flags |= FF.indoor;
    if (lastEndW >= 0 && (wBegin !== lastEndW || hBegin !== lastEndH)) flags |= FF.resizedBeforeDraw;
    if (drew && wAfterDraw >= 0 && (w !== wAfterDraw || h !== hAfterDraw)) flags |= FF.resizedAfterDraw;
    const dr = host.dynamicResolution;
    const drChanges = dr ? dr.changes : 0;
    if (drChanges !== lastDrChanges) { flags |= FF.drApplied; lastDrChanges = drChanges; }
    if (prAfterDraw) flags |= FF.pixelRatioAfterDraw;
    const epoch = page.gfxAllocEpoch();
    if (epoch !== lastEpoch) { flags |= FF.targetAlloc; lastEpoch = epoch; }
    if (gfxDirty) { flags |= FF.gfxChanged; gfxDirty = false; }
    const lost = gl.isContextLost();
    if (lost || ctxEvent) flags |= FF.contextLost;
    ctxEvent = false;
    const hidden = env.doc.visibilityState !== 'visible';
    if (hidden) flags |= FF.docHidden;
    const pb = portalBits();
    if (pb & 1) flags |= FF.portalCovering;
    if (pb & 2) flags |= FF.worldHiddenByPortal;
    if (pb & 4) flags |= FF.tunnelRevealPending;
    if (pb & 8) flags |= FF.teleportBusy;
    const ps = page.portalState();
    if (pb !== lastPortalBits || ps !== lastPortalState) {
      if (lastPortalBits >= 0) watcher.event('portal', { covering: !!(pb & 1), worldHidden: !!(pb & 2), revealPending: !!(pb & 4), teleportBusy: !!(pb & 8), state: ps });
      lastPortalBits = pb;
      lastPortalState = ps;
    }
    const renderFrame = info.render.frame;
    if (!drew && renderFrame !== lastRenderFrame) flags |= FF.nonWorldRender;
    lastRenderFrame = renderFrame;
    const bound = drew && (renderer.getRenderTarget?.() ?? null) !== null;
    if (bound) flags |= FF.targetLeftBound;
    // On screen for the player: not hidden, and not under the opaque portal tunnel (the reveal-pending tunnel is not yet up).
    const covered = (pb & 1) !== 0 && (pb & 4) === 0;
    const shown = !hidden && !covered && canvas.style?.visibility !== 'hidden';
    if (shown) flags |= FF.canvasVisible;
    const tex = info.memory.textures;
    facts.t = clock[0];
    facts.drew = drew;
    facts.skip = drew ? SKIP.none : (threw ? SKIP.threw : (lost ? SKIP.contextLost : skip));
    facts.flags = flags;
    facts.calls = info.render.calls;
    facts.triangles = info.render.triangles;
    facts.canvasW = w;
    facts.canvasH = h;
    facts.dpr = renderer.getPixelRatio();
    facts.texDelta = tex - lastTextures;
    facts.portalState = ps;
    facts.gfxActive = gfxActive;
    facts.costUs = 0;
    facts.drChanges = drChanges;
    facts.drDistance = dr ? dr.distanceSteps : 0;
    facts.pixelRatioCalls = prCalls;
    lastTextures = tex;
    lastEndW = w;
    lastEndH = h;
    const frame = watcher.record(facts);
    // The read covers the real drawing buffer, which the browser may have clamped below the canvas attribute size.
    if (drew && !bound && !lost) sampler.issue(frame, gl.drawingBufferWidth, gl.drawingBufferHeight);
    watcher.setCost(frame, clock[2] + (env.now() - clock[1]) * 1000);
  };

  // ---- the two shadows ----
  const origRender = host.render;
  const origSkip = host.skipDraw;
  const h = host as unknown as Record<string, unknown>;
  const hadRender = Object.prototype.hasOwnProperty.call(h, 'render');
  const hadSkip = Object.prototype.hasOwnProperty.call(h, 'skipDraw');
  const wrappedRender = (): void => {
    beginFrame();
    const f0 = info.render.frame, g0 = acgl2FrameCount();
    inRender = true;
    skippedInRender = false;
    try {
      origRender.call(host);
    } catch (e) {
      threw = true;
      throw e;
    } finally {
      inRender = false;
    }
    if (info.render.frame !== f0 || acgl2FrameCount() !== g0) { // an acgl2 world frame never bumps three's counter: acgl2's own frame count is the sign of a draw
      drew = true;
      skip = SKIP.none;
      wAfterDraw = canvas.width;
      hAfterDraw = canvas.height;
    } else {
      skip = skippedInRender ? SKIP.canvasHidden : SKIP.unknown;
    }
  };
  const wrappedSkip = (): void => {
    origSkip.call(host);
    if (inRender) { skippedInRender = true; return; }
    if (env.doc.visibilityState !== 'visible' && !page.worldHiddenByPortalSpace()) { watcher.noteBackgroundBeat(); return; }
    beginFrame();
    skip = page.worldHiddenByPortalSpace() ? SKIP.portalSpace : SKIP.noDraw;
  };
  h.render = wrappedRender;
  h.skipDraw = wrappedSkip;
  undo.push(() => {
    if (h.render === wrappedRender) { if (hadRender) h.render = origRender; else delete h.render; }
    if (h.skipDraw === wrappedSkip) { if (hadSkip) h.skipDraw = origSkip; else delete h.skipDraw; }
  });

  // An observer on setPixelRatio: counts the call, notes one made after this frame's draw, and calls straight through with the same
  // argument and `this`. (three defines it as an instance property; restore either way.)
  const r = renderer as unknown as Record<string, unknown>;
  const origSetPixelRatio = renderer.setPixelRatio;
  const hadSetPixelRatio = Object.prototype.hasOwnProperty.call(r, 'setPixelRatio');
  const observedSetPixelRatio = (value: number): void => {
    prCalls++;
    if (open && drew) prAfterDraw = true;
    origSetPixelRatio.call(renderer, value);
  };
  r.setPixelRatio = observedSetPixelRatio;
  undo.push(() => {
    if (r.setPixelRatio === observedSetPixelRatio) { if (hadSetPixelRatio) r.setPixelRatio = origSetPixelRatio; else delete r.setPixelRatio; }
  });

  // ---- events ----
  // Every GL object the sampler holds belongs to the context that just died: drop them (and the pending fences) on loss, and
  // start a fresh sampler on restore, or the next reads would bind dead buffers and report the last picture from before the loss.
  const onLost = (): void => { ctxEvent = true; watcher.event('context-lost'); try { sampler.contextLost(); } catch { /* nothing to drop */ } };
  const onRestored = (): void => {
    ctxEvent = true;
    watcher.event('context-restored');
    try { sampler.contextLost(); sampler = makeSampler(); } catch (e) { fail('context-restored', e); }
  };
  canvas.addEventListener('webglcontextlost', onLost);
  canvas.addEventListener('webglcontextrestored', onRestored);
  undo.push(() => { canvas.removeEventListener('webglcontextlost', onLost); canvas.removeEventListener('webglcontextrestored', onRestored); });
  const onResize = (): void => { watcher.event('window-resize', { inner: `${env.win.innerWidth}x${env.win.innerHeight}`, canvas: `${canvas.width}x${canvas.height}` }); };
  env.win.addEventListener('resize', onResize);
  undo.push(() => env.win.removeEventListener('resize', onResize));
  const onVisibility = (): void => { watcher.event('visibility', env.doc.visibilityState); };
  env.doc.addEventListener('visibilitychange', onVisibility);
  undo.push(() => env.doc.removeEventListener('visibilitychange', onVisibility));
  overlays.start();
  watcher.event('watcher-on', { canvas: `${canvas.width}x${canvas.height}`, pixelRatio: renderer.getPixelRatio() });

  return {
    context,
    stop() {
      stopped = true;
      for (const u of undo.reverse()) { try { u(); } catch { /* a listener already gone */ } }
      sampler.dispose();
      overlays.stop();
    },
  };
}
