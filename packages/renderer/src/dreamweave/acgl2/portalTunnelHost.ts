/**
 * The portal tunnel on acgl2's canvas (C9): the one tunnel there is. GameUI's teleport state machine decides WHEN a tunnel shows and feeds its view each pass
 * (`setView`); main.ts calls `draw` once per frame after the world's pass (or its skip), and the tunnel is drawn into the page canvas as acgl2's second
 * viewport (`Acgl2.createPortalTunnel`, packages/acgl2/src/world/PortalTunnel.ts). There is no other renderer for it: when acgl2 cannot draw, the tunnel is absent
 * (the world is blank behind the failure notice), and a throw while drawing it ends the tunnel for the session (logged once).
 *
 * The tunnel is built lazily, on the first `draw` that finds the instance ready (the dats attach after the first login tunnel is asked for, and a streamed Setup or
 * Animation retries inside `PortalTunnel.render`), so `open` never throws and never needs the instance.
 */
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
  /** The built instance (null while there is none, or the switch is off). */
  instance(): { createPortalTunnel?(rect: { x: number; y: number; width: number; height: number }): PortalTunnelLike; invalidateGlState(): void } | null;
  wanted(): boolean;
  contextLost(): boolean;
  /** `THREE.WebGLRenderer.resetState`. */
  resetState(): void;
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
  /** Tunnel frames drawn so far (tooling: tools/acgl2-portal-tunnel-probe.ts). */
  readonly drawCount: number;
}

export class PortalTunnelHost implements Acgl2PortalTunnel {
  private wantedOpen = false;
  private startMs = 0;
  private restart = false;
  private tunnel: PortalTunnelLike | null = null;
  private faulted = false;
  private draws = 0;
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
    this.wantedOpen = false;
    this.release();
  }

  draw(): boolean {
    if (!this.wantedOpen || this.faulted) return false;
    const d = this.deps;
    if (!d.wanted() || d.contextLost()) { this.tunnel = null; return false; } // the instance (and its viewport) went with the switch or the device
    const a = d.instance();
    const size = d.drawingBufferSize();
    if (!a || !a.createPortalTunnel || !size || !(size.width > 0 && size.height > 0)) return false;
    let ran = false;
    try {
      if (this.tunnel === null) {
        try { this.tunnel = a.createPortalTunnel({ x: 0, y: 0, width: size.width, height: size.height }); } catch { return false; } // dats not attached yet: ask again next frame
        this.rectW = size.width; this.rectH = size.height; this.restart = true;
      }
      const t = this.tunnel;
      if (this.restart) { t.start(this.startMs); this.restart = false; }
      if (size.width !== this.rectW || size.height !== this.rectH) {
        t.viewport.setRect({ x: 0, y: 0, width: size.width, height: size.height });
        this.rectW = size.width; this.rectH = size.height;
      }
      d.resetState();
      a.invalidateGlState();
      ran = true;
      t.render(this.target, this.frame);
      d.resetState();
      this.draws++;
      return true;
    } catch (err) {
      if (ran) { try { d.resetState(); } catch { /* the host is going away */ } }
      d.log('[acgl2] portal tunnel threw; no tunnel for this session', err);
      this.faulted = true;
      this.release();
      return false;
    }
  }

  /** The instance is gone (switch off, failure): its viewports went with it, so nothing is disposed. */
  forget(): void { this.tunnel = null; }

  private release(): void {
    const t = this.tunnel;
    this.tunnel = null;
    if (t) { try { t.dispose(); } catch { /* the instance is going away */ } }
  }
}
