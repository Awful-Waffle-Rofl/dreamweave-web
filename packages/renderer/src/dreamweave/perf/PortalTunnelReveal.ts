/**
 * DreamWeave perf (worker-drawn portal tunnel): when the tunnel overlay shows.
 *
 * GameUI mounts the tunnel's overlay (opaque black, the tunnel canvas inside)
 * on the teleport loop's pass, but a worker-drawn tunnel reaches the screen on
 * the worker's own frame, often a frame or more later. Shown at once, the
 * overlay put solid black frames between the world and the tunnel on portal
 * entry (owner report 2026-12-02: a flash, sometimes on entrance).
 *
 * So the overlay stays hidden until the tunnel's first frame is drawn
 * (PortalSpaceTunnel.whenFirstFrame), and at most TUNNEL_REVEAL_MAX_MS. Under
 * it the world canvas keeps its last frame: the world stops drawing when the
 * tunnel begins (GameUI.worldHiddenByPortalSpace), and main.ts holds the
 * renderer warm-up, whose passes draw into the world canvas, while the reveal
 * is pending (GameUI.portalTunnelRevealPending). A tunnel without
 * whenFirstFrame (the main thread's PortalSpaceRenderer, drawn in the same
 * pass) shows at once, as before.
 *
 * That only holds when the world canvas has a frame to show. At login it has none
 * (mount's `worldFrameUp`), and the overlay shows at once: black beats the page background.
 *
 * Hidden means opacity 0, not visibility: the overlay still takes the
 * pointer, as the opaque one did, so a click in the window does not reach the
 * world under it.
 *
 * Trade-off: the reveal is main-thread JS (the `drawn` message's handler, or
 * the cap's timer), so a main-thread stall right after the mount pass keeps
 * the world's frozen last frame up for the stall, where the opaque overlay and
 * the worker's canvas used to composite without the main thread. A frozen
 * world before the tunnel reads better than black; the tunnel itself still
 * animates through later stalls.
 */

/** The longest the overlay stays hidden waiting for the tunnel's first frame (ms). */
export const TUNNEL_REVEAL_MAX_MS = 250;

export interface TunnelRevealTimers {
  set(fn: () => void, ms: number): unknown;
  clear(id: unknown): void;
}

/** The part of the overlay element the reveal touches. */
export interface TunnelRevealElement {
  style: { opacity: string };
}

const defaultTimers: TunnelRevealTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
};

export class PortalTunnelReveal {
  private el: TunnelRevealElement | null = null;
  private timer: unknown = null;
  private token: object | null = null;
  private shownValue = true;

  constructor(private readonly timers: TunnelRevealTimers = defaultTimers) {}

  /** The mounted overlay is showing (true when nothing is waiting). */
  get shown(): boolean { return this.shownValue; }

  /**
   * A tunnel mounted in `el`: hide `el` until the tunnel's first frame is drawn, or the cap passes.
   *
   * `worldFrameUp` is whether the world canvas holds a frame to freeze under the hidden overlay.
   * With none (a login: the canvas has never been drawn into, hidden pre-play or shown but not yet drawn,
   * because the world stops drawing the moment the tunnel begins), the overlay shows at once: its
   * opaque black backdrop is all there is to look at, and hiding it put the page's #111 behind the
   * already-built HUD for up to the cap (owner capture 2026-12-05, about 0.38 s).
   */
  mount(el: TunnelRevealElement, tunnel: { whenFirstFrame?(cb: () => void): void } | null, worldFrameUp = true): void {
    this.unmount();
    if (!tunnel?.whenFirstFrame || !worldFrameUp) return;
    const token = {};
    this.token = token;
    this.el = el;
    this.shownValue = false;
    el.style.opacity = '0';
    const reveal = (): void => { if (this.token === token) this.reveal(); };
    this.timer = this.timers.set(reveal, TUNNEL_REVEAL_MAX_MS);
    tunnel.whenFirstFrame(reveal);
  }

  /** The overlay is gone (or the mount failed): nothing waits any more. */
  unmount(): void {
    if (this.timer !== null) { this.timers.clear(this.timer); this.timer = null; }
    this.token = null;
    this.el = null;
    this.shownValue = true;
  }

  private reveal(): void {
    if (this.shownValue) return;
    this.shownValue = true;
    if (this.el) this.el.style.opacity = '';
    if (this.timer !== null) { this.timers.clear(this.timer); this.timer = null; }
  }
}
