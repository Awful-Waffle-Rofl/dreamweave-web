import type { GpuPassRecord, GpuTimerMode, GpuTimerStats } from '@ac/acgl2';

/** The slice of acgl2's `GpuPassTimer` the page handle uses (the real timer satisfies it; a test gives a fake). */
export interface GpuPassTimerLike {
  setEnabled(on: boolean): boolean;
  setMode(m: GpuTimerMode): void;
  setCapacity(frames: number): void;
  poll(): void;
  latest(): GpuPassRecord | null;
  drain(out: GpuPassRecord[]): number;
  stats(): GpuTimerStats;
  readonly hostFrame: number;
  sink: ((rec: GpuPassRecord) => void) | null;
}

/**
 * `__ac.acgl2.gpuPass` (U0b): what perf tools and the DreamWeave GPU meter (perf/gpuMeter.ts) read. Everything is OFF until one of them calls `enable(true)`: the timer then issues one TIME_ELAPSED query per acgl2 pass, and a result lands a few
 * frames later (never inside the task that issued it). A page without the extension answers `enable` with false and `stats().why`.
 */
export interface GpuPassHandle {
  /** Turn the per-pass GPU timer on or off; `mode` and `capacity` (frames in flight: a tool that runs N frames in ONE task needs N) apply when given. Returns whether it is on. */
  enable(on: boolean, o?: { mode?: GpuTimerMode; capacity?: number }): boolean;
  /** Read what has landed (call from a LATER task than the frames): every completed frame since the last call, oldest first. */
  drain(): GpuPassRecord[];
  /** The newest completed frame, or null. */
  latest(): GpuPassRecord | null;
  stats(): GpuTimerStats;
  /** The `frame` number of the newest host frame the timer opened (no allocation). */
  hostFrame(): number;
  /** Told every completed record as it is read; null to stop. */
  setSink(fn: ((rec: GpuPassRecord) => void) | null): void;
}

export function makeGpuPassHandle(timer: GpuPassTimerLike): GpuPassHandle {
  return {
    enable(on, o) {
      if (o?.mode !== undefined) timer.setMode(o.mode);
      if (o?.capacity !== undefined) timer.setCapacity(o.capacity);
      return timer.setEnabled(on);
    },
    drain() { const out: GpuPassRecord[] = []; timer.drain(out); return out; },
    latest() { return timer.latest(); },
    stats() { return timer.stats(); },
    hostFrame() { return timer.hostFrame; },
    setSink(fn) { timer.sink = fn; },
  };
}
