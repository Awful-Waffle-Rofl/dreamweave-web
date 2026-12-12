import * as THREE from 'three';
import type { Acgl2Health, Acgl2Init, FrameStats } from '@ac/acgl2';
import { Acgl2FrameError, drawAcgl2Frame, type Acgl2FrameApi } from './frame.js';
import { FrameInputBuilder, type FrameInputSources } from './frameInput.js';
import { Acgl2FeedHub, type Acgl2WorldFeed } from './feed.js';
import { acgl2Requested, copyStats, createAcgl2Handle, zeroStats, type Acgl2Handle } from './switch.js';

/** `__ac.acgl2` (the page contract the perf tools read). */
export const ACGL2_HANDLE_KEY = 'acgl2';

/** The part of `Acgl2` the host uses. The world-model methods are optional: until M1-5 lands they are absent and nothing is fed. */
export interface Acgl2Instance extends Acgl2FrameApi {
  readonly health: Acgl2Health;
  programsReady(): boolean;
  finishPrograms(): string | null;
  readonly stats: FrameStats;
  dispose(): void;
  loadLandblock?(fileId: number): void;
  unloadLandblock?(fileId: number): void;
  setStatics?: Acgl2WorldFeed['setStatics'];
  clearStatics?: Acgl2WorldFeed['clearStatics'];
}

export type Acgl2Factory = (init: Acgl2Init) => Acgl2Instance;

/** The slice of SceneManager the host drives. */
export interface Acgl2SceneHost {
  readonly scene: THREE.Scene;
  readonly camera: THREE.Camera;
  readonly renderer: THREE.WebGLRenderer | null;
  worldDrawHook: ((renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera, plain: () => void) => void) | null;
}

/** What is drawn by acgl2 instead of three (main.ts owns the pools; this only asks). */
export interface Acgl2Roots {
  /** Sky roots, direct children of the scene: all the pre-pass draws. */
  sky(): readonly THREE.Object3D[];
  /** The roots acgl2 has ported (terrain, statics, buildings, scenery, punch): hidden from three's main pass. Reused array allowed. */
  ported(): readonly THREE.Object3D[];
}

export interface Acgl2InstallDeps {
  host: Acgl2SceneHost;
  /** `location.search`. */
  search: string;
  /** Where `acgl2` is set (main.ts: debugBag()). */
  debugBag: Record<string, unknown>;
  roots: Acgl2Roots;
  sources: Omit<FrameInputSources, 'scene' | 'camera'>;
  hub: Acgl2FeedHub;
  /** The frame draws acgl2 only while this is true (outdoors, landscape shown, no indoor view, no Enhanced pipeline yet); else three draws the whole frame. */
  outdoors(): boolean;
  /** Builds the Acgl2 (a dynamic import of @ac/acgl2 in main.ts, so a deployed bundle carries none of it); resolves once. */
  load(): Promise<Acgl2Factory>;
  now?: () => number;
  log?: (msg: string, err?: unknown) => void;
  /** Test seam: the framebuffer read (default: gl.getParameter(FRAMEBUFFER_BINDING)). */
  readFramebuffer?: () => WebGLFramebuffer | null;
}

export interface Acgl2Installation {
  readonly handle: Acgl2Handle;
  /** The switch: true builds acgl2 on first use and starts drawing; false returns to three exactly. Returns whether it is on afterwards. */
  setEnabled(on: boolean): boolean;
  /** Debug report (`acDebug.acgl2Info()`). */
  info(): Acgl2Info;
  dispose(): void;
}

export interface Acgl2Info {
  enabled: boolean;
  wanted: boolean;
  moduleLoaded: boolean;
  built: boolean;
  healthOk: boolean | null;
  /** Why acgl2 is unusable or was switched off, or null. */
  failure: string | null;
  worldFeed: 'none' | 'attached' | 'unavailable';
  feed: Acgl2FeedHub['counts'];
}

/** The world-model methods as a feed, or null while the instance does not have all four. */
export function feedOf(a: Acgl2Instance): Acgl2WorldFeed | null {
  if (!a.loadLandblock || !a.unloadLandblock || !a.setStatics || !a.clearStatics) return null;
  return {
    loadLandblock: (id) => a.loadLandblock!(id),
    unloadLandblock: (id) => a.unloadLandblock!(id),
    setStatics: (k, kind, o) => a.setStatics!(k, kind, o),
    clearStatics: (k, kind) => a.clearStatics!(k, kind),
  };
}

/**
 * Wire acgl2 into the page as a runtime switch (default off): `?acgl2=1` or `acDebug.setAcgl2(bool)`. Nothing here runs on a
 * player page (main.ts installs it only where acDebug exists), and nothing is built until the switch is first turned on.
 *
 * Failure policy: an unhealthy Acgl2 (self-check, device limits, link failure) is logged once and the page stays on three. An
 * acgl2 call that throws mid-frame is logged once, the switch turns itself off, and that frame is redrawn by three if three's main
 * pass had not yet run. The handle never lies: `enabled` is true only while acgl2 is actually drawing outdoor frames.
 */
export function installAcgl2(deps: Acgl2InstallDeps): Acgl2Installation {
  const { host, hub } = deps;
  const now = deps.now ?? (() => performance.now());
  const log = deps.log ?? ((msg: string, err?: unknown) => { console.warn(msg, err ?? ''); });
  const handle = createAcgl2Handle();
  deps.debugBag[ACGL2_HANDLE_KEY] = handle;

  const emptyScene = new THREE.Scene();
  const inputs = new FrameInputBuilder({ ...deps.sources, scene: host.scene, camera: host.camera });
  let factory: Acgl2Factory | null = null;
  let loading = false;
  let instance: Acgl2Instance | null = null;
  let wanted = false;
  let failure: string | null = null;
  let feedState: Acgl2Info['worldFeed'] = 'none';
  let disposed = false;

  const fail = (reason: string, err?: unknown): void => {
    if (failure === null) log(`[acgl2] staying on three.js: ${reason}`, err);
    failure ??= reason;
    wanted = false;
    handle.enabled = false;
    handle.frameMs = 0;
    copyStats(handle.stats, zeroStats());
    if (host.worldDrawHook === hook) host.worldDrawHook = null;
  };

  const build = (): boolean => {
    if (failure !== null) return false;
    if (instance) return true;
    if (!factory) return false;
    const renderer = host.renderer;
    if (!renderer) { fail('no WebGL renderer'); return false; }
    let a: Acgl2Instance;
    try {
      a = factory({ gl: renderer.getContext() as WebGL2RenderingContext });
    } catch (err) {
      fail(`construction threw: ${err instanceof Error ? err.message : String(err)}`, err);
      return false;
    }
    renderer.resetState(); // the constructor issued raw GL (host contract)
    if (!a.health.ok) { fail(`unhealthy: ${a.health.reason ?? 'unknown'}`); try { a.dispose(); } catch { /* nothing more to free */ } return false; }
    // A blocking link wait, once, at first enable (a debug page): the first frame is then ready, and a failed link is known before it.
    const linkFail = a.finishPrograms();
    if (linkFail || !a.health.ok) { fail(`program link failed: ${linkFail ?? a.health.reason ?? 'unknown'}`); try { a.dispose(); } catch { /* nothing more to free */ } return false; }
    instance = a;
    const feed = feedOf(a);
    if (feed) { hub.attach(feed); feedState = 'attached'; } else feedState = 'unavailable';
    return true;
  };

  const readFramebuffer = deps.readFramebuffer ?? ((): WebGLFramebuffer | null => {
    const gl = host.renderer!.getContext();
    return gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
  });

  function hook(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera, plain: () => void): void {
    const a = instance;
    if (!handle.enabled || !a || !deps.outdoors()) {
      handle.frameMs = 0;
      copyStats(handle.stats, zeroStats());
      plain();
      return;
    }
    try {
      const res = drawAcgl2Frame({
        renderer, scene, camera, acgl2: a,
        sky: deps.roots.sky(), ported: deps.roots.ported(),
        input: (srgb) => inputs.build(srgb),
        readFramebuffer, emptyScene, now,
      });
      handle.frameMs = res.frameMs;
      copyStats(handle.stats, a.stats);
    } catch (err) {
      if (!(err instanceof Acgl2FrameError)) throw err;
      fail(err.message, err.cause);
      if (!err.mainPassDone) plain(); // three's own frame, so this frame is not blank
    }
  }

  const setEnabled = (on: boolean): boolean => {
    if (disposed) return false;
    if (!on) {
      wanted = false;
      handle.enabled = false;
      handle.frameMs = 0;
      copyStats(handle.stats, zeroStats());
      if (host.worldDrawHook === hook) host.worldDrawHook = null;
      return false;
    }
    wanted = true;
    if (!factory) { loadFactory(); return false; } // applied when the module arrives
    if (!build()) return false;
    handle.enabled = true;
    host.worldDrawHook = hook;
    return true;
  };

  const loadFactory = (): void => {
    if (loading) return;
    loading = true;
    deps.load().then((f) => {
      factory = f;
      if (wanted && !disposed) setEnabled(true);
    }, (err) => fail(`could not load the module: ${err instanceof Error ? err.message : String(err)}`, err));
  };

  // The module loads in the background on every debug page, so a later toggle is synchronous.
  loadFactory();
  if (acgl2Requested(deps.search)) setEnabled(true);

  return {
    handle,
    setEnabled,
    info: () => ({
      enabled: handle.enabled, wanted, moduleLoaded: factory !== null, built: instance !== null,
      healthOk: instance ? instance.health.ok : null, failure, worldFeed: feedState, feed: hub.counts,
    }),
    dispose() {
      setEnabled(false);
      disposed = true;
      hub.detach();
      try { instance?.dispose(); } catch { /* tearing down */ }
      instance = null;
      if (deps.debugBag[ACGL2_HANDLE_KEY] === handle) delete deps.debugBag[ACGL2_HANDLE_KEY];
    },
  };
}
