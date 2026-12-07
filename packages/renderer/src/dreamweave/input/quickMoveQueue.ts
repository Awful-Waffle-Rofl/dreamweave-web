/**
 * DreamWeave ctrl+click quick move: the FIFO queue for moves between the player and an open external container
 * (design: docs/superpowers/specs/2026-12-06-ctrl-click-quick-move-design.md, Rules). Pure: no DOM, no GameUI. The
 * clock is injected (`schedule`, `now`) and so is the wire (`send`), so the queue is unit-testable.
 *
 * Why it exists: every take/put with a world container runs a move-to and pickup motion on the server, and while a
 * pickup is in progress ACE refuses a second request with YoureTooBusy + InventoryServerSaveFailed. Only a
 * PutItemInContainer is queued in the pickup's Return phase (ACE Player_Inventory.cs:1019-1029); StackableMerge and
 * StackableSplitToContainer, which the client sends instead when the item merges into a stack or the split is lowered,
 * are refused while IsBusy (:2680, :3384). So: one move in flight at a time, a gap after each answer before the next
 * send (never inside the network handler that settled it), and a bounded retry of a move refused as busy.
 */

export type QuickMoveJobKind = 'take' | 'store';

export interface QuickMoveJob {
  kind: QuickMoveJobKind;
  guid: number;
}

export interface QuickMoveQueueOptions {
  /** Put one job on the wire. Returns false when nothing went out (a refusal, a gate): the queue then moves on. A throw counts as false. */
  send: (job: QuickMoveJob) => boolean;
  /** Run `fn` after `ms`; the returned function cancels it. */
  schedule: (fn: () => void, ms: number) => () => void;
  /** The clock, in ms (default Date.now). */
  now?: () => number;
  /** How long an unanswered job holds the queue, from its send (default 10000 ms). */
  timeoutMs?: number;
  /** The gap between an answer and the next send (default 250 ms: above the client's 0.2 s Use repeat gate). */
  gapMs?: number;
  /** The wait before a move refused as busy is sent again (default 1200 ms). */
  retryDelayMs?: number;
  /** How many times a busy-refused move is re-sent before it is dropped (default 2). */
  maxRetries?: number;
}

export const QUICK_MOVE_QUEUE_TIMEOUT_MS = 10000;
export const QUICK_MOVE_QUEUE_GAP_MS = 250;
export const QUICK_MOVE_QUEUE_RETRY_DELAY_MS = 1200;
export const QUICK_MOVE_QUEUE_MAX_RETRIES = 2;
/** WeenieError.YoureTooBusy. */
export const WEENIE_ERROR_YOURE_TOO_BUSY = 0x001d;
/** A busy refusal and its save failure arrive back to back; the failure counts as busy within this window of the refusal. */
const BUSY_ATTRIBUTION_WINDOW_MS = 2000;

interface Entry {
  job: QuickMoveJob;
  retries: number;
}

export class QuickMoveQueue {
  private inFlight: Entry | null = null;
  private cancelTimeout: (() => void) | null = null;
  /** The pending gap before the next send (also the retry wait). */
  private cancelGap: (() => void) | null = null;
  /** A job waiting out the gap: a retry of the one that was refused. Sent before the queue. */
  private scheduled: Entry | null = null;
  private readonly waiting: Entry[] = [];
  private lastBusyAt = Number.NEGATIVE_INFINITY;
  /** When the in-flight job was sent: a busy note older than that belongs to something else. */
  private sentAt = 0;

  constructor(private readonly opts: QuickMoveQueueOptions) {}

  /** Send `job` now when the queue is idle, else queue it. A guid already in flight, retrying or queued is skipped. */
  enqueue(job: QuickMoveJob): void {
    const guid = job.guid >>> 0;
    if (this.inFlight?.job.guid === guid || this.scheduled?.job.guid === guid || this.waiting.some((e) => e.job.guid === guid)) return;
    const entry: Entry = { job: { kind: job.kind, guid }, retries: 0 };
    if (this.inFlight || this.cancelGap) { this.waiting.push(entry); return; }
    this.dispatch(entry);
  }

  /** The in-flight item arrived in its destination (or left its source): the next job goes out after the gap. */
  settled(guid: number): void {
    if (this.inFlight?.job.guid !== (guid >>> 0)) return;
    this.endFlight();
    this.startGap(this.gap());
  }

  /** The player was refused with YoureTooBusy (a WeenieError, which carries no guid): remembers it for the failure that follows. */
  noteBusy(): void {
    this.lastBusyAt = this.now();
  }

  /**
   * The request for `guid` failed (InventoryServerSaveFailed). When it was a busy refusal (`errorType` YoureTooBusy, or
   * a busy refusal noted after this job was sent, within 2 s) the same job is re-sent after the retry delay, up to `maxRetries` times; any other
   * failure, or the last retry, drops the job and the next one goes out after the gap.
   */
  failed(guid: number, errorType = 0): void {
    const cur = this.inFlight;
    if (!cur || cur.job.guid !== (guid >>> 0)) return;
    const busy = errorType === WEENIE_ERROR_YOURE_TOO_BUSY
      || (this.lastBusyAt >= this.sentAt && this.now() - this.lastBusyAt <= BUSY_ATTRIBUTION_WINDOW_MS);
    this.lastBusyAt = Number.NEGATIVE_INFINITY;
    this.endFlight();
    if (busy && cur.retries < (this.opts.maxRetries ?? QUICK_MOVE_QUEUE_MAX_RETRIES)) {
      this.scheduled = { job: cur.job, retries: cur.retries + 1 };
      this.startGap(this.opts.retryDelayMs ?? QUICK_MOVE_QUEUE_RETRY_DELAY_MS);
    } else {
      this.startGap(this.gap());
    }
  }

  /** Drop everything, in flight included: the container closed, the player moved away or logged out, or the panel changed. */
  clear(): void {
    this.endFlight();
    this.cancelGap?.();
    this.cancelGap = null;
    this.scheduled = null;
    this.waiting.length = 0;
    this.lastBusyAt = Number.NEGATIVE_INFINITY;
  }

  /** Jobs not yet sent, oldest first (for tests and diagnostics). */
  get pending(): readonly QuickMoveJob[] {
    return [...(this.scheduled ? [this.scheduled] : []), ...this.waiting].map((e) => e.job);
  }

  /** The job sent and not yet answered, if any. */
  get current(): QuickMoveJob | null { return this.inFlight?.job ?? null; }

  private now(): number { return (this.opts.now ?? Date.now)(); }
  private gap(): number { return this.opts.gapMs ?? QUICK_MOVE_QUEUE_GAP_MS; }

  private endFlight(): void {
    this.cancelTimeout?.();
    this.cancelTimeout = null;
    this.inFlight = null;
  }

  private startGap(ms: number): void {
    this.cancelGap?.();
    this.cancelGap = this.opts.schedule(() => {
      this.cancelGap = null;
      const next = this.scheduled ?? this.waiting.shift();
      this.scheduled = null;
      if (next) this.dispatch(next);
    }, ms);
  }

  private dispatch(entry: Entry): void {
    this.inFlight = entry;
    this.sentAt = this.now();
    this.cancelTimeout = this.opts.schedule(() => {
      // The timer belongs to the job it was set for: endFlight() cancels it on every other path.
      this.cancelTimeout = null;
      this.inFlight = null;
      this.startGap(this.gap());
    }, this.opts.timeoutMs ?? QUICK_MOVE_QUEUE_TIMEOUT_MS);
    let sent = false;
    try { sent = this.opts.send(entry.job); } catch { sent = false; }
    // Nothing went out (or the send threw): there is no answer to wait for. An answer that already arrived inside send() moved on.
    if (!sent && this.inFlight === entry) {
      this.endFlight();
      this.startGap(this.gap());
    }
  }
}

/** A `schedule` backed by the global timers, for production use. */
export function realQuickMoveSchedule(fn: () => void, ms: number): () => void {
  const id = setTimeout(fn, ms);
  return () => clearTimeout(id);
}
