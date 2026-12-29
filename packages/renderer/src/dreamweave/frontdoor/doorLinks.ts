/**
 * The front door's turn-taking with the world's early shader links (dreamweave/acgl2/earlyPrograms.ts), for a browser without parallel compile. There one link holds up
 * every answer asked of ANY context until it is done, so the character preview (its own context) asks nothing while a game link is in flight: it takes a lease, and while
 * a lease is held no further game link is dispatched. Nothing here blocks: a lease is granted at the next moment nothing is in flight. Play ends every hold.
 *
 * Without the early links (switched off, parallel compile, not at the door) a lease is granted at once and `remaining` is false, so the preview behaves as it always did.
 */

/** What this asks of the game context's link queue (acgl2 gl/LinkQueue.ts). */
export interface DoorQueue {
  readonly inFlight: boolean;
  readonly busy: boolean;
  whenQuiet(fn: () => void): void;
  hold: (() => boolean) | null;
}

export interface DoorLease {
  /** Granted already: nothing was in flight, the holder may go on in this task. */
  readonly now: boolean;
  /** Settles once granted (or released before that). */
  readonly granted: Promise<void>;
  /** Idempotent. */
  release(): void;
}

export class DoorLinks {
  private queue: DoorQueue | null = null;
  private atDoor: () => boolean = () => false;
  /** The plan is being built: its links have not reached the queue yet. */
  private planning = false;
  private leases = 0;
  private readonly waiting = new Set<() => void>();

  /** The early links are about to be queued on the game context. */
  open(queue: DoorQueue, atDoor: () => boolean): void {
    this.queue = queue;
    this.atDoor = atDoor;
    this.planning = true;
    queue.hold = () => this.leases > 0 && this.atDoor();
  }

  /** Every program of the run is in the queue (or the run gave up). */
  planned(): void { this.planning = false; }

  /** The game context was lost: the queue forgot who waits for a quiet moment, and nothing is in flight. */
  lost(): void {
    this.planning = false;
    for (const grant of [...this.waiting]) grant();
  }

  /** World programs are still to be linked, at the door or after Play: the preview stands still. */
  linking(): boolean { return this.queue !== null && (this.planning || this.queue.busy); }

  /** The same while the player is at the door: the preview says so, and takes turns. */
  remaining(): boolean { return this.atDoor() && this.linking(); }

  lease(): DoorLease {
    let held = true;
    this.leases++;
    let grant: (() => void) | null = null;
    const release = (): void => {
      if (!held) return;
      held = false;
      this.leases--;
      grant?.();
    };
    const queue = this.queue;
    if (queue === null || !queue.inFlight || !this.atDoor()) return { now: true, granted: Promise.resolve(), release };
    const granted = new Promise<void>((resolve) => {
      const g = (): void => { if (this.waiting.delete(g)) resolve(); };
      grant = g;
      this.waiting.add(g);
      queue.whenQuiet(g);
    });
    return { now: false, granted, release };
  }

  /** Run `fn` under a lease of its own: at once, or at the next quiet moment. The return value calls it off. */
  run(fn: () => void): () => void {
    const lease = this.lease();
    if (lease.now) {
      try { fn(); } finally { lease.release(); }
      return () => undefined;
    }
    let off = false;
    void lease.granted.then(() => {
      if (off) return;
      try { fn(); } catch (e) { console.warn('[frontdoor preview] drawing between links threw', e); } finally { lease.release(); }
    });
    return () => { off = true; lease.release(); };
  }
}

/** The page's one gate: the game has one context and the door one preview at a time. */
export const doorLinks = new DoorLinks();
