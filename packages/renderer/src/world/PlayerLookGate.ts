/**
 * C1b-3e-1 - the residency gate of the local player's look, three-free.
 *
 * UX.chargen-preview-no-placeholder (sweep): on streamed DATs a new look (a piece of armour put on, a barber change) must not be drawn while its parts, textures and
 * palettes are still on their way, or the figure wears white placeholder parts in between. The old gate (`PreviewBuildHold<THREE.Group>`) built the new look off-screen on
 * every attempt and judged it by the DAT-miss counter, so every retry built a three object just to learn whether the files were there.
 *
 * This gate asks the question directly: are the files the look is made of resident (`resident(roots)`: the DAT closure of the look's roots is complete)? Until they are,
 * the current look stays; the closure's fetch is started once per request (`ensure`), and the request is released when the closure lands, or at the cap (a fetch that
 * keeps failing, a file absent from the set) so a stall never strands the old look. What a release then does (build the figure, hand it over) is the caller's: after a
 * cap release the caller's `whenOwnLookFilesLand` still asks the paperdoll, the examine figure and the nametag height again once the files land, which is what the old gate's late rebuilds were.
 *
 * Whole DATs never miss: `resident` is always true and every request is handed over before `request` returns.
 *
 * This file imports nothing from three, from the renderer's models or from the DAT stack: the host gives it the residency question as `GateEnv`.
 */

/** How long a look is held before it is released although its files are not all resident. */
export const LOOK_GATE_CAP_MS = 1750;

export interface GateEnv {
  /** Whether everything the look needs is resident (always true on whole DATs). */
  resident(roots: readonly number[]): boolean;
  /** Start fetching the roots' closure (once per request); resolves when it is resident, rejects when a fetch fails. */
  ensure(roots: readonly number[]): Promise<unknown>;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

interface Pending {
  roots: readonly number[];
  onReady: (sync: boolean) => void;
  gen: number;
}

export class PlayerLookGate {
  private pending: Pending | null = null;
  private capTimer: unknown = null;
  private gen = 0;
  /** Requests made, looks handed over (and how many of them at the cap with files still missing), requests replaced by a newer one; for probes and tests. */
  readonly stats = { requests: 0, ready: 0, readyAtCap: 0, superseded: 0 };

  constructor(private readonly env: GateEnv, private readonly capMs = LOOK_GATE_CAP_MS) {}

  /** Whether a look is waiting for its files (the current look is being held). */
  get holding(): boolean { return this.pending !== null; }

  /**
   * Ask for a look whose files are `roots`. When they are all resident `onReady(true)` runs before this returns (true). Otherwise the fetch starts, the look is held
   * and `onReady(false)` runs later (when the closure lands, or at the cap); this returns false. Only the latest request is ever handed over: a newer one replaces a
   * pending one, which never runs.
   */
  request(roots: readonly number[], onReady: (sync: boolean) => void): boolean {
    this.stats.requests++;
    if (this.pending) this.stats.superseded++;
    this.stopTimer();
    if (this.env.resident(roots)) {
      this.pending = null;
      this.stats.ready++;
      onReady(true);
      return true;
    }
    const gen = ++this.gen;
    this.pending = { roots, onReady, gen };
    this.capTimer = this.env.setTimer(() => this.release(gen, true), this.capMs);
    let fetch: Promise<unknown>;
    try { fetch = this.env.ensure(roots); } catch { return false; /* the cap releases it */ }
    fetch.then(() => this.release(gen, false), () => { /* a failed fetch: the cap releases it */ });
    return false;
  }

  /** Drop whatever is pending (the session ended). */
  cancel(): void {
    this.pending = null;
    this.gen++;
    this.stopTimer();
  }

  private release(gen: number, atCap: boolean): void {
    const p = this.pending;
    if (!p || p.gen !== gen) return; // replaced or cancelled: its fetch and timer are stale
    this.pending = null;
    this.stopTimer();
    this.stats.ready++;
    if (atCap && !this.env.resident(p.roots)) this.stats.readyAtCap++;
    p.onReady(false);
  }

  private stopTimer(): void {
    if (this.capTimer !== null) { this.env.clearTimer(this.capTimer); this.capTimer = null; }
  }
}

/** What the own-look applier needs of the host (main.ts passes closures over its own variables). */
export interface OwnLookHost<Look extends { visualDescSequence: number }> {
  /** Whether the player has a model to dress (and its setup id), or null. */
  setupId(): number | null;
  /** The sequence of the last look applied (-1 = none yet) and its setter. */
  lastSequence(): number;
  setLastSequence(seq: number): void;
  isNewer(seq: number, last: number): boolean;
  /** The look the model wears from now on (the rebuild-on-arrival path builds from it): set at the release, just before `show`, never while a look is held. */
  setWanted(look: Look): void;
  /** The files the look is made of for `setupId`. */
  rootsOf(setupId: number, look: Look): readonly number[];
  /** The gate's release: build the figure for `look` and hand it over. `held` is true when it ran later than the request (the host redraws what shows the look). */
  show(look: Look, setupId: number, held: boolean): void;
}

/**
 * The own ObjDescEvent path in order (BUG.own-objdescevent-dropped): the sequence gate (the retail timestamp rule), the residency gate, and at the release the wanted look and the
 * hand-over - only if the player still wears the same Setup (a relog drops it; a re-sent own CreateObject keeps the Setup, so main.ts cancels the gate there).
 */
export type OwnLookApplier<Look> = ((look: Look) => void) & {
  /** A fresh own model (the own CreateObject, a session end): the sequence baseline is -1 again and a look held for the OLD model is dropped, even when the Setup is the same. */
  reset(): void;
};

export function createOwnLookApplier<Look extends { visualDescSequence: number }>(host: OwnLookHost<Look>, gate: PlayerLookGate): OwnLookApplier<Look> {
  const apply = (look: Look): void => {
    const setupId = host.setupId();
    if (setupId === null || setupId === 0) return;
    const last = host.lastSequence();
    if (last !== -1 && !host.isNewer(look.visualDescSequence, last)) return;
    host.setLastSequence(look.visualDescSequence);
    gate.request(host.rootsOf(setupId, look), (sync) => {
      if (host.setupId() !== setupId) return;
      // Wanted only when the look is shown: until then the figure wears the OLD look, and the refresh when the old look's files land (main.ts whenOwnLookFilesLand reads the
      // wanted look) must be about the old look, not the held one.
      host.setWanted(look);
      host.show(look, setupId, !sync);
    });
  };
  return Object.assign(apply, {
    reset(): void {
      host.setLastSequence(-1);
      gate.cancel();
    },
  });
}
