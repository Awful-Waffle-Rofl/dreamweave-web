/**
 * Keep the game simulating when the browser stops drawing it.
 *
 * Chrome stops requestAnimationFrame for a hidden tab, a minimized window,
 * or one fully covered by another app (occlusion), and throttles its timers.
 * Our whole simulation (movement, physics, the agent's tasks) runs in the
 * rAF frame, so the character froze: with Claude Desktop in front, Claude's
 * walk to a vendor didn't move at all in 22 s (measured 2026-10-10; visible,
 * the same walk took 13 s). The CLI never saw it: its Playwright browser
 * launches with the background-throttling switches off. Retail is a desktop
 * program that keeps running when covered or minimized.
 *
 * A dedicated worker's beat (frameTicker.worker.ts, not throttled) runs the
 * frame step without drawing whenever rAF has been silent for STARVED_MS.
 *
 * "Silent" is measured against the page's own frame pace: a visible tab on a
 * slow GPU draws every 250–330 ms (prod 2026-10-20, Intel UHD 630 at ~3 FPS),
 * and a fixed 250 ms threshold ran an extra undrawn frame step between nearly
 * every pair of real frames, adding main-thread work to a machine that was
 * already too slow. The threshold is STARVED_FACTOR times the recent rAF
 * interval (a smoothed average, each interval capped at STARVED_MAX_MS), never
 * under STARVED_MS and never over STARVED_MAX_MS, so a hidden tab is still
 * picked up within a second.
 */
export const TICK_MS = 50;
export const STARVED_MS = 250;
export const STARVED_MAX_MS = 1000;
export const STARVED_FACTOR = 3;
/** Weight of the newest interval in the smoothed rAF interval. */
const INTERVAL_EMA = 0.2;

export class BackgroundTicker {
  private lastFrameAt: number;
  /** Smoothed rAF interval, ms (starts at a 60 Hz frame). */
  private intervalMs = 1000 / 60;
  /** How long the last beat's step ran, and when it ended: a step longer than TICK_MS lets the worker's posts queue up behind it. */
  private lastStepMs = 0;
  private lastStepEndAt = -Infinity;
  /** No draw loop at all (norender): every beat steps, whatever the last frame time says. */
  private forced = false;
  private worker: { postMessage(ms: number): void; terminate(): void; onmessage: ((e: MessageEvent) => void) | null } | null = null;

  constructor(
    /** One frame step without drawing. */
    private readonly step: () => void,
    private readonly now: () => number = () => performance.now(),
    private readonly makeWorker: () => { postMessage(ms: number): void; terminate(): void; onmessage: ((e: MessageEvent) => void) | null } = () =>
      new Worker(new URL('./frameTicker.worker.ts', import.meta.url), { type: 'module', name: 'acjs-frame-ticker' }) as never,
  ) {
    this.lastFrameAt = now();
  }

  /** The browser drew a frame (call from the rAF loop). */
  frame(): void {
    const t = this.now();
    const dt = t - this.lastFrameAt;
    if (dt > 0) this.intervalMs += (Math.min(dt, STARVED_MAX_MS) - this.intervalMs) * INTERVAL_EMA;
    this.lastFrameAt = t;
  }

  /** How long rAF must be silent before the beat steps: scaled to the page's own frame pace. */
  get starvedAfterMs(): number {
    return Math.min(STARVED_MAX_MS, Math.max(STARVED_MS, STARVED_FACTOR * this.intervalMs));
  }

  /** rAF has been silent long enough that the simulation needs the worker's beat. */
  get starved(): boolean { return this.forced || this.now() - this.lastFrameAt > this.starvedAfterMs; }

  /** The page draws no frames (`?norender=1`, dreamweave/perf/noRender.ts): the beat steps every time instead of only when rAF is silent. */
  forceStepping(on: boolean): void { this.forced = on; }

  /** The worker's beat started (false before start(), after stop(), or where workers are missing). */
  get hasWorker(): boolean { return this.worker !== null; }

  /**
   * One beat. The worker posts every TICK_MS whatever the main thread is doing, so after a step that ran longer than TICK_MS the posts
   * it missed arrive back to back; a step per queued post would run the simulation several times in a row. A beat that arrives within
   * TICK_MS/2 of the end of an overrunning step is dropped (JS is single-threaded, so an in-flight flag cannot see it: the clock does).
   * A step of 51-75 ms therefore runs every second post (about 10 Hz); a longer one runs about once per its own length.
   */
  private beat(): void {
    if (!this.starved) return;
    const t = this.now();
    if (this.lastStepMs > TICK_MS && t - this.lastStepEndAt < TICK_MS / 2) return;
    this.step();
    this.lastStepEndAt = this.now();
    this.lastStepMs = this.lastStepEndAt - t;
  }

  start(): void {
    if (this.worker) return;
    try {
      this.worker = this.makeWorker();
      this.worker.onmessage = () => this.beat();
      this.worker.postMessage(TICK_MS);
    } catch { this.worker = null; /* no workers here: the page simply pauses when hidden, as before */ }
  }

  stop(): void {
    this.worker?.postMessage(0);
    this.worker?.terminate();
    this.worker = null;
  }
}
