/**
 * DreamWeave ctrl+click quick move: the FIFO queue for moves between the player and an open external container
 * (design: docs/superpowers/specs/2026-12-06-ctrl-click-quick-move-design.md, Rules). Pure: no DOM, no GameUI. The
 * clock is injected (`schedule`) and so is the wire (`send`), so the queue is unit-testable.
 *
 * Why it exists: every take/put with a world container runs a move-to and pickup motion on the server, and while a
 * pickup is in progress the server accepts at most one more PutItemInContainer (in the pickup's Return phase); any
 * other is answered with YoureTooBusy + InventoryServerSaveFailed (ACE Player_Inventory.cs:1019-1029, :1231-1279).
 * So the first move goes out at once, later ones wait until the one in flight settles (the item arrived, or the
 * request failed), and a safety timeout keeps a lost answer from stalling the queue.
 */

export type QuickMoveJobKind = 'take' | 'store';

export interface QuickMoveJob {
  kind: QuickMoveJobKind;
  guid: number;
}

export interface QuickMoveQueueOptions {
  /** Put one job on the wire. */
  send: (job: QuickMoveJob) => void;
  /** Run `fn` after `ms`; the returned function cancels it. */
  schedule: (fn: () => void, ms: number) => () => void;
  /** How long an unanswered job holds the queue (default 5000 ms). */
  timeoutMs?: number;
}

export const QUICK_MOVE_QUEUE_TIMEOUT_MS = 5000;

export class QuickMoveQueue {
  private inFlight: QuickMoveJob | null = null;
  private cancelTimer: (() => void) | null = null;
  private readonly waiting: QuickMoveJob[] = [];

  constructor(private readonly opts: QuickMoveQueueOptions) {}

  /** Send `job` now when nothing is in flight, else queue it. A guid already in flight or queued is skipped. */
  enqueue(job: QuickMoveJob): void {
    const guid = job.guid >>> 0;
    if (this.inFlight?.guid === guid || this.waiting.some((j) => j.guid === guid)) return;
    const next = { kind: job.kind, guid };
    if (this.inFlight) { this.waiting.push(next); return; }
    this.dispatch(next);
  }

  /** The in-flight item arrived in its destination (or left its source): send the next job. Other guids are ignored. */
  settled(guid: number): void {
    if (this.inFlight?.guid === (guid >>> 0)) this.advance();
  }

  /** The request for `guid` failed (InventoryServerSaveFailed / a WeenieError): same as settled, the next job goes out. */
  failed(guid: number): void {
    this.settled(guid);
  }

  /** Drop everything, in flight included: the container closed, the player moved away, or the panel changed. */
  clear(): void {
    this.cancelTimer?.();
    this.cancelTimer = null;
    this.inFlight = null;
    this.waiting.length = 0;
  }

  /** Jobs not yet sent, oldest first (for tests and diagnostics). */
  get pending(): readonly QuickMoveJob[] { return this.waiting; }

  /** The job sent and not yet settled, if any. */
  get current(): QuickMoveJob | null { return this.inFlight; }

  private advance(): void {
    this.cancelTimer?.();
    this.cancelTimer = null;
    this.inFlight = null;
    const next = this.waiting.shift();
    if (next) this.dispatch(next);
  }

  private dispatch(job: QuickMoveJob): void {
    this.inFlight = job;
    this.cancelTimer = this.opts.schedule(() => {
      // The timer only ever belongs to the job it was set for: advance() and clear() cancel it first.
      this.cancelTimer = null;
      this.advance();
    }, this.opts.timeoutMs ?? QUICK_MOVE_QUEUE_TIMEOUT_MS);
    this.opts.send(job);
  }
}

/** A `schedule` backed by the global timers, for production use. */
export function realQuickMoveSchedule(fn: () => void, ms: number): () => void {
  const id = setTimeout(fn, ms);
  return () => clearTimeout(id);
}
