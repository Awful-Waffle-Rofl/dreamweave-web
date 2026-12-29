/**
 * The portal tunnel's page and worker joined in one process (verify-portal-tunnel-worker-core.ts, verify-portal-tunnel-overlay.ts): the real `TunnelWorkerCore`
 * behind a fake port that has a `Worker`'s callbacks and really transfers its buffers (`structuredClone`), a fake overlay canvas and a fake clock.
 * Messages are delivered only when the test says (`toWorker`, `toPage`), as they are between two threads.
 */
import { PortalTunnelHost, type PortalTunnelLike } from '../../packages/renderer/src/dreamweave/acgl2/portalTunnelHost.ts';
import { PortalTunnelOverlay, type OverlayCanvas, type TunnelOverlayDeps, type TunnelWorkerPort } from '../../packages/renderer/src/dreamweave/acgl2/tunnelOverlay.ts';
import { TunnelWorkerCore, type TunnelCanvas, type TunnelPageMessage, type TunnelSettings, type TunnelWorkerMessage } from '../../packages/renderer/src/dreamweave/acgl2/tunnelWorkerCore.ts';
import type { CreateTunnelCore, TunnelFiles, TunnelFilesDat, TunnelFilesFunction } from '../../packages/acgl2/src/world/tunnelTypes.ts';
import type { PortalTunnelFrame } from '../../packages/acgl2/src/world/PortalTunnel.ts';

/** The page's `performance.now()` and the two time origins: the worker starts 5 s after the page. */
export const PAGE_ORIGIN = 1_000_000;
export const WORKER_ORIGIN = PAGE_ORIGIN + 5_000;

export class FakeClock {
  /** The page's performance.now(), ms. */
  page = 20_000;
  get workerNow(): number { return this.page + PAGE_ORIGIN - WORKER_ORIGIN; }
}

export class FakeWorkerCanvas implements TunnelCanvas {
  width = 300;
  height = 150;
  /** The context was given back with WEBGL_lose_context (the browser then reports the loss on this canvas). */
  released = false;
  context: WebGL2RenderingContext | null = { getExtension: () => ({ loseContext: () => { this.released = true; this.loseContext(); } }) } as unknown as WebGL2RenderingContext;
  attributes: WebGLContextAttributes | null = null;
  private readonly lost: Array<() => void> = [];
  getContext(_id: 'webgl2', attributes: WebGLContextAttributes): WebGL2RenderingContext | null { this.attributes = attributes; return this.context; }
  addEventListener(_type: 'webglcontextlost', listener: () => void): void { this.lost.push(listener); }
  loseContext(): void { for (const l of this.lost) l(); }
}

export interface Drawn { view: PortalTunnelFrame; width: number; height: number }

export class FakeCores {
  made = 0;
  disposed = 0;
  starts: number[] = [];
  draws: Drawn[] = [];
  settings: Array<Record<string, unknown>> = [];
  files: TunnelFiles[] = [];
  throwOnCreate = false;
  throwOnDraw = false;
  nothingDrawn = false;
  readonly create: CreateTunnelCore = (_gl, files, opts) => {
    if (this.throwOnCreate) throw new Error('create broke');
    this.made++;
    this.files.push(files);
    this.settings.push({ ...opts });
    const size = { width: opts.width, height: opts.height };
    return {
      host: null as never,
      viewport: null as never,
      start: (nowMs) => { this.starts.push(nowMs); },
      draw: (view) => {
        if (this.throwOnDraw) throw new Error('draw broke');
        if (this.nothingDrawn) return null;
        this.draws.push({ view: { ...view }, ...size });
        return {} as never;
      },
      resize: (width, height) => { size.width = width; size.height = height; },
      restore: () => {},
      dispose: () => { this.disposed++; },
    };
  };
}

export class FakeWorker implements TunnelWorkerPort {
  onmessage: TunnelWorkerPort['onmessage'] = null;
  onerror: TunnelWorkerPort['onerror'] = null;
  onmessageerror: TunnelWorkerPort['onmessageerror'] = null;
  terminated = false;
  /** Every canvas the page handed over, in order. */
  readonly canvases: FakeWorkerCanvas[] = [];
  get canvas(): FakeWorkerCanvas { return this.canvases[this.canvases.length - 1] ?? (this.canvases[0] = new FakeWorkerCanvas()); }
  readonly inbox: TunnelPageMessage[] = [];
  readonly outbox: TunnelWorkerMessage[] = [];
  /** Every message type the page sent, in order. */
  readonly sent: string[] = [];
  readonly core: TunnelWorkerCore;
  private frame: (() => void) | null = null;
  private frameId = 0;
  noFrames = false;

  constructor(clock: FakeClock, readonly cores: FakeCores, createCore: CreateTunnelCore = cores.create) {
    this.core = new TunnelWorkerCore({
      post: (m) => { this.outbox.push(m); },
      clock: { now: () => clock.workerNow, timeOrigin: WORKER_ORIGIN },
      frames: {
        request: (cb) => { if (this.noFrames) throw new Error('no requestAnimationFrame in a worker'); this.frame = cb; return ++this.frameId; },
        cancel: (id) => { if (id === this.frameId) this.frame = null; },
      },
      createCore,
    });
  }

  postMessage(message: TunnelPageMessage, transfer: Transferable[] = []): void {
    if (this.terminated) return;
    this.sent.push(message.t);
    if (message.t === 'init' || message.t === 'canvas') {
      // A real Worker refuses to clone an OffscreenCanvas that is not in the transfer list.
      if (!transfer?.includes(message.canvas as unknown as Transferable)) throw new DOMException('An OffscreenCanvas could not be cloned because it was not transferred.', 'DataCloneError');
      if (message.t === 'canvas') this.canvases.push(new FakeWorkerCanvas());
      this.inbox.push({ ...message, canvas: this.canvas });
      return;
    }
    this.inbox.push(structuredClone(message, { transfer }));
  }
  terminate(): void { this.terminated = true; this.frame = null; }
  /** Deliver the page's messages to the worker. */
  toWorker(): void { if (this.terminated) return; for (const m of this.inbox.splice(0)) this.core.handle(m); }
  /** Deliver the worker's messages to the page. */
  toPage(): void { for (const m of this.outbox.splice(0)) this.onmessage?.({ data: m } as MessageEvent<TunnelWorkerMessage>); }
  /** The worker's next animation frame. */
  animationFrame(): void { const f = this.frame; this.frame = null; if (!this.terminated) f?.(); }
  get animating(): boolean { return this.frame !== null; }
}

export class FakeOverlayCanvas implements OverlayCanvas {
  readonly style = { display: 'none', opacity: '0', width: '100%', height: '100%' };
  removed = false;
  transferred = false;
  transferControlToOffscreen?: () => unknown = () => { if (this.transferred) throw new Error('already transferred'); this.transferred = true; return {}; };
  remove(): void { this.removed = true; }
  get onScreen(): boolean { return !this.removed && this.style.display !== 'none' && this.style.opacity !== '0'; }
}

export class FakeMainTunnel implements PortalTunnelLike {
  renders = 0;
  readonly viewport = { setRect: () => {} };
  start(): void {}
  render(): void { this.renders++; }
  dispose(): void {}
}

/** A dat of a few small files: what `tunnelFiles` copies of them is what the tests look at. */
export function fakePortal(ids: number[] = [0x25000010, 0x030005ac, 0x02000306]): { dat: TunnelFilesDat['portal']; buffers: Map<number, ArrayBuffer> } {
  const buffers = new Map(ids.map((id) => [id, new Uint8Array([1, 2, 3, 4]).buffer]));
  return { dat: { getFileData: (id) => buffers.get(id >>> 0) ?? null, hasFile: (id) => buffers.has(id >>> 0) }, buffers };
}

export interface RigOptions {
  collect: TunnelFilesFunction;
  portal?: TunnelFilesDat['portal'];
  createCore?: CreateTunnelCore;
}

export function overlayRig(options: RigOptions) {
  const clock = new FakeClock();
  const cores = new FakeCores();
  const workers: FakeWorker[] = [];
  const canvases: FakeOverlayCanvas[] = [];
  const mains: FakeMainTunnel[] = [];
  const logs: unknown[][] = [];
  const arrivals = new Set<() => void>();
  const state = {
    wanted: true, lost: false, attached: true, size: { width: 1280, height: 720 }, css: { width: '1280px', height: '720px' },
    offscreen: true, hasWorker: true, workerThrows: false, anisotropy: 4, highRes: null as TunnelFilesDat['highRes'],
  };
  let collects = 0;
  const main = new PortalTunnelHost({
    instance: () => ({ createPortalTunnel: () => { const t = new FakeMainTunnel(); mains.push(t); return t; }, invalidateGlState: () => {} }),
    wanted: () => state.wanted,
    contextLost: () => state.lost,
    drawingBufferSize: () => state.size,
    log: (m, e) => { logs.push([m, e]); },
  });
  const deps: TunnelOverlayDeps = {
    main,
    makeWorker: () => {
      if (state.workerThrows) throw new Error('blocked by policy');
      if (!state.hasWorker) return null;
      const w = new FakeWorker(clock, cores, options.createCore);
      workers.push(w);
      return w;
    },
    makeCanvas: () => {
      const c = new FakeOverlayCanvas();
      if (!state.offscreen) c.transferControlToOffscreen = undefined;
      canvases.push(c);
      return c;
    },
    drawingBufferSize: () => state.size,
    cssSize: () => state.css,
    antialias: () => true,
    wanted: () => state.wanted,
    settings: () => ({ textures: { anisotropy: state.anisotropy, mipFilter: 'linear' } satisfies TunnelSettings, highRes: state.highRes }),
    portal: () => (state.attached ? options.portal ?? fakePortal().dat : null),
    loadCollect: () => Promise.resolve((dat) => { collects++; return options.collect(dat); }),
    onFilesArrived: (l) => { arrivals.add(l); return () => { arrivals.delete(l); }; },
    now: () => clock.page,
    timeOrigin: PAGE_ORIGIN,
    log: (m, e) => { logs.push([m, e]); },
  };
  const overlay = new PortalTunnelOverlay(deps);

  const worker = (): FakeWorker => workers[workers.length - 1];
  const canvas = (): FakeOverlayCanvas => canvases[canvases.length - 1];
  return {
    overlay, main, clock, cores, workers, canvases, mains, logs, arrivals, state, worker, canvas,
    get collects() { return collects; },
    mainRenders: () => mains.reduce((n, t) => n + t.renders, 0),
    /** The file walk's module load resolves on a microtask. */
    async loaded() { await Promise.resolve(); await Promise.resolve(); },
    /** Messages both ways, then one worker animation frame, then its answers. */
    workerFrame(ms = 16) {
      clock.page += ms;
      worker().toWorker();
      worker().animationFrame();
      worker().toPage();
    },
  };
}
