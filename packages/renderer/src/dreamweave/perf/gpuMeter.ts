/**
 * DreamWeave: the graphics card's side of the `@framerate` meter. MaxFPS GPU = 1 / mean whole-frame GPU time of the last 20 frames,
 * read from acgl2's GPU timer. The timer times the 3D world only (not the HUD), and a card that idles at a reduced clock under a
 * frame cap takes longer per frame than it needs to, so the figure is a lower bound.
 *
 * Two things want the number: the `@framerate` display while it is shown, and the card watch (cardWatch.ts) behind the slow prompt
 * and the first-minute report. The caller passes `wanted` = either of them.
 *
 * Ownership: the meter turns the timer on only when nobody else has (it then turns it off when it is no longer wanted). A timer someone
 * else turned on (a perf tool) is only read, and one whose mode was changed while the meter held it is that tool's from then on. While
 * `/perfview record` runs, ownership is neither taken nor released: the recorder restores what it saved, so the meter acts on the first
 * call after the recording.
 */
import type { GpuPassHandle } from '../acgl2/gpuPassHandle.js';

export type GpuMeterSlice = Pick<GpuPassHandle, 'enable' | 'latest' | 'drain' | 'stats'>;
export type GpuMeterReading = number | 'waiting' | 'unsupported';
type GpuTimerModeSeen = ReturnType<GpuMeterSlice['stats']>['mode'];

export const GPU_METER_SAMPLES = 20;
/** Updates with no new whole-frame record (portal space, a lost context) before the old number is dropped. */
export const GPU_METER_STALE_UPDATES = 120;
/** The frame-time sum (seconds) must exceed this for a non-zero rate, as for the CPU figure (F_EPSILON). */
const SUM_EPSILON = 0.0002;

export class GpuMeter {
  private handle: GpuMeterSlice | null = null;
  private owned = false;
  /** The timer's mode before the meter took it, put back on release. */
  private modeWas: GpuTimerModeSeen = 'passes';
  private unsupported = false;
  /** Whole-frame GPU times in seconds, a ring; `count` of them are filled. */
  private readonly samples = new Float32Array(GPU_METER_SAMPLES);
  private next = 0;
  private count = 0;
  /** The `frame` of the last record counted (or seen at take-over), so each counts once. */
  private lastFrame = -1;
  private stale = 0;

  /** Call once per drawn frame. `recording`: a `/perfview record` is running. */
  update(wanted: boolean, gpu: GpuMeterSlice | null | undefined, recording: boolean): void {
    const h = gpu ?? null;
    if (h !== this.handle) {
      if (this.owned && !recording) this.release();
      this.owned = false;
      this.handle = h;
      this.unsupported = false;
      this.lastFrame = -1;
      this.clearSamples();
    }
    if (!wanted) {
      this.unsupported = false;
      this.clearSamples();
      if (this.owned && !recording) this.release();
      return;
    }
    if (h === null || this.unsupported) return;
    try {
      if (!this.owned && !recording) this.take(h);
      if (!this.unsupported) this.read(h, recording);
    } catch {
      this.unsupported = true;
      this.clearSamples();
    }
  }

  get reading(): GpuMeterReading {
    if (this.unsupported) return 'unsupported';
    if (this.count === 0) return 'waiting';
    let sum = 0;
    for (let i = 0; i < this.count; i++) sum += this.samples[i];
    return sum > SUM_EPSILON ? this.count / sum : 0;
  }

  /** Turn the timer on unless someone else already has. */
  private take(h: GpuMeterSlice): void {
    const s = h.stats();
    if (s.enabled) return;
    if (!h.enable(true, { mode: 'frame' })) {
      h.enable(false, { mode: s.mode }); // withdraw the refused ask, or a context restore turns the timer on with no owner
      this.unsupported = true;
      this.clearSamples();
      return;
    }
    this.owned = true;
    this.modeWas = s.mode;
    // The timer keeps its newest record while off: that one is old, so it does not count.
    this.lastFrame = h.latest()?.frame ?? -1;
  }

  private read(h: GpuMeterSlice, recording: boolean): void {
    const rec = h.latest();
    if (rec !== null && rec.frame !== this.lastFrame && rec.frameMs !== null) {
      this.lastFrame = rec.frame;
      this.samples[this.next] = rec.frameMs / 1000;
      this.next = (this.next + 1) % GPU_METER_SAMPLES;
      if (this.count < GPU_METER_SAMPLES) this.count++;
      this.stale = 0;
    } else if (this.stale < GPU_METER_STALE_UPDATES && ++this.stale === GPU_METER_STALE_UPDATES) {
      this.clearSamples();
      // Turned off under us (a tool's enable(false), a restore that failed): take() runs next frame. A timer still on is only
      // not timing frames (portal space, a lost context). Asked at this point only, as stats() allocates.
      if (this.owned && !recording && !h.stats().enabled) this.owned = false;
    }
  }

  /**
   * Give the timer back: off, and the records nobody read are thrown away so a later tool does not get them. A timer no longer in
   * the mode the meter set has been taken over by a tool: ownership is dropped and nothing on it is touched.
   */
  private release(): void {
    this.owned = false;
    try {
      const h = this.handle;
      if (h === null || h.stats().mode !== 'frame') return;
      h.enable(false, { mode: this.modeWas });
      h.drain();
    } catch { /* the frame goes on; a dead handle has nothing to give back */ }
  }

  private clearSamples(): void {
    this.next = 0;
    this.count = 0;
    this.stale = 0;
  }
}
