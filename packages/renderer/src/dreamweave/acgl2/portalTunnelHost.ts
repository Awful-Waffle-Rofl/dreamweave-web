/**
 * The portal tunnel on acgl2's canvas (C9): the one tunnel there is. GameUI's teleport state machine decides WHEN a tunnel shows and feeds its view each pass
 * (`setView`); main.ts calls `draw` once per frame after the world's pass (or its skip), and the tunnel is drawn into the page canvas as acgl2's second
 * viewport (`Acgl2.createPortalTunnel`, packages/acgl2/src/world/PortalTunnel.ts). There is no other renderer for it: when acgl2 cannot draw, the tunnel is absent
 * (the world is blank behind the failure notice), and a throw while drawing it ends the tunnel for the session (logged once).
 *
 * The tunnel is built lazily, on the first `draw` that finds the instance ready (the dats attach after the first login tunnel is asked for, and a streamed Setup or
 * Animation retries inside `PortalTunnel.render`), so `open` never throws and never needs the instance.
 */
import type { TunnelViewSnapshot } from '@ac/acgl2/world/tunnelTypes.js';

export interface PortalTunnelViewportLike {
  setRect(rect: { x: number; y: number; width: number; height: number }): void;
}

export interface PortalTunnelLike {
  readonly viewport: PortalTunnelViewportLike;
  start(nowMs: number): void;
  render(
    target: { framebuffer: WebGLFramebuffer | null },
    frame: { nowMs: number; rollDeg: number; viewDistanceRatio: number | null; gameFovDeg?: number },
  ): unknown;
  dispose(): void;
}

export interface PortalTunnelHostDeps {
  /** A tunnel picture was drawn, or this tunnel gives no more (closed or faulted): the front door stops waiting for it. */
  onPicture?(): void;
  /** The built instance (null while there is none, or the switch is off). */
  instance(): {
    createPortalTunnel?(rect: { x: number; y: number; width: number; height: number }): PortalTunnelLike; invalidateGlState(): void;
    /** The link queue's say (`Acgl2.tunnelFrameDue` / `tunnelFrameDone`; optional: a fake draws every time). */
    tunnelFrameDue?(): boolean; tunnelFrameDone?(): void;
  } | null;
  wanted(): boolean;
  contextLost(): boolean;
  /** The page canvas's drawing-buffer size in pixels. */
  drawingBufferSize(): { width: number; height: number } | null;
  log(msg: string, err?: unknown): void;
}

/** What the host exposes (`Acgl2Installation.portalTunnel`; `UIHost.portalTunnel`). */
export interface Acgl2PortalTunnel {
  /** The teleport animation wants a tunnel from `nowMs` on (frame 0 of the loop). Safe to call again: it restarts the loop. */
  open(nowMs: number): void;
  /** This pass's view: the animation clock (ms), the roll, the fade's view-distance ratio (null: none) and the game's Field of View preference. */
  setView(nowMs: number, rollDeg: number, viewDistanceRatio: number | null, gameFovDeg: number | undefined): void;
  /** The tunnel is gone: its viewport is released. */
  close(): void;
  /** Draw the tunnel over the whole canvas now. False: nothing was drawn (closed, not drawable yet, or faulted). */
  draw(): boolean;
  /** Wanted by `open` and not yet closed. */
  readonly isOpen: boolean;
  /** Tunnel frames drawn so far by the main thread (tooling: tools/acgl2-portal-tunnel-probe.ts). */
  readonly drawCount: number;
  // Only with the worker overlay (tunnelOverlay.ts; on by default in DreamWeave):
  /** This pass's animation state, for the worker to carry forward while the main thread is busy. */
  setSnapshot?(snapshot: TunnelViewSnapshot): void;
  /** Who draws the tunnel now (null: no tunnel). */
  readonly drawer?: 'main' | 'worker' | null;
  /** Frames the worker reported drawn. */
  readonly workerFrames?: number;
  /** The tunnel frames drawn, by whom and when (page clock, ms): tools/lib/perf-measure-lib.ts. */
  readonly frames?: ReadonlyArray<{ t: number; source: 'worker' | 'main' }>;
}

/** Consecutive failed builds before the host logs once and backs off, and the frames between asks after that. */
const MISS_LOG_AFTER = 900;
const MISS_BACKOFF_FRAMES = 60;

export class PortalTunnelHost implements Acgl2PortalTunnel {
  private wantedOpen = false;
  private startMs = 0;
  private restart = false;
  private tunnel: PortalTunnelLike | null = null;
  private faulted = false;
  private draws = 0;
  private misses = 0;
  private readonly frame = { nowMs: 0, rollDeg: 0, viewDistanceRatio: null as number | null, gameFovDeg: undefined as number | undefined };
  private rectW = 0;
  private rectH = 0;
  private readonly target = { framebuffer: null as WebGLFramebuffer | null };

  constructor(private readonly deps: PortalTunnelHostDeps) {}

  get isOpen(): boolean { return this.wantedOpen; }

  get drawCount(): number { return this.draws; }

  open(nowMs: number): void {
    this.wantedOpen = true;
    this.startMs = nowMs;
    this.frame.nowMs = nowMs;
    this.restart = true;
  }

  setView(nowMs: number, rollDeg: number, viewDistanceRatio: number | null, gameFovDeg: number | undefined): void {
    const f = this.frame;
    f.nowMs = nowMs; f.rollDeg = rollDeg; f.viewDistanceRatio = viewDistanceRatio; f.gameFovDeg = gameFovDeg;
  }

  close(): void {
    if (this.wantedOpen) this.deps.onPicture?.();
    this.wantedOpen = false;
    this.release();
  }

  draw(): boolean {
    if (!this.wantedOpen || this.faulted) return false;
    const d = this.deps;
    if (!d.wanted() || d.contextLost()) return false; // the switch / the device is down for now: the viewport stays, and draws again when it is back
    const a = d.instance();
    const size = d.drawingBufferSize();
    if (!a || !a.createPortalTunnel || !size || !(size.width > 0 && size.height > 0)) return false;
    try {
      // Its program still linking, or two of its frames still unfinished behind a link: this pass draws nothing, and the canvas keeps the last picture.
      if (a.tunnelFrameDue?.() === false) return false;
      if (this.tunnel === null) {
        // Dats not attached yet: ask again next frame; after ~900 consecutive misses (15 s at 60 fps) say so once and ask only about once a second.
        if (this.misses >= MISS_LOG_AFTER && (this.misses - MISS_LOG_AFTER) % MISS_BACKOFF_FRAMES !== MISS_BACKOFF_FRAMES - 1) { this.misses++; return false; }
        try { this.tunnel = a.createPortalTunnel({ x: 0, y: 0, width: size.width, height: size.height }); } catch (err) {
          if (++this.misses === MISS_LOG_AFTER) d.log('[acgl2] portal tunnel still cannot be built (dats not attached?); asking about once a second', err);
          return false;
        }
        this.misses = 0;
        this.rectW = size.width; this.rectH = size.height; this.restart = true;
      }
      const t = this.tunnel;
      if (this.restart) { t.start(this.startMs); this.restart = false; }
      if (size.width !== this.rectW || size.height !== this.rectH) {
        t.viewport.setRect({ x: 0, y: 0, width: size.width, height: size.height });
        this.rectW = size.width; this.rectH = size.height;
      }
      a.invalidateGlState();
      t.render(this.target, this.frame);
      a.tunnelFrameDone?.();
      this.draws++;
      d.onPicture?.();
      return true;
    } catch (err) {
      d.log('[acgl2] portal tunnel threw; no tunnel for this session', err);
      this.faulted = true;
      this.release();
      d.onPicture?.();
      return false;
    }
  }

  /** The instance is gone (a failure, or it is disposed): its viewports went with it, so nothing is disposed here. */
  forget(): void { this.tunnel = null; }

  /** The switch went off but the instance lives: give the tunnel's viewport back (the next draw builds a new one). */
  release(): void {
    const t = this.tunnel;
    this.tunnel = null;
    if (t) { try { t.dispose(); } catch { /* the instance is going away */ } }
  }
}
