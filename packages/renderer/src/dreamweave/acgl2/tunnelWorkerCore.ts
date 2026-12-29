/**
 * The portal tunnel drawn off the main thread: the worker's logic, with its clock, frame source and tunnel core injected (tunnel.worker.ts gives it the real
 * ones; tests give fakes). The page side is tunnelOverlay.ts.
 *
 * It draws `tunnelViewAt(snapshot, now)` once per frame while a tunnel is mounted and NEVER changes state by itself: states 2 to 5 clamp as `tunnelViewAt`
 * does and nothing is drawn in states 0, 1 and 6. Every time on the wire is the PAGE's clock (`performance.now()` of the page: milliseconds for `startMs`
 * and frame stamps, seconds inside the snapshot); the worker converts its own clock with the two time origins.
 */
import { TeleportAnimState, tunnelViewAt } from '../../effects/PortalSpaceModel.js';
import type { CreateTunnelCore, TunnelCore, TunnelCoreOptions, TunnelFiles, TunnelViewSnapshot } from '@ac/acgl2/world/tunnelTypes.js';

/** The texture settings the tunnel is drawn with (everything of `TunnelCoreOptions` but the size). */
export type TunnelSettings = Omit<TunnelCoreOptions, 'width' | 'height'>;

export type TunnelPageMessage =
  /** Once per worker: the overlay's canvas (transferred), the game canvas's antialias setting and the page's `performance.timeOrigin`. */
  | { t: 'init'; canvas: TunnelCanvas; antialias: boolean; pageTimeOrigin: number }
  /** The tunnel's files (copies, transferred), and the settings to build with ahead of the first tunnel. Sent again only when the high-resolution setting changes. */
  | { t: 'files'; files: TunnelFiles; settings: TunnelSettings }
  /** A tunnel to draw: `mount` names it in every later message and answer; `startMs` is the animation's frame 0. */
  | { t: 'start'; mount: number; startMs: number; width: number; height: number; settings: TunnelSettings; snapshot: TunnelViewSnapshot }
  /** One main-thread tick's snapshot. */
  | { t: 'view'; mount: number; snapshot: TunnelViewSnapshot }
  | { t: 'resize'; mount: number; width: number; height: number }
  /** A new canvas for the next tunnel (one canvas is never used for two): the old context is given back and the core built again on the new one. */
  | { t: 'canvas'; canvas: TunnelCanvas }
  /** The tunnel is gone: stop drawing and shrink the canvas to 1x1. */
  | { t: 'end'; mount: number };

export type TunnelWorkerMessage =
  /** The first frame of this mount has been drawn AND presented (posted from the frame after the one that drew it). */
  | { t: 'drawn'; mount: number }
  /** One frame drawn; `at` is the page's `performance.now()`. */
  | { t: 'frame'; mount: number; at: number }
  /** The worker's context was lost: this worker is of no more use. */
  | { t: 'lost' }
  | { t: 'error'; message: string };

/** The slice of an OffscreenCanvas the worker uses. */
export interface TunnelCanvas {
  width: number;
  height: number;
  getContext(id: 'webgl2', attributes: WebGLContextAttributes): WebGL2RenderingContext | null;
  addEventListener(type: 'webglcontextlost', listener: () => void): void;
}

export interface TunnelWorkerDeps {
  post(message: TunnelWorkerMessage): void;
  /** The worker's `performance.now()` and `performance.timeOrigin`. */
  clock: { now(): number; readonly timeOrigin: number };
  /** The worker's `requestAnimationFrame` / `cancelAnimationFrame`. */
  frames: { request(callback: () => void): number; cancel(id: number): void };
  createCore: CreateTunnelCore;
}

/** Whether a snapshot's state shows the tunnel (retail's m_pPortalSpace visible). */
function tunnelShows(state: number): boolean {
  return state === TeleportAnimState.TunnelFadeIn || state === TeleportAnimState.Tunnel
    || state === TeleportAnimState.TunnelContinue || state === TeleportAnimState.TunnelFadeOut;
}

const SETTING_KEYS = ['filterSpace', 'anisotropy', 'mipFilter', 'mipBias', 'environmentTextureShift', 'fullMipChain'] as const;

interface Mounted {
  mount: number;
  /** The animation's frame 0, kept for a core built while this tunnel is up. */
  startMs: number;
  snapshot: TunnelViewSnapshot;
  /** A frame of this mount was drawn (by an earlier callback: it has been presented). */
  drew: boolean;
  reported: boolean;
}

export class TunnelWorkerCore {
  private canvas: TunnelCanvas | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private pageTimeOrigin = 0;
  private antialias = false;
  private files: TunnelFiles | null = null;
  private core: TunnelCore | null = null;
  private settings: TunnelSettings = {};
  private mounted: Mounted | null = null;
  private frameId: number | null = null;
  private dead = false;

  constructor(private readonly deps: TunnelWorkerDeps) {}

  handle(message: TunnelPageMessage): void {
    if (this.dead) return;
    try {
      this.apply(message);
    } catch (err) {
      this.fail(err);
    }
  }

  private apply(m: TunnelPageMessage): void {
    switch (m.t) {
      case 'init':
        this.antialias = m.antialias;
        this.pageTimeOrigin = m.pageTimeOrigin;
        this.adopt(m.canvas);
        return;
      case 'canvas': {
        this.stopFrames();
        this.mounted = null;
        this.dropCore();
        const old = this.gl;
        this.gl = null;
        this.adopt(m.canvas);
        old?.getExtension?.('WEBGL_lose_context')?.loseContext(); // give the old context back now, not when it is collected
        if (this.files) this.ensureCore(this.settings); // built now, so the next tunnel does not wait for it
        return;
      }
      case 'files':
        this.files = m.files;
        this.dropCore();
        this.ensureCore(m.settings);
        if (this.mounted) this.core!.start(this.mounted.startMs); // a tunnel is up: the new core takes its clock
        return;
      case 'start': {
        this.stopFrames();
        this.resize(m.width, m.height);
        this.ensureCore(m.settings);
        this.mounted = { mount: m.mount, startMs: m.startMs, snapshot: m.snapshot, drew: false, reported: false };
        this.core!.start(m.startMs);
        this.requestFrame();
        return;
      }
      case 'view':
        if (this.mounted?.mount === m.mount) this.mounted.snapshot = m.snapshot;
        return;
      case 'resize':
        if (this.mounted?.mount !== m.mount) return;
        this.resize(m.width, m.height);
        this.drawNow(); // resizing cleared the canvas: a frame in this same task, so no blank one is presented
        return;
      case 'end':
        if (this.mounted?.mount !== m.mount) return;
        this.stopFrames();
        this.mounted = null;
        this.resize(1, 1);
        return;
    }
  }

  private adopt(canvas: TunnelCanvas): void {
    this.canvas = canvas;
    canvas.width = 1;
    canvas.height = 1;
    // No preventDefault, so the browser never restores this context: the page throws this worker away on a loss and makes a new one.
    // A canvas given up earlier reports the loss of the context this worker released itself: not ours any more.
    canvas.addEventListener('webglcontextlost', () => { if (this.canvas === canvas) this.lost(); });
  }

  private resize(width: number, height: number): void {
    const canvas = this.canvas;
    if (!canvas) throw new Error('portal tunnel worker: not initialised');
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    this.core?.resize(width, height);
  }

  private ensureCore(settings: TunnelSettings): void {
    if (this.core && SETTING_KEYS.every((k) => this.settings[k] === settings[k])) return;
    const canvas = this.canvas;
    if (!canvas || !this.files) throw new Error('portal tunnel worker: not primed');
    this.gl ??= canvas.getContext('webgl2', {
      alpha: false, depth: true, stencil: false, antialias: this.antialias,
      preserveDrawingBuffer: false, powerPreference: 'default', failIfMajorPerformanceCaveat: false,
    });
    if (!this.gl) throw new Error('portal tunnel worker: no WebGL2 context');
    this.dropCore();
    this.settings = { ...settings };
    this.core = this.deps.createCore(this.gl, this.files, { ...settings, width: canvas.width, height: canvas.height });
  }

  private dropCore(): void {
    const core = this.core;
    this.core = null;
    core?.dispose();
  }

  private pageNowMs(): number {
    return this.deps.clock.now() + this.deps.clock.timeOrigin - this.pageTimeOrigin;
  }

  private requestFrame(): void {
    this.frameId = this.deps.frames.request(() => { this.frame(); });
  }

  private stopFrames(): void {
    if (this.frameId !== null) this.deps.frames.cancel(this.frameId);
    this.frameId = null;
  }

  private frame(): void {
    this.frameId = null;
    const m = this.mounted;
    if (this.dead || !m) return;
    try {
      // The frame an earlier callback drew has been presented by now: only then does the page stop drawing its own.
      if (m.drew && !m.reported) {
        m.reported = true;
        this.deps.post({ t: 'drawn', mount: m.mount });
      }
      this.drawNow();
      this.requestFrame();
    } catch (err) {
      this.fail(err);
    }
  }

  private drawNow(): void {
    const m = this.mounted;
    if (!m || !this.core || !tunnelShows(m.snapshot.state)) return;
    const nowMs = this.pageNowMs();
    const view = tunnelViewAt(m.snapshot, nowMs / 1000);
    const stats = this.core.draw({ nowMs, rollDeg: view.rollDeg, viewDistanceRatio: view.viewDistanceRatio, gameFovDeg: view.gameFovDeg });
    if (!stats) return; // nothing was drawn (a lost context: its event follows)
    m.drew = true;
    this.deps.post({ t: 'frame', mount: m.mount, at: nowMs });
  }

  private lost(): void {
    if (this.dead) return;
    this.halt();
    this.deps.post({ t: 'lost' });
  }

  private fail(err: unknown): void {
    if (this.dead) return;
    this.halt();
    this.deps.post({ t: 'error', message: err instanceof Error ? err.message : String(err) });
  }

  private halt(): void {
    this.dead = true;
    this.stopFrames();
    this.mounted = null;
  }
}
