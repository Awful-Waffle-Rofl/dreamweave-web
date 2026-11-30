/**
 * DreamWeave front door, step 5: the hand-off between the DOM front door and the game engine (main.ts).
 *
 * One instance per page (`frontDoorHandoff`). bootEntry.ts attaches the mounted door and passes `onPlay` to it; main.ts
 * asks it, at a few hook points, whether the door is in charge of this page's login:
 *
 *  - `takeLogin()` stands in for the launcher (main.ts runLauncher). It shows the door again on the select screen for
 *    the same account when the player is coming back (logout, Exit Game, a failed enter), then resolves with the
 *    credentials and the character the player pressed Play on. main.ts logs in with them, as a launcher login.
 *  - `characterList()` is asked on every CharacterList: enter the chosen character (`enter`), it is gone (`missing`),
 *    go back to the door (`door`: any list that would otherwise show the old character select), drop it (`ignore`),
 *    or null: not ours, the engine's own handling runs (the door is off, or the engine's in-world drop resume).
 *  - `worldEntered()`: the world is up; the door (which shows "Entering Dereth..." until now) is hidden and its views
 *    disposed. `leaving(refusal)`: main.ts is leaving for the launcher; the refusal, if any, becomes the door's banner.
 *  - `preWorld()`: Play was taken and the world is not up yet (a failure now must come back to the door).
 *
 * Nothing here runs unless a door was attached: with the front door off (or failed to mount) every call is inert and
 * main.ts behaves exactly as before. This module imports no DOM or engine code so main.ts can load it statically.
 */
import { HANDOFF_COPY } from './copy.js';
import type { CharacterSlot, Session } from './state.js';

/** The part of the front door (frontDoor.ts) the hand-off drives. */
export interface HandoffDoor {
  /** Hide the door and dispose its views (the engine owns the screen). */
  suspend(): void;
  /** Show the door again on the select screen of the signed-in account (Start when signed out). */
  resume(o: { notice: string | null }): void;
  /** List the signed-in account again (with summaries). */
  refresh(): Promise<void>;
  /** Resolves when no headless session of the door (a re-list, a create) is running. */
  idle(): Promise<void>;
  dispose(): void;
}

export interface HandoffLogin { username: string; password: string; guid: number; name: string }

/** The engine's CharacterList slot, as main.ts builds it (id is the guid in decimal). */
export interface EngineSlot { id: string; name: string; deleteTime?: number }

export type ListDecision =
  | { kind: 'enter'; slot: EngineSlot }
  | { kind: 'missing'; message: string }
  | { kind: 'door' }
  | { kind: 'ignore' }
  | null;

export type HandoffPhase = 'door' | 'pending' | 'connecting' | 'entering' | 'world';

export interface HandoffDeps {
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
  /** Play to world: past this the enter is given up and the door comes back with a banner. */
  enterTimeoutMs?: number;
  /** Coming back: wait this long after the engine's disconnect before the door lists the account again. */
  refreshDelayMs?: number;
}

export const ENTER_TIMEOUT_MS = 120_000;
export const REFRESH_DELAY_MS = 2_000;

export class FrontDoorHandoff {
  private door: HandoffDoor | null = null;
  private phase: HandoffPhase = 'door';
  private pending: HandoffLogin | null = null;
  private target: number | null = null;
  private waiter: ((l: HandoffLogin) => void) | null = null;
  private delivering = false;
  private notice: string | null = null;
  private timer: unknown = null;
  private abortFn: ((message: string) => void) | null = null;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (t: unknown) => void;
  private readonly enterTimeoutMs: number;
  private readonly refreshDelayMs: number;

  constructor(deps: HandoffDeps = {}) {
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
    this.enterTimeoutMs = deps.enterTimeoutMs ?? ENTER_TIMEOUT_MS;
    this.refreshDelayMs = deps.refreshDelayMs ?? REFRESH_DELAY_MS;
  }

  /** bootEntry.ts: the door is mounted; from now on it, not the launcher, signs the player in. */
  attach(door: HandoffDoor): void { this.door = door; this.phase = 'door'; }
  inCharge(): boolean { return this.door !== null; }
  state(): HandoffPhase { return this.phase; }
  preWorld(): boolean { return this.door !== null && (this.phase === 'connecting' || this.phase === 'entering'); }

  /** main.ts: what a pre-world failure that never reaches the door's own paths (a lost enter) does. */
  onAbort(fn: (message: string) => void): void { this.abortFn = fn; }

  /** The door's `onPlay`: once per press (the door locks itself on "Entering Dereth..."). */
  readonly onPlay = (slot: CharacterSlot, session: Readonly<Session>): void => {
    if (!this.door || this.phase !== 'door') return;
    this.pending = { username: session.username, password: session.password, guid: slot.guid, name: slot.name };
    this.phase = 'pending';
    this.deliver();
  };

  /**
   * main.ts runLauncher: the login to use. Coming back from the engine (a session was handed over before), the door is
   * shown on the select screen and the account listed again. Null when the door is not in charge.
   */
  takeLogin(): Promise<HandoffLogin> | null {
    const door = this.door;
    if (!door) return null;
    if (this.phase !== 'door' && this.phase !== 'pending') {
      this.cancelTimer();
      this.phase = 'door';
      this.target = null;
      this.pending = null;
      const notice = this.notice;
      this.notice = null;
      door.resume({ notice });
      // The engine disconnected a moment ago; give the server time to release the account before the headless list.
      this.setTimer(() => { if (this.door === door) void door.refresh(); }, this.refreshDelayMs);
    }
    return new Promise<HandoffLogin>((resolve) => { this.waiter = resolve; this.deliver(); });
  }

  /** Hand a pressed Play to a waiting runLauncher, once the door's own headless sessions are done (one session at a time). */
  private deliver(): void {
    const door = this.door;
    if (!door || !this.pending || !this.waiter || this.delivering) return;
    this.delivering = true;
    void door.idle().catch(() => undefined).then(() => {
      this.delivering = false;
      const login = this.pending;
      const resolve = this.waiter;
      if (this.door !== door || !login || !resolve || this.phase !== 'pending') return;
      this.pending = null;
      this.waiter = null;
      this.target = login.guid;
      this.phase = 'connecting';
      this.timer = this.setTimer(() => {
        this.timer = null;
        if (this.preWorld()) this.abortFn?.(HANDOFF_COPY.enterTimedOut);
      }, this.enterTimeoutMs);
      resolve(login);
    });
  }

  /** main.ts, on every CharacterList (see the header). `resuming`: the engine's automatic resume of a drop. */
  characterList(slots: readonly EngineSlot[], o: { resuming: boolean }): ListDecision {
    if (!this.door) return null;
    if (o.resuming) return null;
    switch (this.phase) {
      case 'connecting': {
        const guid = this.target;
        this.phase = 'entering';
        const slot = slots.find((s) => parseInt(s.id, 10) === guid);
        if (!slot || (slot.deleteTime ?? 0) > 0) return { kind: 'missing', message: HANDOFF_COPY.characterMissing };
        return { kind: 'enter', slot };
      }
      case 'entering': return { kind: 'ignore' };
      case 'world': return { kind: 'door' };
      default: return { kind: 'ignore' }; // the door is up: a late list from the session just closed
    }
  }

  /** main.ts: the world is shown. The door goes away until the player comes back. */
  worldEntered(): void {
    if (!this.door || this.phase === 'world') return;
    this.cancelTimer();
    this.phase = 'world';
    this.target = null;
    this.door.suspend();
  }

  /** main.ts leaveForLauncher: true when the door takes over (the engine's own refusal dialog is not shown). */
  leaving(refusal?: string): boolean {
    if (!this.door) return false;
    if (refusal !== undefined) this.notice = refusal;
    return true;
  }

  /** A login that does not go through the launcher (URL login, era reload): the door steps aside for the page. */
  abandon(): void {
    this.cancelTimer();
    const d = this.door;
    this.door = null;
    this.pending = null;
    this.waiter = null;
    d?.dispose();
  }

  private cancelTimer(): void { if (this.timer !== null) { this.clearTimer(this.timer); this.timer = null; } }
}

/** The page's one instance. */
export const frontDoorHandoff = new FrontDoorHandoff();
