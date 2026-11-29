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

export class PauseGate {
  private waiters: Array<() => void> = [];
  private _paused = false;

  get paused(): boolean { return this._paused; }

  pause(): void { this._paused = true; }

  resume(): void {
    this._paused = false;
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
