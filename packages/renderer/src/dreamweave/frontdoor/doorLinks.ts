/**
 * The front door's turn-taking with the world's early shader links (dreamweave/acgl2/earlyPrograms.ts), for a browser without parallel compile. There one link holds up
 * every answer asked of ANY context until it is done, so the character preview (its own context) asks nothing while a game link is in flight: it takes a lease, and while
 * a lease is held no further game link is dispatched. Nothing here blocks: a lease is granted at the next moment nothing is in flight. Play ends every hold.
 *
 * The gate also covers the arrival: from Play until the first picture of the world's side (the portal tunnel's, else the world's) only the tunnel's program is
 * linked, so its uploads wait behind nothing, and the door stays up until that picture. It ends by itself: a picture, the tunnel closed or faulted, the door back,
 * the context lost, or `TUNNEL_WAIT_MS` after the world was entered.
 *
 * Without the early links (switched off, parallel compile, not at the door) a lease is granted at once and `remaining` is false, so the preview behaves as it always did.
 */

/** What this asks of the game context's link queue (acgl2 gl/LinkQueue.ts). */
export interface DoorQueue {
  readonly inFlight: boolean;
  readonly busy: boolean;
  whenQuiet(fn: () => void): void;
  hold: (() => boolean) | null;
  shortestFirst: (() => boolean) | null;
  topTier: (() => number) | null;
  covered: (() => boolean) | null;
}

/** The longest the door stays up after the world was entered when no picture is reported: a few times a long link and the tunnel's own. */
export const TUNNEL_WAIT_MS = 6_000;

export interface DoorTimers { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void }
const PAGE_TIMERS: DoorTimers = { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) };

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
  /** Previews whose first figure is still to be drawn. */
  private figures = 0;
  /** Play was pressed and no picture of the world's side has come yet. */
  private arriving = false;
  private hideDoor: (() => void) | null = null;
  private cap: unknown = null;

  constructor(private readonly timers: DoorTimers = PAGE_TIMERS) {}

  /** The early links are about to be queued on the game context. */
  open(queue: DoorQueue, atDoor: () => boolean): void {
    this.queue = queue;
    this.atDoor = atDoor;
    this.planning = true;
    queue.hold = () => this.leases > 0 && this.atDoor();
    queue.shortestFirst = () => this.figures > 0 && this.atDoor();
    queue.topTier = () => (this.arriving ? 0 : Infinity);
    queue.covered = () => this.arriving;
  }

  /** A preview has a figure to draw: until it has (the returned call: drawn, failed or closed), the shortest links go first. Nothing is held. */
  expectFigure(): () => void {
    let due = true;
    this.figures++;
    return () => { if (due) { due = false; this.figures--; } };
  }

  /** Play was pressed (handoff.ts). */
  played(): void { this.arriving = true; }

  /** The world is entered: `hide` takes the door away, at once unless the tunnel's picture is still to come. */
  holdDoor(hide: () => void): void {
    if (!this.arriving || this.queue === null) { this.arrived(); hide(); return; }
    this.hideDoor = hide;
    this.cap = this.timers.set(() => this.arrived(), TUNNEL_WAIT_MS);
  }

  /** A picture is out, or none is to be waited for (the tunnel closed or faulted, the door is back, the context is lost). Cheap: asked every tunnel frame. */
  arrived(): void {
    if (!this.arriving) return;
    this.arriving = false;
    if (this.cap !== null) { this.timers.clear(this.cap); this.cap = null; }
    const hide = this.hideDoor;
    this.hideDoor = null;
    // Told from inside the tunnel's own draw: a door that throws must not read as a faulted tunnel.
    try { hide?.(); } catch (e) { console.warn('[frontdoor] hiding the door threw', e); }
  }

  /** Every program of the run is in the queue (or the run gave up). */
  planned(): void { this.planning = false; }

  /** The game context was lost: the queue forgot who waits for a quiet moment, and nothing is in flight. */
  lost(): void {
    this.planning = false;
    this.arrived();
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
