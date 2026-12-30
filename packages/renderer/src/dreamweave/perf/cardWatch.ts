/**
 * DreamWeave: is the graphics card what keeps the frame rate down? Fed one call per drawn frame with the GPU meter's reading
 * (gpuMeter.ts). The slow prompt (gfx/slowCheck.ts) reads `cardLimited`, the first-minute report reads `minuteCardMs`, and
 * `wantsTimer` says when the card's timer has to run for them. It changes no setting. Nothing here allocates per frame.
 *
 * The card only counts as the limit on a display that has been seen to go faster: under a 30 FPS cap a card that drops its
 * clock can read a long time for a light load, and no setting raises a capped rate.
 */
import type { GpuMeter, GpuMeterReading, GpuMeterSlice } from './gpuMeter.js';

export const CARD_WATCH = {
  /** Drawn-world time one window covers. */
  windowMs: 2000,
  /** A longer interval is a hitch, not the pace; a run of them counts as this much each. */
  maxIntervalMs: 250,
  /** A window mean over this (about 45 FPS) is slow enough to say something about. */
  slowFrameMs: 22,
  /** A card time under this leaves room for the browser's own work inside a 16.7 ms refresh. */
  cardFloorMs: 14,
  /** The card must fill this much of the frame: a 30 FPS browser cap or 30 Hz display over a lightly loaded card is not it. */
  cardShare: 0.5,
  /** Drawn-world time after a world entry during which the card is timed for the first-minute report. */
  reportFromMs: 20_000,
  reportToMs: 30_000,
  /** A window mean over this turns the timer on, ahead of the slow line. */
  timerFrameMs: 20,
  /** Past this much drawn-world time on the page a slow window no longer turns the timer on (the slow check has given up). */
  timerUntilMs: 300_000,
  /** A frame interval under this is one no 30 FPS cap (33.3 ms) delivers. */
  fastFrameMs: 25,
  /** This many of them since page load show the display can go faster: more than stray short intervals add up to. */
  fastFramesNeeded: 60,
} as const;

export interface CardWatchOptions {
  /** False under automation (scene/RenderScale.ts `renderAdaptConfig().dynamic`): perf tools drive the timer themselves. */
  enabled: boolean;
  /** A telemetry reporter exists, so each entry's card time is worth measuring. */
  telemetry: boolean;
}

export class CardWatch {
  private readonly enabled: boolean;
  private readonly telemetry: boolean;
  private lastNow: number | null = null;
  private lastWasLong = false;
  /** The display's own pace, for the whole page: never reset by a world entry. */
  private lastDisplayMs: number | null = null;
  private fastFrames = 0;
  /** Drawn-world time: on this page, and since the last world entry (null before the first). */
  private pageMs = 0;
  private entryMs: number | null = null;
  // The open window.
  private winMs = 0;
  private winFrames = 0;
  private winWorkMs = 0;
  private winCardMs = 0;
  private winCardFrames = 0;
  // The last closed window.
  private _meanMs = 0;
  private _workMs = 0;
  private _cardMs: number | null = null;
  private _cardLimited = false;
  // Since the last world entry.
  private entryCardMs = 0;
  private entryCardFrames = 0;

  constructor(o: CardWatchOptions) {
    this.enabled = o.enabled;
    this.telemetry = o.telemetry;
  }

  /** The last window's mean frame interval (0 before the first window). */
  get meanMs(): number { return this._meanMs; }
  get workMs(): number { return this._workMs; }
  /** The last window's mean card time, or null when the timer gave nothing. */
  get cardMs(): number | null { return this._cardMs; }
  get cardLimited(): boolean { return this._cardLimited && this.fastFrames >= CARD_WATCH.fastFramesNeeded; }

  get wantsTimer(): boolean {
    if (!this.enabled) return false;
    if (this.telemetry && this.entryMs !== null && this.entryMs >= CARD_WATCH.reportFromMs && this.entryMs < CARD_WATCH.reportToMs) return true;
    return this._meanMs > CARD_WATCH.timerFrameMs && this.pageMs < CARD_WATCH.timerUntilMs;
  }

  /** Mean card time over every reading since the last world entry, or null. */
  get minuteCardMs(): number | null {
    return this.entryCardFrames > 0 ? this.entryCardMs / this.entryCardFrames : null;
  }

  /** A new entry is judged on its own frames: the open window and the last one's results are dropped. */
  onWorldEntered(): void {
    this.lastNow = null;
    this.lastWasLong = false;
    this.clearWindow();
    this._meanMs = 0;
    this._workMs = 0;
    this._cardMs = null;
    this._cardLimited = false;
    this.entryMs = 0;
    this.entryCardMs = 0;
    this.entryCardFrames = 0;
  }

  /**
   * Every drawn frame, covered or not (character select, loading covers and portals run at the display's own rate).
   * `rafMs`: the animation-frame timestamp in a visible tab; undefined (hidden, or no timestamp) breaks the chain.
   */
  displayFrame(rafMs: number | undefined): void {
    if (!this.enabled || this.fastFrames >= CARD_WATCH.fastFramesNeeded) return;
    const last = this.lastDisplayMs;
    this.lastDisplayMs = rafMs ?? null;
    if (last === null || rafMs === undefined) return;
    const interval = rafMs - last;
    if (interval > 0 && interval < CARD_WATCH.fastFrameMs) this.fastFrames++;
  }

  /** `worldDrawn`: as dynamic resolution counts it. `workMs`: the frame's main-thread work. */
  frame(nowMs: number, worldDrawn: boolean, workMs: number, reading: GpuMeterReading): void {
    if (!this.enabled) return;
    if (!worldDrawn) { this.lastNow = null; this.lastWasLong = false; return; }
    const card = typeof reading === 'number' && reading > 0 ? 1000 / reading : null;
    if (card !== null) { this.entryCardMs += card; this.entryCardFrames++; }
    const last = this.lastNow;
    this.lastNow = nowMs;
    if (last === null) return;
    const interval = nowMs - last;
    const long = interval > CARD_WATCH.maxIntervalMs;
    const hitch = long && !this.lastWasLong;
    this.lastWasLong = long;
    if (hitch || !(interval >= 0)) return;
    const dt = long ? CARD_WATCH.maxIntervalMs : interval;
    this.pageMs += dt;
    if (this.entryMs !== null) this.entryMs += dt;
    this.winMs += dt;
    this.winFrames++;
    this.winWorkMs += workMs;
    if (card !== null) { this.winCardMs += card; this.winCardFrames++; }
    if (this.winMs >= CARD_WATCH.windowMs) this.closeWindow();
  }

  private closeWindow(): void {
    const meanMs = this.winMs / this.winFrames;
    const workMs = this.winWorkMs / this.winFrames;
    const cardMs = this.winCardFrames > 0 ? this.winCardMs / this.winCardFrames : null;
    this._meanMs = meanMs;
    this._workMs = workMs;
    this._cardMs = cardMs;
    this._cardLimited = cardMs !== null
      && meanMs > CARD_WATCH.slowFrameMs
      && cardMs > CARD_WATCH.cardFloorMs
      && cardMs >= CARD_WATCH.cardShare * meanMs
      && cardMs > workMs; // the card, not the processor
    this.clearWindow();
  }

  private clearWindow(): void {
    this.winMs = 0;
    this.winFrames = 0;
    this.winWorkMs = 0;
    this.winCardMs = 0;
    this.winCardFrames = 0;
  }
}

/**
 * One drawn frame: the meter first (on when the display asks, or the watch over a drawn world), then the watch over this
 * frame's reading. `rafMs`: as CardWatch.displayFrame.
 */
export function cardFrame(
  meter: GpuMeter, watch: CardWatch, displayShown: boolean, gpu: GpuMeterSlice | null | undefined, recording: boolean,
  nowMs: number, worldDrawn: boolean, workMs: number, rafMs: number | undefined,
): void {
  meter.update(displayShown || (worldDrawn && watch.wantsTimer), gpu, recording);
  watch.displayFrame(rafMs);
  watch.frame(nowMs, worldDrawn, workMs, meter.reading);
}
