/**
 * Pause and bandwidth control for the download, so a running game keeps its
 * network: pause() stops reading response bodies and starting new ranges
 * (TCP flow control then idles the connections, nothing already received is
 * lost); a byte rate cap spaces out body reads.
 */

export class AbortedError extends Error {
  constructor() { super('aborted'); this.name = 'AbortError'; }
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new AbortedError()); return; }
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(new AbortedError()); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Settles as `p` does, or rejects with AbortedError as soon as `signal` aborts, whichever comes first. `p` itself is not
 * stopped: once abandoned its outcome is dropped (a late rejection is swallowed, a late value goes to `onLate`, for
 * example to cancel a response body nobody will read). Used on awaits that do not watch the signal themselves (a
 * storage call, a body read), so a cancel never waits on them.
 */
export function untilAborted<T>(p: Promise<T>, signal: AbortSignal, onLate?: (value: T) => void): Promise<T> {
  const drop = () => { p.then((v) => { try { onLate?.(v); } catch { /* best effort */ } }, () => {}); };
  if (signal.aborted) { drop(); return Promise.reject(new AbortedError()); }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => { drop(); reject(new AbortedError()); };
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

/** How a bounded cleanup step ended: it finished, it failed, or it was still running when the bound passed. */
export type SettleOutcome = 'done' | 'failed' | 'timeout';

/**
 * Best-effort cleanup wait: 'done' when `p` fulfilled within `ms`, 'failed' when it rejected, 'timeout' when it was
 * still running after `ms` (it is left to finish on its own). Never rejects. Only 'done' means the operation happened.
 */
export function boundedSettle(p: Promise<unknown>, ms: number): Promise<SettleOutcome> {
  return new Promise<SettleOutcome>((resolve) => {
    const t = setTimeout(() => resolve('timeout'), ms);
    p.then(() => { clearTimeout(t); resolve('done'); }, () => { clearTimeout(t); resolve('failed'); });
  });
}

export class PauseGate {
  private waiters: Array<() => void> = [];
  private listeners = new Set<(paused: boolean) => void>();
  private _paused = false;

  get paused(): boolean { return this._paused; }

  /** Called on every pause and resume; returns an unsubscribe. */
  onChange(cb: (paused: boolean) => void): () => void {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  }

  pause(): void {
    if (this._paused) return;
    this._paused = true;
    for (const cb of [...this.listeners]) cb(true);
  }

  resume(): void {
    const was = this._paused;
    this._paused = false;
    if (was) for (const cb of [...this.listeners]) cb(false);
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  /** Resolves immediately when running, else when resumed (rejects on abort). */
  wait(signal?: AbortSignal): Promise<void> {
    if (!this._paused) return Promise.resolve();
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(new AbortedError()); return; }
      const onAbort = () => { this.waiters = this.waiters.filter((f) => f !== done); reject(new AbortedError()); };
      const done = () => { signal?.removeEventListener('abort', onAbort); resolve(); };
      this.waiters.push(done);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}

/** Token bucket over bytes. A null rate means unlimited. */
export class RateLimiter {
  private tokens = 0;
  private last: number;

  constructor(private rate: number | null, private readonly now: () => number = () => performance.now()) {
    this.last = now();
    this.tokens = this.burst();
  }

  setRate(bytesPerSecond: number | null): void {
    this.rate = bytesPerSecond && bytesPerSecond > 0 ? bytesPerSecond : null;
    this.tokens = Math.min(this.tokens, this.burst());
  }

  get bytesPerSecond(): number | null { return this.rate; }

  private burst(): number { return this.rate ? Math.max(64 * 1024, this.rate / 4) : 0; }

  /** Account for `n` bytes just received; waits as long as the cap requires. */
  async take(n: number, signal?: AbortSignal): Promise<void> {
    if (!this.rate) return;
    const t = this.now();
    this.tokens = Math.min(this.burst(), this.tokens + ((t - this.last) / 1000) * this.rate);
    this.last = t;
    this.tokens -= n;
    if (this.tokens < 0) await abortableSleep((-this.tokens / this.rate) * 1000, signal);
  }
}

/** A counting semaphore whose limit can change while it is in use (the concurrency cap). */
export class AdjustableSemaphore {
  private active = 0;
  private waiters: Array<() => void> = [];

  constructor(private _limit: number) {
    if (!(_limit >= 1)) throw new Error(`bad concurrency ${_limit}`);
  }

  get limit(): number { return this._limit; }
  get inUse(): number { return this.active; }

  setLimit(n: number): void {
    this._limit = Math.max(1, Math.floor(n));
    this.pump();
  }

  acquire(signal?: AbortSignal): Promise<void> {
    if (this.active < this._limit && this.waiters.length === 0) { this.active++; return Promise.resolve(); }
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(new AbortedError()); return; }
      const onAbort = () => { this.waiters = this.waiters.filter((f) => f !== grant); reject(new AbortedError()); };
      const grant = () => { signal?.removeEventListener('abort', onAbort); this.active++; resolve(); };
      this.waiters.push(grant);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  release(): void {
    this.active--;
    this.pump();
  }

  private pump(): void {
    while (this.active < this._limit && this.waiters.length > 0) this.waiters.shift()!();
  }
}

/** A promise that resolves on the next notify() (or rejects on abort): "something changed, look again". */
export class Notifier {
  private waiters: Array<() => void> = [];

  notify(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  wait(signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(new AbortedError()); return; }
      const onAbort = () => { this.waiters = this.waiters.filter((f) => f !== done); reject(new AbortedError()); };
      const done = () => { signal?.removeEventListener('abort', onAbort); resolve(); };
      this.waiters.push(done);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}

/**
 * Idle timer for one network attempt: fires `onStall` when `ms` pass with
 * no kick(). It never runs while the gate is paused (pausing clears it,
 * resuming re-arms it), so a pause before the response headers arrive or
 * during a pending read is never taken for a stall. hold()/release() suspend
 * it around deliberate waits (the bandwidth cap).
 */
export class StallWatch {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private active = false;
  private held = false;
  private unsubscribe: (() => void) | null = null;

  constructor(private readonly gate: PauseGate, private readonly ms: number, private readonly onStall: () => void) {}

  start(): void {
    this.active = true;
    this.unsubscribe = this.gate.onChange(() => this.arm());
    this.arm();
  }

  kick(): void { this.arm(); }
  hold(): void { this.held = true; this.clear(); }
  release(): void { this.held = false; this.arm(); }

  stop(): void {
    this.active = false;
    this.clear();
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  private clear(): void { if (this.timer) { clearTimeout(this.timer); this.timer = null; } }

  private arm(): void {
    this.clear();
    if (this.active && !this.held && !this.gate.paused) this.timer = setTimeout(() => { this.timer = null; this.onStall(); }, this.ms);
  }
}
