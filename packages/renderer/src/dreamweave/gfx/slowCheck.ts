/**
 * DreamWeave graphics tiers: the slow-machine check. A pure state machine over the first minutes of
 * drawn-world time: it fires once, on the first of two triggers, and the host shows a prompt.
 *   1. The machine is clearly too slow: the resolution controller has nothing left to give (ratio at
 *      its floor on the Low or Classic preset) and the window median stays over the controller's own
 *      "too slow" line for an unbroken sustained stretch.
 *   2. The graphics card holds the frame rate down (perf/cardWatch.ts) on any preset above Classic,
 *      for the same stretch of leaky credit: it grows while the card is the limit and drains at twice
 *      that rate while it is not.
 */
import { DOWN_MS } from '../../scene/DynamicResolution.js';
import type { GfxPreset } from './contract.js';

export const SLOW_CHECK = {
  /** Drawn-world time before samples count (the load and first-frames spikes are not the machine's pace). */
  settleMs: 60_000,
  /** Slow time that must accumulate before the check fires: unbroken for the floor trigger, leaky credit for the card one. */
  sustainMs: 30_000,
  /** How much faster the card credit drains than it grows. */
  cardDrain: 2,
  /** Past this much drawn-world time the check is done and never fires. */
  giveUpMs: 300_000,
  slowMedianMs: DOWN_MS,
} as const;

export interface SlowCheckSample {
  /** Cumulative drawn-world time (ms). */
  worldMs: number;
  /** DynamicResolution's most recent evaluated window median, or null before the first. */
  windowMedianMs: number | null;
  ratioAtFloor: boolean;
  activePreset: GfxPreset;
  /** CardWatch: the graphics card is what keeps the last window slow. */
  cardLimited: boolean;
}

export class SlowCheck {
  private readonly armed: boolean;
  private slowSince: number | null = null;
  private lastWorldMs: number | null = null;
  private cardCreditMs = 0;
  private _done = false;

  constructor(armed: boolean) {
    this.armed = armed;
    this._done = !armed;
  }

  get done(): boolean { return this._done; }

  sample(s: SlowCheckSample): 'idle' | 'fire' {
    if (this._done) return 'idle';
    if (s.worldMs > SLOW_CHECK.giveUpMs) { this._done = true; return 'idle'; }
    // World time since the previous sample, the part before the settle point left out.
    const dt = Math.max(0, s.worldMs - Math.max(this.lastWorldMs ?? s.worldMs, SLOW_CHECK.settleMs));
    this.lastWorldMs = s.worldMs;
    if (s.worldMs < SLOW_CHECK.settleMs) return 'idle';

    const exhausted = s.ratioAtFloor && (s.activePreset === 'low' || s.activePreset === 'classic');
    const slow = exhausted && s.windowMedianMs !== null && s.windowMedianMs > SLOW_CHECK.slowMedianMs;
    if (!slow) this.slowSince = null;
    else if (this.slowSince === null) this.slowSince = s.worldMs;

    const card = s.cardLimited && s.activePreset !== 'classic';
    this.cardCreditMs = card ? this.cardCreditMs + dt : Math.max(0, this.cardCreditMs - SLOW_CHECK.cardDrain * dt);

    const floorFired = this.slowSince !== null && s.worldMs - this.slowSince >= SLOW_CHECK.sustainMs;
    if (floorFired || this.cardCreditMs >= SLOW_CHECK.sustainMs) {
      this._done = true;
      return 'fire';
    }
    return 'idle';
  }
}
